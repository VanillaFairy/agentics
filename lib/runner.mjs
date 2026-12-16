// lib/runner.mjs — the one way anything in agentics starts an agent: a headless Claude Code
// session per call, confined, schema-checked, resumed by id, and recorded as it goes.
//
// Design: docs/DESIGN.md#the-agent-runner.

import { spawn } from 'node:child_process'
import { rmSync, statSync } from 'node:fs'
import { basename } from 'node:path'

import { hostProcess } from './host.mjs'
import { num } from './numbers.mjs'
import { canonical, fnv1a } from './plan-digest.mjs'
import { MODEL_WINDOW, READ_BUDGET, WINDOW_BYTES } from './roles.mjs'
import { shapeLine, shapeMiss } from './schemas.mjs'
import { livePath, posix, rethrowHung, returnPath, writeWhole } from './store.mjs'
import { checkoutWatch } from './watch.mjs'

export const PERMISSION_FLAGS = ['--permission-mode', 'dontAsk', '--permission-prompts', 'none']
export const LEAN_FLAGS = ['--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands']

/** Pure. Whether a rule names a command: `Bash` or `Bash(<command>:*)`. */
const isCommandRule = (rule) => rule === 'Bash' || rule.startsWith('Bash(')

/**
 * Pure. The CLI arguments of one call. An `mcp__` tool is served by the call's MCP config, so `--tools`
 * names only the host's own. Path and tool rules go on `--allowedTools` and `--disallowedTools`,
 * where a leading `/` anchors at the call's folder; command rules go in one `--settings` JSON, because
 * the host splits those flags' values as a list, cutting a command that holds `); ` into fragments.
 */
export function buildArgs({ systemPromptFile, tools, allowed = [], disallowed = [], model, effort = '', schema, session, resume = false, mcpConfig = '', maxBudgetUsd = null }) {
  if (!schema || typeof schema !== 'object') throw new Error('every call returns structured output: no schema given')
  const allow = allowed.filter(isCommandRule)
  const deny = disallowed.filter(isCommandRule)
  const listed = (flag, rules) => (rules.length ? [flag, ...rules] : [])
  return [
    '-p', '--output-format', 'stream-json', '--verbose',
    '--system-prompt-file', systemPromptFile,
    '--tools', tools.filter((t) => !t.startsWith('mcp__')).join(','),
    ...listed('--allowedTools', allowed.filter((r) => !isCommandRule(r))),
    ...listed('--disallowedTools', disallowed.filter((r) => !isCommandRule(r))),
    ...(allow.length || deny.length ? ['--settings', JSON.stringify({ permissions: { ...(allow.length ? { allow } : {}), ...(deny.length ? { deny } : {}) } })] : []),
    ...PERMISSION_FLAGS, ...LEAN_FLAGS,
    ...(mcpConfig ? ['--mcp-config', mcpConfig] : []),
    ...(maxBudgetUsd !== null ? ['--max-budget-usd', String(maxBudgetUsd)] : []),
    '--model', model,
    ...(effort ? ['--effort', effort] : []),
    '--json-schema', JSON.stringify(schema),
    ...(resume ? ['--resume', session] : ['--session-id', session]),
  ]
}

/**
 * The CLAUDE_CODE_ names that are the user's own settings, not the launching session's: the child
 * reads them to authenticate and to find its shell the way the user's own sessions do. Every other
 * CLAUDE_CODE_ name is dropped, so a new session-owned variable in a host release needs no edit here.
 */
export const KEPT_HOST_VARIABLES = [
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_SKIP_BEDROCK_AUTH', 'CLAUDE_CODE_SKIP_VERTEX_AUTH', 'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_GIT_BASH_PATH',
  'CLAUDE_CODE_CLIENT_CERT', 'CLAUDE_CODE_CLIENT_KEY', 'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
  'CLAUDE_CODE_API_KEY_HELPER_TTL_MS', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
]

/** Pure. The child's environment: the launching session's variables dropped, the user's settings and the rest kept. */
export function cleanEnv(env) {
  const owned = (k) => (k.startsWith('CLAUDE_CODE_') && !KEPT_HOST_VARIABLES.includes(k)) || k === 'CLAUDECODE' || k === 'AI_AGENT'
  return Object.fromEntries(Object.entries(env).filter(([k]) => !owned(k)))
}

