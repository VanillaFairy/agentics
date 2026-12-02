// tools/migrate-respec-parks.mjs — the one-shot release of the `needs_respec` parks a change of tasks
// raised under a folder the user wrote, run once after upgrading, on the user's go.
//
// Design: docs/DESIGN.md#reactions (the run rewrites a task list the user wrote and lists it for veto).
//
// Such a request now routes to the run's rewrite of the folder's tasks, so an open park would hold
// its node on a question the run answers itself. In an effort whose root states a form for every
// success sentence, each park still standing is released by an `item_closed` record, never a
// `replanned`, so nothing the node bought is bought again; a verify task's `verify_finding`
// escalation beside its folder's park is released with it. The task runs again when the run next
// starts, and its request goes to the rewrite. On a root with a sentence that states no form the park
// stays, listed. The default is a dry run; `--yes` writes; `--store <dir>` reads a store directory in
// place of the repository's `.agentics/` and never writes there. A second run finds nothing standing.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { append } from '../lib/ledger.mjs'
import { formed } from '../lib/programs/execute/recompose.mjs'
import { flagOf, mainCheckout } from '../lib/store.mjs'
import { deriveStatus, liveNodes } from '../lib/tree.mjs'

const WHY = 'a change of tasks under a folder the user wrote is the run\'s rewrite, listed for veto'
const FOUND = /^verify leaf (\S+) found: /

const lines = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split(/\r?\n/).filter((l) => l.trim()).flatMap((l) => {
  try {
    return [JSON.parse(l)]
  } catch {
    return []
  }
}) : [])
const dirs = (at) => (existsSync(at) ? readdirSync(at, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [])

/**
 * The standing `needs_respec` parks of the effort in `dir`: `{formed, released: [{node, item, with}],
 * kept: [{node, item}]}`, `item` the park's seq and `with` the seq of the verify task's escalation it
 * stands beside, or 0. Released only under a root whose every success sentence states a form.
 */
export function plan(dir) {
  const events = lines(join(dir, '.state', 'events.jsonl'))
  const nodes = liveNodes(lines(join(dir, '.state', 'nodes.jsonl')))
  const status = deriveStatus(nodes, events)
  const root = join(dir, 'DESIGN.md')
  const ok = formed(existsSync(root) ? readFileSync(root, 'utf8') : '')
  const out = { formed: ok, released: [], kept: [] }
  for (const [node, s] of status) {
    const park = s.status === 'parked' && s.last && s.last.node === node && s.last.return === 'needs_respec' ? s.last : null
    if (!park) continue
    const found = FOUND.exec(String(park.question || ''))
    const leaf = found ? status.get(found[1]) : null
    const beside = leaf && leaf.status === 'escalated' && leaf.last && leaf.last.reason === 'verify_finding' ? leaf.last.seq : 0
    if (ok) out.released.push({ node, item: park.seq, with: beside })
    else out.kept.push({ node, item: park.seq })
  }
  return out
}

/**
 * Release what `plan` finds in every effort of the store, the archived ones read and never written:
 * `{ok, written, efforts: [{effort, archived, formed, released, kept}]}`.
 */
export function migrate(repo, { store = '', write = false } = {}) {
  const at = store ? resolve(store) : join(mainCheckout(resolve(repo)), '.agentics')
  if (store && write) return { ok: false, error: '--store is read only: run --yes on the repository' }
  const efforts = [
    ...dirs(at).filter((e) => !e.startsWith('.')).map((e) => ({ effort: e, archived: false, dir: join(at, e) })),
    ...dirs(join(at, '.archive')).map((e) => ({ effort: '.archive/' + e, archived: true, dir: join(at, '.archive', e) })),
  ]
  const found = efforts.map((e) => ({ effort: e.effort, archived: e.archived, ...plan(e.dir) })).filter((e) => e.released.length || e.kept.length)
  if (write) {
    for (const f of found.filter((x) => !x.archived && x.released.length)) {
      const r = append(repo, f.effort, 'events', f.released.flatMap((p) => [p.item, ...(p.with ? [p.with] : [])].map((item) =>
        ({ kind: 'item_closed', node: p.node, execution: '', item, by: 'migration', why: WHY }))))
      if (!r.ok) return { ok: false, error: r.error }
    }
  }
  return { ok: true, written: write, efforts: found }
}

const isMain = import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)

if (isMain) {
  const argv = process.argv.slice(2)
  const out = migrate(flagOf(argv, 'repo') || '.', { store: flagOf(argv, 'store'), write: argv.includes('--yes') })
  console.log(JSON.stringify(out, null, 1))
  process.exit(out.ok ? 0 : 1)
}
