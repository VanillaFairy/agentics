// lib/programs/common.mjs — what every program shares when it dispatches: the run's context, the
// one call that replays what returned, resumes what was cut off and waits out host stops within
// max_agents, in the session its thread's owner mints; journaled steps, messages delivered as they
// wait, a nested program's scope, the coverage block; and a judge never rules
// on its own work.
//
// Design: docs/DESIGN.md#programs, docs/DESIGN.md#conversations.

import { join } from 'node:path'

import { joined, oversizedPart, pastWindow, sectionsOf } from '../briefs/size.mjs'
import { deliveryPlan, pendingMessages, renderMessage, threadMessages } from '../conversation.mjs'
import { num } from '../numbers.mjs'
import { readOnlyPermissions } from '../permissions.mjs'
import { fnv1a } from '../plan-digest.mjs'
import { BRIEF_BYTES, WINDOW_BYTES, loadRole, promptFile } from '../roles.mjs'
import { promptDigestOf, resetAt } from '../runner.mjs'
import { familySchema, schemaOf, shapeLine } from '../schemas.mjs'
import { dispatchKey, readJson, returnPath, runDir, sessionOf, writeWhole } from '../store.mjs'
import { tierOf } from '../tiers.mjs'

/** `n` slots; a taker waits, first come first served, until one is given back. */
function slots(n) {
  let free = n
  const waiting = []
  return {
    take: () => (free > 0 ? (free--, Promise.resolve()) : new Promise((resolve) => waiting.push(resolve))),
    give: () => {
      const next = waiting.shift()
      if (next) next()
      else free++
    },
  }
}

/**
 * A run's context. `log` is the run's log port, `runAgent(call)` the runner, `now()` the clock as
 * an ISO string, `sleep(ms)` a promise; `stdinIsTTY` and `ask` reach confirmAct for a program that
 * takes the user's word at a terminal. In an execution `dir` is the execution's home and
 * `execution` its stamp, which every session is minted from; `prefix` scopes a nested program's
 * threads and steps (`scoped`). `closed` lists the calls an earlier run left open that this run's
 * start closed (`closeLeftOpen` in lib/runner.mjs). `named` holds the tier rows the user named
 * (`namedRows` in lib/tiers.mjs). `launchRun` starts a stopped run again (`launch` in lib/run.mjs when
 * left undefined).
 */
export function programContext({ repo, root = repo, run, effort = '', log, runAgent, now, sleep,
  env = process.env, maxAgents = 6, resumable = null, stdinIsTTY = false, ask = null,
  dir = runDir(repo, run), execution = run, prefix = '', named = {}, closed = [], launchRun = undefined }) {
  return {
    named, repo, root, run, dir, execution, prefix, effort, log, runAgent, now, sleep, env, resumable, maxAgents, stdinIsTTY, ask, closed, launchRun,
    slots: slots(maxAgents),
  }
}

/** Pure. A thread name or step key as `ctx`'s scope spells it. */
const inScope = (ctx, name) => (ctx.prefix ? ctx.prefix + '/' + name : name)

/**
 * The same run, its dispatches', deliveries' and steps' thread names and step keys under
 * `<prefix>/`: a nested program's records never collide with its parent's. It shares the parent's
 * log and slots.
 */
export const scoped = (ctx, prefix) => ({ ...ctx, prefix: inScope(ctx, prefix) })

/**
 * A thread's session as the log has it now: minted from the thread's owner (by default the
 * dispatch's node); its generation is how often the thread was renewed. `sessionAt(gen)` names the
 * session of any generation, for a runner that renews the thread more than once in a call.
 */
export function threadOf(ctx, { role, node = '', thread, owner = node }) {
  const key = inScope(ctx, thread)
  const gen = ctx.log.entries().filter((e) => e.kind === 'thread_renewed' && e.thread === key).length
  const ids = { effort: ctx.effort, execution: ctx.execution, node: owner, role, thread: key }
  const sessionAt = (at) => sessionOf({ ...ids, gen: at })
  return { key, gen, session: sessionAt(gen), nextSession: sessionAt(gen + 1), sessionAt }
}

const CUT_OFF = () => renderMessage({ msg: 'cut_off' })
const SEPARATOR = '\n\n---\n\n'
/** A brief sent after the `cut_off` message: the thread was cut off in the middle of it. */
const afterCutOff = (text) => [CUT_OFF(), text].join(SEPARATOR)

