// lib/boundaries/merge.mjs — merge-batch and the suite gate, in-process: approved children merged
// into a composite's integration branch, measured, bisected and recorded; the full suite run once
// on a composite whose children have all merged.
//
// Design: docs/DESIGN.md#boundaries.
//
// Both run their measurements through `measure`, an awaited child, so the execution's event loop
// keeps running for minutes of suite. A measurement during which the user's checkout moved is a
// `checkout` fault on the target and decides nothing: the batch is put back where it started.

import { readFileSync } from 'node:fs'

import { contentionOf, overlapRecords, rebaseDue } from '../contention.mjs'
import { changedFiles, changedLines, contains, effortBase, leafNet, mergeUnits, resetTo } from '../integration.mjs'
import { readLog } from '../ledger.mjs'
import { withBranchLockAsync } from '../locks.mjs'
import { goalLines, goalRequests } from '../goal.mjs'
import { measure } from '../measure.mjs'
import { offload } from '../offload.mjs'
import { goalOf, parseSpec } from '../spec.mjs'
import { SETUP_ERRORS } from '../verify.mjs'
import { canonical, fnv1a } from '../plan-digest.mjs'
import { markRecord, reachOf } from '../reach.mjs'
import { reviewOf } from '../schedule.mjs'
import {
  ROOT_ID, ancestorsOf, branchExists, branchOf, gatePath, git, mergePath, readJson, revParse, specPath, worktreeOf, writeJson,
} from '../store.mjs'
import { voidedAt } from '../keys.mjs'
import { cycleOf, isHuman, isTip, orderedBefore, ownerOf, readTree, standingReview, subtreeOf } from '../tree.mjs'
import { checksFailures, lintFailed, suiteFailed } from '../verdict.mjs'
import { failuresKey, sendBack, sendBacks } from './loop-guard.mjs'
import { commandsFor, escalated, faultRecords, recordAll } from './records.mjs'

const list = (v) => (Array.isArray(v) ? v : [])
const refuse = (kind, text) => ({ ok: false, error: { kind, message: text }, stops: [] })
const stateOf = (xc) => readLog(xc.repo, xc.effort, 'state:' + xc.execution).entries
const isGroupIn = (tree) => (id) => (tree.nodes.get(id) || {}).kind === 'group'
const isComposite = (tree, id) => tree.nodes.has(id) && !['leaf', 'group'].includes(tree.nodes.get(id).kind)

/** Pure. Whether the repository splits its tests: then a merge-batch runs the fast suite, and the gate the full one. */
const splitSuite = (cmd) => Boolean(cmd.suiteFast) && !cmd.suiteFastAbsent

/** Pure. The setup error that left a measured head unprepared, or null: that head is stopped on it, never bisected or failed. */
const unprepared = (m) => (m && m.error && SETUP_ERRORS.includes(m.error.kind) ? m.error : null)

/** What fails a measured integration head, check by check, and the evidence each sends. */
const INTEGRATION_CHECKS = {
  build: { failed: (m) => m.build === 'failed', evidence: (m) => m.notes || '' },
  typecheck: { failed: (m) => m.typecheck === 'failed', evidence: (m) => m.notes || '' },
  lint: { failed: lintFailed, evidence: (m) => list(m.lint_new).join('\n') || m.notes || '' },
  suite: { failed: suiteFailed, evidence: (m) => m.suite_output_tail || '' },
}

const integrationOk = (m) => m && m.stop_reason === 'completed' && !Object.values(INTEGRATION_CHECKS).some((c) => c.failed(m))

/** Pure. What a measurement of an integration head says failed, as `failures` carry it: `{check, claim, evidence}`. */
function integrationFailures(m, head = 'the merged head') {
  const out = []
  if (!m || m.stop_reason !== 'completed') out.push({ check: 'environment', claim: (m && m.error && m.error.message) || head + ' could not be measured', evidence: '' })
  for (const [k, c] of Object.entries(INTEGRATION_CHECKS)) {
    const what = k === 'suite' && m && m.suite_scope === 'fast' ? 'fast suite' : k
    if (m && c.failed(m)) out.push({ check: k, claim: 'the ' + what + ' fails on ' + head, evidence: c.evidence(m) })
  }
  return out
}

/** Pure. A batch in an order where a child merges after any sibling it depends on. */
function dependencyOrder(nodes, ids) {
  const out = []
  const visit = (id, seen = new Set()) => {
    if (out.includes(id) || seen.has(id)) return
    seen.add(id)
    for (const d of (nodes.get(id) || { deps: [] }).deps) if (ids.includes(d)) visit(d, seen)
    out.push(id)
  }
  for (const id of ids) visit(id)
  return out
}

