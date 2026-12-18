// lib/reactions.mjs — the run's own reactions to what its plan did not foresee: when a failed fix
// loop is raised, which units are growing, their rounds returning more than they answer, and the
// recomposition, the run's rewrite of a task list the user wrote, with its checks and its veto.
//
// Design: docs/DESIGN.md#reactions.

import { ASKED, askedMoved, releaseRecord } from './keys.mjs'
import { num } from './numbers.mjs'
import { canonical, fnv1a } from './plan-digest.mjs'
import { ROOT_ID, nodeIdProblem } from './store.mjs'
import { append } from './ledger.mjs'
import { addNodes, isHuman, normalizeNode, ownerOf, readTree } from './tree.mjs'

const list = (v) => (Array.isArray(v) ? v : [])
const str = (v) => (typeof v === 'string' ? v : '')
const strings = (v) => list(v).filter((x) => typeof x === 'string' && x !== '')
const keyOf = (f) => f.check + ':' + f.claim

/**
 * Pure. Whether a failed close raises its leaf's next round to a fresh session one step up, and how
 * many failed closes in a row its session now holds (`failed_run`, kept on the close). It raises
 * when every failure key of the close before fails again (`now`, this close's keys), or at the
 * `raise_at_close`-th failed close on one session. A close after a raise, a pass or another
 * session's round counts from one; a close kept before the count reads as one. The round that
 * opens next is raised only when it runs on the failed round's session (`leafOpen`).
 * @param {{prior: object|null, thread: string, now: Set<string>}} at
 * @returns {{raise: boolean, failed_run: number}}
 */
export function raiseDue({ prior, thread, now }) {
  const fix = Boolean(prior) && Boolean(prior.decision) && prior.decision.next === 'fix'
  const failed_run = fix && prior.thread === thread && prior.raise !== true ? (Number.isInteger(prior.failed_run) ? prior.failed_run : 1) + 1 : 1
  const before = fix ? list(prior.decision.failures).map(keyOf) : []
  const repeated = before.length > 0 && before.every((k) => now.has(k))
  return { raise: repeated || failed_run >= num('raise_at_close'), failed_run }
}

/**
 * Pure. The units whose rounds grow: for each folder's design, its complete review rounds in
 * order (`reviewed` lines), each round's findings against what the planner incorporated of the
 * round before (`disposition` lines). A unit is growing when its latest two rounds each returned
 * more than the round before answered; `open` is what its latest round returned and nothing has
 * incorporated yet, `rounds` its complete rounds. It holds nothing.
 * @param {object[]} ledger the effort's ledger lines
 * @returns {{unit: string, open: number, rounds: number}[]}
 */
export function growingOf(ledger) {
  const taken = new Set(ledger.filter((l) => l.kind === 'disposition' && l.outcome === 'incorporated').map((l) => l.folder + '\u0000' + l.finding))
  const rounds = new Map()
  for (const l of ledger) {
    if (l.kind !== 'reviewed' || l.complete !== true) continue
    const ids = list(l.ambiguities).map(String)
    rounds.set(l.folder, [...(rounds.get(l.folder) || []), { returned: ids.length, answered: ids.filter((id) => taken.has(l.folder + '\u0000' + id)).length }])
  }
  const out = []
  for (const [unit, r] of rounds) {
    const grew = (i) => i >= 1 && r[i].returned > r[i - 1].answered
    const last = r.length - 1
    if (grew(last) && grew(last - 1)) out.push({ unit, open: r[last].returned - r[last].answered, rounds: r.length })
  }
  return out
}

/** The choice of a recomposition's veto item that restores the user's list. */
export const VETO = 'veto it'
/** What every veto item offers (`itemsOf` in lib/items.mjs); `closeItem` in lib/answers.mjs reads `VETO` of it. */
export const VETO_CHOICES = ['let it stand', VETO]

const childId = (folder, name) => (folder === ROOT_ID ? name : folder + '/' + name)
const sameNode = (a, b) => canonical(normalizeNode(a)) === canonical(normalizeNode(b))
const touchedBy = (r) => [...list(r.change && r.change.added), ...list(r.change && r.change.replaced), ...list(r.change && r.change.dropped)]

