// lib/boundaries/loop-guard.mjs — the one way code sends a producer back for more work, and the one
// place that decides such a loop is going nowhere: from the state the send-backs left, never a count.
// What no state decides goes to the leaf's convergence ruler, over its `producerLoop`.
//
// Design: docs/DESIGN.md#l2--states-write-verdicts-numbers-dont.

import { message } from './records.mjs'

/** The messages that hand a producer more work: only `sendBack` records them. */
export const SEND_BACKS = ['failures', 'rebase', 'surviving_mutations', 'needs_tests', 'ground']

/**
 * What ends a loop of each kind, by the stop reason it records:
 * - `unmoved`: a send-back at a head the node was already sent back at since its loop was voided — the
 *   round in between claimed its work and moved nothing;
 * - `repeated`: the same failures as the kind's previous send-back, at a moved head. Its key is
 *   lossy, so the same failures again after other ones stop nothing: the send-back asks the ruler;
 * - `recurred`: the same exact state as any earlier send-back of the kind.
 * A kind with none records history only.
 */
const KINDS = {
  verification: { unmoved: 'fix_without_commits', repeated: 'verify_not_converging' },
  discriminator: { unmoved: 'fix_without_commits' },
  integration: { unmoved: 'fix_without_commits', repeated: 'verify_not_converging' },
  // A test round may answer survivors by redeclaring a mutation, with no commit: the survivors are the state.
  mutations: { recurred: 'verify_not_converging' },
  merge: { unmoved: 'merge_conflict' },
  adhoc: { recurred: 'blocked' },
  // A ground request asked again for files code already handed over goes to the folder's author (leaf-close).
  ground: { recurred: 'request' },
  rebase: {},
  needs_tests: {},
}

const list = (v) => (Array.isArray(v) ? v : [])

/** Pure. The guarded send-backs of `node` since `since` and before round `round`, oldest first. */
export function sendBacks(events, node, since, round) {
  return list(events).filter((e) => e.kind === 'message' && e.node === node && e.guard && (e.seq || 0) > since && e.round < round)
    .sort((a, b) => a.seq - b.seq)
}

/**
 * Pure. The loop a leaf's producers are in since `since`: every round of `node` sent back for more
 * work — by a guarded send-back or a review's `findings` — oldest first, one entry per round with
 * its messages.
 */
export function producerLoop(events, node, since) {
  const rounds = new Map()
  for (const e of list(events)) {
    if (e.kind !== 'message' || e.node !== node || (e.seq || 0) <= since) continue
    if (!e.guard && e.msg !== 'findings') continue
    rounds.set(e.round, [...(rounds.get(e.round) || []), e])
  }
  return [...rounds].sort((a, b) => a[0] - b[0]).map(([round, messages]) => ({ round, messages }))
}

/** Pure. Every file a `discriminator` send-back of `history` named: what the producer was already told about. */
export const sentBackFiles = (history) => [...new Set(history.filter((e) => e.guard.kind === 'discriminator').flatMap((e) => String(e.guard.key).split('\n')).filter(Boolean))]

/**
 * Pure. Send `node`'s producer back on `thread` with message `msg` for `round`, or stop the loop
 * (docs/DESIGN.md#l2--states-write-verdicts-numbers-dont). `guard` names the loop's `kind` (`KINDS`), its
 * state `key` and the head `at` the work is sent back at. Returns `{record}`, the message, or
 * `{stop: {reason, detail}}`. A send-back recorded for the same round already is the same one
 * replayed, never history.
 *
 * @param {object[]} history `sendBacks` of the node
 * @param {{node: string, thread: string, msg: string, payload: object, round: number, from?: string,
 *   guard: {kind: string, key: string, at: string}}} sent
 */
export function sendBack(history, { node, thread, msg, payload, round, from = 'code', guard }) {
  const ends = KINDS[guard.kind]
  if (!ends) throw new Error('no loop kind ' + guard.kind)
  if (!SEND_BACKS.includes(msg)) throw new Error(msg + ' hands a producer no work')
  const at = String(guard.at || '')
  const key = String(guard.key || '')
  const short = (sha) => sha.slice(0, 8)
  const unmoved = at && history.find((e) => e.guard.at === at)
  if (ends.unmoved && unmoved) {
    return { stop: { reason: ends.unmoved, detail: 'sent back at ' + short(at) + ' already (' + unmoved.guard.kind + ', round ' + unmoved.round + ') and returned it unmoved' } }
  }
  const mine = history.filter((e) => e.guard.kind === guard.kind)
  const previous = mine[mine.length - 1]
  if (ends.repeated && key && previous && previous.guard.key === key && previous.guard.at !== at) {
    return { stop: { reason: ends.repeated, detail: 'the same failures as round ' + previous.round + ', at a moved head' } }
  }
  const before = key ? mine.find((e) => e.guard.key === key) : null
  if (ends.recurred && before) {
    return { stop: { reason: ends.recurred, detail: 'sent back for the same ' + guard.kind + ' in round ' + before.round + ' already' } }
  }
  const ask = Boolean(ends.repeated && before)
  const record = message(node, thread, msg, payload, round, from)
  return { record: { ...record, fields: { ...record.fields, guard: { kind: guard.kind, key, at, ...(ask ? { ask } : {}) } } } }
}

/** A compiler diagnostic's head, `file(line,col): error TS1234` or `file:line:col - error TS1234`. */
const DIAGNOSTIC = /([\w./\\@-]+)(?:\((\d+),\d+\)|:(\d+):\d+)\s*:?\s*-?\s*error\s+([A-Z]+\d+)/g
/** A failing test's line, as the common runners print one. */
const FAILING_TEST = /^\s*(?:✖|×|✗|FAIL\b|not ok \d+ -)\s*(.+)$/