/** Pure. Why a thread's next call starts a new session: its last call ran under another prompt, else another cwd. An entry written before they were recorded is no change. */
const changeSince = (last, { system, cwd }) => {
  if (last.prompt !== undefined && last.prompt !== system) return 'prompt_changed'
  return last.cwd !== undefined && last.cwd !== cwd ? 'cwd_changed' : ''
}

/** Record a message from code once per node, thread, round and `msg`; its seq. */
function recordOnce(ctx, { node, thread, msg, payload, round }) {
  const held = ctx.log.entries().find((e) => e.kind === 'message' && (e.node || '') === node && e.thread === thread &&
    e.round === round && e.msg === msg)
  return held ? held.seq : ctx.log.append('message', { node, thread, from: 'code', msg, payload, round }).seq
}

/** Pure. A brief as text: a plain one as it is, a shaped one (`{parts}`, lib/briefs/size.mjs) joined. */
const textOf = (b) => (b && typeof b === 'object' ? joined(b.parts) : b)

/** Pure. A brief's parts: a shaped one's own, a plain one's sections. */
const partsOf = (b) => (b && typeof b === 'object' ? b.parts : sectionsOf(String(b ?? '')))

/**
 * Pure. Whether the session of `last`, a thread's latest `dispatched` line, is past the host's cache life
 * at `now`: its call's return, else its dispatch, written `session_cold_ms` or longer before. A resume then
 * writes its whole context again, where a fresh call reads its opening from cache.
 */
function coldSince(entries, last, now) {
  const back = entries.findLast((e) => e.kind === 'returned' && e.dispatch === last.dispatch) || last
  const at = Date.parse(back.written_at || '')
  return Number.isFinite(at) && new Date(now).getTime() - at >= num('session_cold_ms')
}

/** Pure. A thread's message as a part of a fresh prompt, led by its separator. */
const messagePart = (m) => ({ key: 'message ' + m.seq + ' ' + m.msg, text: '---\n\n' + renderMessage({ msg: m.msg, payload: m.payload }) })

/**
 * Pure. What a fresh session replays of its thread's `messages` after the parts `before` them: every
 * one but a `brief_changed`, whose brief the fresh one already is; then, while the brief is past the
 * role's `room` or a message past its part's budget, the oldest left out, never the latest, and a
 * `left_out` part naming them leads the rest. A part code does not own, past its own budget, sheds
 * nothing: no message left out makes it fit.
 */
function replayOf(before, messages, room) {
  const kept = messages.filter((m) => m.msg !== 'brief_changed')
  const dropped = []
  const parts = () => [
    ...(dropped.length ? [{ key: 'left_out', text: '---\n\n' + renderMessage({ msg: 'left_out', payload: { messages: dropped.map(({ seq, msg, round }) => ({ seq, msg, round })) } }) }] : []),
    ...kept.map(messagePart),
  ]
  for (;;) {
    const refused = kept.length > 1 && oversizedPart([...before, ...parts()], room)
    if (!refused || (!refused.whole && refused.owner !== 'code')) return { kept, dropped, parts: parts() }
    dropped.push(kept.shift())
  }
}

/** Pure. The seqs the `dispatched` lines of `key` record as left out of a fresh brief, as a result's `left_out` when there are any. */
function leftOutOf(entries, key) {
  const seqs = [...new Set(entries.filter((e) => e.kind === 'dispatched' && e.dispatch === key).flatMap((e) => e.left_out || []))]
  return seqs.length ? { left_out: seqs } : {}
}

/**
 * Pure. What a journal's fresh sessions left out of their briefs, and the briefs they were sent past
 * their budget, one declaration per dispatch.
 */
const briefsDeclared = (entries) => entries.filter((e) => e.kind === 'dispatched').flatMap((e) => [
  ...(Array.isArray(e.left_out) && e.left_out.length ? [e.thread + ': a fresh session (' + e.dispatch + ') was briefed without the oldest messages of its thread, ' +
    e.left_out.join(', ') + ', to fit its room; its brief named each'] : []),
  ...(e.over_budget ? [e.thread + ': a fresh session (' + e.dispatch + ') was briefed past its read budget, ' +
    (e.over_budget.whole ? 'the whole brief' : 'its part "' + e.over_budget.part + '"') + ' by ' + (e.over_budget.bytes - e.over_budget.budget) + ' bytes'] : []),
])

