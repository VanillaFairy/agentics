// lib/tree.mjs — the execution tree: node records, their validation, and every node's status,
// derived.
//
// Design: docs/DESIGN.md#the-execution-tree.
//
// All work is one tree. The repository is the root; an effort is a subtree; every node is a
// `design`, `composite`, `group` or `leaf` node with the same schema, the same event log and a status
// derived the same way at every depth. That is the whole reason this file is small: one recursive
// node, rather than a layer per grain with a vocabulary, a store and a scheduler each.
//
// Two logs, two kinds of fact. `nodes.jsonl` holds what was AUTHORED — a node revision per line,
// the latest by `seq` winning, so a replan appends and nothing is rewritten. `events.jsonl` holds
// what HAPPENED — dispatched, approved, merged, escalated. A status is never stored: it is a
// function over the two, recomputed on every read, because a status written down outlives the
// thing it described.
//
// This file refuses; it never repairs. A tree the tool patched is a tree nobody authored.


import { checkAtomicity } from './atomicity.mjs'
import { isWork, releaseRecord, releasedAt, voidedAt } from './keys.mjs'
import { EVENT_KINDS, append, digestEntries, readLog } from './ledger.mjs'
import { num } from './numbers.mjs'
import { runsProblem } from './permissions.mjs'
import { trace } from './traceability.mjs'
import {
  ROOT_ID, ancestorsOf, nodeIdProblem, parentOf, safePath, safeSlug,
} from './store.mjs'

const KINDS = ['design', 'composite', 'group', 'leaf']
const AUTHORS = ['you', 'planner']
export const RIGORS = ['verify', 'trivial', 'tests-only', 'tdd', 'tdd-pair', 'tdd-triad']
export const ROLES = ['none', 'red', 'green', 'audit']

const DECISION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

const str = (v) => (typeof v === 'string' ? v : '')
const list = (v) => (Array.isArray(v) ? v : [])
const strings = (v) => list(v).filter((x) => typeof x === 'string')
const contracts = (v) => list(v)
  .filter((c) => c && typeof c === 'object')
  .map((c) => ({ name: str(c.name), paths: strings(c.paths) }))
const tier = (v) => (v && typeof v === 'object'
  ? { ...(typeof v.model === 'string' ? { model: v.model } : {}), ...(typeof v.effort === 'string' ? { effort: v.effort } : {}) }
  : undefined)

/**
 * Pure. Every field present, each with its empty value when the author left it out. Unknown keys
 * are dropped: a field the schema does not define carries nothing the pipeline reads.
 */
export function normalizeNode(raw) {
  const n = raw && typeof raw === 'object' ? raw : {}
  const dispatch = {}
  if (n.dispatch && typeof n.dispatch === 'object') {
    for (const stage of ['producer', 'reviewer']) {
      const t = tier(n.dispatch[stage])
      if (t && Object.keys(t).length) dispatch[stage] = t
    }
  }
  return {
    id: str(n.id),
    title: str(n.title),
    intent: str(n.intent),
    kind: str(n.kind),
    author: str(n.author) || 'you',
    defines: list(n.defines).filter((d) => d && typeof d === 'object').map((d) => ({ id: str(d.id), text: str(d.text) })),
    decisions: strings(n.decisions),
    acceptance: list(n.acceptance).map((a) => (typeof a === 'string'
      ? { text: a, check: '', decisions: [] }
      : { text: str(a && a.text), check: str(a && a.check), decisions: strings(a && a.decisions) })),
    ground: strings(n.ground),
    ground_known: n.ground_known !== false,
    expects: strings(n.expects),
    reads: strings(n.reads),
    deps: strings(n.deps),
    provides: contracts(n.provides),
    consumes: contracts(n.consumes),
    shared: strings(n.shared),
    rigor: str(n.rigor),
    role: str(n.role) || 'none',
    dispatch,
    context: str(n.context),
    retired: n.retired === true,
    // Present only when written, so a node compiled before either existed compares unchanged.
    ...(strings(n.runs).length ? { runs: strings(n.runs) } : {}),
    ...(str(n.label) ? { label: str(n.label) } : {}),
    ...(strings(n.goal).length ? { goal: strings(n.goal) } : {}),
    ...(Number.isInteger(n.lines) ? { lines: n.lines } : {}),
  }
}

export const isHuman = (criterion) => /^HUMAN:/.test(criterion.text)

/** Pure. Whether a leaf's role fits its rigor's cycle, judged from the node alone (no deps
 * needed): a `tdd` leaf's role must be `none`, a `tdd-pair`'s `red` or `green`, a `tdd-triad`'s
 * one of the three. The problem sentence, or null when it fits. */
export function roleFitsRigor(node) {
  const cycle = node.rigor === 'tdd-pair' ? ['red', 'green'] : node.rigor === 'tdd-triad' ? ['red', 'green', 'audit'] : ['none']
  return cycle.includes(node.role) ? null : 'a ' + node.rigor + ' leaf has role ' + cycle.join(' or ') + ', not ' + node.role
}

/** Pure. Shape problems of one normalized node, as sentences: what compile's node validation
 * would refuse. Used both by compile itself (through `treeProblems`) and, entry by entry, by
 * `lib/spec.mjs`'s `checkFolder`, so a draft the Draft gate passes is one compile will not refuse. */