/**
 * Pure. The stops a batch decides from what it observed: a conflict is a planner defect; leaves
 * that each pass alone and fail together are a combination failure; a composite, or a cycle that
 * lands as a unit, failing alone has no one producer a fix round could go to.
 */
function mergeRecords({ conflict = null, combination = [], failedAlone = [], isLeaf }) {
  const out = []
  if (conflict) out.push(escalated(conflict.node, 'merge_conflict', 'conflicting paths: ' + conflict.paths.join(', ')))
  for (const id of combination) out.push(escalated(id, 'combination_failure', 'passes alone, fails merged with ' + combination.filter((x) => x !== id).join(', ')))
  for (const f of failedAlone) {
    if (f.ids.length === 1 && isLeaf(f.id)) continue
    const why = f.failures.map((x) => x.claim).join('; ')
    for (const m of f.ids) out.push(escalated(m, 'fails_on_integration', why))
  }
  return out
}

/**
 * Pure. A batch's identity: its target, the head it starts from once refreshed, its units' heads in
 * order, and its children as a set. The same identity merges the same way, so its outcome is read
 * back rather than taken again, while it stands (`batchStands`).
 */
export function batchIdentity({ target, pre, heads, children }) {
  return fnv1a(canonical({ target, pre, heads, children: [...children].sort() }))
}

/** Pure. Whether the batch outcome `done` still stands: newer than every release voiding a batch, or revision, of its target and its children. */
export const batchStands = ({ nodes, events }, done, target, children) =>
  [target, ...children].every((id) => done.seq > voidedAt(nodes, events, id, 'batch'))

/**
 * The contention facts of the merge unit led by `id` at `head` (its approved head), from git: the
 * unit's net diff against every other leaf's (`contentionOf`). `[]` for a unit with nothing to compare.
 */
function contentionFacts(xc, tree, id, head) {
  const net = leafNet(xc.repo, xc.effort, tree.nodes, id, head)
  if (net.length === 0) return []
  return contentionOf(tree, id, { net, netOf: (o) => (revParse(xc.repo, 'refs/heads/' + branchOf(xc.effort, o)) ? leafNet(xc.repo, xc.effort, tree.nodes, o) : []) })
}

/** Pure. A leaf's latest round: the round of its latest `dispatched` event, 0 before any. */
const latestRound = (events, id) =>
  events.filter((e) => e.kind === 'dispatched' && e.node === id).reduce((m, e) => Math.max(m, Number.isInteger(e.round) ? e.round : 0), 0)

/** Pure. The integration branches `id` is refreshed from, root first; a group has none. */
function branchesAbove(tree, id) {
  if (id === ROOT_ID) return []
  return [...ancestorsOf(id)].filter((a) => !isGroupIn(tree)(a)).reverse()
}

/** Run `fn` holding every branch of `branches`, taken in order, each waited for without blocking. */
function holding(xc, branches, fn, sleep) {
  if (branches.length === 0) return fn()
  return withBranchLockAsync(xc.repo, xc.effort, branches[0], () => holding(xc, branches.slice(1), fn, sleep), { sleep })
}

/** Whether a measurement can be trusted: the user's checkout stayed put and the watch could read it. */
function unwatched({ payload, moved }) {
  if (moved) return "the user's checkout moved while the check ran"
  return payload && payload.error && payload.error.kind === 'watch_failed' ? payload.error.message : ''
}

/** The `checkout` fault on `node` a measurement nobody could vouch for ends in. */
function heldOn(xc, node, why) {
  const tree = readTree(xc.repo, xc.effort)
  return recordAll(xc, faultRecords(node, 'checkout', why, { nodes: tree.nodes, events: tree.events, state: stateOf(xc) })).stops
}

// ------------------------------------------------------------------ merge-batch

/**
 * Merge `children` (`{id, head_sha}[]`, approved) into `target`'s integration branch under its
 * lock: in dependency order, a cycle (`cycles`, each `[id…]` in order) through its tip; the merged
 * head measured with the fast suite, or the full one where the tests are not split; a red head
 * bisected. Records `batch-started`, the `batch` outcome, `merged`, `merge-observed`, the stops,
 * and a `failures` message to each leaf failing alone; removes the merged leaves' clean worktrees, keeping their branches; writes its
 * record and marks what the landing reached (`reachOf`): a `marked` per pending consumer, read when it next opens. A batch started and never finished is reset to where it started and done again; one whose
 * outcome stands at its identity (`batchIdentity`) is read back, not taken again (`replay`). A cycle
 * handed without its tip is refused `cycle_split`.
 *
 * @param {object} xc the execution's context (`executionContext`)
 * @param {{target: string, children?: {id: string, head_sha: string}[], cycles?: string[][], sleep?: (ms: number) => Promise}} args
 *   `sleep` paces the branch lock waits; `paused()`, asked once the lock is held, merges nothing when true
 */
