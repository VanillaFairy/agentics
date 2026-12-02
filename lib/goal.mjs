// lib/goal.mjs — the goal test: each root success sentence's line at a folder's head, computed from
// the tree and the checks the head was measured by. Until step 5 a red line draws no task.
//
// Design: docs/DESIGN.md#the-goal.

import { ROOT_ID } from './store.mjs'
import { subtreeOf } from './tree.mjs'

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
