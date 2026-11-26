---
name: task-diagnose
description: Build phase of a backlog task reported as a symptom. Diagnose, plan the fix, settle open questions, implement and verify in this one session, then hand off to a fresh Check session.
argument-hint: <FIX-ID>
disable-model-invocation: true
---

The symptom is the backlog entry `### $ARGUMENTS ` in `doc-temp/pet-task-backlog.md`, with any **Amended** paragraph taking precedence. Every report for this task goes in `doc-temp/tasks/$ARGUMENTS/`. Run the steps in order; each step's instruction covers that step only.

If an edit is refused, tell the owner what was refused and why, and stop. Never make the same change through another tool.

**Decisions.** When you would ask the owner with the multi question tool, take the option marked Recommended yourself, unless no option is clearly Recommended or the question is about scope or process. Scope or process means: widening or narrowing the Deliverable; waiving or changing the Done when; skipping a check the Done when requires; splitting or combining commits; optional extras; changelog entries; where to record a finding; an item the backlog entry leaves open (**Open:**); anything about the workflow itself. Record each decision in your report's `## Decisions taken` table (question | kind | choice | why). A decision you take has the kind `routine`; before writing it, check it isn't one of the classes above. A question you ask has its class as the kind and `yours: <answer>` as the choice. Ask the owner only for the rest. This overrides "Use the multi question tool for any clarifications" in the instructions below.

