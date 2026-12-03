# Count words

## Intent

Count the words of a text, say the count in a sentence, and report both.

Success criteria:

- count of 'a b' is 2 — check: `node --test test/count-test.mjs`
- summary of 'a b' is '2 words' — check: `node --test test/summary-test.mjs`
- the report prints its banner — check: `node check.mjs banner`

## Decisions

| id | decision | why |
|---|---|---|
| D1 | `count(text)` in `src/count.mjs` returns how many words `words` finds. | rule R1: The report needs a number. |
| D2 | `summary(text)` in `src/summary.mjs` returns `<n> words`. | rule R1: The report says the count in a sentence. |

## Design

`count` and `summary` are pure functions over `words`. The count is built as a triad, since every later report
reads it; the summary is a plain tdd task; the report is a folder the planner writes once the summary is in.

## Plan

- **count-red** — task · realises: D1 · goal: G1 · rigor: tdd-triad · role: red · expects: test/count-test.mjs
  Write the tests of count
  - [ ] count of 'a b' is 2 — check: `node --test test/count-test.mjs`
- **count-green** — task · realises: D1 · goal: G1 · after: count-red · rigor: tdd-triad · role: green · expects: src/count.mjs
  Make count pass its tests
  - [ ] count of 'a b' is 2 — check: `node --test test/count-test.mjs`
- **count-audit** — task · realises: D1 · goal: G1 · after: count-green · rigor: tdd-triad · role: audit
  Audit the tests of count
  - [ ] count of 'a b' is 2 — check: `node --test test/count-test.mjs`
- **summary** — task · realises: D2 · goal: G2 · rigor: tdd · expects: src/summary.mjs, test/summary-test.mjs
  Make summary
  - [ ] summary of 'a b' is '2 words' — check: `node --test test/summary-test.mjs`
- **report** — sub-effort · author: planner · goal: G3 · after: summary
  The report folder.
  The planner writes its spec.

## Open questions

## Evidence

None gathered.
