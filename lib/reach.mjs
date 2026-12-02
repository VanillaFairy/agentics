// lib/reach.mjs — what a landing reaches and who has read it since: the marks code writes on the
// nodes a change reaches, the read a marked leaf owes before its work is used, and the line each
// unit carries. A mark rules nothing; only a read does, and a unit nobody read never reads as fine.
//
// Design: docs/DESIGN.md#landing-and-drift.

import { voidedAt } from './keys.mjs'
import { ancestorsOf, inPaths } from './store.mjs'
import { childrenOf, subtreeOf } from './tree.mjs'

const list = (v) => (Array.isArray(v) ? v : [])
const latest = (entries, pred) => entries.reduce((found, e) => (pred(e) && (!found || e.seq > found.seq) ? e : found), null)
const under = (file, prefix) => file === prefix || file.startsWith(prefix.replace(/\/?$/, '/'))

/** What the read is told of each kind of landing a mark comes from; a new kind of landing is a row. */
export const SOURCES = {
  merge: (m) => 'Work merged into ' + (m.target || 'its folder') + ' touched ' + list(m.files).join(', ') +
    (m.contract ? ', under contract ' + m.contract + ', which ' + m.node + ' consumes.' : '.'),
  base: (m) => 'The base branch moved under ' + m.node + ', changing files it writes or reads: ' + list(m.files).join(', ') + '.',
  adopted: (m) => "Work adopted on the user's word (record " + m.adopted_seq + ') touched ' + list(m.files).join(', ') +
    (m.contract ? ', under contract ' + m.contract + ', which ' + m.node + ' consumes.' : '.'),
  migration: (m) => 'Before reads at open existed, a ruler found this about ' + m.node + ' and nobody answered it: ' +
    (String(m.question || '').trim() || '(no question kept)') + (list(m.files).length ? ' Files: ' + list(m.files).join(', ') + '.' : ''),
}

/**
 * What a read's ruling does, by its state: whether it moves the plan, whether the producer is told
 * to check the premise first, and the words of the unit's line. `not_read` is code's: the read saw
 * none of the changed files the entry names, or left the node out, whatever it returned.
 */
export const READ_STATES = {
  stands: { moves: false, check: false, line: 'stands' },
  gone: { moves: true, check: false, line: 'relies on what is gone' },
  cannot_tell: { moves: false, check: true, line: 'cannot tell' },
  not_read: { moves: false, check: true, line: 'not read' },
}

/**
 * Pure. What a landing of `landedIds` changing `files` reaches: for every node not yet merged, each
 * contract it consumes whose paths hold a landed file. A contract the landed work itself provides
 * is the change its consumers were planned against: that hit is `unmarked`, counted and shown,
 * never read as unaffected. A stopped node is marked like any other; its read waits for its open.
 * A design node with no contracts and no children is counted `unexamined`.
 *
 * @returns {{marks: {node: string, contract: string, files: string[]}[], unmarked: {node: string, contract: string, files: string[]}[], unexamined: number}}
 */
export function reachOf(tree, landedIds, files) {
  const landed = new Set(list(landedIds).flatMap((id) => subtreeOf(tree.nodes, id)))
  const provided = new Set([...landed].flatMap((id) => tree.nodes.get(id).provides.map((c) => c.name)))
  const marks = []
  const unmarked = []
  let unexamined = 0
  for (const [id, n] of tree.nodes) {
    if (landed.has(id)) continue
    if (['merged', 'landed', 'reviewing', 'integrated'].includes((tree.status.get(id) || {}).status)) continue
    if (n.consumes.length === 0) {
      if (n.kind === 'design' && childrenOf(tree.nodes, id).length === 0) unexamined++
      continue
    }
    for (const c of n.consumes) {
      const hit = list(files).filter((f) => c.paths.some((p) => under(f, p)))
      if (hit.length) (provided.has(c.name) ? unmarked : marks).push({ node: id, contract: c.name, files: hit })
    }
  }
  return { marks, unmarked, unexamined }
}

