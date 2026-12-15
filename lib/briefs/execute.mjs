// lib/briefs/execute.mjs — the prompts the execute program builds: a leaf's reviewer, a folder's
// integration reviewer, the read of marked work, the ruler on a leaf's loop, the planner and the investigator.
//
// Design: docs/DESIGN.md#briefs-and-returns.

import { COMMAND_NAMES } from '../gotchas.mjs'
import { namedAs } from '../reactions.mjs'
import { specBounds } from '../atomicity.mjs'
import { PART_BYTES } from '../roles.mjs'
import { isYardstick, subtreeOf } from '../tree.mjs'
import { LADDER, LINE_NUMBER_BYTES, artefactPart } from './probe.mjs'
import { bounded, boundedDiff, fenced, specDigests } from './size.mjs'

const list = (v) => (Array.isArray(v) ? v : [])
const bullets = (items) => (items.length ? items.map((i) => '- ' + i).join('\n') : '(none)')
const bytes = (text) => Buffer.byteLength(text, 'utf8')

/** Pure. The prompt's lines, closed by the repository's guidance when there is any. */
const closing = (lines, guidance) => [...lines, ...(guidance ? [guidance.trim(), ''] : [])].join('\n')

/** Pure. The commands that read a span. */
const spanLines = ({ base, head }) => ['    git log --reverse -p ' + base + '..' + head, '    git diff ' + base + ' ' + head]

/** What code-owned text handed to a reviewer or planner may hold: a producer's account, a survey's context. */
const ACCOUNT_BYTES = Math.floor(PART_BYTES / 4)
const GROUND_BYTES = Math.floor(PART_BYTES / 2)

/** Pure. A text held to `budget` bytes by its leading paragraphs, what it left out declared. */
const boundedText = (text, budget) => bounded(String(text).split('\n\n'), budget,
  (left) => '(left out to fit this brief: its last ' + left.length + ' paragraphs)', '\n\n')

/** What an integration reviewer is told of a drift's `failure_scenario`, which only a drift naming one sends to a fix, and of a spec's defaults. */
const DRIFT_SCENARIO = 'On under, over or deviates, `failure_scenario` names the concrete input, state or consumer that goes ' +
  'wrong because of it; a drift that names none goes to the user at landing and sends no fix round, so never invent one. ' +
  'Every other ruling carries an empty one. A value the spec writes as `default <value>` is no claim: another value is ' +
  'equivalent unless a criterion or a decision fixes it.'

/** Pure. The section that names the existing tests a change rewrote outside what its leaf expects: each a `file:` unit to rule closely. */
const rewrittenLines = (files) => (files.length
  ? ['## Existing tests rewritten', '',
    'The change rewrote these existing test files, outside what its plan expected it to change. Rule each `file:` unit on whether ' +
      'the rewrite keeps what the test pinned: a weakened or removed assertion that let the change pass is critical.', '',
    bullets(files.map((f) => 'file:' + f)), '']
  : [])

/**
 * Pure. A leaf's reviewer's prompt: the span to read, the producer's return with its concerns
 * first, the units to rule and those whose rulings stand (docs/DESIGN.md#review-delta), the prior
 * round's open blockers, and the leaf's brief as its producer has it, which names the worktree.
 *
 * @param {{leaf: object, brief: string, span: {base: string, head: string},
 *   producer: {status: string, concerns: string[], text: string}, units: string[], standing?: string[],
 *   prior: {id, severity, claim, evidence, failure_scenario, remedy}[], rewritten?: string[]}} at `leaf` is the tree's node;
 *   `brief` is the producer thread's `leafBrief` text; `units` and `standing` are the names of the units a review's delta
 *   rules and those whose rulings stand; `rewritten` the measurement's `tests_rewritten` among the files to rule
 * @returns {string}
 */
export function reviewerBrief({ leaf, brief, span, producer, units = [], standing = [], prior = [], rewritten = [] }) {
  const concerns = producer.concerns || []
  const lines = [
    '# Review leaf ' + leaf.id + ' — ' + leaf.title, '',
    'You are fresh: nothing from an earlier round reaches you but what this brief holds.',
    ...(isYardstick(leaf)
      ? ['This leaf\'s output is a YARDSTICK (' + (leaf.provides.length ? 'it provides a contract' : 'role ' + leaf.role) +
        '): its majors with a failure scenario block like criticals.']
      : []),
    ...(leaf.role === 'red' ? ['Its tests are what the green is coded against: a test a correct green would fail is critical.'] : []),
    ...(leaf.role === 'green' ? ['The tests were written by another agent before this code; its producer may not change them.'] : []),
    '',
    '## The span', '',
    'Review the commits from ' + span.base + ' to ' + span.head + ' in the worktree the brief names; a critical you see ' +
      'outside the span is still reported. Read them with:', '',
    ...spanLines(span), '',
    '## The producer\'s return', '',
    'Status: ' + producer.status, '',
    ...(concerns.length ? ['Concerns, which you attack first:', bullets(concerns)] : ['Concerns: (none)']), '',
    'Its account:', '',
    boundedText(String(producer.text || '').trim() || '(none)', ACCOUNT_BYTES), '',
    '## The units you rule', '',
    'Rule every unit below in `units`, under exactly its name. `criterion:<n>` is the brief\'s acceptance criterion n, ' +
      'counted from 1; `file:<path>` is the change to that file; `approved-case:<file>#<id>` is a case of the red\'s ' +
      'approved tests that fails at this head: rule whether the case is wrong.', '',
    bullets(units), '',
    ...(standing.length ? ['## Rulings that stand', '',
      'An earlier reviewer ruled these units, and nothing they stand on has moved since: their rulings stand, so do not rule them again.', '',
      bullets(standing), ''] : []),
    ...rewrittenLines(rewritten),
  ]
  if (prior.length) {
    lines.push('## Prior blockers', '',
      'Rule each in `fix_rulings` as fixed, not_fixed or regressed, with evidence; one not fixed is a finding this round too, under its id:', '',
      ...prior.map((f) => '- [' + f.id + '] (' + f.severity + ') ' + f.claim +
        (f.evidence ? '\n  evidence: ' + f.evidence : '') +
        (f.failure_scenario ? '\n  goes wrong when: ' + f.failure_scenario : '') +
        (f.remedy ? '\n  remedy: ' + f.remedy : '')), '')
  }
  lines.push('## Return', '', 'The reviewer schema. Claim rulings belong to integration reviews: `claims` is [].', '',
    '# The leaf\'s brief, as its producer has it', '', String(brief).trim(), '')
  return lines.join('\n')
}

