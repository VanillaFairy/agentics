// tools/rules/numbers-table.mjs — a number code compares to decide a purchase or an exit lives in
// lib/numbers.json and is read through `num`.
//
// Design: docs/DESIGN.md#the-numbers-table. Two findings: in a program or a boundary, a top-level
// `const NAME = <arithmetic of numeric literals>` with an ALL_CAPS name; anywhere in lib/, a `num(…)`
// call whose argument is not string literals the table holds. An inline literal is not judged.

import { hasNumber } from '../../lib/numbers.mjs'

export const id = 'numbers-table'

export const applies = /^lib\/.+\.mjs$/

const CONST_SCOPE = /^lib\/(programs|boundaries)\//

/**
 * Replace the contents of strings and comments with spaces, preserving length and
 * newlines so offsets survive. Delimiters are kept.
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

const lineOf = (code, at) => code.slice(0, at).split('\n').length

/** Pure. The index of the `)` closing the `(` at `at`, or -1. */
function closer(code, at) {
  let depth = 0
  for (let i = at; i < code.length; i++) {
    if (code[i] === '(') depth++
    else if (code[i] === ')' && --depth === 0) return i
  }
  return -1
}

const CONST_MESSAGE = 'a number compared in code belongs in lib/numbers.json; read it through num()'

/** Pure. Top-level ALL_CAPS consts bound to arithmetic of numeric literals. */
function numericConsts(code) {
  const found = []
  for (const m of code.matchAll(/^(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*=\s*([^\n;]*)/gm)) {
    const value = m[2].trim()
    if (/\d/.test(value) && /^[\d\s_.eE+\-*/%()]+$/.test(value)) found.push({ line: lineOf(code, m.index), message: '`' + m[1] + '`: ' + CONST_MESSAGE })
  }
  return found
}

/** Pure. `num(…)` calls whose argument is not string literals naming rows of the table. */
function unknownNames(code, source) {
  const found = []
  for (const m of code.matchAll(/(?<![\w$.]|function\s+)num\s*\(/g)) {
    const open = m.index + m[0].length - 1
    const close = closer(code, open)
    if (close === -1) continue
    const arg = source.slice(open + 1, close)
    const names = [...arg.matchAll(/'([^'\\]*)'|"([^"\\]*)"/g)].map((s) => s[1] ?? s[2])
    const line = lineOf(code, m.index)
    if (names.length === 0 || arg.includes('`')) {
      found.push({ line, message: 'num() takes a name lib/numbers.json holds, as a string literal' })
      continue
    }
    for (const name of names) {
      if (!hasNumber(name)) found.push({ line, message: 'lib/numbers.json has no number named `' + name + '`' })
    }
  }
  return found
}

/**
 * Pure but for the table it reads at import.
 * @param {string} source full file text
 * @param {string} filePath POSIX-style repo-relative path
 * @returns {Array<{line: number, message: string}>}
 */
export function check(source, filePath) {
  const code = blankStringsAndComments(source)
  return [...(CONST_SCOPE.test(filePath) ? numericConsts(code) : []), ...unknownNames(code, source)]
}
