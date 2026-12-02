# tools

## PURPOSE

`lint.mjs` and its rules in `tools/rules/` check the form of the plugin's source (programs,
boundaries, schemas, roles, skills and the fast test tier) against the Laws and Principles.
`suite.mjs` runs the tests and reruns failures before calling anything red. `budgets.json` sizes
each role and skill file. A format change ships its one-shot migration of on-disk state here as
`migrate-<what>.mjs`.

## KEY ABSTRACTIONS

- A rule is `id` (equal to its filename stem), `applies` (a RegExp on the POSIX-relative path) and
  `check(source, filePath)`. `loadRules` validates that shape at import, because a typo'd export
  would otherwise throw a bare `TypeError` on the first file and sink every other rule's run.
  Dropping a file into `tools/rules/` registers it; there is no list, but `liveness` wants its test.
- `applies` is the real coverage boundary. `role-frontmatter` and `size-budget` match `roles/*.md`
  one level deep, and `coverage-block` only the top level of `lib/programs/`, not `execute/`. A file
  a level deeper escapes them. `numbers-table` judges an ALL_CAPS literal const only in
  `lib/programs/` and `lib/boundaries/`, so a new threshold elsewhere in `lib/` passes lint
  unless its author reads it through `num`.
- `static-counts` applies to `tools/counts.json` alone and reads `lib/` itself, so a change that
  adds or drops a dispatch site or a kind of stop fails lint on that file, not on the one changed.
  A site is keyed by file and enclosing function, so renaming the function is a site leaving. Add a
  leaving site's `left` row before `--write`: it rewrites the lists from source, and a site gone
  from both lists and `left` raises no finding.
- Every rule that needs the string and comment blanker carries its own `blankStringsAndComments`,
  because rules stay self-contained. Grep the name and fix every copy.
- `suite.mjs` learns which tests failed only from the JSON lines `suite-reporter.mjs` appends to the
  file `AGENTICS_TEST_FAILURES` names, never by parsing the human report. One reporter does both jobs
  because two trigger node's listener-leak warning on the rerun.

## CONCURRENCY MODEL

Lint is synchronous. `suite.mjs` runs `node --test` at `DEFAULT_CONCURRENCY`, half the logical
cores, then reruns only the files with a failed test at `RERUN_CONCURRENCY`. The slow tier is bound
by process starts, so raising the count slows each file about as much as it gains (method: the full
suite timed at 8, 16 and 24 on 32 threads; another user's session on the same machine moves every
figure, so re-measure on an idle machine, do not carry forward). `node --test` sorts the files it
is given, so no order passed to it can start the long files first.

## RESOURCE LIFECYCLE

`suite.mjs` keeps its rerun state and failure files in one `mkdtemp` directory per invocation,
removed in its `finally`.

## INVARIANTS & GOTCHAS

- `SKIP_DIRS` (`.git`, `node_modules`, `docs`) is matched by basename at every depth, so a runtime
  directory named `docs` anywhere is never linted. A directory named `test` is linted only in its
  `fast` child (`TEST_LINTED`), because the rest holds the lint's own deliberately bad fixtures.
- An empty rule set throws rather than report no findings. A clean run still proves only that the
  rules whose `applies` matched found nothing; a new kind of file needs a rule that reaches it.
- The blanker closes a string at the next identical quote with no nesting awareness. A backtick
  inside `${...}`, or a quote inside a regex literal (`/can't/`), makes the rest of the file read as
  a string and yields nonsense findings. Hoist such a pattern into `new RegExp('...')`.
- `line: 0` in a finding means the whole file, not line 1. A renderer must not clamp it.
- `size-budget` reports a file missing from `budgets.json`, so a new role or skill file needs its
  budget line in the same change.
- `fast-tier` reads imports only. A `lib/` module that spawns when called is caught at run time by
  `test/fast/harness/no-spawn.mjs`, which `suite.mjs --fast` preloads; a bare `node --test` over
  `test/fast/` skips that check.
- A migration keeps its own copy of a table it applies (`VOIDS` in `migrate-to-3.mjs`), frozen at
  what the old records meant. That copy is not drift to fix: importing `lib/keys.mjs`'s table would
  give old records a meaning they never had, such as a read voided by a drift park's old retry.

## DEPENDENCIES

- lib — `role-frontmatter` takes `ROLE_NAMES`, `ROLE_KINDS` and `SCHEMAS` from `lib/roles.mjs` and
  `lib/schemas.mjs` rather than keeping lists of its own.
- roles, skills, lib/programs, lib/boundaries, test — what the rules judge.
