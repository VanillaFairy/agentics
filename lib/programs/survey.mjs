// lib/programs/survey.mjs — the survey program: reads what the pool already holds over the caller's
// ground and re-judges what drifted, plans the question into topics, searches each topic and the
// history and docs channels with one lean scout each, deals the judges their excerpts,
// records their items and writes the one context file. It never concludes.
//
// Design: docs/DESIGN.md#survey.

import { splitToFit } from '../briefs/size.mjs'
import { JUDGE_KNOWN_BYTES, PLAN_KNOWN_BYTES, channelFind, judgeBrief, planBrief, rejudgeBrief, topicFind } from '../briefs/survey.mjs'
import { hitExcerpts, hitsText, rangeExcerpts } from '../citations.mjs'
import { isSurveyed, knownText, poolText, supersede } from '../evidence.mjs'
import { num } from '../numbers.mjs'
import { offload } from '../offload.mjs'
import { canonical, fnv1a } from '../plan-digest.mjs'
import { posix, rethrowHung, returnPath } from '../store.mjs'
import { briefFits, coverageOf, deliver, dispatch, step } from './common.mjs'
import { budgetOf, pinnedOf, searchComplete, searchCoverage } from './search/consume.mjs'
import { search } from './search/search.mjs'

export const ARGS = {
  question_file: { kind: 'file', required: true, as: 'question' },
  roots: { kind: 'list', default: ['.'] },
  notes: { kind: 'text' },
  notes_file: { kind: 'file', as: 'notes' },
  prior_file: { kind: 'file', as: 'prior' },
  read_file: { kind: 'file', as: 'read' },
  max_topics: { kind: 'int', default: 8 },
  pace: { kind: 'enum', values: ['frugal', 'balanced', 'fast'], default: 'balanced' },
  ground: { kind: 'list', default: [] },
  search_budget: { kind: 'usd' },
}

/** Pure. What a second survey may not run over while this one is live. */
export const scopeOf = (args) => ({ question: fnv1a(args.question), roots: args.roots, ground: args.ground })

const rejudgeBatch = num('rejudge_batch')
const NOTHING_ASKED = 'no question was asked, so nothing was searched'
const NO_TOPICS = 'planning produced no topics, so nothing was searched'

