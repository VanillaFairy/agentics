// A spec is planned against the size bounds its folder is held to, and refused at its check, before
// any reader is briefed with it: under `split_by_size` its design part and its whole spec, with a
// writer's slack, and without that rule what a model can read; under `task_size` the lines each task
// is expected to change; under `task_tier` the producer tier each task of the planner's states.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { append } from '../lib/ledger.mjs'
import { num } from '../lib/numbers.mjs'
import { PART_BYTES, WINDOW_BYTES } from '../lib/roles.mjs'
import { checkFolder } from '../lib/spec.mjs'
import { specPath } from '../lib/store.mjs'

const E = 'e'
const body = (title, plan, design = '') => ['# ' + title, '', '## Intent', '', 'Why.', '', '## Decisions', '', '## Design', '', design, '',
  '## Plan', '', plan, '', '## Open questions', '', '## Evidence', ''].join('\n')
const sub = (name) => '- **' + name + '** — sub-effort\n  Do ' + name + '.'
const DESIGN = num('design_bytes')
const SPEC = num('spec_bytes')
const SLACK = num('bound_slack')

function world(t, specs, files = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'agentics-spec-size-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const write = (path, text) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  for (const [id, text] of Object.entries(specs)) write(specPath(repo, E, id), text)
  for (const [rel, text] of Object.entries(files)) write(join(dirname(specPath(repo, E, '.')), rel), text)
  return repo
}

const ledger = (repo, lines) => assert.equal(append(repo, E, 'ledger', lines).ok, true)
const sizeProblems = (repo, folder) => checkFolder(repo, E, folder).problems.map((p) => p.problem).filter((p) => p.includes('too big'))
const designPart = (bytes) => body('Root', '', 'x'.repeat(bytes - Buffer.byteLength(body('Root', '', ''))))
/** A Plan of `bytes` that parses as tasks: what a planner writes, not design. */
const planOf = (bytes) => {
  const one = (i) => '- **t' + i + '** — task · rigor: trivial · role: none\n  Do ' + 'w'.repeat(80) + '.\n  - [ ] it works — check: `true`'
  const out = []
  for (let i = 1; Buffer.byteLength(out.join('\n')) < bytes; i++) out.push(one(i))
  return out.join('\n')
}

test('a design part past its bound is a folder too big to plan as one, naming the split into sub-efforts', (t) => {
  const repo = world(t, { '.': designPart(Math.ceil(DESIGN * (1 + SLACK)) + 100) })
  const [problem, ...rest] = sizeProblems(repo, '.')
  assert.match(problem, new RegExp('a folder is planned as one up to ' + DESIGN + ': the folder is too big to plan as one, so split it into sub-efforts'))
  assert.deepEqual(rest, [])
})

test('a writer may pass a bound by its slack: past the bound and within the slack is no problem', (t) => {
  const repo = world(t, { '.': designPart(DESIGN + Math.floor((DESIGN * SLACK) / 2)) })
  assert.deepEqual(sizeProblems(repo, '.'), [])
})

test('a plan past the spec bound is refused with a small design part, naming task promotion and sub-efforts', (t) => {
  const repo = world(t, { '.': body('Root', planOf(Math.ceil(SPEC * (1 + SLACK)) + 100), 'Small.') })
  const [problem, ...rest] = sizeProblems(repo, '.')
  assert.match(problem, new RegExp('a plan stays one folder up to ' + SPEC + ': the work is too big, so split it: give tasks specs of their own \\(task promotion\\), or move entries into sub-efforts'))
  assert.deepEqual(rest, [])
})

test('the whole spec is measured as a prober reads it, with the text it links to in the store', (t) => {
  const repo = world(t, { '.': body('Root', '', 'See [the rest](design/rest.md).') }, { 'design/rest.md': 'x'.repeat(Math.ceil(SPEC * (1 + SLACK)) + 1) })
  assert.match(sizeProblems(repo, '.').join(), /a plan stays one folder up to/)
})

