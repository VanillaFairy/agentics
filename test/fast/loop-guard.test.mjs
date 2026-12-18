// test/fast/loop-guard.test.mjs — pins how a loop that sends a producer back ends: on the state its
// send-backs left since its loop was last voided, never on a count.
//
//   unmoved    a send-back at a head the node was sent back at already stops, whatever kind sent it
//   repeated   the same failures as the kind's last send-back, at a moved head, stop
//   recurred   an exact state any earlier send-back of the kind held stops
//   failuresKey  a line that only moved is no progress; one diagnostic of three gone is
//   ask        lossy failures seen before, not last, stop nothing: the send-back asks the ruler
//   producerLoop / rulingDue  every round sent back since the loop was voided, by any kind; the ruler every third
//   reopenedOf / flipping  a case that passed and failed again, in two rounds, whatever voided the loop between
//
// Design: docs/DESIGN.md#l2--states-write-verdicts-numbers-dont.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { failuresKey, flipping, producerLoop, reopenedOf, sendBack, sendBacks, sentBackFiles } from '../../lib/boundaries/loop-guard.mjs'
import { voidedAt } from '../../lib/keys.mjs'
import { rulingDue } from '../../lib/programs/converge.mjs'

let seq = 0
/** A recorded send-back of node `a`, as the events hold it. */
const was = (round, guard, node = 'a') => ({ kind: 'message', seq: ++seq, node, thread: 'producer:' + node, msg: 'failures', round, guard })
const ask = (history, guard, round = 9) => sendBack(history, { node: 'a', thread: 'producer:a', msg: 'failures', payload: {}, round, guard })
const fails = (...claims) => claims.map((claim) => ({ check: 'suite', claim, evidence: '' }))

test('a send-back goes out as its message, carrying the state it was sent in', () => {
  const out = ask([], { kind: 'verification', key: 'k', at: 'h1' })
  assert.equal(out.record.kind, 'message')
  assert.deepEqual(out.record.fields.guard, { kind: 'verification', key: 'k', at: 'h1' })
  assert.equal(out.record.fields.msg, 'failures')
})

test('work sent back at a head it was already sent back at returned unmoved, whatever sent it', () => {
  const history = [was(2, { kind: 'adhoc', key: 'adhoc', at: 'h1' })]
  assert.equal(ask(history, { kind: 'verification', key: 'k', at: 'h1' }).stop.reason, 'fix_without_commits')
  assert.equal(ask(history, { kind: 'integration', key: 'k', at: 'h1' }).stop.reason, 'fix_without_commits')
  assert.equal(ask(history, { kind: 'merge', key: 'p', at: 'h1' }).stop.reason, 'merge_conflict')
  assert.ok(ask(history, { kind: 'verification', key: 'k', at: 'h2' }).record, 'the round moved the head')
})

test('a request that claims no work is never stopped for an unmoved head', () => {
  const history = [was(2, { kind: 'verification', key: 'k', at: 'h1' })]
  assert.ok(ask(history, { kind: 'adhoc', key: 'adhoc', at: 'h1' }).record)
  assert.ok(ask(history, { kind: 'needs_tests', key: '', at: 'h1' }).record)
  assert.ok(ask(history, { kind: 'rebase', key: 'p', at: 'h1' }).record)
})

test('the same failures as the last send-back of the kind, at a moved head, stop', () => {
  const history = [was(2, { kind: 'verification', key: 'k1', at: 'h1' }), was(3, { kind: 'verification', key: 'k2', at: 'h2' })]
  assert.equal(ask(history, { kind: 'verification', key: 'k2', at: 'h3' }).stop.reason, 'verify_not_converging')
  assert.ok(ask(history, { kind: 'verification', key: 'k1', at: 'h3' }).record, 'only the last send-back of the kind is compared')
  assert.ok(ask(history, { kind: 'verification', key: '', at: 'h3' }).record, 'an empty state is never the same as another')
})

test('an exact state any earlier send-back of the kind held stops', () => {
  const history = [was(2, { kind: 'adhoc', key: 'adhoc', at: 'h1' }), was(3, { kind: 'verification', key: 'k', at: 'h2' })]
  assert.equal(ask(history, { kind: 'adhoc', key: 'adhoc', at: 'h3' }).stop.reason, 'blocked')
})

test('history is the node\'s send-backs since its loop was voided and before the round asked, so a replayed close is no repeat', () => {
  const events = [
    was(2, { kind: 'adhoc', key: 'adhoc', at: 'h0' }),
    { kind: 'replanned', seq: ++seq, node: 'a', reason: 'retry_escalated', voids: ['loop'] },
    was(3, { kind: 'verification', key: 'k', at: 'h1' }),
    was(4, { kind: 'verification', key: 'k', at: 'h2' }),
    was(3, { kind: 'verification', key: 'k', at: 'h1' }, 'b'),
    { kind: 'message', seq: ++seq, node: 'a', msg: 'tests_ready', round: 3 },
  ]
  const since = voidedAt(new Map([['a', { id: 'a', seq: 1 }]]), events, 'a', 'loop')
  assert.deepEqual(sendBacks(events, 'a', since, 4).map((e) => e.round), [3])
  assert.equal(voidedAt(new Map([['a', { id: 'a', seq: 99 }]]), events, 'a', 'loop'), 99, 'a revision of the node voids it too')
})