/** Pure. The leaves no test discriminates (`undiscriminated` in `lib/verdict.mjs`), for an integration reviewer to judge their checks. */
function undiscriminatedLines(leaves) {
  if (!leaves.length) return []
  return ['## Leaves with no discriminating test', '',
    'Every changed test file of these leaves was ruled a regression net over behaviour that held at base, so no test ' +
      'of theirs fails without their change: only their criterion checks pin it. Judge whether those checks and the merged code do.', '',
    ...leaves.flatMap((l) => ['- leaf ' + l.id + ':', ...l.nets.map((x) => '  - ' + x.file + ' — ' + x.why)]), '']
}

/** Pure. The majors the folder's leaves were approved with (`majors` of `reviewExit`), for an integration reviewer to rule on the merged code. */
function majorsLines(majors) {
  if (!majors.length) return []
  return ['## Majors its leaves were approved with', '',
    'The review of a leaf found each of these real and let the leaf merge: a major blocks only a leaf later work is measured against. ' +
      'Nobody was asked to fix them. Judge each against the merged code: report it as your own finding, at the severity it has for this folder, where it still holds.', '',
    ...majors.map((m) => '- leaf ' + m.leaf + ', ' + m.id + ': ' + m.claim + (m.failure_scenario ? ' — ' + m.failure_scenario : '')), '']
}

/**
 * Pure. A folder's integration reviewer's prompt over a review's delta (docs/DESIGN.md#review-delta):
 * the merged span, and since the review before (`last`, null for a first) what merged and the
 * spec's edit; the caveat when planned children did not land, the work agentics did not produce;
 * the last review's claims numbered `claim:<n>` and the blockers it left open; the user's answers;
 * the units to rule (`delta.rule`) and those whose rulings stand (`delta.stand`); and the folder's
 * spec as the yardstick.
 *
 * @param {{folder: {id: string, title?: string, worktree?: string}, spec: string,
 *   delta: {rule: {unit: string, was: object|null}[], stand: {unit: string}[]}, span: {base: string, head: string},
 *   last?: {head_sha: string, claims: {claim: string, ruling: string}[], open?: {id: string, claim: string, failure_scenario?: string}[]}|null,
 *   diff?: string, answers?: {question: string, answer: string}[], caveat?: string, guidance?: string,
 *   outside?: {leaves: {id: string, commits: string[]}[], commits: string[]},
 *   undiscriminated?: {id: string, nets: {file: string, why: string}[]}[], rewritten?: string[], measured?: object[],
 *   children?: {id: string, path: string, text: string}[], later?: {id: string, title: string, context?: string,
 *   decisions: {id: string, text: string}[]}[]}} at `spec` is the spec's text and `diff` its edit since `spec` was
 *   last ruled ('' for none or none kept), `outside` the work a person did and the user adopted, `undiscriminated`
 *   its leaves no test discriminates (`undiscriminated`), `rewritten` the existing tests its children rewrote outside
 *   what they expected, `children` its sub-efforts' core sections and absolute paths, held to what `room` (the bytes its reader
 *   may be briefed with) leaves beside the rest (`childDigests`), `later` the entries that run after it (`beyondLines`), `evidence` the absolute path that holds the Evidence left out of `spec`, and `goal` the root's
 *   success sentences in the claim form (`goalOf`), each ruled as a claim its id leads
 * @returns {string}
 */
/** A request's head as a planner reads it: who asked, its kind, what else it names and what its asker tried. */
const requestHead = (request) => {
  const named = list(request.names).filter((n) => n.ref !== request.node).map((n) => n.what + ' `' + n.ref + '`')
  return ['- from: ' + request.node, '- kind: ' + request.kind, ...(named.length ? ['- names: ' + named.join(', ')] : []),
    ...(request.tried ? ['- tried: ' + request.tried] : []), '']
}
/** What a planner is told of a round of folder findings (`findingRequest`): one task per finding's unit, its criterion the check. */
const findingLines = (request) => (request.kind === 'finding' && namedAs(request, 'folder').includes(request.node)
  ? ['These are the findings of the folder review. Answer each with a task whose acceptance criterion is its check: the command as ' +
    'its `check`, or, for a mutation, a tests-only task whose criterion is that its tests fail under the break as given. ' +
    'Findings on the same files go into one task.', '']
  : [])