/**
 * Pure. The `marked` record of mark `m` from a landing of kind `source` (a `SOURCES` row), over the
 * git `ranges` (`[from, to]` pairs) that hold its change.
 */
export function markRecord(m, source, ranges, extra = {}) {
  if (!Object.hasOwn(SOURCES, source)) throw new Error('no mark source ' + JSON.stringify(source))
  return {
    kind: 'marked',
    fields: { node: m.node, source, files: [...new Set(list(m.files))].sort(), ranges: list(ranges), ...(m.contract ? { contract: m.contract } : {}), ...extra },
  }
}

/** Pure. The revision a node's plan is at: its node record's seq, 0 for none. */
const revisionOf = (nodes, id) => (nodes.get(id) || {}).seq || 0

/**
 * Pure. The marks leaf `id` owes a read for: those on it or a folder above it newer than its
 * revision (a plan written after a landing was written on its ground) and newer than its latest
 * read of this revision that no release voided (`voided`, `voidedAt` its `read`). `read` is that
 * read, or null.
 */
export function marksOwed({ nodes, events }, id) {
  const rev = revisionOf(nodes, id)
  const voided = voidedAt(nodes, list(events), id, 'read')
  const on = new Set([id, ...ancestorsOf(id)])
  const marks = list(events).filter((e) => e.kind === 'marked' && on.has(e.node) && (e.seq || 0) > rev)
  const read = latest(list(events), (e) => e.kind === 'read' && e.node === id && e.rev === rev && e.seq > voided)
  return { rev, voided, read, marks: read ? marks.filter((m) => m.seq > read.seq) : marks }
}

/** Pure. Whether a read's key — what it was shown and opened, `[path, blob]` — is byte-equal to `blobs` now. */
export const keyStands = (key, blobs) => list(key).every(([path, blob]) => (blobs.get(path) || 'deleted') === blob)

/**
 * Pure. Whether leaf `id` owes a read now: a mark it owes, and no read of this revision whose key
 * still stands (`blobsOf(paths)` gives the blobs at the ground it opens on). A later landing that
 * touched nothing the read saw leaves it standing, and only lengthens its list. A read the user
 * ruled by their word (`acceptedRead`) saw no file: it covers the marks it answered, and no later one.
 */
export function readDue(tree, id, blobsOf) {
  const owed = marksOwed(tree, id)
  if (owed.marks.length === 0) return { due: false, ...owed }
  if (!owed.read || owed.read.by === 'user') return { due: true, ...owed }
  const paths = list(owed.read.key).map(([p]) => p)
  return { due: !keyStands(owed.read.key, blobsOf(paths)), ...owed }
}

/**
 * Pure. The read of leaf `id` that found its premise gone and still stands: of its revision, no
 * mark after it, and nothing answered it on disk since — no plan revised the leaf and no release
 * (`replanned`) came after it. Its outcome is taken again rather than asked again: a replan a fault
 * ended is owed still. Null for none.
 */
export function goneStands({ nodes, events }, id) {
  const owed = marksOwed({ nodes, events }, id)
  if (!owed.read || owed.read.state !== 'gone' || owed.marks.length) return null
  return list(events).some((e) => e.kind === 'replanned' && e.node === id && e.seq > owed.read.seq) ? null : owed.read
}

/**
 * Pure. The `read` the user's accept of leaf `id`'s `contract_drift` park records: the gone read that
 * stands (`goneStands`) ruled `stands` on their word, `answered` the seq of their recorded answer,
 * over the marks that read answered, its key empty since nobody looked. Null when none stands: a
 * landing since is ground nobody read, and a retry reads it.
 */
export function acceptedRead(tree, id, answered) {
  const gone = goneStands(tree, id)
  return gone && {
    node: id, rev: gone.rev, at: gone.at, head_sha: gone.head_sha, state: 'stands', what: '', why: '', said: '', by: 'user', answered,
    marks: list(gone.marks), listed: gone.listed || 0, seen: 0, key: [],
  }
}

