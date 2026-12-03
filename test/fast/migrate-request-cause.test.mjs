// test/fast/migrate-request-cause.test.mjs — tools/migrate-request-cause.mjs, pure: a stored cause, a
// line, a message, a step key and a producer's return read in the request shape, and a second pass
// finds nothing (docs/DESIGN.md#replanning).

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { causeOf, lineOf, requestOf } from '../../lib/reactions.mjs'
import { eventsRewrite, returnNow, stateRewrite } from '../../tools/migrate-request-cause.mjs'

const jsonl = (...records) => records.map((r) => JSON.stringify(r)).join('\n')
const parse = (text) => text.split('\n').map((l) => JSON.parse(l))

test("a stored cause and line read as today's code makes them from the same request, and a second pass changes nothing", () => {
  const asked = requestOf('api/a', { kind: 'premise', names: [{ what: 'file', ref: 'src/b.js' }] })
  const now = causeOf(asked, null)
  const goal = causeOf(requestOf('api', { kind: 'goal', asker: 'folder', names: [{ what: 'goal', ref: 'G1' }, { what: 'file', ref: 'src/a.js' }] }), null)
  const text = jsonl(
    { seq: 1, kind: 'recomposed', node: 'api', asker: 'api/a', cause: { kind: 'premise_mismatch', key: 'k', names: ['api/a', 'src/b.js'] } },
    { seq: 2, kind: 'parked', node: 'api/a', return: 'needs_respec', line: ['premise_mismatch', 'api/a', 'src/b.js'].join('\u0000') },
    { seq: 3, kind: 'escalated', node: 'api/a', reason: 'unmet', line: ['premise_mismatch', 'api/a', 'src/b.js'].join('\u0000') },
    { seq: 4, kind: 'recomposed', node: 'api', asker: 'api', cause: { kind: 'goal', key: 'g', names: ['api', 'goal:G1', 'src/a.js'] } },
    { seq: 5, kind: 'reopened', node: 'api', asker: 'api/a', line: ['decompose', 'api/a'].join('\u0000') },
    { seq: 6, kind: 'message', node: 'api', msg: 'needs_context', payload: { node: 'api/a', text: 'where?' } },
    { seq: 7, kind: 'parked', node: 'api/a', return: 'needs_decision' },
  )
  const once = eventsRewrite(text, new Set(['api']))
  const [r, park, unmet, g, reopened, msg, other] = parse(once.text)
  assert.deepEqual(r.cause, { ...now, key: 'k' })
  assert.deepEqual([park.line, unmet.line], [lineOf(now), lineOf(now)])
  assert.deepEqual(g.cause, { ...goal, key: 'g' })
  assert.equal(reopened.line, lineOf(causeOf(requestOf('api/a', { kind: 'does_not_fit' }), null)))
  assert.deepEqual([msg.msg, msg.payload], ['request', { node: 'api/a', kind: 'ground', names: [], tried: '', text: 'where?' }])
  assert.deepEqual(other, parse(text)[6])
  assert.deepEqual([once.recomposed, once.lines, once.messages], [2, 3, 1])
  assert.equal(eventsRewrite(once.text, new Set(['api'])).changed, 0)
})

test('a step keyed by an old status is keyed by its kind, but two that would meet are kept as they were', () => {
  const step = (key) => ({ kind: 'step', key, value: 1 })
  const text = jsonl(step('plan:p:answer:p/x:premise_mismatch:7'), step('tree:p:answer:p/x:needs_context:7:retry:9'),
    step('plan:p:answer:p/y:decompose:3'), step('plan:p:answer:p/y:unsplittable:3'), step('recompose-from:.:a:verify_finding:4'), step('plan:p:write:2:0'))
  const out = stateRewrite(text)
  assert.deepEqual(parse(out.text).map((e) => e.key), ['plan:p:answer:p/x:premise:7', 'tree:p:answer:p/x:ground:7:retry:9',
    'plan:p:answer:p/y:decompose:3', 'plan:p:answer:p/y:unsplittable:3', 'recompose-from:.:a:finding:4', 'plan:p:write:2:0'])
  assert.deepEqual([out.moved, out.kept], [3, ['plan:p:answer:p/y:decompose:3', 'plan:p:answer:p/y:unsplittable:3']])
  assert.equal(stateRewrite(out.text).moved, 0)
})

test("a producer's stored return reads as a request of the kind its status was; any other is left", () => {
  assert.deepEqual(returnNow({ status: 'unsplittable', text: 't', concerns: [] }), { status: 'request', kind: 'does_not_fit', names: [], tried: '', text: 't', concerns: [] })
  assert.equal(returnNow({ status: 'done', text: 't' }), null)
  assert.equal(returnNow(returnNow({ status: 'needs_context', text: 't' })), null)
})
