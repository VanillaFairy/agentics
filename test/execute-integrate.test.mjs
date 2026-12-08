// test/execute-integrate.test.mjs — lib/programs/execute/integrate.mjs: the units of the execute
// program that merge, rule, gate and review, over the execution rig (real git, the real
// measurement, a scripted runner).
//
// What is pinned here:
//
//   mergeUnit   the batch's outcome and lists passed through; a consumer the landing reached is
//               marked and nobody is asked; an approved leaf marked since it opened is read once
//               before it merges, in its worktree (a read that stands merges it and is not asked
//               again, `gone` parks it `contract_drift` and keeps it out, a retry of that park reads
//               again on the approval it kept, the user's accept of it merges it unread until a
//               later mark, a failed read holds it);
//               a leaf failing alone gets its failures; a batch that cannot run stops its target;
//               a killed batch is reset and merged again; a refusal is a `program` fault on the target
//   gateUnit    a refusal is a `program` fault on the target
//   reviewUnit  the gate first (a failing one escalates the composite unreviewed, a review that is
//               not earned is `not_earned`); one fresh read-only reviewer in the folder's worktree,
//               handed the spec, the span and its units; the claims recorded with `said` its
//               dispatch; a critical parks through folder-review; a dispatch that failed is a fault
//               on the folder and a lost check, taken up again in its own session by a relaunch
//
// Every claim is read from the records (`rig.log.entries()`, `readTree(…).status`) and from
// `rig.calls`. Expected heads, record paths, tiers and permissions are computed.
//
// Design: docs/DESIGN.md#merging, docs/DESIGN.md#the-suite-gate, docs/DESIGN.md#executors-and-review,
// docs/DESIGN.md#landing-and-drift.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { closeItem, openQuestion } from '../lib/answers.mjs'
import { ensureIntegration, ensureLeaf } from '../lib/integration.mjs'
import { ACCEPT } from '../lib/items.mjs'
import { releaseRecord, retryOf } from '../lib/keys.mjs'
import { append } from '../lib/ledger.mjs'
import { readOnlyPermissions } from '../lib/permissions.mjs'
import { loadRole } from '../lib/roles.mjs'
import { issuedUnits, schemaOf } from '../lib/schemas.mjs'
import { parseSpec } from '../lib/spec.mjs'
import { dispatchKey, nodeKey, posix, readJson, specPath } from '../lib/store.mjs'
import { TIERS } from '../lib/tiers.mjs'
import { readTree } from '../lib/tree.mjs'
import { briefRoomOf, programContext } from '../lib/programs/common.mjs'
import { gateUnit, mergeUnit, reviewUnit } from '../lib/programs/execute/integrate.mjs'
import { executionRig } from './harness/program-rig.mjs'

// merge-batch and the gate measure through `node --test` grandchildren, which refuse to run under
// the test runner's marker; the rig does not clear it.
delete process.env.NODE_TEST_CONTEXT

const SLOW = { timeout: 120_000 }

// ================================================================== specs

const FILLER = ['## Open questions', '', '## Evidence', '', 'None yet.', '']

/** A root or folder spec: `decisions` is [[id, text]], `plan` the Plan section's entries. */
const specOf = (title, decisions, plan) => [
  '# ' + title, '',
  '## Intent', '', title + '.', '',
  '## Decisions', '', '| id | decision | why |', '|---|---|---|',
  ...decisions.map(([id, text]) => `| ${id} | ${text} | rule R1: Callers need it. |`), '',
  '## Design', '', 'As the plan says.', '',
  '## Plan', '', ...plan, '',
  ...FILLER,
].join('\n')

/** One plan task. It expects its check file unless `criteria` is given. */
function task(name, { realises = 'D1', rigor = 'trivial', after = '', provides = '', consumes = '', expects = null, criteria = null } = {}) {
  const own = expects ?? [`src/${name}.mjs`, `test/${name}.test.mjs`]
  const fields = [
    'task', 'realises: ' + realises, ...(after ? ['after: ' + after] : []), ...(provides ? ['provides: ' + provides] : []),
    ...(consumes ? ['consumes: ' + consumes] : []), 'rigor: ' + rigor, ...(own.length ? ['expects: ' + own.join(', ')] : []),
  ]
  const cs = criteria ?? [`${name} works — check: \`node --test test/${name}.test.mjs\``]
  return [`- **${name}** — ${fields.join(' · ')}`, `  Do ${name}`, ...cs.map((c) => `  - [ ] ${c}`)].join('\n')
}
const subEffort = (name, realises) => `- **${name}** — sub-effort · realises: ${realises}\n  Folder ${name}`

/** Drift: p provides api, a writes src/api.mjs without providing it, b consumes api. */
const DRIFT_SPEC = specOf('Drift', [['D1', 'The api is stable.']], [
  task('p', { provides: 'api (src/api.mjs)', expects: ['src/api.mjs', 'test/p.test.mjs'] }),
  task('a', { after: 'p', expects: ['src/api.mjs', 'test/a.test.mjs'] }),
  task('b', { after: 'p', consumes: 'api' }),
])

/** Two leaves a and b; b's second criterion is the user's. */
const AB_SPEC = specOf('Two leaves', [['D1', 'a is there.'], ['D2', 'b is there.']], [
  task('a', { realises: 'D1' }),
  task('b', { realises: 'D2', criteria: ['b works — check: `node --test test/b.test.mjs`', 'HUMAN: b reads well'] }),
])

const subSpec = (leaves) => specOf('Folder c', [['c.D1', 'c holds.']], leaves)
/** A root with a leaf y and a sub-folder c whose only child is a trivial leaf k. */
const TRIVIAL_FOLDER = {
  '.': specOf('Root', [['D1', 'y is there.'], ['D2', 'c is there.']], [task('y', { realises: 'D1' }), subEffort('c', 'D2')]),
  c: subSpec([task('k', { realises: 'D2, c.D1' })]),
}
/** A root whose only entry is a sub-folder c whose only child is a verify leaf v. */
const VERIFY_FOLDER = {
  '.': specOf('Root', [['D1', 'c is there.']], [subEffort('c', 'D1')]),
  c: subSpec([task('v', { realises: 'D1, c.D1', rigor: 'verify', expects: [], criteria: ['v holds — check: `node --test test/add.test.mjs`'] })]),
}

