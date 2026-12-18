// lib/boundaries/leaf-open.mjs — leaf-open, in-process: a slot, the integration
// branch and the leaf's branch and worktree, and what the round's dispatch takes from the records —
// its round, role, thread, owner, tier, permissions and thread brief.
//
// Design: docs/DESIGN.md#boundaries.

import { resolve } from 'node:path'

import { leafBriefOffloaded } from '../brief.mjs'
import { skip } from '../skips.mjs'
import { commandsOf } from '../gotchas.mjs'
import { changedFiles, integrationSteps } from '../integration.mjs'
import { readLog } from '../ledger.mjs'
import { offload } from '../offload.mjs'
import { prepare } from '../measure.mjs'
import { acquireAsync, withBranchLockAsync } from '../locks.mjs'
import { HOST_PROTECTED, hostProtected, rolePermissions, writesOf } from '../permissions.mjs'
import { isRound, withReturns } from '../resume.mjs'
import { loadRole, roleCommands } from '../roles.mjs'
import { branchOf, closePath, executionDir, git, isTestPath, posix, readJson, returnPath, reviewPath, revParse } from '../store.mjs'
import { leafFacts, tierOf } from '../tiers.mjs'
import { cycleOf, executorRole, normalizeNode, ownerOf, predecessorMoved, readTree, rebaseOwed } from '../tree.mjs'
import { causeOfTask } from '../reactions.mjs'
import { auditGap, greenRoundRole } from '../verdict.mjs'
import { commandsFor, escalated, message, recordAll } from './records.mjs'

const list = (v) => (Array.isArray(v) ? v : [])
const lines = (text) => String(text || '').split('\n').map((l) => l.trim()).filter(Boolean)
const latest = (entries, pred) => entries.reduce((found, e) => (pred(e) && (!found || e.seq > found.seq) ? e : found), null)

/** A lock not taken in time: the branch is being merged into, which is a wait, not a failure. */
const BUSY = Symbol('busy')

/** The message of lib/store.mjs's lock timeout, the one lock error that is a wait; any other is a fault. */
const LOCK_TIMEOUT = /^could not take the lock /

/**
 * `fn` under one integration branch's lock, waited for with an awaited `sleep`, held until what `fn`
 * returns settles; BUSY when the lock was not taken in time. A throw inside `fn` stays a throw.
 */
async function underLock(xc, branch, fn, sleep) {
  let thrown = null
  let out
  try {
    out = await withBranchLockAsync(xc.repo, xc.effort, branch, async () => {
      try {
        return await fn()
      } catch (err) {
        thrown = err
        return null
      }
    }, sleep ? { sleep } : {})
  } catch (err) {
    if (!LOCK_TIMEOUT.test(String(err && err.message))) throw err
    return BUSY
  }
  if (thrown) throw thrown
  return out
}

/** What one earlier round left on disk: its stored return's status, its close and its review record. */
function roundRecords(xc, leafId, d) {
  if (!d) return { status: '', close: null, review: null }
  const execution = d.execution || xc.execution
  const ret = readJson(returnPath(executionDir(xc.repo, xc.effort, execution), d.dispatch))
  let review = null
  for (let n = 1, rec; (rec = readJson(reviewPath(xc.repo, xc.effort, execution, leafId, n))); n++) {
    if (rec.round === d.round) review = rec
  }
  return {
    status: (ret && ret.status) || '',
    close: readJson(closePath(xc.repo, xc.effort, execution, leafId, d.role, d.round)),
    review,
  }
}

/**
 * Pure. The findings recorded as messages for `leaf`, as the open set `greenRoundRole` reads: one
 * that went to the cycle's test session is a `tests` finding.
 */
function recordedOpen(events, leaf, cycle) {
  const tests = 'producer:' + (cycle[0] || leaf.id)
  return events.filter((e) => e.kind === 'message' && e.node === leaf.id)
    .flatMap((m) => list(m.payload && m.payload.findings).map((f) => ({ ...f, remedy: m.thread === tests ? 'tests' : 'code' })))
}

/**
 * The role a round of `leaf` goes to (docs/DESIGN.md#rigor). An audit's goes to the cycle's test
 * session from the first measurement whose tests let an applied mutation through; a green's later
 * round by `greenRoundRole` over the round before (a test round whose failures went back to the test
 * session records no `tests_ready`, so the test session keeps the green; one that goes on to review
 * or the implementer has the implementer next, unless its review left only test findings);
 * a review that escalated and whose stop the session retried counts as a fix's; every
 * other round to the leaf's executor. A green's first round goes by `greenRoundRole` over the
 * findings already recorded for it (`recorded`).
 * The round before is read from its close record, the fields leaf-close routed that round's failures by.
 * The round a `consolidate` message is recorded for is the cycle's test session's, on either; a
 * round a rebase is still owed (`rebase`) is a green's implementer's.
 */
