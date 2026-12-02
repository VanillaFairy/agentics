// test/boundaries-execution-moved-base.test.mjs — lib/boundaries/execution.mjs in process, against
// real git and a real ledger: an execution's preflight over a moved base marks each leaf whose files
// moved, with the range that moved them, once per move, and what counts as a move under a leaf.
//
// The fixtures the parts share are in test/harness/execution-world.mjs.
//
// Design: docs/DESIGN.md#landing-and-drift, docs/DESIGN.md#resume-and-checkpoints.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { preflight } from '../lib/boundaries/execution.mjs'
import { readLog } from '../lib/ledger.mjs'
import { branchOf, worktreeOf } from '../lib/store.mjs'
import { commitIn, git, leaf, root } from './harness/boundary-fixture.mjs'
import {
  E, ADD, world, ctxOf, commandsFile, envelopeOf, stateKind, head, NO_GAPS, started,
} from './harness/execution-world.mjs'

const SWAPPED = 'export const add = (a, b) => b + a\n'
const SWAPPED_ZERO = 'export const add = (a, b) => b + a + 0\n'

/** The base marks on disk, oldest first: `[node, files, range, base]`. */
const baseMarks = (r) => readLog(r, E, 'events').entries.filter((e) => e.kind === 'marked' && e.source === 'base')
  .map((m) => [m.node, m.files, m.ranges[0], m.base])

test('a base that moved under a leaf marks it with the files and the range that moved them, and no checkpoint', async (t) => {
  const { r, cf, base } = await started(t)
  const now = commitIn(r, { [ADD]: SWAPPED }, 'Swap the operands')
  const out = await preflight(ctxOf(r), { commands_file: cf })
  assert.equal(out.checkpoint, null)
  assert.deepEqual(out.marked.base, ['a'], 'b files did not move')
  assert.deepEqual(baseMarks(r), [['a', [ADD], [base, now], now]])
  assert.equal(stateKind(r, 'checkpoint').length, 0)
})

test('a moved base under a checkpoint marks nothing', async (t) => {
  const { r, cf } = await started(t)
  commitIn(r, { [ADD]: SWAPPED }, 'Swap the operands')
  const out = await preflight(ctxOf(r), { plan_only: true, commands_file: cf })
  assert.equal(out.checkpoint.reason, 'parked')
  assert.deepEqual(baseMarks(r), [])
})

test('a leaf marked at one base head is marked again only for what moved after it', async (t) => {
  const { r, cf } = await started(t)
  const n1 = commitIn(r, { [ADD]: SWAPPED }, 'Swap the operands')
  assert.deepEqual((await preflight(ctxOf(r), { commands_file: cf })).marked.base, ['a'])
  assert.deepEqual((await preflight(ctxOf(r), { commands_file: cf })).marked.base, [], 'the same head marks nothing twice')

  const n2 = commitIn(r, { 'README.md': 'hello again\n' }, 'Greet again')
  assert.deepEqual((await preflight(ctxOf(r), { commands_file: cf })).marked.base, ['b'], "a new head that leaves a's files alone does not mark a")

  const n3 = commitIn(r, { [ADD]: SWAPPED_ZERO }, 'Add nothing')
  assert.deepEqual((await preflight(ctxOf(r), { commands_file: cf })).marked.base, ['a'])
  assert.deepEqual(baseMarks(r).at(-1), ['a', [ADD], [n1, n3], n3], 'from the head a was last marked at')
  assert.deepEqual(baseMarks(r).find((m) => m[0] === 'b')[2][1], n2)
})

test("a base head the execution's own branch already merged is not a move under its leaves", async (t) => {
  const r = world(t, NO_GAPS)
  const cf = commandsFile(t)
  git(r, 'worktree', 'add', '-q', '-b', branchOf(E, '.'), worktreeOf(r, E, '.'), 'HEAD')
  assert.equal((await preflight(ctxOf(r), { commands_file: cf })).ok, true)

  const n1 = commitIn(r, { [ADD]: SWAPPED }, 'Swap the operands')
  git(worktreeOf(r, E, '.'), 'merge', '-q', n1)
  assert.deepEqual((await preflight(ctxOf(r), { commands_file: cf })).marked.base, [], 'the head the branch holds is the ground its leaves are cut from')

  const n2 = commitIn(r, { [ADD]: SWAPPED_ZERO }, 'Add nothing')
  assert.deepEqual((await preflight(ctxOf(r), { commands_file: cf })).marked.base, ['a'])
  assert.deepEqual(baseMarks(r), [['a', [ADD], [n1, n2], n2]], 'only what the branch does not hold yet')
})