export function nodeProblems(node) {
  const out = []
  const idProblem = nodeIdProblem(node.id)
  if (idProblem) return [idProblem]
  const at = (msg) => out.push(node.id + ': ' + msg)

  if (node.retired) return out
  if (!KINDS.includes(node.kind)) at('kind must be one of ' + KINDS.join(', ') + ', not ' + JSON.stringify(node.kind))
  if (node.title.trim() === '') at('title is empty')
  if (!AUTHORS.includes(node.author)) at('author must be you or planner, not ' + JSON.stringify(node.author))
  else if (node.author === 'planner' && node.kind === 'leaf') at('a leaf has no author: only a design or composite node\'s spec is written by the planner')

  for (const field of ['expects', 'reads', 'ground', 'shared']) {
    for (const p of node[field]) if (safePath(p) === null) at(field + ' path ' + JSON.stringify(p) + ' is not a repo-relative path')
  }
  for (const c of [...node.provides, ...node.consumes]) {
    if (c.name.trim() === '') at('a contract has no name')
    if (c.paths.length === 0) at('contract ' + JSON.stringify(c.name) + ' names no paths — drift detection needs them')
    for (const p of c.paths) if (safePath(p) === null) at('contract path ' + JSON.stringify(p) + ' is not a repo-relative path')
  }
  for (const d of node.defines) {
    if (!DECISION_ID.test(d.id)) at('decision id ' + JSON.stringify(d.id) + ' is not a valid id')
    if (d.text.trim() === '') at('decision ' + d.id + ' has no text')
  }
  for (const d of node.decisions) if (!DECISION_ID.test(d)) at('decision id ' + JSON.stringify(d) + ' is not a valid id')
  for (const dep of node.deps) {
    const p = nodeIdProblem(dep)
    if (p) at('dep ' + p)
    if (dep === node.id) at('depends on itself')
  }

  if (node.kind === 'leaf') {
    if (!RIGORS.includes(node.rigor)) at('a leaf needs a rigor: ' + RIGORS.join(', '))
    if (!ROLES.includes(node.role)) at('role must be one of ' + ROLES.join(', '))
    if (node.rigor === 'verify' && node.expects.length > 0) at('a verify leaf writes nothing, so it expects no files')
    if (node.acceptance.length === 0) at('a leaf needs acceptance criteria')
    for (const a of node.acceptance) {
      if (a.text.trim() === '') at('an acceptance criterion is empty')
      if (!isHuman(a) && a.check.trim() === '') at('criterion ' + JSON.stringify(a.text) + ' names no check (prefix HUMAN: to route it to the user)')
      for (const d of a.decisions) if (!node.decisions.includes(d)) at('criterion traces to ' + d + ', which the leaf does not list in decisions')
    }
    for (const c of node.runs || []) {
      const why = runsProblem(c)
      if (why) at('runs names ' + JSON.stringify(c) + ': ' + why)
    }
    if (node.shared.length) at('only a composite designates shared files')
  } else {
    if (node.kind === 'group') {
      if (node.author !== 'you') at('a group has no author: it has no spec')
      if (node.defines.length || node.decisions.length || node.provides.length || node.consumes.length || node.shared.length || node.acceptance.length) {
        at('a group only gathers its tasks: it states, realises, provides, consumes and designates nothing, and has no criteria')
      }
    }
    if (node.rigor !== '') at('only a leaf has a rigor')
    if (node.role !== 'none') at('only a leaf has a role')
    if (node.expects.length || node.reads.length) at('only a leaf declares expects and reads')
  }
  return out
}

/** Pure. The live tree: the latest revision per id, retired ones dropped. */
export function liveNodes(nodeLines) {
  const latest = new Map()
  for (const line of nodeLines) {
    if (!line || line.kind !== 'node' || !line.node) continue
    const node = normalizeNode(line.node)
    const prev = latest.get(node.id)
    const seq = Number.isInteger(line.seq) ? line.seq : 0
    if (!prev || prev.seq <= seq) latest.set(node.id, { ...node, seq })
  }
  const live = new Map()
  for (const [id, node] of latest) if (!node.retired) live.set(id, node)
  return live
}

/** Pure. The ids of a node's live children, in id order. */
export const childrenOf = (nodes, id) =>
  [...nodes.keys()].filter((k) => k !== ROOT_ID && parentOf(k) === id).sort()

/**
 * Pure. The node that owns `id`'s work: its nearest ancestor that is not a group. That is the folder
 * whose spec lists it and whose integration branch it merges into; null for the root.
 */
export function ownerOf(nodes, id) {
  for (const a of ancestorsOf(id)) if ((nodes.get(a) || {}).kind !== 'group') return a
  return null
}

/** Pure. A node's children with each group replaced by the group's own children: the units that
 * merge into its integration branch. */
export const unitsOf = (nodes, id) =>
  childrenOf(nodes, id).flatMap((c) => (nodes.get(c).kind === 'group' ? childrenOf(nodes, c) : [c]))

/** Pure. The deps that order a node's work: its own and its group's (a group's `after` binds its
 * tasks), with a dep on a group standing for every task in it. */
function orderingDeps(nodes, id) {
  const parent = parentOf(id)
  const group = parent !== null && (nodes.get(parent) || {}).kind === 'group' ? nodes.get(parent).deps : []
  return [...(nodes.get(id) || { deps: [] }).deps, ...group]
    .flatMap((d) => ((nodes.get(d) || {}).kind === 'group' ? childrenOf(nodes, d) : [d]))
}

