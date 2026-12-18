// lib/schedule.mjs — what an execution launches next, computed from the tree on disk.
//
// Design: docs/DESIGN.md#scheduling. Pure: the `schedule` boundary reads the node records, the
// event log and this execution's state log, records the plugin faults the execute program names
// first, and hands everything here. The program holds no copy of the tree; it says what it has in
// flight and runs what comes back.

import { ROOT_ID, ancestorsOf, entriesOverlap } from './store.mjs'
import { coupledOf, ordered } from './atomicity.mjs'
import { num } from './numbers.mjs'
import { releasedAt } from './keys.mjs'
import { childrenOf, cycleOf, ownReview, ownerOf, plannerTakesUp, predecessorOf, promiserOf, subtreeOf, unitsOf } from './tree.mjs'

const STOPPED = ['escalated', 'parked']
const list = (v) => (Array.isArray(v) ? v : [])

/** Why a node stopped: an escalation's `reason`, a park's `return`. */
const whyOf = (e) => (e ? e.reason || e.return || '' : '')

/**
 * Pure. The facts every rule reads, bound once.
 *
 * @param {{nodes: Map, status: Map, events?: object[], root: string,
 *   running?: string[], planning?: string[], held?: string[], faults?: object[], integrationOf?: (id: string) => object|null,
 *   stale?: (id: string) => boolean, answered?: (id: string, seq: number) => boolean}} input `stale`: `stale` in
 *   lib/approval.mjs, bound to the effort; `answered`: whether the user's words answer `id`'s park at `seq` (`answersTo`)
 */
function view(input) {
  const { nodes, status, root } = input
  const running = new Set(input.running || [])
  const planning = new Set(input.planning || [])
  // Held by the invocation on a plugin fault: nothing launches it again until the next one.
  const held = new Set(input.held || [])
  const integrationOf = input.integrationOf || (() => null)
  const stale = input.stale || (() => false)
  const answered = input.answered || (() => false)
  const events = input.events || []
  const faultedAt = (id) => (input.faults || []).reduce((at, e) => (e.node === id ? Math.max(at, e.seq || 0) : at), 0)
  /** The node's latest stop, a park or an escalation, is released (`releasedAt`): a retry, an answer or a revision is newer. */
  const stopCleared = (id) => {
    const stop = events.filter((e) => (e.kind === 'parked' || e.kind === 'escalated') && e.node === id).pop()
    return Boolean(stop) && releasedAt(nodes, events, id) > stop.seq
  }
  const statusOf = (id) => (status.get(id) || {}).status || 'planned'
  const lastOf = (id) => (status.get(id) || {}).last || null
  const inScope = (id) => id === root || ancestorsOf(id).includes(root)
  const scope = subtreeOf(nodes, root)
  const isLeaf = (id) => nodes.has(id) && nodes.get(id).kind === 'leaf'
  const isGroup = (id) => nodes.has(id) && nodes.get(id).kind === 'group'
  const depsOf = (id) => [...new Set([id, ...ancestorsOf(id)].flatMap((a) => (nodes.get(a) || {}).deps || []))]

  /** A running or replanning unit on the node or an ancestor: nothing below it moves meanwhile. */
  const busy = (id) => held.has(id) || [id, ...ancestorsOf(id)].some((a) => running.has('leaf:' + a) || running.has('plan:' + a) || planning.has(a))

  /** A cycle predecessor needs only approval: its successor is cut from its branch. */
  const cyclePredecessor = (id, dep) => Boolean(nodes.get(id)) && (predecessorOf(nodes, nodes.get(id)) || {}).id === dep

  /** The dep (or its ancestor just below the lowest common ancestor) merged where this leaf is cut.
   * Groups have no branch, so the chains pass over them: a dep in another group of the same folder
   * is ready once it merged, not once its whole group did. A dep that is itself a group is ready
   * once every task in it merged. */
  const depReady = (id, dep) => {
    if (!nodes.has(dep)) return false
    if (cyclePredecessor(id, dep)) return ['approved', 'merged'].includes(statusOf(dep))
    const up = [id, ...ancestorsOf(id).filter((a) => !isGroup(a))]
    const chain = [dep, ...ancestorsOf(dep).filter((a) => !isGroup(a))]
    const lca = up.find((x) => chain.includes(x))
    const at = chain.indexOf(lca)
    if (at <= 0) return true
    return ['merged', 'landed'].includes(statusOf(chain[at - 1]))
  }

  /** The escalated or parked node a leaf waits behind, through its dependencies, or ''. */
  const blockedBy = (id, seen = new Set()) => {
    if (seen.has(id)) return ''
    seen.add(id)
    if (!nodes.has(id)) return ''
    for (const dep of depsOf(id)) {
      if (STOPPED.includes(statusOf(dep))) return dep
      const deeper = blockedBy(dep, seen)
      if (deeper) return deeper
    }
    return ''
  }

  /** Two leaves that expect a common file and no dependency orders: the scheduler keeps them apart. */
  const meets = (a, b) => {
    const x = nodes.get(a)
    const y = nodes.get(b)
    return a !== b && x.expects.some((p) => y.expects.some((q) => entriesOverlap(p, q))) && !ordered(nodes, a, b)
  }

  /** The leaf `id` meets that runs in this execution, or is active or approved and unmerged anywhere, or ''. */
  const contendedBy = (id) => [...nodes.keys()].find((o) => isLeaf(o) && meets(id, o) &&
    (running.has('leaf:' + o) || ['active', 'approved'].includes(statusOf(o)))) || ''

  return {
    ...input, running, planning, integrationOf, statusOf, lastOf, inScope, scope, isLeaf, isGroup,
    busy, depReady, depsOf, blockedBy, stale, answered, stopCleared, meets, contendedBy, faultedAt,
  }
}

