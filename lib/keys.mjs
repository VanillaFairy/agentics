// lib/keys.mjs — what a `replanned` record voids, and where each class of stored result on a node
// is new from: a stored result stands while what it was made from is unchanged.
//
// Design: docs/DESIGN.md#p3--state-is-derived-records-are-written-as-things-happen.

const list = (v) => (Array.isArray(v) ? v : [])
const seqOf = (e) => (e && Number.isInteger(e.seq) ? e.seq : 0)

/** Every class of stored result a record may void, with the words a retry shows for running it again. */
export const RESULTS = {
  batch: 'the merge of its batch',
  measure: 'its measurement at that head',
  loop: "its loop's count of rounds",
  ruling: 'the ruling that did not stand',
  step: 'the step that failed',
  approval: 'its approval: it is measured first on what its branch holds',
  read: 'its read of what landed under it',
}

/** The thread prefix a class's own calls run on, where code tells them from the node's work. */
export const THREADS = { read: 'ruler:read:' }

/** Pure. Whether `e` dispatched a round of its node's work: any call but its read, which leaves the work and its approval standing. */
export const isWork = (e) => Boolean(e) && e.kind === 'dispatched' && !String(e.thread || '').includes(THREADS.read)

/**
 * What a retry of each stop voids, by an escalation's reason or a park's return. A park not listed
 * voids nothing, so the stopped step goes on; an escalation not listed its failed step and the
 * measurement it stopped on (`DEFAULT`): the user retries once they fixed what failed it, which no key holds.
 */
export const VOIDS = {
  contract_drift: ['read'],
  merge_conflict: ['batch', 'loop', 'approval'],
  combination_failure: ['batch', 'approval'],
  fails_on_integration: ['batch', 'approval'],
  merge_no_progress: ['batch', 'approval'],
  fails_full_suite: ['batch', 'measure'],
  suite_gate_failed: ['batch', 'measure'],
  merge_batch_failed: ['batch', 'measure'],
  setup_failed: ['step', 'measure'],
  review_incomplete: ['ruling'],
  not_converging: ['loop', 'ruling'],
  review_not_converging: ['loop', 'ruling'],
  verify_not_converging: ['loop', 'ruling'],
  replan_not_converging: ['loop', 'step'],
  spec_refused: ['loop', 'step'],
  compile_refused: ['loop', 'step'],
  prepare_refused: ['loop', 'step'],
  planner_wrote_nothing: ['loop', 'step'],
  plan_blocked: ['loop', 'step'],
  plan_unsplittable: ['loop', 'step'],
  discriminator_undecidable: ['loop', 'step'],
  git_hung: ['loop'],
}
const DEFAULT = ['step', 'measure']

/** What a release that is no retry voids, by its reason: a revision makes all the node's work new; a reason not listed voids nothing. */
const ALL = Object.keys(RESULTS)
const BY_REASON = {
  compiled: ALL,
  revised: ALL,
  retired: ALL,
  decision_changed: ALL,
  recomposed: ALL,
  vetoed: ALL,
  spec_answered: ['step'],
  rewrite_answered: ['step'],
  respecced: ['ruling'],
}

/** What a re-spec of a task voids: compile writes it new. */
export const RESPEC_VOIDS = BY_REASON.compiled

/** Pure. What a retry of `stop` voids: its `VOIDS` row, else nothing for a park or for no stop and `DEFAULT` for an escalation. */
export function voidsOf(stop) {
  if (stop && stop.kind === 'parked') return [...(VOIDS[stop.return] || [])]
  if (!stop || stop.kind !== 'escalated') return []
  return [...(VOIDS[stop.reason] || DEFAULT)]
}

/**
 * Pure. The `replanned` record a release of `node` writes: its `voids` named now, from the stop it
 * answers for a retry, from its reason otherwise, so no later reader reinterprets it.
 */
export function releaseRecord({ node, reason, by, stop = null, ...rest }) {
  const retry = reason === 'retry_escalated'
  const voids = retry ? voidsOf(stop) : [...(BY_REASON[reason] || [])]
  return { node, reason, by, ...(retry ? { stop: seqOf(stop) } : {}), voids, ...rest }
}

/** Pure. The stop `id`'s derived status stands on itself (`status`, `deriveStatus`), null for none. */
export function stopOf({ status }, id) {
  const s = status.get(id)
  return s && s.last && s.last.node === id && (s.last.kind === 'parked' || s.last.kind === 'escalated') ? s.last : null
}

/** Pure. The retry of `id` by `by` as a release: the stop it stands on (`stopOf`), and what that voids. */
export const retryOf = (tree, id, by) => releaseRecord({ node: id, reason: 'retry_escalated', by, stop: stopOf(tree, id) })

/**
 * Pure. Where stored results of class `result` on `id` are new from: the node's own revision, or the
 * latest `replanned` on it whose `voids` names the class, whichever is later; 0 for neither.
 */
export function voidedAt(nodes, events, id, result) {
  if (!RESULTS[result]) throw new Error('no class of stored result ' + JSON.stringify(result))
  let at = seqOf(nodes.get(id))
  for (const e of list(events)) if (e && e.kind === 'replanned' && e.node === id && list(e.voids).includes(result) && seqOf(e) > at) at = e.seq
  return at
}

/**
 * Pure. Where `id`'s latest stop was released: the node's own revision or its latest `replanned`,
 * whichever is later; 0 for neither. A release ends a stop as an item and voids only what it names.
 */
export function releasedAt(nodes, events, id) {
  let at = seqOf(nodes.get(id))
  for (const e of list(events)) if (e && e.kind === 'replanned' && e.node === id && seqOf(e) > at) at = e.seq
  return at
}

