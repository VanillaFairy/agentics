// test/execute-folder.test.mjs — pins the execute program's folder unit (lib/programs/execute/folder.mjs):
// `planFolder` over the execution rig. The planner writes (or answers a producer's request) on
// `planner:<folder>` in the session the folder mints; the spec is checked; the nested probe attacks it
// round by round; the planner settles the findings; the gate and the preparation decide. Every
// boundary decision is journaled, so a unit run again after a cut replays and records nothing twice.
// The planner's writes are played by a runner that writes the folder's spec as a planner round starts;
// the probe and the survey are scripted through their own scoped threads.
//
// Design: docs/DESIGN.md#autonomous-review, docs/DESIGN.md#replanning, docs/DESIGN.md#survey.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { approvalState, recordApproval, recordReviewed } from '../lib/approval.mjs'
import { compileEffort } from '../lib/compile.mjs'
import { editedPlanKey, schedule, stoppedAt } from '../lib/boundaries/execution.mjs'
import { escalated, parked, recordAll } from '../lib/boundaries/records.mjs'
import { guidanceOf, leafBrief } from '../lib/brief.mjs'
import { specBounds } from '../lib/atomicity.mjs'
import { folderNodes, plannerBrief } from '../lib/briefs/execute.mjs'
import { AMBIGUITY_AXIS, PLAN_AXIS, QUIET_AXIS } from '../lib/briefs/probe.mjs'
import { chargedBy } from '../lib/programs/probe.mjs'
import { renderMessage } from '../lib/conversation.mjs'
import { changedParts, recordCites, recordItems, sectionsOf, unitsOf } from '../lib/evidence.mjs'
import { commandsOf } from '../lib/gotchas.mjs'
import { append, lastMinted, readLog } from '../lib/ledger.mjs'
import { writePermissions } from '../lib/permissions.mjs'
import { dispatch, programContext } from '../lib/programs/common.mjs'
import { runUnits } from '../lib/programs/execute.mjs'
import { planFolder } from '../lib/programs/execute/folder.mjs'
import { TIERS } from '../lib/tiers.mjs'
import { familySchema, schemaOf, shapeLine } from '../lib/schemas.mjs'
import { checkFolder, hashSpec } from '../lib/spec.mjs'
import { GitHung, dispatchKey, posix, readConfig, readJson, sessionOf, specPath } from '../lib/store.mjs'
import { mutationsOf, requestOf } from '../lib/reactions.mjs'
import { readTree } from '../lib/tree.mjs'
import { closedSearch, closingRound, hitTurn } from './fast/harness/scout.mjs'
import { retryOf } from '../lib/keys.mjs'
import { executionRig } from './harness/program-rig.mjs'

const E = 'e1'

// ------------------------------------------------------------------ the specs

/** The root spec: `p` a sub-effort the planner writes (`known`: its ground is `src`), `q` a task realising D1. */
const rootSpec = ({ known = true, after = '' } = {}) => [
  '# The change', '', '## Intent', '', 'Make the change.', '',
  '## Decisions', '', '| id | decision | why |', '|---|---|---|', '| D1 | do it | rule R1: asked for |', '',
  '## Design', '', 'A sub-effort the planner writes and a task.', '',
  '## Plan', '',
  '- **p** — sub-effort · author: planner' + (known ? ' · ground: src' : '') + (after ? ' · after: ' + after : ''), '  Build p.', '  The planner writes its spec.',
  '- **q** — task · lines: 200 · dispatch: producer=sonnet/high · realises: D1 · rigor: tdd · expects: src/q.mjs', '  Add q.', '  Write q and its test.',
  '  - [ ] q works — check: `node --test test/add.test.mjs`', '',
  '## Open questions', '', '## Evidence', '', 'None gathered.', '',
].join('\n')

/** p's spec: one task `x` realising D1; each option is one way a test changes it. */
const folderSpec = ({ expects = 'src/x.mjs, test/x.test.mjs', extra = '', after = '', design = 'One function.', title = 'Add x.', rigor = 'tdd', decisions = [], plan } = {}) => [
  '# Build p', '', '## Intent', '', 'Build p, as the root plans it.', '',
  '## Decisions', ...(decisions.length ? ['', '| id | decision | why |', '|---|---|---|', ...decisions.map(([id, text]) => '| ' + id + ' | ' + text + ' | rule R1: faster |')] : []), '',
  '## Design', '', design, '', ...(extra ? [extra, ''] : []),
  '## Plan', '',
  ...(plan || ['- **x** — task · lines: 200 · dispatch: producer=sonnet/high · realises: D1 · rigor: ' + rigor + ' · expects: ' + expects + after, '  ' + title, '  Write x and its test.',
    '  - [ ] x works — check: `node --test test/x.test.mjs`']), '',
  '## Open questions', '', '## Evidence', '', 'The root\'s.', '',
].join('\n')

const DESIGN_A = 'Design line: x is a pure function.'
const DESIGN_B = 'Design line: x is a pure function that rejects bad input.'
const INTENT_NEEDLE = 'as the root plans it'
const S1 = folderSpec({ design: DESIGN_A })
const S2 = folderSpec({ design: DESIGN_B })
const BAD = folderSpec({ rigor: 'wild' })
const SPLIT = folderSpec({
  plan: [
    '- **x1** — task · lines: 200 · dispatch: producer=sonnet/high · realises: D1 · rigor: tdd · expects: src/x1.mjs, test/x1.test.mjs', '  Add x1.', '  Write x1 and its test.',
    '  - [ ] x1 works — check: `node --test test/x1.test.mjs`',
    '- **x2** — task · lines: 200 · dispatch: producer=sonnet/high · realises: D1 · rigor: tdd · expects: src/x2.mjs, test/x2.test.mjs', '  Add x2.', '  Write x2 and its test.',
    '  - [ ] x2 works — check: `node --test test/x2.test.mjs`',
  ],
})

// ------------------------------------------------------------------ the world

const specFile = (rig) => specPath(rig.repo, E, 'p')
const putSpec = (rig, text) => {
  mkdirSync(dirname(specFile(rig)), { recursive: true })
  writeFileSync(specFile(rig), text)
}
const readSpec = (rig) => readFileSync(specFile(rig), 'utf8')

/** A context whose runner writes p's spec as a planner round starts (`writes[round]`) and throws where `trap` says. */
const playing = (rig, writes, trap) => programContext({
  ...rig.ctx,
  runAgent(call) {
    if (trap && trap(call, rig)) throw new Error('the runner was cut off at ' + call.thread.key)
    if (call.role.name === 'planner' && Object.hasOwn(writes, call.round)) putSpec(rig, writes[call.round])
    return rig.ctx.runAgent(call)
  },
})

/**
 * An execution whose root plans `p` for the planner (`known`: with its ground); `planned` is p's spec
 * when it exists already (the rig approves and compiles it).
 */
function world(t, { known = true, after = '', planned = null, steps = {}, writes = {}, trap = null } = {}) {
  const specs = { '.': rootSpec({ known, after }) }
  if (planned) specs.p = planned
  const rig = executionRig(t, { spec: specs })
  rig.script(typeof steps === 'function' ? steps(rig) : steps)
  const ctx = playing(rig, writes, trap)
  return { rig, ctx, run: (args = {}) => planFolder(ctx, rig.xc, { folder: 'p', ...args }) }
}

// ------------------------------------------------------------------ the script

const planner = (...steps) => ({ 'planner|p|planner:p': steps })
const written = { output: { status: 'written', text: '' } }
const settled = (...pairs) => ({ output: { status: 'settled', dispositions: pairs.map(([finding, outcome]) => ({ finding, outcome })), text: '' } })
const hostError = { status: 'failed', cause: 'host_error' }
const schemaFailed = { status: 'failed', cause: 'schema_failed' }

const AXES = [AMBIGUITY_AXIS, PLAN_AXIS, QUIET_AXIS]
/** The analyst that derives a spec's own checks, deriving none: the round is attacked on the standing axes alone. */
const deriving = (n) => ({ ['analyst||probe:p:' + n + '/design-axes']: [{ output: { axes: [], guidance_read: [], notes: '', stop_reason: 'completed' } }] })
const STANDING = AXES.map((a) => a.key)
/** The units a spec's review rules: each axis on the sections it attacks, the Evidence read and not attacked. */
const unitsOn = (sections) => unitsOf(STANDING, sections).filter(chargedBy(AXES, ['evidence']))
const unitsFor = (text) => unitsOn(sectionsOf(text))
const proberOut = (units, findings = []) => ({
  findings,
  units: units.map((unit) => ({ unit, ruling: findings.some((f) => f.axis + '@' + f.section === unit) ? 'findings' : 'clean', ids: [], why: 'why ' + unit })),
  stop_reason: 'exhausted', not_reached: '',
})
/** The one range of lines `text` changed since `before`, between their common head and tail; the fixtures edit one run of lines. */
function changedRange(before, text) {
  const a = before.replace(/\n$/, '').split('\n')
  const b = text.replace(/\n$/, '').split('\n')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  return [{ start: head + 1, end: Math.max(head + 1, b.length - tail) }]
}
/**
 * Probe round `n` over `text`: one prober holding the standing axes. A first round's locate finds
 * nothing; a re-review `after` the text the round before reviewed reads that round's kept ground, looks
 * up the paths its edit names with no scout, and attacks the changed part alone.
 */
const sifting = (n, ...rulings) => ({ ['ruler|p|ruler:sift:p:' + n]: [{ output: { rulings } }] })
const probing = (n, text, findings = [], { units, after } = {}) => ({
  ...(after ? {} : { ...closedSearch({ name: 'probe:p:' + n + '/locate' }), ...deriving(n) }),
  ...(findings.length ? sifting(n) : {}),
  ['analyst||probe:p:' + n + '/prober:1']: [{
    output: proberOut(units || (after ? unitsOn(changedParts(sectionsOf(text), changedRange(after, text))) : unitsFor(text)), findings),
  }],
})
const lineOf = (text, needle) => text.split('\n').findIndex((l) => l.includes(needle)) + 1
/** A prober's finding on the line of `text` holding `needle`. */
function found(text, { axis = 'ambiguity', severity = 'gap', section, needle, claim }) {
  const n = lineOf(text, needle)
  assert.ok(n > 0, 'the fixture: ' + needle + ' is a line of the spec')
  return { axis, severity, section, claim, evidence: 'line ' + n, start: n, end: n }
}
const GAP = found(S1, { section: 'design', needle: DESIGN_A, claim: 'x hides state in a module global' })
const GAP_INTENT = found(S1, { section: 'intent', needle: INTENT_NEEDLE, claim: 'who the root is stays open' })
const AMBIGUITY = found(S1, { axis: 'ambiguity', severity: 'ambiguity', section: 'intent', needle: INTENT_NEEDLE, claim: 'plans it could mean two things' })

const surveying = (prefix) => ({
  ['analyst||' + prefix + 'plan']: [{ output: { topics: [{ key: 'adder', find: 'FIND-adder', subtree: 'src' }], common_ground: '', history_question: '', docs_question: '' } }],
  ['scout||' + prefix + 'scout:adder']: [hitTurn([{ path: 'src/add.mjs', line: 1, note: 'NOTE-adder' }]), closingRound()],
  ['analyst||' + prefix + 'judge:1']: [{ output: {
    items: [{ topic: 'adder', kind: 'behaviour', claim: 'SURVEYED-a9 add sums its two arguments', spans: [{ path: 'src/add.mjs', start: 1, end: 1 }], queries: [], sources: [], rests_on: [] }],
    risks: [], units: [{ unit: 'adder', ruling: 'anchored', ids: [], why: 'anchored' }],
  } }],
})

/** The common script: the planner writes at round 1 and the first probe round is clean. */
const clean = (text = S1) => ({ ...planner(written), ...probing(1, text) })

// ------------------------------------------------------------------ what is on disk

const ledger = (rig, kind) => readLog(rig.repo, E, 'ledger').entries.filter((e) => e.kind === kind && e.folder === 'p')
const events = (rig, kind, pred = () => true) => readTree(rig.repo, E).events.filter((e) => e.kind === kind && pred(e))
const escalations = (rig, node = 'p') => events(rig, 'escalated', (e) => e.node === node)
const parks = (rig, node = 'p') => events(rig, 'parked', (e) => e.node === node)
const messages = (rig, msg, thread = 'planner:p') => events(rig, 'message', (e) => e.thread === thread && (!msg || e.msg === msg))
const faults = (rig, channel) => readLog(rig.repo, E, 'state:' + rig.stamp).entries
  .filter((e) => e.kind === 'fault' && e.node === 'p' && (!channel || e.channel === channel))
