// test/spec.test.mjs — a DESIGN.md read as data: sections, Decisions rows, graded open questions and
// plan entries; the checks that place a spec in its effort; and the hash approval rests on.
//
// Design: docs/DESIGN.md#spec-format.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { append } from '../lib/ledger.mjs'
import { canonical, fnv1a } from '../lib/plan-digest.mjs'
import {
  ENTRY_KEYS, ENTRY_KINDS, GRADES, SECTIONS, checkFolder, checkSpec, citedDesign, contractDefinition, declaredPart, designPart, entryId, hashSpec, parseSpec,
} from '../lib/spec.mjs'
import { specPath } from '../lib/store.mjs'

const CLI = fileURLToPath(new URL('../lib/spec.mjs', import.meta.url))
const FIXTURES = fileURLToPath(new URL('./fixtures/spec/', import.meta.url))
// The working tree may hold the fixtures with CRLF endings (core.autocrlf); the tests build both
// endings from one LF copy on purpose.
const read = (name) => readFileSync(join(FIXTURES, name), 'utf8').replace(/\r\n/g, '\n')
const ROOT = read('root.md')
const SUB = read('sub.md')

/** 1-based number of the first line at or after `from` that contains `needle`. */
function lineOf(text, needle, from = 1) {
  const lines = text.split('\n')
  for (let i = from - 1; i < lines.length; i++) if (lines[i].includes(needle)) return i + 1
  throw new Error('no line contains ' + JSON.stringify(needle))
}

/** 1-based number of the last line that is exactly `## <name>` (the fixture's fence holds an earlier `## Plan`). */
function headingLine(text, name) {
  return text.split('\n').lastIndexOf('## ' + name) + 1
}

/** The text with the first line containing `needle` replaced by `replacement` (one or more lines). */
function swap(text, needle, replacement) {
  const lines = text.split('\n')
  const i = lines.findIndex((l) => l.includes(needle))
  if (i === -1) throw new Error('no line contains ' + JSON.stringify(needle))
  lines.splice(i, 1, ...replacement.split('\n'))
  return lines.join('\n')
}

const AT_ROOT = { folderId: '.', definedAbove: new Set(), authoredBy: 'you' }

/** Every problem the parse and a root-level check find. */
function problemsOf(text, opts = {}) {
  const spec = parseSpec(text, { file: 'DESIGN.md' })
  return [...spec.problems, ...checkSpec(spec, { ...AT_ROOT, ...opts })]
}

/** Some problem sits on `line`, names DESIGN.md, and says `keyword`. */
function refusedAt(problems, line, keyword) {
  assert.ok(problems.some((p) => p.line === line && p.file === 'DESIGN.md' && keyword.test(p.problem)),
    'expected a problem at line ' + line + ' matching ' + keyword + ', got ' + JSON.stringify(problems))
}

const entry = (spec, name) => spec.entries.find((e) => e.name === name)

test('both fixtures are clean: no parse problem, no check problem', () => {
  assert.deepEqual(problemsOf(ROOT), [])
  const sub = parseSpec(SUB, { file: 'DESIGN.md' })
  assert.deepEqual(sub.problems, [])
  assert.deepEqual(checkSpec(sub, { folderId: 'store-layout', definedAbove: new Set(['D1', 'D2', 'D3']), authoredBy: 'you' }), [])
})

