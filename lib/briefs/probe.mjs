// lib/briefs/probe.mjs — every prompt the probe program builds: the locating search's find, the
// axes analyst's charge and each prober's, each a pure function of what it is handed.
//
// Design: docs/DESIGN.md#probe.

import { sectionsOf } from './size.mjs'

/**
 * The four axes a probe of a document that is no spec attacks beside the repository's own: each names a defect
 * class a document carries to implementation unnoticed. A spec is attacked on the first, which blocks
 * ratification, and on what its own Intent and Decisions say it can fail (`designAxesBrief`).
 */
export const STANDING_AXES = [
  {
    key: 'ambiguity', source: '', charge: 'Contract ambiguity. Hunt the terms and contracts one part or task hands ' +
      'another — a public name, a shape, a meaning others rely on — that the document leaves readable two ways. The ' +
      'archetype: one name carrying two incompatible definitions in the same document — every consumer implements one ' +
      'of them and the mismatch is invisible until integration. Also hunt the quieter form: a rule stated once loosely ' +
      'and once precisely, where a reader cannot tell which governs.',
  },
  {
    key: 'invariants', source: '', charge: 'Unnamed invariants. Find what one part or task relies on another to keep and the ' +
      'document never states — an ordering, a uniqueness, a thing that cannot be empty or null, a check one part assumes ' +
      'another made. An invariant nobody wrote down is one nobody will preserve, and it breaks at the first change made ' +
      'by someone who was not in the room.',
  },
  {
    key: 'yagni', source: '', charge: 'YAGNI. Find machinery the document builds for a requirement nobody stated — an ' +
      'abstraction with one implementation, a configuration surface nothing configures, a plugin point selected at ' +
      'runtime by nothing. Be specific about what would have to become true for it to earn its place, so the author ' +
      'can answer.',
  },
  {
    key: 'reinvention', source: '', charge: 'Reinvention. Is anything here rebuilding something that already exists — in ' +
      'this repository, in its declared dependencies, in the language\'s standard library, or as a well-known tool? ' +
      'Answer from the repository ground located for you, not from memory. YAGNI catches building what nobody asked ' +
      'for; it will never catch building what everybody asked for and somebody already shipped.',
  },
]

/**
 * The axis every review of a planner-written spec adds: nobody else reads that spec before it is built.
 * An axis's `sections` are the only ones it attacks, by slug; an axis with none attacks every section.
 */
export const PLAN_AXIS = {
  key: 'entries', source: '', sections: ['plan'], charge: 'Entries that do not do what they claim. Each plan entry lists the decisions it ' +
    'realises; read each decision\'s text beside the entry\'s goal and criteria. Find an entry whose work does not do what ' +
    'the decision says — a test, a guard, a check or a module the decision never asks for, standing on a decision about ' +
    'something else. An entry added to answer a reviewer rather than a decision is the archetype: it grows the plan ' +
    'and realises nothing.',
}

/**
 * The axis on a planner's quiet choices (docs/DESIGN.md#items): its settlement is a question, which
 * the sort passes through the countable B test before it holds anything.
 */
export const QUIET_AXIS = {
  key: 'quiet-choices', source: '', sections: ['intent', 'design', 'plan'], charge: 'Choices made with no decision behind them. Find each choice of purpose, product, ' +
    'taste or priority this spec makes that no decision it realises states: what the user sees or is asked, what is left out, ' +
    'what comes first. A choice of means (a module, a name, an algorithm) is not one. Name the section and quote the choice.',
}

/**
 * The two axes a review of a spec whose plan hands a sub-effort to the planner adds (`owesDelegationRead` in
 * lib/spec.mjs): that planner writes its spec with no user to ask, so what it would have to ask is found here.
 */
