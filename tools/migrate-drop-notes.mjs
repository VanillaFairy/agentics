// tools/migrate-drop-notes.mjs — the one-shot retirement of the probe findings stored at severity
// `note`, run once after upgrading to the release where the prober's ladder holds ambiguity and gap
// alone, on the user's go.
//
// Design: docs/DESIGN.md#migrations.
//
// A narrowed review carries every standing `challenge:` item on its artefact, so a stored note would
// come back as a finding the ladder no longer has. Each `challenge:` item whose latest revision holds
// `detail.severity: note`, and which no later judgement already put out of the pool, gets one
// `judged {ruling: fails, by: migration}` line in the project's evidence log, which leaves it stale;
// every line already there is kept byte for byte. The default is a dry run; `--yes` writes;
// `--store <dir>` names a store directory itself in place of the repository's `.agentics/`. A second
// run finds nothing.
//
// A frozen copy: the log's place, its seq counter and its lock are spelled here as they are when it
// ships, and it imports from lib/ only `mainCheckout` and `withLock`.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { mainCheckout, withLock } from '../lib/store.mjs'

const WHY = 'a note is no finding: the prober ladder holds ambiguity and gap'

const parsed = (line) => {
  try {
    const v = JSON.parse(line)
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null
  } catch {
    return null
  }
}

/** Pure. The log's entries in order, and its highest seq. */
function entriesOf(text) {
  const entries = String(text).split('\n').map(parsed).filter(Boolean)
  return { entries, max: entries.reduce((m, e) => (Number.isInteger(e.seq) && e.seq > m ? e.seq : m), 0) }
}

/** Pure. The ids to retire, each with its artefact, in the order their items were first written. */
export function retirable(entries) {
  const items = new Map()
  const judged = new Map()
  for (const e of entries) {
    if (e.kind === 'item' && e.item && typeof e.item.id === 'string') {
      if (!items.has(e.item.id) || e.seq > items.get(e.item.id).seq) items.set(e.item.id, { ...e.item, seq: e.seq })
    } else if (e.kind === 'judged' && typeof e.id === 'string') {
      if (!judged.has(e.id) || e.seq > judged.get(e.id).seq) judged.set(e.id, e)
    }
  }
  const out = []
  for (const it of items.values()) {
    const j = judged.get(it.id)
    if (j && j.seq > it.seq && j.ruling !== 'holds') continue
    if (String(it.topic || '').startsWith('challenge:') && it.detail && it.detail.severity === 'note') out.push({ id: it.id, artefact: String(it.question || '') })
  }
  return out
}

/** What the migration would retire in the store: `{retired[{artefact, ids}]}`; with `write`, it does it. */
export function migrate(repo, { write = false, store: given = '' } = {}) {
  const store = given ? resolve(given) : join(mainCheckout(resolve(repo)), '.agentics')
  const state = join(store, '.state')
  const path = join(state, 'evidence', 'items.jsonl')
  if (!existsSync(path)) return { retired: [] }
  const run = () => {
    const { entries, max } = entriesOf(readFileSync(path, 'utf8'))
    const found = retirable(entries)
    if (write && found.length) {
      const counter = join(state, 'seq')
      const last = Math.max(max, Number.parseInt(existsSync(counter) ? readFileSync(counter, 'utf8') : '', 10) || 0)
      const written_at = new Date().toISOString()
      const lines = found.map((f, i) => ({ kind: 'judged', id: f.id, ruling: 'fails', at: '', by: 'migration', why: WHY, seq: last + 1 + i, written_at }))
      const text = readFileSync(path, 'utf8')
      appendFileSync(path, (text === '' || text.endsWith('\n') ? '' : '\n') + lines.map((l) => JSON.stringify(l) + '\n').join(''), 'utf8')
      writeFileSync(counter, String(last + found.length), 'utf8')
    }
    const by = new Map()
    for (const f of found) by.set(f.artefact, [...(by.get(f.artefact) || []), f.id])
    return { retired: [...by].map(([artefact, ids]) => ({ artefact, ids })) }
  }
  return write ? withLock(join(state, '.lock'), run) : run()
}

const isMain = import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)

if (isMain) {
  const argv = process.argv.slice(2)
  const flag = (name) => {
    const at = argv.indexOf('--' + name)
    return at >= 0 && argv[at + 1] ? argv[at + 1] : ''
  }
  const write = argv.includes('--yes')
  let out
  try {
    const r = migrate(flag('repo') || '.', { write, store: flag('store') })
    out = { ok: true, written: write, retired_n: r.retired.reduce((n, a) => n + a.ids.length, 0), ...r }
  } catch (err) {
    out = { ok: false, error: err.message }
  }
  console.log(JSON.stringify(out, null, 1))
  process.exit(out.ok ? 0 : 1)
}
