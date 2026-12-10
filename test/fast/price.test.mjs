// test/fast/price.test.mjs — the price line at approval and the cost block's parts: what a call
// followed, the tasks added once a folder's build began, the driving session in dollars, and the
// line's words when a part has no measurement.
//
// Design: docs/DESIGN.md#the-price-and-the-cost-block.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { num } from '../../lib/numbers.mjs'
import { addedOf, afterEventOf, equalKeysText, renderPrice, sessionUsd } from '../../lib/status.mjs'

const leaf = (id) => [id, { id, kind: 'leaf', deps: [] }]
const nodes = new Map([['.', { id: '.', kind: 'composite', deps: [] }], leaf('a'), leaf('b'), leaf('c')])

test('afterEventOf names the first event a call followed, and a first pass none', () => {
  const at = (parked, escalated, added = []) => ({ before: (call, kind) => (kind === 'parked' ? parked : escalated), added: new Set(added) })
  const call = { node: 'a', round: 1, seq: 9 }
  assert.equal(afterEventOf(call, at(true, true)), 'your answers')
  assert.equal(afterEventOf(call, at(false, true)), 'retries')
  assert.equal(afterEventOf({ ...call, round: 2 }, at(false, false)), 'findings')
  assert.equal(afterEventOf(call, at(false, false, ['a'])), 'added scope')
  assert.equal(afterEventOf(call, at(false, false)), '')
})

test('addedOf counts a task first written after its folder\'s first merge as added, and a folder with none merged in neither', () => {
  const written = [{ node: { id: 'a' }, seq: 1 }, { node: { id: 'b' }, seq: 2 }, { node: { id: 'a' }, seq: 5 }, { node: { id: 'c' }, seq: 7 }]
  const merged = [{ kind: 'merged', node: 'a', seq: 4 }]
  const out = addedOf(written, nodes, merged)
  assert.equal(out.planned, 2)
  assert.deepEqual([...out.added], ['c'])
  assert.deepEqual(addedOf(written, nodes, []), { planned: 0, added: new Set() })
})

test("sessionUsd prices each kind of token by the model's row, and a model with no exact row is not priced", () => {
  const t = { input: 1e6, output: 2e6, cache_read: 3e6, cache_creation: 4e6, cache_creation_1h: 1e6 }
  const p = num('price_opus_5_5')
  const want = p.input + 2 * p.output + 3 * p.cache_read + 3 * p.cache_write_5m + p.cache_write_1h
  assert.ok(Math.abs(sessionUsd({ tokens: { 'claude-opus-5-5': t } }).usd - want) < 1e-9)
  const old = sessionUsd({ tokens: { 'claude-opus-5-5': { ...t, cache_creation_1h: undefined } } })
  assert.ok(Math.abs(old.usd - (want - p.cache_write_1h + p.cache_write_5m)) < 1e-9, 'a write with no lifetime recorded is a 5-minute one')
  const dated = sessionUsd({ tokens: { 'claude-opus-5-5': t, 'claude-opus-5-5-20261101': t } })
  assert.equal(dated.usd, null, 'never a guess or a zero')
  assert.deepEqual(dated.unpriced, ['claude-opus-5-5-20261101'])
  assert.equal(sessionUsd(null), null)
})

test('renderPrice says so where a part has no measurement, and computes the added clause', () => {
  const none = { earlier: 0, design: null, session: { usd: null, n: 0, unpriced: [] }, questions: null, build: null, first: 0, after: 0, added: null, ceiling: null }
  assert.equal(renderPrice(none), 'If nothing is answered late or tried again: not priced, no earlier effort on record. This session: not measured. ' +
    'Questions of yours: not measured. Build: not priced until the folders are planned. ' +
    'On record nothing measures what was spent after answers, retries and findings. Ceiling: none on record.')
  const some = { ...none, earlier: 3, design: 40, session: { usd: 6.5, n: 2, unpriced: [] }, questions: 5, first: 100, after: 140, added: { low: 0, high: 70, added: 7, planned: 30, n: 3 } }
  const line = renderPrice(some)
  assert.ok(line.includes('about $40.00 dispatched, from 3 earlier efforts. This session about $6.50 (2).'))
  assert.match(line, /On record more was spent after answers, retries and findings than before them; on record none to 70 tasks were added per 100 planned once a folder's build began \(7 to 30 in 3\)\./)
  assert.ok(renderPrice({ ...none, session: { usd: null, n: 0, unpriced: ['x'] } }).includes('This session: not priced (x).'))
})

test('the equal-key line counts each role on its node, most first, a call on no node by its role', () => {
  const k = (role, node) => ({ role, node })
  const again = [k('planner', 'a'), k('scout', ''), k('scout', ''), k('planner', 'b'), k('scout', '')]
  assert.equal(equalKeysText(again), 'Dispatched again at an equal key: 5 (3 scout, 1 planner on a, 1 planner on b).')
})