export const DELEGATION_AXES = [
  {
    key: 'delegated-choices', source: '', sections: ['plan'], charge: 'Choices handed to a planner unmade. An entry marked ' +
      '`author: planner` is a sub-effort whose spec a planner writes alone, and a planner states no decision. For each such ' +
      'entry, find every choice its planner must make to plan it that neither this spec nor a settled spec above it states: ' +
      'what the user sees, hears or is asked, what is in and what is left out, how a case the decisions do not cover behaves, ' +
      'what each existing way of making or changing what the entry touches does once it lands, what comes first, a look, ' +
      'size or wording the user would call theirs, a principle several of those choices follow. Each is ' +
      'an ambiguity: the entry hands its planner a charge readable as many ways as the choice has answers. Report each choice ' +
      'on its own, naming the entry, the choice, its likely answers and what rests on it. A choice of means (a part, a name, a ' +
      'layout, an algorithm, a test) and a detail one task realises and a code change undoes are the planner\'s: no finding.',
  },
  {
    key: 'premises', source: '', sections: ['decisions', 'design', 'plan'], charge: 'Untested premises. Find each claim the ' +
      'plan rests on that could prove false and that no citation or located ground shows: that a library, service or tool ' +
      'does what the plan needs, that a model follows a prompt, that a migration fits its window, that one measure or ' +
      'threshold tells two classes of input apart, that a format holds what it must carry. Each is a gap unless a `verify` ' +
      'entry decides it before the entries resting on it, which wait on it, and the spec says what happens if it fails. Quote ' +
      'where the plan rests on it and name the entries that would be built on it. A claim inside one task that its own ' +
      'checks show the first time they run is no finding.',
  },
]

/** The axis every probe attacks, and the three a spec's analyst is offered beside what it derives. */
export const [AMBIGUITY_AXIS, ...COMMON_AXES] = STANDING_AXES

/** The key of the one axis the repository's own checks are attacked under. */
export const GUIDANCE_KEY = 'repo-guidance'

/**
 * Pure. The repository's own checks (the axes analyst's return) as one axis: a section is ruled once on all of
 * them, so a check adds a line to a brief and no unit to a round.
 */
export const guidanceAxis = (checks) => checklist(GUIDANCE_KEY, 'This repository\'s own review checks, each derived from its guidance.', checks)

/** The key of the one axis a spec's own checks are attacked under. */
export const DESIGN_KEY = 'this-design'

/** Pure. A spec's own checks (its analyst's return) as one axis, as the repository's are. */
export const designAxis = (checks) => checklist(DESIGN_KEY, 'What this design in particular can get wrong, each check derived from its Intent and Decisions.', checks)

const checklist = (key, what, checks) => ({
  key, source: '', charge: what + ' Attack ' +
    'the document on every one, as one checklist under this one axis; open a finding\'s claim with the check it rests on, in brackets.\n' +
    checks.map((a) => '- [' + a.key + ']' + (a.source ? ' (from ' + a.source + ')' : '') + ': ' + a.charge).join('\n'),
})

/** The labels a locating hit carries: the repository's guidance, or the ground the artefact talks about. */
export const LOCATE_LABELS = ['guidance', 'ground']

/** What the locating search finds: the repository's own review and design guidance, and the artefact's ground. */
export const LOCATE_FIND = 'Two things this artefact rests on. First, this repository\'s own review and design guidance: ' +
  'its CLAUDE.md, AGENTS.md, specs or architecture notes under docs/, and any contributing or review guide — one hit, ' +
  'labelled `guidance`, per passage that asks a reviewer or a design to check something, at the line where that ask ' +
  'starts. Second, the code and documents the artefact talks about or would change — the modules, files and contracts ' +
  'it names — and anything here (code, declared dependencies, tooling) that already does what it proposes: hits ' +
  'labelled `ground`. A repository with no such guidance or ground is a real answer: say so in your summary.'

// The design-severity-ladder block of the design and challenge-idea skills, word for word.
export const LADDER = [
  '- **ambiguity** — a term, contract, or interface the design leaves readable two ways where one',
  '  part hands it to another. Blocks ratification. The archetype is one name with two incompatible',
  '  definitions in the same document: every consumer implements one of them, the mismatch is',
  '  invisible until integration, and it costs a rework round rather than a sentence. What lies inside',
  '  one part or task that no other relies on (its control flow, names, types, call order, edges, how',
  "  its tests are built) is its builder's: no finding, however precise the answer it lacks.",
  '- **gap** — a growth axis or requirement the design names but cannot absorb without rework.',
  '  Resolved, or explicitly accepted by the user with the cost stated. Never silently carried.',
].join('\n')

