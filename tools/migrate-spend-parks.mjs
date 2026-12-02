// tools/migrate-spend-parks.mjs — the one-shot release of the `design_spend` parks the spend guard
// raised up to 7.10.0, run once after upgrading, on the user's go.
//
// Design: docs/DESIGN.md#items (a ceiling of the user's is all that holds work on cost).
//
// The guard is gone, so an open `design_spend` park would hold its folder on a number nobody set.
// Each one still standing is released by an `item_closed` record, never a `replanned`: the folder
// goes on where it stood and buys nothing it already bought. The default is a dry run; `--yes`
// writes. A second run finds nothing standing.

import { pathToFileURL } from 'node:url'

import { listEfforts } from '../lib/effort.mjs'
import { append } from '../lib/ledger.mjs'
import { flagOf } from '../lib/store.mjs'
import { readTree } from '../lib/tree.mjs'

const WHY = "the spend guard is gone: only a ceiling of the user's holds work on cost"

/** The standing `design_spend` parks of `effort`: `{node, item}`, `item` the park's seq. */
export function plan(repo, effort) {
  const out = []
  for (const [node, s] of readTree(repo, effort).status) {
    if (s.status === 'parked' && s.last && s.last.node === node && s.last.return === 'design_spend') out.push({ node, item: s.last.seq })
  }
  return out
}

/** Release what `plan` found, in every effort of `repo` or the one named. */
export function migrate(repo, { effort = '', write = false } = {}) {
  const efforts = effort ? [effort] : listEfforts(repo).efforts.map((e) => e.effort)
  const found = efforts.map((e) => ({ effort: e, released: plan(repo, e) })).filter((e) => e.released.length)
  if (write) {
    for (const f of found) {
      const r = append(repo, f.effort, 'events', f.released.map((p) => ({ kind: 'item_closed', node: p.node, execution: '', item: p.item, by: 'migration', why: WHY })))
      if (!r.ok) return { ok: false, error: r.error }
    }
  }
  return { ok: true, written: write, efforts: found }
}

const isMain = import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)

if (isMain) {
  const argv = process.argv.slice(2)
  const out = migrate(flagOf(argv, 'repo') || '.', { effort: flagOf(argv, 'effort'), write: argv.includes('--yes') })
  console.log(JSON.stringify(out, null, 1))
  process.exit(out.ok ? 0 : 1)
}
