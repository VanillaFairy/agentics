# lib

## PURPOSE

The deterministic half of agentics: names and storage, the ledger and tree, specs and approval,
locks and branches, verification, resume, status, the agent runner and the CLI that starts
programs. `lib/programs/` and `lib/boundaries/` orchestrate over these; skills call them as CLIs.

## KEY ABSTRACTIONS

- `store.mjs` mints every name: `branchOf`, `worktreeOf`, `dispatchKey`, `sessionOf` and every
  `.agentics/` path. Names are bounded by `nameKey` (a head, `_` and a digest), so they cannot be
  parsed back into a node id: compute `branchOf` forward. Never build a name by hand. A change to
  one orphans what is on disk and ships a `tools/migrate-*.mjs`.
- A `TIERS` row name (`tiers.mjs`) is stored state: the project config's `tiers` and an
  execution's `tiers_named` record name rows by key. `namedRows` refuses a launch whose config names
  a missing row but takes a `tiers_named` row unchecked, so a renamed row silently stops applying
  to an open execution. A rename ships a migration.
- `verify.mjs` observes and `verdict.mjs` decides. Leaf-close calls `closeDecision` live and
  `resume.mjs` calls `measurementOk` on a replayed `verify-observed` line, so a resume cannot reach
  a different verdict. Never inline a pass or fail rule in a caller.
- `measure.mjs`'s `measureKey` hashes every verify option, and a journalled measurement with the
  same key is taken instead of run. A verify option left out of `measureKey` lets a stale
  measurement stand for a changed check.
- `runner.mjs`'s `callOnce` writes the return file before the `returned` line, so a `returned`
  line always has its return on disk. Callers read that file, never the runner's output. Keep the
  order.
- `ledger.mjs`'s `executionLog` routes by kind: `EVENT_KINDS` go to the effort's `events` and so
  into every derived status, `JOURNAL_KINDS` to the journal, the rest to state. The port mirrors
  only its own appends, so keep one port per execution per process.
- `conversation.mjs`'s `TEMPLATES` render a message when it is delivered, from a payload an earlier
  version may have written. A template must not assume a payload field newer than the records.
- `integration.mjs`'s `folderSpan` alone bounds a composite's own work. `unaccountedOf` and
  `adoptFacts` (`adopt.mjs`) both read it, so a cut computed elsewhere lets adopt accept what
  preflight still stops at. An unplaceable cut is `error`, never empty, which would read all
  history as the folder's. A first-parent commit counts as accounted only when a record names it,
  never because a merged head contains it: a leaf cut after a hand commit contains it too.
- A `merged` event with a non-empty `by` is an adoption, and nothing else marks one: `adoptedIn`
  (`schedule.mjs`) earns the folder its review, `status.mjs` and `render.mjs` show it adopted, and
  `adoptedUnmarked` (preflight) marks what it reached. A merge agentics makes never carries `by`.
- `status.mjs`'s `costOf` counts a session-started run under `programs` when its `run.json` names
  the effort in `for_effort` or its program's `scopeOf` does (`programRuns`). A survey, probe or
  investigate a skill starts without `--for-effort` is in no effort's cost.
- `retriesDue` (`items.mjs`) counts the run's own retries as `replanned` events with `by: 'run'`
  and `stop`, the seq of an escalation of the same reason. A retry written without either is never
  counted, and the run retries that failure on every escalation without end. `NEXT_MEANS` is keyed
  by escalation reason, so renaming a reason sends that failure straight to the user, with no error.
- A `replanned` names what it voids when written (`releaseRecord`, `VOIDS` in `keys.mjs`), and no
  reader infers it, so a changed `VOIDS` row reaches only later retries. A stored result's consumer
  asks `voidedAt` for its own class; one reading `releasedAt` or any `replanned` is renewed by every
  retry, answer and revision, and buys its result again.
- `compile.mjs` parks a folder `spec_changed` only for a leaf with work whose `ASKED` fields
  (`keys.mjs`) moved. A field a leaf's brief comes to be composed from that `ASKED` lacks lets an
  edit to it reach no built task.
