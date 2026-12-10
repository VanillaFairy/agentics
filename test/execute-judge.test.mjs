// test/execute-judge.test.mjs — where two folders' work meets at a merge, over real git and the
// scripted runner: code takes "resolve" with no ruler, records the shared paths on both leaves, and
// sends a conflict back as a rebase round.
//
// What is pinned here:
//
//   contention   a leaf about to merge that changed a file a leaf of another folder changed and has
//                not merged merges, with no ruler, and both leaves carry the overlap line
//   conflict     a leaf whose merge conflicted is sent a rebase round, with no ruler, whose open
//                leaves the merge in progress for the producer, and whose close measures nothing
//                until the producer concluded it
//
// Design: docs/DESIGN.md#the-judge.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { leafClose } from '../lib/boundaries/leaf-close.mjs'
import { leafOpen } from '../lib/boundaries/leaf-open.mjs'
import { ensureIntegration, ensureLeaf } from '../lib/integration.mjs'
import { mergeUnit } from '../lib/programs/execute/integrate.mjs'
import { runLeaf } from '../lib/programs/execute/leaf.mjs'
import { dispatchKey } from '../lib/store.mjs'
import { readTree } from '../lib/tree.mjs'
import { executionRig } from './harness/program-rig.mjs'

delete process.env.NODE_TEST_CONTEXT

const SLOW = { timeout: 180_000 }

const FILLER = ['## Open questions', '', '## Evidence', '', 'None yet.', '']
const specOf = (title, decisions, plan) => [
  '# ' + title, '', '## Intent', '', title + '.', '',
  '## Decisions', '', '| id | decision | why |', '|---|---|---|',
  ...decisions.map(([id, text]) => `| ${id} | ${text} | rule R1: Callers need it. |`), '',
  '## Design', '', 'As the plan says.', '', '## Plan', '', ...plan, '', ...FILLER,
].join('\n')
const task = (name, realises, expects) => [
  `- **${name}** — task · lines: 200 · realises: ${realises} · rigor: trivial · expects: ${expects.join(', ')}`,
  `  Do ${name}`, `  - [ ] ${name} works — check: \`node --test test/add.test.mjs\``,
].join('\n')
const subEffort = (name, realises) => `- **${name}** — sub-effort · realises: ${realises}\n  Folder ${name}`

/** A root with folders x (leaves a and c) and y (leaf b); b expects the shared file. */
const SPEC = {
  '.': specOf('Root', [['D1', 'x is there.'], ['D2', 'y is there.']], [subEffort('x', 'D1'), subEffort('y', 'D2')]),
  x: specOf('Folder x', [['x.D1', 'x holds.']], [task('a', 'D1, x.D1', ['src/a.mjs']), task('c', 'D1, x.D1', ['src/c.mjs'])]),
  y: specOf('Folder y', [['y.D1', 'y holds.']], [task('b', 'D2, y.D1', ['src/b.mjs', 'src/shared.mjs'])]),
}

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim()
const kinds = (rig, kind) => readTree(rig.repo, rig.effort).events.filter((e) => e.kind === kind)
const statusOf = (rig, id) => readTree(rig.repo, rig.effort).status.get(id).status

function commitIn(worktree, files, subject) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(worktree, path)), { recursive: true })
    writeFileSync(join(worktree, path), text)
  }
  git(worktree, 'add', '-A')
  git(worktree, 'commit', '-q', '-m', subject)
  return git(worktree, 'rev-parse', 'HEAD')
}

/** Stand in for leaf-open and a returned round 1: the leaf's branch cut from its folder's head, its change committed. */
function readyLeaf(rig, id, files) {
  const folder = id.split('/')[0]
  assert.equal(ensureIntegration(rig.repo, rig.effort, folder, rig.envelope).ok, true)
  const from = rig.git('rev-parse', 'refs/heads/' + rig.branchOf(folder))
  const made = ensureLeaf(rig.repo, rig.effort, id, { from, parentBranch: rig.branchOf(folder) })
  assert.equal(made.ok, true, made.error)
  const dispatch = dispatchKey({ node: id, role: 'implementer', thread: 'producer:' + id, round: 1 })
  rig.log.append('dispatched', { node: id, dispatch, round: 1, thread: 'producer:' + id, role: 'implementer' })
  rig.log.append('returned', { dispatch, session: 's', status: 'returned', cause: '', usage: null, cost_total: null, cost_usd: null, denials: [] })
  return { id, worktree: made.worktree, base: made.base, head_sha: commitIn(made.worktree, files, 'Change ' + id) }
}

