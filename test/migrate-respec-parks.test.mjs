// test/migrate-respec-parks.test.mjs — tools/migrate-respec-parks.mjs: a `needs_respec` park still
// standing under a root that states a form for every sentence is released, with a verify task's
// escalation beside it; under a root with no form it stays; a second run finds nothing; a store
// named by `--store` is never written.
//
// Design: docs/DESIGN.md#reactions.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { append } from '../lib/ledger.mjs'
import { releasedAt } from '../lib/keys.mjs'
import { specPath } from '../lib/store.mjs'
import { readTree } from '../lib/tree.mjs'
import { migrate } from '../tools/migrate-respec-parks.mjs'
import { seedTree } from './harness/seed-tree.mjs'

const root = (forms) => ['# T', '', '## Intent', '', 'Why.', '', ...(forms ? ['Success criteria:', '', '- it works — check: `npm test`', ''] : []),
  '## Decisions', '', '## Design', '', '## Plan', '', '## Open questions', '', '## Evidence', ''].join('\n')

function effort(repo, name, forms) {
  mkdirSync(dirname(specPath(repo, name, '.')), { recursive: true })
  writeFileSync(specPath(repo, name, '.'), root(forms))
  seedTree(repo, name, [
    { id: '.', kind: 'composite', title: 'root', defines: [{ id: 'D1', text: 'do it' }] },
    { id: 'a', kind: 'leaf', title: 'a', decisions: ['D1'], rigor: 'tdd', acceptance: [{ text: 'a', check: 'x', decisions: ['D1'] }] },
    { id: 'v', kind: 'leaf', title: 'v', decisions: ['D1'], rigor: 'verify', acceptance: [{ text: 'v', check: 'y', decisions: ['D1'] }] },
  ])
  append(repo, name, 'events', [
    { kind: 'parked', node: 'a', execution: '', return: 'needs_respec', question: 'a is two jobs' },
    { kind: 'escalated', node: 'v', execution: '', reason: 'verify_finding', detail: 'y failed' },
    { kind: 'parked', node: '.', execution: '', return: 'needs_respec', question: 'verify leaf v found: y failed' },
  ])
}

test('a standing needs_respec park under a formed root is released with the verify escalation beside it, once; under an unformed root it stays', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'agentics-respec-parks-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  effort(repo, 'formed', true)
  effort(repo, 'bare', false)
  const before = readTree(repo, 'formed')
  const dry = migrate(repo)
  assert.deepEqual(dry.efforts.map((e) => [e.effort, e.released.map((r) => r.node).sort(), e.kept.map((r) => r.node).sort()]),
    [['bare', [], ['.', 'a']], ['formed', ['.', 'a'], []]])
  assert.equal(readTree(repo, 'formed').status.get('a').status, 'parked', 'a dry run writes nothing')
  assert.equal(migrate(repo, { store: join(repo, '.agentics'), write: true }).ok, false, 'a store named is never written')

  assert.equal(migrate(repo, { write: true }).ok, true)
  const after = readTree(repo, 'formed')
  for (const id of ['a', 'v', '.']) assert.ok(!['parked', 'escalated'].includes(after.status.get(id).status), id)
  assert.equal(releasedAt(after.nodes, after.events, 'a'), releasedAt(before.nodes, before.events, 'a'), 'nothing was released by a replan')
  assert.equal(readTree(repo, 'bare').status.get('a').status, 'parked')
  assert.deepEqual(migrate(repo).efforts.map((e) => e.effort), ['bare'], 'a second run finds only what stays')
})