const stepValue = (rig, key) => (rig.log.entries().find((e) => e.kind === 'step' && e.key === key) || {}).value
const plannerCalls = (rig) => rig.calls.filter((c) => c.role.name === 'planner')
const under = (rig, prefix) => rig.calls.filter((c) => c.thread.key.startsWith(prefix))
/** All a prober is handed: its round's shared charge, in its system prompt, then its own brief. */
const handed = (c) => readFileSync(c.role.systemPromptFile, 'utf8') + '\n\n' + c.brief
const nodeOf = (rig, id) => readTree(rig.repo, E).nodes.get(id)
/** The tree roots the search servers of the calls under `prefix` were started over. */
const searchedUnder = (rig, prefix) => new Set(under(rig, prefix).filter((c) => c.mcpConfig).map((c) => {
  const path = typeof c.mcpConfig === 'function' ? c.mcpConfig(c.thread.session) : c.mcpConfig
  const args = JSON.parse(readFileSync(path, 'utf8')).mcpServers.search.args
  return JSON.parse(readFileSync(args[args.indexOf('--spec') + 1], 'utf8')).tree.root
}))
/** The basis of p's first plan, as `planFolder` names it. */
const basisOf = (rig) => 'write:' + (nodeOf(rig, 'p').seq || 0) + ':0'
/** Where the tree pinned at `sha` is made for p's searches. */
const pinOf = (rig, sha) => join(rig.repo, '.claude', 'worktrees', 'search-' + E + '-' + sha.slice(0, 8))
const liveNode = (rig, id) => { const n = nodeOf(rig, id); return n && !n.retired ? n : null }
const findingsIn = (file) => { const read = readJson(file); return Array.isArray(read) ? read : read.findings }
const sessionKey = (rig) => sessionOf({ effort: E, execution: rig.stamp, node: 'p', role: 'planner', thread: 'planner:p', gen: 0 })

// ------------------------------------------------------------------ what a prompt should be

const guidance = (rig) => guidanceOf(rig.repo, { config: readConfig(rig.repo) })
/** The tree p's latest plan pinned, which its planner runs in. */
const groundOf = (rig) => {
  const sha = rig.log.entries().findLast((e) => e.kind === 'step' && e.key.startsWith('tree:p:')).value
  return { root: posix(pinOf(rig, sha)), sha }
}
/** The prompt `plannerBrief` gives for p as the tree holds it now. */
function briefFor(rig, { mode, why = '', spec = '', request = null, context = '', node = nodeOf(rig, 'p'), nodes = [] }) {
  assert.deepEqual(node.decisions, [], 'the fixture: p realises no decision, so its brief lists none')
  return plannerBrief({
    folder: { id: 'p', title: node.title, intent: node.intent, spec_path: specFile(rig), ground: true, why },
    mode, spec, decisions: [], request, guidance: guidance(rig), context, nodes, bounds: specBounds(new Set(['split_by_size', 'task_size'])),
  })
}
/** Prompts compare with their paths spelt alike: the spec path is native on one side and POSIX on the other. */
const sameBrief = (got, want, message) => assert.equal(posix(got), posix(want), message)

// ================================================================== writing a design node

test('a design node the planner writes is written, checked, reviewed once, prepared and compiled', async (t) => {
  const w = world(t, { steps: clean(), writes: { 1: S1 } })
  assert.equal(nodeOf(w.rig, 'p').kind, 'design', 'the fixture: p is a frontier node')
  const out = await w.run()
  assert.deepEqual(out, { outcome: 'prepared', survey: null })
  assert.equal(plannerCalls(w.rig).length, 1)
  const reviewed = ledger(w.rig, 'reviewed')
  const prepared = ledger(w.rig, 'prepared')
  assert.equal(reviewed.length, 1)
  assert.equal(reviewed[0].complete, true)
  assert.equal(prepared.length, 1)
  assert.ok(reviewed[0].seq < prepared[0].seq, 'reviewed before prepared')
  assert.equal(nodeOf(w.rig, 'p').kind, 'composite')
  assert.equal(nodeOf(w.rig, 'p/x').kind, 'leaf')
  const scope = stepValue(w.rig, 'probe:p:1/scope')
  assert.equal(scope.full, true, 'probe round 1 is not narrowed')
  const probes = under(w.rig, 'probe:')
  assert.ok(probes.length > 0, 'the round probed')
  assert.deepEqual(probes.map((c) => c.thread.key).filter((k) => !k.startsWith('probe:p:1/')), [], 'one probe round only')
})

test("a ratifiable round is prepared naming the probe's review return, else its snapshot", async (t) => {
  const w = world(t, { steps: clean(), writes: { 1: S1 } })
  assert.equal((await w.run()).outcome, 'prepared')
  const record = stepValue(w.rig, 'probe:p:1/record')
  const scope = stepValue(w.rig, 'probe:p:1/scope')
  const [prepared] = ledger(w.rig, 'prepared')
  assert.ok(record.return, 'the fixture: the round recorded a review return')
  assert.equal(prepared.review, record.return)
  assert.notEqual(prepared.review, scope.snapshot)
  assert.equal(prepared.hash, approvalState(w.rig.repo, E, 'p').hash)
})

test("the planner writes on planner:<folder> in the session the folder mints, at the planner's tier, writing its spec alone", async (t) => {
  const w = world(t, { steps: clean(), writes: { 1: S1 } })
  assert.equal((await w.run()).outcome, 'prepared')
  const [call, ...rest] = plannerCalls(w.rig)
  assert.equal(rest.length, 0)
  assert.equal(call.thread.key, 'planner:p')
  assert.equal(call.node, 'p')
  assert.equal(call.thread.session, sessionKey(w.rig))
  assert.deepEqual(call.tier, TIERS.planner)
  assert.deepEqual(call.asked, schemaOf('planner_write'))
  assert.deepEqual(call.schema, familySchema(['planner_write', 'planner_settle', 'planner_answer']), 'sent as the folder thread\'s one family')
  assert.equal(call.cwd, groundOf(w.rig).root, 'the planner reads the code its folder is cut from, not the user\'s checkout')
  assert.notEqual(call.cwd, w.rig.repo)
  assert.equal(call.round, 1)
  const fence = writePermissions([specFile(w.rig)])
  const writes = (list) => list.filter((rule) => /^(Edit|Write)\(/.test(rule)).sort()
  assert.deepEqual(writes(call.permissions.allowed), writes(fence.allowed), 'Edit and Write are the spec\'s alone')
  assert.ok(writes(call.permissions.allowed).length > 0)
  assert.ok(call.permissions.allowed.includes('Read'))
  for (const rule of fence.disallowed) assert.ok(call.permissions.disallowed.includes(rule), rule)
})

test("the first round of a fresh plan is the planner's write brief", async (t) => {
  const w = world(t, { steps: clean(), writes: { 1: S1 } })
  // The first round's brief carries the folder as it stood before the run: compile rewrites its title and intent from the spec.
  const before = nodeOf(w.rig, 'p')
  assert.equal((await w.run()).outcome, 'prepared')
  const [call] = plannerCalls(w.rig)
  assert.equal(call.resume, false, 'the first call starts a session')
  sameBrief(call.brief, briefFor(w.rig, { mode: 'write', node: before }))
  assert.deepEqual(call.carries, [])
})

// ================================================================== the spec check

test('a spec with problems goes back to the planner as a problems message, and the round that answers it is checked', async (t) => {
  const w = world(t, { steps: { ...planner(written, written), ...probing(2, S1) }, writes: { 1: BAD, 2: S1 } })
  putSpec(w.rig, BAD)
  const problems = checkFolder(w.rig.repo, E, 'p').problems
  rmSync(specFile(w.rig))
  assert.ok(problems.length > 0, 'the fixture: the spec has problems')
  const out = await w.run()
  assert.deepEqual(out, { outcome: 'prepared', survey: null })
  const sent = messages(w.rig, 'problems')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].round, 2)
  assert.deepEqual(sent[0].payload.problems, problems)
  const calls = plannerCalls(w.rig)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].resume, true)
  assert.equal(calls[1].round, 2)
  assert.deepEqual(calls[1].carries, [sent[0].seq])
  assert.equal(calls[1].brief, [renderMessage({ msg: 'problems', payload: sent[0].payload }), shapeLine(schemaOf('planner_write'))].join('\n\n'),
    'a resumed session is told which of its thread\'s shapes this call returns')
  assert.equal(calls[1].thread.session, calls[0].thread.session)
  assert.equal(under(w.rig, 'probe:p:1/').length, 0, 'the spec with problems was not probed')
  assert.ok(under(w.rig, 'probe:p:2/').length > 0, 'the corrected spec is probed after planner round 2')
  const reviewed = ledger(w.rig, 'reviewed')
  assert.equal(reviewed.length, 1)
  assert.equal(reviewed[0].hash, hashSpec(S1))
  assert.equal(ledger(w.rig, 'prepared').length, 1)
})

test('the same problems again escalate spec_refused before any probe', async (t) => {
  const w = world(t, { steps: planner(written, written), writes: { 1: BAD } })
  const out = await w.run()
  assert.equal(out.outcome, 'stopped')
  assert.equal(messages(w.rig, 'problems').length, 1)
  assert.equal(plannerCalls(w.rig).length, 2)
  const stops = escalations(w.rig)
  assert.deepEqual(stops.map((e) => e.reason), ['spec_refused'])
  assert.equal(under(w.rig, 'probe:').length, 0)
  assert.equal(ledger(w.rig, 'prepared').length, 0)
  assert.equal(ledger(w.rig, 'reviewed').length, 0)
})

test('a folder the user retried after its loop stopped starts its rounds again, not replayed to the same stop', async (t) => {
  const w = world(t, { steps: { ...planner(written, written, written), ...probing(3, S1) }, writes: { 1: BAD, 3: S1 } })
  assert.equal((await w.run()).outcome, 'stopped', 'the fixture: the same problems twice escalate spec_refused')
  append(w.rig.repo, E, 'events', [{ kind: 'replanned', execution: w.rig.stamp, ...retryOf(readTree(w.rig.repo, E), 'p', 'session') }])
  const out = await w.run()
  assert.equal(out.outcome, 'prepared')
  assert.deepEqual(plannerCalls(w.rig).map((c) => c.round), [1, 2, 3], 'the retry runs on from the thread\'s latest round')
  assert.equal(ledger(w.rig, 'prepared').length, 1)
})

test('a folder the user retried after its planner said blocked asks the planner again, not its stored return', async (t) => {
  const blocked = { output: { status: 'blocked', text: 'The spec names no owner for the cue table.' } }
  const w = world(t, { steps: { ...planner(blocked, written), ...probing(2, S1) }, writes: { 2: S1 } })
  assert.equal((await w.run()).outcome, 'stopped')
  assert.deepEqual(escalations(w.rig).map((e) => e.reason), ['plan_blocked'])
  append(w.rig.repo, E, 'events', [{ kind: 'replanned', execution: w.rig.stamp, ...retryOf(readTree(w.rig.repo, E), 'p', 'session') }])
  assert.equal((await w.run()).outcome, 'prepared')
  assert.deepEqual(plannerCalls(w.rig).map((c) => c.round), [1, 2])
})

