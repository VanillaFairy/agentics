# lib/programs

## PURPOSE

The orchestration, as code. Each program named in `PROGRAM_NAMES` (`lib/run.mjs`) reads and writes
the store itself and starts every agent through `dispatch` in `common.mjs`. Only `lib/run.mjs`
starts a program, attached or detached; `execute/` holds the execute program's units.

## KEY ABSTRACTIONS

- `dispatch` keys a call by `dispatchKey({node, role, thread, round})` and replays a stored return
  under that key instead of calling again. Renaming a thread, renumbering rounds or changing a
  `scoped` prefix makes a run resumed across the change re-buy those dispatches.
- Sessions are minted, never stored: `sessionOf` over effort, execution, owner node, role, thread
  and generation. Change a dispatch's owner or thread and it starts a new host session instead of
  resuming its old one.
- `run.mjs`'s `claim` resumes a stopped run only when the program, its `scopeOf` key and its args
  digest all match. Changing `ARGS` or `scopeOf` makes a stopped run unfindable: the next start is
  a fresh run that re-buys everything.
- `judgeAllowed` refuses a judge whose session or thread produced the work (L3). Give a judge a
  thread of its own, never the producer's.
- Only the leaf unit passes `briefParts`, so only a resumed leaf thread is told its brief moved
  (`brief_changed`). Every other resumed thread carries on with the brief it started with.
- `dispatch`'s `work` names a `<role>/<work>` row of `TIERS` (`lib/tiers.mjs`). `tierOf` throws
  on a missing row when the call is made, not at load, so a new `work` lands with its row.
- `offload` (`lib/offload.mjs`) looks its function up on the worker by module path and name as
  strings, such as `'evidence.mjs', 'recordProbe'`. Renaming or un-exporting one passes import and
  lint and rejects at run time, faulting the unit: grep `offload(` before renaming in a module it names.

## CONCURRENCY MODEL

One process, one event loop. `execute.mjs`'s tick loop runs units (a leaf's rounds, a planner's
folder, merges, integration reviews, rulers) as promises; `programContext`'s `slots(maxAgents)`
bounds concurrent calls in the run, and a `scoped` nested program shares its parent's slots and
log. Anything that blocks the thread (a synchronous lock wait, `verify` in-process) stalls every
unit and the heartbeat. Host stops are waited out inside `dispatch` (`waitFor`), never counted.

## RESOURCE LIFECYCLE

`lib/run.mjs` owns a run's claim, heartbeat, `ended` line and result file with its cost. A program
returns its result and writes no result file itself.

## INVARIANTS & GOTCHAS

- Every file but `common.mjs` and `converge.mjs` builds its result in a `resultOf` with a coverage
  block (`coverage-block` lint, which does not reach `execute/`); build it with `coverageOf`.
- No `brief`, `threadBrief` or `prompt` here is a literal, template or concatenation
  (`prompt-origin` lint). Prompt text lives in `lib/briefs/`, `lib/brief.mjs` or a `renderMessage`
  template.
- No turn cap (`no-turn-caps`), and a loop a counter ends exits only on a bound read through `num()`
  or the user's `args`, writing a hold, a failure or a skip there (`loop-exits`). A loop that needs
  a judgment to stop asks a ruler through `askAfter` in `converge.mjs`; a leaf's loop asks through
  `rulingDue` there.
- A unit outcome that may mint no record (a wait, a hold already standing) must be in `QUIET`
  (`execute.mjs`); any other outcome that mints nothing is recorded as a plugin fault
  (`settledIdle`). A new outcome returned from `execute/` adds its row there.
- `recordOnce` records a message once per node, thread, round and `msg`, so a second message of the
  same kind in one round is silently the first; it needs a new round.
- `reviewUnit` (`execute/integrate.mjs`) names a child's criterion unit `criterion:<leaf>#<n>`, and
  `renderLanding`'s adopted-work section (`lib/render.mjs`) looks rulings up by that name. Rename
  one side and every adopted criterion reads "not ruled" with no error.
- A folder's review learns its leaves' majors only from the review record each `approved` event
  names (`review_rounds`, `execution`), read by `majorsUnder` (`execute/integrate.mjs`). A record
  not written by `leafReview`, or a changed `reviewPath`, hands the folder no majors, with no error.
- `readUnit` (`execute/read.mjs`) counts what a read saw from the runner's `tool_used` Reads, which
  the runner writes for a call only when it passes `recordReads`. A read dispatched without it sees
  only the new files its brief carried whole (`handedOf`), so it reads `not_read` on any other named
  file, and keys on what its brief showed alone, so a later landing on a file it opened leaves the
  read standing.
- `unusedOf` (`boundaries/leaf-close.mjs`) reads a producer's opened files from the same `tool_used`
  Reads, which `runLeaf` gets by passing `recordReads`; a producer dispatched without it has every
  handed path recorded in `close.unused`.
- The read's thread key (`readUnit`) names the release that voided its last read (`voided` from
  `marksOwed`). Without it a retry of a `contract_drift` park asks a question equal to the gone
  read's, and `dispatch` replays the stored `gone` instead of reading again.
- `planFolder` asks its survey from the folder's title and intent and keys it by `SURVEYED`
  (`madeAt`), outside the plan's journal window. A field added to the question and not to
  `SURVEYED` leaves the old survey standing for a changed question.
- A unit that journals steps sets `voids: stepVoids(…)` on its context (`planFolder` alone does).
  Without it a retry replays the step that recorded the stop, and the stop comes straight back.
- `planFolder` is the one entry for a request to a folder: it hands one under a folder the user
  wrote to `recomposeFolder`, whose planner calls run read-only. A route that dispatched the planner
  itself would give it `plannerPermissions`, which write the folder's spec, the user's.
- A request's journal steps are keyed by its asker's revision and `request.at`. A request that can
  come again at an unchanged revision (a folder review's round, a goal line at a head) sets `at`, or
  its second coming replays the first answer from the journal.
- `drafted`, `reopened`, `held_to` and `answered` are recorded only inside a `step`, which keeps each single
  across a relaunch: none has a `stands` case in `freshRecords`, so a call moved out of its step
  appends again on every re-run.
- The read at open runs only on a new round (`leafOpen`'s `reopened`): a round reopened after a
  kill was read when it first opened, and its `premise_check` is already on its thread.

- `keptAxes` (`probe.mjs`) reuses derived axes for any folder whose guidance reads the same
  (`guidanceKey`), across efforts. The key holds neither `axesBrief`'s text nor the analyst's tier,
  so a change to how axes are derived is met by the kept files under the evidence store's `axes/`
  until they are removed.
- `specReviewed` (`boundaries/spec.mjs`) writes the `scout_cut` skip only on a probe result whose
  `repo_ground.status` is `looked_up`. Rename that status in `probe.mjs` and the cut stops being
  counted, with no error.

## DEPENDENCIES

- lib — `runner.mjs`, `store.mjs` names, the ledger's log ports, `roles.mjs`, `schemas.mjs`,
  `conversation.mjs`.
- lib/boundaries — the execute program's units call them for every record they decide.
- lib/briefs — every prompt but a leaf round's thread brief (`lib/brief.mjs`).
- skills — start programs through `lib/run.mjs` and read their result files; a result field a skill
  reads is a contract (`docs/DESIGN.md#data-contracts`).
