// lib/briefs/respec.mjs — the prompt the rule program hands its ruler: a changed spec, every node the
// change reaches, and every spec those nodes name, its core here and the rest behind its path.
//
// Design: docs/DESIGN.md#a-changed-spec.

import { PART_BYTES } from '../roles.mjs'
import { bounded, fenced, specDigests } from './size.mjs'

const bytes = (text) => Buffer.byteLength(text, 'utf8')
/** What the list of work under the changed spec may hold. */
const WORK_BYTES = Math.floor(PART_BYTES / 4)

/**
 * Pure. The ruler's brief from what `respecBrief` in lib/respec.mjs read: `parts` is `{effort, folder,
 * file, from, hash, diff, changedDecisions[], written[], retired[], own, work[{id, status, change,
 * entry}], clears[{node, status, why, question}], reached[{id, why[], entry, own}], standing[],
 * choices[{unit, why}], answers[{seq, nodes[], answers[{question, answer}]}], userSpecs[],
 * specs[{path, text}]}`, every path repo-relative, `userSpecs` the specs the user wrote. With answers,
 * the ruler is also asked what they bear on that the change left as it was (`untouched`). The ruler
 * returns its rulings as its structured output; `guidance`, when given, ends the brief. The specs but the changed one share what `room`, the
 * bytes the ruler may be briefed with, leaves beside the rest (`specDigests`).
 */
