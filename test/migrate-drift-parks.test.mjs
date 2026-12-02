// test/migrate-drift-parks.test.mjs — tools/migrate-drift-parks.mjs: a `contract_drift` park still
// standing is released by an item_closed that clears nothing, with a mark that carries the ruler's
// question and the files its batch drifted, so the read takes it up when the node opens; other stops
// are left; a second run finds nothing.
//
// Design: docs/DESIGN.md#migrations.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { append, readLog } from '../lib/ledger.mjs'
import { marksOwed } from '../lib/reach.mjs'
import { executionDir, writeJson } from '../lib/store.mjs'
import { releasedAt } from '../lib/keys.mjs'
import { readTree } from '../lib/tree.mjs'
import { migrate } from '../tools/migrate-drift-parks.mjs'
import { leaf, root } from './harness/boundary-fixture.mjs'
import { seedTree } from './harness/seed-tree.mjs'

const E = 'e1'
const STAMP = '20260101-000000'

test('a standing contract_drift park is released with a mark the read takes up, once, and nothing else is touched', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'agentics-drift-parks-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  seedTree(repo, E, [
    root(),
    leaf('c', { expects: ['src/c.mjs'] }),
    leaf('q', { expects: ['src/q.mjs'] }),
  ])
  writeJson(join(executionDir(repo, E, STAMP), 'merges', 'root-abc.json'),
    { target: '.', pre: 'p0', head_sha: 'h1', drift: [{ node: 'c', contract: 'api', files: ['src/api.mjs'] }] })
  append(repo, E, 'state:' + STAMP, [{ kind: 'drift-ruled', node: 'c', contract: 'api', head_sha: 'h1', ruling: 'affected', why: 'w', said: 'r1' }])
  append(repo, E, 'events', [
    { kind: 'parked', node: 'c', execution: STAMP, return: 'contract_drift', question: 'Does c still read the api?', said: 'r1' },
    { kind: 'parked', node: 'q', execution: STAMP, return: 'needs_decision', question: 'which?' },
  ])
  const before = readTree(repo, E)
  const dry = migrate(repo)
  assert.deepEqual(dry.efforts[0].released.map((r) => [r.node, r.files]), [['c', ['src/api.mjs']]], 'a dry run names it')
  assert.equal(readTree(repo, E).status.get('c').status, 'parked', 'and writes nothing')

  assert.equal(migrate(repo, { write: true }).ok, true)
  const after = readTree(repo, E)
  assert.notEqual(after.status.get('c').status, 'parked')
  assert.equal(after.status.get('q').status, 'parked', 'another park stands')
  assert.equal(releasedAt(after.nodes, after.events, 'c'), releasedAt(before.nodes, before.events, 'c'), 'nothing was released by a replan')
  const owed = marksOwed(after, 'c').marks
  assert.deepEqual(owed.map((m) => [m.source, m.files, m.ranges, m.question]), [['migration', ['src/api.mjs'], [['p0', 'h1']], 'Does c still read the api?']])
  assert.deepEqual(migrate(repo, { write: true }).efforts, [], 'a second run finds nothing standing')
  assert.equal(readLog(repo, E, 'events').entries.filter((e) => e.kind === 'marked').length, 1)
})

test('a park whose batch record is gone is still released, its mark carrying the question alone', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'agentics-drift-parks-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  seedTree(repo, E, [
    root(),
    leaf('c', { expects: ['src/c.mjs'] }),
  ])
  append(repo, E, 'events', [{ kind: 'parked', node: 'c', execution: STAMP, return: 'contract_drift', question: 'no ruler could rule', said: '' }])
  assert.equal(migrate(repo, { write: true }).ok, true)
  const [m] = marksOwed(readTree(repo, E), 'c').marks
  assert.deepEqual([m.files, m.ranges, m.question], [[], [], 'no ruler could rule'])
})