test('a planner whose plan rests on an after entry not merged yet waits for it, and is planned again in a tree that holds it', async (t) => {
  const waits = { output: { status: 'waits', after: ['q'], text: 'The plan is the list q prints.' } }
  const w = world(t, { after: 'q', steps: { ...planner(waits, written), ...probing(2, S1) }, writes: { 2: S1 } })
  assert.equal((await w.run()).outcome, 'waiting')
  assert.deepEqual(escalations(w.rig), [], 'a wait is no failure')
  assert.deepEqual(events(w.rig, 'waits').map((e) => [e.node, e.on]), [['p', ['q']]])
  assert.match(plannerCalls(w.rig)[0].brief, /## After entries not merged yet\n\n[^#]*- `q` — Add q\.: planned/, 'its brief names the entry its tree lacks')
  assert.equal(schedule(w.rig.xc, {}).launch.filter((l) => l.unit === 'plan').length, 0, 'nothing plans p while q is unmerged')
  const root = w.rig.worktreeOf('.')
  writeFileSync(join(root, 'q.txt'), 'what q makes\n')
  w.rig.git('-C', root, 'add', '-A')
  w.rig.git('-C', root, 'commit', '-qm', 'q merged')
  append(w.rig.repo, E, 'events', [{ kind: 'merged', node: 'q', execution: w.rig.stamp, into: '.', merged_sha: w.rig.git('rev-parse', w.rig.branchOf('.')), head_sha: '' }])
  assert.deepEqual(schedule(w.rig.xc, {}).launch.filter((l) => l.unit === 'plan').map((l) => l.id), ['p'])
  assert.equal((await w.run()).outcome, 'prepared')
  const [, again] = plannerCalls(w.rig)
  assert.equal(again.round, 2, 'a plan of its own, never the stored wait replayed')
  assert.ok(existsSync(join(again.cwd, 'q.txt')), 'the new plan reads a tree that holds what q made')
})

test('a planner that waits on no entry of its after escalates as a plan it could not write', async (t) => {
  const waits = { output: { status: 'waits', after: ['nope'], text: 'Waits on something else.' } }
  const w = world(t, { after: 'q', steps: planner(waits) })
  assert.equal((await w.run()).outcome, 'stopped')
  assert.deepEqual(escalations(w.rig).map((e) => e.reason), ['plan_waits'])
  assert.deepEqual(events(w.rig, 'waits'), [])
})

test('a retry of a review a prober left incomplete asks a fresh prober, not the stored one', async (t) => {
  const units = unitsFor(S1)
  const steps = { ...planner(written), ...closedSearch({ name: 'probe:p:1/locate' }), ...deriving(1),
    'analyst||probe:p:1/prober:1': [{ output: proberOut(units.slice(1)) }, { output: proberOut(units) }] }
  const w = world(t, { steps, writes: { 1: S1 } })
  assert.equal((await w.run()).outcome, 'stopped')
  assert.deepEqual(escalations(w.rig).map((e) => e.reason), ['review_incomplete'], 'the fixture: a unit left unruled')
  append(w.rig.repo, E, 'events', [{ kind: 'replanned', execution: w.rig.stamp, ...retryOf(readTree(w.rig.repo, E), 'p', 'session') }])
  const out = await w.run()
  assert.equal(out.outcome, 'prepared')
  const probers = under(w.rig, 'probe:p:1/prober:1')
  assert.deepEqual(probers.map((c) => c.round), [1, 2], 'one fresh prober round for the retry')
  assert.equal(escalations(w.rig).length, 1)
})

test('a retry of an incomplete review asks fresh probers for that round alone; a round recorded complete replays', async (t) => {
  const units = unitsOn(changedParts(sectionsOf(S2), changedRange(S1, S2)))
  const steps = { ...planner(written, settled(['P1', 'incorporated'])), ...probing(1, S1, [GAP]),
    'analyst||probe:p:2/prober:1': [{ output: proberOut(units.slice(1)) }, { output: proberOut(units) }] }
  const w = world(t, { steps, writes: { 1: S1, 2: S2 } })
  assert.equal((await w.run()).outcome, 'stopped')
  assert.deepEqual(escalations(w.rig).map((e) => e.reason), ['review_incomplete'], 'the fixture: round 2 left a unit unruled')
  append(w.rig.repo, E, 'events', [{ kind: 'replanned', execution: w.rig.stamp, ...retryOf(readTree(w.rig.repo, E), 'p', 'session') }])
  assert.equal((await w.run()).outcome, 'prepared')
  assert.deepEqual(under(w.rig, 'probe:p:1/prober:').map((c) => c.round), [1], 'the complete round dispatches nothing again')
  assert.deepEqual(under(w.rig, 'probe:p:2/prober:').map((c) => c.round), [1, 2], 'the incomplete round asks one fresh prober')
})

test('a planner dispatch that fails host_error is a host_error fault on the folder', async (t) => {
  const w = world(t, { steps: planner(hostError), writes: {} })
  const out = await w.run()
  assert.equal(out.outcome, 'faulted')
  assert.equal(faults(w.rig, 'host_error').length, 1)
  assert.equal(faults(w.rig).length, 1)
  assert.equal(under(w.rig, 'probe:').length, 0)
  assert.equal(ledger(w.rig, 'reviewed').length, 0)
})

test('a planner dispatch that fails its schema twice is a role fault on the folder', async (t) => {
  const w = world(t, { steps: planner(schemaFailed, schemaFailed), writes: {} })
  const out = await w.run()
  assert.equal(out.outcome, 'faulted')
  assert.equal(faults(w.rig, 'role').length, 1)
  assert.equal(faults(w.rig).length, 1)
  assert.equal(under(w.rig, 'probe:').length, 0)
})

// ================================================================== the survey

test('a folder whose ground is unknown is surveyed first, nested under survey:<folder>:<basis>', async (t) => {
  const w = world(t, { known: false, steps: (rig) => ({ ...surveying('survey:p:' + basisOf(rig) + '/'), ...clean() }), writes: { 1: S1 } })
  assert.equal(nodeOf(w.rig, 'p').ground_known, false, 'the fixture: the ground is unknown')
  const prefix = 'survey:p:' + basisOf(w.rig) + '/'
  const out = await w.run()
  assert.equal(out.outcome, 'prepared')
  const context = (w.rig.log.entries().find((e) => e.kind === 'step' && e.key.startsWith(prefix + 'context:')) || {}).value
  assert.ok(context && context.context, 'the survey wrote its context file')
  assert.deepEqual(out.survey, { complete: true, context: context.context, invalidated: [] })
  const surveyed = under(w.rig, prefix)
  assert.deepEqual([...new Set(surveyed.map((c) => c.thread.key))].sort(), [prefix + 'judge:1', prefix + 'plan', prefix + 'scout:adder'])
  const first = w.rig.calls.findIndex((c) => c.role.name === 'planner')
  const lastSurvey = w.rig.calls.map((c) => c.thread.key.startsWith(prefix)).lastIndexOf(true)
  assert.ok(first > lastSurvey, 'the planner\'s first call follows the survey')
})

test('a folder retried after its loop stopped buys no survey again: the survey is keyed by its question alone', async (t) => {
  const w = world(t, {
    known: false, writes: { 1: BAD, 3: S1 },
    steps: (rig) => ({ ...surveying('survey:p:' + basisOf(rig) + '/'), ...planner(written, written, written), ...probing(3, S1) }),
  })
  assert.equal((await w.run()).outcome, 'stopped', 'the fixture: the same problems twice escalate spec_refused')
  const surveyed = under(w.rig, 'survey:').length
  assert.ok(surveyed > 0, 'the fixture: the ground was surveyed')
  append(w.rig.repo, E, 'events', [{ kind: 'replanned', execution: w.rig.stamp, ...retryOf(readTree(w.rig.repo, E), 'p', 'session') }])
  assert.equal((await w.run()).outcome, 'prepared')
  assert.equal(under(w.rig, 'survey:').length, surveyed)
  assert.deepEqual(plannerCalls(w.rig).map((c) => c.round), [1, 2, 3], 'the planner is asked again; the survey is not')
})

test("a folder's survey starts from what its nearest citing ancestor rests on", async (t) => {
  const w = world(t, { known: false, steps: (rig) => ({ ...surveying('survey:p:' + basisOf(rig) + '/'), ...clean() }), writes: { 1: S1 } })
  const CITED = 'CITED-5e2 add is exported from src/add.mjs'
  const seeded = recordItems(w.rig.repo, '20250101-000000-survey', [{ question: 'the root survey', topic: 'adder', ground: ['src'], kind: 'behaviour',
    claim: CITED, spans: [{ path: 'src/add.mjs', start: 1, end: 1 }], queries: [], sources: [], rests_on: [] }])
  assert.equal(seeded.ok, true, JSON.stringify(seeded))
  assert.equal(recordCites(w.rig.repo, w.rig.xc.effort, '.', { items: seeded.ids }).ok, true)
  const basis = basisOf(w.rig)
  await w.run()
  assert.deepEqual(stepValue(w.rig, 'inherited:p:' + basis), seeded.ids)
  const [plan] = under(w.rig, 'survey:p:' + basis + '/plan')
  assert.ok(plan.brief.includes(CITED), "the survey's planner is told what the root rests on")
})

test("a folder's changed files are material for the survey's searches", async (t) => {
  const w = world(t, { known: false, steps: (rig) => ({ ...surveying('survey:p:' + basisOf(rig) + '/'), ...clean() }), writes: { 1: S1 } })
  const root = w.rig.worktreeOf('.')
  writeFileSync(join(root, 'changed-a9.txt'), 'a change since the base\n')
  w.rig.git('-C', root, 'add', '-A')
  w.rig.git('-C', root, 'commit', '-qm', 'a change since the base')
  const prefix = 'survey:p:' + basisOf(w.rig) + '/'
  const out = await w.run()
  assert.equal(out.outcome, 'prepared')
  const [scout] = under(w.rig, prefix + 'scout:adder')
  assert.ok(readFileSync(scout.role.systemPromptFile, 'utf8').includes('changed-a9.txt'), 'the changed file is in the search charge')
})

test("the planner's write brief carries the survey's context text whole", async (t) => {
  const w = world(t, { known: false, steps: (rig) => ({ ...surveying('survey:p:' + basisOf(rig) + '/'), ...clean() }), writes: { 1: S1 } })
  const out = await w.run()
  assert.equal(out.outcome, 'prepared')
  const text = readFileSync(out.survey.context, 'utf8')
  assert.ok(text.includes('SURVEYED-a9'), 'the fixture: the context holds the surveyed item')
  const [call] = plannerCalls(w.rig)
  assert.ok(call.brief.includes(text.trim()), 'the context file\'s text is in the first prompt')
})

// ================================================================== the pinned tree

test('the survey and the probe search a tree pinned at the nearest integration head', async (t) => {
  const w = world(t, { known: false, steps: (rig) => ({ ...surveying('survey:p:' + basisOf(rig) + '/'), ...clean() }), writes: { 1: S1 } })
  const root = w.rig.worktreeOf('.')
  writeFileSync(join(root, 'changed.txt'), 'a change since the base\n')
  w.rig.git('-C', root, 'add', '-A')
  w.rig.git('-C', root, 'commit', '-qm', 'a change since the base')
  const head = w.rig.git('rev-parse', w.rig.branchOf('.'))
  const basis = basisOf(w.rig)
  assert.equal((await w.run()).outcome, 'prepared')
  assert.deepEqual(stepValue(w.rig, 'changed:p:' + basis), ['changed.txt'],'the survey was handed the change from the base to the pinned head')
  assert.equal(stepValue(w.rig, 'tree:p:' + basis), head, "p has no branch yet, so the root's head is pinned")
  assert.equal(w.rig.git('-C', pinOf(w.rig, head), 'rev-parse', 'HEAD'), head)
  for (const prefix of ['survey:p:' + basis + '/', 'probe:p:1/']) {
    assert.deepEqual([...searchedUnder(w.rig, prefix)], [posix(pinOf(w.rig, head))], prefix + ' searched the pinned tree')
  }
  for (const c of w.rig.calls) assert.equal(posix(c.cwd), posix(pinOf(w.rig, head)), c.thread.key + ' ran in the pinned tree, not the user\'s checkout')
})

test('a relaunch after the branch moved still searches the journaled sha', async (t) => {
  const writes = { 1: S1 }
  const w = world(t, { steps: clean(), writes, trap: (call) => call.thread.key === 'probe:p:1/prober:1' })
  await assert.rejects(w.run(), /the runner was cut off at probe:p:1\/prober:1/)
  const basis = basisOf(w.rig)
  const pinned = stepValue(w.rig, 'tree:p:' + basis)
  w.rig.git('-C', w.rig.worktreeOf('.'), 'commit', '--allow-empty', '-qm', 'a leaf merged meanwhile')
  const moved = w.rig.git('rev-parse', w.rig.branchOf('.'))
  assert.notEqual(moved, pinned, 'the fixture: the root branch moved')
  rmSync(pinOf(w.rig, pinned), { recursive: true, force: true })
  const again = w.rig.relaunch()
  const out = await planFolder(playing(again, writes, null), again.xc, { folder: 'p' })
  assert.equal(out.outcome, 'prepared')
  assert.equal(stepValue(again, 'tree:p:' + basis), pinned)
  assert.ok(existsSync(pinOf(again, pinned)), 'a pinned tree deleted after the step is made again at the journaled sha')
  assert.ok(!existsSync(pinOf(again, moved)), 'nothing was pinned at the moved head')
})

test('a folder retried after its loop stopped pins the head it is planned on now', async (t) => {
  const w = world(t, { steps: { ...planner(written, written, written), ...probing(3, S1) }, writes: { 1: BAD, 3: S1 } })
  assert.equal((await w.run()).outcome, 'stopped')
  const before = stepValue(w.rig, 'tree:p:' + basisOf(w.rig))
  w.rig.git('-C', w.rig.worktreeOf('.'), 'commit', '--allow-empty', '-qm', 'a leaf merged meanwhile')
  append(w.rig.repo, E, 'events', [{ kind: 'replanned', execution: w.rig.stamp, ...retryOf(readTree(w.rig.repo, E), 'p', 'session') }])
  assert.equal((await w.run()).outcome, 'prepared')
  const pins = w.rig.log.entries().filter((e) => e.kind === 'step' && e.key.startsWith('tree:p:'))
  assert.equal(pins.length, 2, 'the retry voided the loop, so its rounds start again')
  assert.equal(pins[0].key, pins[1].key, 'under the same key: a retry is in no key')
  assert.equal(pins[1].value, w.rig.git('rev-parse', w.rig.branchOf('.')))
  assert.notEqual(pins[1].value, before)
})

// ================================================================== settling the review

test("a finding the judge rules the builder's is discarded, and the planner is never asked to settle it", async (t) => {
  const w = world(t, {
    steps: { ...planner(written), ...probing(1, S1, [GAP]), ...sifting(1, { finding: 'P1', ruling: 'builders', why: 'one task decides it' }) },
    writes: { 1: S1 },
  })
  assert.equal((await w.run()).outcome, 'prepared')
  assert.equal(plannerCalls(w.rig).length, 1, 'the write alone')
  assert.equal(messages(w.rig, 'findings').length, 0)
  assert.deepEqual(ledger(w.rig, 'disposition').map((d) => [d.outcome, d.by]), [['discarded', 'judge']])
})

test("fresh findings go to the planner's own session as a findings message, and its dispositions are recorded", async (t) => {
  const w = world(t, {
    steps: { ...planner(written, settled(['P1', 'incorporated'])), ...probing(1, S1, [GAP]), ...probing(2, S2, [], { after: S1 }) },
    writes: { 1: S1, 2: S2 },
  })
  const out = await w.run()
  assert.deepEqual(out, { outcome: 'prepared', survey: null })
  const record = stepValue(w.rig, 'probe:p:1/record')
  const fresh = findingsIn(record.findings_file)
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0].id, 'P1')
  assert.equal(fresh[0].claim, GAP.claim)
  const sent = messages(w.rig, 'findings')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].round, 2)
  assert.deepEqual(sent[0].payload, { findings: fresh })
  const [write, settle, ...rest] = plannerCalls(w.rig)
  assert.equal(rest.length, 0)
  assert.equal(settle.resume, true)
  assert.equal(settle.thread.session, write.thread.session)
  assert.deepEqual(settle.asked, schemaOf('planner_settle'))
  assert.deepEqual(settle.schema, write.schema, 'the resume sends the schema its session was opened with')
  assert.ok(settle.carries.includes(sent[0].seq))
  assert.ok(settle.brief.includes(renderMessage({ msg: 'findings', payload: sent[0].payload })))
  const dispositions = ledger(w.rig, 'disposition')
  assert.equal(dispositions.length, 1)
  assert.equal(dispositions[0].outcome, 'incorporated')
  assert.equal(dispositions[0].by, 'planner')
  assert.equal(dispositions[0].finding, record.findings[0].item)
  assert.equal(ledger(w.rig, 'reviewed').length, 2)
  assert.equal(ledger(w.rig, 'prepared').length, 1)
})