function roundRole(xc, leaf, round, byRound, journal, recorded, events, rebase) {
  const consolidating = events.some((e) => e.kind === 'message' && e.node === leaf.id && e.msg === 'consolidate' && e.round === round)
  if (consolidating && (leaf.role === 'green' || leaf.role === 'audit')) return 'test-author'
  // A conflict's rebase concludes a merge of the code its tip writes: the green's implementer's.
  if (rebase && leaf.role === 'green') return 'implementer'
  if (leaf.role === 'audit') {
    return auditGap(journal.filter((e) => e.kind === 'verify-observed' && e.node === leaf.id)) ? 'test-author' : 'auditor'
  }
  if (leaf.role !== 'green') return executorRole(leaf)
  if (round === 1) return greenRoundRole({ review: { next: 'fix', open: recorded } })
  const before = byRound(round - 1)
  const prev = roundRecords(xc, leaf.id, before)
  // A round after a review that escalated opens only once the session released that stop by retry:
  // its open set then routes as a fix's would.
  const review = prev.review && prev.review.next === 'escalate' ? { ...prev.review, next: 'fix' } : prev.review
  return greenRoundRole({ close: before ? { role: before.role, status: prev.status, ...(prev.close || {}) } : null, review })
}

/**
 * The files a green's own commits changed since its red's head, outside the cycle's tests: what the
 * cycle's test session may not read (docs/DESIGN.md#conversations).
 */
function greenSource(xc, nodes, cycle) {
  const at = cycle.findIndex((m) => nodes.get(m).role === 'green')
  const red = at > 0 ? revParse(xc.repo, 'refs/heads/' + branchOf(xc.effort, cycle[at - 1])) : ''
  const green = at > 0 ? revParse(xc.repo, 'refs/heads/' + branchOf(xc.effort, cycle[at])) : ''
  if (!red || !green) return []
  const r = git(xc.repo, ['log', '--no-merges', '--name-only', '--format=', red + '..' + green])
  return r.ok ? [...new Set(lines(r.stdout))].filter((p) => !isTestPath(p)) : []
}

/**
 * Pure. The `retried` message a new round of `id` owes its thread, or null. A thread this execution
 * dispatched before is resumed, and a resumed call must deliver something: once the session released
 * the leaf's stop (`replanned {reason: 'retry_escalated'}`), or a relaunch cleared its fault (`state`,
 * the execution's log: a fault holds its node only in the run that recorded it), after the thread's
 * latest return, the round tells the session why it resumes — the released stop's reason and the text
 * of every note left on the leaf since that stop or the thread's latest return, whichever is later,
 * so a note an earlier round was told is never told again. A thread new to this execution starts a
 * fresh session on its brief, and owes nothing.
 */
function retriedRecord({ id, thread, round, execution, events, state, back }) {
  const calls = new Set(events.filter((e) => e.kind === 'dispatched' && e.execution === execution && e.thread === thread).map((e) => e.dispatch))
  if (calls.size === 0) return null
  const since = Math.max(0, ...back.filter((e) => calls.has(e.dispatch)).map((e) => e.seq))
  const retry = latest(events, (e) => e.kind === 'replanned' && e.node === id && e.reason === 'retry_escalated' && e.seq > since)
  const faults = state.filter((e) => e.kind === 'fault' && e.node === id && e.seq > since).sort((x, y) => x.seq - y.seq)
  if (!retry && !faults.length) return null
  const retried = retry && latest(events, (e) => (e.kind === 'escalated' || e.kind === 'parked') && e.node === id && e.seq < retry.seq)
  const fault = faults.at(-1)
  const stop = latest([retried, fault].filter(Boolean), () => true)
  // Each relaunch since the return cleared one fault: the session is told every one, from the first.
  const from = Math.max(!stop ? 0 : stop === fault ? faults[0].seq : stop.seq, since)
  const notes = events.filter((e) => e.kind === 'noted' && e.node === id && e.seq > from).map((e) => String(e.text || ''))
  const reason = !stop ? '' : stop.kind === 'parked' ? stop.return
    : stop === fault ? [...new Set(faults.map((f) => String(f.detail || '')))].join(' / ') : stop.reason
  return message(id, thread, 'retried', { reason: reason || '', notes }, round)
}

