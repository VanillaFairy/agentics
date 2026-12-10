// test/fast/briefs-execute.test.mjs — pins the prompts the execute program builds: each carries what its
// agent rules or writes from inline, and the same input gives the same text.
//
// Design: docs/DESIGN.md#briefs-and-returns.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  folderNodes, integrationBrief, investigatorBrief, plannerBrief, readBrief, reviewerBrief,
} from '../../lib/briefs/execute.mjs'
import { specBounds } from '../../lib/atomicity.mjs'
import { num } from '../../lib/numbers.mjs'
import { requestOf } from '../../lib/reactions.mjs'
import { WINDOW_BYTES } from '../../lib/roles.mjs'
import { deriveStatus, liveNodes, normalizeNode } from '../../lib/tree.mjs'

const leaf = (extra = {}) => normalizeNode({
  id: 'api/parse', kind: 'leaf', title: 'Parse keys', rigor: 'tdd', expects: ['src/api/parse.js'],
  acceptance: [{ text: 'Key lookup ignores case', check: 'node --test test/parse.test.mjs', decisions: ['D1'] }], ...extra,
})

const review = (extra = {}) => ({
  leaf: leaf(),
  brief: '## Task\n\napi/parse — Parse keys\n',
  span: { base: 'b0b0b0b', head: 'c1c1c1c' },
  producer: { status: 'done_with_concerns', concerns: ['the tokenizer may drop unicode keys'], text: 'Parsed keys through the tokenizer.' },
  units: ['criterion:1', 'file:src/api/parse.js'],
  prior: [],
  ...extra,
})

const blocker = { id: 'F1', severity: 'critical', claim: 'upper-case keys are dropped', evidence: 'src/api/parse.js:30', failure_scenario: 'a key "A" reads as missing', remedy: 'code' }

const PRIOR = [
  { claim: 'configs load', ruling: 'met' }, { claim: 'keys are cased', ruling: 'under' },
  { claim: 'parse is named read', ruling: 'equivalent' }, { claim: 'errors are typed', ruling: 'cant_tell' },
  { claim: 'the key is shorter', ruling: 'accepted' },
]

const rule = (...units) => units.map((unit) => ({ unit, anchor: 'a:' + unit, was: null }))

/** A later review of the folder: its spec edited, claims 2 and 4 open, a file moved since the head the last one judged. */
const narrowed = (extra = {}) => integration({
  spec: '# The api layer\n\n## Intent\n\nConfigs load from disk, case blind.\n',
  diff: '@@ -3,3 +3,3 @@\n-Configs load from disk.\n+Configs load from disk, case blind.',
  last: { head_sha: 'c3c3c3c', claims: PRIOR, open: [{ id: 'F1', claim: 'two loaders race', failure_scenario: 'a config read twice' }] },
  delta: {
    rule: [...rule('claim:2', 'claim:4', 'file:src/api/parse.js'), { unit: 'spec', anchor: 's2', was: { unit: 'spec', anchor: 's1' } }],
    stand: [{ unit: 'file:src/api/types.js', anchor: 'b1' }, { unit: 'decision:D1', anchor: 'd1' }],
  },
  answers: [{ question: 'Are keys case blind?', answer: 'Yes, always.' }],
  ...extra,
})

const integration = (extra = {}) => ({
  folder: { id: 'api', title: 'The api layer', worktree: '/wt/api' },
  spec: '# The api layer\n\n## Intent\n\nConfigs load from disk.\n',
  delta: { rule: rule('decision:D1', 'file:src/api/parse.js', 'file:src/api/types.js', 'spec'), stand: [] },
  span: { base: 'a0a0a0a', head: 'd4d4d4d' },
  caveat: '',
  guidance: '',
  ...extra,
})

/** The bullets a brief lists under `heading`, up to the next heading. */
const listed = (text, heading) => text.split(heading)[1].split('\n## ')[0].split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2))

const consumer = normalizeNode({
  id: 'api/load', kind: 'leaf', title: 'Load configs', intent: 'configs load through the parser', rigor: 'tdd',
  expects: ['src/api/load.js'], reads: ['src/api/parse.js'], consumes: [{ name: 'Parser', paths: ['src/api/parse.js'] }],
  acceptance: [{ text: 'A config file loads', check: 'node --test test/load.test.mjs', decisions: [] }], context: 'Call parse once per file.',
})
const other = normalizeNode({ id: 'ui/show', kind: 'leaf', title: 'Show configs', rigor: 'trivial', expects: ['src/ui/show.js'] })

