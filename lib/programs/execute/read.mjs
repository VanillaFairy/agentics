// lib/programs/execute/read.mjs — the read a marked leaf owes before its work is used: when its
// round opens, or before an approved one merges. One fresh ruler in the leaf's tree, briefed by code
// with what landed under the leaf since it was planned, rules each leaf; code records what the read
// saw and does what its ruling says: only `gone` moves the plan.
//
// Design: docs/DESIGN.md#landing-and-drift.

import { relative } from 'node:path'

import { dispatchFailed, message, parked, recordAll } from '../../boundaries/records.mjs'
import { guidanceOf } from '../../brief.mjs'
import { readBrief, readChanges } from '../../briefs/execute.mjs'
import { changedFiles } from '../../integration.mjs'
import { THREADS } from '../../keys.mjs'
import { readLog } from '../../ledger.mjs'
import { canonical, fnv1a } from '../../plan-digest.mjs'
import { READ_STATES, SOURCES, goneStands, handedOf, readDue, readState, shownOf } from '../../reach.mjs'
import { ancestorsOf, blobsAt, git, nodeKey, posix, readConfig } from '../../store.mjs'
import { definedFor, ownerOf, readTree } from '../../tree.mjs'
import { dispatch } from '../common.mjs'

const list = (v) => (Array.isArray(v) ? v : [])
const lines = (text) => String(text || '').split('\n').map((l) => l.trim()).filter(Boolean)

/** Every file the owed marks name, with its lines added and removed over the marks' ranges and whether a range created it. */
function listedOf(repo, marks) {
  const at = new Map()
  for (const m of marks) {
    const files = list(m.files)
    for (const p of files) if (!at.has(p)) at.set(p, { path: p, added: 0, removed: 0, created: false })
    for (const [from, to] of list(m.ranges)) {
      const num = git(repo, ['diff', '--numstat', from, to, '--', ...files])
      for (const l of num.ok ? lines(num.stdout) : []) {
        const [a, r, ...rest] = l.split('\t')
        const f = at.get(rest.join('\t'))
        if (!f) continue
        f.added = a === '-' || f.added === '-' ? '-' : f.added + Number(a)
        f.removed = r === '-' || f.removed === '-' ? '-' : f.removed + Number(r)
      }
      const made = git(repo, ['diff', '--name-only', '--diff-filter=A', from, to, '--', ...files])
      for (const p of made.ok ? lines(made.stdout) : []) if (at.has(p)) at.get(p).created = true
    }
  }
  return [...at.values()].sort((a, b) => (a.path < b.path ? -1 : 1))
}

/** The files the merges of every provider of a contract `id` (or a marked folder above it) consumes changed. */
function providerFiles(repo, tree, id) {
  const names = new Set([id, ...ancestorsOf(id)].flatMap((at) => list((tree.nodes.get(at) || {}).consumes).map((c) => c.name)))
  const providers = [...tree.nodes.values()].filter((n) => n.provides.some((c) => names.has(c.name))).map((n) => n.id)
  const shas = tree.events.filter((e) => e.kind === 'merged' && providers.includes(e.node) && e.merged_sha).map((e) => e.merged_sha)
  return [...new Set(shas.flatMap((sha) => changedFiles(repo, sha + '^1', sha)))]
}

/** The diff of `files` over each owed mark's ranges, each mark limited to its own files. */
function diffOf(repo, marks, files) {
  const want = new Set(files)
  return marks.flatMap((m) => {
    const mine = list(m.files).filter((f) => want.has(f))
    return mine.length ? list(m.ranges).map(([from, to]) => git(repo, ['diff', from, to, '--', ...mine]).stdout || '') : []
  }).join('')
}

/** One leaf as the read is handed it, and what code needs to count what the read saw. */
function taskOf(repo, tree, id, owed) {
  const entry = tree.nodes.get(id)
  const listed = listedOf(repo, owed.marks)
  const { named, shown } = shownOf(entry, listed.map((f) => f.path), providerFiles(repo, tree, id))
  const defined = definedFor(tree.nodes, id)
  return {
    id, entry, listed, shown, named,
    notes: [...new Set(owed.marks.map((m) => SOURCES[m.source] ? SOURCES[m.source](m) : 'A landing touched ' + list(m.files).join(', ') + '.'))],
    decisions: list(entry.decisions).map((d) => ({ id: d, text: (defined.get(d) || {}).text || '' })),
    diff: diffOf(repo, owed.marks, shown),
  }
}

/**
 * What a read's ruling on leaf `id` does, by when it was read: `gone` at a round's open is a request
 * to the leaf's planner (`premise_mismatch`, as a producer's own return is), or `needs_respec` in a
 * folder the user wrote; `gone` before a merge parks `contract_drift`, since work stands on the plan;
 * a state that asks a check is laid into the round's producer thread as its first message.
 */
function outcomeOf(tree, r, { at, thread, round, said }) {
  const records = []
  let route = null
  if (r.state === 'gone') {
    const question = 'the read ' + (at === 'merge' ? 'before merge' : 'at open') + ' found what ' + r.id + ' relies on gone: ' + (r.what || r.why)
    const folder = ownerOf(tree.nodes, r.id)
    if (at === 'merge') records.push(parked(r.id, 'contract_drift', question, said))
    else if ((tree.nodes.get(folder) || {}).author !== 'planner') records.push(parked(r.id, 'needs_respec', question, said))
    else route = { to: 'planner', folder, request: { node: r.id, status: 'premise_mismatch', text: question, paths: [] } }
  } else if (READ_STATES[r.state].check && at === 'open' && thread) {
    records.push(message(r.id, thread, 'premise_check', { state: r.state, what: r.what, files: r.listed.map((f) => f.path) }, round))
  }
  return { records, route }
}

