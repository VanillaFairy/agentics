// test/execute-leaf-convergence.test.mjs — pins the convergence ruling in the leaf unit (`runLeaf`):
// before a round that answers a send-back opens, when `rulingDue` picks the leaf's loop, a fresh
// ruler rules whether it converges; `not_converging` routes the leaf to its folder's author, `converging` lets it go on,
// and a relaunch resumes or reads back the ruling of a round, never asking twice.
//
// The rig, the scripted answers and the worlds are in test/harness/execute-leaf-world.mjs.
//
// Design: docs/DESIGN.md#executors-and-review and docs/DESIGN.md#l2--states-write-verdicts-numbers-dont.

import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { producerLoop } from '../lib/boundaries/loop-guard.mjs'
import { heldOf } from '../lib/boundaries/records.mjs'
import { renderMessage } from '../lib/conversation.mjs'
import { readOnlyPermissions } from '../lib/permissions.mjs'
import { TIERS } from '../lib/tiers.mjs'
import { schemaOf } from '../lib/schemas.mjs'
import {
  T, YARD, bLeaf, work, world, ofKind, stateOf, faultsOf, startsOf, approvals, stopsOn,
  keyOf, sessionFor, nodeOf, roleOf, IMPL, REV, done, failed, verdict, finding, fixed,
} from './harness/execute-leaf-world.mjs'

// The rig does not clear NODE_TEST_CONTEXT, and a measurement's nested `node --test` that inherits
// it reports to this runner and exits 0, so every red or tdd test file would read as passing.
delete process.env.NODE_TEST_CONTEXT

const RULER = (n, id = 'b') => 'ruler|' + id + '|ruler:converge:' + id + ':' + n
const ruling = (value, why = 'WHY-' + value) => ({ output: { ruling: value, why } })
const notFixed = (id) => ({ id, status: 'not_fixed', evidence: 'ruled ' + id })
const stopped = () => ({ status: 'stopped', cause: 'rate_limit' })
const producerSteps = (n) => Array.from({ length: n }, () => done())
const reviewSteps = (verdicts) => Object.fromEntries(verdicts.map((v, i) => [REV(i + 1), [v]]))

/** Three review rounds that each end in a fix and trip no state predicate: F1; F1 fixed, F2 new; F2 not fixed. */
const THREE = [
  verdict({ findings: [finding('F1')] }),
  verdict({ fix: [fixed('F1')], findings: [finding('F2')] }),
  verdict({ fix: [notFixed('F2')] }),
]
/** Rounds four to six, the same shape again: F2 fixed, F3 new; F3 not fixed; F3 fixed, F4 new. */
const NEXT_THREE = [
  verdict({ fix: [fixed('F2')], findings: [finding('F3')] }),
  verdict({ fix: [notFixed('F3')] }),
  verdict({ fix: [fixed('F3')], findings: [finding('F4')] }),
]

/** A world whose producer commits in each of `rounds` rounds; src/b.txt reads ok, so every round measures green. */
function loopWorld(t, rounds) {
  const w = world(t, { leaves: [bLeaf(YARD)] })
  for (let i = 1; i <= rounds; i++) {
    w.job('implementer|b#' + i, (cwd) => work(cwd, i === 1 ? { 'src/b.txt': 'ok\n', 'src/b2.txt': 'round 1\n' } : { 'src/b2.txt': 'round ' + i + '\n' }, 'round ' + i))
  }
  return w
}

/** A scenario built once and shared by the tests that read it; its repositories go with `end()`. */
function scenario(build) {
  const cleanups = []
  let made = null
  return {
    get: () => (made ??= build({ after: (fn) => cleanups.push(fn) })),
    end: () => { for (const fn of cleanups) fn() },
  }
}

/** A killed run's quiet end: resolves the promise a test awaits and never resolves itself. */
function killer() {
  let hit
  const reached = new Promise((resolveIt) => { hit = resolveIt })
  return { reached, hit, sleep: () => { hit(); return new Promise(() => {}) } }
}

