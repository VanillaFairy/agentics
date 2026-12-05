// lib/programs/search/search.mjs — one search: rounds of scout sessions over code's tools until a round stops widening it,
// every call and finding journaled by the tool server as it goes, each round resumed or renewed by dispatch on that journal.
//
// Design: docs/DESIGN.md#searches.

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

import { callLines, resumeBrief, roundBrief, scoutCharge } from '../../briefs/search.mjs'
import { candidateKey, canonicalUrl } from '../../search/query.mjs'
import { STALL_WINDOW, TOOLS_BY_DOMAIN, mcpConfigFor, openCalls, searchDir } from '../../search/server.mjs'
import { pastReach } from '../../search/tools.mjs'
import { num } from '../../numbers.mjs'
import { dispatchKey, mkdirState } from '../../store.mjs'
import { dispatch, threadOf } from '../common.mjs'

export const ROLE_OF = { repo: 'scout', history: 'historian', web: 'doc-researcher' }

/** Every session the search's thread ran in, oldest first: the producers no judge of its hits may be. */
const sessionsOf = (ctx, thread) =>
  [...new Set(ctx.log.entries().filter((e) => e.kind === 'dispatched' && e.thread === thread).map((e) => e.session))]
    .map((session) => ({ session, thread }))

/** What the search's dispatch has cost: the cost the runner recorded on each of its calls. */
const spentOn = (ctx, key) => ctx.log.entries()
  .filter((e) => e.kind === 'returned' && e.dispatch === key && typeof e.cost_usd === 'number')
  .reduce((n, e) => n + e.cost_usd, 0)

/** The host's WebSearch calls on the thread, each appended once to the journal, numbered after its last record. */
function journalWebSearches(ctx, thread, callLog) {
  const entries = ctx.log.entries()
  const used = entries.filter((e) => e.kind === 'tool_used' && e.thread === thread && e.tool === 'WebSearch')
  if (used.length === 0) return
  mkdirState(join(callLog, '..'))
  const held = openCalls(callLog)
  const journaled = new Set(held.map((c) => c.from_log))
  let seq = held.reduce((n, c) => Math.max(n, c.seq || 0), 0)
  for (const e of used.filter((u) => !journaled.has(u.seq))) {
    const ran = entries.findLast((d) => d.kind === 'dispatched' && d.dispatch === e.dispatch && d.seq < e.seq)
    const record = { seq: ++seq, session: ran ? ran.session : '', tool: 'websearch', args: { query: e.input && e.input.query }, ok: true, from_log: e.seq }
    appendFileSync(callLog, JSON.stringify(record) + '\n')
  }
}

/** Pure. A hit's identity: by path and line, by commit, by canonical URL, a candidate by its key. */
const hitKey = (h) => (h.candidate ? 'candidate ' + candidateKey(h.candidate)
  : h.path !== undefined ? 'path ' + h.path + ':' + h.line
    : h.commit !== undefined ? 'commit ' + h.commit : 'url ' + canonicalUrl(h.url))

/** Pure. The journal's hits, each once by `hitKey`. */
function hitsOf(records) {
  const seen = new Set()
  const out = []
  for (const r of records) {
    if (r.tool !== 'hit' || !r.ok || !r.hit) continue
    const key = hitKey(r.hit)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(r.hit)
  }
  return out
}

/** Pure. The places a set of hits lands on: a path hit's file, any other hit itself. A round earns another only by a new place. */
const placesOf = (hits) => new Set(hits.map((h) => (h.path !== undefined && !h.candidate ? 'path ' + h.path : hitKey(h))))

/** Pure. What a returned scout says it left unsearched; null when it said nothing either way. */
const unsearchedOf = (out) => (out.status === 'returned' && Array.isArray(out.output.unsearched)
  ? out.output.unsearched.map((u) => String(u).trim()).filter(Boolean) : null)

/** Pure. An `unsearched` entry's text before the first `: `. */
const placeText = (entry) => {
  const at = entry.indexOf(': ')
  return at < 0 ? entry : entry.slice(0, at)
}

/** Pure. The place an `unsearched` entry names: its text before the first `: `, whitespace folded, case dropped. */
const placeOf = (entry) => placeText(entry).replace(/\s+/g, ' ').trim().toLowerCase()

/** Pure. The gaps of the rounds, each place once, in the order first named, worded as last named. */
const gapsOfRounds = (rounds) => [...new Map(rounds.flatMap((r) => [...r.past, ...r.gaps]).map((u) => [placeOf(u), u])).values()]

/** Pure. The entries naming again a place the round was sent to (`aim`): past the scout's tools, so gaps, never an aim. */
const gapsOf = (unsearched, aim) => {
  const sent = new Set(aim.map(placeOf))
  return (unsearched || []).filter((u) => sent.has(placeOf(u)))
}

/**
 * Pure. Whether a finished round earns another: its scout returned, did not declare that it left
 * nothing unsearched with its guard quiet, widened the search — hit `round_new_places` places no
 * earlier round hit — and named no place it was sent to as unsearched again. A round that lands on
 * fewer deepens places already found; rounds buy breadth. A place named again is past the tools.
 * `unsearched` holds only places in reach: one past it (`pastReach`) is a gap at once, never a reason for a round.
 */
