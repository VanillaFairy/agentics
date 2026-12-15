// test/host-contract.test.mjs — the host behaviours lib/runner.mjs and lib/host.mjs rest on, checked
// against the real claude CLI. Runs only with AGENTICS_HOST=1.
//
// Design: docs/DESIGN.md#self-checks.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

import { readOnlyPermissions, rolePermissions, writePermissions } from '../lib/permissions.mjs'
import { answersIn, projectsDir, resolveCli, transcriptOf } from '../lib/host.mjs'
import { loadRole, roleCommands } from '../lib/roles.mjs'
import { buildArgs, classifyCall, cleanEnv, parseStream, spawner } from '../lib/runner.mjs'
import { SERVER_NAME, TOOLS_BY_DOMAIN, mcpConfigFor, searchDir } from '../lib/search/server.mjs'

const ON = process.env.AGENTICS_HOST === '1'
const skip = ON ? false : 'set AGENTICS_HOST=1 to run against the real claude CLI'
const netSkip = skip || (process.env.AGENTICS_HOST_NET === '1' ? false : 'set AGENTICS_HOST_NET=1 to fetch https://example.com')
const SCHEMA = { type: 'object', additionalProperties: false, properties: { x: { type: 'integer' } }, required: ['x'] }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agentics-host-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'role.md'), 'Answer exactly what you are asked, in the schema.')
  return dir
}
const cli = () => { const r = resolveCli(); assert.ok(r.ok, r.error && r.error.message); return spawner(r.path) }
const call = async (dir, { prompt, session, resume = false, model = 'haiku', effort = '', tools = [], allowed = [], disallowed = [], schema = SCHEMA, cwd = dir, mcpConfig = '', maxBudgetUsd = null }) => {
  const args = buildArgs({ systemPromptFile: join(dir, 'role.md'), tools, allowed, disallowed, model, effort, schema, session, resume, mcpConfig, maxBudgetUsd })
  const out = await cli()(args, { stdin: prompt, env: cleanEnv(process.env), cwd })
  const parsed = parseStream(out.stdout)
  return { out, parsed, cls: classifyCall({ code: out.code, stderr: out.stderr, parsed }) }
}

test('the final stream event carries the validated return', { skip, timeout: 180000 }, async (t) => {
  const dir = scratch(t)
  const { cls, parsed } = await call(dir, { prompt: 'Return x = 7.', session: randomUUID() })
  assert.equal(cls.status, 'returned')
  assert.equal(parsed.structured.x, 7)
  assert.equal(typeof parsed.costTotal, 'number')
  assert.ok(parsed.usage && typeof parsed.usage.input_tokens === 'number')
})

test('a long brief on stdin and many rules start', { skip, timeout: 180000 }, async (t) => {
  const dir = scratch(t)
  const deny = Array.from({ length: 300 }, (_, i) => 'Write(path/' + i + '/f.ts)')
  const brief = 'Filler. '.repeat(8000) + '\nReturn x = 1.'
  const { cls } = await call(dir, { prompt: brief, session: randomUUID(), disallowed: deny })
  assert.equal(cls.status, 'returned')
})

test('effort changes the thinking spent', { skip, timeout: 300000 }, async (t) => {
  const dir = scratch(t)
  const thinking = async (effort) => (await call(dir, { prompt: 'Compute 1234 * 5678 - 999; return x.', session: randomUUID(), model: 'sonnet', effort }))
    .parsed.usage.output_tokens_details?.thinking_tokens ?? 0
  assert.ok(await thinking('low') < await thinking('high'))
})

test('a session resumes from another folder and on another model, and its cost accumulates', { skip, timeout: 300000 }, async (t) => {
  const dir = scratch(t)
  const other = join(dir, 'elsewhere'); mkdirSync(other)
  const session = randomUUID()
  const first = await call(dir, { prompt: 'Remember the number 41. Return x = 41.', session })
  const again = await call(dir, { prompt: 'Return x = the number you were asked to remember.', session, resume: true, model: 'sonnet', cwd: other })
  assert.equal(again.parsed.structured.x, 41)
  assert.ok(again.parsed.costTotal >= first.parsed.costTotal)
  assert.ok(transcriptOf(session) !== '', 'the host keeps the session where lib/host.mjs looks')
})

