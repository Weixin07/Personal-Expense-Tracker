---
name: fix-task
description: Run one backlog FIX task unattended, from its gate to "awaiting commit", with a decision log. Only for tasks that pass the gate below. Run in auto mode.
argument-hint: <FIX-ID>
disable-model-invocation: true
---

# /fix-task $ARGUMENTS

Runs backlog task `$ARGUMENTS` from `doc-temp/pet-task-backlog.md` through its stages, one subagent each, and stops at **awaiting commit**. The owner reviews the decision log and commits. The stages are adapted from the hand-driven prompts in `doc-temp/claude-commands/`: `new-requirements claude commands.txt` for most stages and its solve-analysis prompt for EVALUATE, and `diagnosing claude commands.txt` for DIAGNOSE. When the wording of a set changes, review its stage.

## Before you run

- Runs assume auto mode. In any other permission mode, Claude Code prompts for file writes and for shell commands the committed allow list doesn't cover, and the run is no longer unattended.
- The API 36 emulator and the 8081 Metro run as the scheduled tasks `PET-Emulator` and `PET-Metro`, which you register once (README, "Dev services"), or from your own terminal; never as Claude Code shells, because Claude Code stops an idle session's background shells when Windows reports low memory. A run starts them before VERIFY only when it needs them, and leaves them running.

## Rules for this session

- Never call `AskUserQuestion` and never wait for the owner. Anything you would ask goes to the decision log, and if it matches a halt rule, the run halts.
- Never run `git commit`, `push`, `stash`, `reset --hard`, `checkout -- …`, `restore`, `clean` or `rebase`. While the marker exists, `scripts/fix-task-guard.mjs` blocks them anyway.
- Never stop or restart the Metro on port 8081. The orchestrator alone runs `node scripts/dev-services.mjs heal-metro`, which restarts it only when it is not serving or runs an older config.
- Change `doc-temp/pet-task-backlog.md` only with the Edit tool, never by rewriting it from a script: a text-mode write on Windows turns every line ending into CRLF.
- Run the stages one at a time, and wait for each result before starting the next.
- Do not edit source yourself. Only the IMPLEMENT stage edits source and tests.
- Write everything for this run under `doc-temp/fix-task/$ARGUMENTS/`.

## 0. Argument