const earnsAnother = (r) => r.out.status === 'returned' && !(r.unsearched?.length === 0 && !r.stalled) &&
  r.added >= num('round_new_places') && r.gaps.length === 0

/** The sessions one round's dispatch ran in. */
const roundSessions = (ctx, key) => new Set(ctx.log.entries().filter((e) => e.kind === 'dispatched' && e.dispatch === key).map((e) => e.session))

/**
 * One search (docs/DESIGN.md#searches): rounds of its domain's scout, each a fresh session on the
 * same charge, its tools served over `tree` inside `scope`, its path hits only inside `subject`
 * (default the scope). The first round opens on the journal as it stands; each later one is briefed
 * with the hits and calls the earlier rounds journaled and what the last scout said it left
 * unsearched in reach. The search ends on a round whose scout declared nothing in reach unsearched with its guard
 * quiet, on a round that hit fewer than `round_new_places` places no earlier round hit, on a round
 * whose scout named a place it was sent to as unsearched again, or on a round the host or
 * the `budget` (the dollars every round has spent) stopped. Re-entrant: a round whose session returned replays its stored
 * return, a round cut off resumes its session, and the result is read from the journal again.
 */
export async function search(ctx, { name, domain, find, material = [], scope = ['.'], subject = scope, labels = [], budget = null, tree }) {
  const role = ROLE_OF[domain]
  if (!role) throw new Error('the search ' + name + ' has no domain ' + JSON.stringify(domain))
  const thread = threadOf(ctx, { role, thread: name }).key
  const callLog = join(searchDir(ctx.dir, thread), 'calls.jsonl')
  const pages = join(ctx.dir, 'pages')
  const journal = () => {
    journalWebSearches(ctx, thread, callLog)
    return openCalls(callLog)
  }
  const charge = scoutCharge({ domain, find, scope, subject, labels, material })
  const keys = []
  const spent = () => keys.reduce((n, key) => n + spentOn(ctx, key), 0)
  const rounds = []
  let held = new Set()
  for (let round = 1; ; round++) {
    const key = dispatchKey({ node: '', role, thread, round })
    keys.push(key)
    const aim = rounds.length ? rounds[rounds.length - 1].unsearched || [] : []
    const briefOf = round === 1 ? resumeBrief : (records) => roundBrief(records, aim)
    const out = await dispatch(ctx, {
      role, schema: 'search', thread: name, round, cwd: tree.root, renewOnChange: true, fresh: round === 1 ? '' : 'next_round',
      charge,
      mcpConfig: (session) => mcpConfigFor(ctx.dir, thread, { tree, scope, subject, labels, tools: TOOLS_BY_DOMAIN[domain], calls: callLog, pages, session }),
      brief: briefOf(journal()),
      briefNow: () => briefOf(journal()),
      budgetNow: budget === null ? null : () => budget - spent(),
    })
    const sessions = new Set([...held, ...roundSessions(ctx, key)])
    const records = journal()
    const before = placesOf(hitsOf(records.filter((r) => held.has(r.session))))
    const added = [...placesOf(hitsOf(records.filter((r) => sessions.has(r.session))))].filter((p) => !before.has(p)).length
    const said = unsearchedOf(out)
    const past = domain === 'repo' ? (said || []).filter((u) => pastReach(tree, placeText(u), scope)) : []
    const open = said && said.filter((u) => !past.includes(u))
    const finished = {
      out, added, cost: spentOn(ctx, key), unsearched: open, past, gaps: gapsOf(open, aim),
      stalled: records.some((r) => r.stalled && sessions.has(r.session) && !held.has(r.session)),
    }
    rounds.push(finished)
    held = sessions
    if (!earnsAnother(finished)) break
  }
  const last = rounds[rounds.length - 1]
  const records = journal()
  const cost = spent()
  const [status, why] = last.out.status === 'returned'
    ? (last.stalled ? ['stalled', 'nothing new in the last ' + STALL_WINDOW + ' calls'] : ['done', ''])
    : last.out.cause === 'budget' ? ['budget', 'spent $' + cost.toFixed(2) + ' of its $' + budget + ' budget']
      : ['failed', last.out.cause + (last.out.message ? ': ' + last.out.message : '')]
  const answered = rounds.findLast((r) => r.out.status === 'returned')
  const summary = answered?.out.output.summary
  return {
    name, status, why, summary: String(summary ?? ''),
    hits: hitsOf(records), calls: callLines(records), cost, tree, pages, sessions: sessionsOf(ctx, thread),
    rounds: rounds.map((r) => ({ added: r.added, cost: r.cost })),
    coverage: {
      rounds: rounds.length, last_added: last.added,
      skipped: (answered?.unsearched || []).filter((u) => !answered.gaps.includes(u)).join('; '), gaps: gapsOfRounds(rounds).join('; '),
    },
  }
}
