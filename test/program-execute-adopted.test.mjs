// test/program-execute-adopted.test.mjs — the execute program marks what adopted work reached
// before any leaf runs, and the marked consumer is read when it opens, before its round.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'

import { append } from '../lib/ledger.mjs'
import { E, IMPL, T, claim, done, kinds, leafEntry, reader, reading, rootReview, specText, work, world } from './harness/execute-program-world.mjs'

test('adopted work marks its consumer before any leaf runs, and the consumer is read when it opens, before its round', T, async (t) => {
  const w = world(t, {
    spec: specText([
      leafEntry('p', { provides: 'api (src/api.txt)', expects: ['src/api.txt', 'src/p.txt'] }),
      leafEntry('a', { expects: ['src/api.txt', 'src/a.txt'] }),
      leafEntry('b', { consumes: 'api' }),
    ]),
  })
  const side = join(w.rig.repo, '.claude', 'worktrees', 'side')
  w.rig.git('worktree', 'add', '-q', '-b', 'side', side, 'HEAD')
  const sha = work(side, { 'src/api.txt': 'moved\n' }, 'a, by hand')
  const seq = append(w.rig.repo, E, 'events', { kind: 'merged', node: 'a', execution: '', into: 'side', merged_sha: sha, head_sha: sha, by: 'user', commits: [sha] }).seqs[0]
  w.script(reader('b', reading('b', 'stands')), { [IMPL('p')]: [done()], [IMPL('b')]: [done()] }, rootReview(1, claim('D1 holds')))
  await w.start(['--effort', E])

  const [mark] = kinds(w.rig, 'marked', 'b')
  assert.deepEqual([mark.source, mark.adopted_seq, mark.files], ['adopted', seq, ['src/api.txt']])
  const firstLeaf = kinds(w.rig, 'dispatched').filter((d) => d.node !== '.').sort((x, y) => x.seq - y.seq)[0]
  assert.ok(mark.seq < firstLeaf.seq, 'marked before any leaf runs')
  const roles = w.calls.filter((c) => c.node === 'b').map((c) => c.role.name)
  assert.deepEqual(roles.slice(0, 2), ['ruler', 'implementer'], 'b is read, then its round dispatches')
})
