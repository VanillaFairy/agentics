// lib/programs/execute/recompose.mjs — the execute program's recomposition: a task's request under a
// folder the user wrote, answered by the folder's planner as entries code writes into the tree as the
// second writer, never into the spec, held to the plan-edit checks and listed for the user's veto.
//
// Design: docs/DESIGN.md#reactions.

import { dispatchFailed, escalated, parked, recordAll } from '../../boundaries/records.mjs'
import { guidanceOf } from '../../brief.mjs'
import { folderNodes, plannerBrief } from '../../briefs/execute.mjs'
import { stepVoids } from '../../keys.mjs'
import { readLog } from '../../ledger.mjs'
import { readOnlyPermissions } from '../../permissions.mjs'
import { recompose } from '../../reactions.mjs'
import { loadRole } from '../../roles.mjs'
import { goalOf, hashSpec, parseSpec } from '../../spec.mjs'
import { ROOT_ID, readConfig, readText, specPath } from '../../store.mjs'
import { definedFor, ownerOf, readTree } from '../../tree.mjs'
import { dispatch, step } from '../common.mjs'

/** Pure. Whether the root's success sentences each state a form: a recomposition is checked against them, so a root without one keeps the park. */
export const formed = (rootText) => {
  const goal = goalOf(parseSpec(rootText || ''))
  return goal.length > 0 && goal.every((g) => g.form !== '')
}

/**
 * Pure. The stop a request under a folder the user wrote leaves when no recomposition answers it:
 * the asking task parked `needs_respec`; a verify task's finding escalates the task and parks the
 * folder. `why` says what kept the recomposition from answering.
 */
export function parksOf(request, folder, why = '') {
  const text = [String(request.text || ''), why].filter(Boolean).join('\n\n')
  return request.status === 'verify_finding'
    ? [escalated(request.node, 'verify_finding', request.text), parked(folder, 'needs_respec', 'verify leaf ' + request.node + ' found: ' + text)]
    : [parked(request.node, 'needs_respec', text, request.said || '')]
}

/** The text of each spec a recomposition rests on, hashed: the folder's and the root's. */
const hashesOf = (xc, folder) => [...new Set([folder, ROOT_ID])].map((id) => hashSpec(readText(specPath(xc.repo, xc.effort, id)) ?? ''))

/**
 * Answer `request` (a task's `{node, status, text, paths}`) under `folder`, a folder the user wrote,
 * by its planner's recomposition (`planner_recompose`, read-only, one session per request), written
 * by `recompose` in lib/reactions.mjs and listed for veto. The request parks `needs_respec` as before
 * on a root whose success sentences state no form, and when the planner's return is refused, needs a
 * decision, or narrows a criterion: the review of the changed sections is then the user's. Each
 * boundary is journaled under the request, so a relaunch calls nothing that returned.
 * @returns {Promise<{outcome: 'prepared'|'stopped', survey: null}>}
 */
export async function recomposeFolder(ctx, xc, { folder, request }) {
  const tree = readTree(xc.repo, xc.effort)
  const node = tree.nodes.get(folder)
  const asker = tree.nodes.get(request.node)
  const basis = request.node + ':' + request.status + ':' + ((asker && asker.seq) || 0)
  const own = { ...ctx, voids: stepVoids(tree.events, request.node) }
  const end = (outcome) => ({ outcome, survey: null })
  const park = (why) => {
    recordAll(xc, parksOf(request, folder, why))
    return end('stopped')
  }
  const at = await step(own, 'recompose-from:' + folder + ':' + basis, () => ({ formed: formed(readText(specPath(xc.repo, xc.effort, ROOT_ID))), hashes: hashesOf(xc, folder) }))
  if (!at.formed) return park('')

  const spec = readText(specPath(xc.repo, xc.effort, folder)) ?? ''
  const defined = definedFor(tree.nodes, folder)
  const tasks = [...tree.nodes.values()].filter((n) => n.kind === 'leaf' && ownerOf(tree.nodes, n.id) === folder)
  const brief = plannerBrief({
    folder: { id: folder, title: node.title, intent: node.intent, spec_path: specPath(xc.repo, xc.effort, folder) }, mode: 'recompose', spec, request, tasks,
    decisions: node.decisions.map((id) => ({ id, text: (defined.get(id) || {}).text || '' })),
    guidance: guidanceOf(xc.repo, { config: readConfig(xc.repo) }), nodes: folderNodes(tree, folder),
  })
  const d = await dispatch(own, {
    role: 'planner', schema: 'planner_recompose', node: folder, thread: 'recompose:' + folder + ':' + basis, cwd: xc.repo,
    permissions: readOnlyPermissions(loadRole('planner').role), brief,
  })
  if (d.status !== 'returned') {
    recordAll(xc, dispatchFailed(folder, 'the recomposition of ' + folder, d, {
      nodes: tree.nodes, events: readTree(xc.repo, xc.effort).events, state: readLog(xc.repo, xc.effort, 'state:' + xc.execution).entries,
    }))
    return end('stopped')
  }
  const ret = d.output || {}
  if (ret.status !== 'recomposed') return park('the planner of ' + folder + ' returned ' + String(ret.status) + ': ' + String(ret.text || ''))
  const out = await step(own, 'recompose:' + folder + ':' + basis, () => recompose(xc.repo, xc.effort, {
    folder, request, ret, said: d.dispatch, execution: xc.execution, hashes: hashesOf(xc, folder).map((now, i) => ({ at: at.hashes[i], now })),
  }))
  if (out.status === 'recomposed') return end('prepared')
  return park(out.status === 'narrowed'
    ? 'The run\'s rewrite narrows these criteria, which are yours to rule: ' + out.narrowed.map((x) => x.entry + ': ' + x.before.join('; ') + ' → ' + (x.after.join('; ') || 'none')).join('. ')
    : 'The run\'s rewrite was refused: ' + out.problems.join('; '))
}
