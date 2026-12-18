// lib/programs/execute/recompose.mjs — the execute program's recomposition: a task's request under a
// folder the user wrote, answered by the folder's planner as entries code writes into the tree as the
// second writer, never into the spec, held to the plan-edit checks and listed for the user's veto.
//
// Design: docs/DESIGN.md#reactions.

import { dispatchFailed, escalated, parked, recordAll } from '../../boundaries/records.mjs'
import { guidanceOf } from '../../brief.mjs'
import { folderNodes, plannerBrief } from '../../briefs/execute.mjs'
import { stepVoids } from '../../keys.mjs'
import { pinShaOf, pinTree } from '../../search/pin.mjs'
import { readLog } from '../../ledger.mjs'
import { readOnlyPermissions } from '../../permissions.mjs'
import { causeOf, checkOf, lineEnd, lineOf, namedAs, nextRung, plannerMean, reactionsOn, recompose, rungOf, sectionText, unmetOf, unmetText } from '../../reactions.mjs'
import { loadRole } from '../../roles.mjs'
import { designCitedBy, designSection, goalOf, hashSpec, parseSpec } from '../../spec.mjs'
import { ROOT_ID, readConfig, readText, specPath } from '../../store.mjs'
import { definedFor, isHuman, ownerOf, readTree } from '../../tree.mjs'
import { deliver, dispatch, step } from '../common.mjs'

/** Pure. Whether the root's success sentences each state a form: a recomposition is checked against them, so a root without one keeps the park. */
export const formed = (rootText) => {
  const goal = goalOf(parseSpec(rootText || ''))
  return goal.length > 0 && goal.every((g) => g.form !== '')
}

/**
 * Pure. The stop a request under a folder the user wrote leaves when no recomposition answers it:
 * the asking task parked `needs_respec`; a verify task's finding (a `finding` its asker, a task, makes)
 * escalates the task and parks the folder. `why` says what kept the recomposition from answering.
 */
export function parksOf(request, folder, why = '') {
  const text = [String(request.text || ''), why].filter(Boolean).join('\n\n')
  return request.kind === 'finding' && namedAs(request, 'task').includes(request.node)
    ? [escalated(request.node, 'verify_finding', request.text), parked(folder, 'needs_respec', 'verify leaf ' + request.node + ' found: ' + text)]
    : [parked(request.node, 'needs_respec', text, request.said || '')]
}

/**
 * The record a line's end (`why`) writes: the rung after the one `cause` stands on. Rung 4 parks the
 * asker on the Design section its entry cites, priced first — its planner's draft included — and
 * naming the checks that should turn green (`checks` on the park); with none to name, past rung 4,
 * or `reported`, the criterion is reported not met (`escalated unmet`).
 */
export function climbOf(xc, { folder, request, asker, cause, why, reported = false }) {
  const tree = readTree(xc.repo, xc.effort)
  const line = lineOf(cause)
  if (!reported && nextRung(rungOf(tree.events, cause)) === 'section') {
    const s = sectionOf(xc, { folder, request, asker, cause, why })
    const p = parked(request.node, 'needs_respec', s.text, request.said || '')
    if (s.text) return { ...p, fields: { ...p.fields, line, section: s.section, end: why, checks: s.checks } }
  }
  const costs = new Map(xc.log.entries().filter((e) => e.kind === 'returned' && typeof e.cost_usd === 'number').map((e) => [e.dispatch, e.cost_usd]))
  const unmet = unmetOf({ events: tree.events, cause, folder, asker, request, status: tree.status, nodes: tree.nodes, costs })
  const e = escalated(request.node, 'unmet', unmetText(unmet), request.said || '')
  return { ...e, fields: { ...e.fields, unmet, line } }
}

/**
 * Rung 4 for the request of `asker` under `folder`, priced before it is bought (`sectionText`): the
 * Design section the asker's entry cites ('Design' for the whole), the folder's tasks citing it and
 * what their calls cost so far, a draft at the planner's mean, and the checks that should turn green —
 * the asker's, the request's and the last rewrite's proof. `text` is null with no check to name.
 */
