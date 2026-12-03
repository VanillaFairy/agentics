// test/fast/lookup.test.mjs — the path lookup: every path a text names that the tree holds as a file,
// once, in the order named; nothing outside the tree, no identifier (docs/DESIGN.md#probe).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { lookupOf } from '../../lib/search/pin.mjs'

function tree(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'agentics-lookup-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(root, p, '..'), { recursive: true })
    writeFileSync(join(root, p), text)
  }
  return { root, sha: '' }
}

test('every path the text names that the tree holds as a file is a ground hit, once, in the order named', (t) => {
  const at = tree(t, { 'src/limiter.js': 'x\n', 'docs/REVIEW.md': 'y\n', 'README.md': 'z\n' })
  const out = lookupOf(at, 'Edit `src/limiter.js`, then docs/REVIEW.md; see src/limiter.js again and README.md.')
  assert.deepEqual(out.hits.map((h) => [h.path, h.line, h.label]), [['src/limiter.js', 1, 'ground'], ['docs/REVIEW.md', 1, 'ground'], ['README.md', 1, 'ground']])
  assert.equal(out.status, 'done')
  assert.equal(out.tree, at)
})

test('a name the tree lacks, a directory, an identifier or a path leaving the tree is no hit', (t) => {
  const at = tree(t, { 'src/a.js': 'x\n' })
  const out = lookupOf(at, 'src/missing.js, the src directory src/, tokenBucket.refill(), ../outside.js and /etc/passwd')
  assert.deepEqual(out.hits, [])
})