const SPLIT = {
  suite: 'node --test --test-reporter=spec', suite_fast: 'node --test --test-reporter=spec test/add.test.mjs',
  test_one: 'node --test --test-reporter=spec {file}', absent: { build: true, typecheck: true, lint: true },
}
const BIG_TEST = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../../src/add.mjs'\n" +
  "test('adds big', () => assert.equal(add(2, 2), 4))\n"
const BREAK_BIG = 'export const add = (a, b) => (a === 2 && b === 2 ? 5 : a + b)\n'

// ================================================================== a world to work in

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim()
const same = (a, b) => String(a).replace(/\\/g, '/') === String(b).replace(/\\/g, '/')
const kinds = (rig, kind) => rig.log.entries().filter((e) => e.kind === kind)
const statusOf = (rig, id) => readTree(rig.repo, rig.effort).status.get(id).status
const rootHead = (rig) => rig.git('rev-parse', 'refs/heads/' + rig.branchOf('.'))
const call = (rig, i = 0) => rig.calls[i]
const dispatchedOf = (rig, role) => kinds(rig, 'dispatched').filter((e) => e.role === role)

function commitIn(worktree, files, subject) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(worktree, path)), { recursive: true })
    writeFileSync(join(worktree, path), text)
  }
  git(worktree, 'add', '-A')
  git(worktree, 'commit', '-q', '-m', subject)
  return git(worktree, 'rev-parse', 'HEAD')
}

/** Stand in for leaf-open: the leaf's branch and worktree, cut from the root, and its round 1. */
function openLeaf(rig, id) {
  const made = ensureLeaf(rig.repo, rig.effort, id, { from: rootHead(rig), parentBranch: rig.branchOf('.') })
  assert.equal(made.ok, true, made.error)
  rig.log.append('dispatched', {
    node: id, dispatch: dispatchKey({ node: id, role: 'implementer', thread: 'producer:' + id, round: 1 }),
    round: 1, thread: 'producer:' + id, role: 'implementer',
  })
  return made
}

/** A leaf opened and its change committed: `{id, head_sha, worktree, branch}`. */
function readyLeaf(rig, id, files, subject = 'Change ' + id) {
  const open = openLeaf(rig, id)
  return { id, worktree: open.worktree, branch: open.branch, head_sha: commitIn(open.worktree, files, subject) }
}

const approve = (rig, leaf) => rig.log.append('approved', { node: leaf.id, head_sha: leaf.head_sha, review_rounds: 1, at_integration: false })
const handed = (...leaves) => leaves.map((l) => ({ id: l.id, head_sha: l.head_sha }))

const rulerKey = (thread, node = '.') => `ruler|${node}|${thread}`
const ruling = (node, kind, why = 'because ' + node, question = '') => ({ node, ruling: kind, why, question: kind === 'affected' ? (question || 'Does ' + node + ' still hold?') : question })
const rulings = (...list) => ({ output: { rulings: list } })
const REVIEW_EMPTY = { units: [], findings: [], fix_rulings: [], claims: [], notes: '' }
const claim = (text, kind = 'met') => ({
  claim: text, ruling: kind, evidence: 'src/x.mjs:1', failure_scenario: ['under', 'over', 'deviates'].includes(kind) ? 'a caller of ' + text + ' breaks' : '',
})
const reviewed = (claims, findings = []) => ({ output: { ...REVIEW_EMPTY, claims, findings } })
const CRITICAL = { id: 'F1', severity: 'critical', claim: 'the pair breaks', evidence: 'src/a.mjs:1', failure_scenario: 'a and b disagree' }

/** The drift world: a merged into the root reaches b, which consumes the api a changed. */
function driftWorld(t) {
  const rig = executionRig(t, { spec: DRIFT_SPEC })
  const a = readyLeaf(rig, 'a', { 'src/api.mjs': 'export const api = 2\n' }, 'Change the api')
  return { rig, a, merge: (extra = {}) => mergeUnit(rig.ctx, rig.xc, { target: '.', children: handed(a), ...extra }) }
}

// ================================================================== the merge unit: marks, and the read before a merge

test('a merge marks the consumer it reached and asks nobody: no ruler, no park, no replan', SLOW, async (t) => {
  const w = driftWorld(t)
  const pre = rootHead(w.rig)
  const out = await w.merge()

  assert.equal(out.outcome, 'done')
  assert.deepEqual(out.merged.map((m) => m.id), ['a'])
  assert.deepEqual(out.marks, [{ node: 'b', contract: 'api', files_n: 1 }])
  assert.deepEqual(kinds(w.rig, 'marked').map((m) => [m.node, m.source, m.files, m.ranges]), [['b', 'merge', ['src/api.mjs'], [[pre, rootHead(w.rig)]]]])
  assert.equal(w.rig.calls.length, 0, 'no dispatch')
  assert.deepEqual(out.rebase, [])
  assert.equal(kinds(w.rig, 'parked').length, 0)
  assert.equal(statusOf(w.rig, 'b'), 'planned')
})

/** The world after a merged and marked b, with b approved on its own branch: `b` the leaf, `merge` its merge. */
async function markedApproved(t) {
  const w = driftWorld(t)
  await w.merge()
  const b = readyLeaf(w.rig, 'b', { 'src/b.mjs': 'export const b = () => 1\n' }, 'Change b')
  approve(w.rig, b)
  return { ...w, b, mergeB: () => mergeUnit(w.rig.ctx, w.rig.xc, { target: '.', children: handed(b) }) }
}
const READ_B = rulerKey('ruler:read:' + nodeKey('b') + ':*', 'b')
const read = (state, what = '') => ({ output: { rulings: [{ node: 'b', state, why: 'because', what }] } })

