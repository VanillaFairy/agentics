# Ruling a changed spec

Read when the develop skill's step 4c has edited a spec. Each spec you edited is ruled against
every answer the user recorded since it was last approved, a parent before its child
(`docs/DESIGN.md#a-changed-spec`). The user is never asked to approve a change their answers settle.

Read the effort's `seq` first (`lib/status.mjs list`, as step 3 does). The `rule` program rules
it, started detached and followed with the Monitor tool on
`node "${CLAUDE_PLUGIN_ROOT}/lib/status.mjs" watch --repo . --run <run> --since 0`; on `ended done`
read `result_file`'s `status`; on `stopped: …` start it again; `ended failed` and `launch_failed`
are plugin faults, retried once; a `run_live` refusal names a ruling going: watch it.

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/run.mjs" rule --repo . --detach --effort <e> --folder <id>
```

- `approved` — every unit is unaffected or settled by the user's answers (`by: answer`): approved
  and compiled, its reach spared its parks. Arm step 3's watch on each run its `relaunched` started
  again, from the `seq` read before the rule; start none. Tell the user in one line; ask nothing.
- `needs_user` — `affected` lists what no answer settles, and as `untouched:<spec>#<id>` what an
  answer bears on that the edit left as it was. Make each `fix` in the spec owning the unit, rule
  that spec the same way, then this one again. Ask every `question` left in one `AskUserQuestion`
  call, opened and recorded as step 4c says; carry the answers into the specs they reach and rule
  again. Never ask for approval.
- `compile_refused` — its `problems` name file and line: the fix is an edit, ruled again.
- `refused` — by its `next`: `user_approves`, show the change, then ask and approve as the skill's
  step 2 does and compile as its step 3 does; `fix_spec`, edit what `problems` name;
  `rule_parent_first`, rule the spec `why` names; `rule_it`, rule it again; `shrink_brief`, never
  fixed by ruling again: do what `why` ends on, the user's word on how a spec they wrote is split;
  `planner`, leave it to the run, which reviews and prepares the edit at its next tick; `nothing`: approved.