test("the re-review after an edit is narrowed to the round before's snapshot", async (t) => {
  const w = world(t, {
    steps: { ...planner(written, settled(['P1', 'incorporated'])), ...probing(1, S1, [GAP]), ...probing(2, S2, [], { after: S1 }) },
    writes: { 1: S1, 2: S2 },
  })
  assert.equal((await w.run()).outcome, 'prepared')
  const first = stepValue(w.rig, 'probe:p:1/scope')
  const second = stepValue(w.rig, 'probe:p:2/scope')
  assert.equal(first.full, true)
  assert.equal(first.since, '', 'the first round reads from nothing')
  assert.equal(second.full, false, 'the second round is narrowed')
  assert.equal(second.since, first.snapshot)
  assert.notEqual(second.snapshot, first.snapshot)
  const [prepared] = ledger(w.rig, 'prepared')
  assert.equal(prepared.review, stepValue(w.rig, 'probe:p:2/record').return, 'the preparation names round 2\'s review')
  assert.notEqual(prepared.review, stepValue(w.rig, 'probe:p:1/record').return)
})

test("the planner's session is resumed for every message on its folder", async (t) => {
  const w = world(t, {
    steps: {
      ...planner(written, written, settled(), settled(['P1', 'incorporated'])),
      ...probing(2, S1, [GAP]), ...probing(4, S2, [], { after: S1 }),
    },
    writes: { 1: BAD, 2: S1, 4: S2 },
  })
  const out = await w.run()
  assert.equal(out.outcome, 'prepared')
  const calls = plannerCalls(w.rig)
  assert.equal(calls.length, 4)
  assert.deepEqual(calls.map((c) => c.round), [1, 2, 3, 4])
  assert.deepEqual(calls.map((c) => c.resume), [false, true, true, true])
  for (const call of calls) assert.equal(call.thread.session, calls[0].thread.session, 'round ' + call.round)
  const problems = messages(w.rig, 'problems')
  const findings = messages(w.rig, 'findings')
  const refusals = messages(w.rig, 'refusals')
  assert.deepEqual([problems.length, findings.length, refusals.length], [1, 1, 1])
  assert.deepEqual(calls[1].carries, [problems[0].seq])
  assert.deepEqual(calls[2].carries, [findings[0].seq])
  assert.deepEqual(calls[3].carries, [refusals[0].seq])
  assert.deepEqual([problems[0].round, findings[0].round, refusals[0].round], [2, 3, 4])
  assert.ok(calls[3].brief.includes(renderMessage({ msg: 'refusals', payload: refusals[0].payload })))
  assert.deepEqual(calls[1].asked, schemaOf('planner_write'))
  assert.deepEqual(calls[2].asked, schemaOf('planner_settle'))
  assert.deepEqual(calls[3].asked, schemaOf('planner_settle'))
})

test('a discard refused once, then incorporated, is reviewed again and prepared', async (t) => {
  const w = world(t, {
    steps: {
      ...planner(written, settled(['P1', 'discarded']), settled(['P1', 'incorporated'])),
      ...probing(1, S1, [GAP]), ...probing(3, S2, [], { after: S1 }),
    },
    writes: { 1: S1, 3: S2 },
  })
  const out = await w.run()
  assert.equal(out.outcome, 'prepared')
  assert.equal(messages(w.rig, 'refusals').length, 1)
  const dispositions = ledger(w.rig, 'disposition')
  assert.equal(dispositions.length, 1)
  assert.equal(dispositions[0].outcome, 'incorporated')
  assert.equal(ledger(w.rig, 'reviewed').length, 2)
  const [prepared] = ledger(w.rig, 'prepared')
  assert.equal(prepared.review, stepValue(w.rig, 'probe:p:3/record').return)
  assert.equal(plannerCalls(w.rig).length, 3)
})

test('a discarded ambiguity is refused once, and discarded again escalates review_not_converging', async (t) => {
  const w = world(t, {
    steps: { ...planner(written, settled(['P1', 'discarded']), settled(['P1', 'discarded'])), ...probing(1, S1, [AMBIGUITY]) },
    writes: { 1: S1 },
  })
  const out = await w.run()
  assert.equal(out.outcome, 'stopped')
  assert.deepEqual(escalations(w.rig).map((e) => e.reason), ['review_not_converging'])
  assert.equal(messages(w.rig, 'refusals').length, 1)
  assert.equal(ledger(w.rig, 'disposition').length, 0)
  assert.equal(ledger(w.rig, 'prepared').length, 0)
  assert.equal(nodeOf(w.rig, 'p/x'), undefined, 'p/x was never compiled')
  assert.equal(nodeOf(w.rig, 'p').kind, 'design')
})

test('a finding back unchanged after it was incorporated escalates review_not_converging', async (t) => {
  const again = { ...GAP, claim: GAP.claim.toUpperCase().replace(/ /g, '  '), start: lineOf(S2, DESIGN_B), end: lineOf(S2, DESIGN_B) }
  const w = world(t, {
    steps: { ...planner(written, settled(['P1', 'incorporated'])), ...probing(1, S1, [GAP]), ...probing(2, S2, [again], { after: S1 }) },
    writes: { 1: S1, 2: S2 },
  })
  const out = await w.run()
  assert.equal(out.outcome, 'stopped')
  assert.deepEqual(escalations(w.rig).map((e) => e.reason), ['review_not_converging'])
  assert.equal(ledger(w.rig, 'prepared').length, 0)
  assert.equal(under(w.rig, 'probe:p:2/').length > 0, true, 'the fixture: round 2 ran')
})

/** The units a narrowed round of `text` after `before` rules, with `axis` asked again on the whole of `section`. */
const reasked = (before, text, axis, section) => {
  const s = sectionsOf(text).find((x) => x.slug === section)
  return [...unitsOn(changedParts(sectionsOf(text), changedRange(before, text))), axis + '@' + section + '~' + s.start + '-' + s.end]
}

test('an ambiguity incorporated by an edit elsewhere is ruled again on its section, not carried, and prepares when the prober finds it answered', async (t) => {
  const w = world(t, {
    steps: {
      ...planner(written, settled(['P1', 'incorporated'])),
      ...probing(1, S1, [AMBIGUITY]), ...probing(2, S2, [], { after: S1, units: reasked(S1, S2, 'ambiguity', 'intent') }),
    },
    writes: { 1: S1, 2: S2 },
  })
  const out = await w.run()
  assert.equal(out.outcome, 'prepared')
  assert.deepEqual(escalations(w.rig), [])
  const second = stepValue(w.rig, 'probe:p:2/record')
  assert.deepEqual(second.findings.filter((f) => f.carried), [], 'no judge re-ruled the ambiguity by carrying it')
  const [prober] = under(w.rig, 'probe:p:2/prober:')
  assert.ok(handed(prober).includes(AMBIGUITY.claim), 'the prober is told the answered ambiguity')
  assert.equal(plannerCalls(w.rig).length, 2)
  assert.equal(ledger(w.rig, 'disposition').length, 1)
  assert.equal(ledger(w.rig, 'prepared').length, 1)
})

test('a settle whose edit states a decision parks the folder before another probe', async (t) => {
  const stating = folderSpec({ design: DESIGN_B, decisions: [['p.D1', 'keep it in memory']] })
  const w = world(t, {
    steps: { ...planner(written, settled(['P1', 'incorporated'])), ...probing(1, S1, [GAP]), ...probing(2, stating, [], { after: S1 }) },
    writes: { 1: S1, 2: stating },
  })
  const out = await w.run()
  assert.equal(out.outcome, 'stopped')
  assert.deepEqual(parks(w.rig).map((e) => e.return), ['needs_decision'])
  assert.equal(under(w.rig, 'probe:p:2/').length, 0, 'no second probe round')
  assert.equal(ledger(w.rig, 'reviewed').length, 1)
  assert.equal(ledger(w.rig, 'prepared').length, 0)
})

test('a gap answered off its lines that the prober still finds goes back to the planner as its own finding, never as carried', async (t) => {
  const S3 = S2.replace(INTENT_NEEDLE, INTENT_NEEDLE + ', the root being the effort')
  const still = { ...GAP_INTENT, claim: 'the root is still never named' }
  const w = world(t, {
    steps: {
      ...planner(written, settled(['P1', 'incorporated']), settled(['P1', 'incorporated'])),
      ...probing(1, S1, [GAP_INTENT]), ...probing(2, S2, [still], { after: S1, units: reasked(S1, S2, 'ambiguity', 'intent') }),
    },
    writes: { 1: S1, 2: S2, 3: S3 },
  })
  const out = await w.run()
  assert.equal(out.outcome, 'prepared', 'a gap-only round, then one returning a gap alone, closes short (R8)')
  const second = stepValue(w.rig, 'probe:p:2/record')
  assert.deepEqual(second.findings.map((f) => f.carried), [false], 'round 2 carries nothing: the prober re-ruled the gap')
  assert.equal(plannerCalls(w.rig).length, 3)
  assert.equal(new Set(ledger(w.rig, 'disposition').map((d) => d.finding)).size, 2, 'the gap found again is a finding of its own round')
  assert.deepEqual(escalations(w.rig), [])
  assert.equal(ledger(w.rig, 'prepared').length, 1)
})

