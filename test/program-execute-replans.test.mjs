// test/program-execute-replans.test.mjs — pins the execute program (lib/programs/execute.mjs) end
// to end: a moved base and the replans it asks for, started through lib/run.mjs or called directly
// over the execution rig (real git, the real measurement, a scripted runner).
//
// What is pinned here:
//
//   replans   a moved base marks its leaves, each read when it opens; a read that finds the premise
//             gone goes to the planner (a decision parks the folder, an unchanged leaf escalates, a
//             fault holds the asking leaf and the gone read stands for the next run); a leaf's
//             request goes to its planner folder with its slot given back; a read that rejects holds its leaf
//
// Every claim is read from the records (`executionLog(...).entries()`, `readTree(...).status`), the
// result and the calls the runner received. Expected values are computed: heads with `git
// rev-parse`, sessions with `sessionOf`, stamps with `stampNow`. Where the contract leaves a value open (a note's wording beyond its named start, a
// park's question beyond what the ruler gave) nothing here pins it. The execution rig and the specs
// the parts share are in test/harness/execute-program-world.mjs.
//
// Design: docs/DESIGN.md#execution, docs/DESIGN.md#landing-and-drift.

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { AMBIGUITY_AXIS, PLAN_AXIS, QUIET_AXIS } from '../lib/briefs/probe.mjs'
import { chargedBy } from '../lib/programs/probe.mjs'
import { sectionsOf, unitsOf } from '../lib/evidence.mjs'
import { heldBy } from '../lib/locks.mjs'
import { specPath } from '../lib/store.mjs'
import { closedSearch } from './fast/harness/scout.mjs'
import {
  T, E, leafEntry, subEffort, specText, done, said, failed, reader, reading, claim, rootReview,
  IMPL, world, entriesOf, kinds, statusOf, callsOf, dispatchedOf, seqOfFirst, moveBase, assertComplete,
} from './harness/execute-program-world.mjs'

// leaf-close, merge-batch and the suite gate measure through `node --test` grandchildren, which
// refuse to run under the test runner's marker; the rig does not clear it.
delete process.env.NODE_TEST_CONTEXT

/** A planner folder's spec: no decision of its own, its leaves realise the root's D1, each stating its size. */
const plannerSpec = (...entries) => specText(entries.map(([first, ...rest]) => [first + ' · lines: 150 · dispatch: producer=sonnet/high', ...rest]), { decisions: [], title: 'Build p' })

/** The planner folder world: the root holds `p` (planner-written, ground known) and the leaf `q`; `p` holds the leaf `x`. */
function plannerWorld(t, over = {}) {
  return world(t, {
    spec: {
      '.': specText([subEffort('p', { planner: true }), leafEntry('q')]),
      p: plannerSpec(leafEntry('x')),
    },
    ...over,
  })
}

// A planner's write is played in the runAgent wrapper by writing p's spec; its probe round is scripted as test/execute-folder.test.mjs scripts it.
const putSpec = (rig, folder, text) => {
  mkdirSync(dirname(specPath(rig.repo, E, folder)), { recursive: true })
  writeFileSync(specPath(rig.repo, E, folder), text)
}
const AXES = [AMBIGUITY_AXIS, PLAN_AXIS, QUIET_AXIS]
const STANDING = AXES.map((a) => a.key)
const cleanProber = (units) => ({
  findings: [], units: units.map((unit) => ({ unit, ruling: 'clean', ids: [], why: 'why ' + unit })), stop_reason: 'exhausted', not_reached: '',
})
/** Probe round `n` over `text` for folder `p`: a locate turn that ends every ask, and one prober that rules every unit clean. */
const probing = (n, text) => ({
  ...closedSearch({ name: 'probe:p:' + n + '/locate', asks: ['guidance', ...sectionsOf(text).map((s) => 'ground:' + s.slug)] }),
  ['analyst||probe:p:' + n + '/design-axes']: [{ output: { axes: [], guidance_read: [], notes: '', stop_reason: 'completed' } }],
  ['analyst||probe:p:' + n + '/prober:1']: [{ output: cleanProber(unitsOf(STANDING, sectionsOf(text)).filter(chargedBy(AXES, ['evidence']))) }],
})
const PLANNER = 'planner|p|planner:p'

// ================================================================== the tests