/** Pure. Every node whose work orders before `id`'s, through its deps and its groups', transitively. */
export function orderedBefore(nodes, id) {
  const seen = new Set()
  const walk = (at) => {
    for (const dep of orderingDeps(nodes, at)) {
      if (!nodes.has(dep) || seen.has(dep)) continue
      seen.add(dep)
      walk(dep)
    }
  }
  walk(id)
  return seen
}

/** Pure. A subtree's ids, pre-order, starting at `rootId`. */
export function subtreeOf(nodes, rootId) {
  if (!nodes.has(rootId)) return []
  const out = [rootId]
  for (const child of childrenOf(nodes, rootId)) out.push(...subtreeOf(nodes, child))
  return out
}


/** Pure. Every decision a node may realise: those defined by itself or any ancestor. */
export function definedFor(nodes, id) {
  const out = new Map()
  for (const at of [id, ...ancestorsOf(id)]) {
    const n = nodes.get(at)
    if (n) for (const d of n.defines) if (!out.has(d.id)) out.set(d.id, { ...d, defined_at: at })
  }
  return out
}

const depthOf = (id) => ancestorsOf(id).length
const within = (path, prefix) => path === prefix || path.startsWith(prefix.replace(/\/?$/, '/'))

/**
 * Pure. The problems of every node providing contract `name` (`providers`, `[{id, paths}]`), as
 * `{id, problem}`. A contract has one line of providers: a node may deliver a contract an ancestor
 * of it promises, at that ancestor's paths or under them, which makes the task that builds it the
 * yardstick; any other second provider — unrelated, a sibling, or reaching past its ancestor's
 * paths — is refused.
 */
export function contractProblems(name, providers) {
  const line = [...providers].sort((a, b) => depthOf(a.id) - depthOf(b.id))
  const out = []
  line.forEach((p, i) => {
    const clash = line.slice(0, i).find((q) => !ancestorsOf(p.id).includes(q.id))
    if (clash) return out.push({ id: p.id, problem: 'contract ' + name + ' is already provided by ' + clash.id })
    const up = line[i - 1]
    const past = up ? p.paths.filter((x) => !up.paths.some((y) => within(x, y))) : []
    if (past.length) out.push({ id: p.id, problem: 'contract ' + name + ' is promised by ' + up.id + ' at ' + up.paths.join(', ') + ', and ' + past.join(', ') + ' lies outside it' })
  })
  return out
}

/** Pure. The node that promises contract `name` among `nodes`, its shallowest provider, as `{id, contract}`; null when none does. */
export function promiserOf(nodes, name) {
  let best = null
  for (const n of nodes) {
    const c = n.provides.find((p) => p.name === name)
    if (c && (!best || depthOf(n.id) < depthOf(best.id))) best = { id: n.id, contract: c }
  }
  return best
}

/** Pure. Problems of the whole live tree, as `{node, problem}`. */
export function treeProblems(nodes) {
  const out = []
  const at = (node, problem) => out.push({ node, problem })

  if (nodes.size && !nodes.has(ROOT_ID)) at(ROOT_ID, 'the effort has nodes but no root node "."')

  const definedAt = new Map()
  for (const [id, n] of nodes) {
    for (const p of nodeProblems(n)) at(id, p)
    const parent = parentOf(id)
    if (parent !== null && !nodes.has(parent)) at(id, 'its parent ' + parent + ' is not in the tree')
    const parentKind = parent !== null && nodes.has(parent) ? nodes.get(parent).kind : ''
    if (parentKind === 'leaf') at(id, 'its parent ' + parent + ' is a leaf')
    if (parentKind === 'group' && !['leaf', 'composite'].includes(n.kind)) at(id, 'its parent ' + parent + ' is a group, which holds only tasks')
    if (n.kind === 'group' && parentKind !== '' && parentKind !== 'composite') at(id, 'a group sits in a folder, and ' + parent + ' is a ' + parentKind)
    for (const d of n.defines) {
      if (definedAt.has(d.id)) at(id, 'decision ' + d.id + ' is already defined by ' + definedAt.get(d.id))
      else definedAt.set(d.id, id)
    }
  }

  const providers = new Map()
  for (const [id, n] of nodes) {
    for (const c of n.provides) providers.set(c.name, [...(providers.get(c.name) || []), { id, paths: c.paths }])
  }
  for (const [name, list] of providers) for (const p of contractProblems(name, list)) at(p.id, p.problem)

  for (const [id, n] of nodes) {
    const defined = definedFor(nodes, id)
    for (const d of n.decisions) if (!defined.has(d)) at(id, 'realises decision ' + d + ', which neither it nor an ancestor defines')
    for (const dep of n.deps) if (!nodes.has(dep)) at(id, 'depends on ' + dep + ', which is not in the tree')

    if (n.kind === 'leaf') {
      const fit = roleFitsRigor(n)
      if (fit) at(id, fit)
      const needs = n.role === 'green' ? 'red' : n.role === 'audit' ? 'green' : ''
      const up = n.deps.map((d) => nodes.get(d)).filter((d) => d && d.kind === 'leaf' && d.role === PREDECESSOR[n.role] && d.rigor === n.rigor)
      if (needs && up.length !== 1) at(id, 'a ' + n.role + ' leaf depends on exactly one ' + needs + ' leaf of the same rigor')
      if (n.role === 'red' && up.length > 1) at(id, 'a red leaf depends on at most one red leaf of the same rigor')
      if (n.role === 'red' && [...nodes.values()].filter((m) => (predecessorOf(nodes, m) || {}).id === id).length !== 1) {
        at(id, 'a red leaf is followed by exactly one leaf of its cycle: its green, or the next red of the same rigor')
      }
    }
  }

  // Dependency cycles, by depth-first search over live deps, groups expanded.
  const state = new Map()
  const visit = (id, path) => {
    if (state.get(id) === 'done') return
    if (state.get(id) === 'open') {
      at(id, 'dependency cycle: ' + [...path.slice(path.indexOf(id)), id].join(' -> '))
      return
    }
    state.set(id, 'open')
    for (const dep of orderingDeps(nodes, id)) if (nodes.has(dep)) visit(dep, [...path, id])
    state.set(id, 'done')
  }
  for (const id of nodes.keys()) visit(id, [])

  return out
}