test('a round whose prober returned nothing holds the folder on a role fault and records no round', async (t) => {
  const steps = { ...planner(written), ...probing(1, S1), 'analyst||probe:p:1/prober:1': [hostError] }
  const w = world(t, { steps, writes: { 1: S1 } })
  const out = await w.run()
  assert.equal(out.outcome, 'faulted')
  assert.equal(faults(w.rig, 'role').length, 1)
  assert.equal(faults(w.rig).length, 1)
  assert.equal(ledger(w.rig, 'reviewed').length, 0)
  assert.equal(escalations(w.rig).length, 0)
  assert.equal(ledger(w.rig, 'prepared').length, 0)
})

test('a folder held on a round its prober returned nothing for probes that round again when taken up, never replaying the hold', async (t) => {
  const steps = { ...planner(written), ...probing(1, S1), 'analyst||probe:p:1/prober:1': [hostError] }
  const w = world(t, { steps, writes: { 1: S1 } })
  assert.equal((await w.run()).outcome, 'faulted')
  const again = w.rig.relaunch()
  again.script(probing(1, S1))
  const out = await planFolder(playing(again, { 1: S1 }, null), again.xc, { folder: 'p' })
  assert.deepEqual(out, { outcome: 'prepared', survey: null })
  assert.deepEqual(again.calls.map((c) => c.thread.key), ['probe:p:1/prober:1'], 'only the prober that returned nothing is called')
  assert.equal(ledger(again, 'reviewed').length, 1)
  assert.equal(faults(again, 'role').length, 1, 'the hold the first round recorded, and no other')
})

test('a probe that throws rejects planFolder, recording no round', async (t) => {
  const w = world(t, {
    steps: clean(), writes: { 1: S1 }, trap: (call) => call.thread.key === 'probe:p:1/prober:1',
  })
  await assert.rejects(w.run(), /the runner was cut off at probe:p:1\/prober:1/)
  assert.equal(ledger(w.rig, 'reviewed').length, 0)
  assert.equal(ledger(w.rig, 'prepared').length, 0)
})

test('a settle dispatch that fails is a fault on the folder, recording no disposition', async (t) => {
  const w = world(t, { steps: { ...planner(written, hostError), ...probing(1, S1, [GAP]) }, writes: { 1: S1 } })
  const out = await w.run()
  assert.equal(out.outcome, 'faulted')
  assert.equal(faults(w.rig, 'host_error').length, 1)
  assert.equal(ledger(w.rig, 'disposition').length, 0)
  assert.equal(escalations(w.rig).length, 0)
  assert.equal(ledger(w.rig, 'prepared').length, 0)
})

test('a settle that needs a decision parks the folder on its dispatch', async (t) => {
  const asking = { output: { status: 'needs_decision', dispositions: [], text: 'Which of the two readings is meant?' } }
  const w = world(t, { steps: { ...planner(written, asking), ...probing(1, S1, [GAP]) }, writes: { 1: S1 } })
  const out = await w.run()
  assert.equal(out.outcome, 'stopped')
  const stops = parks(w.rig)
  assert.deepEqual(stops.map((e) => e.return), ['needs_decision'])
  assert.equal(stops[0].said, dispatchKey({ node: 'p', role: 'planner', thread: 'planner:p', round: 2 }))
  assert.equal(ledger(w.rig, 'disposition').length, 0)
  assert.equal(ledger(w.rig, 'prepared').length, 0)
})

// ================================================================== preparing

test('a spec compile would refuse goes back to its planner at the check, before any review; the same refusal again escalates spec_refused', async (t) => {
  const refused = folderSpec({ after: ' · after: /nowhere' })
  const w = world(t, { steps: planner(written, written), writes: { 1: refused } })
  const out = await w.run()
  assert.equal(out.outcome, 'stopped')
  assert.equal(messages(w.rig, 'problems').length, 1, 'the planner was told what compile refuses')
  assert.deepEqual(escalations(w.rig).map((e) => e.reason), ['spec_refused'])
  assert.equal(under(w.rig, 'probe:').length, 0, 'no review round was spent on it')
  assert.equal(nodeOf(w.rig, 'p').kind, 'design')
})

test('a folder compiled with nothing beneath it escalates planner_wrote_nothing', async (t) => {
  const empty = folderSpec({ plan: ['- **x** — deferred', '  Later.'] })
  const w = world(t, { steps: clean(empty), writes: { 1: empty } })
  const out = await w.run()
  assert.equal(out.outcome, 'stopped')
  assert.equal(ledger(w.rig, 'prepared').length, 1)
  assert.deepEqual(escalations(w.rig).map((e) => e.reason), ['planner_wrote_nothing'])
})

// ================================================================== answering a request

/** An unknown-ground world whose p is planned already (so `p/x` is its leaf): a request is never surveyed. */
const planned = (t, over = {}) => world(t, { known: false, planned: folderSpec(), ...over })
const request = (kind, text, names = []) => requestOf('p/x', { kind, text, names })

test('a ground request reaches the planner as a request message, and the edit that answers it is reviewed and prepared', async (t) => {
  const answer = folderSpec({ title: 'Add x, returning an empty result for empty input.' })
  const w = planned(t, { steps: clean(answer), writes: { 1: answer } })
  const before = nodeOf(w.rig, 'p/x').seq
  const ask = request('ground', 'What does x return for empty input?', [{ what: 'member', ref: 'x' }])
  const out = await w.run({ request: ask })
  assert.deepEqual(out, { outcome: 'prepared', survey: null })
  const sent = messages(w.rig, 'request')
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].payload, { node: 'p/x', kind: 'ground', names: [{ what: 'member', ref: 'x' }], tried: '', text: ask.text })
  const [call] = plannerCalls(w.rig)
  assert.ok(call.carries.includes(sent[0].seq), 'the first call carries the message')
  assert.ok(call.brief.includes(renderMessage({ msg: 'request', payload: sent[0].payload })))
  assert.equal(under(w.rig, 'survey:').length, 0)
  const reviewed = ledger(w.rig, 'reviewed')
  assert.equal(reviewed.length, 1)
  assert.equal(reviewed[0].hash, hashSpec(answer))
  assert.equal(ledger(w.rig, 'prepared').length, 1)
  assert.ok(nodeOf(w.rig, 'p/x').seq > before, 'p/x has a new revision')
})

test("an answered ground request leaves the asker's thread brief changed, so its next resume carries brief_changed", async (t) => {
  const answer = folderSpec({ title: 'Add x, returning an empty result for empty input.' })
  const producer = { role: 'implementer', schema: 'producer', thread: 'producer:p/x', node: 'p/x' }
  const done = { output: { status: 'done', text: 'finished' } }
  const w = planned(t, { steps: { ...clean(answer), 'implementer|p/x|producer:p/x': [done, done] }, writes: { 1: answer } })
  const open = (rig) => leafBrief(rig.repo, E, 'p/x', { worktree: rig.worktreeOf('p/x'), commands: commandsOf(rig.repo, E) })
  const before = open(w.rig)
  const first = await dispatch(w.rig.ctx, { ...producer, round: 1, threadBrief: before.text, briefParts: before.parts })
  assert.equal(first.status, 'returned')
  const out = await w.run({ request: request('ground', 'What does x return for empty input?') })
  assert.equal(out.outcome, 'prepared')
  const after = open(w.rig)
  assert.notEqual(after.digest, before.digest, 'the answer moved the leaf\'s brief')
  const next = await dispatch(w.rig.ctx, { ...producer, round: 2, threadBrief: after.text, briefParts: after.parts })
  assert.equal(next.status, 'returned')
  const changed = messages(w.rig, 'brief_changed', 'producer:p/x')
  assert.equal(changed.length, 1)
  assert.ok(changed[0].payload.changed.includes('Task'), JSON.stringify(changed[0].payload.changed))
  const call = w.rig.calls.filter((c) => c.role.name === 'implementer').pop()
  assert.ok(call.carries.includes(changed[0].seq), 'the resumed dispatch carries the message')
})

test('a does_not_fit request reaches the planner as a request message, and is reviewed, prepared and compiled into the split', async (t) => {
  const w = planned(t, { steps: clean(SPLIT), writes: { 1: SPLIT } })
  const ask = request('does_not_fit', 'x is two functions: split it into x1 and x2')
  const out = await w.run({ request: ask })
  assert.equal(out.outcome, 'prepared')
  const [call] = plannerCalls(w.rig)
  assert.deepEqual(call.carries, messages(w.rig, 'request').map((m) => m.seq))
  assert.ok(call.brief.includes(ask.text) && call.brief.includes('does_not_fit'))
  assert.equal(ledger(w.rig, 'reviewed').length, 1)
  assert.equal(ledger(w.rig, 'prepared').length, 1)
  assert.equal(liveNode(w.rig, 'p/x1').kind, 'leaf')
  assert.equal(liveNode(w.rig, 'p/x2').kind, 'leaf')
  assert.equal(liveNode(w.rig, 'p/x'), null, 'p/x is retired')
})

const REOPENED = folderSpec({ design: 'A design paragraph the reopened section rewrote, and x still whole.' })
/** A request whose first answer leaves `p/x` as it was asked: the section reopened once in the planner's session. */
const reopening = (t, untouched) => planned(t, {
  steps: { ...planner(written, written), ...probing(1, untouched), ...probing(2, REOPENED, [], { after: untouched }) }, writes: { 1: untouched, 2: REOPENED },
})

test('a replan that leaves the leaf as it was reopens the section its entry cites once, listed priced first, then reports its criterion not met', async (t) => {
  const untouched = folderSpec({ design: 'A design paragraph that says nothing about the split.' })
  const w = reopening(t, untouched)
  const before = nodeOf(w.rig, 'p/x').seq
  const out = await w.run({ request: request('does_not_fit', 'x is two functions: split it') })
  assert.equal(out.outcome, 'stopped')
  const [r] = events(w.rig, 'reopened')
  assert.deepEqual([r.node, r.asker, r.section, r.end, r.checks], ['p', 'p/x', 'Design', 'asked_equal', ['node --test test/x.test.mjs']])
  assert.match(r.text, /^Reopen "Design" of p: .*Price: a draft by the planner, about \$\d+\.\d\d, then a round on new text, .*Should be green after: node --test test\/x\.test\.mjs$/)
  const [sent] = messages(w.rig, 'reopen_section')
  assert.ok(sent.seq > r.seq, 'listed priced before its round is bought')
  assert.deepEqual([sent.payload.section, sent.payload.checks], ['Design', ['node --test test/x.test.mjs']])
  assert.equal(plannerCalls(w.rig).length, 2)
  assert.deepEqual(escalations(w.rig, 'p/x').map((e) => e.reason), ['unmet'], 'past rung 4 the criterion is not met, as for a folder the user wrote')
  assert.equal(nodeOf(w.rig, 'p/x').seq, before, 'the fixture: p/x is as it was')
})

test('a ground request answered without changing the asking leaf reopens the section once, then reports its criterion not met', async (t) => {
  const untouched = folderSpec({ design: 'A design paragraph that answers nothing about x.' })
  const w = reopening(t, untouched)
  const out = await w.run({ request: request('ground', 'What does x return for empty input?') })
  assert.equal(out.outcome, 'stopped')
  assert.equal(events(w.rig, 'reopened').length, 1)
  assert.deepEqual(escalations(w.rig, 'p/x').map((e) => e.reason), ['unmet'])
})

test('an answer that rewrites a task its request does not name is handed back once, and an answer within it goes on', async (t) => {
  const two = (xTitle, yTitle) => folderSpec({ plan: [
    '- **x** — task · lines: 200 · dispatch: producer=sonnet/high · realises: D1 · rigor: tdd · expects: src/x.mjs, test/x.test.mjs', '  ' + xTitle, '  Write x.', '  - [ ] x works — check: `node --test test/x.test.mjs`', '',
    '- **y** — task · lines: 200 · dispatch: producer=sonnet/high · realises: D1 · rigor: tdd · expects: src/y.mjs, test/y.test.mjs', '  ' + yTitle, '  Write y.', '  - [ ] y works — check: `node --test test/y.test.mjs`'] })
  const past = two('Add x, empty for empty input.', 'Add y, rewritten too.')
  const within = two('Add x, empty for empty input.', 'Add y.')
  const w = planned(t, { planned: two('Add x.', 'Add y.'), steps: { ...planner(written, written), ...probing(2, within) }, writes: { 1: past, 2: within } })
  const out = await w.run({ request: request('ground', 'What does x return for empty input?') })
  assert.equal(out.outcome, 'prepared')
  assert.deepEqual(messages(w.rig, 'reaches_past').map((m) => m.payload.past), [['p/y']])
  assert.equal(nodeOf(w.rig, 'p/y').title, 'Add y.')
  assert.equal(nodeOf(w.rig, 'p/x').title, 'Add x, empty for empty input.')
})