/**
 * The read leaves `ids` owe now (`readDue`), in the tree at `cwd` whose head is `head`: one fresh
 * ruler on `ruler:read:<leaf>:<digest of when, the revision, the marks and the release that voided
 * its last read>`, so a relaunch replays the same question and a retry asks a new one, handed every owed leaf (`readBrief`), with every Read it makes recorded. Per
 * leaf, a `read` event: its state (`readState`: `not_read` when it saw none of the changed files the
 * entry names), what it named, how many listed files it saw — opened with Read, or whose whole text
 * its brief carried (`handedOf`) — and its key: what it was shown or opened, with blobs at `head`,
 * which the next landing is compared against. Then what the state
 * does (`outcomeOf`). A read that failed is recorded as its dispatch failure on every owed leaf. A
 * `gone` that stands (`goneStands`: nothing answered it) does again what it did, asking nobody.
 *
 * @param {object} ctx the program's context
 * @param {object} xc the execution's context
 * @param {{ids: string[], at: 'open'|'merge', cwd: string, head: string, thread?: string, round?: number}} args
 *   `thread` and `round` the producer round a check is laid into, at open
 * @returns {Promise<{outcome: 'none'|'read'|'failed', escalated?: boolean, results: {id: string, state: string}[], route: object|null}>}
 */
export async function readUnit(ctx, xc, { ids, at, cwd, head, thread = '', round = 1 }) {
  const tree = readTree(xc.repo, xc.effort)
  const blobsOf = (paths) => blobsAt(xc.repo, head, paths)
  const standing = ids.map((id) => goneStands(tree, id)).filter(Boolean)
  if (standing.length) {
    const outs = standing.map((g) => outcomeOf(tree, { id: g.node, state: 'gone', what: g.what, why: g.why, listed: [] }, { at, thread, round, said: g.said }))
    recordAll(xc, outs.flatMap((o) => o.records))
    return { outcome: 'read', results: standing.map((g) => ({ id: g.node, state: 'gone' })), route: outs.map((o) => o.route).find(Boolean) || null }
  }
  const owed = ids.map((id) => ({ id, ...readDue(tree, id, blobsOf) })).filter((o) => o.due)
  if (owed.length === 0) return { outcome: 'none', results: [], route: null }
  const tasks = owed.map((o) => taskOf(xc.repo, tree, o.id, o))
  const question = canonical({ at, owed: owed.map((o) => ({ id: o.id, rev: o.rev, marks: o.marks.map((m) => m.seq), ...(o.voided > o.rev ? { voided: o.voided } : {}) })) })
  const asked = THREADS.read + nodeKey(owed[0].id) + ':' + fnv1a(question)
  const done = await dispatch(ctx, {
    role: 'ruler', schema: 'ruler_read', node: owed[0].id, thread: asked, cwd, recordReads: true,
    brief: readBrief({ tasks, guidance: guidanceOf(xc.repo, { config: readConfig(xc.repo) }) }),
  })
  if (done.status !== 'returned') {
    const now = readTree(xc.repo, xc.effort)
    const state = readLog(xc.repo, xc.effort, 'state:' + xc.execution).entries
    const records = owed.flatMap((o) => dispatchFailed(o.id, 'the read of ' + o.id + ' ' + (done.dispatch || asked), done, { nodes: now.nodes, events: now.events, state }))
    recordAll(xc, records)
    return { outcome: 'failed', escalated: records[0].kind === 'escalated', results: [], route: null }
  }
  const changes = readChanges(tasks)
  const opened = ctx.log.entries().filter((e) => e.kind === 'tool_used' && e.tool === 'Read' && e.dispatch === done.dispatch)
    .map((e) => posix(relative(cwd, String((e.input || {}).file_path || ''))))
  const rulings = new Map(list(done.output.rulings).filter((r) => r && r.node).map((r) => [r.node, r]))
  const records = []
  const results = []
  let route = null
  for (const [i, t] of tasks.entries()) {
    const o = owed.find((x) => x.id === t.id)
    const listed = new Set(t.listed.map((f) => f.path))
    const basis = [...new Set([...t.shown, ...opened.filter((p) => listed.has(p))])].sort()
    const blobs = blobsOf(basis)
    const seen = [...new Set([...opened, ...handedOf(changes[i])])].filter((p) => listed.has(p))
    const ruling = rulings.get(t.id)
    const state = readState(ruling, t.named, seen)
    records.push({
      kind: 'read',
      fields: {
        node: t.id, rev: o.rev, at, head_sha: head, state, what: String((ruling && ruling.what) || '').slice(0, 1000),
        why: String((ruling && ruling.why) || '').slice(0, 1000), said: done.dispatch, marks: o.marks.map((m) => m.seq),
        listed: t.listed.length, seen: seen.length, key: basis.map((p) => [p, blobs.get(p) || 'deleted']),
      },
    })
    const r = { id: t.id, state, what: (ruling && ruling.what) || '', why: (ruling && ruling.why) || '', listed: t.listed }
    const out = outcomeOf(tree, r, { at, thread, round, said: done.dispatch })
    records.push(...out.records)
    route = route || out.route
    results.push({ id: t.id, state })
  }
  recordAll(xc, records)
  return { outcome: 'read', results, route }
}
