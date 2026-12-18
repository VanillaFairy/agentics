// lib/programs/probe.mjs — the probe program: attacks a written artefact with analysts handed the
// document, the repository's excerpts and nothing from its author, has every axis ruled against every
// section, and records the round's findings anchored to the snapshot they read. One search over the
// probe's tree locates the repository's guidance and the ground the document talks about.
//
// Design: docs/DESIGN.md#probe.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { oversizedPart, splitToFit } from '../briefs/size.mjs'
import {
  AMBIGUITY_AXIS, AXES_RULES, COMMON_AXES, DELEGATION_AXES, DESIGN_KEY, GUIDANCE_KEY, LOCATE_FIND, LOCATE_LABELS, STANDING_AXES, axesBrief, designAxesBrief, designAxis,
  guidanceAxis, proberBrief, proberReask, proberSplit,
} from '../briefs/probe.mjs'
import { hitBlocks, hitExcerpts, mergeRanges, resolveCitations } from '../citations.mjs'
import { num } from '../numbers.mjs'
import { offload } from '../offload.mjs'
import { carriedFindings, changedParts, partSection, reopenedFindings, sectionSlug, sectionUnitOf, sectionUnits, sectionsOf, unitsOf } from '../evidence.mjs'
import { answeredFindings, settledFindings } from '../approval.mjs'
import { readLog } from '../ledger.mjs'
import { UNATTACKED, owesDelegationRead, parseSpec, settledContext, specFolderOf, specSections } from '../spec.mjs'
import { reviewDelta } from '../review-delta.mjs'
import { lookupOf } from '../search/pin.mjs'
import { canonical, fnv1a } from '../plan-digest.mjs'
import { evidenceSnapshotsDir, evidenceStoreDir, posix, readText, returnPath, writeWhole } from '../store.mjs'
import { unitsOpen } from '../verdict.mjs'
import { briefFits, briefRoomOf, coverageOf, dispatch, step } from './common.mjs'
import { budgetOf, pinnedOf, searchComplete, searchCoverage } from './search/consume.mjs'
import { search } from './search/search.mjs'

export const ARGS = {
  artifact: { kind: 'file', required: true, as: 'artifact_text' },
  roots: { kind: 'list', default: ['.'] },
  context: { kind: 'text' },
  context_file: { kind: 'file', as: 'context' },
  per_axis: { kind: 'bool' },
  since: { kind: 'snapshot' },
  search_budget: { kind: 'usd' },
}

/** Pure. What a second probe waits for: the same artefact, by the absolute path it resolved to. */
export const scopeOf = (args) => ({ artifact: posix(args.artifact) })

const listOf = (v) => (Array.isArray(v) ? v : [])
const textOf = (v) => (typeof v === 'string' ? v.trim() : '')
const lineCount = (text) => (text === '' ? 0 : text.replace(/\n$/, '').split('\n').length)

/** The findings a disposition settled, and those it incorporated and has not settled yet, on the folder whose spec `artifact` is; none for any other artefact. */
function disposedOf(repo, artifact) {
  const of = specFolderOf(repo, artifact)
  return of ? { settled: settledFindings(repo, of.effort, of.folder), answered: answeredFindings(repo, of.effort, of.folder) } : { settled: [], answered: [] }
}

/**
 * Pure. The `since` round's kept rulings less those a reopened finding asks again: its axis on its
 * section, or every axis there when no kept ruling names its axis. With no earlier ruling the unit is
 * ruled afresh and its section attacked whole (`widenedScope`).
 */
function reopenedRulings(prior, reopened) {
  const asked = reopenedFindings({ reopened })
  const known = new Set(prior.map((p) => p.unit))
  return prior.filter((p) => !asked.some(({ axis, section }) => {
    const [a, s] = [p.unit.slice(0, p.unit.indexOf('@')), p.unit.slice(p.unit.indexOf('@') + 1)]
    return s === section && (a === axis || !known.has(axis + '@' + section))
  }))
}

/**
 * Pure. Whether a unit is one a round rules: its section is none of `skip`, and its axis, where it names
 * the sections it attacks, names that one.
 */
export const chargedBy = (axes, skip) => {
  const only = new Map(axes.filter((a) => a.sections).map((a) => [a.key, a.sections]))
  return (unit) => {
    const at = unit.indexOf('@')
    const section = partSection(unit.slice(at + 1))
    return !skip.includes(section) && (only.get(unit.slice(0, at)) || [section]).includes(section)
  }
}

/** Pure. The ranges `changed` less the lines of `sections`, each range cut where one of them lies. */
const outside = (changed, sections) => sections.reduce((ranges, s) => ranges.flatMap((r) => [
  ...(r.start < s.start ? [{ start: r.start, end: Math.min(r.end, s.start - 1) }] : []),
  ...(r.end > s.end ? [{ start: Math.max(r.start, s.end + 1), end: r.end }] : []),
]), changed)

/** The text a snapshot holds: what the probers read and the findings are anchored to; null once the store lost it. */
function snapshotText(repo, snapshot) {
  try {
    return readFileSync(join(evidenceSnapshotsDir(repo), snapshot.slice('snapshot:'.length) + '.txt'), 'utf8')
  } catch {
    return null
  }
}

