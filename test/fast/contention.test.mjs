// test/fast/contention.test.mjs — where two folders' work meets at a merge, which code merges
// without a ruling, and which conflicts go back to their producer.
//
// What is pinned here:
//
//   contentionOf        an overlap with another folder's leaf, a path another folder's leaf expects,
//                       never a leaf of the same folder, an ordered one, one of the unit's cycle, one
//                       merged where the two meet
//   mergedWhereTheyMeet the ancestor just below the lowest common ancestor, groups passed over
//   meetsAt             the folder where two leaves' work meets
//   overlapRecords      one record on each leaf per pair, the paths they share
//   rebaseDue           a leaf whose executor can conclude a merge, of a cycle its tip, and not
//                       again after a rebase that failed
//
// Design: docs/DESIGN.md#the-judge.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { contentionOf, meetsAt, mergedWhereTheyMeet, overlapRecords, rebaseDue } from '../../lib/contention.mjs'
import { deriveStatus, liveNodes } from '../../lib/tree.mjs'

const leaf = (id, extra = {}) => ({ id, kind: 'leaf', title: 'do ' + id, rigor: 'tdd', expects: [], ...extra })
const folder = (id, extra = {}) => ({ id, kind: 'composite', title: 'folder ' + id, ...extra })

/** An effort in memory: nodes, then events, one seq each in that order. */
function effort(nodeList, eventList = []) {
  const nodes = liveNodes(nodeList.map((node, i) => ({ kind: 'node', node, seq: i + 1 })))
  const events = eventList.map((e, i) => ({ ...e, seq: nodeList.length + i + 1 }))
  return { nodes, events, status: deriveStatus(nodes, events) }
}

/** Git as contentionOf reads it: each leaf's net diff from a table. */
const reads = (nets) => ({ netOf: (id) => nets[id] || [] })

const TWO_FOLDERS = [folder('.'), folder('x'), leaf('x/a'), folder('y'), leaf('y/b', { expects: ['src/shared.js', 'src/b.js'] }), leaf('y/c')]

test('a path the unit changed that another folder\'s leaf changed is an overlap; one it only expects is a folder fact', () => {
  const tree = effort(TWO_FOLDERS)
  const facts = contentionOf(tree, 'x/a', { net: ['src/shared.js', 'src/b.js', 'src/a.js'], ...reads({ 'y/b': ['src/shared.js'] }) })
  assert.deepEqual(facts, [
    { node: 'y/b', kind: 'overlap', paths: ['src/shared.js'] },
    { node: 'y/b', kind: 'folder', paths: ['src/b.js'] },
  ])
})

test('a leaf of the same folder is no fact: the merge into that folder already serializes the two', () => {
  const tree = effort([folder('.'), leaf('a'), leaf('b', { expects: ['src/x.js'] })])
  assert.deepEqual(contentionOf(tree, 'a', { net: ['src/x.js'], ...reads({ b: ['src/x.js'] }) }), [])
})

test('an ordered leaf, a leaf of the unit\'s cycle, and a leaf merged where the two meet are no facts', () => {
  const nodes = [
    folder('.'), folder('x'), leaf('x/r', { rigor: 'tdd-pair', role: 'red' }), leaf('x/g', { rigor: 'tdd-pair', role: 'green', deps: ['x/r'] }),
    folder('y'), leaf('y/after', { deps: ['x'] }), folder('z'), leaf('z/done'),
  ]
  const net = ['src/s.js']
  const all = { 'x/r': net, 'y/after': net, 'z/done': net }
  assert.deepEqual(contentionOf(effort(nodes), 'x/g', { net, ...reads(all) }).map((f) => f.node), ['z/done'])
  const merged = effort(nodes, [{ kind: 'merged', node: 'z/done' }, { kind: 'merged', node: 'z' }])
  assert.deepEqual(contentionOf(merged, 'x/g', { net, ...reads(all) }), [], 'z merged up to the root, where x meets it')
  const leafOnly = effort(nodes, [{ kind: 'merged', node: 'z/done' }])
  assert.deepEqual(contentionOf(leafOnly, 'x/g', { net, ...reads(all) }).map((f) => f.node), ['z/done'], 'merged into its folder is not yet where they meet')
})

