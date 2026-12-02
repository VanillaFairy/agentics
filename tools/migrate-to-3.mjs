// tools/migrate-to-3.mjs — the one-shot re-key of a version 2 store into version 3, run once after
// upgrading, on the user's go.
//
// Design: docs/DESIGN.md#migrations (a format change ships a one-shot migration, never a permanent
// second reader).
//
// A frozen copy: the tables and formats it reads and writes are spelled here as version 3 has them,
// and it imports from lib/ only `mainCheckout`, which finds the store, and `withLock`, which takes an
// effort's lock. Version 3 keys a stored result by what it was made from: no key holds a clearing.
// In each effort's `events.jsonl`, archived efforts too, every `replanned` gains the `voids` it names,
// and a retry the `stop` it answered — the run's `item`, else the stop that stood on its node before
// it — in place of `item`. In each execution's `state.jsonl`, a folder's plan steps journaled under a
// basis with `:cleared:<n>` are re-keyed: the latest generation of a basis takes the bare basis, every
// earlier one `<basis>:was:<n>`, so the plan the old code would resume is the one the new code finds.
// A survey keeps its key; the new key, the folder's question by the revision it stands since, finds
// the first one made at it. The output, dry run or not, lists per effort what it carried, and what it
// cannot, with what that cost when bought: a survey the new key does not find, a batch outcome kept
// under an identity that held a clearing (merged again only if handed the same heads: code, $0).
// Every other line is kept byte for byte, each log rewritten under its effort's lock; then the store
// is stamped `{version: 3}`. The default is a dry run; `--yes` writes; `--store <dir>` names a store
// directory itself in place of the repository's `.agentics/`. A store at 3 is left alone; exit 1 for a
// store at any version but 2 or 3, or a file it could not rewrite.

import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { mainCheckout, withLock } from '../lib/store.mjs'

const VERSION = 3

/** What a retry of each escalation voids, as version 3 has it, any other the failed step and its measurement; a park's retry here voids nothing, since one before version 3 left the read standing answered. */
const VOIDS = {
  merge_conflict: ['batch', 'loop', 'approval'],
  combination_failure: ['batch', 'approval'],
  fails_on_integration: ['batch', 'approval'],
  merge_no_progress: ['batch', 'approval'],
  fails_full_suite: ['batch', 'measure'],
  suite_gate_failed: ['batch', 'measure'],
  merge_batch_failed: ['batch', 'measure'],
  setup_failed: ['step', 'measure'],
  review_incomplete: ['ruling'],
  not_converging: ['loop', 'ruling'],
  review_not_converging: ['loop', 'ruling'],
  verify_not_converging: ['loop', 'ruling'],
  replan_not_converging: ['loop', 'step'],
  spec_refused: ['loop', 'step'],
  compile_refused: ['loop', 'step'],
  prepare_refused: ['loop', 'step'],
  planner_wrote_nothing: ['loop', 'step'],
  discriminator_undecidable: ['loop', 'step'],
  git_hung: ['loop'],
}
const ALL = ['batch', 'measure', 'loop', 'ruling', 'step', 'approval']
/** What a release that is no retry voids, by its reason, as version 3 has it. */
const BY_REASON = { compiled: ALL, revised: ALL, retired: ALL, decision_changed: ALL, spec_answered: ['step'], respecced: ['ruling'] }
/** The plan steps keyed by a folder's basis. */
const BASIS_KEYED = ['plan', 'tree', 'since', 'changed', 'from']

const dirs = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return []
  }
}
const parsed = (line) => {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}
const linesOf = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').map(parsed).filter(Boolean) : [])
const cents = (x) => Math.round(x * 100) / 100

/** Write `text` to `path` through a temporary file renamed over it. */
function replace(path, text) {
  const staged = path + '.' + process.pid + '.tmp'
  writeFileSync(staged, text, 'utf8')
  renameSync(staged, path)
}

/**
 * Pure. An events log's text with every `replanned` naming its `voids`, and a retry its `stop`;
 * `revisions` the node log's records. Counts: retries carried (a stop found), retries with nothing
 * behind them, other releases.
 */
export function eventsRewrite(text, revisions = []) {
  const all = text.split('\n')
  const records = all.map(parsed)
  const revisedAt = new Map()
  for (const r of revisions) if (r && r.node && Number.isInteger(r.seq)) revisedAt.set(r.node.id, [...(revisedAt.get(r.node.id) || []), r.seq])
  const count = { retries: 0, nothing: 0, releases: 0 }
  const seen = []
  const lines = all.map((line, i) => {
    const e = records[i]
    if (e) seen.push(e)
    if (!e || e.kind !== 'replanned' || Array.isArray(e.voids)) return line
    const { item, ...rest } = e
    if (e.reason !== 'retry_escalated') {
      count.releases++
      return JSON.stringify({ ...rest, voids: [...(BY_REASON[e.reason] || [])] })
    }
    const before = seen.filter((x) => x.node === e.node && x.seq < e.seq)
    const released = Math.max(0, ...before.filter((x) => x.kind === 'replanned').map((x) => x.seq), ...(revisedAt.get(e.node) || []).filter((s) => s < e.seq))
    const closed = new Set(seen.filter((x) => x.kind === 'item_closed' && x.seq < e.seq).map((x) => x.item))
    const stop = Number.isInteger(item) ? seen.find((x) => x.seq === item) || { seq: item }
      : before.filter((x) => (x.kind === 'escalated' || x.kind === 'parked') && x.seq > released && !closed.has(x.seq)).pop() || null
    const voids = stop && stop.kind === 'escalated' ? [...(VOIDS[stop.reason] || ['step', 'measure'])] : []
    if (stop) count.retries++
    else count.nothing++
    return JSON.stringify({ ...rest, stop: stop ? stop.seq : 0, voids })
  })
  return { text: lines.join('\n'), changed: count.retries + count.nothing + count.releases, ...count }
}

