// lib/brief.mjs — a leaf round's thread brief, computed by script from the tree, the effort's
// recorded evidence and its gotchas, and the repository's guidance every prompt carries.
//
// Design: docs/DESIGN.md#p2--code-does-what-is-deterministic-models-only-judge.
//
// Why a script writes it. Everything in a brief is already on disk — the node, the decisions it
// realises, the traps recorded under the files it expects to change. Having a model gather that is
// paying for turns to copy text, and copying is where a path gets paraphrased or a criterion dropped.
//
// Why it says what leaf-close will measure. An executor that knows the yardstick up front writes
// the series the yardstick expects — a red leaf's tests failing for want of the implementation, a
// tests-only leaf's declared mutations — instead of learning it from a fix round.
//
// Why evidence is excerpted to claims. An item's anchors are the analyst's input and its claim is
// the conclusion. The executor gets the standing claims whose ground meets what it touches, never
// the survey behind them, because what an agent is handed is context it pays for on every turn.

import { existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { bounded, fenced } from './briefs/size.mjs'
import { itemsFor } from './evidence.mjs'
import { COMMAND_NAMES, gotchasFor } from './gotchas.mjs'
import { fnv1a } from './plan-digest.mjs'
import { cycleTests } from './integration.mjs'
import { writesOf } from './permissions.mjs'
import { AGENTICS_DIR, STATE_DIR, mainCheckout, posix, readConfig, readText } from './store.mjs'
import { consumedParts, designCitedBy } from './spec.mjs'
import { offload } from './offload.mjs'
import { PART_BYTES } from './roles.mjs'
import { definedFor, executorRole, isHuman, ownReview, readTree } from './tree.mjs'

const bullets = (items) => (items.length ? items.map((i) => '- ' + i).join('\n') : '(none)')

/**
 * Pure. What leaf-close will measure for a leaf, one sentence per check, by rigor and role, and for
 * an audit by who answers the round.
 * @param {{rigor: string, role: string, provides: object[]}} leaf
 * @param {string} [executor] the round's agent role
 * @returns {string[]}
 */
export function measuresFor(leaf, executor = executorRole(leaf)) {
  const writes = writesOf(executor, leaf)
  const series = 'a commit series on your branch — no amends, no rebases; nothing under .agentics/' +
    (writes === 'tests' ? ', and test files only' : writes === 'no-tests' ? ', and no test file' : '') +
    '; a change your role may not make is a blocking finding'
  const compiles = 'build and typecheck do not fail, and lint reports nothing it does not report at the base'
  const health = compiles + ', and the test files your branch changed pass'
  const named = 'the named check of every acceptance criterion that has one'
  const role = leaf.role || 'none'
  let out
  if (leaf.rigor === 'verify') {
    out = ['nothing is written: ' + named + ' is run and its result recorded; a failure is a finding for the parent, not a fix round']
  } else if (role === 'red') {
    out = [series, compiles,
      'your new tests fail now and fail at the base — for want of the implementation, not for a broken test']
  } else if (role === 'green' && executor === 'test-author') {
    out = [series, compiles, 'the cycle\'s tests and your new ones pass now',
      'each new test file fails at the round\'s base, the red\'s head where the implementation is its stubs, or is named in the expect_failing of a break listed to you that you redeclare and that bites: add the tests that close what the findings and requests sent to you name. You never read the implementation, so you declare no break of your own', named]
  } else if (role === 'green') {
    out = [series, compiles, 'the red leaf\'s tests pass now, and they are untouched', named]
  } else if (role === 'audit' && executor === 'test-author') {
    out = [series, 'the cycle\'s tests pass now',
      'every mutation the audit applied in an earlier round is applied again, beside any you declare, and each must make the tests its expect_failing names fail: add to the cycle\'s test files the tests that catch the surviving mutations sent to you, and name them by redeclaring that mutation with them in expect_failing']
  } else if (role === 'audit') {
    out = ['no new tests are expected',
      'every mutation you declare is applied by script and the tests you name in expect_failing must fail under it (at least one declaration is required); one they let through is held, and a test-author closes it']
  } else if (leaf.rigor === 'tests-only') {
    out = [series, health, 'each new test passes now',
      'every mutation you declare makes the tests you name in expect_failing fail (at least one declaration is required)', named]
  } else if (leaf.rigor === 'tdd') {
    out = [series, health, 'at least one new test; each new test fails at the base and passes now',
      'declared mutations, when you declare any', named]
  } else {
    out = [series, health, named + ', when it needs one to show it works']
  }
  if (leaf.rigor !== 'verify') {
    out.push('no other test: the fast suite runs when your branch merges and the full one before its folder merges up, so run exactly these, nothing wider')
    out.push(ownReview(leaf) ? 'then a review loop of its own' : 'then review at integration, with its siblings')
  }
  return out
}

/**
 * The standing evidence a leaf's brief carries (`evidenceFor` over its ground and expected files).
 * Deriving it checks every anchor with git, so a program awaits it on the offload worker (`offload`)
 * and hands it to `leafBrief` as `evidence`.
 */
export function briefEvidence(repo, effort, nodeId) {
  const node = readTree(repo, effort).nodes.get(nodeId)
  return node ? evidenceFor(repo, [...node.ground, ...node.expects]) : []
}

/** The standing evidence items whose ground meets `paths`: claims and their anchors, never the survey behind them. */
function evidenceFor(repo, paths) {
  return itemsFor(repo, { ground: paths, states: ['standing'] }).map((it) => ({
    topic: it.topic, kind: it.kind, claim: it.claim,
    anchors: [
      ...it.spans.map((s) => s.path + ':' + s.start + '-' + s.end),
      ...it.queries.map((q) => 'search ' + q.pattern),
      ...it.sources.map((s) => s.url + (s.version ? ' ' + s.version : '')),
    ],
  }))
}

/**
 * Pure. A repo-relative path in its one spelling (`./a//b/../c/` → `a/c`, the root ''), or null when
 * it leaves the repository: absolute, or climbing above the root with `..`. A `dirs` entry or a
 * `guidance` file comes from a session or a config, and what lies outside the root never reaches a
 * prompt.
 */
function withinRoot(path) {
  const p = posix(String(path))
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return null
  const out = []
  for (const segment of p.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment !== '..') out.push(segment)
    else if (out.length) out.pop()
    else return null
  }
  return out.join('/')
}