/** The host's switch that writes the prompt cache for five minutes instead of its hour. */
export const SHORT_CACHE_VARIABLE = 'FORCE_PROMPT_CACHING_5M'

/**
 * Pure. A call's environment: `cleanEnv`'s, with the host's short-cache switch set for a role whose
 * `cache` is `short` and taken out for any other, so the role decides it and the user's shell never does.
 */
export function callEnv(env, cache) {
  const { [SHORT_CACHE_VARIABLE]: _dropped, ...out } = cleanEnv(env)
  return cache === 'short' ? { ...out, [SHORT_CACHE_VARIABLE]: '1' } : out
}

const targetOf = (input) => (input && (input.file_path || input.command || input.pattern || input.path || input.url)) || ''

/** Pure. One call's stream-json output, read whole. */
export function parseStream(text) {
  let result = null
  let sessionId = ''
  let turns = 0
  let lastTool = null
  let malformed = 0
  let context = null
  let opened = null
  const webSearches = []
  const reads = []
  for (const line of String(text).split(/\r?\n/)) {
    if (line.trim() === '') continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      malformed++
      continue
    }
    if (e.session_id) sessionId = e.session_id
    if (e.type === 'assistant') {
      turns++
      const u = e.message && e.message.usage
      if (u && typeof u === 'object') context = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)
      if (opened === null) opened = context
      for (const c of (e.message && e.message.content) || []) {
        if (c && c.type === 'tool_use') lastTool = { name: c.name, target: targetOf(c.input) }
        if (c && c.type === 'tool_use' && c.name === 'WebSearch') webSearches.push(c.input ?? {})
        if (c && c.type === 'tool_use' && c.name === 'Read') reads.push(c.input ?? {})
      }
    }
    if (e.type === 'result') result = e
  }
  return {
    result,
    structured: result && result.structured_output !== undefined ? result.structured_output : null,
    usage: (result && result.usage) || null,
    context,
    opened,
    costTotal: result && typeof result.total_cost_usd === 'number' ? result.total_cost_usd : null,
    denials: (result && Array.isArray(result.permission_denials)) ? result.permission_denials : [],
    sessionId,
    turns,
    lastTool,
    malformed,
    webSearches,
    reads,
    storeReads: reads.filter((input) => posix(String(input.file_path || '')).includes('/.agentics/')),
  }
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const RESET = /^(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?$/i

/** The wall clock `zone` shows at `ms`, as the UTC milliseconds of those same fields. Throws on an unknown zone. */
function wallOf(ms, zone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(ms))
  const n = Object.fromEntries(parts.map((p) => [p.type, Number(p.value)]))
  return Date.UTC(n.year, n.month - 1, n.day, n.hour, n.minute, n.second)
}

/** The instant at which `zone`'s clock shows the wall time `wall` (UTC milliseconds of its fields); no zone is this machine's. */
function instantOf(wall, zone) {
  const w = new Date(wall)
  if (!zone) return new Date(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate(), w.getUTCHours(), w.getUTCMinutes()).getTime()
  // Twice: the offset at the first guess is the wrong one when a clock change lies between the two.
  const once = wall - (wallOf(wall, zone) - wall)
  return wall - (wallOf(once, zone) - once)
}

/**
 * Pure. The instant the host's reset names (docs/DESIGN.md#host-stops), ISO, or '' when `until` does
 * not read as one: a clock time, with a date or without, in the zone it names or this machine's. A
 * time with no date is the next one after `now`, and a date long past is next year's; a reset that
 * has only just passed is itself, so a message read at its own reset asks again and never waits a day.
 */
