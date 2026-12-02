# CLAUDE.md — agentics

Guidance for Claude Code when working in this repository.

## What this is

A Claude Code plugin for designing, investigating and building changes in any codebase. All work
is **one execution tree**: an effort is a subtree of `design`, `composite`, `group` and `leaf`
nodes, decomposed until every leaf is atomic, executed by readiness in framework-owned worktrees,
reviewed by rigor, merged by composite, and landed into the user's branch only on their go.
Orchestration is code: programs in `lib/programs/` read and write the store themselves and start
every agent through one runner (`lib/runner.mjs`), which launches a headless Claude Code session
per dispatch. The design — the whole system — is `docs/DESIGN.md`. Read its **Laws** and
**Principles** before changing anything: they bind every change, and each law names the mechanism
that enforces it.

Run the checks with:

    node tools/lint.mjs && node tools/suite.mjs

`node tools/suite.mjs --fast` runs only `test/fast/`, the tests that spawn no process, in about a
second; the script reruns a failed run's failures before calling any of them red.

## Rules for changing this repository

- **Redesign, never work around.** When a limit — a host's behaviour, a transport, a contract, a
  tool's shape — gets in the way, change the design so the limit stops mattering. Never add a
  mechanism whose only job is to squeeze past it.
- **Code does what is deterministic; models only judge** (P2,
  `docs/DESIGN.md#p2--code-does-what-is-deterministic-models-only-judge`). Code moves bytes between
  programs: a brief goes into a prompt, a result comes back in a return, and no model carries
  another program's output. A name a model types is resolved or refused (`resolveHandle`). A command
  a skill's session runs holds only handles — paths, ids, shas, digests, enums and counts: no
  encoded token, no stdin or heredoc body, no `printf`, no pipe into a lib CLI; data a lib CLI needs
  is a file the session wrote with its own Write tool (`skill-handles`).
- **No agent rules on its own work** (L3). A producer declares, a judge rules per unit, code
  combines. Never give a producer's or searcher's return schema a ruling field.
- **Docs land with the code, in the same commit series.** A behaviour-changing change is not
  done until `docs/DESIGN.md` says what the code now does. Role files and skill texts count as
  code. The design carries no history and no links to documents that no longer exist, and
  `test/fast/design-doc.test.mjs` fails on a pointer whose heading is gone.
- **Data contracts are registered in `docs/DESIGN.md#data-contracts`**, each with its owner and
  every place it is restated; a change to a field list edits every copy the entry names, in the same
  commit series. A change to a role's `tools:` or `commands:` edits
  `test/fast/role-allowlists.test.mjs` in the same commit.
- **Capability is the role's tool list plus the permissions the runner computes. There are no
  hooks, and there will be none** (plugin hooks fire in every session on the machine). The
  runner confines every agent to its worktree, its paths and its commands; what it cannot
  prevent, it detects.
- **Runtime text holds instructions and contracts; reasons live in DESIGN.md.** Every skill and role
  file has a size budget in `tools/budgets.json`, enforced by the `size-budget` lint rule. A budget
  binds: text that needs room makes it by cutting a clause elsewhere in the same file, never by
  raising the number. Raise one only for a new duty the file did not have, and say which in the commit.
- **A format change ships a one-shot migration script, never a permanent second reader**
  (`tools/migrate-*.mjs`).
- `docs/superpowers/` is gitignored scratch for the vf-superpowers planning skills; nothing in
  the repository may point into it.

Whoever decides a dispatch — a program's author, or a session — works to this:

<!-- agentics:verbatim dispatch-economy -->
A dispatch costs context × turns, and every agent pays its own. Tool calls are what make turns;
parallel agents share only the system prompt, so a prompt body handed to four agents is paid four
times; and what an agent returns is re-read on every later turn of the session that dispatched
it.

- Grant tools only where the charge needs the tree. A question answerable from what you hand over
  goes to an agent without tools and comes back in one turn.
- Resolve evidence several agents need once — by script wherever that is deterministic — and hand
  each agent the excerpts inline: never a path to go and read, never a whole source file.
- Prefer fewer agents with disjoint charges. Split by head only where independence is the point,
  and say that it is.
- Ask for a typed return on a fixed shape. Narrative is context you pay for until the session
  ends.
- To check a change, re-dispatch narrowed to what changed and name the narrowing in coverage.
  Never re-run the whole pass.
<!-- /agentics:verbatim -->