const runningOf = (v, unit) => [...v.running].filter((k) => k.startsWith(unit + ':')).length

/**
 * The ready leaves, up to the pool. A leaf under a folder whose plan is due (`planned`, launched now
 * or once a slot frees) waits: its node is the one that plan replaces. A leaf whose `expects` meets
 * a running, active or approved leaf waits, and so does one that meets a leaf this pass launches;
 * `advisory` launches such leaves too, one per pass, for a pass that would otherwise launch nothing
 * while nothing runs: a prediction defers work, it never holds it.
 */
function leavesToLaunch(v, maxParallel, stopping, { advisory = false, planned = new Set() } = {}) {
  if (stopping) return []
  const out = []
  const coupledRunning = [...v.running].some((k) => k.startsWith('leaf:') && coupledOf(v.nodes, k.slice(5)))
  for (const id of v.scope) {
    if (!v.isLeaf(id) || !['planned', 'active'].includes(v.statusOf(id)) || v.busy(id)) continue
    if (ancestorsOf(id).some((a) => planned.has(a))) continue
    if (v.blockedBy(id) || !v.depsOf(id).every((d) => v.depReady(id, d))) continue
    if (coupledOf(v.nodes, id) && (coupledRunning || out.some((o) => coupledOf(v.nodes, o)))) continue
    if (out.some((o) => v.meets(id, o))) continue
    if (v.contendedBy(id) && !advisory) continue
    out.push(id)
    if (advisory) break
  }
  return out.slice(0, Math.max(0, maxParallel - runningOf(v, 'leaf')))
}

/** Pure. Whether folder `id`'s planner was dispatched after `seq` and after the folder's latest fault, a plan a fault ended having ended. */
const plannedSince = (v, id, seq) => (v.events || []).some((e) => e.kind === 'dispatched' && e.role === 'planner' && e.node === id &&
  (e.seq || 0) > Math.max(seq, v.faultedAt(id)))

/** Pure. Whether a plan of folder `id` is under way: a planner dispatch on it newer than its latest compile. */
function planInFlight(v, id) {
  const compiled = (v.events || []).reduce((at, e) => (e.kind === 'replanned' && e.reason === 'compiled' && e.node === id ? Math.max(at, e.seq || 0) : at), 0)
  return plannedSince(v, id, compiled)
}

/**
 * Pure. The planner's latest `waits` on folder `id` that still holds: newer than the folder's revision,
 * with an entry it names not yet merged where `id` is cut. A revision of the folder voids it.
 */
