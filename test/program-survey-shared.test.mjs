// test/program-survey-shared.test.mjs — pins how the surveys of one run share their topics: one plans
// at a time, a later plan sees the earlier ones' topics, a topic taken is not searched again and its
// items reach the survey that took it, and one its survey recorded nothing for is searched by the taker.
//
// Design: docs/DESIGN.md#survey.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fnv1a } from '../lib/plan-digest.mjs'
import { scoped } from '../lib/programs/common.mjs'
import { survey } from '../lib/programs/survey.mjs'
import {
  FILE, TOPIC, CLAIM, ARGS, plan, behaviour, anchoredUnit, judgeOut, topicSearch, rigFor, cov,
} from './harness/survey-world.mjs'

const A = 'survey:a'
const B = 'survey:b'
/** The board id of the topic `key` the survey scoped `scope` planned. */
const idOf = (scope, key) => 'T' + fnv1a(scoped({}, scope).prefix + '/' + key).slice(0, 8)
const under = (scope, script) => Object.fromEntries(Object.entries(script).map(([k, v]) => {
  const [role, node, thread] = k.split('|')
  return [role + '|' + node + '|' + scope + '/' + thread, v]
}))
const threadsOf = (rig, scope) => rig.calls.map((c) => c.thread.key).filter((k) => k.startsWith(scope + '/'))
const claimsOf = (result) => result.items.map((it) => it.topic)

/** Survey a plans and searches the loader; its judge records CLAIM, or fails when `judgeFails`. */
const aScript = ({ judgeFails = false } = {}) => under(A, {
  'analyst||plan': [{ output: plan() }],
  ...topicSearch('loader', [[FILE.loader, 7]]),
  'analyst||judge:1': judgeFails
    ? [{ status: 'failed', cause: 'host_error' }]
    : [{ output: judgeOut({ items: [behaviour('loader', CLAIM)], units: [anchoredUnit('loader')] }) }],
})
/** Survey b plans the store and takes whatever `taken` names. */
const bScript = (taken, extra = {}) => under(B, {
  'analyst||plan': [{ output: { ...plan({ topics: [TOPIC.store] }), taken } }],
  ...topicSearch('store', [[FILE.store, 9]]),
  'analyst||judge:1': [{ output: judgeOut({ items: [behaviour('store', 'CLAIM-store writes at line 9', 9)], units: [anchoredUnit('store')] }) }],
  ...extra,
})

test("a later survey's plan sees the earlier one's topics, takes one, and does not search it again", async (t) => {
  const id = idOf(A, 'loader')
  const rig = rigFor(t, { ...aScript(), ...bScript([id]) })
  await survey(scoped(rig.ctx, A), ARGS())
  const result = await survey(scoped(rig.ctx, B), ARGS())

  const brief = rig.calls.find((c) => c.thread.key === B + '/plan').brief
  assert.ok(brief.includes(id) && brief.includes(TOPIC.loader.find), 'the plan reads the earlier topic by its id')
  assert.ok(!threadsOf(rig, B).includes(B + '/scout:loader'), 'the topic taken is not searched again')
  assert.deepEqual(claimsOf(result).sort(), ['loader', 'store'], "the taken topic's item reaches the taker")
  assert.ok(cov(result).declared.some((l) => l.includes('taken from other surveys') && l.includes(id)))
})

test('surveys started together plan one at a time, and the taker waits for the topic it took', async (t) => {
  const id = idOf(A, 'loader')
  const rig = rigFor(t, { ...aScript(), ...bScript([id]) })
  const [, result] = await Promise.all([survey(scoped(rig.ctx, A), ARGS()), survey(scoped(rig.ctx, B), ARGS())])

  const keys = rig.calls.map((c) => c.thread.key)
  assert.ok(keys.indexOf(B + '/plan') > keys.indexOf(A + '/plan'), "b's plan follows a's")
  assert.ok(rig.calls.find((c) => c.thread.key === B + '/plan').brief.includes(id), "b's plan saw a's topic")
  assert.ok(claimsOf(result).includes('loader'), "the taker waited for the topic's items")
})

test('a topic its survey recorded nothing for is searched by the survey that took it', async (t) => {
  const id = idOf(A, 'loader')
  const rig = rigFor(t, {
    ...aScript({ judgeFails: true }),
    ...bScript([id], {
      ...topicSearch('loader', [[FILE.loader, 7]]),
      'analyst||judge:taken.1': [{ output: judgeOut({ items: [behaviour('loader', CLAIM)], units: [anchoredUnit('loader')] }) }],
    }),
  })
  await survey(scoped(rig.ctx, A), ARGS())
  const result = await survey(scoped(rig.ctx, B), ARGS())

  assert.ok(threadsOf(rig, B).includes(B + '/scout:loader'), 'the taker searched it')
  assert.ok(claimsOf(result).includes('loader'))
  assert.ok(result.topics.some((tp) => tp.key === 'loader'))
})

test('an id the plan names that no earlier survey planned takes nothing, and says so', async (t) => {
  const rig = rigFor(t, bScript(['Tdeadbeef']))
  const result = await survey(scoped(rig.ctx, B), ARGS())
  assert.deepEqual(claimsOf(result), ['store'])
  assert.ok(cov(result).declared.some((l) => l.includes('Tdeadbeef')))
})