export async function mergeBatch(xc, { target, children = [], cycles = [], sleep, paused = () => false } = {}) {
  const tree = readTree(xc.repo, xc.effort)
  if (!isComposite(tree, target)) return refuse('not_a_composite', JSON.stringify(target) + ' is no composite of ' + xc.effort)
  const env = xc.envelope()
  if (!env) return refuse('no_execution', 'execution ' + xc.execution + ' has no envelope')
  const given = list(children).filter((c) => c && tree.nodes.has(c.id))

  // Units: a cycle merges through its tip, which carries every member's commits.
  const inCycle = new Map()
  for (const cycle of list(cycles)) for (const m of cycle) inCycle.set(m, cycle)
  const units = []
  const done = new Set()
  for (const id of dependencyOrder(tree.nodes, given.map((c) => c.id))) {
    if (done.has(id)) continue
    const cycle = inCycle.get(id) || cycleOf(tree.nodes, id)
    const ids = cycle.length ? cycle.filter((m) => given.some((c) => c.id === m)) : [id]
    ids.forEach((m) => done.add(m))
    // A cycle lands through its tip as one unit: the caller hands it whole or not at all.
    if (cycle.length && !ids.some((m) => isTip(tree.nodes, m))) return refuse('cycle_split', 'cycle ' + cycle.join(', ') + ' was handed without its tip')
    const tip = ids[ids.length - 1]
    const branch = branchOf(xc.effort, tip)
    units.push({ ids, branch, head: (given.find((c) => c.id === tip) || {}).head_sha || revParse(xc.repo, 'refs/heads/' + branch) })
  }
  return withBranchLockAsync(xc.repo, xc.effort, branchOf(xc.effort, target), () => batch(xc, tree, env, target, units, sleep, paused), { sleep })
}