/** Pure. The headings whose digest differs between two `{<heading>: <digest>}` maps. */
const changedParts = (before, now) => [...new Set([...Object.keys(before), ...Object.keys(now)])].filter((h) => before[h] !== now[h])

/**
 * One dispatch through the runner: replayed when its return is stored, resumed with the `cut_off`
 * brief (or a waiting `brief_changed`) when it was started and never returned, waited through host
 * stops. The session is minted from `owner`, the key and records from `node`. `fresh` starts the
 * thread's next session; a resumed thread keeps the tier of its latest call. With no `brief` the
 * prompt is composed: the thread brief and the thread's messages `replayOf` keeps for a first or
 * fresh call (`call.freshBrief`; the seqs it left out are the result's `left_out`), the messages no
 * earlier call carried alone for a resumed one, and a resumed one none waits for starts the thread's
 * next session (`nothing_pending`). `briefParts` (the thread brief's section digests)
 * makes a resumed thread whose brief moved receive `brief_changed`. The program reads the stored
 * return, never the runner's word. `charge`, text or shaped, is written after the role's body as the system prompt;
 * `mcpConfig` names the tool server the host starts for the call. `brief` and `threadBrief` are text
 * or shaped (`{parts}`); a fresh call whose prompt is past what its model can read beside the role's
 * system prompt (`pastWindow`) is refused `brief_too_large` with its largest part named: nothing
 * starts, and the refusal is journaled (`journalRefusal`); one that has a part past its budget, or is
 * past what its role is planned to be briefed with (`oversizedPart`), is sent, its `dispatched`
 * line naming what ran over (`over_budget`), which the coverage block declares. A search thread
 * passes `renewOnChange`: when the thread's last call ran under another system prompt or cwd, this
 * call starts the thread's next session, even over a started call, which then gets `cut_off` and
 * its brief; a leaf's producer passes `renewOnPrompt`, the same for the system prompt alone, since a
 * cycle's test session works in each member's worktree. A resumed started call gets `cut_off` alone, and the call after a host stop's wait
 * the thread's next session. `briefNow` builds the brief a renewed session gets, `budgetNow`
 * the dollars left at each start; `mcpConfig` may be a function of the session. `denyRead`, the
 * paths `permissions` deny reading, goes on the call's `dispatched` line. With no `cwd` a call runs in
 * `ctx.ground`, the tree a folder's plan pinned, else `ctx.root`. A fresh call runs at
 * `tier` when given, else at its role's row, or its `<role>/<work>` row (`tierOf` in lib/tiers.mjs);
 * its line records what chose the tier, and a leaf's call the entry's `facts` (`leafFacts`).
 * `attempt`, past 0, keys a second call of one thread in one round, which resumes its session.
 * `family`, the schemas a thread's calls ask for between them, `schema` one of them, sends every call
 * the same `familySchema`, so resuming the thread for another shape reads its history from cache.
 */
