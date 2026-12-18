// lib/schemas.mjs — every role's return schema, handed to the host's --json-schema, and its kind.
//
// Design: docs/DESIGN.md#briefs-and-returns.

export const KINDS = ['producer', 'searcher', 'judge']

const str = { type: 'string' }
const int = { type: 'integer' }
const bool = { type: 'boolean' }
const strings = { type: 'array', items: str }
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required })
const arr = (items) => ({ type: 'array', items })
const one = (...values) => ({ type: 'string', enum: values })

/**
 * A judge's schema: its own fields, and an optional `more` to continue a long return when it holds
 * an array. A part progresses only by adding array elements (the runner's `progressed`), so a
 * schema without one offers no `more`: its continuation could only reword a field and fail `no_progress`.
 */
const long = (properties, required = Object.keys(properties)) =>
  obj(Object.values(properties).some((p) => p.type === 'array') ? { ...properties, more: bool } : properties, required)
const gotcha = obj({
  kind: one('pitfall', 'command'), roles: strings, paths: strings, trigger: str, action: str,
  evidence: obj({ command: str, output: str }),
  command: obj({ name: one('setup', 'build', 'typecheck', 'lint', 'suite', 'suite_fast', 'test_one'), value: str, absent: bool }),
}, ['kind', 'roles', 'trigger', 'action', 'evidence'])
const mutation = obj({ file: str, find: str, replace: str, expect_failing: strings })
/** An asker's question in its fixed shape (docs/DESIGN.md#items); code sorts it by `kind` and `rests_on`. */
const question = obj({
  question: str, options: arr(obj({ option: str, scenario: str })), recommendation: str, kind: one('A', 'B'), rests_on: strings,
  nearest: obj({ quote: str, why_not: str }), from_answer: int,
})
const unit = (...rulings) => obj({ unit: str, ruling: one(...rulings), ids: strings, why: str }, ['unit', 'ruling', 'why'])

/** What a request says cannot be done as written (docs/DESIGN.md#reactions); `CHECKS` in lib/reactions.mjs is keyed by it. */
export const REQUEST_KINDS = ['does_not_fit', 'premise', 'ground', 'failure', 'goal', 'finding']
/** What a producer's request may name; code's own requests also name a `folder`, a `goal` and a review's units. */
export const NAMED = ['file', 'member', 'contract', 'check', 'task', 'decision', 'criterion', 'design']

