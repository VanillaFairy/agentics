// tools/rules/loop-exits.mjs — L2: every exit from a loop other than a pass writes a skip, a hold or
// a failure, on a number that is the user's or a cell of the numbers table.
//
// Design: docs/DESIGN.md#l2--states-write-verdicts-numbers-dont. A loop a counter ends leaves work
// that looks finished unless the exit says what stopped it, and the number it stopped on must be one
// L2 admits. A program that wants to ask after N rounds calls `askAfter` (`lib/programs/converge.mjs`).
//
// A loop a counter ends is one whose condition, or an `if` inside its body that leaves it (`break`,
// `return`, `throw`), compares a counter the loop increments against a bound: a number, a
// SCREAMING_CASE name, or a name with a part `max`, `limit` or `cap`. It is a finding unless the
// bound is a name this file assigns from `num(` or a field of the user's `args`, and the exit writes
// a record: the `if`'s branch, or the statement after a loop its condition ends, calls one of
// `EXIT_WRITERS`. A collection's `length` or `size` is not a bound, and a `for…of` or `for…in` loop
// has no counter. The match is textual over the source with comments and string contents blanked: a
// counter that is a property (`seen.round++`) is not seen.

export const id = 'loop-exits'

export const applies = /^lib\/(programs\/.+|search\/[^/]+|run)\.mjs$/

/**
 * Replace the contents of strings and comments with spaces, preserving length and
 * newlines so line numbers survive. Delimiters are kept so brace scanning still sees
 * balanced structure outside them.
 */
function blankStringsAndComments(source) {
  const out = source.split('')
  let i = 0
  const n = source.length

  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '
  }

  while (i < n) {
    const c = source[i]
    const next = source[i + 1]

    if (c === '/' && next === '/') {
      let j = i + 2
      while (j < n && source[j] !== '\n') j++
      blank(i, j)
      i = j
      continue
    }

    if (c === '/' && next === '*') {
      let j = i + 2
      while (j < n && !(source[j] === '*' && source[j + 1] === '/')) j++
      blank(i, Math.min(j + 2, n))
      i = j + 2
      continue
    }

    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1
      while (j < n) {
        if (source[j] === '\\') { j += 2; continue }
        if (source[j] === c) break
        j++
      }
      blank(i + 1, j)
      i = j + 1
      continue
    }

    i++
  }

  return out.join('')
}

const OPEN = '([{'
const CLOSE = ')]}'

/** Pure. The index of the bracket that closes the one at `at`, or -1. */
function closer(code, at) {
  let depth = 0
  for (let i = at; i < code.length; i++) {
    if (OPEN.includes(code[i])) depth++
    else if (CLOSE.includes(code[i]) && --depth === 0) return i
  }
  return -1
}

/** Pure. The index of the bracket that opens the one closing at `at`, or -1. */
function opener(code, at) {
  let depth = 0
  for (let i = at; i >= 0; i--) {
    if (CLOSE.includes(code[i])) depth++
    else if (OPEN.includes(code[i]) && --depth === 0) return i
  }
  return -1
}

/** Pure. `text` split on `sep` where no bracket is open. */
function splitTop(text, sep) {
  const parts = []
  let depth = 0
  let from = 0
  for (let i = 0; i < text.length; i++) {
    if (OPEN.includes(text[i])) depth++
    else if (CLOSE.includes(text[i])) depth--
    else if (text[i] === sep && depth === 0) { parts.push(text.slice(from, i)); from = i + 1 }
  }
  parts.push(text.slice(from))
  return parts
}

/** Pure. The span [from, to) of the statement starting at or after `at`: a block, or up to its `;`. */
function statementAt(code, at) {
  let i = at
  while (/\s/.test(code[i] || '')) i++
  if (code[i] === '{') return [i, closer(code, i) + 1]
  let depth = 0
  for (let j = i; j < code.length; j++) {
    if (OPEN.includes(code[j])) depth++
    else if (CLOSE.includes(code[j])) { if (--depth < 0) return [i, j] }
    else if ((code[j] === ';' || code[j] === '\n') && depth === 0) return [i, j + 1]
  }
  return [i, code.length]
}

const NAME = '[A-Za-z_$][\\w$]*'
const COMPARE = '(?:<=|>=|===|!==|==|!=|<|>)'

/** Pure. The names `text` increments or decrements: `n++`, `++n`, `n += k`, `n = n + k`. */
function countersIn(text) {
  const names = new Set()
  for (const m of text.matchAll(new RegExp('(?<![\\w$.])(' + NAME + ')\\s*(?:\\+\\+|--|\\+=|-=)', 'g'))) names.add(m[1])
  for (const m of text.matchAll(new RegExp('(?:\\+\\+|--)\\s*(' + NAME + ')', 'g'))) names.add(m[1])
  for (const m of text.matchAll(new RegExp('(?<![\\w$.])(' + NAME + ')\\s*=\\s*(' + NAME + ')\\s*[+-]', 'g'))) if (m[1] === m[2]) names.add(m[1])
  return names
}

/** Pure. Whether an operand is a bound: a number, a SCREAMING_CASE name, or a name with a max, limit or cap
 * part; a collection's `length` or `size` never is. */
function isBound(operand) {
  if (/^\d/.test(operand)) return true
  const segments = operand.split('.')
  if (['length', 'size'].includes(segments[segments.length - 1])) return false
  return segments.some((s) => /^[A-Z][A-Z0-9_]*$/.test(s) ||
    s.split(/_|(?<=[a-z0-9])(?=[A-Z])/).some((part) => ['max', 'limit', 'cap'].includes(part.toLowerCase())))
}