/**
 * Pure. The `notes` message a new round of `id` owes a thread this execution has not dispatched:
 * every `noted` text on the leaf newer than its latest dispatch of any execution, the notes no
 * session of it has seen. A thread this execution dispatched gets `retried` instead.
 */
function notesRecord({ id, thread, round, execution, events }) {
  if (events.some((e) => e.kind === 'dispatched' && e.execution === execution && e.thread === thread)) return null
  const seen = Math.max(0, ...events.filter((e) => e.kind === 'dispatched' && e.node === id).map((e) => e.seq))
  const notes = events.filter((e) => e.kind === 'noted' && e.node === id && e.seq > seen).map((e) => String(e.text || ''))
  return notes.length ? message(id, thread, 'notes', { notes }, round) : null
}

/** Pure. The `skip` a producer's first round on `leaf` owes for the evidence block its brief no longer carries, or null. */
function evidenceCut(events, leaf, role) {
  if (role !== 'implementer' && role !== 'test-author') return null
  if (events.some((e) => e.kind === 'skip' && e.node === leaf.id && e.check === 'evidence_block')) return null
  return skip(leaf.id, 'evidence_block', [...list(leaf.ground), ...list(leaf.expects)])
}

/**
 * The `predecessor_moved` message a new round of cycle member `id` owes `thread`, or null: owed
 * once its predecessor moved since the member's latest round (`predecessorMoved`), whose new head
 * leaf-open has just merged into the member's branch, with the files between the two heads.
 */
function movedRecord(xc, { id, nodes, thread, round, events }) {
  const mine = latest(events, (e) => isRound(e) && e.node === id)
  const moved = mine && predecessorMoved(nodes, events, id, mine.seq)
  return moved ? message(id, thread, 'predecessor_moved', { node: moved.node, head: moved.to, files: changedFiles(xc.repo, moved.from, moved.to) }, round) : null
}

/**
 * What `leaf`'s role may write now (`writesOf`), when its revision in force at the latest write to its
 * branch — its latest round, or the latest `recut` message — let it write something else; '' otherwise.
 */
function ruleMoved(xc, events, leaf) {
  const mark = latest(events, (e) => e.node === leaf.id && (isRound(e) || (e.kind === 'message' && e.msg === 'recut')))
  const then = mark && latest(readLog(xc.repo, xc.effort, 'nodes').entries, (l) => l.kind === 'node' && l.node && l.node.id === leaf.id && l.seq < mark.seq)
  if (!then) return ''
  const rev = normalizeNode(then.node)
  const writes = writesOf(executorRole(leaf), leaf)
  return writesOf(executorRole(rev), rev) === writes ? '' : writes
}

/**
 * Open one round of a leaf of the execution `xc` (`executionContext`). A new round on a thread this
 * execution dispatched before, after the session released the leaf's stop, records the `retried`
 * message that round delivers; a new round on a thread this execution never dispatched records the
 * `notes` message that round delivers.
 *
 * @param {object} xc
 * @param {{node: string, named?: object, sleep?: (ms: number) => Promise<void>}} args
 *   `named` the tier rows the user named; `sleep` paces every lock wait, so a wait never stops the event loop
 * @returns {Promise<object>} `{status: 'opened', role, thread, owner, round, reopened, fresh, tier, facts, permissions,
 *   cwd, brief, brief_parts, base_sha, head_sha, branch, salvaged}`; `{status: 'no_slot' | 'busy',
 *   held_by}`; `{status: 'stopped', stops}` once `open_refused` is recorded
 * @throws when `node` is not a leaf of the live tree or the execution has no envelope: the caller's bug
 */