export const SCHEMAS = {
  producer: {
    kind: 'producer',
    schema: obj({
      status: one('done', 'done_with_concerns', 'blocked', 'request', 'needs_tests', 'needs_decision', 'contract_changed', 'declined'),
      kind: one(...REQUEST_KINDS), names: arr(obj({ what: one(...NAMED), ref: str })), tried: str,
      text: str, concerns: strings, unread: arr(obj({ kind: one('doc', 'source'), path: str, what: str })), gotchas: arr(gotcha), gotchas_stale: strings, mutations: arr(mutation), upkeep: strings, commit: str,
    }, ['status', 'text']),
  },
  planner_write: {
    kind: 'producer',
    schema: obj({ status: one('written', 'needs_decision', 'contract_changed', 'premise_mismatch', 'unsplittable', 'blocked', 'waits'), text: str, after: strings, questions: arr(question) }, ['status', 'text']),
  },
  planner_settle: {
    kind: 'producer',
    schema: obj({
      status: one('settled', 'needs_decision', 'blocked'),
      dispositions: arr(obj({ finding: str, outcome: one('incorporated', 'discarded', 'open') })), text: str, questions: arr(question),
    }, ['status', 'dispositions', 'text']),
  },
  planner_recompose: {
    kind: 'producer',
    schema: obj({
      status: one('recomposed', 'needs_decision', 'blocked'),
      entries: arr(obj({
        op: one('add', 'replace', 'drop'), name: str, title: str, intent: str, context: str, decisions: strings, goal: strings,
        acceptance: arr(obj({ text: str, check: str })), expects: strings, reads: strings, after: strings, rigor: str, role: str, takes_over: strings,
      }, ['op', 'name'])),
      proof: str, text: str, questions: arr(question),
    }, ['status', 'entries', 'proof', 'text']),
  },
  planner_draft: {
    kind: 'producer',
    schema: obj({ status: one('drafted', 'needs_decision', 'blocked'), section_text: str, text: str, questions: arr(question) }, ['status', 'section_text', 'text']),
  },
  planner_answer: {
    kind: 'producer',
    schema: obj({ state: one('settled', 'not_settled', 'different_point'), reading: str, open: str, questions: arr(question) }, ['state', 'reading', 'open']),
  },
  investigator: {
    kind: 'producer',
    schema: obj({ commands: arr(gotcha), unresolved: strings, text: str }),
  },
  survey_plan: {
    kind: 'producer',
    schema: obj({
      topics: arr(obj({ key: str, find: str, subtree: str })), common_ground: arr(obj({ path: str, start: int, end: int }, ['path'])),
      history_question: str, docs_question: str, taken: strings,
    }, ['topics', 'common_ground', 'history_question', 'docs_question']),
  },
  axes: {
    kind: 'producer',
    schema: obj({
      axes: arr(obj({ key: str, charge: str, source: str })), guidance_read: strings, notes: str,
      stop_reason: one('completed', 'no_guidance_found', 'unreadable'),
    }),
  },
  frame: {
    kind: 'producer',
    schema: obj({
      capability_line: str, hard_constraints: strings, disqualifiers: strings,
      angles: arr(obj({ key: str, find: str })), repo_question: str,
    }),
  },
  approach: {
    kind: 'producer',
    schema: obj({ approach: str, shape: str, contracts: strings, cites: strings, risks: strings }),
  },
  investigate_tasks: {
    kind: 'producer',
    schema: obj({
      summary: str, gaps: strings,
      tasks: arr(obj({ ref: str, subject: str, description: str, activeForm: str, blocked_by: strings })),
    }),
  },
  investigate_report: { kind: 'producer', schema: obj({ report: str }) },
  search: { kind: 'searcher', schema: obj({ summary: str, unsearched: strings }) },
  items: {
    kind: 'judge',
    schema: long({
      items: arr(obj({
        topic: str, kind: one('behaviour', 'absence', 'enumeration', 'relation', 'external', 'derived'), claim: str,
        spans: arr(obj({ path: str, start: int, end: int })), queries: arr(obj({ pattern: str, scope: strings })),
        sources: arr(obj({ url: str, version: str })), rests_on: strings,
      }, ['topic', 'kind', 'claim'])),
      risks: arr(obj({ topic: str, text: str })),
      units: arr(unit('anchored', 'unanchored')),
    }, ['items', 'risks', 'units']),
  },
  prober: {
    kind: 'judge',
    schema: long({
      findings: arr(obj({ axis: str, severity: one('ambiguity', 'gap'), section: str, claim: str, evidence: str, start: int, end: int })),
      units: arr(unit('clean', 'findings')),
      stop_reason: one('exhausted', 'unfinished', 'artefact_unreadable'), not_reached: str,
    }, ['findings', 'units', 'stop_reason', 'not_reached']),
  },
  rejudge: {
    kind: 'judge',
    schema: long({ rulings: arr(obj({ id: str, ruling: one('holds', 'fails', 'unsure'), why: str })) }, ['rulings']),
  },
  assessment: {
    kind: 'judge',
    schema: long({
      assessed: arr(obj({
        name: str, source_url: str, what_it_is: str, latest_version: str, license: str, maintenance: str, covers: str,
        does_not_cover: str, disqualifiers_hit: strings,
      })),
      notes: str, units: arr(unit('assessed', 'unassessable')),
    }, ['assessed', 'notes', 'units']),
  },
  reviewer: {
    kind: 'judge',
    schema: long({
      units: arr(unit('clean', 'findings')),
      findings: arr(obj({
        id: str, severity: one('critical', 'major', 'minor'), claim: str, evidence: str, failure_scenario: str, remedy: one('code', 'tests', 'retire'),
        units: strings, check: str, mutation, cannot: str,
      }, ['id', 'severity', 'claim', 'evidence', 'failure_scenario'])),
      fix_rulings: arr(obj({ id: str, status: one('fixed', 'not_fixed', 'regressed'), evidence: str })),
      claims: arr(obj({ claim: str, ruling: one('met', 'equivalent', 'under', 'over', 'deviates', 'spec_defect', 'cant_tell'), evidence: str, failure_scenario: str, unit: str, design_read: str })),
      notes: str,
    }, ['units', 'findings', 'fix_rulings', 'claims', 'notes']),
  },
  ruler_read: {
    kind: 'judge',
    schema: long({
      rulings: arr(obj({ node: str, state: one('stands', 'gone', 'cannot_tell'), why: str, what: str }, ['node', 'state', 'why', 'what'])),
    }, ['rulings']),
  },
  ruler_respec: {
    kind: 'judge',
    schema: long({
      rulings: arr(obj({ node: str, ruling: one('unaffected', 'answered', 'affected'), why: str, question: str, fix: str, answers: arr(int), design_read: str },
        ['node', 'ruling', 'why', 'question'])),
      untouched: arr(obj({ at: str, answers: arr(int), why: str, question: str, fix: str }, ['at', 'answers', 'why'])),
    }, ['rulings']),
  },
  ruler_convergence: {
    kind: 'judge',
    schema: long({ ruling: one('converging', 'not_converging'), why: str }, ['ruling', 'why']),
  },
  ruler_sift: {
    kind: 'judge',
    schema: long({
      rulings: arr(obj({ finding: str, ruling: one('stands', 'builders', 'duplicate'), of: str, why: str }, ['finding', 'ruling', 'why'])),
    }, ['rulings']),
  },
  auditor: {
    kind: 'judge',
    schema: long({
      mutations: arr(mutation), units: arr(unit('examined', 'unexamined')), retire: arr(obj({ claim: str, evidence: str })), text: str,
    }, ['mutations', 'units', 'text']),
  },
}

