// lib/numbers.mjs — the numbers code compares to decide a purchase or an exit, read from lib/numbers.json.
// Design: docs/DESIGN.md#the-numbers-table
//
// Imports nothing from lib/: every module that holds a number reads it from here, so any import
// back into lib/ would close a cycle.

import { readFileSync } from 'node:fs'

const TABLE = JSON.parse(readFileSync(new URL('./numbers.json', import.meta.url), 'utf8'))

/** Whether `name` is a row of the table. */
export const hasNumber = (name) => Object.hasOwn(TABLE, name)

/** The value of the row `name`; throws on a name the table lacks. */
export function num(name) {
  if (!hasNumber(name)) throw new Error('lib/numbers.json has no number named ' + JSON.stringify(name))
  return TABLE[name].value
}
