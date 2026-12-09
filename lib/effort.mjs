// lib/effort.mjs — an effort's identity, derived on every read. It also creates sub-effort folders
// and renames them among their siblings.
//
// Design: docs/DESIGN.md#storage, docs/DESIGN.md#survey.
//
// Why this exists. A change moves through design, survey, probe and one or more executions, and
// the design pass and the develop pass are usually separate sessions. An effort names what is
// being changed and where, and everything about it — its nodes, its executions, its evidence — is
// read from where that lives rather than from a second record that could disagree with it.
//
// What this is NOT. Evidence lives in the project-wide item store (`lib/evidence.mjs`), not under
// an effort.
//
// What moved out. Runs and designs used to be pointers appended to a links file. A design is now
// a node's `design_doc`, and executions live in the effort's `.state/executions/<stamp>/`, so both
// are read from where they are rather than from a second record that could disagree with it.
// Names, stamps and path discipline are `lib/store.mjs`'s, so an effort is spelled one way.

import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'

import { approvalState } from './approval.mjs'
import { latestCites } from './evidence.mjs'
import { MODES, modeOf } from './items.mjs'
import { append, readLog } from './ledger.mjs'
import { hashSpec, parseSpec } from './spec.mjs'
import {
  AGENTICS_DIR, ROOT_ID, STAMP, effortDir, effortStateDir, effortsRoot, executionsRoot, flagOf, handleArgs, folderDir,
  mainCheckout, nodeIdProblem, parentOf, posix, safeSlug, specPath, stampNow, mkdirState, textFlag, textOf,
} from './store.mjs'
import { liveNodes } from './tree.mjs'

export { safeSlug, stampNow }

/** The identity file inside one effort. */
const IDENTITY_FILE = 'effort.json'

/**
 * Pure. A first proposal for an effort's name: at most four words of `about`, kebab-case,
 * undated. The user confirms or changes it, and `openEffort` validates what they chose. Words are
 * joined by single dashes, so the result never carries the `--` that `safeSlug` refuses.
 */