export function rulerBrief({
  effort, folder, file, from, hash, diff, changedDecisions = [], written = [], retired = [], own, work = [], clears = [],
  reached = [], standing = [], choices = [], answers = [], userSpecs = [], specs = [], guidance = '', room = Infinity,
}) {
  const lines = [
    '# A changed spec: ' + folder + ' of effort ' + effort, '',
    'The spec ' + file + ' was compiled at ' + from + ' and now reads ' + hash + '. Nobody has approved the new text.', '',
    '## The change', '', fenced(diff, 'diff'), '',
    'Decisions whose text changed: ' + (changedDecisions.join(', ') || 'none') + '.',
    'Nodes that compile to a new revision: ' + (written.join(', ') || 'none') + '. Retired: ' + (retired.join(', ') || 'none') + '.', '',
    "## The user's answers", '',
    'What the user answered since this spec was last approved, in their own words. A choice they made',
    'here is theirs and settled: it is never put to them again.', '',
    ...(answers.length
      ? answers.flatMap((a) => ['### Answer ' + a.seq + (a.nodes.length ? ' (about ' + a.nodes.join(', ') + ')' : ''), '',
        ...a.answers.flatMap((x) => ['> ' + x.question.split('\n').join('\n> '), '', fenced(x.answer), ''])])
      : ['(none)', '']),
    '## Nodes to rule', '',
    '### ' + folder, '',
    'The changed spec itself, as it now stands, is ' + own + ' under "The specs" below.',
    'Rule it `affected` when the change contradicts anything else this spec states, leaves an entry of',
    'its plan unable to be built as written, when work already dispatched or merged under it no longer',
    'meets what the spec now says of it, or when a stop listed below is not answered by the new text;',
    "`answered` when each of those is settled by the user's answers above.", '',
    'Work under it:',
    work.length ? workLines(work) : '(none)', '',
    'Stops that approving this text clears:',
    ...(clears.length ? clears.map((x) => '- ' + x.node + ' — ' + x.status + ' (' + x.why + ')' + (x.question ? ': ' + x.question : '')) : ['(none)']), '',
  ]
  for (const node of reached) {
    lines.push('### ' + node.id, '', 'Reached because it ' + node.why.join('; it ') + '.',
      'Its plan entry: ' + (node.entry || '(none)') + (node.own ? '. Its own spec: ' + node.own : '') +
        '. Each spec it names is under "The specs" below: weigh what it says of the changed spec.',
      'Rule it `affected` when something it takes from the changed spec, as it uses it, no longer holds;',
      "`answered` when the user's answers above settle how it stands.", '')
  }
  for (const choice of choices) {
    lines.push('### ' + choice.unit, '', "A choice of the user's: the change " + choice.why + '.',
      'Rule it `answered` when an answer above settles it as the spec now states it, citing those',
      'answers; `affected` when no answer does, or the spec states more than the answers chose.', '')
  }
  if (standing.length) {
    lines.push('## Not ruled', '', ...standing.map((id) => '- ' + id + ': already waits on the user; its stop stands'), '')
  }
  if (answers.length) {
    lines.push('## What the answers reach', '',
      'Beside the rulings, name in `untouched` each decision or plan entry an answer above bears on that the change left',
      'as it was, in a spec the user wrote: ' + userSpecs.join(', ') + ". `at` is `<the spec's path>#<the decision's id",
      "or the entry's name>`, `answers` the seqs that bear on it, `why` one sentence, and `fix` the edit when the answer",
      'dictates it, else `question`. Name nothing an answer leaves as it stands: `[]` when the answers reach nothing more.', '')
  }
  const untouched = answers.length ? ', "untouched": [{"at": "<path>#<id or name>", "answers": [], "why": "", "question": "", "fix": ""}]' : ''
  lines.push('## Rulings', '',
    'Return the rulings as your structured output, in this shape:', '',
    '    {"rulings": [{"node": "<id>", "ruling": "unaffected" | "answered" | "affected", "why": "<one sentence>", "question": "", "fix": "", "answers": []}]' + untouched + '}', '',
    'One ruling per unit under "Nodes to rule", under exactly that id. `unaffected`: the change moves nothing',
    "it relies on. `answered`: the change moves it, and the user's answers settle exactly how, as the spec",
    'now states it; `answers` lists the seqs of those answers. `affected`: no answer settles it; `question`',
    'is the one question the user must answer, standing on its own, and never one an answer above already',
    "settles. When the new text itself dictates how the node's spec must change and no choice is left open,",
    'say that edit in `fix`, exactly enough to make it; leave `fix` empty whenever a choice is open. A unit',
    'the brief cannot decide is `affected`.', '')
  lines.push('## The specs', '',
    'The changed spec is here but for its Evidence; each other spec, under the next heading, as its Intent, Decisions and Plan, cut to fit ' +
      'where it says so. The rest of each is at the absolute path it names, outside your working folder: open it with Read. Before a ruling that ' +
      'rests on a spec\'s Design, read that part and name it in the ruling\'s `design_read` as `<the spec\'s heading path>#<its heading>` ' +
      '(`#Design` for all of it); a citation that does not resolve, or of a spec you did not open, is sent back. Any other ruling\'s ' +
      '`design_read` is \'\'.', '',
    ...specs.filter((s) => s.path === own).map((s) => specBlock(s, s.text)))
  const others = specs.filter((s) => s.path !== own)
  const assemble = (blocks) => {
    const text = [...lines, ...(blocks.length ? ['## The specs it names', '', ...blocks] : [])].join('\n')
    return guidance ? text + '\n\n' + guidance : text
  }
  const rest = bytes(assemble(others.map((s) => specBlock(s, ''))))
  return assemble(specDigests(others, room - rest, specBlock))
}

/** Pure. A spec's heading, its full path and its fenced `text` as one block of the brief. */
const specBlock = (s, text) => ['### ' + s.path, '', 'Full spec: ' + s.full, '', fenced(text, 'markdown'), ''].join('\n')

/** Pure. The work under the changed spec, a line a leaf, the leaves its change touches first, held to `WORK_BYTES`. */
function workLines(work) {
  const touched = (w) => (w.change === 'is unchanged' ? 1 : 0)
  return bounded([...work].sort((a, b) => touched(a) - touched(b)).map((w) => '- ' + w.id + ' — ' + w.status + ' — its entry ' + w.change + ' — ' + w.entry),
    WORK_BYTES, (left) => '(left out to fit this brief: ' + left.length + ' more leaves whose entries are unchanged; the plans under "The specs" name them)')
}
