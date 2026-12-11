// test/harness/fixed-effort.mjs — the fixed effort (docs/DESIGN.md#self-checks): the project in
// test/fixtures/fixed-effort/repo at a commit that is the same on every machine, the effort's stored
// store copied in as its `.agentics/`, and one pass of the execute program over a scripted host that
// answers each call from what its brief asks. Returns every call's opening, in dispatch order.

import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { writeSessionCommands } from '../../lib/boundaries/execution.mjs'
import { executionContext } from '../../lib/boundaries/records.mjs'
import { ensureIntegration } from '../../lib/integration.mjs'
import { executionLog } from '../../lib/ledger.mjs'
import { programContext } from '../../lib/programs/common.mjs'
import { execute } from '../../lib/programs/execute.mjs'
import { ROOT_ID, agenticsRoot, executionDir, mkdirState, posix, specPath } from '../../lib/store.mjs'
import { closingRound, hitTurn, scoutStep } from '../fast/harness/scout.mjs'
import { scriptedRunner } from '../fast/harness/scripted-runner.mjs'

// leaf-close, merge-batch and the suite gate measure through `node --test` grandchildren, which
// run nothing under the test runner's marker.
delete process.env.NODE_TEST_CONTEXT

export const FIXTURE = fileURLToPath(new URL('../fixtures/fixed-effort/', import.meta.url))
export const STORE = join(FIXTURE, 'store')
export const EFFORT = 'fx'
export const NOW = '2026-01-01T00:00:00.000Z'
const STAMP = '20260101-000000'
const COMMANDS = {
  suite: 'node --test --test-reporter=spec', test_one: 'node --test --test-reporter=spec {file}',
  absent: { build: true, typecheck: true, lint: true },
}
/** A pass that asks for more calls than this is looping on a canned answer, not running the effort. */
const MOST_CALLS = 200

/** Every commit, ours and lib's, at one identity and one date, so a sha is the same on every machine. */
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@fixture', GIT_AUTHOR_DATE: NOW,
  GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@fixture', GIT_COMMITTER_DATE: NOW,
}
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...GIT_ENV } }).trim()