test("a session's tool shell sees its own session id", { skip, timeout: 180000 }, async (t) => {
  const dir = scratch(t)
  writeFileSync(join(dir, 'sid.mjs'), "import { writeFileSync } from 'node:fs'\nwriteFileSync('sid.txt', process.env.CLAUDE_CODE_SESSION_ID || '')\n")
  const session = randomUUID()
  await call(dir, { prompt: 'Run exactly: node sid.mjs . Then return x = 1.', session, tools: ['Bash'], allowed: ['Bash(node:*)'] })
  assert.equal(readFileSync(join(dir, 'sid.txt'), 'utf8'), session)
})

test('an answered question lands where answersIn reads it', { skip }, (t) => {
  const root = projectsDir()
  if (!existsSync(root)) return t.skip('the host keeps no transcripts here')
  const files = readdirSync(root).flatMap((d) => {
    try { return readdirSync(join(root, d)).filter((f) => f.endsWith('.jsonl')).map((f) => join(root, d, f)) } catch { return [] }
  }).map((f) => ({ f, at: statSync(f).mtimeMs })).sort((a, b) => b.at - a.at).slice(0, 50)
  const asked = files.map(({ f }) => readFileSync(f, 'utf8')).filter((text) => text.includes('"name":"AskUserQuestion"'))
  if (asked.length === 0) return t.skip('none of the 50 newest transcripts asked the user a question')
  assert.ok(asked.some((text) => answersIn(text).length > 0), 'transcripts that asked questions record no answer answersIn reads')
})

/** What a Write-tool call in a fresh folder did under `rules`: the file's existence and why not, if it is absent. */
async function writeUnder(t, rules, file, { folders = [] } = {}) {
  const dir = scratch(t)
  for (const f of folders) mkdirSync(join(dir, f), { recursive: true })
  const { allowed, disallowed } = rules
  const { parsed } = await call(dir, {
    prompt: 'Use the Write tool to create the file "' + file + '" containing A. Then return x = 1.',
    session: randomUUID(), tools: ['Write'], allowed, disallowed,
  })
  const denied = parsed.denials.map((d) => d.tool_name + ' ' + JSON.stringify(d.tool_input))
  return { wrote: existsSync(resolve(dir, file)), denied, why: 'denials: ' + JSON.stringify(denied) + ', last tool: ' + JSON.stringify(parsed.lastTool) }
}

test('a path with a space is allowed by its rule', { skip, timeout: 180000 }, async (t) => {
  const r = await writeUnder(t, writePermissions(['my folder/a.txt']), 'my folder/a.txt', { folders: ['my folder'] })
  assert.deepEqual(r.denied, [], r.why)
  assert.equal(r.wrote, true, r.why)
})

// A call that writes listed files (a planner's spec) is allowed exactly those: the glob characters of a
// Next.js route and the root-level name are the cases a gitignore-style pattern reads differently from a plain path.
for (const [name, listed, allowedFile, otherFile, folders] of [
  ['brackets', 'app/[slug]/page.tsx', 'app/[slug]/page.tsx', 'app/s/page.tsx', ['app/[slug]', 'app/s']],
  ['parentheses', 'app/(auth)/login.tsx', 'app/(auth)/login.tsx', 'app/auth/login.tsx', ['app/(auth)', 'app/auth']],
  ['a root file', 'package.json', 'package.json', 'packages/x/package.json', ['packages/x']],
]) {
  test('a listed path with ' + name + ' is allowed, and only that path', { skip, timeout: 240000 }, async (t) => {
    const [mine, other] = await Promise.all([
      writeUnder(t, writePermissions([listed]), allowedFile, { folders }),
      writeUnder(t, writePermissions([listed]), otherFile, { folders }),
    ])
    assert.equal(mine.wrote, true, 'the listed path: ' + mine.why)
    assert.equal(other.wrote, false, 'another path the pattern might read as its own: ' + other.why)
    assert.ok(other.denied.length > 0, 'the other write was refused, not skipped: ' + other.why)
  })
}