const read = (extra = {}) => ({
  tasks: [
    {
      id: 'api/load', entry: consumer, notes: ['Work merged into agentics/e1/api touched src/api/parse.js, under contract Parser, which api/load consumes.'],
      decisions: [{ id: 'D1', text: 'Configs load from disk.' }],
      listed: [{ path: 'src/api/parse.js', added: 1, removed: 1, created: false }, { path: 'src/api/types.js', added: 9, removed: 0, created: true }],
      shown: ['src/api/parse.js'], diff: '--- a/src/api/parse.js\n+++ b/src/api/parse.js\n-old parse\n+new parse\n',
    },
    { id: 'ui/show', entry: other, notes: ['The base branch moved under ui/show.'], decisions: [], listed: [{ path: 'src/api/types.js', added: '-', removed: '-', created: false }], shown: [], diff: '' },
  ],
  ...extra,
})

const planner = (extra = {}) => ({
  folder: { id: 'api', title: 'The api layer', intent: 'the api reads configs', spec_path: '/repo/.agentics/e1/api/DESIGN.md', why: 'a fresh sub-effort' },
  mode: 'write',
  spec: '',
  decisions: [{ id: 'D1', text: 'Keys are case-insensitive.' }, { id: 'D2', text: 'Unknown keys are an error.' }],
  findings: [],
  request: null,
  guidance: '',
  ...extra,
})

const probeFinding = (id, severity, section, claim) => ({ id, axis: 'completeness', severity, section, claim, evidence: '@12 "the loader"', start: 12, end: 12 })

const known = (extra = {}) => ({
  build: 'npm run build', typecheck: '', suite: '', suite_fast: '', test_one: '',
  absent: { build: false, typecheck: true, suite: false, suite_fast: false }, ...extra,
})

// ------------------------------------------------------------------ reviewerBrief

test("the reviewer brief carries the leaf's brief and the span to read", () => {
  const text = reviewerBrief(review())
  assert.ok(text.includes('## Task\n\napi/parse — Parse keys'), 'the leaf brief, inline')
  assert.ok(text.includes('git log --reverse -p b0b0b0b..c1c1c1c'))
  assert.ok(text.includes('git diff b0b0b0b c1c1c1c'))
})

test("the producer's concerns come before the rest of its return", () => {
  const text = reviewerBrief(review())
  const concern = text.indexOf('the tokenizer may drop unicode keys')
  assert.ok(concern >= 0)
  assert.ok(text.includes('done_with_concerns'))
  assert.ok(concern < text.indexOf('Parsed keys through the tokenizer.'), 'concerns first')
})

test('a producer with no concerns says so', () => {
  const text = reviewerBrief(review({ producer: { status: 'done', concerns: [], text: 'Done.' } }))
  assert.ok(text.includes('Concerns: (none)'))
  assert.ok(text.includes('Done.'))
})

test('every unit the reviewer rules is listed under its name', () => {
  const units = ['criterion:1', 'criterion:2', 'file:src/api/parse.js', 'approved-case:test/parse.test.mjs#keys ignore case']
  const text = reviewerBrief(review({ units }))
  for (const u of units) assert.ok(text.includes('\n- ' + u + '\n') || text.endsWith('\n- ' + u), u)
})

test('the units whose rulings stand are named apart from those the reviewer rules, and only when there are any', () => {
  const text = reviewerBrief(review({ units: ['file:src/api/parse.js'], standing: ['criterion:1'] }))
  assert.deepEqual(listed(text, '## The units you rule'), ['file:src/api/parse.js'])
  assert.deepEqual(listed(text, '## Rulings that stand'), ['criterion:1'])
  assert.ok(!reviewerBrief(review()).includes('## Rulings that stand'))
})

test("each of the prior round's open blockers is listed by its id, to rule in fix_rulings", () => {
  const second = { ...blocker, id: 'F2', severity: 'major', claim: 'the error names no key' }
  const text = reviewerBrief(review({ prior: [blocker, second] }))
  assert.ok(text.includes('fix_rulings'))
  for (const f of [blocker, second]) assert.ok(text.includes('[' + f.id + '] (' + f.severity + ') ' + f.claim), f.id)
  assert.ok(text.includes('goes wrong when: a key "A" reads as missing'))
})

