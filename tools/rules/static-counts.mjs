// tools/rules/static-counts.mjs — the dispatch sites and the kinds of stop in lib/, held against the
// reference in tools/counts.json.
//
// Design: docs/DESIGN.md#self-checks. Each release is to shed dispatch sites and kinds of stop, and
// one that leaves names what replaces it in a `left` row. The rule judges the reference file, so it
// reads lib/ itself: lint hands a rule one file at a time and these counts span the tree.
// `node tools/rules/static-counts.mjs --write` refreshes the reference from source and keeps `left`.

import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { readText } from '../../lib/store.mjs'

export const id = 'static-counts'

export const applies = /^tools\/counts\.json$/

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const REFERENCE = 'tools/counts.json'

/** The calls that start an agent, all exported by lib/programs/common.mjs. */
const STARTERS = ['dispatch', 'dispatchJudge', 'deliver']
/** The stop builders of lib/boundaries/records.mjs, each by the parameter that names the kind. */
const BUILDERS = { escalated: 'reason', parked: 'ret', fault: 'channel' }
const RECORDS = 'lib/boundaries/records.mjs'
const MIGRATION = /^tools\/migrate-[^/]+\.mjs$/

/**
 * Replace the contents of strings and comments with spaces, preserving length and
 * newlines so offsets survive. Delimiters are kept.
 */
function blankStringsAndComments(source) {
  const out = source.split('')
  let i = 0
  const n = source.length

  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '
  }

  while (i < n) {
    const c = source[i]
    const next = source[i + 1]

    if (c === '/' && next === '/') {
      let j = i + 2
      while (j < n && source[j] !== '\n') j++
      blank(i, j)
      i = j
      continue
    }

    if (c === '/' && next === '*') {
      let j = i + 2
      while (j < n && !(source[j] === '*' && source[j + 1] === '/')) j++
      blank(i, Math.min(j + 2, n))
      i = j + 2
      continue
    }

    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1
      while (j < n) {
        if (source[j] === '\\') { j += 2; continue }
        if (source[j] === c) break
        j++
      }
      blank(i + 1, j)
      i = j + 1
      continue
    }

    i++
  }

  return out.join('')
}

const OPEN = '([{'
const CLOSE = ')]}'

/** Pure. The top-level argument spans of the call whose `(` is at `open`, and where it closes. */
function argsOf(code, open) {
  const spans = []
  let depth = 0
  let from = open + 1
  for (let i = open; i < code.length; i++) {
    const c = code[i]
    if (OPEN.includes(c)) depth++
    else if (CLOSE.includes(c)) {
      if (--depth === 0) {
        if (code.slice(from, i).trim()) spans.push({ from, to: i })
        return { spans, close: i }
      }
    } else if (c === ',' && depth === 1) {
      spans.push({ from, to: i })
      from = i + 1
    }
  }
  return { spans, close: code.length }
}

/** Pure. The value of a span that is one quoted string literal, else null. */
function literalOf(source, span) {
  if (!span) return null
  const m = /^'([^'\\]*)'$|^"([^"\\]*)"$/.exec(source.slice(span.from, span.to).trim())
  return m ? (m[1] ?? m[2]) : null
}

/** Pure. The literal value of key `key` of the object literal spanning `span`, else null. */
function propertyOf(code, source, span, key) {
  const text = code.slice(span.from, span.to)
  const start = text.search(/\S/)
  if (text[start] !== '{') return null
  const { spans } = argsOf(code, span.from + start)
  for (const s of spans) {
    const m = new RegExp('^\\s*' + key + '\\s*:').exec(code.slice(s.from, s.to))
    if (m) return literalOf(source, { from: s.from + m[0].length, to: s.to })
  }
  return null
}

/** Pure. Each top-level declaration's name and offset, in source order. */
function declarationsOf(code) {
  const re = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?\s*([\w$]+)|(?:const|let|var)\s+([\w$]+)\s*=)/gm
  return [...code.matchAll(re)].map((m) => ({ at: m.index, name: m[1] ?? m[2] }))
}

/** Pure. The top-level declaration holding offset `at`. */
function enclosing(decls, at) {
  let name = '<top>'
  for (const d of decls) {
    if (d.at > at) break
    name = d.name
  }
  return name
}

/** Pure. The offsets of the `(` of every call of `name`, not a method and not its definition. */
function callsOf(code, name) {
  const re = new RegExp('(?<![\\w$.]|function\\*?\\s*)' + name.replace('$', '\\$') + '\\s*\\(', 'g')
  return [...code.matchAll(re)].map((m) => m.index + m[0].length - 1)
}