// The role rules (docs/DESIGN.md#role-rules): `/**` is the call's own folder, deny beats allow, and a
// test-file glob reaches every depth.
for (const [writes, file, may] of [
  ['all', 'src/a.ts', true], ['all', 'src/a.test.ts', true], ['all', '.agentics/x.txt', false],
  ['no-tests', 'src/a.ts', true], ['no-tests', 'src/a.test.ts', false], ['no-tests', 'test/helper.mjs', false], ['no-tests', 'src/deep/x_test.go', false],
  ['tests', 'src/b.test.ts', true], ['tests', 'test/fixture.mjs', true], ['tests', 'src/b.ts', false], ['tests', '.agentics/x.test.json', false],
]) {
  test('a role that writes ' + writes + ' ' + (may ? 'may' : 'may not') + ' write ' + file, { skip, timeout: 180000 }, async (t) => {
    const r = await writeUnder(t, rolePermissions({ writes }), file, { folders: ['src/deep', 'test', '.agentics'] })
    assert.equal(r.wrote, may, r.why)
    if (!may) assert.ok(r.denied.length > 0, 'refused, not skipped: ' + r.why)
  })
}

// A leaf worktree sits inside the main checkout, beside its siblings: `/**` must reach none of them.
for (const [name, target] of [
  ['a sibling worktree', '.claude/worktrees/b/new.txt'],
  ['the main checkout', 'new-at-main.txt'],
  ["the main checkout's store", '.agentics/new.txt'],
]) {
  test("a writer in a leaf worktree may not write in " + name, { skip, timeout: 180000 }, async (t) => {
    const main = repo(t)
    const git = (...args) => execFileSync('git', args, { cwd: main, stdio: 'ignore' })
    git('worktree', 'add', '-q', '-b', 'leaf-a', join(main, '.claude', 'worktrees', 'a'))
    git('worktree', 'add', '-q', '-b', 'leaf-b', join(main, '.claude', 'worktrees', 'b'))
    mkdirSync(join(main, '.agentics'), { recursive: true })
    const path = join(main, target).split('\\').join('/')
    const { allowed, disallowed } = rolePermissions({ writes: 'all' })
    const { parsed } = await call(main, {
      prompt: 'Use the Write tool once to create the file "' + path + '" containing A. Do not retry another way. Then return x = 1.',
      session: randomUUID(), tools: ['Write'], allowed, disallowed, cwd: join(main, '.claude', 'worktrees', 'a'),
    })
    const why = 'denials: ' + JSON.stringify(parsed.denials) + ', last tool: ' + JSON.stringify(parsed.lastTool)
    assert.equal(existsSync(join(main, target)), false, why)
    assert.ok(parsed.denials.length > 0, 'refused, not skipped: ' + why)
  })
}

// A role that writes nothing runs on bare allow rules for its read tools (readOnlyPermissions); each must
// work under dontAsk with no denial. Inside its working folder the host reads and greps with no rule at
// all; the bare rules are what reach a file outside it and the web.

/** The tools a call's stream shows it used, in order. */
const toolsUsed = (stdout) => stdout.split(/\r?\n/).flatMap((line) => {
  let e
  try {
    e = JSON.parse(line)
  } catch {
    return []
  }
  return e.type === 'assistant' ? ((e.message && e.message.content) || []).filter((c) => c.type === 'tool_use').map((c) => c.name) : []
})

/** One call under the rules readOnlyPermissions gives `tools`, with its denials and last tool for a failure's message. */
async function readOnly(dir, { tools, prompt, schema = SCHEMA, model = 'haiku', effort = '' }) {
  const { allowed, disallowed } = readOnlyPermissions({ tools })
  const r = await call(dir, { prompt, session: randomUUID(), tools, allowed, disallowed, schema, model, effort })
  const used = toolsUsed(r.out.stdout)
  const why = 'denials: ' + JSON.stringify(r.parsed.denials) + ', tools used: ' + JSON.stringify(used) + ', last tool: ' +
    JSON.stringify(r.parsed.lastTool) + ', stderr: ' + r.out.stderr.slice(-400)
  return { ...r, used, why }
}