/** The fixture's project committed on `main` in `dir`; its sha. */
export function fixtureRepo(dir) {
  cpSync(join(FIXTURE, 'repo'), dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.email', GIT_ENV.GIT_AUTHOR_EMAIL)
  git(dir, 'config', 'user.name', GIT_ENV.GIT_AUTHOR_NAME)
  git(dir, 'config', 'core.autocrlf', 'false')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  return git(dir, 'rev-parse', 'HEAD')
}

// ------------------------------------------------------------------ what the host does on disk

const COUNT_TEST = [
  "import { test } from 'node:test'", "import assert from 'node:assert/strict'", '',
  "import { count } from '../src/count.mjs'", '',
  "test('count counts the words words finds', () => assert.equal(count(' a  b\\n'), 2))",
  "test('count of an empty text is 0', () => assert.equal(count(''), 0))", '',
].join('\n')
const COUNT = "import { words } from './words.mjs'\n\nexport const count = (text) => words(text).length\n"
const SUMMARY = "import { words } from './words.mjs'\n\nexport const summary = (text) => words(text).length + ' words'\n"
const SUMMARY_TEST = [
  "import { test } from 'node:test'", "import assert from 'node:assert/strict'", '',
  "import { summary } from '../src/summary.mjs'", '',
  "test('summary says the count in a sentence', () => assert.equal(summary('a b'), '2 words'))", '',
].join('\n')
const REPORT_SPEC = [
  '# The report', '', '## Intent', '', 'Print the report of a text.', '', '## Decisions', '',
  '## Design', '', 'One banner file the report prints first.', '', '## Plan', '',
  '- **banner** — task · realises: D2 · goal: G3 · rigor: trivial · lines: 150 · dispatch: producer=haiku/low · expects: src/banner.txt',
  '  Write the banner', '  - [ ] the banner says ok — check: `node check.mjs banner`', '',
  '## Open questions', '', '## Evidence', '', "The root's.", '',
].join('\n')

/** What each producer's first round writes: an implementer's files are committed, a test author's only written. */
const WRITES = {
  'test-author|count-red': { 'test/count-test.mjs': COUNT_TEST },
  'implementer|count-green': { 'src/count.mjs': COUNT },
  'implementer|summary': { 'src/summary.mjs': SUMMARY, 'test/summary-test.mjs': SUMMARY_TEST },
  'implementer|report/banner': { 'src/banner.txt': 'ok\n' },
  'implementer|report/banner-test': {
    'test/banner-test.mjs': "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { readFileSync } from 'node:fs'\n\n" +
      "test('the banner says ok', () => assert.equal(readFileSync('src/banner.txt', 'utf8'), 'ok\\n'))\n",
  },
  'implementer|summary-guard': { 'test/summary-guard-test.mjs': SUMMARY_TEST },
}

/**
 * The reactions the fixed effort scripts, one of each kind its rows count. The banner's first round
 * returns a premise its entry no longer holds (a producer's request); its planner answers it leaving
 * the banner as it was asked, so the line ends and its Design section is reopened (rung 4), whose
 * round the script answers with the banner's entry rewritten. The report's first folder review
 * returns a finding with a check, which goes to its planner as one request, answered by a task. The
 * root's first review returns a finding too, which the run answers by rewriting the user's task list
 * (a recomposition adding a guard task); its second returns the same cause after that task passed,
 * so the line ends and the root parks on its Design part, drafted by its planner for the user: the
 * pass's one stop.
 */
const ROOT_FINDING = (id) => ({
  id, severity: 'critical', claim: 'nothing guards the summary sentence', evidence: 'src/summary.mjs:3', failure_scenario: 'a reworded summary goes unseen',
  remedy: 'code', units: ['criterion:summary#1'], check: 'node --test test/summary-guard-test.mjs',
})
const GUARD = {
  op: 'add', name: 'summary-guard', title: 'Guard the summary sentence', decisions: ['D2'], goal: ['G2'], expects: ['test/summary-guard-test.mjs'], rigor: 'trivial',
  acceptance: [{ text: 'the summary sentence is guarded', check: 'node --test test/summary-guard-test.mjs' }],
}
const PREMISE = {
  status: 'request', kind: 'premise', names: [{ what: 'file', ref: 'src/banner.txt' }], tried: 'read the entry', text: 'the banner should end with a newline, which its entry does not say', concerns: [],
}
const REOPENED_SPEC = REPORT_SPEC.replace('One banner file the report prints first.', 'One banner file the report prints first, one line ending in a newline.')
  .replace('  Write the banner', '  Write the banner, one line ending in a newline')
const FINDING_SPEC = REOPENED_SPEC.replace('## Open questions', [
  '- **banner-test** — task · realises: D2 · goal: G3 · rigor: trivial · lines: 150 · dispatch: producer=sonnet/medium · after: banner · expects: test/banner-test.mjs',
  '  Test the banner', '  - [ ] a test reads the banner — check: `node --test test/banner-test.mjs`', '', '## Open questions'].join('\n'))
const FINDING = (units) => ({
  id: 'F1', severity: 'critical', claim: 'no test reads the banner', evidence: 'src/banner.txt:1', failure_scenario: 'a banner edit breaks the report unseen',
  remedy: 'code', units: units.filter((u) => u === 'file:src/banner.txt'), check: 'node --test test/banner-test.mjs',
})

/** How many calls of `call`'s role on its node this one makes: what a scripted reaction answers. */
const nthOf = (seen, call) => {
  const key = call.role.name + '|' + call.node
  seen.set(key, (seen.get(key) || 0) + 1)
  return seen.get(key)
}

function play(call, repo, first, nth, seen) {
  if (call.role.name === 'planner') {
    // A recomposition or a draft of a spec the user wrote edits no file.
    if (!/^planner:/.test(call.thread.key)) return
    mkdirSync(dirname(specPath(repo, EFFORT, call.node)), { recursive: true })
    if (String(call.brief || '').includes('findings of the folder review')) seen.set('finding', true)
    writeFileSync(specPath(repo, EFFORT, call.node), seen.get('finding') ? FINDING_SPEC : nth >= 3 ? REOPENED_SPEC : REPORT_SPEC)
    return
  }
  if (first && call.role.name === 'implementer' && call.node === 'report/banner') return
  // The banner's work comes on the round after its request, whichever round number that is.
  const files = (call.round === 1 || call.node === 'report/banner') && /^producer:/.test(call.thread.key) && WRITES[call.role.name + '|' + call.node]
  if (!files) return
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(call.cwd, path)), { recursive: true })
    writeFileSync(join(call.cwd, path), text)
  }
  if (call.role.name === 'implementer') {
    git(call.cwd, 'add', '-A')
    git(call.cwd, 'commit', '-q', '-m', 'make ' + call.node)
  }
}

// ------------------------------------------------------------------ what the host returns

/** The bullets under a brief's `heading`, up to the next heading. */
const listed = (brief, heading) => {
  const after = String(brief).split(heading)[1]
  return after === undefined ? [] : after.split('\n## ')[0].split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2).trim())
}
/** A prober's units: the `- <axis>@<section>` lines of its brief. */
const proberUnits = (brief) => [...String(brief).matchAll(/^- (\S+@\S+)/gm)].map((m) => m[1])
const clean = (units) => units.map((unit) => ({ unit, ruling: 'clean', why: 'read it' }))