test('a stopped leaf is marked like any other, its read waiting for its open; a merged one is not', async (t) => {
  const nodes = [root(), ...['p', 'x', 'm', 'd'].map((id) => leaf(id, { expects: ['src/' + id + '.mjs'] }))]
  const { r, cf } = await started(t, nodes)
  const xc = ctxOf(r)
  xc.log.append('parked', { node: 'p', return: 'needs_decision', question: '' })
  xc.log.append('escalated', { node: 'x', reason: 'blocked', detail: '' })
  xc.log.append('merged', { node: 'm' })
  commitIn(r, Object.fromEntries(['p', 'x', 'm', 'd'].map((id) => ['src/' + id + '.mjs', 'export const v = 1\n'])), 'Touch every file')
  assert.deepEqual([...(await preflight(ctxOf(r), { commands_file: cf })).marked.base].sort(), ['d', 'p', 'x'])
})

test('a moved file a leaf only reads marks it', async (t) => {
  const { r, cf, base } = await started(t, [root(), leaf('a', { expects: ['src/a.mjs'], reads: [ADD] })])
  const now = commitIn(r, { [ADD]: SWAPPED }, 'Swap the operands')
  assert.deepEqual((await preflight(ctxOf(r), { commands_file: cf })).marked.base, ['a'])
  assert.deepEqual(baseMarks(r), [['a', [ADD], [base, now], now]])
})

test("only the leaves of the execution's folder are marked for a moved base", async (t) => {
  const r = world(t, [root(), { id: 'c', kind: 'composite', title: 'c', decisions: ['D1'] }, leaf('c/a', { expects: [ADD] }), leaf('d', { expects: ['README.md'] })])
  const cf = commandsFile(t)
  assert.equal((await preflight(ctxOf(r), { folder: 'c', commands_file: cf })).ok, true)
  commitIn(r, { [ADD]: SWAPPED, 'README.md': 'hello again\n' }, 'Touch both')
  assert.deepEqual((await preflight(ctxOf(r), { folder: 'c', commands_file: cf })).marked.base, ['c/a'], 'd is outside the folder this execution runs')
})

test('a mark at a head outside the span from the held base to now anchors nothing', async (t) => {
  const { r, cf, base } = await started(t)
  const initial = git(r, 'rev-list', '--max-parents=0', 'HEAD')
  const side = join(mkdtempSync(join(tmpdir(), 'agentics-side-')), 'wt')
  t.after(() => rmSync(join(side, '..'), { recursive: true, force: true }))
  git(r, 'worktree', 'add', '-q', '-b', 'side', side, initial)
  const aside = commitIn(side, { [ADD]: 'export const add = () => 42\n' }, 'Diverge')
  const now = commitIn(r, { [ADD]: SWAPPED }, 'Swap the operands')
  const xc = ctxOf(r)
  xc.log.append('marked', { node: 'a', source: 'base', files: [ADD], ranges: [[initial, aside]], base: aside })
  assert.deepEqual((await preflight(xc, { commands_file: cf })).marked.base, ['a'])
  assert.deepEqual(baseMarks(r).at(-1), ['a', [ADD], [base, now], now], 'the held base is the anchor')
})

test("the nearest integration branch of the folder decides what its leaves were cut from, not an ancestor's", async (t) => {
  const r = world(t, [root(), { id: 'c', kind: 'composite', title: 'c', decisions: ['D1'] }, leaf('c/a', { expects: [ADD] })])
  const cf = commandsFile(t)
  const base = head(r)
  for (const id of ['.', 'c']) git(r, 'worktree', 'add', '-q', '-b', branchOf(E, id), worktreeOf(r, E, id), 'HEAD')
  assert.equal((await preflight(ctxOf(r), { folder: 'c', commands_file: cf })).ok, true)

  const now = commitIn(r, { [ADD]: SWAPPED }, 'Swap the operands')
  git(worktreeOf(r, E, '.'), 'merge', '-q', now)
  assert.deepEqual((await preflight(ctxOf(r), { folder: 'c', commands_file: cf })).marked.base, ['c/a'],
    "the root's branch holds the head, but c's branch, which its leaves are cut from, does not")
  assert.deepEqual(baseMarks(r), [['c/a', [ADD], [base, now], now]])
})

test('an integration branch that does not hold the envelope base is no ground for what moved', async (t) => {
  const r = world(t, NO_GAPS)
  const cf = commandsFile(t)
  const initial = git(r, 'rev-list', '--max-parents=0', 'HEAD')
  git(r, 'worktree', 'add', '-q', '-b', branchOf(E, '.'), worktreeOf(r, E, '.'), initial)
  const base = commitIn(r, { [ADD]: SWAPPED }, 'Settle the operands before the execution starts')
  assert.equal((await preflight(ctxOf(r), { commands_file: cf })).ok, true)
  assert.equal(envelopeOf(r).base_sha, base)

  const now = commitIn(r, { 'README.md': 'hello again\n' }, 'Greet again')
  assert.deepEqual((await preflight(ctxOf(r), { commands_file: cf })).marked.base, ['b'], "a's file changed before the base, not since it")
  assert.deepEqual(baseMarks(r), [['b', ['README.md'], [base, now], now]])
})