/**
 * Pure. What a failure's evidence names as failed, each as often as it is named: a compiler
 * diagnostic as `file:code`, its line dropped so an edit that only moved it is no progress, and a
 * failing test's line with its duration dropped. Fixing one diagnostic of three that share a code
 * moves it.
 */
function failedIn(evidence) {
  const text = String(evidence || '')
  const out = [...text.matchAll(DIAGNOSTIC)].map((m) => m[1].replace(/\\/g, '/') + ':' + m[4])
  for (const line of text.split(/\n|; /)) {
    const t = FAILING_TEST.exec(line)
    if (t) out.push(t[1].replace(/\(?\d+(\.\d+)?\s*(ms|s)\)?/g, '').replace(/\s+/g, ' ').trim())
  }
  return out
}

/** Pure. A set of failures as a loop's state: each failure's check, claim and what its evidence names failed. */
export const failuresKey = (failures) => list(failures).map((f) => f.check + ':' + f.claim + ':' + failedIn(f.evidence).sort().join('\n')).sort().join('|')

/**
 * Pure. The cases a round's failures name: each thing a failure's evidence names failed; a failure's
 * claim only while none of them names one, since a claim such as "the named check did not pass" is
 * the same whichever test inside it failed.
 */
function failureCases(failures) {
  const named = failures.map((f) => [...new Set(failedIn(f.evidence))])
  const claims = !named.some((n) => n.length)
  return failures.flatMap((f, i) => (claims ? [String(f.claim)] : named[i]).map((what) =>
    ({ key: 'check:' + f.check + ':' + what, label: claims ? String(f.claim) : f.check + ': ' + what, claim: String(f.claim) })))
}

/**
 * Pure. Each case of leaf `node` that passed in one round and failed again in a later one, since
 * `since`, read from what its rounds left — whatever voided its loop between: a replan, a retry, a
 * split that kept its id. A case is what code names the same way in every round: a failing check by
 * what its evidence names failed (`failureCases`), a criterion by its text (`revisions`, the node's
 * `{seq, acceptance}` oldest first), a changed file or an approved case by its unit. A guarded
 * `failures` send-back opens its cases and passes the cases of each check it names that it no longer
 * names; a review (`reviews`, `{seq, record}`, the seq its reviewer was dispatched at) passes every
 * check and each unit it ruled that no blocker names, and opens those a blocker names, passing
 * nothing when a blocker names no unit; an approval passes everything. Rounds are the producer
 * rounds whose work was observed. A test-author's round reopens nothing: the cases it adds fail by
 * design until the code meets them.
 * @returns {{key: string, label: string, claim: string, passed: number, failed: number}[]}
 */
export function reopenedOf({ events, reviews = [], revisions = [], node, since = 0 }) {
  const criterion = (seq, unit) => {
    const at = list(revisions).filter((r) => r.seq < seq).pop()
    const c = at && list(at.acceptance)[Number(unit.slice('criterion:'.length)) - 1]
    return c ? { key: 'criterion:' + c.text, label: 'criterion "' + c.text + '"' } : null
  }
  const producers = new Map()
  const seen = []
  for (const e of list(events)) {
    if ((e.seq || 0) <= since || e.node !== node) continue
    if (e.kind === 'dispatched' && ['implementer', 'test-author', 'auditor'].includes(e.role)) producers.set(e.round, e.role)
    if (e.kind === 'approved') seen.push({ seq: e.seq, all: true })
    if (e.kind !== 'message' || e.msg !== 'failures' || !e.guard) continue
    const failures = list(e.payload && e.payload.failures)
    seen.push({ seq: e.seq, round: e.round - 1, open: failureCases(failures), checks: failures.map((f) => 'check:' + f.check + ':') })
  }
  for (const { seq, record } of list(reviews)) {
    if (seq <= since) continue
    const blockers = list(record.open).filter((f) => !String(f.id).startsWith('unit:'))
    const ruled = new Set(list(record.rulings).map((r) => r.unit))
    const units = list(record.units).filter((u) => ruled.has(u)).map((u) => ({ unit: u, ...(u.startsWith('criterion:') ? criterion(seq, u) : { key: u, label: u }) })).filter((u) => u.key)
    const by = (u) => blockers.find((f) => list(f.units).includes(u.unit))
    const open = units.filter(by).map((u) => ({ key: u.key, label: u.label, claim: String(by(u).claim) }))
    const blind = blockers.some((f) => !list(f.units).length)
    seen.push({ seq, round: record.round, open, pass: blind ? [] : units.filter((u) => !by(u)).map((u) => u.key), checks: ['check:'] })
  }
  const last = new Map()
  const out = []
  let round = 0
  for (const o of seen.sort((a, b) => a.seq - b.seq)) {
    round = o.round ?? round
    const failing = new Set(list(o.open).map((c) => c.key))
    const passing = [...list(o.pass), ...[...last.keys()].filter((key) => o.all || (!failing.has(key) && list(o.checks).some((p) => key.startsWith(p))))]
    for (const key of passing) if (!last.has(key) || last.get(key).open) last.set(key, { open: false, round })
    for (const c of list(o.open)) {
      const was = last.get(c.key)
      if (was && !was.open && producers.get(round) !== 'test-author') out.push({ key: c.key, label: c.label, claim: c.claim, passed: was.round, failed: round })
      last.set(c.key, { open: true, round })
    }
  }
  return out
}

/** Pure. Whether reopened cases (`reopenedOf`) recur: one round reopened a case and another round did too. */
export const flipping = (reopened) => list(reopened).some((r) => r.failed !== reopened[0].failed)