export function integrationBrief({
  folder, spec, delta, span, last = null, diff = '', answers = [], caveat = '', guidance = '', outside = { leaves: [], commits: [] },
  undiscriminated = [], rewritten = [], majors = [], measured = [], children = [], later = [], evidence = '', goal = [], overlaps = [], recomposed = [], closed = [],
  room = Infinity,
}) {
  const units = delta.rule.map((r) => r.unit)
  const specRule = delta.rule.find((r) => r.unit === 'spec')
  const edited = String(diff).trim() !== ''
  const claims = last ? list(last.claims) : []
  const blockers = last ? list(last.open) : []
  const lines = [
    '# Integration review of folder ' + folder.id + (folder.title ? ' — ' + folder.title : ''), '',
    'Its children have merged' + (folder.worktree ? ' in the worktree ' + folder.worktree : '') + '. Look for defects that exist ' +
      'only with the children together, and for any decision of the spec no child realised.' +
      (last ? ' An earlier review of it stands wherever what it ruled has not moved: rule the units below, and report findings ' +
        'only on what moved.' : ''), '',
    '## The span', '',
    'Review the merged change from ' + span.base + ' to ' + span.head + '. Read it with:', '',
    ...spanLines(span), '',
  ]
  if (last && last.head_sha !== span.head) {
    lines.push('## What merged since the last review', '',
      'The last review judged ' + last.head_sha + '. Review what moved since, as it sits in the merged whole:', '',
      ...spanLines({ base: last.head_sha, head: span.head }), '')
  }
  if (caveat) {
    lines.push('## Caveat', '', caveat.trim(), '',
      'Every finding you report carries this caveat: the change you review is not the whole folder.', '')
  }
  if (outside.leaves.length || outside.commits.length) {
    lines.push('## Work agentics did not produce', '',
      'A person did this part of the folder by hand, and the user adopted it on their word: no agentics review has judged it. ' +
        'Rule it as strictly as the rest; its criteria were measured with the rest of the plan (Measured, below).', '',
      ...outside.leaves.map((l) => '- leaf ' + l.id + ': ' + (l.commits.join(', ') || '(no commits named)')),
      ...(outside.commits.length ? ['- commits that belong to no leaf: ' + outside.commits.join(', ')] : []), '')
  }
  if (overlaps.length) {
    lines.push('## Paths shared, merged without a ruling', '',
      'Each pair below are leaves of different folders whose changes share files; they merged here and nobody ruled whether ' +
        'they hold together. Rule each `overlap:<a>|<b>` unit: a pair that merged clean and passed the checks can still ' +
        'disagree in meaning, which is a finding.', '',
      ...overlaps.map((o) => '- ' + o.unit + ': ' + o.paths.join(', ')), '')
  }
  lines.push(...undiscriminatedLines(undiscriminated))
  lines.push(...majorsLines(majors))
  if (edited) lines.push('## The edit to the spec', '', '~~~~diff', String(diff).trimEnd(), '~~~~', '')
  if (claims.length) lines.push('## The last review\'s claims', '', bullets(claims.map((c, i) => 'claim:' + (i + 1) + ' [' + c.ruling + '] ' + c.claim)), '')
  if (blockers.length) {
    lines.push('## Blockers the last review left open', '',
      'Rule each in `fix_rulings` under its id: fixed, not_fixed or regressed. One not fixed is reported again in `findings` under ' +
        'the same id.', '',
      bullets(blockers.map((b) => b.id + ': ' + b.claim + (b.failure_scenario ? ' — fails: ' + b.failure_scenario : ''))), '')
  }
  if (answers.length) {
    lines.push('## The user\'s word on this folder', '',
      'The user answered these. What they chose is settled: a claim or finding that disputes it is not yours to raise.', '',
      ...answers.flatMap((a) => ['- Asked: ' + a.question, '  Answered: ' + a.answer]), '')
  }
  const specClaims = !specRule ? '' : edited ? 'every claim the changed lines make or alter'
    : claims.length ? 'every claim the spec makes that no claim of the last review states'
      : 'every claim the spec makes — each success criterion of its Intent, each statement of its Design, each criterion of its plan'
  const asks = [
    specRule ? 'for `spec`, ' + specClaims + ', its `unit` empty' : '',
    units.some((u) => u.startsWith('claim:')) ? 'for each `claim:<n>`, that claim restated against the current text with ' +
      '`claim:<n>` in `unit` where what it rests on moved; one nothing under it moved since you rule `clean` in `units` and leave ' +
      'out of `claims`, and it keeps its last ruling; a pass you leave unruled or rule `findings` without restating reads cant_tell' : '',
  ].filter(Boolean)
  lines.push(
    '## The units you rule', '',
    'Rule every unit below in `units`, under exactly its name. `decision:<id>` is that decision of the spec; `file:<path>` the ' +
      'merged change to that file; `overlap:<a>|<b>` whether those two leaves\' changes hold together' + (specRule ? '; `spec` is ' + specClaims : '') +
      (units.some((u) => u.startsWith('claim:')) ? '; `claim:<n>` is that claim of the last review, ruled again against the spec ' +
        'as it now reads and the work at this head' : '') + '.', '',
    bullets(units), '',
    ...(closed.length ? ['## What a finding names', '',
      'Each finding names in `units` the units it rules on, from this list only; one finding may name several. A critical ' +
        'with remedy `code` or `tests` states the check that fails now and passes once fixed: a command in `check`, or a break ' +
        'its tests must catch in `mutation` (`{file, find, replace, expect_failing}`). One no check can state says why in `cannot`.', '',
      bounded(closed.map((u) => '- ' + u), ACCOUNT_BYTES, (left) => '(left out to fit this brief: ' + left.length +
        ' more, each a criterion of a task under this folder, named `criterion:<task>#<n>` by its place in the entry)'), ''] : []),
    ...(delta.stand.length ? ['## Rulings that stand', '',
      'An earlier review ruled these units, and nothing they stand on has moved since: their rulings stand, so do not rule them again.', '',
      bullets(delta.stand.map((s) => s.unit)), ''] : []),
    ...rewrittenLines(rewritten),
    ...measuredLines(measured),
    '## Claims', '',
    'Return in `claims` only the claims you ruled' + (asks.length ? ': ' + asks.join('; ') : ', here none: `claims` is []') + '. Each is `{claim, ruling, evidence, failure_scenario, unit, design_read}`, the ruling one of met, equivalent ' +
      '(the same observable behaviour, only a name, a signature\'s shape or an internal structure differing, and nothing outside the ' +
      'folder relying on it), under, over, deviates, spec_defect or cant_tell. ' + DRIFT_SCENARIO +
      (claims.length ? ' Every other claim keeps its last ruling.' : '') + ' A HUMAN: criterion is the user\'s: leave it out.' +
      (measured.length ? ' A plan criterion with a `check:` is the harness\'s: its check was run at this head (Measured, above), so ' +
        'leave it out of the claims you add, as you leave out a red task\'s, measured at its own head; a `claim:<n>` that is one is decided by its result under Measured: met when it passed, ' +
        'under when it did not.' : ''), '',
    ...(goal.length && specRule ? ['## The success sentences you rule as claims', '',
      'Each sentence below is a success criterion the user put to a judge. Rule each as a claim whose text begins with its id and a ' +
        'colon (`G2: …`): code reads that ruling as the sentence\'s, and a sentence no claim of yours leads with reads not run.', '',
      bullets(goal.map((g) => g.id + ': ' + g.text)), ''] : []),
  )
  const yardstick = ['## The spec, your yardstick', '',
    ...(evidence ? ['Its Evidence is at ' + evidence + ', outside your worktree.', ''] : []),
    String(spec).trim(), '']
  const assemble = (blocks) => closing([...lines, ...beyondLines(blocks, later, recomposed), ...yardstick], guidance)
  const rest = bytes(assemble(children.map((c) => childBlock(c, ''))))
  return assemble(childDigests(children, room - rest))
}

