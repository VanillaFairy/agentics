// tools/migrate-dial-to-rows.mjs — the one-shot that keeps an open execution, opened at the `low` or
// `max` dial, on the tiers that dial gave it, run once after upgrading.
//
// Design: docs/DESIGN.md#migrations.
//
// For every execution under `.agentics/` with no `closed` record whose `execution.json` holds `dial:
// low` or `dial: max`, this appends one `tiers_named {rows, ground}` record to its state log: for
// every row of the tier table, the tier the dial's mapping gave that row. `dial` stays in the
// envelope; nothing reads it. An execution opened at `normal`, a closed one and one that already
// holds a `tiers_named` record get nothing, so a second run writes nothing. `--dry` prints what it
// would write and writes nothing.
//
// A frozen copy: the dial's mapping and the role-file efforts it stepped from are spelled here as
// they were, and it imports from lib/ only the table's rows, the ledger's writer and the store's paths.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { append, readLog } from '../lib/ledger.mjs'
import { agenticsRoot, executionsRoot } from '../lib/store.mjs'
import { TIERS } from '../lib/tiers.mjs'

const EFFORTS = ['low', 'medium', 'high', 'xhigh']
const MODELS = ['haiku', 'sonnet', 'opus', 'fable']
const deeper = (effort) => EFFORTS[Math.min(EFFORTS.indexOf(effort) + 1, EFFORTS.length - 1)]

/** The roles the dial set the model of, and the effort each one's role file named, which `low` stepped from. */
const GATES = { analyst: 'medium', ruler: 'medium', reviewer: 'medium', auditor: 'medium', planner: 'high' }
/** The rows whose tier was given at the call, past the dial. */
const FIXED = ['analyst/relocate', 'analyst/rejudge']
/** The rows a leaf's producer ran on, which the dial capped (`low`) or deepened (`max`). */
const PRODUCERS = ['implementer', 'implementer/marked', 'test-author']

/** Pure. The tier the dial `dial` gave the row `name`, whose tier at `normal` is `tier`. */
export function dialed(name, tier, dial) {
  const role = name.split('/')[0]
  if (FIXED.includes(name)) return { ...tier }
  if (Object.hasOwn(GATES, role)) return dial === 'low' ? { model: 'sonnet', effort: deeper(GATES[role]) } : { model: 'opus', effort: 'high' }
  if (!PRODUCERS.includes(name)) return { ...tier }
  if (dial === 'max') return { model: tier.model, effort: deeper(tier.effort) }
  return MODELS.indexOf(tier.model) > MODELS.indexOf('sonnet') ? { model: 'sonnet', effort: deeper(tier.effort) } : { ...tier }
}

const dirs = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort()
  } catch {
    return []
  }
}
const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** What the migration would write in `repo`, and with `write` what it wrote. */
export function plan(repo, { write = false } = {}) {
  const at = resolve(repo)
  const out = []
  for (const effort of dirs(agenticsRoot(at))) {
    for (const stamp of dirs(executionsRoot(at, effort))) {
      const envelope = readJson(join(executionsRoot(at, effort), stamp, 'execution.json'))
      if (!envelope || !['low', 'max'].includes(envelope.dial)) continue
      const state = existsSync(join(executionsRoot(at, effort), stamp)) ? readLog(at, effort, 'state:' + stamp).entries : []
      if (state.some((e) => e.kind === 'closed' || e.kind === 'tiers_named')) continue
      const rows = Object.fromEntries(Object.entries(TIERS).map(([name, tier]) => [name, dialed(name, tier, envelope.dial)]))
      const record = { kind: 'tiers_named', rows, ground: 'from the dial it was opened with: ' + envelope.dial }
      if (write) {
        const done = append(at, effort, 'state:' + stamp, [record])
        if (!done.ok) throw new Error(effort + ' ' + stamp + ': ' + done.error)
      }
      out.push({ effort, execution: stamp, record })
    }
  }
  return { [write ? 'written' : 'would_write']: out }
}

const isMain = import.meta.main ??
  (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)

if (isMain) {
  const argv = process.argv.slice(2)
  const value = (flag) => (argv.indexOf(flag) >= 0 ? argv[argv.indexOf(flag) + 1] : undefined)
  console.log(JSON.stringify(plan(value('--repo') || '.', { write: !argv.includes('--dry') }), null, 2))
}
