// lib/programs/execute/folder.mjs — the execute program's folder unit: a planner-written folder
// surveyed when its ground is unknown, written or replanned in its planner's session, checked,
// attacked by nested probe rounds and settled in that same session until the gate opens, then
// prepared and compiled; held when its design passes the user's ceiling on one folder's design.
//
// Design: docs/DESIGN.md#autonomous-review.

import { dispatchFailed, escalated, faultRecords, item, recordAll } from '../../boundaries/records.mjs'
import { specBounds } from '../../atomicity.mjs'
import { answersTo, editedAt, editedPlanKey } from '../../boundaries/execution.mjs'
import { siftable, specAnswerRead, specCheck, specGate, specPrepare, specReviewed, specSettle, specSift } from '../../boundaries/spec.mjs'
import { guidanceOf } from '../../brief.mjs'
import { folderNodes, plannerBrief, siftBrief } from '../../briefs/execute.mjs'
import { PLAN_AXIS, QUIET_AXIS } from '../../briefs/probe.mjs'
import { latestCites } from '../../evidence.mjs'
import { changedFiles } from '../../integration.mjs'
import { ceilingOf, heldTasks, holdText } from '../../items.mjs'
import { SURVEYED, madeAt, stepVoids, voidedAt } from '../../keys.mjs'
import { readLog } from '../../ledger.mjs'
import { readOnlyPermissions, writePermissions } from '../../permissions.mjs'
import { loadRole } from '../../roles.mjs'
import { pinShaOf, pinTree } from '../../search/pin.mjs'
import { unbuiltOf } from '../../schedule.mjs'
import { canonical, fnv1a } from '../../plan-digest.mjs'
import { END_WORDS, causeOf, checkOf, lineEnd, reachesPast, reactionsOn, specEditOf } from '../../reactions.mjs'
import { entryId, keepSpecText, keptSpecText, leafOf, parseSpec, rulesOf } from '../../spec.mjs'
import { designPlace } from '../../status.mjs'
import { ROOT_ID, ancestorsOf, readConfig, readJson, readText, specPath } from '../../store.mjs'
import { definedFor, readTree } from '../../tree.mjs'
import { deliver, dispatch, journaled, scoped, step, stepped } from '../common.mjs'
import { probe } from '../probe.mjs'
import { climbOf, recomposeFolder, sectionOf } from './recompose.mjs'
import { survey } from '../survey.mjs'

const list = (v) => (Array.isArray(v) ? v : [])

/** A file's text; '' when there is none to read. */
const fileText = (path) => readText(path) ?? ''

/**
 * The items the nearest live ancestor with a citation rests on, which a survey of `folder` starts from:
 * that citation already holds what its own ancestors' did, so a union over all of them would only grow.
 */
function inheritedItems(repo, effort, folder, nodes) {
  const cites = latestCites(readLog(repo, effort, 'cites').entries)
  const from = ancestorsOf(folder).find((id) => nodes.has(id) && cites.has(id))
  return from ? list(cites.get(from).items).map(String) : []
}

/** The findings a probe round wrote to its file, in full; [] when there is none to read. */
function findingsIn(path) {
  const read = path ? readJson(path) : null
  return Array.isArray(read) ? read : list(read && read.findings)
}

/**
 * The request kinds about the asking leaf itself: only a revision of that leaf answers them, and each
 * reaches the planner as a `request` message in its session. Code's own (a failure, a goal line, a
 * finding) is the planner's answer brief.
 */
const REVISES = ['does_not_fit', 'premise', 'ground']
/** What a folder's planner thread returns between its calls: one family, so its resumes read their history from cache. */
const FOLDER_SCHEMAS = ['planner_write', 'planner_settle', 'planner_answer']
const messageOf = (r) => ({ node: r.node, kind: r.kind, names: list(r.names).filter((n) => n.ref !== r.node), tried: String(r.tried || ''), text: String(r.text || '') })
/** What a planner is told of a spec the session edited on the user's word. */
const EDITED = "spec_edited: the session edited this spec on the user's word; keep its edits, and change only what a finding asks for"

