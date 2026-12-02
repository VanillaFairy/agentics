// test/fast/goal.test.mjs — the root's success sentences numbered by code, each with its form, and
// the goal test computed from the tree and the checks a head was measured by.
//
// Design: docs/DESIGN.md#the-goal.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { goalLines, goalSummary, withClaims } from '../../lib/goal.mjs'
import { goalOf, parseSpec, rulesOf } from '../../lib/spec.mjs'

const spec = (intent) => parseSpec('# T\n\n## Intent\n\n' + intent + '\n\n## Decisions\n\n## Design\n\n## Plan\n\n## Open questions\n\n## Evidence\n')

test('goalOf numbers the sentences under "success criteria" in order and reads the form each ends on', () => {
  const goal = goalOf(spec('Why.\n\nSuccess criteria:\n\n- the suite passes — check: `npm test`\n- it reads well — claim\n  across two lines\n- it looks right — look\n- nothing said'))
  assert.deepEqual(goal.map((g) => [g.id, g.form, g.check]), [['G1', 'check', 'npm test'], ['G2', '', ''], ['G3', 'look', ''], ['G4', '', '']])
  assert.equal(goal[0].text, 'the suite passes')
  assert.equal(goal[1].text, 'it reads well — claim across two lines')
  assert.deepEqual(goalOf(spec('No list here.')), [])
})

test('rulesOf holds an unapproved folder to every rule and an old approval to none', () => {
  assert.ok(rulesOf([], '.').has('goal_forms'))
  assert.equal(rulesOf([{ kind: 'approved', folder: '.', seq: 1 }, { kind: 'approved', folder: '.', seq: 2, rules: ['goal_forms'] }], '.').size, 0)
  assert.ok(rulesOf([{ kind: 'prepared', folder: 'a', rules: ['goal_forms'] }], 'a').has('goal_forms'))
})

const goal = [
  { id: 'G1', text: 'suite', form: 'check', check: 'npm test' },
  { id: 'G2', text: 'reads', form: 'claim', check: '' },
  { id: 'G3', text: 'looks', form: 'look', check: '' },
  { id: 'G4', text: 'other', form: 'check', check: 'npm run other' },
  { id: 'G5', text: 'nobody', form: 'check', check: 'x' },
]
const node = (id, kind, g) => [id, { id, kind, deps: [], goal: g }]
const nodes = new Map([node('.', 'composite', undefined), node('a', 'composite', undefined), node('a/x', 'leaf', ['G1', 'G2', 'G3']), node('b', 'leaf', ['G4'])])
const status = (merged) => new Map([...nodes.keys()].map((id) => [id, { status: merged.includes(id) ? 'merged' : 'ready' }]))

test('goalLines: a sentence is computed only once every node naming it is merged under the measured folder', () => {
  const lines = goalLines({ goal, nodes, status: status(['a/x']), ran: new Map([['npm test', false]]), under: 'a' })
  assert.deepEqual(lines.map((l) => l.state), ['red', 'not run', 'look owed', 'not yet', 'no task'])
  assert.equal(goalLines({ goal, nodes, status: status(['a/x', 'b']), under: '.' })[3].state, 'not run')
  assert.equal(goalLines({ goal, nodes, status: status(['a/x', 'b']), ran: new Map([['npm run other', true]]) })[3].state, 'passed')
})

test('goalSummary is "not computed" while any sentence states no form, and never refuses or passes', () => {
  assert.equal(goalSummary([{ form: '', state: 'no form' }, { form: '', state: 'no form' }]), 'not computed: 2 of 2 sentences have no form')
  assert.equal(goalSummary([{ form: 'check', state: 'red' }, { form: 'look', state: 'look owed' }, { form: 'check', state: 'red' }]), '2 red, 1 look owed')
})

test("a claim sentence takes its state from the root review's ruling of the claim it names, and never passes unruled", () => {
  const at = (claims) => goalLines({ goal, nodes, status: status(['a/x']), under: 'a', claims })[1].state
  assert.equal(at([{ claim: 'G2: it reads well', ruling: 'met' }]), 'passed')
  assert.equal(at([{ claim: 'G2: it reads well', ruling: 'deviates' }]), 'red')
  assert.equal(at([{ claim: 'G2: it reads well', ruling: 'cant_tell' }]), 'not run')
  assert.equal(at([{ claim: 'G20: other', ruling: 'met' }, { claim: 'it reads well', ruling: 'met' }]), 'not run')
  const before = goalLines({ goal, nodes, status: status(['a/x']), under: 'a' })
  assert.deepEqual(withClaims(before, [{ claim: 'G2: x', ruling: 'equivalent' }]).map((l) => l.state), before.map((l, i) => (i === 1 ? 'passed' : l.state)))
})
