// test/program-execute-integration.test.mjs — pins the execute program (lib/programs/execute.mjs)
// end to end: the merge of a leaf, a lost review, a checkout fault and drift, started through
// lib/run.mjs or called directly over the execution rig (real git, the real measurement, a scripted
// runner).
//
// What is pinned here:
//
//   integration   a leaf failing alone on the merged head gets its fix round, a resumed approval
//                 merges the head it approved, a lost review, a checkout fault and a rejecting
//                 unit hold their node; a consumer a merge marked is read when it opens, and one
//                 whose premise is gone under a folder the user wrote parks needs_respec
//
// Every claim is read from the records (`executionLog(...).entries()`, `readTree(...).status`), the
// result and the calls the runner received. Expected values are computed: heads with `git
// rev-parse`, sessions with `sessionOf`, stamps with `stampNow`. Where the contract leaves a value open (a note's wording beyond its named start, a
// park's question beyond what the ruler gave) nothing here pins it. The execution rig and the specs
// the parts share are in test/harness/execute-program-world.mjs.
//
// Design: docs/DESIGN.md#execution, docs/DESIGN.md#landing-and-drift, docs/DESIGN.md#coverage-block.

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { ensureLeaf } from '../lib/integration.mjs'
import {
  T, E, leafEntry, specText, done, failed, reader, reading, claim, rootReview, IMPL, git, work, until, world,
  kinds, stateOf, statusOf, callsOf, startsOf, dispatchedOf, producerKey, rootHead, isAncestor,
  assertComplete,
} from './harness/execute-program-world.mjs'

// leaf-close, merge-batch and the suite gate measure through `node --test` grandchildren, which
// refuse to run under the test runner's marker; the rig does not clear it.
delete process.env.NODE_TEST_CONTEXT

/**
 * The drift world: `p` provides `api (src/api/)` and merged before the run, `q` writes under src/api/
 * without providing it, `s` is a sibling, `c` (after p and q) consumes `api`.
 */
function driftWorld(t, over = {}) {
  const w = world(t, {
    spec: specText([
      leafEntry('p', { provides: 'api (src/api/)', words: ['api', 'p'] }),
      leafEntry('q', { words: ['api', 'q'] }),
      leafEntry('s'),
      leafEntry('c', { after: 'p, q', consumes: 'api' }),
    ]),
    ...over,
  })
  const wt = w.rig.worktreeOf('.')
  const sha = work(wt, { 'src/api/p.txt': 'ok\n' }, 'Add p')
  w.rig.log.append('merged', { node: 'p', into: w.rig.branchOf('.'), merged_sha: sha, head_sha: sha })
  w.jobs['implementer|q#1'] = { 'src/api/q.txt': 'ok\n' }
  return w
}

const ADD_OK = 'export const add = (a, b) => a + b\n'
const ADD_BAD = 'export const add = (a, b) => a - b\n'

// ================================================================== the tests

