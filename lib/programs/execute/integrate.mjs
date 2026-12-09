// lib/programs/execute/integrate.mjs — the execute program's integration units: a merge-batch, after
// the read each approved leaf owes for what landed since it opened; a composite's suite gate and
// integration review, handed the paths its children's work shared and merged without a ruling.
//
// Design: docs/DESIGN.md#landing-and-drift.

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { pausedNow } from '../../boundaries/execution.mjs'
import { folderReview, integrationDelta, integrationUnits, lastReview, specAnchorOf, specHashOf } from '../../boundaries/integration.mjs'
import { mergeBatch, suiteGate } from '../../boundaries/merge.mjs'
import { dispatchFailed, faultRecords, recordAll } from '../../boundaries/records.mjs'
import { guidanceOf } from '../../brief.mjs'
import { integrationBrief } from '../../briefs/execute.mjs'
import { meetsAt } from '../../contention.mjs'
import { changedFiles } from '../../integration.mjs'
import { readLog } from '../../ledger.mjs'
import { outsideWorkOf } from '../../schedule.mjs'
import { SECTIONS, designHeadings, goalOf, hashSpec, keptSpecDiff, parseSpec, specSections } from '../../spec.mjs'
import { ROOT_ID, ancestorsOf, blobsAt, parentOf, posix, readConfig, readJson, reviewPath, specPath, worktreeOf } from '../../store.mjs'
import { journalsOf } from '../../resume.mjs'
import { dependsOn } from '../../atomicity.mjs'
import { cycleOf, definedFor, readTree, subtreeOf } from '../../tree.mjs'
import { undiscriminated } from '../../verdict.mjs'
import { restateOf } from '../../reactions.mjs'
import { briefRoomOf, deliver, dispatch, step, stepped } from '../common.mjs'
import { planFolder } from './folder.mjs'
import { readUnit } from './read.mjs'

const list = (v) => (Array.isArray(v) ? v : [])
const stateOf = (xc) => readLog(xc.repo, xc.effort, 'state:' + xc.execution).entries

/** The tree's nodes and events and the execution's state as they stand, which fault records read. */
function atNow(xc) {
  const tree = readTree(xc.repo, xc.effort)
  return { nodes: tree.nodes, events: tree.events, state: stateOf(xc) }
}

/** A fault on `node`, recorded: it holds the node for the rest of the run. */
function fault(xc, node, channel, detail) {
  recordAll(xc, faultRecords(node, channel, detail, atNow(xc)))
}

/**
 * The read each approved leaf of `children` owes before it merges (`readUnit` at `merge`, in its
 * worktree at its approved head): what landed under it since it opened and no read covered. A leaf
 * whose read found its premise gone is parked by the read, and one whose read failed is held: each
 * stays out of the batch, and a cycle stays out whole. A leaf with no worktree left is not read: it
 * merges, and its line says it was measured at the merged head only.
 */
async function readFirst(ctx, xc, children, cycles) {
  const tree = readTree(xc.repo, xc.effort)
  const out = new Set()
  for (const c of children) {
    if ((tree.nodes.get(c.id) || {}).kind !== 'leaf') continue
    const cwd = resolve(worktreeOf(xc.repo, xc.effort, c.id))
    if (!existsSync(cwd)) continue
    const read = await readUnit(ctx, xc, { ids: [c.id], at: 'merge', cwd, head: c.head_sha })
    if (read.outcome === 'failed' || read.results.some((r) => r.state === 'gone')) out.add(c.id)
  }
  const kept = (id) => !out.has(id) && !cycleOf(tree.nodes, id).some((m) => out.has(m))
  return { children: children.filter((c) => kept(c.id)), cycles: cycles.filter((cy) => cy.every(kept)), held: [...out] }
}