**Side issues.** A side issue is any defect or risk you notice outside this task's Deliverable, in the repo or in the dev tools it runs on (Metro, Gradle, the emulator, git and its hooks, pnpm, Claude Code). Record each one when you notice it: `node scripts/task-next.mjs $ARGUMENTS --record side-issue "<the problem, on one line>" --evidence "<a file and line, a command and its output line, or a reproduction>"`. Mention a side issue in your report only after recording it, with its id (`S<n>`): a later session reads all of your report and records anything you left unrecorded. Don't fix a side issue in this run, and don't leave one out because it falls outside the Done when or looks minor: whether to file it is the owner's call. If a side issue an earlier phase recorded turns out to be inside the Deliverable, it is part of the task, not a side issue: a Check fixes it, then runs `node scripts/task-next.mjs $ARGUMENTS --answer <id> fixed "<what changed>"`. Record each change you made that `git status` can't show: `node scripts/task-next.mjs $ARGUMENTS --record outside-git "<the change>" --undo "<how to undo it>"`. That covers local git config, files under ignored paths, installs, tool settings, Claude Code memory files (`~/.claude/projects/*/memory/`), and files, settings or app data on the emulator. Leave out `doc-temp/` and build outputs the project's own commands regenerate (`android/**/build/`, `android/.gradle/`, `android/.kotlin/`, `android/app/.cxx/`, `coverage/`, Metro's cache). In your report, `## Side issues` and `## Outside git` each hold one line and nothing else: `Recorded` when you recorded at least one item of that kind in this session, `None` when you recorded none. `task-next.mjs` stops the phase when a section holds anything else, or says `Recorded` with nothing recorded. `node scripts/task-next.mjs $ARGUMENTS --findings` lists what is recorded.

## 1. Diagnose

Run `node scripts/task-next.mjs $ARGUMENTS --begin --diagnose`. Exit 0: go on. Exit 1: show the owner its output and stop. It names the task still in progress, or the run this folder already holds.

INSTRUCTION: Analyse the reported symptom / bug below against the codebase. I want to identify the primary root cause, every contributing factor, and every sibling site that shares the same fault pattern (even if not yet failing). Analyse each suspect surface individually, write out the diagnosis with severity and confidence, and flag any ambiguity in the symptom itself. Save the report in a new md file (name it diagnosis-report.md) in doc-temp/tasks/$ARGUMENTS/. Do not implement the codes. If a layer is ruled out, just state it and justify why. No need to plan anything else. Use the multi question tool for any clarifications. I want to make all shots.

Then: Based on the symptom, what root-cause fix and collateral remediations should be addressed across the codebase, and why? Justify.

Anything you notice outside the Deliverable while analysing is a side issue: record it under the **Side issues.** rule above, and write `Recorded` or `None` under `## Side issues` in the report, on its own.

## 2. Plan

INSTRUCTION: Please plan for the root-cause fix and every collateral remediation identified in the diagnosis report, covering every severity (from lowest to critical) and every affected layer. Suggest with industrial examples, order the plan stop-the-bleed → root-cause → prophylactic sibling-site fixes → regression guard (tests / invariants), and call out backwards-compatibility risk on each step. Save the plan in a new md file (name it diagnosis-imp-plan.md) in doc-temp/tasks/$ARGUMENTS/. Do not implement the codes. Use the multi question tool for any clarifications, and when it offers options always base each suggestion on existing code consistency and industrial best practices, justifying every option with concrete examples. I want to make all shots.

Then: are there any open questions? Settle them under the decisions rule above, asking the owner only the ones it leaves to them. After each round, redo the plan for the latest discussions. Repeat until none remain.

## 3. Edit lock

Run `node scripts/task-next.mjs $ARGUMENTS --lock`.

- Exit 0: go on.
- Exit 1: show the owner its output and stop. It names the task still in progress, or the changes no task holds.

## 4. Implement

Please implement accordingly to the plan (doc-temp/tasks/$ARGUMENTS/diagnosis-imp-plan.md).

## 5. Verify

**Devices.** Run `node scripts/task-next.mjs $ARGUMENTS --needs-device`. If it prints `device: no` (with or without a reason), or the plan decided against a device run, skip the emulator test (the instruction below to run it doesn't apply), record why in the report, and don't ask the owner. If it prints `device: yes`, run `node scripts/dev-services.mjs ensure`, and also `node scripts/dev-services.mjs ensure metro --restart` when the change touches `metro.config.js` or `babel.config.js`. On exit 3, ask the owner to restart 8081. On exit 1 or 2, end the report with `RESULT: BLOCKED`, with its output on the line above. Never start the emulator or Metro any other way. After an emulator test passes, run `node scripts/task-next.mjs $ARGUMENTS --device-passed`. During the emulator test, record anything odd you see around the change as a side issue: a crash, an error or warning from the app in logcat, a layout or text problem, or behaviour that differs from the README or the entry. Before finishing, delete the files you pushed to the emulator and undo settings you changed; never clear or wipe the app's data or the AVD. Record app data the test created, and anything you couldn't undo, with `--record outside-git`.

Run a fresh analysis.
You may stop with no changes, if there is no deviations from the plan found (and that includes deviations with reasoning)
DO NOT ADD COMMENTS

Verify that every fix landed, the original symptom no longer reproduces, and no sibling site was missed. Confirm no unrelated behaviour regressed. Justify and reference from doc-temp/tasks/$ARGUMENTS/diagnosis-imp-plan.md.

Run the emulator test as well.
No physical runs as of now

Fix what it finds as the plan says, then run this verify again, until a run finds nothing to fix. Record each run in `doc-temp/tasks/$ARGUMENTS/build.md`.

## 6. Finish

Put your `## Decisions taken`, `## Side issues` and `## Outside git` sections in `doc-temp/tasks/$ARGUMENTS/build.md`: `## Side issues` and `## Outside git` under the **Side issues.** rule, and `None` under `## Decisions taken` when it has nothing. End `build.md` with the line `RESULT: OK`, or `RESULT: BLOCKED` with the reason on the line above it. `--done build` also needs `diagnosis-report.md` and `diagnosis-imp-plan.md` under those names, and no file in the folder that the workflow doesn't read. Run `node scripts/task-next.mjs $ARGUMENTS --done build`, and end your reply with its last line. If it stops the task naming a section of `build.md`, fix that section and run `--done build` again.
