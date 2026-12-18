// test/fast/reactions.test.mjs — the run's own reactions: the raise's two triggers, and the
// "growing" line of a unit whose rounds return more than the round before answered.
//
// Design: docs/DESIGN.md#reactions.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { END_WORDS, VETO, causeOf, causeOfTask, checkOf, failureRequest, findingRequest, growingOf, lineEnd, narrowedOf, nextRung, ownedOf, planEditProblems, raiseDue, reachesPast, recomposedText, recompositionOf, requestOf, restateOf, rungOf, sectionText, unmetChoices, unmetOf, unmetText, vetoOf } from '../../lib/reactions.mjs'
import { normalizeNode } from '../../lib/tree.mjs'
import { num } from '../../lib/numbers.mjs'

const failed = (thread, keys, extra = {}) => ({ thread, decision: { next: 'fix', failures: keys.map((k) => ({ check: k, claim: k })) }, ...extra })
const keys = (...k) => new Set(k.map((x) => x + ':' + x))

test('a first failed close neither raises nor counts past one', () => {
  assert.deepEqual(raiseDue({ prior: null, thread: 't', now: keys('a') }), { raise: false, failed_run: 1 })
})

test('a close raises when every failure key of the close before fails again on the same session', () => {
  assert.equal(raiseDue({ prior: failed('t', ['a']), thread: 't', now: keys('a', 'b') }).raise, true)
  assert.equal(raiseDue({ prior: failed('t', ['a', 'c']), thread: 't', now: keys('a') }).raise, false)
})

test('the failed close numbered by the cell raises though its keys moved, and a raise starts the count again', () => {
  const at = num('raise_at_close')
  let prior = null
  for (let n = 1; n <= at; n++) {
    const due = raiseDue({ prior, thread: 't', now: keys('k' + n) })
    assert.equal(due.failed_run, n)
    assert.equal(due.raise, n === at)
    prior = failed('t', ['k' + n], due)
  }
  assert.deepEqual(raiseDue({ prior, thread: 't', now: keys('z') }), { raise: false, failed_run: 1 })
})

test('a failed close on another session, or a close before that passed, starts the count at one', () => {
  assert.equal(raiseDue({ prior: failed('other', ['a'], { failed_run: 2 }), thread: 't', now: keys('a') }).failed_run, 1)
  assert.equal(raiseDue({ prior: { thread: 't', decision: { next: 'review' } }, thread: 't', now: keys('a') }).failed_run, 1)
  assert.equal(raiseDue({ prior: failed('t', ['a']), thread: 't', now: keys('b') }).failed_run, 2, 'an older close with no count reads as one')
})

const reviewed = (folder, seq, ids) => ({ kind: 'reviewed', folder, seq, complete: true, ambiguities: ids })
const took = (folder, finding) => ({ kind: 'disposition', folder, finding, outcome: 'incorporated', by: 'planner' })

test('a unit grows when two rounds running return more findings than the round before answered', () => {
  const ledger = [
    reviewed('a', 1, ['x1', 'x2']), took('a', 'x1'),
    reviewed('a', 3, ['y1', 'y2']), took('a', 'y1'),
    reviewed('a', 5, ['z1', 'z2', 'z3']),
  ]
  assert.deepEqual(growingOf(ledger), [{ unit: 'a', open: 3, rounds: 3 }])
})

test('a unit does not grow on one round that returned more, or while each round answers what it is handed', () => {
  assert.deepEqual(growingOf([reviewed('a', 1, ['x1']), took('a', 'x1'), reviewed('a', 2, ['y1', 'y2'])]), [])
  assert.deepEqual(growingOf([
    reviewed('b', 1, ['x1', 'x2']), took('b', 'x1'), took('b', 'x2'),
    reviewed('b', 3, ['y1', 'y2']), took('b', 'y1'), took('b', 'y2'),
    reviewed('b', 5, ['z1']),
  ]), [])
})

test('an incomplete round and another unit\'s lines count for nothing, and only the latest run of growth is shown', () => {
  const ledger = [
    reviewed('a', 1, ['x1']),
    { ...reviewed('a', 2, ['n1', 'n2', 'n3']), complete: false },
    reviewed('a', 3, ['y1', 'y2']),
    reviewed('c', 4, ['c1', 'c2']),
    reviewed('a', 5, ['z1', 'z2', 'z3']), took('a', 'z1'),
  ]
  assert.deepEqual(growingOf(ledger), [{ unit: 'a', open: 2, rounds: 3 }])
  assert.deepEqual(growingOf([...ledger, took('a', 'z2'), took('a', 'z3'), reviewed('a', 7, [])]), [])
})

