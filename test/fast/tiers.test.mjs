// test/fast/tiers.test.mjs — pins how a call's tier is picked: each class's row, the marker floor at its
// thresholds, the plan author's declaration in both directions, a named row in both directions, a
// raise, a resume, and the named rows read from config and an execution's record.
//
// Design: docs/DESIGN.md#model-tier.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { EFFORTS, MARKED, MODELS, TIERS, namedRows, tierOf } from '../../lib/tiers.mjs'
import { hasMarker, isYardstick, normalizeNode } from '../../lib/tree.mjs'

const leaf = (over = {}) => normalizeNode({ id: 'a/b', kind: 'leaf', title: 't', rigor: 'tdd', role: 'green', ...over })
const contract = (name) => ({ name, paths: [] })
const files = (n) => Array.from({ length: n }, (_, i) => 'src/f' + i + '.ts')
const ids = (n) => Array.from({ length: n }, (_, i) => 'D' + (i + 1))
const plain = ({ model, effort }) => ({ model, effort })
const row = (name) => ({ ...TIERS[name], by: 'row:' + name })
const deeper = (effort) => EFFORTS[Math.min(EFFORTS.indexOf(effort) + 1, EFFORTS.length - 1)]

// ------------------------------------------------------------------ each class picks its row

test('a call with no work picks its role row, and a call with work its <role>/<work> row', () => {
  assert.deepEqual(tierOf({ role: 'planner' }), row('planner'))
  assert.deepEqual(tierOf({ role: 'analyst', work: 'rejudge' }), row('analyst/rejudge'))
})

test('a class with no row is refused', () => {
  assert.throws(() => tierOf({ role: 'analyst', work: 'nowhere' }), /analyst\/nowhere/)
  assert.throws(() => tierOf({ role: 'nobody' }), /nobody/)
})

test("a leaf with no marker runs its producer on the role's row", () => {
  assert.equal(isYardstick(leaf()), false)
  assert.deepEqual(tierOf({ role: 'implementer', leaf: leaf() }), row('implementer'))
})

test('an entry that declares no producer tier runs its implementer at opus, medium', () => {
  assert.deepEqual(plain(tierOf({ role: 'implementer', leaf: leaf() })), { model: 'opus', effort: 'medium' })
})

const cheap = { model: 'haiku', effort: 'low' }

test('each marker lifts a producer declared below the marked row to it, from its threshold up', () => {
  const below = [leaf({ decisions: ids(2) }), leaf({ expects: files(3) }), leaf()]
  const at = [leaf({ decisions: ids(3) }), leaf({ expects: files(4) }), leaf({ consumes: [contract('c')] })]
  for (const l of below) {
    assert.equal(hasMarker(l), false)
    assert.deepEqual(tierOf({ role: 'implementer', leaf: l, declared: cheap }), { ...cheap, by: 'declared' })
  }
  for (const l of at) {
    assert.equal(hasMarker(l), true)
    assert.deepEqual(tierOf({ role: 'implementer', leaf: l, declared: cheap }), row(MARKED))
  }
})

test("a yardstick leaf's producer declared below the marked row is lifted to it", () => {
  for (const l of [leaf({ role: 'red' }), leaf({ role: 'audit' }), leaf({ provides: [contract('store-paths')] })]) {
    assert.equal(isYardstick(l), true)
    assert.deepEqual(tierOf({ role: 'implementer', leaf: l, declared: cheap }), row(MARKED), l.role)
  }
})

test("the marked row is a floor: a producer whose own row is above it keeps its own", () => {
  const named = { 'test-author': { model: 'opus', effort: 'high' } }
  assert.deepEqual(tierOf({ role: 'test-author', leaf: leaf({ role: 'red' }), named }), { model: 'opus', effort: 'high', by: 'named' })
})

// ------------------------------------------------------------------ the plan author's declaration

test("an author's producer declaration above the row is taken", () => {
  const given = { model: 'opus', effort: 'high' }
  assert.deepEqual(tierOf({ role: 'implementer', leaf: leaf(), declared: given }), { ...given, by: 'declared' })
  assert.deepEqual(tierOf({ role: 'implementer', leaf: leaf({ role: 'red' }), declared: given }), { ...given, by: 'declared' })
})

test("an author's producer declaration below the row stands", () => {
  for (const given of [{ model: 'sonnet', effort: 'high' }, { model: 'haiku', effort: 'low' }]) {
    assert.deepEqual(tierOf({ role: 'implementer', leaf: leaf(), declared: given }), { ...given, by: 'declared' })
  }
})

test("an author's reviewer declaration is taken as given, above the row or below it", () => {
  for (const given of [{ model: 'haiku', effort: 'low' }, { model: 'fable', effort: 'high' }]) {
    assert.deepEqual(tierOf({ role: 'reviewer', declared: given }), { ...given, by: 'declared' })
  }
  assert.deepEqual(tierOf({ role: 'reviewer' }), row('reviewer'))
})

// ------------------------------------------------------------------ a named row

