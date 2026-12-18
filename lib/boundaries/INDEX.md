# lib/boundaries

## PURPOSE

The execute program's deterministic steps, called in-process: an execution's preflight, schedule
and postflight, leaf-open, leaf-close, leaf-review, merge-batch and the suite gate, folder review
and the autonomous review's spec steps. Each reads the tree and logs from disk and
decides records; none starts an agent or is a CLI.

## KEY ABSTRACTIONS

- `records.mjs`'s `recordAll` is how a decided record reaches disk. It appends only what
  `freshRecords` finds not already standing, so a boundary re-run after an unobserved outcome
  converges instead of writing twice. A new record kind needs a `stands` case there: the default is
  `false`, and every re-run appends it again.
- A boundary reads the tree fresh from disk (`readTree`), not from its `executionLog` port, so a
  record that a session CLI or another process wrote counts as standing.
- `storedReturn` reads a dispatch's return only when its `returned` line says `returned`. A
  `watch_failed` call's kept return is on disk but is not the agent's word.
- `commandsFor` takes verification commands only from `command` gotchas. Preflight writes the
  session's commands as gotchas, so a command handed in any other way is never run.

- A folder's `spec` unit anchor is `specAnchorOf`'s spec hash plus the seq of the latest standing
  rewrite of its tasks, so a rewrite or its veto rules the spec again. The kept spec copy goes by the
  bare hash: a lookup by anchor goes through `specHashOf`, or finds no copy and hands the reviewer
  no spec edit.

## CONCURRENCY MODEL

Called from the execute program's one event loop. Waits use the async lock forms (`acquireAsync`,
`withBranchLockAsync`) and checks run through `measure`; a synchronous wait here stalls every unit
and the run's heartbeat.

## RESOURCE LIFECYCLE

`leafOpen` takes a slot before it creates the leaf's branch and worktree;
`recordAll` gives a node's slot back when it records a `fault`. Preflight's `clearWorktrees` removes
clean leftover checkouts of the effort's branches and never forces a dirty one; `postflight` writes
`closed`. A merge measured while the user's checkout moved is a `checkout` fault, and the batch is
put back where it started.

## INVARIANTS & GOTCHAS

- A node's first fault in a run is taken up again by that run; from its second, `heldOf` holds the
  node until the next run. The count reads the fault records, which no retry releases.
- `freshRecords` takes an `item` as standing while an open item of the same node, kind and opener
  exists. A second veto list of chosen details from one folder's planner is therefore dropped until
  the first is closed; its `chosen` message is still sent.
- Only the batch that landed work finds what it reached (`reachOf` in merge-batch); nothing derives
  marks from history later. That is why `replay` records a kept record's marks again: a mark lost
  to a kill is never found.
- Preflight runs `unaccountedOf` over every composite in scope. Whatever commits onto an
  integration branch must leave a record it reads (a `merged` event's `commits` or `merged_sha`, an
  `outside` event) or a head `accountingHeads` counts, or every later run stops at `outside_work`,
  which `--confirmed` never passes.
- A rebase round's merge in progress is left in the leaf's worktree on purpose: `ensureLeaf` takes
  it as the round's refresh, and leaf-close measures nothing until the producer concludes it. A
  `git merge --abort` anywhere on a leaf worktree throws that round's work away.
- `leafOpen` decides the round and whether it is a reopened one before `ensureLeaf`, because only a
  new round may cut the branch again (`cutting`); a reopened round keeps the branch its call works
  on. A round that cut records `recut` in place of `predecessor_moved`, and `ruleMoved` reads a
  `recut` as a write mark, so the same role change does not cut twice.
- `flipsPark` (leaf-review) reads every round since the leaf's last `spec_defect` park, not since
  `voidedAt`: a replan, retry or split between rounds would otherwise hide the case that flips. It
  runs before any convergence ruling (`ruleLoop`), so no ruler is bought for what records show.
- A conflict's rebase counts as sent once a `rebase` message names the conflict's head (`replay`),
  whichever batch sent it: the loop guard dedupes a second one at the same round, so checking for a
  message newer than the batch line would send none and never take the conflict up.
- `SEND_BACKS` (`loop-guard.mjs`) is copied into `tools/rules/send-back-guard.mjs`. A kind added
  to the guard alone is not linted, so a `message` built for it elsewhere starts a loop nothing ends.
- `routeOf` (leaf-close) reads a routed close whose status is not `request` as a verify task's
  finding, so in a store `tools/migrate-request-cause.mjs` has not run on, an old `decompose` or
  `premise_mismatch` route replays as a finding.
- `shortOpen` (`spec.mjs`) opens a gate short of a gap on text the closing review did not read only
  when every disposition after that review carries the spec's current `hash`, which
  `recordDisposition` (`lib/approval.mjs`) stamps. A disposition written without it keeps that gate
  shut.

## DEPENDENCIES

- lib — tree, ledger, locks, integration, measure, verify, verdict, gotchas, and `brief.mjs` for a
  leaf's thread brief and `guidanceOf`.
- lib/programs — `execute.mjs` and `execute/` are the callers; `lib/boundary.mjs` and
  `lib/adopt.mjs` read only `openExecutions`.
