// test/fast/items.test.mjs — lib/items.mjs: the one list of what is in front of the user, composed
// from the records; the release that voids nothing; the run's own next means, spent once.
//
// Design: docs/DESIGN.md#items.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ACCEPT, NEXT_MEANS, heldTasks, itemsOf, modeOf, retriesDue, vetoRows } from '../../lib/items.mjs'
import { againOf, againText, releasedAt, retryOf } from '../../lib/keys.mjs'
import { deriveStatus, normalizeNode } from '../../lib/tree.mjs'

const leaf = (id) => normalizeNode({ id, kind: 'leaf', title: id, rigor: 'trivial', expects: ['src/' + id + '.mjs'], decisions: ['D1'], seq: 1 })
const root = () => normalizeNode({ id: '.', kind: 'composite', title: 'root', seq: 1 })
const treeOf = (ids, events) => {
  const nodes = new Map([root(), ...ids.map(leaf)].map((n) => [n.id, n]))
  return { nodes, events, status: deriveStatus(nodes, events) }
}
const retriable = Object.keys(NEXT_MEANS).find((r) => NEXT_MEANS[r].includes('leaf'))

test('a stop is an item by its kind, open while it stands; an item_closed closes it and releases nothing on its node', () => {
  const events = [
    { kind: 'parked', node: 'a', return: 'needs_decision', question: 'which?', seq: 2 },
    { kind: 'escalated', node: 'b', reason: retriable, detail: 'boom', seq: 3 },
  ]
  const open = itemsOf(treeOf(['a', 'b'], events))
  assert.deepEqual(open.map((i) => [i.id, i.of, i.node]), [[2, 'question', 'a'], [3, 'failure', 'b']])
  assert.ok(open.every((i) => i.choices.length > 0), 'every item offers its choices')

  const closed = [...events, { kind: 'item_closed', item: 2, by: 'code', why: 'lifted', seq: 4 }]
  const t = treeOf(['a', 'b'], closed)
  assert.deepEqual(itemsOf(t).map((i) => i.id), [3])
  assert.notEqual(t.status.get('a').status, 'parked', 'the node no longer stands on the stop')
  assert.equal(releasedAt(t.nodes, t.events, 'a'), releasedAt(t.nodes, events, 'a'), 'closing the item is no release')
})

test('a stop newer than a merge is an item, and the retry names it; the retry leaves the merge standing', () => {
  const folder = normalizeNode({ id: 'f', kind: 'composite', title: 'f', author: 'planner', seq: 1 })
  const nodes = new Map([root(), folder, leaf('f/x')].map((n) => [n.id, n]))
  const events = [
    { kind: 'merged', node: 'f/x', seq: 2 }, { kind: 'merged', node: 'f', seq: 3 },
    { kind: 'escalated', node: 'f', reason: 'brief_too_large', detail: 'big', seq: 4 },
    { kind: 'escalated', node: 'f/x', reason: retriable, detail: 'boom', seq: 5 },
  ]
  const t = { nodes, events, status: deriveStatus(nodes, events) }
  assert.deepEqual(itemsOf(t).map((i) => [i.id, i.node]), [[4, 'f'], [5, 'f/x']])
  assert.equal(retryOf(t, 'f', 'session').stop, 4)
  const retried = [...events, { kind: 'replanned', node: 'f', reason: 'retry_escalated', seq: 6 }, { kind: 'replanned', node: 'f/x', reason: 'retry_escalated', seq: 7 }]
  const after = deriveStatus(nodes, retried)
  assert.deepEqual(['f', 'f/x'].map((id) => after.get(id).status), ['merged', 'merged'])
})