const waitingOn = (v, id) => {
  const w = (v.events || []).findLast((e) => e.kind === 'waits' && e.node === id)
  return Boolean(w) && w.seq > ((v.nodes.get(id) || {}).seq || 0) && list(w.on).some((d) => !v.depReady(id, d))
}

/** Pure. Whether folder `id`'s park is its own planner's word (`said` by a planner dispatch on it). */
const plannerSaid = (v, id, park) => Boolean(park && park.said) &&
  (v.events || []).some((e) => e.kind === 'dispatched' && e.dispatch === park.said && e.role === 'planner' && e.node === id)

/** Every folder whose plan is due now, whatever the free plan slots: `schedule` launches as many as fit. */
function plansDue(v) {
  const out = []
  for (const id of v.scope) {
    const n = v.nodes.get(id)
    if (n.kind === 'leaf' || n.kind === 'group' || v.busy(id)) continue
    // A planner's rewrite of an ancestor, not yet compiled, may drop or rename this folder: its compile decides first.
    if (ancestorsOf(id).some((a) => (v.nodes.get(a) || {}).author === 'planner' && v.stale(a))) continue
    const s = v.statusOf(id)
    if (childrenOf(v.nodes, id).length === 0 && !['parked', 'escalated', 'merged', 'landed'].includes(s)) {
      // A plan whose planner said it rests on what an `after` entry makes waits until that entry merged where it is cut.
      if (!waitingOn(v, id)) out.push({ unit: 'plan', id, why: '' })
      continue
    }
    // A stale planner-written folder, under a park the session answers by an edit, a stop since
    // released (retried, answered), or no stop and no plan of it in flight (the session's edit, such as
    // a leaf's missing `runs`): the edit is reviewed and prepared. A plan that stops leaves a stop of
    // its own, and one that prepares leaves nothing stale. A question, or any park its own planner
    // said, is answered only by the user's recorded words: the planner's edits before it read as stale too.
    const park = v.lastOf(id)
    const asks = whyOf(park) === 'needs_decision' || plannerSaid(v, id, park)
    const answerable = s === 'parked' && whyOf(park) !== 'spec_changed' && (!asks || v.answered(id, park.seq))
    const settled = !STOPPED.includes(s) && !planInFlight(v, id)
    if (n.author === 'planner' && v.stale(id) && (answerable || v.stopCleared(id) || settled)) {
      out.push({ unit: 'plan', id, why: 'spec_edited' })
      continue
    }
    // A planner-written folder its compile parked `spec_changed`: re-derived once per park, so
    // again only while no planner dispatch on it is newer than the park and the folder's latest fault.
    if (s !== 'parked' || !plannerTakesUp(n, park)) continue
    if (!plannedSince(v, id, park.seq)) out.push({ unit: 'plan', id, why: 'spec_changed' })
  }
  return out
}

/**
 * Due plans in dependency order, ties in tree order: a folder waits behind every unprepared folder its
 * `after` names (its own or an ancestor's) and behind the unprepared provider of a contract it consumes
 * unless that provider's plan runs; its rank is the longest such chain, so scarce plan slots go to what
 * the folders after it build on, and designing ahead takes only the slots left.
 */