/**
 * Pure. What a planner's answer to a request a leaf routed must change, or null for a folder's own
 * request: `{node, rev}`, the leaf at the revision it asked from, which a request about the leaf
 * itself must revise; any other (a verify finding) is answered as well by a spec other than `from`,
 * the folder's spec hash the answer started from, so it carries `from`. An answer that changes
 * neither does not converge.
 */
export const replanOf = (request, asker, from = '') => (request && asker && asker.kind === 'leaf'
  ? { node: request.node, rev: asker.seq || 0, ...(REVISES.includes(request.kind) ? {} : { from }) } : null)

/** Pure. What this execution's dispatches for `folder`'s design cost: its planner, its surveys, its probe rounds. */
export function designSpend(entries, folder) {
  const mine = new Set(entries.filter((e) => e.kind === 'dispatched' && designPlace(e.thread, folder)).map((e) => e.dispatch))
  return entries.reduce((usd, e) => (e.kind === 'returned' && mine.has(e.dispatch) && typeof e.cost_usd === 'number' ? usd + e.cost_usd : usd), 0)
}

/** The ceiling on record, read once a probe round is due: the effort's or the project's. */
const ceilingNow = (xc) => ceilingOf(readTree(xc.repo, xc.effort).events, readConfig(xc.repo))

/**
 * Hold the folder's design when the user's ceiling on one folder's design is past: a `hold` item, and
 * nothing more starts for it until a new ceiling releases it. Whether it is held.
 */
function ceilingCheck(xc, folder, ceiling) {
  if (!ceiling || ceiling.scope !== 'folder' || ceiling.amount === null || (ceiling.folder && ceiling.folder !== folder)) return { held: false }
  const spent = designSpend(xc.log.entries(), folder)
  if (spent <= ceiling.amount) return { held: false, spent }
  const tree = readTree(xc.repo, xc.effort)
  const waiting = heldTasks(tree.nodes, tree.status, folder).length + ' tasks wait on it; the other folders go on.'
  recordAll(xc, [item(folder, 'hold', holdText({ what: folder + ' design', spent, ceiling, waiting }), 'ceiling')])
  return { held: true, spent }
}

/** The snapshot of the folder's latest complete review, as a probe's `since`; '' before any. */
function lastReviewed(xc, folder) {
  const done = readLog(xc.repo, xc.effort, 'ledger').entries.filter((l) => l.kind === 'reviewed' && l.folder === folder && l.complete === true && l.hash)
  return done.length ? 'snapshot:' + done[done.length - 1].hash : ''
}

/**
 * The round a new plan of `folder` starts on: past every round dispatched on `thread` in this
 * execution and past every earlier plan's start, since a plan of an edit journals its first steps
 * at its start round without dispatching on it.
 */
const firstRound = (ctx, xc, folder, thread) => 1 + Math.max(
  ...xc.log.entries().filter((e) => e.kind === 'dispatched' && e.thread === thread).map((e) => e.round || 0),
  ...stepped(ctx, (e) => e.key.startsWith('plan:' + folder + ':')).map((e) => (Number.isInteger(e.value) ? e.value : 0)),
  0,
)

/** Pure. The task entries spec `text` of `folder` states, each as the node compile would build from it. */
const writtenOf = (text, folder) => parseSpec(text).entries.filter((e) => e.kind === 'task').map((e) => ({ id: entryId(folder, e), node: leafOf(entryId(folder, e), e) }))

/** The planner reads what its role reads and writes the folder's spec alone, in the store outside the tree it runs in. */
function plannerPermissions(xc, folder) {
  const { role } = loadRole('planner')
  const writes = writePermissions([specPath(xc.repo, xc.effort, folder)])
  return { allowed: [...readOnlyPermissions(role).allowed, ...writes.allowed], disallowed: writes.disallowed }
}