/** The guidance files of `guidanceOf`, each `### <posix path>` and its text fenced, one part a file, in their order. */
function guidanceBlocks(root, { dirs = ['.'], config = {} } = {}) {
  const found = []
  for (const dir of dirs) {
    const at = withinRoot(dir)
    if (at === null) continue
    const segments = at === '' ? [] : at.split('/')
    for (let depth = 0; depth <= segments.length; depth++) found.push([...segments.slice(0, depth), 'CLAUDE.md'].join('/'))
  }
  const listed = Array.isArray(config.guidance) ? config.guidance.map(withinRoot).filter((p) => p !== null && p !== '') : []
  const shown = [...new Set([...found.filter((p) => existsSync(join(root, p))), ...listed])]
  const body = (p) => {
    const text = readText(join(root, p))
    if (text !== null) return text.trim()
    return existsSync(join(root, p)) ? '(unreadable)' : '(not found)'
  }
  return shown.map((p) => '### ' + p + '\n\n' + fenced(body(p)))
}

/**
 * The repository's guidance for a dispatch (docs/DESIGN.md#briefs-and-returns): for each
 * repo-relative directory in `dirs`, every `CLAUDE.md` from `root` down to it, root first; then each
 * file `config.guidance` lists, in its order. Each file once, under `### <posix path>`, fenced; a listed file
 * that is missing reads `(not found)`, one that cannot be read `(unreadable)`; a directory or a file
 * outside `root` is dropped. '' when there is nothing.
 */
