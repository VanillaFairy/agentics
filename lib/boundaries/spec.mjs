// lib/boundaries/spec.mjs — the autonomous review's boundaries, in-process: a planner-written spec
// checked, each probe round recorded, the planner's settlement read, the gate, and the preparation
// that compiles the folder.
//
// Design: docs/DESIGN.md#autonomous-review.

import { approvalGate, approvalState, recordDisposition, recordPreparation, reviewedFromResult } from '../approval.mjs'
import { compileEffort } from '../compile.mjs'
import { readFileSync } from 'node:fs'

import { releaseRecord, voidedAt } from '../keys.mjs'
import { append, readLog } from '../ledger.mjs'
import { offload } from '../offload.mjs'
import { questionText, sortQuestions } from '../questions.mjs'
import { skip } from '../skips.mjs'
import { checkFolder, parseSpec } from '../spec.mjs'
import { ancestorsOf, posix, readJson, returnPath, specPath } from '../store.mjs'
import { childrenOf, readTree } from '../tree.mjs'
import { escalated, faultRecords, item, message, parked, recordAll } from './records.mjs'

const list = (v) => (Array.isArray(v) ? v : [])
const latest = (entries, pred) => entries.reduce((found, e) => (pred(e) && (!found || e.seq > found.seq) ? e : found), null)

const plannerThread = (folder) => 'planner:' + folder
const problemsText = (problems) => list(problems).map((p) => p.file + ':' + p.line + ' ' + p.problem).join('; ')
const refusal = (error) => ({ ok: false, error: typeof error === 'string' ? { kind: 'refused', message: error } : error, stops: [] })

/** The round a planner dispatch ran as, from its `dispatched` record; 0 when the log holds none. */
const roundOf = (xc, dispatch) => (latest(xc.log.entries(), (e) => e.kind === 'dispatched' && e.dispatch === dispatch) || {}).round || 0

/**
 * The `msg` messages code sent the folder's planner for rounds up to `round` since its loop was last
 * voided: what the round that dispatch ran had been told. A message this boundary sent for the next
 * round is not among them, so a call run again finds only what came before it; one before a retry
 * that voided the loop is not either, so the retried planner is told again.
 */
const toldUpTo = (xc, folder, msg, round) => {
  const { nodes, events } = readTree(xc.repo, xc.effort)
  const loop = voidedAt(nodes, events, folder, 'loop')
  return xc.log.entries()
    .filter((e) => e.kind === 'message' && e.node === folder && e.thread === plannerThread(folder) && e.msg === msg && e.round <= round && e.seq > loop)
}

const ledgerOf = (xc, folder) => readLog(xc.repo, xc.effort, 'ledger').entries.filter((e) => e.folder === folder)

/** What a plan of `folder` may wait on: the `after` entries of it and its ancestors while nothing is compiled beneath it, else none. */
function waitable(xc, folder) {
  const { nodes } = readTree(xc.repo, xc.effort)
  if (childrenOf(nodes, folder).length) return []
  return [folder, ...ancestorsOf(folder)].flatMap((id) => list((nodes.get(id) || {}).deps))
}

/** A `role` fault on the folder: the planner or a prober returned nothing. */
function heldOn(xc, folder, detail) {
  const tree = readTree(xc.repo, xc.effort)
  return faultRecords(folder, 'role', detail, {
    nodes: tree.nodes, events: tree.events, state: readLog(xc.repo, xc.effort, 'state:' + xc.execution).entries,
  })
}

/**
 * What a planner-written spec says about itself: where it is, its hash, how many decisions it
 * states and every problem `checkFolder` finds in its place in the effort. A folder its parent does
 * not give to the planner (`users`) is a problem too.
 */
function specFacts(xc, folder) {
  const checked = checkFolder(xc.repo, xc.effort, folder)
  const users = checked.exists && checked.authoredBy !== 'planner'
  return {
    spec_path: posix(specPath(xc.repo, xc.effort, folder)), exists: checked.exists, hash: checked.hash,
    decisions_n: checked.spec ? checked.spec.decisions.length : 0, users,
    problems: [...checked.problems, ...(users ? [{ file: checked.file, line: 1, problem: 'the parent spec gives ' + folder + ' to the user, not to the planner' }] : [])],
  }
}

