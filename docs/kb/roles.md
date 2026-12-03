# roles

## PURPOSE

The agent roles. A file's frontmatter is the role's kind, tools, commands and return schemas; its
body is the system prompt. `lib/roles.mjs` is the only reader, and the runner
hands the body to a headless host session. They are not Claude Code agents, so nothing but a
program can start one. This index lives in `docs/kb/` because `role-frontmatter` and `size-budget`
apply to every `roles/*.md`.

## INVARIANTS & GOTCHAS

- Capability is `tools:` and `commands:` plus the permissions `lib/permissions.mjs` computes:
  `rolePermissions` by `writesOf` for a leaf's producer, `writePermissions` for the planner's spec,
  `readOnlyPermissions` for the rest, the planner's `recompose` and `draft` calls included: its
  `Edit` and `Write` never reach a spec the user wrote. A change to either line
  edits `test/fast/role-allowlists.test.mjs` in the same commit.
- `roleCommands` replaces `<build>`, `<typecheck>` and `<test>` with the effort's established
  commands, and gives an implementer its leaf's criterion checks too. A literal command written in
  `commands:` is granted as written in every repository.
- A role's tier is its row in `TIERS` (`lib/tiers.mjs`), not its file: `role-frontmatter` refuses a
  `model:` or `effort:` key, and `tierOf` throws on a role with no row.
- A new role needs its file, its name in `ROLE_NAMES`, every `schemas:` entry exported by
  `lib/schemas.mjs`, a `tools/budgets.json` line, its `role-allowlists` pin, its row in `TIERS`, and a program that
  dispatches it, or `liveness` fails. `role-frontmatter` rejects any other frontmatter key.
- `<!-- agentics:verbatim <id> -->` blocks tie roles to skills and `docs/DESIGN.md` (`vocabulary` in
  `planner.md`, `severity-ladder` in `reviewer.md`) and to each other (`comment-policy`).
  `severity-ladder` is a different contract from the skills' `design-severity-ladder`, so don't merge
  them. Grep the id and edit every copy (`test/fast/verbatim-blocks.test.mjs`).
- A read counts what the ruler opened only through its `Read` calls (`readUnit` in
  `lib/programs/execute/read.mjs`). A tool added to `ruler.md` that reaches the same files leaves
  what it opened out of the read's key, so a later landing there never asks for a new read.
- A producer's or searcher's schema carries no ruling field (`no-self-verdict`). Role text that asks a
  producer to certify its own work asks for a field nothing accepts.

## DEPENDENCIES

- lib — `roles.mjs` (parse, commands), `tiers.mjs` (tiers), `schemas.mjs` (returns), `permissions.mjs` (permissions),
  `runner.mjs` (the session).
- lib/programs — the only dispatchers; a role's thread, round and owner are the program's choice.
- tools — `role-frontmatter`, `size-budget` and `no-turn-caps` judge these files.
