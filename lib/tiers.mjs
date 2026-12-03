// lib/tiers.mjs — the tier table: the model and effort of every call, one row per role and per class
// of a role's work, and the one rule that picks a call's tier from its row and what its entry says.
//
// Design: docs/DESIGN.md#model-tier.

import { hasMarker, isYardstick } from './tree.mjs'

/** The models and efforts a tier may name, each weakest first. */
export const MODELS = ['haiku', 'sonnet', 'opus', 'fable']
export const EFFORTS = ['low', 'medium', 'high', 'xhigh']

const at = (model, effort) => Object.freeze({ model, effort })

/** One row per role, and one per class of a role's work that starts elsewhere: `<role>` or `<role>/<work>`. */
export const TIERS = Object.freeze({
  scout: at('sonnet', 'high'),
  historian: at('sonnet', 'medium'),
  'doc-researcher': at('sonnet', 'medium'),
  analyst: at('opus', 'medium'),
  'analyst/relocate': at('haiku', 'low'),
  'analyst/rejudge': at('haiku', 'low'),
  ruler: at('opus', 'medium'),
  reviewer: at('opus', 'medium'),
  auditor: at('opus', 'medium'),
  planner: at('opus', 'medium'),
  implementer: at('sonnet', 'high'),
  'implementer/marked': at('opus', 'medium'),
  'test-author': at('opus', 'medium'),
  investigator: at('sonnet', 'medium'),
})

/** The row a yardstick or marked leaf's producer runs at least, whichever role produces it. */
export const MARKED = 'implementer/marked'

/** The roles whose plan-entry `dispatch` is taken as given; every other role's only raises its row. */
const GIVEN = new Set(['reviewer'])

const rank = (t) => MODELS.indexOf(t.model) * EFFORTS.length + EFFORTS.indexOf(t.effort)
const deeper = (effort) => EFFORTS[Math.min(EFFORTS.indexOf(effort) + 1, EFFORTS.length - 1)]

/** Pure. One step above `tier`: haiku to sonnet, sonnet to opus at medium, else one effort step deeper. */
const raise = ({ model, effort }) => {
  if (model === 'haiku') return { model: 'sonnet', effort }
  if (model === 'sonnet') return { model: 'opus', effort: 'medium' }
  return { model, effort: deeper(effort) }
}

/**
 * Pure. A call's tier and what chose it. A resumed call keeps its last call's tier; else one step
 * above `raisedFrom`, whatever chose that, chosen by `raisedBy` (a cause's rung: `cause:<key>`) or the raise; else its class's row — `<role>/<work>`, and for a
 * yardstick or marked `leaf` the higher of its role's row and `MARKED` — where a row the user
 * `named` stands in either direction; else the plan author's `declared` tier, which raises a producer's row and never
 * lowers it, and stands for a role in `GIVEN`; else the row. Throws on a class with no row.
 */
export function tierOf({ role, work = '', leaf = null, declared = null, named = {}, raisedFrom = null, raisedBy = '', resumed = null }) {
  if (resumed) return { model: resumed.model, effort: resumed.effort, by: 'resumed' }
  const row = work ? role + '/' + work : role
  if (!Object.hasOwn(TIERS, row)) throw new Error('no tier row ' + JSON.stringify(row) + ' in lib/tiers.mjs')
  const cell = (name) => (Object.hasOwn(named, name)
    ? { model: named[name].model, effort: named[name].effort, by: 'named' }
    : { ...TIERS[name], by: 'row:' + name })
  let chosen = cell(row)
  if (leaf && (isYardstick(leaf) || hasMarker(leaf))) {
    const floor = cell(MARKED)
    if (floor.by === 'named' || rank(floor) > rank(chosen)) chosen = floor
  }
  if (raisedFrom) return { ...raise(raisedFrom), by: raisedBy || 'raised' }
  if (chosen.by === 'named') return chosen
  if (declared && (GIVEN.has(role) || rank(declared) > rank(chosen))) return { model: declared.model, effort: declared.effort, by: 'declared' }
  return chosen
}

/** Pure. What a leaf's entry says of its size and kind, the fields its tier's class is read from (`hasMarker`, `isYardstick`). */
export const leafFacts = (leaf) => ({
  rigor: leaf.rigor, role: leaf.role, decisions: leaf.decisions.length, expects: leaf.expects.length,
  consumes: leaf.consumes.length, provides: leaf.provides.length > 0,
})

/** Pure. `"<model>/<effort>"` as a tier, or null when it names a model or effort outside the lists. */
const parsed = (value) => {
  const [model, effort, more] = String(value).split('/')
  return more === undefined && MODELS.includes(model) && EFFORTS.includes(effort) ? { model, effort } : null
}

/**
 * Pure. The rows the user named: the project config's `tiers` (`{"<row>": "<model>/<effort>"}`), which
 * wins, over the rows of the execution's latest `tiers_named` record in `entries`. A config value
 * that is not an object, a row that names no row of `TIERS`, or a value outside the lists is refused.
 */
export function namedRows({ config = undefined, entries = [] } = {}) {
  const no = (message) => ({ ok: false, error: { kind: 'config_unreadable', message: '.agentics/config.json tiers: ' + message } })
  if (config !== undefined && (!config || typeof config !== 'object' || Array.isArray(config))) {
    return no('is not an object of "<row>": "<model>/<effort>"')
  }
  const latest = entries.findLast((e) => e.kind === 'tiers_named')
  const rows = { ...(latest && latest.rows ? latest.rows : {}) }
  for (const [name, value] of Object.entries(config || {})) {
    if (!Object.hasOwn(TIERS, name)) return no('names no row ' + JSON.stringify(name) + '; the rows are ' + Object.keys(TIERS).join(', '))
    const tier = parsed(value)
    if (!tier) return no(JSON.stringify(name) + ' is ' + JSON.stringify(value) + ', not <model>/<effort> of ' + MODELS.join(', ') + ' and ' + EFFORTS.join(', '))
    rows[name] = tier
  }
  return { ok: true, rows }
}