/** Pure. What makes two problems the same problem: its file and its text, wherever its line moved. */
const problemKey = (p) => p.file + ' ' + p.problem

/**
 * Pure. The problems of the preview that the planner's spec causes: those that vanish when its spec
 * is reverted. A filter by cause, never by file: a refusal that stands without the planner's edit is
 * no revision of its to make.
 */
export function plannerCaused(preview, reverted) {
  const standing = new Set(list(reverted).map(problemKey))
  return list(preview).filter((p) => !standing.has(problemKey(p)))
}

/**
 * What compile would refuse in a planner's spec that checks clean, prepared as it stands, and that its
 * spec causes (`plannerCaused`, over one more compile with the spec reverted): the tree's guards (a
 * contract dropped, a decision stated) bind a planner's spec as they bind its preparation, so the
 * planner meets them while it can still revise, not after the round is spent. Both compiles are
 * dry: the reverted one previews no folder, so the edited spec is kept at the text it was compiled
 * from, and a check writes nothing. Each compile reads every spec of the folder, so a program runs
 * this on the offload worker.
 */
export function compileProblems(repo, effort, folder) {
  const preview = compileEffort(repo, effort, { folder, preview: folder, previewAs: 'prepared' })
  if (preview.ok) return []
  return plannerCaused(preview.problems, compileEffort(repo, effort, { folder, preview: null }).problems)
}

// ------------------------------------------------------------------ questions

/** What the planner's questions are sorted against: its spec's entries as written. */
function entriesAt(xc, folder) {
  try {
    return parseSpec(readFileSync(specPath(xc.repo, xc.effort, folder), 'utf8')).entries
  } catch {
    return []
  }
}

/**
 * Pure. What a planner's `needs_decision` with questions decides (`sortQuestions`): the details the
 * run chooses are one veto item and a `chosen` message for its next round; every other question
 * parks the folder in the asker's shape. Null when the return holds no question, so the stored
 * words alone park it, as before.
 */
function askedOutcome(node, ret, entries, round, dispatch) {
  if (ret.status !== 'needs_decision' || list(ret.questions).length === 0) return null
  const sorted = sortQuestions(ret.questions, entries)
  const records = []
  if (sorted.chosen.length) {
    const said = sorted.chosen.map((c) => '"' + c.question + '" → ' + c.choice + ' (' + c.rests_on + ')').join('; ')
    records.push(item(node, 'veto', 'Chosen by the run, listed once for veto: ' + said, 'run', [], { chosen: sorted.chosen }),
      message(node, plannerThread(node), 'chosen', { chosen: sorted.chosen }, round + 1))
  }
  if (sorted.asked.length === 0) return { next: 'chosen', records }
  return { next: 'stopped', records: [...records, parked(node, 'needs_decision', sorted.asked.map(questionText).join('\n\n'), dispatch)] }
}

/**
 * Read the planner's return on the user's answer to its question (`park`, the stop it answers): kept
 * as an `answer_read` ledger line in the asker's words, and its questions sorted like any other.
 * Settled and opening no question of the user's, the plan goes on; not settled, settling another
 * point, or opening a question of theirs, the folder parks again before a review round is bought.
 */
export function specAnswerRead(xc, { folder, dispatch, park }) {
  const ret = readJson(returnPath(xc.dir, dispatch))
  if (!ret) return { status: 'held', stops: recordAll(xc, heldOn(xc, folder, 'the planner returned nothing on the answer')).stops }
  const questions = list(ret.questions)
  const kept = append(xc.repo, xc.effort, 'ledger', {
    kind: 'answer_read', folder, park: park.seq, state: ret.state, reading: String(ret.reading || ''), open: String(ret.open || ''), opens: questions.length, by: 'planner',
  })
  if (!kept.ok) return refusal({ kind: 'ledger', message: String(kept.error) })
  const asked = askedOutcome(folder, { status: 'needs_decision', questions }, entriesAt(xc, folder), roundOf(xc, dispatch), dispatch)
  const records = asked ? asked.records.filter((r) => r.kind !== 'parked') : []
  const lead = ret.state === 'not_settled' ? 'Your answer left this open: ' + String(ret.open || ret.reading)
    : ret.state === 'different_point' ? 'Your answer settled another point (' + String(ret.reading) + '). The question stays open:\n\n' + park.question : ''
  const text = [lead, ...(asked ? asked.records.filter((r) => r.kind === 'parked').map((r) => r.fields.question) : [])].filter(Boolean).join('\n\n')
  if (text) records.push(parked(folder, 'needs_decision', text, dispatch))
  const { stops } = recordAll(xc, records)
  return { status: stops.length ? 'stopped' : 'settled', stops }
}