/**
 * The journaled scope and its snapshot's text. A scope whose snapshot the store no longer holds (pruned
 * since the scope was journaled) is refused `snapshot_missing`, so the round runs over the artefact as
 * given and records nothing.
 */
function heldScope(repo, scope) {
  const text = scope.ok ? snapshotText(repo, scope.snapshot) : null
  if (!scope.ok || text !== null) return { scope, text }
  const error = { kind: 'snapshot_missing', message: 'the snapshot ' + scope.snapshot + ' is no longer in the evidence store' }
  return { scope: { ok: false, error }, text: null }
}

// The shared ground a result reports: whether the citations resolved, and these counts of them.
const SHARED_COUNTS = ['cited', 'files', 'excerpts', 'unresolved']
/** Pure. A result's shared ground from `resolveCitations`' answer; nothing resolved when it is null. */
const sharedOf = (cited) => ({
  resolved: Boolean(cited) && cited.read_error === '',
  ...Object.fromEntries(SHARED_COUNTS.map((k) => [k, cited ? cited.counts[k] : 0])),
})

/** Pure. The repository's axes from a completed axes return: slugged, each key once, none a standing key. */
function repoAxes(found, standing) {
  if (!found || found.stop_reason !== 'completed') return []
  const taken = new Set(standing.map((a) => a.key))
  const out = []
  for (const a of listOf(found.axes)) {
    if (!a || !textOf(a.key) || !textOf(a.charge)) continue
    const base = sectionSlug(a.key) || 'axis'
    let key = base
    for (let n = 2; taken.has(key); n++) key = base + '-' + n
    taken.add(key)
    out.push({ key, charge: textOf(a.charge), source: textOf(a.source) })
  }
  return out
}

/**
 * A spec's own checks, derived by an analyst from its Intent and Decisions. One that returns none it
 * can stand on leaves the three common axes in their place, declared.
 */
async function designChecks(ctx, artifact, text, declared) {
  const d = await dispatch(ctx, { role: 'analyst', schema: 'axes', thread: 'design-axes', brief: designAxesBrief({ file: artifact, core: specSections(text, ['Intent', 'Decisions']) }) })
  if (d.status === 'returned' && d.output.stop_reason === 'completed') return repoAxes(d.output, [])
  declared.push('the analyst deriving this design\'s own checks ' + (d.status === 'returned' ? 'could not read it' : 'failed (' + d.cause + ')') +
    ', so it is attacked on the common ones: ' + COMMON_AXES.map((a) => a.key).join(', '))
  return COMMON_AXES.map(({ key, charge }) => ({ key, charge, source: '' }))
}

/**
 * The repository's axes, kept once per roots, the guidance code hands whole (`guidanceOf`) and the analyst's
 * rules, with the located guidance sources they were derived from: what the guidance is, never the excerpt a
 * scout returned.
 */
const axesFile = (repo, roots, guidance) => join(evidenceStoreDir(repo), 'axes', fnv1a(canonical({ roots, guidance, rules: AXES_RULES })) + '.json')

const sourceKey = (s) => (s.path !== undefined ? s.path : s.commit !== undefined ? 'commit ' + s.commit : String(s.url))

/** A located guidance hit's source: its file and the digest of what the file holds now; a commit or a page by itself. */
function sourceOf(root, h) {
  const at = h.path !== undefined ? { path: posix(h.path) } : h.commit !== undefined ? { commit: h.commit } : { url: h.url }
  const text = at.path !== undefined ? readText(join(root, at.path)) : null
  return { ...at, digest: text === null ? '' : fnv1a(text) }
}

/** The kept axes at `at` while every source they rest on reads the same under `root`; null otherwise. */
function keptAxes(at, root) {
  let kept
  try {
    kept = JSON.parse(readFileSync(at, 'utf8'))
  } catch {
    return null
  }
  const whole = kept && Array.isArray(kept.sources) && kept.output && kept.output.stop_reason === 'completed' && Array.isArray(kept.output.axes)
  return whole && kept.sources.every((s) => s && sourceOf(root, s).digest === s.digest) ? kept : null
}

/** Pure. A kept axes return extended by an analyst's return over sources it did not rest on: the kept axes first, each key once. */
function extendedAxes(kept, added) {
  if (!kept) return added
  const keys = new Set(kept.axes.map((a) => sectionSlug(textOf(a && a.key))))
  const fresh = added.stop_reason === 'completed' ? listOf(added.axes).filter((a) => a && !keys.has(sectionSlug(textOf(a.key)))) : []
  return { ...kept, axes: [...kept.axes, ...fresh], guidance_read: [...new Set([...listOf(kept.guidance_read), ...listOf(added.guidance_read)])] }
}

// The kept axes files a round of this process is deriving: sibling folders wait for it rather than buy their own.
const deriving = new Map()

/** Hold the kept axes at `at` against the other rounds of this process; resolves to the release. */
async function holdAxes(at) {
  while (deriving.has(at)) await deriving.get(at)
  let release
  deriving.set(at, new Promise((r) => { release = r }))
  return () => {
    deriving.delete(at)
    release()
  }
}

/** Pure. The probers `lines` attacked earn, however many axes they are attacked on. */
export const probersFor = (lines) => Math.max(1, Math.ceil(lines / num('lines_per_analyst')))

