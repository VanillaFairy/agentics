// tools/migrate-request-cause.mjs — the one-shot rewrite of the four replanning returns into the one
// request shape, run once after upgrading, on the user's go.
//
// Design: docs/DESIGN.md#replanning (one request shape) and docs/DESIGN.md#reactions (a cause's line).
//
// A frozen copy: the kinds and formats are spelled here as the request shape has them, and it imports
// from lib/ only `mainCheckout`, which finds the store, and `withLock`, which takes an effort's lock.
// In every effort, archived ones too: each `recomposed` record's `cause`, and the `line` of each rung-4
// park, `reopened` record and `unmet` escalation, take the kind and the `<what>:<ref>` names a cause
// now holds, its asker named first; each `needs_context` message becomes a `request` of kind
// `ground`; a producer's stored return and its close record read `request` with the kind its status
// was; and a step keyed by a request's old status is keyed by its kind. A step two old statuses
// would key the same (`decompose` and `unsplittable` of one revision) is not carried: it stays as it
// was and is listed, its plan asked again if it is next used; so is a recomposition's or a draft's
// session named by an old status, listed with what its calls cost. The default is a dry run;
// `--yes` writes; `--store <dir>` reads a store directory in place of the repository's `.agentics/`
// and never writes there. A second run finds nothing to rewrite.

import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { mainCheckout, withLock } from '../lib/store.mjs'

/** Each old replanning status and the request kind it is now. */
export const KIND_OF = {
  decompose: 'does_not_fit', unsplittable: 'does_not_fit', premise_mismatch: 'premise', needs_context: 'ground', verify_finding: 'finding',
}
const PRODUCERS = ['implementer', 'test-author']
const OLD_RETURNS = ['decompose', 'unsplittable', 'premise_mismatch', 'needs_context']
const NAMED = /^(?:task|folder|file|member|contract|check|decision|criterion|design|goal|spec|overlap):/

const dirs = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return []
  }
}
const files = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.json')).map((e) => e.name)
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

/** Write `text` to `path` through a temporary file renamed over it. */
function replace(path, text) {
  const staged = path + '.' + process.pid + '.tmp'
  writeFileSync(staged, text, 'utf8')
  renameSync(staged, path)
}

/**
 * Pure. A stored cause as the request shape has it, or null when it already is one: its kind, and
 * its names as `<what>:<ref>` — the asker as `task:` or `folder:` (`askerWhat`), a goal sentence as
 * it was, any other name a file — sorted.
 */
export function causeNow(cause, asker, askerWhat) {
  if (!cause || !Array.isArray(cause.names)) return null
  const kind = KIND_OF[cause.kind] || cause.kind
  if (kind === cause.kind && cause.names.every((n) => NAMED.test(n))) return null
  const names = cause.names.map((n) => (NAMED.test(n) ? n : n === asker ? askerWhat + ':' + n : 'file:' + n))
  return { ...cause, kind, names: [...new Set(names)].sort() }
}

/** Pure. A line from its cause (`lineOf` as the request shape has it). */
const lineOf = (cause) => [cause.kind, ...cause.names].join('\u0000')
/** Pure. A stored line back as the cause it was made from. */
const causeOfLine = (line) => {
  const [kind, ...names] = String(line).split('\u0000')
  return { kind, key: '', names }
}

/**
 * Pure. An events log's text with every cause and line in the request shape and every
 * `needs_context` message a `request`; `folders` the ids of the effort's folders, so an asker that is
 * one is named `folder:`. Counts what it rewrote, by record.
 */
export function eventsRewrite(text, folders = new Set()) {
  const count = { recomposed: 0, lines: 0, messages: 0 }
  const what = (id) => (folders.has(id) ? 'folder' : 'task')
  const lines = text.split('\n').map((line) => {
    const e = parsed(line)
    if (!e) return line
    if (e.kind === 'recomposed') {
      const cause = causeNow(e.cause, e.asker, e.asker === e.node ? 'folder' : what(e.asker))
      if (!cause) return line
      count.recomposed++
      return JSON.stringify({ ...e, cause })
    }
    if (typeof e.line === 'string' && e.line && (e.kind === 'parked' || e.kind === 'reopened' || (e.kind === 'escalated' && e.reason === 'unmet'))) {
      const asker = e.kind === 'reopened' ? e.asker : e.node
      const cause = causeNow(causeOfLine(e.line), asker, what(asker))
      if (!cause) return line
      count.lines++
      return JSON.stringify({ ...e, line: lineOf(cause) })
    }
    if (e.kind === 'message' && e.msg === 'needs_context') {
      count.messages++
      const p = e.payload || {}
      return JSON.stringify({ ...e, msg: 'request', payload: { node: p.node, kind: 'ground', names: [], tried: '', text: String(p.text || '') } })
    }
    return line
  })
  return { text: lines.join('\n'), changed: count.recomposed + count.lines + count.messages, ...count }
}

/** A request's basis in a step key or a thread: `<asker>:<status>:<revision>`, the status an old one. */
const BASIS = new RegExp(':(' + Object.keys(KIND_OF).join('|') + '):(\\d+)')

/**
 * Pure. A state log's text with each step keyed by a request's old status keyed by its kind. A
 * key the new one would take already, or two old keys that would take the same, are left as they
 * were and listed in `kept`.
 */
