// lib/boundaries/integration.mjs — a folder's integration review, in-process: the units it rules,
// the delta over the review before, and the claim rulings recorded at the head the review judged,
// with the one park they earn.
//
// Design: docs/DESIGN.md#landing-and-drift.

import { resolve } from 'node:path'

import { readLog } from '../ledger.mjs'
import { citesDesign } from '../spec.mjs'
import { anchorOf, fileUnits, reviewDelta } from '../review-delta.mjs'
import { findingRequest, standingRecompositions } from '../reactions.mjs'
import { posix } from '../store.mjs'
import { readTree } from '../tree.mjs'
import { PASSING, harmfulDrift, integrationPark, retires, unitsOpen } from '../verdict.mjs'
import { faultRecords, parked, recordAll, storedReturn } from './records.mjs'

const list = (v) => (Array.isArray(v) ? v : [])

const stateOf = (xc) => readLog(xc.repo, xc.effort, 'state:' + xc.execution).entries

/** Pure. A claim as a `claims` event records it: its failure scenario kept only on a drift that names one, the one that parks. */
const recordedClaim = (c) => ({ claim: c.claim, ruling: c.ruling, ...(harmfulDrift(c) ? { failure_scenario: c.failure_scenario } : {}) })

/**
 * Pure. The criticals a review leaves open: its own (a `retire` never is one), then each blocker the review before left open
 * (`prior.open`) that this one did not rule `fixed` in `fix_rulings`. A prior one is dropped only
 * as the same critical reported again: a finding of another severity under its id does not close it.
 */
function openBlockers(findings, ret, prior) {
  const fixed = new Set(list(ret.fix_rulings).filter((v) => v && v.status === 'fixed').map((v) => v.id))
  const own = findings.filter((f) => f.severity === 'critical' && !retires(f))
  const again = new Set(own.map((f) => f.id))
  const carried = prior ? list(prior.open).filter((o) => !fixed.has(o.id) && !again.has(o.id)) : []
  return [...own, ...carried].map((f) => ({ id: f.id, claim: f.claim, failure_scenario: String(f.failure_scenario || '') }))
}

/**
 * Pure. The units a folder's integration review rules, each anchored to what its ruling stands on
 * (docs/DESIGN.md#review-delta): each decision the folder defines (`decision:<id>`) to its text,
 * the merges beneath the folder that carry an entry realising it, and `rests`, the blob at the head
 * of each file those merges touched (`[path, blob]`); each changed file to its blob
 * (`fileUnits`); `spec`, the claims the spec makes, to its text's hash (`hashSpec`, the key its kept
 * copies go by); each claim of the review before (`claim:<n>`) to the head under review; each pair of
 * leaves that merged on shared paths without a ruling (`overlap:<a>|<b>`) to those paths' blobs.
 *
 * @param {{decisions: {id: string, text: string, merges: number[], rests?: [string, string][]}[], files: string[], blobs: Map<string, string>,
 *   specHash: string, head: string, claims?: object[], overlaps?: {unit: string, rests: [string, string][]}[]}} at
 */
export function integrationUnits({ decisions, files, blobs, specHash, head, claims = [], overlaps = [] }) {
  return [
    ...decisions.map((d) => ({ unit: 'decision:' + d.id, anchor: anchorOf({ text: d.text, merges: d.merges, ...(list(d.rests).length ? { rests: d.rests } : {}) }) })),
    ...fileUnits(files, blobs),
    ...list(overlaps).map((o) => ({ unit: o.unit, anchor: anchorOf({ rests: o.rests }) })),
    { unit: 'spec', anchor: specHash },
    ...list(claims).map((_, i) => ({ unit: 'claim:' + (i + 1), anchor: head })),
  ]
}

/**
 * Pure. The `spec` unit's anchor for folder `id`: its text's hash (`specHash`), and the latest
 * standing rewrite of its tasks by the run, which stands beside the spec: a rewrite after a ruling
 * rules the spec again. `rewrites`, the folder's standing recompositions, oldest first.
 */
export function specAnchorOf(specHash, events, id) {
  const rewrites = standingRecompositions(events).filter((r) => r.node === id)
  return { anchor: specHash + (rewrites.length ? '+' + rewrites[rewrites.length - 1].seq : ''), rewrites }
}

/** Pure. The spec hash a `spec` anchor was taken at (`specAnchorOf`), the key its kept copy goes by. */
export const specHashOf = (anchor) => String(anchor).split('+')[0]