// ------------------------------------------------------------------ check

/**
 * Pure. What the planner's return decides about the spec it was sent to write: nothing when it
 * wrote it, or settled a review by editing it; a park for a need only the user can meet; a wait
 * on the entries of `after` (the folder's own and its ancestors') it names, its plan resting on what
 * they make; an escalation otherwise, a `waits` naming none of them included. The words are in the dispatch's stored return, which the stop names.
 */
function planOutcome(node, ret, dispatch, entries, round, after) {
  if (!ret) return { next: 'held' }
  if (ret.status === 'written' || ret.status === 'settled') return null
  const on = ret.status === 'waits' ? [...new Set(list(ret.after))].filter((id) => after.includes(id)) : []
  if (on.length) return { next: 'waiting', records: [{ kind: 'waits', fields: { node, on, said: dispatch } }] }
  const asked = askedOutcome(node, ret, entries, round, dispatch)
  if (asked) return asked
  if (['needs_decision', 'contract_changed', 'premise_mismatch'].includes(ret.status)) return { next: 'stopped', records: [parked(node, ret.status, '', dispatch)] }
  return { next: 'stopped', records: [escalated(node, 'plan_' + ret.status, '', dispatch)] }
}

/** Pure. Two lists of problems are the same problems when they name the same files and texts, wherever the lines moved. */
const problemSet = (problems) => [...new Set(list(problems).map((p) => p.file + ' ' + p.problem))].sort().join('\n')

/**
 * Pure. What a spec check decides: a Decisions row parks the folder (only the user states
 * decisions); a folder the planner does not own, or the problems the planner was already sent,
 * escalate; other problems go to the planner's next round as a `problems` message, whoever edited
 * the text last: the planner owns its folder's spec.
 */
function specStops(node, facts, told, round) {
  if (facts.decisions_n > 0) {
    return [parked(node, 'needs_decision', facts.spec_path + ' states ' + facts.decisions_n + ' decision(s): only the user states decisions')]
  }
  if (facts.problems.length === 0) return []
  const again = told.some((m) => problemSet(m.payload && m.payload.problems) === problemSet(facts.problems))
  if (facts.users || again) return [escalated(node, 'spec_refused', problemsText(facts.problems))]
  return [message(node, plannerThread(node), 'problems', { problems: facts.problems }, round + 1)]
}

/**
 * Close the planner's dispatch on the folder's spec, then check the spec it wrote. With no
 * `dispatch` the spec is an edit since the planner's last check: there is no return to close, `users`
 * checks it without the compile preview, and its problems go to the planner's round after `round`. A planner that waits on `after`
 * entries its plan rests on leaves a `waits` record and the status `waiting`, and nothing is checked.
 */
export async function specCheck(xc, { folder, dispatch, users = false, round: at = 0 }) {
  const out = dispatch ? planOutcome(folder, readJson(returnPath(xc.dir, dispatch)), dispatch, entriesAt(xc, folder), roundOf(xc, dispatch), waitable(xc, folder)) : null
  if (out) {
    const records = out.next === 'held' ? heldOn(xc, folder, 'the planner returned nothing') : out.records
    return { status: out.next, stops: recordAll(xc, records).stops }
  }
  const checked = specFacts(xc, folder)
  const facts = checked.problems.length || !checked.exists || checked.users || users ? checked
    : { ...checked, problems: await offload('boundaries/spec.mjs', 'compileProblems', [xc.repo, xc.effort, folder], { label: 'the compile preview of ' + folder }) }
  const round = dispatch ? roundOf(xc, dispatch) : at
  const records = specStops(folder, facts, toldUpTo(xc, folder, 'problems', round), round)
  const { stops } = recordAll(xc, records)
  return {
    status: stops.length ? 'stopped' : records.length ? 'problems' : 'checked',
    spec_path: facts.spec_path, exists: facts.exists, hash: facts.hash, decisions_n: facts.decisions_n, problems_n: facts.problems.length, stops,
  }
}

