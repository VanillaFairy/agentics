// lib/answers.mjs — the user's answers, recorded in their own words: a question is opened with a
// token the session puts in the question's text, and the answer to it is read back from where the
// user gave it and kept on the effort's ledger. A changed spec is ruled against every answer given
// since it was last approved, so a choice the user made once is never put to them again.
//
// Design: docs/DESIGN.md#the-users-word, docs/DESIGN.md#a-changed-spec.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'

import { runCli } from './cli.mjs'
import { answerOf, askLine, typedBy } from './host.mjs'
import { append, readLog } from './ledger.mjs'
import { ACCEPT, itemsOf } from './items.mjs'
import { releasedAt } from './keys.mjs'
import { canonical } from './plan-digest.mjs'
import { acceptedRead } from './reach.mjs'
import { DRAFT_CHOICES, VETO, vetoOf, vetoRecomposition } from './reactions.mjs'
import { effortCalls } from './run.mjs'
import { hashSpec, withDesignSection } from './spec.mjs'
import { envelope, flagOf, handleArgs, permissionsPath, readText, resolveHandle, specPath } from './store.mjs'
import { readTree } from './tree.mjs'

const refuse = (kind, message) => ({ ok: false, error: { kind, message } })

/** Pure. The token a question's text carries, naming the `asked` line it was opened by. */
export const answerToken = (effort, seq) => 'answer ' + effort + '#' + seq

/** Pure. Why `id` holds nothing open: its latest stop, and the answer and release that ended it. */
function nothingOpenOn(tree, ledger, id) {
  const stop = tree.events.findLast((e) => e.node === id && (e.kind === 'parked' || e.kind === 'escalated'))
  if (!stop) return id + ' has no stop'
  const answered = ledger.findLast((l) => l.kind === 'answered' && Array.isArray(l.nodes) && l.nodes.includes(id) && l.seq > stop.seq)
  const released = releasedAt(tree.nodes, tree.events, id)
  const ended = [answered ? 'answered at #' + answered.seq : '', released > stop.seq ? 'released at #' + released : ''].filter(Boolean)
  return id + "'s " + (stop.kind === 'parked' ? 'park' : 'escalation') + ' at #' + stop.seq + ' was ' + (ended.join(' and ') || 'closed')
}

/**
 * Open a question: an `asked` line naming the nodes whose stop it settles, and the token the
 * question's text must carry. A node that is not in the effort's tree is refused, and so is one
 * the open list (`itemsOf`) holds nothing on: a stop already answered is never asked again.
 */
export function openQuestion(repo, effort, { nodes = [] } = {}) {
  const known = resolveHandle(repo, 'effort', effort)
  if (!known.ok) return known
  const tree = readTree(repo, effort)
  if (tree.error) return refuse('no_tree', tree.error)
  const unknown = nodes.filter((id) => !tree.nodes.has(id))
  if (unknown.length) return refuse('unknown_node', 'no node named ' + unknown.join(', ') + ' in effort ' + effort)
  const ledger = readLog(repo, effort, 'ledger').entries
  const open = new Set(itemsOf(tree, ledger).map((i) => i.node))
  const shut = [...new Set(nodes)].filter((id) => !open.has(id))
  if (shut.length) return refuse('nothing_open', shut.map((id) => nothingOpenOn(tree, ledger, id)).join('; ') + ': nothing is open on it to ask; a question no stop holds is opened with no --node')
  const out = append(repo, effort, 'ledger', { kind: 'asked', nodes: [...new Set(nodes)] })
  if (!out.ok) return refuse('append_failed', String(out.error))
  return { ok: true, asked: out.seqs[0], token: answerToken(effort, out.seqs[0]) }
}

/**
 * Record what the user answered to the question `asked` opened: read from the session's transcript,
 * or typed at the console (`answerOf`), and kept as an `answered` line. The same batch recorded
 * again appends nothing; an answer to the question asked again replaces the earlier one.
 */