/** Pure. The recompositions that stand: every `recomposed` record no veto closed, oldest first. */
export function standingRecompositions(events) {
  const vetoed = new Set(list(events).filter((e) => e && e.kind === 'item_closed' && e.why === VETO).map((e) => e.item))
  return list(events).filter((e) => e && e.kind === 'recomposed' && !vetoed.has(e.seq)).sort((a, b) => a.seq - b.seq)
}

/**
 * Pure. The nodes the run's rewrite holds: each id a standing recomposition added, replaced or
 * dropped whose live revision is still the one it wrote (none, for a drop). `before` is the user's
 * entry as compiled when the run rewrote it, null for a task the run added; `recomposed` the record.
 * @returns {Map<string, {recomposed: number, folder: string, before: object|null}>}
 */
export function ownedOf(nodes, events) {
  const out = new Map()
  for (const r of standingRecompositions(events)) {
    const after = new Map(list(r.after).map((n) => [n.id, n]))
    const before = new Map(list(r.before).map((n) => [n.id, n]))
    for (const id of touchedBy(r)) {
      const wrote = after.get(id)
      const now = nodes.get(id)
      if (wrote ? Boolean(now) && sameNode(now, wrote) : !now) out.set(id, { recomposed: r.seq, folder: String(r.node || ''), before: before.get(id) || null })
      else out.delete(id)
    }
  }
  return out
}

/** Pure. The fields of a planner's entry a node takes: on a replace (`keep`) only those the entry gives. */
function entryFields(folder, e, keep) {
  const given = (v) => (Array.isArray(v) ? v.length > 0 : typeof v === 'string' && v !== '')
  const decisions = strings(e.decisions)
  const out = {
    title: str(e.title), intent: str(e.intent) || str(e.title), context: str(e.context), decisions, goal: strings(e.goal),
    acceptance: list(e.acceptance).map((a) => ({ text: str(a && a.text), check: str(a && a.check), decisions })),
    expects: strings(e.expects), reads: strings(e.reads), deps: strings(e.after).map((a) => (a.startsWith('/') ? a.slice(1) : childId(folder, a))),
    rigor: str(e.rigor), role: str(e.role),
  }
  return keep ? Object.fromEntries(Object.entries(out).filter(([, v]) => given(v))) : out
}

/**
 * Pure. The node revisions a planner's recomposed entries (`planner_recompose`) make of `folder`'s
 * task list: each `add` a new leaf, each `replace` a live task of the folder's plan rewritten in the
 * fields the entry gives (its goal and decisions kept where it gives none), each `drop` one retired.
 * `takes` maps an entry to the tasks it names under `takes_over`.
 * @returns {{batch: object[], change: {added: string[], replaced: string[], dropped: string[]}, before: object[], takes: Map<string, string[]>, problems: string[]}}
 */
export function recompositionOf(nodes, folder, entries) {
  const out = { batch: [], change: { added: [], replaced: [], dropped: [] }, before: [], takes: new Map(), problems: [] }
  const own = (id) => nodes.has(id) && nodes.get(id).kind === 'leaf' && ownerOf(nodes, id) === folder
  for (const e of list(entries)) {
    const id = childId(folder, str(e && e.name))
    const refuse = (problem) => out.problems.push(problem)
    if (nodeIdProblem(id)) refuse(nodeIdProblem(id))
    else if (!['add', 'replace', 'drop'].includes(e.op)) refuse('entry ' + id + ' names no op of add, replace or drop')
    else if (out.batch.some((n) => n.id === id)) refuse(id + ' is named by two entries')
    else if (e.op === 'add' && nodes.has(id)) refuse('an added task takes the name of ' + id + ', which is in the tree')
    else if (e.op !== 'add' && !own(id)) refuse(id + ' is no task of ' + folder + '\'s plan: only its tasks are rewritten')
    else {
      if (e.op !== 'add') out.before.push(normalizeNode(nodes.get(id)))
      out.batch.push(e.op === 'add' ? normalizeNode({ id, kind: 'leaf', author: 'you', ...entryFields(folder, e, false) })
        : e.op === 'drop' ? { ...normalizeNode(nodes.get(id)), retired: true } : normalizeNode({ ...nodes.get(id), ...entryFields(folder, e, true) }))
      out.change[{ add: 'added', replace: 'replaced', drop: 'dropped' }[e.op]].push(id)
      if (strings(e.takes_over).length) out.takes.set(id, strings(e.takes_over).map((t) => childId(folder, t)))
    }
  }
  return out
}

