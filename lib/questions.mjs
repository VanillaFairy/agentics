// lib/questions.mjs — an asker's questions sorted by what escapes if the run answers them (L4): a
// detail the run chooses and lists for veto (kind B), or a question the user is asked (kind A).
// The asker says which; code checks the countable half of the B test, and a question in doubt is A.
//
// Design: docs/DESIGN.md#items.

import { RIGORS } from './tree.mjs'

const list = (v) => (Array.isArray(v) ? v : [])
const text = (v) => String(v || '').trim()

/** Pure. Whether the shape is whole: every option has its scenario, and the recommendation is one of them. */
function whole(q) {
  const options = list(q.options)
  return text(q.question) !== '' && options.length > 1 && options.every((o) => text(o.option) && text(o.scenario)) &&
    options.some((o) => text(o.option) === text(q.recommendation))
}

/**
 * Pure. The countable half of the B test against the spec as the asker wrote it: exactly one entry
 * rests on the question, a task, providing and consuming no contract, its rigor below the top of
 * `RIGORS`.
 */
function oneTask(q, entries) {
  const rests = list(q.rests_on).map(text).filter(Boolean)
  if (rests.length !== 1) return false
  const e = list(entries).find((x) => x.name === rests[0])
  return Boolean(e) && e.kind === 'task' && list(e.provides).length === 0 && list(e.consumes).length === 0 && e.rigor !== RIGORS.at(-1)
}

/**
 * Pure. Sort an asker's questions: `chosen`, the details the run decides on the user's `details`
 * permission (its recommendation, `choice`); `asked`, everything else. `permission_due` when a
 * detail met no permission on record, so the permission is asked once.
 * @param {object[]} questions the asker's fixed shape
 * @param {{name: string, kind: string, rigor: string, provides: object[], consumes: object[]}[]} entries the spec's plan entries
 * @param {{granted: boolean}|null} permission the `details` permission on record
 */
export function sortQuestions(questions, entries, permission) {
  const out = { asked: [], chosen: [], permission_due: false }
  for (const q of list(questions)) {
    const detail = text(q.kind) === 'B' && whole(q) && oneTask(q, entries)
    if (detail && permission && permission.granted) out.chosen.push({ question: text(q.question), choice: text(q.recommendation), rests_on: text(q.rests_on[0]) })
    else out.asked.push(q)
    if (detail && !permission) out.permission_due = true
  }
  return out
}

/** Pure. A kind-A question as the user reads it: each option with its scenario, the recommendation, and the recorded word that came nearest. */
export function questionText(q) {
  const near = q.nearest && text(q.nearest.quote) ? ['Nearest on record: "' + text(q.nearest.quote) + '" — ' + (text(q.nearest.why_not) || 'it does not settle this') + '.'] : []
  return [
    text(q.question),
    ...list(q.options).map((o) => '- ' + text(o.option) + (text(o.option) === text(q.recommendation) ? ' (recommended)' : '') + ': ' + text(o.scenario)),
    ...near,
    ...(list(q.rests_on).length ? ['Rests on: ' + list(q.rests_on).map(text).join(', ') + '.'] : []),
  ].join('\n')
}