export async function dispatch(ctx, {
  role: name, schema, family = [], thread: asked, node = '', owner = node, round = 1, attempt = 0, brief: shapedBrief, threadBrief: shapedThread = shapedBrief,
  work = '', tier, facts = null, permissions, denyRead = [], cwd, carries = [], fresh = '', briefParts = null,
  charge: shapedCharge = '', mcpConfig = '', renewOnChange = false, renewOnPrompt = false, renewCold = false, briefNow = null, budgetNow = null, recordReads = false,
}) {
  const thread = inScope(ctx, asked)
  const key = dispatchKey({ node, role: name, thread, round, attempt })
  const sessionNow = () => threadOf(ctx, { role: name, node, owner, thread: asked })
  const loaded = loadRole(name)
  if (!loaded.ok) {
    return { status: 'failed', cause: 'role_unreadable', message: loaded.error.message, dispatch: key, session: sessionNow().session }
  }
  const role = loaded.role
  for (const s of [schema, ...family]) if (!role.schemas.includes(s)) throw new Error('the role ' + name + ' returns no ' + JSON.stringify(s))
  if (family.length && !family.includes(schema)) throw new Error('the family ' + family.join(', ') + ' holds no ' + JSON.stringify(schema))
  const brief = textOf(shapedBrief)
  const threadBrief = textOf(shapedThread)
  const charge = textOf(shapedCharge)
  // A shaped charge is sized part by part beside the brief, as the one brief it was cut from.
  const chargeParts = shapedCharge && typeof shapedCharge === 'object' ? shapedCharge.parts : []

  let entries = ctx.log.entries()
  const done = entries.findLast((e) => e.kind === 'returned' && e.dispatch === key && e.status === 'returned')
  const stored = done ? readJson(returnPath(ctx.dir, key)) : null
  if (stored) return { status: 'returned', output: stored, dispatch: key, session: done.session, replayed: true, ...leftOutOf(entries, key) }

  const started = entries.some((e) => e.kind === 'dispatched' && e.dispatch === key)
  const last = entries.findLast((e) => e.kind === 'dispatched' && e.thread === thread)
  // A renewal not yet used by a call (killed between the two) is this call's: it is not made twice.
  const unused = entries.some((e) => e.kind === 'thread_renewed' && e.thread === thread && (!last || e.seq > last.seq))
  const systemPromptFile = promptFile(role, ctx.dir, charge)
  const cwdNow = cwd ?? ctx.ground ?? ctx.root
  const changed = (renewOnChange || renewOnPrompt) && last ? changeSince(last, { system: promptDigestOf(systemPromptFile), cwd: renewOnChange ? cwdNow : last.cwd }) : ''
  // A composed resume with nothing to tell the session starts its next one on the brief instead.
  const idle = brief === undefined && !started && Boolean(last) && !(briefParts && last.brief_digest !== fnv1a(threadBrief)) &&
    deliveryPlan(entries, thread).action === 'none'
  const cold = renewCold && !started && Boolean(last) && coldSince(entries, last, ctx.now())
  const why = (fresh && !started ? fresh : '') || changed || (idle ? 'nothing_pending' : '') || (cold ? 'cold' : '')
  if (why && !unused) ctx.log.append('thread_renewed', { thread, gen: sessionNow().gen + 1, why })
  const resume = !why && (started || Boolean(last))

  let briefChanged = 0
  if (briefParts && resume && last.brief_digest !== fnv1a(threadBrief)) {
    const payload = { changed: changedParts(last.brief_parts || {}, briefParts), brief: threadBrief }
    briefChanged = recordOnce(ctx, { node, thread, msg: 'brief_changed', payload, round })
  }
  entries = ctx.log.entries()
  const messages = threadMessages(entries, thread)
  const room = briefRoomOf(name, { charge })
  const lead = started && why ? [{ key: 'cut_off', text: CUT_OFF() + '\n\n---' }] : []
  const replay = replayOf([...lead, ...partsOf(shapedThread)], messages, room)
  const freshBrief = [threadBrief, ...replay.parts.map((p) => p.text)].join('\n\n')
  const freshParts = [...partsOf(shapedThread), ...replay.parts]
  let prompt = brief
  let carried = carries
  if (started && why) {
    prompt = afterCutOff(brief ?? freshBrief)
    carried = brief === undefined ? messages.map((m) => m.seq) : carries
  } else if (started) {
    const waiting = briefChanged && pendingMessages(entries, thread).find((m) => m.seq === briefChanged)
    prompt = waiting ? renderMessage(waiting) : CUT_OFF()
    carried = waiting ? [briefChanged] : carries
  } else if (brief === undefined && resume) {
    const plan = deliveryPlan(entries, thread)
    if (plan.action !== 'deliver') throw new Error('nothing to deliver to the thread ' + thread)
    prompt = plan.prompt
    carried = plan.carries
  } else if (brief === undefined) {
    prompt = freshBrief
    carried = messages.map((m) => m.seq)
  }
  // A resumed session of a family answers in the shape its last call asked for unless told this one's.
  if (resume && family.length) prompt = [prompt, shapeLine(schemaOf(schema))].join('\n\n')
  let overBudget = null
  if (!resume) {
    const parts = [...chargeParts, ...lead, ...(brief === undefined ? freshParts : partsOf(shapedBrief))]
    const roomUnder = (bound) => briefRoomOf(name, { charge: chargeParts.length ? '' : charge, bound })
    const refused = pastWindow(parts, roomUnder(WINDOW_BYTES))
    if (refused) {
      await journalRefusal(ctx, key, { thread, ...refused })
      return { status: 'failed', cause: 'brief_too_large', ...refused, dispatch: key, session: sessionNow().session }
    }
    const over = oversizedPart(parts, roomUnder(BRIEF_BYTES))
    overBudget = over && { part: over.part, bytes: over.bytes, budget: over.budget, whole: over.whole }
  }
  const leftOut = !resume && brief === undefined ? replay.dropped.map((m) => m.seq) : []
  let call = {
    dispatch: key, node, round,
    role: { name, tools: role.tools, cache: role.cache, systemPromptFile },
    cwd: cwdNow,
    mcpConfig,
    brief: prompt,
    freshBrief, briefNow: briefNow && (() => textOf(briefNow())), budgetNow,
    briefDigest: fnv1a(threadBrief),
    briefParts: briefParts || {},
    ...tierAt(resume ? tierOf({ role: name, resumed: last }) : (tier ?? tierOf({ role: name, work, named: ctx.named }))), facts,
    permissions: permissions ?? readOnlyPermissions(role), denyRead, leftOut, overBudget,
    schema: family.length ? familySchema(family) : schemaOf(schema), asked: family.length ? schemaOf(schema) : null, carries: carried, dir: ctx.dir, resume, recordReads,
  }
  for (let attempt = 0; ; attempt++) {
    await ctx.slots.take()
    let out
    try {
      out = await ctx.runAgent({ ...call, thread: sessionNow() })
    } finally {
      ctx.slots.give()
    }
    // A session resumed after the wait re-reads its whole history at full price: its cache is gone.
    if (out.status === 'stopped') {
      await ctx.sleep(waitFor({ until: out.until, attempt, now: ctx.now() }))
      call = { ...call, renewFor: 'host_stop' }
      continue
    }
    // The runner's own bound refuses a session it renewed mid-call: no `returned` line names it.
    if (out.status !== 'returned' && out.cause === 'brief_too_large') await journalRefusal(ctx, key, { thread, message: out.message || '' })
    if (out.status !== 'returned') return { status: 'failed', cause: out.cause || out.status, message: out.message || '', dispatch: key, session: out.session }
    const output = readJson(returnPath(ctx.dir, key))
    if (!output) return { status: 'failed', cause: 'return_unreadable', message: 'no stored return for ' + key, dispatch: key, session: out.session }
    return { status: 'returned', output, dispatch: key, session: out.session, replayed: false, ...leftOutOf(ctx.log.entries(), key) }
  }
}

