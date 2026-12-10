// lib/roles.mjs — the role table: each role's kind, tools, commands, schemas and system prompt.
//
// Design: docs/DESIGN.md#roles.

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { num } from './numbers.mjs'
import { fnv1a } from './plan-digest.mjs'
import { SCHEMAS } from './schemas.mjs'
import { textOf, writeWhole } from './store.mjs'

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

export const ROLE_NAMES = ['scout', 'historian', 'doc-researcher', 'analyst', 'ruler', 'reviewer', 'auditor',
  'planner', 'implementer', 'test-author', 'investigator']
export const ROLE_KINDS = ['producer', 'searcher', 'judge']
/**
 * How long the host keeps what a role's calls write to its prompt cache: `long` the host's hour, for a
 * session resumed or worked in past five minutes; `short` five minutes, for a role whose sessions end
 * within minutes and are not resumed, which pays the cheaper write (docs/DESIGN.md#the-agent-runner).
 */
export const CACHE_LIFETIMES = ['long', 'short']

export const roleFile = (name, root = PLUGIN_ROOT) => join(root, 'roles', name + '.md')

const listOf = (value) => String(value || '').split(',').map((s) => s.trim()).filter(Boolean)

/** Pure. One role file's text read into a role, or the reason it cannot be. */
export function parseRole(text, name) {
  const no = (message) => ({ ok: false, error: { kind: 'role_unreadable', message: 'roles/' + name + '.md: ' + message } })
  const lines = textOf(text)
  const m = lines.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  if (!m) return no('no frontmatter')
  const fields = Object.fromEntries(m[1].split('\n').map((l) => l.match(/^([a-z]+):\s*(.*)$/)).filter(Boolean).map((x) => [x[1], x[2].trim()]))
  if (fields.name !== name) return no('names itself ' + JSON.stringify(fields.name || ''))
  if (!ROLE_KINDS.includes(fields.kind)) return no('kind ' + JSON.stringify(fields.kind || '') + ' is not one of ' + ROLE_KINDS.join(', '))
  const tools = listOf(fields.tools)
  if (tools.length === 0) return no('no tools')
  const schemas = listOf(fields.schemas)
  if (schemas.length === 0) return no('no schemas')
  const unknown = schemas.find((s) => !Object.hasOwn(SCHEMAS, s))
  if (unknown) return no('schema ' + JSON.stringify(unknown) + ' is not in lib/schemas.mjs')
  if (fields.cache !== undefined && !CACHE_LIFETIMES.includes(fields.cache)) return no('cache ' + JSON.stringify(fields.cache) + ' is not one of ' + CACHE_LIFETIMES.join(', '))
  const prompt = m[2].trim()
  if (prompt === '') return no('an empty prompt')
  return {
    ok: true,
    role: { name, kind: fields.kind, tools, commands: listOf(fields.commands), schemas, cache: fields.cache || 'long', prompt },
  }
}

/** Read roles/<name>.md under `root`. */
export function loadRole(name, { root = PLUGIN_ROOT } = {}) {
  let text
  try {
    text = readFileSync(roleFile(name, root), 'utf8')
  } catch {
    return { ok: false, error: { kind: 'role_unreadable', message: 'roles/' + name + '.md cannot be read' } }
  }
  return parseRole(text, name)
}

/** What a model can read, in tokens: a host fact, and the one bound past which a call cannot run. */
export const MODEL_WINDOW = num('model_window')
/** What a session is planned to read in one turn, in tokens: the plugin's budget, which shapes and declares and never refuses. */
export const READ_BUDGET = num('read_budget')
/** Bytes per token of a first read, measured so an estimate from it errs high. */
export const BYTES_PER_TOKEN = num('bytes_per_token')
/** The bytes past which a first read cannot run (`pastWindow` in lib/briefs/size.mjs). */
export const WINDOW_BYTES = Math.floor(MODEL_WINDOW * BYTES_PER_TOKEN)
/** What a call's first read is planned to hold: in tokens, and in the bytes code shapes a brief by. */
export const BRIEF_TOKENS = READ_BUDGET * num('brief_share')
export const BRIEF_BYTES = Math.floor(BRIEF_TOKENS * BYTES_PER_TOKEN)
/** What one part of a brief is planned to hold, in bytes (`oversizedPart` in lib/briefs/size.mjs). */
export const PART_BYTES = Math.floor(BRIEF_BYTES * num('part_share'))

/**
 * Pure. The commands a role may run in a repository whose established commands are `commands`
 * (`commandsOf`'s, every scope's `test_one` and `setup` included): `<build>` (setup and build),
 * `<typecheck>`, `<lint>` and `<test>` replaced by them, each cut before `{file}`, an empty one dropped; an
 * implementer also runs its leaf's criterion checks and the project commands its entry `runs`.
 */
export function roleCommands(role, commands, leaf = null) {
  const PLACEHOLDERS = { '<build>': ['setup', 'build'], '<typecheck>': ['typecheck'], '<lint>': ['lint'], '<test>': ['suite', 'suite_fast', 'test_one'] }
  const cut = (value) => String(value || '').split('{file}')[0].trim()
  const established = (name) => [commands[name], ...Object.values(commands[name + '_by_path'] || {})].map(cut)
  const out = role.commands.flatMap((c) => (PLACEHOLDERS[c] ? PLACEHOLDERS[c].flatMap(established) : [c])).filter(Boolean)
  if (role.name !== 'implementer' || !leaf) return out
  return [...out, ...leaf.acceptance.map((a) => a.check.trim()).filter(Boolean), ...(leaf.runs || [])]
}

/**
 * Write a role's system prompt — its body, frontmatter dropped, then the dispatch's charge when it
 * has one — under dir once; its absolute path. The name carries the content's digest, so a file
 * found there already holds this prompt; it is renamed into place whole, so a cut-off write never
 * leaves a partial prompt under that name.
 */
export function promptFile(role, dir, charge = '') {
  const content = charge ? role.prompt + '\n\n' + charge : role.prompt
  const path = resolve(dir, 'roles', role.name + '-' + fnv1a(content) + '.md')
  if (existsSync(path)) return path
  writeWhole(path, content)
  return path
}
