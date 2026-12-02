# test/harness

## PURPOSE

The worlds the suite runs over, in two folders. `test/fast/harness/` holds what the spawn-free tier
may use: the scripted runner, the in-memory log port, the no-spawn preload and the path limits.
`test/harness/` holds the real-git rigs and worlds and `fake-claude.mjs`. They are split because
nothing in `test/fast/` may import from `test/` outside it (`fast-tier` lint).

## KEY ABSTRACTIONS

- `scripted-runner.mjs` is the real `runAgent` over a scripted CLI keyed by `role|node|thread`. Each
  CLI start plays the next step, so a schema retry, a `more` part, a resume or a renewal (the call
  after a host stop's wait is one) each need a step of their own; a missing one throws "the script has no start". It runs with
  no checkout watch and no live process, so `checkout`, `watch_failed`, `checkout_changed` and
  `orphan_ended` never occur under it.
- A passing program test proves orchestration (records, stored returns, replays, messages), never
  agent behaviour. Never report one as a live run; only `test/host-contract.test.mjs`, run when
  `AGENTICS_HOST=1`, touches the real host.
- `program-rig.mjs`'s `relaunch(script)` starts the same run again over a fresh log port and
  context. Test a resume with it: reusing the first context hides what a relaunched program reads
  back from disk.
- `fake-claude.mjs` stands in for `claude.exe` and counts its calls in `<scenario>.n` beside the
  scenario file, so each test needs a fresh scenario file.
- A spec a rig writes is held to every rule in `SPEC_RULES` (`rulesOf` in `lib/spec.mjs`): each
  decision's why opens with its source (`rule R1: …`), or the spec check refuses it.
- `seed-tree.mjs` writes nodes `by: 'compile'` with each `defines` admitted against itself. Use it
  only where the decision guard is not under test.
- `dead-pid.mjs` exists because an exited child's pid is no proof of death: the OS recycles it.

## CONCURRENCY MODEL

The worlds are builders with nothing run at import. Test files run in parallel under
`tools/suite.mjs`, so a world never hands two files one mutable directory.

## RESOURCE LIFECYCLE

`template.mjs` (`templated`, behind `executionRig`), `verify-fixture.mjs` and `seeded-repo.mjs`
build one template per distinct shape per process, cache it in a module-level Map and hand each
caller a `cpSync` copy; templates are swept only by a `process.on('exit')` handler. Every copy runs
`git worktree repair` on the template's linked worktrees, because an unrepaired copied worktree
silently resolves back into the template. `templated` lists them from the template itself;
`verify-fixture.mjs` keeps its own list, so a fixture there that grows a worktree adds it to that
list. A `templated` build returns no path: a path in it names the template, not the copy. Copies
are removed in `t.after`. The cache dies with its process and `node --test` runs each file in one, so
a template is built once per file, not once per run.

## INVARIANTS & GOTCHAS

- There is no canned-measurement port. `measure`'s `verify.mjs` child runs beside the test process's
  own synchronous git, off the critical path: canning every measurement saved about 2% of a full run
  at 16 files at once (method: the full suite timed with `measure` returning a fixed payload, against
  the same run with the real child). Re-measure before adding one; do not carry this forward.

- `verify-fixture.mjs` and `boundary-fixture.mjs` delete `process.env.NODE_TEST_CONTEXT` at load,
  because a grandchild `node --test` that inherits it runs nothing and exits 0, which reads as a
  pass. A new fixture whose repositories run a suite does the same.
- `no-spawn.mjs` reaches `child_process` through `process.getBuiltinModule`, because importing it is
  what `fast-tier` forbids in `test/fast/`.

## DEPENDENCIES

- lib — the scripted runner wraps `runner.mjs`; the rigs drive `lib/programs/`, `lib/boundaries/`,
  `ledger.mjs` and `store.mjs` for real.
- tools — `suite.mjs --fast` preloads `no-spawn.mjs`.