test('a named row stands in either direction, over the declaration and the marker floor', () => {
  const low = { model: 'haiku', effort: 'low' }
  const high = { model: 'fable', effort: 'xhigh' }
  assert.deepEqual(tierOf({ role: 'planner', named: { planner: low } }), { ...low, by: 'named' })
  assert.deepEqual(tierOf({ role: 'scout', named: { scout: high } }), { ...high, by: 'named' })
  assert.deepEqual(tierOf({ role: 'reviewer', declared: high, named: { reviewer: low } }), { ...low, by: 'named' })
  assert.deepEqual(tierOf({ role: 'implementer', leaf: leaf(), declared: low, named: { implementer: high } }), { ...high, by: 'named' })
  assert.deepEqual(tierOf({ role: 'implementer', leaf: leaf({ role: 'red' }), named: { [MARKED]: low } }), { ...low, by: 'named' })
})

test('a named row names one class only', () => {
  const low = { model: 'haiku', effort: 'low' }
  assert.deepEqual(tierOf({ role: 'analyst', named: { 'analyst/rejudge': low } }), row('analyst'))
  assert.deepEqual(tierOf({ role: 'implementer', leaf: leaf({ role: 'red' }), named: { implementer: low } }), row(MARKED))
})

test('a raise steps above a named row, and a resume stands over both', () => {
  const named = { implementer: { model: 'sonnet', effort: 'low' } }
  assert.deepEqual(tierOf({ role: 'implementer', leaf: leaf(), named, raisedFrom: named.implementer }), { model: 'opus', effort: 'medium', by: 'raised' })
  const last = { model: 'opus', effort: 'xhigh' }
  assert.deepEqual(tierOf({ role: 'implementer', leaf: leaf(), named, resumed: last }), { ...last, by: 'resumed' })
})

// ------------------------------------------------------------------ a raise, a resume

test('a task written for a returning cause is raised one step from its first rung, its record naming the cause', () => {
  assert.deepEqual(tierOf({ role: 'implementer', raisedFrom: { model: 'sonnet', effort: 'high' }, raisedBy: 'cause:abc' }), { model: 'opus', effort: 'medium', by: 'cause:abc' })
})

test('a raise takes haiku to sonnet at the same effort, and sonnet to opus at medium', () => {
  for (const effort of EFFORTS) {
    assert.deepEqual(tierOf({ role: 'implementer', raisedFrom: { model: 'haiku', effort } }), { model: 'sonnet', effort, by: 'raised' }, effort)
    assert.deepEqual(tierOf({ role: 'implementer', raisedFrom: { model: 'sonnet', effort } }), { model: 'opus', effort: 'medium', by: 'raised' }, effort)
  }
})

test('a raise takes a stronger model one effort step deeper, and keeps xhigh at xhigh', () => {
  for (const model of MODELS.slice(MODELS.indexOf('opus'))) {
    for (const effort of EFFORTS) {
      assert.deepEqual(plain(tierOf({ role: 'implementer', raisedFrom: { model, effort } })), { model, effort: deeper(effort) }, model + ' ' + effort)
    }
  }
})

test("a raise stands over the author's declaration", () => {
  const declared = { model: 'fable', effort: 'xhigh' }
  assert.deepEqual(tierOf({ role: 'implementer', leaf: leaf(), declared, raisedFrom: { model: 'sonnet', effort: 'high' } }), { model: 'opus', effort: 'medium', by: 'raised' })
})

test("a resumed call keeps its last call's tier", () => {
  const last = { model: 'haiku', effort: 'xhigh' }
  assert.deepEqual(tierOf({ role: 'planner', resumed: last }), { ...last, by: 'resumed' })
})

// ------------------------------------------------------------------ the named rows

test("the config's tiers are read as named rows", () => {
  assert.deepEqual(namedRows({ config: { planner: 'sonnet/high', 'analyst/rejudge': 'opus/low' } }),
    { ok: true, rows: { planner: { model: 'sonnet', effort: 'high' }, 'analyst/rejudge': { model: 'opus', effort: 'low' } } })
  assert.deepEqual(namedRows({}), { ok: true, rows: {} })
})

test('a config row that names no row, or a model or effort outside the lists, is refused naming it', () => {
  for (const [config, named] of [
    [{ implementor: 'opus/high' }, 'implementor'], [{ planner: 'gpt/high' }, 'gpt'], [{ planner: 'opus/max' }, 'opus/max'],
    [{ planner: 'opus' }, 'planner'], [{ planner: 'opus/high/x' }, 'planner'], [['planner'], 'object'], ['opus/high', 'object'],
  ]) {
    const out = namedRows({ config })
    assert.equal(out.ok, false, JSON.stringify(config))
    assert.equal(out.error.kind, 'config_unreadable')
    assert.match(out.error.message, new RegExp(named.replace('/', '\\/')), JSON.stringify(config))
  }
})

test("an execution's latest tiers_named record is read, and the config wins over it", () => {
  const entries = [
    { kind: 'tiers_named', rows: { planner: { model: 'haiku', effort: 'low' } }, seq: 1 },
    { kind: 'tiers_named', rows: { planner: { model: 'sonnet', effort: 'xhigh' }, implementer: { model: 'sonnet', effort: 'xhigh' } }, seq: 2 },
  ]
  assert.deepEqual(namedRows({ entries }).rows, entries[1].rows)
  assert.deepEqual(namedRows({ config: { planner: 'opus/high' }, entries }).rows,
    { planner: { model: 'opus', effort: 'high' }, implementer: { model: 'sonnet', effort: 'xhigh' } })
})
