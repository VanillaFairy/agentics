// lib/spec.mjs — a folder's DESIGN.md read as data: its sections, its Decisions rows, its graded
// open questions and its plan entries; the checks that place one spec in its effort; and the hash
// an approval rests on.
//
// Design: docs/DESIGN.md#specs-approval-and-compile.
//
// A spec is prose for the user except three parsed forms, and this file is their only reader. It
// refuses; it never repairs. Every problem names the file and the line, because the person who
// wrote the spec fixes it there. Line endings and a byte-order mark are normalised before hashing
// or parsing, so a checkout that turned LF into CRLF never reads as an edit.

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { specBounds, specSizeProblems, taskSizeProblems } from './atomicity.mjs'
import { artefactPart } from './briefs/probe.mjs'
import { COMMAND_NAMES, commandsOf } from './gotchas.mjs'
import { readLog } from './ledger.mjs'
import { canonical, fnv1a } from './plan-digest.mjs'
import { EFFORTS, MODELS } from './tiers.mjs'
import {
  ROOT_ID, SPEC_FILE, agenticsRoot, ancestorsOf, envelope, flagOf, folderFlag, handleArgs, git, mainCheckout, mkdirState, nodeIdProblem, parentOf, posix, safeSlug,
  specCopyPath, specPath, textOf,
} from './store.mjs'
import { ownedOf } from './reactions.mjs'
import { contractProblems, nodeProblems, normalizeNode, promiserOf, readTree, roleFitsRigor } from './tree.mjs'
import { trace } from './traceability.mjs'

export const SECTIONS = ['Intent', 'Decisions', 'Design', 'Plan', 'Open questions', 'Evidence']
/** The sections a review of a spec reads and does not attack: what a planner was handed and what a run met is no design. */
export const UNATTACKED = ['Evidence']
export const ENTRY_KINDS = ['sub-effort', 'task', 'deferred', 'dropped']
export const ENTRY_KEYS = ['realises', 'goal', 'after', 'author', 'provides', 'consumes', 'rigor', 'role',
  'expects', 'reads', 'runs', 'ground', 'shared', 'dispatch', 'label', 'cites', 'lines']
export const GRADES = ['blocking', 'parked', 'lookup', 'compost']

export const LABEL_MAX = 16
const TASK_ONLY = ['rigor', 'role', 'expects', 'reads', 'runs', 'dispatch', 'cites', 'lines']
const SUB_EFFORT_ONLY = ['author', 'shared']
const LISTS = ['realises', 'goal', 'after', 'expects', 'reads', 'runs', 'ground', 'shared']
const FENCE = /^\s*(```|~~~)/

const normalise = (text) => textOf(text ?? '')
const unquote = (s) => s.trim().replace(/^`(.*)`$/, '$1').trim()
const childOf = (folder, name) => (folder === ROOT_ID ? name : folder + '/' + name)

/** Pure. fnv1a over the canonical form of the spec's text, line endings and BOM normalised. */
export const hashSpec = (text) => fnv1a(canonical(normalise(text)))

/**
 * The change from the text compile kept for `folder` under `hash` to the spec as it stands: git's
 * hunks only, its header naming two paths a reader has no use for. `no_copy` when no intact copy is
 * kept, `no_diff` when git shows no change.
 *
 * @returns {{ok: true, copy: string, diff: string}|{ok: false, kind: 'no_copy'|'no_diff'}}
 */
export function keptSpecDiff(repo, effort, folder, hash) {
  const copy = specCopyPath(repo, effort, folder, hash)
  if (keptSpecText(repo, effort, folder, hash) === null) return { ok: false, kind: 'no_copy' }
  const raw = git(dirname(copy), ['diff', '--no-index', '--no-color', '--ignore-cr-at-eol', '-U3', '--', copy, specPath(repo, effort, folder)]).stdout
  if (!raw.includes('\n@@')) return { ok: false, kind: 'no_diff' }
  return { ok: true, copy, diff: raw.slice(raw.indexOf('\n@@') + 1).trimEnd() }
}

/** The text of `folder`'s spec kept under `hash`, or null when no intact copy is kept. */
export function keptSpecText(repo, effort, folder, hash) {
  const copy = hash ? specCopyPath(repo, effort, folder, hash) : ''
  const text = copy && existsSync(copy) ? readFileSync(copy, 'utf8') : null
  return text !== null && hashSpec(text) === hash ? text : null
}

/** Keep `text`, a spec of `folder`, under its hash, where compile keeps the texts it built from (`keptSpecText`). Its hash. */
export function keepSpecText(repo, effort, folder, text) {
  const hash = hashSpec(text)
  if (keptSpecText(repo, effort, folder, hash) === null) {
    const copy = specCopyPath(repo, effort, folder, hash)
    mkdirState(dirname(copy))
    writeFileSync(copy, text, 'utf8')
  }
  return hash
}

/** Split on commas that sit outside parentheses, and with `quoted` outside double quotes too. */
function splitTop(value, { quoted = false } = {}) {
  const out = []
  let depth = 0
  let quote = false
  let cur = ''
  for (const ch of value) {
    if (quoted && ch === '"') quote = !quote
    if (ch === '(' && !quote) depth++
    if (ch === ')' && !quote) depth = Math.max(0, depth - 1)
    if (ch === ',' && depth === 0 && !quote) {
      out.push(cur)
      cur = ''
    } else cur += ch
  }
  out.push(cur)
  return out.map(unquote).filter(Boolean)
}

/** A table row's cells, with `\|` read as a literal pipe. */
const cellsOf = (line) => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '')
  .split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim())
const isSeparator = (line) => /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line.trim())

/**
 * Whose word a decision row is, by the words its why cell opens with: an answer of the user's to a
 * question asked (`answered #<seq>`, the seq of the `answered` line), a sentence of theirs on record,
 * a rule of theirs, a delegation of theirs, or a choice the run made and lists for veto.
 */
export const SOURCES = [
  { source: 'answered', pattern: /^answered #(\d+)\b/ },
  { source: 'on record', pattern: /^on record: "[^"]+"/ },
  { source: 'rule', pattern: /^rule R\d+\b/ },
  { source: 'delegated', pattern: /^delegated: "([^"]+)"/ },
  { source: 'chosen by the run', pattern: /^chosen by the run\b/ },
]

/** Pure. The source a why cell opens with (`SOURCES`), '' for none, and the `answered` seq it names. */
function sourceOf(why) {
  const found = SOURCES.map((s) => ({ s, m: s.pattern.exec(why) })).find((x) => x.m)
  return {
    source: found ? found.s.source : '', answered: found && found.s.source === 'answered' ? Number(found.m[1]) : 0,
    quote: found && found.s.source === 'delegated' ? found.m[1] : '',
  }
}

function parseDecisions(rows, at) {
  const out = []
  for (let i = 0; i < rows.length; i++) {
    const { text, line } = rows[i]
    if (!text.trim().startsWith('|') || isSeparator(text)) continue
    if (rows[i + 1] && isSeparator(rows[i + 1].text)) continue // the header row
    const cells = cellsOf(text)
    if (cells.length !== 3) {
      at(line, 'a Decisions row has three cells — | id | decision | why | — this one has ' + cells.length)
      continue
    }
    const [id, decision, why] = cells
    if (!id) at(line, 'a decision has no id')
    if (!decision) at(line, 'decision ' + id + ' has no text')
    if (!why) at(line, 'decision ' + id + ' has no why — a decision carries the user\'s reason')
    if (id && decision && why) out.push({ id, text: decision, why, line, ...sourceOf(why) })
  }
  return out
}

function parseQuestions(rows, at) {
  const out = []
  for (const { text, line } of rows) {
    if (text.trim() === '') continue
    if (/^\s/.test(text)) {
      if (out.length) out[out.length - 1].text += '\n' + text.trim()
      continue
    }
    if (!text.startsWith('- ')) continue
    const m = /^- \*\*([^*]+?):\*\*\s*(.*)$/.exec(text)
    if (!m) {
      at(line, 'an open question starts with its grade: "- **blocking:** …", "- **parked (reopens at <x>):** …", "- **lookup:** …" or "- **compost:** …"')
      continue
    }
    const label = m[1].trim()
    const parked = /^parked \(reopens at (.+)\)$/.exec(label)
    if (parked) out.push({ grade: 'parked', reopens: parked[1].trim(), text: m[2].trim(), line })
    else if (label === 'parked') at(line, 'a parked question says what reopens it: "- **parked (reopens at <x>):** …"')
    else if (GRADES.includes(label)) out.push({ grade: label, reopens: '', text: m[2].trim(), line })
    else at(line, 'unknown grade "' + label + '" — grades are blocking, parked (reopens at <x>), lookup, compost')
  }
  return out
}

const blank = (name, kind, line, group = '') => ({
  name, kind, line, group, title: '', context: '', realises: [], goal: [], after: [], author: 'you', provides: [],
  consumes: [], rigor: '', role: '', expects: [], reads: [], runs: [], ground: [], shared: [], dispatch: {},
  label: '', criteria: [], given: [], cites: [], lines: null, fieldLines: {},
})

function field(entry, part, line, at) {
  const m = /^([a-z-]+):\s*(.*)$/.exec(part.trim())
  if (!m) return at(line, 'a field is "key: value", not "' + part.trim() + '"')
  const [, key, value] = m
  if (!ENTRY_KEYS.includes(key)) return at(line, 'unknown key "' + key + '" — keys are ' + ENTRY_KEYS.join(', '))
  if (entry.given.includes(key)) return at(line, 'key "' + key + '" is written twice on ' + entry.name)
  entry.given.push(key)
  entry.fieldLines[key] = line
  if (LISTS.includes(key)) entry[key] = splitTop(value)
  else if (key === 'author') {
    if (value.trim() === 'you' || value.trim() === 'planner') entry.author = value.trim()
    else at(line, 'author is you or planner, not "' + value.trim() + '"')
  } else if (key === 'provides') {
    for (const item of splitTop(value, { quoted: true })) {
      const c = /^([^\s(]+)\s*\(([^)]*)\)(?:\s*"([^"]*)")?$/.exec(item)
      if (c && c[3] !== undefined && !c[3].trim()) at(line, 'the part ' + c[1] + ' declares is a ### or #### heading of the Design, not ""')
      else if (c) entry.provides.push({ name: c[1], paths: splitTop(c[2]), ...(c[3] !== undefined ? { part: c[3].trim() } : {}) })
      else at(line, 'a provided contract is "<name> (<path>, …)", optionally followed by "<part>" — "' + item + '" is not')
    }
  } else if (key === 'cites') {
    for (const item of splitTop(value, { quoted: true })) {
      const q = /^"([^"]*)"$/.exec(item)
      if (item === 'Design') entry.cites.push({ whole: true })
      else if (q && q[1].trim()) entry.cites.push({ part: q[1].trim() })
      else at(line, 'cites names Design, or a "<part>" of it in double quotes, not "' + item + '"')
    }
  } else if (key === 'consumes') entry.consumes = splitTop(value).map((name) => ({ name }))
  else if (key === 'dispatch') {
    for (const item of splitTop(value)) {
      const d = /^(producer|reviewer)=([a-z0-9.-]+)\/([a-z]+)$/.exec(item)
      if (d && !MODELS.includes(d[2])) at(line, 'dispatch names model "' + d[2] + '" — models are ' + MODELS.join(', '))
      else if (d && !EFFORTS.includes(d[3])) at(line, 'dispatch names effort "' + d[3] + '" — efforts are ' + EFFORTS.join(', '))
      else if (d) entry.dispatch[d[1]] = { model: d[2], effort: d[3] }
      else at(line, 'dispatch is "producer=<model>/<effort>, reviewer=<model>/<effort>", not "' + item + '"')
    }
  } else if (key === 'label') {
    const label = unquote(value).trim()
    // A label is what a node's block in the viewer shows, and a longer one does not fit it.
    if (label && label.length <= LABEL_MAX) entry.label = label
    else at(line, 'a label is the work in at most ' + LABEL_MAX + ' characters, not "' + label + '"')
  } else if (key === 'lines') {
    if (/^\d+$/.test(unquote(value))) entry.lines = Number(unquote(value))
    else at(line, 'lines is a whole number, the lines the task\'s change is expected to add and delete, not "' + value.trim() + '"')
  } else entry[key] = unquote(value) // rigor, role
}