export function resetAt(until, now) {
  const m = String(until).trim().match(RESET)
  if (!m) return ''
  const [, mon, day, h, min = '0', half, zone = ''] = m
  const month = mon ? MONTHS.indexOf(mon.toLowerCase()) : -1
  const hour = (Number(h) % 12) + (half.toLowerCase() === 'pm' ? 12 : 0)
  if ((mon && month < 0) || Number(h) < 1 || Number(h) > 12 || Number(min) > 59) return ''
  const nowMs = new Date(now).getTime()
  let today
  try {
    today = new Date(zone ? wallOf(nowMs, zone) : nowMs - new Date(nowMs).getTimezoneOffset() * 60000)
  } catch {
    return ''
  }
  const at = (year, mo, d) => instantOf(Date.UTC(year, mo, d, hour, Number(min)), zone)
  const y = today.getUTCFullYear()
  const first = mon ? at(y, month, Number(day)) : at(y, today.getUTCMonth(), today.getUTCDate())
  const next = mon ? at(y + 1, month, Number(day)) : at(y, today.getUTCMonth(), today.getUTCDate() + 1)
  const passed = nowMs - first
  return new Date(passed < 0 || passed <= num(mon ? 'reset_stale_date_ms' : 'reset_just_passed_ms') ? first : next).toISOString()
}

/**
 * Pure. What a finished call amounts to (docs/DESIGN.md#host-stops), read from what the host said:
 * its stderr, its status code, and the result text only of a return it marked an error. A model's
 * own words are never read as a host stop.
 */
export function classifyCall({ code, stderr = '', parsed }) {
  const r = (parsed && parsed.result) || {}
  const said = String(stderr) + '\n' + (r.is_error ? String(r.result || '') : '')
  // The CLI ignores an `--effort` value it does not know and exits 0 at its default effort: that
  // return was paid for at a tier nobody chose.
  const rejected = code === 0 ? String(stderr).match(/^.*Unknown --effort value.*$/im) : null
  if (rejected) return { status: 'failed', cause: 'host_error', message: rejected[0].trim() }
  if (r.subtype === 'error_max_budget_usd') return { status: 'failed', cause: 'budget', message: String((r.errors || [])[0] || 'the budget ran out') }
  if (code === 0 && r.subtype === 'success' && !r.is_error && parsed.structured !== null) return { status: 'returned' }
  if (/No conversation found with session ID/i.test(said)) return { status: 'failed', cause: 'session_missing', message: said.trim() }
  if (r.subtype === 'error_max_structured_output_retries' || (r.subtype === 'success' && !r.is_error && parsed.structured === null)) {
    return { status: 'failed', cause: 'schema_failed', message: String(r.result || r.subtype) }
  }
  if (/prompt is too long|context length|maximum context|exceed context limit/i.test(said)) return { status: 'failed', cause: 'context_exceeded', message: said.trim().slice(-400) }
  const status = r.api_error_status
  // Before the 429: the host's limit message carries one, and a rate limit names no reset.
  if (/usage limit|limit reached|hit your [^\n·]*limit/i.test(said)) {
    const reset = said.match(/\breset(?:s)?(?: at)?\s+([^\n·.]+)/i)
    return { status: 'stopped', cause: 'usage_limit', until: reset ? reset[1].trim() : '', said: said.trim().slice(-400) }
  }
  if (status === 429 || /rate.?limit/i.test(said)) return { status: 'stopped', cause: 'rate_limit', until: '' }
  if (status === 529 || /overloaded/i.test(said)) return { status: 'stopped', cause: 'overloaded', until: '' }
  if (status === 503 || /service unavailable|\b503\b/i.test(said)) return { status: 'stopped', cause: 'unavailable', until: '' }
  if (/ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network/i.test(said)) return { status: 'stopped', cause: 'network', until: '' }
  return { status: 'failed', cause: 'host_error', message: (said.trim() || 'exit ' + code).slice(-400) }
}

// ------------------------------------------------------------------ runAgent

/** The production spawnCli: runs `command` with `[...prefix, ...args]`, no shell. */
export function spawner(command, prefix = []) {
  return (args, { stdin = '', env, cwd, onSpawn = () => {}, onLine = () => {} } = {}) => new Promise((resolve) => {
    const child = spawn(command, [...prefix, ...args], { cwd, env, shell: false, windowsHide: true })
    let stdout = ''
    let stderr = ''
    let partial = ''
    child.on('spawn', () => onSpawn(child.pid))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d) => {
      stdout += d
      partial += d
      const lines = partial.split(/\r?\n/)
      partial = lines.pop()
      for (const l of lines) if (l.trim() !== '') onLine(l)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: stderr + String(err.message) }))
    child.on('close', (code) => {
      if (partial.trim() !== '') onLine(partial)
      resolve({ code: code ?? -1, stdout, stderr })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(stdin)
  })
}

