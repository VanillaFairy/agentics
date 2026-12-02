// test/fast/static-counts.test.mjs — pins the lint rule that holds lib/'s dispatch sites and kinds of
// stop against tools/counts.json: one joining or leaving unnamed is a finding, one leaving with a
// `left` row whose next_catch resolves is clean.
//
// Design: docs/DESIGN.md#self-checks.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { applies, countsOf, exportsOf, findingsOf } from '../../tools/rules/static-counts.mjs'

const PROGRAM = 'lib/programs/thing.mjs'
const program = (body) => "import { dispatch } from './common.mjs'\n\nexport async function thing(ctx) {\n" + body + '}\n'
const TWO = program("  await dispatch(ctx, { role: 'analyst', thread: 'a' })\n  await dispatch(ctx, { role: 'ruler', thread: 'b' })\n")
const ONE = program("  await dispatch(ctx, { role: 'analyst', thread: 'a' })\n")

const computed = (source) => countsOf(new Map([[PROGRAM, source]]))
const reference = (sites, left = []) => JSON.stringify({ dispatch_sites: sites, stop_kinds: [], left, shown: {} }, null, 2)
const CATCHER = new Map([['lib/guard.mjs', exportsOf('export function guard() {}\n')]])
const exportsAt = (file) => CATCHER.get(file) ?? null
const messages = (text, source) => findingsOf(text, computed(source), exportsAt).map((f) => f.message)
const leftRow = (next_catch) => ({ what: PROGRAM + ':thing:ruler', admitted_by: 'a replay', next_catch })

test('it judges the reference file and nothing else', () => {
  assert.ok(applies.test('tools/counts.json'))
  for (const path of [PROGRAM, 'tools/budgets.json', 'lib/numbers.json']) assert.ok(!applies.test(path), path)
})

test('a dispatch site the reference does not hold joins the count', () => {
  const found = messages(reference([PROGRAM + ':thing:analyst']), TWO)
  assert.equal(found.length, 1)
  assert.match(found[0], /thing:ruler` joins the count/)
})

test('a site that left with no `left` row is a finding; with a valid row it is clean', () => {
  const sites = [PROGRAM + ':thing:analyst', PROGRAM + ':thing:ruler']
  assert.match(messages(reference(sites), ONE).join('\n'), /thing:ruler` left the count/)
  assert.deepEqual(messages(reference(sites, [leftRow('lib/guard.mjs:guard')]), ONE), [])
})

test('a `left` row whose next_catch names no file, or no export of it, is a finding', () => {
  const sites = [PROGRAM + ':thing:analyst']
  assert.equal(messages(reference(sites, [leftRow('lib/nowhere.mjs:guard')]), ONE).length, 1)
  assert.equal(messages(reference(sites, [leftRow('lib/guard.mjs:missing')]), ONE).length, 1)
})

test('a `left` row for a site still in the source is a finding', () => {
  const sites = [PROGRAM + ':thing:analyst', PROGRAM + ':thing:ruler']
  assert.match(messages(reference(sites, [leftRow('lib/guard.mjs:guard')]), TWO).join('\n'), /still in the source/)
})

test('a role given as a variable, a judged dispatch and a repeat are each one site', () => {
  const source = program(
    '  await dispatch(ctx, { role: name, thread: name })\n' +
    "  await dispatchJudge({ producer, judge, run: () => dispatch(ctx, { role: 'reviewer' }) })\n" +
    "  await dispatch(ctx, { role: 'reviewer' }) // dispatch(ctx, { role: 'x' })\n")
  assert.deepEqual(computed(source).dispatch_sites,
    [PROGRAM + ':thing:dynamic', PROGRAM + ':thing:reviewer', PROGRAM + ':thing:reviewer#2'])
})

test("a stop kind is the builder's literal kind argument, or the place it is computed", () => {
  const stops = "export function stops(node, status) {\n  return [escalated(node, 'blocked'), parked(node, 'plan_' + status), fault(node, \"git\", '')]\n}\n"
  const wrapper = "function fault(xc, node, channel) {}\nexport const wrap = (xc, n) => fault(xc, n, 'program')\n"
  assert.deepEqual(countsOf(new Map([[PROGRAM, stops], ['lib/wrap.mjs', wrapper]])).stop_kinds,
    ['escalated:blocked', 'fault:git', 'fault:program', 'parked:' + PROGRAM + ':stops:dynamic'].sort())
})