// ------------------------------------------------------------------ roles and cycles

/** Pure. Which agent authors a leaf: '' for a verify leaf, which has no producer. */
export function executorRole(leaf) {
  if (leaf.rigor === 'verify') return ''
  if (leaf.role === 'red' || leaf.rigor === 'tests-only') return 'test-author'
  if (leaf.role === 'audit') return 'auditor'
  return 'implementer'
}

/** Pure. Whether a leaf buys a review loop of its own, rather than review at integration. */
export const ownReview = (leaf) =>
  leaf.rigor === 'tdd-pair' || leaf.rigor === 'tdd-triad' || leaf.provides.length > 0

/** Pure. Whether a leaf's output is a yardstick later work is measured against. */
export const isYardstick = (leaf) => leaf.role === 'red' || leaf.role === 'audit' || leaf.provides.length > 0

/** Pure. Whether a leaf's entry carries a marker of work often caught wrong only after it merged. */
export const hasMarker = (leaf) => leaf.decisions.length >= num('marked_at_decisions')
  || leaf.expects.length >= num('marked_at_expects') || leaf.consumes.length > 0

/** The role a cycle member's predecessor has: a red split in several follows the red before it. */
const PREDECESSOR = { red: 'red', green: 'red', audit: 'green' }

/**
 * Pure. The cycle predecessor whose branch `leaf` is cut from — a red's earlier red, a green's last
 * red, an audit's green: the dep of that role and the leaf's rigor — or null.
 */
export function predecessorOf(nodes, leaf) {
  const want = PREDECESSOR[leaf.role]
  if (!want) return null
  return leaf.deps.map((d) => nodes.get(d)).find((d) => d && d.kind === 'leaf' && d.role === want && d.rigor === leaf.rigor) || null
}

/**
 * Pure. The cycle a leaf belongs to, in order — one or more reds, each after the one before, then
 * its green (then its audit) — or [] for a leaf in none. Read from `role` and `deps` alone, so
 * nothing new is asked of a plan.
 */
export function cycleOf(nodes, id) {
  const leaf = nodes.get(id)
  if (!leaf || leaf.kind !== 'leaf' || leaf.role === 'none') return []
  const seen = new Set([leaf])
  let first = leaf
  for (let p = predecessorOf(nodes, first); p && !seen.has(p); p = predecessorOf(nodes, first)) seen.add(first = p)
  if (first.role !== 'red') return []
  const out = [first.id]
  for (;;) {
    const prev = nodes.get(out[out.length - 1])
    const next = [...nodes.values()].find((n) => n.kind === 'leaf' && !out.includes(n.id) && predecessorOf(nodes, n) === prev)
    if (!next) return out
    out.push(next.id)
  }
}

/**
 * Pure. How cycle member `id`'s predecessor moved since `seq`: its latest approval, when that is at
 * another head than its latest before `seq` — the predecessor was reopened and approved again, so
 * what the member did over the earlier head was done against work since replaced. Null when it did
 * not, and for a leaf that follows no predecessor.
 *
 * @returns {{node: string, from: string, to: string}|null}
 */
export function predecessorMoved(nodes, events, id, seq) {
  const leaf = nodes.get(id)
  const pred = leaf && (predecessorOf(nodes, leaf) || {}).id
  if (!pred) return null
  let then = null
  let now = null
  for (const e of events) {
    if (!e || e.kind !== 'approved' || e.node !== pred) continue
    if (e.seq < seq && (!then || e.seq > then.seq)) then = e
    if (!now || e.seq > now.seq) now = e
  }
  return then && now.head_sha !== then.head_sha ? { node: pred, from: then.head_sha, to: now.head_sha } : null
}

/** Pure. Whether leaf `id` is the one its unit merges through: its cycle's last member, or a leaf in no cycle. */
export function isTip(nodes, id) {
  const cycle = cycleOf(nodes, id)
  return cycle.length === 0 || cycle[cycle.length - 1] === id
}

/**
 * Pure. The `rebase` message leaf `id` still owes a round: its latest, until a round opened for it
 * returned — a dispatch on its thread at its round or later with a `returned` line of status
 * `returned` — or an `approved` or `merged` of the leaf came after it; null otherwise. A round opened
 * for it that never returned owes it still, so reopening that round, or opening the next in a later
 * execution, keeps the conflicting refresh for its producer; a round after the one that returned is
 * an ordinary round. `entries`: the effort's events with the `returned` lines of the executions that
 * dispatched the leaf (`withReturns` in lib/resume.mjs).
 */