describe('the execute program', { concurrency: 4 }, () => {

  // ------------------------------------------------------------------ a moved base and replans

  test('a moved base marks the leaf, which is read when it opens, before its round dispatches', T, async (t) => {
    const w = world(t, { leaves: ['a'] })
    const { rig } = w
    const head = moveBase(rig, 'src/a.txt')
    w.script(reader('a', reading('a', 'stands')), { [IMPL('a')]: [done()] }, rootReview(1, claim('D1 holds')))
    const res = await w.run()

    assert.deepEqual(kinds(rig, 'marked', 'a').map((m) => [m.source, m.base]), [['base', head]])
    assert.equal(w.calls[0].role.name, 'ruler', 'the first call is the read')
    assert.ok(seqOfFirst(dispatchedOf(rig, 'a', 'ruler')) < seqOfFirst(dispatchedOf(rig, 'a', 'implementer')), 'its dispatched is before a\'s round')
    assert.deepEqual(kinds(rig, 'read', 'a').map((r) => [r.at, r.state]), [['open', 'stands']])
    assertComplete(res)
  })

  test("a leaf whose read finds its premise gone goes to its planner with what is gone; a planner that needs a decision parks its folder, the leaf waits and the rest runs", T, async (t) => {
    const w = plannerWorld(t)
    const { rig } = w
    const Q = 'Does p/x still hold on the new base?'
    const head = moveBase(rig, 'src/x.txt')
    w.script(
      reader('p/x', reading('p/x', 'gone', Q)),
      { [PLANNER]: [said('needs_decision', 'Which reading is meant?')], [IMPL('q')]: [done()] },
      rootReview(1, claim('D1 holds')),
    )
    const res = await w.run()

    const planners = callsOf(w, 'planner')
    assert.equal(planners.length, 1, 'one planner call')
    assert.equal(planners[0].thread.key, 'planner:p')
    assert.ok(planners[0].brief.includes(Q), 'its brief holds the question')
    assert.deepEqual(res.parked, [{ id: 'p', return: 'needs_decision', said: planners[0].dispatch }])
    assert.equal(dispatchedOf(rig, 'p/x').length, 0, 'p/x never dispatched')
    assert.equal(statusOf(rig, 'q'), 'merged', 'the rest runs')
    assert.deepEqual(kinds(rig, 'read').map((r) => [r.node, r.state]), [['p/x', 'gone']])
  })

  test('a moved premise the planner answers without changing the leaf reopens its section once, then reports its criterion not met, and the leaf never runs', T, async (t) => {
    const w = plannerWorld(t)
    const { rig } = w
    const head = moveBase(rig, 'src/x.txt')
    const untouched = plannerSpec(leafEntry('x')).replace('Files under src.', 'Files under src, and a paragraph that answers nothing about x.')
    w.jobs['planner|p#1'] = () => putSpec(rig, 'p', untouched)
    w.script(
      reader('p/x', reading('p/x', 'gone', 'Does p/x still hold?')),
      { [PLANNER]: [{ output: { status: 'written', text: '' } }, { output: { status: 'written', text: '' } }], [IMPL('q')]: [done()] },
      probing(1, untouched),
      rootReview(1, claim('D1 holds')),
    )
    const res = await w.run()

    assert.deepEqual(res.escalations.map((e) => [e.id, e.reason]), [['p/x', 'unmet']])
    assert.equal(dispatchedOf(rig, 'p/x').length, 0, 'p/x never dispatched')
    assert.equal(statusOf(rig, 'q'), 'merged')
  })

  test('a replan a fault ended holds the asking leaf, and its gone read stands unanswered for the next run', T, async (t) => {
    const w = plannerWorld(t)
    const { rig } = w
    const head = moveBase(rig, 'src/x.txt')
    w.script(
      reader('p/x', reading('p/x', 'gone', 'Does p/x still hold?')),
      { [PLANNER]: [failed('host_error')], [IMPL('q')]: [done()] },
      rootReview(1, claim('D1 holds')),
    )
    const res = await w.run()

    assert.deepEqual(res.faults.map((f) => [f.id, f.channel]).sort(), [['p', 'host_error'], ['p/x', 'program']])
    assert.deepEqual(res.parked, [], 'no park')
    const ruled = kinds(rig, 'read')
    assert.deepEqual(ruled.map((r) => [r.node, r.state]), [['p/x', 'gone']])
    const after = entriesOf(rig).filter((e) => e.seq > ruled[0].seq && e.node === 'p/x' && ['parked', 'escalated', 'replanned'].includes(e.kind))
    assert.deepEqual(after, [], 'nothing answers the read on p/x')
    assert.equal(dispatchedOf(rig, 'p/x').length, 0, 'p/x never dispatched')
    assert.equal(statusOf(rig, 'q'), 'merged')
  })

  test('a read that rejects is a program fault on its leaf, and the leaf does not run unread', T, async (t) => {
    const w = world(t, { leaves: ['a'] })
    const { rig } = w
    moveBase(rig, 'src/a.txt')
    w.script({ [IMPL('a')]: [done()] })
    w.before.push((call) => { if (call.role.name === 'ruler') throw new Error('the runner threw on the ruler') })
    const res = await w.run()

    assert.deepEqual(res.faults[0], { id: 'a', channel: 'program' })
    assert.equal(dispatchedOf(rig, 'a').length, 0, 'a never dispatched')
    assert.equal(callsOf(w, 'implementer').length, 0)
    assert.equal(res.coverage.complete, false)
  })

  test("a leaf's request goes to its planner folder, its slot given back, and it does not run again until its plan revises it", T, async (t) => {
    const w = plannerWorld(t)
    const { rig } = w
    const ASK = 'which format does the folder want?'
    w.script(
      { [IMPL('p/x')]: [{ output: { status: 'request', kind: 'ground', names: [], text: ASK } }], [PLANNER]: [said('needs_decision', 'Which format?')], [IMPL('q')]: [done()] },
      rootReview(1, claim('D1 holds')),
    )
    const slotsAtPlanner = []
    w.before.push((call) => { if (call.role.name === 'planner') slotsAtPlanner.push(heldBy(rig.repo).slots.map((s) => s.node)) })
    const res = await w.run()

    const planners = callsOf(w, 'planner')
    assert.equal(planners.length, 1)
    const sent = kinds(rig, 'message').filter((e) => e.thread === 'planner:p' && e.msg === 'request')
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0].payload, { node: 'p/x', kind: 'ground', names: [], tried: '', text: ASK })
    assert.deepEqual(planners[0].carries, [sent[0].seq], 'the planner\'s call carries exactly the request message')
    assert.equal(slotsAtPlanner.length, 1)
    assert.ok(!slotsAtPlanner[0].includes('p/x'), 'no slot names p/x when the planner is called: ' + JSON.stringify(slotsAtPlanner[0]))
    assert.equal(dispatchedOf(rig, 'p/x').length, 1, 'p/x dispatched once')
    assert.deepEqual(res.parked, [{ id: 'p', return: 'needs_decision', said: planners[0].dispatch }])
  })
})