- An approval outlives a later dispatch on its leaf only when that call is no work (`isWork`,
  `THREADS` in `keys.mjs`): the read's ruler runs on the leaf after it is approved. A new call made
  on an approved node needs a `THREADS` row, or it ends the approval and the leaf is built again.
- A failure item's retry choice carries what it cost last time (`againOf` over `effortCalls`), and
  `closeItem` matches a choice verbatim: an `itemsOf` caller that passes no calls sees other text.
- A `planner` item has no `choices`: the run takes its park up at the next start, so nothing closes
  it and no answer releases it. `plannerTakesUp` (`tree.mjs`) is the one predicate the schedule, the
  list and Next share; a reader that tests `author` and `spec_changed` itself drifts from them.
- A session's pause is enforced at the claim, by execute's `admit` (`run.mjs` asks it under the claim
  lock), and only a start given `--resume` lifts it. A start path that skips `claimHome`, or a
  relaunch that passes `resume` on (`NOT_RELAUNCHED` in `boundary.mjs`), starts a paused execution.
- A folder is held to the `SPEC_RULES` its first `approved` or `prepared` line records in `rules`
  (`rulesOf` in `spec.mjs`), and to every rule while it has none. An approval line written without
  `rules` exempts its folder from every spec rule for good.
- `owesDelegationRead` (`spec.mjs`) has two readers that must agree: `approval.mjs` withholds the
  token (`review_owed`) until a review of the text is ratifiable, and `programs/probe.mjs` adds
  `DELEGATION_AXES` to that review. A gate change on one side alone either blocks approval for good
  or ratifies a review that never read the planner entries for the user's choices.
- `compileEffort` keeps a folder whose every problem is `carried` (`carriedProblems` in `spec.mjs`)
  and parks it `spec_changed` for its planner instead of refusing. `carried` on any other problem
  turns a real refusal into a silent park.
- `addNodes` (`tree.mjs`) refuses a criterion whose check walks commit history (`HISTORY`) on nodes
  the run wrote: any `by` but `user`, and under compile only the ids in `planned` (a prepared
  folder's). A compile call that omits `planned` lets a planner's spec judge how the run committed.
- `SOURCES` and `READ_STATES` keys (`reach.mjs`) are stored state: every `marked` names its
  `source`, every `read` its `state`. A renamed state reads every old read as `not read` and drops a
  standing `gone` (`goneStands`); a renamed `base` makes `movedUnder` (preflight) mark again from the
  execution's base. A rename ships a migration.
- `goalOf` numbers the root's success sentences by position; the spec carries no id. Inserting or
  reordering one renumbers every later `G<n>`, and each entry's `goal:` and each recorded `goal`
  line then silently names a different sentence.
- Node revisions have two writers: compile, from a spec, and `recompose` (`reactions.mjs`,
  `by: 'recomposition'`) under a folder the user wrote. A task the run added has no spec entry, so a
  reader that finds a task through `ownerEntry` finds nothing for it; `designCitedBy` falls back to
  its asker's entry, and a new reader of a task's entry needs the same (`ownedOf`).
- `closeItem` (`answers.mjs`) restores the user's list only on a choice equal to `VETO`, one of the
  `VETO_CHOICES` every veto item offers (`reactions.mjs`). `standingRecompositions` reads the same
  text off stored `item_closed` records, so rewording a choice ships a migration.
- A cause's line (`lineOf`) and key (`causeOf`, a hash over `ASKED`) are stored on `recomposed`,
  `answered`, `parked` and `reopened` records and recomputed from each new request. A renamed request kind
  (`REQUEST_KINDS` in `schemas.mjs`) or a changed `nameKey` spelling splits every open line, which
  starts again at the planner rung; a changed `ASKED` leaves no stored key equal to a new one, so
  `asked_equal` and `key_returns` never end a line open across it.
- Both answer records (`ANSWERS` in `reactions.mjs`) end a failure's line at its next failure
  (`failed_again`), and `answerOn` keeps a failure on the line of the answer whose `change` wrote its
  task. An answer record written without `change` lets a loop split onto a new task start again at
  the planner rung, so the planner answers the same non-converging loop without end.
- A new request kind needs a row in each table that reads it, since each defaults silently: with no
  `CHECKS` row (`reactions.mjs`) its unmet check reads "the check of"; missing from `REVISES`
  (`programs/execute/folder.mjs`) it reaches the planner as a fresh answer brief, and any spec edit
  passes as its answer without revising the asking leaf (`replanOf`); `WANTING` (`skips.mjs`)
  decides whether it counts as a find against a cut check.
- Kind `finding` is both a folder review's request and a verify task's. `checkOf`, `parksOf`
  (`programs/execute/recompose.mjs`) and `findingLines` (`briefs/execute.mjs`) tell them apart only
  by the asker's name, `folder` or `task` (`requestOf`'s `asker`): a folder's request built without
  `asker: 'folder'` is handled as a verify task's.