test('an answer is measured against the spec as its request found it: a task a review edited since compile, or one that runs after another, is no reach', async (t) => {
  const two = (xTitle, yTitle) => folderSpec({ plan: [
    '- **x** — task · lines: 200 · dispatch: producer=sonnet/high · realises: D1 · rigor: tdd · expects: src/x.mjs, test/x.test.mjs', '  ' + xTitle, '  Write x.', '  - [ ] x works — check: `node --test test/x.test.mjs`', '',
    '- **y** — task · lines: 200 · dispatch: producer=sonnet/high · realises: D1 · after: x · rigor: tdd · expects: src/y.mjs, test/y.test.mjs', '  ' + yTitle, '  Write y.', '  - [ ] y works — check: `node --test test/y.test.mjs`'] })
  const answer = two('Add x, empty for empty input.', 'Add y, as a review settled it.')
  const w = planned(t, { planned: two('Add x.', 'Add y.'), steps: { ...planner(written), ...probing(1, answer) }, writes: { 1: answer } })
  writeFileSync(specFile(w.rig), two('Add x.', 'Add y, as a review settled it.'))
  const out = await w.run({ request: request('ground', 'What does x return for empty input?') })
  assert.equal(out.outcome, 'prepared')
  assert.deepEqual(messages(w.rig, 'reaches_past'), [])
  assert.equal(nodeOf(w.rig, 'p/y').title, 'Add y, as a review settled it.')
})

test('a verify finding on a planner folder is replanned in its own spec and reviewed again', async (t) => {
  const answer = folderSpec({ design: 'A design paragraph that settles the verify finding.' })
  const w = planned(t, { steps: clean(answer), writes: { 1: answer } })
  const before = nodeOf(w.rig, 'p/x').seq
  const was = readSpec(w.rig)
  const held = folderNodes(readTree(w.rig.repo, E), 'p')
  const ask = request('finding', 'the suite fails on the empty input')
  const out = await w.run({ request: ask })
  assert.equal(out.outcome, 'prepared', 'a spec that changed answers a verify finding')
  const [call] = plannerCalls(w.rig)
  sameBrief(call.brief, briefFor(w.rig, { mode: 'answer', spec: was, request: ask, nodes: held }))
  assert.equal(nodeOf(w.rig, 'p/x').seq, before, 'the fixture: p/x is as it was')
  assert.equal(escalations(w.rig, 'p/x').length, 0)
  assert.deepEqual(events(w.rig, 'replanned', (e) => e.node === 'p/x').map((e) => e.reason), ['spec_answered'],
    'the answer clears the leaf: it is measured again against the replanned folder, never routed to the same plan again')
  const reviewed = ledger(w.rig, 'reviewed')
  assert.equal(reviewed.length, 1)
  assert.equal(reviewed[0].hash, approvalState(w.rig.repo, E, 'p').hash)
  assert.equal(ledger(w.rig, 'prepared').length, 1)
})

test('a verify finding answered with neither the leaf nor the spec changed reopens the section, whose new text answers it', async (t) => {
  const w = reopening(t, folderSpec())
  const out = await w.run({ request: request('finding', 'the suite fails on the empty input') })
  assert.equal(out.outcome, 'prepared')
  assert.equal(events(w.rig, 'reopened').length, 1)
  assert.deepEqual(escalations(w.rig, 'p/x'), [])
  assert.deepEqual(events(w.rig, 'replanned', (e) => e.node === 'p/x').map((e) => e.reason), ['spec_answered'])
})

test("a folder parked on the user's question answers no request until they answer: no planner round, no probe round", async (t) => {
  const w = planned(t, { steps: clean(folderSpec()), writes: {} })
  recordAll(w.rig.xc, [parked('p', 'needs_decision', 'Which of two retry rules holds?')])
  const out = await w.run({ request: request('finding', 'the suite fails on the empty input') })
  assert.deepEqual(out, { outcome: 'parked', survey: null })
  assert.deepEqual(plannerCalls(w.rig), [])
  assert.equal(under(w.rig, 'probe:').length, 0)
})

test('a spec_changed park on a planner folder is re-derived from its spec as it stands, and prepared', async (t) => {
  const w = planned(t, { steps: clean(folderSpec()), writes: {} })
  recordAll(w.rig.xc, [parked('p', 'spec_changed', 'the spec changed after work under it was dispatched')])
  assert.equal(readTree(w.rig.repo, E).status.get('p').status, 'parked', 'the fixture: p is parked')
  const was = readSpec(w.rig)
  const held = folderNodes(readTree(w.rig.repo, E), 'p')
  const out = await w.run()
  assert.deepEqual(out, { outcome: 'prepared', survey: null })
  const [call] = plannerCalls(w.rig)
  assert.ok(call.brief.includes('spec_changed'))
  assert.ok(call.brief.includes(was.trim()), 'the prompt holds the spec as it stands')
  sameBrief(call.brief, briefFor(w.rig, { mode: 'write', why: 'spec_changed', spec: was, nodes: held }))
  assert.equal(under(w.rig, 'survey:').length, 0, 'the ground is unknown, and a re-derivation is not surveyed')
  assert.equal(ledger(w.rig, 'prepared').length, 1)
})

// ================================================================== beyond the acceptance lines

test('planner rounds run on from the thread\'s latest round in the execution, and a new plan reviews what changed since the last review', async (t) => {
  // Each answer retitles p/x, so the asking leaf's revision moves: the second invocation has another
  // basis (the same request over the leaf as it now stands), so it is a new plan and not a relaunch.
  const first = folderSpec({ title: 'Add x, first answer to the verify finding.' })
  const second = folderSpec({ title: 'Add x, second answer to the verify finding.' })
  const w = planned(t, { steps: { ...planner(written, written), ...probing(1, first), ...probing(2, second, [], { after: first }) }, writes: { 1: first, 2: second } })
  const ask = request('finding', 'the suite fails')
  const before = nodeOf(w.rig, 'p/x').seq
  assert.equal((await w.run({ request: ask })).outcome, 'prepared')
  const between = nodeOf(w.rig, 'p/x').seq
  assert.ok(between > before, 'the fixture: the first answer moved the asking leaf\'s revision')
  assert.equal((await w.run({ request: ask })).outcome, 'prepared')
  assert.ok(nodeOf(w.rig, 'p/x').seq > between, 'the fixture: so did the second')
  const calls = plannerCalls(w.rig)
  assert.deepEqual(calls.map((c) => c.round), [1, 2])
  assert.equal(calls[1].resume, true, 'the second plan resumes the thread')
  assert.equal(calls[1].thread.session, calls[0].thread.session)
  const scope = stepValue(w.rig, 'probe:p:2/scope')
  assert.equal(scope.full, false, 'the first round of the second plan is narrowed')
  assert.equal(scope.since, stepValue(w.rig, 'probe:p:1/scope').snapshot, "to the text the first plan's review read")
  assert.ok(under(w.rig, 'probe:p:2/').length > 0)
})

test('a failure back after the planner answered its line is reported not met with what was tried, and the planner is not asked again', async (t) => {
  const answer = folderSpec({ title: 'Add x, the answer to its loop.' })
  const w = planned(t, { steps: { ...planner(written), ...probing(1, answer) }, writes: { 1: answer } })
  assert.equal((await w.run({ request: request('failure', 'The fix rounds of p/x did not converge: FIRST') })).outcome, 'prepared', "the planner's first answer stands")
  assert.equal(events(w.rig, 'answered').length, 1)
  const out = await w.run({ request: request('failure', 'The fix rounds of p/x did not converge: SECOND') })
  assert.equal(out.outcome, 'stopped')
  assert.equal(plannerCalls(w.rig).length, 1, 'no planner round answers it again')
  const [unmet] = escalations(w.rig, 'p/x')
  assert.equal(unmet.reason, 'unmet')
  assert.ok(unmet.detail.includes('Evidence: The fix rounds of p/x did not converge: SECOND'), unmet.detail)
  assert.ok(unmet.detail.includes("the planner's edit of the spec of p, The fix rounds of p/x did not converge: FIRST"), unmet.detail)
})

test('a boundary that refuses the round is a program fault on the folder', async (t) => {
  const moved = folderSpec({ design: 'The planner moved the spec under the prober.' })
  const w = world(t, {
    steps: clean(), writes: { 1: S1 },
    trap: (call, rig) => {
      if (call.thread.key === 'probe:p:1/prober:1') putSpec(rig, moved)
      return false
    },
  })
  const out = await w.run()
  assert.equal(out.outcome, 'faulted')
  assert.equal(faults(w.rig, 'program').length, 1)
  assert.equal(ledger(w.rig, 'prepared').length, 0)
})

// ================================================================== relaunch

test('a relaunch mid-review repeats no recorded round', async (t) => {
  const writes = { 1: S1, 2: S2 }
  const steps = { ...planner(written, settled(['P1', 'incorporated'])), ...probing(1, S1, [GAP]), ...probing(2, S2, [], { after: S1 }) }
  const w = world(t, { steps, writes, trap: (call) => call.thread.key === 'probe:p:2/prober:1' })
  await assert.rejects(w.run(), /the runner was cut off at probe:p:2\/prober:1/)
  assert.equal(ledger(w.rig, 'reviewed').length, 1, 'the fixture: round 1 was recorded before the cut')
  const again = w.rig.relaunch()
  const out = await planFolder(playing(again, writes, null), again.xc, { folder: 'p' })
  assert.deepEqual(out, { outcome: 'prepared', survey: null })
  assert.deepEqual(again.calls.map((c) => c.thread.key), ['probe:p:2/prober:1'], 'the relaunch calls only the prober that never returned')
  assert.equal(ledger(again, 'reviewed').length, 2)
  assert.equal(ledger(again, 'disposition').length, 1)
  assert.equal(messages(again, 'findings').length, 1)
  const prepared = ledger(again, 'prepared')
  assert.equal(prepared.length, 1)
  assert.equal(prepared[0].review, stepValue(again, 'probe:p:2/record').return)
})

// ================================================================== proportionality

const ceiling = (rig, amount) => append(rig.repo, E, 'events', [{ kind: 'ceiling', node: '', execution: '', scope: 'folder', unit: 'usd', amount, folder: '', text: 'hold a folder at $' + amount, by: 'session' }])
const holds = (rig) => events(rig, 'item', (e) => e.of === 'hold' && e.node === 'p')

test("a folder whose design passed the user's ceiling is held before the next probe round, by an item naming both numbers", async (t) => {
  const w = world(t, { steps: planner({ ...written, cost_total: 50 }), writes: { 1: S1 } })
  ceiling(w.rig, 10)
  assert.equal((await w.run()).outcome, 'held')
  assert.equal(holds(w.rig).length, 1)
  assert.match(holds(w.rig)[0].text, /\$50\.00 of your \$10\.00/)
  assert.match(holds(w.rig)[0].text, /\d+ tasks wait on it; the other folders go on\./)
  assert.equal(parks(w.rig).length, 0, 'a hold is no park: nothing is cleared to lift it')
  assert.equal(under(w.rig, 'probe:').length, 0, 'no probe round runs past the ceiling')
})

test('with no ceiling on record a design is never held for what it spent', async (t) => {
  const w = world(t, { steps: { ...planner({ ...written, cost_total: 500 }), ...probing(1, S1) }, writes: { 1: S1 } })
  assert.equal((await w.run()).outcome, 'prepared')
  assert.equal(holds(w.rig).length, 0)
})

test('a new ceiling releases the hold and the design goes on where it stood, calling nothing that returned', async (t) => {
  const w = world(t, { steps: { ...planner({ ...written, cost_total: 50 }), ...probing(1, S1) }, writes: { 1: S1 } })
  ceiling(w.rig, 10)
  assert.equal((await w.run()).outcome, 'held')
  const held = holds(w.rig)[0]
  ceiling(w.rig, 100)
  append(w.rig.repo, E, 'events', [{ kind: 'item_closed', node: 'p', execution: '', item: held.seq, by: 'user', why: 'the ceiling changed' }])
  assert.equal((await w.run()).outcome, 'prepared')
  assert.equal(plannerCalls(w.rig).length, 1, 'the planner that returned is not called again')
})