/** The batch itself, under the target's branch lock. */
async function batch(xc, tree, env, target, units, sleep, paused) {
  const nothing = { ok: true, target, head_sha: '', verified: null, merged: [], failed_alone: [], marks: [], unmarked: [], rebase: [], shared: [] }
  // The lock may have been waited for: a pause that landed meanwhile merges nothing.
  if (paused()) return { ...nothing, status: 'paused', stops: [] }
  // The branches above are refreshed into the target under their own locks, held only meanwhile.
  // Every worktree git here runs on the offload worker (docs/DESIGN.md#the-process-model).
  const groups = [...tree.nodes.keys()].filter(isGroupIn(tree))
  const integ = await holding(xc, branchesAbove(tree, target).map((a) => branchOf(xc.effort, a)), () =>
    offload('integration.mjs', 'ensureIntegration', [xc.repo, xc.effort, target, env, { groups }], { label: 'the integration branch of ' + target }), sleep)
  if (!integ.ok) {
    // The batch cannot run at all: the target stops, and nothing is batched into it until the user acts.
    return { ...nothing, status: 'stopped', stops: recordAll(xc, [escalated(target, 'merge_batch_failed', integ.error)]).stops }
  }
  const wt = integ.worktree

  // A batch that started and never recorded its outcome died between merging and measuring, or
  // mid-bisect: its merges are unverified. Back to the head it started from, and do it again.
  const state = stateOf(xc)
  const started = state.findLast((e) => e.kind === 'batch-started' && e.target === target)
  const finished = state.findLast((e) => e.kind === 'batch' && e.target === target)
  const notes = []
  if (started && (!finished || finished.seq < started.seq) && started.pre && contains(xc.repo, revParse(wt, 'HEAD'), started.pre)) {
    git(wt, ['merge', '--abort'])
    resetTo(wt, started.pre)
    notes.push('an earlier batch into ' + target + ' died before recording its outcome; reset to ' + started.pre + ' and merged again')
  }
  const pre = revParse(wt, 'HEAD')
  // A leaf or a cycle about to merge may share paths with other folders' work that has not reached
  // where the two meet: it merges, and the paths it shares are recorded on both, for the review of
  // the folder where they meet.
  const facts = units.flatMap((u) => {
    const tip = u.ids[u.ids.length - 1]
    if ((tree.nodes.get(tip) || {}).kind !== 'leaf' || contains(xc.repo, pre, u.head)) return []
    const found = contentionFacts(xc, tree, tip, u.head)
    return found.length ? [{ id: tip, head: u.head, facts: found }] : []
  })
  const options = { worktree: wt, mode: 'integration', scope: 'fast', base: pre, ...commandsFor(xc), node: target, branch: integ.branch }
  let distrust = ''
  let unready = null
  const measured = async () => {
    const taken = await measure(xc, options)
    distrust = unwatched(taken)
    unready = unprepared(taken.payload)
    return taken.payload
  }
  const held = () => {
    resetTo(wt, pre)
    return { ...nothing, status: 'held', head_sha: pre, stops: heldOn(xc, target, distrust) }
  }
  // A merged head setup could not prepare measured nothing: the batch stops at the head it started from.
  const stopUnready = () => {
    resetTo(wt, pre)
    return { ...nothing, status: 'stopped', head_sha: pre, stops: recordAll(xc, [escalated(target, unready.kind, unready.message)]).stops }
  }

  const pending = units.filter((u) => !contains(xc.repo, pre, u.head))
  const heads = pending.map((u) => u.head)
  const children = pending.flatMap((u) => u.ids)
  const identity = batchIdentity({ target, pre, heads, children })
  const record = mergePath(xc.repo, xc.effort, xc.execution, target, identity)
  const isLeaf = (id) => (tree.nodes.get(id) || {}).kind === 'leaf'
  // The same identity merges the same way: an outcome recorded for it is read back, never taken again.
  const prior = pending.length ? state.findLast((e) => e.kind === 'batch' && e.target === target && e.identity === identity) : null
  const done = prior && batchStands(tree, prior, target, children) ? prior : null
  const kept = done ? readJson(record) : null
  if (kept) return replay(xc, tree, { target, done, kept, record, children, isLeaf })
  if (pending.length) xc.log.append('batch-started', { target, pre, children, heads, identity })
  let out = mergeUnits(xc.repo, wt, units)
  let merged = out.merged
  let measurement = null
  let verified = null
  const failedAlone = []
  let combination = []

  const fresh = merged.filter((m) => !m.already)
  // Everything already contained and nothing started: a run again after the outcome was recorded.
  if (fresh.length === 0 && merged.length > 0) verified = true
  if (fresh.length > 0) {
    measurement = await measured()
    if (distrust) return held()
    if (unready) return stopUnready()
    verified = integrationOk(measurement)
    if (!verified) {
      // Bisect: back to the last green head, each unit alone, then the ones that pass together.
      resetTo(wt, pre)
      const passers = []
      for (const u of units.filter((x) => fresh.some((f) => f.ids === x.ids))) {
        const alone = mergeUnits(xc.repo, wt, [u])
        const m = alone.conflict ? null : await measured()
        if (distrust) return held()
        if (m && unready) return stopUnready()
        if (m && integrationOk(m)) passers.push(u)
        else failedAlone.push({ id: u.ids[u.ids.length - 1], ids: u.ids, head: u.head, failures: m ? integrationFailures(m) : [{ check: 'merge', claim: alone.conflict.reason, evidence: '' }] })
        resetTo(wt, pre)
      }
      // The first merge's conflict stands: the unit it stopped at was never merged, so no bisect
      // measured it, and the passers' re-merge never reaches it.
      const first = out.conflict
      out = mergeUnits(xc.repo, wt, passers)
      if (!out.conflict && first) out = { ...out, conflict: first }
      merged = out.merged
      if (passers.length > 1) {
        measurement = await measured()
        if (distrust) return held()
        if (unready) return stopUnready()
        verified = integrationOk(measurement)
        if (!verified) {
          combination = passers.flatMap((u) => u.ids)
          resetTo(wt, pre)
          merged = []
        }
      } else {
        verified = passers.length === 1
      }
    }
  }

  const head = revParse(wt, 'HEAD')
  // What a unit's merge changed, beside the lines its leaves stated: the task size rows' next count. A cycle's members share their unit's.
  const sizeOf = (m) => {
    const stated = m.ids.map((id) => tree.nodes.get(id).lines)
    const changed = m.already ? null : changedLines(xc.repo, m.from, m.merged_sha)
    return {
      ...(Number.isInteger(changed) ? { changed } : {}),
      ...(stated.every(Number.isInteger) ? { expected: stated.reduce((a, b) => a + b, 0) } : {}),
    }
  }
  const landed = merged.flatMap((m) => {
    const size = sizeOf(m)
    return m.ids.map((id) => ({ id, merged_sha: m.merged_sha, ...size }))
  })
  const conflict = out.conflict ? { node: out.conflict.ids[out.conflict.ids.length - 1], nodes: out.conflict.ids, paths: out.conflict.paths, reason: out.conflict.reason } : null
  // A conflict of a leaf with a shell to conclude a merge goes back to it as a rebase round; any other stops here.
  const conflictHead = conflict ? (units.find((u) => u.ids.includes(conflict.node)) || {}).head || '' : ''
  const judging = conflict && rebaseDue(tree, conflict.node, conflictHead, conflict.paths)
    ? { id: conflict.node, head: conflictHead, paths: conflict.paths }
    : null
  const shared = facts.filter((f) => landed.some((l) => l.id === f.id))

  // The record and the marks first: an outcome read back by its identity always finds them.
  const found = landed.length ? reachOf(tree, landed.map((l) => l.id), changedFiles(xc.repo, pre, head)) : { marks: [], unmarked: [], unexamined: 0 }
  const marks = found.marks.map((m) => ({ ...m, ranges: [[pre, head]], target: integ.branch }))
  writeJson(record, {
    target, pre, identity, head_sha: head, merged: landed, conflict, judging, shared, verified, measurement, failed_alone: failedAlone, combination,
    marks, unmarked: found.unmarked, notes,
  })
  markAll(xc, marks)
  recordAll(xc, shared.flatMap((f) => overlapRecords(f.id, f.head, f.facts)))
  // The outcome next: once it stands, a batch run again finds its merges verified and never
  // resets them, and records whichever `merged` events a kill kept from landing.
  if (pending.length) {
    xc.log.append('batch', {
      target, identity, merged: landed.map((l) => l.id), head_sha: head, verified,
      failed_alone: failedAlone.map((f) => f.id), combination, conflict: conflict ? conflict.node : '',
    })
  }
  const unmerged = landed.filter((l) => (tree.status.get(l.id) || {}).status !== 'merged')
  for (const { id, merged_sha, ...size } of unmerged) {
    const unit = units.find((u) => u.ids.includes(id)) || {}
    xc.log.append('merged', { node: id, into: integ.branch, merged_sha, head_sha: unit.head || '', ...size })
  }
  for (const l of unmerged) {
    xc.log.append('merge-observed', { node: l.id, branch: branchOf(xc.effort, l.id), into: integ.branch, merged_sha: l.merged_sha, head_sha: head })
  }
  if (landed.length) {
    const leafIds = landed.map((l) => l.id).filter((id) => tree.nodes.get(id).kind === 'leaf')
    // A merged leaf's worktree has nothing left to do; its branch stays until landing.
    await offload('integration.mjs', 'detachAll', [xc.repo, leafIds.map((id) => worktreeOf(xc.repo, xc.effort, id))], { label: 'the worktrees of the merged leaves' })
  }
  return outcomeOf(xc, tree, {
    target, head, verified, landed, failedAlone, combination, conflict, judging, shared, marks, unmarked: found.unmarked, unexamined: found.unexamined, isLeaf, record,
  })
}