test('every file a discriminator send-back named counts as told, whichever round named it', () => {
  const history = [was(2, { kind: 'discriminator', key: 'a.test.js', at: 'h1' }), was(3, { kind: 'discriminator', key: 'b.test.js\nc.test.js', at: 'h2' })]
  assert.deepEqual(sentBackFiles(history).sort(), ['a.test.js', 'b.test.js', 'c.test.js'])
})

test('a diagnostic that only moved lines is the same failure; one of three gone is progress', () => {
  const tsc = (...lines) => [{ check: 'typecheck', claim: 'the typecheck failed', evidence: lines.map((l) => 'src/a.ts(' + l + ',3): error TS2322: x').join('\n') }]
  assert.equal(failuresKey(tsc(10, 20, 30)), failuresKey(tsc(11, 21, 31)))
  assert.notEqual(failuresKey(tsc(10, 20, 30)), failuresKey(tsc(10, 20)))
  assert.equal(failuresKey(fails('x', 'y')), failuresKey(fails('y', 'x')))
  const tests = (ms) => [{ check: 'suite', claim: 'fails', evidence: '✖ adds two numbers (' + ms + 'ms)' }]
  assert.equal(failuresKey(tests(3)), failuresKey(tests(40)), 'a duration is no failure')
})

test('lossy failures seen before, but not last, stop nothing: the send-back asks the ruler at once', () => {
  const history = [was(2, { kind: 'verification', key: 'A', at: 'h1' }), was(3, { kind: 'verification', key: 'B', at: 'h2' })]
  const out = ask(history, { kind: 'verification', key: 'A', at: 'h3' })
  assert.equal(out.record.fields.guard.ask, true)
  assert.equal('ask' in ask(history, { kind: 'verification', key: 'C', at: 'h3' }).record.fields.guard, false, 'new failures ask nothing')
  assert.equal('ask' in ask([was(2, { kind: 'rebase', key: 'p', at: 'h1' })], { kind: 'rebase', key: 'p', at: 'h2' }).record.fields.guard, false,
    'a kind with no lossy key never asks')
})

test('a leaf\'s loop is every round sent back since it was voided, by a guarded send-back or a review\'s findings', () => {
  const findings = (round, s, node = 'a') => ({ kind: 'message', seq: s, node, thread: 'producer:' + node, msg: 'findings', round, payload: { findings: [] } })
  const events = [
    { ...was(2, { kind: 'verification', key: 'A', at: 'h1' }), seq: 10 },
    findings(3, 20), { ...findings(3, 21), thread: 'producer:red' },
    { kind: 'message', seq: 22, node: 'a', thread: 'producer:a', msg: 'tests_ready', round: 4 },
    findings(4, 23, 'b'),
    { ...was(5, { kind: 'rebase', key: 'p', at: 'h2' }), seq: 30 },
  ]
  assert.deepEqual(producerLoop(events, 'a', 0).map((s) => [s.round, s.messages.length]), [[2, 1], [3, 2], [5, 1]])
  assert.deepEqual(producerLoop(events, 'a', 20).map((s) => s.round), [3, 5], 'only what came after it was voided')
})

test('the ruler is due after every third round sent back, and at once on a send-back that asks', () => {
  const step = (round, guard = { kind: 'verification', key: 'k', at: 'h' }) => ({ round, messages: [{ msg: 'failures', guard }] })
  assert.equal(rulingDue([]), 0)
  assert.equal(rulingDue([step(2), step(3)]), 0)
  assert.equal(rulingDue([step(2), step(3), step(4)]), 3, 'it rules the round the last send-back answers')
  assert.equal(rulingDue([step(2), step(3), step(4), step(5)]), 0)
  assert.equal(rulingDue([step(2), step(3, { kind: 'verification', key: 'k', at: 'h', ask: true })]), 2)
})

const failing = (round, ...tests) => ({
  kind: 'message', seq: ++seq, node: 'c', thread: 'producer:c', msg: 'failures', round, guard: { kind: 'verification', key: tests.join(), at: 'h' + seq },
  payload: { failures: [{ check: 'suite', claim: 'the test suite exited non-zero', evidence: tests.map((t) => '✖ ' + t).join('\n') }] },
})
const replanned = (reason, voids) => ({ kind: 'replanned', seq: ++seq, node: 'c', reason, voids })
const blocker = (id, units) => ({ id, severity: 'critical', claim: 'CLAIM-' + id, units })
const reviewed = (round, open = [], units = ['criterion:1', 'criterion:2', 'file:doc.md']) =>
  ({ seq: ++seq, record: { round, units, rulings: units.map((unit) => ({ unit, ruling: 'clean' })), open } })
