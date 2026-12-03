// test/fast/migrate-drop-notes.test.mjs — pins the one-shot retirement of the probe findings stored
// at severity `note`, which left the prober's ladder: each is judged out of the pool, once.
//
// Design: docs/DESIGN.md#migrations.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { migrate } from '../../tools/migrate-drop-notes.mjs'

const finding = (id, severity, seq, question = 'docs/a.md') => ({
  kind: 'item', seq,
  item: { id, question, topic: 'challenge:purity', kind: 'behaviour', claim: 'c ' + id, ground: [question], detail: { axis: 'purity', severity } },
})
const surveyed = (id, seq) => ({ kind: 'item', seq, item: { id, question: 'q', topic: 'core', kind: 'behaviour', claim: 'c', ground: ['src/a.mjs'], detail: { severity: 'note' } } })
const judged = (id, ruling, seq) => ({ kind: 'judged', id, ruling, at: '', seq })

/** A store directory whose project log holds `entries`. */
function storeWith(t, entries) {
  const store = mkdtempSync(join(tmpdir(), 'mdn-'))
  t.after(() => rmSync(store, { recursive: true, force: true }))
  mkdirSync(join(store, '.state', 'evidence'), { recursive: true })
  writeFileSync(join(store, '.state', 'evidence', 'items.jsonl'), entries.map((e) => JSON.stringify(e) + '\n').join(''))
  return store
}

const ITEMS = [
  finding('i-0001', 'note', 1),
  finding('i-0002', 'ambiguity', 2),
  finding('i-0003', 'note', 3, 'docs/b.md'),
  finding('i-0004', 'note', 4), judged('i-0004', 'fails', 5),
  finding('i-0005', 'note', 6), finding('i-0005', 'gap', 7),
  surveyed('i-0006', 8),
]

test('every challenge item whose latest revision is a note no judgement retired gets one judged line, once', (t) => {
  const store = storeWith(t, ITEMS)
  const path = join(store, '.state', 'evidence', 'items.jsonl')
  const before = readFileSync(path, 'utf8')

  const dry = migrate('.', { store })
  assert.deepEqual(dry.retired, [{ artefact: 'docs/a.md', ids: ['i-0001'] }, { artefact: 'docs/b.md', ids: ['i-0003'] }])
  assert.equal(readFileSync(path, 'utf8'), before, 'a dry run writes nothing')

  migrate('.', { store, write: true })
  const after = readFileSync(path, 'utf8')
  assert.ok(after.startsWith(before), 'every line already there is kept byte for byte')
  const added = after.slice(before.length).split('\n').filter(Boolean).map((l) => JSON.parse(l))
  assert.deepEqual(added.map((e) => [e.kind, e.id, e.ruling, e.seq]), [['judged', 'i-0001', 'fails', 9], ['judged', 'i-0003', 'fails', 10]])
  assert.equal(readFileSync(join(store, '.state', 'seq'), 'utf8'), '10')
  assert.deepEqual(migrate('.', { store }).retired, [], 'a second run finds nothing')
})

test('a store with no evidence log has nothing to retire', (t) => {
  const store = mkdtempSync(join(tmpdir(), 'mdn-'))
  t.after(() => rmSync(store, { recursive: true, force: true }))
  assert.deepEqual(migrate('.', { store, write: true }).retired, [])
})