test("a failure's retry choice says what it runs again and what that cost last time, as the retry itself says it", () => {
  const events = [{ kind: 'escalated', node: 'a', reason: 'blocked', seq: 4 }, { kind: 'parked', node: 'b', return: 'needs_decision', seq: 5 }]
  const calls = [{ node: 'a', seq: 2, usd: 0.4, thread: 'producer:a' }, { node: 'b', seq: 3, usd: 1, thread: 'producer:b' }]
  const t = treeOf(['a', 'b'], events)
  const [question, failure] = itemsOf(t, [], calls)
  assert.equal(failure.choices[0], 'retry — runs again the step that failed, its measurement at that head; $0.40 last time (1 calls)')
  assert.equal(failure.choices[0], 'retry — ' + againText(againOf(t.nodes, t.events, 'a', events[0], calls)))
  assert.deepEqual(question.choices, itemsOf(t)[0].choices, 'a question offers no retry')

  const drift = [{ kind: 'parked', node: 'a', return: 'contract_drift', seq: 4 }]
  const d = treeOf(['a'], drift)
  const [retry, accept] = itemsOf(d).find((i) => i.node === 'a').choices
  assert.deepEqual([retry, accept], ['retry — ' + againText(againOf(d.nodes, d.events, 'a', drift[0], [])), ACCEPT], 'a contract_drift park offers retry and accept')
})

test("a spec_changed park of a folder its planner wrote is the run's to take up: no question, no choice; the user's folder's is a question", () => {
  const folder = (author) => normalizeNode({ id: 'f', kind: 'composite', title: 'f', author, seq: 1 })
  const events = [{ kind: 'parked', node: 'f', return: 'spec_changed', question: 'its entry hands it D2', seq: 2 }]
  const listed = (author) => {
    const nodes = new Map([root(), folder(author), leaf('f/x')].map((n) => [n.id, n]))
    return itemsOf({ nodes, events, status: deriveStatus(nodes, events) }).find((i) => i.node === 'f')
  }
  const run = listed('planner')
  assert.equal(run.of, 'planner')
  assert.deepEqual(run.choices, [], 'no answer of the user\'s closes it')
  assert.match(run.text, /next start hands f to its planner/)
  assert.equal(listed('you').of, 'question')
})

test('an item record is open until an item_closed names it, and the list leads with what holds work', () => {
  const events = [
    { kind: 'escalated', node: 'b', reason: 'brief_too_large', seq: 2 },
    { kind: 'item', node: '.', of: 'hold', text: 'Held on spend', choices: ['raise it'], opened_by: 'ceiling', seq: 3 },
  ]
  assert.deepEqual(itemsOf(treeOf(['b'], events)).map((i) => i.of), ['hold', 'failure'])
  const done = [...events, { kind: 'item_closed', item: 3, by: 'user', seq: 4 }]
  assert.deepEqual(itemsOf(treeOf(['b'], done)).map((i) => i.of), ['failure'])
})

test('a failure the run has a next means for is retried by the run once, and then reported', () => {
  const failed = [{ kind: 'escalated', node: 'a', reason: retriable, seq: 2 }]
  assert.deepEqual(retriesDue(treeOf(['a'], failed)).map(({ node, item, reason }) => ({ node, item, reason })), [{ node: 'a', item: 2, reason: retriable }])

  const retried = [...failed, { kind: 'replanned', node: 'a', reason: 'retry_escalated', by: 'run', stop: 2, voids: ['step'], seq: 3 },
    { kind: 'escalated', node: 'a', reason: retriable, seq: 4 }]
  assert.deepEqual(retriesDue(treeOf(['a'], retried)), [], 'the run spent its next means; the failure is reported')
  assert.equal(itemsOf(treeOf(['a'], retried))[0].tried, 1, 'the item says what was tried')

  const again = [...retried, { kind: 'replanned', node: 'a', reason: 'retry_escalated', by: 'session', stop: 4, voids: ['step'], seq: 5 },
    { kind: 'escalated', node: 'a', reason: retriable, seq: 6 }]
  assert.deepEqual(retriesDue(treeOf(['a'], again)).map((r) => r.item), [6], "a retry of the user's starts the count again")
})

test('a failure with no next means of the run is reported at once', () => {
  const kinds = ['brief_too_large', 'not_a_reason_any_table_names']
  for (const reason of kinds) {
    assert.deepEqual(retriesDue(treeOf(['a'], [{ kind: 'escalated', node: 'a', reason, seq: 2 }])), [], reason)
  }
  assert.deepEqual(retriesDue(treeOf(['a'], [{ kind: 'parked', node: 'a', return: 'needs_decision', seq: 2 }])), [], 'a question is never the run\'s')
})