/** Record what a landing reached, one `marked` per node and contract: a mark recorded before is not recorded again. */
function markAll(xc, marks) {
  recordAll(xc, marks.map((m) => markRecord(m, 'merge', m.ranges, { target: m.target })))
}

/**
 * What a batch's outcome records and hands the program: a single leaf that fails alone on the
 * integration head goes back to a fix round — its producer told what failed, as the message that
 * round delivers, unless the loop guard stops it there — a conflict `rebaseDue` sends back goes to
 * its producer's next round as a `rebase` message, and the stops the outcome decides.
 */
function outcomeOf(xc, tree, { target, head, verified, landed, failedAlone, combination, conflict, judging, shared = [], marks, unmarked, unexamined, isLeaf, record }) {
  const alone = failedAlone.filter((f) => f.ids.length === 1 && isLeaf(f.id))
  const messages = alone.map((f) => {
    const round = latestRound(tree.events, f.id) + 1
    const out = sendBack(sendBacks(tree.events, f.id, voidedAt(tree.nodes, tree.events, f.id, 'loop'), round), {
      node: f.id, thread: 'producer:' + f.id, msg: 'failures', payload: { source: 'integration', failures: f.failures }, round,
      guard: { kind: 'integration', key: failuresKey(f.failures), at: f.head || '' },
    })
    return out.record || escalated(f.id, out.stop.reason, out.stop.detail + ': ' + f.failures.map((x) => x.claim).join('; '))
  })
  if (judging) {
    const round = latestRound(tree.events, judging.id) + 1
    const out = sendBack(sendBacks(tree.events, judging.id, voidedAt(tree.nodes, tree.events, judging.id, 'loop'), round), {
      node: judging.id, thread: 'producer:' + judging.id, msg: 'rebase', payload: { paths: judging.paths, why: '' }, round,
      guard: { kind: 'rebase', key: judging.paths.join('\n'), at: judging.head },
    })
    messages.push(out.record || escalated(judging.id, out.stop.reason, out.stop.detail + ': ' + judging.paths.join(', ')))
  }
  const { stops } = recordAll(xc, [...messages, ...mergeRecords({ conflict: judging ? null : conflict, combination, failedAlone, isLeaf })])
  return {
    ok: true, status: 'done', target, head_sha: head, verified,
    merged: landed, failed_alone: alone.map((f) => ({ id: f.id })),
    marks: list(marks).map((m) => ({ node: m.node, contract: m.contract, files_n: list(m.files).length })),
    unmarked: list(unmarked).map((m) => ({ node: m.node, contract: m.contract })), unexamined_n: unexamined,
    rebase: judging ? [{ id: judging.id }] : [], shared: list(shared).map((f) => ({ id: f.id, with: [...new Set(f.facts.map((x) => x.node))] })), record, stops,
  }
}