const text = (v) => (typeof v === 'string' ? v.trim() : '')
const listOf = (v) => (Array.isArray(v) ? v : [])
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const slug = (s) => text(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'topic'
/** Pure. A ground path as a topic's subtree: '' for the repository as a whole. */
const subtreeOf = (g) => {
  const p = posix(g).trim().replace(/^\.\//, '').replace(/\/+$/, '')
  return p === '.' ? '' : p
}
const handleOf = ({ id, topic, kind, state }) => ({ id, topic, kind, state })

/**
 * The topics the surveys of one run planned (`ctx.log` names the run), shared among them. A survey
 * plans while no other does, so its plan sees every topic planned before it and may take one rather
 * than search it again. A topic settles with the returns that recorded its items and its key, or null
 * when none did; a survey settles its own before it waits on any it took, so no two wait on each other.
 */
const boards = new WeakMap()
function boardOf(ctx) {
  if (!boards.has(ctx.log)) boards.set(ctx.log, { tail: Promise.resolve(), topics: new Map() })
  return boards.get(ctx.log)
}

/** Wait for the board's plan turn; returns the function that hands it on. */
async function planTurn(board) {
  const before = board.tail
  let handOn
  board.tail = new Promise((wake) => { handOn = wake })
  await before
  return handOn
}

/** A planned topic on the board, `id` naming it there by its survey and key alike on every relaunch. */
function onBoard(board, scope, t) {
  let settle
  const settled = new Promise((wake) => { settle = wake })
  const entry = { id: 'T' + fnv1a(scope + '/' + t.key).slice(0, 8), key: t.key, find: t.find, subtree: t.subtree, settled, open: true }
  entry.settle = (value) => {
    if (!entry.open) return
    entry.open = false
    settle(value)
  }
  board.topics.set(entry.id, entry)
  return entry
}

/**
 * What the pool holds over the caller's ground, read once into the run's log so a relaunch sees what
 * this run saw. Only items whose anchors lie on the ground count (`bearsOn`): standing survey items
 * are known, suspect ones are re-judged twenty to a call (fewer where twenty do not fit one brief), and the stale ones — with every re-judged
 * item that does not stand after — are offered to the planner, less each stale item a newer standing
 * item of its topic replaced. `after` is why the read after the re-judge failed ('' when it did
 * not): every suspect item is then offered as stale. `root` is the tree the items' anchors are read on.
 */
async function reuse(ctx, { ground, ids, guidance, root }) {
  const read = (key) => step(ctx, key, async () => {
    try {
      return { items: await offload('evidence.mjs', 'surveyPool', [ctx.repo, { ground, ids, now: new Date(ctx.now()), root }], { label: 'the survey\'s ' + key }) }
    } catch (err) {
      rethrowHung(err)
      return { error: err && err.message ? err.message : String(err) }
    }
  })
  const first = await read('pool')
  if (first.error) return { known: [], stale: [], unreadable: first.error, after: '' }
  const suspect = first.items.filter((it) => it.state === 'suspect')
  let known = first.items.filter((it) => it.state === 'standing')
  let stale = first.items.filter((it) => it.state === 'stale')
  let lostAfter = ''
  if (suspect.length > 0) {
    const briefOf = (batch) => rejudgeBrief({ ids: batch.map((it) => it.id), pool: poolText(batch), guidance })
    const twenties = []
    for (let i = 0; i < suspect.length; i += rejudgeBatch) twenties.push(suspect.slice(i, i + rejudgeBatch))
    // A batch whose brief is past what one analyst reads is split until each part fits, never dropped.
    const batches = twenties.flatMap((batch, i) => splitToFit(batch, (part) => briefFits('analyst', briefOf(part)), [i + 1]))
    await Promise.all(batches.map(async ({ units: batch, path }) => {
      const ids = batch.map((it) => it.id)
      const name = path.join('.')
      const out = await dispatch(ctx, { role: 'analyst', schema: 'rejudge', thread: 'rejudge:' + name, work: 'rejudge', brief: briefOf(batch) })
      if (out.status === 'returned') {
        await step(ctx, 'rulings:' + name, () =>
          offload('evidence.mjs', 'recordRulings', [ctx.repo, ids, out.output.rulings, { root }], { label: 'the rulings of rejudge:' + name }))
      }
    }))
    const second = await read('pool:after')
    lostAfter = second.error || ''
    const after = new Map(listOf(second.items).map((it) => [it.id, it]))
    for (const it of suspect) {
      const now = after.get(it.id)
      if (now && now.state === 'standing') known = known.concat([now])
      else stale = stale.concat([{ ...it, state: 'stale' }])
    }
  }
  const lost = suspect.filter((it) => ids.includes(it.id) && !known.some((k) => k.id === it.id)).map((it) => it.id)
  return { known, stale: supersede([...known, ...stale]).filter((it) => it.state === 'stale'), invalidated: lost, unreadable: '', after: lostAfter }
}

/**
 * Pure. One candidate per stale topic, at its first item's ground, carrying what it used to claim: the planner adopts it or leaves it.
 * Only a survey's item with a ground is one: an expired source or a sweep's item has no topic a scout could search again.
 */
function candidatesOf(stale) {
  const byTopic = new Map()
  for (const it of stale.filter((s) => isSurveyed(s) && listOf(s.ground).length > 0)) byTopic.set(it.topic, [...(byTopic.get(it.topic) || []), it])
  return [...byTopic].map(([name, used]) => ({ key: slug(name), subtree: subtreeOf(listOf(used[0].ground)[0] || ''), used }))
}

/**
 * Pure. The plan's topics in its order, each keyed by its slug, a repeated one numbered from -2. A
 * topic planned under a stale candidate's key is that topic searched again (`again`), carrying what
 * it used to claim.
 */
function topicsOf(planned, candidates) {
  const taken = new Set()
  const out = []
  for (const t of listOf(planned).filter(isObject)) {
    const base = slug(t.key)
    let key = base
    for (let n = 2; taken.has(key); n++) key = base + '-' + n
    taken.add(key)
    const stale = key === base ? candidates.find((c) => c.key === base) : undefined
    out.push({ key, find: text(t.find), subtree: text(t.subtree), again: Boolean(stale), ...(stale ? { used: stale.used } : {}) })
  }
  return out
}

/** Pure. The plan's common ground as ranges code reads: each a path, with its lines when it names them. */
const rangesOf = (common) => listOf(common).filter(isObject).filter((r) => text(r.path))
  .map((r) => ({ path: text(r.path), ...(Number.isInteger(r.start) ? { start: r.start } : {}), ...(Number.isInteger(r.end) ? { end: r.end } : {}) }))

/**
 * Pure. The topics dealt to judges: one each at pace fast; otherwise one judge per 60 locations,
 * topics taken heaviest first onto the lightest judge (the one holding fewer topics on a tie), each
 * judge's topics in plan order and the judges in the plan order of their first topic.
 */
function deal(topics, weightOf, pace) {
  if (pace === 'fast') return topics.map((t) => [t])
  const total = topics.reduce((n, t) => n + weightOf(t), 0)
  const loads = Array.from({ length: Math.min(topics.length, Math.max(1, Math.ceil(total / num('locations_per_judge')))) }, () => ({ weight: 0, topics: [] }))
  for (const t of [...topics].sort((a, b) => weightOf(b) - weightOf(a))) {
    const lightest = loads.reduce((a, b) => (b.weight < a.weight || (b.weight === a.weight && b.topics.length < a.topics.length) ? b : a))
    lightest.weight += weightOf(t)
    lightest.topics.push(t)
  }
  const at = (t) => topics.indexOf(t)
  return loads.map((l) => l.topics.sort((a, b) => at(a) - at(b))).sort((a, b) => at(a[0]) - at(b[0]))
}

/** Pure. A topic as one judge holds it: how its search ended, and its excerpts over `blocks` of the search's hits (all by default). */
const holding = (t, s, blocks = s.blocks) =>
  ({ ...t, search: { status: s.status, why: s.why }, held: blocks.length, of: s.blocks.length, excerpts: hitsText(s.head, blocks) })

/**
 * Pure. The judges one dealt group makes, each `{name, held}`: the group whole while `fits` its
 * topics as held, else its halves down to one topic a judge, and a topic that alone does not fit by
 * the halves of its hits (`splitToFit`); no hit is left out to make one fit. `evidenceOf(topic)` is
 * the topic's search with its excerpts' `head` and `blocks`. `name` is the group's number `n`, then
 * the half taken at each split, so a relaunch names a judge by what it holds.
 */
function judgesOf(group, n, evidenceOf, fits) {
  const whole = (topics) => topics.map((t) => holding(t, evidenceOf(t)))
  return splitToFit(group, (topics) => fits(whole(topics)), [n]).flatMap(({ units: topics, path }) => {
    if (topics.length > 1) return [{ name: path.join('.'), held: whole(topics) }]
    const [t] = topics
    return splitToFit(evidenceOf(t).blocks, (blocks) => fits([holding(t, evidenceOf(t), blocks)]), path)
      .map((part) => ({ name: part.path.join('.'), held: [holding(t, evidenceOf(t), part.units)] }))
  })
}

/** Pure. A topic as a judge's coverage line names it: its key, and how much of it the judge held when not all. */
const heldName = (t) => t.key + (t.held < t.of ? ' (' + t.held + ' of its ' + t.of + ' hits)' : '')

/** Pure. A channel's search as the result names it. */
const channelOf = (s) => (s ? { status: s.status, hits: s.hits.length } : null)
/** Pure. A search's path hits: a topic's weight for the deal. */
const locationsOf = (s) => (s ? s.hits.filter((h) => h.path !== undefined).length : 0)

/** The survey's one context file: its digest in the plan's topic `order`, the standing survey items over `ground` and among `ids`, then the items `returns` recorded and those of each topic `taken` (`{return, topic}`). */
async function contextOf(ctx, { ground, ids = [], root, returns = [], taken = [], from = [], history = '', docs = '', order = [] }) {
  const { text: _, ...out } = await offload('evidence.mjs', 'surveyContext',
    [ctx.repo, { ground, ids, return_kind: 'survey', returns, taken, from, history, docs, order }, { root }], { label: 'the survey\'s context' })
  return out
}

/**
 * One judge, `n` its name and `group` the topics it holds (`holding`): its items recorded, the
 * refused ones delivered back to its own session while each
 * pass refuses fewer than the one before. A pass that refuses no fewer leaves its items unrecorded.
 * `outputs` are its returns in order: its answer, then each corrected answer.
 */
async function judge(ctx, { n, question, group, brief, root }) {
  const spec = { role: 'analyst', schema: 'items', thread: 'judge:' + n, threadBrief: brief }
  const first = await dispatch(ctx, { ...spec, brief })
  if (first.status !== 'returned') return { n, group, failed: first.cause, outputs: [], recorded: '' }
  const answer = first.output
  const topics = group.map(({ key, subtree }) => ({ key, subtree }))
  const fix = []
  const end = (over) => ({ n, group, dispatch: first.dispatch, outputs: [answer, ...fix], recorded: '', unrecorded: false, ...over })
  let before = Infinity
  for (let pass = 0; ; pass++) {
    const out = await step(ctx, 'record:' + n + ':' + pass, () => offload('evidence.mjs', 'recordSurvey',
      [ctx.repo, { question, topics, from: [answer], fix }, { root, now: new Date(ctx.now()) }], { label: 'the record of judge:' + n }))
    if (out.ok) return end({ recorded: out.return })
    const refusals = listOf(out.refusals)
    if (refusals.length === 0 || refusals.length >= before) return end({ unrecorded: true })
    before = refusals.length
    const corrected = await deliver(ctx, {
      ...spec, msg: 'refusals', round: pass + 2,
      payload: { of: 'items', refusals: refusals.map((r) => ({ claim: r.claim, problem: r.problems.join('; ') })) },
    })
    if (corrected.status !== 'returned') return end({ unrecorded: true })
    fix.push(corrected.output)
  }
}

export async function survey(ctx, args) {
  const board = boardOf(ctx)
  const mine = []
  try {
    return await surveyOn(ctx, args, board, mine)
  } finally {
    // A survey that ended any other way settles what it planned and left open: whoever took it searches it.
    for (const entry of mine) entry.settle(null)
  }
}

/** The survey, its own topics put on `board` as `mine`. */
async function surveyOn(ctx, args, board, mine) {
  const question = text(args.question)
  const { roots = ['.'], notes = '', prior = '', read = '', max_topics: maxTopics = 8, pace = 'balanced', ground = [] } = args
  const changed = listOf(args.changed)
  const inherited = listOf(args.items).map(String)
  const budget = budgetOf(args)
  const resumable = ctx.resumable
  if (!question) return resultOf({ question, ground, lists: { unreached: [NOTHING_ASKED] }, resumable })
  const { tree, guidance } = pinnedOf(ctx, { ...args, roots })

  const pool = ground.length > 0 || inherited.length > 0
    ? await reuse(ctx, { ground, ids: inherited, guidance, root: tree.root })
    : { known: [], stale: [], invalidated: [], unreadable: '', after: '' }
  const usable = pool.unreadable ? [] : ground
  const ids = pool.unreadable ? [] : inherited
  const invalidated = pool.invalidated || []
  const reused = pool.known.map((it) => it.id)
  const known = knownText(pool.known, question, PLAN_KNOWN_BYTES)
  const judgesKnown = knownText(pool.known, question, JUDGE_KNOWN_BYTES)
  const unshown = judgesKnown.shown < reused.length
    ? ['to fit their briefs the plan read ' + known.shown + ' and each judge ' + judgesKnown.shown + ' of the ' + reused.length +
      ' standing items reused, the ones nearest the question\'s words, and the rest by topic and count; the context holds every one']
    : []
  const poolLost = pool.unreadable ? 'the evidence pool could not be read (' + pool.unreadable + '), so nothing was reused'
    : pool.after ? 'the evidence pool could not be read after the re-judge (' + pool.after + '), so every suspect item was offered to the plan as stale'
      : ''
  const lost = (lists) => (poolLost
    ? { ...lists, failed_channels: ['pool', ...listOf(lists.failed_channels)], unreached: [poolLost, ...listOf(lists.unreached)] }
    : lists)
  /** A survey that searched nothing: the pool's standing items alone, in their context file. */
  const reusedOnly = async (lists, passed = []) => {
    const written = reused.length > 0 ? await step(ctx, 'context', () => contextOf(ctx, { ground: usable, ids, root: tree.root })) : { items: [], context: '' }
    return resultOf({ question, ground, reused, invalidated, passed, resumable, lists: lost(lists), items: written.items.map(handleOf), context: written.context })
  }
  const candidates = candidatesOf(pool.stale)

  const handOn = await planTurn(board)
  let plan
  let others
  let topics = []
  try {
    others = [...board.topics.values()]
    plan = await dispatch(ctx, {
      role: 'analyst', schema: 'survey_plan', thread: 'plan',
      brief: planBrief({ question, roots, notes, prior, read, maxTopics, known: known.text, stale: candidates, others, guidance }),
    })
    if (plan.status === 'returned') {
      topics = topicsOf(plan.output.topics, candidates)
      for (const t of topics) mine.push(onBoard(board, ctx.prefix || '', t))
    }
  } finally {
    handOn()
  }
  if (plan.status !== 'returned') {
    return reusedOnly({ declared: unshown, dropped: candidates.map((t) => t.key), failed_channels: ['plan'], unreached: ['planning failed (' + plan.cause + '), so nothing was searched'] })
  }
  const takenIds = [...new Set(listOf(plan.output.taken).map(String))]
  // Journaled as the plan saw them: a relaunch whose board does not hold them yet still knows what to search.
  const taken = takenIds.length === 0 ? [] : await step(ctx, 'taken', () => takenIds.map((id) => others.find((o) => o.id === id)).filter(Boolean)
    .map(({ id, key, find, subtree }) => ({ id, key, find, subtree })))
  const passed = candidates.filter((c) => !topics.some((t) => t.again && t.key === c.key)).map((c) => c.key)
  const declaredPlan = [
    ...unshown,
    ...(passed.length ? ['stale topics the plan did not adopt as bearing on the question, so not searched again: ' + passed.join(', ')] : []),
    ...(text(read) ? ["the plan left to the session's own reading what it said it had already read"] : []),
    ...(taken.length ? ['topics taken from other surveys of this run, which searched them for their own questions: ' + taken.map((o) => o.key + ' (' + o.id + ')').join(', ')] : []),
    ...(takenIds.length > taken.length ? ['the plan named topics no earlier survey of this run planned, so took nothing for them: ' + takenIds.filter((id) => !taken.some((o) => o.id === id)).join(', ')] : []),
  ]
  if (topics.length === 0 && taken.length === 0) return reusedOnly(reused.length > 0 ? { declared: declaredPlan } : { declared: declaredPlan, unreached: [NO_TOPICS] }, passed)
  const common = (await step(ctx, 'common', () => ({ text: rangeExcerpts(tree.root, rangesOf(plan.output.common_ground)) }))).text

  const material = [
    { label: 'the question', text: question },
    ...(common ? [{ label: 'the common ground, already read for you: never read these lines again', text: common }] : []),
    ...(changed.length ? [{ label: 'files this work changed', text: changed.join('\n') }] : []),
  ]
  const channel = (name, domain, asked) => (asked
    ? search(ctx, { name, domain, tree, find: channelFind({ channel: name, question, ask: asked }), material, scope: roots, budget })
    : Promise.resolve(null))
  const channels = Promise.all([
    channel('history', 'history', text(plan.output.history_question)),
    channel('docs', 'web', text(plan.output.docs_question)),
  ])
  channels.catch(() => {}) // awaited once the judges are done, where a rejection surfaces
  const scouted = new Map()
  const briefOf = (held) => judgeBrief({ question, guidance, known: judgesKnown.text, common, topics: held })
  /** Search `ts` and judge what was found, the judges numbered under `first` (`<first>.<n>` past the first round). */
  const searchTopics = async (ts, first = '') => {
    const scouts = await Promise.all(ts.map((t) => search(ctx, {
      name: 'scout:' + t.key, domain: 'repo', tree, find: topicFind(t), material, scope: roots, subject: t.subtree ? [t.subtree] : roots, budget,
    })))
    ts.forEach((t, i) => scouted.set(t.key, scouts[i]))
    const evidence = new Map(ts.map((t) => {
      const s = scouted.get(t.key)
      const { head, blocks } = hitExcerpts(s)
      return [t.key, { status: s.status, why: s.why, head, blocks }]
    }))
    const judges = deal(ts, (t) => locationsOf(scouted.get(t.key)), pace)
      .flatMap((group, i) => judgesOf(group, first ? first + '.' + (i + 1) : i + 1, (t) => evidence.get(t.key), (held) => briefFits('analyst', briefOf(held))))
    return Promise.all(judges.map(({ name, held }) => judge(ctx, { n: name, question, group: held, root: tree.root, brief: briefOf(held) })))
  }
  const judged = topics.length ? await searchTopics(topics) : []
  // Settled before any wait on a topic taken, so a survey that took one of these never waits on this one's.
  for (const entry of mine) {
    const returns = judged.filter((j) => j.recorded && j.group.some((g) => g.key === entry.key)).map((j) => j.recorded)
    entry.settle(returns.length ? { returns, key: entry.key } : null)
  }
  // A topic taken whose survey recorded nothing for it is searched here, once, under a key of this plan's.
  const got = await Promise.all(taken.map((o) => step(ctx, 'taken:' + o.id, () => (board.topics.has(o.id) ? board.topics.get(o.id).settled : null))))
  const keys = new Set(topics.map((t) => t.key))
  const again = taken.filter((o, i) => !got[i]).map((o) => {
    let key = slug(o.key)
    for (let n = 2; keys.has(key); n++) key = slug(o.key) + '-' + n
    keys.add(key)
    return { key, find: o.find, subtree: o.subtree, again: false }
  })
  if (again.length) judged.push(...await searchTopics(again, 'taken'))
  topics = [...topics, ...again]
  const shared = got.filter(Boolean).flatMap((g) => g.returns.map((ret) => ({ return: ret, topic: g.key })))
  const [history, docs] = await channels

  const findings = (s) => (s && s.hits.length > 0 ? hitExcerpts(s).text : '')
  const returns = judged.map((j) => j.recorded).filter(Boolean)
  // Keyed by what it is built from: a run entered again after more judges recorded writes it again.
  const written = await step(ctx, 'context:' + fnv1a(canonical([returns, shared])), () => contextOf(ctx, {
    ground: usable, ids, root: tree.root, returns, taken: shared,
    from: judged.filter((j) => j.outputs.length > 0).map((j) => returnPath(ctx.dir, j.dispatch)),
    history: findings(history), docs: findings(docs), order: topics.map((t) => t.key),
  }))

  // What the judges holding each topic gave it in their first returns (a judge holding one topic
  // gave it everything it wrote), and whether any of them left its unit open: never ruled it, or
  // ruled it last as anything but anchored.
  const given = new Map(topics.map((t) => [t.key, { items: 0, risks: 0, open: false, judges: [] }]))
  for (const j of judged) {
    const units = j.outputs.flatMap((o) => listOf(o.units)).filter(isObject)
    for (const t of j.group) {
      const mine = given.get(t.key)
      mine.judges.push(j)
      const ruling = units.findLast((u) => u.unit === t.key)
      if (!ruling || ruling.ruling !== 'anchored') mine.open = true
    }
    if (j.outputs.length === 0) continue
    const topicOf = (x) => (j.group.length === 1 ? j.group[0].key : text(x.topic))
    for (const it of listOf(j.outputs[0].items).filter(isObject)) if (given.has(topicOf(it))) given.get(topicOf(it)).items++
    for (const r of listOf(j.outputs[0].risks).filter(isObject)) if (given.has(topicOf(r))) given.get(topicOf(r)).risks++
  }
  const dropped = topics.filter((t) => given.get(t.key).items + given.get(t.key).risks === 0).map((t) => t.key)
  const unrecorded = topics.filter((t) => given.get(t.key).items > 0 && given.get(t.key).judges.some((j) => j.unrecorded)).map((t) => t.key)
  const covered = searchCoverage([...topics.map((t) => scouted.get(t.key)), history, docs])
  const incomplete = [...new Set([
    ...topics.filter((t) => !dropped.includes(t.key) &&
      (!searchComplete(scouted.get(t.key)) || unrecorded.includes(t.key) || (given.get(t.key).items > 0 && given.get(t.key).open))).map((t) => t.key),
    ...covered.incomplete.filter((name) => name === 'history' || name === 'docs'),
  ])]
  const lists = lost({
    declared: [...declaredPlan, ...covered.declared],
    dropped,
    incomplete,
    failed_channels: covered.failed_channels,
    unreached: [
      ...covered.unreached,
      ...judged.filter((j) => j.failed).map((j) => 'judge ' + j.n + ' failed (' + j.failed + '), so ' + j.group.map(heldName).join(', ') + ' went unjudged'),
    ],
  })

  // Reused items first, in the pool's order, then this run's in plan topic order.
  const rank = (it) => (reused.includes(it.id) ? reused.indexOf(it.id) : reused.length + Math.max(topics.findIndex((t) => t.key === it.topic), 0))
  return resultOf({
    question, ground, reused, invalidated, unrecorded, resumable, lists, passed,
    topics: topics.map(({ key, subtree, again }) => ({ key, subtree, again })),
    items: [...written.items].sort((a, b) => rank(a) - rank(b)).map(handleOf),
    context: written.context,
    risks: topics.filter((t) => given.get(t.key).risks > 0).map((t) => ({ topic: t.key, n: given.get(t.key).risks })),
    history: channelOf(history),
    docs: channelOf(docs),
  })
}

/** The survey's result and its coverage block: complete only when nothing is lost and every item it returns stands. */
function resultOf({ question, topics = [], ground = [], items = [], reused = [], invalidated = [], unrecorded = [], passed = [], context = '', risks = [], history = null, docs = null, lists = {}, resumable = null }) {
  return {
    question, topics, ground, items, reused, invalidated, unrecorded, passed, context, risks, history, docs,
    coverage: coverageOf({ ...lists, resumable, also: items.every((it) => it.state === 'standing') }),
  }
}