const EDITED_SPEC = folderSpec({ design: DESIGN_A, plan: [
  '- **x** — task · lines: 200 · dispatch: producer=sonnet/high · realises: D1 · rigor: tdd · expects: src/x.mjs, test/x.test.mjs', '  Add x.', '  Write x and its test.',
  '  - [ ] x works — check: `node --test test/x.test.mjs`',
  '- **y** — task · lines: 200 · dispatch: producer=sonnet/high · realises: D1 · rigor: trivial · after: x · expects: src/y.mjs', '  Add y.', '  Write y.',
  '  - [ ] y exists — check: `node -e "process.exit(0)"`',
] })

test("a session's edit of a planner-written folder over its park is scheduled, reviewed, prepared and compiled, and the park cleared", async (t) => {
  const w = world(t, { steps: { ...clean(), ...probing(2, EDITED_SPEC, [], { after: S1 }) }, writes: { 1: S1 } })
  assert.equal((await w.run()).outcome, 'prepared', 'the fixture: p is planned and compiled')
  recordAll(w.rig.xc, [parked('p', 'integration_critical', 'the landed work lacks y')])
  assert.equal(readTree(w.rig.repo, E).status.get('p').status, 'parked')
  const plans = () => schedule(w.rig.xc, {}).launch.filter((l) => l.unit === 'plan' && l.id === 'p')
  assert.deepEqual(plans(), [], 'an unedited park plans nothing')
  putSpec(w.rig, EDITED_SPEC)
  assert.equal(approvalState(w.rig.repo, E, 'p').state, 'edited')
  assert.deepEqual(plans().map((l) => l.why), ['spec_edited'])

  const out = await w.run({ why: 'spec_edited' })
  assert.equal(out.outcome, 'prepared')
  assert.equal(plannerCalls(w.rig).length, 1, 'the planner writes nothing over the edit')
  assert.equal(readSpec(w.rig), EDITED_SPEC, 'the edit stands as written')
  assert.ok(liveNode(w.rig, 'p/y'), 'the edit is compiled')
  assert.equal(approvalState(w.rig.repo, E, 'p').state, 'prepared')
  assert.notEqual(readTree(w.rig.repo, E).status.get('p').status, 'parked', 'the park the edit answers is cleared')
  assert.deepEqual(plans(), [], 'and nothing plans it again')
})

test("a session's edit of a merged planner-written folder that no prober can be briefed with goes to its planner to split, not to the session", async (t) => {
  const huge = EDITED_SPEC.replace(DESIGN_A, DESIGN_A + '\n\n' + 'A design line no reader can hold whole.\n'.repeat(60000))
  const w = world(t, { steps: { ...planner(written, written), ...probing(1, S1), ...probing(3, EDITED_SPEC, [], { after: S1 }) }, writes: { 1: S1, 3: EDITED_SPEC } })
  assert.equal((await w.run()).outcome, 'prepared', 'the fixture: p is planned and compiled')
  append(w.rig.repo, E, 'events', [{ kind: 'merged', node: 'p/x', execution: w.rig.stamp }])
  recordAll(w.rig.xc, [parked('p', 'integration_critical', 'the landed work lacks y')])
  putSpec(w.rig, huge)

  assert.equal((await w.run({ why: 'spec_edited' })).outcome, 'prepared')
  assert.deepEqual(escalations(w.rig), [])
  const sent = messages(w.rig, 'problems')
  assert.deepEqual(sent.map((m) => m.round), [3])
  assert.match(sent[0].payload.problems[0].problem, /bytes and may hold/)
  assert.ok(liveNode(w.rig, 'p/y'), "the planner's split is compiled")
})

test('a folder is planned once at a time whichever unit plans it: while its plan runs the tick plans it no more', async (t) => {
  const asked = []
  let ctx = null
  const plansOf = (tick) => tick.launch.filter((l) => l.unit === 'plan' && l.id === 'p').map((l) => l.why)
  const w = world(t, {
    steps: { ...clean(), ...probing(2, EDITED_SPEC, [], { after: S1 }) }, writes: { 1: S1 },
    trap: (call, rig) => {
      if (call.thread.key === 'probe:p:2/prober:1') {
        asked.push({ planning: plansOf(schedule(rig.xc, { planning: [...ctx.planning.keys()] })), records: plansOf(schedule(rig.xc, {})) })
      }
      return false
    },
  })
  ctx = { ...w.ctx, planning: new Map() }
  assert.equal((await w.run()).outcome, 'prepared', 'the fixture: p is planned and compiled')
  recordAll(w.rig.xc, [parked('p', 'integration_critical', 'the landed work lacks y')])
  putSpec(w.rig, EDITED_SPEC)
  // Called as a review's answer calls it, from no `plan:` unit the tick launched.
  assert.equal((await planFolder(ctx, w.rig.xc, { folder: 'p', why: 'spec_edited' })).outcome, 'prepared')
  assert.deepEqual(asked, [{ planning: [], records: ['spec_edited'] }],
    'mid-plan the records alone read p as edited; the folder its plan holds is planned no more')
  assert.deepEqual([...ctx.planning.keys()], [], 'the plan lets its folder go once it ends')
})

test("the planner reads the user's answer to its own question before the edit is reviewed, and its account is kept", async (t) => {
  const asked = { output: { status: 'needs_decision', text: 'Which?', questions: [] } }
  const read = { output: { state: 'settled', reading: 'y is added after x', open: '', questions: [] } }
  const w = world(t, { steps: { ...planner(asked, read), ...probing(2, EDITED_SPEC) } })
  assert.equal((await w.run()).outcome, 'stopped', 'the fixture: the planner asks')
  const park = parks(w.rig).at(-1)
  append(w.rig.repo, E, 'ledger', [{ kind: 'answered', asked: 1, nodes: ['p'], answers: [{ question: 'Which?', answer: 'Add y after x' }], by: 'user' }])
  putSpec(w.rig, EDITED_SPEC)
  assert.equal((await w.run({ why: 'spec_edited' })).outcome, 'prepared')
  assert.deepEqual(messages(w.rig, 'answered').map((m) => m.payload.answers.map((a) => a.answer)), [['Add y after x']])
  assert.deepEqual(ledger(w.rig, 'answer_read').map((l) => [l.park, l.state, l.reading]), [[park.seq, 'settled', 'y is added after x']])
})

test("a planner's question is answered by the user's recorded words alone, and an answer it reads as not settled parks it again", async (t) => {
  const read = { output: { state: 'not_settled', reading: 'no option was chosen', open: 'one line or two', questions: [] } }
  const w = world(t, { steps: { ...planner(written, read), ...probing(1, S1) }, writes: { 1: S1 } })
  assert.equal((await w.run()).outcome, 'prepared', 'the fixture: p is planned and compiled')
  const said = events(w.rig, 'dispatched', (e) => e.role === 'planner').at(-1).dispatch
  recordAll(w.rig.xc, [parked('p', 'needs_decision', 'Which?', said)])
  putSpec(w.rig, EDITED_SPEC)
  const plans = () => schedule(w.rig.xc, {}).launch.filter((l) => l.unit === 'plan' && l.id === 'p')
  assert.deepEqual(plans(), [], "the planner's own edit before it asked answers nothing")
  append(w.rig.repo, E, 'ledger', [{ kind: 'answered', asked: 1, nodes: ['p'], answers: [{ question: 'Which?', answer: 'the first' }], by: 'user' }])
  assert.deepEqual(plans().map((l) => l.why), ['spec_edited'])
  assert.equal((await w.run({ why: 'spec_edited' })).outcome, 'stopped')
  assert.equal(parks(w.rig).length, 2, 'the asker parks again on the answer it read')
  assert.match(parks(w.rig).at(-1).question, /one line or two/)
  assert.deepEqual(plans(), [], 'and nothing plans it again until the user answers that')
})

test("a planner's own contract_changed or premise_mismatch park is answered by the user's recorded words, never by the planner's edits before it", async (t) => {
  const w = world(t, { steps: clean(), writes: { 1: S1 } })
  assert.equal((await w.run()).outcome, 'prepared', 'the fixture: p is planned and compiled')
  const said = events(w.rig, 'dispatched', (e) => e.role === 'planner').at(-1).dispatch
  putSpec(w.rig, EDITED_SPEC)
  const plans = () => schedule(w.rig.xc, {}).launch.filter((l) => l.unit === 'plan' && l.id === 'p').map((l) => l.why)
  for (const ret of ['contract_changed', 'premise_mismatch']) {
    recordAll(w.rig.xc, [parked('p', ret, '', said)])
    assert.deepEqual(plans(), [], ret)
  }
  append(w.rig.repo, E, 'ledger', [{ kind: 'answered', asked: 1, nodes: ['p'], answers: [{ question: '', answer: 'keep the premise' }], by: 'user' }])
  assert.deepEqual(plans(), ['spec_edited'])
})

test("an answer the session carries into the parent as a decision for the asker goes to its planner with the decision, never to the session", async (t) => {
  const read = { output: { state: 'settled', reading: 'one line per wish', open: '', questions: [] } }
  const carried = EDITED_SPEC.replace('realises: D1 · rigor: trivial', 'realises: D1, D2 · rigor: trivial')
  const w = world(t, { steps: { ...planner(written, read, written), ...probing(1, S1), ...probing(3, carried, [], { after: S1 }) }, writes: { 1: S1, 3: carried } })
  assert.equal((await w.run()).outcome, 'prepared', 'the fixture: p is planned and compiled')
  const said = events(w.rig, 'dispatched', (e) => e.role === 'planner').at(-1).dispatch
  putSpec(w.rig, EDITED_SPEC)
  recordAll(w.rig.xc, [parked('p', 'needs_decision', 'Which?', said)])
  append(w.rig.repo, E, 'ledger', [{ kind: 'answered', asked: 1, nodes: ['p'], answers: [{ question: 'Which?', answer: 'One line' }], by: 'user' }])
  writeFileSync(specPath(w.rig.repo, E, '.'), rootSpec()
    .replace('| D1 | do it | rule R1: asked for |', '| D1 | do it | rule R1: asked for |\n| D2 | one line | rule R1: asked for |')
    .replace('author: planner', 'author: planner · realises: D2'))
  assert.equal(recordApproval(w.rig.repo, E, '.').ok, true)
  assert.equal(compileEffort(w.rig.repo, E).ok, true)
  assert.notEqual(readTree(w.rig.repo, E).status.get('p').status, 'parked', 'the fixture: the compile releases the answered park')
  assert.deepEqual(schedule(w.rig.xc, {}).launch.filter((l) => l.unit === 'plan' && l.id === 'p').map((l) => l.why), ['spec_edited'])

  assert.equal((await w.run({ why: 'spec_edited' })).outcome, 'prepared')
  assert.deepEqual(escalations(w.rig), [])
  assert.deepEqual(messages(w.rig, 'answered').map((m) => m.payload.answers.map((a) => a.answer)), [['One line']], 'the asker reads the answer')
  assert.match(renderMessage(messages(w.rig, 'problems')[0]), /D2 \(one line\)/, 'and is handed the decision to realise')
})

test('an edited planner spec whose gate is open is prepared and compiled once its plan stop is retried, with no review again', async (t) => {
  const w = world(t, { steps: clean(), writes: { 1: S1 } })
  assert.equal((await w.run()).outcome, 'prepared', 'the fixture: p is planned and compiled')
  putSpec(w.rig, EDITED_SPEC)
  assert.equal(recordReviewed(w.rig.repo, E, 'p', { complete: true }).ok, true)
  recordAll(w.rig.xc, [escalated('p', 'review_not_converging', 'open I1')])
  const plans = () => schedule(w.rig.xc, {}).launch.filter((l) => l.unit === 'plan' && l.id === 'p')
  assert.deepEqual(plans(), [], 'the stop waits for the session')
  append(w.rig.repo, E, 'events', [{ kind: 'replanned', execution: w.rig.stamp, ...retryOf(readTree(w.rig.repo, E), 'p', 'session') }])
  assert.deepEqual(plans().map((l) => l.why), ['spec_edited'], 'the retry plans the edit again')

  const probesBefore = under(w.rig, 'probe:').length
  const out = await w.run({ why: 'spec_edited' })
  assert.equal(out.outcome, 'prepared')
  assert.equal(under(w.rig, 'probe:').length, probesBefore, 'the open gate is not reviewed again')
  assert.equal(plannerCalls(w.rig).length, 1)
  assert.ok(liveNode(w.rig, 'p/y'), 'the edit is compiled')
  assert.equal(approvalState(w.rig.repo, E, 'p').state, 'prepared')
})