/** A spec boundary's journaled answer stands unless it held the folder on a fault: the run takes that up by asking again. */
const DECIDED = { stands: (v) => !v || v.status !== 'held' }

/** Pure. The probers' round on `folder`: one past each release since its loop's last void (`since`) that voided its ruling, as a retry of `review_incomplete` does. */
const rejudgeOf = (events, folder, since) =>
  1 + events.filter((e) => e.kind === 'replanned' && e.node === folder && e.seq > since && list(e.voids).includes('ruling')).length

/** Pure. The probers' round a review journaled at `seq` was judged on: the latest its probers under `scope` were dispatched at before it. */
const judgedOn = (entries, scope, seq) =>
  Math.max(1, ...entries.filter((e) => e.kind === 'dispatched' && e.seq < seq && String(e.thread).startsWith(scope + '/prober:')).map((e) => e.round || 1))

/**
 * Plan one folder the planner writes: survey its ground when unknown (nested under
 * `survey:<folder>:write:<rev>:0`, `rev` the revision its question stands since), have the planner write it, or answer `request` (a producer's
 * `{node, kind, names, tried, text}`), check it, and attack it in probe rounds (nested under
 * `probe:<folder>:<n>`, `n` the planner round the round follows, each narrowed to the round
 * before's snapshot), both over the tree pinned for this plan (`tree:<folder>:<basis>`), whose fresh findings the planner settles, until the gate opens and the folder
 * is prepared, a boundary stops it, or its planner waits on `after` entries not merged yet (`waiting`). Before each probe round the folder's design spend is held to
 * the user's ceiling on one folder's design, if they set one (`held`). Every planner round runs in the folder's one planner session
 * (`planner:<folder>`), each message delivered as its next prompt. Every boundary's answer is
 * journaled under its folder and round, so a relaunch replays what was decided and calls nothing
 * that returned. `survey` is the nested survey's coverage and context file, or null. With `why`
 * `spec_edited` the spec is the session's edit, made on the user's word over the folder's park: the
 * planner writes nothing first, the edit is checked as the user's, reviewed, settled by the planner
 * and prepared, and the park it answers is released (basis `edited:<seq>`, `editedAt`). A request under a folder
 * the user wrote is answered by the run's rewrite of its tasks instead (`recomposeFolder`).
 *
 * While it runs the folder is counted in `ctx.planning`, the run's folders being planned, whichever
 * unit called it: the tick plans nothing there, so a spec its planner wrote and the plan has not yet
 * prepared never reads as the session's edit.
 *
 * @param {object} ctx the execute program's context
 * @param {object} xc the execution's boundary context (`executionContext`)
 * @param {{folder: string, request?: {node: string, kind: string, names: {what: string, ref: string}[], tried?: string, text?: string} | null,
 *   why?: string}} args
 * @returns {Promise<{outcome: 'prepared' | 'stopped' | 'held' | 'faulted' | 'waiting' | 'parked', survey: {complete: boolean, context: string, invalidated: string[]} | null}>}
 */
export async function planFolder(ctx, xc, args) {
  const held = ctx.planning
  if (!held) return planOnce(ctx, xc, args)
  held.set(args.folder, (held.get(args.folder) || 0) + 1)
  try {
    return await planOnce(ctx, xc, args)
  } finally {
    if (held.get(args.folder) > 1) held.set(args.folder, held.get(args.folder) - 1)
    else held.delete(args.folder)
  }
}

