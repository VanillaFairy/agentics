// lib/items.mjs — what is in front of the user, as one list composed from the records: the stops
// read as items by their kind, the `item` records, and what the run already tried; the run's own
// next means for a failure, spent once; the mode the user chose.
//
// Design: docs/DESIGN.md#items.

import { RESPEC_VOIDS, againOf, againText, stopOf } from './keys.mjs'
import { DRAFT_CHOICES, VETO_CHOICES, draftText, recomposedText, standingRecompositions, unmetChoices, unmetText } from './reactions.mjs'
import { closedItems, plannerTakesUp } from './tree.mjs'

const list = (v) => (Array.isArray(v) ? v : [])
const seqOf = (e) => (e && Number.isInteger(e.seq) ? e.seq : -1)

/**
 * The failures whose next means is the run's own: a retry, which voids only what its stop's row of
 * `VOIDS` names (lib/keys.mjs) and buys no survey again. Each row names the node kinds the run
 * retries it on; a failure with no row, or on another kind, is reported at once with its choices.
 */
export const NEXT_MEANS = {
  blocked: ['leaf'],
  review_incomplete: ['leaf'],
  review_not_converging: ['composite', 'design'],
  planner_wrote_nothing: ['composite', 'design'],
  open_refused: ['leaf'],
  merge_no_progress: ['leaf'],
  fails_on_integration: ['leaf'],
  combination_failure: ['leaf'],
  merge_batch_failed: ['composite'],
  suite_gate_failed: ['composite'],
}

/** The order the list is read in: what holds work on the user's word first, then what is theirs to answer, then what is reported, then what the run takes up itself. */
const ORDER = ['hold', 'question', 'permission', 'failure', 'veto', 'look', 'planner']

/** What each kind of item offers when its record names no choices of its own. */
const CHOICES = {
  question: ['answer it: the answer is a re-spec of what it names'],
  failure: ['retry', 'hand it to me', 'drop the task'],
  hold: ['go on: raise or remove the ceiling'],
  permission: ['for this effort', 'for this project', 'no'],
  veto: VETO_CHOICES,
  look: ['looked: it stands', 'looked: it is wrong'],
}

/** The answer to a `contract_drift` park that rules its read's premise standing on the user's word (`acceptedRead` in lib/reach.mjs). */
export const ACCEPT = 'accept — the premise stands, by your word'

/** What a park offers by its return, where its answer is more than a re-spec. */
const PARK_CHOICES = { contract_drift: ['retry', ACCEPT, ...CHOICES.question] }

/** The item kinds that hold their node: nothing new starts for it while one is open. */
const HOLDS = ['hold']

/** Pure. Where a node's count of the run's own retries starts: its revision or the latest release not the run's. */
function windowOf(node, events) {
  let at = seqOf(node)
  for (const e of events) if (e.kind === 'replanned' && e.node === node.id && e.by !== 'run' && seqOf(e) > at) at = e.seq
  return at
}

/** Pure. The run's own retries of `reason` on `node` since its window opened. */
function triedOf(node, reason, events) {
  const bySeq = new Map(events.filter((e) => e.kind === 'escalated').map((e) => [e.seq, e]))
  const from = windowOf(node, events)
  return events.filter((e) => e.kind === 'replanned' && e.node === node.id && e.by === 'run' && seqOf(e) > from &&
    (bySeq.get(e.stop) || {}).reason === reason).length
}

/**
 * Pure. The failures the run retries by itself now: a node escalated on a reason its `NEXT_MEANS`
 * row covers for the node's kind, which the run has not yet retried since the window opened.
 * @param {{nodes: Map, status: Map, events: object[]}} tree
 * @returns {{node: string, item: number, reason: string, stop: object}[]}
 */
export function retriesDue({ nodes, status, events }) {
  const out = []
  for (const id of status.keys()) {
    const stop = stopOf({ status }, id)
    if (!stop || stop.kind !== 'escalated') continue
    if (!list(NEXT_MEANS[stop.reason]).includes((nodes.get(id) || {}).kind)) continue
    if (triedOf(nodes.get(id), stop.reason, events) === 0) out.push({ node: id, item: stop.seq, reason: stop.reason, stop })
  }
  return out
}

/** Pure. A decision row as a veto line names it: its id, whose word it is, and its text. */
const rowLine = (d, l) => d.id + ' (' + (d.source || (Array.isArray(l.rules) ? 'no source given' : 'recorded before ' + (l.plugin || 'sources'))) + '): ' + d.text

/**
 * Pure. The decision rows put up once for veto, read from the ledger's `approved` lines: each line
 * lists the rows that were not answered by the user and that no earlier approval of its folder held
 * as they stand, so a row is listed once. A row approved before sources existed reads "recorded
 * before (the version that recorded it)". The item's id is the approval's seq.
 */