/**
 * The outcome of the batch already taken at this identity (`done` its `batch` line, `kept` its
 * record), read back with nothing merged or measured: each part no record consumed after `done`
 * goes through `outcomeOf` again — a conflict to its rebase, a leaf failing alone
 * to its failures, a stop to its escalation — and a consumed part is left as it was recorded; its
 * marks are recorded again, once. With every part consumed, the same children at the same heads were handed again for
 * nothing: each child is escalated `merge_no_progress`, never the target, whose stop would hold its
 * other children.
 */
function replay(xc, tree, { target, done, kept, record, children, isLeaf }) {
  const after = (entries, pred) => entries.some((e) => (e.seq || 0) > done.seq && pred(e))
  const stopped = (id) => after(tree.events, (e) => e.node === id && (e.kind === 'escalated' || e.kind === 'parked'))
  const sent = (id, msg = 'failures') => after(tree.events, (e) => e.kind === 'message' && e.node === id && e.msg === msg)
  const failedAlone = list(kept.failed_alone).filter((f) => !stopped(f.id) && !(f.ids.length === 1 && isLeaf(f.id) && sent(f.id)))
  const combination = list(kept.combination).filter((id) => !stopped(id))
  // A rebase sent at the conflict's head, since the leaf's loop was voided, is that conflict taken up, by this batch or an earlier one.
  const rebased = (j) => tree.events.some((e) => e.kind === 'message' && e.msg === 'rebase' && e.node === j.id && (e.guard || {}).at === j.head &&
    e.seq > voidedAt(tree.nodes, tree.events, j.id, 'loop'))
  const judging = kept.judging && !rebased(kept.judging) && !stopped(kept.judging.id) ? kept.judging : null
  const conflict = kept.conflict && (judging || (!kept.judging && !stopped(kept.conflict.node))) ? kept.conflict : null
  // What the landing reached is recorded again, once: a kill between the record and the marks loses none.
  markAll(xc, list(kept.marks))
  recordAll(xc, list(kept.shared).flatMap((f) => overlapRecords(f.id, f.head, f.facts)))
  if (failedAlone.length + combination.length + (conflict ? 1 : 0) === 0) {
    const why = 'a merge-batch into ' + target + ' at the same heads onto the same head ran already (#' + done.seq + ') and every part of its outcome was taken up'
    const { stops } = recordAll(xc, children.map((id) => escalated(id, 'merge_no_progress', why)))
    return { ok: true, status: 'stopped', target, head_sha: kept.head_sha, verified: kept.verified, merged: [], failed_alone: [], marks: [], unmarked: [], unexamined_n: 0, rebase: [], shared: [], record, stops }
  }
  return outcomeOf(xc, tree, {
    target, head: kept.head_sha, verified: kept.verified, landed: [], failedAlone, combination, conflict, judging, marks: [], unmarked: [], unexamined: 0, isLeaf, record,
  })
}

// ------------------------------------------------------------------ suite-gate

/** A composite's integration branch, worktree, head and the head it was cut from; null before it is cut. */
function integrationOf(xc, tree, node) {
  // A group has no branch: its work integrates in its folder's.
  const id = (tree.nodes.get(node) || {}).kind === 'group' ? ownerOf(tree.nodes, node) : node
  const branch = branchOf(xc.effort, id)
  if (!branchExists(xc.repo, branch)) return null
  const head = revParse(xc.repo, 'refs/heads/' + branch)
  let base = ''
  if (id === ROOT_ID) base = effortBase(xc.repo, xc.effort).base_sha
  else {
    const mb = git(xc.repo, ['merge-base', branch, branchOf(xc.effort, ownerOf(tree.nodes, id))])
    base = mb.ok ? mb.stdout.trim() : ''
  }
  return { branch, worktree: worktreeOf(xc.repo, xc.effort, id), head, base }
}