/**
 * Pure. Plan-edit checks 1 and 3 on a recomposition (check 2 is the tree's guard in `addNodes`).
 * 1. The goal is untouched: each spec the user approved that it rests on reads byte-equal to when
 *    the request was taken (`hashes`, `{at, now}`). 3. Built work has somewhere to go: a task with
 *    work (a dispatch or a merge) it drops is taken over by an entry whose expected files cover its
 *    own, and one it replaces keeps covering them or is taken over. And an added task names the
 *    check or root criterion it serves.
 * @param {{events: object[], made: ReturnType<typeof recompositionOf>, hashes: {at: string, now: string}[]}} at
 * @returns {string[]}
 */
export function planEditProblems({ events, made, hashes }) {
  const out = []
  if (list(hashes).some((h) => h.at !== h.now)) out.push('a spec the user approved changed while the run rewrote the tasks: it is the user\'s question, not a recomposition')
  const worked = (id) => list(events).some((e) => e && e.node === id && (e.kind === 'dispatched' || e.kind === 'merged'))
  const after = new Map(made.batch.filter((n) => !n.retired).map((n) => [n.id, n]))
  const covers = (n, files) => Boolean(n) && files.every((f) => n.expects.includes(f))
  const takenOver = (id, files) => [...made.takes].some(([by, ids]) => ids.includes(id) && covers(after.get(by), files))
  for (const was of made.before.filter((n) => worked(n.id))) {
    if (!covers(after.get(was.id), was.expects) && !takenOver(was.id, was.expects)) {
      out.push(was.id + ' has work and no task takes it over: name a successor whose expects cover ' + (was.expects.join(', ') || 'its files') + ', or a task that undoes it')
    }
  }
  for (const id of made.change.added) {
    const n = after.get(id)
    if (!list(n.goal).length && !n.acceptance.some((a) => a.check && !isHuman(a))) out.push('the added task ' + id + ' names no check and no root criterion it serves')
  }
  return out
}

/**
 * Pure. Each criterion of a rewritten or retired entry (`before`) found byte-equal in no task that
 * stands after (`after`, the folder's live tasks), with that entry's criteria after: the listing the
 * review of the changed sections answers "is anything narrowed" on.
 * @returns {{entry: string, before: string[], after: string[]}[]}
 */
export function narrowedOf(before, after) {
  const line = (a) => a.text + (a.check ? ' — check: `' + a.check + '`' : '')
  const standing = new Set(list(after).flatMap((n) => list(n.acceptance).map(line)))
  return list(before).flatMap((was) => {
    const lost = list(was.acceptance).map(line).filter((l) => !standing.has(l))
    const now = list(after).find((n) => n.id === was.id)
    return lost.length ? [{ entry: was.id, before: lost, after: now ? list(now.acceptance).map(line) : [] }] : []
  })
}

const isName = (n) => Boolean(n) && typeof n === 'object' && str(n.what) !== ''
/** Pure. A request's name as a cause holds it: `<what>:<ref>`, as a review's units are spelled; `<what>` with no ref. */
export const nameKey = (n) => (str(n.ref) ? n.what + ':' + n.ref : n.what)
/** Pure. A unit or name key back as a name. */
export const nameOf = (key) => (key.includes(':') ? { what: key.slice(0, key.indexOf(':')), ref: key.slice(key.indexOf(':') + 1) } : { what: key, ref: '' })
/** Pure. The refs of the names of `what` a request holds, in order. */
export const namedAs = (request, what) => list(request && request.names).filter((n) => isName(n) && n.what === what).map((n) => str(n.ref))

/**
 * Pure. A request as code routes it, from its asker `node` and what was asked: the asker named first
 * (`task` or `folder`), so two askers on the same names are two lines.
 */
export function requestOf(node, { kind, names = [], tried = '', text = '', asker = 'task', ...rest }) {
  return { node, kind: str(kind), names: [{ what: asker, ref: node }, ...list(names).filter(isName).map((n) => ({ what: n.what, ref: str(n.ref) }))], tried: str(tried), text: str(text), ...rest }
}