export function slugFor(about) {
  const name = String(about || '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .slice(0, 4)
    .join('-')
    .slice(0, 120)
    .replace(/-+$/, '')
  return name || 'effort'
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

const unusable = (slug) => 'the effort name ' + JSON.stringify(slug) + ' is not usable — lower-case ' +
  'letters, digits and single dashes, one segment'

/** The longest effort title: what a picker shows on one line. */
export const TITLE_MAX = 80

/** Pure. What is wrong with an effort's title, or ''. */
function titleProblem(title) {
  if (title === '') return 'an effort needs a title: a short name for the change, at most ' + TITLE_MAX + ' characters'
  if (title.length > TITLE_MAX) return 'the title is ' + title.length + ' characters; an effort title is at most ' + TITLE_MAX
  return ''
}

/** Pure. The fields of an identity file that a reader shows, each a string. */
const identityText = (held) => ({
  title: typeof held.title === 'string' ? held.title : '',
  about: typeof held.about === 'string' ? held.about : '',
})

// ------------------------------------------------------------------ opening

/**
 * Open an effort, or report the one that is already open under that name.
 *
 * Idempotent by construction: the identity file is written once and never rewritten, so a second
 * phase opening the same effort adopts what the first recorded instead of restating it in its own
 * words. A phase that disagrees about what the effort is FOR is describing a different effort.
 */
export function openEffort(repo, { slug, title, about, roots, now }) {
  const name = safeSlug(slug)
  if (!name) return { ok: false, error: unusable(slug) }

  const dir = effortDir(repo, name)
  const state = effortStateDir(repo, name)
  const identity = join(state, IDENTITY_FILE)

  if (existsSync(identity)) {
    return {
      ok: true, effort: name, path: posix(dir), created: false,
      ...identityText(readJson(identity) || {}),
      notes: 'this effort was already open; its identity is what the phase that opened it recorded',
    }
  }

  const named = String(title || '').replace(/\s+/g, ' ').trim()
  const problem = titleProblem(named)
  if (problem) return { ok: false, error: problem }

  const record = {
    title: named,
    about: String(about || '').trim(),
    roots: (Array.isArray(roots) ? roots : String(roots || '').split(/[,;\n]/))
      .map((r) => posix(r).trim()).filter(Boolean),
    opened_at: (now instanceof Date ? now : new Date()).toISOString(),
  }

  try {
    mkdirState(state)
    writeFileSync(identity, JSON.stringify(record, null, 2) + '\n', 'utf8')
  } catch (err) {
    return { ok: false, error: 'the effort could not be opened: ' + err.message }
  }

  return { ok: true, effort: name, path: posix(dir), created: true, title: record.title, about: record.about }
}

/**
 * Record whether the run may count on the user being there, as they said it at intake or since: a
 * `mode` event, written only when it changes what is on record (`modeOf`).
 */
export function setMode(repo, effort, mode, text = '') {
  if (!MODES.includes(mode)) return { ok: false, error: 'the mode is ' + MODES.join(' or ') + ', not ' + JSON.stringify(mode) }
  if (!existsSync(effortDir(repo, effort))) return { ok: false, error: 'no effort named ' + JSON.stringify(effort) }
  const now = modeOf(readLog(repo, effort, 'events').entries)
  if (now.recorded && now.mode === mode) return { ok: true, mode, changed: false }
  const r = append(repo, effort, 'events', [{ kind: 'mode', node: '', execution: '', mode, text: String(text || '').trim(), by: 'session' }])
  return r.ok ? { ok: true, mode, changed: true } : { ok: false, error: String(r.error) }
}

// ------------------------------------------------------------------ folders

const refusal = (error) => ({ ok: false, error })
const lastSegment = (id) => id.split('/').pop()
const flat = (id) => id.split('/').join('.')
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** What is wrong with a sub-effort folder id, or ''. The root is the effort, never a sub-effort. */
function folderIdProblem(id) {
  if (id === ROOT_ID) return 'the root folder is the effort itself; name a sub-effort folder'
  const bad = nodeIdProblem(id)
  if (bad) return bad
  return String(id).split('/').every((s) => safeSlug(s) === s) ? '' : 'folder names follow the segment rule: ' + JSON.stringify(id)
}

/** The spec every new folder starts from: the title and the six sections, each empty. */
const skeleton = (title) => [
  '# ' + title, '',
  '## Intent', '',
  '## Decisions', '', '| id | decision | why |', '|---|---|---|', '',
  '## Design', '',
  '## Plan', '',
  '## Open questions', '',
  '## Evidence', '',
].join('\n')

/**
 * Create a sub-effort's folder with a skeleton spec. Its parent must already hold a spec, and an
 * existing spec is never overwritten: the design session resumes it instead.
 */
export function createSubEffortFolder(repo, effort, folderId, { title = '' } = {}) {
  const name = safeSlug(effort)
  if (!name) return refusal(unusable(effort))
  const bad = folderIdProblem(folderId)
  if (bad) return refusal(bad)
  if (!existsSync(specPath(repo, name, parentOf(folderId)))) {
    return refusal('the parent folder ' + parentOf(folderId) + ' has no DESIGN.md — its spec comes first')
  }
  const path = specPath(repo, name, folderId)
  if (existsSync(path)) return refusal(posix(path) + ' already exists — resume it instead')
  try {
    mkdirState(folderDir(repo, name, folderId))
    writeFileSync(path, skeleton(String(title || '').trim() || lastSegment(folderId)), { encoding: 'utf8', flag: 'wx' })
  } catch (err) {
    return refusal('the folder could not be created: ' + err.message)
  }
  return { ok: true, folder: folderId, path: posix(path) }
}

/** Every folder at or below `from` that holds a spec, parents first. Dot directories are never folders. */
function specFolders(repo, effort, from) {
  const out = []
  const walk = (id) => {
    if (existsSync(specPath(repo, effort, id))) out.push(id)
    let entries = []
    try {
      entries = readdirSync(folderDir(repo, effort, id), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.isDirectory() && safeSlug(e.name) === e.name) walk(id === ROOT_ID ? e.name : id + '/' + e.name)
    }
  }
  walk(from)
  return out
}

/** A spec's text with LF endings and no BOM, and how to put its own endings and BOM back. */
function specText(path) {
  const raw = readFileSync(path, 'utf8')
  const bom = raw.startsWith('﻿') ? '﻿' : ''
  const crlf = raw.includes('\r\n')
  return { text: textOf(raw), back: (t) => bom + (crlf ? t.replace(/\n/g, '\r\n') : t) }
}

/**
 * Pure. One spec's text after `fromId` is renamed `toId`: every decision id carrying the old
 * prefix, the entry's name in its parent's plan (`parentHere`), and every `after` naming it — a
 * bare sibling name in the parent's plan, or a `/`-path at or below it anywhere.
 */
function renamedText(text, fromId, toId, parentHere) {
  const ids = new RegExp('(?<![A-Za-z0-9.-])' + escapeRe(flat(fromId)) + '\\.((?:[a-z0-9-]+\\.)*D[1-9][0-9]*)(?![A-Za-z0-9])', 'g')
  const fromName = lastSegment(fromId)
  const toName = lastSegment(toId)
  const lines = text.replace(ids, flat(toId) + '.$1').split('\n')

  const spec = parseSpec(lines.join('\n'))
  const plan = spec.sections.Plan ? spec.sections.Plan.line : 0
  const next = Math.min(lines.length + 1, ...Object.values(spec.sections).map((s) => s.line).filter((l) => l > plan))
  const renameAfter = (v) => {
    if (parentHere && v === fromName) return toName
    if (v === '/' + fromId) return '/' + toId
    return v.startsWith('/' + fromId + '/') ? '/' + toId + v.slice(fromId.length + 1) : v
  }
  let fenced = false
  for (let i = plan; plan > 0 && i < next - 1; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fenced = !fenced
    if (fenced || !(/^- \*\*/.test(lines[i]) || /^\s+·/.test(lines[i]) || /^### /.test(lines[i]))) continue
    if (parentHere) lines[i] = lines[i].replace(new RegExp('^- \\*\\*' + escapeRe(fromName) + '\\*\\* — '), '- **' + toName + '** — ')
    lines[i] = lines[i].replace(/(\bafter:\s*)([^·]*)/, (m, key, value) => {
      const tail = value.match(/\s*$/)[0]
      return key + value.trimEnd().split(',').map((v) => renameAfter(v.trim())).join(', ') + tail
    })
  }
  return lines.join('\n')
}

/**
 * Rename a sub-effort among its siblings: its folder, its entry and every `after` naming it, and
 * every decision id carrying its prefix, in every spec of the effort. Refused once any node at or
 * below it has dispatched or merged work, because executions, branches and worktrees carry the old
 * id. The ledger is append-only: each folder at or below it that was approved or prepared as it
 * stood gets a new line under its new id, a copy of that line for the renamed text. The parent's
 * spec, and any other whose text changed, reads edited and goes back to the user for approval.
 * Each renamed folder's latest citation is carried under its new id too, approved or not, because
 * a folder cites at Analyze, before it is approved, and so is the user's word to keep a folder whole.
 */
export function renameSubEffort(repo, effort, fromId, toId) {
  const name = safeSlug(effort)
  if (!name) return refusal(unusable(effort))
  const bad = folderIdProblem(fromId) || folderIdProblem(toId)
  if (bad) return refusal(bad)
  const parent = parentOf(fromId)
  if (parentOf(toId) !== parent) return refusal('a rename stays among siblings: ' + fromId + ' and ' + toId + ' have different parents')
  if (!existsSync(specPath(repo, name, parent))) return refusal('the parent folder ' + parent + ' has no DESIGN.md')
  const parentSpec = parseSpec(specText(specPath(repo, name, parent)).text)
  const siblings = [...parentSpec.entries, ...parentSpec.groups]
  if (!siblings.some((e) => e.name === lastSegment(fromId) && (e.kind === 'sub-effort' || e.kind === 'task'))) {
    return refusal('no sub-effort or task entry of ' + parent + ' is named ' + lastSegment(fromId))
  }
  if (siblings.some((e) => e.name === lastSegment(toId)) || existsSync(folderDir(repo, name, toId))) {
    return refusal(toId + ' already exists')
  }
  const busy = [...new Set(readLog(repo, name, 'events').entries
    .filter((e) => (e.kind === 'dispatched' || e.kind === 'merged') && (e.node === fromId || String(e.node).startsWith(fromId + '/')))
    .map((e) => e.node))]
  if (busy.length) {
    return refusal(fromId + ' has dispatched or merged work at ' + busy.join(', ') + ' — its executions, branches and worktrees carry the old name')
  }

  // Everything is computed before anything is written.
  const moved = specFolders(repo, name, fromId)
  const newId = (id) => toId + id.slice(fromId.length)
  const newDecision = (id) => id.replace(new RegExp('^' + escapeRe(flat(fromId)) + '\\.'), flat(toId) + '.')
  const ledger = readLog(repo, name, 'ledger').entries
  const signed = []
  for (const id of moved) {
    if (!['approved', 'prepared'].includes(approvalState(repo, name, id).state)) continue
    const line = ledger.filter((l) => l.folder === id && (l.kind === 'approved' || l.kind === 'prepared'))
      .reduce((best, l) => (!best || (l.seq || 0) > (best.seq || 0) ? l : best), null)
    if (line) signed.push({ id, line })
  }
  const texts = new Map()
  for (const id of specFolders(repo, name, ROOT_ID)) {
    const { text, back } = specText(specPath(repo, name, id))
    const next = renamedText(text, fromId, toId, id === parent)
    texts.set(moved.includes(id) ? newId(id) : id, { text: next, back, changed: next !== text })
  }
  const cites = [...latestCites(readLog(repo, name, 'cites').entries).values()]
    .filter((l) => l.folder === fromId || l.folder.startsWith(fromId + '/'))
    .map(({ seq, ...l }) => ({ ...l, folder: newId(l.folder), renamed_from: l.folder }))

  try {
    if (existsSync(folderDir(repo, name, fromId))) renameSync(folderDir(repo, name, fromId), folderDir(repo, name, toId))
    for (const [id, t] of texts) if (t.changed) writeFileSync(specPath(repo, name, id), t.back(t.text), 'utf8')
  } catch (err) {
    return refusal('the rename stopped part way (' + err.message + '): a half-renamed spec reads edited, never approved')
  }

  const lines = signed.map(({ id, line }) => {
    const { seq, ...copy } = line
    return {
      ...copy, folder: newId(id), hash: hashSpec(texts.get(newId(id)).text), renamed_from: id,
      ...(Array.isArray(copy.decisions) ? { decisions: copy.decisions.map((d) => ({ ...d, id: newDecision(String(d.id)) })) } : {}),
    }
  })
  const kept = ledger.filter((l) => l.kind === 'kept_whole' && moved.includes(l.folder))
    .map(({ seq, ...l }) => ({ ...l, folder: newId(l.folder), renamed_from: l.folder }))
  if (lines.length || kept.length) {
    const out = append(repo, name, 'ledger', [...lines, ...kept])
    if (!out.ok) return refusal('the folders moved, but their approvals were not carried: ' + out.error)
  }
  if (cites.length) {
    const out = append(repo, name, 'cites', cites)
    if (!out.ok) return refusal('the folders moved and their approvals were carried, but their citations were not: ' + out.error)
  }
  return {
    ok: true, from: fromId, to: toId,
    rewritten: [...texts].filter(([, t]) => t.changed).map(([id]) => posix(relative(mainCheckout(repo), specPath(repo, name, id)))),
    carried: lines.map((l) => l.folder),
    cited: cites.map((l) => l.folder),
  }
}

// ------------------------------------------------------------------ reading

/** The stamps of an effort's executions, oldest first — the directories under `executions/`. */
export function executionsOf(repo, slug) {
  try {
    return readdirSync(executionsRoot(repo, slug), { withFileTypes: true })
      .filter((e) => e.isDirectory() && STAMP.test(e.name))
      .map((e) => e.name)
      .sort()
  } catch {
    return []
  }
}

/**
 * What one effort holds, DERIVED on every read.
 *
 * Nothing here is a stored status: the executions are the directories in `executions/`, and the
 * node count is the live tree in `nodes.jsonl` — so an effort whose files were swept by hand
 * reports what is actually there.
 *
 * @param {string} repo
 * @param {string} slug
 */
export function readEffort(repo, slug) {
  const name = safeSlug(slug)
  if (!name) return { error: unusable(slug) }

  const dir = effortDir(repo, name)
  const held = readJson(join(effortStateDir(repo, name), IDENTITY_FILE))
  const identity = held
    ? {
        ...identityText(held),
        roots: Array.isArray(held.roots) ? held.roots : [],
        opened_at: typeof held.opened_at === 'string' ? held.opened_at : '',
      }
    : null

  return {
    effort: name,
    path: posix(dir),
    exists: identity !== null,
    identity,
    nodes_n: liveNodes(readLog(repo, name, 'nodes').entries).size,
    executions: executionsOf(repo, name),
    notes: identity === null
      ? 'no effort named ' + name + ' is open under ' + AGENTICS_DIR + ' in this repository'
      : 'derived from disk on every read: the identity file, the executions and the live node count',
  }
}

/** Every effort in the repository, newest name first — the picker's payload. */
export function listEfforts(repo) {
  let entries
  try {
    entries = readdirSync(effortsRoot(repo), { withFileTypes: true })
  } catch {
    return {
      repo: posix(repo), efforts: [], store_present: false,
      notes: 'no effort store exists at ' + AGENTICS_DIR + ' in this repository; the first phase ' +
        'that opens one creates it',
    }
  }

  const efforts = entries
    .filter((e) => e.isDirectory() && safeSlug(e.name) === e.name)
    .map((e) => {
      const read = readEffort(repo, e.name)
      return {
        effort: e.name,
        title: read.identity ? read.identity.title : '',
        about: read.identity ? read.identity.about : '',
        opened_at: read.identity ? read.identity.opened_at : '',
        nodes_n: read.nodes_n,
        executions: read.executions,
      }
    })
    .filter((e) => e.opened_at !== '' || e.nodes_n > 0)
    .sort((a, b) => (a.effort < b.effort ? 1 : -1))

  return {
    repo: posix(repo), efforts, store_present: true,
    notes: 'listed ' + efforts.length + ' effort(s) under ' + AGENTICS_DIR,
  }
}

// ------------------------------------------------------------------ the CLI

/** The flags this CLI takes, each by its kind: a skill's session passes handles only (`handleArgs`). */
const FLAGS = {
  '--repo': 'path', '--effort': 'handle', '--roots': 'path', '--folder': 'handle', '--from': 'handle', '--to': 'handle',
  '--about': 'text', '--about-file': 'path', '--title': 'text', '--title-file': 'path', '--mode': 'handle', '--text': 'text',
}

/** The flags of `slug`: its words are positional, or the file that holds them. */
const SLUG_FLAGS = { '--about-file': 'path', _: 'text' }

const isMain = import.meta.main ??
  (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)

if (isMain) {
  const usage = 'usage:\n' +
    '  effort.mjs slug <about> | --about-file <path>\n' +
    '  effort.mjs open <repo> <slug> --title <text> (--about <text> | --about-file <path>) [--roots <csv>] [--mode overseen|autonomous]\n' +
    '  effort.mjs mode <repo> <effort> --mode overseen|autonomous [--text <their words>]\n' +
    '  effort.mjs folder <repo> <effort> <folder> [--title <text> | --title-file <path>]\n' +
    '  effort.mjs rename <repo> <effort> --from <folder> --to <folder>\n' +
    '(<repo> and <slug> may also be given as --repo and --effort)'

  try {
    const argv = process.argv.slice(2)
    const bad = handleArgs(argv, argv[0] === 'slug' ? SLUG_FLAGS : { ...FLAGS, _: 'path' }, { from: 1, positionalFile: '--about-file' })
    const refuse = (error) => {
      console.log(JSON.stringify({ error: error.message, kind: error.kind }))
      process.exit(1)
    }
    if (bad) refuse(bad)
    const [command] = argv

    // The one command that touches no repository: it proposes a short name from free text, which
    // the session confirms with the user before `open` validates it.
    if (command === 'slug') {
      const file = textFlag(argv, 'about')
      if (!file.ok) refuse(file.error)
      const words = []
      for (let i = 1; i < argv.length; i++) {
        if (argv[i] === '--about-file') i++
        else words.push(argv[i])
      }
      if (file.value && words.length > 0) refuse({ kind: 'bad_args', message: 'give the words or --about-file, not both' })
      console.log(JSON.stringify({ ok: true, slug: slugFor(file.value || words.join(' ')) }))
      process.exit(0)
    }

    // Positionals are what every skill currently types; the flags match the rest of lib/.
    const positional = []
    for (let i = 1; i < argv.length; i++) {
      if (argv[i].startsWith('--')) i++
      else positional.push(argv[i])
    }
    const repo = posix(flagOf(argv, 'repo') || positional.shift() || '')
    const slug = flagOf(argv, 'effort') || positional.shift() || ''
    if (!command || !repo) throw new Error(usage)

    // Each verb prints the ledger's shape — {"ok":...} — because its caller reads an accepted or
    // refused write.
    if (command === 'open') {
      const about = textFlag(argv, 'about')
      if (!about.ok) refuse(about.error)
      const title = textFlag(argv, 'title')
      if (!title.ok) refuse(title.error)
      const out = openEffort(repo, { slug, title: title.value, about: about.value, roots: flagOf(argv, 'roots') || repo })
      const mode = out.ok && argv.includes('--mode') ? setMode(repo, out.effort, flagOf(argv, 'mode')) : null
      if (mode && !mode.ok) refuse({ kind: 'bad_mode', message: mode.error })
      console.log(JSON.stringify(mode ? { ...out, mode: mode.mode } : out))
      process.exit(out.ok ? 0 : 1)
    }

    if (command === 'folder') {
      const title = textFlag(argv, 'title')
      if (!title.ok) refuse(title.error)
      // A heading is one line, whatever the lines of the file it came from.
      const out = createSubEffortFolder(repo, slug, flagOf(argv, 'folder') || positional.shift() || '', {
        title: title.value.replace(/\s*\n\s*/g, ' '),
      })
      console.log(JSON.stringify(out))
      process.exit(out.ok ? 0 : 1)
    }

    if (command === 'mode') {
      const out = setMode(repo, slug, flagOf(argv, 'mode'), flagOf(argv, 'text'))
      console.log(JSON.stringify(out))
      process.exit(out.ok ? 0 : 1)
    }

    if (command === 'rename') {
      const out = renameSubEffort(repo, slug, flagOf(argv, 'from'), flagOf(argv, 'to'))
      console.log(JSON.stringify(out))
      process.exit(out.ok ? 0 : 1)
    }

    throw new Error('unknown command ' + JSON.stringify(command) + '\n' + usage)
  } catch (err) {
    console.log(JSON.stringify({ error: err.message }))
    process.exit(1)
  }
}