const roots = (list) => (list.length ? list.join(', ') : '.')

/** The bytes a line's number adds to it in the artefact part. */
export const LINE_NUMBER_BYTES = 7

/** Pure. The artefact's lines, each after its number, as the probers cite them. */
const numbered = (text) => {
  const body = String(text || '').replace(/\n$/, '')
  return body === '' ? '(the artefact is empty)' : body.split('\n').map((line, i) => String(i + 1).padStart(LINE_NUMBER_BYTES - 1) + '\t' + line).join('\n')
}

/**
 * Pure. The part every prober's brief holds the artefact `text` in, as `file`: a spec's size check
 * measures this part, so a spec that passes it is never refused for size at a probe.
 */
export const artefactPart = (file, text) => ({
  key: 'artefact', file,
  text: `THE ARTEFACT — ${file}, every line after its number. Read it in full before you write anything:\n\n` + numbered(text),
})

/**
 * The axes analyst's rules: fixed text, so the kept axes are keyed by them too (`axesFile` in
 * lib/programs/probe.mjs) and a change to them derives every repository's axes again.
 */
const ALTITUDE = 'The review you derive axes for attacks a DESIGN at its altitude — the parts, what each owns, what passes between ' +
    'them, what the design adds, reshapes or removes — never the code a task will later write. Every prober rules on ' +
    'this ladder, word for word:\n' + LADDER

export const AXES_RULES = [
  'Judge from what is above and below. Report the files your axes rest on in guidance_read: that list tells your ' +
    'caller whether the axes rest on anything.',
  ALTITUDE,
  'Return one axis per distinct thing this project asks reviewers to check that a design can fail at that altitude, ' +
    'phrased as a charge to an agent that will attack the document on that axis, IN THIS REPOSITORY\'S OWN VOCABULARY. ' +
    'Guidance on what the ladder leaves to a task\'s builder — how its code, comments, tests and fakes are written — ' +
    'gets no axis, however firmly the guidance states it. Name the file each axis came from in source. An axis you cannot trace to a passage you were handed is ' +
    'an axis you invented; do not return it. Four standing axes (contract ambiguity, unnamed invariants, YAGNI, ' +
    'reinvention) are added by your caller — do not repeat them, and do not omit a repository axis because it looks ' +
    'similar to one of them.',
  'Guidance that asks a design review to check nothing is a real finding: return stop_reason "no_guidance_found" with ' +
    'what you read. Never invent axes to fill the list. Return "unreadable" only when you could not read what you were ' +
    'handed at all; otherwise "completed".',
]

/**
 * Pure. The axes analyst's charge, in parts (lib/briefs/size.mjs): what this repository's own guidance
 * asks a design review to attack, the guidance a scout located (`ground`, a `hitExcerpts` answer)
 * its `ground` part, the axes already kept for the repository's other guidance (`known`) its `known` part,
 * each guidance file one part.
 */
export function axesBrief({ roots: dirs, ground, guidance = '', known = [] }) {
  const part = (key, ...body) => ({ key, text: body.join('\n\n') })
  return { parts: [
    part('charge',
      'Derive, from this repository\'s own guidance, what a design review here must attack. You are not reviewing ' +
        'anything yet. Return the axes schema.',
      'REPOSITORY: ' + roots(dirs)),
    part('ground', 'THE GUIDANCE a scout located — its CLAUDE.md, AGENTS.md, specs and architecture notes, contributing and review ' +
      'guides, each location with the lines around it:\n\n' + ground.text),
    part('rules', ...AXES_RULES),
    ...(known.length ? [part('known', 'AXES ALREADY DERIVED from this repository\'s other guidance, which your caller keeps: return only ' +
      'what the guidance above adds, none of these again.\n\n' + known.map((a) => '- ' + a.key + ': ' + a.charge).join('\n'))] : []),
    ...(guidance ? sectionsOf(guidance) : []),
  ] }
}

