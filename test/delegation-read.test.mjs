// test/delegation-read.test.mjs — a spec whose plan hands a sub-effort to the planner is put to
// the user only once a complete review of its text, every ambiguity settled, is on record; a folder
// first approved before that rule, and a plan the planner writes nothing of, owe none.
//
// Design: docs/DESIGN.md#specs-approval-and-compile.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { approveAct, askState, recordDisposition, recordReviewed } from '../lib/approval.mjs'
import { append } from '../lib/ledger.mjs'
import { specPath } from '../lib/store.mjs'

const E = 'e1'
const DRAFT = readFileSync(fileURLToPath(new URL('./fixtures/spec/root.md', import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
const ROOT = DRAFT.replace(DRAFT.split('\n').find((l) => l.startsWith('- **blocking:**')) + '\n', '')
const neverAsk = () => { throw new Error('nobody is asked about a spec that owes a review') }

function effort(t, text) {
  const repo = mkdtempSync(join(tmpdir(), 'agentics-delegation-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  mkdirSync(dirname(specPath(repo, E, '.')), { recursive: true })
  writeFileSync(specPath(repo, E, '.'), text)
  return repo
}

test('a plan that hands a sub-effort to the planner gets no token, and its approval is refused, until a review of its text settled every ambiguity', async (t) => {
  const repo = effort(t, ROOT)
  const owed = askState(repo, E, '.')
  assert.equal(owed.token, '')
  assert.ok(owed.problems.some((p) => p.problem.includes('planner-part')), JSON.stringify(owed.problems))
  const refused = await approveAct(repo, E, '.', { env: {}, stdinIsTTY: true, ask: neverAsk })
  assert.equal(refused.error && refused.error.kind, 'review_owed', JSON.stringify(refused))

  assert.equal(recordReviewed(repo, E, '.', { complete: true, ambiguities: ['Ichoice1'] }).ok, true)
  assert.equal(askState(repo, E, '.').token, '', 'an ambiguity it returned is still open')
  assert.equal(recordDisposition(repo, E, '.', { finding: 'Ichoice1', outcome: 'discarded', by: 'user' }).ok, true)
  assert.deepEqual(askState(repo, E, '.').problems, [])
})

test('a folder first approved before the rule, and a plan that hands the planner nothing, owe no review', (t) => {
  const before = effort(t, ROOT)
  append(before, E, 'ledger', { kind: 'approved', folder: '.', hash: 'h', decisions: [], by: 'user', rules: ['goal_forms', 'decision_sources'] })
  assert.deepEqual(askState(before, E, '.').problems, [])
  const own = effort(t, ROOT.replace('author: planner', 'author: you'))
  assert.deepEqual(askState(own, E, '.').problems, [])
})