export async function recordAnswer(repo, effort, asked, { env = process.env, stdinIsTTY = false, ask, ...lookup } = {}) {
  const known = resolveHandle(repo, 'effort', effort)
  if (!known.ok) return known
  const ledger = readLog(repo, effort, 'ledger').entries
  const opened = ledger.find((l) => l.kind === 'asked' && l.seq === asked)
  if (!opened) return refuse('unknown_question', 'no question was opened at ' + asked + ' in effort ' + effort)
  const got = await answerOf({ token: answerToken(effort, asked), env, stdinIsTTY, ask, ...lookup })
  if (!got.ok) return got
  // The same batch read again is the line already kept; a batch asked again is a new answer.
  const at = Number.isInteger(got.at) ? { at: got.at } : {}
  const same = at.at !== undefined && ledger.find((l) => l.kind === 'answered' && l.asked === asked && l.at === at.at &&
    canonical(l.answers) === canonical(got.answers))
  if (same) return { ok: true, answered: same.seq, answers: same.answers, nodes: same.nodes }
  const out = append(repo, effort, 'ledger', { kind: 'answered', asked, nodes: opened.nodes, answers: got.answers, by: got.by, ...at })
  if (!out.ok) return refuse('append_failed', String(out.error))
  return { ok: true, answered: out.seqs[0], answers: got.answers, nodes: opened.nodes }
}

/**
 * The user's sentence, typed with no question asked, kept word for word once code has found it in a
 * message of theirs (`typedBy`): as an answer with no question (`answered {asked: 0, typed: true}`),
 * or as a delegation (`delegation {text}`), which hands a class of their questions to the run. The
 * same sentence from the same message again appends nothing.
 */
export function recordTyped(repo, effort, { text, as = 'answer', nodes = [], env = process.env, ...lookup } = {}) {
  const known = resolveHandle(repo, 'effort', effort)
  if (!known.ok) return known
  const sentence = String(text || '').trim()
  if (!sentence) return refuse('no_sentence', "the user's sentence, as they typed it, is in the file")
  const got = typedBy({ sentence, env, ...lookup })
  if (!got.ok) return got
  const line = as === 'delegation' ? { kind: 'delegation', text: sentence, by: got.by, at: got.at }
    : { kind: 'answered', asked: 0, typed: true, nodes, answers: [{ question: '', answer: sentence }], by: got.by, at: got.at }
  const same = readLog(repo, effort, 'ledger').entries.find((l) => l.kind === line.kind && l.at === got.at &&
    (as === 'delegation' ? l.text === sentence : l.typed === true && canonical(l.answers) === canonical(line.answers)))
  if (same) return { ok: true, recorded: same.seq }
  const out = append(repo, effort, 'ledger', line)
  return out.ok ? { ok: true, recorded: out.seqs[0] } : refuse('append_failed', String(out.error))
}

/** What a permission's answer keeps it for: the effort it was given in, or every effort of the project. */
const LIFETIME = { 'for this effort': 'effort', 'for this project': 'project', no: 'effort' }

/**
 * Close an open item by the user's recorded answer (`answered`), which must pick one of the item's
 * choices: an `item_closed` naming the answer and the choice. An answer to a permission keeps it too,
 * with the lifetime it picked: for this effort, a `permission` record; for this project, a line of
 * `.agentics/permissions.md`, which the user may read and edit and code reads before it asks again.
 * An accept of a `contract_drift` park records the read's ruling by their word (`acceptedRead`),
 * refused `ground_moved` when a landing came after the read it answers. A veto of a recomposition
 * restores the user's list as theirs and parks the folder on the question it answered (`vetoOf`).
 * Approving a section its planner drafted writes the draft into the user's spec, as their word: the
 * one write the run makes into a spec the user wrote, refused `spec_moved` when the spec changed
 * since the draft read it; rejecting writes nothing, and the park stands.
 */