/** Pure. A sub-effort's heading and its fenced core `text` as one block of the brief. */
const childBlock = (c, text) => ['### ' + c.id + ' (' + c.path + ')', '', fenced(String(text).trimEnd(), 'markdown'), ''].join('\n')

/**
 * Pure. Each sub-effort's core (`{id, path, text}`) as the integration reviewer is handed it, all of
 * them within `budget` (`specDigests`). Each was reviewed against its own spec when it merged, so what
 * this brief needs of it is what its parent's entry claims of it.
 */
const childDigests = (children, budget) => specDigests(children, budget, childBlock)

/**
 * Pure. What an integration reviewer needs from outside the folder's own spec: each sub-effort's block
 * (`childDigests`), its core in a fence under the absolute path of its full spec, the yardstick for what this spec's entry for it
 * claims; and the entries that run after this folder, whose claims are not this folder's to have realised.
 */
function beyondLines(blocks, later, recomposed = []) {
  return [
    ...(blocks.length ? ['## The specs of its sub-efforts', '',
      'Each sub-effort below is a plan entry of this folder with its own spec. Judge what this spec claims of it against that spec. ' +
        'Its Intent, Decisions and Plan are here, cut to fit where it says so; all of it is in the full spec, at the absolute path its heading names, ' +
        'outside your worktree: open it with Read. Before you rule a claim that rests on a sub-effort\'s Design, read that part and name it ' +
        'in the claim\'s `design_read` as `<sub-effort id>#<its heading>` (`<sub-effort id>#Design` for all of it). The harness records a ' +
        'citation that does not resolve, or of a spec you did not open, as cant_tell. Any other claim\'s `design_read` is \'\'.', '',
      ...blocks] : []),
    ...(recomposed.length ? ['## Tasks the run rewrote', '',
      'The run rewrote these tasks of the spec\'s Plan in the execution tree, never in the spec, and listed each rewrite for the ' +
        'user\'s veto. A task it dropped is not missing work: rule the criteria of the spec against the tasks as rewritten.', '',
      bullets(recomposed.map((r) => ['added', 'replaced', 'dropped'].filter((k) => list(r.change && r.change[k]).length)
        .map((k) => k + ' ' + r.change[k].map((x) => '`' + x + '`').join(', ')).join('; ') + ', because ' + r.check + ' failed with no owner')), ''] : []),
    ...(later.length ? ['## Entries that run after this folder', '',
      'These entries wait on this folder, so none has run. A claim of this spec that one of them realises (its decision or its ' +
        'plan entry says so) is not this folder\'s to have met: leave it out of `claims`, and say in `notes` which claims you ' +
        'left out and whose they are.', '',
      bullets(later.map((e) => e.id + ' — ' + e.title + (e.decisions.length
        ? '; realises ' + e.decisions.map((d) => d.id + (d.text ? ': ' + d.text : '')).join('; ') : '') +
        (e.context ? '\n  ' + e.context : ''))), ''] : []),
  ]
}