/**
 * A merge-batch into `target` (`schedule`'s merge launch), after the read its approved leaves owe
 * (`readFirst`). A refusal is a `program` fault on the target. The leaves that failed alone, and
 * those a conflict sends to a rebase round, come back for the program to relaunch (their failures or
 * the rebase wait as a message); `shared` names the units that merged on paths another folder's
 * leaf shares, without a ruling; `marks` are what the landing reached, `unmarked` the consumers of
 * what it touched that carry no mark, their contract's provider having landed it.
 *
 * @param {object} ctx the program's context
 * @param {object} xc the execution's context
 * @param {{target: string, children?: {id: string, head_sha: string}[], cycles?: string[][]}} args
 * @returns {Promise<{outcome: 'done'|'stopped'|'held'|'faulted', merged: {id: string, merged_sha: string}[],
 *   failed_alone: {id: string}[], rebase: {id: string}[], marks: {node: string, contract: string, files_n: number}[],
 *   unmarked: {node: string, contract: string}[], shared: {id: string, with: string[]}[], read_held: string[], unexamined_n: number}>}
 */
export async function mergeUnit(ctx, xc, { target, children = [], cycles = [] }) {
  const read = await readFirst(ctx, xc, children, cycles)
  const none = { merged: [], failed_alone: [], rebase: [], marks: [], unmarked: [], shared: [], read_held: read.held, unexamined_n: 0 }
  if (children.length && read.children.length === 0) return { outcome: 'done', ...none }
  const out = await mergeBatch(xc, { target, children: read.children, cycles: read.cycles, sleep: ctx.sleep, paused: () => pausedNow(xc) > 0 })
  if (!out.ok) {
    fault(xc, target, 'program', out.error.kind + ': ' + out.error.message)
    return { outcome: 'faulted', ...none }
  }
  return {
    outcome: out.status, merged: out.merged, failed_alone: out.failed_alone, rebase: out.rebase, marks: out.marks, unmarked: out.unmarked,
    shared: out.shared, read_held: read.held, unexamined_n: out.unexamined_n,
  }
}

/**
 * The suite gate on `target`'s integration head. A refusal is a `program` fault on the target.
 * A passed gate's `review` says whether the integration review is earned there, and `requests` are
 * what its goal lines draw (`goalRequests`).
 *
 * @param {object} ctx the program's context
 * @param {object} xc the execution's context
 * @param {{target: string}} args
 * @returns {Promise<{outcome: 'passed'|'failed'|'stopped'|'held'|'faulted', review: ''|'earned'|'not_earned', head_sha: string}>}
 */
export async function gateUnit(ctx, xc, { target }) {
  const out = await suiteGate(xc, { target, sleep: ctx.sleep })
  if (!out.ok) {
    fault(xc, target, 'program', out.error.kind + ': ' + out.error.message)
    return { outcome: 'faulted', review: '', head_sha: '', requests: [] }
  }
  return { outcome: out.status !== 'done' ? out.status : out.passed ? 'passed' : 'failed', review: out.review, head_sha: out.head_sha, record: out.record, requests: list(out.requests) }
}

/**
 * Each decision folder `id` defines, with the seqs of the merges beneath the folder that carry an
 * entry realising it and the blob at `head` of each file those merges touched, the code it rests
 * on: what a `decision:<id>` unit is anchored to (`integrationUnits`).
 */
function decisionsOf(repo, tree, id, head) {
  const merges = tree.events.filter((e) => e.kind === 'merged' && typeof e.node === 'string' && ancestorsOf(e.node).includes(id))
    .map((e) => ({ seq: e.seq, sha: String(e.merged_sha || ''), realises: new Set(subtreeOf(tree.nodes, e.node).flatMap((k) => list((tree.nodes.get(k) || {}).decisions))) }))
  const touched = new Map()
  const filesOf = (sha) => {
    if (!touched.has(sha)) touched.set(sha, sha ? changedFiles(repo, sha + '^1', sha) : [])
    return touched.get(sha)
  }
  return tree.nodes.get(id).defines.map((d) => {
    const mine = merges.filter((m) => m.realises.has(d.id))
    const paths = [...new Set(mine.flatMap((m) => filesOf(m.sha)))].sort()
    const blobs = blobsAt(repo, head, paths)
    return { id: d.id, text: d.text, merges: mine.map((m) => m.seq), rests: paths.map((p) => [p, blobs.get(p) || 'deleted']) }
  })
}

/**
 * Pure. Each pair of leaves whose work merged on shared paths without a ruling and meets at folder
 * `id` (`meetsAt`), once per pair: `{unit: 'overlap:<a>|<b>', a, b, paths}`, the pair sorted.
 */
