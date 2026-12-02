// test/adopted-drift.test.mjs — work adopted on the user's word, against real git: preflight marks
// each consumer the adopted commits reached, once per record, and marks nothing at a checkpoint.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'

import { preflight } from '../lib/boundaries/execution.mjs'
import { append, readLog } from '../lib/ledger.mjs'
import { commitIn, git, leaf, root } from './harness/boundary-fixture.mjs'
import { E, commandsFile, ctxOf, world } from './harness/execution-world.mjs'

const NODES = [
  root(),
  leaf('p', { expects: ['src/p.mjs'], provides: [{ name: 'api', paths: ['src/api.mjs'] }] }),
  leaf('a', { expects: ['src/api.mjs'], deps: ['p'] }),
  leaf('b', { expects: ['src/b.mjs'], deps: ['p'], consumes: [{ name: 'api', paths: ['src/api.mjs'] }] }),
]

let sides = 0
/** A commit touching `files`, on a side branch so the base does not move: its sha and branch. */
function sideCommit(r, files) {
  const name = 'side' + ++sides
  const path = join(r, '.claude', 'worktrees', name)
  git(r, 'worktree', 'add', '-q', '-b', name, path, 'HEAD')
  return { sha: commitIn(path, files, 'by hand'), name }
}

const MERGED = ({ sha, name }) => ({ kind: 'merged', node: 'a', execution: '', into: name, merged_sha: sha, head_sha: sha, by: 'user', commits: [sha] })
const OUTSIDE = ({ sha }) => ({ kind: 'outside', node: '.', execution: '', commits: [sha], by: 'user' })
const OWN_MERGE = (c) => { const { by, ...own } = MERGED(c); return own }
const API = { 'src/api.mjs': 'export const api = 2\n' }

/** A commit touching `files`, recorded as `shape`: the record's seq and its commit. */
function adopt(r, files, shape = MERGED) {
  const c = sideCommit(r, files)
  return { seq: append(r, E, 'events', shape(c)).seqs[0], sha: c.sha }
}

/** A world whose first preflight ran, with a record of `shape` over a commit touching `files`. */
async function adoptedWorld(t, files = API, shape = MERGED) {
  const r = world(t, NODES)
  const cf = commandsFile(t)
  assert.equal((await preflight(ctxOf(r), { commands_file: cf })).checkpoint, null)
  return { r, cf, ...adopt(r, files, shape) }
}
const marks = (r) => readLog(r, E, 'events').entries.filter((e) => e.kind === 'marked')

test('preflight marks each consumer adopted work reached, with its record and the range of its commit', async (t) => {
  const { r, cf, seq, sha } = await adoptedWorld(t)
  const out = await preflight(ctxOf(r), { commands_file: cf })
  assert.equal(out.checkpoint, null)
  assert.deepEqual(out.marked.adopted, ['b'])
  assert.deepEqual(marks(r).map((m) => [m.node, m.source, m.contract, m.adopted_seq, m.files, m.ranges]),
    [['b', 'adopted', 'api', seq, ['src/api.mjs'], [[sha + '^', sha]]]])
})

test("a record marked once is not marked again at the next launch; a new one is, alone", async (t) => {
  const { r, cf, seq } = await adoptedWorld(t)
  await preflight(ctxOf(r), { commands_file: cf })
  assert.deepEqual((await preflight(ctxOf(r), { commands_file: cf })).marked.adopted, [])
  const second = adopt(r, { 'src/api.mjs': 'export const api = 3\n' }, OUTSIDE)
  await preflight(ctxOf(r), { commands_file: cf })
  assert.deepEqual(marks(r).map((m) => m.adopted_seq), [seq, second.seq])
})

test("agentics' own merge, a consumer already merged and work that touches nothing consumed mark nobody", async (t) => {
  const own = await adoptedWorld(t, API, OWN_MERGE)
  assert.deepEqual((await preflight(ctxOf(own.r), { commands_file: own.cf })).marked.adopted, [])
  const docs = await adoptedWorld(t, { 'docs/notes.md': 'n\n' })
  assert.deepEqual((await preflight(ctxOf(docs.r), { commands_file: docs.cf })).marked.adopted, [])
  const done = await adoptedWorld(t)
  append(done.r, E, 'events', { kind: 'merged', node: 'b', execution: '', into: 'agentics/e1', head_sha: 'h' })
  assert.deepEqual((await preflight(ctxOf(done.r), { commands_file: done.cf })).marked.adopted, [])
})

test('adopted work is not examined at a checkpoint', async (t) => {
  const { r, cf } = await adoptedWorld(t)
  const out = await preflight(ctxOf(r), { commands_file: cf, plan_only: true })
  assert.equal(out.checkpoint.reason, 'parked')
  assert.deepEqual(out.marked.adopted, [])
  assert.deepEqual(marks(r), [])
})