/** Pure. A step key's folder, basis and generation when it is keyed by a cleared basis or could be one: null otherwise. */
function basisOf(key) {
  const m = /^([a-z]+):(.+?):((?:write|answer|edited):.*?)(?::cleared:(\d+))?$/.exec(key)
  if (!m || !BASIS_KEYED.includes(m[1])) return null
  return { kind: m[1], folder: m[2], base: m[3], gen: m[4] ? Number(m[4]) : 0 }
}

/**
 * Pure. A state log's text with each folder's plan generations re-keyed: the latest generation of a
 * basis takes the bare basis, every earlier one `<basis>:was:<gen>`. Counts the bases re-keyed and
 * the step lines moved.
 */
export function stateRewrite(text) {
  const all = text.split('\n')
  const latest = new Map()
  for (const line of all) {
    const e = parsed(line)
    const b = e && e.kind === 'step' && typeof e.key === 'string' ? basisOf(e.key) : null
    if (!b) continue
    const at = b.folder + '\u0000' + b.base
    latest.set(at, Math.max(latest.get(at) ?? 0, b.gen))
  }
  const rekeyed = new Set([...latest].filter(([, gen]) => gen > 0).map(([at]) => at))
  let moved = 0
  const lines = all.map((line) => {
    const e = parsed(line)
    const b = e && e.kind === 'step' && typeof e.key === 'string' ? basisOf(e.key) : null
    if (!b || !rekeyed.has(b.folder + '\u0000' + b.base)) return line
    const key = b.kind + ':' + b.folder + ':' + b.base + (b.gen === latest.get(b.folder + '\u0000' + b.base) ? '' : ':was:' + b.gen)
    if (key === e.key) return line
    moved++
    return JSON.stringify({ ...e, key })
  })
  return { text: lines.join('\n'), bases: rekeyed.size, moved }
}

/** Pure. The dollars of the calls on threads under `prefix`: each `dispatched` (an effort's event) by its `returned` (an execution's state line). */
function spentUnder(records, events, prefix) {
  const threads = new Map([...events, ...records].filter((e) => e.kind === 'dispatched' && typeof e.dispatch === 'string').map((e) => [e.dispatch, String(e.thread || '')]))
  return cents(records.filter((e) => e.kind === 'returned' && typeof e.cost_usd === 'number' && (threads.get(e.dispatch) || '').startsWith(prefix))
    .reduce((n, e) => n + e.cost_usd, 0))
}

/**
 * Pure. The seq of the revision of `id` since which its title and intent have stood: the new key of
 * a folder's survey (`madeAt` over `SURVEYED`, frozen here).
 */
function questionSince(revisions, id) {
  const mine = revisions.filter((r) => r && r.node && r.node.id === id && Number.isInteger(r.seq)).sort((a, b) => a.seq - b.seq)
  if (mine.length === 0) return 0
  const of = (r) => JSON.stringify([r.node.title ?? null, r.node.intent ?? null])
  const now = of(mine[mine.length - 1])
  let at = mine[mine.length - 1].seq
  for (let i = mine.length - 2; i >= 0 && of(mine[i]) === now; i--) at = mine[i].seq
  return at
}

/**
 * Pure. The surveys a state log holds, by the scope the new key names (generations after a clearing
 * counted with it), each: carried when the new key finds it finished — its folder's question has
 * stood since the revision it was made at, and its `context:` step is journaled; not needed when its
 * folder's ground is known now or its plan already holds tasks, so no plan surveys it again; else not
 * carried. Each with the dollars
 * its calls cost, every generation's.
 */