test('two leaves meet where their branches join, groups passed over', () => {
  const nodes = [folder('.'), folder('x'), { id: 'x/g', kind: 'group', title: 'g' }, leaf('x/g/a'), folder('y'), leaf('y/b')]
  const tree = effort(nodes, [{ kind: 'merged', node: 'y/b' }])
  assert.equal(mergedWhereTheyMeet(tree, 'x/g/a', 'y/b'), false, 'y/b merged into y, which has not merged into the root')
  const up = effort([folder('.'), folder('x'), leaf('x/a'), folder('y'), leaf('y/b')], [{ kind: 'merged', node: 'y/b' }, { kind: 'merged', node: 'y' }])
  assert.equal(mergedWhereTheyMeet(up, 'x/a', 'y/b'), true)
  assert.equal(meetsAt(tree.nodes, 'x/g/a', 'y/b'), '.')
  assert.equal(meetsAt(effort([folder('.'), folder('x'), folder('x/p'), leaf('x/p/a'), folder('x/q'), leaf('x/q/b')]).nodes, 'x/p/a', 'x/q/b'), 'x')
})

test('a shared merge is recorded on both leaves once per pair, with every path they share', () => {
  const facts = [{ node: 'y/b', kind: 'overlap', paths: ['src/s.js'] }, { node: 'y/b', kind: 'folder', paths: ['src/b.js'] }]
  assert.deepEqual(overlapRecords('x/a', 'H', facts).map((r) => r.fields), [
    { node: 'x/a', with: 'y/b', paths: ['src/b.js', 'src/s.js'], head_sha: 'H' },
    { node: 'y/b', with: 'x/a', paths: ['src/b.js', 'src/s.js'], head_sha: 'H' },
  ])
})

test('a conflict goes back as a rebase only to a leaf whose executor can conclude a merge, of a cycle its tip, and not again after a rebase that failed', () => {
  const tree = effort([
    folder('.'), leaf('a'), leaf('t', { rigor: 'tests-only' }),
    leaf('r', { rigor: 'tdd-pair', role: 'red' }), leaf('g', { rigor: 'tdd-pair', role: 'green', deps: ['r'] }),
  ])
  assert.equal(rebaseDue(tree, 'a', 'H1', ['src/x.js']), true)
  assert.equal(rebaseDue(tree, 't', 'H1', ['test/x.test.js']), false, 'a test-author has no shell to conclude a merge')
  assert.equal(rebaseDue(tree, 'g', 'H1', ['src/x.js']), true, 'a cycle merges through its tip, whose implementer writes its code')
  assert.equal(rebaseDue(tree, 'g', 'H1', ['src/x.js', 'test/x.test.js']), true, 'its rebase round may write the conflicted test file too')
  assert.equal(rebaseDue(tree, 'r', 'H1', ['test/x.test.js']), false, 'the red is no tip and has no shell')
  const sent = { ...tree, events: [{ kind: 'message', node: 'a', msg: 'rebase', thread: 'producer:a', payload: { paths: ['src/x.js'] }, guard: { kind: 'rebase', key: 'src/x.js', at: 'H1' }, seq: 9 }] }
  assert.equal(rebaseDue(sent, 'a', 'H1', ['src/x.js']), true, 'the same head again is a replay')
  assert.equal(rebaseDue(sent, 'a', 'H2', ['src/x.js']), false, 'the same paths at the rebased head: the remedy failed')
  assert.equal(rebaseDue(sent, 'a', 'H2', ['src/y.js']), true, 'a new conflict is a new rebase')
})