export function sectionOf(xc, { folder, request, asker, cause, why }) {
  const tree = readTree(xc.repo, xc.effort)
  const entries = xc.log.entries()
  const costs = new Map(entries.filter((e) => e.kind === 'returned' && typeof e.cost_usd === 'number').map((e) => [e.dispatch, e.cost_usd]))
  const cited = (id) => ((designCitedBy(xc.repo, xc.effort, id) || {}).parts || []).map((p) => p.heading)
  const section = cited(request.node)[0] ?? ''
  const tasks = [...tree.nodes.values()].filter((n) => n.kind === 'leaf' && ownerOf(tree.nodes, n.id) === folder && cited(n.id).includes(section)).map((n) => n.id)
  const mine = new Set(entries.filter((e) => e.kind === 'dispatched' && tasks.includes(e.node)).map((e) => e.dispatch))
  const last = reactionsOn(tree.events, cause).findLast((e) => e.kind === 'recomposed')
  const checks = [...new Set([...((asker && asker.acceptance) || []).filter((a) => a.check && !isHuman(a)).map((a) => a.check),
    ...(Array.isArray(request.checks) ? request.checks : []), ...(last && last.proof ? [last.proof] : [])])]
  const text = sectionText({
    folder, section, check: checkOf(request), end: why, tasks, checks, draft: plannerMean(entries),
    spent: [...costs].filter(([d]) => mine.has(d)).reduce((n, [, c]) => n + c, 0),
  })
  return { section: section || 'Design', checks, text, line: lineOf(cause) }
}

/** The text of each spec a recomposition rests on, hashed: the folder's and the root's. */
const hashesOf = (xc, folder) => [...new Set([folder, ROOT_ID])].map((id) => hashSpec(readText(specPath(xc.repo, xc.effort, id)) ?? ''))

/**
 * Answer `request` (a task's `{node, kind, names, tried, text}`) under `folder`, a folder the user wrote,
 * by its planner's recomposition (`planner_recompose`, read-only, one session per request), written
 * by `recompose` in lib/reactions.mjs and listed for veto. The request parks `needs_respec` as before
 * on a root whose success sentences state no form, and when the planner's return is refused, needs a
 * decision, or narrows a criterion: the review of the changed sections is then the user's. A request
 * whose line has ended (`lineEnd`), or a rewrite still reaching past its request once handed back,
 * climbs a rung instead (`climbOf`). Each
 * boundary is journaled under the request, so a relaunch calls nothing that returned.
 * @returns {Promise<{outcome: 'prepared'|'stopped', survey: null}>}
 */