Where this plugin needs shared ground it is code — `lib/citations.mjs`, the search's per-round brief
(`lib/briefs/search.mjs`), the brief assembled by `lib/brief.mjs` — never a sentence asking a model
to arrange it.

## Versioning

The version lives only in `.claude-plugin/plugin.json`. The plugin ships through the `vanillafairy`
marketplace (VanillaFairy/agentic-plugins), which points at this repository on GitHub and carries
no version of its own for it: a push to the default branch is the release. Verify with:

    claude plugin validate .

## Standing requirements

Stated by the user 2026-08-27; every proposed improvement to this plugin must serve at least
one.

1. **Configurable intelligence per task.** Intelligence is set per task, not per run: code picks
   each task's tier before it runs, from what its plan entry says about it. A failed fix round
   raises it one step. A judge's tier is lowered only by a replay. The user sets the level once,
   and a tier they name stands.
2. **Completion is mandatory.** If a task is set, it must be done, regardless of cost. This is
   L1 in `docs/DESIGN.md#laws`, mechanically enforced by the rules in the table below.
3. **Minimize cost within the chosen level.** Given the selected intelligence level, any
   available cost reduction must be taken. Cheap where cheap suffices.
4. **Judge the effort's shape.** Development tasks differ: some need strict red-green-refactor
   TDD, some are simple tasks, some are in between. The system must judge which shape a piece
   of work needs. Applies mostly to leaves (see `docs/DESIGN.md#rigor`).
5. **Maximum resumability.** Detect early when a session limit is likely to be hit — never
   start lengthy work that is doomed to be killed; split it into smaller steps. See
   `docs/DESIGN.md#resume-and-checkpoints` for the current resume design.
6. **Deterministic → script.** If something is deterministic, it must be done as a script, not
   a model. Model calls are reserved for judgment.

---

## Which mechanism enforces which law

The laws themselves are in `docs/DESIGN.md#laws`.

| Law | Enforced by |
|---|---|
| L1 — honest state | `tools/rules/coverage-block.mjs`, which requires a coverage block in every program's `resultOf`; `coverageOf` in `lib/programs/common.mjs`; `unaccountedOf` in `lib/integration.mjs`, which preflight applies to every integration branch in scope, stopping at `outside_work`; `searchCoverage` in `lib/programs/search/consume.mjs`, a search's coverage from its status and journal; `resolveHandle` in `lib/store.mjs`, through which `lib/run.mjs` resolves every effort, folder, run and file argument (a ref is resolved by git or refused) and every session CLI its `--folder` (`folderFlag`); status derived on read |
| L2 — states end work, counts don't | `tools/rules/no-turn-caps.mjs`, over the programs, the execute program's units (`lib/programs/execute/`), `lib/search/`, `lib/run.mjs`, skills and roles; `tools/rules/no-loop-bounds.mjs`, over the programs, `lib/search/` and `lib/run.mjs`, with the loop guard's `STALL_WINDOW` as `no-loop-bounds`' one exemption; the convergence predicates in `lib/verdict.mjs`; `sendBack` in `lib/boundaries/loop-guard.mjs`, the one builder of a message that hands a producer more work, held to it by `tools/rules/send-back-guard.mjs`; the loop guard in `lib/search/server.mjs`; `askAfter` and `rulingDue` in `lib/programs/converge.mjs`, which schedule a convergence ruling, the latter over a leaf's `producerLoop`; the runner's host-stop classes, waited out by `dispatch` in `lib/programs/common.mjs`; the runner's `budget` class |
| L3 — separate judges | the role kinds in `lib/roles.mjs`; `judgeAllowed` and `dispatchJudge` in `lib/programs/common.mjs`; `tools/rules/no-self-verdict.mjs`, which bars verdict-named booleans and ruling fields from producer and searcher schemas and requires a judge's per-unit rulings; `verdictOf` in `lib/verdict.mjs` |
| L4 — the user owns decisions and their branch | `verifyAnswer` and `confirmAct` in `lib/host.mjs`, called by `approveAct` in `lib/approval.mjs`, `landAct` and `adoptAct` in `lib/boundary.mjs`; `answerTo` in `lib/host.mjs`, through which `lib/answers.mjs` records the user's answer in their words; `userBound` and `respecSettle` in `lib/respec.mjs`, under which each of the user's choices a changed spec makes is approved only on a recorded answer; `decisionProblems` in `lib/tree.mjs`; the runner's confinement and its watch on the user's checkout, and `measure`'s watch around every check in `lib/measure.mjs`; the role-rule permissions (`rolePermissions` in `lib/permissions.mjs`) and the series' `role-breach` in `lib/commit-series.mjs`, which leave the store and other worktrees alone; `declare` in `tools/migrate-design-cites.mjs`, which carries an approval only over a `cites` declaration that leaves every brief the same; the `review` program's snapshot, which leaves the user's tree, index and stash untouched; `lib/verify.mjs`'s linked-worktree refusal; `land`'s refusals |
| P2 — code does what is deterministic; models only judge | `tools/rules/skill-handles.mjs` (a skill's command carries handles only); `tools/rules/prompt-origin.mjs` (a prompt is built only by `lib/brief.mjs`, `lib/briefs/` and `renderMessage`); `tools/rules/no-skill-agents.mjs` (only the runner starts an agent, but `self-improve`'s fix agent on the plugin itself); `resolveHandle` in `lib/store.mjs` |
| P4 — everything earns its place | `test/fast/liveness.test.mjs`; `tools/rules/size-budget.mjs`; `tools/rules/static-counts.mjs`, which holds `lib/`'s dispatch sites and kinds of stop against `tools/counts.json` and asks a leaving one to name what next catches its defects |

