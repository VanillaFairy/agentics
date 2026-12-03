// test/tier-named.test.mjs — the tier of a program's calls: a call's own tier wins, a call with work
// runs on its `<role>/<work>` row, and a row the user names in config reaches every call of its class
// through lib/run.mjs, which refuses a config row the table does not hold before anything runs.
//
// Design: docs/DESIGN.md#model-tier.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { dispatch, programContext } from '../lib/programs/common.mjs'
import { launch } from '../lib/run.mjs'
import { TIERS } from '../lib/tiers.mjs'
import { memoryLog } from './fast/harness/memory-log.mjs'
import { scriptedRunner } from './fast/harness/scripted-runner.mjs'

const RUN = '20260101-000000-test'
const NOW = () => '2026-01-01T00:00:00.000Z'
const FRAME = {
  output: {
    capability_line: 'a TOML reader', hard_constraints: [], disqualifiers: [],
    angles: [{ key: 'npm', find: 'TOML readers on npm' }], repo_question: 'where is config read',
  },
}
const SCRIPT = new Proxy({}, { get: () => [FRAME, FRAME] })

/** A scratch repo, its config holding `tiers` when given, and a context over it named `named`. */
function world(t, { tiers, named = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'agentics-tier-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q'], { cwd: home, stdio: 'pipe' })
  if (tiers) {
    mkdirSync(join(home, '.agentics'), { recursive: true })
    writeFileSync(join(home, '.agentics', 'config.json'), JSON.stringify({ tiers }))
  }
  const log = memoryLog()
  const runner = scriptedRunner(SCRIPT, { log, now: NOW })
  const ctx = programContext({ repo: home, root: home, run: RUN, log, runAgent: runner.runAgent, now: NOW, sleep: () => Promise.resolve(), dir: join(home, 'run'), named })
  return { ctx, calls: runner.calls, home }
}

const plain = ({ model, effort }) => ({ model, effort })

test("a call's own tier wins over its row", async (t) => {
  const w = world(t)
  const tier = { model: 'haiku', effort: 'xhigh' }
  await dispatch(w.ctx, { role: 'analyst', schema: 'frame', thread: 'frame', brief: 'frame it', tier })
  assert.deepEqual(w.calls.map((c) => c.tier), [tier])
})

test('a call runs on its role row, or its <role>/<work> row, and a named row stands over either', async (t) => {
  const w = world(t, {})
  await dispatch(w.ctx, { role: 'analyst', schema: 'frame', thread: 'frame', brief: 'frame it' })
  await dispatch(w.ctx, { role: 'analyst', schema: 'frame', thread: 'other', brief: 'frame it', work: 'rejudge' })
  const named = { 'analyst/rejudge': { model: 'sonnet', effort: 'low' } }
  const v = world(t, { named })
  await dispatch(v.ctx, { role: 'analyst', schema: 'frame', thread: 'third', brief: 'frame it', work: 'rejudge' })
  assert.deepEqual([...w.calls, ...v.calls].map((c) => c.tier), [plain(TIERS.analyst), plain(TIERS['analyst/rejudge']), named['analyst/rejudge']])
})

/** An attached start of a stand-in program in `w`'s repo: what it printed, and the rows its context held. */
async function started(w) {
  let seen = null
  const mod = { ARGS: {}, scopeOf: () => ({}), review: (ctx) => { seen = ctx.named; return { coverage: { complete: true } } } }
  const out = await launch({ argv: ['review'], cwd: w.home, env: {}, now: () => new Date(NOW()), heartbeatMs: 20, load: async () => mod, runner: () => async () => ({}) })
  return { out, seen }
}

test("the config's tiers reach the program's context as named rows", async (t) => {
  const { out, seen } = await started(world(t, { tiers: { planner: 'sonnet/xhigh' } }))
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.deepEqual(seen, { planner: { model: 'sonnet', effort: 'xhigh' } })
})

test('a config row the table does not hold is refused before the program starts, naming it', async (t) => {
  const { out, seen } = await started(world(t, { tiers: { implementor: 'opus/high' } }))
  assert.equal(out.ok, false)
  assert.equal(out.error.kind, 'config_unreadable')
  assert.match(out.error.message, /implementor/)
  assert.equal(seen, null, 'the program never ran')
})
