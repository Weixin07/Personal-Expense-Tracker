---
name: task-check
description: Check phase of a backlog task. A fresh verify, then whether it solves the problem, fixing in place; a clean check sweeps comments and hands off to the look the first time, otherwise to Close, and a check that changed files hands off to another Check.
argument-hint: <FIX-ID>
disable-model-invocation: true
---

The requirement is the backlog entry `### $ARGUMENTS ` in `doc-temp/pet-task-backlog.md`, with any **Amended** paragraph taking precedence. The plan is `requirement-imp-plan.md` or `diagnosis-imp-plan.md` in `doc-temp/tasks/$ARGUMENTS/`, whichever exists; when it is `diagnosis-imp-plan.md`, this is a diagnosed task. Run the steps in order; each step's instruction covers that step only.

If an edit is refused, tell the owner what was refused and why, and stop. Never make the same change through another tool.

**Decisions.** When you would ask the owner with the multi question tool, take the option marked Recommended yourself, unless no option is clearly Recommended or the question is about scope or process. Scope or process means: widening or narrowing the Deliverable; waiving or changing the Done when; skipping a check the Done when requires; splitting or combining commits; optional extras; changelog entries; where to record a finding; an item the backlog entry leaves open (**Open:**); anything about the workflow itself. Record each decision in your report's `## Decisions taken` table (question | kind | choice | why). A decision you take has the kind `routine`; before writing it, check it isn't one of the classes above. A question you ask has its class as the kind and `yours: <answer>` as the choice. Ask the owner only for the rest. This overrides "Use the multi question tool for any clarifications" in the instructions below.