export function guidanceOf(root, opts = {}) {
  const blocks = guidanceBlocks(root, opts)
  return blocks.length ? ['## Repository guidance', ...blocks].join('\n\n') : ''
}

/** What the evidence and the gotchas code gathers for a leaf may each hold of its brief. */
const CODE_PART_BYTES = Math.floor(PART_BYTES / 4)

/** A Design part's own heading line, which the brief's `### ` heading replaces. */
const HEADING = /^#{3,4}[^\n]*\n*/

/** A path into the agentics store as a text names it. */
const STORE_PATH = /\.agentics\/[A-Za-z0-9._/-]+/g

/**
 * The effort's store files a leaf reads or its intent or context cites, each `### <path>` and its
 * text from the main checkout, in the order named: the store is gitignored, so no worktree holds
 * them, and a producer is confined to its worktree. A path that is no file there, or one under the
 * store's records (`.state/`), is not handed.
 */
function storeFiles(repo, effort, node) {
  const store = AGENTICS_DIR + '/' + effort + '/'
  const named = [...node.reads.map(posix), ...[node.intent, node.context].flatMap((t) => String(t || '').match(STORE_PATH) || [])]
    .map((p) => p.replace(/[.,;:]+$/, ''))
    .filter((p) => p.startsWith(store) && !p.split('/').includes(STATE_DIR) && !p.split('/').includes('..'))
  const root = mainCheckout(repo)
  return [...new Set(named)].flatMap((p) => {
    try {
      const text = statSync(join(root, p)).isFile() ? readText(join(root, p)) : null
      return text === null ? [] : ['### ' + p + '\n\n' + text.trim()]
    } catch {
      return []
    }
  })
}

/** Pure. The directory a path entry names: a directory entry itself, a file's folder, the root as ''. */
const entryDir = (entry) => {
  const p = posix(entry)
  if (p.endsWith('/')) return p.replace(/\/+$/, '')
  const i = p.lastIndexOf('/')
  return i < 0 ? '' : p.slice(0, i)
}

/**
 * `leafBrief`, with `evidence: true` its evidence derived on the offload worker: the anchor checks run
 * git per item, and the run's main thread keeps turning. A worker that cannot answer rejects; nothing
 * derives it here. Only a judge's brief asks for it, the auditor's and the reviewer's copy: a producer's
 * carries no Evidence part.
 */
export async function leafBriefOffloaded(repo, effort, nodeId, options = {}) {
  if (options.evidence !== true) return leafBrief(repo, effort, nodeId, { ...options, evidence: undefined })
  const evidence = await offload('brief.mjs', 'briefEvidence', [repo, effort, nodeId], { label: 'the evidence of ' + nodeId })
  return leafBrief(repo, effort, nodeId, { ...options, evidence })
}

/**
 * How a shell-holding producer runs a project command. The host grants each command as a prefix of
 * one plain line, so anything joined to it, or another invocation of the same tool, is denied, and
 * a project command no grant names stops the leaf as `command_not_in_runs`.
 */
const RUN_ALONE = 'Run each command here, and each criterion\'s check, as its own Bash call exactly as written ' +
  '(test_one with a test file in place of `{file}`), with nothing joined to it: no pipe, redirect, `;` or `&&`, and no ' +
  'other way of running the same tool, such as the linter or the compiler run by hand on a path. Its whole output is in ' +
  'the tool\'s result: never trim it with `tail` or `head`. A project command the work needs that neither lists is a ' +
  '`blocked` return naming it.'

