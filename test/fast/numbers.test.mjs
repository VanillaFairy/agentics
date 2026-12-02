// test/fast/numbers.test.mjs — the numbers table's reader refuses a name the table lacks.
//
// Design: docs/DESIGN.md#the-numbers-table.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { num } from '../../lib/numbers.mjs'

test('num throws on a name the table lacks', () => {
  assert.throws(() => num('no_such_number'), /no_such_number/)
})
