// test/execute-recompose.test.mjs — the run's rewrite of a task list the user wrote: a task's
// request under the root answered by the planner's entries, written as the second writer, listed for
// veto, vetoed back to the user's list, kept by a later compile of the unchanged spec; and the park
// that stays on a root whose sentences have no form, or a rewrite that narrows a criterion.
//
// Design: docs/DESIGN.md#reactions.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { closeItem } from '../lib/answers.mjs'
import { leafBrief } from '../lib/brief.mjs'
import { compileEffort } from '../lib/compile.mjs'
import { goalLines } from '../lib/goal.mjs'
import { itemsOf } from '../lib/items.mjs'
import { append, readLog } from '../lib/ledger.mjs'
import { planFolder } from '../lib/programs/execute/folder.mjs'
import { requestOf } from '../lib/reactions.mjs'
import { designCitedBy, designSection, goalOf, parseSpec } from '../lib/spec.mjs'
import { snapshotOf } from '../lib/status.mjs'
import { ROOT_ID, posix, specPath } from '../lib/store.mjs'
import { readTree } from '../lib/tree.mjs'
import { executionRig } from './harness/program-rig.mjs'

const E = 'e1'

const rootSpec = ({ forms = true } = {}) => [
  '# Add a', '', '## Intent', '', 'A function `a` in src.', '', ...(forms ? ['Success criteria:', '', '- a returns 1 — check: `node --test test/a.test.mjs`', ''] : []),
  '## Decisions', '', '| id | decision | why |', '|---|---|---|', '| D1 | `a` returns 1. | rule R1: Callers need it. |', '',
  '## Design', '', 'One function in src/a.mjs.', '',
  '## Plan', '',
  '- **a** — task · lines: 200 · realises: D1' + (forms ? ' · goal: G1' : '') + ' · rigor: tdd · expects: src/a.mjs, test/a.test.mjs · cites: Design',
  '  Write a',
  '  - [ ] a returns 1 — check: `node --test test/a.test.mjs`', '',
  '## Open questions', '', '## Evidence', '', 'None yet.', '',
].join('\n')

const CRITERION = { text: 'a returns 1', check: 'node --test test/a.test.mjs' }
const SPLIT = [
  { op: 'drop', name: 'a' },
  { op: 'add', name: 'a-core', title: 'Write the core of a', decisions: ['D1'], goal: ['G1'], acceptance: [CRITERION], expects: ['src/a.mjs', 'test/a.test.mjs'], rigor: 'tdd', takes_over: ['a'] },
  { op: 'add', name: 'a-wire', title: 'Wire a', decisions: ['D1'], acceptance: [{ text: 'a is exported', check: 'node --test test/wire.test.mjs' }], expects: ['src/index.mjs'], after: ['a-core'], rigor: 'tdd' },
]

const DRAFT = 'One function in src/a.mjs, and one in src/wire.mjs that exports it.'

function world(t, { forms = true, entries = SPLIT, status = 'recomposed', kind = 'does_not_fit' } = {}) {
  const rig = executionRig(t, { spec: rootSpec({ forms }) })
  const seq = readTree(rig.repo, E).nodes.get('a').seq
  rig.script({
    ['planner|.|recompose:.:a:' + kind + ':' + seq]: [{ output: { status, entries, proof: 'node --test test/a.test.mjs', text: 'a is two concerns' } }],
    ['planner|.|draft:.:a:' + kind + ':' + seq]: [{ output: { status: 'drafted', section_text: DRAFT, text: 'the Design names the wiring' } }],
  })
  const request = requestOf('a', { kind, text: 'a is two concerns: split it' })
  return { rig, run: () => planFolder(rig.ctx, rig.xc, { folder: ROOT_ID, request }) }
}
const tree = (rig) => readTree(rig.repo, E)
/** The tree the recomposition pinned: the root's integration head, never the user's checkout. */
const pinned = (rig) => {
  const sha = rig.log.entries().find((e) => e.kind === 'step' && e.key.startsWith('tree:' + ROOT_ID + ':recompose:')).value
  assert.equal(sha, rig.git('rev-parse', rig.branchOf(ROOT_ID)))
  return posix(join(rig.repo, '.claude', 'worktrees', 'search-' + E + '-' + sha.slice(0, 8)))
}
const live = (rig) => [...tree(rig).nodes.keys()].filter((id) => id !== ROOT_ID).sort()
const ofKind = (rig, kind) => tree(rig).events.filter((e) => e.kind === kind)
const answered = (rig, answer) => append(rig.repo, E, 'ledger', { kind: 'answered', asked: 0, typed: true, nodes: [], answers: [{ question: '', answer }], by: 'user', at: 'now' }).seqs[0]

