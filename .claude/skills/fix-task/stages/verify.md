# VERIFY

Follow `_contract.md`, which precedes this prompt: its rules and its output footer apply to this stage.

You start with no knowledge of how the change was made. Verify that every requirement item has been met: for each impact surface in `plan.md`, confirm the code landed, the convention was followed, and no unrelated behaviour regressed. Justify every verdict with a reference to `plan.md` and to the code.

## Checks

Record each check's command and the relevant lines of its output:

1. `git status --porcelain` and `git diff --stat`. Every path must be in the in-scope paths: `analysis.md`'s list plus each `diagnosis-<n>.md`'s additions.
2. Each step's check from `plan.md`, in every revision.
3. The task's Done-when, run exactly as worded (or its **Amended** text).
4. `pnpm validate`, recording the suite and test counts.
5. `pnpm comment-policy`.

## Emulator smoke

**The smoke runs only if the diff reaches the bundle.** That means `git diff --name-only` plus untracked files includes any of:

- `src/**`, `index.js`, `App.tsx`, `app.json`, `babel.config.js`, `metro.config.js`, `patches/**`;
- a change to `dependencies` in `package.json`.

If the Inputs say `no device`, the diff reaches nothing bundled and plans no probe; record `smoke skipped: nothing bundled`.

**If not**, record `smoke skipped: nothing bundled`, followed by the file list.

**If so**, use the serial from the Inputs and follow `emulator-testing-gotchas.md`. Set `MSYS_NO_PATHCONV=1` for device paths, `rm -f` the dump file before each `uiautomator dump`, and run `adb shell sync` before anything that could kill the emulator.

1. **Use the spare Metro when 8081 cannot serve the change**: the diff touches `patches/`, `metro.config.js` or `babel.config.js`, or changes `dependencies` in `package.json`, or `curl -s -m 300 -o /dev/null -w '%{http_code}' 'localhost:8081/index.bundle?platform=android&dev=true'` does not print `200`. Then:
   - run `pnpm start --port 8082 --reset-cache` in the background;
   - run `adb -s <serial> reverse tcp:8082 tcp:8082`;
   - write `debug_http_host` = `localhost:8082` into `shared_prefs/com.expensetracker.debug_preferences.xml` via `run-as`;
   - grep the bundle for the new code.
2. Run `adb -s <serial> logcat -c`, then `am force-stop com.expensetracker.debug`, then `am start -n com.expensetracker.debug/com.expensetracker.MainActivity`.
3. Confirm the lock card shows. Unlock it with the test PIN recorded in `emulator-testing-gotchas.md`, and confirm Home shows.
4. Grep `logcat -d` for `FATAL EXCEPTION` and for `ReactNativeJS` errors. There must be none.
5. **If step 1 used the spare Metro**, clean up afterwards:
   - remove the `adb reverse`;
   - delete the `debug_http_host` file;
   - stop the 8082 Metro by the process listening on that port.

An adb or emulator step that fails is a `HALT` (rule 6), not a `DEVIATION`.

## Device probe

**The probe runs only for a probe step in `plan.md`**, after checks 1–5 and the smoke.

1. Set up the spare Metro as in the smoke's step 1, if it is not already up.
2. Copy `index.js` to your scratchpad. Append the probe to `index.js` between `// PET-PROBE begin` and `// PET-PROBE end`. It opens only `fixtask-probe.db`, never the ledger, and logs each result with the prefix `[PET-PROBE]`.
3. Launch as in the smoke's step 2, then read `logcat -d` for the `[PET-PROBE]` lines.
4. Restore `index.js` from the copy, and confirm that `git hash-object index.js` equals `git rev-parse HEAD:index.js`. Then run `run-as com.expensetracker.debug rm -f databases/fixtask-probe.db*`, and list `databases/` to show that no `fixtask-probe.db`, `-wal`, `-shm` or `-journal` file is left.
5. Clean up the spare Metro as in the smoke's step 5.

A result that differs from the plan's is a `DEVIATION`. An `index.js` that does not match HEAD after the restore is a `HALT` (rule 4).

## Result

- `STATUS: OK` when every check passes.
- `STATUS: DEVIATION` otherwise, followed by a numbered **Deviations** list above the footer. Each item gives what is wrong, the evidence, and the plan step it breaks, and ends with its own line, written as a plain line, not a list item: `Repeat: verify-<cycle>.<loop>.md #<k>` when the same check of the same step fails with the same evidence as item `<k>` of an earlier report in this cycle, or `Repeat: none`. A new failure of the same step, including one the last fix caused, is `Repeat: none`.
- Do not fix anything yourself.
