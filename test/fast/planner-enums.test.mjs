// test/fast/planner-enums.test.mjs — pins the planner role's text against the enumerations the spec
// check enforces on a plan entry, so a planner's first spec can pass it.
//
// Design: docs/DESIGN.md#data-contracts (Node record and events, restated in roles/planner.md).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { ENTRY_KINDS } from '../../lib/spec.mjs'
import { RIGORS, ROLES, roleFitsRigor } from '../../lib/tree.mjs'

const TEXT = readFileSync(new URL('../../roles/planner.md', import.meta.url), 'utf8')
const ticked = (cell) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1])

/** The rigor table's rows, keyed by rigor, as their cells under the table's own header. */
function rigorTable() {
  const lines = TEXT.split('\n')
  const at = lines.findIndex((l) => /^\| rigor \|/.test(l))
  assert.ok(at >= 0, 'roles/planner.md has no rigor table')
  const cells = (l) => l.split('|').slice(1, -1).map((c) => c.trim())
  const header = cells(lines[at])
  const rows = new Map()
  for (const l of lines.slice(at + 2)) {
    if (!l.startsWith('|')) break
    const row = Object.fromEntries(cells(l).map((c, i) => [header[i], c]))
    rows.set(ticked(row.rigor)[0], row)
  }
  return rows
}

test('the rigor table has a row for every rigor the spec check accepts, and no other', () => {
  assert.deepEqual([...rigorTable().keys()].sort(), [...RIGORS].sort())
})

test('each rigor row names exactly the roles the spec check lets a leaf of that rigor take', () => {
  for (const [rigor, row] of rigorTable()) {
    assert.ok('role' in row, 'the rigor table has no role column')
    const fits = ROLES.filter((role) => roleFitsRigor({ rigor, role }) === null)
    assert.deepEqual(ticked(row.role), fits, rigor)
  }
})

test('the plan grammar names every entry kind the spec check accepts', () => {
  const sentence = /Kinds are (.*?)\. /.exec(TEXT.replace(/\n(?!\n)/g, ' '))
  assert.ok(sentence, 'roles/planner.md states no "Kinds are" sentence')
  for (const kind of ENTRY_KINDS) assert.ok(ticked(sentence[1]).includes(kind), kind)
})