export function rebaseOwed(entries, id) {
  let owed = null
  for (const e of entries) if (e && e.node === id && e.kind === 'message' && e.msg === 'rebase' && (!owed || e.seq > owed.seq)) owed = e
  if (!owed) return null
  if (entries.some((e) => e && e.node === id && (e.kind === 'approved' || e.kind === 'merged') && e.seq > owed.seq)) return null
  const rounds = new Set(entries.filter((e) => e && e.kind === 'dispatched' && e.node === id && e.thread === owed.thread &&
    Number.isInteger(e.round) && e.round >= owed.round).map((e) => e.dispatch))
  return entries.some((e) => e && e.kind === 'returned' && e.status === 'returned' && rounds.has(e.dispatch)) ? null : owed
}

// ------------------------------------------------------------------ derived status

/**
 * Pure. The seqs of the records an `item_closed` releases. Like a release that names no `voids`, it
 * voids nothing: what a stop held goes on, and nothing is bought again.
 */
export const closedItems = (events) =>
  new Set(events.filter((e) => e && e.kind === 'item_closed' && Number.isInteger(e.item)).map((e) => e.item))

/**
 * Pure. Whether `stop` on folder `node` is the run's own to take up: a `spec_changed` park of a folder
 * its planner wrote, which the run hands that planner at its next start to re-derive. It is no
 * question of the user's, and no spec of theirs answers it.
 */
export const plannerTakesUp = (node, stop) => Boolean(node && stop) && node.author === 'planner' && stop.return === 'spec_changed'

/**
 * Pure. Every live node's status, derived from its revisions and its events.
 *
 * A stop newer than a node's merge holds it whatever the merge: a merged folder its session edited
 * and whose plan stopped is listed by its stop, never hidden as `merged`.
 *
 * A leaf, first match wins: `merged` unless such a stop is newer; `escalated` / `parked` when that event is newer than the
 * node's last release (`releasedAt`: a `replanned` or its revision) and no `item_closed`
 * released it (`closedItems`), the latest such stop; `approved` when
 * newer than the last dispatch of its work (`isWork`: its read is none) and than whatever voided approvals (`voidedAt`) (a held cycle member is approved and not merged); `active` while a
 * dispatch newer than the last release has nothing terminal after it; otherwise `planned`. A cycle member's approval stands only
 * while its predecessor's latest approval is at the head of the one before the member's. A composite is `merged` on its own
 * event while that still covers its branch (`mergeStands`), the root `landed` on its, and otherwise
 * summarizes its children, so new work beneath a merged folder reopens it and it merges up again. A group has no branch to
 * merge, so it is `merged` once every child is. A composite whose children have all merged is
 * `reviewing` until its integration review stands (`standingReview`), then `integrated`. It sums as
 * `parked` only over a child that waits on the user — parked, or open and authored by `you`; its
 * `review` is `pending`, `done` or `not_earned` from then on, null before and for a leaf or a group.
 * A park an integration review raised is cleared by any later finished (`review: done`) `claims` event on the composite.
 *
 * @param {Map<string, object>} nodes liveNodes()
 * @param {object[]} events the effort's event log
 * @returns {Map<string, {status: string, last: object, review?: string|null}>}
 */
export function deriveStatus(nodes, events) {
  const byNode = new Map()
  for (const e of events) {
    if (!e || typeof e.node !== 'string' || !EVENT_KINDS.includes(e.kind)) continue
    if (!byNode.has(e.node)) byNode.set(e.node, [])
    byNode.get(e.node).push(e)
  }
  const lastOf = (id, kind) => {
    let found = null
    for (const e of byNode.get(id) || []) if (e.kind === kind && (!found || e.seq > found.seq)) found = e
    return found
  }
  const seqOf = (e) => (e && Number.isInteger(e.seq) ? e.seq : -1)
  const closed = closedItems(events)
  /** The later of `id`'s latest escalation and latest park, when it is past its release, closed by no item, and holds by `also`. */
  const standingStop = (id, released, also = () => true) => [lastOf(id, 'escalated'), lastOf(id, 'parked')]
    .filter((e) => seqOf(e) > released && !closed.has(e.seq) && also(e))
    .sort((a, b) => b.seq - a.seq)[0]

  const out = new Map()
  const leafStatus = (id) => {
    const mine = byNode.get(id) || []
    const released = releasedAt(nodes, mine, id)
    const merged = lastOf(id, 'merged')
    const open = standingStop(id, released)
    if (merged && seqOf(open) < merged.seq) return { status: 'merged', last: merged }
    const approved = lastOf(id, 'approved')
    const dispatched = lastOf(id, 'dispatched')
    const worked = mine.filter(isWork).reduce((found, e) => (seqOf(e) > seqOf(found) ? e : found), null)
    if (open) return { status: open.kind, last: open }
    if (approved && seqOf(approved) > seqOf(worked) && seqOf(approved) > voidedAt(nodes, mine, id, 'approval') &&
      !predecessorMoved(nodes, events, id, approved.seq)) return { status: 'approved', last: approved }
    if (dispatched && seqOf(dispatched) > released) return { status: 'active', last: dispatched }
    return { status: 'planned', last: null }
  }

  const visit = (id) => {
    if (out.has(id)) return out.get(id)
    const n = nodes.get(id)
    let result
    if (n.kind === 'leaf') {
      result = leafStatus(id)
    } else {
      const own = lastOf(id, 'merged')
      const landed = id === ROOT_ID ? lastOf(id, 'landed') : null
      const released = releasedAt(nodes, byNode.get(id) || [], id)
      // A composite's own escalation or park (a merge that conflicted, a critical at integration,
      // a plan the user must rule on) holds it exactly as a leaf's holds the leaf.
      // A park an integration review raised (its `said` is a `claims` event's) is released by any
      // later finished review: a new review, a re-rule or an acceptance supersedes the verdict it
      // came from. A `not_earned` one judged nothing, so it releases nothing.
      const reviews = (byNode.get(id) || []).filter((e) => e.kind === 'claims')
      const superseded = (e) => e.kind === 'parked' && Boolean(e.said) && reviews.some((c) => c.said === e.said) &&
        reviews.some((c) => c.review === 'done' && seqOf(c) > e.seq)
      const open = standingStop(id, released, (e) => !superseded(e))
      const kidIds = childrenOf(nodes, id)
      const kids = kidIds.map((c) => visit(c).status)
      // An open design node waits on the user only when the user writes its spec; one the planner
      // writes is the run's own work and sums as queued.
      const waitsOnUser = kidIds.some((c, i) => kids[i] === 'parked' || (kids[i] === 'open' && nodes.get(c).author !== 'planner'))
      const allMerged = kids.length > 0 && kids.every((s) => s === 'merged')
      const reviewed = n.kind === 'group' ? null : standingReview(nodes, events, id)
      if (landed) result = { status: 'landed', last: landed }
      else if (own && seqOf(open) < own.seq && mergeStands(kids, events, id, own)) result = { status: 'merged', last: own }
      else if (open) result = { status: open.kind, last: open }
      else if (kids.length === 0) result = { status: n.kind === 'design' ? 'open' : 'planned', last: null }
      else if (allMerged) result = { status: n.kind === 'group' ? 'merged' : reviewed ? 'integrated' : 'reviewing', last: null }
      else if (kids.some((s) => ['active', 'approved', 'reviewing', 'integrated'].includes(s))) result = { status: 'active', last: null }
      else if (waitsOnUser) result = { status: 'parked', last: null }
      else if (kids.some((s) => s === 'escalated')) result = { status: 'escalated', last: null }
      else if (kids.some((s) => s === 'merged')) result = { status: 'active', last: null }
      else result = { status: 'planned', last: null }
      result.review = reviewed ? reviewed.review : allMerged && n.kind !== 'group' && result.status === 'reviewing' ? 'pending' : null
    }
    out.set(id, result)
    return result
  }
  for (const id of nodes.keys()) visit(id)
  return out
}