/** The step the scripted host plays for `call`: a return made from what its brief asks. */
function answer(call, baseSha, first) {
  const role = call.role.name
  const thread = call.thread.key
  const last = thread.split('/').pop()
  if (role === 'implementer' && call.node === 'report/banner' && first) return { output: PREMISE }
  if (role === 'scout' || role === 'historian' || role === 'doc-researcher') {
    if (role === 'historian') return scoutStep({ hits: [{ commit: baseSha, note: 'the base holds words' }] })
    if (role === 'doc-researcher') return scoutStep({ hits: [{ url: 'https://nodejs.org/api/test.html', note: 'node:test runs the tests' }] })
    if (/locate$/.test(last)) return closingRound('nothing here bears on it')
    return hitTurn([{ path: 'src/words.mjs', line: 1, note: 'words splits a text' }])
  }
  if (role === 'planner' && /^recompose:/.test(thread)) return { output: { status: 'recomposed', entries: [GUARD], proof: GUARD.acceptance[0].check, text: 'a task guards it' } }
  if (role === 'planner' && /^draft:/.test(thread)) return { output: { status: 'drafted', section_text: 'The summary sentence is guarded by a test of its own.', text: '' } }
  if (role === 'planner') return { output: { status: 'written', text: '' } }
  if (role === 'implementer' || role === 'test-author') return { output: { status: 'done', text: 'did the work', concerns: [] } }
  if (role === 'auditor') {
    return { output: {
      mutations: [{ file: 'src/count.mjs', find: 'words(text).length', replace: 'words(text).length + 1', expect_failing: ['test/count-test.mjs'] }],
      units: listed(call.brief, '## The units you rule').map((unit) => ({ unit, ruling: 'examined', why: 'read it' })), retire: [], text: '',
    } }
  }
  if (role === 'reviewer' && thread === 'integration:report:1') {
    const units = listed(call.brief, '## The units you rule')
    return { output: {
      units: units.map((unit) => ({ unit, ruling: unit === 'file:src/banner.txt' ? 'findings' : 'clean', why: 'read it' })),
      findings: [FINDING(units)], fix_rulings: [], claims: [], notes: '',
    } }
  }
  if (role === 'reviewer' && thread === 'integration:report:2') {
    return { output: {
      units: clean(listed(call.brief, '## The units you rule')), findings: [], claims: [], notes: '',
      fix_rulings: [{ id: 'F1', status: 'fixed', evidence: 'test/banner-test.mjs reads the banner' }],
    } }
  }
  if (role === 'reviewer' && /^integration:\.:[12]$/.test(thread)) {
    const again = thread.endsWith(':2')
    return { output: {
      units: clean(listed(call.brief, '## The units you rule')), findings: [ROOT_FINDING(again ? 'F3' : 'F2')], claims: [], notes: '',
      fix_rulings: again ? [{ id: 'F2', status: 'fixed', evidence: 'test/summary-guard-test.mjs reads the summary' }] : [],
    } }
  }
  if (role === 'reviewer') {
    return { output: { units: clean(listed(call.brief, '## The units you rule')), findings: [], fix_rulings: [], claims: [], notes: '' } }
  }
  if (role === 'analyst') {
    if (last === 'plan') {
      return { output: {
        topics: [{ key: 'words', find: 'where a text is split into words', subtree: 'src' }], common_ground: [],
        history_question: 'when did words last change', docs_question: 'how does node:test report a failing test',
      } }
    }
    if (/^judge:/.test(last)) {
      return { output: {
        items: [{ topic: 'words', kind: 'behaviour', claim: 'words splits on any run of white space', spans: [{ path: 'src/words.mjs', start: 1, end: 1 }], queries: [], sources: [], rests_on: [] }],
        risks: [], units: [{ unit: 'words', ruling: 'anchored', ids: [], why: 'anchored' }],
      } }
    }
    if (last === 'axes') {
      return { output: { axes: [{ key: 'purity', charge: 'every function in src is pure', source: 'CLAUDE.md' }], guidance_read: ['CLAUDE.md'], notes: '', stop_reason: 'completed' } }
    }
    if (last === 'design-axes') {
      return { output: { axes: [{ key: 'callers', charge: 'every caller of words still reads what it read', source: 'D1' }], guidance_read: [], notes: '', stop_reason: 'completed' } }
    }
    if (/^prober:/.test(last)) {
      return { output: { findings: [], units: proberUnits(call.brief).map((unit) => ({ unit, ruling: 'clean', ids: [], why: 'read it' })), notes: '', stop_reason: 'exhausted', not_reached: '' } }
    }
  }
  throw new Error('the fixed effort has no canned return for ' + role + ' on ' + thread)
}

