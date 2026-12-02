// test/fast/questions.test.mjs — an asker's question sorted by what escapes if the run answers it:
// a detail the run may choose only by the countable half of the B test and the user's permission;
// everything else, and everything in doubt, is the user's.
//
// Design: docs/DESIGN.md#items.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { permissionOf } from '../../lib/items.mjs'
import { questionText, sortQuestions } from '../../lib/questions.mjs'
import { RIGORS } from '../../lib/tree.mjs'

const entry = (name, over = {}) => ({ name, kind: 'task', rigor: 'tdd', provides: [], consumes: [], ...over })
const entries = [entry('parse'), entry('api', { provides: [{ name: 'Api', paths: ['a.mjs'] }] }), entry('top', { rigor: RIGORS.at(-1) }), entry('sub', { kind: 'sub-effort' })]
const q = (over = {}) => ({
  question: 'Sort by name or by date?', options: [{ option: 'name', scenario: 'the list reads A to Z' }, { option: 'date', scenario: 'newest first' }],
  recommendation: 'name', kind: 'B', rests_on: ['parse'], nearest: { quote: '', why_not: '' }, from_answer: 0, ...over,
})
const granted = { granted: true }

test('a detail one task realises, with no contract and below the top stake, is chosen under the permission', () => {
  const out = sortQuestions([q()], entries, granted)
  assert.deepEqual(out.chosen.map((c) => c.choice), ['name'])
  assert.equal(out.asked.length, 0)
})

test('anything outside the countable B test, or in doubt, is asked', () => {
  const asked = (over) => sortQuestions([q(over)], entries, granted).asked.length
  assert.equal(asked({ kind: 'A' }), 1)
  assert.equal(asked({ rests_on: ['parse', 'api'] }), 1, 'two tasks rest on it')
  assert.equal(asked({ rests_on: ['api'] }), 1, 'a contract rests on it')
  assert.equal(asked({ rests_on: ['top'] }), 1, 'the highest stake')
  assert.equal(asked({ rests_on: ['sub'] }), 1, 'not a task')
  assert.equal(asked({ rests_on: ['nowhere'] }), 1)
  assert.equal(asked({ recommendation: 'neither' }), 1, 'no recommendation among the options')
  assert.equal(asked({ options: [{ option: 'name', scenario: '' }, { option: 'date', scenario: 'x' }] }), 1, 'an option with no scenario')
})

test('a detail with no permission on record is asked, and the permission is due once; a refusal asks it no more', () => {
  const none = sortQuestions([q()], entries, null)
  assert.equal(none.asked.length, 1)
  assert.equal(none.permission_due, true)
  const refused = sortQuestions([q()], entries, { granted: false })
  assert.equal(refused.asked.length, 1)
  assert.equal(refused.permission_due, false)
  assert.equal(sortQuestions([q({ kind: 'A' })], entries, null).permission_due, false)
})

test('a question is put with every option, its scenario, the recommendation and the nearest recorded word', () => {
  const text = questionText(q({ nearest: { quote: 'keep it simple', why_not: 'says nothing of order' } }))
  for (const part of ['Sort by name or by date?', 'the list reads A to Z', 'newest first', 'name', 'keep it simple', 'says nothing of order']) assert.ok(text.includes(part), part)
})

test("permissionOf reads the effort's latest record before the project's file, and a line the user edited", () => {
  const lines = '# permissions\n- details: yes (2026-12-01) "May the run?" — for this project\n- details: no (2026-12-02) "May the run?" — edited\n- assets: yes\n'
  assert.equal(permissionOf('details', [], lines).granted, false, 'the latest line stands')
  assert.equal(permissionOf('details', [{ kind: 'permission', name: 'details', granted: true, seq: 3 }], lines).granted, true)
  assert.equal(permissionOf('details', [], ''), null)
  assert.equal(permissionOf('landing', [], lines), null)
})