export async function leafOpen(xc, { node: id, named = {}, sleep } = {}) {
  const tree = readTree(xc.repo, xc.effort)
  const leaf = tree.nodes.get(id)
  if (!leaf || leaf.kind !== 'leaf') throw new Error('no live leaf ' + JSON.stringify(id) + ' in effort ' + xc.effort)
  const env = xc.envelope()
  if (!env) throw new Error('execution ' + xc.execution + ' has no envelope: preflight writes it first')
  const refuse = (detail) => ({ status: 'stopped', stops: recordAll(xc, [escalated(id, 'open_refused', detail)]).stops })

  const got = await acquireAsync(xc.repo, { effort: xc.effort, execution: xc.execution, node: id, waitMs: 0 }, sleep ? { sleep } : {})
  if (!got.ok) {
    if (got.reason === 'invalid') return refuse(got.error)
    return { status: got.reason, held_by: list(got.held_by).map((h) => ({ node: h.node || '', status: h.status || '' })) }
  }

  const parent = ownerOf(tree.nodes, id)
  const parentBranch = branchOf(xc.effort, parent)
  const cycle = cycleOf(tree.nodes, id)
  const existed = Boolean(revParse(xc.repo, 'refs/heads/' + branchOf(xc.effort, id)))
  const groups = [...tree.nodes].filter(([, n]) => n.kind === 'group').map(([a]) => a)
  // Every worktree git runs on the offload worker, under the branch's lock: `git worktree` takes
  // seconds a call on a checkout with many worktrees, and the main thread carries every live stream.
  for (const step of integrationSteps(parent, xc.effort, { groups })) {
    const done = await underLock(xc, step.branch, () =>
      offload('integration.mjs', 'ensureOne', [xc.repo, xc.effort, step.at, step.parent, env], { label: 'the integration branch ' + step.branch }), sleep)
    if (done === BUSY) return { status: 'busy', held_by: [] }
    if (!done.ok) return refuse(done.error)
  }
  // The cut reads the parent's head under its lock: a merge-batch bisecting into the parent moves
  // that head through unverified states, and none of them is a base. A green or an audit is cut
  // from its cycle predecessor's head (red is held, never merged alone). A round a `rebase` message
  // still waits for (`rebaseOwed`: none opened for it has returned) keeps a conflicting refresh for its
  // producer (docs/DESIGN.md#the-judge).
  const waits = rebaseOwed(withReturns(xc.repo, xc.effort, tree.events, id), id)
  const rebase = Boolean(waits)
  const rounds = tree.events.filter((e) => isRound(e) && e.node === id)
  const state = readLog(xc.repo, xc.effort, 'state:' + xc.execution).entries
  const back = state.filter((e) => e.kind === 'returned' && e.status === 'returned')
  const returned = new Set(back.map((e) => e.dispatch))
  const open = latest(rounds, (e) => e.execution === xc.execution && !returned.has(e.dispatch))
  const round = open ? open.round : Math.max(0, ...rounds.map((e) => (Number.isInteger(e.round) ? e.round : 0))) + 1
  // A reopened round keeps the branch its call is working on.
  const writes = existed && !open ? ruleMoved(xc, tree.events, leaf) : ''
  const made = await underLock(xc, parentBranch, () => {
    const at = cycle.indexOf(id)
    let from = revParse(xc.repo, 'refs/heads/' + parentBranch)
    const predBranch = at > 0 ? branchOf(xc.effort, cycle[at - 1]) : ''
    if (at > 0) {
      from = revParse(xc.repo, 'refs/heads/' + predBranch)
      if (!from) return { ok: false, error: cycle[at - 1] + ' has no branch to cut ' + id + ' from' }
    }
    return offload('integration.mjs', 'ensureLeaf', [xc.repo, xc.effort, id, { from, parentBranch, predBranch, cycleMember: at > 0, rebase, cutting: !open, writes }], { label: 'the worktree of ' + id })
  }, sleep)
  if (made === BUSY) return { status: 'busy', held_by: [] }
  if (!made.ok) return refuse(made.error)
  // The branch was cut again: the leaf's own thread is told where its earlier work is kept.
  if (made.cut) recordAll(xc, [message(id, (executorRole(leaf) === 'auditor' ? 'auditor:' : 'producer:') + id, 'recut', made.cut, round)])
  const byRound = (n) => latest(rounds, (e) => e.round === n)
  const journal = readLog(xc.repo, xc.effort, 'journal:' + xc.execution).entries

  // A file under a folder the host keeps agents from writing is the session's to make: the leaf stops
  // before any producer round until the branch holds it, and once every file it expects is made so,
  // its work is measured as it stands, with no producer.
  const protectedPaths = list(leaf.expects).filter(hostProtected)
  const changed = protectedPaths.length ? new Set(changedFiles(xc.repo, made.base, made.head)) : new Set()
  const unmade = protectedPaths.filter((p) => !changed.has(posix(p).replace(/^[.][/]/, '')))
  if (!open && unmade.length) {
    const detail = unmade.join(', ') + ' is under ' + HOST_PROTECTED.join(', ') + ', which the host keeps every agent from writing: ' +
      'make it on ' + branchOf(xc.effort, id) + ' in ' + resolve(made.worktree) + ', commit it, then retry'
    return { status: 'stopped', stops: recordAll(xc, [escalated(id, 'session_write', detail)]).stops }
  }
  const sessionOnly = !open && protectedPaths.length > 0 && protectedPaths.length === list(leaf.expects).length
  const role = open ? open.role : sessionOnly ? '' : roundRole(xc, leaf, round, byRound, journal, recordedOpen(tree.events, leaf, cycle), tree.events, rebase)
  const testRound = role === 'test-author' && (leaf.role === 'green' || leaf.role === 'audit')
  const owner = testRound ? cycle[0] || id : id
  const thread = open ? open.thread : role === 'auditor' ? 'auditor:' + id : role ? 'producer:' + owner : ''

  const commands = commandsOf(xc.repo, xc.effort)
  const cwd = resolve(made.worktree)
  const brief = await leafBriefOffloaded(xc.repo, xc.effort, owner, { role: testRound ? 'test-author' : role || undefined, worktree: cwd, commands, evidence: role === 'auditor' })
  const salvaged = existed && made.head !== made.base && !rounds.some((e) => e.execution === xc.execution)
  const opened = {
    status: 'opened', role, thread, owner, round, reopened: Boolean(open), fresh: '', tier: null, permissions: null, cwd,
    brief: brief.text, brief_parts: brief.parts, base_sha: made.base, head_sha: made.head, branch: made.branch, salvaged,
  }
  if (!role) return opened
  // The round works in a prepared tree, as its brief says: the established setup runs in the
  // worktree first, and a tree it cannot prepare stops the leaf on the setup's own outcome.
  const given = commandsFor(xc)
  if (given.setup || Object.keys(given.setupByPath).length) {
    const ready = await prepare({ worktree: cwd, ...given })
    if (ready.stop_reason !== 'completed') {
      const kind = (ready.error && ready.error.kind) || 'setup_failed'
      return { status: 'stopped', stops: recordAll(xc, [escalated(id, kind, (ready.error && ready.error.message) || ready.notes || '')]).stops }
    }
  }
  // A reopened round's call is resumed as it was started; only a new round delivers a message.
  const owed = open ? [] : [
    retriedRecord({ id, thread, round, execution: xc.execution, events: tree.events, state, back }) ||
      notesRecord({ id, thread, round, execution: xc.execution, events: tree.events }),
    made.cut ? null : movedRecord(xc, { id, nodes: tree.nodes, thread, round, events: tree.events }),
    evidenceCut(tree.events, leaf, role),
  ].filter(Boolean)
  if (owed.length) recordAll(xc, owed)

  const loaded = loadRole(role)
  if (!loaded.ok) throw new Error(loaded.error.message)
  // A raise renews the session whose round cleared nothing; a round on another thread did not fail.
  const before = byRound(round - 1)
  const prev = roundRecords(xc, id, before)
  const raised = Boolean(before) && before.thread === thread &&
    ((prev.close && prev.close.raise === true) || (prev.review && prev.review.raise === true))
  const threadTier = latest(tree.events, (e) => e.kind === 'dispatched' && e.thread === thread)
  const entry = tree.nodes.get(owner)
  const rule = { role, leaf: entry, declared: entry.dispatch.producer, named }
  // A task written for a cause opens on the cause's rung: one step above the tier its asker's rounds
  // ran on, in a fresh session, when the cause is returning; its record names the cause either way,
  // and names what chose its tier only when the rung did.
  const cause = !open && !raised && !threadTier ? causeOfTask(tree.nodes, tree.events, owner) : null
  const asked = cause && cause.returning ? latest(tree.events, (e) => e.kind === 'dispatched' && e.node === cause.asker) || tierOf(rule) : null
  const chosen = open ? tierOf({ role, resumed: open })
    : asked ? tierOf({ ...rule, raisedFrom: asked, raisedBy: 'cause:' + cause.key })
      : tierOf({ ...rule, raisedFrom: raised ? (threadTier || tierOf(rule)) : null })
  const tier = cause ? { ...chosen, cause: cause.key } : chosen

  // What the round may not read goes on its `dispatched` line too: leaf-close reads it there.
  const denyRead = testRound ? greenSource(xc, tree.nodes, cycle) : []
  const permissions = rolePermissions({
    writes: writesOf(role, leaf),
    resolves: rebase ? list(waits.payload && waits.payload.paths) : [],
    commands: roleCommands(loaded.role, commands, leaf),
    denyRead,
  })
  return { ...opened, fresh: raised || asked ? 'raised' : '', tier, facts: leafFacts(entry), permissions, deny_read: denyRead }
}
