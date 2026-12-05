// test/answers.test.mjs — a question opened with a token, and the user's answer to it recorded in
// their own words on the effort's ledger.
//
// Design: docs/DESIGN.md#the-users-word.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { answersSince, answerToken, closeItem, openQuestion, recordAnswer, recordTyped } from '../lib/answers.mjs'
import { recordApproval } from '../lib/approval.mjs'
import { compileEffort } from '../lib/compile.mjs'
import { permissionOf } from '../lib/items.mjs'
import { append, readLog } from '../lib/ledger.mjs'
import { readPermissions, specPath } from '../lib/store.mjs'

const FIXTURES = fileURLToPath(new URL('./fixtures/compile/', import.meta.url))
const ROOT = readFileSync(join(FIXTURES, 'root.md'), 'utf8')
const E = 'e1'

function effort(t) {
  const repo = mkdtempSync(join(tmpdir(), 'agentics-answers-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  mkdirSync(dirname(specPath(repo, E, '.')), { recursive: true })
  writeFileSync(specPath(repo, E, '.'), ROOT)
  assert.equal(recordApproval(repo, E, '.').ok, true)
  assert.equal(compileEffort(repo, E).ok, true)
  return repo
}

/** A session whose transcript holds `lines` (AskUserQuestion results), and the lookup that reads it. */
function session(t, ...batches) {
  const config = mkdtempSync(join(tmpdir(), 'agentics-answers-session-'))
  t.after(() => rmSync(config, { recursive: true, force: true }))
  const id = randomUUID()
  mkdirSync(join(config, 'projects', 'p'), { recursive: true })
  const lines = batches.map((answers) => JSON.stringify({
    type: 'user', toolUseResult: { questions: Object.keys(answers).map((question) => ({ question })), answers },
  }))
  writeFileSync(join(config, 'projects', 'p', id + '.jsonl'), lines.join('\n') + '\n')
  return { env: { CLAUDE_CODE_SESSION_ID: id, CLAUDE_CONFIG_DIR: config } }
}

const lines = (repo, kind) => readLog(repo, E, 'ledger').entries.filter((l) => l.kind === kind)

/** A park on `node`, as a run records one: an open question on the list. */
const park = (repo, node) => append(repo, E, 'events', { kind: 'parked', node, execution: '', return: 'needs_decision', question: 'Which way?' }).seqs[0]

test('a question is opened on the ledger with the nodes it settles, and its token names that line', (t) => {
  const repo = effort(t)
  park(repo, 'api')
  const opened = openQuestion(repo, E, { nodes: ['api', 'api'] })
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.equal(opened.token, answerToken(E, opened.asked))
  const asked = lines(repo, 'asked')
  assert.deepEqual(asked.map((l) => [l.seq, l.nodes]), [[opened.asked, ['api']]])
})

test('a question about a node the effort does not hold is refused, and nothing is opened', (t) => {
  const repo = effort(t)
  const out = openQuestion(repo, E, { nodes: ['nowhere'] })
  assert.equal(out.error.kind, 'unknown_node')
  assert.deepEqual(lines(repo, 'asked'), [])
})

test('a question about a node nothing is open on is refused, naming the answer and release that ended its stop; one with no node still opens', async (t) => {
  const repo = effort(t)
  const stop = park(repo, 'api')
  const { asked, token } = openQuestion(repo, E, { nodes: ['api'] })
  const { answered } = await recordAnswer(repo, E, asked, session(t, { [token + ' Which way?']: 'Left' }))
  const [released] = append(repo, E, 'events', { kind: 'replanned', execution: '', node: 'api', reason: 'answered', by: 'compile', voids: [] }).seqs
  const again = openQuestion(repo, E, { nodes: ['api'] })
  assert.equal(again.error.kind, 'nothing_open')
  assert.match(again.error.message, new RegExp("api's park at #" + stop + ' was answered at #' + answered + ' and released at #' + released))
  const never = openQuestion(repo, E, { nodes: ['cli'] })
  assert.equal(never.error.kind, 'nothing_open')
  assert.match(never.error.message, /cli has no stop/)
  assert.deepEqual(lines(repo, 'asked').map((l) => l.seq), [asked], 'a refused question opens nothing')
  assert.equal(openQuestion(repo, E).ok, true)
})

test("the user's answer is recorded in their own words, with the nodes its question named", async (t) => {
  const repo = effort(t)
  park(repo, 'api')
  const { asked, token } = openQuestion(repo, E, { nodes: ['api'] })
  const words = 'Let it throw, and log it at the call site'
  const out = await recordAnswer(repo, E, asked, session(t, { ['1/1 ' + token + ' What should Sow do?']: words }))
  assert.equal(out.ok, true, JSON.stringify(out))
  const [line] = lines(repo, 'answered')
  assert.deepEqual([line.seq, line.asked, line.nodes, line.answers, line.by],
    [out.answered, asked, ['api'], [{ question: '1/1 ' + token + ' What should Sow do?', answer: words }], 'user'])
})

test('the same batch recorded twice appends one line; the question asked again appends another, even with the same words', async (t) => {
  const repo = effort(t)
  const { asked, token } = openQuestion(repo, E)
  const first = session(t, { [token + ' q']: 'a' })
  const one = await recordAnswer(repo, E, asked, first)
  const again = await recordAnswer(repo, E, asked, first)
  assert.equal(again.answered, one.answered)
  const changed = await recordAnswer(repo, E, asked, session(t, { [token + ' q']: 'a' }, { [token + ' q']: 'b' }))
  const repeated = await recordAnswer(repo, E, asked, session(t, { [token + ' q']: 'a' }, { [token + ' q']: 'b' }, { [token + ' q']: 'b' }))
  assert.equal(new Set([one.answered, changed.answered, repeated.answered]).size, 3)
  assert.deepEqual(lines(repo, 'answered').map((l) => l.answers[0].answer), ['a', 'b', 'b'])
})

test('an answer to a question never opened, or never asked, is refused and nothing is recorded', async (t) => {
  const repo = effort(t)
  assert.equal((await recordAnswer(repo, E, 999, session(t, {}))).error.kind, 'unknown_question')
  const { asked } = openQuestion(repo, E)
  assert.equal((await recordAnswer(repo, E, asked, session(t, { 'another question': 'x' }))).error.kind, 'not_answered')
  assert.deepEqual(lines(repo, 'answered'), [])
})

test('answers since a seq are the answered lines after it, oldest first, each question by its latest answer', () => {
  const ledger = [
    { kind: 'answered', seq: 9, asked: 8 }, { kind: 'approved', seq: 5 }, { kind: 'answered', seq: 4, asked: 3 },
    { kind: 'answered', seq: 7, asked: 6 }, { kind: 'answered', seq: 11, asked: 6 }, { kind: 'answered', seq: 13, asked: 3 },
  ]
  assert.deepEqual(answersSince(ledger, 5).map((l) => l.seq), [9, 11, 13])
  assert.deepEqual(answersSince(ledger, 12).map((l) => l.seq), [13])
})

/** A session whose transcript holds the user's own typed messages. */
function typing(t, ...said) {
  const config = mkdtempSync(join(tmpdir(), 'agentics-answers-typed-'))
  t.after(() => rmSync(config, { recursive: true, force: true }))
  const id = randomUUID()
  mkdirSync(join(config, 'projects', 'p'), { recursive: true })
  writeFileSync(join(config, 'projects', 'p', id + '.jsonl'), said.map((text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } })).join('\n') + '\n')
  return { env: { CLAUDE_CODE_SESSION_ID: id, CLAUDE_CONFIG_DIR: config } }
}

