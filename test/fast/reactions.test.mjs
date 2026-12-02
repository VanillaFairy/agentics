// test/fast/reactions.test.mjs — the run's own reactions: the raise's two triggers, and the
// "growing" line of a unit whose rounds return more than the round before answered.
//
// Design: docs/DESIGN.md#reactions.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { growingOf, raiseDue } from '../../lib/reactions.mjs'
import { num } from '../../lib/numbers.mjs'

const failed = (thread, keys, extra = {}) => ({ thread, decision: { next: 'fix', failures: keys.map((k) => ({ check: k, claim: k })) }, ...extra })
const keys = (...k) => new Set(k.map((x) => x + ':' + x))

test('a first failed close neither raises nor counts past one', () => {
  assert.deepEqual(raiseDue({ prior: null, thread: 't', now: keys('a') }), { raise: false, failed_run: 1 })
})

test('a close raises when every failure key of the close before fails again on the same session', () => {
  assert.equal(raiseDue({ prior: failed('t', ['a']), thread: 't', now: keys('a', 'b') }).raise, true)
  assert.equal(raiseDue({ prior: failed('t', ['a', 'c']), thread: 't', now: keys('a') }).raise, false)
})

test('the failed close numbered by the cell raises though its keys moved, and a raise starts the count again', () => {
  const at = num('raise_at_close')
  let prior = null
  for (let n = 1; n <= at; n++) {
    const due = raiseDue({ prior, thread: 't', now: keys('k' + n) })
    assert.equal(due.failed_run, n)
    assert.equal(due.raise, n === at)
    prior = failed('t', ['k' + n], due)
  }
  assert.deepEqual(raiseDue({ prior, thread: 't', now: keys('z') }), { raise: false, failed_run: 1 })
})

test('a failed close on another session, or a close before that passed, starts the count at one', () => {
  assert.equal(raiseDue({ prior: failed('other', ['a'], { failed_run: 2 }), thread: 't', now: keys('a') }).failed_run, 1)
  assert.equal(raiseDue({ prior: { thread: 't', decision: { next: 'review' } }, thread: 't', now: keys('a') }).failed_run, 1)
  assert.equal(raiseDue({ prior: failed('t', ['a']), thread: 't', now: keys('b') }).failed_run, 2, 'an older close with no count reads as one')
})

const reviewed = (folder, seq, ids) => ({ kind: 'reviewed', folder, seq, complete: true, ambiguities: ids })
const took = (folder, finding) => ({ kind: 'disposition', folder, finding, outcome: 'incorporated', by: 'planner' })

test('a unit grows when two rounds running return more findings than the round before answered', () => {
  const ledger = [
    reviewed('a', 1, ['x1', 'x2']), took('a', 'x1'),
    reviewed('a', 3, ['y1', 'y2']), took('a', 'y1'),
    reviewed('a', 5, ['z1', 'z2', 'z3']),
  ]
  assert.deepEqual(growingOf(ledger), [{ unit: 'a', open: 3, rounds: 3 }])
})

test('a unit does not grow on one round that returned more, or while each round answers what it is handed', () => {
  assert.deepEqual(growingOf([reviewed('a', 1, ['x1']), took('a', 'x1'), reviewed('a', 2, ['y1', 'y2'])]), [])
  assert.deepEqual(growingOf([
    reviewed('b', 1, ['x1', 'x2']), took('b', 'x1'), took('b', 'x2'),
    reviewed('b', 3, ['y1', 'y2']), took('b', 'y1'), took('b', 'y2'),
    reviewed('b', 5, ['z1']),
  ]), [])
})

test('an incomplete round and another unit\'s lines count for nothing, and only the latest run of growth is shown', () => {
  const ledger = [
    reviewed('a', 1, ['x1']),
    { ...reviewed('a', 2, ['n1', 'n2', 'n3']), complete: false },
    reviewed('a', 3, ['y1', 'y2']),
    reviewed('c', 4, ['c1', 'c2']),
    reviewed('a', 5, ['z1', 'z2', 'z3']), took('a', 'z1'),
  ]
  assert.deepEqual(growingOf(ledger), [{ unit: 'a', open: 2, rounds: 3 }])
  assert.deepEqual(growingOf([...ledger, took('a', 'z2'), took('a', 'z3'), reviewed('a', 7, [])]), [])
})