const approve = (rig, leaf) => rig.log.append('approved', { node: leaf.id, head_sha: leaf.head_sha, review_rounds: 0, at_integration: true })
const merge = (rig, folder, ...leaves) => mergeUnit(rig.ctx, rig.xc, { target: folder, children: leaves.map((l) => ({ id: l.id, head_sha: l.head_sha })) })

/** b in folder y changed the shared file first; a in folder x changed it too and is approved. */
function contended(t) {
  const rig = executionRig(t, { spec: SPEC })
  const b = readyLeaf(rig, 'y/b', { 'src/shared.mjs': 'export const shared = "b"\n' })
  const a = readyLeaf(rig, 'x/a', { 'src/shared.mjs': 'export const shared = "a"\n', 'src/a.mjs': 'export const a = 1\n' })
  approve(rig, a)
  return { rig, a, b }
}

// ================================================================== contention

test('contention: the leaf merges with no ruler, and both leaves carry the paths they share, merged without a ruling', SLOW, async (t) => {
  const { rig, a, b } = contended(t)
  const out = await merge(rig, 'x', a)

  assert.deepEqual(out.merged.map((m) => m.id), ['x/a'])
  assert.equal(rig.calls.length, 0, 'no ruler')
  assert.deepEqual(out.shared, [{ id: 'x/a', with: ['y/b'] }])
  assert.deepEqual(kinds(rig, 'overlap').map((e) => [e.node, e.with, e.paths, e.head_sha]),
    [['x/a', 'y/b', ['src/shared.mjs'], a.head_sha], ['y/b', 'x/a', ['src/shared.mjs'], a.head_sha]])
  assert.deepEqual(kinds(rig, 'escalated'), [])
  assert.ok(b.head_sha)
})

// ================================================================== conflict and the rebase round

test('a conflict sends a rebase round with no ruler: the open leaves the merge in progress, and a round that returns it unconcluded stops', SLOW, async (t) => {
  const rig = executionRig(t, { spec: SPEC })
  const c = readyLeaf(rig, 'x/c', { 'src/c.mjs': 'export const c = 1\n', 'src/both.mjs': 'export const both = "c"\n' })
  const a = readyLeaf(rig, 'x/a', { 'src/a.mjs': 'export const a = 1\n', 'src/both.mjs': 'export const both = "a"\n' })
  approve(rig, c)
  assert.deepEqual((await merge(rig, 'x', c)).merged.map((m) => m.id), ['x/c'])
  approve(rig, a)
  const out = await merge(rig, 'x', a)

  assert.deepEqual(out.merged, [])
  assert.deepEqual(out.rebase, [{ id: 'x/a' }])
  assert.equal(rig.calls.length, 0, 'no ruler')
  assert.deepEqual(kinds(rig, 'escalated'), [], 'the user is not asked')
  const [rebase] = kinds(rig, 'message').filter((m) => m.msg === 'rebase')
  assert.deepEqual([rebase.node, rebase.thread, rebase.round, rebase.payload.paths], ['x/a', 'producer:x/a', 2, ['src/both.mjs']])

  const opened = await leafOpen(rig.xc, { node: 'x/a' })
  assert.equal(opened.status, 'opened')
  assert.equal(opened.round, 2)
  assert.ok(readFileSync(join(a.worktree, 'src/both.mjs'), 'utf8').includes('<<<<<<<'), 'the conflict is left in the worktree')
  assert.ok(opened.permissions.allowed.includes('Edit(/src/both.mjs)'), 'the round may write the path it resolves')
  const again = await leafOpen(rig.xc, { node: 'x/a' })
  assert.equal(again.status, 'opened', 'an open run again takes the merge in progress as its own')

  const close = () => leafClose(rig.xc, { node: 'x/a', role: 'implementer', round: 2, thread: 'producer:x/a', dispatch: '', head_before: opened.head_sha, base_sha: opened.base_sha })
  const waiting = await close()
  assert.deepEqual([waiting.decision.next, waiting.decision.reason], ['stop', 'merge_conflict'], 'it returned the head it was sent the rebase at')
  assert.ok(waiting.decision.failures[0].claim.includes('src/both.mjs'))
  assert.ok(kinds(rig, 'escalated').some((e) => e.node === 'x/a' && e.reason === 'merge_conflict'))

  writeFileSync(join(a.worktree, 'src/both.mjs'), 'export const both = "a and c"\n')
  git(a.worktree, 'add', 'src/both.mjs')
  git(a.worktree, 'commit', '-q', '--no-edit')
  const done = await close()
  assert.equal(done.decision.next, 'approve', JSON.stringify(done.decision))
})

