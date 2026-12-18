// test/paused-start.test.mjs — a start of an execution the session's pause holds, through
// lib/run.mjs's claim (`admit` in lib/programs/execute.mjs): the run's own starts leave it paused and
// start nothing; the session's start is refused naming the pause, and only `--resume` lifts it.
//
// Design: docs/DESIGN.md#session-calls.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { pausedAt } from '../lib/boundaries/execution.mjs'
import { relaunchRun } from '../lib/boundary.mjs'
import { append, executionLog, readLog } from '../lib/ledger.mjs'
import { launch } from '../lib/run.mjs'
import { effortDir, executionDir, executionRunId, runJsonPath, writeJson } from '../lib/store.mjs'

const E = 'e'
const STAMP = '20260101-000000'
const RUN = executionRunId(E, STAMP)

/** An effort whose one execution on its root ran once and ended, with the session's pause standing on it. */
function pausedEffort(t) {
  const repo = mkdtempSync(join(tmpdir(), 'paused-start-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  mkdirSync(effortDir(repo, E), { recursive: true })
  mkdirSync(executionDir(repo, E, STAMP), { recursive: true })
  writeJson(join(executionDir(repo, E, STAMP), 'execution.json'), { stamp: STAMP, root: '.' })
  writeJson(runJsonPath(repo, RUN), { run: RUN, program: 'execute', raw: { effort: E }, pid: 0, heartbeat_at: new Date(0).toISOString() })
  const log = executionLog(repo, E, STAMP)
  log.append('run', { program: 'execute', scope: { effort: E, folder: '.' }, pid: 0 })
  log.append('ended', { result: { status: 'done', file: '', complete: false } })
  assert.equal(append(repo, E, 'events', [{ kind: 'paused', node: '', execution: STAMP, by: 'session' }]).ok, true)
  return repo
}

/** `launch` over a fake child: every start it makes is in `spawned`, and no run's process is created. */
function starter(repo) {
  const spawned = []
  const start = (opts) => launch({
    cwd: repo, env: {}, runner: () => async () => { throw new Error('no call is made') }, alive: () => false,
    spawnChild: ({ args }) => { spawned.push(args); return 4242 }, ...opts,
  })
  return { spawned, start }
}

const pauseOf = (repo) => pausedAt(readLog(repo, E, 'events').entries, STAMP)

test("a paused execution: the run's own start leaves it paused, the session's is refused naming the pause, and --resume lifts it", async (t) => {
  const repo = pausedEffort(t)
  const pause = pauseOf(repo)
  const { spawned, start } = starter(repo)

  const own = await relaunchRun(repo, RUN, { launchRun: start })
  assert.deepEqual(own, { ok: true, relaunched: null }, 'the run starts itself on none of its answers while the pause stands')

  const session = await start({ argv: ['execute', '--effort', E, '--repo', repo, '--detach'] })
  assert.equal(session.ok, false)
  assert.equal(session.error.kind, 'paused')
  assert.equal(session.error.paused, pause)
  assert.match(session.error.message, /--resume/, 'the refusal names what ends the pause')
  assert.deepEqual(spawned, [], 'nothing started')
  assert.equal(pauseOf(repo), pause, 'the pause stands')

  const resumed = await start({ argv: ['execute', '--effort', E, '--repo', repo, '--detach', '--resume'] })
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.run, RUN)
  assert.equal(pauseOf(repo), 0, "the start on the user's word lifted the pause")
  assert.equal(spawned.length, 1)
})