test('a first round has no prior blockers to rule', () => {
  const text = reviewerBrief(review())
  assert.ok(!text.includes('## Prior blockers'))
  assert.ok(!text.includes('fix_rulings'))
})

test("a yardstick leaf's majors block like criticals", () => {
  assert.ok(reviewerBrief(review({ leaf: leaf({ rigor: 'tdd-pair', role: 'red' }) })).includes('YARDSTICK'))
  assert.ok(reviewerBrief(review({ leaf: leaf({ provides: [{ name: 'Parser', paths: ['src/api/parse.js'] }] }) })).includes('YARDSTICK'))
  assert.ok(!reviewerBrief(review()).includes('YARDSTICK'))
})

test('a leaf review returns no claim rulings', () => {
  assert.ok(reviewerBrief(review()).includes('`claims` is []'))
})

// ------------------------------------------------------------------ integrationBrief

test("the integration brief carries the folder's spec as its yardstick, the merged span and every unit of a first review", () => {
  const input = integration()
  const text = integrationBrief(input)
  assert.ok(text.includes('# The api layer\n\n## Intent\n\nConfigs load from disk.'), 'the spec, inline')
  assert.ok(text.includes('git diff a0a0a0a d4d4d4d'))
  assert.ok(text.includes('/wt/api'))
  assert.deepEqual(listed(text, '## The units you rule'), input.delta.rule.map((r) => r.unit))
  assert.match(text, /`spec` is every claim the spec makes — each success criterion/)
  for (const r of ['met', 'equivalent', 'under', 'over', 'deviates', 'spec_defect', 'cant_tell']) assert.ok(text.includes(r), r)
  for (const h of ['## Rulings that stand', '## The last review', '## What merged since', '## Blockers']) assert.ok(!text.includes(h), h)
})

test('the caveat is in the integration brief only when given', () => {
  const caveat = 'Planned children that did not land: api/cache.'
  assert.ok(integrationBrief(integration({ caveat })).includes(caveat))
  assert.ok(!integrationBrief(integration()).includes('## Caveat'))
})

test("the repository's guidance closes a brief when given", () => {
  const guidance = '## Repository guidance\n\n### CLAUDE.md\n\nroot rules'
  for (const [name, text] of [
    ['integration', integrationBrief(integration({ guidance }))],
    ['read', readBrief({ ...read(), guidance })],
    ['planner', plannerBrief(planner({ guidance }))],
    ['investigator', investigatorBrief({ worktree: '/wt/x', known: known(), guidance })],
  ]) assert.ok(text.trimEnd().endsWith(guidance), name)
})

test('a later review rules only the units its delta rules, the standing ones named apart, with the edit, the last claims and what merged since', () => {
  const input = narrowed()
  const text = integrationBrief(input)
  assert.deepEqual(listed(text, '## The units you rule'), input.delta.rule.map((r) => r.unit))
  assert.deepEqual(listed(text, '## Rulings that stand'), input.delta.stand.map((u) => u.unit))
  assert.ok(text.includes(input.diff), 'the edit')
  assert.match(text, /`spec` is every claim the changed lines make or alter/)
  PRIOR.forEach((c, i) => assert.ok(text.includes('claim:' + (i + 1) + ' [' + c.ruling + '] ' + c.claim), 'claim ' + (i + 1)))
  assert.ok(text.includes('git diff c3c3c3c d4d4d4d'), 'what merged since the head the last review judged')
  assert.ok(text.includes('F1: two loaders race — fails: a config read twice'), 'the blocker it left open')
  assert.ok(text.includes('Answered: Yes, always.'), "the user's word")
})

test("a later review over an unmoved head shows no merge since; one with the spec's edit unkept asks for the claims beyond the last review's", () => {
  const text = integrationBrief(narrowed({ diff: '', last: { head_sha: 'd4d4d4d', claims: PRIOR, open: [] } }))
  assert.ok(!text.includes('## What merged since'))
  assert.ok(!text.includes('## The edit to the spec'))
  assert.match(text, /`spec` is every claim the spec makes that no claim of the last review states/)
})

test('a review that rules no claim-making unit asks for none', () => {
  const text = integrationBrief(integration({ delta: { rule: rule('file:src/api/parse.js'), stand: [{ unit: 'spec', anchor: 's' }] } }))
  assert.match(text, /here none: `claims` is \[\]/)
})