describe('the execute program', { concurrency: 4 }, () => {

  // ------------------------------------------------------------------ integration

  test('a leaf failing alone on the merged head gets its fix round, its failures delivered, and merges', T, async (t) => {
    const w = world(t, { spec: specText([leafEntry('a', { expects: ['src/a.txt', 'src/add.mjs'] })]) })
    const { rig } = w
    w.jobs['implementer|a#1'] = { 'src/a.txt': 'ok\n', 'src/add.mjs': ADD_BAD }
    w.jobs['implementer|a#2'] = { 'src/add.mjs': ADD_OK }
    w.script({ [IMPL('a')]: [done(), done()] }, rootReview(1, claim('D1 holds')))
    const res = await w.run()

    assert.deepEqual(dispatchedOf(rig, 'a').map((e) => e.round), [1, 2], 'rounds 1 and 2')
    const sent = kinds(rig, 'message', 'a').filter((e) => e.msg === 'failures')
    assert.equal(sent.length, 1, 'one failures message')
    assert.equal(sent[0].payload.source, 'integration')
    const [one, two] = startsOf(w, 'implementer', 'a')
    assert.equal(two.round, 2)
    assert.equal(two.resume, true)
    assert.equal(two.thread.session, one.thread.session, 'round 2 resumes the session')
    assert.deepEqual(two.carries, [sent[0].seq], 'and carries exactly that message')
    assert.equal(kinds(rig, 'merged', 'a').length, 1, 'one merged')
    assert.deepEqual(res.implemented.map((i) => [i.id, i.rounds]), [['a', 2]])
    assertComplete(res)
  })

  test('a resumed approval merges the head it approved, not the branch as it stands', T, async (t) => {
    const w = world(t, { leaves: ['a'] })
    const { rig } = w
    const open = ensureLeaf(rig.repo, E, 'a', { from: rootHead(rig), parentBranch: rig.branchOf('.') })
    assert.equal(open.ok, true, open.error)
    rig.log.append('dispatched', { node: 'a', dispatch: producerKey('a'), round: 1, thread: 'producer:a', role: 'implementer' })
    const approvedSha = work(open.worktree, { 'src/a.txt': 'ok\n' }, 'Make a')
    rig.log.append('approved', { node: 'a', head_sha: approvedSha, review_rounds: 0, at_integration: true })
    const laterSha = work(open.worktree, { 'src/a.txt': 'later\n' }, 'A change after the approval')
    w.script(rootReview(1, claim('D1 holds')))
    const res = await w.run()

    assert.equal(callsOf(w, 'implementer').length, 0, 'no producer call')
    assert.equal(isAncestor(rig, approvedSha, rig.branchOf('.')), true, 'the root holds the approved head')
    assert.equal(isAncestor(rig, laterSha, rig.branchOf('.')), false, 'and not the later one')
    assertComplete(res)
  })

  test('a lost integration review is taken up once more by the run, then a failed channel not launched again', T, async (t) => {
    const w = world(t, { leaves: ['a'] })
    w.script({ [IMPL('a')]: [done()], 'reviewer|.|integration:.:1': [failed('host_error'), failed('host_error')] })
    const res = await w.run()

    assert.equal(callsOf(w, 'reviewer').length, 2, 'the first fault is taken up once more; the second holds it')
    assert.deepEqual(res.faults.map((f) => [f.id, f.channel]), [['.', 'host_error']])
    assert.ok(res.coverage.failed_channels.includes('integration-review'), JSON.stringify(res.coverage.failed_channels))
    assert.ok(res.coverage.unreached.includes('. is not integrated: reviewing'), JSON.stringify(res.coverage.unreached))
    assert.deepEqual(res.integration.reviews, [])
    assert.equal(res.coverage.complete, false)
  })

  test('a merge faulted on a moved checkout is taken up once more by the run', T, async (t) => {
    const w = world(t, { leaves: ['a'] })
    const { rig } = w
    w.script({ [IMPL('a')]: [done()] })
    // The user's checkout moves while the merge measures: a branch made once the batch has started.
    let moved = false
    const timer = setInterval(() => {
      if (!moved && stateOf(rig).some((e) => e.kind === 'batch-started')) {
        moved = true
        git(rig.repo, 'branch', 'side')
      }
    }, 5)
    let res
    try {
      res = await w.run()
    } finally {
      clearInterval(timer)
    }

    assert.equal(moved, true, 'the fixture: the checkout moved')
    assert.equal(kinds(rig, 'batch-started').length, 2, 'the batch again, once')
    assert.deepEqual(res.faults[0], { id: '.', channel: 'checkout' })
    assert.equal(statusOf(rig, 'a'), 'merged', 'the second batch, on a still checkout, lands it')
    assert.equal(res.coverage.complete, false)
  })

  test('a unit that rejects is a program fault on its node, and the run ends with it held', T, async (t) => {
    const w = world(t, { leaves: ['a'] })
    w.script({ [IMPL('a')]: [done()] })
    w.before.push((call) => {
      if (call.role.name === 'reviewer' && call.node === '.') throw new Error('the runner threw on the root\'s reviewer')
    })
    const res = await w.run()

    assert.deepEqual(res.faults.map((f) => [f.id, f.channel]), [['.', 'program']])
    assert.ok(res.notes.some((n) => n.startsWith('review:. threw')), JSON.stringify(res.notes))
    assert.equal(statusOf(w.rig, '.'), 'reviewing')
    assert.equal(res.coverage.complete, false)
  })

  // ------------------------------------------------------------------ drift

  test('a consumer the merge marked opens only once the mark is recorded, and is read before its round dispatches', T, async (t) => {
    const w = driftWorld(t)
    const { rig } = w
    w.script(
      { [IMPL('q')]: [done()], [IMPL('s')]: [done()], [IMPL('c')]: [done()] },
      reader('c', reading('c', 'stands')),
      rootReview(1, claim('D1 holds')),
    )
    const res = await w.run()

    const [mark] = kinds(rig, 'marked', 'c')
    const [read] = kinds(rig, 'read', 'c')
    assert.deepEqual([mark.source, mark.contract], ['merge', 'api'])
    assert.deepEqual([read.at, read.state], ['open', 'stands'])
    const opened = dispatchedOf(rig, 'c').filter((d) => d.role === 'implementer')
    assert.equal(opened.length, 1)
    assert.ok(mark.seq < read.seq && read.seq < opened[0].seq, 'marked, then read, then dispatched')
    assert.ok(res.ground.find((g) => g.node === 'c').lines.some((l) => l.startsWith('read at open, stands')), JSON.stringify(res.ground))
    assertComplete(res)
  })

  test('a read that cannot tell lays the check into the producer\'s round as its first message, and the round runs', T, async (t) => {
    const w = driftWorld(t)
    const { rig } = w
    const WHAT = 'whether the api still returns a list'
    w.script(
      { [IMPL('q')]: [done()], [IMPL('s')]: [done()], [IMPL('c')]: [done()] },
      reader('c', reading('c', 'cannot_tell', WHAT)),
      rootReview(1, claim('D1 holds')),
    )
    const res = await w.run()

    const [check] = kinds(rig, 'message', 'c').filter((m) => m.msg === 'premise_check')
    assert.deepEqual([check.thread, check.payload.state, check.payload.what], ['producer:c', 'cannot_tell', WHAT])
    const [round] = callsOf(w, 'implementer').filter((c) => c.node === 'c')
    assert.ok(round.brief.includes(WHAT) && round.brief.includes('of kind `premise`'), 'the producer is told what to check and what to return')
    assert.deepEqual(round.carries, [check.seq])
    assert.equal(statusOf(rig, 'c'), 'merged', 'a doubt stops nothing')
    assert.deepEqual(res.parked, [])
  })

  test('a read saw a named file only when it opened it or its brief carried it whole: one it did neither with is not read', T, async (t) => {
    const w = world(t, {
      spec: specText([
        leafEntry('p', { provides: 'api (src/api/)', words: ['api', 'p'] }),
        leafEntry('q', { words: ['api', 'q'] }),
        leafEntry('c', { after: 'p, q', consumes: 'api', reads: ['src/api/load.mjs'] }),
        leafEntry('d', { after: 'p, q', consumes: 'api', reads: ['src/api/q.txt'] }),
        leafEntry('e', { after: 'p, q', consumes: 'api', reads: ['src/api/load.mjs'] }),
      ]),
    })
    const { rig } = w
    const sha = work(rig.worktreeOf('.'), { 'src/api/p.txt': 'ok\n', 'src/api/load.mjs': 'export const load = () => []\n' }, 'Add p')
    rig.log.append('merged', { node: 'p', into: rig.branchOf('.'), merged_sha: sha, head_sha: sha })
    w.jobs['implementer|q#1'] = { 'src/api/q.txt': 'ok\n', 'src/api/load.mjs': 'export const load = () => ({})\n' }
    w.script(
      { [IMPL('q')]: [done()], [IMPL('c')]: [done()], [IMPL('d')]: [done()], [IMPL('e')]: [done()] },
      reader('c', reading('c', 'stands')),
      reader('d', reading('d', 'stands')),
      reader('e', { ...reading('e', 'stands'), reads: ['src/api/load.mjs'] }),
      rootReview(1, claim('D1 holds')),
    )
    await w.run()

    const readOf = (id) => kinds(rig, 'read', id)[0]
    assert.deepEqual([readOf('c').state, readOf('c').seen], ['not_read', 0], 'shown the change to a file it never opened')
    assert.deepEqual([readOf('d').state, readOf('d').seen], ['stands', 1], 'a new file its brief carried whole')
    assert.deepEqual([readOf('e').state, readOf('e').seen], ['stands', 1], 'a file it opened')
    assert.equal(kinds(rig, 'message', 'c').filter((m) => m.msg === 'premise_check').length, 1)
  })

  test("a marked consumer whose read finds its premise gone, under a folder the user wrote whose root states no form, parks needs_respec with what is gone", T, async (t) => {
    const w = driftWorld(t)
    const { rig } = w
    w.script({ [IMPL('q')]: [done()], [IMPL('s')]: [done()] }, reader('c', reading('c', 'gone', 'the api lost load()')))
    const res = await w.run()

    const [read] = kinds(rig, 'read', 'c')
    assert.equal(read.state, 'gone')
    assert.deepEqual(res.parked, [{ id: 'c', return: 'needs_respec', said: read.said }])
    assert.ok(String(kinds(rig, 'parked', 'c')[0].question).includes('the api lost load()'))
    assert.equal(dispatchedOf(rig, 'c').filter((d) => d.role === 'implementer').length, 0, 'c never dispatched a round')
    assert.equal(callsOf(w, 'planner').length, 0, 'no planner call')
  })
})