test('a relaunch resumes the plan of an edit that the plan itself has since edited, rather than starting another', async (t) => {
  const w = world(t, { steps: { ...clean(), ...probing(2, EDITED_SPEC, [], { after: S1 }) }, writes: { 1: S1 } })
  assert.equal((await w.run()).outcome, 'prepared', 'the fixture: p is planned and compiled')
  recordAll(w.rig.xc, [parked('p', 'integration_critical', 'the landed work lacks y')])
  const tree = readTree(w.rig.repo, E)
  const key = editedPlanKey('p', stoppedAt(tree.events, 'p'))
  w.rig.xc.log.append('step', { key, value: 2 })
  putSpec(w.rig, EDITED_SPEC)
  assert.deepEqual(schedule(w.rig.xc, {}).launch.filter((l) => l.unit === 'plan').map((l) => l.why), ['spec_edited'],
    'the plan a dead run left is launched again')
  assert.equal((await w.run({ why: 'spec_edited' })).outcome, 'prepared')
  const plans = w.rig.log.entries().filter((e) => e.kind === 'step' && e.key.startsWith('plan:p:edited:'))
  assert.deepEqual(plans.map((e) => e.key), [key], 'its journaled start is reused: the same plan, at its round')
  assert.ok(stepValue(w.rig, 'probe:p:2/scope'), 'it runs at the round it journaled')
})

const EDITED_TWICE = EDITED_SPEC.replace('  Write y.', '  Write y, and say why.')

/** p planned, then edited by the session over a park with its gate open on the edit, so its plan prepares it with no dispatch. */
async function editedOnce(t) {
  const w = world(t, { steps: clean(), writes: { 1: S1 } })
  assert.equal((await w.run()).outcome, 'prepared', 'the fixture: p is planned and compiled')
  recordAll(w.rig.xc, [parked('p', 'integration_critical', 'the landed work lacks y')])
  putSpec(w.rig, EDITED_SPEC)
  assert.equal(recordReviewed(w.rig.repo, E, 'p', { complete: true }).ok, true)
  assert.equal((await w.run({ why: 'spec_edited' })).outcome, 'prepared', 'the fixture: the first edit is prepared at once')
  assert.equal(plannerCalls(w.rig).length, 1, 'the fixture: the first edit dispatched nothing')
  recordAll(w.rig.xc, [parked('p', 'integration_critical', 'y says nothing of why')])
  putSpec(w.rig, EDITED_TWICE)
  assert.equal(recordReviewed(w.rig.repo, E, 'p', { complete: true }).ok, true)
  return w
}
const planStarts = (rig) => rig.log.entries().filter((e) => e.kind === 'step' && e.key.startsWith('plan:p:'))

test("a second edit's plan starts past the round the first edit's plan journaled at, and prepares the text it was handed", async (t) => {
  const w = await editedOnce(t)
  assert.equal((await w.run({ why: 'spec_edited' })).outcome, 'prepared')
  assert.equal(approvalState(w.rig.repo, E, 'p').state, 'prepared', "the second edit is prepared, not the first edit's preparation replayed")
  const rounds = planStarts(w.rig).map((e) => e.value)
  assert.equal(new Set(rounds).size, rounds.length, 'every plan of p starts on a round of its own: ' + rounds.join(', '))
})

test("a plan journaled on a round an earlier plan already used replays none of that plan's steps", async (t) => {
  const w = await editedOnce(t)
  const tree = readTree(w.rig.repo, E)
  const first = planStarts(w.rig).at(-1)
  w.rig.xc.log.append('step', { key: editedPlanKey('p', stoppedAt(tree.events, 'p')), value: first.value })
  assert.equal((await w.run({ why: 'spec_edited' })).outcome, 'prepared')
  assert.equal(approvalState(w.rig.repo, E, 'p').state, 'prepared', 'the edit as it stands is prepared')
  assert.equal(ledger(w.rig, 'prepared').at(-1).hash, hashSpec(EDITED_TWICE))
})

test("a second edit under no new stop, after the first edit's plan compiled, is a plan of its own that records its outcome", async (t) => {
  const w = world(t, { steps: clean(), writes: { 1: S1 } })
  assert.equal((await w.run()).outcome, 'prepared', 'the fixture: p is planned and compiled')
  recordAll(w.rig.xc, [parked('p', 'integration_critical', 'the landed work lacks y')])
  putSpec(w.rig, EDITED_SPEC)
  assert.equal(recordReviewed(w.rig.repo, E, 'p', { complete: true }).ok, true)
  assert.equal((await w.run({ why: 'spec_edited' })).outcome, 'prepared', 'the fixture: the first edit is prepared and its park released')
  // The re-spec route: the session edits the prepared folder again with no park over it, and relaunches.
  putSpec(w.rig, EDITED_TWICE)
  assert.equal(recordReviewed(w.rig.repo, E, 'p', { complete: true }).ok, true)
  assert.deepEqual(schedule(w.rig.xc, {}).launch.filter((l) => l.unit === 'plan' && l.id === 'p').map((l) => l.why), ['spec_edited'])
  const before = lastMinted(w.rig.repo, E)
  assert.equal((await w.run({ why: 'spec_edited' })).outcome, 'prepared')
  assert.ok(lastMinted(w.rig.repo, E) > before, 'the plan records what it did, never replaying the first edit\'s plan')
  assert.equal(ledger(w.rig, 'prepared').at(-1).hash, hashSpec(EDITED_TWICE), 'the second edit is what is prepared')
  assert.equal(approvalState(w.rig.repo, E, 'p').state, 'prepared')
  assert.equal(new Set(planStarts(w.rig).map((e) => e.key)).size, planStarts(w.rig).length, 'each edit has a plan key of its own')
})

test('a unit that settles with nothing recorded is a program fault, taken up once more and then held for the run, and the tick loop yields to timers', async (t) => {
  const w = world(t, { steps: clean(), writes: { 1: S1 } })
  assert.equal((await w.run()).outcome, 'prepared', 'the fixture: p is planned and compiled')
  recordAll(w.rig.xc, [parked('p', 'integration_critical', 'the landed work lacks y')])
  putSpec(w.rig, EDITED_SPEC)
  const calls = []
  // Each unit settles at once and records nothing; a relaunch past the sixth throws, so a loop that spins ends on that fault.
  const idleUnit = (name) => async (ctx, xc, args) => {
    calls.push(name + ':' + (args.folder || args.id || args.target))
    if (calls.length > 6) throw new Error('launched again on the records it settled on')
    return { outcome: name === 'runLeaf' ? 'stopped' : 'prepared', survey: null }
  }
  const units = Object.fromEntries(['planFolder', 'runLeaf', 'mergeUnit', 'reviewUnit'].map((n) => [n, idleUnit(n)]))
  let ticked = false
  setTimeout(() => { ticked = true }, 0)
  const seen = { notes: [], leaves: new Map(), reviews: [], reviewsLost: [], surveysLost: [], drift: [], failed: [], stopped: '' }
  await runUnits(w.ctx, w.rig.xc, {}, {}, seen, units)
  assert.equal(calls.filter((c) => c === 'planFolder:p').length, 2, 'the plan of the edit ran once more after its first fault: ' + calls.join(', '))
  assert.ok(calls.every((c) => calls.filter((x) => x === c).length <= 2), 'no unit ran a third time: ' + calls.join(', '))
  assert.ok(seen.notes.some((n) => n.startsWith('plan:p settled with nothing recorded')), seen.notes.join('\n'))
  assert.ok(ticked, 'a timer ran before the loop ended')
  // P5: a livelock is the plugin's defect, held on a fault the coverage lists, never a question for the user.
  const faults = w.rig.log.entries().filter((e) => e.kind === 'fault' && e.node === 'p')
  assert.deepEqual(faults.map((f) => [f.channel, f.detail]), [['program', 'settled with nothing recorded'], ['program', 'settled with nothing recorded']])
  assert.equal(readTree(w.rig.repo, E).events.filter((e) => e.kind === 'escalated' && e.node === 'p').length, 0, 'nothing asks the user')
})

test('a unit that settles waiting (requeued, routed, paused) is no fault, and is launched again', async (t) => {
  const w = world(t, { steps: clean(), writes: { 1: S1 } })
  assert.equal((await w.run()).outcome, 'prepared', 'the fixture: p is planned and compiled')
  recordAll(w.rig.xc, [parked('p', 'integration_critical', 'the landed work lacks y')])
  putSpec(w.rig, EDITED_SPEC)
  const plans = ['requeue', 'prepared', 'prepared']
  let planned = 0
  const settles = (outcome) => async () => ({ outcome, survey: null })
  const units = {
    planFolder: async () => {
      planned += 1
      if (planned > plans.length) throw new Error('launched again')
      return { outcome: plans[planned - 1], survey: null }
    },
    runLeaf: settles('stopped'), mergeUnit: settles('done'), reviewUnit: settles('reviewed'),
  }
  const seen = { notes: [], leaves: new Map(), reviews: [], reviewsLost: [], surveysLost: [], drift: [], failed: [], stopped: '' }
  await runUnits(w.ctx, w.rig.xc, {}, {}, seen, units)
  assert.equal(planned, 3, 'the requeued plan ran again, and once more after its first fault: ' + seen.notes.join(' | '))
  const faults = w.rig.log.entries().filter((e) => e.kind === 'fault' && e.node === 'p')
  assert.deepEqual(faults.map((f) => f.detail), ['settled with nothing recorded', 'settled with nothing recorded'], 'only the plans that waited on nothing')
})

test("a unit whose git hung past its ceiling holds its node on a git_hung stop, never a program fault", async (t) => {
  const w = world(t, { steps: clean(), writes: { 1: S1 } })
  assert.equal((await w.run()).outcome, 'prepared', 'the fixture: p is planned and compiled')
  recordAll(w.rig.xc, [parked('p', 'integration_critical', 'the landed work lacks y')])
  putSpec(w.rig, EDITED_SPEC)
  const hangs = async () => { throw new GitHung(['merge', 'x'], 1) }
  const units = { planFolder: hangs, runLeaf: hangs, mergeUnit: hangs, reviewUnit: hangs }
  const seen = { notes: [], leaves: new Map(), reviews: [], reviewsLost: [], surveysLost: [], drift: [], failed: [], stopped: '' }
  await runUnits(w.ctx, w.rig.xc, {}, {}, seen, units)
  const faults = w.rig.log.entries().filter((e) => e.kind === 'fault' && e.node === 'p')
  assert.deepEqual(faults.map((f) => f.channel), ['git_hung'], JSON.stringify(faults))
})

test("a folder finding's answer by its planner's own edit holds the tasks it writes to the finding's mutation checks", async (t) => {
  const answer = folderSpec({ plan: [
    '- **x** — task · lines: 200 · dispatch: producer=sonnet/high · realises: D1 · rigor: tdd · expects: src/x.mjs, test/x.test.mjs', '  Add x.', '  Write x and its test.', '  - [ ] x works — check: `node --test test/x.test.mjs`', '',
    '- **x-guard** — task · lines: 200 · dispatch: producer=sonnet/high · realises: D1 · rigor: tests-only · expects: test/x-guard.test.mjs', '  Guard x', '  Pin x.', '  - [ ] the guard fails under the break — check: `node --test test/x-guard.test.mjs`'] })
  const w = planned(t, { steps: clean(answer), writes: { 1: answer } })
  const m = { file: 'src/x.mjs', find: 'a', replace: 'b', expect_failing: ['test/x-guard.test.mjs'] }
  const ask = requestOf('p', { kind: 'finding', asker: 'folder', at: 'd9', names: [{ what: 'file', ref: 'src/x.mjs' }], checks: [], mutations: [m], text: 'x is unpinned' })
  assert.equal((await w.run({ request: ask })).outcome, 'prepared')
  const tree = readTree(w.rig.repo, E)
  assert.deepEqual(events(w.rig, 'held_to').map((e) => e.tasks.map((x) => x.id)), [['p/x-guard']])
  assert.deepEqual(mutationsOf(tree.nodes, tree.events, 'p/x-guard'), [m])
  assert.deepEqual(mutationsOf(tree.nodes, tree.events, 'p/x'), [], 'a task the answer left as it was is not held')
})
