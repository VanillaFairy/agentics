// test/fast/reach.test.mjs — what a landing marks, which marks a leaf owes a read for, when a read
// stands, the state a read leaves and the lines a unit carries (lib/reach.mjs).

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { retryOf } from '../../lib/keys.mjs'
import { goneStands, groundLines, handedOf, keyStands, markRecord, marksOwed, reachOf, readDue, readState, shownOf } from '../../lib/reach.mjs'
import { deriveStatus, liveNodes } from '../../lib/tree.mjs'

const API = [{ name: 'api', paths: ['src/api/'] }]
const NODES = [
  { id: '.', kind: 'composite', title: 'root' },
  { id: 'p', kind: 'leaf', title: 'p', rigor: 'tdd', expects: ['src/api/a.mjs'], provides: API },
  { id: 'f', kind: 'composite', title: 'f', consumes: API },
  { id: 'f/b', kind: 'leaf', title: 'b', rigor: 'tdd', expects: ['src/b.mjs'], reads: ['src/api/a.mjs'] },
  { id: 'c', kind: 'leaf', title: 'c', rigor: 'tdd', expects: ['src/c.mjs'], consumes: API },
  { id: 'd', kind: 'design', title: 'd' },
]
function treeOf(events = [], nodes = NODES) {
  const live = liveNodes(nodes.map((node, i) => ({ kind: 'node', node, seq: i + 1 })))
  const ev = events.map((e, i) => ({ execution: '', ...e, seq: e.seq ?? 100 + i }))
  return { nodes: live, events: ev, status: deriveStatus(live, ev) }
}
const marked = (node, seq, files = ['src/api/a.mjs']) => ({ kind: 'marked', node, source: 'merge', files, ranges: [['a', 'b']], seq })
const read = (node, seq, rest = {}) => ({ kind: 'read', node, rev: 4, at: 'open', state: 'stands', key: [['src/api/a.mjs', 'b1']], listed: 2, seen: 1, seq, ...rest })

test('a landing marks each consumer of a path it touched, a stopped one too; one whose contract the landing provides is unmarked, never dropped', () => {
  const tree = treeOf([{ kind: 'parked', node: 'c', return: 'needs_design', seq: 50 }])
  const out = reachOf(tree, ['p'], ['src/api/a.mjs', 'README.md'])
  assert.deepEqual(out.marks, [], 'the provider landed the contract its consumers were planned against')
  assert.deepEqual(out.unmarked.map((m) => m.node).sort(), ['c', 'f'])
  const other = reachOf(tree, [], ['src/api/a.mjs'])
  assert.deepEqual(other.marks.map((m) => [m.node, m.contract, m.files]), [['f', 'api', ['src/api/a.mjs']], ['c', 'api', ['src/api/a.mjs']]])
  assert.equal(other.unexamined, 1, 'a design node with nothing to check against is counted, not passed')
})

test('a merged consumer is not marked', () => {
  const tree = treeOf([{ kind: 'merged', node: 'c', into: 'x', merged_sha: 's', head_sha: 'h', seq: 50 }])
  assert.deepEqual(reachOf(tree, [], ['src/api/a.mjs']).marks.map((m) => m.node), ['f'])
})

test('a mark records its source, its files once and sorted, and the ranges that hold the change; an unknown source is refused', () => {
  assert.deepEqual(markRecord({ node: 'c', contract: 'api', files: ['b', 'a', 'b'] }, 'merge', [['x', 'y']], { target: 'agentics/e' }),
    { kind: 'marked', fields: { node: 'c', source: 'merge', files: ['a', 'b'], ranges: [['x', 'y']], contract: 'api', target: 'agentics/e' } })
  assert.throws(() => markRecord({ node: 'c', files: [] }, 'spec', []))
})

test("a leaf owes the marks on it and on the folders above it, newer than its revision and its latest read of that revision", () => {
  const tree = treeOf([marked('f', 3), marked('f', 20), marked('c', 21), read('f/b', 22), marked('f', 23), read('f/b', 24, { rev: 1 })])
  const owed = marksOwed(tree, 'f/b')
  assert.equal(owed.rev, 4)
  assert.equal(owed.read.seq, 22, 'a read of another revision is not this plan\'s')
  assert.deepEqual(owed.marks.map((m) => m.seq), [23])
  assert.deepEqual(marksOwed(treeOf([marked('f', 3)]), 'f/b').marks, [], 'a plan written after the landing was written on its ground')
})

test('a read stands while what it saw is byte-equal: a later landing elsewhere only lengthens its list', () => {
  const tree = treeOf([marked('f', 20), read('f/b', 22), marked('f', 23, ['src/api/z.mjs'])])
  assert.equal(readDue(tree, 'f/b', () => new Map([['src/api/a.mjs', 'b1']])).due, false)
  assert.equal(readDue(tree, 'f/b', () => new Map([['src/api/a.mjs', 'b2']])).due, true)
  assert.equal(readDue(tree, 'f/b', () => new Map()).due, true, 'a file it saw now deleted is a change')
  assert.equal(readDue(treeOf([marked('f', 20)]), 'f/b', () => new Map()).due, true, 'a mark and no read')
  assert.equal(readDue(treeOf([marked('f', 20), read('f/b', 22)]), 'f/b', () => { throw new Error('no git without a mark after the read') }).due, false)
  assert.equal(keyStands([['x', 'deleted']], new Map()), true)
})