test("an approved leaf marked since it opened is read once before it merges, in its worktree, on the read's own thread", SLOW, async (t) => {
  const w = await markedApproved(t)
  w.rig.script({ [READ_B]: [read('stands')] })
  const out = await w.mergeB()

  assert.deepEqual(out.merged.map((m) => m.id), ['b'])
  assert.equal(w.rig.calls.length, 1)
  const c = call(w.rig)
  assert.equal(c.role.name, 'ruler')
  assert.deepEqual(c.schema, schemaOf('ruler_read'))
  assert.ok(same(c.cwd, resolve(w.b.worktree)), 'the reader works in the leaf\'s tree')
  assert.match(c.brief, /^- src\/api\.mjs \(\+1 -\d\)/m, 'the changed file with its counts')
  assert.deepEqual(kinds(w.rig, 'read').map((r) => [r.node, r.at, r.state, r.head_sha, r.said]), [['b', 'merge', 'stands', w.b.head_sha, c.dispatch]])

  const again = await mergeUnit(w.rig.ctx, w.rig.xc, { target: '.', children: handed(w.b) })
  assert.equal(w.rig.calls.length, 1, 'a read that stands is not asked again')
  assert.equal(again.outcome, 'done')
})

test('a read before merge that finds the premise gone parks the leaf contract_drift and keeps it out of the batch', SLOW, async (t) => {
  const w = await markedApproved(t)
  w.rig.script({ [READ_B]: [read('gone', 'api.load no longer exists')] })
  const out = await w.mergeB()

  assert.deepEqual(out.merged, [])
  assert.deepEqual(out.read_held, ['b'])
  const parks = kinds(w.rig, 'parked')
  assert.deepEqual(parks.map((p) => [p.node, p.return]), [['b', 'contract_drift']])
  assert.match(parks[0].question, /api\.load no longer exists/)
})

test('a retry of a contract_drift park reads again: gone again parks again, a read that stands merges on the approval kept', SLOW, async (t) => {
  const w = await markedApproved(t)
  const retry = () => w.rig.log.append('replanned', retryOf(readTree(w.rig.repo, w.rig.effort), 'b', 'session'))
  w.rig.script({ [READ_B]: [read('gone', 'api.load no longer exists')] })
  await w.mergeB()
  retry()
  assert.equal(statusOf(w.rig, 'b'), 'approved', 'the approval stands')

  w.rig.script({ [READ_B]: [read('gone', 'still gone')] })
  const again = await w.mergeB()
  assert.equal(w.rig.calls.length, 2, 'the read is asked again, not replayed')
  assert.deepEqual(again.merged, [])
  assert.deepEqual(kinds(w.rig, 'parked').map((p) => p.return), ['contract_drift', 'contract_drift'])

  retry()
  w.rig.script({ [READ_B]: [read('stands')] })
  const out = await w.mergeB()
  assert.equal(w.rig.calls.length, 3)
  assert.deepEqual(out.merged.map((m) => m.id), ['b'])
  assert.equal(kinds(w.rig, 'dispatched').filter((d) => d.node === 'b' && d.role !== 'ruler').length, 1, 'the leaf does not run again')
})

/** The user's recorded answer `words` to b's latest park, closed through `answers.mjs close`. */
function closeDrift(rig, words) {
  const { asked, token } = openQuestion(rig.repo, rig.effort, { nodes: ['b'] })
  const [answered] = append(rig.repo, rig.effort, 'ledger', { kind: 'answered', asked, nodes: ['b'], answers: [{ question: token + ' Does b stand?', answer: words }], by: 'user' }).seqs
  const item = kinds(rig, 'parked').at(-1).seq
  return { answered, item, out: closeItem(rig.repo, rig.effort, { item, answered }) }
}
const eventsOf = (rig, kind) => readTree(rig.repo, rig.effort).events.filter((e) => e.kind === kind)

test("the user's accept of a contract_drift park is the read's ruling by their word: the leaf merges on its approval, read once", SLOW, async (t) => {
  const w = await markedApproved(t)
  w.rig.script({ [READ_B]: [read('gone', 'api.load no longer exists')] })
  await w.mergeB()

  const { answered, out } = closeDrift(w.rig, ACCEPT)
  assert.equal(out.ok, true, JSON.stringify(out.error))
  const last = eventsOf(w.rig, 'read').at(-1)
  assert.deepEqual([last.state, last.by, last.answered, last.marks], ['stands', 'user', answered, eventsOf(w.rig, 'read')[0].marks])
  assert.equal(statusOf(w.rig, 'b'), 'approved', 'the approval stands')

  const merged = await w.mergeB()
  assert.deepEqual(merged.merged.map((m) => m.id), ['b'])
  assert.equal(w.rig.calls.length, 1, 'the read is not bought again')
})

test("after an accept a later mark owes the read again, and an accept over a mark no read saw is refused", SLOW, async (t) => {
  const w = await markedApproved(t)
  const { node, source, files, ranges, contract } = kinds(w.rig, 'marked')[0]
  const mark = () => w.rig.log.append('marked', { node, source, files, ranges, contract })
  w.rig.script({ [READ_B]: [read('gone', 'api.load no longer exists')] })
  await w.mergeB()
  assert.equal(closeDrift(w.rig, ACCEPT).out.ok, true)

  mark()
  w.rig.script({ [READ_B]: [read('gone', 'gone again')] })
  const again = await w.mergeB()
  assert.equal(w.rig.calls.length, 2, 'the ground moved: the read is owed again')
  assert.deepEqual(again.merged, [])

  mark()
  assert.equal(closeDrift(w.rig, ACCEPT).out.error.kind, 'ground_moved')
})

test('a read before merge that failed holds the leaf on its fault, out of the batch', SLOW, async (t) => {
  const w = await markedApproved(t)
  w.rig.script({ [READ_B]: [{ status: 'failed', cause: 'host_error' }] })
  const out = await w.mergeB()

  assert.deepEqual(out.merged, [])
  assert.deepEqual(kinds(w.rig, 'fault').map((f) => f.node), ['b'])
  assert.equal(kinds(w.rig, 'read').length, 0)
})