const leaf = (id, extra = {}) => normalizeNode({ id, kind: 'leaf', title: id, intent: id, rigor: 'tdd', decisions: ['D1'], expects: ['src/' + id + '.js'],
  acceptance: [{ text: id + ' works', check: 'node --test t/' + id + '.js', decisions: ['D1'] }], ...extra })
const tree = (...leaves) => new Map([['.', normalizeNode({ id: '.', kind: 'composite' })], ['api', normalizeNode({ id: 'api', kind: 'composite' })], ...leaves.map((l) => [l.id, l])])

test('a recomposition adds, rewrites in the fields it gives and retires tasks of its folder\'s plan, and refuses any other node', () => {
  const nodes = tree(leaf('api/a', { goal: ['G1'] }), leaf('api/b'))
  const made = recompositionOf(nodes, 'api', [
    { op: 'replace', name: 'a', title: 'a, narrower', acceptance: [] },
    { op: 'drop', name: 'b' },
    { op: 'add', name: 'c', title: 'c', acceptance: [{ text: 'c works', check: 'node --test t/c.js' }], decisions: ['D1'], after: ['a'], takes_over: ['b'] },
  ])
  assert.deepEqual(made.problems, [])
  assert.deepEqual(made.change, { added: ['api/c'], replaced: ['api/a'], dropped: ['api/b'] })
  const a = made.batch.find((n) => n.id === 'api/a')
  assert.equal(a.title, 'a, narrower')
  assert.deepEqual([a.goal, a.acceptance], [['G1'], nodes.get('api/a').acceptance])
  assert.deepEqual(made.batch.find((n) => n.id === 'api/c').deps, ['api/a'])
  assert.equal(made.batch.find((n) => n.id === 'api/b').retired, true)
  assert.deepEqual(made.takes.get('api/c'), ['api/b'])
  assert.equal(recompositionOf(nodes, 'api', [{ op: 'replace', name: 'x' }, { op: 'add', name: 'a' }, { op: 'move', name: 'b' }]).problems.length, 3)
})

