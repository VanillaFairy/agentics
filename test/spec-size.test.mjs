// A spec is planned against the size bounds its folder is held to, and refused at its check, before
// any reader is briefed with it: under `split_by_size` its design part and its whole spec, with a
// writer's slack, and the decisions of each task; without that rule, what a model can read.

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

const task = (name, decisions) => '- **' + name + '** — task · realises: ' + decisions.join(', ') + ' · rigor: trivial · role: none\n  Do it.\n  - [ ] it works — check: `true`'
const rows = (n) => Array.from({ length: n }, (_, i) => '- **D' + (i + 1) + '** — decision ' + (i + 1) + '.').join('\n')
const withDecisions = (n, plan) => body('Root', plan).replace('## Decisions\n', '## Decisions\n\n' + rows(n) + '\n')
const ids = (n) => Array.from({ length: n }, (_, i) => 'D' + (i + 1))
const decisionProblems = (repo) => checkFolder(repo, E, '.').problems.map((p) => p.problem).filter((p) => /realises at most/.test(p))

test('a task realises at most task_decisions decisions under split_by_size', (t) => {
  const most = num('task_decisions')
  const fits = world(t, { '.': withDecisions(most, task('a', ids(most))) })
  assert.deepEqual(decisionProblems(fits), [])
  const over = world(t, { '.': withDecisions(most + 1, task('a', ids(most + 1))) })
  assert.deepEqual(decisionProblems(over), ['task a realises ' + (most + 1) + ' decisions, and one task realises at most ' + most + ': split it into tasks that realise fewer each'])
})

test('a folder approved before split_by_size bounds no task by its decisions', (t) => {
  const most = num('task_decisions')
  const repo = world(t, { '.': withDecisions(most + 1, task('a', ids(most + 1))) })
  ledger(repo, [{ kind: 'approved', folder: '.', hash: 'h', decisions: [], by: 'user', rules: ['goal_forms', 'decision_sources'] }])
  assert.deepEqual(decisionProblems(repo), [])
})
