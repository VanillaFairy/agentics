// A plan too big for one reader is refused when it is checked, not when a brief is built after the
// work merged.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { append } from '../lib/ledger.mjs'
import { PART_BYTES } from '../lib/roles.mjs'
import { checkFolder } from '../lib/spec.mjs'
import { specPath } from '../lib/store.mjs'

const E = 'e'
const body = (title, plan, design = '') => ['# ' + title, '', '## Intent', '', 'Why.', '', '## Decisions', '', '## Design', '', design, '',
  '## Plan', '', plan, '', '## Open questions', '', '## Evidence', ''].join('\n')
const sub = (name) => '- **' + name + '** — sub-effort\n  Do ' + name + '.'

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

const sizeProblems = (repo, folder) => checkFolder(repo, E, folder).problems.map((p) => p.problem).filter((p) => p.includes('too big'))

test('a spec past what one part of a brief holds is refused, naming the split', (t) => {
  const repo = world(t, { '.': body('Root', '', 'x'.repeat(PART_BYTES + 1)) })
  const [problem, ...rest] = sizeProblems(repo, '.')
  assert.match(problem, /split it: give tasks specs of their own \(task promotion\), or move entries into sub-efforts/)
  assert.deepEqual(rest, [])
})

test('a spec is measured as a prober reads it: its raw text fits one part, its numbered lines do not', (t) => {
  const lines = Array.from({ length: Math.ceil((PART_BYTES - 2000) / 100) }, () => 'y'.repeat(99)).join('\n')
  const repo = world(t, { '.': body('Root', '', lines) })
  assert.ok(Buffer.byteLength(body('Root', '', lines)) < PART_BYTES)
  assert.equal(sizeProblems(repo, '.').length, 1)
})

test('text a spec links to in the store still counts as the spec', (t) => {
  const repo = world(t, { '.': body('Root', '', 'See [the rest](design/rest.md).') }, { 'design/rest.md': 'x'.repeat(PART_BYTES + 1) })
  assert.match(sizeProblems(repo, '.')[0], /split it/)
})

test('once work has merged under a folder its plan is past splitting, so its size refuses nothing', (t) => {
  const repo = world(t, { '.': body('Root', sub('a')), a: body('a', '', 'x'.repeat(PART_BYTES + 1)) })
  assert.equal(append(repo, E, 'events', [{ kind: 'merged', node: 'a/t', into: 'b', merged_sha: 's', head_sha: 's' }]).ok, true)
  assert.deepEqual(sizeProblems(repo, 'a'), [])
})

test('a sub-effort designed after work merged elsewhere is still refused past one part, while it can be split', (t) => {
  const repo = world(t, { '.': body('Root', sub('a') + '\n' + sub('b')), a: body('a', ''), b: body('b', '', 'x'.repeat(PART_BYTES + 1)) })
  assert.equal(append(repo, E, 'events', [{ kind: 'merged', node: 'a', into: 'r', merged_sha: 's', head_sha: 's' }]).ok, true)
  assert.match(sizeProblems(repo, 'b').join(), /split it/)
})

test('a spec within its bound has no size problem', (t) => {
  const repo = world(t, { '.': body('Root', sub('a')), a: body('a', '', 'x'.repeat(PART_BYTES - 1000)) })
  assert.deepEqual(sizeProblems(repo, '.'), [])
})
