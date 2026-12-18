# lib/briefs

## PURPOSE

The prompts the programs build, one file per program. They live apart so that no prompt is
composed inside a program or a boundary, where a command or a path for a model to carry could slip
into it (P2).

## INVARIANTS & GOTCHAS

- Only `lib/briefs/`, `lib/brief.mjs` and `renderMessage` (`lib/conversation.mjs`) build prompt
  text; the `prompt-origin` lint fails a literal prompt in `lib/programs/` or `lib/boundaries/`.
  New prompt text goes here.
- A brief is a pure function of what its program hands it; nothing here imports `node:fs`. The
  program resolves the inputs, the repository's guidance included (`guidanceOf` in
  `lib/brief.mjs`), and passes them in. A brief that read disk would bypass what the program
  checked and drop out of the fast tier.
- `lib/brief.mjs`, outside this folder, is the one brief that reads disk: a leaf round's thread
  brief. Its section digests (`brief_parts`) are what send `brief_changed` to a resumed leaf
  thread, so any change to its output reaches every leaf thread resumed across the change.
- `leafBrief` has an Evidence part only when handed `evidence`: `leafOpen` asks for it for the
  auditor alone, `review` (`programs/execute/leaf.mjs`) for the reviewer's copies. `briefMoved`
  rebuilds with the flag `leafOpen` used, because the part digests differ with and without it; a
  mismatch sends `brief_changed` on every resume of the thread.
- `LADDER` (`probe.mjs`) is a hand copy of the skills' `design-severity-ladder` block, outside the
  markers `test/fast/verbatim-blocks.test.mjs` compares, so nothing fails when the two drift: edit
  both.
- The `key`s of `DELEGATION_AXES` (`probe.mjs`), `delegated-choices` and `premises`, are named in
  `skills/design/SKILL.md`'s rule for settling their findings. Rename one and the session settles
  those findings by the generic rule, with no error.
- A `## ` heading is owned by its exact text in `OWNERS` (`size.mjs`). A heading added or renamed
  without its row is code's, so an oversized one is refused as its builder's defect instead of
  being named to the user or planner who could cut it.
- The root review's brief (`integrationBrief`) asks for claims led by `G<n>:`, the prefix
  `claimState` in `lib/goal.mjs` reads. Change one side and every claim sentence reads `not run`.
- A field a brief asks a role to return must exist in that role's schema (`lib/schemas.mjs`) and be
  read somewhere, or `liveness` fails.

## DEPENDENCIES

- lib/programs — the callers; each program's prompts are in the file of its name, except the `rule`
  program's, which are in `respec.mjs` because `lib/respec.mjs` writes the same ruler brief.