/** Pure. A chosen tier as the call carries it: the tier the runner runs, and what chose it and the cause it opens for, for its `dispatched` line. */
const tierAt = ({ model, effort, by, cause }) => ({ tier: { model, effort }, tierBy: by, ...(cause ? { tierCause: cause } : {}) })

/**
 * The bytes a fresh call of role `name` is planned to be briefed with: what a first read is planned to
 * hold (`bound`, else the read budget's), less the role's system prompt (with `charge` after it). A
 * builder shapes its brief by it; `dispatch` declares a brief past it and refuses one past the room
 * the window leaves (`brief_too_large`).
 */
export function briefRoomOf(name, { charge = '', bound = BRIEF_BYTES } = {}) {
  const loaded = loadRole(name)
  if (!loaded.ok) return bound
  return bound - Buffer.byteLength(charge ? loaded.role.prompt + '\n\n' + charge : loaded.role.prompt, 'utf8')
}

/**
 * Pure. Whether a fresh call of role `name` sent `brief`, text or shaped, stays within its budget:
 * what `dispatch` declares when it does not. A program that packs units into a brief splits the batch
 * on it (`splitToFit` in lib/briefs/size.mjs).
 */
export const briefFits = (name, brief, opts) => !oversizedPart(partsOf(brief), briefRoomOf(name, opts))

/**
 * Journal a brief refused before its call started, once per dispatch, as the step
 * `refused:<dispatch>` holding the thread and what the refusal names: nothing was sent, so no
 * `dispatched` or `returned` line says so.
 */
const journalRefusal = (ctx, key, refusal) => step(ctx, 'refused:' + key, () => ({ cause: 'brief_too_large', ...refusal }))

/**
 * A side effect, journaled: a `step` record with this key gives its value without calling `fn`.
 * A run cut off between `fn` and its record calls `fn` again, so `fn` must be safe to repeat.
 * With `ctx.replayAfter` (a seq) only a record newer than it is replayed: what a unit journaled
 * before it began is another unit's answer. Nor is one inside a window of `ctx.voids` (`stepVoids`
 * in lib/keys.mjs): it recorded a stop a retry released, and the stopped step goes on. A value past
 * `step_inline_bytes` is kept in a file of the run's home the record names (`value_file`), so the
 * log every read parses stays small; a record whose file is gone is no answer, and `fn` runs again.
 * A value `stands` refuses is no answer either: it recorded a hold the run takes up again by
 * running `fn` once more, never by replaying the hold.
 */
