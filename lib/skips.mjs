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

/** The later records a skip is joined to: a review finding sent back, a request for ground or a premise, a defect parked. */
const FINDS = [
  { kind: 'message', field: 'msg', values: ['findings', 'needs_context'] },
  { kind: 'parked', field: 'return', values: ['premise_mismatch', 'needs_context', 'spec_defect', 'integration_critical'] },
]

/** A `skip` record of `check` on `node`, `ground` the paths whose check it is. */
export const skip = (node, check, ground = []) => ({ kind: 'skip', fields: { node, check, ground } })

const under = (node, at) => at === ROOT_ID || node === at || node.startsWith(at + '/')
const isFind = (e) => typeof e.node === 'string' && FINDS.some((f) => e.kind === f.kind && f.values.includes(e[f.field]))

/** Pure. Per check cut in `events`, in `CUTS` order: the units it was cut on and the finds after each on them. */
export function skipsOf(events) {
  const rows = new Map()
  for (const s of events.filter((e) => e.kind === 'skip' && Object.hasOwn(CUTS, e.check))) {
    const row = rows.get(s.check) || { check: s.check, units: 0, finds: 0 }
    row.units++
    row.finds += events.filter((e) => e.seq > s.seq && isFind(e) && under(e.node, s.node)).length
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