/** A gate that passed at `head`: whether the integration review is earned, and `claims` `not_earned` when it is not. */
function passedAt(xc, target, head, ran, record) {
  const tree = readTree(xc.repo, xc.effort)
  const env = xc.envelope() || {}
  const review = reviewOf({ nodes: tree.nodes, status: tree.status, root: env.root || ROOT_ID, integrationOf: (id) => integrationOf(xc, tree, id) }, target)
  const records = review.earned ? [] : [{ kind: 'claims', fields: { node: target, head_sha: head, review: 'not_earned', claims: [] } }]
  return { ok: true, status: 'done', target, head_sha: head, ran, passed: true, review: review.earned ? 'earned' : 'not_earned', record, stops: recordAll(xc, records).stops }
}

/**
 * Pure. The `check:` command of every criterion of the plan `target`'s spec holds — the tasks it owns,
 * its groups' included — each once, in plan order: what its integration head is measured by beside
 * the suite. A HUMAN: criterion and one with no check are not, nor a red's: it describes the tree
 * before its green, which its discriminator measured at its own head.
 */
export function criterionChecks(nodes, target) {
  const mine = [...nodes.values()].filter((n) => n.kind === 'leaf' && n.role !== 'red' && ownerOf(nodes, n.id) === target)
  return [...new Set(mine.flatMap((n) => n.acceptance.filter((a) => !isHuman(a) && String(a.check || '').trim()).map((a) => a.check)))]
}