/** Pure. The digest in a system-prompt file's name (`<role>-<digest>.md`): the one thing that says which prompt a call ran under. A call with no such file has none. */
export const promptDigestOf = (systemPromptFile) => {
  if (!systemPromptFile) return undefined
  const name = basename(systemPromptFile, '.md')
  return name.slice(name.lastIndexOf('-') + 1)
}

/**
 * Pure. The `dispatched` entry of a call: its brief's digest is `call.briefDigest` when given, and
 * `brief_parts` the digest of each of the brief's sections (`call.briefParts`, `{}` when absent).
 * `prompt` is the system prompt's digest and `cwd` where the call ran; `tier_by` what chose its tier
 * (`call.tierBy`), `for_cause`, only on a task's call that opens for a cause, its key (`call.tierCause`), and
 * `facts`, on a leaf's call, its entry's (`call.facts`); `deny_read`, only when there
 * is any, the paths the call was denied reading (`call.denyRead`); `left_out`, only when there is any,
 * the seqs of its thread's messages a fresh session's brief left out to fit (`call.leftOut`);
 * `over_budget`, only on a fresh call sent past its read budget, `{part, bytes, budget, whole}` of
 * what ran over (`call.overBudget`).
 */
export const dispatchedEntry = (call, { pid, session }) => ({
  dispatch: call.dispatch, node: call.node, round: call.round, thread: call.thread.key, role: call.role.name,
  model: call.tier.model, effort: call.tier.effort || '', session, brief_digest: call.briefDigest || fnv1a(String(call.brief)),
  brief_parts: call.briefParts || {}, carries: call.carries || [], prompt: promptDigestOf(call.role.systemPromptFile), cwd: call.cwd, pid,
  ...(call.tierBy ? { tier_by: call.tierBy } : {}),
  ...(call.tierCause ? { for_cause: call.tierCause } : {}),
  ...(call.facts ? { facts: call.facts } : {}),
  ...(call.denyRead && call.denyRead.length ? { deny_read: call.denyRead } : {}),
  ...(call.leftOut && call.leftOut.length ? { left_out: call.leftOut } : {}),
  ...(call.overBudget ? { over_budget: call.overBudget } : {}),
})

/** Pure. The `returned` entry of a call: `usage` the host's figure over the whole call, `context` what its last model turn read, `opened` what its first did. */
export const returnedEntry = (call, { session, status, cause = '', usage = null, context = null, opened = null, costTotal = null, costUsd = null, denials = [] }) => ({
  dispatch: call.dispatch, session, status, cause, usage, context, opened, cost_total: costTotal, cost_usd: costUsd, denials,
})

const SCHEMA_AGAIN = (why, asked) => 'Your last reply did not match the structured output your schema requires (' + why +
  '). Reply again with the structured output only.' + (asked ? ' ' + shapeLine(asked) : '')

/** The host's cost total accumulates over a session's calls: this call's share is the difference. */
function costOf(total, session, log) {
  if (typeof total !== 'number') return null
  const before = log.entries().filter((r) => r.kind === 'returned' && r.session === session && typeof r.cost_total === 'number')
  return before.length ? total - before[before.length - 1].cost_total : total
}

/** Pure. Each call whose latest `dispatched` has no `returned` and no `host_stop` after it, oldest first. */
export function openCalls(entries) {
  const latest = new Map()
  for (const e of entries) if (e.kind === 'dispatched' && typeof e.dispatch === 'string') latest.set(e.dispatch, e)
  return [...latest.values()]
    .filter((d) => !entries.some((r) => (r.kind === 'returned' || r.kind === 'host_stop') && r.dispatch === d.dispatch && r.seq > d.seq))
    .sort((a, b) => a.seq - b.seq)
}

/** Record an open call ended: `cut_off`, with why. */
const cutOff = (log, d, cause) => log.append('returned', {
  dispatch: d.dispatch, session: d.session, status: 'cut_off', cause, usage: null, context: null, opened: null, cost_total: null, cost_usd: null, denials: [],
})

/** One process drives a session: an earlier call still alive on it is ended before a resume. */
function endOrphans(session, log, proc) {
  for (const d of openCalls(log.entries()).filter((r) => r.session === session)) {
    if (d.pid && proc.alive(d.pid)) {
      proc.kill(d.pid)
      cutOff(log, d, 'orphan_ended')
    }
  }
}