/** Pure. A recomposition's cause: the request's kind, the asker's asked key (`ASKED`) and the things it names, the asker among them, sorted. It holds no tier. */
export const causeOf = (request, asker) => ({
  kind: str(request && request.kind),
  key: asker ? fnv1a(canonical(ASKED.map((f) => asker[f] ?? null))) : '',
  names: [...new Set(list(request && request.names).filter(isName).map(nameKey))].sort(),
})

/** The rungs a cause climbs, in order: the raise's two, the planner asked once, its section reopened once, a reported failure. */
export const LADDER = ['fix', 'raise', 'planner', 'section', 'failed']

/** Pure. A cause's line: its kind and the things named, never its asked key, which moves along the line. */
export const lineOf = (cause) => [str(cause && cause.kind), ...strings(cause && cause.names)].join('\u0000')

/** The records of a planner's answer to a request: the run's rewrite of a folder the user wrote, the planner's edit of a spec it wrote. */
const ANSWERS = ['recomposed', 'answered']
const wroteOf = (e) => [...list(e.change && e.change.added), ...list(e.change && e.change.replaced)]

/**
 * Pure. Whether answer `e` is on `cause`'s line: its cause's line, or, for a failure of task
 * `asker`, a failure answered by writing that task, so a loop the answer split onto a new task
 * stays on the line of the loop it answered.
 */
const answerOn = (e, cause, asker) => ANSWERS.includes(e.kind) && (lineOf(e.cause) === lineOf(cause) ||
  (str(cause && cause.kind) === 'failure' && str(e.cause && e.cause.kind) === 'failure' && Boolean(asker) && wroteOf(e).includes(asker)))

/** Pure. The reactions on `cause`'s line (of task `asker`), oldest first: its answers (`answerOn`) and its rung-4 parks and reopenings (`line` on the record). */
export const reactionsOn = (events, cause, asker = '') => list(events)
  .filter((e) => e && (answerOn(e, cause, asker) || (['parked', 'reopened'].includes(e.kind) && e.line === lineOf(cause))))
  .sort((a, b) => a.seq - b.seq)

/** Pure. The rung `cause` stands on: a request enters at the planner; a reopened section on its line moves it there. */
export const rungOf = (events, cause) => (reactionsOn(events, cause).some((e) => !ANSWERS.includes(e.kind)) ? 'section' : 'planner')

/**
 * Pure. The cause task `id` was written for: the standing recomposition that added or replaced it —
 * the cause's key, which names it as what chose the task's tier (`cause:<key>`), its asker, whose
 * rounds were the cause's first rung, and whether the cause is returning (an earlier reaction is on
 * its line), which opens the task one step up in a fresh session; and the cause's mutation checks,
 * which the task's measurement holds it to. Null for a task no cause wrote.
 */
export function causeOfTask(nodes, events, id) {
  const held = ownedOf(nodes, events).get(id)
  const r = held && list(events).find((e) => e.seq === held.recomposed)
  if (!r || ![...list(r.change.added), ...list(r.change.replaced)].includes(id)) return null
  return { key: fnv1a(canonical(r.cause)), asker: str(r.asker), returning: reactionsOn(events, r.cause).some((e) => e.seq < r.seq), mutations: list(r.mutations) }
}

/**
 * Pure. The mutation checks task `id`'s measurement holds it to by code: its cause's, when a
 * recomposition wrote it (`causeOfTask`), and each `held_to` record's naming it at its live
 * revision, a folder finding's answer by a planner's own edit.
 */
export function mutationsOf(nodes, events, id) {
  const seq = (nodes.get(id) || {}).seq
  const held = list(events).filter((e) => e && e.kind === 'held_to' && list(e.tasks).some((t) => t.id === id && t.seq === seq))
  return [...list((causeOfTask(nodes, events, id) || {}).mutations), ...held.flatMap((e) => list(e.mutations))]
}

/** Pure. The rung after `rung`. */
export const nextRung = (rung) => LADDER[Math.min(LADDER.indexOf(rung) + 1, LADDER.length - 1)]

/**
 * Pure. The state that ends the line of the request with `cause` from `asker` at its rung, or null:
 * the check a rewrite named as its proof still fails once a task it wrote passed (`proof_red`); the
 * same cause back after its answer passed (`cause_back`); a failure back after any answer on its line
 * (`failed_again`): the planner is the next means of a loop that does not converge, once; the asker's
 * asked key returned to a value an earlier rewrite on the line answered (`key_returns`); a rewrite
 * left it equal (`asked_equal`). Answers are a folder's whoever wrote it (`answerOn`).
 * A request at an equal key is never asked again at all: its step's journal answers it (`step`).
 * @returns {'proof_red'|'cause_back'|'failed_again'|'key_returns'|'asked_equal'|null}
 */
