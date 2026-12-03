// test/fixed-effort.test.mjs — the fixed effort's lines (docs/DESIGN.md#self-checks): one scripted
// pass of test/fixtures/fixed-effort, its calls per role, bytes at open and bytes shared from the
// first byte held against tools/effort-lines.json.
//
// Write mode: `AGENTICS_EFFORT_LINES=write node --test test/fixed-effort.test.mjs` refreshes the
// reference; a line that grew is written only when `AGENTICS_ACCEPT` names it (`<role>.<line>`, by
// commas), and the commit says what pays for it.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { STORE_VERSION } from '../lib/store.mjs'
import { REFERENCE, findingsOf, linesOf, said, written } from '../tools/effort-lines.mjs'
import { STORE, runFixedEffort } from './harness/fixed-effort.mjs'

const T = { timeout: 600_000 }
const REFERENCE_PATH = fileURLToPath(new URL('../' + REFERENCE, import.meta.url))
const WRITE = process.env.AGENTICS_EFFORT_LINES === 'write'

test("the fixture's store is at the store's version", () => {
  const { version } = JSON.parse(readFileSync(STORE + '/.state/store.json', 'utf8'))
  assert.equal(version, STORE_VERSION, 'run the one-shot migration on the fixture first: node tools/migrate-to-' + STORE_VERSION +
    '.mjs --store test/fixtures/fixed-effort/store --yes')
})

test('the fixed effort runs to its end and its lines hold the reference', T, async (t) => {
  const { result, calls } = await runFixedEffort(t)
  assert.deepEqual([result.parked.map((p) => [p.id, p.return]), result.escalations, result.faults], [[['.', 'needs_respec']], [], []],
    "the pass stops only on the root's section its planner drafted for the user: " + JSON.stringify(result.coverage))
  const measured = linesOf(calls)
  const reference = JSON.parse(readFileSync(REFERENCE_PATH, 'utf8'))
  if (WRITE) {
    const accepted = String(process.env.AGENTICS_ACCEPT || '').split(',').map((s) => s.trim()).filter(Boolean)
    const out = written(reference, measured, accepted)
    assert.ok(out.ok, (out.refused || []).join('\n'))
    writeFileSync(REFERENCE_PATH, JSON.stringify(out.reference, null, 2) + '\n', 'utf8')
    return
  }
  assert.deepEqual(findingsOf(reference, measured).map(said), [])
})