async function planOnce(ctx, xc, { folder, request = null, why = '' }) {
  const tree = readTree(xc.repo, xc.effort)
  const node = tree.nodes.get(folder)
  if (!node || node.kind === 'leaf' || node.kind === 'group') throw new Error(folder + ' is not a folder of ' + xc.effort)
  if (request && node.author !== 'planner') return recomposeFolder(ctx, xc, { folder, request })
  const thread = 'planner:' + folder
  const now = tree.status.get(folder) || {}
  // A folder parked on the user's question answers no request until they answer: each spec edit would
  // buy a probe round that can only raise that question again. The request waits, routed, for the next run.
  if (request && now.status === 'parked' && now.last && now.last.return === 'needs_decision') return { outcome: 'parked', survey: null }
  const rederive = now.status === 'parked' && Boolean(now.last) && now.last.return === 'spec_changed'
  const asker = request ? tree.nodes.get(request.node) : null
  // A plan is keyed by what it is made from: the folder's revision and the park it re-derives, the
  // request it answers, or the stop or compile the session's edit answers. A retry is in no key: its window
  // (`stepVoids`) keeps the stopped step from replaying, so that step goes on, and one that voided
  // the folder's loop starts its rounds again from a fresh planner round. The survey stands either way.
  const editing = why === 'spec_edited' && !request
  const answering = editing && now.status === 'parked' && now.last ? now.last.seq || 0 : 0
  // A plan after its planner waited on `after` entries is a plan of its own, made once they merged, in a tree that holds them.
  const waited = (tree.events.findLast((e) => e.kind === 'waits' && e.node === folder && e.seq > (node.seq || 0)) || {}).seq || 0
  const editAt = editing ? editedAt(tree.events, readLog(xc.repo, xc.effort, 'ledger').entries, folder) : 0
  // The planner's question this edit answers, standing or released by the compile of the user's answer.
  const question = editing && tree.events.find((e) => e.kind === 'parked' && e.node === folder && e.seq === editAt && e.return === 'needs_decision' && e.said)
  const basis = editing ? editedPlanKey(folder, editAt).slice(('plan:' + folder + ':').length)
    : request ? 'answer:' + request.node + ':' + request.kind + ':' + ((asker && asker.seq) || 0) + (request.at ? ':' + request.at : '')
      : 'write:' + (node.seq || 0) + ':' + (rederive ? now.last.seq : 0) + (waited ? ':after:' + waited : '')
  const planKey = 'plan:' + folder + ':' + basis
  const loop = voidedAt(tree.nodes, tree.events, folder, 'loop')
  let round = await step({ ...ctx, replayAfter: loop }, planKey, () => firstRound(ctx, xc, folder, thread))
  // What this plan journaled is all it replays: a step at a round an earlier plan used is that plan's answer.
  const own = {
    ...ctx, replayAfter: stepped(ctx, (e) => e.key === planKey && e.seq > loop)[0].seq,
    voids: [...stepVoids(tree.events, folder), ...(request ? stepVoids(tree.events, request.node) : [])],
  }
  // The spec as the request found it is kept under its hash: the answer's reach is measured against it.
  const from = request ? await step(own, 'from:' + folder + ':' + basis, () => {
    const text = readText(specPath(xc.repo, xc.effort, folder))
    return text === null ? '' : keepSpecText(xc.repo, xc.effort, folder, text)
  }) : ''
  const replanning = replanOf(request, asker, from)
  const cause = request ? causeOf(request, asker) : null
  // A failure back on a line the planner already answered is the run's means run out: reported, never answered again.
  if (cause && cause.kind === 'failure') {
    const ended = await step(own, 'line:' + folder + ':' + basis, () => lineEnd(readTree(xc.repo, xc.effort).events, cause, asker))
    if (ended) {
      await step(own, 'unmet:' + folder + ':' + basis, () => recordAll(xc, [climbOf(xc, { folder, request, asker, cause, why: ended, reported: true })]).stops.length)
      return { outcome: 'stopped', survey: null }
    }
  }
  // Rung 4, once a request's line ends: its section reopened once, and only with a check to name.
  const reopenable = (why) => Boolean(request) && !reactionsOn(readTree(xc.repo, xc.effort).events, cause).some((e) => e.kind === 'reopened') &&
    Boolean(sectionOf(xc, { folder, request, asker, cause, why }).text)

  // One tree per plan: every agent of it — its survey's, its planner, its probe rounds' and their
  // sift — runs on the head this plan was made on, the code the folder is cut from, never the user's checkout.
  const env = xc.envelope() || {}
  const sha = await step(own, 'tree:' + folder + ':' + basis, () => pinShaOf(xc, folder))
  const searched = pinTree(xc.repo, xc.effort, sha)
  own.ground = searched.root

  let surveyed = null
  let context = ''
  if (!request && !rederive && !editing && node.ground_known === false) {
    // The survey is keyed by the folder's question alone, named by the revision it has stood since,
    // and journaled outside this plan's window: no retry, answer or later plan buys it again.
    const asked = 'write:' + madeAt(readLog(xc.repo, xc.effort, 'nodes').entries, folder, SURVEYED) + ':0'
    const found = await survey(scoped({ ...ctx, ground: searched.root }, 'survey:' + folder + ':' + asked), {
      question: [node.title, node.intent].filter(Boolean).join('\n\n'), roots: ['.'], notes: '', prior: '', max_topics: 8,
      pace: env.pace || 'balanced', ground: [],
      items: await step(ctx, 'inherited:' + folder + ':' + asked, () => inheritedItems(xc.repo, xc.effort, folder, tree.nodes)),
      tree: searched,
      changed: await step(own, 'changed:' + folder + ':' + basis, () => (env.base_sha && sha ? changedFiles(xc.repo, env.base_sha, sha) : [])),
    })
    context = found.context ? fileText(found.context) : ''
    surveyed = { complete: found.coverage.complete, context: found.context, invalidated: list(found.invalidated) }
  }

  const path = specPath(xc.repo, xc.effort, folder)
  const defined = definedFor(tree.nodes, folder)
  const about = {
    folder: { id: folder, title: node.title, intent: node.intent, spec_path: path, ground: true, why: rederive ? 'spec_changed' : editing ? EDITED : '' },
    spec: fileText(path), decisions: node.decisions.map((id) => ({ id, text: (defined.get(id) || {}).text || '' })),
    guidance: guidanceOf(xc.repo, { config: readConfig(xc.repo) }), context, nodes: folderNodes(tree, folder),
    bounds: specBounds(rulesOf(readLog(xc.repo, xc.effort, 'ledger').entries, folder)),
    unbuilt: unbuiltOf({ nodes: tree.nodes, status: tree.status, root: ROOT_ID }, folder)
      .map((id) => ({ id, title: (tree.nodes.get(id) || {}).title || '', status: (tree.status.get(id) || {}).status || 'planned' })),
  }
  const answer = request && !REVISES.includes(request.kind) ? plannerBrief({ ...about, mode: 'answer', request }) : ''
  const planner = {
    role: 'planner', schema: 'planner_write', family: FOLDER_SCHEMAS, node: folder, thread, renewCold: true,
    permissions: plannerPermissions(xc, folder), threadBrief: answer || plannerBrief({ ...about, mode: editing ? 'settle' : 'write' }),
  }

  const end = (outcome) => ({ outcome, survey: surveyed })
  const standing = () => {
    const t = readTree(xc.repo, xc.effort)
    return { nodes: t.nodes, events: t.events, state: readLog(xc.repo, xc.effort, 'state:' + xc.execution).entries }
  }
  const failed = (d, what = 'the planner dispatch') => {
    const records = dispatchFailed(folder, what + ' ' + d.dispatch, d, standing())
    recordAll(xc, records)
    return end(records[0].kind === 'escalated' ? 'stopped' : 'faulted')
  }
  const refused = (error) => {
    recordAll(xc, faultRecords(folder, 'program', 'a spec boundary refused ' + folder + ': ' + error.kind + ': ' + error.message, standing()))
    return end('faulted')
  }

  /**
   * Check the spec the planner's latest round left, sending its problems back until it checks or
   * stops; with no `latest`, problems a boundary already sent it are its next round.
   */
  const check = async (latest) => {
    for (let d = latest; ; d = null) {
      if (!d) {
        round += 1
        d = await dispatch(own, { ...planner, round })
      }
      if (d.status !== 'returned') return { end: failed(d) }
      const checked = await step(own, 'check:' + folder + ':' + round, () => specCheck(xc, { folder, dispatch: d.dispatch }), DECIDED)
      if (checked.status === 'held') return { end: end('faulted') }
      if (checked.status === 'stopped') return { end: end('stopped') }
      if (checked.status === 'waiting') return { end: end('waiting') }
      if (checked.status === 'checked') return { checked }
    }
  }

  /**
   * The planner settles the round's fresh findings in its session, those `back` after an incorporation
   * marked so; refusals go back until it settles or stops.
   */
  const settle = async (result, fresh, back) => {
    const handles = list(result.findings).filter((f) => fresh.includes(f.id))
    const findings = findingsIn(result.findings_file).filter((f) => fresh.includes(f.id)).map((f) => (back.includes(f.id) ? { ...f, incorporated_before: true } : f))
    round += 1
    let d = await deliver(own, { ...planner, schema: 'planner_settle', round, msg: 'findings', payload: { findings } })
    for (;;) {
      if (d.status !== 'returned') return { end: failed(d) }
      const settled = await step(own, 'settle:' + folder + ':' + round, () => specSettle(xc, { folder, dispatch: d.dispatch, findings: handles }), DECIDED)
      if (settled.ok === false) return { end: refused(settled.error) }
      if (settled.status === 'held') return { end: end('faulted') }
      if (settled.status === 'stopped') return { end: end('stopped') }
      if (settled.status === 'settled') return { edited: settled.incorporated_n > 0, latest: d }
      round += 1
      d = await dispatch(own, { ...planner, schema: 'planner_settle', round })
    }
  }

  /**
   * A judge sifts round `n`'s new findings before the planner sees them: what lies inside one task,
   * and a duplicate of a finding that stands, is discarded on the ledger. The findings asked about are
   * journaled first, so a relaunch asks about the same ones.
   */
  const sift = async (result, n) => {
    const key = 'sift:' + folder + ':' + n
    const ids = await step(own, key + ':of', () => siftable(xc, { folder, result }))
    if (!ids.length) return {}
    const d = await dispatch(own, {
      role: 'ruler', schema: 'ruler_sift', node: folder, thread: 'ruler:' + key,
      brief: siftBrief({ folder: about.folder, file: result.artifact, text: fileText(path), findings: findingsIn(result.findings_file).filter((f) => ids.includes(f.id)) }),
    })
    if (d.status !== 'returned') return { end: failed(d, 'the sift of the review findings') }
    const sifted = await step(own, key, () => specSift(xc, { folder, dispatch: d.dispatch, result, findings: ids }), DECIDED)
    if (sifted.ok === false) return { end: refused(sifted.error) }
    return sifted.status === 'held' ? { end: end('faulted') } : {}
  }

  /** Rung 4: the Design section the asker cites, reopened in the planner's session once it is listed priced (`reopened`). */
  const reopen = async (why) => {
    const s = await step(own, 'reopen:' + folder + ':' + basis, () => {
      const r = sectionOf(xc, { folder, request, asker, cause, why })
      recordAll(xc, [{ kind: 'reopened', fields: { node: folder, asker: request.node, line: r.line, section: r.section, end: why, checks: r.checks, text: r.text } }])
      return r
    })
    round += 1
    return check(await deliver(own, { ...planner, round, msg: 'reopen_section', payload: { section: s.section, checks: s.checks, end: END_WORDS[why] || why, text: String(request.text || '') } }))
  }
  /** Past rung 4, or with no section to reopen: the criterion is reported not met (`escalated unmet`), as for a folder the user wrote. */
  const notMet = async (why) => {
    await step(own, 'unmet:' + folder + ':' + basis, () => recordAll(xc, [climbOf(xc, { folder, request, asker, cause, why })]).stops.length)
    return end('stopped')
  }
  /** Once prepared, the tasks this answer added or asked differently are held by code to its request's mutation checks (`held_to`). */
  const holdTo = async (prepared) => {
    if (prepared.status !== 'prepared' || !request || !list(request.mutations).length) return
    await step(own, 'held:' + folder + ':' + basis, () => {
      const now = readTree(xc.repo, xc.effort).nodes
      const { change } = edit()
      const tasks = [...change.added, ...change.replaced].filter((id) => now.has(id)).map((id) => ({ id, seq: now.get(id).seq }))
      return tasks.length ? recordAll(xc, [{ kind: 'held_to', fields: { node: folder, tasks, mutations: request.mutations } }]).recorded.length : 0
    })
  }
  /** Once prepared, the answer stands on its request's line (`answered`), where `lineEnd` reads it as a recomposition's. */
  const answered = async (prepared) => {
    if (prepared.status !== 'prepared' || !cause) return
    await step(own, 'answered:' + folder + ':' + basis, () => recordAll(xc, [{ kind: 'answered', fields: {
      node: folder, asker: request.node, cause, check: checkOf(request), text: String(request.text || '').slice(0, 2000), change: edit().change,
    } }]).recorded.length)
  }
  const asked = from ? keptSpecText(xc.repo, xc.effort, folder, from) : ''
  const before = () => writtenOf(asked, folder)
  /** The planner's edit of the spec since its request was handed over, which only the answer made. */
  const edit = () => specEditOf(before(), writtenOf(fileText(path), folder))
  const past = () => reachesPast(edit(), request, new Map(before().map((w) => [w.id, w.node])))

  if (asked === null) return refused({ kind: 'no_copy', message: 'no copy is kept of the spec at ' + from + ', as the request found it' })
  let at
  // The planner reads the user's answer to its own question before anything runs on it: settled and opening
  // nothing of theirs, or the folder parks again.
  const answers = question ? answersTo(readLog(xc.repo, xc.effort, 'ledger').entries, folder, question.seq) : []
  if (answers.length) {
    const park = { seq: question.seq, question: String(question.question || '') }
    const d = await deliver(own, { ...planner, schema: 'planner_answer', round, msg: 'answered', payload: { question: park.question, answers } })
    if (d.status !== 'returned') return failed(d)
    const read = await step(own, 'answer-read:' + folder + ':' + round, () => specAnswerRead(xc, { folder, dispatch: d.dispatch, park }), DECIDED)
    if (read.ok === false) return refused(read.error)
    if (read.status === 'held') return end('faulted')
    if (read.status === 'stopped') return end('stopped')
  }
  if (editing) {
    const checked = await step(own, 'check:' + folder + ':' + round, () => specCheck(xc, { folder, dispatch: '', users: true, round }), DECIDED)
    if (checked.status === 'held') return end('faulted')
    // A decision handed down unrealised went to the planner: its round places it, and that text is reviewed.
    at = checked.status === 'problems' ? await check(null) : checked.status === 'checked' ? { checked } : { end: end('stopped') }
    if (at.end) return at.end
    // A gate already open on this very text (its review recorded, its findings settled) is prepared now.
    const pre = at.checked === checked ? await step(own, 'gate:' + folder + ':' + round + ':before', () => specGate(xc, { folder, edited: true })) : {}
    if (pre.ratifiable) {
      const prepared = await step(own, 'prepare:' + folder + ':' + round + ':before', () =>
        specPrepare(xc, { folder, review: checked.hash, replanning, answering }))
      if (prepared.ok === false) return refused(prepared.error)
      return end(prepared.status === 'prepared' ? 'prepared' : 'stopped')
    }
  } else {
    const first = request && REVISES.includes(request.kind)
      ? await deliver(own, { ...planner, round, msg: 'request', payload: messageOf(request) })
      : await dispatch(own, { ...planner, round, brief: planner.threadBrief })
    at = await check(first)
    if (at.end) return at.end
    // An answer that reaches past the tasks its request names is handed back once; still past, its line ends.
    let reach = request ? await step(own, 'past:' + folder + ':' + round, past) : []
    if (reach.length) {
      round += 1
      at = await check(await deliver(own, { ...planner, round, msg: 'reaches_past', payload: { past: reach } }))
      if (at.end) return at.end
      reach = await step(own, 'past:' + folder + ':' + round, past)
    }
    if (reach.length) {
      if (!reopenable('reaches_past')) return notMet('reaches_past')
      at = await reopen('reaches_past')
      if (at.end) return at.end
    }
  }
  let previous = null
  // A plan's first round is narrowed to what changed since the folder's last complete review: the
  // text that review read was judged, and its standing findings are carried, whichever plan made it.
  const reviewedBefore = await step(own, 'since:' + folder + ':' + basis, () => lastReviewed(xc, folder))
  for (;;) {
    const n = round
    // Keyed by the ceiling it read, so a new ceiling is checked again and a step it passed replays.
    const ceiling = ceilingNow(xc)
    const checked = await step(own, 'ceiling:' + folder + ':' + n + ':' + fnv1a(canonical(ceiling)), () => ceilingCheck(xc, folder, ceiling))
    if (checked.held) return end('held')
    // A round whose review stands replays the probers it was judged on; only the round a retry voided asks fresh ones.
    const probing = scoped(own, 'probe:' + folder + ':' + n)
    const decided = journaled(own, 'reviewed:' + folder + ':' + n, DECIDED)
    const result = await probe(probing, {
      artifact: path, artifact_text: fileText(path), roots: ['.'], context: '', per_axis: false, since: previous ? previous.snapshot : reviewedBefore,
      tree: searched, axes: [PLAN_AXIS, QUIET_AXIS],
      rejudge: decided ? judgedOn(own.log.entries(), probing.prefix, decided.seq) : rejudgeOf(readTree(xc.repo, xc.effort).events, folder, loop),
    })
    const sifted = await sift(result, n)
    if (sifted.end) return sifted.end
    const reviewed = await step(own, 'reviewed:' + folder + ':' + n, () => specReviewed(xc, { folder, result, previous, round: n }), DECIDED)
    if (reviewed.ok === false) return refused(reviewed.error)
    if (reviewed.status === 'held') return end('faulted')
    if (reviewed.status === 'stopped') return end('stopped')
    // A spec no prober could be briefed with went back to its planner: the round reviewed nothing, and the next reviews its split.
    if (reviewed.status === 'problems') {
      at = await check(null)
      if (at.end) return at.end
      continue
    }
    let edited = false
    let latest = null
    if (reviewed.fresh.length) {
      const settled = await settle(result, reviewed.fresh, list(reviewed.back))
      if (settled.end) return settled.end
      edited = settled.edited
      latest = settled.latest
    }
    const gate = await step(own, 'gate:' + folder + ':' + n, () => specGate(xc, { folder, edited }))
    if (gate.ratifiable) {
      const prepared = await step(own, 'prepare:' + folder + ':' + n, () =>
        specPrepare(xc, { folder, review: result.review || result.snapshot || at.checked.hash, replanning: replanning && { ...replanning, ladder: Boolean(cause) }, answering }))
      if (prepared.ok === false) return refused(prepared.error)
      if (prepared.status === 'line_end') {
        if (!reopenable('asked_equal')) return notMet('asked_equal')
        at = await reopen('asked_equal')
        if (at.end) return at.end
        previous = result
        continue
      }
      await holdTo(prepared)
      await answered(prepared)
      return end(prepared.status === 'prepared' ? 'prepared' : 'stopped')
    }
    if (gate.status === 'stopped' || !latest) return end('stopped')
    at = await check(latest)
    if (at.end) return at.end
    previous = result
  }
}