/**
 * Pure. Which of the changed files `listed` a read must show in full for `entry`: those the entry
 * names (`reads`, `expects`), those a criterion's check names, and those the commits of a provider
 * of a contract it consumes changed (`providerFiles`). `named` is the first set, which decides
 * whether the read saw the entry's ground at all.
 */
export function shownOf(entry, listed, providerFiles = []) {
  const files = list(listed)
  const named = files.filter((f) => inPaths(entry.reads, f) || inPaths(entry.expects, f))
  const checked = files.filter((f) => list(entry.acceptance).some((a) => String(a.check || '').includes(f)))
  const provider = new Set(list(providerFiles))
  return { named, shown: [...new Set([...named, ...checked, ...files.filter((f) => provider.has(f))])].sort() }
}

/**
 * Pure. The files whose whole text a read's brief carried (`change`, the diff as sent): those it shows
 * only as created, each hunk uncut. That copy is what the landings left, which a Read in the read's
 * tree may not hold (a moved base is not in it). A diff of a file that was there before shows the lines
 * that moved, not the text around them the entry relies on, so it is not the file seen.
 */
export function handedOf(change) {
  const whole = new Map()
  for (const s of String(change || '').split(/(?=^diff --git )/m)) {
    const path = (s.match(/^diff --git a\/(.+) b\/\1$/m) || [])[1]
    if (!path) continue
    const hunk = /^new file mode /m.test(s) && s.match(/^@@ -0,0 \+1(?:,(\d+))? @@.*$/m)
    const added = hunk ? s.slice(hunk.index + hunk[0].length).split('\n').filter((l) => l.startsWith('+')).length : -1
    whole.set(path, (whole.get(path) ?? true) && Boolean(hunk) && added === Number(hunk[1] ?? 1))
  }
  return [...whole].filter(([, w]) => w).map(([p]) => p).sort()
}

/**
 * Pure. The state a read leaves on node `id`: its ruling's, or `not_read` when it left the node out,
 * returned a state this version does not know, or saw (`seen`: opened with Read, or `handedOf`) none
 * of the changed files the entry names (`named`).
 */
export function readState(ruling, named, seen) {
  const saw = new Set(list(seen))
  if (list(named).length && !list(named).some((f) => saw.has(f))) return 'not_read'
  return ruling && Object.hasOwn(READ_STATES, ruling.state) ? ruling.state : 'not_read'
}

/**
 * Pure. The lines unit `id` carries about the ground under it: each other unit it merged beside on
 * shared paths with no ruling; its latest read, with how much of the change it saw; and marks no
 * read covers — "not yet read" while it has not merged, "measured at the merged head only" once it
 * has. A unit no landing reached carries none. Never "unaffected": nothing here is a ruling.
 */
export function groundLines({ nodes, status, events }, id) {
  const all = list(events)
  const out = []
  for (const o of all.filter((e) => e.kind === 'overlap' && e.node === id)) {
    out.push('paths shared with ' + o.with + ' (' + list(o.paths).join(', ') + '), merged without a ruling')
  }
  const read = latest(all, (e) => e.kind === 'read' && e.node === id)
  if (read) {
    const s = READ_STATES[read.state] || READ_STATES.not_read
    out.push('read ' + (read.at === 'merge' ? 'before merge' : 'at open') + ', ' + s.line +
      (read.by === 'user' ? ', by your word' : ' (' + (read.seen || 0) + ' of ' + (read.listed || 0) + ' changed files seen)') +
      (read.what && read.state !== 'stands' ? ': ' + read.what : ''))
  }
  const owed = marksOwed({ nodes, events: all }, id).marks
  if (owed.length) {
    const files = new Set(owed.flatMap((m) => list(m.files)))
    out.push(['merged', 'landed', 'integrated'].includes((status.get(id) || {}).status)
      ? 'measured at the merged head only: ' + files.size + ' changed files never read against it'
      : 'ground moved, not yet read (' + files.size + ' files)')
  }
  return out
}