// ------------------------------------------------------------------ readBrief

test("the read carries each task's entry, what it realises, every changed file with its counts, and the change it must see", () => {
  const text = readBrief(read())
  assert.ok(text.includes('ruler_read'))
  for (const s of ['configs load through the parser', 'Call parse once per file.', 'A config file loads — check: `node --test test/load.test.mjs`',
    '- D1: Configs load from disk.', '- src/api/parse.js (+1 -1)', '- src/api/types.js (+9 -0) new', '- src/api/types.js (+- --)',
    'under contract Parser, which api/load consumes', '-old parse\n+new parse']) assert.ok(text.includes(s), s)
  assert.ok(text.includes('## The tasks you rule\n\n- api/load\n- ui/show\n'))
})

// ------------------------------------------------------------------ plannerBrief

test('a planner writing a spec is told the folder, the path, why, and every decision to realise', () => {
  const text = plannerBrief(planner())
  for (const s of ['api', 'The api layer', 'the api reads configs', '/repo/.agentics/e1/api/DESIGN.md', 'a fresh sub-effort',
    'D1: Keys are case-insensitive.', 'D2: Unknown keys are an error.', 'planner_write', 'Decisions row']) assert.ok(text.includes(s), s)
  assert.ok(!text.includes('## The spec as it stands'), 'a new spec has no text yet')
})

test('a planner is told the size bounds its folder is held to', () => {
  const held = plannerBrief(planner({ bounds: specBounds(new Set(['split_by_size', 'task_size'])) }))
  for (const s of ['at most ' + num('spec_bytes') + ' bytes', 'without its Plan at most ' + num('design_bytes') + ' bytes', 'states `lines`',
    'past ' + num('task_lines_ceiling') + ' lines is split', 'under ' + num('task_lines_floor') + ' lines']) assert.ok(held.includes(s), s)
  const before = plannerBrief(planner())
  assert.ok(before.includes('at most ' + WINDOW_BYTES + ' bytes. ') && !before.includes('without its Plan') && !before.includes('`lines`'),
    'a folder approved before the rules is told only what a model can read')
})

test('a planner rewriting a spec is handed its current text', () => {
  const spec = '# The api layer\n\n## Plan\n\n- **parse** — task\n'
  assert.ok(plannerBrief(planner({ spec })).includes(spec.trim()))
})

test('a planner settling a review is handed the spec and every finding by its id', () => {
  const spec = '# The api layer\n\n## Design\n\nThe loader reads files.\n'
  const findings = [probeFinding('P1', 'ambiguity', 'Design', 'the loader\'s encoding is unstated'), probeFinding('P2', 'gap', 'Plan', 'no retry is planned')]
  const text = plannerBrief(planner({ mode: 'settle', spec, findings }))
  assert.ok(text.includes('planner_settle'))
  assert.ok(text.includes(spec.trim()))
  assert.ok(text.includes('[P1] (ambiguity, Design) the loader\'s encoding is unstated'))
  assert.ok(text.includes('[P2] (gap, Plan) no retry is planned'))
  assert.ok(text.includes('incorporated'))
})

test('a planner settling findings that arrive as messages is told so, never that there are none', () => {
  const text = plannerBrief(planner({ mode: 'settle', spec: '# The api layer\n' }))
  assert.ok(text.includes('message after this brief'))
  assert.ok(!text.includes('(none)'))
})

test("a planner answering a producer is handed the spec and the producer's request", () => {
  const spec = '# The api layer\n'
  const request = requestOf('api/parse', { kind: 'premise', names: [{ what: 'file', ref: 'src/enc.js' }], tried: 'read the parser', text: 'Which encoding do config files use?' })
  const text = plannerBrief(planner({ mode: 'answer', spec, request }))
  assert.ok(text.includes('planner_write'))
  for (const s of ['api/parse', 'premise', 'file `src/enc.js`', 'read the parser', 'Which encoding do config files use?', spec.trim()]) assert.ok(text.includes(s), s)
})