// ------------------------------------------------------------------ reviewed

/** The findings a probe round wrote to its file, in full; [] when there is none to read. */
function findingsIn(path) {
  const read = path ? readJson(path) : null
  return Array.isArray(read) ? read : list(read && read.findings)
}

/** What makes two review findings the same finding across rounds: its axis, its section, its claim. */
const findingKey = (f) => [f.axis, f.section, String(f.claim || '').toLowerCase().replace(/\s+/g, ' ').trim()].join('|')

/** A finding's settlement id: its evidence item, or the reviewed hash and its id when the round could not anchor it. */
const settlementId = (hash) => (f) => f.item || hash + '#' + f.id

/** The spec hash a probe round read, from its snapshot; '' when it kept none. */
const hashOf = (result) => (/^snapshot:([0-9a-f]{8})$/.exec(String((result && result.snapshot) || '')) || [])[1] || ''

/**
 * Pure. What a recorded round stops: a partial round escalates naming what it left; a finding
 * still to settle that is back unchanged after the round before it was incorporated escalates as
 * not converging. `fresh` are the ids of the findings still to settle: those no disposition has
 * settled, and those whose latest disposition is `incorporated` (`back`): the round still finds
 * them, so that incorporation answered nothing and they go to the planner again. One back after the
 * planner incorporated it twice escalates as not converging. Only what a prober returned this round
 * counts as found again: a carried finding is code's re-assertion, and no judge re-ruled it.
 */
function reviewedOutcome(node, line, { findings, previous, previousHash, dispositions }) {
  if (!line.complete) return { fresh: [], back: [], records: [escalated(node, 'review_incomplete', list(line.remaining).join('; '))] }
  const idOf = settlementId(line.hash)
  const last = new Map([...dispositions].sort((a, b) => a.seq - b.seq).map((d) => [d.finding, d.outcome]))
  const incorporatedN = (id) => dispositions.filter((d) => d.finding === id && d.outcome === 'incorporated').length
  const back = findings.filter((f) => !f.carried && last.get(idOf(f)) === 'incorporated')
  const fresh = findings.filter((f) => !last.has(idOf(f)) || last.get(idOf(f)) === 'incorporated')
  const incorporated = new Set(dispositions.filter((d) => d.outcome === 'incorporated').map((d) => d.finding))
  const prevId = settlementId(previousHash)
  const keys = new Set(previous.filter((f) => incorporated.has(prevId(f))).map(findingKey))
  const twice = back.find((f) => incorporatedN(idOf(f)) > 1)
  const again = fresh.find((f) => !f.carried && !back.includes(f) && keys.has(findingKey(f)))
  const records = twice ? [escalated(node, 'review_not_converging', 'finding ' + twice.id + ' (' + idOf(twice) + ') is still found after the planner incorporated it twice')]
    : again ? [escalated(node, 'review_not_converging', 'finding ' + again.id + ' came back unchanged after it was incorporated')] : []
  return { fresh: fresh.map((f) => f.id), back: back.map((f) => f.id), records }
}

/**
 * Pure. Whether a round closes the review short (the user's rule R8): every finding of the round
 * before it is settled, and this narrowed round returns no incorporated finding back, which stays
 * the converge check's, and either no ambiguity still to settle, or, after a round of ambiguities
 * alone, no gap. Its own findings are still settled; the text that settlement leaves opens the gate
 * unreviewed.
 */
function closesShort({ findings, previous, previousHash, hash, dispositions }) {
  const incorporated = new Set(dispositions.filter((d) => d.outcome === 'incorporated').map((d) => d.finding))
  const settled = new Set(dispositions.map((d) => d.finding))
  const prevId = settlementId(previousHash)
  const idOf = settlementId(hash)
  if (previous.length === 0 || !previous.every((f) => settled.has(prevId(f))) || findings.some((f) => incorporated.has(idOf(f)))) return false
  const open = (severity) => findings.some((f) => f.severity === severity && !settled.has(idOf(f)))
  return !open('ambiguity') || (previous.every((f) => f.severity === 'ambiguity') && !open('gap'))
}

