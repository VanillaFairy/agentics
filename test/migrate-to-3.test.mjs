// test/migrate-to-3.test.mjs — tools/migrate-to-3.mjs: every release names what it voids and a retry
// the stop it answered; a folder's latest plan generation takes its bare basis; a survey the new key
// finds is carried, one no plan needs is said so, and one it cannot carry is shown with its cost; a
// dry run writes nothing, `--yes` rewrites and stamps the store, a second run writes nothing, and a
// store at another version than 2 is refused.
//
// Design: docs/DESIGN.md#migrations.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { eventsRewrite, stateRewrite, surveysOf } from '../tools/migrate-to-3.mjs'

const TOOL = fileURLToPath(new URL('../tools/migrate-to-3.mjs', import.meta.url))
const jsonl = (records) => records.map((r) => JSON.stringify(r)).join('\n') + '\n'
const parse = (text) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l))
const rev = (id, seq, rest = {}) => ({ kind: 'node', node: { id, title: 'T ' + id, intent: 'I ' + id, ground_known: false, ...rest }, seq })

test('a retry names the stop it answered and what that voids; any other release what its reason voids', () => {
  const events = [
    { kind: 'escalated', node: 'a', reason: 'fails_full_suite', seq: 2 },
    { kind: 'replanned', node: 'a', reason: 'retry_escalated', by: 'session', seq: 3 },
    { kind: 'parked', node: 'b', return: 'contract_drift', seq: 4 },
    { kind: 'replanned', node: 'b', reason: 'retry_escalated', by: 'session', seq: 5 },
    { kind: 'escalated', node: 'c', reason: 'blocked', seq: 6 },
    { kind: 'replanned', node: 'c', reason: 'retry_escalated', by: 'run', item: 6, seq: 7 },
    { kind: 'replanned', node: 'c', reason: 'retry_escalated', by: 'session', seq: 8 },
    { kind: 'replanned', node: 'd', reason: 'compiled', by: 'compile', seq: 9 },
    { kind: 'replanned', node: 'd', reason: 'answered', by: 'compile', seq: 10 },
    { kind: 'replanned', node: 'e', reason: 'retry_escalated', by: 'session', stop: 1, voids: ['step'], seq: 11 },
  ]
  const text = jsonl(events) + 'not json\n'
  const out = eventsRewrite(text, [])
  const got = parse(out.text.split('\n').slice(0, -2).join('\n'))
  const of = (seq) => got.find((e) => e.seq === seq)
  assert.deepEqual([of(3).stop, of(3).voids], [2, ['batch', 'measure']])
  assert.deepEqual([of(5).stop, of(5).voids], [4, []], 'a park voids nothing')
  assert.deepEqual([of(7).stop, of(7).voids, 'item' in of(7)], [6, ['step', 'measure'], false], "the run's item becomes the stop")
  assert.deepEqual([of(8).stop, of(8).voids], [0, []], 'the stop was released already: nothing behind it')
  assert.equal(of(9).voids.length, 6, 'a revision voids every class')
  assert.deepEqual([of(10).voids, 'stop' in of(10)], [[], false])
  assert.equal(out.text.split('\n')[9], text.split('\n')[9], 'a line already keyed is kept byte for byte')
  assert.ok(out.text.includes('\nnot json\n'), 'an unreadable line is kept')
  assert.deepEqual([out.retries, out.nothing, out.releases], [3, 1, 2])
})

test('a stop a revision or an item_closed released is behind no later retry', () => {
  const events = [
    { kind: 'escalated', node: 'a', reason: 'blocked', seq: 2 },
    { kind: 'item_closed', node: 'a', item: 2, seq: 3 },
    { kind: 'replanned', node: 'a', reason: 'retry_escalated', by: 'session', seq: 4 },
    { kind: 'escalated', node: 'b', reason: 'blocked', seq: 5 },
    { kind: 'replanned', node: 'b', reason: 'retry_escalated', by: 'session', seq: 7 },
  ]
  const got = parse(eventsRewrite(jsonl(events), [rev('b', 6)]).text)
  assert.deepEqual(got.filter((e) => e.kind === 'replanned').map((e) => [e.node, e.stop, e.voids]), [['a', 0, []], ['b', 0, []]])
})

test("a folder's latest plan generation takes the bare basis, every earlier one is set aside, and no other key moves", () => {
  const step = (key, seq) => ({ kind: 'step', key, value: seq, seq })
  const lines = [
    step('plan:p:write:5:0', 10), step('tree:p:write:5:0', 11), step('survey:p:write:5:0/plan', 12), step('inherited:p:write:5:0', 13),
    step('plan:p:write:5:0:cleared:20', 21), step('tree:p:write:5:0:cleared:20', 22), step('survey:p:write:5:0:cleared:20/plan', 23),
    step('plan:p:write:5:0:cleared:30', 31), step('since:p:write:5:0:cleared:30', 32),
    step('plan:q/r:edited:40:cleared:41', 42), step('plan:s:write:7:0', 50), step('check:p:3', 51),
    { kind: 'returned', dispatch: 'd', seq: 52 },
  ]
  const out = stateRewrite(jsonl(lines))
  const keys = parse(out.text).filter((e) => e.kind === 'step').map((e) => e.key)
  assert.deepEqual(keys, [
    'plan:p:write:5:0:was:0', 'tree:p:write:5:0:was:0', 'survey:p:write:5:0/plan', 'inherited:p:write:5:0',
    'plan:p:write:5:0:was:20', 'tree:p:write:5:0:was:20', 'survey:p:write:5:0:cleared:20/plan',
    'plan:p:write:5:0', 'since:p:write:5:0',
    'plan:q/r:edited:40', 'plan:s:write:7:0', 'check:p:3',
  ])
  assert.deepEqual([out.bases, out.moved], [2, 7])
})