/** Wait until `run` is cut off by `k`; a run that ends first (no ruling asked) fails the test instead of hanging it. */
async function cutOff(run, k) {
  const ended = await Promise.race([k.reached.then(() => 'cut off'), run.then(() => 'ended', () => 'ended')])
  assert.equal(ended, 'cut off', 'the first run is cut off inside the ruling')
}

describe('the convergence ruling on a leaf\'s loop', { concurrency: 4 }, () => {
  /** Review 3 ends in a fix, the ruler rules not_converging. */
  const notConverging = scenario(async (t) => {
    const w = loopWorld(t, 3)
    w.rig.script({ [IMPL]: producerSteps(3), ...reviewSteps(THREE), [RULER(3)]: [ruling('not_converging', 'WHY-ROUNDS-2-AND-3')] })
    const out = await w.run('b')
    return { w, out }
  })

  describe('a ruling of not_converging at review round 3', { concurrency: 4 }, () => {
    after(() => notConverging.end())

    test('a third round sent back asks a ruler before it opens, and not_converging routes the leaf to its folder author (rung 3)', T, async () => {
      const { w, out } = await notConverging.get()
      assert.equal(out.outcome, 'route')
      assert.equal(out.round, 3)
      assert.equal(out.review_rounds, 3)
      assert.deepEqual(ofKind(w.rig, 'escalated', 'b'), [], 'no stop: the run retries nothing')
      const { request } = out.route
      assert.deepEqual([request.node, request.kind, request.at], ['b', 'failure', keyOf('b', 'ruler', 'ruler:converge:b:3', 3)])
      assert.ok(request.text.includes('WHY-ROUNDS-2-AND-3'), "the request carries the ruler's why")
      assert.equal(startsOf(w.rig, 'ruler', 'b').length, 1)
      assert.equal(startsOf(w.rig, 'implementer', 'b').length, 3, 'no producer round follows the ruling')
      assert.deepEqual(faultsOf(w.rig), [])
      assert.equal(approvals(w.rig).length, 0)
    })

    test("the ruler runs fresh on its own thread, read-only, in the leaf's worktree, on the ruler's tier", T, async () => {
      const { w } = await notConverging.get()
      const [call] = startsOf(w.rig, 'ruler', 'b')
      const ruler = roleOf('ruler')
      assert.equal(call.thread.key, 'ruler:converge:b:3')
      assert.equal(call.node, 'b')
      assert.equal(call.round, 3, 'its round is the one the last send-back answered')
      assert.equal(call.resume, false)
      assert.equal(call.thread.session, sessionFor(w.rig, { node: 'b', role: 'ruler', thread: 'ruler:converge:b:3' }))
      const others = [...startsOf(w.rig, 'implementer', 'b'), ...startsOf(w.rig, 'reviewer', 'b')].map((c) => c.thread.session)
      assert.ok(!others.includes(call.thread.session), "the ruler's session is no producer's and no reviewer's")
      assert.deepEqual(call.schema, schemaOf('ruler_convergence'))
      assert.deepEqual(call.permissions, readOnlyPermissions(ruler))
      assert.deepEqual(call.tier, TIERS.ruler)
      assert.equal(resolve(call.cwd), resolve(w.rig.worktreeOf('b')))
    })

    test("the ruler's prompt is the convergence brief over every round of the leaf sent back", T, async () => {
      const { w } = await notConverging.get()
      const [call] = startsOf(w.rig, 'ruler', 'b')
      const { convergenceBrief } = await import('../lib/briefs/execute.mjs')
      assert.equal(typeof convergenceBrief, 'function', "lib/briefs/execute.mjs builds the ruler's prompt")
      const loop = producerLoop(ofKind(w.rig, 'message', 'b'), 'b', 0)
      assert.deepEqual(loop.map((s) => s.round), [2, 3, 4])
      assert.equal(call.brief, convergenceBrief({ leaf: nodeOf(w.rig), loop }))
      for (const id of ['F1', 'F2']) assert.ok(call.brief.includes(finding(id).claim), id)
    })
  })

  test('a converging ruling lets the loop go on, and the next ruling is asked after review round 6', T, async (t) => {
    const w = loopWorld(t, 6)
    w.rig.script({
      [IMPL]: producerSteps(6), ...reviewSteps([...THREE, ...NEXT_THREE]),
      [RULER(3)]: [ruling('converging')], [RULER(6)]: [ruling('not_converging')],
    })
    const out = await w.run('b')
    assert.equal(out.outcome, 'route')
    assert.equal(out.round, 6)
    assert.equal(out.review_rounds, 6)
    const rulers = startsOf(w.rig, 'ruler', 'b')
    assert.deepEqual(rulers.map((c) => c.thread.key), ['ruler:converge:b:3', 'ruler:converge:b:6'], 'asked after review rounds 3 and 6 only')
    assert.deepEqual(rulers.map((c) => c.round), [3, 6])
    const ruledThree = ofKind(w.rig, 'returned').find((e) => e.dispatch === rulers[0].dispatch)
    const roundFour = ofKind(w.rig, 'dispatched', 'b').find((e) => e.role === 'implementer' && e.round === 4)
    assert.ok(ruledThree.seq < roundFour.seq, 'round 4 runs after the converging ruling')
    assert.equal(out.route.request.at, keyOf('b', 'ruler', 'ruler:converge:b:6', 6))
  })

  test('a third review round that approves sends nothing back and asks no ruling', T, async (t) => {
    const w = loopWorld(t, 3)
    w.rig.script({ [IMPL]: producerSteps(3), ...reviewSteps([THREE[0], THREE[1], verdict({ fix: [fixed('F2')] })]) })
    const out = await w.run('b')
    assert.equal(out.outcome, 'approved')
    assert.equal(out.review_rounds, 3)
    assert.deepEqual(startsOf(w.rig, 'ruler', 'b'), [])
  })

  test('a review round that leaves units unruled sends no producer back, and counts toward no ruling', T, async (t) => {
    const w = loopWorld(t, 3)
    w.rig.script({
      [IMPL]: producerSteps(3),
      ...reviewSteps([verdict({ ruled: ['criterion:1'] }), verdict({ findings: [finding('F1')] }), verdict({ fix: [notFixed('F1')] }), verdict({ fix: [fixed('F1')] })]),
    })
    const out = await w.run('b')
    assert.equal(out.outcome, 'approved')
    assert.equal(out.review_rounds, 4)
    assert.deepEqual(startsOf(w.rig, 'reviewer', 'b').map((c) => c.round), [1, 1, 2, 3])
    assert.deepEqual(startsOf(w.rig, 'ruler', 'b'), [])
  })

  test('a ruler dispatch that fails is a fault the run takes up once more', T, async (t) => {
    const w = loopWorld(t, 3)
    w.rig.script({ [IMPL]: producerSteps(3), ...reviewSteps(THREE), [RULER(3)]: [failed('host_error')] })
    const out = await w.run('b')
    assert.equal(out.outcome, 'faulted')
    const faults = faultsOf(w.rig)
    assert.equal(faults.length, 1)
    assert.equal(faults[0].channel, 'host_error')
    assert.ok(!heldOf(stateOf(w.rig)).has('b'), 'its first fault: the run takes it up once more')
    assert.equal(startsOf(w.rig, 'implementer', 'b').length, 3, 'no producer round follows')
    assert.deepEqual(stopsOn(w.rig), [])
    assert.equal(approvals(w.rig).length, 0)
  })

  test('a ruling that comes back without a ruling is a role fault the run takes up once more', T, async (t) => {
    const w = loopWorld(t, 3)
    w.rig.script({ [IMPL]: producerSteps(3), ...reviewSteps(THREE), [RULER(3)]: [{ output: { why: 'it could not tell' } }] })
    const out = await w.run('b')
    assert.equal(out.outcome, 'faulted')
    const faults = faultsOf(w.rig)
    assert.equal(faults.length, 1)
    assert.equal(faults[0].channel, 'role')
    assert.ok(!heldOf(stateOf(w.rig)).has('b'), 'its first fault: the run takes it up once more')
    assert.equal(startsOf(w.rig, 'implementer', 'b').length, 3, 'no producer round follows')
    assert.deepEqual(stopsOn(w.rig), [])
  })

  test('a relaunch resumes a ruler cut off mid-ruling in its own session and asks nothing else', T, async (t) => {
    const w = loopWorld(t, 3)
    w.rig.script({ [IMPL]: producerSteps(3), ...reviewSteps(THREE), [RULER(3)]: [stopped()] })
    const k = killer()
    await cutOff(w.leg({ sleep: k.sleep }).run('b'), k)
    const cut = startsOf(w.rig, 'ruler', 'b')[0]
    assert.ok(cut, 'the first run called the ruler')
    const again = w.relaunch()
    again.rig.script({ [RULER(3)]: [ruling('not_converging')] })
    const out = await again.run('b')
    assert.equal(out.outcome, 'route')
    assert.equal(out.review_rounds, 3)
    assert.equal(again.rig.calls.length, 1, "the relaunch's only call is the ruler's")
    const [call] = again.rig.calls
    assert.equal(call.role.name, 'ruler')
    assert.equal(call.dispatch, cut.dispatch)
    assert.equal(call.resume, true)
    assert.equal(call.thread.session, cut.thread.session)
    assert.equal(call.brief, renderMessage({ msg: 'cut_off' }))
    assert.equal(out.route.request.kind, 'failure')
  })

  test('a ruling that returned before a kill is read back on relaunch, not asked again', T, async (t) => {
    const w = loopWorld(t, 4)
    w.rig.script({ [IMPL]: producerSteps(3), ...reviewSteps(THREE), [RULER(3)]: [ruling('converging')] })
    const k = killer()
    const around = async (call, real) => {
      const out = await real(call)
      if (call.role.name !== 'ruler') return out
      k.hit()
      return new Promise(() => {})
    }
    await cutOff(w.leg({ around }).run('b'), k)
    const again = w.relaunch()
    again.rig.script({ [IMPL]: [done()], [REV(4)]: [verdict({ fix: [fixed('F2')] })] })
    const out = await again.run('b')
    assert.equal(out.outcome, 'approved')
    assert.equal(out.round, 4)
    assert.equal(out.review_rounds, 4)
    assert.deepEqual(again.rig.calls.map((c) => c.role.name), ['implementer', 'reviewer'], 'the relaunch asks no ruler')
    assert.equal(ofKind(again.rig, 'dispatched', 'b').filter((e) => e.role === 'ruler').length, 1, 'one ruling dispatch for review round 3')
  })
})