/** Pure. The criterion checks the gate ran at the head under review, as observations a reviewer reads and does not rule. */
function measuredLines(measured) {
  if (!measured.length) return []
  return ['## Measured', '',
    'The harness ran every plan criterion\'s `check:` at this head. Each result is an observation: it decides its criterion, ' +
      'and nothing you read can overturn it.', '',
    bullets(measured.map((c) => '`' + c.command + '`: ' + c.status)), '']
}

/** Pure. The part of a read's brief that shows task `t`'s `change`, as `sectionsOf` cuts it. */
const changeShown = (t, change) => ['## The change shown', '',
  'In full for the files its entry names, its checks name, or a provider of a contract it consumes changed: ' +
    (list(t.shown).join(', ') || '(none)') + '.', '',
  '~~~~diff', change, '~~~~', ''].join('\n')

/**
 * Pure. The change the read's brief carries for each of `tasks`, in order: each diff held to an equal
 * share of one part, less what its part holds beside the diff, so the part as sent fits.
 */
export function readChanges(tasks) {
  const share = Math.floor(PART_BYTES / Math.max(1, tasks.length))
  return tasks.map((t) => boundedDiff(t.diff, Math.max(0, share - bytes(changeShown(t, '')))))
}

/** Pure. One changed file as the read lists it: its path, its lines added and removed, and whether it is new. */
const listedLine = (f) => f.path + ' (+' + f.added + ' -' + f.removed + ')' + (f.created ? ' new' : '')

/** Pure. One task as the read is handed it: why it is in question, its plan entry, what it realises, what changed and the change shown. */
function readBlock(t, change) {
  const e = t.entry
  return [
    '# ' + t.id + ' — ' + e.title, '', ...list(t.notes).map((n) => '- ' + n), '',
    '## Plan entry', '',
    'Intent: ' + (String(e.intent || '').trim() || '(none)'), '',
    'Context: ' + (String(e.context || '').trim() || '(none)'), '',
    'Acceptance criteria:', bullets(list(e.acceptance).map((a) => a.text + (a.check ? ' — check: `' + a.check + '`' : ''))), '',
    'Expected to change:', bullets(list(e.expects)), '',
    'Reads:', bullets(list(e.reads)), '',
    'Consumes:', bullets(list(e.consumes).map((c) => c.name + ': ' + c.paths.join(', '))), '',
    'Decisions it realises:', bullets(list(t.decisions).map((d) => d.id + ': ' + d.text)), '',
    '## Changed since it was planned', '',
    'Every file a landing changed under what it relies on; open any of them with Read.', '',
    bullets(list(t.listed).map(listedLine)), '',
    changeShown(t, change),
  ].join('\n')
}

/**
 * Pure. The read of tasks whose ground moved since they were planned (`ruler_read`): per task, the
 * landings that reached it, its plan entry and the decisions it realises, every changed file under
 * what it relies on with its line counts, and the diff of those it must see. The reader works in the
 * task's tree with Read.
 *
 * @param {{tasks: {id: string, entry: object, notes: string[], decisions: {id: string, text: string}[],
 *   listed: {path: string, added: number|string, removed: number|string, created: boolean}[], shown: string[], diff: string}[],
 *   guidance?: string}} args
 * @returns {string}
 */
export function readBrief({ tasks = [], guidance = '' }) {
  const changes = readChanges(tasks)
  return closing([
    '# Read the ground under planned work', '',
    'Work landed after these tasks were planned. Your working directory holds the tree as it stands now. For each task, ' +
      'read its plan entry against that tree and rule whether what the entry relies on still holds.', '',
    'Return `ruler_read`: one entry in `rulings` per task below, `{node, state, why, what}`:', '',
    '- `stands` — everything the entry assumes, every member and contract it uses, and every criterion it must meet still holds.',
    '- `gone` — something it relies on no longer holds: `what` names the member, file or text that is gone or changed.',
    '- `cannot_tell` — the change and the tree do not decide it: `what` names what its producer should check before anything else.', '',
    '`why` is one sentence naming what decides it. Open the files you need with Read: a task whose named files you did not ' +
      'look at is counted as not read, whatever you rule. Looking at a file is opening it; the change below stands in for that ' +
      'only for a new file it shows whole.', '',
    '## The tasks you rule', '',
    bullets(tasks.map((t) => t.id)), '',
    ...tasks.map((t, i) => readBlock(t, changes[i])),
  ], guidance)
}