If `$ARGUMENTS` does not match `^FIX-[0-9]+$` (test it with `grep -qE '^FIX-[0-9]+$'`, exactly and case-sensitively), or `doc-temp/pet-task-backlog.md` has no heading starting `### $ARGUMENTS ` (with the trailing space, so `FIX-2` doesn't match `FIX-23`), print `Usage: /fix-task FIX-<n>; '$ARGUMENTS' is not a FIX id or has no backlog entry.` and stop without writing anything.

Extract the task's section, from its heading up to the next `### ` heading or `---` line:

```sh
awk -v id="### $ARGUMENTS " 'index($(0),id)==1{f=1;print;next} f&&(/^### /||/^---$/){exit} f' doc-temp/pet-task-backlog.md
```

Within the section, the **Deliverable**, **Docs**, **Prereqs** and **Done when** are the text after each bold label up to the next bold label. Where an `**Amended …:**` paragraph replaces one of them, the amended text wins.

## 1. Gate

Run every check, even after one fails, and record each check's command and output for the log. Any fail denies the run.

| #   | Check                                                                                                                                                                                                                                                                  | Pass when                                                                                                                                                                                             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S   | `head -1` of the section, searched with the S pattern below (`grep -oE`).                                                                                                                                                                                              | No match. A match is a deny: record it, which includes a HELD marker's reason.                                                                                                                        |
| M   | `test -e doc-temp/fix-task/.running`                                                                                                                                                                                                                                   | Absent. If present, print its JSON: another run is active or one crashed.                                                                                                                             |
| C1  | Find `**Open:**` in the section.                                                                                                                                                                                                                                       | None, or each is followed later in the section by a `**Decided` paragraph. ANALYSE then confirms that the Decided text closes every open item.                                                        |
| C2  | Search the whole section with the C2 pattern below, since a Deliverable can name the lock without naming its files.                                                                                                                                                    | No match. `src/security/storageAccess.ts` and `googleAuth*` are outside the cluster.                                                                                                                  |
| C3  | Search the Done-when, case-insensitive, for `phone`, `device credential`, `\bCI\b`, `push`, `Validate run`, `fresh clone after`.                                                                                                                                       | No match.                                                                                                                                                                                             |
| C4  | Search the Deliverable, case-insensitive, for `android/`, `.java`, `.kt`, `gradle`, `\bJava\b`, `native rebuild`. If the task changes a `pnpm patch`, find the patch from the library the section names and run `grep '^diff --git' patches/<file>`.                   | No match, and every hunk path in that patch ends `.js`, `.cjs`, `.mjs` or `.json`.                                                                                                                    |
| C5  | `git status --porcelain`. For each task id in the Prereqs, find its heading's `✅ DONE (<hash>)` and run `git merge-base --is-ancestor <hash> HEAD`.                                                                                                                   | The status output is empty, every prerequisite has a hash, and each is an ancestor. "Prereqs: none" passes.                                                                                           |
| C6  | Find `**Docs:**` or `**Amended Docs:**` in the section.                                                                                                                                                                                                                | One is present, with text after it; `none` passes. A FIX entry names its docs there (the backlog's line on doc duty).                                                                                 |
| E   | `schtasks /query /tn PET-Emulator`; `schtasks /query /tn PET-Metro`; `adb version`; `test -f "$ANDROID_HOME/emulator/emulator.exe"` (under `$LOCALAPPDATA/Android/Sdk` when `ANDROID_HOME` is unset); then, for the record only, `curl -s -m 5 localhost:8081/status`. | The first four exit 0; a fail denies with "register the dev services (README)". Record whether 8081 answered, for the finish (§7).                                                                    |
| L   | `node scripts/fix-task-launcher.mjs --allow-missing`                                                                                                                                                                                                                   | Exit 0; a process that isn't running passes. Exit 1 names the process a Claude Code shell started. Exit 2 means it couldn't check: run it once more, and a second exit 2 denies. Record both outputs. |

The S pattern, for `grep -oE` on the heading line:

```
✅ DONE|✅ CLOSED|⏸ HELD \([^)]*\)
```

The C2 pattern, for `grep -oE` on the section. Plain `lock` is not in it, because the sqlite patch's `txLocks` would match:

```
actionLockPolicy|appLockError|appLockReading|deviceSecurity|FocusBlockView|gateMessages|gatePresentation|lockoutPolicy|lockoutStore|NativeAppLockWindow|NativeAppPinCrypto|outboundFlow|pinCalibration|pinCredential|pinHash|useBiometricGate|react-native-keychain|\bPIN\b|biometric|[Kk]eychain|app lock|lock screen|lock card
```

**On a deny that includes M:** print the marker's JSON and the final message's first line, and write nothing. The run directory may belong to the active run.

**On any other deny:** run §2's step 0, create `doc-temp/fix-task/$ARGUMENTS/decision-log.md` from the template, fill in its Header (status `denied: <criteria>`) and Gate sections, and print the final message. Do not create the marker.

## 2. Start

0. If `doc-temp/fix-task/$ARGUMENTS/` exists, move it to `doc-temp/fix-task/$ARGUMENTS.<suffix>/`. The suffix is the Started value in its `decision-log.md` Header in compact form (`2026-10-13T15:10:05Z` → `20261013T151005Z`), or the directory's modification time in UTC when that is missing. If the target exists, append `-2`, `-3`, and so on. Never delete a previous run.
1. Create `doc-temp/fix-task/$ARGUMENTS/`, and copy `.claude/skills/fix-task/decision-log.template.md` to `decision-log.md` in it. Fill in the Header, with `Previous run` set to the path step 0 moved the old run to, or `none`, and the Gate section.
2. Write the marker `doc-temp/fix-task/.running` as `{"task": "$ARGUMENTS", "startedAt": "<ISO time>", "head": "<git rev-parse HEAD>"}`.

## 3. Stages

Each stage is one `Agent` call (`general-purpose`). Its prompt is the text of `.claude/skills/fix-task/stages/_contract.md`, then the stage's own file, then an **Inputs** block containing:

- for every stage: the task id and the full task section;
- for every stage but EVALUATE: the run directory, the emulator serial from the Environment step (§4) or `no device`, and the paths of the earlier artefacts;
- for IMPLEMENT and VERIFY: the cycle and loop numbers, and the previous VERIFY's deviation list;
- for PLAN on a cycle: the newest `diagnosis-<cycle>.md`;
- for DIAGNOSE: EVALUATE's gap list;
- for EVALUATE: the cycle number, and the text of the log's Decisions table and the full text of the latest VERIFY report, word for word, every section, including its FILES list, pasted in, with no run directory or file path.

| Order | Stage file          | Saved as                                                                                         |
| ----- | ------------------- | ------------------------------------------------------------------------------------------------ |
| 1     | `analyse.md`        | `analysis.md`                                                                                    |
| 2     | `plan.md`           | `plan.md`; on a cycle, above the earlier revisions                                               |
| 3     | `implement.md`      | `implement-<cycle>.<loop>.md` (it also edits source and tests)                                   |
| 4     | `verify.md`         | `verify-<cycle>.<loop>.md`                                                                       |
| 5     | `evaluate.md`       | `evaluate-<cycle>.md`                                                                            |
| 6     | `sweep.md`          | `sweep.md` (it also edits comments in the changed files)                                         |
| 7     | `commit-message.md` | `commit-message.md`, the whole reply, and `commit-message.txt`, the fenced block's contents only |
| —     | `diagnose.md`       | `diagnosis-<cycle>.md`; runs only after a `GAP` (§4b)                                            |

Cycles and loops count from 0, so the first reports are `verify-0.0.md` and `evaluate-0.md`, and the first diagnosis is `diagnosis-1.md`.

After each stage:

1. Save its reply in the run directory under the name the table gives, word for word with its footer. For COMMIT MESSAGE, also save the fenced block's contents alone as `commit-message.txt`.
2. Read the footer the contract defines. If it is missing or malformed, treat the stage as `HALT` (rule 1).
3. After every stage, run `node scripts/fix-task-sources.mjs <the saved file>`; it reads the first DECISIONS footer, which on a cycle is the new revision, and every `At HEAD:` line above it. On exit 1, for ANALYSE and PLAN, keep the flagged reply as `analysis.r0.md` or `plan.r0.md` (on a cycle, move only the new revision into `plan.c<cycle>.r0.md`), and run the stage once more with the same Inputs plus the flagged rows and lines and the sentence below. For any other stage, keep the flagged reply as `<saved name without .md>.r0.md` and make one fresh `Agent` call with the same Inputs, the saved reply, the flagged rows and lines, the sentence below, and this instruction: "Return this reply with only the flagged rows and lines corrected. Read what you need; change no file and run no device, Metro or install step." The sentence: "Each of these decisions cites only this run's reports. Cite a file and line, backlog text, a memory file or a CLAUDE.md rule for each, or return HALT (rule 1). For a row that leaves a problem to another entry, add `At HEAD: yes` with its evidence, or choose an option without the problem. For each flagged `At HEAD:` line, give the HEAD file and line or the scratchpad reproduction file; 'the diff doesn't touch it' is not evidence. Each flagged hash is not a commit in this repository: cite the right commit, or name the source another way." Save its reply where the first was, and run the check again. A second exit 1, or an exit 2, halts (rule 1). Record each run of the check, and any `.r0.md` file, in the log's Checks.
4. Append its DECISIONS to the log's Decisions table, numbered in order, and its FINDINGS to the New findings list (see §6).
5. Apply the halt rules (§5).

After every IMPLEMENT and every VERIFY, whether the first, a fix loop or a cycle's:

- run `git status --porcelain` and `git diff --name-only`, and compare every path with the **in-scope paths**: `analysis.md`'s **in scope** surfaces plus each `diagnosis-<n>.md`'s In-scope additions (rule 4);
- after IMPLEMENT only, run `pnpm validate` (rule 5).

## 4. VERIFY loop

**Environment.** Before each VERIFY, until the environment is up, decide whether it is needed. Any one of these makes it needed:

- `{ git diff --name-only HEAD; git ls-files --others --exclude-standard; } | grep -E '^(src/|index\.js$|App\.tsx$|app\.json$|babel\.config\.js$|metro\.config\.js$|patches/|package\.json$)'` finds a path;
- `grep -c 'fixtask-probe.db' plan.md` is above 0;
- the task's Done-when (an Amended one wins) matches `grep -iE 'emulator|device|8081'`.

If needed, run `node scripts/dev-services.mjs ensure`, then `node scripts/fix-task-launcher.mjs` (no flag), then: `adb devices`; for the serial in state `device`, `adb -s <serial> emu avd name` is `Medium_Phone_API_36.1`, `adb -s <serial> shell getprop init.svc.bootanim` is `stopped`, and `adb -s <serial> shell pm list packages com.expensetracker.debug` lists it; and `curl -s -m 5 --retry 2 --retry-delay 5 --retry-all-errors localhost:8081/status` is `packager-status:running`. Any failure halts (rule 6), including the launcher's exit 1. On the launcher's exit 2, run it once more; a second exit 2 halts (rule 6). Record both outputs. Record each command and its output in the log's Environment row, and pass the serial to VERIFY. If not needed, record "not needed" with the three results, and tell VERIFY `no device`.

If VERIFY returns `DEVIATION`, check its Deviations list first. `grep -E '^[[:space:]]*([-*][[:space:]]+)?Repeat: ' verify-<cycle>.<loop>.md` must find a line, or the reply is malformed (rule 1). If `grep -E '^[[:space:]]*([-*][[:space:]]+)?Repeat: verify-[0-9]+\.[0-9]+\.md #[0-9]+' verify-<cycle>.<loop>.md` finds one, halt (rule 3): the fix loops are not converging. Otherwise run IMPLEMENT again with the deviation list (the next loop), then VERIFY again. Allow at most four fix loops per cycle; a fifth `DEVIATION` within one cycle halts (rule 3). Log each loop in the log's §5 with its cycle, its report `verify-<cycle>.<loop>.md`, and any repeat.

## 4b. Evaluate cycle

When VERIFY returns `OK`, run EVALUATE.

- **On `OK`:** file or cite each out-of-scope gap it lists under §6, log the verdict in §5 and Checks, and continue to SWEEP.
- **On `GAP`:** if this was the third EVALUATE, halt (rule 7). Otherwise:
  1. Raise the cycle by one, and log the gaps in §5.
  2. Run DIAGNOSE with the gaps.
  3. `grep -E '^[[:space:]]*([-*][[:space:]]+)?Recurs: ' diagnosis-<cycle>.md` must find a line for each gap, or the reply is malformed (rule 1). If `grep -E '^[[:space:]]*([-*][[:space:]]+)?Recurs: diagnosis-[0-9]+\.md gap [0-9]+' diagnosis-<cycle>.md` finds one, halt (rule 7): the gap came back after a cycle meant to fix it.
  4. Run PLAN with the diagnosis, for the new revision.
  5. Run IMPLEMENT (loop 0), followed by the checks in §3.
  6. Run VERIFY, with its fix loops reset.
  7. Run EVALUATE again.

Each stage's footer and the halt rules apply as usual.

## 5. Halt rules

Halt when any of these holds:

1. A stage returns `HALT` because a decision has no citable source, or its footer is missing or malformed, or the source check still flags a row or an `At HEAD:` line after its one re-ask (§3).
2. A stage returns `HALT` for a process or scope choice that neither the task's section nor a recorded rule settles (see `_contract.md`).
3. VERIFY returns `DEVIATION` with a deviation that repeats one from earlier in the cycle, or the fifth VERIFY within one cycle still returns `DEVIATION`.
4. A changed or untracked path is not in the in-scope paths (§3), or belongs to a surface `analysis.md` marks **none**.
5. `pnpm validate` exits non-zero after IMPLEMENT or after a fix loop.
6. An adb or emulator step fails: no device, boot not complete, the app does not start, or Metro does not answer; or the Environment step's launcher check finds a process Claude Code started, or exits 2 twice.
7. The third EVALUATE, after two cycles, still returns `GAP`, or DIAGNOSE finds a gap that recurs from an earlier cycle.

**On a halt:** fill in the log's Halts section (the rule, the stage, and what the owner must decide; for rule 7, the gaps left, each diagnosis's root cause, and each recurring gap's draft entry from the diagnosis, word for word, for the owner to file or to turn into an Amended note. The run files none of them), plus Checks and Files changed as far as they got. Leave the working tree exactly as it is. Write the backlog paragraph `**/fix-task run (<date>): halted at <stage>: rule <n>[; filed <filed ids>][; cited <cited ids>].** Log: doc-temp/fix-task/$ARGUMENTS/decision-log.md.`, with the ids as in §7 step 2, replacing any earlier run paragraph. Delete the marker, and print the final message.

## 6. New findings

A stage's FINDINGS are not fixed in this run. Before filing one, search `doc-temp/pet-task-backlog.md`'s `### ` headings and this run's New findings for the same problem. On a match, record `<STAGE>: cites FIX-<n>` in the log's New findings, and file nothing.

Otherwise, append an entry to `doc-temp/pet-task-backlog.md` under the next free number (one more than the highest `FIX-<n>` in the file), placed after the last FIX entry before the next `---`, in the form of its neighbours: `### FIX-<n> — <title>`, then one paragraph starting `Found by <STAGE> running /fix-task $ARGUMENTS (<date>).`, with **Deliverable:**, **Docs:**, **Prereqs:** and **Done when:** as far as they are known, an **Open:** for what is not, and a priority tag. Filing does not halt the run. Record each new id in the log.

## 7. Finish

1. Fill in the log's Checks (including EVALUATE's verdict and the number of cycles), Files changed (`git status --porcelain` and `git diff --stat`), and Commit message sections. Set the status to `awaiting commit`.
2. Add a paragraph to the task's backlog section: `**/fix-task run (<date>): awaiting commit (<EVALUATE's verdict>[; filed <filed ids>][; cited <cited ids>]).** Log: doc-temp/fix-task/$ARGUMENTS/decision-log.md. After the commit, add ✅ DONE (<short-hash>) to this heading.` `<filed ids>` are the New findings' ids other than $ARGUMENTS; `<cited ids>` are the FIX ids EVALUATE's Gaps (filed or cited) list cites. Leave out a part with no ids. If the section already holds a paragraph starting `**/fix-task run (`, replace it, so there is only ever one.
3. If 8081 answered at gate E or the run started it, run `node scripts/dev-services.mjs heal-metro` and write its output in the log's Checks as "Metro 8081 at finish"; on `failed`, add "Restart the 8081 Metro from your own terminal" to the follow-ups. Otherwise write "Metro 8081 at finish: not used". Leave the emulator and 8081 running. Neither step halts the run.
4. Delete the marker.
5. Print the final message.

## 8. Final message

At most eight lines:

```
/fix-task <ID>: <awaiting commit | halted at <stage>: rule <n> | denied: <criteria>, e.g. S (⏸ HELD (with G25))>
Log: doc-temp/fix-task/<ID>/decision-log.md
pnpm validate: <suites>/<tests> passed | failed | not run
Smoke: ran on <serial>: <result> | skipped: nothing bundled | not run
Evaluate: <solved | solved as scoped | not reached>[; filed <ids>][; cited <ids>]; cycles <n>
Changed: <files>
Filed: <new FIX ids or none>
Next: <what the owner does: review the log, commit, then mark the heading ✅ DONE (<hash>); decide the halt, or the plan after a rule-7 halt, or file or fold in the drafted entry after a recurrence; restart 8081; …>
```
