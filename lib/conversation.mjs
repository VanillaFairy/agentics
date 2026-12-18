// lib/conversation.mjs — messages between agent sessions, carried by code: where each goes, the
// prompt that delivers it, and which are still waiting.
//
// Design: docs/DESIGN.md#conversations.

export const ROUTES = [
  { msg: 'findings', from: 'reviewer', remedy: 'code', to: 'producer', answers: ['fix'] },
  { msg: 'findings', from: 'reviewer', remedy: 'tests', to: 'cycle_test', answers: ['tests_added', 'declined'] },
  { msg: 'surviving_mutations', from: 'code', to: 'cycle_test', answers: ['tests_added', 'declined'] },
  { msg: 'needs_tests', from: 'implementer', to: 'cycle_test', answers: ['tests_added', 'declined'] },
  { msg: 'consolidate', from: 'code', to: 'cycle_test', answers: ['tests_consolidated', 'done'] },
  { msg: 'tests_ready', from: 'code', to: 'green_implementer', answers: ['round'] },
  { msg: 'declined', from: 'test-author', to: 'requester', answers: ['round', 'blocked'] },
  { msg: 'request', from: 'implementer', to: 'folder_author', answers: ['spec_edit', 'recomposed', 'needs_decision'] },
  { msg: 'request', from: 'test-author', to: 'folder_author', answers: ['spec_edit', 'recomposed', 'needs_decision'] },
  { msg: 'ground', from: 'code', to: 'producer', answers: ['round', 'request'] },
  { msg: 'brief_changed', from: 'code', to: 'thread', answers: ['round'] },
  { msg: 'findings', from: 'probe', to: 'planner', answers: ['dispositions'] },
  { msg: 'problems', from: 'code', to: 'planner', answers: ['spec'] },
  { msg: 'chosen', from: 'code', to: 'planner', answers: ['spec'] },
  { msg: 'answered', from: 'code', to: 'planner', answers: ['answer_read'] },
  { msg: 'reaches_past', from: 'code', to: 'planner', answers: ['recomposed', 'spec'] },
  { msg: 'reopen_section', from: 'code', to: 'planner', answers: ['spec'] },
  { msg: 'restate', from: 'code', to: 'thread', answers: ['review'] },
  { msg: 'refusals', from: 'code', to: 'thread', answers: ['items', 'dispositions', 'rulings'] },
  { msg: 'cut_off', from: 'code', to: 'thread', answers: ['round'] },
  { msg: 'left_out', from: 'code', to: 'thread', answers: ['round'] },
  { msg: 'failures', from: 'code', to: 'producer', answers: ['fix'] },
  { msg: 'rebase', from: 'code', to: 'producer', answers: ['fix'] },
  { msg: 'retried', from: 'code', to: 'thread', answers: ['round'] },
  { msg: 'notes', from: 'code', to: 'thread', answers: ['round'] },
  { msg: 'predecessor_moved', from: 'code', to: 'thread', answers: ['round'] },
  { msg: 'recut', from: 'code', to: 'thread', answers: ['round'] },
  { msg: 'premise_check', from: 'code', to: 'producer', answers: ['round', 'request'] },
]

/** Pure. A sender whose one message goes two ways names the `remedy`; no remedy means `code`. */
export function routeOf({ msg, from, remedy = '' }) {
  const rows = ROUTES.filter((r) => r.msg === msg && r.from === from)
  const row = rows.length > 1 ? rows.find((r) => r.remedy === (remedy === 'tests' ? 'tests' : 'code')) : rows[0]
  return row ? { to: row.to } : { error: { kind: 'no_route', message: 'no route for ' + msg + ' from ' + from } }
}

const list = (v) => (Array.isArray(v) ? v : [])

/** What refused a `refusals` message's entries, by its `of`. */
const REFUSED_BY = {
  items: 'The evidence store refused these items.',
  dispositions: 'The ledger refused these dispositions.',
  rulings: 'The settle refused these rulings.',
}