/** Pure. The latest integration review's `claims` event recorded for `id`, or null when none was. */
export function claimsEventOf(events, id) {
  let found = null
  for (const e of events) {
    if (e && e.kind === 'claims' && e.node === id && Array.isArray(e.claims) && (!found || e.seq > found.seq)) found = e
  }
  return found
}

/** Pure. Whether the head the review `found` judged moved since: a merge beneath the folder, or an `outside` event on it or beneath it. */
const headMoved = (events, id, found) => events.some((e) => e && Number.isInteger(e.seq) && e.seq > found.seq && typeof e.node === 'string' &&
  ((e.kind === 'merged' && ancestorsOf(e.node).includes(id)) || (e.kind === 'outside' && (e.node === id || ancestorsOf(e.node).includes(id)))))

/** Pure. Whether composite `id`'s `merged` event `own` still covers its branch: every child (`kids`, their statuses) merged, and the head has not moved since. */
const mergeStands = (kids, events, id, own) => kids.every((s) => s === 'merged') && !headMoved(events, id, own)

/**
 * Pure. The `claims` event that still stands for composite `id`: its latest, when that is newer
 * than the folder's revision and any release voiding its ruling (`voidedAt`) and than every merge
 * beneath it — a merge moves the head the review judged — and than every `outside` event on the
 * folder or beneath it. Null when none stands, and the folder's review is due.
 */
export function standingReview(nodes, events, id) {
  const found = claimsEventOf(events, id)
  return found && found.seq > voidedAt(nodes, events, id, 'ruling') && !headMoved(events, id, found) ? found : null
}

/** Pure. The id a composite's integration review goes by in the todo list and the snapshot. */
export const reviewIdOf = (id) => (id === ROOT_ID ? '' : id + '/') + '@review'

/**
 * Pure. Every claim the standing review of each live composite left neither passed nor parked on:
 * a drift (`under`, `over`, `deviates`) recorded with no failure scenario, the one kind that parks,
 * and a `cant_tell`, by folder. They never read as a pass; landing puts them before the user.
 *
 * @returns {{node: string, claim: string, ruling: string}[]}
 */
export function unsettledClaims(nodes, events) {
  const out = []
  for (const n of nodes.values()) {
    if (n.kind !== 'composite') continue
    const review = standingReview(nodes, events, n.id)
    for (const c of (review && review.claims) || []) {
      if (['under', 'over', 'deviates', 'cant_tell'].includes(c.ruling) && !c.failure_scenario) out.push({ node: n.id, claim: c.claim, ruling: c.ruling })
    }
  }
  return out
}

/** Pure. The claim verdicts of the latest integration review recorded for `id`, or null when none was. */
export const claimsOf = (events, id) => {
  const found = claimsEventOf(events, id)
  return found ? found.claims : null
}


// ------------------------------------------------------------------ reading an effort

/** Read an effort's live tree and its events from disk. */
export function readTree(repo, effort) {
  const nodeLog = readLog(repo, effort, 'nodes')
  const eventLog = readLog(repo, effort, 'events')
  const nodes = liveNodes(nodeLog.entries)
  return {
    nodes,
    events: eventLog.entries,
    status: deriveStatus(nodes, eventLog.entries),
    malformed: nodeLog.malformed + eventLog.malformed,
    error: nodeLog.error || eventLog.error || '',
  }
}