/**
 * Pure. The rulings of a finished review (its `claims` event) that may stand: each unit it anchored,
 * and each claim it ruled a pass, at the head it judged. A claim it ruled otherwise is open, ruled
 * again by every review until it passes; a review that kept no anchors leaves none standing.
 */
export function priorRulings(review) {
  if (!review || !review.anchors || typeof review.anchors !== 'object') return []
  return [
    ...Object.entries(review.anchors).map(([unit, anchor]) => ({ unit, anchor })),
    ...list(review.claims).flatMap((c, i) => (PASSING.includes(c.ruling) ? [{ ...c, unit: 'claim:' + (i + 1), anchor: review.head_sha }] : [])),
  ]
}

/**
 * Pure. The review the next one of a folder is ruled over, from its last finished `claims` event:
 * that event; one that kept no anchors carries its open blockers and each claim it ruled other than
 * a pass or `accepted`, and no ruling of it stands (`priorRulings`). Null for none.
 */
export function lastReview(found) {
  if (!found) return null
  if (found.anchors && typeof found.anchors === 'object') return found
  return { ...found, claims: list(found.claims).filter((c) => c.ruling === 'accepted' || !PASSING.includes(c.ruling)) }
}

/**
 * Pure. The delta of a folder's integration review over `last` (`lastReview`) against its
 * `current` units, and the spec's edit since: where `spec` is ruled against an earlier ruling,
 * `specEdit` of that ruling's anchor (`keptSpecDiff`). An edit that cannot be shown — no intact
 * copy, not no change — leaves no claim's ruling standing, so every claim is ruled again.
 *
 * @returns {{delta: {stand: object[], rule: object[], gone: object[]}, edit: object|null}}
 */
export function integrationDelta(last, current, specEdit) {
  const prior = priorRulings(last)
  const delta = reviewDelta(prior, current)
  const was = (delta.rule.find((r) => r.unit === 'spec') || {}).was
  const edit = was ? specEdit(was.anchor) : null
  if (!edit || edit.ok || edit.kind === 'no_diff') return { delta, edit }
  return { delta: reviewDelta(prior.filter((p) => !p.unit.startsWith('claim:')), current), edit }
}

/**
 * Pure. The claims a review leaves the folder with; the return's own claims come after the prior
 * ones it carried. A prior claim the return restates — a claim naming its `claim:<n>` in `unit`, in
 * whatever current wording, or one with its very text — is the return's. Every other prior claim is
 * carried: a ruling that is not a pass as it was, so it still parks; a pass that stands as it was,
 * as is one whose unit the review was asked to rule (`again`: the work moved under it) and ruled
 * `clean` in `units`, the judge's word that nothing under it moved; a pass asked again and left
 * unruled or ruled `findings` as `cant_tell`, never a pass.
 */
function reruledClaims(prior, ret, again) {
  const answered = new Set(ret.claims.map((c) => c.unit).filter(Boolean))
  const restated = new Set(ret.claims.map((c) => c.claim))
  const clean = new Set(list(ret.units).filter((u) => u && u.ruling === 'clean').map((u) => u.unit))
  const carried = list(prior && prior.claims).flatMap((c, i) => {
    const unit = 'claim:' + (i + 1)
    if (restated.has(c.claim) || answered.has(unit)) return []
    return [again.has(unit) && !clean.has(unit) && PASSING.includes(c.ruling) ? { claim: c.claim, ruling: 'cant_tell' } : recordedClaim(c)]
  })
  return [...carried, ...ret.claims]
}

/** A path as a set of paths compares it, whichever separators and case a reader typed it in. */
const pathKey = (p) => posix(resolve(String(p))).toLowerCase()

/**
 * Pure. A review's claims with each `design_read` held to what it cites: `<sub-effort id>#<Design part>`
 * of a child in `children` ({id, path, text}), resolving in that child's Design, of a spec in `opened`,
 * the paths the reviewer read. A claim whose citation fails is `cant_tell`, whatever it ruled.
 */
export function heldToDesign(claims, children, opened) {
  return list(claims).map((c) => (citationHolds(c.design_read, children, opened) ? c : { ...c, ruling: 'cant_tell', failure_scenario: '' }))
}

