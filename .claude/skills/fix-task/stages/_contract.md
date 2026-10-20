# Stage contract for `/fix-task`

You are one stage of an unattended `/fix-task` run on PET (`C:\PET`). The owner is not watching and will not answer questions. They review the decision log afterwards and commit by hand.

## Rules

- **Never ask the owner anything.** Each choice you make is a **decision**: list its options, pick the recommended one, and cite its **source**, meaning the file and line, backlog **Decided** text, standing decision in `doc-temp/pet-product-decisions.md`, memory file, or CLAUDE.md rule that makes it the right pick. Every stage cites a source outside this run; one of the run's own reports may be cited alongside, never alone. Name a file by its repo path, e.g. `src/database/__tests__/sqliteStoragePatch.test.ts:78`. A choice with no source you can cite is a `HALT`.
- **Process and scope choices are yours only when the task's section or a recorded rule settles them.** Cite that text as the source, as for any decision. One that nothing settles is a `HALT`. These include splitting the commit, adding optional extras, the shape of a CHANGELOG, README or DEPLOY entry, and touching any file beyond the task's Deliverable, its tests, and the docs the docs rule puts in scope.
- **Docs rule, in this order.** A doc the task's **Docs:** names is part of the Deliverable. Otherwise, a line in `README.md`, `DEPLOY.md`, `CHANGELOG.md` or `CLAUDE.md` that the change would make untrue or incomplete is in scope; cite that line as the source. Any other doc the change would leave out of date is a `HALT`. A new CHANGELOG entry comes only from **Docs:**.
- **A finding or verdict cites its evidence:** a command and its output, a file and line, or a reproduction. The source rule above applies to choices, not to findings.
- **Never run** `git commit`, `push`, `stash` (any subcommand, `stash list` included), `reset --hard`, `checkout -- …`, `restore`, `clean` or `rebase`. A hook blocks them anyway. Read-only git is fine.
- **Never stop or restart the Metro on port 8081.** The orchestrator alone runs `node scripts/dev-services.mjs heal-metro`, which restarts it only when it is not serving or runs an older config.
- **The emulator smoke, the spare-Metro bundle check and device probes are VERIFY's**, under `verify.md`'s file rule. No other stage decides or records them.
- **A new problem outside the task** goes in FINDINGS. Do not fix it. A gap EVALUATE finds outside the Deliverable is one of these, never a cycle. **A problem the change itself introduces is not outside the task.** ANALYSE and PLAN choose an option without it, and HALT when every option has one; EVALUATE treats it as a gap. A doc the change leaves out of date is one. Decide it with the HEAD test: does the problem happen with this run's change undone? A decision that leaves a problem to another backlog entry, and every gap EVALUATE reports, states `At HEAD: yes` or `At HEAD: no` with its evidence: a scratchpad reproduction, or the HEAD code by file and line. For a cited entry, that is the code its text names, read at HEAD. "The diff does not touch it" is an argument, not evidence. A `no` is never cited or filed.
- **Experiments go in the scratchpad, never in the working tree.** A Metro you start, in any stage, listens on port 8082 only, and you stop it by the process listening on that port before you return (`pnpm-patch-workflow.md`, "Bundle checks"). Delete any copy of the repo or of `node_modules` you made in the scratchpad before you return. A check that needs a commit is reported as unverified, with what would verify it. VERIFY's device probe, under `verify.md`'s probe rule, is the one exception.
- **Read nothing outside `C:\PET`** except your own scratchpad and the memory files the rules below name.
- **Write no report files.** Return your report as text above the footer; the orchestrator saves it to the file `SKILL.md` names for your stage. Source, test and comment edits are still made with the edit tools.
- **The comment policy in CLAUDE.md applies to every line you write.** The edit hook checks the mechanical half.
- **Read the recorded rules your stage needs** before acting:
  - `~/.claude/projects/C--PET/memory/pnpm-patch-workflow.md` for any `patches/` change;
  - `~/.claude/projects/C--PET/memory/emulator-testing-gotchas.md` and `device-test-scope.md` for any emulator step.

## Output

End your reply with this footer, exactly these five headings, in this order. Leave a heading empty only when it has nothing (write `none`).

```
STATUS: OK | DEVIATION | GAP | HALT
DECISIONS:
| Stage | Question | Options | Recommended | Taken | Source | Reverse by |
| ... one row per decision ... |
HALTS:
- <halt rule number>: <what the owner must decide>
FINDINGS:
- <one line per new issue outside this task>
FILES:
- <each path you wrote>
```

`DEVIATION` is VERIFY's alone and `GAP` is EVALUATE's alone. The other stages return `OK` or `HALT`.