/** The decisions the tree realises: a leaf's, and a design node's (the frontier is not unrealised). */
const realisedBy = (nodes) => {
  const out = new Set()
  for (const n of nodes.values()) if (n.kind === 'leaf' || n.kind === 'design') for (const d of n.decisions) out.add(d)
  return out
}

/**
 * Pure. IL4's guard, for every writer. A batch may not state or change a decision (`defines`)
 * except from compile, and only as the approved copy on the ledger says it. A contract a node provides
 * is a decision too: compile may change it only on a node whose entry sits in a spec the user
 * approved (`owned`); outside one, a replan may add a contract a node consumes, never drop or re-path
 * one that a node still provides after it, and a node it adds provides none. And no batch may leave a decision that a leaf or the frontier realised
 * before realised by none after it, except one a user-approved `dropped` entry gave up
 * (`accepted`, compile only). Retiring a node is no way round either guard: outside compile,
 * retiring a live node that provides a contract or defines a decision is refused the same as
 * changing or stating one. Who designs a node (`author`) is a decision too: only compile may
 * set or change it. Outside compile, a root criterion a live node named under `goal:` before is
 * named by one after.
 */
function decisionProblems(before, after, batch, { by, approved, owned, accepted }) {
  const compile = by === 'compile'
  const out = []
  const provided = new Set([...after.values()].flatMap((n) => list(n.provides).map((c) => c.name)))
  for (const n of batch) {
    const was = before.get(n.id)
    if (!compile && !n.retired && n.author !== (was ? was.author : 'you')) {
      out.push({ node: n.id, problem: 'a batch may not set or change who designs a node (author) except from compile' })
    }
    const defines = (x) => canonicalList(x ? x.defines : [])
    if (defines(was) !== defines(n.retired ? was : n)) {
      const copy = compile && approved instanceof Map ? approved.get(n.id) : undefined
      if (!Array.isArray(copy)) {
        out.push({ node: n.id, problem: 'a batch may not state or change a decision (defines) except from compile, against the approved spec on the ledger — return needs_decision' })
      } else if (canonicalList(copy.map((d) => ({ id: str(d && d.id), text: str(d && d.text) }))) !== defines(n)) {
        out.push({ node: n.id, problem: 'these defines differ from the approved copy on the ledger — the spec changed since it was approved; approve it again' })
      }
    }
    const mayMoveContract = compile && owned instanceof Set && owned.has(n.id)
    if (!was && !n.retired && !compile && n.provides.length) {
      out.push({ node: n.id, problem: 'a new node may provide a contract only from compile — return contract_changed' })
    }
    if (was && !n.retired && !mayMoveContract && canonicalList(was.provides) !== canonicalList(n.provides)) {
      out.push({ node: n.id, problem: 'a replan may not change a contract this node provides — return contract_changed' })
    }
    // Consuming one more contract only declares a dependency; a contract dropped or re-pathed is what a replan may not do,
    // but for one no node provides after the batch: nothing is left to consume.
    const kept = new Set((n.consumes || []).map((c) => JSON.stringify(c)))
    const lost = was && !n.retired && !mayMoveContract ? was.consumes.filter((c) => !kept.has(JSON.stringify(c)) && provided.has(c.name)) : []
    if (lost.length) {
      out.push({ node: n.id, problem: 'a replan may not drop or re-path a contract this node consumes (' + lost.map((c) => c.name).join(', ') + ') — keep it, or return contract_changed' })
    }
    if (n.retired && was && !compile) {
      if (was.provides.length) {
        out.push({ node: n.id, problem: 'retiring ' + n.id + ' drops the contract ' + was.provides.map((c) => c.name).join(', ') + ' it provides — return contract_changed' })
      }
      if (was.defines.length) {
        out.push({ node: n.id, problem: 'retiring ' + n.id + ' drops the decision ' + was.defines.map((d) => d.id).join(', ') + ' it defines — return needs_decision' })
      }
    }
  }
  const exempt = compile && accepted instanceof Set ? accepted : new Set()
  const lost = [...realisedBy(before)].filter((d) => !realisedBy(after).has(d) && definedAnywhere(after, d) && !exempt.has(d))
  for (const d of lost) out.push({ node: '', problem: 'decision ' + d + ' was realised before this replan and is realised by no leaf or design node after it' })
  // Compile writes what an approved spec says, and the spec check holds that spec's goal.
  const gone = compile ? [] : [...goalsOf(before)].filter((g) => !goalsOf(after).has(g))
  for (const g of gone) out.push({ node: '', problem: 'root criterion ' + g + ' was named under goal: before this replan and is named by no node after it' })
  return out
}