const pathsIn = (s) => String(s || '').split(/[\s\x60\x27\x22]+/).map((t) => t.replace(/^\.\//, '')).filter(Boolean)

/**
 * Pure. What superseded an unrunnable criterion check: `{by, path}`, the merged leaf of `target`
 * ordered after every leaf whose criterion names `command`, that names among its expects or criteria
 * a path of the command which `gone(path)` says the folder's range deleted; null when none did. A
 * check whose subject later stated work removed is not failing, but it is not a pass either: the
 * gate records it superseded.
 */
function supersederOf(nodes, status, target, command, gone) {
  const leaves = [...nodes.values()].filter((n) => n.kind === 'leaf' && ownerOf(nodes, n.id) === target)
  const owners = leaves.filter((n) => n.acceptance.some((a) => a.check === command))
  if (owners.length === 0) return null
  const paths = pathsIn(command)
  for (const l of leaves) {
    if ((status.get(l.id) || {}).status !== 'merged') continue
    const before = orderedBefore(nodes, l.id)
    if (!owners.every((o) => before.has(o.id))) continue
    const named = new Set([...l.expects, ...l.acceptance.flatMap((a) => [...pathsIn(a.check), ...pathsIn(a.text)])])
    const path = paths.find((p) => named.has(p) && gone(p))
    if (path) return { by: l.id, path }
  }
  return null
}

/** Whether `path` is absent at `head` and a commit in `base..head` deleted it. */
const goneIn = (cwd, base, head) => (path) => !git(cwd, ['cat-file', '-e', head + ':' + path]).ok &&
  git(cwd, ['log', '--format=%H', '--diff-filter=D', base + '..' + head, '--', path]).stdout.trim() !== ''

/** The root's success sentences as its spec reads now; [] when it has none. */
function goalAt(xc) {
  try {
    return goalOf(parseSpec(readFileSync(specPath(xc.repo, xc.effort, ROOT_ID), 'utf8')))
  } catch {
    return []
  }
}

/** The claims of the root's review where it stands, which a claim sentence is ruled by; null when none stands. */
const rootClaims = (tree) => (standingReview(tree.nodes, tree.events, ROOT_ID) || {}).claims || null

/**
 * Record the goal test at `target`'s head (`goalLines`), and return the requests its lines draw
 * (`goalRequests`): nothing when the root numbers no sentence.
 */
function recordGoal(xc, tree, { goal, target, head, ran }) {
  if (goal.length === 0) return []
  const lines = goalLines({ goal, nodes: tree.nodes, status: tree.status, ran, under: target, claims: rootClaims(tree) })
  xc.log.append('goal', { node: target, head_sha: head, lines })
  return goalRequests({ goal, lines, nodes: tree.nodes, head, target })
}

/**
 * The full suite and the folder's criterion checks (`criterionChecks`) on `target`'s integration
 * head, once every child has merged, against the head it was cut from: recorded with a `gate` line
 * naming the checks' digest, a failing suite escalated `fails_full_suite` and a failing check alone
 * `fails_on_integration`. Nothing runs where the tests are not split and the folder names no check,
 * or where a gate over the same checks already passed at that head in this execution; a failing
 * gate is asked again. A gate that passed returns the `requests` its goal lines draw.
 *
 * @param {object} xc the execution's context
 * @param {{target: string, sleep?: (ms: number) => Promise}} args
 */
export async function suiteGate(xc, { target, sleep } = {}) {
  const tree = readTree(xc.repo, xc.effort)
  if (!isComposite(tree, target)) return refuse('not_a_composite', JSON.stringify(target) + ' is no composite of ' + xc.effort)
  const where = integrationOf(xc, tree, target)
  if (!where) return refuse('no_integration', target + ' has no integration branch yet')
  const cmd = commandsFor(xc)
  const criteria = criterionChecks(tree.nodes, target)
  const goal = goalAt(xc)
  const goalChecks = goal.filter((g, i) => goalLines({ goal, nodes: tree.nodes, status: tree.status, under: target })[i].state === 'not run').map((g) => g.check)
  const checks = [...new Set([...criteria, ...goalChecks])]
  const digest = fnv1a(canonical(checks))
  if (!splitSuite(cmd) && checks.length === 0) {
    const requests = recordGoal(xc, tree, { goal, target, head: where.head, ran: new Map() })
    return { ...passedAt(xc, target, where.head, false, ''), requests }
  }
  const gated = (e) => e.kind === 'gate' && e.target === target && e.head_sha === where.head && e.passed && (e.checks || fnv1a(canonical([]))) === digest
  if (stateOf(xc).some(gated)) return passedAt(xc, target, where.head, false, gatePath(xc.repo, xc.effort, xc.execution, target, where.head))

  return withBranchLockAsync(xc.repo, xc.effort, where.branch, async () => {
    const wt = await offload('integration.mjs', 'attach', [xc.repo, where.branch, where.worktree], { label: 'the worktree of ' + target })
    if (!wt.ok) {
      const { stops } = recordAll(xc, [escalated(target, 'suite_gate_failed', wt.error)])
      return { ok: true, status: 'stopped', target, head_sha: where.head, ran: false, passed: false, review: '', record: '', stops }
    }
    const head = revParse(wt.path, 'HEAD')
    const taken = await measure(xc, { worktree: wt.path, mode: 'integration', scope: 'full', base: where.base, ...cmd, checks, node: target, branch: where.branch })
    const distrust = unwatched(taken)
    if (distrust) return { ok: true, status: 'held', target, head_sha: head, ran: true, passed: false, review: '', record: '', stops: heldOn(xc, target, distrust) }
    const m = taken.payload
    const unready = unprepared(m)
    if (unready) {
      const { stops } = recordAll(xc, [escalated(target, unready.kind, unready.message)])
      return { ok: true, status: 'done', target, head_sha: head, ran: true, passed: false, review: '', record: '', stops }
    }
    const suiteOk = integrationOk(m)
    const measuredChecks = (Array.isArray(m.checks) ? m.checks : []).filter((c) => c && criteria.includes(c.command))
    const gone = goneIn(wt.path, where.base, head)
    const superseded = measuredChecks.filter((c) => c.status === 'unrunnable')
      .map((c) => ({ command: c.command, ...supersederOf(tree.nodes, tree.status, target, c.command, gone) }))
      .filter((s) => s.by)
    const own = { ...m, checks: measuredChecks.filter((c) => !superseded.some((s) => s.command === c.command)) }
    const failures = [...(suiteOk ? [] : integrationFailures(m, 'the integration head')), ...checksFailures(own)]
    const passed = failures.length === 0
    const record = gatePath(xc.repo, xc.effort, xc.execution, target, head)
    writeJson(record, { target, head_sha: head, base: where.base, passed, measurement: m, superseded, failures })
    xc.log.append('gate', { target, head_sha: head, passed, checks: digest })
    // A red goal line fails no gate: only the criterion checks do. A gate that passed hands on what its lines draw.
    const requests = recordGoal(xc, tree, { goal, target, head, ran: new Map((Array.isArray(m.checks) ? m.checks : []).map((c) => [c.command, c.status === 'passed'])) })
    if (passed) return { ...passedAt(xc, target, head, true, record), requests }
    const said = failures.map((f) => f.claim).join('; ') + ' (the measurement: ' + record + ')'
    const { stops } = recordAll(xc, [suiteOk ? escalated(target, 'fails_on_integration', said) : escalated(target, 'fails_full_suite', said)])
    return { ok: true, status: 'done', target, head_sha: head, ran: true, passed: false, review: '', record, stops }
  }, { sleep })
}