function overlapsAt(tree, id) {
  const by = new Map()
  for (const e of tree.events.filter((x) => x.kind === 'overlap' && meetsAt(tree.nodes, x.node, x.with) === id)) {
    const [a, b] = [e.node, e.with].sort()
    const unit = 'overlap:' + a + '|' + b
    by.set(unit, { unit, a, b, paths: [...new Set([...((by.get(unit) || {}).paths || []), ...e.paths])].sort() })
  }
  return [...by.values()]
}

/** The user's answers recorded on folder `id`, the latest per question. */
function answersOn(xc, id) {
  const answers = new Map()
  for (const l of readLog(xc.repo, xc.effort, 'ledger').entries) {
    if (l.kind === 'answered' && list(l.nodes).includes(id)) for (const a of list(l.answers)) answers.set(a.question, a)
  }
  return [...answers.values()]
}

/**
 * The existing tests the approved leaves under `folder` rewrote outside what they expected: the
 * `tests_rewritten` of each one's measurement at its approved head, from every execution's journal.
 */
function rewrittenUnder(xc, tree, folder) {
  const observed = journalsOf(xc.repo, xc.effort, xc.execution).filter((e) => e.kind === 'verify-observed')
  const files = []
  for (const id of subtreeOf(tree.nodes, folder).filter((k) => (tree.nodes.get(k) || {}).kind === 'leaf')) {
    const approval = tree.events.filter((e) => e.kind === 'approved' && e.node === id).pop()
    const line = approval && observed.filter((e) => e.node === id && e.head_sha === approval.head_sha).pop()
    files.push(...list(line && line.tests_rewritten))
  }
  return [...new Set(files)]
}

/** The majors each leaf under `folder` was approved with: `majors` of the review record its approval closed on. */
function majorsUnder(xc, tree, folder) {
  const out = []
  for (const id of subtreeOf(tree.nodes, folder).filter((k) => (tree.nodes.get(k) || {}).kind === 'leaf')) {
    const approval = tree.events.findLast((e) => e.kind === 'approved' && e.node === id)
    const record = approval && approval.review_rounds ? readJson(reviewPath(xc.repo, xc.effort, approval.execution || xc.execution, id, approval.review_rounds)) : null
    out.push(...list(record && record.majors).map((m) => ({ leaf: id, ...m })))
  }
  return out
}

/** What a reviewer's brief holds of a sub-effort's spec; its Design and Evidence stay behind the path. */
const CORE = ['Intent', 'Decisions', 'Plan']
/** What a reviewer's brief holds of its own folder's spec, the yardstick; its Evidence stays behind the path. */
const YARDSTICK = SECTIONS.filter((name) => name !== 'Evidence')

/** The spec of each sub-effort of folder `id`, its children with a spec of their own: `{id, path, text}`, `path` absolute because the reviewer's worktree holds no store. */
function childSpecs(xc, tree, id) {
  return [...tree.nodes.values()].filter((n) => parentOf(n.id) === id && n.id !== id && ['composite', 'design'].includes(n.kind)).flatMap((n) => {
    const path = posix(resolve(specPath(xc.repo, xc.effort, n.id)))
    try {
      return [{ id: n.id, path, text: readFileSync(path, 'utf8') }]
    } catch {
      return []
    }
  })
}

/**
 * Pure. The entries outside folder `id` that wait on it and have not merged, each the topmost such
 * (a waiting folder stands for its entries), with the decisions it realises: `{id, title, context, decisions}`.
 */
function laterEntries(tree, id) {
  const inside = new Set(subtreeOf(tree.nodes, id))
  const waits = new Set([...tree.nodes.keys()].filter((k) => !inside.has(k) && !ancestorsOf(id).includes(k) && k !== ROOT_ID &&
    !['merged', 'integrated'].includes((tree.status.get(k) || {}).status) && dependsOn(tree.nodes, k, id)))
  return [...waits].filter((k) => !waits.has(parentOf(k))).map((k) => {
    const n = tree.nodes.get(k)
    const defined = definedFor(tree.nodes, k)
    return { id: k, title: n.title, context: String(n.context || '').trim(), decisions: list(n.decisions).map((d) => ({ id: d, text: (defined.get(d) || {}).text || '' })) }
  })
}

