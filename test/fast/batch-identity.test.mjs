// test/fast/batch-identity.test.mjs — batchIdentity and batchStands in lib/boundaries/merge.mjs: what
// makes two merge-batches the same question, so the second reads the first's outcome back.
//
// What is pinned here:
//
//   batchIdentity  the same target, start head and unit heads are one identity, whatever retries
//                  came between; a moved head or another unit head is another
//   batchStands    an outcome stands until a release voiding a batch, or a revision, lands on its
//                  target or a child; a release voiding something else, or on a node outside, moves nothing
//
// Design: docs/DESIGN.md#merging.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { batchIdentity, batchStands } from '../../lib/boundaries/merge.mjs'
import { liveNodes } from '../../lib/tree.mjs'

const leaf = (id) => ({ id, kind: 'leaf', title: 'do ' + id, rigor: 'trivial' })
const NODES = liveNodes([{ id: '.', kind: 'composite', title: 'root' }, leaf('a'), leaf('b'), leaf('c')].map((node, i) => ({ kind: 'node', node, seq: i + 1 })))
const release = (node, seq, voids) => ({ kind: 'replanned', node, reason: 'retry_escalated', by: 'session', stop: seq - 1, voids, seq })

test('a batch is the same question exactly while its start and its unit heads are', () => {
  const ask = { target: '.', pre: 'P0', heads: ['A1', 'B1'], children: ['a', 'b'] }
  const id = batchIdentity(ask)
  assert.equal(batchIdentity({ ...ask, children: ['b', 'a'] }), id, 'the children as a set')
  assert.notEqual(batchIdentity({ ...ask, pre: 'P1' }), id, 'the target moved')
  assert.notEqual(batchIdentity({ ...ask, heads: ['A2', 'B1'] }), id, 'a unit moved')
})

test('a batch outcome stands until a release voiding batches, or a revision, lands on its target or a child', () => {
  const done = { kind: 'batch', seq: 20 }
  const stands = (events, nodes = NODES) => batchStands({ nodes, events }, done, '.', ['a', 'b'])
  assert.equal(stands([]), true)
  assert.equal(stands([release('a', 30, ['batch', 'approval'])]), false, 'a retry of a merge failure on a child')
  assert.equal(stands([release('.', 30, ['batch', 'measure'])]), false, 'a retry of a gate on the target')
  assert.equal(stands([release('a', 30, ['step'])]), true, "a retry of a task's own step leaves the merge as it was")
  assert.equal(stands([release('c', 30, ['batch'])]), true, 'a node outside the batch')
  assert.equal(stands([release('a', 10, ['batch'])]), true, 'a release older than the outcome')
  const revised = liveNodes([{ kind: 'node', node: leaf('a'), seq: 40 }])
  assert.equal(batchStands({ nodes: revised, events: [] }, done, 'a', []), false, 'a revision of a child')
})