/** Pure. The axes dealt round-robin to as many probers as the lines earn, never more than one per axis. */
function bundlesOf(axes, lines, perAxis) {
  const n = perAxis ? axes.length : Math.max(1, Math.min(axes.length, probersFor(lines)))
  const bundles = Array.from({ length: n }, () => [])
  axes.forEach((a, i) => bundles[i % n].push(a))
  return bundles
}

/**
 * Pure. The probers that hold `bundles` (`{axes, units}`): one per bundle while its brief `fits`,
 * else its units split by whole sections until each part fits (`splitToFit`), never one left out. A
 * prober is `prober:<n>`, a part of one `prober:<n>.<halves>`, so a relaunch names each by what it
 * holds; `part` marks one holding only some of the sections.
 */
function probersOf(bundles, fits) {
  return bundles.flatMap((b, i) => {
    const order = [...new Set(b.units.map((u) => u.slice(u.indexOf('@') + 1)))]
    const fitting = (keys) => fits({ axes: b.axes, units: unitsIn(b.units, keys) })
    const parts = splitToFit(order, fitting, [i + 1])
    return parts.map(({ units: keys, path }) => ({
      thread: 'prober:' + path.join('.'), axes: b.axes, units: unitsIn(b.units, keys), part: parts.length > 1,
    }))
  })
}

/** Pure. The units of `units` on the sections `keys` names, in their order. */
const unitsIn = (units, keys) => {
  const on = new Set(keys)
  return units.filter((u) => on.has(u.slice(u.indexOf('@') + 1)))
}

/** Pure. Each split bundle's head prober, with the number of probers its units went to. */
const splitCounts = (probers) => {
  const counts = new Map()
  for (const p of probers.filter((x) => x.part)) {
    const head = p.thread.slice(0, p.thread.indexOf('.'))
    counts.set(head, (counts.get(head) || 0) + 1)
  }
  return counts
}

/** Pure. A unit key as a prober may spell it: without whitespace, and a one-line part `~N` read as `~N-N`. */
const unitSpelling = (key) => String(key).replace(/\s+/g, '').replace(/~(\d+)$/, '~$1-$1')

/**
 * Pure. A prober's unit rulings, each under the key of the unit it was handed (`held`) that it spells,
 * the latest for a unit standing; and the keys it ruled under that spell none of them (`unmatched`).
 */
export function rulingsOf(output, held) {
  const issued = new Map(held.map((u) => [unitSpelling(u), u]))
  const byUnit = new Map()
  const unmatched = []
  for (const u of listOf(output.units).filter(Boolean)) {
    const unit = issued.get(unitSpelling(u.unit))
    if (unit) byUnit.set(unit, { unit, ruling: u.ruling, why: u.why })
    else unmatched.push(String(u.unit))
  }
  return { rulings: [...byUnit.values()], unmatched }
}

/** Pure. A prober's return with its answer to being asked again: the answer's stop, both returns' findings and units. */
const answeredOf = (out, again) => ({
  ...again, findings: [...listOf(out.findings), ...listOf(again.findings)], units: [...listOf(out.units), ...listOf(again.units)],
})

/**
 * Resume a prober's session once in its round with the keys it ruled under that spell no unit it held,
 * and its units still open, under the `charge` it was opened with.
 */
const askAgain = (ctx, thread, round, charge, unmatched, open) =>
  dispatch(ctx, { role: 'analyst', schema: 'prober', thread, round, attempt: 1, charge, renewOnPrompt: true, brief: proberReask({ unmatched, open }) })

const besideFile = (repo, snapshot, kind) => join(evidenceSnapshotsDir(repo), snapshot.slice('snapshot:'.length) + '.' + kind + '.json')
const groundFile = (repo, snapshot) => besideFile(repo, snapshot, 'ground')

/**
 * The ground a recorded round kept beside its snapshot for the next narrowed one: its repository
 * axes, the guidance they rest on and the excerpts of the places it located; null when it kept none.
 */
function keptGround(repo, snapshot) {
  try {
    const kept = JSON.parse(readFileSync(groundFile(repo, snapshot), 'utf8'))
    return kept && Array.isArray(kept.axes) && Array.isArray(kept.guidance_read) ? kept : null
  } catch {
    return null
  }
}

/** Keep one record of a recorded round beside its snapshot, written whole or not at all. */
function keepBeside(repo, snapshot, kind, value) {
  writeWhole(besideFile(repo, snapshot, kind), value)
}

/**
 * The unit rulings a recorded round kept beside its snapshot (`{unit, anchor}`, its section units
 * that hold a ruling, docs/DESIGN.md#review-delta); [] when it kept none, which leaves every unit of
 * the next narrowed round to rule; null for a round recorded before rulings were kept.
 */
function keptRulings(repo, snapshot) {
  let kept
  try {
    kept = JSON.parse(readFileSync(besideFile(repo, snapshot, 'rulings'), 'utf8'))
  } catch {
    return null
  }
  return Array.isArray(kept.rulings) ? kept.rulings.filter((r) => r && typeof r.unit === 'string' && typeof r.anchor === 'string') : []
}