/** The rules of the analyst that derives a spec's own checks. */
const DESIGN_AXES_RULES = [
  'Judge from the Intent and Decisions above alone. Leave guidance_read empty.',
  ALTITUDE,
  'Return the checks THIS design can fail, decided by what it adds, reshapes or removes. A design that removes asks ' +
    'what still reaches the thing removed and what behaviour leaves with it; one that adds asks what it builds that ' +
    'nobody asked for and what already exists; one that moves or renames asks what must keep reading the same. Phrase ' +
    'each as a charge to an agent that will attack the document on it, in this design\'s own terms, naming the parts ' +
    'and decisions it concerns. Name in source the decision id it rests on, or Intent. A check that would read the ' +
    'same on any design is none. Your caller already attacks contract ambiguity between parts, plan entries against ' +
    'their decisions and choices no decision states: do not repeat them.',
  'Three checks fit many designs. Take each one this design can fail, reworded to this design, and leave out each it ' +
    'cannot:\n' + COMMON_AXES.map((a) => '- ' + a.key + ': ' + a.charge).join('\n'),
  'Keep the list short: every check is attacked on every section of the document. Return stop_reason "completed"; ' +
    '"unreadable" only when you could not read what you were handed.',
]

/**
 * Pure. The charge of the analyst that derives what a review of one spec attacks, in parts: the spec's
 * `file` and its `core`, its Intent and Decisions.
 */
export function designAxesBrief({ file, core }) {
  const part = (key, ...body) => ({ key, text: body.join('\n\n') })
  return { parts: [
    part('charge', 'Derive what a review of this design must attack, from what the design is for. You are not reviewing ' +
      'anything yet. Return the axes schema.'),
    part('design', 'THE DESIGN — ' + file + ', its Intent and Decisions:\n\n' + core),
    part('rules', ...DESIGN_AXES_RULES),
  ] }
}

/** Pure. What the document cites, resolved once for every prober, the citations that resolve to nothing last. */
function citedText(cited) {
  if (cited.read_error) {
    return 'WHAT THE DOCUMENT POINTS AT was NOT resolved for you (' + cited.read_error + '): open each path:line the ' +
      'artefact cites yourself, in a line range around it.'
  }
  const blocks = cited.files.map((f) => `--- ${f.path} (${f.lines} line(s); the document cites ${f.cited_at.join(', ')})\n` +
    f.excerpts.map((e) => e.text).join('\n     …\n'))
  if (cited.unresolved.length > 0) {
    blocks.push('--- CITATIONS THAT RESOLVE TO NOTHING — evidence about the DOCUMENT: it points at a file nobody can ' +
      'open, or past the end of one that exists:\n' + cited.unresolved.map((u) => '- ' + u.detail).join('\n'))
  }
  return 'WHAT THE DOCUMENT POINTS AT — the lines it cites, read once by a script for every prober. This is what the ' +
    'document points at, NOT the repository: ground it never cites is not here, and on your axes that silence may be ' +
    'the finding.\n\n' + (blocks.length ? blocks.join('\n\n') : '(the document cites no location in this repository)')
}

/** Pure. The repository ground the locating search found, or why there is none. */
function groundText(ground) {
  if (!ground) {
    return 'REPOSITORY GROUND: NOT LOCATED — the search for what this document talks about produced nothing, so you ' +
      'hold the document and its own citations only. A finding that needs ground beyond them says in its evidence that ' +
      'it could not be checked; never present it as checked.'
  }
  return 'REPOSITORY GROUND — what the locating search found as the code and docs this document talks about, and ' +
    'whatever already exists here that does what it proposes:\n\n' +
    ground.text +
    (ground.complete ? '' : '\n\nWARNING: this search did NOT finish. A finding resting on unlocated ground says so.')
}

const SETTLED_HEAD = 'SETTLED CONTEXT — the specs above this one in its effort, nearest first, which the user has already ruled ' +
  'on. Their Intent, Decisions and Design are settled: do not attack them. Where any other document in the ' +
  'repository (an older draft, a spec under docs/) disagrees with them, they govern and that document is ' +
  'superseded: never attack this artefact for departing from a superseded text. This artefact contradicting a ' +
  'settled decision is a finding.'