/**
 * Pure. The seq windows a unit's journal replays nothing inside: each retry of `id`, from the stop it
 * answers to the retry. A step journaled there recorded the stop, so the stopped step goes on rather
 * than replaying it; a park's retry voids no stored result, yet its stopped step runs again too.
 */
export const stepVoids = (events, id) => list(events)
  .filter((e) => e && e.kind === 'replanned' && e.node === id && Number.isInteger(e.stop) && e.stop > 0)
  .map((e) => [e.stop, seqOf(e)])

/**
 * Pure. The seq span of the attempt that ended in `stop` on `id`: from the release before it (or the
 * node's revision) to the stop. The calls inside it are what a retry of that stop cost last time.
 */
function attemptOf(nodes, events, id, stop) {
  const to = seqOf(stop)
  return [releasedAt(nodes, list(events).filter((e) => e && seqOf(e) < to), id), to]
}

/** Pure. What running `voids` again means, in the words a retry shows. */
export const runsAgainOf = (voids) => (list(voids).length
  ? 'runs again ' + list(voids).map((v) => RESULTS[v] || v).join(', ')
  : 'runs nothing again; the stopped step goes on')

/**
 * Pure. What a retry of `stop` on `id` runs again and what that cost last time: the classes it voids
 * (`voidsOf`), and the calls on `id` inside the attempt the stop ended (`attemptOf`), from `calls`
 * (`callsOf` in lib/run.mjs, `{node, seq, usd, thread}`): only their own (`THREADS`) when every class
 * voided has a thread. A retry voiding nothing costs nothing again. `voids` names another answer's
 * classes: a re-spec's (`RESPEC_VOIDS`).
 */
export function againOf(nodes, events, id, stop, calls, voids = voidsOf(stop)) {
  const [from, to] = stop ? attemptOf(nodes, events, id, stop) : [0, 0]
  const own = voids.every((v) => THREADS[v]) ? (c) => voids.some((v) => String(c.thread || '').includes(THREADS[v])) : () => true
  const spent = voids.length ? list(calls).filter((c) => c && c.node === id && c.seq > from && c.seq <= to && own(c)) : []
  const cost_usd = spent.length ? Math.round(spent.reduce((n, c) => n + c.usd, 0) * 100) / 100 : null
  return { runs_again: runsAgainOf(voids), cost_usd, calls_n: spent.length }
}

/** Pure. `againOf`'s answer in the words the user reads: "runs again …; $x last time (n calls)". */
export const againText = ({ runs_again, cost_usd, calls_n }) =>
  runs_again + (cost_usd === null ? '' : '; $' + cost_usd.toFixed(2) + ' last time (' + calls_n + ' calls)')

/** The folder fields a survey of its ground is asked from: a change to one makes the survey new. */
export const SURVEYED = ['title', 'intent']

/**
 * Pure. The seq of the revision of `id` since which `fields` have stood as they are now: the oldest
 * of its latest revisions that all agree on them. `revisions` the effort's node log; 0 for none.
 */
export function madeAt(revisions, id, fields) {
  const mine = list(revisions).filter((r) => r && r.node && r.node.id === id && Number.isInteger(r.seq)).sort((a, b) => a.seq - b.seq)
  if (mine.length === 0) return 0
  const of = (r) => JSON.stringify(fields.map((f) => r.node[f] ?? null))
  const now = of(mine[mine.length - 1])
  let at = mine[mine.length - 1].seq
  for (let i = mine.length - 2; i >= 0 && of(mine[i]) === now; i--) at = mine[i].seq
  return at
}

/** The node fields its brief is composed from: a change to one makes the task as planned new. */
export const ASKED = ['intent', 'context', 'acceptance', 'decisions', 'consumes', 'provides']

/** Pure. Whether two revisions of a node differ in what its producer is asked. */
export const askedMoved = (was, now) => ASKED.some((f) => JSON.stringify(was && was[f]) !== JSON.stringify(now && now[f]))

/** Pure. What a `dispatched` call was asked from: its role on its node and thread, its system prompt, its brief and the messages it carries. */
const askedKey = (e) => JSON.stringify([e.role, e.node, e.thread, e.prompt, e.brief_digest, list(e.carries)])

/**
 * Pure. The calls asked again at an equal key: a fresh call — one that opened its session — whose
 * whole input (`askedKey`) equals an earlier fresh call's that had returned before it was dispatched.
 * A dispatch opened again in a new session, after a cut-off or a host stop, resumes itself and asks
 * nothing again. `entries` an execution's state lines, in seq order; each `{node, role, first, again}`,
 * the dispatches.
 */
export function equalKeys(entries) {
  const sessions = new Set()
  const dispatches = new Set()
  const answered = new Set()
  const asked = new Map()
  const out = []
  for (const e of list(entries)) {
    if (e && e.kind === 'returned' && e.status === 'returned') answered.add(e.dispatch)
    if (!e || e.kind !== 'dispatched' || typeof e.dispatch !== 'string' || !e.brief_digest) continue
    const fresh = !sessions.has(e.session) && !dispatches.has(e.dispatch)
    sessions.add(e.session)
    dispatches.add(e.dispatch)
    if (!fresh) continue
    const key = askedKey(e)
    const earlier = asked.get(key) || []
    const first = earlier.find((d) => answered.has(d))
    if (first) out.push({ node: String(e.node || ''), role: String(e.role || ''), first, again: e.dispatch })
    else asked.set(key, [...earlier, e.dispatch])
  }
  return out
}