/** Keep a recorded round's unit rulings beside its snapshot, for the next narrowed round's delta. */
export const keepRulings = (repo, snapshot, rulings) => keepBeside(repo, snapshot, 'rulings', { rulings: rulings.map(({ unit, anchor }) => ({ unit, anchor })) })

/**
 * Pure. A narrowed round's changed ranges widened by the whole of every section a unit of `delta`
 * rules with no earlier ruling — an axis no round attacked it on, a section new or renamed, a unit
 * the `since` round left open — so a partial round is finished by the next narrowed one and a
 * section is never attacked by its changed lines alone on an axis that never read the rest. The
 * slugs widened come back in `widened`.
 */
function widenedScope(scope, text, delta) {
  const slugs = [...new Set(delta.rule.filter((r) => !r.was).map((r) => r.unit.slice(r.unit.indexOf('@') + 1)))]
  if (slugs.length === 0) return { ...scope, widened: [] }
  const ranges = [...scope.changed, ...sectionsOf(text).filter((s) => slugs.includes(s.slug))].map((r) => ({ from: r.start, to: r.end }))
  return { ...scope, changed: mergeRanges(ranges).map((r) => ({ start: r.from, end: r.to })), widened: slugs }
}

/**
 * Pure. The section units that hold a ruling after a round: each whose ruling stood, and each the
 * round ruled whose every unit it handed — the section whole, or each changed part of it — a prober
 * ruled (`open` the units none did).
 */
function heldRulings(delta, units, open) {
  const left = new Set(open)
  const ruledNow = delta.rule.filter((r) => {
    const parts = units.filter((u) => sectionUnitOf(u) === r.unit)
    return parts.length > 0 && parts.every((u) => !left.has(u))
  })
  return [...delta.stand, ...ruledNow]
}

/**
 * Pure. The kept ground with a narrowed round's own located ground after it, each place once: a hit
 * located again keeps the newer lines, where it now stands; a search block word for word the same is
 * kept once. Null when neither holds any.
 */
export function joinedGround(kept, added) {
  if (!kept || !added) return kept || added
  const blocks = [...hitBlocks(kept.text), ...hitBlocks(added.text)]
  const keyOf = (b) => (b.kind === 'hit' ? 'hit ' + b.head : 'search ' + b.text)
  const last = new Map(blocks.map((b, i) => [keyOf(b), i]))
  const once = blocks.filter((b, i) => last.get(keyOf(b)) === i)
  return {
    text: once.map((b) => b.text).join('\n\n'),
    counts: { hits: once.filter((b) => b.kind === 'hit').length, unresolved: kept.counts.unresolved + added.counts.unresolved },
    complete: kept.complete && added.complete,
  }
}

/**
 * Pure. The briefs `build(ground, settled)` makes, with what code accumulated in them bounded
 * (lib/briefs/size.mjs): while a brief is past its `room`, or past a part's budget in the ground or
 * the settled specs, places of the ground are shed, enough to cover what is over — the oldest first,
 * or with `latestFirst` the last located — then the farthest settled spec. A part of the user's past
 * its own budget, or nothing left to shed, leaves the brief over, for the dispatch to send and declare,
 * or refuse past the window. `shed` holds each
 * place's head line, in the order shed, and each spec's file.
 */
export function boundedBriefs(build, { ground, settled }, room, { latestFirst = false } = {}) {
  const shed = { places: [], specs: [] }
  let g = ground
  let specs = settled
  for (;;) {
    const briefs = build(g, specs)
    const over = briefs.map((b) => oversizedPart(b.parts, room)).find(Boolean)
    const blocks = g ? hitBlocks(g.text) : []
    const hits = blocks.filter((b) => b.kind === 'hit')
    const part = over && (over.whole ? (hits.length ? 'ground' : 'settled') : over.part)
    if (!over || (part === 'ground' && !hits.length) || (part === 'settled' && !specs.length) || !['ground', 'settled'].includes(part)) {
      return { briefs, ground: g, settled: specs, shed }
    }
    if (part === 'settled') {
      shed.specs.push(specs[specs.length - 1].file)
      specs = specs.slice(0, -1)
      continue
    }
    const gone = new Set()
    for (let freed = 0; freed < over.bytes - over.budget && gone.size < hits.length; ) {
      const next = hits[latestFirst ? hits.length - 1 - gone.size : gone.size]
      gone.add(next)
      freed += Buffer.byteLength(next.text) + 2
    }
    shed.places.push(...[...gone].map((b) => b.head))
    g = { ...g, text: blocks.filter((b) => !gone.has(b)).map((b) => b.text).join('\n\n'), counts: { ...g.counts, hits: g.counts.hits - gone.size } }
  }
}

/** Pure. Shed places (`boundedBriefs`) as a coverage line names them. */
const shedPlaces = (places) => places.map((h) => h.replace(/^- /, '')).join('; ')

/** Pure. The lines of `text` inside the `changed` ranges, in order. */
const changedText = (text, changed) => {
  const lines = String(text || '').replace(/\n$/, '').split('\n')
  return changed.map((r) => lines.slice(r.start - 1, r.end).join('\n')).join('\n')
}