export function lineEnd(events, cause, asker) {
  const done = list(events).filter((e) => e && answerOn(e, cause, asker && asker.id)).sort((a, b) => a.seq - b.seq)
  const last = done[done.length - 1]
  if (!last) return null
  const wrote = new Set([...list(last.change && last.change.added), ...list(last.change && last.change.replaced)])
  const passed = list(events).some((e) => e && e.kind === 'approved' && e.seq > last.seq && wrote.has(e.node))
  const checks = list(asker && asker.acceptance).map((a) => a && a.check)
  if (passed && str(last.proof) && checks.includes(last.proof)) return 'proof_red'
  if (passed) return 'cause_back'
  if (str(cause && cause.kind) === 'failure') return 'failed_again'
  if (done.slice(0, -1).some((r) => r.cause.key === cause.key) && last.cause.key !== cause.key) return 'key_returns'
  return last.cause.key === cause.key ? 'asked_equal' : null
}

/**
 * Pure. The tasks a recomposition rewrote or retired past the entries its request names — each task
 * it names, the asker among them, and each task whose expected files hold a file it names. A task it
 * adds names its own cause (`planEditProblems`), so it never reaches past.
 */
export function reachesPast(made, request, nodes) {
  const tasks = new Set(namedAs(request, 'task'))
  const files = new Set(namedAs(request, 'file'))
  const named = (id) => tasks.has(id) || list((nodes.get(id) || {}).expects).some((f) => files.has(f))
  return [...made.change.replaced, ...made.change.dropped].filter((id) => !named(id))
}

/** Each end of a line in the words its next rung's text gives. */
export const END_WORDS = {
  proof_red: 'the check it named as its proof still fails after its task passed',
  cause_back: 'the same cause came back after its answer passed',
  failed_again: 'its fix rounds did not converge again after the planner answered',
  key_returns: 'the task came back to what it was asked before',
  asked_equal: 'the rewrite left the task as it was asked',
  reaches_past: 'the rewrite reached past the tasks the request names, after it was handed back once',
}

const usd = (n) => '$' + (Number(n) || 0).toFixed(2)

/**
 * Pure. Rung 4, priced before it starts: `section` of `folder` reopened once, its new text drafted by
 * the planner (`draft`, what a planner call has cost on average), then a round on new text that runs
 * again the tasks citing it (`tasks`, what their calls cost so far `spent`), naming the checks red
 * now that should be green after. Null with no check to name: it is then not bought.
 */
export function sectionText({ folder, section, check, end, tasks, spent, checks, draft = 0 }) {
  if (!strings(checks).length) return null
  return 'Reopen "' + (section || 'Design') + '" of ' + folder + ': the run\'s rewrite of its tasks did not answer ' + check + ' (' +
    (END_WORDS[end] || end) + '). Price: a draft by the planner, about ' + usd(draft) + ', then a round on new text, and the ' +
    list(tasks).length + ' tasks it rests on run again (' + (list(tasks).join(', ') || 'none') + '), ' + usd(spent) + ' so far. ' +
    'Should be green after: ' + strings(checks).join('; ')
}

/** The choices of a drafted section of a spec the user wrote: approving writes the draft into their spec as their word. */
export const DRAFT_CHOICES = ['approve the draft', 'reject the draft']

/**
 * Pure. The tasks a spec edit adds, rewrites in what their producer is asked (`askedMoved`) or
 * drops: `before` and `written`, the task entries the spec stated before the edit and states
 * after it, each as the node compile would build (`{id, node}`). What `reachesPast` reads.
 */
export function specEditOf(before, written) {
  const was = new Map(list(before).map((w) => [w.id, w.node]))
  const ids = new Set(list(written).map((w) => w.id))
  return { change: {
    added: list(written).filter((w) => !was.has(w.id)).map((w) => w.id),
    replaced: list(written).filter((w) => was.has(w.id) && askedMoved(normalizeNode(was.get(w.id)), normalizeNode(w.node))).map((w) => w.id),
    dropped: list(before).filter((w) => !ids.has(w.id)).map((w) => w.id),
  } }
}