// ------------------------------------------------------------------ the pass

/**
 * Run the fixed effort once in a new temporary directory, removed in `t.after`. Returns each CLI
 * start as `{role, seq, resume, opening}`, in dispatch order: `opening` is what the call opened
 * with — a fresh call's system prompt file and brief, a resumed call's message — normalised so it
 * does not move with the machine (`normalise`). `repo` is where it ran, for a test's own reads.
 */
export async function runFixedEffort(t) {
  const repo = mkdtempSync(join(tmpdir(), 'agentics-fixed-effort-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const base_sha = fixtureRepo(repo)
  cpSync(STORE, agenticsRoot(repo), { recursive: true })

  const dir = executionDir(repo, EFFORT, STAMP)
  const envelope = { stamp: STAMP, root: ROOT_ID, base_branch: 'main', base_sha, pace: 'balanced', commands: COMMANDS }
  mkdirState(dir)
  writeFileSync(join(dir, 'execution.json'), JSON.stringify(envelope, null, 1) + '\n')
  writeSessionCommands(executionContext({ repo, effort: EFFORT, execution: STAMP, log: null }), envelope)
  const branch = ensureIntegration(repo, EFFORT, ROOT_ID, envelope)
  if (!branch.ok) throw new Error('the fixed effort: the effort branch: ' + branch.error)

  const log = executionLog(repo, EFFORT, STAMP)
  const script = {}
  const runner = scriptedRunner(script, { log, now: () => NOW })
  let made = 0
  const seen = new Map()
  const runAgent = (call) => {
    if (++made > MOST_CALLS) throw new Error('the fixed effort asked for more than ' + MOST_CALLS + ' calls')
    const key = call.role.name + '|' + call.node + '|' + call.thread.key
    const nth = nthOf(seen, call)
    const first = nth === 1
    play(call, repo, first, nth, seen)
    ;(script[key] ||= []).push(answer(call, base_sha, first))
    return runner.runAgent(call)
  }
  const saved = Object.fromEntries(Object.keys(GIT_ENV).map((k) => [k, process.env[k]]))
  Object.assign(process.env, GIT_ENV)
  let result
  try {
    const ctx = programContext({
      repo, run: EFFORT + '.' + STAMP, effort: EFFORT, log, now: () => NOW, dir, execution: STAMP, runAgent,
      sleep: () => new Promise((r) => setTimeout(r, 10)), env: {}, maxAgents: 1,
      resumable: { program: 'execute', scope: { effort: EFFORT, folder: ROOT_ID }, args: { effort: EFFORT, folder: ROOT_ID } },
    })
    result = await execute(ctx, {
      effort: EFFORT, folder: ROOT_ID, pace: 'balanced', plan_only: false, pause: false, budget: 0, confirmed: 0, base_ref: '', commands_file: '',
    })
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
  return { repo, result, calls: openingsOf(log.entries(), runner.starts, repo) }
}

/** The `dispatched` records joined, per session and in order, to the starts that wrote them. */
function openingsOf(entries, starts, repo) {
  const bySession = new Map()
  for (const s of starts) (bySession.get(s.session) || bySession.set(s.session, []).get(s.session)).push(s)
  const taken = new Map()
  const shas = new Map()
  return entries.filter((e) => e.kind === 'dispatched').map((d) => {
    const i = taken.get(d.session) || 0
    taken.set(d.session, i + 1)
    const start = (bySession.get(d.session) || [])[i]
    if (!start) throw new Error('the fixed effort: no start wrote dispatch ' + d.dispatch)
    const promptFile = start.args[start.args.indexOf('--system-prompt-file') + 1]
    const system = start.resume ? '' : readFileSync(promptFile, 'utf8')
    return { role: d.role, seq: d.seq, resume: start.resume, system: normalise(system, repo, shas), opening: normalise(system + start.stdin, repo, shas) }
  })
}

/**
 * Pure but for `shas`, the numbering it shares across a run. The repository's path in either
 * spelling becomes `<repo>`, and each distinct 40-hex sha `<sha:nnn>` by first appearance, of one width
 * as a sha is, so a call's bytes do not move with how many commits the run made before it.
 */
export function normalise(text, repo, shas) {
  let out = String(text)
  for (const p of [...new Set([repo, posix(repo), repo.split('\\').join('\\\\')])]) out = out.split(p).join('<repo>')
  return out.replace(/\b[0-9a-f]{40}\b/g, (sha) => {
    if (!shas.has(sha)) shas.set(sha, '<sha:' + String(shas.size + 1).padStart(3, '0') + '>')
    return shas.get(sha)
  })
}
