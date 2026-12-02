// lib/roles.mjs — the role table: each role's kind, tools, commands, schemas, tier and system prompt.
//
// Design: docs/DESIGN.md#roles.

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { fnv1a } from './plan-digest.mjs'
import { SCHEMAS } from './schemas.mjs'
import { textOf, writeWhole } from './store.mjs'
import { hasMarker, isYardstick } from './tree.mjs'

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

export const ROLE_NAMES = ['scout', 'historian', 'doc-researcher', 'analyst', 'ruler', 'reviewer', 'auditor',
  'planner', 'implementer', 'test-author', 'investigator']
export const ROLE_KINDS = ['producer', 'searcher', 'judge']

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
  if (!fields.model) return no('no model')
  const prompt = m[2].trim()
  if (prompt === '') return no('an empty prompt')
  return {
    ok: true,
    role: { name, kind: fields.kind, tools, commands: listOf(fields.commands), schemas, tier: { model: fields.model, effort: fields.effort || '' }, prompt },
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

/** The gates: the roles that run the stronger model whatever their kind (docs/DESIGN.md#model-tier). */
export const GATES = ['analyst', 'ruler', 'reviewer', 'auditor', 'planner']
/** The models and efforts a tier may name, each weakest first. */
export const MODELS = ['haiku', 'sonnet', 'opus', 'fable']
export const EFFORTS = ['low', 'medium', 'high', 'xhigh']
const INTELLIGENCE = ['low', 'normal', 'max']

/** The context window every tier is planned against, in tokens. */
export const MODEL_WINDOW = 200000
/** The share of the window a call's first read — its system prompt and brief — may take; the rest is its turns. */
const BRIEF_SHARE = 0.5
/**
 * Bytes per token of a first read: the fewest measured over large briefs, each brief's bytes against
 * the tokens its call's first model turn read (`opened`), so an estimate from it errs high.
 */
export const BYTES_PER_TOKEN = 2.2
/** The most a call's first read may hold: in tokens, and in the bytes code checks before a call. */
export const BRIEF_TOKENS = MODEL_WINDOW * BRIEF_SHARE
export const BRIEF_BYTES = Math.floor(BRIEF_TOKENS * BYTES_PER_TOKEN)
/** The share of a first read one part of a brief may hold, so no one body of text crowds out the rest. */
const PART_SHARE = 0.5
/** The most one part of a brief may hold, in bytes (`oversizedPart` in lib/briefs/size.mjs). */
export const PART_BYTES = Math.floor(BRIEF_BYTES * PART_SHARE)

/** The dial is set at program entry (docs/DESIGN.md#model-tier); a tier without it is a caller's bug. */
const dialOf = (intelligence, who) => {
  if (intelligence === undefined) throw new Error(who + ' needs the intelligence dial')
  return intelligence
}

const deeper = (effort) => EFFORTS[Math.min(EFFORTS.indexOf(effort) + 1, EFFORTS.length - 1)]

/** Pure. A dispatch's tier from its role and the user's dial (docs/DESIGN.md#model-tier). Throws on an effort outside EFFORTS. */
export function tierFor(role, { intelligence, base = '' } = {}) {
  dialOf(intelligence, 'tierFor')
  const effort = base || role.tier.effort
  if (!EFFORTS.includes(effort)) throw new Error('effort ' + JSON.stringify(effort) + ' for ' + role.name + ' is not one of ' + EFFORTS.join(', '))
  const dial = INTELLIGENCE.includes(intelligence) ? intelligence : 'normal'
  if (!GATES.includes(role.name)) return { model: role.tier.model, effort }
  if (dial !== 'low') return { model: 'opus', effort: dial === 'max' ? 'high' : 'medium' }
  return { model: 'sonnet', effort: deeper(effort) }
}

/** The tier a yardstick or marked leaf's producer runs at least. */
const STRONG = { model: 'opus', effort: 'medium' }
const rank = (t) => MODELS.indexOf(t.model) * EFFORTS.length + EFFORTS.indexOf(t.effort)
const higher = (a, b) => (rank(b) > rank(a) ? b : a)

/**
 * Pure. A leaf producer's tier: the rule (opus at medium for a yardstick or marked leaf, else the
 * role's own tier), raised to the author's `dispatch.producer` when that is higher, never lowered by
 * it; then the dial, `low` capping the model at sonnet one effort step deeper and `max` one effort
 * step deeper (docs/DESIGN.md#model-tier).
 */
export function producerTier(leaf, role, { intelligence } = {}) {
  dialOf(intelligence, 'producerTier')
  const rule = isYardstick(leaf) || hasMarker(leaf) ? higher(role.tier, STRONG) : role.tier
  const given = leaf.dispatch && leaf.dispatch.producer
  const { model, effort } = given ? higher(rule, given) : rule
  if (intelligence === 'low' && MODELS.indexOf(model) > MODELS.indexOf('sonnet')) return { model: 'sonnet', effort: deeper(effort) }
  return { model, effort: intelligence === 'max' ? deeper(effort) : effort }
}

/** Pure. A leaf reviewer's tier: the author's `dispatch.reviewer` as given, else `tierFor` under the dial. */
export function reviewerTier(leaf, role, { intelligence } = {}) {
  dialOf(intelligence, 'reviewerTier')
  const given = leaf.dispatch && leaf.dispatch.reviewer
  return given ? { model: given.model, effort: given.effort } : tierFor(role, { intelligence })
}

/** Pure. The tier one raise above `tier`, past the dial: haiku to sonnet, sonnet to opus at medium, else one effort step deeper. */
export function raiseTier({ model, effort }) {
  if (model === 'haiku') return { model: 'sonnet', effort }
  if (model === 'sonnet') return { model: 'opus', effort: 'medium' }
  return { model, effort: deeper(effort) }
}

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