test('once work has merged under a folder its plan is past splitting, so its size refuses nothing', (t) => {
  const repo = world(t, { '.': body('Root', sub('a')), a: body('a', '', 'x'.repeat(PART_BYTES + 1)) })
  assert.equal(append(repo, E, 'events', [{ kind: 'merged', node: 'a/t', into: 'b', merged_sha: 's', head_sha: 's' }]).ok, true)
  assert.deepEqual(sizeProblems(repo, 'a'), [])
})

test('a folder approved before split_by_size is held only to what a model can read', (t) => {
  const approvedBefore = (bytes) => {
    const repo = world(t, { '.': designPart(bytes) })
    ledger(repo, [{ kind: 'approved', folder: '.', hash: 'h', decisions: [], by: 'user', rules: ['goal_forms', 'decision_sources'] }])
    return sizeProblems(repo, '.')
  }
  assert.deepEqual(approvedBefore(PART_BYTES + 1), [], 'past the read budget a part is planned to hold')
  assert.match(approvedBefore(WINDOW_BYTES + 1).join(), new RegExp('no model can read more than ' + WINDOW_BYTES))
})

test("the user's word to keep a folder whole lifts split_by_size from it, and leaves the window", (t) => {
  const kept = (bytes) => {
    const repo = world(t, { '.': designPart(bytes) })
    ledger(repo, [{ kind: 'kept_whole', folder: '.', hash: 'h', by: 'user' }])
    return sizeProblems(repo, '.')
  }
  assert.deepEqual(kept(Math.max(DESIGN * 2, PART_BYTES + 1)), [])
  assert.match(kept(WINDOW_BYTES + 1).join(), /no model can read more than/)
})

const FLOOR = num('task_lines_floor')
const CEILING = num('task_lines_ceiling')
/** A task entry: its `lines` (none when null), what it waits on, its rigor and role. */
const task = (name, lines, { after = [], rigor = 'trivial', role = 'none', producer = '' } = {}) => '- **' + name + '** — task' +
  (after.length ? ' · after: ' + after.join(', ') : '') + ' · rigor: ' + rigor + ' · role: ' + role + (lines === null ? '' : ' · lines: ' + lines) +
  (producer ? ' · dispatch: producer=' + producer : '') +
  '\n  Do ' + name + '.\n  - [ ] it works — check: `true`'
const sizeOf = (repo) => checkFolder(repo, E, '.').problems.map((p) => p.problem).filter((p) => /lines|states no size/.test(p))
const small = FLOOR - 1

test('a small task its neighbour alone waits on is sent back to be merged with it; a task past the ceiling, to be split', (t) => {
  const chain = world(t, { '.': body('Root', [task('a', small), task('b', small, { after: ['a'] })].join('\n')) })
  assert.deepEqual(sizeOf(chain).map((p) => p.split(':')[0]), ['tasks a (' + small + ' lines) and b (' + small + ' lines) are one chain'])
  const big = world(t, { '.': body('Root', task('a', CEILING * 2)) })
  assert.match(sizeOf(big).join(), new RegExp('task a is expected to change ' + CEILING * 2 + ' lines, and a task changes at most ' + CEILING + ': split it'))
})