/** Pure. A drafted section's item (`drafted` record `d`, on the rung-4 park `park`): the priced reopening, its text before and after. */
export const draftText = (park, d) => str(park && park.question) + '\n\nBefore:\n' + (str(d.before) || '(empty)') + '\n\nAfter:\n' + str(d.after) +
  '\n\nApprove writes the draft into the spec of ' + str(d.node) + ' as your word; reject leaves the task parked on this question.'

/** Pure. The mean cost of the planner calls `entries` (an execution's state lines) recorded: a draft's price before it is bought. */
export function plannerMean(entries) {
  const planner = new Set(list(entries).filter((e) => e.kind === 'dispatched' && e.role === 'planner').map((e) => e.dispatch))
  const costs = list(entries).filter((e) => e.kind === 'returned' && planner.has(e.dispatch) && typeof e.cost_usd === 'number').map((e) => e.cost_usd)
  return costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : 0
}

/** Pure. The choices of a criterion not met, in part D's words: the first two are re-specs (`respec`), which make the task new. */
export const unmetChoices = (decision) => [
  { choice: 'change the criterion', respec: true },
  { choice: 'settle ' + (str(decision) || 'the decision it turned out to need'), respec: true },
  { choice: 'hand it to me', respec: false },
  { choice: 'drop it', respec: false },
]

/**
 * Pure. The item for a criterion the run's means ran out on (`unmet` on its `escalated` record), in
 * part D's words: the criterion, its check's evidence, each reaction tried with its cause and price,
 * and what stands, landed and verified.
 */
export function unmetText({ criterion, evidence, tried, stands }) {
  return 'Not met: ' + str(criterion) + '. Evidence: ' + str(evidence) + '.\nTried:\n' +
    (list(tried).map((t) => '- ' + str(t.reaction) + ', ' + str(t.cause) + ', ' + usd(t.usd)).join('\n') || '- nothing') +
    '\nStands: ' + (strings(stands).join(', ') || 'nothing landed and verified')
}

/**
 * Pure. The `unmet` of a cause whose ladder ran out under `folder`: the asker's criteria, the
 * request's evidence, each reaction on its line with its cause and what its call cost (`costs`,
 * dispatch → usd), the folder's tasks landed or merged, and the decision the request names, if any.
 */
export function unmetOf({ events, cause, folder, asker, request, status, nodes, costs }) {
  const tried = reactionsOn(events, cause, asker && asker.id).map((e) => (e.kind === 'recomposed'
    ? { reaction: 'the run\'s rewrite of the tasks of ' + folder, cause: str(e.check), usd: costs.get(e.said) || 0 }
    : e.kind === 'answered' ? { reaction: 'the planner\'s edit of the spec of ' + folder, cause: str(e.text).split('\n')[0].slice(0, 400), usd: 0 }
    : { reaction: 'reopening "' + str(e.section) + '" of ' + folder, cause: END_WORDS[e.end] || str(e.end), usd: 0 }))
  const stands = [...nodes.values()].filter((n) => n.kind === 'leaf' && ownerOf(nodes, n.id) === folder &&
    ['merged', 'landed', 'integrated'].includes((status.get(n.id) || {}).status)).map((n) => n.id)
  return {
    criterion: list(asker && asker.acceptance).map((a) => a.text).join('; ') || str(asker && asker.intent), evidence: str(request && request.text).slice(0, 600),
    tried, stands, decision: strings(request && request.decisions)[0] || '',
  }
}

/** Pure. A folder finding the run reacts to: a critical with a remedy, so a task can fix it. */
const remedied = (f) => Boolean(f) && f.severity === 'critical' && ['code', 'tests'].includes(f.remedy)
const mutationOf = (f) => (f.mutation && str(f.mutation.file) && str(f.mutation.find)
  ? { file: f.mutation.file, find: f.mutation.find, replace: str(f.mutation.replace), expect_failing: strings(f.mutation.expect_failing) } : null)
const unitsIn = (f, closed) => strings(f.units).filter((u) => closed.includes(u))

/**
 * Pure. The findings of a folder review handed back once to be restated: each remedied critical
 * naming no unit from the `closed` list it was handed, or stating no check that fails now (a command,
 * or a mutation its tests must catch) and no reason it `cannot`.
 * @returns {{id: string, missing: ('units'|'check')[]}[]}
 */