export async function recomposeFolder(ctx, xc, { folder, request }) {
  const tree = readTree(xc.repo, xc.effort)
  const node = tree.nodes.get(folder)
  const asker = tree.nodes.get(request.node)
  // A folder review's request is one per round (`at`, the review's dispatch); a task's, one per revision.
  const basis = request.node + ':' + request.kind + ':' + ((asker && asker.seq) || 0) + (request.at ? ':' + request.at : '')
  const own = { ...ctx, voids: stepVoids(tree.events, request.node) }
  const end = (outcome) => ({ outcome, survey: null })
  const park = (why) => {
    recordAll(xc, parksOf(request, folder, why))
    return end('stopped')
  }
  const at = await step(own, 'recompose-from:' + folder + ':' + basis, () => ({ formed: formed(readText(specPath(xc.repo, xc.effort, ROOT_ID))), hashes: hashesOf(xc, folder) }))
  if (!at.formed) return park('')
  // Its planner reads the code the folder is cut from, pinned for this request, never the user's checkout.
  own.ground = pinTree(xc.repo, xc.effort, await step(own, 'tree:' + folder + ':recompose:' + basis, () => pinShaOf(xc, folder))).root

  const spec = readText(specPath(xc.repo, xc.effort, folder)) ?? ''
  const defined = definedFor(tree.nodes, folder)
  const tasks = [...tree.nodes.values()].filter((n) => n.kind === 'leaf' && ownerOf(tree.nodes, n.id) === folder)
  const about = {
    folder: { id: folder, title: node.title, intent: node.intent, spec_path: specPath(xc.repo, xc.effort, folder), ground: true },
    decisions: node.decisions.map((id) => ({ id, text: (defined.get(id) || {}).text || '' })),
    guidance: guidanceOf(xc.repo, { config: readConfig(xc.repo) }), nodes: folderNodes(tree, folder),
  }
  const brief = plannerBrief({ ...about, mode: 'recompose', spec, request, tasks })
  const cause = causeOf(request, asker)
  // Journaled by the rung it leaves, so a relaunch writes no climb twice. A section park is listed,
  // priced, before its planner's draft is bought; a draft that does not come back leaves the park as it is.
  const climb = async (why) => {
    const at = await step(own, 'climb:' + folder + ':' + basis + ':' + rungOf(readTree(xc.repo, xc.effort).events, cause), () => {
      const r = climbOf(xc, { folder, request, asker, cause, why })
      const { recorded } = recordAll(xc, [r])
      return { why, park: r.fields.section && recorded.length ? recorded[0].seq : 0, section: r.fields.section || '', checks: r.fields.checks || [] }
    })
    if (at.park) await draft(at)
    return end('stopped')
  }
  const draft = async ({ park, section, checks }) => {
    const text = readText(specPath(xc.repo, xc.effort, folder)) ?? ''
    const before = designSection(text, section)
    if (before === null) return
    const d = await dispatch(own, {
      role: 'planner', schema: 'planner_draft', node: folder, thread: 'draft:' + folder + ':' + basis, permissions: readOnlyPermissions(loadRole('planner').role),
      brief: plannerBrief({ ...about, mode: 'draft', spec: text, request, section: { heading: section, text: before, checks } }),
    })
    const ret = (d.status === 'returned' && d.output) || {}
    if (ret.status !== 'drafted' || !String(ret.section_text || '').trim()) return
    await step(own, 'drafted:' + folder + ':' + basis, () => recordAll(xc, [{
      kind: 'drafted', fields: { node: folder, execution: xc.execution, park, asker: request.node, section, before, after: String(ret.section_text).trim(), spec_hash: hashSpec(text), said: d.dispatch },
    }]).recorded.length)
  }
  // Keyed by the latest reaction on the line too: a request at an equal key after a reaction is a new state of its line.
  const lastOn = (reactionsOn(tree.events, cause).at(-1) || { seq: 0 }).seq
  const ended = await step(own, 'line:' + folder + ':' + basis + ':' + lastOn, () => lineEnd(tree.events, cause, asker))
  if (ended) return climb(ended)

  const call = { schema: 'planner_recompose', node: folder, thread: 'recompose:' + folder + ':' + basis,
    permissions: readOnlyPermissions(loadRole('planner').role) }
  const failed = (d) => {
    recordAll(xc, dispatchFailed(folder, 'the recomposition of ' + folder, d, {
      nodes: tree.nodes, events: readTree(xc.repo, xc.effort).events, state: readLog(xc.repo, xc.effort, 'state:' + xc.execution).entries,
    }))
    return end('stopped')
  }
  // A rewrite that reaches past the tasks its request names is handed back once; past that it is rung 4.
  let out = null
  for (const round of [1, 2]) {
    const d = round === 1 ? await dispatch(own, { ...call, role: 'planner', brief }) : await deliver(own, { ...call, role: 'planner', round, msg: 'reaches_past', payload: { past: out.past } })
    if (d.status !== 'returned') return failed(d)
    const ret = d.output || {}
    if (ret.status !== 'recomposed') return park('the planner of ' + folder + ' returned ' + String(ret.status) + ': ' + String(ret.text || ''))
    out = await step(own, 'recompose:' + folder + ':' + basis + (round === 1 ? '' : ':' + round), () => recompose(xc.repo, xc.effort, {
      folder, request, ret, said: d.dispatch, execution: xc.execution, hashes: hashesOf(xc, folder).map((now, i) => ({ at: at.hashes[i], now })),
    }))
    if (out.status !== 'reaches') break
  }
  if (out.status === 'reaches') return climb('reaches_past')
  if (out.status === 'recomposed') return end('prepared')
  return park(out.status === 'narrowed'
    ? 'The run\'s rewrite narrows these criteria, which are yours to rule: ' + out.narrowed.map((x) => x.entry + ': ' + x.before.join('; ') + ' → ' + (x.after.join('; ') || 'none')).join('. ')
    : 'The run\'s rewrite was refused: ' + out.problems.join('; '))
}