function byReadiness(v, due) {
  const dueIds = new Set(due.map((p) => p.id))
  const designing = (id) => v.running.has('plan:' + id) || v.planning.has(id)
  const unprepared = (id) => [id, ...ancestorsOf(id)].some((a) => {
    const n = v.nodes.get(a)
    if (!n || n.kind === 'leaf' || n.kind === 'group') return false
    return designing(a) || dueIds.has(a) || (childrenOf(v.nodes, a).length === 0 && !['merged', 'landed'].includes(v.statusOf(a)))
  })
  const providers = [...v.nodes.values()].filter((n) => list(n.provides).length)
  const waitsOn = (id) => {
    const after = v.depsOf(id).filter(unprepared)
    const contracts = list((v.nodes.get(id) || {}).consumes).map((c) => (promiserOf(providers, c.name) || {}).id)
      .filter((p) => p && !designing(p) && unprepared(p))
    return [...after, ...contracts].filter((d) => d !== id && !ancestorsOf(id).includes(d) && !ancestorsOf(d).includes(id))
  }
  const rank = new Map()
  const rankOf = (id, path = new Set()) => {
    if (rank.has(id)) return rank.get(id)
    if (path.has(id)) return 0
    path.add(id)
    const r = waitsOn(id).reduce((m, d) => Math.max(m, 1 + rankOf(d, path)), 0)
    path.delete(id)
    rank.set(id, r)
    return r
  }
  return due.map((p, i) => ({ p, i, r: rankOf(p.id) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.p)
}

/** Approved children waiting on one integration branch, a cycle only whole and led by its red. */
function mergesToLaunch(v, maxParallel, approvedHead) {
  const byTarget = new Map()
  const add = (target, child) => {
    if (!byTarget.has(target)) byTarget.set(target, { unit: 'merge', target, children: [], cycles: [] })
    byTarget.get(target).children.push(child)
  }
  for (const id of v.scope) {
    if (v.isGroup(id)) continue
    const target = ownerOf(v.nodes, id)
    if (target === null || v.running.has('merge:' + target) || STOPPED.includes(v.statusOf(target))) continue
    if (v.isLeaf(id)) {
      if (v.statusOf(id) !== 'approved' || v.running.has('leaf:' + id)) continue
      const cycle = cycleOf(v.nodes, id)
      if (cycle.length) {
        if (cycle[0] !== id || !cycle.every((m) => v.statusOf(m) === 'approved' && !v.running.has('leaf:' + m))) continue
        // A red's tests fail for want of the code by design: a cycle with no green yet waits for it.
        if (v.nodes.get(cycle[cycle.length - 1]).role === 'red') continue
        for (const m of cycle) add(target, { id: m, head_sha: approvedHead(m) })
        byTarget.get(target).cycles.push(cycle)
        continue
      }
      add(target, { id, head_sha: approvedHead(id) })
    } else if (v.statusOf(id) === 'integrated' && !v.busy(id)) {
      // A folder being planned, its review's findings answered, is not done: its parent takes it once that plan ends.
      add(target, { id, head_sha: (v.integrationOf(id) || {}).head || '' })
    }
  }
  return [...byTarget.values()].slice(0, maxParallel)
}

/** Pure. Whether leaf `id` was adopted on the user's word: a `merged` event that carries `by`. */
const adoptedIn = (events, id) => events.some((e) => e.kind === 'merged' && e.node === id && typeof e.by === 'string' && e.by !== '')

/** Pure. Composite `id`'s work agentics did not produce: its adopted units (among `units`) with their commits, and the commits of its `outside` events. */
export function outsideWorkOf(events, id, units) {
  const leaves = list(units).filter((k) => adoptedIn(events, k))
    .map((k) => ({ id: k, commits: list((events.findLast((e) => e.kind === 'merged' && e.node === k) || {}).commits) }))
  const commits = events.filter((e) => e.kind === 'outside' && e.node === id).flatMap((e) => list(e.commits))
  return { leaves, commits }
}

/**
 * A composite's integration review: what it covers, and whether it is earned — at the root
 * whenever something merged there, below it when a child had no review loop of its own or two or
 * more children with work meet there. Work adopted or committed outside an execution earns it too.
 */
function reviewFor(v, id) {
  const events = v.events || []
  const kids = unitsOf(v.nodes, id)
  const unreviewed = kids.filter((k) => v.isLeaf(k) && (!ownReview(v.nodes.get(k)) || adoptedIn(events, k)))
  const withWork = kids.filter((k) => !v.isLeaf(k) || v.nodes.get(k).rigor !== 'verify')
  const outside = outsideWorkOf(events, id, kids)
  const where = v.integrationOf(id)
  const earned = Boolean(where) && (id === ROOT_ID ||
    unreviewed.some((k) => v.nodes.get(k).rigor !== 'verify') || withWork.length >= num('review_with_work') ||
    outside.leaves.length > 0 || outside.commits.length > 0)
  return { unit: 'review', id, earned, where, children: kids, unreviewed }
}

/**
 * Pure. The `after` entries of folder `id`, its own and its ancestors', whose work has not merged where
 * `id` is cut: what the tree a plan of it pins now does not hold. `input` as for `view`.
 */
export function unbuiltOf(input, id) {
  const v = view(input)
  return v.depsOf(id).filter((d) => !v.depReady(id, d))
}

/** Pure. The integration review of composite `id` as `schedule` would launch it; see `view` for `input`. */
export const reviewOf = (input, id) => reviewFor(view(input), id)

/**
 * The integration review of every composite `reviewing`: its children merged, no review standing,
 * and no plan of it or an ancestor running or due (`planned`, every due plan, launched now or once a
 * slot frees), which may add the work its spec's claims describe.
 */
function reviewsToLaunch(v, maxParallel, planned) {
  const out = []
  for (const id of v.scope) {
    if (v.running.has('review:' + id) || v.statusOf(id) !== 'reviewing') continue
    // A stale planner's folder is reviewed once its new plan is compiled.
    if (v.nodes.get(id).author === 'planner' && v.stale(id)) continue
    if (v.busy(id) || [id, ...ancestorsOf(id)].some((a) => planned.has(a))) continue
    out.push(reviewFor(v, id))
  }
  return out.slice(0, Math.max(0, maxParallel - runningOf(v, 'review')))
}

/**
 * Pure. What to launch now: leaves by readiness under the pool, folders to plan, merge batches,
 * integration reviews. Every list is capped by `maxParallel`, so what comes back is bounded by the
 * pool, never by the size of the effort. `idle` when nothing runs and nothing launches.
 *
 * @param {object} input see `view`, plus `stopping`, `maxParallel`, `approvedHead(id)`
 * @returns {{launch: object[], idle: boolean}}
 */
export function schedule(input) {
  const v = view(input)
  const max = Number.isInteger(input.maxParallel) && input.maxParallel > 0 ? input.maxParallel : 1
  const due = byReadiness(v, plansDue(v))
  const plans = due.slice(0, Math.max(0, max - runningOf(v, 'plan')))
  const merges = mergesToLaunch(v, max, input.approvedHead || (() => ''))
  const planned = new Set(due.map((p) => p.id))
  const reviews = reviewsToLaunch(v, max, planned)
  let leaves = leavesToLaunch(v, max, input.stopping, { planned })
  if (leaves.length + plans.length + merges.length + reviews.length === 0 && v.running.size === 0) {
    leaves = leavesToLaunch(v, max, input.stopping, { advisory: true, planned })
  }
  const launch = [...plans, ...leaves.map((id) => ({ unit: 'leaf', id })), ...merges, ...reviews]
  return { launch, idle: launch.length === 0 && v.running.size === 0 }
}

/**
 * Pure. Where an execution's subtree stands, for its return: counts, one line per node the user
 * must act on, how many leaves wait behind each stopped node, through their dependencies, and the
 * approved leaves held: behind a stopped member of their cycle, or behind the leaf a serialize
 * ruling makes them wait on.
 */
export function summarize(input) {
  const v = view(input)
  const leaves = v.scope.filter(v.isLeaf)
  const waiting = leaves.filter((id) => ['planned', 'active'].includes(v.statusOf(id)))
  const behind = new Map()
  for (const id of waiting) {
    const by = v.blockedBy(id)
    if (by) behind.set(by, (behind.get(by) || 0) + 1)
  }
  const stopped = v.scope.filter((id) => STOPPED.includes(v.statusOf(id)) && v.lastOf(id))
    .map((id) => {
      const last = v.lastOf(id)
      return { id, status: v.statusOf(id), reason: whyOf(last) }
    })
  const held = leaves.filter((id) => v.statusOf(id) === 'approved')
    .map((id) => ({ id, behind: cycleOf(v.nodes, id).find((m) => STOPPED.includes(v.statusOf(m))) }))
    .filter((h) => h.behind)
  const merged = leaves.filter((id) => v.statusOf(id) === 'merged').length
  const rootStatus = v.statusOf(v.root)
  return {
    nodes_n: v.scope.length,
    leaves_n: leaves.length,
    merged_n: merged,
    not_merged_n: leaves.length - merged,
    blocked_n: [...behind.values()].reduce((a, b) => a + b, 0),
    blocked: [...behind].map(([by, n]) => ({ blocked_by: by, leaves_n: n })),
    root_status: rootStatus,
    root_done: ['integrated', 'merged', 'landed'].includes(rootStatus),
    done: merged === leaves.length && (v.root === ROOT_ID || rootStatus === 'merged'),
    stopped,
    held,
  }
}
