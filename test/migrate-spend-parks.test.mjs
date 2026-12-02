// test/migrate-spend-parks.test.mjs — tools/migrate-spend-parks.mjs: a `design_spend` park still
// standing is released by an item_closed that clears nothing; other stops are left; a second run
// finds nothing.
//
// Design: docs/DESIGN.md#items.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { append } from '../lib/ledger.mjs'
import { releasedAt } from '../lib/keys.mjs'
import { readTree } from '../lib/tree.mjs'
import { migrate } from '../tools/migrate-spend-parks.mjs'
import { seedTree } from './harness/seed-tree.mjs'

const E = 'e1'

test('a standing design_spend park is released without clearing its folder, once, and nothing else is touched', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'agentics-spend-parks-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  seedTree(repo, E, [
    { id: '.', kind: 'composite', title: 'root', defines: [{ id: 'D1', text: 'do it' }] },
    { id: 'p', kind: 'design', title: 'p', author: 'planner', decisions: ['D1'] },
    { id: 'q', kind: 'design', title: 'q', author: 'planner', decisions: ['D1'] },
  ])
  append(repo, E, 'events', [
    { kind: 'parked', node: 'p', execution: '', return: 'design_spend', question: 'spent past' },
    { kind: 'parked', node: 'q', execution: '', return: 'needs_decision', question: 'which?' },
  ])
  const before = readTree(repo, E)
  assert.deepEqual(migrate(repo).efforts[0].released.map((r) => r.node), ['p'], 'a dry run names it')
  assert.equal(readTree(repo, E).status.get('p').status, 'parked', 'and writes nothing')

  assert.equal(migrate(repo, { write: true }).ok, true)
  const after = readTree(repo, E)
  assert.notEqual(after.status.get('p').status, 'parked')
  assert.equal(after.status.get('q').status, 'parked', 'another park stands')
  assert.equal(releasedAt(after.nodes, after.events, 'p'), releasedAt(before.nodes, before.events, 'p'), 'nothing was released by a replan')
  assert.deepEqual(migrate(repo).efforts, [], 'a second run finds nothing')
})