export function stateRewrite(text) {
  const all = text.split('\n')
  const keyOf = (e) => (e && e.kind === 'step' && typeof e.key === 'string' && BASIS.test(e.key)
    ? e.key.replace(BASIS, (m, old, rev) => ':' + KIND_OF[old] + ':' + rev) : null)
  const taken = new Map()
  for (const line of all) {
    const e = parsed(line)
    const now = e && e.kind === 'step' ? keyOf(e) || e.key : null
    if (now) taken.set(now, (taken.get(now) || new Set()).add(e.key))
  }
  const kept = []
  let moved = 0
  const lines = all.map((line) => {
    const e = parsed(line)
    const now = keyOf(e)
    if (!now) return line
    if (taken.get(now).size > 1) {
      kept.push(e.key)
      return line
    }
    moved++
    return JSON.stringify({ ...e, key: now })
  })
  return { text: lines.join('\n'), moved, kept: [...new Set(kept)] }
}

/** Pure. A producer's stored return in the request shape, or null when it holds no old status. */
export function returnNow(ret) {
  if (!ret || !OLD_RETURNS.includes(ret.status)) return null
  return { ...ret, status: 'request', kind: KIND_OF[ret.status], names: [], tried: '' }
}

/**
 * What the migration would do to the store: `{efforts[{effort, recomposed, lines, messages, steps,
 * closes, returns, not_carried}], refused[{path, why}]}`; with `write`, it does it. `store` names a
 * store directory, read only, in place of `repo`'s `.agentics/`.
 */
export function migrate(repo, { write = false, store: given = '' } = {}) {
  if (given && write) return { efforts: [], refused: [{ path: given, why: '--store is read only: run --yes on the repository' }] }
  const store = given ? resolve(given) : join(mainCheckout(resolve(repo)), '.agentics')
  const out = { efforts: [], refused: [] }
  const efforts = [
    ...dirs(store).filter((e) => !e.startsWith('.')).map((e) => ({ name: e, dir: join(store, e) })),
    ...dirs(join(store, '.archive')).map((e) => ({ name: '.archive/' + e, dir: join(store, '.archive', e) })),
  ].filter((e) => existsSync(join(e.dir, '.state')))
  for (const effort of efforts) {
    const state = join(effort.dir, '.state')
    const row = { effort: effort.name, recomposed: 0, lines: 0, messages: 0, steps: 0, closes: 0, returns: 0, not_carried: [] }
    const rewrite = () => {
      const revisions = linesOf(join(state, 'nodes.jsonl'))
      const folders = new Set(revisions.filter((r) => r && r.node && r.node.kind && r.node.kind !== 'leaf').map((r) => r.node.id))
      const eventsPath = join(state, 'events.jsonl')
      const events = existsSync(eventsPath) ? readFileSync(eventsPath, 'utf8') : ''
      const ev = eventsRewrite(events, folders)
      Object.assign(row, { recomposed: ev.recomposed, lines: ev.lines, messages: ev.messages })
      if (write && ev.changed) replace(eventsPath, ev.text)
      const dispatched = events.split('\n').map(parsed).filter((e) => e && e.kind === 'dispatched')
      const roles = new Map(dispatched.map((e) => [e.dispatch, e.role]))
      // A recomposition's or a draft's session is named by its request's basis: one under an old status is not found again.
      const oldThreads = new Map(dispatched.filter((e) => BASIS.test(String(e.thread || ''))).map((e) => [e.dispatch, e.thread]))
      const spent = new Map()
      for (const x of dirs(join(state, 'executions'))) {
        const at = join(state, 'executions', x)
        const statePath = join(at, 'state.jsonl')
        if (existsSync(statePath)) {
          const text = readFileSync(statePath, 'utf8')
          for (const e of text.split('\n').map(parsed)) {
            if (e && e.kind === 'returned' && oldThreads.has(e.dispatch) && typeof e.cost_usd === 'number') spent.set(oldThreads.get(e.dispatch), (spent.get(oldThreads.get(e.dispatch)) || 0) + e.cost_usd)
          }
          const s = stateRewrite(text)
          row.steps += s.moved
          row.not_carried.push(...s.kept.map((key) => ({ execution: x, what: 'step', key, why: 'two old statuses key the same step now: its plan is asked again if it is next used' })))
          if (write && s.moved) replace(statePath, s.text)
        }
        for (const [dir, now, counted] of [
          ['closes', (c) => (c && OLD_RETURNS.includes(c.status) ? { ...c, status: 'request' } : null), 'closes'],
          ['returns', (r, name) => (PRODUCERS.includes(roles.get(name.slice(0, -'.json'.length))) ? returnNow(r) : null), 'returns'],
        ]) {
          for (const name of files(join(at, dir))) {
            const path = join(at, dir, name)
            const next = now(parsed(readFileSync(path, 'utf8')), name)
            if (!next) continue
            row[counted]++
            if (write) replace(path, JSON.stringify(next) + '\n')
          }
        }
      }
      for (const thread of new Set(oldThreads.values())) {
        row.not_carried.push({ what: 'session', thread, usd: Math.round((spent.get(thread) || 0) * 100) / 100, why: 'named by an old status: its call is made again if its request is next asked' })
      }
    }
    try {
      if (write) withLock(join(state, '.lock'), rewrite)
      else rewrite()
    } catch (err) {
      out.refused.push({ path: state, why: err.message })
    }
    if (row.recomposed + row.lines + row.messages + row.steps + row.closes + row.returns + row.not_carried.length) out.efforts.push(row)
  }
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
