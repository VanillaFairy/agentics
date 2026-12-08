// test/fast/prober-unit-keys.test.mjs — a prober's ruling counts for the unit it was handed however
// it spells the key, and a key that spells none is kept, not dropped.
//
// Design: docs/DESIGN.md#probe.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { rulingsOf } from '../../lib/programs/probe.mjs'

const ruled = (unit, ruling = 'clean') => ({ unit, ruling, ids: [], why: 'why ' + unit })

test('a one-line part spelled ~N, or with spaces about @ and ~, rules the unit keyed ~N-N', () => {
  const held = ['ambiguity@plan~329-329', 'yagni@plan~329-329', 'invariants@design~127-135']
  const out = { units: [ruled('ambiguity@plan~329'), ruled('yagni @ plan ~ 329-329', 'findings'), ruled('invariants@design~127-135')] }
  const { rulings, unmatched } = rulingsOf(out, held)
  assert.deepEqual(rulings.map((r) => [r.unit, r.ruling]), [
    ['ambiguity@plan~329-329', 'clean'], ['yagni@plan~329-329', 'findings'], ['invariants@design~127-135', 'clean'],
  ])
  assert.deepEqual(unmatched, [])
})

test('a key that spells no unit it was handed rules nothing and is returned as unmatched', () => {
  const held = ['ambiguity@plan~643-643', 'yagni@plan~643-643']
  const { rulings, unmatched } = rulingsOf({ units: [ruled('ambiguity@plan~643-643'), ruled('all other axes @plan~643-643')] }, held)
  assert.deepEqual(rulings.map((r) => r.unit), ['ambiguity@plan~643-643'])
  assert.deepEqual(unmatched, ['all other axes @plan~643-643'])
})