/** A git command that walks commit history, past any global option, in a shell line or a script's argument list. */
const HISTORY = /\bgit\b(?:[\s'",[\]]+-{1,2}[\w-]+(?:[=\s]+[^-\s'",[\]][^\s'",[\]]*)?)*[\s'",[\]]+(log|rev-list|merge-base|reflog|cherry|shortlog|whatchanged|blame|describe|name-rev|show-branch|show)(?![\w-])/

/**
 * Pure. The criteria of a node the run wrote (a planner's spec, a recomposition) whose check reads
 * commit history. The run owns its branches and commits and merges into them, so such a check judges
 * how the work was committed, which no producer may change, never the work. A spec the user wrote may
 * check what it chooses.
 */
const historyChecks = (n) => n.acceptance.filter((a) => HISTORY.test(a.check)).map((a) => ({
  node: n.id,
  problem: 'criterion ' + JSON.stringify(a.text) + ' checks commit history (git ' + a.check.match(HISTORY)[1] + '): the run owns its branches and commits, so a check reads the work, never how it was committed',
}))

/** Pure. The root criteria the live nodes name under `goal:`. */
const goalsOf = (nodes) => new Set([...nodes.values()].filter((n) => !n.retired).flatMap((n) => (Array.isArray(n.goal) ? n.goal : [])))

const canonicalList = (list) => JSON.stringify((list || []).map((x) => JSON.stringify(x)).sort())
const definedAnywhere = (nodes, id) => [...nodes.values()].some((n) => n.defines.some((d) => d.id === id))

/**
 * Validate a batch of node revisions against the tree on disk and append it, all or nothing.
 *
 * Shape and tree problems refuse the batch. Atomicity conditions a script can compute, and
 * traceability gaps, are returned as warnings: whether to split further or accept a gap is the
 * author's call, and the gate that refuses dispatch over a gap is preflight's checkpoint.
 *
 * @param {string} by the writer; only 'compile' may state or change a decision.
 * @param {string} reason the replan reason logged for every node in the batch, unless `reasons` names it.
 * @param {Map<string,string>} [reasons] a per-node replan reason, overriding `reason`.
 * @param {string} digest guards against a batch that changed in transit since it was computed.
 * @param {Map<string, {id,text}[]>} [approved] compile's approved copy of each node's `defines`.
 * @param {Set<string>} [owned] compile's nodes whose contract may move because its spec was approved.
 * @param {Set<string>} [accepted] compile's decisions a user-approved dropped entry may retire.
 * @param {boolean} [dry] validate only: say whether the batch would be refused, and write nothing.
 * @returns {{ok, problems: object[], warnings: {atomicity: object[], gaps: object[], untraced: object[]}, seqs?: number[]}}
 */
export function addNodes(repo, effort, revisions, { by = 'planner', reason = '', reasons, digest = '', approved, owned, accepted, planned = new Set(), dry = false } = {}) {
  if (!safeSlug(effort)) return { ok: false, problems: [{ node: '', problem: 'not an effort name: ' + JSON.stringify(effort) }] }
  const batch = (Array.isArray(revisions) ? revisions : [revisions])
  if (digest && digestEntries(batch) !== digest) {
    return { ok: false, problems: [{ node: '', problem: 'digest mismatch — the batch changed in transit; nothing was written' }] }
  }
  const normalized = batch.map(normalizeNode)
  const current = readTree(repo, effort)
  if (current.error) return { ok: false, problems: [{ node: '', problem: current.error }] }

  const merged = new Map(current.nodes)
  const ids = new Set()
  const problems = []
  for (const n of normalized) {
    if (ids.has(n.id)) problems.push({ node: n.id, problem: 'appears twice in one batch' })
    ids.add(n.id)
    if (n.retired) merged.delete(n.id)
    else merged.set(n.id, { ...n, seq: Number.MAX_SAFE_INTEGER })
  }
  problems.push(...treeProblems(merged))
  problems.push(...decisionProblems(current.nodes, merged, normalized, { by, approved, owned, accepted }))
  const ours = (n) => (by === 'compile' ? planned.has(n.id) : by !== 'user')
  problems.push(...normalized.filter((n) => !n.retired && ours(n)).flatMap(historyChecks))
  if (problems.length) return { ok: false, problems, warnings: { atomicity: [], gaps: [], untraced: [] } }
  if (dry) return { ok: true, problems: [], warnings: { atomicity: [], gaps: [], untraced: [] } }

  const warnings = {
    atomicity: [...ids].filter((id) => merged.has(id) && merged.get(id).kind === 'leaf')
      .flatMap((id) => checkAtomicity(merged, id, { repo })),
    ...trace(merged, ROOT_ID),
  }

  const written = append(repo, effort, 'nodes', normalized.map((node) => ({ kind: 'node', node })))
  if (!written.ok) return { ok: false, problems: [{ node: '', problem: written.error }], warnings }
  const reasonOf = (n) => (reasons instanceof Map && reasons.get(n.id)) || reason || (n.retired ? 'retired' : 'revised')
  const events = normalized.map((n) => (current.nodes.has(n.id) || n.retired
    ? { kind: 'replanned', execution: '', ...releaseRecord({ node: n.id, reason: reasonOf(n), by }) }
    : { kind: 'planned', node: n.id, execution: '', by }))
  const logged = append(repo, effort, 'events', events)
  if (!logged.ok) return { ok: false, problems: [{ node: '', problem: 'nodes written, events refused: ' + logged.error }], warnings }
  return { ok: true, problems: [], warnings, seqs: written.seqs }
}

/** Pure. A human-readable render of a subtree with derived status, one node per line. */
export function renderTree(nodes, status, rootId = ROOT_ID) {
  const lines = []
  const walk = (id, depth) => {
    const n = nodes.get(id)
    if (!n) return
    const s = status.get(id)
    const detail = n.kind === 'leaf' ? ' [' + n.rigor + (n.role !== 'none' ? '/' + n.role : '') + ']' : n.kind === 'composite' ? '' : ' [' + n.kind + ']'
    lines.push('  '.repeat(depth) + (id === ROOT_ID ? '.' : id.split('/').pop()) + detail + ' — ' + (s ? s.status : '?') + ' — ' + n.title)
    for (const c of childrenOf(nodes, id)) walk(c, depth + 1)
  }
  walk(rootId, 0)
  return lines.join('\n')
}