test('a rebase round reopened before it returned keeps a conflicting refresh for its producer, even after it aborted the merge', SLOW, async (t) => {
  const rig = executionRig(t, { spec: SPEC })
  const c = readyLeaf(rig, 'x/c', { 'src/c.mjs': 'export const c = 1\n', 'src/both.mjs': 'export const both = "c"\n' })
  const a = readyLeaf(rig, 'x/a', { 'src/a.mjs': 'export const a = 1\n', 'src/both.mjs': 'export const both = "a"\n' })
  approve(rig, c)
  await merge(rig, 'x', c)
  approve(rig, a)
  await merge(rig, 'x', a)
  const opened = await leafOpen(rig.xc, { node: 'x/a' })
  assert.equal(opened.round, 2)
  rig.log.append('dispatched', { node: 'x/a', dispatch: dispatchKey({ node: 'x/a', role: 'implementer', thread: 'producer:x/a', round: 2 }), round: 2, thread: 'producer:x/a', role: 'implementer' })
  git(a.worktree, 'merge', '--abort')

  const again = await leafOpen(rig.xc, { node: 'x/a' })
  assert.deepEqual([again.status, again.round], ['opened', 2], JSON.stringify(again.stops || []))
  assert.ok(readFileSync(join(a.worktree, 'src/both.mjs'), 'utf8').includes('<<<<<<<'), 'the reopened round is handed the conflict again')
})

test('a round after the rebase round returned is an ordinary round: it is granted no path to resolve', SLOW, async (t) => {
  const rig = executionRig(t, { spec: SPEC })
  const c = readyLeaf(rig, 'x/c', { 'src/c.mjs': 'export const c = 1\n', 'src/both.mjs': 'export const both = "c"\n' })
  const a = readyLeaf(rig, 'x/a', { 'src/a.mjs': 'export const a = 1\n', 'src/both.mjs': 'export const both = "a"\n' })
  approve(rig, c)
  await merge(rig, 'x', c)
  approve(rig, a)
  await merge(rig, 'x', a)
  const opened = await leafOpen(rig.xc, { node: 'x/a' })
  assert.ok(opened.permissions.allowed.includes('Edit(/src/both.mjs)'), 'the rebase round may write the path it resolves')
  const dispatch = dispatchKey({ node: 'x/a', role: 'implementer', thread: 'producer:x/a', round: 2 })
  rig.log.append('dispatched', { node: 'x/a', dispatch, round: 2, thread: 'producer:x/a', role: 'implementer' })
  writeFileSync(join(a.worktree, 'src/both.mjs'), 'export const both = "a and c"\n')
  git(a.worktree, 'add', 'src/both.mjs')
  git(a.worktree, 'commit', '-q', '--no-edit')
  rig.log.append('returned', { dispatch, session: 's', status: 'returned', cause: '', usage: null, cost_total: null, cost_usd: null, denials: [] })

  const next = await leafOpen(rig.xc, { node: 'x/a' })
  assert.deepEqual([next.status, next.round], ['opened', 3])
  assert.ok(!next.permissions.allowed.includes('Edit(/src/both.mjs)'), JSON.stringify(next.permissions.allowed))
})

test("a leaf sent a rebase opens the rebase round, never resuming what its last round left", SLOW, async (t) => {
  const rig = executionRig(t, { spec: SPEC })
  const c = readyLeaf(rig, 'x/c', { 'src/c.mjs': 'export const c = 1\n', 'src/both.mjs': 'export const both = "c"\n' })
  const a = readyLeaf(rig, 'x/a', { 'src/a.mjs': 'export const a = 1\n', 'src/both.mjs': 'export const both = "a"\n' })
  approve(rig, c)
  await merge(rig, 'x', c)
  approve(rig, a)
  rig.script({ 'implementer|x/a|producer:x/a': [{ output: { status: 'blocked', text: 'stopping here' } }] })
  await merge(rig, 'x', a)
  const out = await runLeaf(rig.ctx, rig.xc, { id: 'x/a' })
  const rounds = kinds(rig, 'dispatched').filter((e) => e.node === 'x/a').map((e) => [e.round, e.role])
  assert.deepEqual(rounds.at(-1), [2, 'implementer'], 'round 1 returned unclosed is not closed again; the rebase opens round 2')
  assert.equal(out.outcome, 'stopped')
})