test("a planner is handed each node beneath its folder with its derived status, a merged one's head included", () => {
  const list = [{ id: '.', kind: 'composite', title: 'r' }, { id: 'api', kind: 'composite', title: 'api', author: 'planner' },
    { id: 'api/done', kind: 'leaf', title: 'done' }, { id: 'api/new', kind: 'leaf', title: 'new' }, { id: 'web', kind: 'composite', title: 'web' }]
  const nodes = liveNodes(list.map((node, i) => ({ kind: 'node', node, seq: i + 1 })))
  const head = 'ab'.repeat(20)
  const events = [{ kind: 'merged', node: 'api/done', head_sha: head, merged_sha: 'cd'.repeat(20), seq: 9 }]
  const text = plannerBrief(planner({ mode: 'settle', nodes: folderNodes({ nodes, status: deriveStatus(nodes, events) }, 'api') }))
  assert.ok(text.includes('`api/done` (leaf): merged at ' + head.slice(0, 8)), text)
  assert.ok(text.includes('`api/new` (leaf): planned'))
  assert.ok(!text.includes('`web`'), 'a node outside the folder is not its')
})

test('an unknown planner mode is refused', () => {
  assert.throws(() => plannerBrief(planner({ mode: 'review' })), /mode/)
})

// ------------------------------------------------------------------ investigatorBrief

test('the investigator is told the worktree and the commands still to establish', () => {
  const text = investigatorBrief({ worktree: '/wt/investigate', known: known() })
  assert.ok(text.includes('/wt/investigate'))
  assert.ok(text.includes('- build: `npm run build`'), 'an established command')
  assert.ok(text.includes('- typecheck: established absent'), 'an established absence')
  const todo = text.slice(text.indexOf('## To establish'))
  for (const n of ['suite', 'suite_fast', 'test_one']) assert.ok(todo.includes('- ' + n + '\n') || todo.includes('- ' + n), n)
  assert.ok(!todo.includes('- build'), 'an established command is not asked for again')
})

test('with nothing known the investigator establishes every command', () => {
  const text = investigatorBrief({ worktree: '/wt/investigate', known: {} })
  const todo = text.slice(text.indexOf('## To establish'))
  for (const n of ['build', 'typecheck', 'suite', 'suite_fast', 'test_one']) assert.ok(todo.includes('- ' + n), n)
})

// ------------------------------------------------------------------ every brief

test('the same input gives the same text, and the input is left as it was', () => {
  const calls = [
    [reviewerBrief, review({ prior: [blocker] })],
    [integrationBrief, integration({ caveat: 'c' })],
    [integrationBrief, narrowed()],
    [readBrief, read()],
    [plannerBrief, planner({ mode: 'settle', spec: 's', findings: [probeFinding('P1', 'gap', 'Plan', 'x')] })],
    [investigatorBrief, { worktree: '/wt/x', known: known() }],
  ]
  for (const [fn, input] of calls) {
    const before = structuredClone(input)
    const first = fn(input)
    assert.equal(typeof first, 'string', fn.name)
    assert.equal(fn(input), first, fn.name)
    assert.deepEqual(input, before, fn.name + ' left its input as it was')
  }
})

test('the convergence brief names the ruling and its schema, and carries each round sent back with what its producer was told', async () => {
  const { convergenceBrief } = await import('../../lib/briefs/execute.mjs')
  assert.equal(typeof convergenceBrief, 'function')
  const second = { ...blocker, id: 'F2', claim: 'lower-case keys are doubled' }
  const loop = [
    { round: 2, messages: [{ msg: 'findings', payload: { findings: [blocker] } }] },
    { round: 3, messages: [{ msg: 'failures', guard: { kind: 'verification', key: 'suite:src/a.ts:TS2322|suite:tests fail:x', at: 'abcdef0123456789' } }] },
    { round: 4, messages: [{ msg: 'findings', payload: { findings: [second] } }] },
  ]
  const text = convergenceBrief({ leaf: leaf(), loop })
  for (const s of ['api/parse', 'ruler_convergence', 'F1', blocker.claim, 'F2', second.claim, 'verification, at abcdef01', 'src/a.ts:TS2322']) {
    assert.ok(text.includes(s), s)
  }
  assert.ok(text.indexOf(blocker.claim) < text.indexOf('TS2322') && text.indexOf('TS2322') < text.indexOf(second.claim), 'the oldest round first')
  assert.equal(convergenceBrief({ leaf: leaf(), loop }), text, 'the same input gives the same text')
})