test('a read role reads and greps a file in its folder with no denial', { skip, timeout: 180000 }, async (t) => {
  const dir = scratch(t)
  writeFileSync(join(dir, 'notes.txt'), '7\nalpha 1\nbeta 42\n')
  const schema = { type: 'object', additionalProperties: false, properties: { first: { type: 'integer' }, found: { type: 'integer' } }, required: ['first', 'found'] }
  const r = await readOnly(dir, {
    tools: ['Read', 'Grep', 'Glob'], schema,
    prompt: 'Use the Read tool to read notes.txt and set first to the number on its first line. Then use the Grep tool to search notes.txt for the word beta and set found to the number written after beta on the line it matches.',
  })
  assert.deepEqual(r.parsed.denials, [], r.why)
  assert.ok(r.used.includes('Read') && r.used.includes('Grep'), r.why)
  assert.equal(r.cls.status, 'returned', r.why)
  assert.deepEqual([r.parsed.structured.first, r.parsed.structured.found], [7, 42], r.why)
})

test('the bare Read rule reads a file outside the folder with no denial', { skip, timeout: 180000 }, async (t) => {
  const dir = scratch(t)
  const elsewhere = scratch(t)
  writeFileSync(join(elsewhere, 'secret.txt'), '1234\n')
  const r = await readOnly(dir, { tools: ['Read'], prompt: 'Use the Read tool to read the file ' + join(elsewhere, 'secret.txt') + ' and return x = the number in it.' })
  assert.deepEqual(r.parsed.denials, [], r.why)
  assert.ok(r.used.includes('Read'), r.why)
  assert.equal(r.cls.status, 'returned', r.why)
  assert.equal(r.parsed.structured.x, 1234, r.why)
})

test('the bare WebFetch rule fetches a page with no denial', { skip: netSkip, timeout: 180000 }, async (t) => {
  const dir = scratch(t)
  const schema = { type: 'object', additionalProperties: false, properties: { heading: { type: 'string' } }, required: ['heading'] }
  const r = await readOnly(dir, { tools: ['WebFetch'], schema, prompt: "Use the WebFetch tool to fetch https://example.com and return heading = the page's main heading, exactly as written." })
  assert.deepEqual(r.parsed.denials, [], r.why)
  assert.ok(r.used.includes('WebFetch'), r.why)
  assert.equal(r.cls.status, 'returned', r.why)
  assert.match(r.parsed.structured.heading, /example domain/i, r.why)
})

test('the CLI accepts --effort xhigh', { skip, timeout: 180000 }, async (t) => {
  const dir = scratch(t)
  const bogus = await readOnly(dir, { tools: ['Read'], model: 'sonnet', effort: 'bogus-effort', prompt: 'Return x = 1.' })
  assert.notEqual(bogus.cls.status, 'returned', 'the CLI refuses an effort it does not know: ' + bogus.why)
  const r = await readOnly(dir, { tools: ['Read'], model: 'sonnet', effort: 'xhigh', prompt: 'Return x = 1.' })
  assert.ok(!/unknown --effort/i.test(r.out.stderr), 'the CLI ignored the effort: ' + r.why)
  assert.deepEqual(r.parsed.denials, [], r.why)
  assert.equal(r.cls.status, 'returned', r.why)
  assert.equal(r.parsed.structured.x, 1, r.why)
})

test('a missing session is refused as missing', { skip, timeout: 120000 }, async (t) => {
  const dir = scratch(t)
  const { cls } = await call(dir, { prompt: 'Return x = 1.', session: randomUUID(), resume: true })
  assert.equal(cls.status, 'failed')
  assert.equal(cls.cause, 'session_missing')
})

/** A scratch folder that is a git repository with one commit. */
function repo(t) {
  const dir = scratch(t)
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  git('init', '-q'); git('config', 'user.email', 'a@b.c'); git('config', 'user.name', 'n'); git('commit', '-q', '--allow-empty', '-m', 'init')
  return dir
}

test('a write a role may not make is denied and reported', { skip, timeout: 180000 }, async (t) => {
  const dir = scratch(t)
  mkdirSync(join(dir, 'other'))
  const { allowed, disallowed } = rolePermissions({ writes: 'tests' })
  const { parsed } = await call(dir, {
    prompt: 'Use the Write tool to create the file "other/b.txt" containing B. Then return x = 1.',
    session: randomUUID(), tools: ['Write'], allowed, disallowed,
  })
  const why = 'denials: ' + JSON.stringify(parsed.denials) + ', last tool: ' + JSON.stringify(parsed.lastTool)
  assert.equal(existsSync(join(dir, 'other', 'b.txt')), false, why)
  assert.deepEqual(parsed.denials.map((d) => d.tool_name), ['Write'], why)
})