/**
 * Plan entries and groups from the Plan section's own lines. An entry opens on
 * `- **<name>** — <kind>`; its continuation lines carry ` · key: value` fields, `- [ ]` criteria,
 * and prose (the first line is the title, the rest is context). A column-0 line that opens no entry
 * closes whatever is open. A `### <name> — group` heading opens a group: the prose under it, up to
 * its first entry, is its title and context, and every entry after it belongs to it until the next
 * group heading.
 */
function parsePlan(rows, at) {
  const entries = []
  const groups = []
  let current = null
  let context = null
  let group = null
  let groupProse = false

  const close = () => {
    if (current) {
      current.context = context.join('\n').trim()
      if (!current.title) at(current.line, current.name + ' needs a title')
      entries.push(current)
    }
    current = null
    context = null
  }
  const closeGroup = () => {
    if (group) {
      group.context = group.context.join('\n').trim()
      if (!group.title) at(group.line, 'group ' + group.name + ' needs a title')
      groups.push(group)
    }
    group = null
    groupProse = false
  }

  for (const { text, line } of rows) {
    const heading = /^(#{3,})\s+(.*)$/.exec(text)
    if (heading) {
      close()
      closeGroup()
      const g = heading[1] === '###' ? /^(\S+) — group((?:\s*·.*)?)$/.exec(heading[2].trim()) : null
      if (!g) {
        at(line, 'a heading in the Plan opens a group: "### <name> — group"')
        continue
      }
      const holder = blank(g[1], 'group', line)
      for (const part of g[2].split(/\s*·\s*/)) if (part.trim() !== '') field(holder, part, line, at)
      for (const key of holder.given) if (key !== 'after') at(line, key + ' is not a group\'s field — a group carries only after')
      group = { name: g[1], line, title: '', context: [], after: holder.after }
      groupProse = true
      continue
    }

    const opens = /^- \*\*([^*]+)\*\*(.*)$/.exec(text)
    if (opens) {
      close()
      groupProse = false
      const name = opens[1]
      const rest = opens[2]
      if (!rest.startsWith(' — ')) {
        at(line, 'the separator after the name is " — " (em dash between spaces)')
        continue
      }
      const parts = rest.slice(3).split(/\s*·\s*/)
      const kind = parts[0]
      current = blank(name, kind, line, group ? group.name : '')
      context = []
      if (!ENTRY_KINDS.includes(kind)) at(line, 'unknown kind "' + kind + '" — kinds are ' + ENTRY_KINDS.join(', '))
      for (const part of parts.slice(1)) if (part.trim() !== '') field(current, part, line, at)
      continue
    }

    if (text.trim() === '') {
      if (current) context.push('')
      else if (groupProse && group.title) group.context.push('')
      continue
    }

    if (groupProse && !text.trimStart().startsWith('- ')) {
      if (!group.title) group.title = text.trim()
      else group.context.push(text.trim())
      continue
    }

    if (/^\S/.test(text)) {
      if (text.startsWith('- ')) at(line, 'not a plan entry: an entry starts "- **<name>** — <kind>"')
      else close()
      continue
    }

    if (!current) continue

    const trimmed = text.trim()
    if (trimmed.startsWith('·')) {
      for (const part of trimmed.slice(1).split(/\s*·\s*/)) if (part.trim() !== '') field(current, part, line, at)
      continue
    }
    const criterion = /^- \[( |x|X)\]\s+(.*)$/.exec(trimmed)
    if (criterion) {
      if (criterion[1] !== ' ') {
        at(line, 'a criterion is never checked off in a spec — status is derived')
        continue
      }
      const body = criterion[2]
      if (body.startsWith('HUMAN:')) {
        current.criteria.push({ text: body, check: '', line })
        continue
      }
      const checked = /^(.*?)\s+—\s+check:\s+`([^`]+)`\s*$/.exec(body)
      if (checked) {
        current.criteria.push({ text: checked[1], check: checked[2], line })
        continue
      }
      at(line, 'names no check: end it " — check: `<command>`", or start it "HUMAN:"')
      continue
    }
    if (trimmed.startsWith('- [')) {
      at(line, 'a criterion is "- [ ] <text> — check: `<command>`"')
      continue
    }
    if (!current.title) current.title = trimmed
    else context.push(trimmed)
  }
  close()
  closeGroup()
  return { entries, groups }
}

/** Pure. Parse one DESIGN.md. Never throws; problems carry 1-based lines. */
export function parseSpec(text, { file = 'DESIGN.md' } = {}) {
  const problems = []
  const at = (line, problem) => problems.push({ file, line, problem })
  const lines = normalise(text).split('\n')

  let title = ''
  let titleFound = false
  let sawHeading = false
  let fenceOpen = false
  let highestIndex = -1
  let current = null
  let body = []
  const sections = {}
  const sectionRows = { Decisions: [], 'Open questions': [], Plan: [] }

  const closeSection = () => {
    if (current) sections[current].body = body.join('\n').trim()
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const lineNo = i + 1

    if (FENCE.test(line)) {
      fenceOpen = !fenceOpen
      if (current) body.push(line)
      continue
    }
    if (fenceOpen) {
      if (current) body.push(line)
      continue
    }

    const heading = /^## (.*)$/.exec(line)
    if (heading) {
      closeSection()
      sawHeading = true
      const name = heading[1].trim()
      current = null
      body = []
      if (!SECTIONS.includes(name)) {
        at(lineNo, 'an unknown section "' + name + '"')
        continue
      }
      if (sections[name]) {
        at(lineNo, 'a second ' + name + ' section')
        continue
      }
      const idx = SECTIONS.indexOf(name)
      if (idx < highestIndex) at(lineNo, 'the ' + name + ' section is out of order')
      highestIndex = Math.max(highestIndex, idx)
      sections[name] = { line: lineNo, body: '' }
      current = name
      continue
    }

    if (!titleFound && !sawHeading && /^# /.test(line)) {
      title = line.slice(2).trim()
      titleFound = true
      continue
    }

    if (current) {
      body.push(line)
      if (sectionRows[current]) sectionRows[current].push({ text: line, line: lineNo })
    }
  }
  closeSection()

  if (!titleFound) at(1, 'the spec has no title: start it with "# <title>"')
  for (const name of SECTIONS) if (!sections[name]) at(1, 'the spec is missing its ' + name + ' section')

  const decisions = parseDecisions(sectionRows.Decisions, at)
  const questions = parseQuestions(sectionRows['Open questions'], at)
  const { entries, groups } = parsePlan(sectionRows.Plan, at)

  return { file, title, sections, decisions, questions, entries, groups, problems }
}

/**
 * Pure. The problems of one parsed spec in its place in the effort (see docs/DESIGN.md#storage):
 * decision ids and their prefix, what each entry realises and waits for, names, keys per kind,
 * a planner-written spec's lack of decisions, and — when the effort's contracts are known — what
 * each entry consumes.
 */
export function checkSpec(spec, { folderId = ROOT_ID, definedAbove = new Set(), authoredBy = 'you', contracts } = {}) {
  const out = []
  const at = (line, problem) => out.push({ file: spec.file, line, problem })
  const prefix = folderId === ROOT_ID ? '' : folderId.split('/').join('.') + '.'
  const idRule = new RegExp('^' + prefix.replace(/\./g, '\\.') + 'D[1-9][0-9]*$')

  const own = new Set()
  for (const d of spec.decisions) {
    if (!idRule.test(d.id)) at(d.line, 'decision id ' + d.id + ' should be ' + prefix + 'D<n> in this folder')
    if (own.has(d.id)) at(d.line, 'decision ' + d.id + ' is defined twice')
    own.add(d.id)
  }
  if (authoredBy === 'planner' && spec.decisions.length) {
    at(spec.decisions[0].line, 'a planner-written spec states no decisions — a decision is the user\'s (IL4)')
  }

  const groups = spec.groups || []
  const names = new Set()
  for (const e of [...groups, ...spec.entries]) {
    if (safeSlug(e.name) !== e.name) at(e.line, 'the name "' + e.name + '" breaks the segment rule: lower-case letters, digits and single dashes')
    else if (names.has(e.name)) at(e.line, 'a second entry or group named ' + e.name)
    names.add(e.name)
  }
  const provided = new Set(spec.entries.flatMap((e) => e.provides.map((c) => c.name)))
  const checkAfter = (e) => {
    for (const a of e.after) {
      if (a.startsWith('/')) {
        if (a === '/' || nodeIdProblem(a.slice(1))) at(e.line, e.name + ' waits for ' + a + ', which is not a path of folder names')
      } else if (a === e.name || a === e.group) at(e.line, e.name + ' waits for ' + (a === e.name ? 'itself' : 'its own group'))
      else if (!names.has(a)) at(e.line, e.name + ' waits for ' + a + ', which is no entry or group of this plan (a path from the root folder starts with /)')
    }
  }

  for (const g of groups) {
    checkAfter(g)
    for (const a of g.after) {
      if (spec.entries.some((e) => e.name === a && e.group === g.name)) at(g.line, 'group ' + g.name + ' waits for ' + a + ', a task inside it')
    }
    // A group holding only dropped entries keeps their ids, and compile gives it up with them.
    const held = spec.entries.filter((e) => e.group === g.name)
    if (!held.some((e) => e.kind === 'task') && !held.some((e) => e.kind === 'dropped')) at(g.line, 'group ' + g.name + ' holds no task')
  }
  for (const e of spec.entries) {
    for (const id of e.realises) {
      if (!own.has(id) && !definedAbove.has(id)) at(e.line, e.name + ' realises ' + id + ', which neither this spec nor an ancestor defines')
    }
    checkAfter(e)
    if (e.group && e.kind === 'sub-effort') at(e.line, 'a group holds tasks, and ' + e.name + ' is a sub-effort — move it above the first group')
    for (const key of TASK_ONLY) if (e.kind !== 'task' && e.given.includes(key)) at(e.line, key + ' is a task\'s field, and ' + e.name + ' is a ' + e.kind)
    for (const key of SUB_EFFORT_ONLY) if (e.kind !== 'sub-effort' && e.given.includes(key)) at(e.line, key + ' is a sub-effort\'s field, and ' + e.name + ' is a ' + e.kind)
    if (e.kind === 'task' && e.criteria.length === 0) at(e.line, 'task ' + e.name + ' needs at least one criterion')
    if (e.kind !== 'task') for (const c of e.criteria) at(c.line, 'only a task has criteria')
    for (const p of declarationProblems(spec, e)) at(p.line, p.problem)
    if (contracts) {
      for (const c of e.consumes) {
        if (!provided.has(c.name) && !contracts.has(c.name)) at(e.line, e.name + ' consumes ' + c.name + ', which no entry of this effort provides')
      }
    }
  }
  return out
}

/** Pure. A spec's Design body, trimmed; '' when it has none. */
const designBody = (spec) => (spec && spec.sections && spec.sections.Design ? spec.sections.Design.body.trim() : '')

/**
 * Pure. A Design body's parts: each `###` or `####` heading outside a fence, and its text from the
 * heading line to the next heading at its level or above.
 */
function designParts(body) {
  const lines = normalise(body).split('\n')
  const heads = []
  let fence = false
  lines.forEach((line, at) => {
    if (FENCE.test(line)) fence = !fence
    const h = fence ? null : /^(#{1,4})\s+(.*)$/.exec(line)
    if (h) heads.push({ at, level: h[1].length, heading: h[2].trim() })
  })
  return heads.filter((h) => h.level >= 3).map((h) => {
    const next = heads.find((o) => o.at > h.at && o.level <= h.level)
    return { heading: h.heading, text: lines.slice(h.at, next ? next.at : lines.length).join('\n').trim() }
  })
}

const partKey = (s) => String(s).toLowerCase().replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim()

/**
 * Pure. The one part of `parts` (`designParts`) a declared `name` resolves to: the part whose heading
 * is the name, else the part whose heading starts with it before a space or a bracket; case, markup
 * and spacing ignored. `{part}`, or `{problem}`: `none` when no heading answers, `many` when more than
 * one does. It never guesses past that.
 */
export function designPart(parts, name) {
  const key = partKey(name)
  const exact = key ? parts.filter((p) => partKey(p.heading) === key) : []
  const found = exact.length || !key ? exact
    : parts.filter((p) => [' ', '(', '['].some((b) => partKey(p.heading).startsWith(key + b)))
  return found.length === 1 ? { part: found[0] } : { problem: found.length ? 'many' : 'none' }
}

/** Pure. Why `name` resolves to no one part of `design`, as the end of a refusal; '' when it resolves. */
function partProblem(design, name) {
  if (!design) return ', and this spec\'s Design is empty'
  const r = designPart(designParts(design), name)
  if (r.part) return ''
  return r.problem === 'many'
    ? ', which more than one ### or #### heading of this spec\'s Design answers to: quote the one you mean whole'
    : ', which no ### or #### heading of this spec\'s Design answers to'
}

/**
 * Pure. What a task's `cites` declares of its spec's Design, resolved: `parts`, the whole Design as
 * one part (heading '') when it cites `Design`, else each quoted part once, in order; `problems`, a
 * sentence for each citation the Design cannot answer. An executor's worktree holds no spec, so its
 * brief carries these parts. Nothing in the entry's prose is read as a citation.
 */
export function citedDesign(spec, entry) {
  const design = designBody(spec)
  const cites = entry.cites || []
  const why = ' — its executor learns the contracts it builds to only from its brief'
  if (cites.some((c) => c.whole)) {
    return design ? { parts: [{ heading: '', text: design }], problems: [] }
      : { parts: [], problems: [entry.name + ' cites this spec\'s Design, which is empty' + why] }
  }
  const all = designParts(design)
  const parts = []
  const problems = []
  for (const c of cites) {
    const r = designPart(all, c.part)
    if (r.part && !parts.includes(r.part)) parts.push(r.part)
    if (!r.part) problems.push(entry.name + ' cites "' + c.part + '"' + partProblem(design, c.part) + why)
  }
  return { parts, problems }
}

/** Pure. Whether `part`, a Design heading or `Design` for the whole, names what `text`'s Design holds. */
/** Pure. The headings of the Design parts of spec `text` (`designParts`). */
export const designHeadings = (text) => designParts(designBody(parseSpec(text))).map((p) => p.heading)

export function citesDesign(text, part) {
  const design = designBody(parseSpec(text))
  if (!design) return false
  return partKey(part) === 'design' || Boolean(designPart(designParts(design), part).part)
}

/** Pure. The lines of spec `text` and the span under the heading of its Design part `heading` (the whole Design for '' or `Design`); null when no one part answers. */
function designSpan(text, heading) {
  const lines = normalise(text).split('\n')
  const heads = []
  let fence = false
  lines.forEach((line, at) => {
    if (FENCE.test(line)) fence = !fence
    const h = fence ? null : /^(#{1,4})\s+(.*)$/.exec(line)
    if (h) heads.push({ at, level: h[1].length, heading: h[2].trim() })
  })
  const end = (h) => (heads.find((o) => o.at > h.at && o.level <= h.level) || { at: lines.length }).at
  const design = heads.find((h) => h.level === 2 && partKey(h.heading) === 'design')
  if (!design) return null
  const whole = !partKey(heading) || partKey(heading) === 'design'
  const found = whole ? design : designPart(heads.filter((h) => h.at > design.at && h.at < end(design) && h.level >= 3), heading).part
  return found ? { lines, from: found.at + 1, to: end(found) } : null
}

/** Pure. The text of Design part `heading` of spec `text`, under its heading line; null when no one part answers. */
export function designSection(text, heading) {
  const s = designSpan(text, heading)
  return s ? s.lines.slice(s.from, s.to).join('\n').trim() : null
}

/** Pure. Spec `text` with the text under the heading of its Design part `heading` replaced by `body`; null when no one part answers. */
export function withDesignSection(text, heading, body) {
  const s = designSpan(text, heading)
  return s ? [...s.lines.slice(0, s.from), '', String(body).trim(), '', ...s.lines.slice(s.to)].join('\n') : null
}

/** Pure. `text` as its title and the `## ` sections `keep` names, for a brief that links the rest. */
export function specSections(text, keep) {
  const spec = parseSpec(text)
  return ['# ' + spec.title, ...keep.filter((name) => spec.sections[name]).map((name) => '## ' + name + '\n\n' + spec.sections[name].body)].join('\n\n')
}

/** The spec of a folder as compile last kept it, else as it stands: a `specAt` for `ownerEntry`. */
function keptSpecAt(repo, effort) {
  const compiled = readLog(repo, effort, 'ledger').entries.filter((l) => l.kind === 'compiled')
  return (folder) => {
    const line = compiled.findLast((l) => l.folder === folder)
    try {
      if (line) return parseSpec(readFileSync(specCopyPath(repo, effort, folder, line.hash), 'utf8'), { file: fileOf(repo, effort, folder) })
    } catch {
      // No intact copy kept: the spec as it stands.
    }
    return readSpecAt(repo, effort, folder)
  }
}

/**
 * What the entry that made `id` cites of its spec's Design (`citedDesign`), read from the text
 * compile last kept for that folder, else the spec as it stands: `{file, parts, problems}`, or null
 * when no spec's entry makes `id`. A task the run's rewrite added has no entry: it cites what the
 * entry of the task it was written for cites (`asker` on its `recomposed` record).
 */
export function designCitedBy(repo, effort, id) {
  const specAt = keptSpecAt(repo, effort)
  const owner = ownerEntry(id, specAt)
  if (!owner || !owner.spec) return null
  const entry = owner.entry || runEntryOf(repo, effort, id, specAt, owner.folder)
  return entry ? { file: owner.spec.file, ...citedDesign(owner.spec, entry) } : null
}

/** The entry of the task a standing recomposition that added `id` was written for, in the same folder's spec; null for none. */
function runEntryOf(repo, effort, id, specAt, folder) {
  const tree = readTree(repo, effort)
  const held = ownedOf(tree.nodes, tree.events).get(id)
  const r = held && tree.events.find((e) => e.seq === held.recomposed)
  const asked = r ? ownerEntry(String(r.asker || ''), specAt) : null
  return asked && asked.folder === folder ? asked.entry : null
}

/**
 * What defines each contract `node` consumes whose provider declares a part of its spec's Design:
 * `{name, paths, file, part, text}`, the provider the shallowest live node promising it, its entry
 * and Design read as compile last kept them; `text` null when that text holds no such part.
 */
export function consumedParts(repo, effort, nodes, node) {
  const specAt = keptSpecAt(repo, effort)
  const live = [...nodes.values()].filter((n) => !n.retired)
  return node.consumes.flatMap(({ name }) => {
    const promise = promiserOf(live, name)
    const owner = promise && ownerEntry(promise.id, specAt)
    const declared = owner && owner.entry ? owner.entry.provides.find((c) => c.name === name) : null
    if (!declared || !declared.part) return []
    const found = designPart(designParts(designBody(owner.spec)), declared.part)
    return [{ name, paths: promise.contract.paths, file: owner.spec.file, part: declared.part, text: found.part ? found.part.text : null }]
  })
}

/**
 * Pure. The Design part `spec`'s entries declare for contract `name`: '' — the whole Design — when
 * none declares one, or when its providers here declare different parts.
 */
export function declaredPart(spec, name) {
  const parts = new Set(spec.entries.flatMap((e) => e.provides.filter((c) => c.name === name).map((c) => c.part || '')))
  return parts.size === 1 ? [...parts][0] : ''
}

/**
 * Pure. What defines contract `name` in a spec, as one string to compare across two texts of it:
 * every entry that provides it with its paths and the part it declares, and the Design part `part`
 * names, or the whole Design when `part` is ''. Compile reads both texts under the current
 * declaration, so a text that declared another part differs by its providers. Null when the text
 * holds no one part `part` resolves to, which never equals a text that does.
 */
export function contractDefinition(spec, name, part = '') {
  const providers = spec.entries.flatMap((e) => e.provides.filter((c) => c.name === name).map((c) => ({ entry: e.name, paths: [...c.paths].sort(), part: c.part || '' })))
    .sort((a, b) => (a.entry < b.entry ? -1 : 1))
  const design = designBody(spec)
  if (!part) return JSON.stringify({ providers, text: design })
  const found = designPart(designParts(design), part)
  return found.part ? JSON.stringify({ providers, text: found.part.text }) : null
}

// The forms a task's text cited the Design by before `cites`. Matched only to refuse a task that
// declares none, never read as a citation.
const PROSE_CITE = /\bDesign(?:'s|’s)\s+(?:section\s+)?["“][^"”\n]+["”]|["“][^"”\n]+["”]\s+(?:block|section|subsection)\s+of\s+(?:the|this spec(?:'s|’s))\s+Design\b|\bDesign\s*›/

/**
 * Pure. A spec's entries' declarations of its Design that do not resolve: each task's `cites`, and
 * each declared contract part; and a task with no `cites` whose text cites the Design in a form a
 * spec used before `cites`, whose brief would carry none of it.
 */
function declarationProblems(spec, entry) {
  const design = designBody(spec)
  const lineOf = (key) => (entry.fieldLines && entry.fieldLines[key]) || entry.line
  const out = entry.kind === 'task' ? citedDesign(spec, entry).problems.map((problem) => ({ line: lineOf('cites'), problem })) : []
  if (entry.kind === 'task' && !entry.given.includes('cites') && PROSE_CITE.test(entry.title + '\n' + entry.context)) {
    out.push({ line: entry.line, problem: entry.name + ' cites the Design in its text, which its brief no longer carries: declare it as cites: Design or cites: "<part>"; node tools/migrate-design-cites.mjs writes it once for every spec' })
  }
  for (const c of entry.provides.filter((x) => x.part)) {
    const why = partProblem(design, c.part)
    if (why) out.push({ line: lineOf('provides'), problem: entry.name + ' provides ' + c.name + ' "' + c.part + '"' + why })
  }
  return out
}

/** Pure. The node id compile gives an entry of `folder`'s plan: under its group when it has one. */
export const entryId = (folder, e) => childOf(folder, e.group ? e.group + '/' + e.name : e.name)

/**
 * Pure. Where the entry that makes `id` lives: `{folder, spec, entry}`. The folder is the parent,
 * or the grandparent when the parent is a group of the grandparent's plan (a group has no spec of
 * its own). `spec` is null when that folder has none; `entry` is null when no entry names `id`.
 * `specAt(folderId)` returns a parsed spec or null.
 */
export function ownerEntry(id, specAt) {
  const parent = parentOf(id)
  if (parent === null) return null
  const name = id.slice(id.lastIndexOf('/') + 1)
  const direct = specAt(parent)
  if (direct) return { folder: parent, spec: direct, entry: direct.entries.find((e) => e.name === name && !e.group) || null }
  const grand = parentOf(parent)
  const up = grand === null ? null : specAt(grand)
  const group = parent.slice(parent.lastIndexOf('/') + 1)
  if (up && (up.groups || []).some((g) => g.name === group)) {
    return { folder: grand, spec: up, entry: up.entries.find((e) => e.name === name && e.group === group) || null }
  }
  return { folder: parent, spec: null, entry: null }
}

/** Pure. The folders above `id` that hold its specs, nearest first, groups skipped. */
function folderAncestorsOf(id, specAt) {
  const out = []
  for (let at = id; at !== ROOT_ID;) {
    at = ownerEntry(at, specAt).folder
    out.push(at)
  }
  return out
}

const readSpecAt = (repo, effort, id) => {
  try {
    return parseSpec(readFileSync(specPath(repo, effort, id), 'utf8'), { file: fileOf(repo, effort, id) })
  } catch {
    return null
  }
}
const fileOf = (repo, effort, id) => posix(relative(mainCheckout(repo), specPath(repo, effort, id)))

// The sections of an ancestor spec a review of a folder below it takes as settled.
const SETTLED = ['Intent', 'Decisions', 'Design']

/** The effort and folder whose spec `artifact` is, under `.agentics/`; null for any other file. */
export function specFolderOf(repo, artifact) {
  const rel = relative(agenticsRoot(repo), resolve(String(artifact || '')))
  const parts = posix(rel).split('/')
  if (rel === '' || isAbsolute(rel) || parts[0] === '..' || parts.length < 2 || parts.at(-1) !== SPEC_FILE) return null
  const [effort, ...dirs] = parts.slice(0, -1)
  const folder = dirs.length ? dirs.join('/') : ROOT_ID
  return safeSlug(effort) && !nodeIdProblem(folder) ? { effort, folder } : null
}

/**
 * The settled context of the folder whose spec `artifact` is: every spec above it, nearest first,
 * each one's `file` and its Intent, Decisions and Design bodies; `unread` names an ancestor folder
 * whose spec could not be read. Null when `artifact` is no folder's spec under `.agentics/`, the
 * root's included, which has no ancestors.
 */
export function settledContext(repo, artifact) {
  const of = specFolderOf(repo, artifact)
  if (!of) return null
  const { effort, folder: folderId } = of
  const specAt = (id) => readSpecAt(repo, effort, id)
  const specs = []
  const unread = []
  for (const up of folderAncestorsOf(folderId, specAt)) {
    const spec = specAt(up)
    if (!spec) unread.push(up)
    else specs.push({ folder: up, file: fileOf(repo, effort, up), ...Object.fromEntries(SETTLED.map((n) => [n.toLowerCase(), spec.sections[n] ? spec.sections[n].body : ''])) })
  }
  return { effort, folder: folderId, specs, unread }
}

/** Every contract the effort's entries provide, by name, each provider as compile would build it
 * (`{id, paths}`), over `plannedFolders`. A deferred or dropped entry builds nothing and provides
 * nothing. */
function providersOf(planned) {
  const out = new Map()
  for (const { id, entry } of planned) {
    for (const c of entry ? entry.provides : []) out.set(c.name, [...(out.get(c.name) || []), { id, paths: c.paths }])
  }
  return out
}

/** The root and every sub-effort or task the plans under it name, each `{id, spec, entry}`, `spec` null where it has none. */
function plannedFolders(repo, effort) {
  const out = []
  const walk = (id, entry) => {
    const spec = readSpecAt(repo, effort, id)
    out.push({ id, spec, entry })
    for (const e of spec ? spec.entries : []) {
      if ((e.kind !== 'sub-effort' && e.kind !== 'task') || safeSlug(e.name) !== e.name || (e.group && !safeSlug(e.group))) continue
      walk(entryId(id, e), e)
    }
  }
  walk(ROOT_ID, null)
  return out
}

/** What a spec's markdown links reach in the effort's store: moving text out of a spec keeps it counted. */
function linkedBytes(repo, effort, id, text) {
  const store = dirname(specPath(repo, effort, ROOT_ID))
  const here = dirname(specPath(repo, effort, id))
  const targets = [...text.matchAll(/\]\(([^)\s#]+)/g)].map((m) => resolve(here, m[1]))
    .filter((t) => basename(t) !== SPEC_FILE && !relative(store, t).startsWith('..') && !isAbsolute(relative(store, t)))
  return [...new Set(targets)].reduce((sum, t) => {
    try {
      return sum + statSync(t).size
    } catch {
      return sum
    }
  }, 0)
}

/**
 * Folder `id`'s spec `text` as `specSizeProblems` measures it: `bytes` as a prober's brief holds it,
 * line-numbered, and what it links; `design` its own text without its Plan section.
 */
function specSize(repo, effort, id, text, spec) {
  const file = fileOf(repo, effort, id)
  const plan = spec.sections.Plan ? Buffer.byteLength(spec.sections.Plan.body, 'utf8') : 0
  return { file, bytes: Buffer.byteLength(artefactPart(file, text).text, 'utf8') + linkedBytes(repo, effort, id, text), design: Buffer.byteLength(text, 'utf8') - plan }
}

/** Whether work has merged under folder `id`: then its plan is past splitting. */
const mergedUnder = (events, id) => events.some((e) => e.kind === 'merged' && (e.node === id || ancestorsOf(e.node).includes(id)))

/** Pure. The node ids the plans of `planned` wait on by a path from the root (`after: /a/b`). */
const pathWaits = (planned) => new Set(planned.flatMap(({ spec }) => (spec ? [...spec.entries, ...(spec.groups || [])] : []))
  .flatMap((x) => x.after.filter((a) => a.startsWith('/')).map((a) => a.slice(1))))

/** Pure. Compile's effort-wide contract rule (`contractProblems`), as problems at the entries of `spec`. */
function providerProblems(spec, folderId, providers) {
  const lineOf = new Map(spec.entries.map((e) => [entryId(folderId, e), e.line]))
  return [...providers].flatMap(([name, list]) => contractProblems(name, list))
    .filter((p) => lineOf.has(p.id)).map((p) => ({ file: spec.file, line: lineOf.get(p.id), problem: p.problem }))
}

/** A task entry mapped to the leaf node compile would build from it, id and all. Shared with
 * `lib/compile.mjs`, so a draft entry is judged by the same shape compile writes. */
export const leafOf = (id, e) => ({
  id, kind: 'leaf', title: e.title, intent: e.title, context: e.context, decisions: e.realises,
  acceptance: e.criteria.map((c) => ({ text: c.text, check: c.check, decisions: e.realises })),
  rigor: e.rigor, role: e.role, expects: e.expects, reads: e.reads, runs: e.runs, ground: e.ground,
  provides: e.provides, consumes: e.consumes, dispatch: e.dispatch, deps: e.after, label: e.label, goal: e.goal, lines: e.lines,
})

/** A sub-effort entry mapped to the design node compile would build from it, id and all. */
export const designOf = (id, e) => ({
  id, kind: 'design', title: e.title, intent: e.title, context: e.context, author: e.author,
  decisions: e.realises, provides: e.provides, consumes: e.consumes, ground: e.ground,
  ground_known: e.ground.length > 0, shared: e.shared, deps: e.after, label: e.label, goal: e.goal,
})

/** A group of a plan mapped to the group node compile would build from it. */
export const groupOf = (id, g) => ({
  id, kind: 'group', title: g.title, intent: g.title, context: g.context, deps: g.after,
  decisions: [], provides: [], consumes: [],
})

/** Every entry compile would map to a node (a sub-effort or a task; a deferred or dropped entry
 * builds nothing), checked the way compile's node validation would refuse it: a missing or
 * unknown rigor, a role that does not fit its rigor, and the rest of
 * `nodeProblems`. Catching this at the Draft gate means a slip here is an edit, not a re-review. */
function entryNodeProblems(folderId, entries) {
  const out = []
  for (const e of entries) {
    if (e.kind !== 'sub-effort' && e.kind !== 'task') continue
    if (e.group && !safeSlug(e.group)) continue
    const id = entryId(folderId, e)
    const shape = e.kind === 'task' ? leafOf(id, e) : designOf(id, e)
    // consumes and deps are resolved against the rest of the effort only at compile time (a
    // consumed contract's paths come from its provider; a dep is filled in with its neighbour's
    // full id); checkSpec already checks both at the entry level (contracts known, sibling names,
    // self-deps), so they are dropped here rather than judged against their unresolved shape.
    const node = normalizeNode({ ...shape, consumes: [], deps: [] })
    for (const p of nodeProblems(node)) out.push({ line: e.line, problem: p })
    if (node.kind === 'leaf') {
      const fit = roleFitsRigor(node)
      if (fit) out.push({ line: e.line, problem: fit })
    }
  }
  return out
}

/**
 * One folder's spec, parsed and checked in its place: the decisions its ancestors define, who
 * authored it (the parent entry naming the folder: a sub-effort's `author`, or the planner for a
 * promoted task), every contract the effort provides, and every decision it defines realised by
 * one of its entries.
 */
export function checkFolder(repo, effort, folderId) {
  const file = safeSlug(effort) ? fileOf(repo, effort, folderId) : ''
  const out = { folder: folderId, file, exists: false, text: '', hash: '', spec: null, authoredBy: 'you', entry: null, problems: [] }
  const idProblem = folderId === ROOT_ID ? null : nodeIdProblem(folderId)
  if (!safeSlug(effort) || idProblem) {
    out.problems.push({ file, line: 0, problem: idProblem || 'not an effort name: ' + JSON.stringify(effort) })
    return out
  }
  try {
    out.text = readFileSync(specPath(repo, effort, folderId), 'utf8')
  } catch {
    out.problems.push({ file, line: 0, problem: 'there is no ' + file })
    return out
  }
  out.exists = true
  out.hash = hashSpec(out.text)
  out.spec = parseSpec(out.text, { file })

  const specAt = (id) => readSpecAt(repo, effort, id)
  const definedAbove = new Map()
  for (const up of folderAncestorsOf(folderId, specAt)) {
    const above = specAt(up)
    if (!above) out.problems.push({ file, line: 0, problem: 'the ancestor folder ' + up + ' has no readable spec' })
    else for (const d of above.decisions) definedAbove.set(d.id, d.text)
  }
  if (folderId !== ROOT_ID) {
    const { entry } = ownerEntry(folderId, specAt)
    if (entry && entry.kind === 'sub-effort') [out.authoredBy, out.entry] = [entry.author, entry]
    else if (entry && entry.kind === 'task') [out.authoredBy, out.entry] = ['planner', entry]
    else out.problems.push({ file, line: 1, problem: 'no sub-effort or task entry of the parent spec names this folder' })
  }

  const planned = plannedFolders(repo, effort)
  const providers = providersOf(planned)
  const root = folderId === ROOT_ID ? out.spec : specAt(ROOT_ID)
  const ledger = readLog(repo, effort, 'ledger').entries
  const events = readLog(repo, effort, 'events').entries
  const rules = rulesOf(ledger, folderId)
  const tasksBy = (ids) => new Set(out.spec.entries.filter((e) => e.kind === 'task' && ids.has(entryId(folderId, e))).map((e) => e.name))
  const merged = new Set(events.filter((e) => e.kind === 'merged').map((e) => e.node))
  out.problems.push(...out.spec.problems,
    ...goalProblems(out.spec, { folderId, goal: root ? goalOf(root) : [], owner: out.entry, inForce: rulesOf(ledger, ROOT_ID).has('goal_forms') }),
    ...sourceProblems(out.spec, {
      inForce: rules.has('decision_sources'),
      answered: new Set(ledger.filter((l) => l.kind === 'answered' && (l.by === 'user' || l.by === 'terminal')).map((l) => l.seq)),
      delegations: ledger.filter((l) => l.kind === 'delegation' && l.by === 'user').map((l) => l.text),
    }),
    ...checkSpec(out.spec, { folderId, definedAbove, authoredBy: out.authoredBy, contracts: new Set(providers.keys()) }),
    ...providerProblems(out.spec, folderId, providers),
    ...unrealisedProblems(out.spec),
    ...(out.authoredBy === 'planner' ? carriedProblems(out.spec, folderId, out.entry, definedAbove) : []),
    ...entryNodeProblems(folderId, out.spec.entries).map(({ line, problem }) => ({ file, line, problem })),
    ...runsProblems(repo, effort, out.spec),
    ...(rules.has('task_size') ? taskSizeProblems(out.spec, specBounds(rules), { stated: out.authoredBy === 'planner', waitedOn: tasksBy(pathWaits(planned)), merged: tasksBy(merged) }) : []),
    ...(rules.has('task_tier') && out.authoredBy === 'planner' ? tierProblems(out.spec) : []),
    // Size binds while this folder's plan can still be split: past a merge under it a refusal would only strand the fixes.
    ...(mergedUnder(events, folderId) ? [] : specSizeProblems(specSize(repo, effort, folderId, out.text, out.spec), { split: rules.has('split_by_size') })))
  return out
}

/** A project script a text names: `npm run <script>`, and the same through pnpm or yarn. */
const SCRIPT = /\b(?:npm|pnpm|yarn)\s+run\s+([\w:.-]+)/g
/** A project file a text runs through node: `node <path>.mjs`, a leading `./` dropped. */
const NODE_SCRIPT = /(?:^|[^\w-])node\s+(?:\.\/)?([\w./-]+\.[cm]?js)(?![\w.-])/g
/** A script a text names by its file alone, in backquotes. */
const SCRIPT_NAME = /`([\w.-]+\.[cm]?js)`/g
/** A recipe an entry may read: a skill or a command of the project's own. */
const RECIPE = /(^|\/)\.claude\/(skills\/[^/]+\/SKILL|commands\/[^/]+)\.md$/

/** The first script a recipe's fenced shell blocks run: the command it is the recipe for. */
function recipeScript(repo, path) {
  const file = resolve(mainCheckout(repo), path)
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return ''
  }
  let fenced = false
  for (const line of normalise(text).split('\n')) {
    if (FENCE.test(line)) {
      fenced = !fenced
      continue
    }
    const m = fenced ? new RegExp(SCRIPT.source).exec(line) : null
    if (m) return m[1]
  }
  return ''
}

/**
 * The project scripts each task's work names and its `runs` does not list: every `npm run <script>`
 * its title or context names, and the script of each recipe it reads (`recipeScript`), less the
 * effort's established commands and its own criterion checks, which its role runs already; and
 * every `node <script>` its title or context runs, or names by the file alone when another line of
 * the spec runs that file through node (but for a task that writes only Markdown, which documents
 * them), unless its runs, its
 * checks or an established command grant `node <script>` bare: a check that passes the script
 * arguments grants that line alone, and its producer runs the script on others. A producer is
 * denied a command `runs` lacks, so the gap is caught where the spec is written.
 */
function runsProblems(repo, effort, spec) {
  const scriptsOf = (text) => [...String(text || '').matchAll(SCRIPT)].map((m) => m[1])
  const commands = commandsOf(repo, effort)
  const established = COMMAND_NAMES.flatMap((k) => [commands[k], ...Object.values(commands[k + '_by_path'] || {})])
  const given = new Set(established.flatMap(scriptsOf))
  const givenNode = established.map(bareNodeScript).filter(Boolean)
  return spec.entries.filter((e) => e.kind === 'task').flatMap((e) => {
    const listed = new Set([...e.runs.flatMap(scriptsOf), ...e.criteria.flatMap((c) => scriptsOf(c.check)), ...given])
    const named = [
      ...scriptsOf([e.title, e.context].join('\n')).map((s) => ({ s, from: 'its text' })),
      ...e.reads.filter((r) => RECIPE.test(posix(r))).map((r) => ({ s: recipeScript(repo, r), from: r })).filter((x) => x.s),
    ]
    const seen = new Set()
    const npm = named.filter((x) => !listed.has(x.s) && !seen.has(x.s) && seen.add(x.s)).map((x) => ({
      file: spec.file, line: e.line,
      problem: e.name + ' runs `npm run ' + x.s + '` (named in ' + x.from + '), which its runs does not list: add it to runs, or its producer is denied it',
    }))
    return [...npm, ...nodeRunsProblems(spec, e, givenNode)]
  })
}

/** Pure. The scripts `text` runs through node, each a posix path. */
const nodeScriptsOf = (text) => [...String(text || '').replace(/`/g, ' ').matchAll(NODE_SCRIPT)].map((m) => posix(m[1]))

/** Pure. The script a command grants bare (`node <script>` and nothing after it), or ''. */
const bareNodeScript = (command) => {
  const c = String(command || '').replace(/`/g, '').trim()
  const [script] = nodeScriptsOf(c)
  return script && /^node\s+(?:\.\/)?\S+$/.test(c) ? script : ''
}

/** Pure. The `node <script>` lines a task's text runs or names by file that nothing grants it bare. */
function nodeRunsProblems(spec, e, givenNode) {
  const tasks = spec.entries.filter((t) => t.kind === 'task')
  const known = new Set(tasks.flatMap((t) => [...t.runs, ...t.criteria.map((c) => c.check), t.title, t.context]).flatMap(nodeScriptsOf))
  const byName = (name) => [...known].filter((k) => k.split('/').pop() === name)
  const text = [e.title, e.context].join(' ')
  // A task that writes prose alone documents the scripts its text names.
  if (e.expects.length > 0 && e.expects.every((p) => /\.md$/i.test(String(p).replace(/`/g, '')))) return []
  const named = [
    ...nodeScriptsOf(text),
    ...[...text.matchAll(SCRIPT_NAME)].map((m) => byName(m[1])).filter((k) => k.length === 1).map(([s]) => s),
  ]
  const granted = new Set([...e.runs, ...e.criteria.map((c) => c.check)].map(bareNodeScript).filter(Boolean).concat(givenNode))
  return [...new Set(named)].filter((s) => !granted.has(s)).map((s) => ({
    file: spec.file, line: e.line,
    problem: e.name + ' runs `node ' + s + '` (named in its text), which its runs does not list: add `node ' + s + '` to runs, or its producer is denied it',
  }))
}

/** Pure. Each task of a planner-written spec, under `task_tier`, that states no producer tier. */
const tierProblems = (spec) => spec.entries.filter((e) => e.kind === 'task' && !e.dispatch.producer).map((e) => ({
  file: spec.file, line: e.line,
  problem: 'task ' + e.name + ' states no producer tier: write `dispatch: producer=<model>/<effort>`, the model and effort its work asks of its producer',
}))

/** The entry kinds that realise what they list: the frontier (a sub-effort, a task, promoted or
 *  not) realises it, and a dropped entry gives it up, which counts as accepted. A deferred entry
 *  realises nothing yet. */
const REALISING = ['sub-effort', 'task', 'dropped']

/** Pure. Every decision the spec defines is realised by one of its own entries, or it is refused at its row. */
function unrealisedProblems(spec) {
  const realised = new Set(spec.entries.filter((e) => REALISING.includes(e.kind)).flatMap((e) => e.realises))
  return spec.decisions.filter((d) => !realised.has(d.id)).map((d) => ({
    file: spec.file, line: d.line,
    problem: 'decision ' + d.id + ' is realised by no entry of this plan — list it under realises on a sub-effort or a task, or on a dropped entry to give it up',
  }))
}

/**
 * Pure. Each decision the parent entry hands a planner-written folder that no entry of its plan
 * realises: the gap preflight's `trace` would checkpoint as `blocking_gaps` once the plan compiled,
 * refused here so it goes back to the planner, marked `carried` and naming the decision's text
 * (`defined`): it is the planner's to place even in a spec the session edited.
 */
function carriedProblems(spec, folderId, entry, defined) {
  const nodes = new Map([[folderId, normalizeNode({ id: folderId, kind: 'design', decisions: entry.realises })]])
  for (const g of spec.groups || []) if (safeSlug(g.name)) nodes.set(childOf(folderId, g.name), normalizeNode(groupOf(childOf(folderId, g.name), g)))
  for (const e of spec.entries) {
    if ((e.kind !== 'sub-effort' && e.kind !== 'task') || (e.group && !safeSlug(e.group))) continue
    const id = entryId(folderId, e)
    nodes.set(id, normalizeNode(e.kind === 'task' ? leafOf(id, e) : designOf(id, e)))
  }
  const line = spec.sections.Plan ? spec.sections.Plan.line : 1
  return trace(nodes, folderId).gaps.map((g) => ({
    file: spec.file, line, carried: true, decision: g.decision,
    problem: 'the parent entry has ' + folderId + ' realise ' + g.decision + (defined.has(g.decision) ? ' (' + defined.get(g.decision) + ')' : '') +
      ', and no entry of this plan realises it — list it under realises on the sub-effort or task that does it',
  }))
}

/**
 * The spec rules a folder is held to from its first approval on. A folder approved before a rule
 * existed is not held to it, and nothing rewrites its spec to meet it.
 */
const SPEC_RULES = ['goal_forms', 'decision_sources', 'split_by_size', 'task_size', 'task_tier', 'delegation_read']

/**
 * Pure. Whether folder `folderId`'s parsed `spec` owes a review that reads its planner entries for what
 * they leave the user (`delegation_read`): its plan hands a sub-effort to the planner, and the folder is
 * held to the rule.
 */
export const owesDelegationRead = (spec, ledger, folderId) =>
  spec.entries.some((e) => e.kind === 'sub-effort' && e.author === 'planner') && rulesOf(ledger, folderId).has('delegation_read')

/**
 * Pure. The rules `folderId` is held to: its first approval's, or every rule while it has none;
 * none of the rules that shape its tasks (`split_by_size`, `task_size`, `task_tier`) once the
 * user's word kept the folder whole (a `kept_whole` line).
 */
export function rulesOf(ledger, folderId) {
  const first = ledger.find((l) => (l.kind === 'approved' || l.kind === 'prepared') && l.folder === folderId)
  const rules = new Set(first ? (Array.isArray(first.rules) ? first.rules : []) : SPEC_RULES)
  if (ledger.some((l) => l.kind === 'kept_whole' && l.folder === folderId)) for (const r of ['split_by_size', 'task_size', 'task_tier']) rules.delete(r)
  return rules
}

/** The three forms a root success sentence states, by the words it ends on, in the order they are asked for. */
const GOAL_FORMS = [
  { form: 'check', pattern: /^(.*?)\s+—\s+check:\s+`([^`]+)`\s*$/ },
  { form: 'claim', pattern: /^(.*?)\s+—\s+claim\s*$/ },
  { form: 'look', pattern: /^(.*?)\s+—\s+look\s*$/ },
]

const LIST_ITEM = /^\s*(?:\d+[.)]|[-*])\s+(.*)$/

/**
 * Pure. The root's success sentences, numbered by code from the list under the Intent's "success
 * criteria" line, so no spec carries an id: `G<n>` in order, each with the form it states ('' for none).
 */
export function goalOf(spec) {
  const intent = spec && spec.sections && spec.sections.Intent ? spec.sections.Intent.body : ''
  const lines = normalise(intent).split('\n')
  const at = lines.findIndex((l) => /success criteria/i.test(l))
  if (at === -1) return []
  const items = []
  for (const line of lines.slice(at + 1)) {
    if (line.trim() === '') continue
    const item = LIST_ITEM.exec(line)
    if (item) items.push(item[1].trim())
    else if (items.length && /^\s+\S/.test(line)) items[items.length - 1] += ' ' + line.trim()
    else break
  }
  return items.map((text, i) => {
    const found = GOAL_FORMS.map((f) => ({ f, m: f.pattern.exec(text) })).find((x) => x.m)
    return { id: 'G' + (i + 1), text: found ? found.m[1].trim() : text, form: found ? found.f.form : '', check: found && found.m[2] ? found.m[2] : '' }
  })
}

/**
 * Pure. The goal's problems in one folder's plan: an entry naming a sentence the root does not
 * number; and, while the root is held to `goal_forms`, a sentence with no form, a task or sub-effort
 * naming no sentence, and a sentence this plan owes (the root: all; a folder: its owner entry's)
 * that none of its entries names.
 */
function goalProblems(spec, { folderId, goal, owner, inForce }) {
  const out = []
  const ids = new Set(goal.map((g) => g.id))
  const line = folderId === ROOT_ID && spec.sections.Intent ? spec.sections.Intent.line : 1
  for (const e of spec.entries) {
    for (const g of e.goal) if (!ids.has(g)) out.push({ file: spec.file, line: e.line, problem: e.name + ' names ' + g + ', which the root numbers no success sentence as' })
  }
  if (!inForce || goal.length === 0) return out
  if (folderId === ROOT_ID) {
    for (const g of goal.filter((x) => !x.form)) {
      out.push({ file: spec.file, line, problem: 'success sentence ' + g.id + ' states no form: end it " — check: `<command>`", " — claim" or " — look"' })
    }
  }
  for (const e of spec.entries.filter((x) => (x.kind === 'task' || x.kind === 'sub-effort') && x.goal.length === 0)) {
    out.push({ file: spec.file, line: e.line, problem: e.name + ' names no root success sentence it realises: add goal: G<n>' })
  }
  const owed = folderId === ROOT_ID ? [...ids] : owner ? owner.goal : []
  const named = new Set(spec.entries.filter((e) => REALISING.includes(e.kind)).flatMap((e) => e.goal))
  for (const g of owed.filter((x) => !named.has(x))) {
    out.push({ file: spec.file, line, problem: 'success sentence ' + g + ' has no task in this plan: name it under goal on a sub-effort or a task' })
  }
  return out
}

/**
 * Pure. Whose word each decision row is: under `decision_sources`, a row that does not say is
 * refused; in every spec, a row that reads `answered #<seq>` where the user answered nothing at that
 * seq is refused, so no row reads "answered" unless the user answered that question.
 */
function sourceProblems(spec, { inForce, answered, delegations }) {
  const squash = (s) => String(s).replace(/\s+/g, ' ').trim()
  const out = []
  for (const d of spec.decisions) {
    if (!d.source && inForce) {
      out.push({ file: spec.file, line: d.line, problem: 'decision ' + d.id + ' says not whose word it is: open its why with answered #<seq>, on record: "<quote>", rule R<n>, delegated: "<sentence>" or chosen by the run' })
    }
    if (d.source === 'delegated' && !delegations.some((t) => squash(t).includes(squash(d.quote)))) {
      out.push({ file: spec.file, line: d.line, problem: 'decision ' + d.id + ' quotes a sentence no delegation of the user’s on record holds: record it with answers.mjs delegate' })
    }
    if (d.source === 'answered' && !answered.has(d.answered)) {
      out.push({ file: spec.file, line: d.line, problem: 'decision ' + d.id + ' reads answered #' + d.answered + ', and no recorded answer of the user is at ' + d.answered })
    }
  }
  return out
}

/** The flags this CLI takes, each by its kind: a skill's session passes handles only (`handleArgs`). */
const FLAGS = {
  '--repo': 'path', '--effort': 'handle', '--folder': 'handle',
}

const isMain = import.meta.main ??
  (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)

if (isMain) {
  try {
    const argv = process.argv.slice(2)
    const bad = handleArgs(argv, FLAGS, { from: 1 })
    if (bad) {
      console.log(JSON.stringify({ error: bad.message, kind: bad.kind }))
      process.exit(1)
    }
    if (argv[0] !== 'check') throw new Error('usage: spec.mjs check --repo <repo> --effort <effort> --folder <id>')
    const [repo, effort] = [flagOf(argv, 'repo') || '.', flagOf(argv, 'effort')]
    const named = folderFlag(argv, repo, effort)
    if (!named.ok) {
      console.log(JSON.stringify({ error: named.error.message, kind: named.error.kind }))
      process.exit(1)
    }
    const folder = named.value
    const checked = checkFolder(repo, effort, folder)
    console.log(JSON.stringify(envelope({ folder, problems: checked.problems })))
    process.exit(0)
  } catch (err) {
    console.log(JSON.stringify({ error: err.message }))
    process.exit(1)
  }
}