test('a recomposition is held to plan-edit checks 1 and 3: the user\'s specs byte-equal, built work taken over, an added task serving a check', () => {
  const nodes = tree(leaf('api/a'), leaf('api/b'))
  const events = [{ kind: 'dispatched', node: 'api/b', seq: 3 }]
  const drop = (takes) => recompositionOf(nodes, 'api', [{ op: 'drop', name: 'b' },
    { op: 'add', name: 'c', title: 'c', expects: takes ? ['src/api/b.js'] : ['src/c.js'], acceptance: [{ text: 'c', check: 'x' }], takes_over: ['b'] }])
  assert.deepEqual(planEditProblems({ events, made: drop(true), hashes: [{ at: 'h', now: 'h' }] }), [])
  assert.match(planEditProblems({ events, made: drop(false), hashes: [] })[0], /api\/b has work and no task takes it over/)
  assert.match(planEditProblems({ events, made: drop(true), hashes: [{ at: 'h', now: 'k' }] })[0], /user's question, not a recomposition/)
  const bare = recompositionOf(nodes, 'api', [{ op: 'add', name: 'c', title: 'c', acceptance: [{ text: 'HUMAN: looks right', check: '' }] }])
  assert.match(planEditProblems({ events: [], made: bare, hashes: [] })[0], /names no check and no root criterion/)
})

test('the narrowed listing names each criterion of a rewritten or retired task that no standing task keeps byte-equal', () => {
  const was = [leaf('api/a'), leaf('api/b')]
  const after = [leaf('api/a', { acceptance: [{ text: 'a works sometimes', check: 'node --test t/a.js' }] }), leaf('api/c', { acceptance: was[1].acceptance })]
  assert.deepEqual(narrowedOf(was, after), [{ entry: 'api/a', before: ['api/a works — check: `node --test t/api/a.js`'], after: ['a works sometimes — check: `node --test t/a.js`'] }])
})

test('a node stays the run\'s while its live revision is the one a standing recomposition wrote, and a veto ends that', () => {
  const was = leaf('api/a')
  const now = leaf('api/a', { title: 'rewritten' })
  const r = { kind: 'recomposed', seq: 9, node: 'api', change: { added: ['api/c'], replaced: ['api/a'], dropped: ['api/b'] }, before: [was, leaf('api/b')], after: [now, leaf('api/c')] }
  const nodes = tree(now, leaf('api/c'))
  assert.deepEqual([...ownedOf(nodes, [r]).entries()].map(([id, o]) => [id, o.before && o.before.id]), [['api/c', null], ['api/a', 'api/a'], ['api/b', 'api/b']])
  assert.deepEqual([...ownedOf(tree(was, leaf('api/c')), [r]).keys()], ['api/c', 'api/b'])
  assert.equal(ownedOf(nodes, [r, { kind: 'item_closed', item: 9, why: VETO }]).size, 0)
  const veto = vetoOf(r)
  assert.deepEqual(veto.batch.map((n) => [n.id, Boolean(n.retired)]), [['api/a', false], ['api/b', false], ['api/c', true]])
  assert.deepEqual(veto.batch[0], was)
})

test('a recomposition\'s veto item reads in the approved words', () => {
  const r = { node: 'api', check: checkOf(requestOf('api/v', { kind: 'finding' })), change: { added: ['x', 'y'], replaced: ['z'], dropped: [] } }
  assert.equal(recomposedText(r), 'Tasks rewritten in api (your spec): 2 added, 1 replaced, 0 dropped, because the check of verify task api/v failed with no owner. ' +
    'Every decision and criterion still has a task, and nothing built was thrown away. Veto restores your list and holds the folder on this question.')
  const asked = requestOf('api/v', { kind: 'does_not_fit', names: [{ what: 'file', ref: 'b' }, { what: 'file', ref: 'a' }, { what: 'task', ref: 'api/v' }] })
  assert.deepEqual(causeOf(asked, null), { kind: 'does_not_fit', key: '', names: ['file:a', 'file:b', 'task:api/v'] })
})

test('a line of reactions ends on the states its records show, in order: proof red, cause back, key returns, asked part equal', () => {
  const cause = (key) => ({ kind: 'premise', key, names: ['task:api/a'] })
  const r = (seq, key, extra = {}) => ({ kind: 'recomposed', seq, cause: cause(key), change: { added: ['api/c'], replaced: [], dropped: [] }, proof: 'node --test t/c.js', ...extra })
  const asker = leaf('api/a')
  assert.equal(lineEnd([], cause('k1'), asker), null)
  assert.equal(lineEnd([r(3, 'k1')], cause('k2'), asker), null)
  assert.equal(lineEnd([r(3, 'k1')], cause('k1'), asker), 'asked_equal')
  assert.equal(lineEnd([r(3, 'k1'), r(5, 'k2')], cause('k1'), asker), 'key_returns')
  assert.equal(lineEnd([r(3, 'k1'), { kind: 'approved', node: 'api/c', seq: 4 }], cause('k2'), asker), 'cause_back')
  assert.equal(lineEnd([{ kind: 'approved', node: 'api/c', seq: 2 }, r(3, 'k1')], cause('k2'), asker), null)
  const proving = leaf('api/a', { acceptance: [{ text: 'c holds', check: 'node --test t/c.js' }] })
  assert.equal(lineEnd([r(3, 'k1'), { kind: 'approved', node: 'api/c', seq: 4 }], cause('k2'), proving), 'proof_red')
  assert.equal(lineEnd([r(3, 'k1', { cause: { ...cause('k1'), names: ['task:api/b'] } })], cause('k1'), asker), null)
})

test('a failure back after any answer on its line ends it, whoever wrote the folder, and follows a loop the answer moved to a new task', () => {
  const failure = (task, key) => ({ kind: 'failure', key, names: ['task:' + task] })
  const answer = (kind, seq, task, written) => ({ kind, seq, cause: failure(task, 'k1'), change: { added: written, replaced: [], dropped: [] } })
  const a = leaf('api/a')
  assert.equal(lineEnd([], failure('api/a', 'k1'), a), null, "the planner's first answer stands")
  assert.equal(lineEnd([answer('answered', 3, 'api/a', [])], failure('api/a', 'k2'), a), 'failed_again', 'a planner-written folder')
  assert.equal(lineEnd([answer('recomposed', 3, 'api/a', [])], failure('api/a', 'k2'), a), 'failed_again', 'a folder the user wrote')
  assert.equal(lineEnd([answer('answered', 3, 'api/a', ['api/n'])], failure('api/n', 'k3'), leaf('api/n')), 'failed_again', 'split onto a new task')
  assert.equal(lineEnd([answer('answered', 3, 'api/a', ['api/n'])], failure('api/m', 'k3'), leaf('api/m')), null, 'a task the answer did not write')
  assert.equal(rungOf([answer('answered', 3, 'api/a', [])], failure('api/a', 'k1')), 'planner')
  const first = { ...answer('answered', 3, 'api/a', ['api/n']), text: 'The fix rounds of api/a did not converge: FIRST\n\nRound 3 was sent back on: …' }
  const unmet = unmetOf({ events: [first], cause: failure('api/n', 'k3'), folder: 'api', asker: leaf('api/n'), request: { text: 'The fix rounds of api/n did not converge: SECOND' },
    status: new Map(), nodes: new Map(), costs: new Map() })
  assert.deepEqual(unmet.tried, [{ reaction: "the planner's edit of the spec of api", cause: 'The fix rounds of api/a did not converge: FIRST', usd: 0 }])
  assert.equal(unmet.evidence, 'The fix rounds of api/n did not converge: SECOND', 'the report carries both rulings and the answer between them')
})

test('a cause enters at the planner, climbs to its section once a section park is on its line, then fails', () => {
  const c = { kind: 'does_not_fit', key: 'k', names: ['task:api/a'] }
  assert.equal(rungOf([{ kind: 'recomposed', seq: 1, cause: c }], c), 'planner')
  assert.equal(rungOf([{ kind: 'parked', seq: 2, line: 'does_not_fit\u0000task:api/a' }], c), 'section')
  assert.deepEqual([nextRung('planner'), nextRung('section'), nextRung('failed')], ['section', 'failed', 'failed'])
})

test('a rewrite reaches past its request when it rewrites or retires a task the request names neither as asker nor by a file', () => {
  const nodes = tree(leaf('api/a'), leaf('api/b'), leaf('api/d'))
  const made = { change: { added: ['api/c'], replaced: ['api/a', 'api/b'], dropped: ['api/d'] } }
  assert.deepEqual(reachesPast(made, requestOf('api/a', { names: [{ what: 'file', ref: 'src/api/b.js' }] }), nodes), ['api/d'])
  assert.deepEqual(reachesPast(made, requestOf('api/a', { names: [{ what: 'task', ref: 'api/d' }, { what: 'file', ref: 'src/api/b.js' }] }), nodes), [], 'a task the request names is no reach')
})

test('rung 4 is priced and names the checks that should turn green, and is not bought with none to name', () => {
  const at = { folder: 'api', section: 'Storage', check: 'the fit of api/a', end: 'asked_equal', tasks: ['api/a', 'api/b'], spent: 3.5, checks: ['npm test'] }
  assert.equal(sectionText(at), 'Reopen "Storage" of api: the run\'s rewrite of its tasks did not answer the fit of api/a (' + END_WORDS.asked_equal +
    '). Price: a draft by the planner, about $0.00, then a round on new text, and the 2 tasks it rests on run again (api/a, api/b), $3.50 so far. Should be green after: npm test')
  assert.match(sectionText({ ...at, draft: 0.8 }), /a draft by the planner, about \$0\.80, then/)
  assert.equal(sectionText({ ...at, checks: [] }), null)
})

test('a criterion not met reads in part D\'s words, its re-spec choices first', () => {
  const text = unmetText({ criterion: 'a works', evidence: 'expected 2, got 3', tried: [{ reaction: 'the run\'s rewrite of the tasks of api', cause: 'the fit of api/a', usd: 1.2 }], stands: ['api/b'] })
  assert.equal(text, 'Not met: a works. Evidence: expected 2, got 3.\nTried:\n- the run\'s rewrite of the tasks of api, the fit of api/a, $1.20\nStands: api/b')
  assert.deepEqual(unmetChoices('').map((c) => [c.choice, c.respec]), [['change the criterion', true], ['settle the decision it turned out to need', true], ['hand it to me', false], ['drop it', false]])
})

test("a task a rewrite wrote names its cause, returning once an earlier reaction is on its cause's line", () => {
  const c = { kind: 'does_not_fit', key: 'k', names: ['task:api/a'] }
  const now = leaf('api/c')
  const r = (seq) => ({ kind: 'recomposed', seq, node: 'api', asker: 'api/a', cause: c, change: { added: ['api/c'], replaced: [], dropped: [] }, before: [], after: [now] })
  const nodes = tree(leaf('api/a'), now)
  const first = causeOfTask(nodes, [r(5)], 'api/c')
  assert.deepEqual([first.asker, first.returning], ['api/a', false])
  assert.equal(causeOfTask(nodes, [r(3), r(5)], 'api/c').returning, true)
  assert.equal(causeOfTask(nodes, [r(5)], 'api/a'), null)
  const m = { file: 'src/a.js', find: 'a', replace: 'b', expect_failing: ['t'] }
  assert.deepEqual(causeOfTask(nodes, [{ ...r(5), mutations: [m] }], 'api/c').mutations, [m], 'held to the mutation checks of its finding')
})

const finding = (id, more = {}) => ({ id, severity: 'critical', claim: id + ' is wrong', evidence: 'src/a.js:3', failure_scenario: 'x breaks', remedy: 'code', units: ['file:src/a.js'], check: 'npm test', ...more })

test('a folder finding with no unit from the list, or a remedy and no check, is handed back once to be restated', () => {
  const closed = ['file:src/a.js', 'decision:D1']
  const back = restateOf([finding('F1'), finding('F2', { units: ['file:elsewhere.js'] }), finding('F3', { check: '' }), finding('F4', { check: '', cannot: 'it tests a fake' }),
    finding('F5', { check: '', mutation: { file: 'src/a.js', find: 'a', replace: 'b', expect_failing: ['t'] } }), finding('F6', { severity: 'minor', units: [], check: '' })], closed)
  assert.deepEqual(back, [{ id: 'F2', missing: ['units'] }, { id: 'F3', missing: ['check'] }])
})

test('a round of folder findings with a check is one request to the folder\'s author; the rest stay as they were', () => {
  const closed = ['file:src/a.js', 'file:src/b.js', 'decision:D1']
  const out = findingRequest('api', [finding('F1', { units: ['file:src/a.js', 'decision:D1', 'design:nope'] }), finding('F2', { units: ['file:src/b.js'], mutation: { file: 'src/b.js', find: 'x', replace: 'y', expect_failing: ['b.test.js'] }, check: '' }),
    finding('F3', { units: [] }), finding('F4', { check: '', cannot: 'no check states it' }), finding('F5', { remedy: undefined }), finding('F6', { severity: 'major' })], closed, 'r.1')
  assert.deepEqual([out.routed, out.refused], [['F1', 'F2'], ['F3']])
  assert.deepEqual(causeOf(out.request, null).names, ['decision:D1', 'file:src/a.js', 'file:src/b.js', 'folder:api'])
  assert.deepEqual([out.request.node, out.request.kind, out.request.at], ['api', 'finding', 'r.1'])
  assert.ok(out.request.text.includes('F2') && out.request.text.includes('"x" → "y"'), out.request.text)
  assert.deepEqual(out.request.mutations, [{ file: 'src/b.js', find: 'x', replace: 'y', expect_failing: ['b.test.js'] }])
  assert.equal(findingRequest('api', [finding('F4', { check: '', cannot: 'none' })], closed, 'r.1').request, null)
  assert.equal(checkOf(out.request), 'the folder review of api')
})

test('a fix loop the ruler finds not converging is a request of kind failure to the folder author, with both last rounds', () => {
  const msg = (round, claim) => ({ round, messages: [{ msg: 'failures', payload: { failures: [{ check: 'test', claim, evidence: 'a.test.js:4' }] } }] })
  const r = failureRequest('api/a', [msg(1, 'old'), msg(2, 'expected 2'), msg(3, 'expected 3')], 'the same test fails each round', 'd.7')
  assert.deepEqual([r.node, r.kind, r.at], ['api/a', 'failure', 'd.7'])
  assert.ok(r.text.includes('the same test fails each round') && r.text.includes('expected 2') && r.text.includes('expected 3') && !r.text.includes('old'), r.text)
  assert.equal(checkOf(r), 'the checks of api/a')
})
