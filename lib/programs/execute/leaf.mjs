// lib/programs/execute/leaf.mjs — one leaf of an execution, driven until it is approved, stopped,
// requeued or routed: its rounds through leaf-open, the producer's dispatch and leaf-close, the
// investigator once per execution, the review loop with a fresh reviewer each round, and the
// convergence ruling rulingDue asks for before a round that answers a send-back.
//
// Design: docs/DESIGN.md#executors-and-review.

import { rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { leafClose, recordCommands, routeOf } from '../../boundaries/leaf-close.mjs'
import { pausedNow } from '../../boundaries/execution.mjs'
import { leafOpen } from '../../boundaries/leaf-open.mjs'
import { convergenceRuling, flipsPark, leafReview, reviewResumed, reviewUnits } from '../../boundaries/leaf-review.mjs'
import { producerLoop } from '../../boundaries/loop-guard.mjs'
import { dispatchFailed, escalated, faultRecords, recordAll } from '../../boundaries/records.mjs'
import { guidanceOf, leafBriefOffloaded, workDigest, workMoved } from '../../brief.mjs'
import { convergenceBrief, investigatorBrief, reviewerBrief } from '../../briefs/execute.mjs'
import { commandsOf } from '../../gotchas.mjs'
import { changedFiles } from '../../integration.mjs'
import { executionsOf, readLog } from '../../ledger.mjs'
import { requestOf } from '../../reactions.mjs'
import { isRound, measureFirst, retriedReviewStop, withReturns } from '../../resume.mjs'
import { reviewDelta } from '../../review-delta.mjs'
import { ROOT_ID, blobsAt, branchOf, closePath, executionDir, git, readConfig, readJson, rethrowHung, returnPath, revParse, reviewPath, worktreeOf } from '../../store.mjs'
import { leafFacts, tierOf } from '../../tiers.mjs'
import { voidedAt } from '../../keys.mjs'
import { executorRole, ownerOf, predecessorMoved, readTree, rebaseOwed } from '../../tree.mjs'
import { unruledUnit } from '../../verdict.mjs'
import { dispatch, dispatchJudge, step, stepped, threadOf } from '../common.mjs'
import { rulingDue } from '../converge.mjs'
import { readUnit } from './read.mjs'

const SCHEMA = { implementer: 'producer', 'test-author': 'producer', auditor: 'auditor' }

const list = (v) => (Array.isArray(v) ? v : [])
const latest = (entries, pred) => entries.reduce((found, e) => (pred(e) && (!found || e.seq > found.seq) ? e : found), null)

/** Pure. A round thread's owner: the node its name carries (`producer:<red>` is the red's). */
const threadOwner = (thread) => thread.slice(thread.indexOf(':') + 1)

/** Pure. Whether every open entry of a review is a unit its reviewer left unruled: the reviewer's miss, no producer's. */
const unruledOnly = (open) => list(open).length > 0 && list(open).every(unruledUnit)

/** Record a fault on `id`. */
function fault(xc, id, channel, detail) {
  const tree = readTree(xc.repo, xc.effort)
  const state = readLog(xc.repo, xc.effort, 'state:' + xc.execution).entries
  recordAll(xc, faultRecords(id, channel, detail, { nodes: tree.nodes, events: tree.events, state }))
}

/**
 * Pure. Whether leaf `id` at revision `rev` is what the plan that answered `earlier`, a refusal of
 * node `earlier.node` at revision `earlier.rev`, made of it: that node revised since, or a node
 * created by the plan that first revised it after. One plan's node lines are one append, so their
 * seqs run unbroken; its events take the seqs after them, so two plans never touch.
 */
export function splitOf(lines, earlier, id, rev) {
  if (id === earlier.node) return rev > earlier.rev
  const seqsOf = (n) => lines.filter((l) => l.node && l.node.id === n).map((l) => l.seq).sort((a, b) => a - b)
  const answer = seqsOf(earlier.node).find((s) => s > earlier.rev)
  const born = seqsOf(id)[0]
  if (answer === undefined || born === undefined) return false
  const written = new Set(lines.map((l) => l.seq))
  for (let s = Math.min(born, answer); s <= Math.max(born, answer); s++) if (!written.has(s)) return false
  return true
}

/**
 * A dispatch of `id` refused because its brief, led by a part of the leaf's own work, is past what its
 * model can read (`brief_too_large`, owner `work`): the leaf holds more than one agent can read, so its
 * folder's planner splits it (a `does_not_fit` request, the refusal its text), or, in a folder the user wrote,
 * the run rewrites its tasks (`recomposeFolder`). A relaunch builds the brief again and meets the same refusal until a plan
 * revises the leaf. Each refusal is journaled with the leaf's revision, folder, part and bytes
 * (`too-large:<id>:<rev>`), and the effort's journals are what an earlier refusal is read from: a leaf the
 * split of an earlier refused one made (`splitOf`) refused on the same part again escalates
 * `replan_not_converging`, since the planner's split left the part as it was.
 */
async function tooLarge(ctx, xc, id, done) {
  const nodes = readTree(xc.repo, xc.effort).nodes
  const folder = ownerOf(nodes, id)
  const rev = (nodes.get(id) || {}).seq || 0
  const lines = readLog(xc.repo, xc.effort, 'nodes').entries
  const earlier = executionsOf(xc.repo, xc.effort).flatMap((x) => readLog(xc.repo, xc.effort, 'state:' + x).entries)
    .filter((e) => e.kind === 'step' && /(^|\/)too-large:/.test(e.key) && e.value && e.value.part === done.part && splitOf(lines, e.value, id, rev))
    .sort((a, b) => a.seq - b.seq)
  await step(ctx, 'too-large:' + id + ':' + rev, () => ({ node: id, rev, folder, part: done.part, bytes: done.bytes }))
  if (earlier.length) {
    const was = earlier[earlier.length - 1].value
    recordAll(xc, [escalated(id, 'replan_not_converging', done.message + '; the planner of ' + folder + ' was asked to split ' + was.node +
      ' when the same part held ' + was.bytes + ' bytes, and its plan left it past what its model can read')])
    return { outcome: 'stopped' }
  }
  return { outcome: 'route', route: { to: 'planner', folder, request: requestOf(id, { kind: 'does_not_fit', text: done.message }) } }
}

/**
 * What a dispatch of `id` labelled `label` that failed ends the leaf on: a brief refused for a part of
 * the leaf's own work goes to its planner (`tooLarge`); any other failure is recorded
 * (`dispatchFailed`), the user's escalation stopping the leaf and a fault holding it.
 */
async function failedOn(ctx, xc, id, label, done) {
  if (done.cause === 'brief_too_large' && done.owner === 'work') return tooLarge(ctx, xc, id, done)
  const tree = readTree(xc.repo, xc.effort)
  const state = readLog(xc.repo, xc.effort, 'state:' + xc.execution).entries
  const records = dispatchFailed(id, label, done, { nodes: tree.nodes, events: tree.events, state })
  recordAll(xc, records)
  return { outcome: records[0].kind === 'escalated' ? 'stopped' : 'faulted' }
}

/**
 * The latest round of `id` this execution dispatched: its record, whether its call returned, and its
 * close record (null while it was never closed), or null before the first.
 */
function lastRound(xc, id) {
  const entries = xc.log.entries()
  const d = latest(entries, (e) => isRound(e) && e.node === id)
  if (!d) return null
  return {
    d,
    returned: entries.some((e) => e.kind === 'returned' && e.dispatch === d.dispatch && e.status === 'returned'),
    close: readJson(closePath(xc.repo, xc.effort, xc.execution, id, d.role || 'none', d.round)),
  }
}

/** The latest review record of round `round` of `id` in this execution, or `{}`. */
function lastReview(xc, id, round) {
  let last = {}
  for (let n = 1, rec; (rec = readJson(reviewPath(xc.repo, xc.effort, xc.execution, id, n))); n++) {
    if (rec.round === round) last = rec
  }
  return last
}

/** The head the latest review record of round `round` of `id` in this execution judged, or ''. */
const reviewedAt = (xc, id, round) => lastReview(xc, id, round).head_sha || ''

/** A round's facts as its first open recorded them: its base and the head it opened on. */
function openedAt(ctx, id, round) {
  const rec = stepped(ctx, (e) => e.key === 'opened:' + id + ':' + round)[0]
  return rec ? rec.value : { base_sha: '', head_sha: '' }
}

/**
 * The round a dispatched record names, as leaf-close and the review take it: its dispatch the one
 * whose return its close read, '' once it was closed again over commits made by hand.
 */
function roundFrom(ctx, id, d, close = null) {
  const at = openedAt(ctx, id, d.round)
  const dispatch = close && typeof close.dispatch === 'string' ? close.dispatch : d.dispatch
  return { role: d.role, round: d.round, thread: d.thread, owner: threadOwner(d.thread), dispatch, base_sha: at.base_sha, head_before: at.head_sha }
}

/**
 * Whether the work round `d` was briefed on is no longer what its producer would be briefed on now
 * (`workMoved`): its return, close and review answered another brief, so the leaf's next round
 * opens on the new one rather than going on from them. A record with no parts compares nothing.
 */
async function briefMoved(xc, d) {
  if (!d.brief_parts || Object.keys(d.brief_parts).length === 0) return false
  const now = await leafBriefOffloaded(xc.repo, xc.effort, threadOwner(d.thread), { role: d.role, worktree: d.cwd || xc.repo, commands: commandsOf(xc.repo, xc.effort), evidence: d.role === 'auditor' })
  return workMoved(d.brief_parts, now.parts).length > 0
}

const closeArgs = (id, r) => ({ node: id, role: r.role, round: r.round, thread: r.thread, dispatch: r.dispatch, head_before: r.head_before, base_sha: r.base_sha })

const investigating = new WeakMap()

/** Remove a throwaway worktree, dirty or not, and what is left of its folder. */
function dropWorktree(repo, path) {
  git(repo, ['worktree', 'remove', '--force', path])
  rmSync(path, { recursive: true, force: true })
  git(repo, ['worktree', 'prune'])
}

/**
 * The investigator's one dispatch of this execution, in a throwaway worktree at the execution's
 * base; every leaf that asks while it runs, or after, gets the same call.
 */
function investigate(ctx, xc) {
  if (!investigating.has(ctx.log)) {
    investigating.set(ctx.log, (async () => {
      const env = xc.envelope() || {}
      const path = join(xc.repo, '.claude', 'worktrees', 'investigate-' + xc.effort + '-' + xc.execution)
      dropWorktree(xc.repo, path)
      const made = git(xc.repo, ['worktree', 'add', '--detach', path, env.base_sha || 'HEAD'])
      if (!made.ok) throw new Error('the investigator worktree could not be made: ' + made.stderr.trim())
      try {
        const brief = investigatorBrief({
          worktree: resolve(path), known: commandsOf(xc.repo, xc.effort), guidance: guidanceOf(xc.repo, { config: readConfig(xc.repo) }),
        })
        return await dispatch(ctx, { role: 'investigator', schema: 'investigator', thread: 'investigator', node: env.root || ROOT_ID, brief, cwd: resolve(path) })
      } finally {
        dropWorktree(xc.repo, path)
      }
    })())
  }
  return investigating.get(ctx.log)
}

/**
 * The convergence ruling `rulingDue` asks for before the next round of `id` opens, over every round
 * of the leaf sent back since its loop was voided, whatever sent it back: a fresh ruler on
 * `ruler:converge:<id>:<n>`, `n` the round it rules on, guarded so it never rules from a session
 * that produced the loop's work, handed the loop inline, then convergence-ruling. A relaunch replays
 * a ruling that returned and resumes one cut off; the loop spans executions, so a `converging`
 * ruling an earlier execution returned on it stands. A round is never ruled twice. A leaf whose
 * rounds already flip (`flipsPark`) is parked before any ruling: no ruler decides what the records
 * show. Returns the leaf's outcome, a failed dispatch's as `failedOn` gives it, the route of rung 3
 * to its folder's author on `not_converging`, or '' when the loop goes on.
 */
async function ruleLoop(ctx, xc, { id }) {
  const tree = readTree(xc.repo, xc.effort)
  if (flipsPark(xc, { node: id, tree })) return 'stopped'
  const leaf = tree.nodes.get(id)
  const since = voidedAt(tree.nodes, tree.events, id, 'loop')
  const loop = producerLoop(tree.events, id, since)
  const n = rulingDue(loop)
  if (!n) return ''
  const thread = 'ruler:converge:' + id + ':' + n
  const mine = tree.events.filter((e) => e.kind === 'dispatched' && e.node === id && (e.seq || 0) > since)
  const ruled = mine.find((e) => e.execution && e.execution !== xc.execution && String(e.thread).endsWith(thread) &&
    (readJson(returnPath(executionDir(xc.repo, xc.effort, e.execution), e.dispatch)) || {}).ruling === 'converging')
  if (ruled) return ''
  const judge = threadOf(ctx, { role: 'ruler', node: id, thread })
  const producers = mine.filter((e) => Object.hasOwn(SCHEMA, e.role)).map((e) => ({ session: e.session, thread: e.thread }))
  const done = await dispatchJudge({
    producer: producers,
    judge: { session: judge.session, thread: judge.key },
    run: () => dispatch(ctx, {
      role: 'ruler', schema: 'ruler_convergence', thread, node: id, round: n, cwd: resolve(worktreeOf(xc.repo, xc.effort, id)),
      brief: convergenceBrief({ leaf, loop }),
    }),
  })
  if (done.status !== 'returned') return failedOn(ctx, xc, id, 'the convergence ruling ' + (done.dispatch || thread), done)
  const out = convergenceRuling(xc, { node: id, round: n, dispatch: done.dispatch, loop })
  if (out.decision.next === 'route') return { outcome: 'route', route: { to: 'planner', folder: ownerOf(tree.nodes, id), request: out.request } }
  return out.decision.next === 'held' ? 'faulted' : ''
}

/**
 * The review of round `r` of `id`: a fresh reviewer per review round, guarded so it never judges
 * its producer's session, then leaf-review. A review whose open set is only units its reviewer left
 * unruled goes to the next fresh reviewer, not to the producer, until a unit is missed twice
 * (`missedAgain`). A reviewer from before a retry voided the leaf's rulings never goes on: the user's word asks a
 * fresh one. Returns the leaf's outcome (a failed dispatch's as `failedOn` gives it), or '' when a
 * fix round or the cycle's consolidation round follows.
 */
async function review(ctx, xc, { id, r, seen }) {
  const tree = readTree(xc.repo, xc.effort)
  const leaf = tree.nodes.get(id)
  const reviewers = xc.log.entries().filter((e) => e.kind === 'dispatched' && e.node === id && e.role === 'reviewer')
  const numberOf = (e) => Number(String(e.thread).split(':').pop()) || 0
  // The round's latest reviewer goes on while it is in flight or judged the head as it stands; one
  // that judged a head commits made by hand have since moved is done, and a fresh one follows.
  const at = latest(reviewers, (e) => e.round === r.round)
  const judged = at ? readJson(reviewPath(xc.repo, xc.effort, xc.execution, id, numberOf(at))) : null
  const stands = at && at.seq > voidedAt(tree.nodes, tree.events, id, 'ruling') &&
    (!judged || judged.head_sha === revParse(xc.repo, 'refs/heads/' + branchOf(xc.effort, id)))
  let n = stands ? numberOf(at) : Math.max(0, ...reviewers.map(numberOf)) + 1
  const close = readJson(closePath(xc.repo, xc.effort, xc.execution, id, r.role || 'none', r.round)) || {}
  const ret = (r.dispatch && readJson(returnPath(xc.dir, r.dispatch))) || {}
  const cwd = resolve(worktreeOf(xc.repo, xc.effort, id))
  const brief = await leafBriefOffloaded(xc.repo, xc.effort, r.owner, { role: r.role || undefined, worktree: cwd, commands: commandsOf(xc.repo, xc.effort), evidence: true })
  // A criterion is ruled against the work the leaf's own brief asks, whoever produced the round.
  const own = r.owner === id && r.role === executorRole(leaf) ? brief
    : await leafBriefOffloaded(xc.repo, xc.effort, id, { worktree: cwd, commands: commandsOf(xc.repo, xc.effort), evidence: true })
  const work = workDigest(own.parts)
  for (;;) {
    seen.review_rounds = n
    const prior = n > 1 ? readJson(reviewPath(xc.repo, xc.effort, xc.execution, id, n - 1)) : null
    const head = revParse(xc.repo, 'refs/heads/' + branchOf(xc.effort, id))
    // A later review reads what moved since the head the one before judged; over that same head (a
    // fresh reviewer for what the last one left unruled), the round's own span.
    const base = prior && prior.head_sha && prior.head_sha !== head ? prior.head_sha : r.base_sha
    const changed = changedFiles(xc.repo, base, head)
    // A unit the reviewer before left unruled is ruled now, the span it was in or not.
    const delta = reviewDelta(list(prior && prior.rulings), reviewUnits(leaf, {
      head, work, changed, blobs: blobsAt(xc.repo, head, changed), approved_failing: list(close.measurement && close.measurement.approved_failing),
      unruled: list(prior && prior.open).filter(unruledUnit).map((f) => String(f.id).slice('unit:'.length)),
    }))
    const thread = 'reviewer:' + id + ':' + n
    const producer = threadOf(ctx, { role: r.role, node: id, owner: r.owner, thread: r.thread })
    const judge = threadOf(ctx, { role: 'reviewer', node: id, thread })
    const done = await dispatchJudge({
      producer: { session: producer.session, thread: producer.key },
      judge: { session: judge.session, thread: judge.key },
      run: () => dispatch(ctx, {
        role: 'reviewer', schema: 'reviewer', thread, node: id, round: r.round, cwd,
        tier: tierOf({ role: 'reviewer', declared: leaf.dispatch.reviewer, named: ctx.named }), facts: leafFacts(leaf),
        brief: reviewerBrief({
          leaf, brief: brief.text, span: { base, head }, units: delta.rule.map((u) => u.unit), standing: delta.stand.map((u) => u.unit),
          producer: { status: String(ret.status || ''), concerns: list(ret.concerns), text: String(ret.text || '') },
          // A unit an earlier reviewer left unruled is among the units to rule, never a blocker to rule fixed.
          prior: list(prior && prior.open).filter((f) => !unruledUnit(f)).map((f) => ({
            id: f.id, severity: f.severity, claim: f.claim, evidence: f.evidence, failure_scenario: f.failure_scenario, remedy: f.remedy,
          })),
          rewritten: list(close.measurement && close.measurement.tests_rewritten).filter((f) => delta.rule.some((u) => u.unit === 'file:' + f)),
        }),
      }),
    })
    if (done.status !== 'returned') return failedOn(ctx, xc, id, 'the reviewer dispatch ' + (done.dispatch || thread), done)
    const out = leafReview(xc, { node: id, round: r.round, review_round: n, dispatch: done.dispatch, delta })
    if (out.decision.next === 'held') return 'faulted'
    if (out.decision.next === 'approve') return 'approved'
    if (out.decision.next === 'escalate') return 'stopped'
    // The approval owes the cycle's consolidation round: no loop to rule on, the round opens next.
    if (out.decision.reason === 'consolidate') return ''
    if (!unruledOnly((readJson(reviewPath(xc.repo, xc.effort, xc.execution, id, n)) || {}).open)) return ''
    n += 1
  }
}

/**
 * Drive one leaf of the execution `xc` (`executionContext`) through `ctx` (its `programContext`)
 * until it is approved, stopped, requeued, routed or faulted. A relaunch rebuilds where it stands
 * from the records: a round whose call returned but was never closed is closed, not dispatched
 * again; a round routed to its planner, the leaf unrevised since, is routed again; a round closed for
 * review, or for an unknown command, goes on from there; a round whose review loop
 * stopped and was retried opens the next round, its open findings waiting for it; anything else
 * opens the next round, which leaf-open reopens while its dispatch is unreturned. A throw inside
 * is a `program` fault on the leaf, but a hung git (`GitHung`), which rejects for the tick loop's
 * `git_hung` stop. It never rejects otherwise: a fault that cannot be recorded still ends the leaf `faulted`.
 *
 * @param {object} ctx the program's context
 * @param {object} xc the execution's boundary context
 * @param {{id: string}} leaf
 * @returns {Promise<{outcome: 'approved'|'stopped'|'requeue'|'route'|'faulted', round: number,
 *   review_rounds: number, salvaged: boolean, route?: object}>}
 */
/** Whether the session paused the execution: a leaf then dispatches no new round, and the run takes it up where it stood once resumed. */
const paused = (xc) => pausedNow(xc) > 0

export async function runLeaf(ctx, xc, { id }) {
  const seen = { round: 0, review_rounds: 0, salvaged: false }
  const end = (outcome, extra = {}) => ({ outcome, round: seen.round, review_rounds: seen.review_rounds, salvaged: seen.salvaged, ...extra })
  const ended = (o) => (typeof o === 'string' ? end(o) : end(o.outcome, o.route ? { route: o.route } : {}))
  try {
    let left = lastRound(xc, id)
    // Read from the effort's events on disk: the session's `retry` is appended outside the execution's log.
    const tree = readTree(xc.repo, xc.effort)
    const events = tree.events
    // A round routed to its folder's planner stays routed until a plan revises the leaf or the session
    // retries it: the leaf still where it was dispatched goes back to that planner, whatever run closed it.
    const unrevised = left && left.close && voidedAt(tree.nodes, events, id, 'step') < left.d.seq
    const route = unrevised ? routeOf(tree.nodes, left.close, left.close.dispatch ? readJson(returnPath(xc.dir, left.close.dispatch)) : null) : null
    if (route) {
      seen.round = left.d.round
      return end('route', { route })
    }
    // A round a merge sent — the judge's rebase, the integration's failures — waits for a round of its
    // own: nothing the last round left, its finished review included, is resumed past it.
    const owed = rebaseOwed(withReturns(xc.repo, xc.effort, events, id), id)
    const failing = latest(events, (e) => e.kind === 'message' && e.node === id && e.msg === 'failures' && (e.payload || {}).source === 'integration')
    if (left && [owed, failing].some((m) => m && m.round > left.d.round)) left = null
    const base = left ? openedAt(ctx, id, left.d.round).base_sha : ''
    const pending = measureFirst(xc.repo, xc.effort, xc.execution, events, id, base)
    const remeasure = Boolean(left && left.close && pending.round && pending.round.dispatch === left.d.dispatch && pending.commits.length > 0)
    // A round that answered work since replaced is not gone on from: the next round opens on the work
    // as it stands. Work a retry measures first is measured, and its review rules it on the new brief.
    if (!remeasure && left && (predecessorMoved(tree.nodes, events, id, left.d.seq) ||
      (voidedAt(tree.nodes, events, id, 'step') > left.d.seq && await briefMoved(xc, left.d)))) left = null
    // A review loop the session retried after its stop is over: its open findings wait for the
    // next round, which leaf-open opens with the `retried` message — unless the session committed
    // by hand over it first, or the round's close has since measured such commits (its head is no
    // longer the one the stopping review judged), or the review left open only units its reviewers
    // missed, which no producer can fix: then the loop goes on with a fresh reviewer.
    if (!remeasure && left && left.close && left.close.decision && left.close.decision.next === 'review' &&
      retriedReviewStop(events, id, left.d.round) && reviewedAt(xc, id, left.d.round) === left.close.head_sha &&
      !unruledOnly(lastReview(xc, id, left.d.round).open)) {
      reviewResumed(xc, { node: id, round: left.d.round })
      left = null
    }
    for (;;) {
      let r
      let closed
      if (left && left.returned && !left.close) {
        r = roundFrom(ctx, id, left.d)
        closed = await leafClose(xc, closeArgs(id, r))
      } else if (left && remeasure) {
        // The work on the branch is measured as it stands before any producer is asked to go on:
        // the round is closed again, with no return to read.
        r = { ...roundFrom(ctx, id, left.d), dispatch: '' }
        closed = await leafClose(xc, closeArgs(id, r))
      } else if (left && left.close && ['review', 'command_unknown'].includes(left.close.decision && left.close.decision.next)) {
        r = roundFrom(ctx, id, left.d, left.close)
        closed = { decision: left.close.decision, raise: left.close.raise, stops: [] }
      } else {
        if (paused(xc)) return end('requeue')
        const ruled = await ruleLoop(ctx, xc, { id })
        if (ruled) return ended(ruled)
        const opened = await leafOpen(xc, { node: id, named: ctx.named, sleep: ctx.sleep })
        if (opened.status === 'stopped') return end('stopped')
        // Opening waits for a slot: a pause that landed meanwhile still starts nothing.
        if (opened.status !== 'opened' || paused(xc)) return end('requeue')
        seen.salvaged = seen.salvaged || opened.salvaged
        const first = await step(ctx, 'opened:' + id + ':' + opened.round, () => ({ base_sha: opened.base_sha, head_sha: opened.head_sha }))
        r = { role: opened.role, round: opened.round, thread: opened.thread, owner: opened.owner, dispatch: '', base_sha: opened.base_sha, head_before: first.head_sha }
        seen.round = r.round
        // A new round of a leaf whose ground moved since it was planned is read first; a reopened one was.
        if (r.role && !opened.reopened) {
          const read = await readUnit(ctx, xc, { ids: [id], at: 'open', cwd: opened.cwd, head: opened.head_sha, thread: r.thread, round: r.round })
          if (read.outcome === 'failed') return end(read.escalated ? 'stopped' : 'faulted')
          if (read.route) return end('route', { route: read.route })
          if (read.results.some((x) => x.state === 'gone')) return end('stopped')
        }
        if (r.role) {
          const done = await dispatch(ctx, {
            role: r.role, schema: SCHEMA[r.role], thread: r.thread, node: id, owner: r.owner, round: r.round,
            threadBrief: opened.brief, briefParts: opened.brief_parts, tier: opened.tier, facts: opened.facts, permissions: opened.permissions, denyRead: opened.deny_read,
            cwd: opened.cwd, fresh: opened.fresh, renewOnPrompt: true, recordReads: true,
          })
          if (done.status !== 'returned') return ended(await failedOn(ctx, xc, id, 'the ' + r.role + ' dispatch ' + (done.dispatch || r.thread), done))
          r.dispatch = done.dispatch
        }
        closed = await leafClose(xc, closeArgs(id, r))
      }
      left = null
      seen.round = r.round
      if (closed.decision.next === 'command_unknown') {
        const established = await investigate(ctx, xc)
        if (established.status !== 'returned') return ended(await failedOn(ctx, xc, id, 'the investigator dispatch ' + (established.dispatch || 'investigator'), established))
        recordCommands(xc, { dispatch: established.dispatch })
        closed = await leafClose(xc, closeArgs(id, r))
      }
      const next = closed.decision.next
      if (next === 'approve') return end('approved')
      if (next === 'route') return end('route', { route: closed.route })
      if (next === 'review') {
        if (paused(xc)) return end('requeue')
        const outcome = await review(ctx, xc, { id, r, seen })
        if (outcome) return ended(outcome)
        continue
      }
      if (next === 'fix') continue
      return end(list(closed.stops).some((s) => s.status === 'held') ? 'faulted' : 'stopped')
    }
  } catch (err) {
    rethrowHung(err)
    try {
      fault(xc, id, 'program', 'the leaf unit threw: ' + (err && err.message ? err.message : String(err)))
    } catch {
      // The fault could not be recorded (the tree or the log refused): the leaf still ends faulted
      // here, so the program goes on with its other units rather than ending the run.
    }
    return end('faulted')
  }
}