- `findingRequest` turns a review's units into names through `nameOf`, so a `file:<path>` unit
  (`fileUnits` in `review-delta.mjs`) becomes a `file` name, and `reachesPast` lets a rewrite replace
  or drop only tasks whose `expects` hold a named file. Rename the prefix and every such rewrite
  reaches past and climbs to rung 4.
- `skipsOf` drops, with no error, a `skip` whose `check` has no `CUTS` row. `freshRecords` has no
  `stands` case for `skip`, so each writer keeps its record single: `evidenceCut` (leaf-open) reads
  the events first, and the `scout_cut` skip is written inside `specReviewed`'s journal step. A
  writer that does neither inflates the cost block's cut line on every re-run.
- `carriedFinding` (`evidence.mjs`) reads a stored severity outside `SEVERITIES` as `ambiguity`, so
  a store `tools/migrate-drop-notes.mjs` has not run on carries every old `note` back into a
  narrowed review as a blocking ambiguity.

## CONCURRENCY MODEL

Executions, program runs and sessions share `.agentics/.state/` across processes. `store.mjs`'s
`withLock` renames a staged holder onto the lock directory and branches on the `HELD` codes,
because POSIX and Windows refuse that rename differently. `withLock` runs `fn` synchronously, so
an async `fn` loses the lock before it settles: programs use `withLockAsync`. `locks.mjs` grants a
leaf its slot, counting a `planned` holder as occupying; what two leaves expect only defers them in
`schedule.mjs`. At a merge nothing waits on another folder's leaf: `contention.mjs` records shared
paths as `overlap` for the review where the two meet and sends a conflict back as a rebase
(`rebaseDue`). `max_parallel` bounds leaf slots across the machine; `max_agents` bounds concurrent
calls inside one run (`programs/common.mjs`).

## RESOURCE LIFECYCLE

`integration.mjs` creates node branches and worktrees under `.claude/worktrees/` lazily and
idempotently. `adopt.mjs` creates a handed-over leaf's branch, which leaf-open attaches through
`ensureLeaf`. It re-cuts an existing branch only through `cutAgain`, which first keeps the old head
under `keptRef` (`store.mjs`); a reset anywhere else discards hand-started work. Only `boundary.mjs land` touches the user's
branch; its `sweep` deletes only branches git sees merged, each with its kept refs (`keptOf`), and
keeps dirty worktrees; kept refs of a branch git refuses to delete stay. A detached run
(`run.mjs --detach`) outlives its session; its heart file, read by `runState`, tells live from stopped.

## DEPENDENCIES

- lib/programs, lib/boundaries — the in-process callers of nearly everything here.
- skills — call the CLIs directly (see `docs/kb/GOTCHAS.md`).
- tools — a one-shot migration writes through `store.mjs`, `ledger.mjs` and `integration.mjs`; a
  naming change here is a migration there.
