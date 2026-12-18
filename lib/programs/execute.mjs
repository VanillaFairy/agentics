// lib/programs/execute.mjs — the execute program: one execution of an effort's subtree, run in its
// own home, from preflight through a tick loop that runs the execution's units as promises — a
// leaf's rounds, a planner's folder, merges, integration reviews, rulers — to postflight and the
// result.
//
// Design: docs/DESIGN.md#execution.

import { mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { pausedAt, pausedNow, postflight, preflight, schedule } from '../boundaries/execution.mjs'
import { relaunchRun, resumeExecution } from '../boundary.mjs'
import { executionContext, faultRecords, heldOf, hungRecords, item, recordAll } from '../boundaries/records.mjs'
import { ceilingOf, heldByItems, heldTasks, holdText, itemsOf, retriesDue } from '../items.mjs'
import { releaseRecord } from '../keys.mjs'
import { lastMinted, readLog } from '../ledger.mjs'
import { releaseSlots } from '../locks.mjs'
import { num } from '../numbers.mjs'
import { journalsOf } from '../resume.mjs'
import { costOf } from '../status.mjs'
import {
  ROOT_ID, STAMP, branchOf, executionDir, executionRunId, executionsRoot, mkdirState, readConfig, readJson, revParse, reviewPath, runHome, runJsonPath, stampNow,
} from '../store.mjs'
import { groundLines } from '../reach.mjs'
import { isTip, readTree, rebaseOwed, subtreeOf } from '../tree.mjs'
import { approvedNets } from '../verdict.mjs'
import { coverageOf } from './common.mjs'
import { planFolder } from './execute/folder.mjs'
import { mergeUnit, reviewUnit } from './execute/integrate.mjs'
import { runLeaf } from './execute/leaf.mjs'

export const ARGS = {
  effort: { kind: 'effort', required: true },
  folder: { kind: 'folder', default: ROOT_ID },
  pace: { kind: 'enum', values: ['frugal', 'balanced', 'fast'], default: 'balanced' },
  plan_only: { kind: 'bool' },
  pause: { kind: 'bool' },
  resume: { kind: 'bool' },
  confirmed: { kind: 'int' },
  base_ref: { kind: 'token' },
  commands_file: { kind: 'file' },
}

/** Pure. An execution is claimed for its effort and the folder it runs. */
export const scopeOf = (args) => ({ effort: args.effort, folder: args.folder })

const list = (v) => (Array.isArray(v) ? v : [])
const messageOf = (err) => (err && err.message ? err.message : String(err))
const seqOf = (e) => (e && Number.isInteger(e.seq) ? e.seq : -1)

/** The outcomes a unit may settle with and record nothing: it waits for a slot, its planner, the user's answer, or the session's resume. */
const QUIET = new Set(['requeue', 'route', 'paused', 'held', 'parked'])

/**
 * Pure. The approved leaves a merge sent a `rebase` (`rebaseOwed`) or `failures` message for a round no
 * dispatch has opened yet. A cycle member other than its tip is never one: a cycle merges through its
 * tip, so what a merge sent a member alone is no round it owes.
 */
export function owedRounds({ nodes, status, events }) {
  const latest = new Map()
  for (const e of events) if (e.kind === 'dispatched' && Number.isInteger(e.round)) latest.set(e.node, Math.max(latest.get(e.node) || 0, e.round))
  const unopened = (id) => (m) => Boolean(m) && m.round > (latest.get(id) || 0)
  return [...nodes.keys()].filter((id) => (status.get(id) || {}).status === 'approved' && isTip(nodes, id) &&
    [rebaseOwed(events, id), ...events.filter((e) => e.kind === 'message' && e.node === id && e.msg === 'failures')].some(unopened(id)))
}

/**
 * Pure. What of a merge launch (`schedule`'s `{children, cycles}`) goes to the batch, `out` naming a
 * leaf kept out (owed a round, held): a cycle lands as a unit, so one member kept out keeps the
 * whole cycle out, and no batch is ever handed a cycle without its tip.
 */
export function mergeable(item, out) {
  const kept = list(item.cycles).filter((c) => c.some(out))
  const split = new Set(kept.flat())
  return {
    children: list(item.children).filter((c) => !out(c.id) && !split.has(c.id)),
    cycles: list(item.cycles).filter((c) => !kept.includes(c)),
  }
}

/** What a tick launches. */
const UNITS = { planFolder, runLeaf, mergeUnit, reviewUnit }
/** One turn of the event loop: timers and I/O callbacks (the heartbeat, a child's spawn and exit) run before the loop goes on. */
const nextTurn = () => new Promise((go) => setImmediate(go))

/**
 * The executions of `effort` on disk, oldest first: the folder each runs, from its envelope, or
 * from its run.json while a start cut before preflight left nothing else, and whether it closed.
 */
function executionsOf(repo, effort) {
  let stamps = []
  try {
    stamps = readdirSync(executionsRoot(repo, effort)).filter((s) => STAMP.test(s)).sort()
  } catch {
    return []
  }
  return stamps.map((stamp) => {
    const env = readJson(join(executionDir(repo, effort, stamp), 'execution.json'))
    const meta = readJson(runJsonPath(repo, executionRunId(effort, stamp)))
    const claimed = meta && meta.program === 'execute' && meta.scope ? meta.scope.folder || ROOT_ID : ''
    const closed = readLog(repo, effort, 'state:' + stamp).entries.some((e) => e.kind === 'closed')
    return { stamp, root: env ? env.root || ROOT_ID : claimed, closed }
  })
}

/**
 * The run's home (`lib/run.mjs` asks under the claim lock): the open execution of the effort on
 * this folder, else a new stamp minted from `now` (`-2`, `-3`… when taken), taken by making its
 * directory.
 */
export function homeOf(args, { repo, now }) {
  const open = executionsOf(repo, args.effort).filter((e) => !e.closed && e.root === args.folder)
  if (open.length) return { run: executionRunId(args.effort, open[open.length - 1].stamp) }
  mkdirState(executionsRoot(repo, args.effort))
  const base = stampNow(now)
  for (let n = 1; ; n++) {
    const stamp = n === 1 ? base : base + '-' + n
    try {
      mkdirSync(executionDir(repo, args.effort, stamp))
      return { run: executionRunId(args.effort, stamp) }
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
    }
  }
}

/**
 * Asked by `lib/run.mjs` inside the claim before the home `run` starts: the session's pause standing
 * on its execution refuses every start (`paused`, naming the pause and what ends it) but one given
 * `--resume`, the session's start on the user's word to build now, which lifts it (`resumeExecution`).
 * A relaunch never carries `--resume` (`relaunchArgv`), so the run's own starts leave the pause standing.
 */
export function admit(args, { repo, run }) {
  const { stamp } = runHome(repo, run)
  const events = readLog(repo, args.effort, 'events').entries
  const standing = pausedAt(events, stamp)
  if (!standing) return null
  if (args.resume) {
    const lifted = resumeExecution(repo, args.effort, stamp)
    return lifted.ok ? null : lifted
  }
  const by = (events.find((e) => e.seq === standing) || {}).by || 'session'
  return {
    ok: false,
    error: {
      kind: 'paused', run, paused: standing,
      message: 'execution ' + stamp + ' is paused (#' + standing + ', by the ' + by + '): nothing starts while the pause stands. ' +
        "The user's word to build it now ends it, their /agentics:develop of it included: start again with --resume. " +
        'A start after a stop, a fault or an answer is no such word: leave it paused.',
    },
  }
}

/** This execution's state lines, read from disk: a session CLI's writes count too. */
const stateOf = (xc) => readLog(xc.repo, xc.effort, 'state:' + xc.execution).entries

/** Record a fault on `node`. */
function fault(xc, node, channel, detail) {
  const tree = readTree(xc.repo, xc.effort)
  recordAll(xc, faultRecords(node, channel, detail, { nodes: tree.nodes, events: tree.events, state: stateOf(xc) }))
}

/**
 * Record a git killed at its ceiling under the unit of `node` (`hungRecords`), at the head of the
 * node's branch: a git that hangs again reading it leaves that head unknown.
 */
function hung(xc, node, err) {
  let head = ''
  try {
    head = revParse(xc.repo, 'refs/heads/' + branchOf(xc.effort, node))
  } catch {
    // the same repository hung again: the hang is recorded at no head
  }
  const tree = readTree(xc.repo, xc.effort)
  recordAll(xc, hungRecords(node, { label: err.label, head }, { nodes: tree.nodes, events: tree.events, state: stateOf(xc) }))
}

/** Record what a unit's throw `err` holds `node` on: a hung git's `git_hung` stop, any other a `program` fault saying `detail`. */
function failed(xc, node, err, detail) {
  if (err && err.code === 'git_hung') hung(xc, node, err)
  else fault(xc, node, 'program', detail)
}


/**
 * Whether the user's ceiling on the effort is past, by what the effort spent in every execution and
 * every run started for it: then a `hold` item on the execution's root, and nothing new starts.
 */
function overCeiling(xc, root, tree) {
  const ceiling = ceilingOf(tree.events, readConfig(xc.repo))
  if (!ceiling || ceiling.scope !== 'effort' || ceiling.amount === null) return false
  const cost = costOf(xc.repo, xc.effort)
  const spent = ceiling.unit === 'tokens' ? cost.tokens + cost.programs.tokens : cost.usd + cost.programs.usd
  if (spent <= ceiling.amount) return false
  recordAll(xc, [item(root, 'hold', holdText({ what: 'the effort', spent, ceiling, waiting: heldTasks(tree.nodes, tree.status, root).length + ' tasks wait on it.' }), 'ceiling')])
  return true
}

/**
 * The tick loop: what `schedule` launches runs as a unit promise, and the loop waits for the first
 * to settle before it asks again, until nothing runs and nothing is ready. A unit records its own
 * faults; one that still rejects is a `program` fault on its node, or a hung git's `git_hung` stop. A unit that settled with nothing
 * recorded by anyone while it ran, and that waits on nothing (`QUIET`), would settle the same way on
 * the same records: that is a defect of the plugin, a `program` fault that holds its node for the
 * run. The rounds a merge owes approved leaves (`owedRounds`) are read from the records every tick,
 * and a cycle is kept out of a merge whole while any member is owed one or held. Every pass gives
 * the event loop a turn. What only this loop holds — the units in flight, the folders being planned,
 * the leaves waiting on a planner or a slot — lives in memory and is rebuilt from the records by the
 * next run. `units` are the functions the ticks launch; a test hands its own.
 */
export async function runUnits(given, xc, args, pre, seen, units = UNITS) {
  const running = new Map()
  // Every plan of a folder, a review's answer to its findings included, counts its folder here while it runs (`planFolder`).
  const planning = new Map()
  const ctx = { ...given, planning }
  const queued = new Map()
  const awaiting = new Map()
  const deferred = new Set()
  const note = (text) => seen.notes.push(text)
  const minted = () => lastMinted(xc.repo, xc.effort)
  // The last seq minted when each running unit launched, or since, past what this loop itself recorded.
  const since = new Map()
  /** Record that the unit `key` settled with nothing recorded: a fault the units still running do not count as theirs. */
  const settledIdle = (key) => {
    const before = minted()
    note(key + ' settled with nothing recorded: a plugin defect, taken up once more by the run')
    fault(xc, key.slice(key.indexOf(':') + 1), 'program', 'settled with nothing recorded')
    for (const [k, at] of since) if (at === before) since.set(k, minted())
  }

  const launch = (key, node, fn, job = null) => {
    since.set(key, minted())
    running.set(key, Promise.resolve().then(fn).catch((err) => {
      note(key + ' threw: ' + messageOf(err))
      failed(xc, node, err, 'the unit ' + key + ' threw: ' + messageOf(err))
      return { outcome: 'faulted' }
    }).then((out) => ({ key, out, job })))
  }

  /** The next request waiting on a folder's planner, launched once no plan of that folder runs. */
  const planNext = (folder) => {
    if (running.has('plan:' + folder)) return
    const waiting = queued.get(folder) || []
    if (waiting.length === 0) return
    const request = waiting.shift()
    launch('plan:' + folder, folder, () => units.planFolder(ctx, xc, { folder, request }), request)
  }

  const launchLeaf = (id) => launch('leaf:' + id, id, () => units.runLeaf(ctx, xc, { id }))

  /** What a settled unit tells the loop. */
  const settle = (key, out, job) => {
    const at = key.indexOf(':')
    const unit = key.slice(0, at)
    const id = key.slice(at + 1)
    if (unit === 'leaf') {
      if (out.outcome === 'requeue') {
        deferred.add(id)
        return
      }
      seen.leaves.set(id, out)
      if (out.outcome === 'route' && out.route) {
        awaiting.set(id, (readTree(xc.repo, xc.effort).nodes.get(id) || {}).seq || 0)
        releaseSlots(xc.repo, { effort: xc.effort, execution: xc.execution, node: id })
        note(id + ': ' + out.route.request.kind + ' — the planner of ' + out.route.folder + ' answers it')
        queued.set(out.route.folder, [...(queued.get(out.route.folder) || []), out.route.request])
        planNext(out.route.folder)
      }
      return
    }
    if (unit === 'plan') {
      if (out.survey && out.survey.complete === false) {
        seen.surveysLost.push(id)
        note('the survey of ' + id + ' is incomplete')
      }
      if (out.survey && out.survey.invalidated.length > 0) {
        note('the survey of ' + id + ' found inherited evidence no longer holds: ' + out.survey.invalidated.join(', '))
      }
      if (job && out.outcome === 'faulted') fault(xc, job.node, 'program', 'its replan in ' + id + ' ended on a fault')
      if (job && out.outcome === 'parked') note(job.node + ': its ' + job.kind + ' waits for the answer to the question ' + id + ' is parked on')
      planNext(id)
      return
    }
    if (unit === 'merge') {
      for (const m of list(out.marks)) {
        if (!seen.marked.includes(m.node)) seen.marked.push(m.node)
      }
      const unmarked = [...new Set(list(out.unmarked).map((m) => m.node))]
      if (unmarked.length) {
        note(unmarked.length + ' planned task(s) consume paths this landing touched and carry no mark, their contract\'s provider having landed it: ' + unmarked.join(', '))
      }
      for (const id of list(out.read_held)) note(id + ': its read before merge stopped it — it stays out of the merge')
      for (const f of list(out.failed_alone)) note(f.id + ': fails on the integration head alone — a fix round on its branch')
      for (const r of list(out.rebase)) note(r.id + ': its merge conflicted — a rebase round on its branch')
      for (const x of list(out.shared)) note(x.id + ' shares paths with ' + x.with.join(', ') + ': merged without a ruling, for the review where they meet')
      if (out.unexamined_n) note(out.unexamined_n + ' undesigned node(s) not examined for what the landing reached')
      if (args.pause && !seen.stopped) seen.stopped = 'pause'
      return
    }
    if (unit === 'review') {
      if (out.outcome === 'reviewed') seen.reviews.push({ target: id, said: out.said })
      if (out.outcome === 'lost') {
        seen.reviewsLost.push(id)
        note('the integration review of ' + id + ' was lost')
      }
    }
  }

  const marked = pre.marked || { base: [], adopted: [], error: '' }
  if (marked.base.length) note('the base moved under ' + marked.base.join(', ') + ': marked, read when each opens')
  if (marked.error) note(marked.error + ': that work is not marked until it can be read')
  if (marked.adopted.length) note("work adopted on the user's word touched what " + marked.adopted.join(', ') + ' consume: marked, read when each opens')

  for (;;) {
    let tree = readTree(xc.repo, xc.effort)
    if (!seen.stopped && overCeiling(xc, args.folder, tree)) seen.stopped = 'ceiling'
    // A failure of the run's own means goes to its next means, once, and is then reported (L4).
    const due = seen.stopped ? [] : retriesDue(tree)
    if (due.length) {
      recordAll(xc, due.map((r) => ({ kind: 'replanned', fields: releaseRecord({ node: r.node, reason: 'retry_escalated', by: 'run', stop: r.stop }) })))
      for (const r of due) note(r.node + ': ' + r.reason + ' — the run retries it once by itself')
      tree = readTree(xc.repo, xc.effort)
    }
    // The session's pause starts nothing at all, a merge included, while what runs finishes; a
    // resume before the run ends lets it go on.
    const paused = pausedNow(xc)
    if (paused && paused !== seen.paused) note('paused by the session (#' + paused + '): what runs finishes, nothing new starts')
    if (!paused && seen.paused) note('resumed by the session')
    seen.paused = paused
    const stopping = Boolean(seen.stopped) || paused > 0
    const tick = schedule(xc, { running: [...running.keys()], planning: [...planning.keys()], stopping })
    if (!tick.ok) {
      note('the schedule refused: ' + tick.error.kind + ': ' + tick.error.message + ' — nothing new starts')
      seen.failed.push('schedule')
      while (running.size) {
        const { key, out, job } = await Promise.race(running.values())
        running.delete(key)
        settle(key, out, job)
      }
      return
    }
    const held = new Set([...heldOf(stateOf(xc)), ...heldByItems(tree.events)])
    // A round a merge sent an approved leaf (a rebase, its integration failures) that no dispatch has
    // opened yet is owed: it runs before that leaf merges again, in this run or the next.
    const fixing = new Set(owedRounds(tree))
    const merging = [...running.keys()].some((k) => k.startsWith('merge:'))
    for (const item of paused ? [] : tick.launch) {
      const id = item.unit === 'merge' ? item.target : item.id
      const key = item.unit + ':' + id
      if (running.has(key)) continue
      if (item.unit === 'leaf') {
        const node = tree.nodes.get(id) || {}
        if (deferred.has(id) || fixing.has(id)) continue
        if (awaiting.has(id) && awaiting.get(id) === (node.seq || 0)) continue
        awaiting.delete(id)
        // A consumer's mark lands with the merge running now: it opens once that merge recorded it.
        if (merging && list(node.consumes).length) continue
        launchLeaf(id)
      } else if (item.unit === 'plan') {
        if (held.has(id)) continue
        launch(key, id, () => units.planFolder(ctx, xc, { folder: id, request: null, why: item.why || '' }))
      } else if (item.unit === 'merge') {
        const { children, cycles } = mergeable(item, (m) => fixing.has(m) || held.has(m))
        if (held.has(id) || children.length === 0) continue
        launch(key, id, () => units.mergeUnit(ctx, xc, { target: id, children, cycles, running: [...running.keys()] }))
      } else if (item.unit === 'review') {
        if (held.has(id)) continue
        launch(key, id, () => units.reviewUnit(ctx, xc, { id, where: item.where, unreviewed: list(item.unreviewed) }))
      }
    }
    if (!stopping) for (const id of fixing) if (!running.has('leaf:' + id) && !deferred.has(id) && !held.has(id)) launchLeaf(id)
    if (running.size === 0) {
      if (deferred.size === 0 || stopping) return
      await ctx.sleep(num('slot_wait_ms'))
      deferred.clear()
      continue
    }
    const { key, out, job } = await Promise.race(running.values())
    const at = since.get(key)
    running.delete(key)
    since.delete(key)
    deferred.clear()
    if (!QUIET.has(out.outcome) && minted() === at) settledIdle(key)
    settle(key, out, job)
    await nextTurn()
  }
}

/**
 * Run one execution of `args.folder` (`ctx` from `lib/run.mjs`, whose home is the execution's):
 * preflight, the tick loop unless a checkpoint stops it, postflight, the result.
 *
 * @param {object} ctx the run's context: `log` the execution's port, `execution` its stamp
 * @param {{effort: string, folder: string, pace: string, plan_only: boolean,
 *   pause: boolean, confirmed: number, base_ref: string, commands_file: string}} args
 */
export async function execute(ctx, args) {
  const xc = executionContext({ repo: ctx.repo, effort: args.effort, execution: ctx.execution, log: ctx.log })
  const seen = { notes: [], declared: [], leaves: new Map(), reviews: [], reviewsLost: [], surveysLost: [], marked: [], failed: [], stopped: '', paused: 0 }
  const pre = preflight(xc, {
    folder: args.folder, confirmed: args.confirmed || 0, plan_only: args.plan_only === true, pace: args.pace,
    base_ref: args.base_ref || '', commands_file: args.commands_file || '',
  })
  if (!pre.ok) {
    seen.notes.push('preflight refused: ' + pre.error.kind + ': ' + pre.error.message)
    return resultOf(ctx, xc, args, seen, { refused: pre.error })
  }
  for (const path of pre.dirty_worktrees) seen.notes.push('dirty worktree left in place (never forced): ' + path)
  if (pre.counts.gaps) seen.notes.push(pre.counts.gaps + ' traceability gap(s): lib/status.mjs checkpoint lists them')
  if (pre.counts.untraced) seen.notes.push(pre.counts.untraced + ' criterion/criteria tracing to no decision')
  if (list(ctx.closed).length) seen.notes.push(list(ctx.closed).length + ' dispatch(es) a dead run left open, closed cut off: a unit that asks for one again resumes it in its session')
  if (pre.checkpoint) {
    seen.notes.push('checkpoint ' + pre.checkpoint.reason + ' (seq ' + pre.checkpoint.seq + '): ' + pre.checkpoint.detail)
  } else {
    await runUnits(ctx, xc, args, pre, seen)
  }
  // Only a stop the session's pause made is one its resume starts again; the --pause flag's stands.
  if (seen.paused && !seen.stopped) {
    seen.stopped = 'pause'
    seen.pausedBy = seen.paused
  }
  if (seen.paused) seen.notes.push('paused by the session (#' + seen.paused + '): boundary.mjs resume lets it go on')
  else if (seen.stopped) seen.notes.push('stopped starting new leaves after a merge-batch: ' + seen.stopped)
  return resultOf(ctx, xc, args, seen, { checkpoint: pre.checkpoint, post: postflight(xc) })
}

/**
 * After the run's `ended` is on disk (`lib/run.mjs`): a run that stopped for the session's pause
 * (its result's `paused`, never the `--pause` flag's stop), which the session has cleared since,
 * starts again detached. `resumeRun` appends `resumed` and then
 * reads whether the run is live; this reads the pause after `ended`. Whichever writes second sees
 * the other's write, and the claim's lock refuses a second start.
 */
export async function afterEnded(ctx, args, result, { launchRun }) {
  if (!result || !result.paused) return null
  if (pausedNow({ repo: ctx.repo, effort: args.effort, execution: ctx.execution })) return null
  return relaunchRun(ctx.repo, ctx.run, { launchRun })
}

/** Pure. Every unit under `folder` that carries a line about the ground under it (`groundLines`): never "unaffected". */
const groundOf = (tree, folder) => subtreeOf(tree.nodes, folder)
  .map((id) => ({ node: id, lines: groundLines(tree, id) })).filter((g) => g.lines.length)

const NO_SUMMARY = { nodes_n: 0, leaves_n: 0, merged_n: 0, not_merged_n: 0, blocked: [], root_status: '', root_done: false, stopped: [], held: [] }

/**
 * The result, from the records as postflight summarized them and what this run was told: every
 * stopped node in scope (carried from an earlier run or not) with the dispatch whose return holds
 * its words, this run's faults and approvals, the integration and its reviews, and the coverage
 * block, complete only with no checkpoint, every leaf merged, the root integrated, nothing stopped
 * or held, and no integration review or survey lost.
 */
function resultOf(ctx, xc, args, seen, { checkpoint = null, post = null, refused = null }) {
  const tree = readTree(xc.repo, xc.effort)
  const s = post && post.ok ? post.summary : NO_SUMMARY
  const state = stateOf(xc)
  const since = Math.max(-1, ...state.filter((e) => e.kind === 'run').map(seqOf))
  const lastOf = (id) => (tree.status.get(id) || {}).last || {}
  const escalations = s.stopped.filter((x) => x.status === 'escalated').map((x) => ({ id: x.id, reason: x.reason, said: lastOf(x.id).said || '' }))
  const parks = s.stopped.filter((x) => x.status === 'parked').map((x) => ({ id: x.id, return: x.reason, said: lastOf(x.id).said || '' }))
  const faults = []
  for (const e of state) {
    if (e.kind !== 'fault' || seqOf(e) <= since || !e.node) continue
    if (!faults.some((f) => f.id === e.node && f.channel === e.channel)) faults.push({ id: e.node, channel: e.channel })
  }
  const journal = journalsOf(xc.repo, xc.effort, xc.execution)
  const approvals = new Map()
  for (const e of xc.log.entries()) if (e.kind === 'approved' && seqOf(e) > since && (tree.nodes.get(e.node) || {}).kind === 'leaf') approvals.set(e.node, e)
  const implemented = [...approvals.values()]
    .filter((e) => !['escalated', 'parked'].includes((tree.status.get(e.node) || {}).status))
    .map((e) => {
      const node = tree.nodes.get(e.node)
      const ran = seen.leaves.get(e.node)
      const ruled = approvedNets(tree.events, journal, e.node, e.head_sha)
      return {
        id: e.node, rigor: node.rigor || '', role: node.role || '', rounds: ran ? ran.round : 0, review_rounds: e.review_rounds || 0,
        at_integration: e.at_integration === true, salvaged: Boolean(ran && ran.salvaged),
        nets: ruled.nets.map((n) => n.file), undiscriminated: ruled.all,
        majors: list(e.review_rounds ? (readJson(reviewPath(xc.repo, xc.effort, e.execution || xc.execution, e.node, e.review_rounds)) || {}).majors : []),
      }
    })
  const failed = [...new Set([...seen.failed, ...(seen.reviewsLost.length ? ['integration-review'] : []), ...(seen.surveysLost.length ? ['survey'] : [])])]
  const unreached = [
    ...(refused ? ['preflight refused (' + refused.kind + '): nothing was dispatched'] : []),
    ...(checkpoint ? ['checkpoint ' + checkpoint.reason + ': nothing was dispatched — relaunch to proceed'] : []),
    ...s.held.map((h) => h.id + ': held — its cycle member ' + h.behind + ' stopped, and a cycle lands as a unit'),
    ...escalations.map((e) => e.id + ': escalated — ' + e.reason),
    ...parks.map((p) => p.id + ': parked — ' + p.return),
    ...faults.map((f) => f.id + (heldOf(state).has(f.id) ? ': held on a fault (' + f.channel + ') — the next run takes it up' : ': a fault (' + f.channel + '), taken up once more by this run')),
    ...itemsOf(tree).filter((i) => i.of === 'hold').map((h) => (h.node || args.folder) + ': ' + h.text),
    ...s.blocked.map((b) => b.leaves_n + ' leaf/leaves blocked — ' + b.blocked_by + ' did not land'),
    ...(s.not_merged_n > 0 ? [s.not_merged_n + ' of ' + s.leaves_n + ' leaves not merged' + (seen.stopped ? ' (stopped: ' + seen.stopped + ')' : '')] : []),
    ...(post && post.ok && !s.root_done ? [args.folder + ' is not integrated: ' + (s.root_status || 'planned')] : []),
  ]
  const integration = (post && post.integration) || { branch: '', head_sha: '' }
  return {
    effort: args.effort, root: args.folder, execution: xc.execution, checkpoint, nodes_n: s.nodes_n,
    implemented, escalations, parked: parks, faults, blocked: s.blocked,
    integration: { branch: integration.branch, head_sha: integration.head_sha, reviews: seen.reviews },
    ground: groundOf(tree, args.folder), cleanup_n: (post && post.cleanup_n) || 0, stopped: seen.stopped, paused: seen.pausedBy || 0, notes: seen.notes,
    ...(refused ? { error: refused } : {}),
    coverage: coverageOf({ log: ctx.log, declared: seen.declared, failed_channels: failed, unreached, resumable: ctx.resumable }),
  }
}
