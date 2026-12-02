// test/fast/adopted-drift.test.mjs — which adopted records still owe their marks, and the marks
// each one's files make, tagged with the record and the ranges of its commits.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { adoptedMarks, adoptedUnmarked } from '../../lib/boundaries/execution.mjs'
import { deriveStatus, liveNodes } from '../../lib/tree.mjs'

const NODES = [
  { id: '.', kind: 'composite', title: 'root' },
  { id: 'a', kind: 'leaf', title: 'a', rigor: 'tdd', expects: ['src/api.mjs'] },
  { id: 'p', kind: 'leaf', title: 'p', rigor: 'tdd', expects: ['src/api.mjs'], provides: [{ name: 'api', paths: ['src/api.mjs'] }] },
  { id: 'b', kind: 'leaf', title: 'b', rigor: 'tdd', expects: ['src/b.mjs'], consumes: [{ name: 'api', paths: ['src/api.mjs'] }] },
  { id: 'm', kind: 'leaf', title: 'm', rigor: 'tdd', expects: ['src/m.mjs'], consumes: [{ name: 'api', paths: ['src/api.mjs'] }] },
]
function treeOf(events = []) {
  const nodes = liveNodes(NODES.map((node, i) => ({ kind: 'node', node, seq: i + 1 })))
  const ev = events.map((e, i) => ({ execution: '', ...e, seq: e.seq ?? NODES.length + i + 1 }))
  return { nodes, events: ev, status: deriveStatus(nodes, ev) }
}

test("a merged record with by and every outside record owe their marks, oldest first; agentics' own merges do not", () => {
  const events = [
    { kind: 'outside', node: '.', commits: ['c2'], by: 'user', seq: 20 },
    { kind: 'merged', node: 'a', commits: ['c1'], by: 'terminal', seq: 10 },
    { kind: 'merged', node: 'p', head_sha: 'h', seq: 11 },
    { kind: 'merged', node: 'm', by: '', seq: 12 },
    { kind: 'noted', node: 'b', by: 'user', seq: 13 },
  ]
  assert.deepEqual(adoptedUnmarked(events).map((e) => e.seq), [10, 20])
})

test("a mark naming the record's seq covers it; a merge-batch's mark covers no adopted record", () => {
  const events = [
    { kind: 'merged', node: 'a', commits: ['c1'], by: 'user', seq: 10 }, { kind: 'outside', node: '.', commits: ['c2'], by: 'user', seq: 11 },
    { kind: 'marked', node: 'b', source: 'adopted', files: ['src/api.mjs'], ranges: [], adopted_seq: 10, seq: 30 },
    { kind: 'marked', node: 'b', source: 'merge', files: ['src/api.mjs'], ranges: [], seq: 31 },
  ]
  assert.deepEqual(adoptedUnmarked(events).map((e) => e.seq), [11])
})

test("an adopted record's files mark the consumers not yet merged, each mark carrying the record's seq and its commits' ranges", () => {
  const tree = treeOf([{ kind: 'merged', node: 'm', into: 'x', merged_sha: 's', head_sha: 'h', seq: 9 }])
  const rec = { kind: 'merged', node: 'a', commits: ['c1', 'c2'], by: 'user', seq: 10 }
  assert.deepEqual(adoptedMarks(tree, [rec], () => ['src/api.mjs', 'README.md']).map((r) => r.fields), [
    { node: 'b', source: 'adopted', files: ['src/api.mjs'], ranges: [['c1^', 'c1'], ['c2^', 'c2']], contract: 'api', adopted_seq: 10 },
  ])
})

test("a contract the adopted leaf provides is the change its consumers were planned against: no mark", () => {
  const rec = { kind: 'merged', node: 'p', commits: ['c1'], by: 'user', seq: 10 }
  assert.deepEqual(adoptedMarks(treeOf(), [rec], () => ['src/api.mjs']), [])
})

test("each record's own files make its marks: filesOf is asked per record and the marks are not pooled", () => {
  const recs = [{ kind: 'outside', node: '.', commits: ['c1'], by: 'user', seq: 10 }, { kind: 'outside', node: '.', commits: ['c2'], by: 'user', seq: 11 }]
  const marks = adoptedMarks(treeOf(), recs, (r) => (r.seq === 10 ? ['src/api.mjs'] : ['src/other.mjs']))
  assert.deepEqual(marks.map((r) => [r.fields.node, r.fields.adopted_seq]).sort(), [['b', 10], ['m', 10]])
})