/** Pure. Whether a `design_read` is empty, or `<id>#<part>` of a spec in `specs` ({id, path, text}) whose Design holds the part and whose path is in `opened`. */
export function citationHolds(design_read, specs, opened) {
  const cite = String(design_read || '').trim()
  if (!cite) return true
  const at = cite.indexOf('#')
  const spec = at > 0 ? list(specs).find((k) => k.id === cite.slice(0, at)) : null
  return Boolean(spec) && citesDesign(spec.text, cite.slice(at + 1)) && list(opened).map(pathKey).includes(pathKey(spec.path))
}

/**
 * A folder's integration review: the claim rulings of the reviewer's stored return, recorded at
 * the head it judged with `said` its dispatch, and the one park they earn (`integrationPark`). A
 * review that returned nothing is a `role` fault on the folder, never a question.
 *
 * `prior` is the review before's `claims` event, and `delta` the review's units against its
 * rulings (`reviewDelta`): the return holds the claims it ruled, and the folder's claims are those
 * and the prior ones it left standing (`reruledClaims`). The event anchors every unit other than a
 * claim that holds a ruling now — each that stood, and each the return ruled examined — and a claim's
 * anchor is the head it records. Every review records the criticals it leaves `open`, the prior's
 * carried until one is ruled fixed (`openBlockers`); they park as its own do. A claim's citation of
 * a linked Design is held to `children` and `opened` (`heldToDesign`). The round's criticals with a
 * remedy, a unit from `closed` and a check go to the folder's author as one `request`
 * (`findingRequest`) in place of their park, unless the round parks anyway; one naming no unit is
 * recorded `refused`.
 *
 * @param {{repo: string, effort: string, execution: string, dir: string, log: {append: Function, entries: Function}}} xc
 * @param {{target: string, head: string, dispatch: string, spec_path: string,
 *   prior?: {claims: {claim: string, ruling: string}[], open?: {id: string, claim: string, failure_scenario: string}[]}|null,
 *   delta?: {stand: {unit: string, anchor: string}[], rule: {unit: string, anchor: string}[]},
 *   children?: {id: string, path: string, text: string}[], opened?: string[], closed?: string[]}} args
 */
export function folderReview(xc, { target, head, dispatch, spec_path = '', prior = null, delta = { stand: [], rule: [] }, children = [], opened = [], closed = [] }) {
  const tree = readTree(xc.repo, xc.effort)
  if (!tree.nodes.has(target)) throw new Error('folder-review: no such node: ' + JSON.stringify(target))
  const ret = storedReturn(xc, dispatch)
  if (!ret || !Array.isArray(ret.claims)) {
    const { stops } = recordAll(xc, faultRecords(target, 'role', 'the integration review of ' + target + ' returned no review',
      { nodes: tree.nodes, events: tree.events, state: stateOf(xc) }))
    return { status: 'held', claims_n: 0, findings_n: 0, stops }
  }
  const findings = list(ret.findings)
  const claims = reruledClaims(prior, { ...ret, claims: heldToDesign(ret.claims, children, opened) }, new Set(delta.rule.map((r) => r.unit)))
  const open = openBlockers(findings, ret, prior)
  const found = findingRequest(target, findings, closed, dispatch)
  const parkOf = (o) => integrationPark(o.map((x) => ({ ...x, severity: 'critical' })), claims, spec_path)
  // A round that parks anyway parks whole: the user routes every finding of it, as one question.
  const park = parkOf(open.filter((o) => !found.routed.includes(o.id))) ? parkOf(open) : null
  const request = park ? null : found.request
  const routed = request ? found.routed : []
  const refused = found.refused
  const unruled = new Set(unitsOpen(delta.rule.map((r) => r.unit), list(ret.units)))
  const anchors = Object.fromEntries([...delta.stand, ...delta.rule.filter((r) => !unruled.has(r.unit))]
    .filter((u) => !u.unit.startsWith('claim:')).map((u) => [u.unit, u.anchor]))
  const records = [{
    kind: 'claims',
    fields: { node: target, head_sha: head, review: 'done', claims: claims.map(recordedClaim), open, said: dispatch, anchors, ...(routed.length ? { routed } : {}), ...(refused.length ? { refused } : {}) },
  }]
  if (park) records.push(parked(target, park.why, park.question, dispatch))
  const { stops } = recordAll(xc, records)
  return { status: 'recorded', claims_n: claims.length, findings_n: findings.length, stops, request }
}