export function restateOf(findings, closed) {
  return list(findings).filter(remedied).flatMap((f) => {
    const missing = [...(unitsIn(f, closed).length ? [] : ['units']), ...(str(f.check) || mutationOf(f) || str(f.cannot) ? [] : ['check'])]
    return missing.length ? [{ id: str(f.id), missing }] : []
  })
}

/**
 * Pure. A round of folder findings as one request to `folder`'s author (kind `finding`, naming
 * the routed findings' units; `at` the review's dispatch): each remedied critical with a unit from `closed` and a check that fails now
 * (`routed`). One naming no unit is `refused`; one with no check stays where it was, a park.
 * `mutations` are the round's mutation checks, which a fix task's measurement runs in its worktree.
 */
export function findingRequest(folder, findings, closed, at) {
  const mine = list(findings).filter(remedied)
  const refused = mine.filter((f) => !unitsIn(f, closed).length).map((f) => f.id)
  const routed = mine.filter((f) => unitsIn(f, closed).length && (str(f.check) || mutationOf(f)))
  if (!routed.length) return { request: null, routed: [], refused }
  const units = [...new Set(routed.flatMap((f) => unitsIn(f, closed)))].sort()
  const line = (f) => {
    const m = mutationOf(f)
    return '- ' + f.id + ' (' + unitsIn(f, closed).join(', ') + '): ' + str(f.claim) + '\n  evidence: ' + str(f.evidence) +
      (str(f.failure_scenario) ? '\n  goes wrong when: ' + f.failure_scenario : '') +
      (str(f.check) ? '\n  fails now, passes once fixed: `' + f.check + '`' : '') +
      (m ? '\n  must fail ' + m.expect_failing.join(', ') + ' under ' + m.file + ': ' + JSON.stringify(m.find) + ' → ' + JSON.stringify(m.replace) : '')
  }
  return {
    routed: routed.map((f) => f.id), refused,
    request: requestOf(folder, {
      kind: 'finding', asker: 'folder', at: str(at), names: units.map(nameOf),
      checks: routed.map((f) => str(f.check)).filter(Boolean), mutations: routed.map(mutationOf).filter(Boolean),
      text: 'The review of ' + folder + ' found, each with the check that shows it fixed:\n' + routed.map(line).join('\n'),
    }),
  }
}

/**
 * Pure. Rung 3: a leaf's fix loop the convergence ruler found not converging (`why`, `at` its
 * dispatch) as a request of kind `failure` to its folder's author, with what its last two rounds were
 * sent back on (`loop`, `producerLoop`).
 */
export function failureRequest(node, loop, why, at) {
  const told = (m) => list(m.payload && (m.payload.failures || m.payload.findings)).map((f) => '- ' + str(f.claim || f.check || f.id) + (str(f.evidence) ? ': ' + f.evidence : ''))
  const rounds = list(loop).slice(-2).map((r) => 'Round ' + r.round + ' was sent back on:\n' + (list(r.messages).flatMap(told).join('\n') || '- (nothing named)'))
  return requestOf(node, { kind: 'failure', at: str(at), text: 'The fix rounds of ' + node + ' did not converge: ' + str(why) + '\n\n' + rounds.join('\n\n') })
}

/** The check each request kind (`REQUEST_KINDS`) says failed with no owner, by the asking task (or folder) and the request. */
const CHECKS = {
  does_not_fit: (id) => 'the fit of ' + id,
  premise: (id) => 'the premise of ' + id,
  ground: (id) => 'the ground of ' + id,
  failure: (id) => 'the checks of ' + id,
  goal: (id, r) => 'root criterion ' + (namedAs(r, 'goal')[0] || ''),
  finding: (id, r) => (namedAs(r, 'folder').includes(id) ? 'the folder review of ' : 'the check of verify task ') + id,
}

/** Pure. The check a request says failed with no owner. */
export const checkOf = (request) => (CHECKS[request.kind] || ((id) => 'the check of ' + id))(request.node, request)

/** Pure. A recomposition's veto item, in the approved words (docs/DESIGN.md#reactions). */
export function recomposedText(r) {
  const n = (k) => list(r.change && r.change[k]).length
  return 'Tasks rewritten in ' + r.node + ' (your spec): ' + n('added') + ' added, ' + n('replaced') + ' replaced, ' + n('dropped') +
    ' dropped, because ' + r.check + ' failed with no owner. Every decision and criterion still has a task, and nothing built was ' +
    'thrown away. Veto restores your list and holds the folder on this question.'
}