/**
 * Close every call an earlier run of this log left open, at the start of the run that now owns the
 * log: one still alive is ended (`orphan_ended`), one whose process is gone is `process_gone`; each
 * is recorded `cut_off` and its live file removed. A unit that asks for one again resumes it in its
 * session; one nothing asks for again stays ended.
 */
export function closeLeftOpen({ log, proc, dir, remove = (path) => rmSync(path, { force: true }) }) {
  const closed = []
  for (const d of openCalls(log.entries())) {
    const alive = d.pid > 0 && proc.alive(d.pid)
    if (alive) proc.kill(d.pid)
    const cause = alive ? 'orphan_ended' : 'process_gone'
    cutOff(log, d, cause)
    remove(livePath(dir, d.dispatch))
    closed.push({ dispatch: d.dispatch, node: d.node, thread: d.thread, role: d.role, round: d.round, cause })
  }
  return closed
}

const MORE = 'Continue: return the rest of your structured output, in the same shape.'

/**
 * A session is not resumed once its last measured model turn read past the midpoint between its
 * floor and the read budget. The floor is what the session's first measured call ended holding:
 * its system prompt, first brief and first round's reads, which a fresh session takes on again. So a
 * renewal is made only where it buys room under the budget, and a session whose floor is already past
 * the budget is resumed until it nears its model's window. An unmeasured session is resumed.
 */
function tooLarge(call, log) {
  const measured = log.entries().filter((r) => r.kind === 'returned' && r.session === call.thread.session && typeof r.context === 'number')
  if (measured.length === 0) return false
  const floor = measured[0].context
  return measured.at(-1).context > ((floor < READ_BUDGET ? READ_BUDGET : MODEL_WINDOW) + floor) / 2
}

/**
 * The thread's next generation: a fresh session, briefed with everything the thread holds, or with
 * `brief` when given. A thread that can name later generations (`sessionAt`) can be renewed again.
 */
function renew(call, log, why, brief = call.briefNow ? call.briefNow() : call.freshBrief) {
  const gen = call.thread.gen + 1
  log.append('thread_renewed', { thread: call.thread.key, gen, why })
  const nextSession = call.thread.sessionAt ? call.thread.sessionAt(gen + 1) : undefined
  return { ...call, resume: false, brief, thread: { ...call.thread, session: call.thread.nextSession, gen, nextSession } }
}

/** Pure. Two parts of one long return: arrays concatenated, everything else from the later part. */
function mergeParts(a, b) {
  const out = { ...a }
  for (const [k, v] of Object.entries(b)) out[k] = Array.isArray(a[k]) && Array.isArray(v) ? [...a[k], ...v] : v
  return out
}

/**
 * Pure. Whether a part adds to the return merged so far: an array element not already in it, or a
 * field the merged return holds empty. A reworded field is not progress, so parts cannot go on forever.
 */
function progressed(merged, part) {
  const has = (list, e) => Array.isArray(list) && list.some((m) => canonical(m) === canonical(e))
  const empty = (v) => v === undefined || v === null || v === ''
  return Object.entries(part).some(([k, v]) => (Array.isArray(v) ? v.some((e) => !has(merged[k], e)) : empty(merged[k]) && !empty(v)))
}

/** Pure. A return as it is stored: without the `more` that only carried it. */
const finished = (whole) => { const { more, ...rest } = whole; return rest }

/** Start or resume one agent call, record it, and return its outcome (docs/DESIGN.md#the-agent-runner). */
export async function runAgent(given, ports) {
  const call = given.briefDigest ? given : { ...given, briefDigest: fnv1a(String(given.brief)) }
  const renewable = Boolean((call.briefNow || call.freshBrief) && call.thread.nextSession)
  let current = call.renewFor ? renew(call, ports.log, call.renewFor)
    : call.resume && renewable && tooLarge(call, ports.log) ? renew(call, ports.log, 'too_large') : call
  let out = await callOnce(current, ports)
  if (out.status === 'failed' && out.cause === 'session_missing' && renewable && current.resume) {
    current = renew(current, ports.log, 'session_missing')
    out = await callOnce(current, ports)
  }
  // A prompt refused as too long gets one fresh session, briefed with what the journal holds now.
  if (call.briefNow && out.status === 'failed' && out.cause === 'context_exceeded' && current.thread.nextSession) {
    current = renew(current, ports.log, 'context_exceeded')
    out = await callOnce(current, ports)
  }
  while (out.status === 'part') out = await callOnce({ ...current, resume: true, brief: MORE }, ports, { merged: out.merged })
  return out
}

