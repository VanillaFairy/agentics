// test/fast/plan-history-guards.test.mjs — pins that a red no leaf of its cycle follows is refused,
// so no red's tests are left with no green to land them.
//
// Design: docs/DESIGN.md#rigor.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { normalizeNode, treeProblems } from '../../lib/tree.mjs'

const root = { id: '.', kind: 'composite', title: 'the change', defines: [{ id: 'D1', text: 'do it' }] }
const leaf = (id, extra = {}) => ({
  id, kind: 'leaf', title: 'do ' + id, rigor: 'tdd-pair', decisions: ['D1'],
  acceptance: [{ text: id + ' works', check: 'npm test', decisions: ['D1'] }], ...extra,
})
const treeOf = (...nodes) => new Map([root, ...nodes].map((n) => [n.id, normalizeNode(n)]))
const followed = (nodes) => treeProblems(nodes).filter((p) => /followed by/.test(p.problem)).map((p) => p.node)

test('a red no leaf of its cycle follows is refused', () => {
  assert.deepEqual(followed(treeOf(leaf('r', { role: 'red' }))), ['r'])
  assert.deepEqual(followed(treeOf(leaf('r', { role: 'red' }), leaf('r2', { role: 'red', deps: ['r'] }))), ['r2'], 'the last of a split red')
  assert.deepEqual(followed(treeOf(leaf('r', { role: 'red' }), leaf('r2', { role: 'red', deps: ['r'] }), leaf('g', { role: 'green', deps: ['r2'] }))), [])
})