test('a merge-batch that cannot run stops its target and rules nothing', SLOW, async (t) => {
  const rig = executionRig(t)
  const a = readyLeaf(rig, 'a', { 'src/a.mjs': 'export const a = () => 1\n' })
  const wt = rig.worktreeOf('.')
  rig.git('worktree', 'remove', '--force', wt)
  rig.git('worktree', 'add', '-q', '-b', 'other', wt)
  const out = await mergeUnit(rig.ctx, rig.xc, { target: '.', children: handed(a) })

  assert.equal(out.outcome, 'stopped')
  assert.deepEqual(out.merged, [])
  assert.deepEqual(kinds(rig, 'escalated').map((e) => [e.node, e.reason]), [['.', 'merge_batch_failed']])
  assert.equal(rig.calls.length, 0)
  assert.equal(kinds(rig, 'merged').length, 0)
})

test('a merge the boundary refuses is a program fault on its target', SLOW, async (t) => {
  const rig = executionRig(t)
  const out = await mergeUnit(rig.ctx, rig.xc, { target: 'a', children: [] })

  assert.equal(out.outcome, 'faulted')
  assert.deepEqual(kinds(rig, 'fault').map((f) => [f.node, f.channel]), [['a', 'program']])
  assert.equal(rig.calls.length, 0)
})

// ================================================================== the gate and the integration review

test('a gate the boundary refuses is a program fault on its target', SLOW, async (t) => {
  const rig = executionRig(t)
  const out = await gateUnit(rig.ctx, rig.xc, { target: 'a' })

  assert.equal(out.outcome, 'faulted')
  assert.deepEqual(kinds(rig, 'fault').map((f) => [f.node, f.channel]), [['a', 'program']])
})

test('a failing suite gate escalates the composite unreviewed', SLOW, async (t) => {
  const rig = executionRig(t, { commands: SPLIT, files: { 'test/big/add.test.mjs': BIG_TEST } })
  const wt = rig.worktreeOf('.')
  commitIn(wt, { 'src/add.mjs': BREAK_BIG }, 'Break only the big test')
  const out = await reviewUnit(rig.ctx, rig.xc, { id: '.', where: { base: rig.base_sha, worktree: wt } })

  assert.equal(out.outcome, 'failed')
  assert.equal(out.said, '')
  assert.deepEqual(kinds(rig, 'escalated').map((e) => [e.node, e.reason]), [['.', 'fails_full_suite']])
  assert.equal(rig.calls.length, 0)
  assert.equal(kinds(rig, 'claims').length, 0)
})

/** Two leaves merged into the root without a batch: their files committed in the root's worktree. */
function mergedAB(rig) {
  const wt = rig.worktreeOf('.')
  const pass = (n) => "import { test } from 'node:test'\ntest('" + n + "', () => {})\n"
  const files = { 'src/a.mjs': 'export const a = () => 1\n', 'src/b.mjs': 'export const b = () => 2\n', 'test/a.test.mjs': pass('a'), 'test/b.test.mjs': pass('b') }
  const sha = commitIn(wt, files, 'Work of a and b')
  for (const id of ['a', 'b']) rig.log.append('merged', { node: id, into: rig.branchOf('.'), merged_sha: sha, head_sha: sha })
  return { wt, where: { base: rig.base_sha, worktree: wt }, head: sha, unreviewed: ['a', 'b'] }
}
const abWorld = (t) => {
  const rig = executionRig(t, { spec: AB_SPEC })
  return { rig, ...mergedAB(rig) }
}
const THREAD_ROOT = 'integration:.:1'
const reviewerKey = (thread = THREAD_ROOT, node = '.') => `reviewer|${node}|${thread}`
const review = (w, extra = {}) => reviewUnit(w.rig.ctx, w.rig.xc, { id: '.', where: w.where, unreviewed: w.unreviewed, ...extra })

test("the root's integration review is earned once work merged: claims recorded, said its dispatch", SLOW, async (t) => {
  const w = abWorld(t)
  const claims = [claim('a is there'), claim('b is there')]
  w.rig.script({ [reviewerKey()]: [reviewed(claims)] })
  const out = await review(w)

  assert.equal(out.outcome, 'reviewed')
  assert.equal(out.said, call(w.rig).dispatch)
  const recorded = kinds(w.rig, 'claims')
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].node, '.')
  assert.equal(recorded[0].head_sha, w.head)
  assert.equal(recorded[0].review, 'done')
  assert.deepEqual(recorded[0].claims, claims.map(({ claim: c, ruling: r }) => ({ claim: c, ruling: r })))
  assert.equal(recorded[0].said, out.said)
  assert.equal(kinds(w.rig, 'parked').length, 0)
})

test('a pair that merged on shared paths without a ruling is a unit of the review of the folder where they meet', SLOW, async (t) => {
  const w = abWorld(t)
  w.rig.log.append('overlap', { node: 'a', with: 'b', paths: ['src/a.mjs'], head_sha: w.head })
  w.rig.log.append('overlap', { node: 'b', with: 'a', paths: ['src/a.mjs'], head_sha: w.head })
  w.rig.script({ [reviewerKey()]: [reviewed([claim('a is there'), claim('b is there')])] })
  await review(w)

  assert.ok(call(w.rig).brief.includes('- overlap:a|b: src/a.mjs'), 'handed once per pair, with the paths')
  assert.ok(call(w.rig).brief.split('## The units you rule')[1].includes('- overlap:a|b\n'), 'a unit to rule')
})