/**
 * A leaf round's thread brief (docs/DESIGN.md#briefs-and-returns): the leaf, the part of its spec's
 * Design its entry cites (`designCitedBy`), the declared part defining each contract it consumes
 * (`consumedParts`) and the effort's store files it reads or cites
 * (`storeFiles`), each a section only when there is any, what will measure it, where it
 * works and the repository's guidance, each a `## ` section. It names no round, no
 * findings and no report, which reach the thread as messages, so the same records give the same
 * text in every round and `parts` says which section moved when they do not.
 *
 * @param {string} repo
 * @param {string} effort
 * @param {string} nodeId
 * @param {{role?: string, worktree: string, commands?: object, evidence?: object[]}} opts `role` defaults to the leaf's
 *   executor role; `commands` is the effort's established `{setup, build, typecheck, lint, suite, suite_fast,
 *   test_one}` and their scopes (`commandsOf`), each a string or absent; `evidence`, `briefEvidence` already derived, or `true` to derive it here, for a judge's brief: absent, the
 *   brief has no Evidence part, as a producer's has none
 * @returns {{text: string, digest: string, parts: Object<string, string>}} `parts` maps each heading
 *   to the fnv1a of its section, heading line included
 * @throws when the node is not in the live tree — the caller has named something that is not there
 */