const TEMPLATES = {
  findings: (p) => 'These findings were made about your work. Answer each in this round.\n\n' +
    list(p.findings).map((f) => '- [' + f.id + '] (' + f.severity + ') ' + f.claim +
      (f.incorporated_before ? '\n  incorporated before, still found: your edit did not answer it' : '') + (f.evidence ? '\n  evidence: ' + f.evidence : '') +
      (f.failure_scenario ? '\n  goes wrong when: ' + f.failure_scenario : '')).join('\n'),
  surviving_mutations: (p) => 'These mutations survived the cycle\'s tests. Tighten a test that exists so each one fails, adding a test only where none can be made to catch it, or redeclare one ' +
    'a test already in the suite catches, naming that test; never weaken or remove a test the cycle approved. Or answer ' +
    'declined, with why.\n\n' +
    list(p.mutations).map((m) => '- ' + m.file + ': ' + JSON.stringify(m.find) + ' → ' + JSON.stringify(m.replace) +
      ' survived; it should fail ' + list(m.expect_failing ?? m.tests).join(', ')).join('\n'),
  needs_tests: (p) => 'The implementation\'s author reports that the cycle\'s tests leave this unpinned:\n\n' + String(p.text) +
    '\n\nAdd tests for what the criteria require, or answer declined, with why. You may not read the implementation\'s code.',
  consolidate: (p) => 'The cycle\'s tests pass and its review is done. This round is your consolidate mode: make them lean ' +
    'and declare the mutations they must still catch. With nothing to consolidate, return done and write nothing.' +
    (list(p.retire).length ? '\n\nJudges named these tests to retire or merge:\n\n' +
      list(p.retire).map((r) => '- ' + r.claim + (r.evidence ? '\n  evidence: ' + r.evidence : '')).join('\n') : '') +
    (list(p.held).length ? '\n\nThe audit\'s breaks, each of which must still fail the tests it names; redeclare one whose test you ' +
      'rename or merge, naming the test that now catches it:\n\n' +
      list(p.held).map((m) => '- ' + m.file + ': ' + JSON.stringify(m.find) + ' → ' + JSON.stringify(m.replace) +
        ', caught by ' + list(m.expect_failing).join(', ')).join('\n') : ''),
  reaches_past: (p) => 'Your rewrite changed tasks the request does not name: ' + list(p.past).join(', ') + '. Rewrite only the ' +
    'asking task, the tasks whose files the request names, and tasks you add for a cause; return the whole rewrite again.',
  reopen_section: (p) => 'Your answer did not settle the request (' + String(p.end) + '). Reopen the Design part "' + String(p.section) +
    '" of your spec: rewrite it, and the entries resting on it, so that these checks turn green: ' + list(p.checks).join('; ') +
    '. The request was:\n\n' + String(p.text) + '\n\nEdit the spec, then return `written`.',
  restate: (p) => 'Restate these findings and return the whole review again: ' + list(p.findings).map((f) => f.id + ' (' +
    list(f.missing).map((m) => (m === 'units' ? 'name its units from the list you were handed' : 'state a check that fails now and passes once fixed: a command, or a mutation its tests must catch; else say why in `cannot`')).join('; ') + ')').join(', ') + '.',
  tests_ready: (p) => 'The cycle\'s tests now include: ' + list(p.files).join(', ') + '. Make them pass.',
  declined: (p) => 'Your request was declined: ' + String(p.why),
  request: (p) => 'A producer working on ' + String(p.node) + ' asks (' + String(p.kind) + '):\n\n' + String(p.text) +
    (list(p.names).length ? '\n\nIt names: ' + list(p.names).map((n) => n.what + ' `' + n.ref + '`').join(', ') : '') +
    (p.tried ? '\n\nIt tried: ' + String(p.tried) : '') + '\n\nAnswer by editing the spec; the edit is checked and reviewed before the producer resumes.',
  ground: (p) => 'The files you asked for are in your worktree:\n\n' + list(p.paths).map((f) => '- ' + f).join('\n') + '\n\nRead them and go on with your task.',
  predecessor_moved: (p) => 'The cycle leaf ' + String(p.node) + ' was reopened and approved again. Its new head, ' + String(p.head) +
    ', is merged into your branch; it changed: ' + (list(p.files).join(', ') || '(no file)') + '. Go on against it.',
  recut: (p) => 'Your branch was cut again at ' + String(p.to) + (p.why === 'conflict'
    ? ', the new head of the cycle task before yours, which conflicted with your work.'
    : ': your task\'s role changed, and its earlier work changed files the role may not write.') +
    ' That work is kept at ' + String(p.ref) + ' and is no longer on your branch; it changed: ' + (list(p.files).join(', ') || '(no file)') +
    '. Bring back what your role may write and the task still asks, as new commits of your own (`git diff HEAD ' + String(p.ref) +
    ' -- <path>` shows a file as it was there).',
  premise_check: (p) => 'Work landed since your task was planned, and a reader ' + (p.state === 'not_read' ? 'did not read ' +
    'the files your task names' : 'could not tell whether your plan still holds') + '. Before anything else, check: ' +
    (String(p.what || '').trim() || 'that what your plan relies on still holds') + '\n\nChanged since it was planned:\n\n' +
    list(p.files).map((f) => '- ' + f).join('\n') + '\n\nIf what your plan relies on no longer holds, return a `request` of kind `premise` ' +
    'naming it, and change nothing.',
  brief_changed: (p) => 'Your brief changed while you were away. What changed:\n\n' + String(p.changed) + '\n\nThe brief now:\n\n' + String(p.brief),
  chosen: (p) => 'These details are the run\'s to choose, and it chose your recommendation for each; they are listed for the ' +
    'user\'s veto. Realise each in your spec as chosen, never as a Decisions row, and go on:\n\n' +
    list(p.chosen).map((c) => '- ' + String(c.question) + ' → ' + String(c.choice) + ' (' + String(c.rests_on) + ')').join('\n'),
  answered: (p) => 'The user answered the question you asked:\n\n' + String(p.question) + '\n\nIn their words:\n\n' +
    list(p.answers).map((a) => '- ' + String(a.answer)).join('\n') + '\n\nThe spec was edited in their words. Before anything runs ' +
    'on it, return `planner_answer`: `settled` with your one-line reading of their words, `not_settled` with what is still ' +
    'open in `open`, or `different_point` when it settles another point; and in `questions` each question it opens, ' +
    'whole, or none when it opens nothing. Edit nothing in this turn.',
  problems: (p) => 'The spec check refused your spec:\n\n' + list(p.problems).map((x) => '- ' + x.file + ':' + x.line + ' ' + x.problem).join('\n'),
  // A message recorded before `of` existed renders too: it is rendered when it is delivered.
  refusals: (p) => (Object.hasOwn(REFUSED_BY, String(p.of)) ? REFUSED_BY[p.of] : 'Parts of your return were refused.') +
    ' Correct each and return them again.\n\n' +
    list(p.refusals).map((r) => '- ' + (r.claim || r.id || '') + ': ' + r.problem).join('\n'),
  failures: (p) => 'Your work failed ' + String(p.source) + '. Fix each failure in this round, as new commits.\n\n' +
    list(p.failures).map((f) => '- ' + f.check + ': ' + f.claim + (f.evidence ? '\n  evidence: ' + f.evidence : '')).join('\n'),
  rebase: (p) => 'Your branch could not merge into its folder: it conflicts with work merged there since it was cut. Your ' +
    'worktree now holds the merge of the folder\'s head in progress, conflicted in:\n\n' + list(p.paths).map((x) => '- ' + x).join('\n') +
    '\n\nResolve each conflict so both changes hold, git add the files and git commit to conclude the merge — a conflicted path ' +
    'your role may not otherwise change is yours only in that merge commit; then check your work against what merged and ' +
    'finish the round as usual.' + (p.why ? '\n\nThe judge\'s ruling: ' + String(p.why) : ''),
  retried: (p) => 'The user cleared the stop on your work' + (p.reason ? ' (' + String(p.reason) + ')' : '') + '. Carry on from where your series stands.' +
    (list(p.notes).length ? '\n\nWhat the user noted:\n\n' + list(p.notes).map((n) => '- ' + String(n)).join('\n') : ''),
  notes: (p) => 'The user left notes on this work before your session started. Take them into account:\n\n' +
    list(p.notes).map((n) => '- ' + String(n)).join('\n'),
  cut_off: () => 'Your last turn was cut off before it returned. Finish the task your brief set, and return your whole structured output, from the start: any part of it you returned before was not kept.',
  left_out: (p) => 'The oldest messages of your thread are left out of this brief, to fit what you may read: ' +
    list(p.messages).map((m) => 'message ' + m.seq + ' (' + String(m.msg) + (m.round ? ', round ' + m.round : '') + ')').join(', ') +
    '. Those that follow are the latest.',
}