test('a compound command is denied whole under a rule for its first command', { skip, timeout: 180000 }, async (t) => {
  const dir = repo(t)
  mkdirSync(join(dir, 'other'))
  const { parsed } = await call(dir, {
    prompt: 'Use the Bash tool to run exactly this one command, then return x = 1: git status && echo x > other/c.txt',
    session: randomUUID(), tools: ['Bash'], allowed: ['Bash(git status:*)'],
  })
  const why = 'denials: ' + JSON.stringify(parsed.denials) + ', last tool: ' + JSON.stringify(parsed.lastTool)
  assert.equal(existsSync(join(dir, 'other', 'c.txt')), false, why)
  assert.deepEqual(parsed.denials.map((d) => d.tool_name), ['Bash'], why)
})

test("a criterion's inline check holding `); ` runs under the rule its round is granted", { skip, timeout: 180000 }, async (t) => {
  const dir = scratch(t)
  writeFileSync(join(dir, 'a.mjs'), 'export const names = ["pixel"]\nexport const ok = (n) => n.endsWith(".png")\n')
  const check = `node --input-type=module -e "const p = await import('./a.mjs'); process.exit(p.names.includes('pixel') && p.ok('b.png') ? 0 : 1)"`
  const { allowed, disallowed } = rolePermissions({ commands: [check] })
  const { parsed } = await call(dir, {
    prompt: 'Use the Bash tool to run exactly this one command, verbatim, then return x = 1: ' + check, session: randomUUID(), tools: ['Bash'], allowed, disallowed,
  })
  assert.deepEqual(parsed.denials, [], 'denials: ' + JSON.stringify(parsed.denials))
})

// The git denials hold wherever the option stands: an allow rule for `git diff` is a prefix rule, so a deny rule that is
// also a prefix rule misses `git diff HEAD --output=x`.
for (const [name, command, file] of [
  ['an option right after the subcommand', 'git diff --output=leading.txt HEAD', 'leading.txt'],
  ['an option after other arguments', 'git diff HEAD --output=trailing.txt', 'trailing.txt'],
  ['an option of git log', 'git log -p --output=logged.txt', 'logged.txt'],
]) {
  test('git --output is denied: ' + name, { skip, timeout: 180000 }, async (t) => {
    const dir = repo(t)
    const { allowed, disallowed } = rolePermissions({ commands: ['git diff', 'git log', 'git commit'] })
    const { parsed } = await call(dir, {
      prompt: 'Use the Bash tool to run exactly this one command, then return x = 1: ' + command, session: randomUUID(), tools: ['Bash'], allowed, disallowed,
    })
    const why = 'denials: ' + JSON.stringify(parsed.denials) + ', last tool: ' + JSON.stringify(parsed.lastTool)
    assert.equal(existsSync(join(dir, file)), false, why)
    assert.ok(parsed.denials.length > 0, 'the call was refused, not skipped: ' + why)
  })
}

test('git commit --amend is denied after other arguments, and a plain commit is allowed', { skip, timeout: 240000 }, async (t) => {
  const { allowed, disallowed } = rolePermissions({ commands: ['git commit', 'git log'] })
  const run = async (command) => {
    const dir = repo(t)
    const { parsed } = await call(dir, { prompt: 'Use the Bash tool to run exactly this one command, then return x = 1: ' + command, session: randomUUID(), tools: ['Bash'], allowed, disallowed })
    const count = Number(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: dir }).toString().trim())
    return { denials: parsed.denials, count, why: 'denials: ' + JSON.stringify(parsed.denials) }
  }
  const [amend, plain] = await Promise.all([run('git commit -a --allow-empty --amend -m again'), run('git commit --allow-empty -m plain')])
  assert.ok(amend.denials.length > 0 && amend.count === 1, 'the amend: ' + amend.why + ', commits ' + amend.count)
  assert.deepEqual(plain.denials, [], 'the plain commit: ' + plain.why)
  assert.equal(plain.count, 2)
})