## Build

    node tools/lint.mjs && node tools/suite.mjs
    node tools/suite.mjs --fast
    node --test test/[fast/]<file>.test.mjs
    claude plugin validate .

`node --test "test/**/*.test.mjs"` runs everything without the rerun; bare `node --test` also loads
the harness modules. A test that spawns a process belongs outside `test/fast/`; the `fast-tier` lint
rule fails it there, and a preload that makes process creation throw fails it at run time.

## Architecture

- `lib/` — deterministic modules and CLIs: the store, tree, ledger, compile, verify, measure,
  runner, host, permissions, contention and conversation modules, and the session's calls in `lib/boundary.mjs`
  (land, adopt, retry, note, accept) (`lib/INDEX.md`)
- `lib/boundaries/` — the boundaries an execution calls in-process: preflight, schedule and
  postflight, leaf-open, leaf-close, leaf-review, merge-batch, the judge's close and the suite gate, folder-review and
  rule-close, and the autonomous review's, over one records core (`lib/boundaries/INDEX.md`)
- `lib/search/` — what a search is made of: the query dialect, the tree tools, the tool server and the
  pinned tree
- `lib/programs/` — the programs that orchestrate, started by `lib/run.mjs`; the execute
  program's units (a leaf, a planner's folder, the integration units) in `lib/programs/execute/`,
  the search loop in `lib/programs/search/` (`lib/programs/INDEX.md`)
- `lib/briefs/` — the prompts the programs build, one file per program (`execute.mjs` the
  execution's reviewers, rulers, planner and investigator, `respec.mjs` a ruling's; a leaf round's
  thread brief is `lib/brief.mjs`'s) (`lib/briefs/INDEX.md`)
- `roles/` — agent roles: instructions, tools and kind, read by the runner alone (`docs/kb/roles.md`)
- `skills/` — user entry points: design, develop, task, investigate, next (`docs/kb/skills.md`)
- `tools/` — lint, its rules, size budgets, one-shot migrations (`tools/INDEX.md`)
- `test/` — the `node --test` suite; `test/fast/harness/` holds the spawn-free harness (the scripted
  runner and the no-spawn preload), `test/harness/` the fake CLI and the real-git rigs
  (`test/harness/INDEX.md`)

## Knowledge base

Each module in the Architecture map has an index at the path shown there: `INDEX.md` beside the
source, or `docs/kb/<module>.md` where a file in the module's folder would load as runtime text.
An index holds what the code and `docs/DESIGN.md` cannot say: couplings, fences, what a change
breaks elsewhere. It never repeats what a signature or a header comment already states.

- `docs/kb/CONVENTIONS.md` — lib file idioms, CLI exit codes, what to touch when adding a role/program/record/message/skill/rule.
- `docs/kb/GOTCHAS.md` — copies that must move together, plugin cache, detached runs, branch naming.
- `docs/kb/BUILD.md` — checks, manifest validation, versioning and distribution.
- `docs/kb/TESTING.md` — running tests, the directory-argument trap, the spawn-free tier.

The KB is a routing aid that bottoms out in source. For exact constants, enumerations or
sequences, read the source. The KB carries no counts.

The KB is refreshed once per finished effort, never inside the commits that build it; until then,
where it disagrees with source, source wins. When an effort is complete, run `/kb:update` with no
argument, which commits its result separately.