test("the integration reviewer is a fresh read-only reviewer in the folder's worktree, handed the spec, the span and its units", SLOW, async (t) => {
  const w = abWorld(t)
  w.rig.script({ [reviewerKey()]: [reviewed([claim('a is there'), claim('b is there')])] })
  await review(w)

  assert.equal(w.rig.calls.length, 1)
  const c = call(w.rig)
  const role = loadRole('reviewer').role
  assert.equal(c.role.name, 'reviewer')
  assert.equal(c.node, '.')
  assert.equal(c.thread.key, THREAD_ROOT)
  assert.equal(c.resume, false)
  assert.equal(same(c.cwd, w.wt), true, 'cwd ' + c.cwd)
  assert.deepEqual(c.permissions, readOnlyPermissions(role))
  assert.deepEqual(c.tier, TIERS.reviewer)
  assert.deepEqual(c.schema, issuedUnits('reviewer', c.schema.properties.units.items.properties.unit.enum))
  for (const key of c.schema.properties.units.items.properties.unit.enum) assert.ok(c.brief.includes(key), 'the brief names ' + key)

  const spec = parseSpec(readFileSync(specPath(w.rig.repo, w.rig.effort, '.'), 'utf8'))
  for (const name of ['Intent', 'Decisions', 'Design', 'Plan']) assert.ok(c.brief.includes(spec.sections[name].body), 'the root spec\'s ' + name)
  assert.ok(c.brief.includes('Its Evidence is at ' + posix(resolve(specPath(w.rig.repo, w.rig.effort, '.')))), 'its Evidence, by absolute path')
  assert.ok(c.brief.includes('git diff ' + w.rig.base_sha + ' ' + w.head), 'the span, base to the gate\'s head')
  const files = git(w.rig.repo, 'diff', '--name-only', w.rig.base_sha, w.head).split('\n').filter(Boolean)
  assert.deepEqual(files.sort(), ['src/a.mjs', 'src/b.mjs', 'test/a.test.mjs', 'test/b.test.mjs'])
  const tree = readTree(w.rig.repo, w.rig.effort)
  const decisions = tree.nodes.get('.').defines.map((d) => d.id)
  assert.deepEqual(decisions, ['D1', 'D2'])
  const units = [...decisions.map((d) => 'decision:' + d), ...files.map((f) => 'file:' + f)]
  const lines = c.brief.split('\n')
  for (const unit of units) assert.ok(lines.includes('- ' + unit), 'a unit line for ' + unit)
  const ruled = c.brief.split('## What a finding names')[0]
  assert.equal(ruled.includes('criterion:'), false, "no criterion is a unit to rule: a check is measured, a HUMAN one is the user's")
  assert.ok(c.brief.split('## What a finding names')[1].includes('- criterion:a#1'), c.brief.split('## What a finding names')[1])
  assert.equal(dispatchedOf(w.rig, 'reviewer')[0].node, '.')
})

test('a critical naming no unit is handed back once to be restated, then goes to the folder author as one request', SLOW, async (t) => {
  const w = abWorld(t)
  const fixed = { ...CRITICAL, remedy: 'code', units: ['criterion:a#1'], check: 'node --test test/a.test.mjs' }
  w.rig.script({ [reviewerKey()]: [reviewed([claim('a is there')], [{ ...CRITICAL, remedy: 'code' }]), reviewed([claim('a is there')], [fixed])] })
  const out = await review(w)

  assert.equal(out.outcome, 'reviewed')
  const calls = dispatchedOf(w.rig, 'reviewer')
  assert.equal(calls.length, 2, 'restated once on the same thread')
  assert.equal(kinds(w.rig, 'claims')[0].said, out.said)
  assert.deepEqual(kinds(w.rig, 'claims')[0].routed, ['F1'])
  assert.equal(kinds(w.rig, 'parked').some((p) => p.return === 'integration_critical'), false)
})

test("a criterion with a check is measured at the integration head and handed to the reviewer as observed, never as a unit", SLOW, async (t) => {
  const w = abWorld(t)
  w.rig.script({ [reviewerKey()]: [reviewed([claim('a is there')])] })
  const out = await review(w, { unreviewed: ['a'] })

  assert.equal(out.outcome, 'reviewed')
  const lines = call(w.rig).brief.split('\n')
  assert.equal(call(w.rig).brief.split('## What a finding names')[0].includes('\n- criterion:'), false)
  assert.ok(lines.includes('- `node --test test/a.test.mjs`: passed'))
  assert.ok(lines.includes('- `node --test test/b.test.mjs`: passed'))
})

test('a second review of a folder is a fresh reviewer on the next integration thread', SLOW, async (t) => {
  const w = abWorld(t)
  w.rig.script({ [reviewerKey()]: [reviewed([claim('a is there')])], [reviewerKey('integration:.:2')]: [reviewed([claim('a is there')])] })
  const first = await review(w)
  assert.equal(first.outcome, 'reviewed')
  commitIn(w.wt, { 'src/c.mjs': 'export const c = () => 3\n' }, 'More work')
  const second = await review(w)

  assert.equal(second.outcome, 'reviewed')
  assert.deepEqual(w.rig.calls.map((c) => c.thread.key), [THREAD_ROOT, 'integration:.:2'])
  assert.equal(w.rig.calls[1].resume, false)
  assert.notEqual(w.rig.calls[1].thread.session, w.rig.calls[0].thread.session)
  assert.equal(kinds(w.rig, 'claims').length, 2)
})

/**
 * The root reviewed once, then its spec re-approved over the same head: the spec file edited and a
 * `replanned` event on the folder, as a re-approval's compile leaves them.
 */
async function respecced(t, { first, findings = [], edit = true, moved = false }) {
  const w = abWorld(t)
  w.rig.script({ [reviewerKey()]: [{ output: { ...reviewed(first, findings).output, units: WHOLE_UNITS.map(clean) } }] })
  assert.equal((await review(w)).outcome, 'reviewed')
  if (moved) commitIn(w.wt, { 'src/c.mjs': 'export const c = () => 3\n' }, 'More work')
  const file = specPath(w.rig.repo, w.rig.effort, '.')
  if (edit) writeFileSync(file, readFileSync(file, 'utf8').replace('As the plan says.', 'As the plan says, and the names are free.'))
  w.rig.log.append('replanned', releaseRecord({ node: '.', reason: 'respecced', by: 'compile' }))
  return w
}
const clean = (unit) => ({ unit, ruling: 'clean', why: 'ruled' })
// Every unit of the root's first review: its decisions, the files its children changed, and the claims its spec makes.
const WHOLE_UNITS = ['decision:D1', 'decision:D2', 'file:src/a.mjs', 'file:src/b.mjs', 'file:test/a.test.mjs', 'file:test/b.test.mjs', 'spec']
const rerun = { output: { ...REVIEW_EMPTY, units: [clean('claim:2'), clean('spec')], claims: [{ ...claim('b is there'), unit: 'claim:2' }] } }
const THREAD_SECOND = 'integration:.:2'
const unitsIn = (brief) => brief.split('## The units you rule')[1].split('\n## ')[0].split('\n').filter((l) => l.startsWith('- '))
const standingIn = (brief) => brief.split('## Rulings that stand')[1].split('\n## ')[0].split('\n').filter((l) => l.startsWith('- '))

