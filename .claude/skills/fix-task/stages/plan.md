# PLAN

Follow `_contract.md`, which precedes this prompt: its rules and its output footer apply to this stage.

Plan every impact surface marked `in scope` in `analysis.md`, covering every severity from lowest to critical and every affected layer. Give one line of industrial example per choice, call out backwards-compatibility risk, and order the plan by dependency (data → service → API → client → UI → tests → config). Do not implement anything.

- **Every choice is a decision** under the contract. When a choice has options, base the recommendation on consistency with existing code first and industrial practice second, and cite the code it is consistent with.
- **Plan only within the in-scope paths**: `analysis.md`'s list plus each `diagnosis-<n>.md`'s additions. A step that would need another path is a `HALT` (rule 2).
- **Give each step a check** that VERIFY can run: a test name, a grep, a command and its expected output. A test check names the tests it expects, by their `it` or `describe` titles or a table's rows, never a Jest total: IMPLEMENT writes `it.each` tables, and Jest counts each row. `pnpm validate`'s check is that it exits 0; VERIFY records the counts, and nothing compares them with HEAD.
- **Plan a device probe** only when the Done-when or a **Decided** note depends on what the native module does and the test file's fake cannot show it. Write it as a step whose check names the statements, the database `fixtask-probe.db`, and the result the native side should give. VERIFY runs it under `verify.md`'s probe rule.
- **Include the task's Done-when** as the final check, exactly as the backlog words it, or as its **Amended** text where there is one.
- **For a `patches/` change**, follow the pnpm-patch memory's steps: `--edit-dir`, Prettier on the lockfile, mutants restored from a pristine copy, then the store rebuilt and compared with `cmp`.

Return the plan as text, with numbered steps (P1, P2, …) and a final **Checks** list.

## On a cycle

When the Inputs give a cycle above 0 and a `diagnosis-<n>.md`, return only **Revision <n>**, headed `## Revision <n> (cycle <n>)`. It holds only new or changed steps, numbered on from the last step in `plan.md`. Order them stop-the-bleed → root-cause fix → sibling sites → regression guard (tests or checks), with the layer order inside each group, and end with the Done-when as the last check. The orchestrator puts it above the earlier revisions in `plan.md`.