/** Pure. The artefact as the locating search's material: whole, or each changed range alone. */
export function locateMaterial(text, artifact, changed) {
  const lines = String(text || '').replace(/\n$/, '').split('\n')
  if (!changed) return [{ label: artifact, text: lines.join('\n') }]
  return changed.map((r) => ({ label: artifact + ', lines ' + r.start + '-' + r.end, text: lines.slice(r.start - 1, r.end).join('\n') }))
}

/**
 * The probe: snapshot the artefact, resolve its citations and, for a folder's spec, read the specs
 * above it as settled context, locate the repository's guidance and the
 * ground it talks about in one search over the probe's tree, derive the repository's axes, and have every axis attacked against every
 * section in scope — given `since`, each changed part of a section, every earlier finding no edit
 * touched carried, and the ground and axes that round kept reused: a round on an edit looks up the
 * paths its changed lines name and buys no scout, a round on new text searches the whole text; record the round only when every prober returned, and
 * keep its ground beside its snapshot. `axes`, in-process only,
 * are standing axes the caller adds to the four; `rejudge`, in-process only, the probers' round, past 1
 * when a retry voided the ruling of an earlier one, so they and the round's record are fresh. A finding a disposition of the artefact's folder
 * settled is not carried; one it incorporated and has not settled is not carried either, but its unit is ruled afresh, the prober told
 * the claim.
 */