/** Pure. The specs above the artefact in its effort, nearest first: settled, and governing wherever another document disagrees. */
function settledText(specs) {
  const part = (title, body) => '#### ' + title + '\n' + (body || '(empty)')
  return SETTLED_HEAD + '\n\n' +
    specs.map((s) => '--- ' + s.file + '\n' + [part('Intent', s.intent), part('Decisions', s.decisions), part('Design', s.design)].join('\n\n'))
      .join('\n\n')
}

/** Pure. The findings a narrowed round carries, one line each. */
const carriedLines = (carried) => (carried.length
  ? carried.map((f) => `- ${f.id} [${f.severity}, ${f.axis}] section ${f.section || '(none named)'}: ${f.claim}`).join('\n')
  : '(nothing was carried forward)')

const CARRIED_HEAD = 'What earlier attacks found on lines no edit touched is settled and carried forward; do not report it again:'

/** Pure. The findings a narrowed round asks again, one line each. */
const reopenedLines = (reopened) => reopened.map((f) => `- [${f.severity}, ${f.axis}] section ${f.section || '(none named)'}: ${f.claim}`).join('\n')

const REOPENED_HEAD = 'ANSWERED SINCE — earlier attacks found these, and the author has since revised the artefact to answer each, ' +
  'not necessarily on the lines they name. Their sections are among your lines: rule each on the artefact as it now reads, ' +
  'and report one again only if it still holds:'

/** Pure. A unit's line, with the section and lines it names. */
const unitLineOf = (sections) => {
  const sectionOf = new Map(sections.map((s) => [s.slug, s]))
  return (u) => {
    const s = sectionOf.get(u.slice(u.indexOf('@') + 1))
    return '- ' + u + (s ? ` — ${s.title ? 'section "' + s.title + '"' : 'the ' + s.slug}, lines ${s.start}-${s.end}` : '')
  }
}

/**
 * Pure. One prober's charge, in parts (lib/briefs/size.mjs), each sized on its own: the artefact
 * line-numbered, the `file` it is, its settled context, its axes and units, the shared ground, the
 * ladder, each guidance file; a narrowed round's ranges, carried findings and those it asks again. `part`: the prober holds
 * some of the sections, the others' probers the rest.
 */
