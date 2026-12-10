// test/fast/effort-lines.test.mjs — pins the rule that holds the fixed effort's lines against
// tools/effort-lines.json: the lines a pass's calls give, a rise refused unless named, a fall written.
//
// Design: docs/DESIGN.md#self-checks.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { findingsOf, linesOf, written } from '../../tools/effort-lines.mjs'

const line = (calls, bytes_at_open, bytes_shared) => ({ calls, bytes_at_open, bytes_shared })

test("a role's lines count its calls, their bytes, and what each can read from the cache of the role's call before it", () => {
  const call = (role, system, brief) => ({ role, system, opening: system + brief })
  const lines = linesOf([
    call('reviewer', 'PROMPT-é ', 'one'),
    call('planner', 'PROMPT-é ', 'one'),
    call('reviewer', 'PROMPT-é ', 'onx'),
    call('reviewer', 'PROMPT-é ', 'onx'),
    call('reviewer', 'OTHER ', 'two'),
    call('reviewer', '', 'resumed'),
  ])
  const system = Buffer.byteLength('PROMPT-é ')
  const opening = Buffer.byteLength('PROMPT-é one')
  assert.deepEqual(lines.reviewer.bytes_shared, system + opening, 'the same system prompt alone though the briefs share a head, then the same whole opening; nothing past a changed prompt or in a resume')
  assert.equal(lines.reviewer.calls, 5)
  assert.equal(lines.reviewer.bytes_at_open, 3 * opening + Buffer.byteLength('OTHER two') + Buffer.byteLength('resumed'), 'measured in bytes')
  assert.deepEqual(lines.planner, line(1, opening, 0), 'against the reviewer before, not the planner between')
})

test('a line that grew is refused unless it is named; one that fell, or a role no longer opened, is written', () => {
  const reference = { lines: { reviewer: line(2, 100, 40), scout: line(1, 10, 0) } }
  const measured = { reviewer: line(2, 120, 30) }
  assert.deepEqual(findingsOf(reference, reference.lines), [])
  assert.deepEqual(findingsOf(reference, measured).map((f) => [f.cell, f.grew]).sort(),
    [['reviewer.bytes_at_open', true], ['reviewer.bytes_shared', false], ['scout.bytes_at_open', false], ['scout.calls', false]])

  const refused = written(reference, measured)
  assert.equal(refused.ok, false)
  assert.equal(refused.refused.length, 1)
  assert.match(refused.refused[0], /reviewer\.bytes_at_open` grew from 100 to 120/)
  assert.deepEqual(written(reference, measured, ['reviewer.bytes_at_open']), { ok: true, reference: { lines: measured } })
  assert.equal(written(reference, { ...reference.lines, auditor: line(1, 5, 0) }).ok, false, 'a role that joins grows from nothing')
})