export async function probe(ctx, args) {
  const journaled = await step(ctx, 'scope', async () => {
    // Its anchor checks spawn git once per span: on the offload worker, so the main thread keeps turning.
    return offload('evidence.mjs', 'reviewScope', [ctx.repo, args.artifact, args.since || '', { root: ctx.root, ...disposedOf(ctx.repo, args.artifact) }],
      { label: 'the review scope of ' + args.artifact })
  })
  const { scope: snap, text: snapped } = heldScope(ctx.repo, journaled)
  const narrow = snap.ok && !snap.full
  const artifact = snap.ok ? snap.path : posix(args.artifact)
  const text = snap.ok ? snapped : args.artifact_text
  const kept = narrow ? keptGround(ctx.repo, snap.since) : null
  const keptBefore = narrow ? keptRulings(ctx.repo, snap.since) : []
  const reopened = narrow ? listOf(snap.reopened) : []
  const prior = reopenedRulings(keptBefore || [], reopened)
  const spec = specFolderOf(ctx.repo, args.artifact)
  // A spec that hands a sub-effort to the planner is read for what that planner would have to ask.
  const delegating = spec && owesDelegationRead(parseSpec(text), readLog(ctx.repo, spec.effort, 'ledger').entries, spec.folder)
  const standing = [...(spec ? [AMBIGUITY_AXIS, ...(delegating ? DELEGATION_AXES : [])] : STANDING_AXES), ...listOf(args.axes)]
  // A spec's unattacked sections are read as context; one holding a finding answered since is ruled once more.
  const reasked = new Set(reopenedFindings({ reopened }).map((f) => f.section))
  const skip = spec ? UNATTACKED.map(sectionSlug).filter((s) => !reasked.has(s)) : []
  const skipped = sectionsOf(text).filter((s) => skip.includes(s.slug))
  const read = narrow ? { ...snap, changed: outside(snap.changed, skipped) } : snap
  const charged = chargedBy(standing, skip)
  const unitsOver = (keys) => sectionUnits(keys, text).filter((u) => charged(u.unit))
  // Before any agent, the delta over the axes known so far: the kept ones, else those the `since` round ruled on.
  const knownAxes = [...new Set([...standing.map((a) => a.key), ...(kept ? [...(listOf(kept.design).length ? [DESIGN_KEY] : []), ...(kept.axes.length ? [GUIDANCE_KEY] : [])] : prior.map((p) => p.unit.slice(0, p.unit.indexOf('@'))))])]
  const early = narrow ? reviewDelta(prior, unitsOver(knownAxes)) : null
  // An edit outside every section moves no anchor: only an artefact with no changed line is unchanged.
  if (narrow && early.rule.length === 0 && read.changed.length === 0) return unchanged(ctx, args, read, early.stand)
  // A round recorded before rulings were kept judged the text whole: unchanged since, every unit of it stands.
  if (narrow && keptBefore === null && read.changed.length === 0 && !reopened.length) return unchanged(ctx, args, read, early.rule.map(({ unit, anchor }) => ({ unit, anchor })))
  const scope = narrow ? widenedScope(read, text, early) : read
  const { tree, guidance } = pinnedOf(ctx, args)
  const failed = []
  const incomplete = []
  const unreached = []
  const cited = resolveCitations(tree.root, args.artifact, 10)
  const material = locateMaterial(text, artifact, narrow ? scope.changed : null)
  const declared = []
  const settled = settledContext(ctx.repo, args.artifact)
  if (settled && settled.specs.length) declared.push('settled context: ' + settled.specs.map((s) => s.file).join(', '))
  for (const id of settled ? settled.unread : []) {
    unreached.push('settled context: the spec of ' + id + ' could not be read, so the probers were not handed it')
  }

  // Over kept ground, a round on an edit looks up the paths its changed lines name and buys no scout;
  // a round on new text, `new_text_share` of the lines or more, searches the whole text as a first round does.
  const share = narrow ? lineCount(changedText(text, read.changed)) / Math.max(1, lineCount(text)) : 1
  const edit = Boolean(kept) && share < num('new_text_share')
  if (kept) declared.push('ground and axes kept from ' + scope.since + ', the round its changes are measured from')
  const looked = edit ? lookupOf(tree, changedText(text, read.changed)) : null
  if (looked) {
    declared.push('no scout on this round: ' + Math.round(share * 100) + '% of its lines changed, under the ' + Math.round(num('new_text_share') * 100) +
      '% that buys one; ' + looked.hits.length + ' path(s) the changed lines name looked up')
  }
  const located = edit ? null : await search(ctx, {
    name: 'locate', domain: 'repo', tree, scope: args.roots, material: kept ? locateMaterial(text, artifact, null) : material,
    budget: budgetOf(args), find: LOCATE_FIND, labels: LOCATE_LABELS,
  })
  const complete = located ? searchComplete(located) : true
  const found = located || looked
  const added = found && (found.hits.length > 0 || complete) ? { ...hitExcerpts(found), complete } : null
  const ground = kept ? joinedGround(kept.ground, added) : added

  let axed = null
  if (!kept && (guidance || located.hits.some((h) => h.label === 'guidance'))) {
    const at = axesFile(ctx.repo, args.roots, guidance)
    const release = await holdAxes(at)
    try {
      const record = keptAxes(at, tree.root)
      const covered = new Set(record ? record.sources.map(sourceKey) : [])
      const fresh = located.hits.filter((h) => h.label === 'guidance' && !covered.has(sourceKey(sourceOf(tree.root, h))))
      if (record && !fresh.length) {
        axed = record.output
        declared.push('axes reused from an earlier round over the same guidance files')
      } else {
        // The located guidance is code's to bound, as the probers' ground is: what a scout found last gives way first.
        const ground = hitExcerpts({ ...located, hits: fresh }, { label: 'guidance' })
        const guided = boundedBriefs((g) => [axesBrief({ roots: args.roots, ground: g, guidance: record ? '' : guidance, known: record ? record.output.axes : [] })],
          { ground, settled: [] }, briefRoomOf('analyst'), { latestFirst: true })
        if (guided.shed.places.length) {
          declared.push(guided.shed.places.length + ' place(s) of the located guidance left out of the axes analyst\'s brief to fit it, the last located first: ' +
            shedPlaces(guided.shed.places))
        }
        const sources = fresh.filter((h, i) => !guided.shed.places.includes(ground.blocks[i].split('\n')[0])).map((h) => sourceOf(tree.root, h))
        if (record) declared.push('axes kept from an earlier round extended by guidance it did not rest on: ' + [...new Set(sources.map(sourceKey))].join(', '))
        const d = await dispatch(ctx, { role: 'analyst', schema: 'axes', thread: 'axes', brief: guided.briefs[0] })
        if (d.status === 'returned' && d.output.stop_reason !== 'unreadable') {
          axed = extendedAxes(record && record.output, d.output)
          const all = [...(record ? record.sources : []), ...sources]
          if (axed.stop_reason === 'completed') writeWhole(at, { sources: all.filter((s, i) => all.findIndex((o) => sourceKey(o) === sourceKey(s)) === i), output: axed })
        } else {
          axed = record ? record.output : null
          failed.push('repo-axes')
          unreached.push('the axes analyst ' + (d.status === 'returned' ? 'could not read the guidance' : 'failed (' + d.cause + ')') +
            ', so this repository\'s own review guidance ' + (record ? 'it was handed was not probed: the standing axes and those kept' : 'was not probed: the standing axes only'))
        }
      }
    } finally {
      release()
    }
  }
  const ownAxes = kept ? kept.axes : repoAxes(axed, standing)
  // What a spec is attacked on beside the standing axes is derived once and kept with the round's ground.
  const design = !spec ? [] : kept && Array.isArray(kept.design) ? kept.design : await designChecks(ctx, artifact, text, declared)
  // A spec's checks are one axis, and the repository's another: each section is ruled on all of one at once.
  const axes = [...standing, ...(design.length ? [designAxis(design)] : []), ...(ownAxes.length ? [guidanceAxis(ownAxes)] : [])]

  // The delta over the round's axes: what it rules, its changed ranges widened where a unit was never ruled.
  const delta = narrow ? reviewDelta(prior, unitsOver(axes.map((a) => a.key))) : null
  const attack = narrow ? widenedScope(read, text, delta) : scope
  if (narrow && attack.widened.length) declared.push('sections no ruling of ' + read.since + ' stands for on every axis, attacked whole: ' + attack.widened.join(', '))
  const sections = narrow ? changedParts(sectionsOf(text), attack.changed) : sectionsOf(text)
  const ruled = narrow ? new Set(delta.rule.map((r) => r.unit)) : null
  const linesOf = (ranges) => ranges.reduce((n, r) => n + r.end - r.start + 1, 0)
  const attacked = narrow ? linesOf(attack.changed) : (scope.ok ? scope.lines : lineCount(text)) - linesOf(skipped)
  const toRule = (keys) => unitsOf(keys, sections).filter((u) => charged(u) && (!ruled || ruled.has(sectionUnitOf(u))))
  // An axis with no unit to rule this round is dealt to no prober.
  const dealt = axes.filter((a) => toRule([a.key]).length)
  const bundles = bundlesOf(dealt.length ? dealt : axes, attacked, args.per_axis)
  const claimOf = new Map(narrow ? scope.carried.map((it) => [it.id, it.claim]) : [])
  const carried = narrow ? carriedFindings(scope).map((f) => ({ ...f, claim: claimOf.get(f.item) })) : []
  const answered = reopenedFindings({ reopened })
  if (answered.length) declared.push('findings answered since ' + read.since + ' ruled again, not carried: ' + answered.map((f) => f.item).join(', '))
  const narrowing = narrow ? { changed: attack.changed, carried, reopened: answered } : null
  const briefOf = (p, g, specs) => proberBrief({
    artifact, text, context: args.context, settled: specs, axes: p.axes, units: p.units, sections, cited, ground: g, guidance, narrow: narrowing, part: p.part,
  })
  const probers = probersOf(bundles.map((b) => ({ axes: b, units: toRule(b.map((a) => a.key)) })),
    (p) => briefFits('analyst', briefOf({ ...p, part: true }, null, [])))
  for (const [head, n] of splitCounts(probers)) declared.push(head + "'s units split across " + n + ' probers, each holding whole sections, to fit one part of a brief')
  const held = probers.map((p) => p.units)
  const bounded = boundedBriefs((g, specs) => probers.map((p) => briefOf(p, g, specs)), { ground, settled: settled ? settled.specs : [] }, briefRoomOf('analyst'))
  if (bounded.shed.places.length) {
    declared.push(bounded.shed.places.length + ' place(s) of the repository ground left out of the probers\' briefs to fit them, the oldest first: ' +
      shedPlaces(bounded.shed.places))
  }
  if (bounded.shed.specs.length) declared.push('settled context left out of the probers\' briefs to fit them, the farthest first: ' + bounded.shed.specs.join(', '))
  // A retry that voided the folder's ruling asks fresh probers, and records what they rule anew.
  const judged = Number.isInteger(args.rejudge) && args.rejudge > 1 ? args.rejudge : 1
  const split = bounded.briefs.map(proberSplit)
  const probed = await Promise.all(probers.map((p, i) => dispatch(ctx, {
    role: 'analyst', schema: 'prober', thread: p.thread, round: judged, fresh: judged > 1 ? 'rejudged' : '', renewOnPrompt: true, ...split[i],
  })))

  // A prober that ruled under keys spelling no unit it held, its own units left open, is asked once again, naming both.
  const firstOf = probed.map((d, i) => (d.status === 'returned' ? rulingsOf(d.output, held[i]) : null))
  const openOf = (i) => (firstOf[i] ? unitsOpen(held[i], firstOf[i].rulings) : [])
  const asked = await Promise.all(probers.map((p, i) => (firstOf[i] && firstOf[i].unmatched.length && openOf(i).length
    ? askAgain(ctx, p.thread, judged, split[i].charge, firstOf[i].unmatched, openOf(i))
    : null)))
  const outputs = probed.map((d, i) => {
    if (d.status !== 'returned') return null
    const again = asked[i]
    if (!again) return d.output
    if (again.status === 'returned') return answeredOf(d.output, again.output)
    unreached.push(probers[i].thread + ' was asked again for the units its keys spelled none of and failed (' + again.cause + ')')
    return d.output
  })
  outputs.forEach((out, i) => {
    const stray = out ? (asked[i] && asked[i].status === 'returned' ? rulingsOf(asked[i].output, held[i]) : firstOf[i]).unmatched : []
    if (stray.length) declared.push(probers[i].thread + ' ruled under key(s) spelling no unit it held, not counted: ' + stray.join(', '))
  })
  // `not_reached` names what an unfinished prober never attacked; beside an exhausted one it is a note on its ground, declared.
  outputs.forEach((out, i) => {
    const said = out && typeof out.not_reached === 'string' ? out.not_reached.trim() : ''
    if (!said) return
    if (out.stop_reason === 'exhausted') declared.push(probers[i].thread + ', having attacked all it held, notes: ' + said)
    else unreached.push(probers[i].thread + ' did not reach: ' + said)
  })
  const covered = searchCoverage([located])
  incomplete.push(...covered.incomplete)
  failed.push(...covered.failed_channels)
  unreached.push(...covered.unreached)

  const lost = probed.flatMap((d, i) => (d.status === 'returned' ? [] : [i]))
  if (lost.length) failed.push('probe')
  for (const i of lost) {
    const d = probed[i]
    unreached.push(d.cause === 'brief_too_large'
      ? probers[i].thread + ' was not sent: ' + d.message + '; its units are open and the round was not recorded until that part fits'
      : probers[i].thread + ' failed (' + d.cause + '), so its units are open and the round was not recorded: start the run again to finish it')
  }
  const rulings = outputs.flatMap((out, i) => (out ? rulingsOf(out, held[i]).rulings : []))
  const returned = outputs.flatMap((out, i) => (out ? [i] : []))
  const recordSpec = {
    file: args.artifact, from: returned.map((i) => outputs[i]), bundle: returned.map((i) => probers[i].axes.map((a) => a.key).join('+')),
    units: rulings, since: narrow ? scope.since : '', carried: narrow ? scope.carried : [],
  }
  const opts = { root: ctx.root, now: new Date(ctx.now()) }
  const recording = (spec, o) => offload('evidence.mjs', 'recordProbe', [ctx.repo, spec, o], { label: 'the record of ' + args.artifact })
  let record = null
  if (!scope.ok) {
    failed.push('record')
    unreached.push('the artefact could not be snapshotted (' + scope.error.kind + ': ' + scope.error.message + '), so no finding ' +
      'was numbered or recorded; the probers\' findings are in their stored returns: ' +
      returned.map((i) => posix(returnPath(ctx.dir, probed[i].dispatch))).join(', '))
  } else if (lost.length) {
    record = await recording({ ...recordSpec, snapshot: '' }, opts)
  } else {
    record = await step(ctx, judged > 1 ? 'record:' + judged : 'record', () => recording({ ...recordSpec, snapshot: scope.snapshot }, opts))
  }
  const units = toRule(axes.map((a) => a.key))
  const open = unitsOpen(units, rulings)
  if (record && record.recorded) keepRulings(ctx.repo, scope.snapshot, heldRulings(narrow ? delta : reviewDelta([], unitsOver(axes.map((a) => a.key))), units, open))
  const guidanceRead = kept ? kept.guidance_read : axed ? listOf(axed.guidance_read) : []
  // Only whole ground is kept: a round that would hand on an unfinished search or missing axes keeps nothing.
  if (record && record.recorded && complete && !failed.includes('repo-axes')) {
    keepBeside(ctx.repo, scope.snapshot, 'ground', {
      axes: ownAxes, design, guidance_read: guidanceRead,
      ground: bounded.ground && { text: bounded.ground.text, counts: bounded.ground.counts, complete: bounded.ground.complete },
    })
  }

  return resultOf(ctx, {
    scope: attack, artifact, axes, bundles: probers.map((p) => p.axes), shared: sharedOf(cited),
    guidanceRead,
    repoGround: { status: located ? located.status : 'looked_up', paths: looked ? looked.hits.map((h) => h.path) : [], hits: bounded.ground ? bounded.ground.counts.hits : 0, unresolved: ground ? ground.counts.unresolved : 0 },
    refused: probed.flatMap((d, i) => (d.cause === 'brief_too_large' ? [{ prober: probers[i].thread, part: d.part, owner: d.owner, file: d.file, bytes: d.bytes, budget: d.budget, message: d.message }] : [])),
    units, open, record, declared: [...declared, ...covered.declared], incomplete, failed, unreached,
  })
}