/**
 * Pure. What one send-back told the producers: a review's findings; a `failures` message's failures,
 * each its check and whole claim with what its guard key (`failuresKey`) names failed; else the state
 * its guard keyed. A key entry is `check:claim:names`, so read raw its claim looks cut off at a colon.
 */
const sentBackLines = (m) => {
  if (m.msg === 'findings') return list(m.payload && m.payload.findings).map((f) => '[' + f.id + '] ' + f.severity + ': ' + f.claim)
  const key = String((m.guard && m.guard.key) || '')
  const failures = list(m.payload && m.payload.failures)
  if (m.msg !== 'failures' || failures.length === 0) return key.split(/\n|\|/).filter(Boolean)
  const entries = key.split('|')
  return failures.map((f) => {
    const prefix = f.check + ':' + f.claim + ':'
    const names = (entries.find((e) => e.startsWith(prefix)) || prefix).slice(prefix.length).split('\n').filter(Boolean)
    return '[' + f.check + '] ' + f.claim + (names.length ? ' — failed: ' + names.join(', ') : '')
  })
}

/**
 * Pure. The ruler's prompt on a review round's new findings: the ladder they were raised on, each
 * finding with its lines, and the spec `text` they were found in, as `file`, line-numbered.
 */
export function siftBrief({ folder, file, text, findings }) {
  return [
    '# Sift the review findings on ' + folder.id + ' — ' + folder.title, '',
    'Rule each finding below and return `ruler_sift`: one ruling per finding id. A finding that stands goes to the ' +
      'spec\'s planner, who must edit the spec for it; every edit is reviewed again. Rule on the ladder the reviewers ' +
      'were held to:', '',
    LADDER, '',
    '- `stands` — a defect of the design at that altitude: what one part or task hands another, a missing part, a wrong ' +
      'approach, machinery nobody asked for, a reinvention, an entry that cannot run as written or does not do what its ' +
      'decision says.',
    '- `builders` — it lies inside one part or task and no other relies on it, or it asks only for finer wording of ' +
      'what the spec already settles: the task\'s builder decides it, and its reviewer reads the result.',
    '- `duplicate` — the same defect as another finding below that you rule `stands`: name that one in `of`.', '',
    'A finding you cannot place is `stands`. `why` is one sentence naming what decides it.', '',
    '## Findings to sift', '',
    ...findings.map((f) => '[' + f.id + '] (' + f.severity + ', ' + f.axis + (f.section ? ', ' + f.section : '') +
      (f.start ? ', lines ' + f.start + '-' + f.end : '') + ') ' + f.claim + (f.evidence ? '\n  evidence: ' + f.evidence : '')), '',
    artefactPart(file, text).text,
  ].join('\n')
}

/**
 * Pure. The ruler's prompt on a leaf's loop: the ruling it gives and the schema it returns, the
 * leaf, and each round sent back oldest first — what sent it back, at which head, and what it was
 * told.
 *
 * @param {{leaf: object, loop: {round: number, messages: {msg: string, payload?: object,
 *   guard?: {kind: string, key: string, at: string}}[]}[]}} at `leaf` is the tree's node; `loop`
 *   is its `producerLoop` since its loop was voided
 * @returns {string}
 */
export function convergenceBrief({ leaf, loop = [] }) {
  return [
    '# Rule whether the loop of leaf ' + leaf.id + ' — ' + leaf.title + ' — converges', '',
    'Give the convergence ruling and return `ruler_convergence`: `ruling` and `why`.',
    'The leaf\'s producers were sent back ' + loop.length + ' times for more work. Each entry below is the round that answers a ' +
      'send-back and what its producer was told: a review\'s open findings, or what a check, a merge or a mutation run left failing.', '',
    ...loop.flatMap((step) => [
      '## Round ' + step.round, '',
      ...step.messages.flatMap((m) => [
        m.msg + (m.guard ? ' (' + m.guard.kind + (m.guard.at ? ', at ' + String(m.guard.at).slice(0, 8) : '') + ')' : '') + ':',
        bullets(sentBackLines(m)), '',
      ]),
    ]),
  ].join('\n')
}

/**
 * Pure. The nodes compiled beneath `folder` with their derived status, the head of an approved or
 * merged one included: what a planner's brief says of the work the folder holds already.
 *
 * @param {{nodes: Map, status: Map}} tree
 * @returns {{id: string, kind: string, status: string, head: string}[]}
 */
export function folderNodes({ nodes, status }, folder) {
  return subtreeOf(nodes, folder).filter((id) => id !== folder).map((id) => {
    const s = status.get(id) || {}
    const at = ['approved', 'merged', 'landed'].includes(s.status) && s.last ? s.last.head_sha || '' : ''
    return { id, kind: nodes.get(id).kind, status: s.status || 'planned', head: typeof at === 'string' ? at : '' }
  })
}