export async function step(ctx, key, fn, { stands = () => true } = {}) {
  const scopedKey = inScope(ctx, key)
  const done = journaled(ctx, key, { stands })
  if (done) return done.value
  const value = await fn()
  const text = JSON.stringify(value === undefined ? null : value)
  if (text.length <= num('step_inline_bytes') || !ctx.dir) {
    ctx.log.append('step', { key: scopedKey, value })
    return value
  }
  const file = 'steps/' + fnv1a(scopedKey) + '-' + fnv1a(text) + '.json'
  writeWhole(join(ctx.dir, file), { key: scopedKey, value })
  ctx.log.append('step', { key: scopedKey, value_file: file, bytes: text.length })
  return value
}

/** The record `step` would replay for `key`, as `{seq, value}`; null when it would call `fn`. */
export function journaled(ctx, key, { stands = () => true } = {}) {
  const scopedKey = inScope(ctx, key)
  const after = ctx.replayAfter || 0
  const voided = (e) => (ctx.voids || []).some(([from, to]) => e.seq > from && e.seq < to)
  for (const done of ctx.log.entries().filter((e) => e.kind === 'step' && e.key === scopedKey && (!after || e.seq > after) && !voided(e))) {
    const kept = done.value_file ? readJson(join(ctx.dir, done.value_file)) : { value: done.value }
    if (kept && Object.hasOwn(kept, 'value') && stands(kept.value)) return { seq: done.seq, value: kept.value }
  }
  return null
}

/** The `step` records of `ctx`'s scope that `match` accepts, oldest first, each keyed as the scope named it. */
export function stepped(ctx, match) {
  const head = ctx.prefix ? ctx.prefix + '/' : ''
  return ctx.log.entries().filter((e) => e.kind === 'step' && e.key.startsWith(head))
    .map((e) => ({ ...e, key: e.key.slice(head.length) })).filter(match)
}

/**
 * Record a message from code to a thread, once per node, thread, round and `msg`, then dispatch the
 * round with no brief: it delivers every message waiting on the thread.
 */
export async function deliver(ctx, { thread, msg, payload = {}, round, node = '', brief, carries, ...spec }) {
  recordOnce(ctx, { node, thread: inScope(ctx, thread), msg, payload, round })
  return dispatch(ctx, { ...spec, node, thread, round })
}

/** Pure. A program's coverage block (docs/DESIGN.md#coverage-block). */
export function coverageOf({ declared = [], dropped = [], incomplete = [], failed_channels = [], unreached = [], resumable = null, also = true, log = null } = {}) {
  const complete = also && [dropped, incomplete, failed_channels, unreached].every((list) => list.length === 0)
  return { complete, declared: [...declared, ...briefsDeclared(log ? log.entries() : [])], dropped, incomplete, failed_channels, unreached, resumable }
}

/** Pure. How long to wait after a host stop before resuming: past the host's `until` when it reads as a time, else backing off. */
export function waitFor({ until = '', attempt = 0, now }) {
  const at = Date.parse(resetAt(until, now) || until)
  if (Number.isFinite(at)) return Math.max(at - new Date(now).getTime() + num('wait_reset_margin_ms'), num('wait_floor_ms'))
  return Math.min(num('wait_backoff_base_ms') * 2 ** attempt, num('wait_backoff_cap_ms'))
}

const producersOf = (producer) => (Array.isArray(producer) ? producer : [producer])

/** Pure. A judge never rules on what its own session or thread produced, for any of the producers. */
export const judgeAllowed = ({ producer, judge }) =>
  producersOf(producer).every((p) => judge.session !== p.session && judge.thread !== p.thread)

/** Refuse a judge dispatch on its own work, else run it. */
export async function dispatchJudge({ producer, judge, run }) {
  if (!judgeAllowed({ producer, judge })) {
    return { status: 'failed', error: { kind: 'self_judging', message: 'a judge may not rule on the work of ' + producersOf(producer).map((p) => p.thread).join(', ') } }
  }
  return run()
}
