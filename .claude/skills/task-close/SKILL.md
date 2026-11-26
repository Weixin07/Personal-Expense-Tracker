---
name: task-close
description: Close phase of a backlog task. Answers the recorded side issues against the backlog, collects the decisions, sweeps comments, drafts a commit message for the owner, then asks where to record each side issue left unanswered; it never commits.
argument-hint: <FIX-ID>
disable-model-invocation: true
---

The task is the backlog entry `### $ARGUMENTS ` in `doc-temp/pet-task-backlog.md`. Run the steps in order; each step's instruction covers that step only.

If an edit is refused, tell the owner what was refused and why, and stop. Never make the same change through another tool.

**Decisions.** When you would ask the owner with the multi question tool, take the option marked Recommended yourself, unless no option is clearly Recommended or the question is about scope or process. Scope or process means: widening or narrowing the Deliverable; waiving or changing the Done when; skipping a check the Done when requires; splitting or combining commits; optional extras; changelog entries; where to record a finding; an item the backlog entry leaves open (**Open:**); anything about the workflow itself. Record each decision in your report's `## Decisions taken` table (question | kind | choice | why). A decision you take has the kind `routine`; before writing it, check it isn't one of the classes above. A question you ask has its class as the kind and `yours: <answer>` as the choice. Ask the owner only for the rest. This overrides "Use the multi question tool for any clarifications" in the instructions below.

**Side issues.** A problem you notice outside the change in any step is a side issue, not a blocker: record it with `node scripts/task-next.mjs $ARGUMENTS --record side-issue "<the problem, on one line>" --evidence "<…>"`, answer it as in step 1, and carry on. Record a change you made that `git status` can't show with `node scripts/task-next.mjs $ARGUMENTS --record outside-git "<the change>" --undo "<how to undo it>"`.

## 1. Side issues found

Run `node scripts/task-next.mjs $ARGUMENTS --findings`. It lists every side issue, in-task defect and change outside git recorded in this run, with its id and any answer.

Read all of `look.md`, of each `look-<k>.md` and of the highest-numbered `check-<n>.md`, the reports no later phase reads, for any problem outside the task it mentions, whether it dismissed it ("not a gap", "recorded here only", "left alone", "out of scope") or only noted it. Record each one the list doesn't hold as a side issue, citing the file and line as its evidence, then run `node scripts/task-next.mjs $ARGUMENTS --audited <file>` for each. If `--done close` names another report as unread, read and audit it the same way.

For each unanswered side issue, search the `### ` entries of `doc-temp/pet-task-backlog.md` and the rows of `doc-temp/tasks/side-issues-noted.md`. An entry covers a side issue when its Deliverable, once done, would remove it. Answer `node scripts/task-next.mjs $ARGUMENTS --answer <id> covered FIX-<n>` when an open or `⏸ HELD` entry covers it, `closed FIX-<n>` when a `✅ CLOSED` entry covers it, and `same <id>` when another record is the same problem (the same defect at the same site, or the same risk from the same cause). Leave it unanswered when nothing covers it, including when a `✅ DONE` entry covers it (the problem is back: title the draft "… again after FIX-<n>"). `task-next.mjs` refuses an answer whose entry doesn't match it, and says why.

For each side issue still unanswered, draft one entry under `## Drafted backlog entries`, and none for anything else, after a line `Draft for <id>:`, in the form of its neighbours: `### FIX-? — <title>`, then one paragraph starting `Found by <phase> running $ARGUMENTS (<date>).` with the evidence, then **Deliverable:**, **Docs:** and **Done when:** as far as they are known, and **Open:** for the rest. When the noted log has the same problem, end the paragraph with `Noted <k>× before: <task> <date>, ….` Name any related entry that doesn't cover it. Use no fenced code blocks in the drafts.

Then run `--findings` again and paste its whole output under `## Side issues found` in `close.md`. Paste it after your last record or answer in this step: `--done close` refuses a `## Side issues found` that differs from what `--findings` prints then. Write `Recorded` under `## Outside git` in `close.md` when you recorded a change outside git in this session, and `None` otherwise.

## 2. Decisions taken for you

Read every `routine` row in the `## Decisions taken` tables of `look.md`, of each `look-<k>.md` and of each `check-<n>.md` whose session `doc-temp/tasks/$ARGUMENTS/state.json` lists after the first look's (Checks a REOPEN started). Any whose question is scope or process under the list above goes to the owner now, with its recorded choice as the Recommended option; record the answer as a row with that class as its kind. If an answer differs from the recorded choice, don't draft a message: end `close.md` with the answer on one line and `RESULT: BLOCKED` on the next, run `node scripts/task-next.mjs $ARGUMENTS --done close`, and wait for the owner.