/**
 * Pure. What a probe round refused for size decides: the planner's spec (the artefact) goes back to
 * its planner as a `problems` message for round `round + 1`, the refusal naming its bytes and bound,
 * whoever edited it last, and the same refusal sent before escalates `spec_refused`, as a spec
 * check's does; a guidance file escalates `brief_too_large`, since only the user can shrink it.
 */
function oversizedStops(node, refused, { told, round }) {
  if (refused.part !== 'artefact') return [escalated(node, 'brief_too_large', refused.prober + ': ' + refused.message)]
  const problems = [{ file: refused.file, line: 0, problem: 'a reviewer could not be briefed with it: ' + refused.message }]
  if (told.some((m) => problemSet(m.payload && m.payload.problems) === problemSet(problems))) return [escalated(node, 'spec_refused', problemsText(problems))]
  return [message(node, plannerThread(node), 'problems', { problems }, round + 1)]
}

/**
 * Record one probe round of the folder's spec from the nested probe's result. A round a prober's
 * brief past what its model can read left unsent, for a part code does not own, records nothing: the planner's
 * spec goes back to it (`problems`, at `round + 1`, `round` the planner round the probe followed),
 * anything else escalates (`oversizedStops`); one a prober's fault cut short records nothing and
 * holds the folder; a result `reviewedFromResult` refuses is returned as its refusal. Run again over
 * one result, it stops nothing twice; a relaunch reaches a round already recorded through the program's journal, never through this call.
 */