test('a typed instruction is an answer with no question, kept word for word once the user is found to have typed it', (t) => {
  const repo = effort(t)
  const where = typing(t, 'Hello.', 'Just add them, use a reviewer,   without me.')
  const out = recordTyped(repo, E, { text: 'Just add them, use a reviewer, without me.', ...where })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.deepEqual(lines(repo, 'answered').map((l) => [l.asked, l.typed, l.by, l.answers[0].answer]), [[0, true, 'user', 'Just add them, use a reviewer, without me.']])
  assert.equal(recordTyped(repo, E, { text: 'Just add them, use a reviewer, without me.', ...where }).recorded, out.recorded, 'the same sentence again appends nothing')
  assert.equal(recordTyped(repo, E, { text: 'Add a hundred words.', ...where }).error.kind, 'not_typed')
  assert.equal(recordTyped(repo, E, { text: 'Hello.', as: 'delegation', ...where }).ok, true)
  assert.deepEqual(lines(repo, 'delegation').map((l) => l.text), ['Hello.'])
  assert.equal(answersSince([...lines(repo, 'answered'), { kind: 'answered', asked: 0, typed: true, seq: 99, answers: [] }], 0).length, 2, 'typed answers stand apart')
})

// ------------------------------------------------------------------ an item closed by the user's answer

/** An open item of `of` on the root, and the user's recorded answer `words` to the question that put it. */
async function itemAnswered(t, repo, of, words, extra = {}) {
  const [opened] = append(repo, E, 'events', [{ kind: 'item', node: '.', execution: '', of, text: 'May the run pay for speed?', choices: [], opened_by: 'run', ...extra }]).seqs
  const { asked, token } = openQuestion(repo, E, { nodes: [] })
  const out = await recordAnswer(repo, E, asked, session(t, { [token + ' May the run pay for speed?']: words }))
  return { item: opened, answered: out.answered }
}

const events = (repo, kind) => readLog(repo, E, 'events').entries.filter((e) => e.kind === kind)

test("a permission is kept with the lifetime the user's answer picked, and its item closes", async (t) => {
  const repo = effort(t)
  const once = await itemAnswered(t, repo, 'permission', 'for this effort', { name: 'pace' })
  assert.equal(closeItem(repo, E, once).ok, true)
  assert.equal(permissionOf('pace', readLog(repo, E, 'events').entries, readPermissions(repo)).scope, 'effort')
  assert.deepEqual(events(repo, 'item_closed').map((c) => [c.item, c.why, c.record]), [[once.item, 'for this effort', once.answered]])

  const wide = await itemAnswered(t, repo, 'permission', 'for this project', { name: 'assets' })
  assert.equal(closeItem(repo, E, wide).ok, true)
  assert.equal(permissionOf('assets', [], readPermissions(repo)).granted, true, 'the project line is read with no effort record')
  assert.ok(readPermissions(repo).includes('"May the run pay for speed?"'), 'the line keeps what was asked')
})

test('an item closes only on an answer that picks one of its choices, and only while it is open', async (t) => {
  const repo = effort(t)
  const veto = await itemAnswered(t, repo, 'veto', 'maybe later')
  assert.equal(closeItem(repo, E, veto).error.kind, 'not_a_choice')
  assert.equal(closeItem(repo, E, { item: 99999, answered: veto.answered }).error.kind, 'unknown_item')
  const stands = await itemAnswered(t, repo, 'veto', 'let it stand')
  assert.equal(closeItem(repo, E, stands).ok, true)
  assert.equal(closeItem(repo, E, stands).error.kind, 'unknown_item', 'a closed item is not closed twice')
  assert.equal(events(repo, 'permission').length, 0)
})