/**
 * Pure. The closed list a folder review's findings name their units from: the units it rules but a
 * past claim, each criterion of a task under folder `id` (`criterion:<leaf>#<n>`), and each part of
 * the folder's Design (`design:<heading>`).
 */
function closedUnits(tree, id, units, spec) {
  const leaves = subtreeOf(tree.nodes, id).map((k) => tree.nodes.get(k)).filter((n) => n && n.kind === 'leaf')
  return [...units.filter((u) => !u.startsWith('claim:')), ...leaves.flatMap((n) => list(n.acceptance).map((_, i) => 'criterion:' + n.id + '#' + (i + 1))),
    ...designHeadings(spec).map((h) => 'design:' + h)]
}

/**
 * A finished composite (`schedule`'s review launch: `{id, where, unreviewed}`): its suite gate,
 * then, where the gate passed and earned the review, a fresh integration reviewer on
 * `integration:<folder>:<n>`, read-only in the folder's worktree, handed the folder's spec, the
 * merged span, the work agentics did not produce (`outsideWorkOf`: adopted leaves and outside commits), its sub-efforts' specs
 * (`childSpecs`) held to the room the rest of the brief leaves, the entries that run after it (`laterEntries`) and the units it rules — each decision the folder defines, each criterion of a child
 * with no review of its own (a `HUMAN:` one is the user's), each changed file, and each pair of its
 * leaves that merged on shared paths without a ruling and meet here (`overlapsAt`); then folder-review.
 * `n` counts the folder's recorded reviews in this execution, so a relaunch before one is recorded
 * resumes the same thread. A review that returned nothing is a fault on the folder and a lost check.
 * The units are ruled over the folder's last finished review (`integrationDelta` over
 * `lastReview`): a unit whose ruling stands at its anchor is not ruled again, and the reviewer is
 * handed that review's claims, the blockers it left open, the user's answers on the folder and the
 * spec's edit since the text its `spec` ruling was made on (`keptSpecDiff`). A remedied critical
 * naming no unit from the closed list it was handed (`closedUnits`), or no check, is handed back once
 * on the same thread (`restate`); the round's findings with a check then go to the folder's author as
 * one request (`planFolder`), which a later review rules fixed or not. A goal line the gate found red,
 * or a part with no task, goes first to its folder's author (`goalRequests`), once at a head, and
 * the review waits (`drawn`).
 *
 * @param {object} ctx the program's context
 * @param {object} xc the execution's context
 * @param {{id: string, where?: {base: string, worktree: string}|null, unreviewed?: string[]}} args
 * @returns {Promise<{outcome: 'reviewed'|'drawn'|'lost'|'not_earned'|'failed'|'stopped'|'held'|'faulted', said: string}>}
 */
