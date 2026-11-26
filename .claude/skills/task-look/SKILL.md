---
name: task-look
description: Second look of a backlog task. A fresh session after the first passing Check looks outside the plan, reports side issues and edits nothing; a defect inside the task reopens a Check.
argument-hint: <FIX-ID>
disable-model-invocation: true
---

The requirement is the backlog entry `### $ARGUMENTS ` in `doc-temp/pet-task-backlog.md`, with any **Amended** paragraph taking precedence. Don't read the plan, the analysis or diagnosis report, or the earlier reports in `doc-temp/tasks/$ARGUMENTS/`, except the table step 3 names. Edit nothing, in the repo or outside it; your one file is `doc-temp/tasks/$ARGUMENTS/look.md`, and you add to the run's records only with `--record`. Run the steps in order; each step's instruction covers that step only.

If an edit is refused, tell the owner what was refused and why, and stop. Never make the same change through another tool.

**Decisions.** When you would ask the owner with the multi question tool, take the option marked Recommended yourself, unless no option is clearly Recommended or the question is about scope or process. Scope or process means: widening or narrowing the Deliverable; waiving or changing the Done when; skipping a check the Done when requires; splitting or combining commits; optional extras; changelog entries; where to record a finding; an item the backlog entry leaves open (**Open:**); anything about the workflow itself. Record each decision in your report's `## Decisions taken` table (question | kind | choice | why). A decision you take has the kind `routine`; before writing it, check it isn't one of the classes above. A question you ask has its class as the kind and `yours: <answer>` as the choice. Ask the owner only for the rest. This overrides "Use the multi question tool for any clarifications" in the instructions below.

**Side issues.** A side issue is any defect or risk you notice outside this task's Deliverable, in the repo or in the dev tools it runs on (Metro, Gradle, the emulator, git and its hooks, pnpm, Claude Code). Record each one when you notice it: `node scripts/task-next.mjs $ARGUMENTS --record side-issue "<the problem, on one line>" --evidence "<a file and line, a command and its output line, or a reproduction>"`. Mention a side issue in your report only after recording it, with its id (`S<n>`): a later session reads all of your report and records anything you left unrecorded. Don't fix a side issue in this run, and don't leave one out because it falls outside the Done when or looks minor: whether to file it is the owner's call. If a side issue an earlier phase recorded turns out to be inside the Deliverable, it is part of the task, not a side issue: a Check fixes it, then runs `node scripts/task-next.mjs $ARGUMENTS --answer <id> fixed "<what changed>"`. Record each change you made that `git status` can't show: `node scripts/task-next.mjs $ARGUMENTS --record outside-git "<the change>" --undo "<how to undo it>"`. That covers local git config, files under ignored paths, installs, tool settings, Claude Code memory files (`~/.claude/projects/*/memory/`), and files, settings or app data on the emulator. Leave out `doc-temp/` and build outputs the project's own commands regenerate (`android/**/build/`, `android/.gradle/`, `android/.kotlin/`, `android/app/.cxx/`, `coverage/`, Metro's cache). In your report, `## Side issues` and `## Outside git` each hold one line and nothing else: `Recorded` when you recorded at least one item of that kind in this session, `None` when you recorded none. `task-next.mjs` stops the phase when a section holds anything else, or says `Recorded` with nothing recorded. `node scripts/task-next.mjs $ARGUMENTS --findings` lists what is recorded.

## 1. Devices

**Devices.** Run `node scripts/task-next.mjs $ARGUMENTS --needs-device`. If it prints `device: no` (with or without a reason), skip the emulator test (the instruction below to run it doesn't apply), record why in the report, and don't ask the owner. If it prints `device: yes`, run `node scripts/dev-services.mjs ensure`, and also `node scripts/dev-services.mjs ensure metro --restart` when the change touches `metro.config.js` or `babel.config.js`. On exit 3, ask the owner to restart 8081. On exit 1 or 2, end the report with `RESULT: BLOCKED`, with its output on the line above. Never start the emulator or Metro any other way. After an emulator test passes, run `node scripts/task-next.mjs $ARGUMENTS --device-passed`. During the emulator test, record anything odd you see around the change as a side issue: a crash, an error or warning from the app in logcat, a layout or text problem, or behaviour that differs from the README or the entry. Before finishing, delete the files you pushed to the emulator and undo settings you changed; never clear or wipe the app's data or the AVD. Record app data the test created, and anything you couldn't undo, with `--record outside-git`.

## 2. Look outside the plan

Run a fresh analysis. Read the backlog entry and the change (`git diff` and `git status`). I want to find what the change's own verification would miss: every sibling site that shares the change's pattern (even if not yet failing), the code the change relies on and the code that relies on it, and the files and commands around it (tests, docs, scripts, config). Analyse each individually. Do not edit anything. I want to make all shots.

Run the emulator test as well.
No physical runs as of now

## 3. Audit the passing Check

Read every `routine` row in the `## Decisions taken` table of the highest-numbered `check-<n>.md`. Any whose question is scope or process under the list above goes to the owner now, with its recorded choice as the Recommended option. Record the answer as a row with that class as its kind. An answer that differs from the recorded choice is an in-task defect.

## 4. Classify

A defect inside the task's Deliverable is an in-task defect: record it with `node scripts/task-next.mjs $ARGUMENTS --record defect "<the defect, on one line>" --evidence "<…>"`. Everything else you found is a side issue.

## 5. Finish

Write `doc-temp/tasks/$ARGUMENTS/look.md` with your analysis and its `## Decisions taken`, `## In-task defects`, `## Side issues` and `## Outside git` sections. `## In-task defects` holds `Recorded` when you recorded an in-task defect and `None` when you didn't. `## Side issues` and `## Outside git` follow the **Side issues.** rule. `## Decisions taken` holds `None` when it has nothing. Its last line is `RESULT: OK` when you recorded no in-task defect, `RESULT: REOPEN` when you did, or `RESULT: BLOCKED` with the reason on the line above it; `task-next.mjs` reopens a Check for any open in-task defect, whatever the last line says. Run `node scripts/task-next.mjs $ARGUMENTS --done look`, and end your reply with its last line. If it stops the task naming a section of `look.md`, fix that section and run `--done look` again.