/**
 * A narrowed round with nothing to rule since `since` (every unit's ruling stands, `stand`): no agent,
 * one empty round recorded, every earlier finding carried and every ruling kept.
 */
async function unchanged(ctx, args, scope, stand) {
  const record = await step(ctx, 'record', () => offload('evidence.mjs', 'recordProbe',
    [ctx.repo, { file: args.artifact, snapshot: scope.snapshot, since: scope.since, carried: scope.carried }, { root: ctx.root, now: new Date(ctx.now()) }],
    { label: 'the record of ' + args.artifact }))
  if (record && record.recorded) keepRulings(ctx.repo, scope.snapshot, stand)
  return resultOf(ctx, {
    scope, artifact: scope.path, axes: [], bundles: [], shared: sharedOf(null),
    guidanceRead: [], repoGround: { status: '', paths: [], hits: 0, unresolved: 0 }, units: [], open: [], record, declared: [], incomplete: [], failed: [], unreached: [],
  })
}

/** The probe's result and its coverage block: ratifiable only when complete, no ambiguity is open and every finding was recorded. */
function resultOf(ctx, { scope, artifact, axes, bundles, shared, guidanceRead, repoGround, refused = [], units, open, record, declared, incomplete, failed, unreached }) {
  const findings = record ? record.findings : []
  const recorded = Boolean(record && record.recorded)
  const unrecorded = recorded ? [] : findings.filter((f) => !f.carried).map((f) => f.id)
  const ambiguities = findings.filter((f) => f.severity === 'ambiguity').map((f) => f.id)
  const coverage = coverageOf({ log: ctx.log,
    declared, incomplete, failed_channels: failed, resumable: ctx.resumable,
    unreached: open.length ? [...unreached, open.length + ' unit(s) no prober ruled: ' + open.join(', ')] : unreached,
  })
  return {
    artifact,
    axes: axes.map(({ key, source }) => ({ key, source })),
    analysts: bundles.map((b) => b.map((a) => a.key)),
    shared_ground: shared,
    guidance_read: guidanceRead,
    repo_ground: repoGround,
    refused,
    units: { total: units.length, ruled: units.length - open.length, open },
    findings,
    findings_file: record ? record.findings_file : '',
    ambiguities,
    ratifiable: coverage.complete && ambiguities.length === 0 && unrecorded.length === 0,
    snapshot: recorded ? scope.snapshot : '',
    scope: scope.ok ? { full: scope.full, changed: scope.changed } : { full: true, changed: [] },
    unrecorded,
    review: record ? record.return : '',
    coverage,
  }
}