export function vetoRows(ledger) {
  const seen = new Set()
  const out = []
  for (const l of [...ledger].filter((x) => x.kind === 'approved').sort((a, b) => seqOf(a) - seqOf(b))) {
    const key = (d) => l.folder + '|' + d.id + '|' + d.text + '|' + (d.source || '')
    const fresh = list(l.decisions).filter((d) => d.source !== 'answered' && !seen.has(key(d)))
    for (const d of list(l.decisions)) seen.add(key(d))
    if (fresh.length) out.push({ seq: l.seq, node: l.folder, text: 'Decisions not answered by you, listed once for veto: ' + fresh.map((d) => rowLine(d, l)).join('; '), at: l.written_at || '' })
  }
  return out
}

/**
 * Pure. Every open item, in the order the user reads them (`ORDER`, then oldest first): each stop a
 * node stands on, read by its kind (a park is a question, with its return's own choices where
 * `PARK_CHOICES` has a row, but a park its planner takes up at the run's next start (`plannerTakesUp`),
 * a `planner` item offering the user no choice; an escalation a failure; a retry says what it runs again and what that
 * cost last time: `againOf`), each `item` record no `item_closed`
 * names, each veto list of decision rows (`vetoRows`) none names, and each recomposition, the run's
 * rewrite of a task list the user wrote, that stands and none names. A rung-4 park whose section its
 * planner drafted is that draft, to approve or reject (`drafted`, none closed), in its stead. An
 * item's id is the seq of the record that opened it.
 * @param {{nodes: Map, status: Map, events: object[]}} tree
 * @param {object[]} [ledger] the effort's ledger lines, for the decision rows
 * @param {object[]} [calls] the effort's calls (`effortCalls` in lib/run.mjs), for what a retry cost
 */
export function itemsOf({ nodes, status, events }, ledger = [], calls = []) {
  const out = []
  const closed = closedItems(events)
  for (const id of status.keys()) {
    const stop = stopOf({ status }, id)
    if (!stop) continue
    const draft = stop.kind === 'parked' && stop.section ? events.findLast((e) => e.kind === 'drafted' && e.park === stop.seq) : null
    if (draft && !closed.has(draft.seq)) {
      out.push({ id: draft.seq, of: 'question', node: draft.node, reason: 'section', text: draftText(stop, draft), choices: DRAFT_CHOICES, opened_by: 'run', at: draft.written_at || '', said: draft.said || '', tried: 0 })
      continue
    }
    if (stop.kind === 'parked' && plannerTakesUp(nodes.get(id), stop)) {
      const text = String(stop.question || stop.return) + " — not the user's: the run's next start hands " + id + ' to its planner'
      out.push({ id: stop.seq, of: 'planner', node: id, reason: stop.return, text, choices: [], opened_by: 'run', at: stop.written_at || '', said: stop.said || '', tried: 0 })
      continue
    }
    const of = stop.kind === 'parked' ? 'question' : 'failure'
    const reason = stop.kind === 'parked' ? stop.return : stop.reason
    const choice = (c) => (c === 'retry' ? c + ' — ' + againText(againOf(nodes, events, id, stop, calls)) : c)
    const unmet = stop.kind === 'escalated' && stop.reason === 'unmet' && stop.unmet
    const again = (c) => c.choice + ' — ' + (c.respec ? againText(againOf(nodes, events, id, stop, calls, RESPEC_VOIDS)) : 'runs nothing again')
    out.push({
      id: stop.seq, of, node: id, reason, text: unmet ? unmetText(stop.unmet) : String((stop.kind === 'parked' ? stop.question : stop.detail) || reason),
      choices: unmet ? unmetChoices(stop.unmet.decision).map(again) : (of === 'failure' ? CHOICES.failure : PARK_CHOICES[reason] || CHOICES[of]).map(choice),
      opened_by: 'run', at: stop.written_at || '', said: stop.said || '',
      tried: of === 'failure' ? triedOf(nodes.get(id), reason, events) : 0,
    })
  }
  for (const e of events) {
    if (e.kind !== 'item' || closed.has(e.seq)) continue
    out.push({
      id: e.seq, of: e.of, node: e.node || '', reason: e.of, text: String(e.text || ''), choices: list(e.choices).length ? e.choices : CHOICES[e.of] || [],
      opened_by: e.opened_by || '', at: e.written_at || '', said: '', tried: 0,
    })
  }
  for (const v of vetoRows(ledger)) {
    if (closed.has(v.seq)) continue
    out.push({ id: v.seq, of: 'veto', node: v.node, reason: 'decisions', text: v.text, choices: CHOICES.veto, opened_by: 'code', at: v.at, said: '', tried: 0 })
  }
  for (const r of standingRecompositions(events)) {
    if (closed.has(r.seq)) continue
    out.push({ id: r.seq, of: 'veto', node: r.node, reason: 'recomposed', text: recomposedText(r), choices: CHOICES.veto, opened_by: 'run', at: r.written_at || '', said: r.said || '', tried: 0 })
  }
  const rank = (i) => (ORDER.includes(i.of) ? ORDER.indexOf(i.of) : ORDER.length)
  return out.sort((a, b) => rank(a) - rank(b) || a.id - b.id)
}