export function leafBrief(repo, effort, nodeId, { role, worktree, commands = {}, evidence: given } = {}) {
  const tree = readTree(repo, effort)
  const node = tree.nodes.get(nodeId)
  if (!node) throw new Error('no live node ' + JSON.stringify(nodeId) + ' in effort ' + effort)
  const who = role || executorRole(node) || 'none'
  const tests = (node.role === 'green' || node.role === 'audit') && who === 'test-author'
    ? cycleTests(repo, effort, tree.nodes, nodeId)
    : null
  const defined = definedFor(tree.nodes, nodeId)
  const evidence = Array.isArray(given) ? given : given === true ? evidenceFor(repo, [...node.ground, ...node.expects]) : null
  const gotchas = gotchasFor(repo, effort, { role: who, paths: node.expects })
  const dirs = [...new Set([...(tests || []), ...node.expects].map(entryDir))]
  const guidance = guidanceBlocks(repo, { dirs: dirs.length ? dirs : ['.'], config: readConfig(repo) })
  const established = [
    ...COMMAND_NAMES.filter((n) => typeof commands[n] === 'string' && commands[n].trim() !== '').map((n) => n + ': `' + commands[n].trim() + '`'),
    ...Object.entries(commands.test_one_by_path || {}).map(([scope, v]) => 'test_one for files under ' + scope + '/: `' + String(v).trim() + '`'),
    ...Object.entries(commands.setup_by_path || {}).map(([scope, v]) => 'setup of ' + scope + '/: `' + String(v).trim() + '`'),
  ]
  const prepared = (typeof commands.setup === 'string' && commands.setup.trim() !== '') || Object.keys(commands.setup_by_path || {}).length > 0
  const stored = storeFiles(repo, effort, node)
  const cited = designCitedBy(repo, effort, nodeId)
  const consumed = consumedParts(repo, effort, tree.nodes, node)

  const sections = [
    ['Task', [
      node.id + ' — ' + node.title, '',
      '- rigor: ' + (node.rigor + (node.role && node.role !== 'none' ? '/' + node.role : '') || '(none)'),
      '- your role: ' + who, '',
      'Intent:', '', node.intent.trim() || '(none)', '',
      'Context:', '', node.context.trim() || '(none)',
    ].join('\n')],
    ['Acceptance criteria', bullets(node.acceptance.map((a) =>
      a.text + (isHuman(a) ? ' — routed to the user' : ' — check: `' + a.check + '`') +
      (a.decisions.length ? ' [' + a.decisions.join(', ') + ']' : '')))],
    ['Decisions realised', bullets(node.decisions.map((id) => {
      const d = defined.get(id) || {}
      return id + (d.defined_at ? ' (defined at ' + d.defined_at + ')' : '') + ': ' + (d.text || '(not defined by this node or an ancestor)')
    }))],
    ['Expected files and reads', [
      ...(tests
        ? ['You change the cycle\'s tests, and add any test file the work needs; never a source file:', bullets(tests), '']
        : []),
      'Expected to change (the plan\'s prediction, not a limit: change what the work needs):', bullets(node.expects), '',
      'You read:', bullets(node.reads),
    ].join('\n')],
    ...(cited && cited.parts.length
      ? [['Spec Design', ['Your Task cites the Design of its spec, ' + cited.file + ', which is in the effort\'s store and not in your ' +
        'worktree. What it cites, as this brief was written, is here: read it here, never at its path.',
      ...cited.parts.map((p) => (p.heading ? '### Design › ' + p.heading + '\n\n' + p.text.replace(HEADING, '') : '### Design, whole\n\n' + p.text)),
    ].join('\n\n')]]
      : []),
    ...(consumed.length
      ? [['Consumes', ['Each contract your Task builds against whose provider declares the part of its spec\'s Design that ' +
        'defines it, that part as compile last kept it. That spec is in the effort\'s store, not in your worktree: read the part here.',
      ...consumed.map((c) => '### ' + c.name + ' (' + c.paths.join(', ') + ') — ' + c.file + ', Design › ' + c.part + '\n\n' +
        (c.text === null ? '(the text compile kept holds no such part)' : c.text.replace(HEADING, ''))),
    ].join('\n\n')]]
      : []),
    ...(stored.length
      ? [['Effort files', ['These files are in the effort\'s store, which your worktree does not hold. Their text as this brief was ' +
        'written is here: read them here, never at their path.', ...stored].join('\n\n')]]
      : []),
    ...(evidence ? [['Evidence', evidence.length
      ? bounded(evidence.map((e) => '- [' + e.topic + ', ' + e.kind + '] ' + e.claim.trim() +
        (e.anchors.length ? '\n  anchors: ' + e.anchors.join('; ') : '')), CODE_PART_BYTES,
      (left) => '(left out to fit this brief: ' + left.length + ' more evidence items)')
      : '(none)']] : []),
    ['Gotchas', gotchas.length
      ? bounded(gotchas.map((g) => '### ' + g.id + '\n\n' + g.body), CODE_PART_BYTES,
        (left) => '(left out to fit this brief: the gotchas ' + gotchas.slice(-left.length).map((g) => g.id).join(', ') + ')', '\n\n')
      : '(none)'],
    ['Measures', bullets(measuresFor(node, who))],
    ['Commands', [
      established.length ? bullets(established) : '(none established yet)',
      ...(prepared ? ['', 'Setup has run in your worktree, and runs again before every measurement of it: what it installs and ' +
        'builds is there. Run it again yourself only after you change what it reads, such as a dependency.'] : []),
      ...(who === 'implementer' && node.runs ? ['', 'The work runs, and you may run:', bullets(node.runs.map((c) => '`' + c + '`'))] : []),
      ...(who === 'implementer' ? ['', RUN_ALONE] : []),
    ].join('\n')],
    ['Worktree', resolve(worktree)],
    ['Repository guidance', guidance.length ? guidance.join('\n\n') : '(none)'],
  ].map(([heading, body]) => [heading, '## ' + heading + '\n\n' + body])

  const text = sections.map(([, s]) => s).join('\n\n') + '\n'
  return { text, digest: fnv1a(text), parts: Object.fromEntries(sections.map(([h, s]) => [h, fnv1a(s)])) }
}

/** The parts of a leaf brief the run fills, not the leaf's entry: a change in them alone asks no new work. */
const RUN_PARTS = new Set(['Evidence', 'Gotchas', 'Commands', 'Worktree', 'Repository guidance'])

/** Pure. The headings of the work a brief asks (every part but the run's) whose digest differs between two `brief_parts` maps. */
export const workMoved = (before, now) => [...new Set([...Object.keys(before || {}), ...Object.keys(now || {})])]
  .filter((h) => !RUN_PARTS.has(h) && (before || {})[h] !== (now || {})[h])

/** Pure. One digest of the work a brief asks, its run parts left out. */
export const workDigest = (parts) => fnv1a(Object.keys(parts || {}).filter((h) => !RUN_PARTS.has(h)).sort().map((h) => h + '=' + parts[h]).join('\n'))