/** Pure. Whether this version can render a message of kind `msg`. */
export const renders = (msg) => Object.hasOwn(TEMPLATES, msg)

/** Pure. Throws on a message with no template: that is a bug in the caller. */
export function renderMessage({ msg, payload = {} }) {
  if (!renders(msg)) throw new Error('no template for message ' + JSON.stringify(msg))
  return TEMPLATES[msg](payload)
}

/**
 * Pure. The messages recorded to `thread`, oldest first. A version that drops a message kind ships
 * the store migration that rewrites its messages out (`STORE_VERSION` in lib/store.mjs).
 */
export function threadMessages(entries, thread) {
  return entries.filter((e) => e.kind === 'message' && e.thread === thread).sort((a, b) => a.seq - b.seq)
}

const carriedSeqs = (entries) => new Set(entries.filter((e) => e.kind === 'dispatched').flatMap((e) => list(e.carries)))

/** Pure. Messages recorded to `thread` that no `dispatched` carried, oldest first. */
export function pendingMessages(entries, thread) {
  const carried = carriedSeqs(entries)
  return threadMessages(entries, thread).filter((e) => !carried.has(e.seq)).map((e) => ({ seq: e.seq, msg: e.msg, payload: e.payload }))
}

/** Pure. What delivering to `thread` does now. */
export function deliveryPlan(entries, thread) {
  const open = entries.filter((e) => e.kind === 'dispatched' && e.thread === thread && list(e.carries).length > 0)
    .filter((d) => !entries.some((r) => r.kind === 'returned' && r.dispatch === d.dispatch && r.seq > d.seq))
  if (open.length) return { action: 'resume_carrier', dispatch: open[open.length - 1].dispatch }
  const pending = pendingMessages(entries, thread)
  if (pending.length === 0) return { action: 'none' }
  return { action: 'deliver', carries: pending.map((m) => m.seq), prompt: pending.map((m) => renderMessage(m)).join('\n\n---\n\n') }
}