export async function reviewUnit(ctx, xc, { id, where = null, unreviewed = [] }) {
  const gate = await gateUnit(ctx, xc, { target: id })
  if (gate.outcome !== 'passed') return { outcome: gate.outcome, said: '' }
  // A goal line draws its request once at a head; the review waits for what its author answers.
  const drawn = gate.requests.filter((r) => stepped(ctx, (e) => e.key === 'drawn:' + r.request.at).length === 0)
  for (const r of drawn) await step(ctx, 'drawn:' + r.request.at, async () => (await planFolder(ctx, xc, r)).outcome)
  if (drawn.length) return { outcome: 'drawn', said: '' }
  if (gate.review !== 'earned') return { outcome: 'not_earned', said: '' }
  const tree = readTree(xc.repo, xc.effort)
  const folder = tree.nodes.get(id)
  const span = { base: (where && where.base) || '', head: gate.head_sha }
  const worktree = (where && where.worktree) || ''
  // Every plan criterion is the gate's observation at this head (a check) or the user's (HUMAN:), never a unit a reviewer rules.
  const gated = (gate.record && readJson(gate.record)) || {}
  const supersededBy = new Map(list(gated.superseded).map((s) => [s.command, s.by]))
  const measured = list(gated.measurement?.checks).map((c) => ({
    command: c.command, status: supersededBy.has(c.command) ? 'superseded: ' + supersededBy.get(c.command) + ' removed what it runs' : c.status,
  }))
  const spec_path = posix(specPath(xc.repo, xc.effort, id))
  const n = ctx.log.entries().filter((e) => e.kind === 'claims' && e.node === id && e.review === 'done').length + 1
  const spec = readFileSync(spec_path, 'utf8')
  const last = lastReview(tree.events.findLast((e) => e.kind === 'claims' && e.node === id && e.review === 'done'))
  const files = changedFiles(xc.repo, span.base, span.head)
  const overlaps = overlapsAt(tree, id)
  const { anchor: specAnchor, rewrites } = specAnchorOf(hashSpec(spec), tree.events, id)
  const sharedBlobs = blobsAt(xc.repo, span.head, [...new Set(overlaps.flatMap((o) => o.paths))])
  const current = integrationUnits({
    decisions: decisionsOf(xc.repo, tree, id, span.head), files, blobs: blobsAt(xc.repo, span.head, files), specHash: specAnchor, head: span.head, claims: last ? last.claims : [],
    overlaps: overlaps.map((o) => ({ ...o, rests: o.paths.map((f) => [f, sharedBlobs.get(f) || 'deleted']) })),
  })
  const { delta, edit } = integrationDelta(last, current, (anchor) => keptSpecDiff(xc.repo, xc.effort, id, specHashOf(anchor)))
  const ruled = new Set(delta.rule.map((r) => r.unit))
  const journal = journalsOf(xc.repo, xc.effort, xc.execution)
  const children = childSpecs(xc, tree, id)
  const thread = 'integration:' + id + ':' + n
  const closed = closedUnits(tree, id, current.map((u) => u.unit), spec)
  const call = { schema: 'reviewer', node: id, thread, cwd: worktree || undefined }
  const brief = integrationBrief({
    folder: { id, title: folder.title, worktree }, spec: specSections(spec, YARDSTICK), evidence: posix(resolve(spec_path)),
    delta, span, last, diff: edit && edit.ok ? edit.diff : '', answers: answersOn(xc, id),
    outside: outsideWorkOf(tree.events, id, list(unreviewed)), guidance: guidanceOf(xc.repo, { config: readConfig(xc.repo) }), measured,
    undiscriminated: undiscriminated(tree.nodes, tree.events, journal, id).filter((l) => l.nets.some((x) => ruled.has('file:' + x.file))),
    rewritten: rewrittenUnder(xc, tree, id).filter((f) => ruled.has('file:' + f)),
    majors: majorsUnder(xc, tree, id),
    children: children.map((c) => ({ ...c, text: specSections(c.text, CORE) })), later: laterEntries(tree, id),
    goal: id === ROOT_ID ? goalOf(parseSpec(spec)).filter((g) => g.form === 'claim') : [],
    overlaps: overlaps.filter((o) => ruled.has(o.unit)), recomposed: rewrites, closed, room: briefRoomOf('reviewer'),
  })
  let reviewed = await dispatch(ctx, { ...call, role: 'reviewer', brief })
  const restate = reviewed.status === 'returned' ? restateOf(list((reviewed.output || {}).findings), closed) : []
  if (restate.length) reviewed = await deliver(ctx, { ...call, role: 'reviewer', round: 2, msg: 'restate', payload: { findings: restate }, threadBrief: brief })
  if (reviewed.status !== 'returned') {
    recordAll(xc, dispatchFailed(id, 'the integration review of ' + id, reviewed, atNow(xc)))
    return { outcome: 'lost', said: '' }
  }
  const opened = journalsOf(xc.repo, xc.effort, xc.execution).filter((e) => e.kind === 'tool_used' && e.tool === 'Read' && e.thread === thread).map((e) => e.input.file_path)
  const out = folderReview(xc, { target: id, head: gate.head_sha, dispatch: reviewed.dispatch, spec_path, prior: last, delta, children, opened, closed })
  if (out.status !== 'recorded') return { outcome: 'lost', said: '' }
  if (out.request) await planFolder(ctx, xc, { folder: id, request: out.request })
  return { outcome: 'reviewed', said: reviewed.dispatch }
}
