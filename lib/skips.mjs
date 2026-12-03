// lib/skips.mjs — the checks a run no longer buys: one `skip` record on each unit a check is cut on,
// joined to the finds made after it on that unit or below, so the rate that admitted the cut is
// measured again (P4).
//
// Design: docs/DESIGN.md#skips.

import { ROOT_ID } from './store.mjs'

/** Each check the run cuts, `what` as the cost block names it and `rate` the line that admitted it. */
export const CUTS = {
  evidence_block: { what: "the producers' evidence block", rate: "2.9% of a block's items sat on a file the call touched" },
  scout_cut: { what: 'the scout search on a review round of an edit', rate: 'about 3 findings in 190' },
}

/** Producer request kinds that say a call lacked what it needed. */
const WANTING = ['ground', 'premise']
/**
 * The later records a skip is joined to, each with the unit it is a find on: a review finding sent
 * back, a request for ground or on a premise (to a planner, answered by code, or rewritten by the
 * run), a defect parked.
 */
const FINDS = [
  { is: (e) => e.kind === 'message' && ['findings', 'ground'].includes(e.msg), unit: (e) => e.node },
  { is: (e) => e.kind === 'message' && e.msg === 'request' && WANTING.includes(e.payload && e.payload.kind), unit: (e) => e.payload.node },
  { is: (e) => e.kind === 'recomposed' && WANTING.includes(e.cause && e.cause.kind), unit: (e) => e.asker },
  { is: (e) => e.kind === 'parked' && ['premise_mismatch', 'spec_defect', 'integration_critical'].includes(e.return), unit: (e) => e.node },
]

/** A `skip` record of `check` on `node`, `ground` the paths whose check it is. */
export const skip = (node, check, ground = []) => ({ kind: 'skip', fields: { node, check, ground } })

const under = (node, at) => typeof node === 'string' && (at === ROOT_ID || node === at || node.startsWith(at + '/'))
const isFind = (e, at) => FINDS.some((f) => f.is(e) && under(f.unit(e), at))

/** Pure. Per check cut in `events`, in `CUTS` order: the units it was cut on and the finds after each on them. */
export function skipsOf(events) {
  const rows = new Map()
  for (const s of events.filter((e) => e.kind === 'skip' && Object.hasOwn(CUTS, e.check))) {
    const row = rows.get(s.check) || { check: s.check, units: 0, finds: 0 }
    row.units++
    row.finds += events.filter((e) => e.seq > s.seq && isFind(e, s.node)).length
    rows.set(s.check, row)
  }
  return Object.keys(CUTS).filter((c) => rows.has(c)).map((c) => rows.get(c))
}

/** Pure. The cost block's line on the checks no longer bought; '' when none was cut. */
export function cutLine(rows) {
  if (!rows.length) return ''
  const one = (r) => CUTS[r.check].what + ' on ' + r.units + ' unit' + (r.units === 1 ? '' : 's') + ', ' + r.finds + ' later find' +
    (r.finds === 1 ? '' : 's') + ' on them'
  return 'Checks no longer bought: ' + rows.map(one).join('; ') + '.'
}