test('a does_not_fit request under a folder the user wrote is the run\'s rewrite of its tasks: written as the second writer, listed for veto, the spec untouched', async (t) => {
  const w = world(t)
  const spec = readFileSync(specPath(w.rig.repo, E, ROOT_ID), 'utf8')
  const cited = designCitedBy(w.rig.repo, E, 'a')
  const out = await w.run()
  assert.equal(out.outcome, 'prepared')
  assert.deepEqual(live(w.rig), ['a-core', 'a-wire'])
  assert.deepEqual(ofKind(w.rig, 'parked'), [])
  assert.equal(readFileSync(specPath(w.rig.repo, E, ROOT_ID), 'utf8'), spec)
  const [r] = ofKind(w.rig, 'recomposed')
  assert.deepEqual(r.change, { added: ['a-core', 'a-wire'], replaced: [], dropped: ['a'] })
  assert.deepEqual([r.cause.kind, r.cause.names, r.check, r.proof], ['does_not_fit', ['task:a'], 'the fit of a', 'node --test test/a.test.mjs'])
  assert.deepEqual(ofKind(w.rig, 'planned').filter((e) => e.by === 'recomposition').map((e) => e.node), ['a-core', 'a-wire'])
  assert.deepEqual(goalLines({ goal: goalOf(parseSpec(spec)), nodes: tree(w.rig).nodes, status: tree(w.rig).status }).map((l) => l.state), ['not yet'])
  assert.deepEqual(designCitedBy(w.rig.repo, E, 'a-wire'), cited, 'a task the run added reads the Design the entry of its asker cites')
  assert.ok(leafBrief(w.rig.repo, E, 'a-wire', { role: 'implementer', worktree: w.rig.repo }).text.includes('One function in src/a.mjs.'))
  const items = itemsOf(tree(w.rig), [], []).filter((i) => i.reason === 'recomposed')
  assert.deepEqual(items.map((i) => [i.of, i.id, i.choices]), [['veto', r.seq, ['let it stand', 'veto it']]])
  assert.match(items[0].text, /^Tasks rewritten in \. \(your spec\): 2 added, 0 replaced, 1 dropped, because the fit of a failed with no owner\./)
  const snap = snapshotOf(w.rig.repo, E)
  assert.equal(snap.folders.find((f) => f.id === ROOT_ID).recomposed, 1)
  assert.equal(snap.nodes.find((n) => n.id === 'a-wire').files.spec.recomposed, r.seq, 'a task the run added links the record that wrote it')
})

test('a later compile of the unchanged spec keeps the run\'s tasks, and a veto restores the user\'s list and parks the folder', async (t) => {
  const w = world(t)
  await w.run()
  const before = tree(w.rig).nodes.get('a-core').seq
  const compiled = compileEffort(w.rig.repo, E)
  assert.equal(compiled.ok, true, JSON.stringify(compiled.problems))
  assert.deepEqual([compiled.written, compiled.retired], [[], []])
  assert.deepEqual(live(w.rig), ['a-core', 'a-wire'])
  assert.equal(tree(w.rig).nodes.get('a-core').seq, before, 'no revision: what a mark owes stays owed')

  const [r] = ofKind(w.rig, 'recomposed')
  const closed = closeItem(w.rig.repo, E, { item: r.seq, answered: answered(w.rig, 'veto it') })
  assert.equal(closed.ok, true, JSON.stringify(closed))
  assert.deepEqual(live(w.rig), ['a'])
  assert.deepEqual(ofKind(w.rig, 'parked').map((p) => [p.node, p.return]), [[ROOT_ID, 'needs_respec']])
  assert.deepEqual(itemsOf(tree(w.rig), [], []).filter((i) => i.reason === 'recomposed'), [])
  assert.deepEqual(compileEffort(w.rig.repo, E).written, [], 'the user\'s list compiles as it stands')
})

