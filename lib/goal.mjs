// lib/goal.mjs — the goal test: each root success sentence's line at a folder's head, computed from
// the tree and the checks the head was measured by, and the requests a red line or a part with no
// task draws from its author.
//
// Design: docs/DESIGN.md#the-goal.

import { requestOf } from './reactions.mjs'
import { ROOT_ID, parentOf } from './store.mjs'
import { ownerOf, subtreeOf } from './tree.mjs'

/** A root review's ruling as a claim sentence's state; a ruling not here (`cant_tell`) is no verdict. */
const RULED = { met: 'passed', equivalent: 'passed', under: 'red', over: 'red', deviates: 'red', spec_defect: 'red' }

/**
 * Pure. A claim sentence's state from the root review's `claims`: the ruling of the claim its
 * reviewer stated as `G<n>: …`, the prefix the root review's brief asks for; "not run" when none
 * rules it.
 */
function claimState(id, claims) {
  const ruled = (Array.isArray(claims) ? claims : []).find((c) => String(c.claim || '').trim().startsWith(id + ':'))
  return (ruled && RULED[ruled.ruling]) || 'not run'
}

/**
 * Pure. Each sentence's line. `ran` maps a check's command to whether it passed at the head, and
 * `claims` are the root review's claims a claim sentence is ruled by; a sentence is "not yet" while
 * a node naming it is unmerged or outside `under`, the folder whose head was measured.
 * @param {{goal: {id: string, text: string, form: string, check: string}[], nodes: Map, status: Map, ran?: Map<string, boolean>, under?: string, claims?: object[]|null}} at
 * @returns {{id: string, form: string, state: string, text: string}[]}
 */
export function goalLines({ goal, nodes, status, ran = new Map(), under = ROOT_ID, claims = null }) {
  const inside = new Set(subtreeOf(nodes, under))
  return goal.map((g) => {
    const line = (state) => ({ id: g.id, form: g.form, state, text: g.text })
    if (!g.form) return line('no form')
    const realising = [...nodes.values()].filter((n) => Array.isArray(n.goal) && n.goal.includes(g.id))
    if (realising.length === 0) return line('no task')
    if (!realising.every((n) => inside.has(n.id) && (status.get(n.id) || {}).status === 'merged')) return line('not yet')
    if (g.form === 'look') return line('look owed')
    if (g.form === 'claim') return line(claimState(g.id, claims))
    return line(!ran.has(g.check) ? 'not run' : ran.get(g.check) ? 'passed' : 'red')
  })
}

const under = (id, top) => top === ROOT_ID || id === top || id.startsWith(top + '/')

/**
 * Pure. What the goal test at `target`'s head (`lines`, `head`) draws, one request per line (kind
 * `goal`, naming the sentence and the realising tasks' files; `at` the line at that head): a sentence with a check, red with every task realising it
 * merged, goes to the nearest folder owning them all; a part no task realises goes to the root's
 * author, to add a task for it. Each names the check that shows it met.
 * @returns {{folder: string, request: {node: string, kind: 'goal', names: {what: string, ref: string}[], at: string, checks: string[], text: string}}[]}
 */
export function goalRequests({ goal, lines, nodes, head, target }) {
  const out = []
  for (const l of lines) {
    const g = goal.find((x) => x.id === l.id)
    const checks = g && g.check ? [g.check] : []
    const ask = (folder, paths, text) => out.push({ folder, request: requestOf(folder, {
      kind: 'goal', asker: 'folder', names: [{ what: 'goal', ref: l.id }, ...paths.map((ref) => ({ what: 'file', ref }))], at: 'goal:' + l.id + '@' + head, checks, text,
    }) })
    const shown = l.id + ' ("' + l.text + '")' + (checks.length ? ', check `' + checks[0] + '`' : '')
    if (l.state === 'no task') ask(ROOT_ID, [], 'Root criterion ' + shown + ' is realised by no task: add one that realises it (goal: ' + l.id + ').')
    if (l.state !== 'red' || g.form !== 'check') continue
    const realising = [...nodes.values()].filter((n) => Array.isArray(n.goal) && n.goal.includes(l.id))
    const owners = realising.map((n) => ownerOf(nodes, n.id))
    let folder = owners[0] || ROOT_ID
    while (!owners.every((o) => under(o, folder))) folder = parentOf(folder)
    ask(folder, [...new Set(realising.flatMap((n) => n.expects || []))].sort(), 'Root criterion ' + shown + ' is red at the head of ' + target +
      ', with every task realising it merged (' + realising.map((n) => n.id).join(', ') + ').')
  }
  return out
}

/** The states of a claim sentence a ruling can move: computed, so neither "not yet" nor "no task". */
const RULABLE = ['passed', 'red', 'not run', 'for the root review']

/** Pure. Recorded lines with each computed claim sentence ruled again by the root review's `claims`. */
export const withClaims = (lines, claims) => lines.map((l) => (l.form === 'claim' && RULABLE.includes(l.state) ? { ...l, state: claimState(l.id, claims) } : l))

/** Pure. The test in one line: "not computed" while a sentence states no form, else the count per state. */
export function goalSummary(lines) {
  if (lines.length === 0) return 'no success sentences'
  const bare = lines.filter((l) => l.form === '').length
  if (bare) return 'not computed: ' + bare + ' of ' + lines.length + ' sentences have no form'
  const counts = new Map()
  for (const l of lines) counts.set(l.state, (counts.get(l.state) || 0) + 1)
  return [...counts].map(([state, n]) => n + ' ' + state).join(', ')
}