export function proberBrief({ artifact, text, context = '', settled = [], axes, units, sections, cited, ground, guidance = '', narrow = null, part: some = false }) {
  const many = axes.length > 1
  const part = (key, body) => ({ key, text: body })
  const parts = [
    part('charge', `Attack this document on ${many ? 'the axes below' : 'ONE axis'}. You are a probe, not a reviewer: your job is to ` +
      'find where it is wrong, not to appraise it. A document that survives you is not thereby endorsed — you have no ' +
      'way to endorse anything, and your caller computes what your findings mean. Return the prober schema.'),
    artefactPart(artifact, text),
    ...(narrow ? [
      part('narrowed', 'A NARROWED RE-REVIEW. This artefact was attacked before; these line ranges changed since, or hold a section that ' +
        'attack left unfinished: ' + narrow.changed.map((r) => r.start + '-' + r.end).join(', ') + '. ATTACK ONLY THESE LINES — read the rest for context.'),
      part('carried', CARRIED_HEAD + '\n' + carriedLines(narrow.carried)),
      ...(narrow.reopened && narrow.reopened.length ? [part('reopened', REOPENED_HEAD + '\n' + reopenedLines(narrow.reopened))] : []),
    ] : []),
    ...(context ? [part('context', 'WHAT THIS DOCUMENT IS FOR:\n' + context)] : []),
    ...(settled.length ? [part('settled', settledText(settled))] : []),
    part('axes', (many
      ? `YOUR AXES — you hold all ${axes.length} of these, and nobody else does. Treat them as a checklist: attack the ` +
        'whole document on each one in turn. Tag every finding with the ONE axis it most belongs to; a defect two axes ' +
        'both notice is one finding, not two.\n\n'
      : 'YOUR AXIS — stay on it: other probes hold the other axes.\n\n') +
      axes.map((a, i) => `${i + 1}. ${a.key}${a.source ? ' (from ' + a.source + ')' : ''}: ${a.charge}`).join('\n\n')),
    part('units', unitsHead(narrow) + (some ? '\n\n' + PART_HEAD : '') + '\n' + units.map(unitLineOf(sections)).join('\n')),
    part('tools', 'You carry Read and nothing that searches: the repository\'s ground was located and read for you, below. A claim ' +
      'about what this document would do to this repository is worth something only if it rests on a line you were ' +
      'handed or opened.'),
    part('cited', citedText(cited)),
    part('ground', groundText(ground)),
    part('rules', [
      'YOUR SCOPE — what this document adds, reshapes or removes. A finding whose claim holds of the repository with the ' +
        'document unapplied — a cost the code already carries that the document neither creates nor changes — is no ' +
        'finding, however real: the document was not written to fix it. An axis on which the document adds and reshapes nothing ' +
        'has nothing to attack: rule its units clean, the why saying so.',
      'THE LADDER — rule every finding on exactly one of these two, and no other vocabulary:\n' + LADDER,
      'Every finding is falsifiable: claim states the defect so it could be shown wrong, and evidence quotes the document ' +
        'or cites the code that makes it real. axis is one of your axis keys; section is the section key your units name ' +
        '(after the @); start and end are the artefact lines the finding is about, from 1 — for something the document ' +
        'never says, the whole document.',
      'You have the document and the repository, not the author\'s reasoning: if a passage only makes sense once you ' +
        'assume what they meant, that assumption is the finding. Finding nothing after an honest attack IS your report; ' +
        'do not pad it.',
      `Set stop_reason honestly: "exhausted" when you attacked all you were charged with on ${many ? 'every one of your axes' : 'your axis'}, ` +
        '"unfinished" when you did not get that far — then name in not_reached what you never attacked — and ' +
        '"artefact_unreadable" when you could not read it at all.',
    ].join('\n\n')),
    ...(guidance ? sectionsOf(guidance) : []),
  ]
  return { parts }
}

/** The parts of a prober's brief that are its own; every other part is the same for each prober of its round. */
const PROBER_OWN = ['axes', 'units']

/**
 * Pure. A prober's brief as its dispatch sends it: the parts every prober of the round shares as the
 * `charge` after the role's body, which the host caches once and each sibling reads back, and its own
 * axes and units as the `brief`.
 */
export const proberSplit = (brief) => ({
  charge: { parts: brief.parts.filter((p) => !PROBER_OWN.includes(p.key)) },
  brief: { parts: brief.parts.filter((p) => PROBER_OWN.includes(p.key)) },
})

const PART_HEAD = 'Other probers hold the other sections on these axes: attack only the sections your units name, and ' +
  'read the rest for context.'

/** Pure. The head of a prober's units. */
const unitsHead = (narrow) => 'YOUR UNITS — each of your axes against each ' +
  (narrow ? 'changed part of a section, keyed <section>~<first line>-<last line>' : 'section') +
  '. Rule every one of them in units, with a line of why: ' +
  '"findings" when you report a finding on that axis in that section, "clean" when you attacked it and found ' +
  'nothing. An axis attacks only the sections its units name. A unit you did not get to stays open; never rule one you did not examine. ' + VERBATIM_UNITS

const VERBATIM_UNITS = 'Copy each unit key verbatim from this list, one entry per key: a key shortened, respelled or ' +
  'standing for several units ("all axes @...") matches no unit and rules nothing.'

/**
 * Pure. The message that resumes a prober whose return ruled under keys matching no unit it was
 * handed: those keys, and its units still open.
 */
export const proberReask = ({ unmatched, open }) => [
  'Your return ruled under these keys, which match no unit you were handed, so nothing was counted for them:',
  unmatched.map((k) => '- ' + k).join('\n'),
  'These units of yours are still open:',
  open.map((k) => '- ' + k).join('\n'),
  'Return the prober schema again, ruling in units each open unit above. ' + VERBATIM_UNITS + ' Your findings ' +
    'were recorded from your first return: list in findings only one you did not report there.',
].join('\n\n')