test("independent tasks, a chain that would pass the ceiling, a red and its green, and a verify task are never merged", (t) => {
  const apart = world(t, { '.': body('Root', [task('a', small), task('b', small)].join('\n')) })
  assert.deepEqual(sizeOf(apart), [], 'neither waits on the other: they run side by side')
  const shared = world(t, { '.': body('Root', [task('a', small), task('b', small, { after: ['a'] }), task('c', small, { after: ['a'] })].join('\n')) })
  assert.deepEqual(sizeOf(shared), [], 'two tasks wait on a: merging one would hold the other')
  const path = world(t, { '.': body('Root', [task('a', small), task('b', small, { after: ['a'] }), '- **s** — sub-effort · after: /a\n  Do s.'].join('\n')) })
  assert.deepEqual(sizeOf(path), [], 'a plan waits on a by its path')
  const full = world(t, { '.': body('Root', [task('a', CEILING - 1), task('b', small, { after: ['a'] })].join('\n')) })
  assert.deepEqual(sizeOf(full), [], 'merged they would pass the ceiling')
  const pair = world(t, { '.': body('Root', [task('r', small, { rigor: 'tdd-pair', role: 'red' }), task('g', small, { after: ['r'], rigor: 'tdd-pair', role: 'green' })].join('\n')) })
  assert.deepEqual(sizeOf(pair), [], 'a red and its green have separate judges')
  const probe = world(t, { '.': body('Root', [task('a', small), task('v', 0, { after: ['a'], rigor: 'verify' })].join('\n')) })
  assert.deepEqual(sizeOf(probe), [], 'a verify task changes nothing, and its failure is a finding, not a fix round of its neighbour')
})

test('a task the planner wrote states its size under task_size; one the user wrote may', (t) => {
  const repo = world(t, { '.': body('Root', [task('a', null), '- **s** — sub-effort · author: planner\n  Do s.'].join('\n')), s: body('S', task('b', null)) })
  assert.deepEqual(sizeOf(repo), [])
  assert.deepEqual(checkFolder(repo, E, 's').problems.map((p) => p.problem).filter((p) => /states no size/.test(p)),
    ['task b states no size: write `lines: <n>`, the lines its change is expected to add and delete'])
})

test('a folder approved before task_size, or kept whole on the user\'s word, is held to no task size', (t) => {
  const plan = body('Root', [task('a', null), task('b', small, { after: ['a'] }), task('c', CEILING * 2, { after: ['b'] })].join('\n'))
  const before = world(t, { '.': plan })
  ledger(before, [{ kind: 'approved', folder: '.', hash: 'h', decisions: [], by: 'user', rules: ['goal_forms', 'decision_sources', 'split_by_size'] }])
  assert.deepEqual(sizeOf(before), [])
  const kept = world(t, { '.': plan })
  ledger(kept, [{ kind: 'kept_whole', folder: '.', hash: 'h', by: 'user' }])
  assert.deepEqual(sizeOf(kept), [])
})

const tierOf = (repo, folder) => checkFolder(repo, E, folder).problems.map((p) => p.problem).filter((p) => /producer tier/.test(p))

test('a task the planner wrote states its producer tier under task_tier; one the user wrote may', (t) => {
  const plan = (producer) => body('S', [task('b', small, { producer }), task('c', small, { producer: 'opus/high' })].join('\n'))
  const repo = world(t, { '.': body('Root', [task('a', small), '- **s** — sub-effort · author: planner\n  Do s.'].join('\n')), s: plan('') })
  assert.deepEqual(tierOf(repo, '.'), [])
  assert.deepEqual(tierOf(repo, 's'), ['task b states no producer tier: write `dispatch: producer=<model>/<effort>`, the model and effort its work asks of its producer'])
  const stated = world(t, { '.': body('Root', '- **s** — sub-effort · author: planner\n  Do s.'), s: plan('haiku/low') })
  assert.deepEqual(tierOf(stated, 's'), [])
})

test('a folder approved before task_tier, or kept whole on the user\'s word, is held to no producer tier', (t) => {
  const specs = { '.': body('Root', '- **s** — sub-effort · author: planner\n  Do s.'), s: body('S', task('b', small)) }
  const before = world(t, specs)
  ledger(before, [{ kind: 'prepared', folder: 's', hash: 'h', review: 'r', by: 'planner', rules: ['goal_forms', 'decision_sources', 'split_by_size', 'task_size'] }])
  assert.deepEqual(tierOf(before, 's'), [])
  const kept = world(t, specs)
  ledger(kept, [{ kind: 'kept_whole', folder: 's', hash: 'h', by: 'user' }])
  assert.deepEqual(tierOf(kept, 's'), [])
})