Copy every row of the `## Decisions taken` tables in `build.md`, each `check-<n>.md`, each `look-<k>.md` and `look.md`, and your own decisions from this and later steps with the phase `close` (close.md has no `## Decisions taken` of its own), into one table (phase | question | kind | choice | why) under the heading `## Decisions taken for you` in `doc-temp/tasks/$ARGUMENTS/close.md`, above the commit message, listing rows whose question starts with `Plan change:` first. If there are none, write `None` under the heading.

## 3. Sweep

understand that if it is already clean enough, LET ME KNOW instead of proceeding. INSTRUCTION: Run a fresh sweep for comments that violate the project comment policy in CLAUDE.md — every comment must pass both core tests (DURABILITY and NON-REDUNDANCY) and fall within the six ALLOWED types (contract/interface docs, why-rationale for a future reader, warnings/invariants, domain/environment knowledge, actionable TODO/FIXME with trigger+action, durable external references) while matching none of the six DENIED anti-types (ticket/plan-doc citations, internal short-codes, history/change narration, justification-by-precedent, redundant restatement/commented-out code, implementation-rationale/decision-defense). Remove or rewrite anything outside the allowlist or matching the denylist; when a comment mixes a forbidden part with a genuine contract/why/domain explanation, strip only the forbidden part and keep the rest. Cover all file types (.ts, .tsx, .js, .mjs, .json, .sql, .sh, .yml, .d.ts, config), not just one language. Scope: only the files changed in this implementation (the files `git status` lists).

If the sweep shows a problem that is not a comment fix (a deviation from the plan, a bug, or a missing piece), don't draft a message. End `doc-temp/tasks/$ARGUMENTS/close.md` with the problem on one line and `RESULT: BLOCKED` on the next, run `node scripts/task-next.mjs $ARGUMENTS --done close`, and wait for the owner in this session. A problem the sweep sees outside the change is a side issue, not a blocker: record it under the **Side issues.** rule above and carry on.

## 4. Commit check

Run `node scripts/task-next.mjs $ARGUMENTS --commit-check`. It runs the pre-commit hook over the whole change the way the owner's commit will. On exit 1 or 2, don't draft a message: put its output under `## Commit check` in `doc-temp/tasks/$ARGUMENTS/close.md`, end the file with its first line and `RESULT: BLOCKED` on the next, run `node scripts/task-next.mjs $ARGUMENTS --done close`, and wait for the owner in this session.

## 5. Commit message

Review the past 20 git messages, mimic the tone & style, provide me 1 for the current file changes (git diff)

The message is a subject line, a blank line, then the body. Put it under `## Commit message`, in one fenced block.

## 6. Finish

Write `doc-temp/tasks/$ARGUMENTS/close.md` with these sections in this order: `## Side issues found`, `## Drafted backlog entries`, `## Outside git`, `## Decisions taken for you`, `## Sweep`, `## Commit check` (the commit check's line) and `## Commit message` (one fenced block), and no other headings, ending with the line `RESULT: OK`, or `RESULT: BLOCKED` with the reason on the line above it. Run `node scripts/task-next.mjs $ARGUMENTS --done close`, and end your reply with its last line. If it stops the task naming `close.md`, fix what it names (paste `--findings` again when it names `## Side issues found`, and audit any report it names as unread) and run `--done close` again.

## 7. Where to record

After `--done close`, whether it printed awaiting commit or a stop: run `node scripts/task-next.mjs $ARGUMENTS --findings`, and for each unanswered side issue ask the owner where to record it with the multi question tool, one question per side issue, at most four per call. Options: `File as drafted`, `Note only`, and `Cite FIX-<n>` when its draft names a related entry. Mark `File as drafted` Recommended when the side issue can break or corrupt the app, user data, the build, tests, CI or the task workflow, when the problem is back after a `✅ DONE` entry, or when its draft says it was noted before; otherwise mark `Note only` Recommended. Never mark `Cite` Recommended.

For each answer:

- `File as drafted`: append the draft, without its `Draft for <id>:` line, to `doc-temp/pet-task-backlog.md` with the next free number (one more than the highest `FIX-<n>` in the file), directly after the highest-numbered FIX entry's last paragraph and before the next `### ` heading or `---`, then run `node scripts/task-next.mjs $ARGUMENTS --answer <id> filed FIX-<n>`.
- `Note only`: run `node scripts/task-next.mjs $ARGUMENTS --answer <id> noted`; it adds the row to `doc-temp/tasks/side-issues-noted.md`.
- `Cite FIX-<n>`: run `node scripts/task-next.mjs $ARGUMENTS --answer <id> cites FIX-<n>`.

Add one row per answer to `## Decisions taken for you` (`close` | where to record <id> | where to record a finding | yours: <answer> | —). Then wait for the owner. Don't commit.
