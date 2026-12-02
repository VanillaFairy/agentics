// test/fast/numbers-table.test.mjs — pins the lint rule that keeps compared numbers in the numbers
// table: an ALL_CAPS numeric const in a program or a boundary, and a num() whose name the table
// lacks, are findings.
//
// Design: docs/DESIGN.md#the-numbers-table.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { applies, check } from '../../tools/rules/numbers-table.mjs'

const [known, other] = Object.keys(JSON.parse(readFileSync(new URL('../../lib/numbers.json', import.meta.url), 'utf8')))
const PROGRAM = 'lib/programs/survey.mjs'
const lines = (src, path = PROGRAM) => check(src, path).map((v) => v.line)

test('it applies to lib/ and nothing else', () => {
  for (const path of [PROGRAM, 'lib/boundaries/merge.mjs', 'lib/store.mjs']) assert.ok(applies.test(path), path)
  for (const path of ['tools/lint.mjs', 'test/fast/numbers-table.test.mjs', 'lib/numbers.json']) assert.ok(!applies.test(path), path)
})

test('a top-level ALL_CAPS const of numeric arithmetic in a program or a boundary is a finding', () => {
  assert.deepEqual(lines('const x = 1\nconst WAIT_MS = 10 * 60 * 1000\n'), [2])
  assert.deepEqual(lines('export const SHARE = 0.5 // why\n', 'lib/boundaries/merge.mjs'), [1])
})

test('outside programs and boundaries, or not a numeric literal, or not top-level, or not ALL_CAPS, is no finding', () => {
  assert.deepEqual(lines('const WAIT_MS = 2000\n', 'lib/store.mjs'), [])
  assert.deepEqual(lines("const NAME = 'x'\nconst TWICE = WAIT * 2\nconst KINDS = [1, 2]\n"), [])
  assert.deepEqual(lines('function f() {\n  const WAIT_MS = 2000\n}\nconst waitMs = 2000\n'), [])
})

test('a num() call naming a row is no finding; an unknown or computed name is', () => {
  assert.deepEqual(lines("const a = num('" + known + "')\nconst b = num(c ? '" + known + "' : \"" + other + "\")\n", 'lib/store.mjs'), [])
  assert.deepEqual(lines("const a = num('no_such_number')\n", 'lib/store.mjs'), [1])
  assert.deepEqual(lines('const a = num(name)\nconst b = num(`' + known + '`)\n', 'lib/store.mjs'), [1, 2])
})

test("num's own definition and a method or a longer name ending in num are not calls of it", () => {
  assert.deepEqual(lines('export function num(name) {}\nx.num(y)\nenum(z)\n', 'lib/store.mjs'), [])
})
