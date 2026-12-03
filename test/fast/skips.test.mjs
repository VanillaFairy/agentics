// test/fast/skips.test.mjs — a check the run no longer buys is a `skip` record joined to the finds
// made after it on its unit or below (docs/DESIGN.md#skips).

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CUTS, cutLine, skip, skipsOf } from '../../lib/skips.mjs'

const rec = (seq, kind, fields) => ({ seq, kind, ...fields })
const skipAt = (seq, node, check = 'evidence_block') => rec(seq, 'skip', skip(node, check).fields)

test('a skip counts the finds made after it on its unit and below, never before or beside it', () => {
  const events = [
    rec(1, 'message', { node: 'a/x', msg: 'findings' }),
    skipAt(2, 'a/x'),
    rec(3, 'message', { node: 'a/x', msg: 'findings' }),
    rec(4, 'message', { node: 'a/x', msg: 'tests_ready' }),
    rec(5, 'parked', { node: 'a/x/y', return: 'premise_mismatch' }),
    rec(6, 'message', { node: 'a/z', msg: 'findings' }),
  ]
  assert.deepEqual(skipsOf(events), [{ check: 'evidence_block', units: 1, finds: 2 }])
})

test("a producer's request for ground or on a premise is a find on its asker, wherever it was answered", () => {
  const events = [
    skipAt(1, 'a/x'),
    rec(2, 'message', { node: 'a', msg: 'request', payload: { node: 'a/x', kind: 'premise' } }),
    rec(3, 'message', { node: 'a/x', msg: 'ground', payload: { paths: ['src/b.mjs'] } }),
    rec(4, 'recomposed', { node: 'a', asker: 'a/x', cause: { kind: 'ground', key: 'k', names: ['task:a/x'] } }),
    rec(5, 'message', { node: 'a', msg: 'request', payload: { node: 'a/x', kind: 'does_not_fit' } }),
    rec(6, 'recomposed', { node: 'a', asker: 'a/x', cause: { kind: 'failure', key: 'k', names: ['task:a/x'] } }),
  ]
  assert.deepEqual(skipsOf(events), [{ check: 'evidence_block', units: 1, finds: 3 }])
})

test('each check is its own row; a skip of a check no cut names is not read', () => {
  const events = [skipAt(1, 'a'), skipAt(2, 'b'), skipAt(3, 'f', 'scout_cut'), rec(4, 'skip', { node: 'q', check: 'gone' })]
  assert.deepEqual(skipsOf(events), [{ check: 'evidence_block', units: 2, finds: 0 }, { check: 'scout_cut', units: 1, finds: 0 }])
})

test('the cost block line names each check by what it was, its units and the finds on them', () => {
  assert.equal(cutLine([{ check: 'evidence_block', units: 3, finds: 1 }]),
    'Checks no longer bought: ' + CUTS.evidence_block.what + ' on 3 units, 1 later find on them.')
  assert.equal(cutLine([]), '')
})