const flips = (out) => out.map((r) => [r.label, r.passed, r.failed])

test('a check that passed and failed again flips, and a second round doing it holds, across a replan, a retry and a split', () => {
  const events = [failing(2, 'A'), replanned('compiled', ['loop', 'ruling']), failing(3, 'B'), replanned('retry_escalated', ['loop', 'ruling']), failing(4, 'A')]
  const once = reopenedOf({ events, node: 'c' })
  assert.deepEqual(flips(once), [['suite: A', 2, 3]], 'A failed after round 1, passed after round 2 while B failed, failed again after round 3')
  assert.equal(flipping(once), false, 'one round reopening a case is not yet a recurrence')
  const twice = reopenedOf({ events: [...events, replanned('compiled', ['loop']), failing(5, 'B')], node: 'c' })
  assert.deepEqual(flips(twice), [['suite: A', 2, 3], ['suite: B', 3, 4]])
  assert.equal(flipping(twice), true)
  assert.deepEqual(reopenedOf({ events: [...events, failing(5, 'B')], node: 'c', since: events[3].seq }), [], 'only what came after `since`')
})

test("a judge's findings flip the same way with no test suite: a criterion by its text, wherever a replan moved it", () => {
  const revisions = [{ seq: 0, acceptance: [{ text: 'X' }, { text: 'Y' }] }]
  const r1 = reviewed(1, [blocker('F1', ['criterion:1'])])
  const r2 = reviewed(2, [blocker('F2', ['criterion:2'])])
  revisions.push({ seq: ++seq, acceptance: [{ text: 'Y' }, { text: 'X' }] })
  const r3 = reviewed(3, [blocker('F3', ['criterion:2'])])
  const out = reopenedOf({ events: [], reviews: [r1, r2, r3], revisions, node: 'c' })
  assert.deepEqual(flips(out), [['criterion "Y"', 1, 2], ['criterion "X"', 2, 3]])
  assert.deepEqual(out.map((r) => r.claim), ['CLAIM-F2', 'CLAIM-F3'])
  assert.equal(flipping(out), true)
  revisions.push({ seq: ++seq, acceptance: [{ text: 'Y' }, { text: 'X, restated' }] })
  assert.deepEqual(flips(reopenedOf({ events: [], reviews: [r1, r2, reviewed(3, [blocker('F3', ['criterion:2'])])], revisions, node: 'c' })), [['criterion "Y"', 1, 2]],
    'a rewritten criterion is a new case')
})

test('a loop converging slowly, each round closing failures and opening none that passed before, flips nothing', () => {
  const revisions = [{ seq: 0, acceptance: [{ text: 'X' }, { text: 'Y' }] }]
  const reviews = [
    reviewed(4, [blocker('F1', ['criterion:1']), blocker('F2', ['criterion:2'])]),
    reviewed(5, [blocker('F3', ['criterion:2'])]),
    reviewed(6, [blocker('F4', [])]),
    reviewed(7, [blocker('F5', ['criterion:2'])]),
  ]
  const events = [failing(2, 'A', 'B'), failing(3, 'B', 'C'), failing(4, 'C')]
  assert.deepEqual(reopenedOf({ events, reviews, revisions, node: 'c' }), [], 'a review whose blocker names no unit passes nothing')
  const red = (round, test) => {
    const m = failing(round, test)
    m.payload.failures.push({ check: 'discriminator', claim: 'c.test does not pass now', evidence: '' })
    return m
  }
  const by = (role, round) => ({ kind: 'dispatched', seq: ++seq, node: 'c', role, round })
  const tightened = [by('implementer', 1), failing(2, 'A'), by('implementer', 2), failing(3, 'B'), by('test-author', 3), failing(4, 'A'),
    by('implementer', 4), failing(5, 'C'), by('test-author', 5), failing(6, 'A')]
  assert.deepEqual(reopenedOf({ events: tightened, node: 'c' }), [], "a test-author's round reopens nothing: what it adds fails by design")
  const summed = [by('implementer', 1), red(2, 'A'), by('implementer', 2)]
  const passes = [reviewed(2)]
  summed.push(by('implementer', 3), red(4, 'B'), by('implementer', 4))
  passes.push(reviewed(4))
  summed.push(by('implementer', 5), red(6, 'C'))
  assert.deepEqual(reopenedOf({ events: summed, reviews: passes, revisions, node: 'c' }), [],
    'a claim summing up failures the evidence names elsewhere is no case of its own')
})
