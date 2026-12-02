// test/migrate-dial-to-rows.test.mjs — the one-shot that keeps an open execution opened at `low` or
// `max` on the tiers its dial gave, through one `tiers_named` record.
//
// Design: docs/DESIGN.md#migrations.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { append, readLog } from '../lib/ledger.mjs'
import { namedRows } from '../lib/tiers.mjs'
import { plan } from '../tools/migrate-dial-to-rows.mjs'

const E = 'e'
const OPEN_LOW = '20261101-120000'
const OPEN_NORMAL = '20261101-130000'
const CLOSED_MAX = '20261101-140000'

/** A store holding effort `e` with one execution per stamp, its envelope at `dial`, the closed one closed. */
function storeOf(t) {
  const repo = mkdtempSync(join(tmpdir(), 'agentics-dial-rows-')).split('\\').join('/')
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 3 }))
  for (const [stamp, dial] of [[OPEN_LOW, 'low'], [OPEN_NORMAL, 'normal'], [CLOSED_MAX, 'max']]) {
    const dir = join(repo, '.agentics', E, '.state', 'executions', stamp)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'execution.json'), JSON.stringify({ stamp, root: '.', base_branch: 'main', base_sha: 'a'.repeat(40), dial, pace: 'balanced', commands: {} }))
  }
  assert.equal(append(repo, E, 'state:' + CLOSED_MAX, [{ kind: 'closed', status: 'done' }]).ok, true)
  return repo
}

const named = (repo, stamp) => readLog(repo, E, 'state:' + stamp).entries.filter((e) => e.kind === 'tiers_named')

/** The tiers the `low` dial gave each row, as its mapping stood. */
const LOW = {
  scout: { model: 'sonnet', effort: 'high' },
  historian: { model: 'sonnet', effort: 'medium' },
  'doc-researcher': { model: 'sonnet', effort: 'medium' },
  analyst: { model: 'sonnet', effort: 'high' },
  'analyst/relocate': { model: 'haiku', effort: 'low' },
  'analyst/rejudge': { model: 'haiku', effort: 'low' },
  ruler: { model: 'sonnet', effort: 'high' },
  reviewer: { model: 'sonnet', effort: 'high' },
  auditor: { model: 'sonnet', effort: 'high' },
  planner: { model: 'sonnet', effort: 'xhigh' },
  implementer: { model: 'sonnet', effort: 'high' },
  'implementer/marked': { model: 'sonnet', effort: 'high' },
  'test-author': { model: 'sonnet', effort: 'high' },
  investigator: { model: 'sonnet', effort: 'medium' },
}

test('an open low execution gets one tiers_named record of the low mapping; a normal or closed one none; a second run writes nothing', (t) => {
  const repo = storeOf(t)
  const dry = plan(repo)
  assert.deepEqual(dry.would_write.map((w) => w.execution), [OPEN_LOW])
  assert.deepEqual(named(repo, OPEN_LOW), [], 'a dry run writes nothing')

  const out = plan(repo, { write: true })
  assert.deepEqual(out.written.map((w) => w.execution), [OPEN_LOW])
  const [record, ...more] = named(repo, OPEN_LOW)
  assert.deepEqual(more, [])
  assert.deepEqual(record.rows, LOW)
  assert.equal(record.ground, 'from the dial it was opened with: low')
  assert.deepEqual(namedRows({ entries: [record] }).rows, LOW, 'the runtime reads the rows as written')
  assert.deepEqual([named(repo, OPEN_NORMAL), named(repo, CLOSED_MAX)], [[], []])

  assert.deepEqual(plan(repo, { write: true }).written, [], 'a second run writes nothing')
  assert.equal(named(repo, OPEN_LOW).length, 1)
})