/** Pure. The JSON Schema of `name`, or null. */
export const schemaOf = (name) => (Object.hasOwn(SCHEMAS, name) ? SCHEMAS[name].schema : null)

/**
 * Pure. The return schema a thread asked for several of `names` is sent on every call: each a branch of
 * `result`. The host defines the structured output as a tool, ahead of everything it caches, so a schema
 * that changed between a thread's calls would make the resumed session write its whole history again.
 */
export const familySchema = (names) => ({
  type: 'object', properties: { result: { anyOf: names.map(schemaOf) } }, required: ['result'], additionalProperties: false,
})

/**
 * Pure. Why `value` is not the shape `schema` asks for, read at its top level — a field it requires
 * missing, one it does not define, a value outside a field's enum — or '' when it is. The host checked
 * `value` against a family's every branch; this tells which branch the call asked for.
 */
export function shapeMiss(schema, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'result is not an object'
  const props = schema.properties || {}
  const missing = (schema.required || []).find((k) => !Object.hasOwn(value, k))
  if (missing) return 'result has no `' + missing + '`, which the shape this call asks for requires'
  const extra = schema.additionalProperties === false ? Object.keys(value).find((k) => !Object.hasOwn(props, k)) : undefined
  if (extra) return 'result holds `' + extra + '`, which the shape this call asks for does not define'
  const off = Object.keys(value).find((k) => props[k] && Array.isArray(props[k].enum) && !props[k].enum.includes(value[k]))
  return off ? 'result\'s `' + off + '` is ' + JSON.stringify(value[off]) + ', none of ' + props[off].enum.join(', ') : ''
}

/**
 * Pure. The sentence that tells a session which of its thread's shapes this call returns: a resumed
 * session otherwise answers in the shape its last call asked for, which the family schema admits.
 */
export function shapeLine(schema) {
  const props = schema.properties || {}
  const field = (k) => '`' + k + '`' + (Array.isArray(props[k].enum) ? ' (one of ' + props[k].enum.join(', ') + ')' : '') +
    ((schema.required || []).includes(k) ? ', required' : '')
  return 'Return `result` with only these fields: ' + Object.keys(props).map(field).join('; ') + '.'
}

/** Pure. The kind of `name`, or ''. */
export const kindOf = (name) => (Object.hasOwn(SCHEMAS, name) ? SCHEMAS[name].kind : '')