/**
 * Pure. What a veto of recomposition `r` writes, as the user's: the entries it replaced or dropped
 * back as they were, the tasks it added retired; and the question the park holding the folder asks.
 */
export const vetoOf = (r) => ({
  batch: [
    ...list(r.before).map((n) => normalizeNode(n)),
    ...list(r.change && r.change.added).map((id) => ({ ...normalizeNode(list(r.after).find((n) => n.id === id) || { id }), retired: true })),
  ],
  question: 'You vetoed the run\'s rewrite of the tasks of ' + r.node + ', made because ' + r.check + ' failed with no owner: ' + String(r.text || '').trim(),
})

/**
 * Write a recomposition of `folder`'s tasks from the planner's return (`ret`): the node revisions
 * through `addNodes` as the second writer (`by: 'recomposition'`), then its `recomposed` record —
 * the cause, the check that failed with no owner, the change, the entries before and after, the
 * proof and the dispatch that said it. An asking task (never a folder) the rewrite left as it was is released
 * (`rewrite_answered`, voiding its step): it is measured again against the tasks as rewritten. Refused, with nothing written, on a problem of the entries,
 * of plan-edit checks 1 and 3 or of the tree's guard; held for the review of the changed sections,
 * with nothing written, while a criterion is `narrowed`; handed back, with nothing written, while it
 * `reaches` past the tasks its request names (`reachesPast`).
 * @returns {{status: 'recomposed', seq: number} | {status: 'refused', problems: string[]} | {status: 'narrowed', narrowed: object[]} | {status: 'reaches', past: string[]}}
 */
export function recompose(repo, effort, { folder, request, ret, said = '', hashes = [], execution = '' }) {
  const tree = readTree(repo, effort)
  const made = recompositionOf(tree.nodes, folder, list(ret && ret.entries))
  const problems = [...made.problems, ...(made.problems.length ? [] : planEditProblems({ events: tree.events, made, hashes }))]
  if (made.batch.length === 0) problems.push('the planner rewrote no task')
  if (problems.length) return { status: 'refused', problems }
  const after = new Map([...tree.nodes].filter(([id]) => ownerOf(tree.nodes, id) === folder))
  for (const n of made.batch) n.retired ? after.delete(n.id) : after.set(n.id, n)
  const narrowed = narrowedOf(made.before, [...after.values()].filter((n) => n.kind === 'leaf'))
  if (narrowed.length) return { status: 'narrowed', narrowed }
  const past = reachesPast(made, request, tree.nodes)
  if (past.length) return { status: 'reaches', past }
  const out = addNodes(repo, effort, made.batch, { by: 'recomposition', reason: 'recomposed' })
  if (!out.ok) return { status: 'refused', problems: out.problems.map((p) => (p.node ? p.node + ': ' : '') + p.problem) }
  const record = {
    kind: 'recomposed', node: folder, execution, asker: request.node, cause: causeOf(request, tree.nodes.get(request.node)), check: checkOf(request),
    text: String(request.text || '').slice(0, 2000), change: made.change, before: made.before, after: made.batch.filter((n) => !n.retired), proof: str(ret.proof), said,
    ...(list(request.mutations).length ? { mutations: request.mutations } : {}),
  }
  const untouched = (tree.nodes.get(request.node) || {}).kind === 'leaf' && !made.batch.some((n) => n.id === request.node)
  const release = untouched ? [{ kind: 'replanned', execution, ...releaseRecord({ node: request.node, reason: 'rewrite_answered', by: 'recomposition' }) }] : []
  const logged = append(repo, effort, 'events', [record, ...release])
  return logged.ok ? { status: 'recomposed', seq: logged.seqs[0] } : { status: 'refused', problems: ['nodes written, the recomposed record refused: ' + logged.error] }
}

/** The veto of recomposition `r`, written as the user's (`vetoOf`): whether it wrote, and its problems. */
export function vetoRecomposition(repo, effort, r) {
  const out = addNodes(repo, effort, vetoOf(r).batch, { by: 'user', reason: 'vetoed' })
  return { ok: out.ok, problems: out.problems.map((p) => p.problem) }
}