/** Pure. The nodes an open item holds (`HOLDS`). */
export const heldByItems = (events) => {
  const closed = closedItems(events)
  return new Set(events.filter((e) => e.kind === 'item' && HOLDS.includes(e.of) && !closed.has(e.seq)).map((e) => e.node))
}

const SCOPES = ['effort', 'folder']
const UNITS = ['usd', 'tokens']

/**
 * Pure. The ceiling on record, the one number that may hold work on cost: the effort's latest
 * `ceiling` record, else the project's line in `.agentics/config.json`, else null. `amount` null is
 * the user's "no ceiling".
 * @returns {{scope: string, unit: string, amount: number|null, folder: string, text: string, seq: number, from: string} | null}
 */
export function ceilingOf(events, config = {}) {
  const last = events.filter((e) => e.kind === 'ceiling').reduce((found, e) => (!found || seqOf(e) > seqOf(found) ? e : found), null)
  const c = last || (config && typeof config.ceiling === 'object' ? config.ceiling : null)
  if (!c || !SCOPES.includes(c.scope) || !UNITS.includes(c.unit)) return null
  const amount = typeof c.amount === 'number' && c.amount > 0 ? c.amount : null
  return { scope: c.scope, unit: c.unit, amount, folder: String(c.folder || ''), text: String(c.text || ''), seq: last ? last.seq : 0, from: last ? 'effort' : 'project' }
}

/**
 * Pure. The tasks a hold on `id` keeps from starting, everything "go on" would release: the unbuilt
 * tasks beneath it, and every unbuilt task elsewhere that waits on it or on one of those, its own
 * `deps` or a folder's above it naming them.
 */
export function heldTasks(nodes, status, id) {
  const unbuilt = (n) => n.kind === 'leaf' && (status.get(n.id) || {}).status !== 'merged'
  const under = (x, top) => x === top || x.startsWith(top === '.' ? '' : top + '/')
  const held = new Set([...nodes.values()].filter((n) => under(n.id, id)).map((n) => n.id))
  const waits = (n) => {
    const chain = n.id.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'))
    return chain.some((a) => list((nodes.get(a) || {}).deps).some((d) => held.has(d.replace(/^\//, ''))))
  }
  for (let grew = true; grew;) {
    grew = false
    for (const n of nodes.values()) if (!held.has(n.id) && waits(n)) grew = Boolean(held.add(n.id))
  }
  return [...nodes.values()].filter((n) => held.has(n.id) && unbuilt(n)).map((n) => n.id)
}

/** Pure. A ceiling's figure as the user said it. */
export const figureOf = (unit, n) => (unit === 'usd' ? '$' + n.toFixed(2) : Math.round(n) + ' tokens')

/** Pure. The hold's line: what is held, what it spent against the user's number, and what "go on" does. */
export function holdText({ what, spent, ceiling, waiting }) {
  return 'Held on spend: ' + what + ', ' + figureOf(ceiling.unit, spent) + ' of your ' + figureOf(ceiling.unit, ceiling.amount) + '. ' +
    waiting + ' "Go on" starts it where it stands and buys nothing again.'
}

/** A permission line of the project's file: `- <name>: yes|no …`, the rest the sentence and its date. */
const PERMISSION_LINE = /^- ([a-z_]+): (yes|no)\b/

/**
 * Pure. A permission of the user's on record, with its lifetime: the effort's latest `permission`
 * record, else the latest line naming it in the project's `.agentics/permissions.md` (`lines`, the
 * file's text, which the user may edit), else null — not on record.
 * @returns {{granted: boolean, scope: string, seq: number} | null}
 */
export function permissionOf(name, events, lines = '') {
  const last = events.filter((e) => e.kind === 'permission' && e.name === name).reduce((found, e) => (!found || seqOf(e) > seqOf(found) ? e : found), null)
  if (last) return { granted: last.granted === true, scope: 'effort', seq: last.seq }
  const line = String(lines).split(/\r?\n/).map((l) => PERMISSION_LINE.exec(l.trim())).filter((m) => m && m[1] === name).at(-1)
  return line ? { granted: line[2] === 'yes', scope: 'project', seq: 0 } : null
}

/** Whether the run may count on the user being there (L4): asked at intake, changed at any moment. */
export const MODES = ['overseen', 'autonomous']

/** Pure. Whether the run may count on the user being there: the latest `mode` the user gave, overseen when none is on record. */
export function modeOf(events) {
  const last = events.filter((e) => e.kind === 'mode').reduce((found, e) => (!found || seqOf(e) > seqOf(found) ? e : found), null)
  return { mode: last ? last.mode : 'overseen', recorded: Boolean(last) }
}