test('an asking task the rewrite leaves as it was is released to be measured again, voiding only its step', async (t) => {
  const w = world(t, { kind: 'finding', entries: [{ ...SPLIT[2], after: [] }] })
  assert.equal((await w.run()).outcome, 'prepared')
  assert.deepEqual(ofKind(w.rig, 'replanned').filter((e) => e.node === 'a').map((e) => [e.reason, e.voids]), [['rewrite_answered', ['step']]])
  assert.deepEqual(live(w.rig), ['a', 'a-wire'])
})

test('on a root with no sentence that states a form the request parks the task needs_respec, and no planner is asked', async (t) => {
  const w = world(t, { forms: false })
  const out = await w.run()
  assert.equal(out.outcome, 'stopped')
  assert.equal(w.rig.calls.length, 0)
  assert.deepEqual(ofKind(w.rig, 'parked').map((p) => [p.node, p.return]), [['a', 'needs_respec']])
  assert.deepEqual(ofKind(w.rig, 'recomposed'), [])
})

test('a rewrite that narrows a criterion, or one the checks refuse, writes nothing and parks the task with what stopped it', async (t) => {
  const narrow = world(t, { entries: [{ op: 'replace', name: 'a', acceptance: [{ text: 'a returns a number', check: 'node --test test/a.test.mjs' }] }] })
  await narrow.run()
  assert.deepEqual(live(narrow.rig), ['a'])
  const [park] = ofKind(narrow.rig, 'parked')
  assert.deepEqual([park.node, park.return], ['a', 'needs_respec'])
  assert.match(park.question, /narrows these criteria.*a returns 1/)

  const orphan = world(t, { entries: [{ op: 'drop', name: 'a' }] })
  append(orphan.rig.repo, E, 'events', { kind: 'dispatched', node: 'a', execution: orphan.rig.stamp, role: 'implementer', round: 1 })
  await orphan.run()
  assert.deepEqual(live(orphan.rig), ['a'])
  assert.match(ofKind(orphan.rig, 'parked')[0].question, /a has work and no task takes it over/)
  assert.deepEqual(readLog(orphan.rig.repo, E, 'events').entries.filter((e) => e.kind === 'recomposed'), [])
})

/** A line ended once: its section park listed, priced, and its planner's draft of the section. */
async function drafted(t) {
  const w = world(t, { kind: 'finding', entries: [{ ...SPLIT[2], after: [] }] })
  assert.equal((await w.run()).outcome, 'prepared')
  assert.equal((await w.run()).outcome, 'stopped')
  return { ...w, park: ofKind(w.rig, 'parked')[0], draft: ofKind(w.rig, 'drafted')[0] }
}