**Side issues.** A side issue is any defect or risk you notice outside this task's Deliverable, in the repo or in the dev tools it runs on (Metro, Gradle, the emulator, git and its hooks, pnpm, Claude Code). Record each one when you notice it: `node scripts/task-next.mjs $ARGUMENTS --record side-issue "<the problem, on one line>" --evidence "<a file and line, a command and its output line, or a reproduction>"`. Mention a side issue in your report only after recording it, with its id (`S<n>`): a later session reads all of your report and records anything you left unrecorded. Don't fix a side issue in this run, and don't leave one out because it falls outside the Done when or looks minor: whether to file it is the owner's call. If a side issue an earlier phase recorded turns out to be inside the Deliverable, it is part of the task, not a side issue: a Check fixes it, then runs `node scripts/task-next.mjs $ARGUMENTS --answer <id> fixed "<what changed>"`. Record each change you made that `git status` can't show: `node scripts/task-next.mjs $ARGUMENTS --record outside-git "<the change>" --undo "<how to undo it>"`. That covers local git config, files under ignored paths, installs, tool settings, Claude Code memory files (`~/.claude/projects/*/memory/`), and files, settings or app data on the emulator. Leave out `doc-temp/` and build outputs the project's own commands regenerate (`android/**/build/`, `android/.gradle/`, `android/.kotlin/`, `android/app/.cxx/`, `coverage/`, Metro's cache). In your report, `## Side issues` and `## Outside git` each hold one line and nothing else: `Recorded` when you recorded at least one item of that kind in this session, `None` when you recorded none. `task-next.mjs` stops the phase when a section holds anything else, or says `Recorded` with nothing recorded. `node scripts/task-next.mjs $ARGUMENTS --findings` lists what is recorded.

## 1. Devices

**Devices.** Run `node scripts/task-next.mjs $ARGUMENTS --needs-device`. If it prints `device: no` (with or without a reason), or the plan decided against a device run, skip the emulator test (the instruction below to run it doesn't apply), record why in the report, and don't ask the owner. If it prints `device: yes`, run `node scripts/dev-services.mjs ensure`, and also `node scripts/dev-services.mjs ensure metro --restart` when the change touches `metro.config.js` or `babel.config.js`. On exit 3, ask the owner to restart 8081. On exit 1 or 2, end the report with `RESULT: BLOCKED`, with its output on the line above. Never start the emulator or Metro any other way. After an emulator test passes, run `node scripts/task-next.mjs $ARGUMENTS --device-passed`. During the emulator test, record anything odd you see around the change as a side issue: a crash, an error or warning from the app in logcat, a layout or text problem, or behaviour that differs from the README or the entry. Before finishing, delete the files you pushed to the emulator and undo settings you changed; never clear or wipe the app's data or the AVD. Record app data the test created, and anything you couldn't undo, with `--record outside-git`.

## 2. Verify

Run a fresh analysis.
You may stop with no changes, if there is no deviations from the plan found (and that includes deviations with reasoning)
DO NOT ADD COMMENTS

For a task with `requirement-imp-plan.md`: Verify that every requirement item has been met — for each impact surface in the plan, confirm the code landed, the convention was followed, and no unrelated behaviour regressed. Justify and reference from doc-temp/tasks/$ARGUMENTS/requirement-imp-plan.md.

For a diagnosed task: Verify that every fix landed, the original symptom no longer reproduces, and no sibling site was missed. Confirm no unrelated behaviour regressed. Justify and reference from doc-temp/tasks/$ARGUMENTS/diagnosis-imp-plan.md.

Run the emulator test as well.
No physical runs as of now

Run `node scripts/task-next.mjs $ARGUMENTS --findings`. Fix each open in-task defect (a `D` id with no answer) as the plan says, along with what the verify finds, then run `node scripts/task-next.mjs $ARGUMENTS --answer <id> fixed "<what changed>"`. Don't leave one unfixed on your own judgement: if you think one isn't a defect or falls outside the Deliverable, ask the owner (kind `scope`), with your view as the Recommended option. If the owner agrees, run `node scripts/task-next.mjs $ARGUMENTS --answer <id> not-a-defect "yours: <the owner's answer>"`; otherwise fix it. For each record `--findings` shows answered `fixed` by an earlier Check, check that fix yourself. If it holds, run `node scripts/task-next.mjs $ARGUMENTS --answer <id> confirmed "<how you verified it>"`. If it doesn't, run `node scripts/task-next.mjs $ARGUMENTS --answer <id> reopened "<what is still wrong>"` and fix it as an open in-task defect. `--done check` stops a PASSED Check while any fix is unconfirmed.

Fix what it finds as the plan says, then verify again, until a run finds nothing to fix.

## 3. Does it solve the problem?

Once the verify passes:

Make an analysis on whether it actually solves the problem found.
Problem: the backlog entry `### $ARGUMENTS ` above.
For a diagnosed task, also say whether the symptom still reproduces, reproducing it where you can, and whether a sibling site the diagnosis lists was missed.

Don't fix anything this analysis finds yet; step 4 decides it.

## 4. Decide before fixing

Read every `routine` row in `build.md` (Check #1) or in the previous `check-<n>.md` (a later Check). Any whose question is scope or process under the list above goes to the owner now, with its recorded choice as the Recommended option. Record the answer as a row with that class as its kind. If `doc-temp/tasks/$ARGUMENTS/state.json` lists a look's session after the previous Check's, skip this paragraph: the look audited that Check's routine rows, and Close audits the look's and those of every Check after it.

Also read all of `build.md`, the analysis or diagnosis report and the plan (Check #1), or the previous `check-<n>.md` (a later Check), for any problem outside the task it mentions, whether it dismissed it ("not a gap", "recorded here only", "left alone", "out of scope") or only noted it. Record each one `--findings` doesn't list as a side issue, citing the file and line as its evidence. Then run `node scripts/task-next.mjs $ARGUMENTS --audited <file>` for each file you read. `--done check` refuses until each is audited as it now stands: if one changes after you read it, read it again and run `--audited` again.

If anything is not solved, an answer above differs from its recorded choice, or the verify or this analysis left something to decide:

Lets discuss about the open questions. Use the multi question tool for any clarifications, and when it offers options always base each suggestion on existing code consistency and industrial best practices, justifying every option with concrete examples. I want to make all shots.

Decide it under the decisions rule above: take the Recommended fix yourself when it stays inside the task's Deliverable, and record it in `## Decisions taken`; when you redo the plan for it, start that row's question with `Plan change:`. Ask the owner only when the fix would widen scope, change the Done when, or touch process. Then implement only what was decided: redo the plan for the latest discussions, implement it, then verify and analyse again. Record what was deferred as a side issue with `--record side-issue`; Close asks the owner where to record it.

## 5. Sweep or hand back

Run `node scripts/task-next.mjs $ARGUMENTS --unchanged`.

- Exit 0, nothing changed in this session: run the sweep below, then end the report with `RESULT: PASSED`.
- Exit 1, this session changed files: don't sweep; end the report with `RESULT: FIXED`, so a fresh Check verifies the change.

understand that if it is already clean enough, LET ME KNOW instead of proceeding. INSTRUCTION: Run a fresh sweep for comments that violate the project comment policy in CLAUDE.md — every comment must pass both core tests (DURABILITY and NON-REDUNDANCY) and fall within the six ALLOWED types (contract/interface docs, why-rationale for a future reader, warnings/invariants, domain/environment knowledge, actionable TODO/FIXME with trigger+action, durable external references) while matching none of the six DENIED anti-types (ticket/plan-doc citations, internal short-codes, history/change narration, justification-by-precedent, redundant restatement/commented-out code, implementation-rationale/decision-defense). Remove or rewrite anything outside the allowlist or matching the denylist; when a comment mixes a forbidden part with a genuine contract/why/domain explanation, strip only the forbidden part and keep the rest. Cover all file types (.ts, .tsx, .js, .mjs, .json, .sql, .sh, .yml, .d.ts, config), not just one language. Scope: only the files changed in this implementation (the files `git status` lists).

## 6. Finish

Write the report to `doc-temp/tasks/$ARGUMENTS/check-<n>.md`, where `<n>` is this check's number from the session name, with its `## Decisions taken`, `## Side issues` and `## Outside git` sections (`## Side issues` and `## Outside git` under the **Side issues.** rule; `None` under `## Decisions taken` when it has nothing). Its last line is `RESULT: PASSED`, `RESULT: FIXED`, or `RESULT: BLOCKED` with the reason on the line above it. Run `node scripts/task-next.mjs $ARGUMENTS --done check`, and end your reply with its last line. If it stops the task naming a section of your report, or an in-task defect left open, fix that and run `--done check` again.
