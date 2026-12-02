// lib/contention.mjs — where two folders' work meets before either has merged: the paths a unit
// about to merge shares with another folder's leaf, which code merges without a ruling and hands to
// the review of the folder where the two meet, and whether a conflict goes back to its producer.
//
// Design: docs/DESIGN.md#the-judge.
//
// Inside one folder merge-batch already serializes: a later unit merges on top of an earlier one and
// the fast suite measures the combination. Two folders meet only when both have merged up to where
// their branches join, so that is what a fact is about: a path a unit changed that a leaf of another
// folder changed too (`overlap`), or expects to change (`folder`), while that leaf's work has not
// reached where the two meet. Code takes "resolve" for every one: a replay over the recorded rulings
// found no ruling of wait or replan (docs/DESIGN.md#l3--separate-judges).

import { ordered } from './atomicity.mjs'
import { ancestorsOf, inPaths } from './store.mjs'
import { voidedAt } from './keys.mjs'
import { cycleOf, executorRole, isTip, ownerOf } from './tree.mjs'

const list = (v) => (Array.isArray(v) ? v : [])

/** Pure. The chain of `id` and the ancestors that have a branch: groups are passed over. */
const chainOf = (nodes, id) => [id, ...ancestorsOf(id).filter((a) => (nodes.get(a) || {}).kind !== 'group')]

/** Pure. The folder where the work of `a` and `b` meets: their lowest common ancestor that has a branch. */
export function meetsAt(nodes, a, b) {
  const theirs = chainOf(nodes, b)
  return chainOf(nodes, a).find((x) => x !== a && x !== b && theirs.includes(x)) || ''
}

/**
 * Pure. Whether `other`'s work has merged where it meets `id`'s: its ancestor just below their
 * lowest common ancestor, groups passed over (they have no branch), has merged.
 */
export function mergedWhereTheyMeet({ nodes, status }, id, other) {
  const up = chainOf(nodes, id)
  const chain = chainOf(nodes, other)
  const at = chain.indexOf(up.find((x) => chain.includes(x)))
  return at > 0 && ['merged', 'landed'].includes((status.get(chain[at - 1]) || {}).status)
}

/**
 * Pure. The contention facts of merge unit `id` (a leaf outside a cycle, or a cycle by its last
 * member), `{node, kind, paths}` per other leaf: against every leaf of another folder, outside the
 * unit's cycle, that no dependency orders with it and whose work has not merged where the two meet.
 * A path that leaf's own net diff holds is an `overlap`; one it only expects is `folder`.
 *
 * @param {{nodes: Map, status: Map}} tree
 * @param {string} id
 * @param {{net: string[], netOf: (id: string) => string[]}} reads
 */
export function contentionOf(tree, id, { net, netOf }) {
  const { nodes } = tree
  const cycle = cycleOf(nodes, id)
  const folder = ownerOf(nodes, cycle[0] || id)
  const out = []
  for (const other of nodes.values()) {
    const o = other.id
    if (other.kind !== 'leaf' || o === id || cycle.includes(o) || ownerOf(nodes, o) === folder) continue
    if (ordered(nodes, id, o) || mergedWhereTheyMeet(tree, id, o)) continue
    const theirs = new Set(netOf(o))
    const overlap = net.filter((p) => theirs.has(p))
    const expected = net.filter((p) => !theirs.has(p) && inPaths(other.expects, p))
    if (overlap.length) out.push({ node: o, kind: 'overlap', paths: overlap })
    if (expected.length) out.push({ node: o, kind: 'folder', paths: expected })
  }
  return out
}

/**
 * Pure. The `overlap` records of unit `id` merged at `head` with its facts: one on each of the two
 * leaves per other leaf, naming the other and the paths they share — "merged without a ruling".
 */
export function overlapRecords(id, head, facts) {
  const by = new Map()
  for (const f of list(facts)) by.set(f.node, [...new Set([...(by.get(f.node) || []), ...list(f.paths)])].sort())
  return [...by].flatMap(([other, paths]) => [
    { kind: 'overlap', fields: { node: id, with: other, paths, head_sha: head } },
    { kind: 'overlap', fields: { node: other, with: id, paths, head_sha: head } },
  ])
}

/**
 * Pure. Whether a conflict of leaf unit `id` at `head` on `paths` goes back to its producer as a
 * rebase round: a leaf whose executor has a shell to conclude a merge — of a cycle, its tip, whose
 * rebase round may write the conflicting paths — and no rebase on the same paths sent at an earlier
 * head since its loop was last voided: that remedy failed, and the conflict is the user's until their
 * retry asks again.
 */
export function rebaseDue({ nodes, events }, id, head, paths) {
  const leaf = nodes.get(id)
  if (!leaf || leaf.kind !== 'leaf' || executorRole(leaf) !== 'implementer' || !isTip(nodes, id)) return false
  const since = voidedAt(nodes, events, id, 'loop')
  return !list(events).some((e) => e.kind === 'message' && e.msg === 'rebase' && e.node === id && e.seq > since &&
    (e.guard || {}).at !== head && list(paths).every((p) => list(e.payload && e.payload.paths).includes(p)))
}
