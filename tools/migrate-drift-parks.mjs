// tools/migrate-drift-parks.mjs — the one-shot release of the `contract_drift` parks the drift ruler
// raised up to 7.11.0, run once after upgrading, on the user's go.
//
// Design: docs/DESIGN.md#migrations (the read at open takes up what a landing reached).
//
// The drift ruler is gone, so an open `contract_drift` park would hold its node on a ruling no code
// reads. Each one still standing is released by an `item_closed` record, never a `replanned`, so
// nothing the node bought is bought again; beside it a `marked` record of source `migration`
// carries the park's question and, where the batch that drifted it kept its record, the files and
// the range: the node is read when it next opens. The default is a dry run; `--yes` writes. A second
// run finds nothing standing. The formats it reads (a `drift-ruled` state line, a merge record's
// `drift`) are spelled out here as they were written.

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { listEfforts } from '../lib/effort.mjs'
import { append, readLog } from '../lib/ledger.mjs'
import { executionsRoot, flagOf, readJson } from '../lib/store.mjs'
import { readTree } from '../lib/tree.mjs'

const WHY = 'the drift ruler is gone: what a landing reached is read when the node next opens'
const list = (v) => (Array.isArray(v) ? v : [])

/** Every execution's stamp, `drift-ruled` lines and merge records of `effort`. */
function executionsOf(repo, effort) {
  const root = executionsRoot(repo, effort)
  if (!existsSync(root)) return []
  return readdirSync(root).map((stamp) => {
    const merges = join(root, stamp, 'merges')
    return {
      ruled: readLog(repo, effort, 'state:' + stamp).entries.filter((e) => e.kind === 'drift-ruled'),
      records: existsSync(merges) ? readdirSync(merges).filter((n) => n.endsWith('.json')).map((n) => readJson(join(merges, n))).filter(Boolean) : [],
    }
  })
}

/**
 * The standing `contract_drift` parks of `effort`: `{node, item, question, files, ranges}`, `item`
 * the park's seq, the files and the range those of the batch record the ruling the park answers was
 * made on (its `said`, its head), else none.
 */
export function plan(repo, effort) {
  const runs = executionsOf(repo, effort)
  const out = []
  for (const [node, s] of readTree(repo, effort).status) {
    const park = s.status === 'parked' && s.last && s.last.node === node && s.last.return === 'contract_drift' ? s.last : null
    if (!park) continue
    const ruling = runs.flatMap((r) => r.ruled).filter((e) => e.node === node && park.said && e.said === park.said).pop()
    const record = ruling && runs.flatMap((r) => r.records).find((r) => r.head_sha === ruling.head_sha &&
      list(r.drift).some((d) => d.node === node && d.contract === ruling.contract))
    const files = record ? [...new Set(list(record.drift).filter((d) => d.node === node).flatMap((d) => list(d.files)))].sort() : []
    out.push({ node, item: park.seq, question: String(park.question || ''), files, ranges: record && record.pre ? [[record.pre, record.head_sha]] : [] })
  }
  return out
}

/** Release what `plan` found, in every effort of `repo` or the one named. */
export function migrate(repo, { effort = '', write = false } = {}) {
  const efforts = effort ? [effort] : listEfforts(repo).efforts.map((e) => e.effort)
  const found = efforts.map((e) => ({ effort: e, released: plan(repo, e) })).filter((e) => e.released.length)
  if (write) {
    for (const f of found) {
      const r = append(repo, f.effort, 'events', f.released.flatMap((p) => [
        { kind: 'marked', node: p.node, execution: '', source: 'migration', files: p.files, ranges: p.ranges, question: p.question },
        { kind: 'item_closed', node: p.node, execution: '', item: p.item, by: 'migration', why: WHY },
      ]))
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