/** A number or a dotted name, taken whole; a name followed by `(` is a call, not a bound. */
const OPERAND = '(?<![\\w$.])(\\d[\\d_.]*|' + NAME + '(?:\\.' + NAME + ')*)(?![\\w$.]|\\s*\\()'

/** Pure. The counter of `counters` that `text` compares against a bound, with the bound; null when none is. */
function boundedCounter(text, counters) {
  for (const c of counters) {
    const after = new RegExp('(?<![\\w$.])' + c.replace(/\$/g, '\\$') + '\\s*' + COMPARE + '\\s*' + OPERAND, 'g')
    for (const m of text.matchAll(after)) if (isBound(m[1])) return { counter: c, bound: m[1] }
    const before = new RegExp(OPERAND + '\\s*' + COMPARE + '\\s*' + c.replace(/\$/g, '\\$') + '(?![\\w$])', 'g')
    for (const m of text.matchAll(before)) if (isBound(m[1])) return { counter: c, bound: m[1] }
  }
  return null
}

/** The calls that write what an exit stops on: a hold (an `item`), a failure (an escalation, a fault), a skip. */
const EXIT_WRITERS = ['escalated', 'item', 'fault', 'skip', 'recordAll']

/** Pure. Whether `bound` is a number L2 admits: a name `code` assigns from `num(`, or a field of the user's `args`. */
const admitted = (bound, code) => /^args\./.test(bound) ||
  new RegExp('\\b(?:const|let|var)\\s+' + bound.split('.')[0].replace(/\$/g, '\\$') + '\\s*=\\s*num\\(').test(code)

/** Pure. Whether `text` calls one of `EXIT_WRITERS`. */
const writes = (text) => new RegExp('(?<![\\w$.])(?:' + EXIT_WRITERS.join('|') + ')\\s*\\(').test(text)

const lineOf = (code, at) => code.slice(0, at).split('\n').length

/** Pure. The loops of `code` that have a condition: each one's condition, update, body and body offset. */
function loopsOf(code) {
  const loops = []
  for (const m of code.matchAll(/\b(for|while)\s*\(/g)) {
    const open = m.index + m[0].length - 1
    const close = closer(code, open)
    if (close === -1) continue
    const header = code.slice(open + 1, close)
    if (m[1] === 'for') {
      const parts = splitTop(header, ';')
      if (parts.length !== 3) continue // for…of, for…in
      const [from, to] = statementAt(code, close + 1)
      loops.push({ at: m.index, cond: parts[1], update: parts[2], bodyAt: from, body: code.slice(from, to) })
      continue
    }
    let back = m.index - 1
    while (back >= 0 && /\s/.test(code[back])) back--
    if (code[back] === '}') {
      const start = opener(code, back)
      let d = start - 1
      while (d >= 0 && /\s/.test(code[d])) d--
      if (code.slice(d - 1, d + 1) === 'do' && !/[\w$]/.test(code[d - 2] || '')) {
        loops.push({ at: m.index, cond: header, update: '', bodyAt: start, body: code.slice(start, back + 1) })
        continue
      }
    }
    const [from, to] = statementAt(code, close + 1)
    loops.push({ at: m.index, cond: header, update: '', bodyAt: from, body: code.slice(from, to) })
  }
  return loops
}

/** Pure. The `if`s in `body` whose branch leaves the loop: its test, its offset in `body` and its branch. */
function exitsOf(body) {
  const exits = []
  for (const m of body.matchAll(/\bif\s*\(/g)) {
    const open = m.index + m[0].length - 1
    const close = closer(body, open)
    if (close === -1) continue
    const [from, to] = statementAt(body, close + 1)
    const branch = body.slice(from, to)
    const rest = branch.replace(/^\{\s*/, '')
    if (/^(break|return|throw)\b/.test(rest) || (branch.startsWith('{') && /(?:^|[;\n]\s*)(break|return|throw)\b/.test(rest))) {
      exits.push({ test: body.slice(open + 1, close), at: m.index, branch })
    }
  }
  return exits
}

/** Pure. What a finding says. */
const loopMessage = ({ counter, bound }) =>
  'this loop ends when `' + counter + '` reaches `' + bound + '`: L2, an exit other than a pass writes a skip, a hold or a failure (' +
  EXIT_WRITERS.join(', ') + '), on a number read through num() or the user\'s args. To ask after N rounds, call askAfter (lib/programs/converge.mjs)'

/** Pure. Whether an exit on `found` is lawful: an admitted bound, and a record written where it leaves. */
const lawful = (found, code, leaving) => admitted(found.bound, code) && writes(leaving)

/**
 * Pure. No filesystem, no other rules, no globals.
 * @param {string} source full file text
 * @returns {Array<{line: number, message: string}>}
 */
export function check(source) {
  const code = blankStringsAndComments(source)
  const violations = []
  for (const loop of loopsOf(code)) {
    const counters = new Set([...countersIn(loop.update), ...countersIn(loop.body)])
    if (counters.size === 0) continue
    const inCond = boundedCounter(loop.cond, counters)
    if (inCond) {
      const [from, to] = statementAt(code, loop.bodyAt + loop.body.length)
      if (!lawful(inCond, code, code.slice(from, to))) violations.push({ line: lineOf(code, loop.at), message: loopMessage(inCond) })
      continue
    }
    for (const exit of exitsOf(loop.body)) {
      const found = boundedCounter(exit.test, counters)
      if (found && !lawful(found, code, exit.branch)) violations.push({ line: lineOf(code, loop.bodyAt + exit.at), message: loopMessage(found) })
    }
  }
  return violations
}
