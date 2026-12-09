// test/fast/live-activity.test.mjs — pins which running call a node's `live` shows
// (lib/status.mjs `liveActivity`): its own calls, and for a folder the calls its design owns.
//
// Design: docs/DESIGN.md#live-activity.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { liveActivity } from '../../lib/status.mjs'

const dispatched = (seq, dispatch, node, thread) => ({ kind: 'dispatched', seq, execution: 'x1', dispatch, node, thread, role: 'ruler' })
const activity = (turns) => ({ turns, tool: { name: 'Grep', target: 'x' }, at: '2026-12-05T08:00:00.000Z' })
const reading = (running) => (d) => (running[d.dispatch] === undefined ? null : running[d.dispatch])

test("a folder shows a running call its design owns, though the call names no node", () => {
  const events = [dispatched(1, 'probe-a', '', 'probe:a:3/locate'), dispatched(2, 'impl-a-x', 'a/x', 'producer:a/x')]
  const live = liveActivity(events, 'a', reading({ 'probe-a': activity(4) }))
  assert.deepEqual(live, { dispatch: 'probe-a', role: 'ruler', ...activity(4) })
  assert.equal(liveActivity(events, 'b', reading({ 'probe-a': activity(4) })), null, "another folder's call is not this one's")
})

test('the newest call still running wins over a newer one that returned', () => {
  const events = [dispatched(1, 'survey-a', '', 'survey:a:write:1/scout:x'), dispatched(2, 'planner-a', 'a', 'planner:a')]
  assert.equal(liveActivity(events, 'a', reading({ 'survey-a': activity(2) })).dispatch, 'survey-a')
  assert.equal(liveActivity(events, 'a', reading({ 'survey-a': activity(2), 'planner-a': activity(9) })).dispatch, 'planner-a')
  assert.equal(liveActivity(events, 'a', reading({})), null)
})