test('a request back at an equal key after its rewrite climbs: its section reopened, priced, drafted, then the criterion reported not met', async (t) => {
  const w = await drafted(t)
  const { park, draft } = w
  assert.deepEqual([park.node, park.return, park.section, park.end], ['a', 'needs_respec', 'Design', 'asked_equal'])
  assert.match(park.question, /^Reopen "Design" of \.: .*Price: a draft by the planner, about \$0\.\d\d, then a round on new text, and the 2 tasks it rests on run again \(a, a-wire\), \$0\.\d\d so far\. Should be green after: node --test test\/a\.test\.mjs$/)
  assert.deepEqual(w.rig.calls.map((c) => c.thread.key.split(':')[0]), ['recompose', 'draft'], 'one draft, bought after the park listed its price')
  for (const c of w.rig.calls) assert.equal(posix(c.cwd), pinned(w.rig), c.thread.key + ' read the code the folder is cut from')
  assert.ok(draft.seq > park.seq)
  assert.deepEqual([draft.node, draft.park, draft.section, draft.before, draft.after], [ROOT_ID, park.seq, 'Design', 'One function in src/a.mjs.', DRAFT])
  const items = itemsOf(tree(w.rig), [], [])
  assert.deepEqual(items.filter((i) => i.node === 'a' || i.reason === 'section').map((i) => [i.id, i.of, i.reason, i.choices]),
    [[draft.seq, 'question', 'section', ['approve the draft', 'reject the draft']]], 'the draft stands in for its park')
  assert.ok(items.find((i) => i.reason === 'section').text.endsWith('Before:\nOne function in src/a.mjs.\n\nAfter:\n' + DRAFT +
    '\n\nApprove writes the draft into the spec of . as your word; reject leaves the task parked on this question.'))
  assert.equal((await w.run()).outcome, 'stopped')
  const [failed] = ofKind(w.rig, 'escalated')
  assert.deepEqual([failed.node, failed.reason], ['a', 'unmet'])
  const item = itemsOf(tree(w.rig), [], []).find((i) => i.reason === 'unmet')
  assert.match(item.text, /^Not met: a returns 1\. Evidence: a is two concerns: split it\.\nTried:\n- the run's rewrite of the tasks of \., the check of verify task a, \$0\.\d\d\n- reopening "Design" of \., the rewrite left the task as it was asked, \$0\.00\nStands: nothing landed and verified$/)
})

test("approving a drafted section writes it into the user's spec as their word, and nothing else; rejecting writes nothing and leaves the park", async (t) => {
  const yes = await drafted(t)
  const path = specPath(yes.rig.repo, E, ROOT_ID)
  const was = readFileSync(path, 'utf8')
  const answer = answered(yes.rig, 'approve the draft')
  const closed = closeItem(yes.rig.repo, E, { item: yes.draft.seq, answered: answer })
  assert.equal(closed.ok, true, JSON.stringify(closed))
  const now = readFileSync(path, 'utf8')
  assert.equal(designSection(now, 'Design'), DRAFT)
  assert.equal(now.replace(DRAFT, 'One function in src/a.mjs.'), was, 'only the reopened section moved')
  assert.deepEqual(ofKind(yes.rig, 'item_closed').map((c) => [c.item, c.why, c.record]), [[yes.draft.seq, 'approve the draft', answer]])
  assert.deepEqual(itemsOf(tree(yes.rig), [], []).filter((i) => i.node === 'a').map((i) => [i.id, i.reason]), [[yes.park.seq, 'needs_respec']])

  const no = await drafted(t)
  const before = readFileSync(specPath(no.rig.repo, E, ROOT_ID), 'utf8')
  assert.equal(closeItem(no.rig.repo, E, { item: no.draft.seq, answered: answered(no.rig, 'reject the draft') }).ok, true)
  assert.equal(readFileSync(specPath(no.rig.repo, E, ROOT_ID), 'utf8'), before)
  assert.deepEqual(itemsOf(tree(no.rig), [], []).filter((i) => i.node === 'a').map((i) => [i.id, i.reason, i.choices]),
    [[no.park.seq, 'needs_respec', ['answer it: the answer is a re-spec of what it names']]])
})

test('a draft is not written over a spec that changed since the planner read it', async (t) => {
  const w = await drafted(t)
  const path = specPath(w.rig.repo, E, ROOT_ID)
  const moved = readFileSync(path, 'utf8').replace('Write a', 'Write a, now')
  writeFileSync(path, moved)
  const out = closeItem(w.rig.repo, E, { item: w.draft.seq, answered: answered(w.rig, 'approve the draft') })
  assert.deepEqual([out.ok, out.error.kind], [false, 'spec_moved'])
  assert.equal(readFileSync(path, 'utf8'), moved)
})

test('a goal line drawn on a folder the user wrote is the run\'s rewrite of its tasks, keyed by its sentence, and releases no folder', async (t) => {
  const rig = executionRig(t, { spec: rootSpec() })
  const root = readTree(rig.repo, E).nodes.get(ROOT_ID)
  const request = requestOf(ROOT_ID, { kind: 'goal', asker: 'folder', names: [{ what: 'goal', ref: 'G1' }, { what: 'file', ref: 'src/a.mjs' }], at: 'goal:G1@h1', checks: [CRITERION.check], text: 'Root criterion G1 is red' })
  const added = { op: 'add', name: 'a-fix', title: 'Make a return 1', goal: ['G1'], acceptance: [CRITERION], expects: ['src/a.mjs'], rigor: 'tdd' }
  rig.script({ ['planner|.|recompose:.:.:goal:' + (root.seq || 0) + ':goal:G1@h1']: [{ output: { status: 'recomposed', entries: [added], proof: CRITERION.check, text: 'a fix' } }] })
  assert.equal((await planFolder(rig.ctx, rig.xc, { folder: ROOT_ID, request })).outcome, 'prepared')
  const [r] = ofKind(rig, 'recomposed')
  assert.deepEqual([r.check, r.cause.names, r.change.added], ['root criterion G1', ['file:src/a.mjs', 'folder:.', 'goal:G1'], ['a-fix']])
  assert.deepEqual(ofKind(rig, 'replanned').filter((e) => e.node === ROOT_ID), [])
  assert.match(itemsOf(tree(rig), [], []).find((i) => i.reason === 'recomposed').text, /because root criterion G1 failed with no owner/)
})