test('a spec re-approved over an unchanged head is ruled where it moved: the edit and the claims not passed, every other ruling standing', SLOW, async (t) => {
  const w = await respecced(t, { first: [claim('a is there'), claim('b is there', 'under')] })
  const first = kinds(w.rig, 'claims')[0]
  assert.deepEqual(Object.keys(first.anchors).sort(), [...WHOLE_UNITS].sort(), 'the first review anchored every unit it ruled')
  w.rig.script({ [reviewerKey(THREAD_SECOND)]: [rerun] })
  const out = await review(w)

  assert.equal(out.outcome, 'reviewed')
  const c = w.rig.calls.at(-1)
  assert.equal(c.thread.key, THREAD_SECOND)
  assert.ok(c.brief.includes('and the names are free.'), 'the edit')
  assert.deepEqual(unitsIn(c.brief), ['- spec', '- claim:2'])
  assert.deepEqual(standingIn(c.brief), [...WHOLE_UNITS.filter((u) => u !== 'spec'), 'claim:1'].map((u) => '- ' + u), 'what nothing moved under')
  const [, second] = kinds(w.rig, 'claims')
  assert.deepEqual(second.claims.map((x) => [x.claim, x.ruling]), [['a is there', 'met'], ['b is there', 'met']])
  assert.notEqual(second.anchors.spec, first.anchors.spec, 'the spec ruled again at its new text')
  assert.equal(kinds(w.rig, 'parked').length, 1, 'the first review\'s park is the only one: the later review earned none')
  assert.equal(statusOf(w.rig, '.'), 'integrated')
})

test('a review after work merged rules what moved: its files, the decisions it realises, and every prior claim judged again', SLOW, async (t) => {
  const w = await respecced(t, { first: [claim('a is there'), claim('b is there', 'under')], moved: true, edit: false })
  w.rig.log.append('merged', { node: 'b', into: w.rig.branchOf('.'), merged_sha: w.head, head_sha: w.head })
  const ruled = ['claim:1', 'claim:2', 'file:src/c.mjs', 'decision:D2'].map((unit) => ({ unit, ruling: 'clean', why: 'ruled' }))
  w.rig.script({ [reviewerKey(THREAD_SECOND)]: [{ output: { ...REVIEW_EMPTY, units: ruled, claims: [claim('a is there'), claim('b is there')] } }] })
  const out = await review(w)

  assert.equal(out.outcome, 'reviewed')
  const c = w.rig.calls.at(-1)
  assert.ok(c.brief.includes('## What merged since the last review'))
  assert.equal(c.brief.includes('## The edit to the spec'), false, 'the spec did not change')
  assert.deepEqual(unitsIn(c.brief), ['- decision:D2', '- file:src/c.mjs', '- claim:1', '- claim:2'],
    'the decision b merged since realises, the file that moved, and every prior claim over moved work')
  const second = kinds(w.rig, 'claims').at(-1)
  assert.deepEqual(second.claims.map((x) => [x.claim, x.ruling]), [['a is there', 'met'], ['b is there', 'met']])
  assert.equal(statusOf(w.rig, '.'), 'integrated')
})

test('a critical the last review left open is put to the next for a fix ruling, and parks again until ruled fixed', SLOW, async (t) => {
  for (const [status, parks] of [['not_fixed', 1], ['fixed', 0]]) {
    const w = await respecced(t, { first: [claim('a is there')], findings: [CRITICAL], moved: true, edit: false })
    assert.deepEqual(kinds(w.rig, 'claims')[0].open, [{ id: 'F1', claim: 'the pair breaks', failure_scenario: 'a and b disagree' }])
    const parkedBefore = kinds(w.rig, 'parked').length
    w.rig.script({ [reviewerKey(THREAD_SECOND)]: [{ output: { ...REVIEW_EMPTY, units: [{ unit: 'file:src/c.mjs', ruling: 'clean', why: 'ruled' }], fix_rulings: [{ id: 'F1', status, evidence: 'src/a.mjs:1' }] } }] })
    assert.equal((await review(w)).outcome, 'reviewed', status)

    const c = w.rig.calls.at(-1)
    assert.ok(c.brief.includes('## Blockers the last review left open') && c.brief.includes('F1: the pair breaks — fails: a and b disagree'), status)
    assert.equal(kinds(w.rig, 'parked').length - parkedBefore, parks, status)
    assert.deepEqual(kinds(w.rig, 'claims').at(-1).open.map((o) => o.id), parks ? ['F1'] : [], status)
  }
})

test("the user's answers on the folder reach a narrowed review, the latest per question", SLOW, async (t) => {
  const w = await respecced(t, { first: [claim('a is there')], moved: true, edit: false })
  append(w.rig.repo, w.rig.effort, 'ledger', { kind: 'answered', asked: 1, nodes: ['.'], answers: [{ question: 'Guard every callback?', answer: 'Yes' }] })
  append(w.rig.repo, w.rig.effort, 'ledger', { kind: 'answered', asked: 2, nodes: ['.'], answers: [{ question: 'Guard every callback?', answer: 'No: a throw may crash the game' }] })
  append(w.rig.repo, w.rig.effort, 'ledger', { kind: 'answered', asked: 3, nodes: ['c'], answers: [{ question: 'Another folder?', answer: 'Not this one' }] })
  w.rig.script({ [reviewerKey(THREAD_SECOND)]: [{ output: { ...REVIEW_EMPTY, units: [{ unit: 'file:src/c.mjs', ruling: 'clean', why: 'ruled' }] } }] })
  assert.equal((await review(w)).outcome, 'reviewed')

  const brief = w.rig.calls.at(-1).brief
  assert.ok(brief.includes('Answered: No: a throw may crash the game'))
  assert.equal(brief.includes('Answered: Yes'), false, 'only the latest answer to a question')
  assert.equal(brief.includes('Not this one'), false, "another folder's answer")
})