test('a survey the new key finds is carried, one no plan needs again is said so, and one it cannot carry shows its cost', () => {
  const step = (key, seq) => ({ kind: 'step', key, value: {}, seq })
  const call = (dispatch, thread, usd, seq) => [{ kind: 'dispatched', dispatch, thread, seq }, { kind: 'returned', dispatch, status: 'returned', cost_usd: usd, seq: seq + 1 }]
  const records = [
    step('survey:a:write:3:0/plan', 10), step('survey:a:write:3:0/context:x', 11),
    step('survey:b:write:4:0/plan', 12), step('survey:b:write:4:0/context:y', 13),
    step('survey:c:write:6:0/plan', 14),
    step('survey:c:write:6:0:cleared:20/context:z', 21),
    ...call('d1', 'survey:c:write:6:0/plan', 1.25, 30).slice(1), ...call('d2', 'survey:c:write:6:0:cleared:20/plan', 2, 40).slice(1),
  ]
  const events = [call('d1', 'survey:c:write:6:0/plan', 1.25, 30)[0], call('d2', 'survey:c:write:6:0:cleared:20/plan', 2, 40)[0]]
  const revisions = [rev('a', 3), rev('a', 8, { decisions: ['D1'] }), rev('b', 4), rev('b', 9, { intent: 'grown' }), rev('b/x', 10), rev('c', 6)]
  const out = surveysOf(records, events, revisions)
  assert.deepEqual(out.carried.map((s) => s.folder), ['a'], 'a rewrite keeping the question keeps the key')
  assert.deepEqual(out.unneeded.map((s) => s.folder), ['b'], 'its question changed, but its plan holds tasks')
  assert.deepEqual(out.lost.map((s) => [s.folder, s.usd, s.generations, s.why]), [['c', 3.25, 2, 'its first generation never finished']])
})

/** A version 2 store directory with one effort holding a retry and a cleared plan generation. */
function v2Store(t, version = 2) {
  const store = mkdtempSync(join(tmpdir(), 'agentics-migrate-to-3-'))
  t.after(() => rmSync(store, { recursive: true, force: true }))
  const state = join(store, 'e1', '.state')
  mkdirSync(join(state, 'executions', 'x1'), { recursive: true })
  mkdirSync(join(store, '.state'), { recursive: true })
  writeFileSync(join(store, '.state', 'store.json'), JSON.stringify({ version }) + '\n')
  writeFileSync(join(state, 'nodes.jsonl'), jsonl([rev('p', 1)]))
  writeFileSync(join(state, 'events.jsonl'), jsonl([
    { kind: 'escalated', node: 'p', reason: 'spec_refused', seq: 5 },
    { kind: 'replanned', node: 'p', reason: 'retry_escalated', by: 'session', seq: 6 },
  ]))
  writeFileSync(join(state, 'executions', 'x1', 'state.jsonl'), jsonl([
    { kind: 'step', key: 'plan:p:write:1:0', value: 1, seq: 2 },
    { kind: 'step', key: 'plan:p:write:1:0:cleared:6', value: 3, seq: 7 },
    { kind: 'batch', target: '.', identity: 'i', seq: 8 },
  ]))
  return { store, state }
}
const run = (store, ...flags) => spawnSync(process.execPath, [TOOL, '--store', store, ...flags], { encoding: 'utf8' })

test('a dry run writes nothing; --yes re-keys, stamps the store, and a second run writes nothing', (t) => {
  const { store, state } = v2Store(t)
  const before = readFileSync(join(state, 'events.jsonl'), 'utf8')
  const dry = run(store)
  assert.equal(dry.status, 0, dry.stderr)
  const shown = JSON.parse(dry.stdout)
  assert.equal(shown.written, false)
  assert.deepEqual([shown.efforts[0].retries, shown.efforts[0].plans], [1, 1])
  assert.deepEqual(shown.efforts[0].not_carried.map((n) => [n.what, n.usd]), [['batch outcomes', 0]])
  assert.equal(readFileSync(join(state, 'events.jsonl'), 'utf8'), before)

  assert.equal(run(store, '--yes').status, 0)
  assert.deepEqual(JSON.parse(readFileSync(join(store, '.state', 'store.json'), 'utf8')), { version: 3 })
  const retry = parse(readFileSync(join(state, 'events.jsonl'), 'utf8'))[1]
  assert.deepEqual([retry.stop, retry.voids], [5, ['loop', 'step']])
  assert.deepEqual(parse(readFileSync(join(state, 'executions', 'x1', 'state.jsonl'), 'utf8')).map((e) => e.key).filter(Boolean),
    ['plan:p:write:1:0:was:0', 'plan:p:write:1:0'])
  const again = JSON.parse(run(store, '--yes').stdout)
  assert.deepEqual([again.from, again.efforts], [3, []], 'a store at 3 is left alone')
})

test('a store at another version than 2 is refused', (t) => {
  const { store } = v2Store(t, 1)
  const out = run(store)
  assert.equal(out.status, 1)
  assert.match(JSON.parse(out.stdout).refused[0].why, /version 1/)
})
