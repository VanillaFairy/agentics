// lib/reactions.mjs — the run's own reactions to what its plan did not foresee: when a failed fix
// loop is raised, and which units are growing, their rounds returning more than they answer.
//
// Design: docs/DESIGN.md#reactions.

import { num } from './numbers.mjs'

const list = (v) => (Array.isArray(v) ? v : [])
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