export function surveysOf(records, events, revisions) {
  const scopes = new Map()
  for (const e of records) {
    const m = e.kind === 'step' && typeof e.key === 'string' ? /^(survey:(.+?):write:(\d+):0)(:cleared:\d+)?\/(.*)$/.exec(e.key) : null
    if (!m) continue
    const s = scopes.get(m[1]) || { folder: m[2], rev: Number(m[3]), finished: false, scopes: new Set() }
    s.scopes.add(e.key.slice(0, e.key.indexOf('/') + 1))
    if (/^context:/.test(m[5]) && !m[4]) s.finished = true
    scopes.set(m[1], s)
  }
  const latest = new Map()
  for (const r of revisions) if (r && r.node && Number.isInteger(r.seq) && (!latest.has(r.node.id) || r.seq > latest.get(r.node.id).seq)) latest.set(r.node.id, r)
  const planned = (id) => [...latest.values()].some((r) => !r.node.retired && String(r.node.id).startsWith(id + '/'))
  const out = { carried: [], unneeded: [], lost: [] }
  for (const [scope, s] of scopes) {
    const usd = cents([...s.scopes].reduce((n, p) => n + spentUnder(records, events, p), 0))
    const row = { folder: s.folder, scope, generations: s.scopes.size, usd }
    const now = latest.get(s.folder)
    if (s.finished && questionSince(revisions, s.folder) === s.rev) out.carried.push(row)
    else if (!now || now.node.retired || now.node.ground_known !== false || planned(s.folder)) out.unneeded.push(row)
    else out.lost.push({ ...row, why: s.finished ? "its folder's question changed since it was made" : 'its first generation never finished' })
  }
  return out
}

/**
 * What the migration would do to the store: `{from, efforts[{effort, retries, nothing, releases,
 * plans, surveys, not_carried}], refused[{path, why}]}`; with `write`, it does it. `store` names a
 * store directory in place of `repo`'s `.agentics/`.
 */
export function migrate(repo, { write = false, store: given = '' } = {}) {
  const store = given ? resolve(given) : join(mainCheckout(resolve(repo)), '.agentics')
  const stampFile = join(store, '.state', 'store.json')
  const stamp = existsSync(stampFile) ? parsed(readFileSync(stampFile, 'utf8')) : null
  const at = stamp && Number.isInteger(stamp.version) ? stamp.version : 0
  const out = { from: at, efforts: [], refused: [] }
  if (at === VERSION || !existsSync(store)) return out
  if (at !== VERSION - 1) {
    return { ...out, refused: [{ path: stampFile, why: 'the store is at version ' + at + ': this brings a store at ' + (VERSION - 1) + ' to ' + VERSION }] }
  }
  const efforts = [
    ...dirs(store).filter((e) => !e.startsWith('.')).map((e) => ({ name: e, dir: join(store, e) })),
    ...dirs(join(store, '.archive')).map((e) => ({ name: '.archive/' + e, dir: join(store, '.archive', e) })),
  ].filter((e) => existsSync(join(e.dir, '.state')))
  for (const effort of efforts) {
    const state = join(effort.dir, '.state')
    const revisions = linesOf(join(state, 'nodes.jsonl'))
    const row = { effort: effort.name, retries: 0, nothing: 0, releases: 0, plans: 0, surveys: [], unneeded: [], not_carried: [] }
    const rewrite = () => {
      const events = join(state, 'events.jsonl')
      const recorded = linesOf(events)
      if (existsSync(events)) {
        const r = eventsRewrite(readFileSync(events, 'utf8'), revisions)
        Object.assign(row, { retries: r.retries, nothing: r.nothing, releases: r.releases })
        if (write && r.changed) replace(events, r.text)
      }
      for (const x of dirs(join(state, 'executions'))) {
        const path = join(state, 'executions', x, 'state.jsonl')
        if (!existsSync(path)) continue
        const text = readFileSync(path, 'utf8')
        const records = text.split('\n').map(parsed).filter(Boolean)
        const surveys = surveysOf(records, recorded, revisions)
        row.surveys.push(...surveys.carried.map((s) => ({ execution: x, ...s })))
        row.unneeded.push(...surveys.unneeded.map((s) => ({ execution: x, ...s })))
        row.not_carried.push(...surveys.lost.map((s) => ({ execution: x, what: 'survey', ...s })))
        const batches = records.filter((e) => e.kind === 'batch').length
        if (batches) row.not_carried.push({ execution: x, what: 'batch outcomes', n: batches, usd: 0, why: 'their identity held a clearing: merged again only if handed the same heads, by code' })
        const r = stateRewrite(text)
        row.plans += r.bases
        if (write && r.moved) replace(path, r.text)
      }
    }
    try {
      if (write) withLock(join(state, '.lock'), rewrite)
      else rewrite()
    } catch (err) {
      out.refused.push({ path: state, why: err.message })
    }
    out.efforts.push(row)
  }
  if (write && out.refused.length === 0) replace(stampFile, JSON.stringify({ version: VERSION }) + '\n')
  return out
}

const isMain = import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)

if (isMain) {
  const argv = process.argv.slice(2)
  const flag = (name) => {
    const i = argv.indexOf('--' + name)
    return i >= 0 && argv[i + 1] ? argv[i + 1] : ''
  }
  const write = argv.includes('--yes')
  let out
  try {
    out = migrate(flag('repo') || '.', { write, store: flag('store') })
  } catch (err) {
    out = { efforts: [], refused: [{ path: '', why: err.message }] }
  }
  console.log(JSON.stringify({ ok: out.refused.length === 0, written: write && out.refused.length === 0, ...out }, null, 1))
  process.exit(out.refused.length ? 1 : 0)
}