test('a gone read stands until a plan revises the leaf, a clearing answers it, or a later landing asks again', () => {
  const gone = read('f/b', 22, { state: 'gone', what: 'api.load' })
  assert.equal(goneStands(treeOf([marked('f', 20), gone]), 'f/b').seq, 22)
  assert.equal(goneStands(treeOf([marked('f', 20), gone, { kind: 'replanned', node: 'f/b', reason: 'retry_escalated', seq: 23 }]), 'f/b'), null)
  assert.equal(goneStands(treeOf([marked('f', 20), gone, marked('f', 23)]), 'f/b'), null)
  assert.equal(goneStands(treeOf([marked('f', 20), read('f/b', 22)]), 'f/b'), null, 'a read that stands moves nothing')
})

test('a retry of a contract_drift park voids the read: it is owed again over every mark, and the approval stands', () => {
  const park = { kind: 'parked', node: 'f/b', return: 'contract_drift', seq: 23 }
  const parked = [{ kind: 'dispatched', node: 'f/b', seq: 10 }, { kind: 'approved', node: 'f/b', head_sha: 'h', seq: 15 },
    marked('f', 20), read('f/b', 22, { state: 'gone', at: 'merge' }), park]
  const blobs = () => new Map([['src/api/a.mjs', 'b1']])
  assert.equal(readDue(treeOf(parked), 'f/b', blobs).due, false)
  const tree = treeOf([...parked, { kind: 'replanned', ...retryOf(treeOf(parked), 'f/b', 'session'), seq: 24 }])
  assert.equal(goneStands(tree, 'f/b'), null)
  const owed = readDue(tree, 'f/b', blobs)
  assert.equal(owed.due, true, 'asked again though what it saw is byte-equal')
  assert.deepEqual(owed.marks.map((m) => m.seq), [20])
  assert.equal(tree.status.get('f/b').status, 'approved')
})

test('a read is shown in full what the entry names, what its checks name and what a provider of its contract changed', () => {
  const entry = { reads: ['src/r/'], expects: ['src/e.mjs'], acceptance: [{ text: 't', check: 'node --test test/k.test.mjs' }] }
  const listed = ['src/r/x.mjs', 'src/e.mjs', 'test/k.test.mjs', 'src/p.mjs', 'src/far.mjs']
  assert.deepEqual(shownOf(entry, listed, ['src/p.mjs', 'src/not-listed.mjs']),
    { named: ['src/r/x.mjs', 'src/e.mjs'], shown: ['src/e.mjs', 'src/p.mjs', 'src/r/x.mjs', 'test/k.test.mjs'] })
})

test('a read that saw none of the changed files its entry names, or left the node out, is not read, whatever it returned', () => {
  assert.equal(readState({ state: 'gone' }, ['a'], ['b']), 'not_read')
  assert.equal(readState({ state: 'gone' }, ['a'], ['a']), 'gone')
  assert.equal(readState({ state: 'stands' }, [], []), 'stands', 'an entry naming no changed file has nothing it must have seen')
  assert.equal(readState(null, [], []), 'not_read')
  assert.equal(readState({ state: 'unaffected' }, [], []), 'not_read')
})

test('a read is handed whole only a file its brief shows only as created, and uncut', () => {
  const made = ['diff --git a/src/n.mjs b/src/n.mjs', 'new file mode 100644', 'index 0000000..abc1234', '--- /dev/null', '+++ b/src/n.mjs',
    '@@ -0,0 +1,2 @@', '+one', '+two'].join('\n')
  const moved = ['diff --git a/src/m.mjs b/src/m.mjs', 'index 1111111..2222222 100644', '--- a/src/m.mjs', '+++ b/src/m.mjs',
    '@@ -1 +1 @@', '-old', '+new'].join('\n')
  assert.deepEqual(handedOf(made + '\n' + moved + '\n'), ['src/n.mjs'], 'a changed file shows its hunks, not its text')
  assert.deepEqual(handedOf(made.split('\n').slice(0, -1).join('\n')), [], 'cut to fit the brief')
  assert.deepEqual(handedOf(made + '\n' + moved.replaceAll('m.mjs', 'n.mjs')), [], 'changed again by a later landing')
})

test('the lines a unit carries: shared paths, its read with what it saw, and marks no read covers', () => {
  const lines = groundLines(treeOf([
    { kind: 'overlap', node: 'c', with: 'f/b', paths: ['src/x.mjs'], head_sha: 'h', seq: 10 },
    marked('c', 20),
    { kind: 'read', node: 'c', rev: 5, at: 'open', state: 'cannot_tell', what: 'whether api.load still returns a list', listed: 3, seen: 2, seq: 21 },
    marked('c', 22, ['src/api/b.mjs', 'src/api/c.mjs']),
  ]), 'c')
  assert.deepEqual(lines, [
    'paths shared with f/b (src/x.mjs), merged without a ruling',
    'read at open, cannot tell (2 of 3 changed files seen): whether api.load still returns a list',
    'ground moved, not yet read (2 files)',
  ])
  const merged = groundLines(treeOf([marked('c', 20), { kind: 'merged', node: 'c', into: 'x', merged_sha: 's', head_sha: 'h', seq: 30 }]), 'c')
  assert.deepEqual(merged, ['measured at the merged head only: 1 changed files never read against it'])
  assert.deepEqual(groundLines(treeOf([]), 'c'), [], 'no landing reached it: no line, and never "unaffected"')
})
