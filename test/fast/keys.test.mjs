// test/fast/keys.test.mjs — what a release voids, where each class of stored result is new from, and
// the calls asked again at an equal key (lib/keys.mjs).

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { RESULTS, THREADS, againOf, againText, askedMoved, equalKeys, madeAt, releaseRecord, releasedAt, runsAgainOf, stepVoids, voidedAt, voidsOf } from '../../lib/keys.mjs'

const nodes = (seq = 1) => new Map([['a', { id: 'a', seq }]])
const stop = (kind, why, seq) => (kind === 'parked' ? { kind, node: 'a', return: why, seq } : { kind, node: 'a', reason: why, seq })

test('a retry of a park voids its row or nothing, a listed escalation its row, and any other escalation its failed step and measurement', () => {
  assert.deepEqual(voidsOf(stop('parked', 'contract_changed', 5)), [])
  assert.deepEqual(voidsOf(stop('parked', 'contract_drift', 5)), ['read'], 'the read before merge runs again; the approval stands')
  assert.deepEqual(voidsOf(stop('parked', 'integration_critical', 5)), [], 'a drift the review found keeps the approval')
  assert.deepEqual(voidsOf(stop('escalated', 'merge_conflict', 5)), ['batch', 'loop', 'approval'])
  assert.deepEqual(voidsOf(stop('escalated', 'blocked', 5)), ['step', 'measure'])
  for (const none of [null, undefined, {}, { kind: 'noted' }]) assert.deepEqual(voidsOf(none), [], 'no stop behind a retry voids nothing')
})

test('a release names its voids when written: a retry from the stop it answers, any other from its reason', () => {
  const retry = releaseRecord({ node: 'a', reason: 'retry_escalated', by: 'session', stop: stop('escalated', 'fails_full_suite', 9) })
  assert.deepEqual([retry.stop, retry.voids], [9, ['batch', 'measure']])
  const bare = releaseRecord({ node: 'a', reason: 'retry_escalated', by: 'session', stop: null })
  assert.deepEqual([bare.stop, bare.voids], [0, []], 'a retry with no stop behind it voids nothing')
  assert.deepEqual(releaseRecord({ node: 'a', reason: 'spec_answered', by: 'planner' }).voids, ['step'])
  assert.deepEqual(releaseRecord({ node: 'a', reason: 'decision_changed', by: 'compile' }).voids, Object.keys(RESULTS), 'a revision makes all its work new')
  for (const reason of ['recomposed', 'vetoed']) assert.deepEqual(releaseRecord({ node: 'a', reason, by: 'recomposition' }).voids, Object.keys(RESULTS), 'a rewrite by the run and its veto are revisions: ' + reason)
  for (const reason of ['answered', 'spec_edited', 'spec_rederived', 'no_such_reason']) {
    const r = releaseRecord({ node: 'a', reason, by: 'compile' })
    assert.deepEqual(r.voids, [], reason)
    assert.equal('stop' in r, false, reason + ' answers no stop')
  }
})

test('a class is new from the later of the node\'s revision and the latest release naming it; others leave it standing', () => {
  const events = [
    { kind: 'replanned', node: 'a', voids: ['loop'], seq: 10 },
    { kind: 'replanned', node: 'a', voids: [], seq: 20 },
    { kind: 'replanned', node: 'b', voids: ['batch'], seq: 30 },
    { kind: 'parked', node: 'a', voids: ['batch'], seq: 40 },
  ]
  assert.equal(voidedAt(nodes(), events, 'a', 'loop'), 10)
  assert.equal(voidedAt(nodes(), events, 'a', 'batch'), 1, 'another node\'s release and a record that is no release void nothing here')
  assert.equal(voidedAt(nodes(50), events, 'a', 'loop'), 50, 'a revision makes every class new')
  assert.equal(voidedAt(new Map(), [], 'gone', 'step'), 0)
  assert.equal(releasedAt(nodes(), events, 'a'), 20, 'a release that voids nothing still releases the stop')
})

test('malformed records void nothing, and an unknown class is refused', () => {
  const events = [null, 7, { kind: 'replanned', node: 'a' }, { kind: 'replanned', node: 'a', voids: 'loop', seq: 9 }, { kind: 'replanned', node: 'a', voids: ['loop'], seq: 'x' }]
  assert.equal(voidedAt(nodes(), events, 'a', 'loop'), 1)
  assert.throws(() => voidedAt(nodes(), [], 'a', 'cleared'), /no class of stored result/)
})

test('a journal replays nothing between the stop a retry answers and the retry, a park\'s retry included', () => {
  const events = [
    { kind: 'replanned', node: 'a', voids: ['step'], stop: 5, seq: 8 },
    { kind: 'replanned', node: 'a', voids: [], stop: 11, seq: 12 },
    { kind: 'replanned', node: 'a', voids: ['step'], stop: 0, seq: 14 },
    { kind: 'replanned', node: 'a', voids: ['step'], seq: 15 },
    { kind: 'replanned', node: 'b', voids: ['step'], stop: 15, seq: 16 },
  ]
  assert.deepEqual(stepVoids(events, 'a'), [[5, 8], [11, 12]])
})