/**
 * Pure. The planner's prompt: the folder and the spec it writes, the decisions to realise, and per
 * mode its charge — `write` a spec, `settle` the review's findings, `answer` a producer's request,
 * `recompose` a task list the user wrote as entries code writes (`tasks`, the folder's live tasks),
 * `draft` a Design part reopened (`section`: its heading, its text, the checks it should turn green) —
 * with the evidence a survey of its ground gathered and the spec as it stands.
 *
 * @param {{folder: {id: string, title?: string, intent?: string, spec_path: string, ground?: boolean, why?: string},
 *   unbuilt?: {id: string, title: string, status: string}[],
 *   mode: 'write' | 'settle' | 'answer' | 'recompose' | 'draft', spec?: string, decisions?: {id: string, text: string}[],
 *   findings?: {id, severity, section, claim, evidence}[], request?: {node: string, status: string, text: string},
 *   guidance?: string, context?: string, nodes?: object[], tasks?: object[], section?: {heading: string, text: string, checks: string[]}}} at
 *   `spec` is the spec's current text, '' for a new one;
 *   `context` is the text of a survey's context file, '' when none ran; `nodes`, `folderNodes`' list
 * @returns {string}
 * @throws on a mode outside the five
 */
export function plannerBrief({ folder, mode, spec = '', decisions = [], findings = [], request = null, guidance = '', context = '', nodes = [], tasks = [], section = null, bounds = specBounds(new Set()), unbuilt = [] }) {
  if (!['write', 'settle', 'answer', 'recompose', 'draft'].includes(mode)) throw new Error('plannerBrief: unknown mode ' + JSON.stringify(mode))
  const lines = [
    '# Plan folder ' + folder.id + (folder.title ? ' — ' + folder.title : ''), '',
    'Intent: ' + (String(folder.intent || '').trim() || '(none)'),
    'The spec you write: ' + folder.spec_path,
    ...(folder.ground ? ['Your working directory holds the code this folder is cut from, its nearest integration head: read the code there.'] : []),
    ...(folder.why ? ['Why it is planned: ' + folder.why] : []),
    ...(['write', 'settle', 'answer'].includes(mode) ? ['Its size: a reviewer reads the spec whole, each line after a ' + LINE_NUMBER_BYTES + '-byte number, ' +
      'with the store files it links, and the folder stays one plan while that is at most ' + bounds.spec + ' bytes' +
      (bounds.design ? ', the spec without its Plan at most ' + bounds.design + ' bytes' : '') +
      '. A spec past that is refused back to you, and no review round is spent on it: split it, giving tasks specs of their own ' +
      '(task promotion) or moving entries into sub-efforts `author: planner`.' +
      (bounds.floor ? ' Each task states `lines`, the lines its change is expected to add and delete. A task past ' + bounds.ceiling +
        ' lines is split along a seam. Work that waits on other work shares its task: a task under ' + bounds.floor + ' lines that waits on ' +
        'one task alone, with nothing else waiting on that one, joins it when both have role `none` and the two stay within ' + bounds.ceiling +
        ' lines. Tasks that do not wait on each other stay apart: they run side by side. A plan that breaks this comes back to you as problems.' : '')] : []), '',
    'The specs of the folders above yours are the `DESIGN.md` files in the directories above it, up to the effort\'s own ' +
      'folder: settled context.', '',
    '## Decisions to realise', '',
    'Realise each; never state or change one. Never write a Decisions row: a decision you need is a `needs_decision` return.', '',
    bullets(decisions.map((d) => d.id + ': ' + d.text)), '',
    '## Your charge', '',
  ]
  if (mode === 'write') {
    lines.push(String(spec).trim() ? 'Rewrite the spec whole, with Write.' : 'Write the spec, new, with Write.',
      'Return `planner_write`: `written` once it is written, or the user-bound or blocking status.', '')
    if (unbuilt.length) {
      lines.push('## After entries not merged yet', '',
        'This folder waits on these entries (its `after`, or an ancestor\'s), and their work has not merged where it is cut, so ' +
          'your working directory does not hold what they make. Plan ahead of them where the plan does not rest on it. Where it ' +
          'does (a file they create, what a script of theirs prints), write nothing and return `waits` with `after`, the ids ' +
          'it rests on: the folder is planned again, in a tree that holds them, once they have merged.', '',
        bullets(unbuilt.map((u) => '`' + u.id + '`' + (u.title ? ' — ' + u.title : '') + ': ' + u.status)), '')
    }
  } else if (mode === 'settle') {
    lines.push('Settle the autonomous review\'s findings below, each an ambiguity or a gap. Incorporate each one: edit the ' +
      'spec\'s Design, Plan or Open questions because of it, and give it the disposition incorporated. Change nothing the ' +
      'findings do not ask for: every edit is reviewed again. A finding whose fix would state or change a decision is not ' +
      'yours: return `needs_decision` with the question.',
    'Return `planner_settle`: `settled` with one disposition per finding id.', '',
    '## Findings to settle', '',
    findings.length
      ? bullets(findings.map((f) => '[' + f.id + '] (' + f.severity + (f.section ? ', ' + f.section : '') + ') ' + f.claim +
        (f.evidence ? '\n  evidence: ' + f.evidence : '')))
      : 'Each review\'s findings reach you as a message after this brief: settle every finding each one names.', '')
  } else if (mode === 'recompose') {
    lines.push('The spec is the user\'s and you edit no file. A task of its plan asked what its entry cannot answer: rewrite ' +
      'the folder\'s task list to answer it, as entries code writes into the execution tree and lists for the user\'s veto. ' +
      '`add`, `replace` or `drop` only the tasks the request names and tasks added for its cause. Every decision and root ' +
      'criterion a task realised stays realised (`decisions`, `goal`); each criterion of a task you rewrite or drop stays word ' +
      'for word in a task that stands; a task with work you drop names its successor (`takes_over`), whose `expects` cover ' +
      'its files; an added task names the check or root criterion it serves. A change to a decision, a criterion\'s meaning, ' +
      'a contract or the Design is the user\'s: return `needs_decision`.',
    'Return `planner_recompose`: `recomposed` with the entries and `proof`, the check that will show the rewrite helped.', '',
    '## The request', '',
    ...requestHead(request),
    String(request.text || '').trim() || '(none)', '', ...findingLines(request),
    '## The tasks of its plan', '',
    bounded(tasks.map((t) => '- `' + t.id + '` — ' + t.title + ' · realises: ' + (t.decisions.join(', ') || '(none)') +
      (list(t.goal).length ? ' · goal: ' + t.goal.join(', ') : '') + ' · expects: ' + (t.expects.join(', ') || '(none)') +
      (t.deps.length ? ' · after: ' + t.deps.join(', ') : '') + ' · rigor: ' + t.rigor +
      t.acceptance.map((a) => '\n  - ' + a.text + (a.check ? ' — check: `' + a.check + '`' : '')).join('')), ACCOUNT_BYTES,
    (left) => '(left out to fit this brief: ' + left.length + ' more tasks)'), '')
  } else if (mode === 'draft') {
    lines.push('The spec is the user\'s and you edit no file. The run\'s rewrite of its tasks did not answer the request below, ' +
      'and the Design part "' + section.heading + '" is reopened: draft its new text whole, under its heading, so that the checks ' +
      'below turn green. The user approves or rejects the draft. Change no decision, criterion or contract; one that must change ' +
      'is the user\'s: return `needs_decision`.',
    'Return `planner_draft`: `drafted` with `section_text`, the part\'s new text.', '',
    '## The part as it stands', '', String(section.text || '').trim() || '(empty)', '',
    '## Should be green after', '', bullets(section.checks.map((c) => '`' + c + '`')), '',
    '## The request', '',
    ...requestHead(request),
    String(request.text || '').trim() || '(none)', '')
  } else {
    lines.push('A producer\'s return reached you: answer it by editing the spec. An answer that would state or change a ' +
      'decision is not yours: return `needs_decision` with the question.',
    'Return `planner_write`: `written` once the spec is edited, or `needs_decision`.', '',
    '## The request', '',
    ...requestHead(request),
    String(request.text || '').trim() || '(none)', '', ...findingLines(request))
  }
  if (String(context).trim()) lines.push('## Evidence on its ground', '', 'A survey of this folder\'s ground gathered:', '', boundedText(String(context).trim(), GROUND_BYTES), '')
  if (nodes.length) {
    lines.push("## The folder's nodes", '',
      'Compiled beneath this folder, each with its status as the records derive it when this plan began. Whether a task was ' +
        'compiled, dispatched, approved or merged is this list, never a reading of the spec. An approved or merged task is ' +
        'work done: a spec that drops it does not undo it.', '',
      bounded(nodes.map((n) => '- `' + n.id + '` (' + n.kind + '): ' + n.status + (n.head ? ' at ' + n.head.slice(0, 8) : '')), ACCOUNT_BYTES,
        (left) => '(left out to fit this brief: ' + left.length + ' more nodes)'), '')
  }
  if (String(spec).trim()) lines.push('## The spec as it stands', '', String(spec).trim(), '')
  return closing(lines, guidance)
}