test('a leaf whose rounds reopen what an earlier round passed, in two rounds, parks spec_defect before its next round, naming each flip, and asks no ruler', T, async (t) => {
  const w = loopWorld(t, 3)
  w.rig.script({
    [IMPL]: producerSteps(3),
    ...reviewSteps([
      verdict({ findings: [finding('F1', { units: ['criterion:1'] })] }),
      verdict({ fix: [fixed('F1')], findings: [finding('F2', { units: ['file:src/b2.txt'] })] }),
      verdict({ fix: [fixed('F2')], findings: [finding('F3', { units: ['criterion:1'] })] }),
    ]),
  })
  const out = await w.run('b')
  assert.equal(out.outcome, 'stopped')
  assert.equal(out.round, 3)
  const [park] = stopsOn(w.rig)
  assert.equal(park.kind, 'parked')
  assert.equal(park.return, 'spec_defect')
  assert.ok(park.question.includes('file:src/b2.txt: passed after round 1, failed again after round 2 (CLAIM-F2 is wrong)'), park.question)
  assert.ok(park.question.includes('passed after round 2, failed again after round 3 (CLAIM-F3 is wrong)'), park.question)
  assert.deepEqual(startsOf(w.rig, 'ruler', 'b'), [], 'no ruler rules what the records show')
  assert.equal(startsOf(w.rig, 'implementer', 'b').length, 3, 'no round opens past the park')
})