export function closeItem(repo, effort, { item: id, answered, now = () => new Date().toISOString() } = {}) {
  const known = resolveHandle(repo, 'effort', effort)
  if (!known.ok) return known
  const tree = readTree(repo, effort)
  if (tree.error) return refuse('no_tree', tree.error)
  const ledger = readLog(repo, effort, 'ledger').entries
  const opened = itemsOf(tree, ledger, effortCalls(repo, effort)).find((i) => i.id === id)
  if (!opened) return refuse('unknown_item', 'no open item #' + id + ' in effort ' + effort)
  const answer = ledger.find((l) => l.kind === 'answered' && l.seq === answered)
  if (!answer) return refuse('unknown_answer', 'no answer of the user\'s is recorded at #' + answered)
  const choice = opened.choices.find((c) => answer.answers.some((a) => String(a.answer).trim() === c))
  if (!choice) return refuse('not_a_choice', 'the answer at #' + answered + ' picks none of: ' + opened.choices.join(' / '))
  const records = []
  const name = (tree.events.find((e) => e.seq === id) || {}).name
  if (opened.of === 'permission' && name) {
    if (LIFETIME[choice] === 'project') {
      mkdirSync(dirname(permissionsPath(repo)), { recursive: true })
      appendFileSync(permissionsPath(repo), '- ' + name + ': yes (' + now().slice(0, 10) + ') "' + opened.text + '" — ' + choice + '\n')
    } else records.push({ kind: 'permission', node: '', execution: '', name, granted: choice !== 'no', answered, by: 'user' })
  }
  if (opened.reason === 'recomposed' && choice === VETO) {
    const r = tree.events.find((e) => e.seq === id)
    const out = vetoRecomposition(repo, effort, r)
    if (!out.ok) return refuse('veto_refused', 'the list the user wrote for ' + r.node + ' could not be restored: ' + out.problems.join('; '))
    records.push({ kind: 'parked', node: r.node, execution: '', return: 'needs_respec', question: vetoOf(r).question })
  }
  let restore = null
  if (opened.reason === 'section' && choice === DRAFT_CHOICES[0]) {
    const d = tree.events.find((e) => e.seq === id)
    const path = specPath(repo, effort, d.node)
    const was = readText(path) ?? ''
    if (hashSpec(was) !== d.spec_hash) return refuse('spec_moved', 'the spec of ' + d.node + ' changed since the planner drafted "' + d.section + '": the draft is not written')
    const next = withDesignSection(was, d.section, d.after)
    if (next === null) return refuse('spec_moved', 'the spec of ' + d.node + ' holds no one Design part "' + d.section + '" to write the draft into')
    writeFileSync(path, next)
    restore = () => writeFileSync(path, was)
  }
  if (choice === ACCEPT) {
    const read = acceptedRead(tree, opened.node, answered)
    if (!read) return refuse('ground_moved', 'a landing reached ' + opened.node + ' after its read found the premise gone: retry reads it again')
    records.push({ kind: 'read', execution: '', ...read })
  }
  records.push({ kind: 'item_closed', node: opened.node, execution: '', item: id, by: 'user', why: choice, record: answered })
  const out = append(repo, effort, 'events', records)
  if (!out.ok && restore) restore()
  return out.ok ? { ok: true, closed: id, choice } : refuse('append_failed', String(out.error))
}

/**
 * Pure. The `answered` lines of `ledger` recorded after `seq`, oldest first: of a question answered
 * more than once, only its latest answer, which replaced the others. A typed answer answers no
 * question, and stands on its own.
 */
export function answersSince(ledger, seq) {
  const latest = new Map()
  const keyOf = (l) => (l.typed ? 'typed:' + l.seq : l.asked)
  for (const l of ledger) if (l.kind === 'answered' && (!latest.has(keyOf(l)) || l.seq > latest.get(keyOf(l)).seq)) latest.set(keyOf(l), l)
  return [...latest.values()].filter((l) => (l.seq || 0) > seq).sort((a, b) => a.seq - b.seq)
}

const FLAGS = { '--repo': 'path', '--effort': 'handle', '--node': 'handle', '--asked': 'handle', '--text-file': 'path', '--item': 'handle', '--answered': 'handle' }

const isMain = import.meta.main ??
  (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)

if (isMain) {
  runCli(async () => {
    const argv = process.argv.slice(2)
    const bad = handleArgs(argv, FLAGS, { from: 1 })
    if (bad) return { error: bad.message, kind: bad.kind }
    const [command] = argv
    const repo = flagOf(argv, 'repo') || '.'
    const effort = flagOf(argv, 'effort')
    const run = {
      ask: () => openQuestion(repo, effort, { nodes: argv.filter((a, i) => argv[i - 1] === '--node') }),
      record: () => {
        const asked = Number(flagOf(argv, 'asked'))
        return Number.isInteger(asked) && asked > 0
          ? recordAnswer(repo, effort, asked, { stdinIsTTY: process.stdin.isTTY === true, ask: askLine })
          : refuse('bad_arg', '--asked names the seq the question was opened at')
      },
      typed: () => recordTyped(repo, effort, { text: readFileSync(flagOf(argv, 'text-file'), 'utf8'), nodes: argv.filter((a, i) => argv[i - 1] === '--node') }),
      delegate: () => recordTyped(repo, effort, { text: readFileSync(flagOf(argv, 'text-file'), 'utf8'), as: 'delegation' }),
      close: () => closeItem(repo, effort, { item: Number(flagOf(argv, 'item')), answered: Number(flagOf(argv, 'answered')) }),
    }[command]
    if (!run) throw new Error('unknown command ' + JSON.stringify(command || '') + ' — expected ask, record, typed, delegate or close')
    return envelope(await run())
  }, { code: (out) => (Object.hasOwn(out, 'payload') ? 0 : 1) })
}
