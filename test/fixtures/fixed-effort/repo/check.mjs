import { readFileSync } from 'node:fs'

let ok = false
try { ok = readFileSync('src/' + process.argv[2] + '.txt', 'utf8').trim() === 'ok' } catch {}
process.exit(ok ? 0 : 1)
