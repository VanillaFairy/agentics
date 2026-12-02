// test/fast/role-commands.test.mjs — pins the commands a role may run once the repository's commands
// are known: each placeholder replaced, an empty one dropped, and an implementer's criterion checks
// and entry runs.
//
// Design: docs/DESIGN.md#roles.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { loadRole, roleCommands } from '../../lib/roles.mjs'
import { rolePermissions } from '../../lib/permissions.mjs'
import { leafOf, parseSpec } from '../../lib/spec.mjs'
import { normalizeNode } from '../../lib/tree.mjs'

const role = (name) => loadRole(name).role
const IMPLEMENTER = role('implementer')
const REVIEWER = role('reviewer')
const leaf = (over = {}) => normalizeNode({ id: 'a/b', kind: 'leaf', title: 't', rigor: 'tdd', role: 'green', ...over })
const COMMANDS = {
  build: 'npm run build', typecheck: 'npx tsc --noEmit', suite: 'npm test', suite_fast: 'npm run test:fast',
  test_one: 'npx vitest run {file}',
}

const commandsOf = (...commands) => ({ name: 'implementer', commands })

test('<build> becomes the build command', () => {
  assert.deepEqual(roleCommands(commandsOf('<build>', 'git add'), COMMANDS), [COMMANDS.build, 'git add'])
})

test('<typecheck> becomes the typecheck command', () => {
  assert.deepEqual(roleCommands(commandsOf('<typecheck>'), COMMANDS), [COMMANDS.typecheck])
})

test('<test> becomes the suite, the fast suite and test_one cut before {file}', () => {
  const cut = COMMANDS.test_one.slice(0, COMMANDS.test_one.indexOf('{file}')).trim()
  assert.deepEqual(roleCommands(commandsOf('<test>'), COMMANDS), [COMMANDS.suite, COMMANDS.suite_fast, cut])
})

test('an empty or absent command is dropped', () => {
  const some = { build: '', suite: 'npm test', suite_fast: '   ', test_one: '{file}' }
  assert.deepEqual(roleCommands(commandsOf('<build>', '<typecheck>', '<test>', 'git add'), some), ['npm test', 'git add'])
  assert.deepEqual(roleCommands(commandsOf('<build>', '<typecheck>', '<test>'), {}), [])
})

test('an implementer gains each criterion check that is a command', () => {
  const l = leaf({
    acceptance: [
      { text: 'the parser reads a header', check: 'node --test test/parse.test.mjs' },
      { text: 'HUMAN: the page reads well', check: '' },
      { text: 'the build passes', check: 'npm run build:docs' },
    ],
  })
  assert.deepEqual(roleCommands(commandsOf('git add'), COMMANDS, l), ['git add', 'node --test test/parse.test.mjs', 'npm run build:docs'])
})

test("an implementer may run the project commands its leaf's entry runs; a test-author may not", () => {
  const spec = parseSpec([
    '# t', '## Intent', '## Decisions', '## Design', '## Plan',
    '- **rename** — task · rigor: trivial · runs: `npm run asset:rename`',
    '  Rename the art',
    '  - [ ] no old id remains — check: `npm run build`',
    '## Open questions', '## Evidence',
  ].join('\n'))
  const l = normalizeNode(leafOf('rename', spec.entries[0]))
  const { allowed } = rolePermissions({ commands: roleCommands(IMPLEMENTER, COMMANDS, l) })
  assert.ok(allowed.includes('Bash(npm run asset:rename:*)'), JSON.stringify(allowed))
  assert.equal(roleCommands(role('test-author'), COMMANDS, l).includes('npm run asset:rename'), false)
})

test('an implementer without a leaf gains no criterion check', () => {
  assert.deepEqual(roleCommands(commandsOf('git add'), COMMANDS), ['git add'])
})

test('a role other than the implementer gains no criterion check', () => {
  const l = leaf({ acceptance: [{ text: 'it parses', check: 'node --test test/parse.test.mjs' }] })
  assert.deepEqual(roleCommands({ name: 'test-author', commands: ['git add'] }, COMMANDS, l), ['git add'])
  assert.deepEqual(roleCommands(REVIEWER, COMMANDS, l), REVIEWER.commands)
})

test("the implementer's role file gets the repository's commands for its placeholders", () => {
  const l = leaf({ acceptance: [{ text: 'it parses', check: 'node --test test/parse.test.mjs' }] })
  const out = roleCommands(IMPLEMENTER, COMMANDS, l)
  assert.ok(IMPLEMENTER.commands.some((c) => c.startsWith('<')), 'the role file holds placeholders')
  assert.equal(out.some((c) => c.includes('<') || c.includes('{file}')), false, JSON.stringify(out))
  for (const c of IMPLEMENTER.commands.filter((x) => !x.startsWith('<'))) assert.ok(out.includes(c), c)
  for (const c of [COMMANDS.build, COMMANDS.typecheck, COMMANDS.suite, COMMANDS.suite_fast, 'npx vitest run', 'node --test test/parse.test.mjs']) {
    assert.ok(out.includes(c), c)
  }
})