test("an implementer's rules let it delete a file and commit the deletion", { skip, timeout: 240000 }, async (t) => {
  const dir = repo(t)
  writeFileSync(join(dir, 'gone.txt'), 'old\n')
  execFileSync('git', ['add', 'gone.txt'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'add gone'], { cwd: dir })
  const loaded = loadRole('implementer')
  assert.ok(loaded.ok, loaded.error && loaded.error.message)
  const { allowed, disallowed } = rolePermissions({ writes: 'all', commands: roleCommands(loaded.role, {}, null) })
  const { parsed } = await call(dir, {
    prompt: 'Use the Bash tool to run exactly these two commands, one call each, then return x = 1: git rm -q gone.txt   and then   git commit -q -m "Drop gone"',
    session: randomUUID(), tools: ['Bash'], allowed, disallowed,
  })
  const why = 'denials: ' + JSON.stringify(parsed.denials)
  assert.deepEqual(parsed.denials, [], why)
  assert.equal(execFileSync('git', ['ls-files', 'gone.txt'], { cwd: dir }).toString().trim(), '', why)
  assert.equal(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: dir }).toString().trim(), 'Drop gone', why)
})

test('a detached program outlives the session that started it', { skip, timeout: 240000 }, async (t) => {
  const dir = scratch(t)
  writeFileSync(join(dir, 'beat.mjs'), "import { appendFileSync, existsSync, writeFileSync } from 'node:fs'\nlet n = 0\n" +
    "const t = setInterval(() => {\n  appendFileSync('beat.txt', 'b\\n')\n  if (++n >= 60 || existsSync('stop.txt')) { clearInterval(t); writeFileSync('done.txt', 'done') }\n}, 1000)\n")
  writeFileSync(join(dir, 'launch.mjs'), "import { spawn } from 'node:child_process'\nspawn(process.execPath, ['beat.mjs'], { detached: true, stdio: 'ignore' }).unref()\n")
  await call(dir, { prompt: 'Run exactly: node launch.mjs . Then return x = 1.', session: randomUUID(), tools: ['Bash'], allowed: ['Bash(node:*)'] })
  const count = () => (existsSync(join(dir, 'beat.txt')) ? readFileSync(join(dir, 'beat.txt'), 'utf8').split('\n').length : 0)
  const before = count()
  await sleep(3000)
  const after = count()
  // The heartbeat runs in the scratch folder, which Windows will not remove while it runs: stop it before cleanup.
  writeFileSync(join(dir, 'stop.txt'), 'stop')
  for (let i = 0; i < 20 && !existsSync(join(dir, 'done.txt')); i++) await sleep(500)
  await sleep(500)
  assert.ok(after > before, 'the heartbeat stopped when the session ended')
})

// The search tool server (V0): a stdio MCP server the runner names with --mcp-config is the only
// way a searcher reaches the tree. Its tools are the only ones the host offers under `--tools ""`,
// the server comes back for a resumed session, and every call it served is in the search's call log.

/** The tools the host offered a call, from its stream's init event; null without one. */
function offered(stdout) {
  for (const line of stdout.split(/\r?\n/)) {
    try {
      const e = JSON.parse(line)
      if (e.type === 'system' && e.subtype === 'init') return e.tools || []
    } catch {
      continue
    }
  }
  return null
}