test('an integration reviewer leaves an approved leaf approved: its dispatch names the folder', SLOW, async (t) => {
  const rig = executionRig(t, { spec: TRIVIAL_FOLDER })
  const y = readyLeaf(rig, 'y', { 'src/y.mjs': 'export const y = () => 1\n' }, 'Add y')
  approve(rig, y)
  const base = rootHead(rig)
  assert.equal(ensureIntegration(rig.repo, rig.effort, 'c', rig.envelope).ok, true)
  const wt = rig.worktreeOf('c')
  const sha = commitIn(wt, { 'src/k.mjs': 'export const k = () => 1\n', 'test/k.test.mjs': "import { test } from 'node:test'\ntest('k', () => {})\n" }, 'Add k')
  rig.log.append('merged', { node: 'c/k', into: rig.branchOf('c'), merged_sha: sha, head_sha: sha })
  rig.script({ [reviewerKey('integration:c:1', 'c')]: [reviewed([claim('k is there')])] })
  assert.equal(statusOf(rig, 'y'), 'approved')
  const out = await reviewUnit(rig.ctx, rig.xc, { id: 'c', where: { base, worktree: wt }, unreviewed: ['c/k'] })

  assert.equal(out.outcome, 'reviewed')
  assert.deepEqual(dispatchedOf(rig, 'reviewer').map((e) => e.node), ['c'])
  assert.equal(statusOf(rig, 'y'), 'approved')
  assert.ok(call(rig).brief.split('\n').includes('- `node --test test/k.test.mjs`: passed'))
})

test("a folder's integration reviewer is handed its sub-efforts' specs and the entries that run after it", SLOW, async (t) => {
  const spec = {
    '.': specOf('Root', [['D1', 'y documents what c ruled.'], ['D2', 'c is there.']], [subEffort('c', 'D2'), task('y', { realises: 'D1', after: 'c' })]),
    c: subSpec([task('k', { realises: 'D2, c.D1' })]),
  }
  const rig = executionRig(t, { spec })
  const base = rootHead(rig)
  assert.equal(ensureIntegration(rig.repo, rig.effort, 'c', rig.envelope).ok, true)
  const wt = rig.worktreeOf('c')
  const sha = commitIn(wt, { 'src/k.mjs': 'export const k = () => 1\n', 'test/k.test.mjs': "import { test } from 'node:test'\ntest('k', () => {})\n" }, 'Add k')
  rig.log.append('merged', { node: 'c/k', into: rig.branchOf('c'), merged_sha: sha, head_sha: sha })
  rig.script({
    [reviewerKey('integration:c:1', 'c')]: [reviewed([claim('k is there')])],
    [reviewerKey()]: [reviewed([claim('c is there')])],
  })
  await reviewUnit(rig.ctx, rig.xc, { id: 'c', where: { base, worktree: wt }, unreviewed: ['c/k'] })
  const later = call(rig).brief.split('## Entries that run after this folder')[1]
  assert.ok(later && later.includes('- y — Do y; realises D1: y documents what c ruled.'), 'y waits on c, so its claims are not c\'s')

  const rootWt = rig.worktreeOf('.')
  const pass = (n) => "import { test } from 'node:test'\ntest('" + n + "', () => {})\n"
  const files = { 'src/k.mjs': 'export const k = () => 1\n', 'test/k.test.mjs': pass('k'), 'src/y.mjs': 'export const y = 1\n', 'test/y.test.mjs': pass('y') }
  const merged = commitIn(rootWt, files, 'Merge c and y')
  for (const node of ['c', 'y']) rig.log.append('merged', { node, into: rig.branchOf('.'), merged_sha: merged, head_sha: merged })
  const out = await reviewUnit(rig.ctx, rig.xc, { id: '.', where: { base: rig.base_sha, worktree: rootWt }, unreviewed: ['c/k', 'y'] })
  assert.equal(out.outcome, 'reviewed', JSON.stringify(out))
  const root = rig.calls.find((c) => c.thread.key === THREAD_ROOT).brief
  const full = specPath(rig.repo, rig.effort, 'c')
  const whole = parseSpec(readFileSync(full, 'utf8'))
  const section = root.split('## The specs of its sub-efforts')[1].split('## The spec, your yardstick')[0]
  assert.ok(section.includes(posix(resolve(full))), "the root's reviewer is given the absolute path of c's full spec")
  for (const name of ['Intent', 'Decisions', 'Plan']) assert.ok(section.includes('## ' + name), name + ' is in the brief')
  assert.ok(section.includes(whole.sections.Plan.body), "c's plan is in the brief whole")
  assert.ok(!section.includes('## Design'), "c's Design is behind the path")
  assert.ok(!section.includes('## Evidence'), "c's Evidence is behind the path")
})

