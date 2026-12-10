// tools/effort-lines.mjs — the fixed effort's three lines per role, held against the reference in
// tools/effort-lines.json.
//
// Design: docs/DESIGN.md#self-checks. `test/fixed-effort.test.mjs` runs the fixed effort and holds
// its lines here: a line above its reference fails until the growth is accepted by name, a line
// below it until the reference is refreshed. Both are done by the test's write mode.

export const REFERENCE = 'tools/effort-lines.json'
export const LINES = ['calls', 'bytes_at_open', 'bytes_shared']

const bytes = (text) => Buffer.byteLength(text, 'utf8')

/**
 * Pure. The bytes of call `b`'s opening the host can read from what call `a` wrote to its cache: it
 * reads a prefix only up to where a call marked its cache, the end of the system prompt and the end
 * of the first message, so `b` reads `a`'s system prompt when it is the same, and its whole opening
 * when that is the same too. A resumed call (`system` '') opens in another session and reads none.
 */
function cacheable(a, b) {
  if (!a.system || a.system !== b.system) return 0
  return a.opening === b.opening ? bytes(b.opening) : bytes(b.system)
}

/**
 * Pure. Each role's lines over a pass's calls, `{role, system, opening}` in dispatch order, `opening`
 * the system prompt then the brief, or a resumed call's message with `system` '': the calls it
 * scheduled, the bytes they opened with, and the bytes of each the host can read from the cache the
 * role's call before it wrote (`cacheable`).
 * @param {Array<{role: string, system: string, opening: string}>} calls
 * @returns {Record<string, {calls: number, bytes_at_open: number, bytes_shared: number}>}
 */
export function linesOf(calls) {
  const out = {}
  const before = {}
  for (const call of calls) {
    const line = (out[call.role] ||= { calls: 0, bytes_at_open: 0, bytes_shared: 0 })
    line.calls++
    line.bytes_at_open += bytes(call.opening)
    if (before[call.role] !== undefined) line.bytes_shared += cacheable(before[call.role], call)
    before[call.role] = call
  }
  return Object.fromEntries(Object.keys(out).sort().map((r) => [r, out[r]]))
}

/** Pure. Every `<role>.<line>` of `lines`, a role it lacks counted 0. */
const cells = (lines, roles) => roles.flatMap((r) => LINES.map((l) => [r + '.' + l, (lines[r] && lines[r][l]) || 0]))

/**
 * Pure. What the reference says against the lines measured: each line that grew (accepted only by
 * name) and each that fell (refreshed).
 * @param {{lines: object}} reference
 * @param {object} measured `linesOf`'s
 * @returns {Array<{cell: string, from: number, to: number, grew: boolean}>}
 */
export function findingsOf(reference, measured) {
  const held = (reference && reference.lines) || {}
  const roles = [...new Set([...Object.keys(held), ...Object.keys(measured)])].sort()
  const was = new Map(cells(held, roles))
  return cells(measured, roles).filter(([cell, to]) => was.get(cell) !== to)
    .map(([cell, to]) => ({ cell, from: was.get(cell), to, grew: to > was.get(cell) }))
}

/** Pure. A finding as the test reports it. */
export const said = (f) => '`' + f.cell + '` ' + (f.grew
  ? 'grew from ' + f.from + ' to ' + f.to + ': name it in AGENTICS_ACCEPT to write it, and name in the commit what pays for it'
  : 'fell from ' + f.from + ' to ' + f.to + ': write the reference to hold it')

/**
 * Pure. The reference refreshed to `measured`, or the growth not accepted: every fall is written,
 * a rise only when its cell is in `accepted`.
 * @returns {{ok: true, reference: object} | {ok: false, refused: string[]}}
 */
export function written(reference, measured, accepted = []) {
  const refused = findingsOf(reference, measured).filter((f) => f.grew && !accepted.includes(f.cell)).map(said)
  if (refused.length) return { ok: false, refused }
  return { ok: true, reference: { ...reference, lines: measured } }
}