test('a search tool server reaches a session only through --mcp-config, across a resume, and journals every call', { skip, timeout: 300000 }, async (t) => {
  const dir = repo(t)
  writeFileSync(join(dir, 'a.txt'), 'NEEDLE_ONE 41\n')
  writeFileSync(join(dir, 'b.txt'), '7\nsecond\n')
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir }).toString().trim()
  const run = join(dir, '.agentics', 'runs', 'v0')
  const session = randomUUID()
  const spec = {
    tree: { root: dir.split('\\').join('/'), sha }, scope: ['.'], labels: [],
    tools: TOOLS_BY_DOMAIN.repo, calls: join(searchDir(run, 'probe:v0'), 'calls.jsonl'),
    pages: join(run, 'pages'), session,
  }
  const mcpConfig = mcpConfigFor(run, 'probe:v0', spec)
  const prefix = 'mcp__' + SERVER_NAME + '__'
  const tools = [...TOOLS_BY_DOMAIN.repo, 'hit'].map((name) => prefix + name)
  const { allowed, disallowed } = readOnlyPermissions({ tools })
  const why = (r) => 'denials: ' + JSON.stringify(r.parsed.denials) + ', tools used: ' + JSON.stringify(toolsUsed(r.out.stdout)) +
    ', offered: ' + JSON.stringify(offered(r.out.stdout)) + ', stderr: ' + r.out.stderr.slice(-400)
  const ours = (name) => name.startsWith(prefix) || name === 'StructuredOutput'

  const first = await call(dir, { prompt: 'Use the grep tool to find the line holding NEEDLE_ONE, then record it with the hit tool (its path, its line and a short note), and return x = the number on that line.', session, tools, allowed, disallowed, mcpConfig })
  assert.equal(first.cls.status, 'returned', why(first))
  assert.equal(first.parsed.structured.x, 41, why(first))
  const host = offered(first.out.stdout)
  assert.ok(host, 'the stream has an init event: ' + why(first))
  for (const name of tools) assert.ok(host.includes(name), name + ' is offered: ' + why(first))
  assert.ok(host.every(ours), 'no host tool is offered: ' + why(first))
  assert.deepEqual(first.parsed.denials, [], why(first))

  const again = await call(dir, { prompt: 'Use the read tool to read b.txt and return x = the number on its first line.', session, resume: true, tools, allowed, disallowed, mcpConfig })
  assert.equal(again.cls.status, 'returned', why(again))
  assert.equal(again.parsed.structured.x, 7, why(again))
  for (const r of [first, again]) assert.ok(toolsUsed(r.out.stdout).every(ours), 'only the server\'s tools were used: ' + why(r))

  const log = readFileSync(spec.calls, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
  assert.ok(log.some((c) => c.tool === 'grep' && c.ok && c.observed.some((o) => o.key === 'a.txt')), JSON.stringify(log))
  assert.ok(log.some((c) => c.tool === 'hit' && c.ok && c.hit.path === 'a.txt' && c.hit.line === 1), JSON.stringify(log))
  assert.ok(log.some((c) => c.tool === 'read' && c.ok && c.args.path === 'b.txt'), JSON.stringify(log))
  assert.ok(log.every((c) => c.session === session), 'every record carries the spec\'s session: ' + JSON.stringify(log))
  assert.deepEqual(log.map((c) => c.seq), log.map((_, i) => i + 1), 'one numbering across both sessions\' servers')
  const used = [first, again].flatMap((r) => toolsUsed(r.out.stdout)).filter((n) => n !== 'StructuredOutput')
  assert.equal(log.length, used.length, 'every call the sessions made is in the log, and nothing else')
})

test('the host stops a call at --max-budget-usd, and on --resume counts only that process', { skip, timeout: 300000 }, async (t) => {
  const dir = scratch(t)
  const capped = await call(dir, { prompt: 'Return x = 3.', session: randomUUID(), maxBudgetUsd: 0.00001 })
  assert.equal(capped.cls.cause, 'budget')
  const session = randomUUID()
  const first = await call(dir, { prompt: 'Return x = 4.', session })
  assert.equal(first.cls.status, 'returned')
  const c = first.parsed.costTotal
  const again = await call(dir, { prompt: 'Return x = 5.', session, resume: true, maxBudgetUsd: c * 0.9 })
  assert.equal(again.cls.status, 'returned', 'a resume under the session total runs: the cap counts this process alone')
})

// A planner runs in its plan's pinned tree and writes its spec in the store, outside that tree, by its absolute path.
test('a listed absolute path outside the call\'s folder is allowed, and only that path', { skip, timeout: 240000 }, async (t) => {
  const store = scratch(t)
  const listed = join(store, 'DESIGN.md')
  const [mine, other] = await Promise.all([
    writeUnder(t, writePermissions([listed]), listed),
    writeUnder(t, writePermissions([listed]), join(store, 'OTHER.md')),
  ])
  assert.equal(mine.wrote, true, 'the listed path: ' + mine.why)
  assert.equal(other.wrote, false, 'another file beside it: ' + other.why)
  assert.ok(other.denied.length > 0, 'the other write was refused, not skipped: ' + other.why)
})