test("a folder whose sub-efforts' specs together pass its reviewer's room is still reviewed, each spec cut to its share", SLOW, async (t) => {
  const names = ['a', 'b', 'c']
  const share = 71_000
  const intent = (name) => Array.from({ length: Math.ceil(share / 1000) }, (_, i) => name + ' intent ' + i + ' ' + 'x'.repeat(980)).join('\n\n')
  const padded = (name) => specOf('Folder ' + name, [[name + '.D1', name + ' holds.']], [task('k' + name, { realises: 'D' + (names.indexOf(name) + 1) + ', ' + name + '.D1' })])
    .replace('## Intent\n\nFolder ' + name + '.', '## Intent\n\n' + intent(name))
  const spec = {
    '.': specOf('Root', names.map((n, i) => ['D' + (i + 1), n + ' is there.']), names.map((n, i) => subEffort(n, 'D' + (i + 1)))),
    ...Object.fromEntries(names.map((n) => [n, padded(n)])),
  }
  const rig = executionRig(t, { spec })
  assert.ok(names.length * share > briefRoomOf('reviewer'), "the fixture: the sub-efforts' specs together pass the reviewer's room")
  const rootWt = rig.worktreeOf('.')
  const pass = (n) => "import { test } from 'node:test'\ntest('" + n + "', () => {})\n"
  const merged = commitIn(rootWt, Object.fromEntries(names.flatMap((n) => [['src/k' + n + '.mjs', 'export const k = 1\n'], ['test/k' + n + '.test.mjs', pass(n)]])), 'Merge a, b and c')
  for (const node of names) rig.log.append('merged', { node, into: rig.branchOf('.'), merged_sha: merged, head_sha: merged })
  rig.script({ [reviewerKey()]: [reviewed(names.map((n) => claim(n + ' is there')))] })
  const out = await reviewUnit(rig.ctx, rig.xc, { id: '.', where: { base: rig.base_sha, worktree: rootWt }, unreviewed: names.map((n) => n + '/k' + n) })

  assert.equal(out.outcome, 'reviewed', JSON.stringify(out))
  const section = call(rig).brief.split('## The specs of its sub-efforts')[1].split('## The spec, your yardstick')[0]
  for (const n of names) {
    assert.ok(section.includes(posix(resolve(specPath(rig.repo, rig.effort, n)))), n + "'s full spec is named")
    assert.ok(section.includes(n + ' intent 0 '), n + "'s spec leads its share")
  }
  assert.match(section, /left out to fit this brief/)
})

test("a sub-folder's integration review is not earned when no child lacked a review and fewer than two met there", SLOW, async (t) => {
  const rig = executionRig(t, { spec: VERIFY_FOLDER })
  const base = rootHead(rig)
  assert.equal(ensureIntegration(rig.repo, rig.effort, 'c', rig.envelope).ok, true)
  const wt = rig.worktreeOf('c')
  const out = await reviewUnit(rig.ctx, rig.xc, { id: 'c', where: { base, worktree: wt }, unreviewed: ['c/v'] })

  assert.equal(out.outcome, 'not_earned')
  assert.equal(out.said, '')
  assert.equal(rig.calls.length, 0, 'no reviewer')
  assert.deepEqual(kinds(rig, 'claims').map((c) => [c.node, c.review]), [['c', 'not_earned']])
})

test('an integration critical parks the folder through folder-review', SLOW, async (t) => {
  const w = abWorld(t)
  w.rig.script({ [reviewerKey()]: [reviewed([claim('a is there'), claim('b is there')], [CRITICAL])] })
  const out = await review(w)

  assert.equal(out.outcome, 'reviewed')
  const parks = kinds(w.rig, 'parked')
  assert.deepEqual(parks.map((p) => [p.node, p.return, p.said]), [['.', 'integration_critical', out.said]])
  assert.equal(out.said, call(w.rig).dispatch)
})

test('an integration review that returned nothing is a fault on the folder and a lost check', SLOW, async (t) => {
  const w = abWorld(t)
  w.rig.script({ [reviewerKey()]: [{ status: 'failed', cause: 'host_error' }] })
  const out = await review(w)

  assert.equal(out.outcome, 'lost')
  assert.equal(out.said, '')
  assert.deepEqual(kinds(w.rig, 'fault').map((f) => [f.node, f.channel]), [['.', 'host_error']])
  assert.equal(kinds(w.rig, 'claims').length, 0)
  assert.equal(kinds(w.rig, 'parked').length, 0)
})

test('a dispatch that failed for any other cause is a role fault on the folder', SLOW, async (t) => {
  const w = abWorld(t)
  w.rig.script({ [reviewerKey()]: [{ status: 'failed', cause: 'schema_failed' }, { status: 'failed', cause: 'schema_failed' }] })
  const out = await review(w)

  assert.equal(out.outcome, 'lost')
  assert.deepEqual(kinds(w.rig, 'fault').map((f) => [f.node, f.channel]), [['.', 'role']])
  assert.equal(kinds(w.rig, 'claims').length, 0)
})

for (const cause of ['checkout', 'watch_failed']) {
  test(`an integration review whose dispatch failed ${cause} is a checkout fault on the folder and a lost check`, SLOW, async (t) => {
    const w = abWorld(t)
    const runAgent = async (call) => ({ status: 'failed', cause, message: 'the host said ' + cause, session: call.thread.session })
    const out = await reviewUnit(programContext({ ...w.rig.ctx, runAgent }), w.rig.xc, { id: '.', where: w.where, unreviewed: w.unreviewed })
    assert.deepEqual([out.outcome, out.said], ['lost', ''])
    assert.deepEqual(kinds(w.rig, 'fault').map((f) => [f.node, f.channel]), [['.', 'checkout']])
    assert.equal(kinds(w.rig, 'claims').length, 0)
  })
}

test('a relaunch takes a lost integration review up again in its own session', SLOW, async (t) => {
  const w = abWorld(t)
  w.rig.script({ [reviewerKey()]: [{ status: 'failed', cause: 'host_error' }] })
  const lost = await review(w)
  assert.equal(lost.outcome, 'lost')
  const first = call(w.rig)

  const again = w.rig.relaunch()
  again.script({ [reviewerKey()]: [reviewed([claim('a is there'), claim('b is there')])] })
  const out = await reviewUnit(again.ctx, again.xc, { id: '.', where: w.where, unreviewed: w.unreviewed })

  assert.equal(out.outcome, 'reviewed')
  assert.equal(again.calls.length, 1)
  const c = call(again)
  assert.equal(c.thread.key, THREAD_ROOT)
  assert.equal(c.resume, true)
  assert.equal(c.thread.session, first.thread.session, 'the first call\'s session')
  assert.equal(kinds(again, 'claims').length, 1)
})