/** Pure. The parameter names of a definition of `name` in `code`, function or arrow, else null. */
function paramsOf(code, name) {
  const m = new RegExp('^(?:export\\s+)?(?:async\\s+)?(?:function\\s+' + name + '\\s*\\(|(?:const|let)\\s+' + name + '\\s*=\\s*(?:async\\s*)?\\()', 'm').exec(code)
  if (!m) return null
  const { spans } = argsOf(code, m.index + m[0].length - 1)
  return spans.map((s) => code.slice(s.from, s.to).trim().replace(/\s*=[\s\S]*$/, ''))
}

/** Pure. Distinct identities, a repeat of one numbered from `#2` in source order. */
function numbered(ids) {
  const seen = new Map()
  return ids.map((x) => {
    const n = (seen.get(x) || 0) + 1
    seen.set(x, n)
    return n === 1 ? x : x + '#' + n
  })
}

/** Pure. One file's dispatch sites, as `<file>:<function>:<role or dynamic>`. */
function sitesOf(file, source) {
  const code = blankStringsAndComments(source)
  const decls = declarationsOf(code)
  const calls = STARTERS.flatMap((name) => callsOf(code, name).map((open) => ({ name, open, ...argsOf(code, open) })))
  const judged = calls.filter((c) => c.name === 'dispatchJudge')
  const inside = (c) => judged.some((j) => j !== c && j.open < c.open && c.open < j.close)
  const roleOf = (c) => {
    if (c.name !== 'dispatchJudge') return c.spans[1] ? propertyOf(code, source, c.spans[1], 'role') : null
    const run = calls.find((d) => d.name === 'dispatch' && c.open < d.open && d.open < c.close)
    return run ? roleOf(run) : null
  }
  return calls
    .filter((c) => !inside(c) && !STARTERS.includes(enclosing(decls, c.open)))
    .sort((a, b) => a.open - b.open)
    .map((c) => file + ':' + enclosing(decls, c.open) + ':' + (roleOf(c) ?? 'dynamic'))
}

/** Pure. One file's kinds of stop: the literal kind argument of each builder call. */
function stopsOf(file, source, canonical) {
  const code = blankStringsAndComments(source)
  const decls = declarationsOf(code)
  const out = []
  for (const [name, param] of Object.entries(BUILDERS)) {
    const at = (paramsOf(code, name) ?? canonical[name] ?? []).indexOf(param)
    for (const open of callsOf(code, name)) {
      const kind = literalOf(source, argsOf(code, open).spans[at < 0 ? 1 : at])
      out.push(name + ':' + (kind ?? file + ':' + enclosing(decls, open) + ':dynamic'))
    }
  }
  return out
}