test('the convergence brief gives a failures send-back each whole claim, never its guard key cut at the colon', async () => {
  const { convergenceBrief } = await import('../../lib/briefs/execute.mjs')
  const claim = 'src/a.test.ts adds a test no biting mutation names'
  const failures = [{ check: 'mutation', claim, evidence: 'declare a mutation it fails under' }, { check: 'suite', claim: 'the test suite exited non-zero', evidence: '✖ parses x (3ms)' }]
  const key = 'mutation:' + claim + ':|suite:the test suite exited non-zero:parses x'
  const text = convergenceBrief({ leaf: leaf(), loop: [{ round: 2, messages: [{ msg: 'failures', payload: { source: 'verification', failures }, guard: { kind: 'verification', key, at: 'abcdef0123456789' } }] }] })
  assert.ok(text.includes('- [mutation] ' + claim + '\n'), 'the claim ends where the failure ends')
  assert.ok(text.includes('- [suite] the test suite exited non-zero — failed: parses x'), 'what the key names failed is kept')
  assert.equal(text.includes(claim + ':'), false)
})

test('an integration brief names the work agentics did not produce, with its shas', () => {
  const text = integrationBrief({
    folder: { id: 'c', title: 'c' }, spec: '# c', delta: { rule: [{ unit: 'spec', anchor: 's', was: null }], stand: [] }, span: { base: 'b0', head: 'h0' },
    outside: { leaves: [{ id: 'c/a', commits: ['a1a1a1a1a1', 'a2a2a2a2a2'] }], commits: ['s1s1s1s1s1'] },
  })
  assert.ok(text.includes('## Work agentics did not produce'))
  for (const s of ['c/a', 'a1a1a1a1a1', 'a2a2a2a2a2', 's1s1s1s1s1']) assert.ok(text.includes(s), s)
})

test('an integration brief with no outside work has no such section', () => {
  const text = integrationBrief({ folder: { id: 'c', title: 'c' }, spec: '# c', delta: { rule: [], stand: [] }, span: { base: 'b0', head: 'h0' } })
  assert.equal(text.includes('Work agentics did not produce'), false)
  assert.equal(text.includes('merged without a ruling'), false)
})

test('the pairs that merged on shared paths without a ruling are handed to the review where they meet, each a unit to rule', () => {
  const unit = 'overlap:x/a|y/b'
  const text = integrationBrief({
    folder: { id: '.', title: 'root' }, spec: '# root', delta: { rule: [{ unit, anchor: 'a1', was: null }], stand: [] }, span: { base: 'b0', head: 'h0' },
    overlaps: [{ unit, a: 'x/a', b: 'y/b', paths: ['src/shared.js'] }],
  })
  assert.ok(text.includes('- ' + unit + ': src/shared.js'))
  assert.deepEqual(listed(text, '## The units you rule'), [unit])
})

test('an existing test a change rewrote outside what it expected is named to its reviewer as a unit to rule closely', () => {
  for (const text of [reviewerBrief(review({ rewritten: ['test/old.test.mjs'] })), integrationBrief(integration({ rewritten: ['test/old.test.mjs'] }))]) {
    const section = text.slice(text.indexOf('## Existing tests rewritten'))
    assert.ok(text.includes('## Existing tests rewritten'), text)
    assert.ok(section.includes('- file:test/old.test.mjs'), section)
  }
  assert.ok(!reviewerBrief(review()).includes('## Existing tests rewritten'), 'no section when nothing was rewritten')
})

test('the integration brief hands over the majors its leaves were approved with', () => {
  const majors = [{ leaf: 'api/parse', id: 'M1', claim: 'nothing ends the stage', failure_scenario: 'it moves away' }]
  const text = integrationBrief(integration({ majors }))
  assert.ok(text.includes('api/parse') && text.includes('M1') && text.includes('nothing ends the stage') && text.includes('it moves away'))
  assert.ok(!integrationBrief(integration()).includes('approved with'))
})

test('the integration brief names the tasks the run rewrote, so a dropped one is not ruled missing work', () => {
  const recomposed = [{ change: { added: ['api/x'], replaced: [], dropped: ['api/y'] }, check: 'the fit of api/y' }]
  assert.ok(integrationBrief(integration({ recomposed })).includes('- added `api/x`; dropped `api/y`, because the fit of api/y failed with no owner'))
  assert.ok(!integrationBrief(integration()).includes('## Tasks the run rewrote'))
})