/**
 * Pure. The investigator's prompt: the worktree to work in, the commands the effort established
 * already, and those still to establish.
 *
 * @param {{worktree: string, known?: object, guidance?: string}} at `known` is `commandsOf`'s
 *   `{setup, build, typecheck, lint, suite, suite_fast, test_one, absent}` and their scopes, each command a string or absent
 * @returns {string}
 */
export function investigatorBrief({ worktree, known = {}, guidance = '' }) {
  const absent = known.absent || {}
  const has = (n) => typeof known[n] === 'string' && known[n].trim() !== ''
  const done = COMMAND_NAMES.filter((n) => has(n) || absent[n] === true)
  return closing([
    '# Establish commands', '',
    'Work in ' + worktree + ', a throwaway worktree of the repository. Establish each command under To establish by ' +
      'running it there; a command you did not run is not established.', '',
    '## Established already', '',
    bullets([...done.map((n) => n + ': ' + (has(n) ? '`' + known[n].trim() + '`' : 'established absent')),
      ...Object.entries(known.test_one_by_path || {}).map(([scope, v]) => 'test_one for files under ' + scope + '/: `' + String(v).trim() + '`'),
      ...Object.entries(known.setup_by_path || {}).map(([scope, v]) => 'setup of ' + scope + '/: `' + String(v).trim() + '`')]), '',
    '## To establish', '',
    bullets(COMMAND_NAMES.filter((n) => !done.includes(n))), '',
    'Return the investigator schema: a `command` gotcha for each command you established, and `unresolved` naming ' +
      'those you could not.', '',
  ], guidance)
}