/** Pure. The record kinds written by a literal: `.append('<kind>'` and a builder's `{ kind: '<kind>', fields`. */
function recordKindsOf(source) {
  const code = blankStringsAndComments(source)
  const re = /\.append\(\s*(?:'([^'\\]+)'|"([^"\\]+)")|\{\s*kind:\s*'([^'\\]+)'\s*,\s*fields\b/g
  return [...source.matchAll(re)].filter((m) => code[m.index] === source[m.index]).map((m) => m[1] ?? m[2] ?? m[3])
}

const sorted = (xs) => [...new Set(xs)].sort()

/**
 * Pure. The counts over `sources`, a map of repository paths to their text: lib/**\/*.mjs and the
 * tools/migrate-*.mjs files.
 * @param {Map<string, string>} sources
 */
export function countsOf(sources) {
  const lib = [...sources].filter(([f]) => /^lib\/.+\.mjs$/.test(f))
  const records = sources.get(RECORDS)
  const canonical = Object.fromEntries(Object.keys(BUILDERS).map((n) => [n, records ? paramsOf(blankStringsAndComments(records), n) : null]))
  return {
    dispatch_sites: sorted(lib.flatMap(([f, s]) => numbered(sitesOf(f, s)))),
    stop_kinds: sorted(lib.flatMap(([f, s]) => stopsOf(f, s, canonical))),
    shown: {
      lib_lines: lib.reduce((n, [, s]) => n + s.split('\n').filter((l) => l.trim()).length, 0),
      record_kinds: sorted(lib.flatMap(([, s]) => recordKindsOf(s))).length,
      migrations: [...sources.keys()].filter((f) => MIGRATION.test(f)).length,
    },
  }
}

/** Pure. The names a module's text exports. */
export function exportsOf(source) {
  const names = [...source.matchAll(/^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class)\s+([\w$]+)/gm)].map((m) => m[1])
  for (const m of source.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    names.push(...m[1].split(',').map((x) => x.trim().split(/\s+as\s+/).pop()).filter(Boolean))
  }
  return new Set(names)
}

const JOINS = ' joins the count; add it to tools/counts.json and name in the commit the line that pays for it'
const LEFT = ' left the count with nothing named in its place; add a `left` row'

/**
 * Pure. What the reference text says against the counts computed from source.
 * @param {string} text the reference, tools/counts.json
 * @param {{dispatch_sites: string[], stop_kinds: string[]}} computed
 * @param {(file: string) => Set<string> | null} exportsAt the exports of a repository file, null when it does not exist
 * @returns {Array<{line: number, message: string}>}
 */
export function findingsOf(text, computed, exportsAt) {
  let ref
  try {
    ref = JSON.parse(text)
  } catch (error) {
    return [{ line: 0, message: REFERENCE + ' is not JSON: ' + error.message }]
  }
  const lineOf = (s) => {
    const at = text.indexOf(JSON.stringify(s))
    return at < 0 ? 0 : text.slice(0, at).split('\n').length
  }
  const left = Array.isArray(ref.left) ? ref.left : []
  const gone = new Set(left.map((r) => r && r.what))
  const now = new Set([...computed.dispatch_sites, ...computed.stop_kinds])
  const out = []
  for (const key of ['dispatch_sites', 'stop_kinds']) {
    const listed = new Set(Array.isArray(ref[key]) ? ref[key] : [])
    for (const x of computed[key]) if (!listed.has(x)) out.push({ line: 0, message: '`' + x + '`' + JOINS })
    for (const x of listed) if (!now.has(x) && !gone.has(x)) out.push({ line: lineOf(x), message: '`' + x + '`' + LEFT })
  }
  for (const row of left) {
    const fields = ['what', 'admitted_by', 'next_catch']
    if (!row || fields.some((f) => typeof row[f] !== 'string' || !row[f].trim())) {
      out.push({ line: 0, message: 'a `left` row names ' + fields.join(', ') + ': ' + JSON.stringify(row) })
      continue
    }
    const line = lineOf(row.what)
    if (now.has(row.what)) out.push({ line, message: '`' + row.what + '` has a `left` row and is still in the source' })
    const m = /^([^:]+):([\w$]+)$/.exec(row.next_catch)
    const exported = m && exportsAt(m[1])
    if (!m) out.push({ line, message: '`left` row for `' + row.what + '`: next_catch `' + row.next_catch + '` is not <file>:<exported name>' })
    else if (!exported) out.push({ line, message: '`left` row for `' + row.what + '`: next_catch names ' + m[1] + ', which does not exist' })
    else if (!exported.has(m[2])) out.push({ line, message: '`left` row for `' + row.what + '`: ' + m[1] + ' exports no `' + m[2] + '`' })
  }
  return out
}

/** The sources `countsOf` reads, from the plugin tree. */
function treeSources() {
  const sources = new Map()
  for (const entry of readdirSync(join(ROOT, 'lib'), { recursive: true })) {
    const file = 'lib/' + String(entry).split('\\').join('/')
    if (file.endsWith('.mjs')) sources.set(file, readText(join(ROOT, file)))
  }
  for (const name of readdirSync(join(ROOT, 'tools'))) {
    if (MIGRATION.test('tools/' + name)) sources.set('tools/' + name, '')
  }
  return sources
}

const exportsOnDisk = (file) => {
  const text = readText(join(ROOT, file))
  return text === null ? null : exportsOf(text)
}

/**
 * Reads lib/ and the files `left` rows name.
 * @param {string} source the reference's text
 * @returns {Array<{line: number, message: string}>}
 */
export function check(source) {
  return findingsOf(source, countsOf(treeSources()), exportsOnDisk)
}

const isMain = import.meta.main ??
  (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)

if (isMain) {
  if (process.argv[2] !== '--write') {
    console.error('usage: node tools/rules/static-counts.mjs --write')
    process.exit(2)
  }
  const held = readText(join(ROOT, REFERENCE))
  const { dispatch_sites, stop_kinds, shown } = countsOf(treeSources())
  const left = held === null ? [] : JSON.parse(held).left || []
  writeFileSync(join(ROOT, REFERENCE), JSON.stringify({ dispatch_sites, stop_kinds, left, shown }, null, 2) + '\n', 'utf8')
  console.log(REFERENCE + ': ' + dispatch_sites.length + ' dispatch sites, ' + stop_kinds.length + ' kinds of stop')
}