test('what a retry runs again reads from the classes it voids', () => {
  assert.equal(runsAgainOf(['step', 'loop']), "runs again the step that failed, its loop's count of rounds")
  assert.equal(runsAgainOf([]), 'runs nothing again; the stopped step goes on')
})

test("what a retry cost last time: the calls on its node in the attempt its stop ended, only the read's own for a read", () => {
  const failed = stop('escalated', 'blocked', 9)
  const events = [{ kind: 'replanned', node: 'a', voids: ['step'], stop: 3, seq: 4 }, failed]
  const call = (seq, usd, node = 'a', thread = 'producer:a') => ({ node, seq, usd, thread })
  const calls = [call(2, 5), call(5, 0.25), call(8, 0.5), call(6, 9, 'b'), call(10, 7)]
  const again = againOf(nodes(), events, 'a', failed, calls)
  assert.deepEqual(again, { runs_again: runsAgainOf(voidsOf(failed)), cost_usd: 0.75, calls_n: 2 })
  assert.equal(againText(again), runsAgainOf(voidsOf(failed)) + '; $0.75 last time (2 calls)')

  const drift = stop('parked', 'contract_drift', 9)
  const read = againOf(nodes(), [drift], 'a', drift, [call(5, 2), call(8, 0.125, 'a', THREADS.read + 'a:x1')])
  assert.deepEqual([read.cost_usd, read.calls_n], [0.13, 1], 'the build before the approval is not what runs again')

  const park = stop('parked', 'needs_decision', 9)
  const none = againOf(nodes(), [park], 'a', park, calls)
  assert.deepEqual(none, { runs_again: runsAgainOf([]), cost_usd: null, calls_n: 0 })
  assert.equal(againText(none), 'runs nothing again; the stopped step goes on')
  assert.equal(againText(againOf(nodes(), [failed], 'a', failed, [])), runsAgainOf(voidsOf(failed)), 'no call on record, no figure')
})

test('a task is new as planned only when a field its brief is composed from moved', () => {
  const was = { intent: 'x', expects: ['a.mjs'], acceptance: [{ text: 't', check: 'c' }] }
  assert.equal(askedMoved(was, { ...was, expects: ['b.mjs'] }), false, 'a declared file is no asked part')
  assert.equal(askedMoved(was, { ...was, acceptance: [{ text: 't', check: 'd' }] }), true)
})

test('a fresh call is asked again at an equal key only when its whole input equals a call that had already returned', () => {
  const d = (dispatch, session, over = {}) =>
    ({ kind: 'dispatched', dispatch, session, node: 'a', role: 'analyst', thread: 't', prompt: 'p', brief_digest: 'h1', carries: [], ...over })
  const r = (dispatch, status = 'returned') => ({ kind: 'returned', dispatch, status })
  const after = (...later) => equalKeys([d('d1', 's1'), r('d1'), ...later])
  assert.deepEqual(after(d('d2', 's2')), [{ node: 'a', role: 'analyst', first: 'd1', again: 'd2' }])
  assert.deepEqual(after(d('d2', 's1')), [], 'a resumed session')
  for (const field of ['node', 'role', 'thread', 'prompt', 'brief_digest']) assert.deepEqual(after(d('d2', 's2', { [field]: 'other' })), [], field)
  assert.deepEqual(after(d('d2', 's2', { carries: [7] })), [], 'a new round carrying new messages')
  assert.deepEqual(equalKeys([d('d1', 's1'), r('d1', 'cut_off'), d('d1', 's2'), r('d1')]), [], 'the same dispatch resumed after a cut-off')
  assert.deepEqual(after(d('d2', 's2'), d('d2', 's3')).map((k) => k.again), ['d2'], 'a re-ask resumed after a host stop counts once')
  assert.deepEqual(equalKeys([d('d1', 's1'), d('d2', 's2'), r('d1'), r('d2')]), [], 'asked before the earlier call returned')
  assert.deepEqual(equalKeys([d('d1', 's1'), r('d1', 'failed'), d('d2', 's2')]), [], 'after a call that did not return')
  assert.deepEqual(equalKeys([null, { kind: 'dispatched' }, d('x', 's', { brief_digest: '' })]), [])
})

test('a survey is keyed by the revision its question has stood since: a rewrite keeping the question keeps the key', () => {
  const rev = (seq, title, intent, rest = {}) => ({ kind: 'node', node: { id: 'f', title, intent, ...rest }, seq })
  const log = [rev(3, 'T', 'I'), rev(7, 'T', 'I', { decisions: ['D1'] }), rev(9, 'T', 'I2'), rev(12, 'T', 'I2', { decisions: ['D2'] }), { kind: 'node', node: { id: 'g', title: 'T', intent: 'I2' }, seq: 13 }]
  assert.equal(madeAt(log.slice(0, 2), 'f', ['title', 'intent']), 3)
  assert.equal(madeAt(log, 'f', ['title', 'intent']), 9, 'a changed intent is a new question')
  assert.equal(madeAt(log, 'gone', ['title']), 0)
  assert.equal(madeAt([null, { kind: 'node' }, { node: { id: 'f' } }], 'f', ['title']), 0, 'malformed revisions name nothing')
})