test("a folder's own design failure is the run's to retry once too: its retry buys no survey again", () => {
  const due = retriesDue(treeOf([], [{ kind: 'escalated', node: '.', reason: 'review_not_converging', seq: 2 }]))
  assert.deepEqual(due.map((r) => [r.node, r.reason]), [['.', 'review_not_converging']])
  assert.deepEqual(retriesDue(treeOf([], [{ kind: 'escalated', node: '.', reason: 'brief_too_large', seq: 2 }])), [], 'only the user makes a brief smaller')
})

test('the mode is the latest the user said, overseen when none is on record', () => {
  assert.deepEqual(modeOf([]), { mode: 'overseen', recorded: false })
  const events = [{ kind: 'mode', mode: 'autonomous', by: 'session', seq: 1 }, { kind: 'mode', mode: 'overseen', by: 'session', seq: 2 }]
  assert.deepEqual(modeOf(events), { mode: 'overseen', recorded: true })
})

test('vetoRows lists, once, the approved rows the user did not answer, an old row as recorded before its version', () => {
  const ledger = [
    { kind: 'approved', folder: '.', seq: 3, plugin: '7.9.0', decisions: [{ id: 'D1', text: 'old' }] },
    { kind: 'approved', folder: '.', seq: 8, rules: ['decision_sources'], decisions: [
      { id: 'D1', text: 'old' }, { id: 'D2', text: 'theirs', source: 'answered' }, { id: 'D3', text: 'ours', source: 'chosen by the run' }] },
    { kind: 'approved', folder: '.', seq: 9, rules: ['decision_sources'], decisions: [{ id: 'D3', text: 'ours', source: 'chosen by the run' }] },
  ]
  const rows = vetoRows(ledger)
  assert.deepEqual(rows.map((r) => r.seq), [3, 8])
  assert.match(rows[0].text, /D1 \(recorded before 7\.9\.0\): old/)
  assert.match(rows[1].text, /D3 \(chosen by the run\): ours$/)
  const tree = { nodes: new Map(), status: new Map(), events: [{ kind: 'item_closed', item: 3, seq: 10 }] }
  assert.deepEqual(itemsOf(tree, ledger).map((i) => [i.id, i.of]), [[8, 'veto']])
})

test('heldTasks counts what "go on" would release: the unbuilt tasks beneath, and every task elsewhere waiting on them', () => {
  const nodes = new Map([
    ['.', { id: '.', kind: 'composite' }], ['a', { id: 'a', kind: 'composite' }], ['a/x', { id: 'a/x', kind: 'leaf' }],
    ['a/y', { id: 'a/y', kind: 'leaf' }], ['b', { id: 'b', kind: 'composite', deps: ['a'] }], ['b/z', { id: 'b/z', kind: 'leaf' }],
    ['c', { id: 'c', kind: 'leaf', deps: ['/b'] }], ['d', { id: 'd', kind: 'leaf' }],
  ])
  assert.deepEqual(heldTasks(nodes, new Map([['a/y', { status: 'merged' }]]), 'a'), ['a/x', 'b/z', 'c'])
  assert.equal(heldTasks(nodes, new Map(), '.').length, 5)
})

test('a criterion not met is a failure item in part D\'s words, each choice saying what it runs again and what that cost', () => {
  const unmet = { criterion: 'a works', evidence: 'red', tried: [], stands: [], decision: 'D2' }
  const events = [{ kind: 'escalated', node: 'a', reason: 'unmet', detail: 'x', unmet, seq: 4 }]
  const [item] = itemsOf(treeOf(['a'], events), [], [{ node: 'a', seq: 2, usd: 0.4, thread: 'producer:a' }])
  assert.equal(item.of, 'failure')
  assert.match(item.text, /^Not met: a works\. Evidence: red\./)
  assert.deepEqual(item.choices.map((c) => c.split(' — ')[0]), ['change the criterion', 'settle D2', 'hand it to me', 'drop it'])
  assert.match(item.choices[0], /; \$0\.40 last time \(1 calls\)$/)
  assert.equal(item.choices[3], 'drop it — runs nothing again')
})