const fileBytes = (path) => {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/** Pure. Why a fresh session's first read — system prompt and brief — is not sent: past what its model can read; '' when it fits. */
export function oversize({ systemBytes, brief }) {
  const bytes = systemBytes + Buffer.byteLength(String(brief), 'utf8')
  return bytes > WINDOW_BYTES ? 'the first read is ' + bytes + ' bytes and its model can read ' + WINDOW_BYTES + ' (system prompt ' + systemBytes + ')' : ''
}

/** One CLI start. `merged` is the long return so far when this call continues one. */
async function callOnce(call, ports, { merged = null, retried = false } = {}) {
  const { spawnCli, log, fsx, proc, watch = null, now, env = process.env } = ports
  const session = call.thread.session
  const refused = (cause, message) => ({ status: 'failed', cause, until: '', output: null, usage: null, cost_usd: null, denials: [], session, checkout: { moved: [], changed: [] }, message })
  if (call.resume) endOrphans(session, log, proc)
  const left = typeof call.budgetNow === 'function' ? call.budgetNow() : null
  if (left !== null && !(left > 0)) return refused('budget', 'no budget left')
  const over = call.resume ? '' : oversize({ systemBytes: fileBytes(call.role.systemPromptFile), brief: call.brief })
  if (over) return refused('brief_too_large', over)
  const mcpConfig = typeof call.mcpConfig === 'function' ? call.mcpConfig(session) : call.mcpConfig || ''
  let snapshot = null
  try {
    snapshot = watch ? watch.before() : null
  } catch (err) {
    rethrowHung(err)
    log.append('dispatched', dispatchedEntry(call, { pid: 0, session }))
    log.append('returned', returnedEntry(call, { session, status: 'failed', cause: 'watch_failed' }))
    return { status: 'failed', cause: 'watch_failed', until: '', output: null, usage: null, cost_usd: null, denials: [], session, checkout: { moved: [], changed: [] }, message: err.message }
  }
  const live = livePath(call.dir, call.dispatch)
  let dispatched = false
  let turns = 0
  let tool = { name: '', target: '' }
  // The live file is a view: one that cannot be written now keeps its last, and the next turn writes it again.
  const showLive = () => {
    try {
      fsx.writeJson(live, { turns, tool, at: now() })
    } catch {}
  }
  const out = await spawnCli(buildArgs({
    systemPromptFile: call.role.systemPromptFile, tools: call.role.tools, allowed: call.permissions.allowed,
    disallowed: call.permissions.disallowed, model: call.tier.model, effort: call.tier.effort, schema: call.schema,
    session, resume: call.resume, mcpConfig, maxBudgetUsd: left,
  }), {
    stdin: call.brief, env: callEnv(env, call.role.cache), cwd: call.cwd,
    onSpawn: (pid) => { log.append('dispatched', dispatchedEntry(call, { pid, session })); dispatched = true; showLive() },
    onLine: (line) => {
      const p = parseStream(line)
      for (const input of p.webSearches) log.append('tool_used', { dispatch: call.dispatch, thread: call.thread.key, tool: 'WebSearch', input })
      for (const input of call.recordReads ? p.reads : p.storeReads) log.append('tool_used', { dispatch: call.dispatch, thread: call.thread.key, tool: 'Read', input })
      if (p.turns === 0) return
      turns += p.turns
      if (p.lastTool) tool = p.lastTool
      showLive()
    },
  })
  if (!dispatched) log.append('dispatched', dispatchedEntry(call, { pid: 0, session }))
  try {
    fsx.remove(live)
  } catch {}

  const parsed = parseStream(out.stdout)
  let cls = classifyCall({ code: out.code, stderr: out.stderr, parsed })
  // A family's return is the branch under `result`, and only the branch this call asked for returns.
  let structured = parsed.structured
  if (cls.status === 'returned' && call.asked) {
    const miss = shapeMiss(call.asked, structured.result)
    if (miss) cls = { status: 'failed', cause: 'schema_failed', message: miss }
    else structured = structured.result
  }
  let checkout = { moved: [], changed: [] }
  let watchError = null
  try {
    if (snapshot) checkout = watch.after(snapshot)
  } catch (err) {
    watchError = err
  }
  if (checkout.changed.length) log.append('checkout_changed', { dispatch: call.dispatch, paths: checkout.changed })
  const costUsd = costOf(parsed.costTotal, session, log)
  const facts = { session, usage: parsed.usage, context: parsed.context, opened: parsed.opened, costTotal: parsed.costTotal, costUsd, denials: parsed.denials }
  const outcome = (status, cause, extra = {}) => ({
    status, cause, until: '', output: null, usage: parsed.usage, cost_usd: costUsd, denials: parsed.denials, session, checkout, ...extra,
  })

  const output = cls.status === 'returned' ? structured : null
  const whole = output && merged ? mergeParts(merged, output) : output

  // A watch that could not read the checkout cannot vouch for it: the call fails, but a completed
  // return it paid for is kept. A part is not a return, so a watch failure on one keeps nothing.
  // A watch whose git hung ends the call the same way, then throws its `GitHung`.
  if (watchError) {
    const complete = whole && whole.more !== true
    if (complete) fsx.writeJson(returnPath(call.dir, call.dispatch), finished(whole))
    log.append('returned', returnedEntry(call, { ...facts, status: 'failed', cause: 'watch_failed' }))
    rethrowHung(watchError)
    return outcome('failed', 'watch_failed', { message: watchError.message, output: complete ? finished(whole) : null })
  }
  // A moved ref is a fault naming the call, so it outranks a host stop.
  if (checkout.moved.length) {
    log.append('returned', returnedEntry(call, { ...facts, status: 'failed', cause: 'checkout' }))
    return outcome('failed', 'checkout')
  }
  if (cls.status === 'stopped') {
    log.append('host_stop', { dispatch: call.dispatch, cause: cls.cause, until: cls.until || '', ...(cls.said ? { said: cls.said } : {}) })
    return outcome('stopped', cls.cause, { until: cls.until || '' })
  }
  if (cls.status === 'failed') {
    log.append('returned', returnedEntry(call, { ...facts, status: 'failed', cause: cls.cause }))
    if (cls.cause === 'schema_failed' && !retried) return callOnce({ ...call, resume: true, brief: SCHEMA_AGAIN(cls.message, call.asked) }, ports, { merged, retried: true })
    return outcome('failed', cls.cause, { message: cls.message })
  }
  // A part is not a return: nothing is stored until the call that completes it, so a `returned`
  // record with status `returned` always has its whole return on disk.
  if (output.more === true) {
    if (merged && !progressed(merged, output)) {
      log.append('returned', returnedEntry(call, { ...facts, status: 'failed', cause: 'no_progress' }))
      return outcome('failed', 'no_progress')
    }
    log.append('returned', returnedEntry(call, { ...facts, status: 'part' }))
    return outcome('part', '', { merged: whole })
  }
  fsx.writeJson(returnPath(call.dir, call.dispatch), finished(whole))
  log.append('returned', returnedEntry(call, { ...facts, status: 'returned' }))
  return outcome('returned', '', { output: finished(whole) })
}

// ------------------------------------------------------------------ the production ports

/** The production files port: a JSON file is replaced whole or not at all; a file already gone is removed quietly. */
const files = {
  writeJson: writeWhole,
  remove(path) {
    rmSync(path, { force: true })
  },
}

/**
 * The production runner: runAgent bound to real ports. `prefix` goes before every call's own
 * arguments, for a `cli` that is a script's interpreter. A role that runs commands is watched.
 */
export function boundRunner({ repo, cli, prefix = [], log, env = process.env, now = () => new Date().toISOString() }) {
  const spawnCli = spawner(cli, prefix)
  const proc = hostProcess(cli)
  return (call) => runAgent(call, { spawnCli, log, fsx: files, proc, watch: call.role.tools.includes('Bash') ? checkoutWatch(repo) : null, now, env })
}