export function specReviewed(xc, { folder, result, previous = null, round = 0 }) {
  const owned = list(result && result.refused).find((r) => r.owner !== 'code')
  if (owned) {
    const records = oversizedStops(folder, owned, { told: toldUpTo(xc, folder, 'problems', round), round })
    const { stops } = recordAll(xc, records)
    return { status: stops.length ? 'stopped' : 'problems', fresh: [], back: [], stops }
  }
  if (list(result && result.coverage && result.coverage.failed_channels).includes('probe')) {
    const why = [
      ...list(result.coverage.unreached).filter((u) => /^prober:\d+(\.\d+)* failed \(/.test(u)).map((u) => u.slice(0, u.indexOf(')') + 1)),
      ...list(result.refused).map((r) => r.prober + ': ' + r.message),
    ]
    return { status: 'held', fresh: [], stops: recordAll(xc, heldOn(xc, folder, 'a prober returned nothing, so the round was not recorded' + (why.length ? ': ' + why.join('; ') : ''))).stops }
  }
  const before = ledgerOf(xc, folder)
  const facts = {
    findings: findingsIn(result.findings_file), previous: findingsIn(previous && previous.findings_file), previousHash: hashOf(previous),
    dispositions: before.filter((e) => e.kind === 'disposition'),
  }
  const short = closesShort({ ...facts, hash: hashOf(result) }) ? before.filter((e) => e.kind === 'reviewed').length + 1 : 0
  const recorded = reviewedFromResult(xc.repo, xc.effort, folder, result, { closedShort: short })
  if (!recorded.ok) return { ...refusal(recorded.error), fresh: [], back: [] }
  const ledger = ledgerOf(xc, folder)
  const out = reviewedOutcome(folder, ledger.find((e) => e.seq === recorded.seq), { ...facts, dispositions: ledger.filter((e) => e.kind === 'disposition') })
  const cut = result.repo_ground && result.repo_ground.status === 'looked_up' ? [skip(folder, 'scout_cut', list(result.repo_ground.paths))] : []
  const { stops } = recordAll(xc, [...out.records, ...cut])
  return { status: stops.length ? 'stopped' : 'recorded', fresh: out.fresh, back: out.back, stops }
}

// ------------------------------------------------------------------ sift

/**
 * The ids of the findings a recorded probe round returned new: found by a prober this round, with
 * no disposition on the folder's ledger. These are what a judge sifts before the planner sees them;
 * a round that kept no snapshot has none.
 */
export function siftable(xc, { folder, result }) {
  const hash = hashOf(result)
  if (!hash) return []
  const disposed = new Set(ledgerOf(xc, folder).filter((e) => e.kind === 'disposition').map((e) => e.finding))
  const idOf = settlementId(hash)
  return findingsIn(result.findings_file).filter((f) => !f.carried && !disposed.has(idOf(f))).map((f) => f.id)
}

/**
 * Pure. The findings a judge's sift drops: one ruled `builders`, and one ruled `duplicate` of
 * another finding of the round that stands. A finding the judge left out, or ruled any other way,
 * stands.
 */
function siftDrops(ret, findings) {
  const ruled = new Map(list(ret.rulings).filter((r) => r && r.finding).map((r) => [r.finding, r]))
  const ids = new Set(findings.map((f) => f.id))
  const stands = (id) => ids.has(id) && (!ruled.has(id) || ruled.get(id).ruling === 'stands')
  return findings.filter((f) => {
    const r = ruled.get(f.id)
    return Boolean(r) && (r.ruling === 'builders' || (r.ruling === 'duplicate' && r.of !== f.id && stands(r.of)))
  })
}

/**
 * Close the judge's sift of a round's new `findings` (their ids) and record each one it drops as
 * `discarded`, `by: judge`, once, under its settlement id. What it leaves goes to the planner.
 */
export function specSift(xc, { folder, dispatch, result, findings = [] }) {
  const ret = readJson(returnPath(xc.dir, dispatch))
  if (!ret) return { status: 'held', stops: recordAll(xc, heldOn(xc, folder, 'the judge returned nothing for the findings it was to sift')).stops }
  const idOf = settlementId(hashOf(result))
  const asked = findingsIn(result.findings_file).filter((f) => list(findings).includes(f.id))
  const disposed = new Set(ledgerOf(xc, folder).filter((e) => e.kind === 'disposition').map((e) => e.finding))
  const drops = siftDrops(ret, asked)
  for (const f of drops.filter((x) => !disposed.has(idOf(x)))) {
    const w = recordDisposition(xc.repo, xc.effort, folder, { finding: idOf(f), outcome: 'discarded', by: 'judge' })
    if (!w.ok) return refusal({ kind: 'ledger', message: String(w.error) })
  }
  return { status: 'sifted', discarded: drops.map((f) => f.id), stops: [] }
}

// ------------------------------------------------------------------ settle

/**
 * Pure. The planner's settlement of the findings it was asked about, each an ambiguity or a gap.
 * Every one needs a disposition, and none may be discarded or left `open` — open waits on the user's
 * answer, so it goes with `needs_decision`, which parks and records nothing; a settlement that breaks
 * either is refused once, and a finding refused before (`refused`, settlement ids) that is wrong
 * again escalates.
 */
function settleOutcome(node, ret, { findings, hash, refused, dispatch, entries, round }) {
  const asked = askedOutcome(node, ret, entries, round, dispatch)
  if (asked) return asked
  if (ret.status === 'needs_decision') return { next: 'stopped', records: [parked(node, 'needs_decision', '', dispatch)] }
  if (ret.status === 'blocked') return { next: 'stopped', records: [escalated(node, 'blocked', '', dispatch)] }
  const idOf = settlementId(hash)
  const outcome = new Map(list(ret.dispositions).filter((d) => d && d.finding).map((d) => [d.finding, d.outcome]))
  const wrong = findings.filter((f) => outcome.get(f.id) !== 'incorporated')
  if (wrong.length === 0) return { next: 'settled', dispositions: findings.map((f) => ({ finding: idOf(f), outcome: outcome.get(f.id) })) }
  const again = wrong.find((f) => refused.has(idOf(f)))
  if (again) {
    return { next: 'stopped', records: [escalated(node, 'review_not_converging', 'the planner left ' + again.id + ' (' + again.severity + ') unincorporated after it was refused')] }
  }
  return {
    next: 'refused',
    refusals: wrong.map((f) => ({
      id: f.id, finding: idOf(f), problem: !outcome.has(f.id) ? 'it has no disposition'
        : outcome.get(f.id) === 'open' ? 'left open, which waits on the user: return needs_decision with the question it waits on'
          : 'discarded, but an ambiguity or a gap can only be incorporated',
    })),
  }
}

/**
 * Close the planner's settle dispatch over `findings` (the round's finding handles it was asked
 * about) and record each disposition once, `by: planner`, under its settlement id at the hash the
 * folder's latest `reviewed` line read.
 */
export function specSettle(xc, { folder, dispatch, findings = [] }) {
  const ret = readJson(returnPath(xc.dir, dispatch))
  if (!ret) return { status: 'held', stops: recordAll(xc, heldOn(xc, folder, 'the planner returned nothing for its findings')).stops }
  const ledger = ledgerOf(xc, folder)
  const round = roundOf(xc, dispatch)
  const refused = new Set(toldUpTo(xc, folder, 'refusals', round).flatMap((m) => list(m.payload && m.payload.refusals).map((x) => x.finding)))
  const reviewed = latest(ledger, (e) => e.kind === 'reviewed')
  const out = settleOutcome(folder, ret, { findings: list(findings), hash: reviewed ? reviewed.hash : '', refused, dispatch, entries: entriesAt(xc, folder), round })
  if (out.next === 'refused') {
    recordAll(xc, [message(folder, plannerThread(folder), 'refusals', { of: 'dispositions', refusals: out.refusals }, round + 1)])
    return { status: 'refused', refused: out.refusals.map((x) => x.id), stops: [] }
  }
  if (out.next === 'stopped') return { status: 'stopped', stops: recordAll(xc, out.records).stops }
  if (out.next === 'chosen') return { status: 'chosen', stops: recordAll(xc, out.records).stops }
  // Once per round: a finding the round found again after its incorporation is incorporated anew.
  const seen = new Set(ledger.filter((e) => e.kind === 'disposition' && (!reviewed || e.seq > reviewed.seq)).map((e) => e.finding + '|' + e.outcome))
  for (const d of out.dispositions) {
    if (seen.has(d.finding + '|' + d.outcome)) continue
    const w = recordDisposition(xc.repo, xc.effort, folder, { ...d, by: 'planner' })
    if (!w.ok) return refusal({ kind: 'ledger', message: String(w.error) })
    seen.add(d.finding + '|' + d.outcome)
  }
  return { status: 'settled', incorporated_n: out.dispositions.filter((d) => d.outcome === 'incorporated').length, stops: [] }
}

// ------------------------------------------------------------------ gate

/**
 * Pure. The round a review closed short of a gap at, when the gate opens on `hash` by it: the
 * folder's latest review is marked `closed_short`, no preparation followed it, every ambiguity it
 * returned has a disposition, and the spec is either the text it read or the text the dispositions
 * after it left (each recorded at `hash`). 0 otherwise.
 */
function shortOpen(lines, hash) {
  const review = latest(lines, (e) => e.kind === 'reviewed')
  if (!review || !review.closed_short || lines.some((e) => e.kind === 'prepared' && e.seq > review.seq)) return 0
  const dispositions = lines.filter((e) => e.kind === 'disposition')
  const disposed = new Set(dispositions.map((d) => d.finding))
  if (!list(review.ambiguities).every((id) => disposed.has(id))) return 0
  const after = dispositions.filter((d) => d.seq > review.seq)
  return review.hash === hash || (after.length > 0 && after.every((d) => d.hash === hash)) ? review.closed_short.round : 0
}

/**
 * The review gate of the spec as it stands (`approvalGate`), else open on a review closed short of a
 * gap (`shortOpen`, its round as `closed_short`); a gate still shut on a round that edited nothing escalates.
 */
export function specGate(xc, { folder, edited = false }) {
  const gate = approvalGate(xc.repo, xc.effort, folder)
  const short = gate.ratifiable ? 0 : shortOpen(ledgerOf(xc, folder), approvalState(xc.repo, xc.effort, folder).hash)
  const ratifiable = gate.ratifiable || short > 0
  const open = short ? [] : gate.open
  const records = ratifiable || edited ? [] : [escalated(folder, 'review_not_converging', 'the gate stays shut on a spec this round did not edit: open ' +
    (open.join(', ') || 'none') + (gate.coverage_complete ? '' : '; coverage incomplete'))]
  const { stops } = recordAll(xc, records)
  return {
    ratifiable, status: ratifiable ? 'open' : stops.length ? 'stopped' : 'shut', open, coverage_complete: gate.coverage_complete || short > 0,
    reviewed: gate.reviewed || short > 0, closed_short: short, stops,
  }
}

// ------------------------------------------------------------------ prepare

/**
 * Pure. What a preparation records once compile ran: a compile that refused, a folder compiled with
 * nothing beneath it, and the leaf a replan was asked of left at the revision it was asked at, each
 * a stop. A leaf whose request a spec other than the one it was asked from (`replanning.from`, when
 * the request allows it) answers is not revised by it, so the answer releases it (`replanned {reason:
 * spec_answered}`): it is measured again against the folder as replanned, never routed again.
 */
function prepareOutcome(node, { compile, row, replanning, nodes, hash }) {
  if (!compile.ok) return [escalated(node, 'compile_refused', problemsText(compile.problems))]
  if (row && row.kind !== 'leaf' && row.children_n === 0) return [escalated(node, 'planner_wrote_nothing', 'compiled ' + node + ' with no plan entry beneath it')]
  const leaf = replanning ? nodes.get(replanning.node) : null
  if (!leaf || leaf.kind !== 'leaf' || (leaf.seq || 0) !== replanning.rev) return []
  if (replanning.from === undefined) return [escalated(replanning.node, 'replan_not_converging', 'the planner answered the replan without changing the leaf')]
  if (replanning.from === hash) return [escalated(replanning.node, 'replan_not_converging', 'the planner answered the request without changing the spec or the leaf')]
  return [{ kind: 'replanned', fields: releaseRecord({ node: replanning.node, reason: 'spec_answered', by: 'planner' }) }]
}

/**
 * The gate passed: record the preparation against the review it passed (once per hash and
 * review), then compile the folder. A `spec_changed` park the compile raised on this very folder
 * met the planner's own re-derivation: the preparation answers it, so it is released at once.
 * `replanning` `{node, rev, from?, ladder?}`, when the planner answered a request of a leaf, is that
 * leaf, the revision it was asked at and the spec hash the answer started from (`replanOf`). With
 * `ladder`, an answer that left the leaf as it was asked is no stop here: the folder is prepared and
 * the result says `line_end`, for the caller to climb the request's ladder (rung 4, else not met).
 */
export function specPrepare(xc, { folder, review, replanning = null, answering = 0 }) {
  const facts = specFacts(xc, folder)
  if (!facts.exists || facts.decisions_n > 0 || facts.problems.length > 0) {
    const why = [problemsText(facts.problems), facts.decisions_n ? facts.spec_path + ' states ' + facts.decisions_n + ' decision(s)' : '']
    return { status: 'stopped', stops: recordAll(xc, [escalated(folder, 'prepare_refused', why.filter(Boolean).join('; '))]).stops }
  }
  const standing = latest(ledgerOf(xc, folder), (e) => e.kind === 'prepared')
  const prepared = standing && standing.hash === facts.hash && standing.review === String(review || '').trim()
    ? standing : recordPreparation(xc.repo, xc.effort, folder, { review })
  if (prepared.ok === false) return refusal(prepared.error)
  const compile = compileEffort(xc.repo, xc.effort, { folder })
  const tree = readTree(xc.repo, xc.effort)
  const now = tree.status.get(folder) || {}
  if (now.status === 'parked' && now.last && now.last.return === 'spec_changed' && now.last.seq > prepared.seq) {
    xc.log.append('replanned', releaseRecord({ node: folder, reason: 'spec_rederived', by: 'planner' }))
  } else if (answering && now.status === 'parked' && now.last && now.last.seq === answering) {
    xc.log.append('replanned', releaseRecord({ node: folder, reason: 'spec_edited', by: 'planner' }))
  }
  const n = tree.nodes.get(folder)
  const row = n ? { kind: n.kind, rev: n.seq || 0, children_n: childrenOf(tree.nodes, folder).length } : null
  const outcome = prepareOutcome(folder, { compile, row, replanning, nodes: tree.nodes, hash: prepared.hash })
  const equal = outcome.some((r) => r.kind === 'escalated' && r.fields.reason === 'replan_not_converging')
  const { stops } = recordAll(xc, equal && replanning.ladder ? [] : outcome)
  return {
    status: equal && replanning.ladder ? 'line_end' : stops.length ? 'stopped' : 'prepared', hash: prepared.hash, compile: { ok: compile.ok, written_n: list(compile.written).length }, row, stops,
  }
}