test('the title is the first "# " heading, and every section is found at its line', () => {
  const spec = parseSpec(ROOT, { file: 'DESIGN.md' })
  assert.equal(spec.title, 'A readable design loop')
  assert.equal(spec.file, 'DESIGN.md')
  assert.deepEqual(Object.keys(spec.sections), SECTIONS)
  for (const name of SECTIONS) assert.equal(spec.sections[name].line, headingLine(ROOT, name), name)
  assert.match(spec.sections.Intent.body, /^Specs a person reads/)
  assert.match(spec.sections.Design.body, /### Layout/, 'sub-headings are body text')
})

test('a heading or entry inside a fenced block is prose', () => {
  const spec = parseSpec(ROOT, { file: 'DESIGN.md' })
  assert.equal(spec.sections.Plan.line, lineOf(ROOT, '## Plan', lineOf(ROOT, '```text') + 2))
  assert.ok(spec.sections.Plan.line > lineOf(ROOT, '```text') + 3, 'the fenced "## Plan" is not the section')
  assert.equal(entry(spec, 'fenced'), undefined)
  assert.match(spec.sections.Design.body, /not a heading/)
})

test('Decisions rows parse into id, text and why; the header and separator are not rows', () => {
  const spec = parseSpec(ROOT, { file: 'DESIGN.md' })
  assert.deepEqual(spec.decisions.map((d) => d.id), ['D1', 'D2', 'D3'])
  const d1 = spec.decisions[0]
  assert.equal(d1.text, 'Efforts live in `.agentics/<effort>/`.')
  assert.equal(d1.why, 'rule R1: Local, and writable by the pipeline.')
  assert.equal(d1.source, 'rule')
  assert.equal(d1.line, lineOf(ROOT, '| D1 |'))
})

test('a pipe escaped inside a cell stays in the cell', () => {
  const text = swap(ROOT, '| D3 |', '| D3 | Use `a \\| b` as the separator. | It reads well. |')
  const d3 = parseSpec(text, { file: 'DESIGN.md' }).decisions[2]
  assert.equal(d3.text, 'Use `a | b` as the separator.')
  assert.equal(d3.why, 'It reads well.')
})

test('open questions carry one grade each; parked names what reopens it; indented lines continue', () => {
  const spec = parseSpec(ROOT, { file: 'DESIGN.md' })
  assert.deepEqual(spec.questions.map((q) => q.grade), ['blocking', 'parked', 'lookup', 'compost'])
  assert.ok(spec.questions.every((q) => GRADES.includes(q.grade)))
  const parked = spec.questions[1]
  assert.equal(parked.reopens, 'store-layout')
  assert.equal(parked.text, 'The exact shape of the ledger.')
  assert.equal(parked.line, lineOf(ROOT, '**parked'))
  const lookup = spec.questions[2]
  assert.match(lookup.text, /^Does git follow renames/)
  assert.match(lookup.text, /It does with -M\./)
  assert.equal(spec.questions[0].reopens, '')
})

test('plan entries parse name, kind, line, title and context', () => {
  const spec = parseSpec(ROOT, { file: 'DESIGN.md' })
  assert.deepEqual(spec.entries.map((e) => [e.name, e.kind]),
    [['store-layout', 'sub-effort'], ['spec-parser', 'task'], ['spec-impl', 'task'], ['planner-part', 'sub-effort'], ['later', 'deferred'], ['old-idea', 'dropped']])
  assert.ok(spec.entries.every((e) => ENTRY_KINDS.includes(e.kind)))
  const layout = entry(spec, 'store-layout')
  assert.equal(layout.line, lineOf(ROOT, '**store-layout**'))
  assert.equal(layout.title, 'Put every path under .agentics')
  assert.equal(layout.context, 'The store computes every path; nothing else types one.')
  const parser = entry(spec, 'spec-parser')
  assert.equal(parser.title, 'Write the parser\'s tests')
  assert.match(parser.context, /^Each refusal names its line\.\n+A second paragraph of context\.$/)
})

test('fields parse to their types, wrapped "·" lines included', () => {
  const spec = parseSpec(ROOT, { file: 'DESIGN.md' })
  const layout = entry(spec, 'store-layout')
  assert.deepEqual(layout.realises, ['D1'])
  assert.deepEqual(layout.provides, [{ name: 'store-paths', paths: ['lib/store.mjs', 'lib/effort.mjs'] }])
  assert.equal(layout.author, 'you', 'author defaults to you')
  assert.deepEqual(layout.given, ['realises', 'provides'])

  const parser = entry(spec, 'spec-parser')
  assert.deepEqual(parser.realises, ['D2', 'D3'])
  assert.deepEqual(parser.after, ['store-layout'])
  assert.equal(parser.rigor, 'tdd-pair')
  assert.equal(parser.role, 'red')
  assert.deepEqual(parser.expects, ['test/spec.test.mjs'])
  assert.deepEqual(parser.reads, ['lib/store.mjs'], 'backticks around a value are not part of it')
  assert.deepEqual(parser.consumes, [{ name: 'store-paths' }])
  assert.deepEqual(parser.dispatch, { producer: { model: 'sonnet', effort: 'medium' }, reviewer: { model: 'opus', effort: 'medium' } })
  assert.deepEqual(parser.ground, ['docs/DESIGN.md#storage'])
  assert.deepEqual(parser.given, ['realises', 'after', 'rigor', 'role', 'expects', 'reads', 'consumes', 'dispatch', 'ground'])
  for (const e of spec.entries) for (const key of e.given) assert.ok(ENTRY_KEYS.includes(key), key)

  const planner = entry(spec, 'planner-part')
  assert.equal(planner.author, 'planner')
  assert.deepEqual(planner.after, ['spec-parser', '/store-layout'])
  assert.deepEqual(planner.shared, ['package.json'])

  const paths = entry(parseSpec(SUB, { file: 'DESIGN.md' }), 'paths')
  assert.deepEqual(paths.expects, ['lib/store.mjs', 'test/store.test.mjs'])
})

test('criteria carry their check; a HUMAN: criterion keeps its prefix and has no check', () => {
  const parser = entry(parseSpec(ROOT, { file: 'DESIGN.md' }), 'spec-parser')
  assert.equal(parser.criteria.length, 2)
  const [checked, human] = parser.criteria
  assert.equal(checked.text, 'every refusal names a line')
  assert.equal(checked.check, 'node --test test/spec.test.mjs')
  assert.equal(checked.line, lineOf(ROOT, 'every refusal names a line'))
  assert.equal(human.text, 'HUMAN: the messages read well')
  assert.equal(human.check, '')
})

test('CRLF input parses exactly as LF input does, and hashes the same', () => {
  const crlf = ROOT.replace(/\n/g, '\r\n')
  assert.deepEqual(parseSpec(crlf, { file: 'DESIGN.md' }), parseSpec(ROOT, { file: 'DESIGN.md' }))
  assert.equal(hashSpec(crlf), hashSpec(ROOT))
})

test('a byte-order mark changes neither the parse nor the hash', () => {
  const bom = '﻿' + ROOT
  assert.deepEqual(parseSpec(bom, { file: 'DESIGN.md' }), parseSpec(ROOT, { file: 'DESIGN.md' }))
  assert.equal(hashSpec(bom), hashSpec(ROOT))
})

test('the hash is fnv1a over the canonical LF text, and one changed word changes it', () => {
  assert.equal(hashSpec(ROOT), fnv1a(canonical(ROOT)))
  assert.notEqual(hashSpec(ROOT.replace('Local, and writable', 'Local and writable')), hashSpec(ROOT))
})

// ------------------------------------------------------------------ parse refusals

test('a spec with no title is refused at line 1', () => {
  refusedAt(problemsOf(swap(ROOT, '# A readable design loop', 'A readable design loop')), 1, /title/)
})

test('an unknown section is refused at its heading', () => {
  const text = swap(ROOT, '## Evidence', '## Approaches\n\nTwo drafts.\n\n## Evidence')
  refusedAt(problemsOf(text), lineOf(text, '## Approaches'), /section/)
})

test('a second section of the same name is refused at the second heading', () => {
  const text = swap(ROOT, '## Evidence', '## Evidence\n\nOne.\n\n## Evidence')
  refusedAt(problemsOf(text), lineOf(text, '## Evidence', lineOf(text, '## Evidence') + 1), /second|twice|duplicate/)
})

test('a section out of order is refused at a heading of the pair that is out of order', () => {
  const evidence = ROOT.slice(ROOT.indexOf('## Evidence')).trimEnd()
  const text = ROOT.slice(0, ROOT.indexOf('## Evidence')).replace('## Design', evidence + '\n\n## Design')
  const lines = [headingLine(text, 'Evidence'), headingLine(text, 'Design')]
  assert.ok(problemsOf(text).some((p) => lines.includes(p.line) && /order/.test(p.problem)), JSON.stringify(problemsOf(text)))
})

test('a missing section is refused at line 1, naming it', () => {
  const text = ROOT.slice(0, ROOT.indexOf('## Evidence'))
  refusedAt(problemsOf(text), 1, /Evidence/)
})

test('a Decisions row that is not three cells is refused at its line', () => {
  const text = swap(ROOT, '| D3 |', '| D3 | The parser refuses. |')
  refusedAt(problemsOf(text), lineOf(text, '| D3 |'), /cell|column/)
})

test('a decision with no id, no text or no why is refused at its line', () => {
  for (const row of ['|  | Something. | Because. |', '| D3 |  | Because. |', '| D3 | Something. |  |']) {
    const text = swap(ROOT, '| D3 |', row)
    refusedAt(problemsOf(text), lineOf(text, row), /id|text|why/)
  }
})

test('an unknown grade is refused at its line', () => {
  const text = swap(ROOT, '- **compost:**', '- **someday:** Publishing specs as docs.')
  refusedAt(problemsOf(text), lineOf(text, '**someday:**'), /grade/)
})

test('a parked question that names nothing to reopen it is refused at its line', () => {
  const text = swap(ROOT, '- **parked (reopens at store-layout):**', '- **parked:** The exact shape of the ledger.')
  refusedAt(problemsOf(text), lineOf(text, '- **parked:**'), /reopens/)
})

test('a bullet under Open questions without a grade is refused at its line', () => {
  const text = swap(ROOT, '- **compost:**', '- Publishing specs as docs.')
  refusedAt(problemsOf(text), lineOf(text, '- Publishing specs'), /grade/)
})

test('an entry whose name is not followed by " — " is refused at its line', () => {
  for (const dash of [' - ', ' – ', '—']) {
    const text = swap(ROOT, '- **later** —', '- **later**' + dash + 'deferred · realises: D2')
    refusedAt(problemsOf(text), lineOf(text, '- **later**'), /separator|—/)
  }
})

test('an unknown kind is refused at its entry line', () => {
  const text = swap(ROOT, '- **later** —', '- **later** — epic · realises: D2')
  refusedAt(problemsOf(text), lineOf(text, '- **later**'), /kind/)
})

test('an unknown key is refused at the line it is written on, a wrapped line included', () => {
  const text = swap(ROOT, '· shared: package.json', '  · owner: me')
  refusedAt(problemsOf(text), lineOf(text, '· owner: me'), /key/)
})

test('a key written twice on one entry is refused at the second line', () => {
  const text = swap(ROOT, '· shared: package.json', '  · after: store-layout')
  refusedAt(problemsOf(text), lineOf(text, '  · after: store-layout'), /twice|duplicate|again/)
})

test('a field without "key: value" is refused at its line', () => {
  const text = swap(ROOT, '· shared: package.json', '  · shared package.json')
  refusedAt(problemsOf(text), lineOf(text, '· shared package.json'), /key: value|field/)
})

test('an author other than you or planner is refused at its line', () => {
  const text = swap(ROOT, '· shared: package.json', '  · author: someone')
  const withOne = text.replace(' · author: planner', '')
  refusedAt(problemsOf(withOne), lineOf(withOne, '· author: someone'), /author/)
})

test('a provided contract without its paths is refused at its line', () => {
  const text = swap(ROOT, '- **store-layout** —', '- **store-layout** — sub-effort · realises: D1 · provides: store-paths')
  refusedAt(problemsOf(text), lineOf(text, '- **store-layout**'), /provide|path/)
})

test('a dispatch that is not stage=model/effort is refused at its line', () => {
  for (const bad of ['producer=sonnet', 'builder=sonnet/low', 'producer=sonnet/medium reviewer=opus/low']) {
    const text = swap(ROOT, '· consumes: store-paths · dispatch:', '  · consumes: store-paths · dispatch: ' + bad)
    refusedAt(problemsOf(text), lineOf(text, '· dispatch: ' + bad), /dispatch/)
  }
})

test('an entry with no title line is refused at the entry', () => {
  const text = swap(ROOT, '  Export specs later', '')
  refusedAt(problemsOf(text), lineOf(text, '- **later**'), /title/)
})

test('a criterion with no check and no HUMAN: is refused at its line', () => {
  const text = swap(ROOT, '- [ ] every refusal names a line', '  - [ ] every refusal names a line')
  refusedAt(problemsOf(text), lineOf(text, '- [ ] every refusal names a line'), /check/)
})

test('a checked-off criterion is refused at its line: status is never written into a spec', () => {
  const text = swap(ROOT, '- [ ] HUMAN: the messages read well', '  - [x] HUMAN: the messages read well')
  refusedAt(problemsOf(text), lineOf(text, '- [x]'), /status|checked/)
})

test('a column-0 bullet in the Plan that is not an entry is refused at its line', () => {
  const text = swap(ROOT, '- **later** —', '- later: export specs\n- **later** — deferred · realises: D2')
  refusedAt(problemsOf(text), lineOf(text, '- later: export specs'), /entry/)
})

// ------------------------------------------------------------------ check refusals

test('below the root, a decision id carries the folder\'s prefix; the root\'s carries none', () => {
  const at = { folderId: 'store-layout', definedAbove: new Set(['D1', 'D2', 'D3']), authoredBy: 'you' }
  const unprefixed = swap(SUB, '| store-layout.D1 |', '| D4 | Paths resolve from the main checkout. | Because. |')
  refusedAt(checkSpec(parseSpec(unprefixed, { file: 'DESIGN.md' }), at), lineOf(unprefixed, '| D4 |'), /store-layout\.D/)

  const nested = checkSpec(parseSpec(SUB, { file: 'DESIGN.md' }), { ...at, folderId: 'a/store-layout' })
  refusedAt(nested, lineOf(SUB, '| store-layout.D1 |'), /a\.store-layout\.D/)

  const prefixed = swap(ROOT, '| D3 |', '| store-layout.D3 | The parser refuses. | A person fixes it. |')
  refusedAt(problemsOf(prefixed), lineOf(prefixed, '| store-layout.D3 |'), /D<n>|prefix|id/)
})

test('a decision id defined twice is refused at the second row', () => {
  const text = swap(ROOT, '| D3 |', '| D2 | Again. | Because. |')
  refusedAt(problemsOf(text), lineOf(text, '| D2 | Again.'), /twice|already|duplicate/)
})

test('realising an id neither this spec nor an ancestor defines is refused at the entry', () => {
  const text = swap(ROOT, '- **later** —', '- **later** — deferred · realises: D9')
  refusedAt(problemsOf(text), lineOf(text, '- **later**'), /D9/)
  const sub = parseSpec(SUB, { file: 'DESIGN.md' })
  const alone = checkSpec(sub, { folderId: 'store-layout', definedAbove: new Set(), authoredBy: 'you' })
  refusedAt(alone, lineOf(SUB, '- **paths**'), /D1/)
})

test('"after" must name a sibling, never the entry itself; a /path must be a valid id', () => {
  const ghost = swap(ROOT, '- **later** —', '- **later** — deferred · realises: D2 · after: ghost')
  refusedAt(problemsOf(ghost), lineOf(ghost, '- **later**'), /ghost/)
  const self = swap(ROOT, '- **later** —', '- **later** — deferred · realises: D2 · after: later')
  refusedAt(problemsOf(self), lineOf(self, '- **later**'), /itself/)
  const badPath = swap(ROOT, '- **later** —', '- **later** — deferred · realises: D2 · after: /Store_Layout')
  refusedAt(problemsOf(badPath), lineOf(badPath, '- **later**'), /Store_Layout/)
})

test('a name that breaks the segment rule, or repeats a sibling\'s, is refused at its entry', () => {
  const bad = swap(ROOT, '- **later** —', '- **Later_on** — deferred · realises: D2')
  refusedAt(problemsOf(bad), lineOf(bad, '- **Later_on**'), /segment|name/)
  const twice = swap(ROOT, '- **old-idea** —', '- **later** — dropped · realises: D2')
  refusedAt(problemsOf(twice), lineOf(twice, '- **later** — dropped'), /later/)
})

test('task-only keys and criteria on a sub-effort are refused', () => {
  const text = swap(ROOT, '· shared: package.json', '  · shared: package.json · rigor: tdd · expects: src/a.js\n  Let the planner write this part\n  - [ ] it works — check: `node --test`')
    .replace('\n  Let the planner write this part\n- **later**', '\n- **later**')
  const problems = problemsOf(text)
  refusedAt(problems, lineOf(text, '- **planner-part**'), /rigor|expects|task/)
  refusedAt(problems, lineOf(text, '- [ ] it works'), /criteri|task/)
})

test('author and shared on a task are refused at its entry', () => {
  const text = swap(ROOT, '  · expects: test/spec.test.mjs', '  · expects: test/spec.test.mjs · author: planner · shared: package.json')
  refusedAt(problemsOf(text), lineOf(text, '- **spec-parser**'), /author/)
  refusedAt(problemsOf(text), lineOf(text, '- **spec-parser**'), /shared/)
})

test('a task with no criterion is refused at its entry', () => {
  const text = swap(swap(ROOT, '- [ ] every refusal names a line', ''), '- [ ] HUMAN: the messages read well', '')
  refusedAt(problemsOf(text), lineOf(text, '- **spec-parser**'), /criteri/)
})

test('a task cites its Design by a cites field, resolved to one part or refused at that line; prose naming the Design cites nothing', () => {
  const cites = (value, text = ROOT) => swap(text, '  · ground: docs/DESIGN.md#storage', '  · ground: docs/DESIGN.md#storage\n  · cites: ' + value)
  const citeProblems = (text) => problemsOf(text).filter((p) => /cites/.test(p.problem))
  assert.deepEqual(citeProblems(cites('"Layout"')), [], 'a ### heading')
  assert.deepEqual(citeProblems(cites('"layout", Design')), [], 'case aside, and the Design whole')
  assert.deepEqual(citeProblems(cites('"Layout"', ROOT.replace('### Layout', '### Layout (lib/store.mjs)'))), [], 'a heading it starts before a space')
  const ghost = cites('"Ghost"')
  refusedAt(problemsOf(ghost), lineOf(ghost, '· cites:'), /cites "Ghost", which no ### or #### heading of this spec's Design answers to/)
  const twice = cites('"Layout"', ROOT.replace('One folder per sub-effort', '#### Layout\n\nOne folder per sub-effort'))
  refusedAt(problemsOf(twice), lineOf(twice, '· cites:'), /more than one ### or #### heading/)
  const empty = ROOT.replace(/### Layout[\s\S]*?(?=## Plan\n\n- \*\*store)/, '')
  assert.equal(parseSpec(empty).sections.Design.body, '', 'the Design emptied')
  refusedAt(problemsOf(cites('Design', empty)), lineOf(cites('Design', empty), '· cites:'), /cites this spec's Design, which is empty/)
  refusedAt(problemsOf(cites('Layout')), lineOf(cites('Layout'), '· cites:'), /cites names Design, or a "<part>" of it in double quotes/)
  const prose = cites('"Layout"', swap(ROOT, '  Each refusal names its line.', '  Match the Design\'s "Ghost" block. Design the save format.'))
  assert.deepEqual(citeProblems(prose), [], 'beside a cites, a sentence is prose, never a citation')
  assert.deepEqual(citedDesign(parseSpec(prose), entry(parseSpec(prose), 'spec-parser')).parts.map((p) => p.heading), ['Layout'])
  assert.deepEqual(citeProblems(swap(ROOT, '  Each refusal names its line.', '  Design the save format, as the Design says.')), [], 'the word alone')
  for (const form of ['Match the Design\'s "Layout" block.', 'Keep the "Layout" section of the Design.', 'Read Design › Layout.']) {
    const old = swap(ROOT, '  Each refusal names its line.', '  ' + form)
    refusedAt(problemsOf(old), lineOf(old, '- **spec-parser**'), /cites the Design in its text[\s\S]*cites: Design[\s\S]*migrate-design-cites/)
  }
  const onSub = swap(ROOT, '  The store computes every path; nothing else types one.', '  · cites: "Layout"\n  The store computes every path; nothing else types one.')
  refusedAt(problemsOf(onSub), lineOf(onSub, '- **store-layout**'), /cites is a task's field/)
})

test("citedDesign carries each part a task's cites declares, a #### part to its next heading at its level or above, or the whole Design", () => {
  const DESIGN = '### Ports\n\nTwo ports.\n\n#### Den\n\nA den is set up once.\n\n#### Proximity\n\nFed by the game.\n\n### Store\n\nOne folder.\n'
  const spec = (value) => {
    const text = swap(ROOT.replace(/### Layout[\s\S]*?(?=## Plan\n\n- \*\*store)/, DESIGN + '\n'), '  · ground: docs/DESIGN.md#storage', '  · ground: docs/DESIGN.md#storage\n  · cites: ' + value)
    const parsed = parseSpec(text, { file: 'DESIGN.md' })
    return citedDesign(parsed, entry(parsed, 'spec-parser'))
  }
  assert.deepEqual(spec('"Den"').parts.map((p) => p.text), ['#### Den\n\nA den is set up once.'])
  assert.deepEqual(spec('"Ports"').parts.map((p) => p.text), ['### Ports\n\nTwo ports.\n\n#### Den\n\nA den is set up once.\n\n#### Proximity\n\nFed by the game.'])
  assert.deepEqual(spec('"Store", "Den", "Store"').parts.map((p) => p.heading), ['Store', 'Den'], 'each part once, in order')
  const whole = spec('"Den", Design')
  assert.deepEqual(whole.parts.map((p) => p.heading), [''])
  assert.equal(whole.parts[0].text, DESIGN.trim())
})

test('designPart resolves an exact key or a lone prefix before a space or a bracket, and refuses none or many', () => {
  const parts = ['Ports (critters/ports.ts)', 'Den', 'Den [v2]', 'Store', 'Store layout'].map((heading) => ({ heading, text: heading }))
  assert.equal(designPart(parts, 'ports').part.heading, 'Ports (critters/ports.ts)')
  assert.equal(designPart(parts, 'Den').part.heading, 'Den', 'an exact key wins over a prefix')
  assert.equal(designPart(parts, '`Store`').part.heading, 'Store', 'markup aside')
  assert.deepEqual(designPart(parts, 'Por'), { problem: 'none' }, 'a prefix ends before a space or a bracket')
  assert.deepEqual(designPart(parts, ''), { problem: 'none' })
  assert.deepEqual(designPart([...parts, { heading: 'den', text: '' }], 'Den'), { problem: 'many' })
  assert.deepEqual(designPart(parts.filter((p) => p.heading !== 'Store'), 'Store'), { part: parts[4] }, 'a lone prefix')
  assert.deepEqual(designPart([{ heading: 'Ports (a)', text: '' }, { heading: 'Ports [b]', text: '' }], 'Ports'), { problem: 'many' })
})

test('a planner-written spec with a Decisions row is refused at the row', () => {
  refusedAt(problemsOf(ROOT, { authoredBy: 'planner' }), lineOf(ROOT, '| D1 |'), /planner|decision/)
})

test('a consumed contract no entry of the effort provides is refused, when the effort\'s contracts are known', () => {
  const text = swap(ROOT, '  · consumes: store-paths', '  · consumes: store-paths, ghost-api')
  assert.deepEqual(problemsOf(text).filter((p) => /ghost-api/.test(p.problem)), [], 'unknown without the effort\'s contracts')
  refusedAt(problemsOf(text, { contracts: new Set(['other-api']) }), lineOf(text, '- **spec-parser**'), /ghost-api/)
  assert.deepEqual(problemsOf(ROOT, { contracts: new Set() }), [], 'a contract this spec provides resolves')
})

// ------------------------------------------------------------------ in the effort

function effortOnDisk(files) {
  const repo = mkdtempSync(join(tmpdir(), 'agentics-spec-'))
  for (const [id, text] of Object.entries(files)) {
    mkdirSync(dirname(specPath(repo, 'e1', id)), { recursive: true })
    writeFileSync(specPath(repo, 'e1', id), text)
  }
  return repo
}

const cli = (...args) => JSON.parse(execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' }))

test('checkFolder reads the ancestors\' decisions and the parent entry\'s author', () => {
  const repo = effortOnDisk({ '.': ROOT, 'store-layout': SUB })
  const out = checkFolder(repo, 'e1', 'store-layout')
  assert.equal(out.exists, true)
  assert.deepEqual(out.problems, [])
  assert.equal(out.authoredBy, 'you')
  assert.equal(out.entry.name, 'store-layout')
  assert.equal(out.hash, hashSpec(SUB))
  assert.match(out.file, /store-layout\/DESIGN\.md$/)
  assert.equal(out.spec.title, 'Store layout')
})

test('checkFolder takes planner authorship from the parent entry, and refuses a planner spec\'s decisions', () => {
  const planned = SUB.replace(/store-layout\.D1/g, 'planner-part.D1').replace('# Store layout', '# Planner part')
  const repo = effortOnDisk({ '.': ROOT, 'planner-part': planned })
  const out = checkFolder(repo, 'e1', 'planner-part')
  assert.equal(out.authoredBy, 'planner')
  assert.ok(out.problems.some((p) => p.line === lineOf(planned, '| planner-part.D1 |') && /planner|decision/.test(p.problem)))
})

test('a folder holding a task\'s own spec is a promoted task, written by the planner', () => {
  const promoted = SUB.replace(/\| store-layout\.D1 .*\n/, '').replace(', store-layout.D1', '').replace('# Store layout', '# Spec parser')
  const repo = effortOnDisk({ '.': ROOT, 'spec-parser': promoted })
  const out = checkFolder(repo, 'e1', 'spec-parser')
  assert.equal(out.authoredBy, 'planner')
  assert.equal(out.entry.kind, 'task')
})

test('a folder no entry of its parent names is refused, and a missing spec is one problem at line 0', () => {
  const repo = effortOnDisk({ '.': ROOT, stray: SUB.replace(/store-layout\./g, 'stray.') })
  assert.ok(checkFolder(repo, 'e1', 'stray').problems.some((p) => /entry/.test(p.problem)))
  const missing = checkFolder(repo, 'e1', 'store-layout')
  assert.equal(missing.exists, false)
  assert.equal(missing.problems.length, 1)
  assert.equal(missing.problems[0].line, 0)
})

test('checkFolder checks consumed contracts against every provider in the effort', () => {
  const consumer = swap(SUB, '  · provides: store-api (lib/store.mjs)', '  · provides: store-api (lib/store.mjs) · consumes: store-paths, ghost-api')
  const repo = effortOnDisk({ '.': ROOT, 'store-layout': consumer })
  const problems = checkFolder(repo, 'e1', 'store-layout').problems
  assert.ok(problems.some((p) => /ghost-api/.test(p.problem)))
  assert.ok(!problems.some((p) => /store-paths/.test(p.problem)), 'store-paths is provided by the root spec')
})

test('checkFolder refuses a decision no entry of the spec realises, at its Decisions row', () => {
  const d3 = ROOT.split('\n')[lineOf(ROOT, '| D3 |') - 1]
  const unrealised = swap(ROOT, '| D3 |', d3 + '\n| D4 | Specs export as docs. | rule R1: Readers asked for it. |')
  const problemsAt = (text) => checkFolder(effortOnDisk({ '.': text }), 'e1', '.').problems
  const about = (problems) => problems.filter((p) => /D4/.test(p.problem))

  const refused = about(problemsAt(unrealised))
  assert.ok(refused.some((p) => p.line === lineOf(unrealised, '| D4 |') && /DESIGN\.md$/.test(p.file)), JSON.stringify(refused))
  assert.notDeepEqual(about(problemsAt(unrealised.replace('deferred · realises: D2', 'deferred · realises: D2, D4'))), [],
    'a deferred entry realises nothing yet')
  for (const [from, to] of [
    ['sub-effort · realises: D3', 'sub-effort · realises: D3, D4'],
    ['task · realises: D2, D3', 'task · realises: D2, D3, D4'],
    ['dropped · realises: D2', 'dropped · realises: D2, D4'],
  ]) {
    const text = unrealised.replace(from, to)
    assert.notEqual(text, unrealised, from)
    assert.deepEqual(about(problemsAt(text)), [], to + ' realises D4')
  }
})

test('checkFolder refuses a planner-written plan that realises none of a decision its parent entry hands it, at its Plan', () => {
  const planned = SUB.replace(/\| store-layout\.D1 .*\n/, '').replace('# Store layout', '# Planner part')
  const problemsOf = (realises) => checkFolder(effortOnDisk({ '.': ROOT, 'planner-part': planned.replace('realises: D1, store-layout.D1', realises) }), 'e1', 'planner-part').problems

  assert.deepEqual(problemsOf('realises: D3'), [])
  const refused = problemsOf('realises: D2')
  assert.equal(refused.length, 1, JSON.stringify(refused))
  assert.equal(refused[0].line, lineOf(planned, '## Plan'))
  assert.match(refused[0].problem, /\bD3\b/)
})

test('checkFolder refuses a task whose node compile would refuse: no rigor, an unknown rigor, a role that does not fit its rigor (I3); a task with no expects is fine', () => {
  const at = (text) => effortOnDisk({ '.': ROOT, 'store-layout': text })
  const line = (text) => lineOf(text, '**paths**')
  const refusedAtLine = (problems, at, keyword) => assert.ok(
    problems.some((p) => p.line === at && keyword.test(p.problem)),
    'expected a problem at line ' + at + ' matching ' + keyword + ', got ' + JSON.stringify(problems))

  const noRigor = SUB.replace('rigor: tdd · ', '')
  refusedAtLine(checkFolder(at(noRigor), 'e1', 'store-layout').problems, line(noRigor), /rigor/)

  const badRigor = SUB.replace('rigor: tdd', 'rigor: fancy')
  refusedAtLine(checkFolder(at(badRigor), 'e1', 'store-layout').problems, line(badRigor), /rigor/)

  const noExpects = SUB.replace(' · expects: lib/store.mjs, test/store.test.mjs', '')
  assert.deepEqual(checkFolder(at(noExpects), 'e1', 'store-layout').problems, [], 'expects is a hint: a task may leave it out')

  const wrongRole = SUB.replace('rigor: tdd', 'rigor: tdd · role: green')
  refusedAtLine(checkFolder(at(wrongRole), 'e1', 'store-layout').problems, line(wrongRole), /role/)

  assert.deepEqual(checkFolder(at(SUB), 'e1', 'store-layout').problems, [], 'the unmutated fixture stays clean')
})

test('runs lists the project commands a task\'s work runs; it is a task\'s field, and a command with * is refused', () => {
  const RUNS = ' · runs: `npm run asset:rename`, npm run assets:gen'
  const named = SUB.replace('rigor: tdd', 'rigor: tdd' + RUNS)
  assert.deepEqual(entry(parseSpec(named, { file: 'DESIGN.md' }), 'paths').runs, ['npm run asset:rename', 'npm run assets:gen'])
  const at = (text) => checkFolder(effortOnDisk({ '.': ROOT, 'store-layout': text }), 'e1', 'store-layout').problems
  assert.deepEqual(at(named), [])

  const star = SUB.replace('rigor: tdd', 'rigor: tdd · runs: npm run *')
  assert.ok(at(star).some((p) => p.line === lineOf(star, '**paths**') && /runs/.test(p.problem)), JSON.stringify(at(star)))

  const onSubEffort = swap(ROOT, '· shared: package.json', '  · shared: package.json' + RUNS)
  refusedAt(problemsOf(onSubEffort), lineOf(onSubEffort, '- **planner-part**'), /runs/)
})

test('checkFolder applies compile\'s contract rule effort-wide: a task may deliver its sub-effort\'s contract, an unrelated entry may not', () => {
  const at = (text) => checkFolder(effortOnDisk({ '.': ROOT, 'store-layout': text }), 'e1', 'store-layout').problems
  assert.deepEqual(at(SUB.replace('provides: store-api (lib/store.mjs)', 'provides: store-paths (lib/store.mjs)')), [],
    'store-layout promises store-paths at lib/store.mjs; its task paths delivers it there')
  const past = SUB.replace('provides: store-api (lib/store.mjs)', 'provides: store-paths (lib/other.mjs)')
  assert.ok(at(past).some((p) => p.line === lineOf(past, '**paths**') && /store-paths/.test(p.problem)), JSON.stringify(at(past)))

  const twice = ROOT.replace('· consumes: store-paths ·', '· provides: store-paths (lib/store.mjs) ·')
  const problems = checkFolder(effortOnDisk({ '.': twice }), 'e1', '.').problems
  assert.ok(problems.some((p) => p.line === lineOf(twice, '- **spec-parser**') && /store-paths/.test(p.problem)), JSON.stringify(problems))
})

test('the CLI prints {folder, problems} under its digest, and exits 0 even with problems', () => {
  const repo = effortOnDisk({ '.': ROOT, 'store-layout': swap(SUB, '| store-layout.D1 |', '| D4 | x | rule R1: y |') })
  const clean = cli('check', '--repo', repo, '--effort', 'e1', '--folder', '.')
  assert.equal(clean.payload.folder, '.')
  assert.deepEqual(clean.payload.problems, [])
  assert.equal(clean.payload_digest, fnv1a(canonical(clean.payload)))

  const dirty = cli('check', '--repo', repo, '--effort', 'e1', '--folder', 'store-layout')
  assert.equal(dirty.payload.folder, 'store-layout')
  assert.ok(dirty.payload.problems.some((p) => p.line > 0 && /store-layout\/DESIGN\.md$/.test(p.file)))
})

// ------------------------------------------------------------------ groups

const GROUP = [
  '### checks — group · after: store-layout',
  'Check specs where they sit',
  'One subsystem, reviewed together.',
  '',
  '- **lint-a** — task · realises: D2 · rigor: trivial · expects: lib/a.mjs',
  '  Lint the first half',
  '  - [ ] a lints — check: `node --test`',
  '- **lint-b** — task · realises: D2 · after: lint-a, planner-part · rigor: trivial · expects: lib/b.mjs',
  '  Lint the second half',
  '  - [ ] b lints — check: `node --test`',
  '',
].join('\n')
const GROUPED = ROOT.replace('\n## Open questions', '\n' + GROUP + '\n## Open questions')

test('a group heading opens a group: its prose is its title and context, and the entries under it belong to it', () => {
  const spec = parseSpec(GROUPED, { file: 'DESIGN.md' })
  assert.deepEqual(spec.problems, [])
  assert.deepEqual(checkSpec(spec, AT_ROOT), [])
  assert.deepEqual(spec.groups, [{
    name: 'checks', line: lineOf(GROUPED, '### checks'), title: 'Check specs where they sit',
    context: 'One subsystem, reviewed together.', after: ['store-layout'],
  }])
  assert.equal(entry(spec, 'lint-a').group, 'checks')
  assert.equal(entry(spec, 'lint-b').group, 'checks')
  assert.equal(entry(spec, 'old-idea').group, '', 'an entry above the first group belongs to the folder')
  assert.equal(entryId('.', entry(spec, 'lint-a')), 'checks/lint-a')
  assert.equal(entryId('sub', entry(spec, 'spec-parser')), 'sub/spec-parser')
})

test('a group is refused when its heading is not a group, it carries a field other than after, or it holds no task', () => {
  const heading = swap(GROUPED, '### checks', '### Checks and more')
  refusedAt(problemsOf(heading), lineOf(heading, '### Checks'), /opens a group/)
  const field = swap(GROUPED, '### checks', '### checks — group · realises: D2')
  refusedAt(problemsOf(field), lineOf(field, '### checks'), /only after/)
  const idle = (b) => GROUPED.replace(/- \*\*lint-a\*\* — task/, '- **lint-a** — deferred').replace(/- \*\*lint-b\*\* — task/, '- **lint-b** — ' + b)
    .replace(/ · rigor: trivial · expects: lib\/[ab]\.mjs/g, '').replace(/ {2}- \[ \] [ab] lints.*\n/g, '')
  refusedAt(problemsOf(idle('deferred')), lineOf(idle('deferred'), '### checks'), /holds no task/)
  assert.ok(!problemsOf(idle('dropped')).some((p) => /holds no task/.test(p.problem)), 'a group holding a dropped entry keeps its id')
})

test('a group holds no sub-effort, shares one namespace with the entries, and never waits on itself', () => {
  const sub = swap(GROUPED, '- **lint-a**', '- **lint-a** — sub-effort · realises: D2').replace(' · rigor: trivial · expects: lib/a.mjs', '').replace(/ {2}- \[ \] a lints.*\n/, '')
  refusedAt(problemsOf(sub), lineOf(sub, '- **lint-a**'), /a group holds tasks/)
  const clash = swap(GROUPED, '### checks', '### later — group')
  refusedAt(problemsOf(clash), lineOf(clash, '- **later**'), /named later/)
  const own = GROUPED.replace('after: lint-a, planner-part', 'after: checks')
  refusedAt(problemsOf(own), lineOf(own, '- **lint-b**'), /its own group/)
  const onGroup = ROOT.replace('after: spec-parser, /store-layout', 'after: checks')
  refusedAt(problemsOf(onGroup), lineOf(onGroup, '- **planner-part**'), /no entry or group/)
  assert.deepEqual(problemsOf(GROUPED.replace('after: spec-parser, /store-layout', 'after: checks')), [], 'an entry may wait for a group')
})

test('a task promoted inside a group is found in the grandparent\'s plan, through the group', () => {
  const promoted = SUB.replace(/\| store-layout\.D1 .*\n/, '').replace(', store-layout.D1', '').replace('# Store layout', '# Lint a')
  const repo = effortOnDisk({ '.': GROUPED, 'checks/lint-a': promoted })
  const out = checkFolder(repo, 'e1', 'checks/lint-a')
  assert.equal(out.authoredBy, 'planner')
  assert.equal(out.entry.name, 'lint-a')
  assert.ok(!out.problems.some((p) => /ancestor|entry of the parent/.test(p.problem)), JSON.stringify(out.problems))
})

test('group prose may be indented, a group may not wait for its own task, and a deeper heading in the Plan is refused', () => {
  const indented = swap(GROUPED, 'One subsystem, reviewed together.', '  One subsystem, reviewed together.')
  assert.equal(parseSpec(indented, { file: 'DESIGN.md' }).groups[0].context, 'One subsystem, reviewed together.')
  const own = swap(GROUPED, '### checks', '### checks — group · after: lint-a')
  refusedAt(problemsOf(own), lineOf(own, '### checks'), /a task inside it/)
  const deeper = swap(GROUPED, '### checks', '#### checks — group')
  refusedAt(problemsOf(deeper), lineOf(deeper, '#### checks'), /opens a group/)
})

test('the spec CLI refuses a value that is not a handle, and a flag it does not take', () => {
  const refusal = (...args) => {
    try {
      execFileSync(process.execPath, [CLI, ...args], {
        encoding: 'utf8', stdio: 'pipe', env: { ...process.env, NODE_TEST_CONTEXT: '' }, timeout: 30_000,
      })
      return [0, '']
    } catch (err) {
      return [err.status, JSON.parse(err.stdout).kind]
    }
  }
  assert.deepEqual(refusal('check', '--repo', '.', '--effort', 'e1', '--folder', 'a\nb'), [1, 'args_unreadable'])
  assert.deepEqual(refusal('check', '--repo', '.', '--effort', 'e1', '--file', 'DESIGN.md'), [1, 'unknown_flag'])
})

test("checkFolder refuses a task whose text or recipe names a project script its runs does not list", () => {
  const swapped = (context, fields = '') => swap(ROOT, '  Each refusal names its line.', '  ' + context)
    .replace('  · ground: docs/DESIGN.md#storage', '  · ground: docs/DESIGN.md#storage' + fields)
  const runsOf = (repo) => checkFolder(repo, 'e1', '.').problems.filter((p) => /which its runs does not list/.test(p.problem))

  const named = effortOnDisk({ '.': swapped('Add it with `npm run asset:add -- prop.x --tiles 1x1`.') })
  assert.deepEqual(runsOf(named).map((p) => p.problem), ['spec-parser runs `npm run asset:add` (named in its text), which its runs does not list: add it to runs, or its producer is denied it'])
  assert.deepEqual(runsOf(effortOnDisk({ '.': swapped('Add it with `npm run asset:add`.', '\n  · runs: `npm run asset:add`') })), [])

  const recipe = effortOnDisk({ '.': swapped('Follow the recipe.').replace('reads: `lib/store.mjs`', 'reads: .claude/skills/add-asset/SKILL.md') })
  mkdirSync(join(recipe, '.claude/skills/add-asset'), { recursive: true })
  writeFileSync(join(recipe, '.claude/skills/add-asset/SKILL.md'), '# Adding\n\nSee `npm run lint` first.\n\n```sh\nnpm run asset:add -- <id>\nnpm run shadow:draw\n```\n')
  assert.deepEqual(runsOf(recipe).map((p) => p.problem), ['spec-parser runs `npm run asset:add` (named in .claude/skills/add-asset/SKILL.md), which its runs does not list: add it to runs, or its producer is denied it'],
    'the recipe is its first fenced script; prose and later lines are not asked for')
})

test("checkFolder refuses a task whose text runs or names a node script its runs does not grant bare", () => {
  const swapped = (context, fields = '') => swap(ROOT, '  Each refusal names its line.', '  ' + context)
    .replace('  · ground: docs/DESIGN.md#storage', '  · ground: docs/DESIGN.md#storage' + fields)
  const runsOf = (text) => checkFolder(effortOnDisk({ '.': text }), 'e1', '.').problems.filter((p) => /which its runs does not list/.test(p.problem)).map((p) => p.problem)
  const refusal = 'spec-parser runs `node scripts/pad.mjs` (named in its text), which its runs does not list: add `node scripts/pad.mjs` to runs, or its producer is denied it'
  const checked = (context, check) => swapped(context).replace(/check: `[^`]+`/, 'check: `' + check + '`')

  assert.deepEqual(runsOf(swapped('Pad each picture with `node scripts/pad.mjs <id>`.')), [refusal])
  assert.deepEqual(runsOf(swapped('Pad each picture with `node ./scripts/pad.mjs <id>`.', '\n  · runs: node scripts/pad.mjs')), [], 'runs grants it bare')
  assert.deepEqual(runsOf(checked('Add `pad.mjs`, which pads a picture.', 'node scripts/pad.mjs ui.gear --dry-run')), [refusal],
    'named by its file, which its check runs with arguments: that grants the check alone')
  assert.deepEqual(runsOf(checked('Add `pad.mjs`.', 'node scripts/pad.mjs')), [], 'a bare check grants the script it names')
  assert.deepEqual(runsOf(checked('Pad each picture.', 'node scripts/pad.mjs ui.gear --dry-run')), [], 'a check alone is granted as it stands')
  assert.deepEqual(runsOf(swapped('Read `scripts/lib/paths.mjs` and keep `paths.mjs` small.')), [], 'a file no line runs through node is no command')
  const docs = swapped('Tell the recipe to pad with `node scripts/pad.mjs <id>`.').replace(/expects: [^\n·]+/, 'expects: .claude/skills/pad/SKILL.md ')
  assert.deepEqual(runsOf(docs), [], 'a task that writes only Markdown documents the script')
})

test('contractDefinition is the providers and the declared part, or the whole Design when none is declared; it never narrows by what the text names', () => {
  const design = ({ den = 'A den is set up once.', other = 'Proximity is fed by the game.', part = ' "Den"', paths = 'src/den.ts' } = {}) => [
    '# Ports', '', '## Intent', '', 'Ports.', '', '## Decisions', '', '## Design', '', '### Ports', '',
    '#### Den', '', 'interface Den { setup(): void }  // den-port, src/den.ts', '', den, '', '#### Proximity', '', other, '',
    '## Plan', '', '- **burrow** — task · rigor: trivial · provides: den-port (' + paths + ')' + part, '  Build it', '  - [ ] it builds — check: `tsc`', '',
    '## Open questions', '', '## Evidence', '',
  ].join('\n')
  const def = (text, part = declaredPart(parseSpec(text), 'den-port')) => contractDefinition(parseSpec(text), 'den-port', part)
  assert.equal(declaredPart(parseSpec(design()), 'den-port'), 'Den')
  assert.equal(def(design({ other: 'Proximity may run inside a drain.' })), def(design()), 'text outside the declared part moves nothing')
  assert.notEqual(def(design({ den: 'A den is set up twice.' })), def(design()), 'the declared part')
  assert.notEqual(def(design({ paths: 'src/den2.ts' })), def(design()), 'a provider\'s paths')
  assert.notEqual(def(design({ part: ' "Proximity"' }), 'Den'), def(design()), 'a provider that declared another part, read under this one')
  const whole = { part: '' }
  assert.equal(declaredPart(parseSpec(design(whole)), 'den-port'), '')
  assert.notEqual(def(design({ ...whole, other: 'Proximity may run inside a drain.' })), def(design(whole)),
    'no part declared: the whole Design, even a paragraph that names neither the contract nor its files')
  assert.equal(def(design().replace('#### Den', '#### Lair'), 'Den'), null, 'a part the text does not hold is no definition')
})

test('a provided contract may declare its part; one the Design does not answer, or an empty one, is refused at the provides line', () => {
  const provides = (value) => ROOT.replace('provides: store-paths (lib/store.mjs, lib/effort.mjs)', 'provides: ' + value)
  const parsed = parseSpec(provides('store-paths (lib/store.mjs, lib/effort.mjs) "Layout", other-api (lib/other.mjs)'))
  assert.deepEqual(parsed.problems, [])
  assert.deepEqual(entry(parsed, 'store-layout').provides, [
    { name: 'store-paths', paths: ['lib/store.mjs', 'lib/effort.mjs'], part: 'Layout' }, { name: 'other-api', paths: ['lib/other.mjs'] }])
  assert.deepEqual(problemsOf(provides('store-paths (lib/store.mjs) "Layout, the store"')).filter((p) => /provides/.test(p.problem)).map((p) => p.problem),
    ['store-layout provides store-paths "Layout, the store", which no ### or #### heading of this spec\'s Design answers to'], 'a comma inside the quotes is the part\'s')
  const ghost = provides('store-paths (lib/store.mjs) "Ghost"')
  refusedAt(problemsOf(ghost), lineOf(ghost, '- **store-layout**'), /store-layout provides store-paths "Ghost", which no ###/)
  refusedAt(parseSpec(provides('store-paths (lib/store.mjs) ""')).problems, lineOf(ROOT, '- **store-layout**'), /not ""/)
})

// ------------------------------------------------------------------ the goal

const WITH_GOAL = ROOT.replace('Success: starting design never needs an id or a flag.',
  'Success criteria:\n\n- starting design never needs an id — check: `node --test test/spec.test.mjs`\n- nobody types a flag — look')

test('a root held to the goal rules refuses a sentence with no form, an entry naming none, and a sentence no entry names', () => {
  const bare = WITH_GOAL.replace(' — look', '')
  const out = checkFolder(effortOnDisk({ '.': bare }), 'e1', '.')
  assert.ok(out.problems.some((p) => /success sentence G2 states no form/.test(p.problem)), JSON.stringify(out.problems))
  assert.ok(out.problems.some((p) => /store-layout names no root success sentence/.test(p.problem)))
  assert.ok(out.problems.some((p) => /success sentence G1 has no task in this plan/.test(p.problem)))
  const covered = WITH_GOAL.replace('realises: D1 · provides', 'realises: D1 · goal: G1, G2 · provides').replaceAll('realises: D2, D3 ·', 'realises: D2, D3 · goal: G1 ·')
    .replace('realises: D3 · after', 'realises: D3 · goal: G2 · after')
  assert.deepEqual(checkFolder(effortOnDisk({ '.': covered }), 'e1', '.').problems.filter((p) => /success sentence|G[0-9]/.test(p.problem)), [])
})

test('a folder owes the sentences its owner entry names, and an unknown sentence is refused anywhere', () => {
  const root = WITH_GOAL.replace('realises: D1 · provides', 'realises: D1 · goal: G1, G2 · provides').replace('realises: D2, D3 ·', 'realises: D2, D3 · goal: G1 ·')
  const sub = SUB.replace('realises: D1, store-layout.D1 ·', 'realises: D1, store-layout.D1 · goal: G1, G9 ·')
  const problems = checkFolder(effortOnDisk({ '.': root, 'store-layout': sub }), 'e1', 'store-layout').problems.map((p) => p.problem)
  assert.ok(problems.some((p) => /paths names G9/.test(p)))
  assert.ok(problems.some((p) => /success sentence G2 has no task/.test(p)))
})

test('a root first approved before the goal rules reads its sentences and is refused nothing for their forms', () => {
  const repo = effortOnDisk({ '.': WITH_GOAL.replace(' — look', '') })
  assert.ok(append(repo, 'e1', 'ledger', { kind: 'approved', folder: '.', hash: 'x' }).ok)
  const problems = checkFolder(repo, 'e1', '.').problems.map((p) => p.problem)
  assert.deepEqual(problems.filter((p) => /success sentence|root success/.test(p)), [], JSON.stringify(problems))
})

// ------------------------------------------------------------------ whose word a decision row is

test('a folder held to decision_sources refuses a row that says not whose word it is, and any row naming an answer never given', () => {
  const unsourced = ROOT.replace('| rule R1: Local, and writable by the pipeline. |', '| Local, and writable by the pipeline. |')
  const problems = (text, repo = effortOnDisk({ '.': text })) => checkFolder(repo, 'e1', '.').problems.map((p) => p.problem)
  assert.ok(problems(unsourced).some((p) => /decision D1 says not whose word it is/.test(p)))
  const claimed = ROOT.replace('| rule R1: Local, and writable by the pipeline. |', '| answered #5: Local. |')
  assert.ok(problems(claimed).some((p) => /decision D1 reads answered #5, and no recorded answer of the user is at 5/.test(p)))
  const repo = effortOnDisk({ '.': claimed })
  for (let i = 0; i < 4; i++) assert.ok(append(repo, 'e1', 'ledger', { kind: 'asked', nodes: [] }).ok)
  assert.ok(append(repo, 'e1', 'ledger', { kind: 'answered', asked: 4, nodes: [], answers: [], by: 'user' }).ok)
  assert.deepEqual(problems(claimed, repo).filter((p) => /decision D1/.test(p)), [])
})

test('a row delegated to the run quotes a delegation of the user\'s on record', () => {
  const text = ROOT.replace('| rule R1: Local, and writable by the pipeline. |', '| delegated: "decide the paths yourself": Local. |')
  const repo = effortOnDisk({ '.': text })
  const refused = () => checkFolder(repo, 'e1', '.').problems.some((p) => /decision D1 quotes a sentence no delegation/.test(p.problem))
  assert.ok(refused())
  assert.ok(append(repo, 'e1', 'ledger', { kind: 'delegation', text: 'Please decide the paths yourself, without me.', by: 'user' }).ok)
  assert.equal(refused(), false)
})
