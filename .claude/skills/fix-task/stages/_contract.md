# Stage contract for `/fix-task`

You are one stage of an unattended `/fix-task` run on PET (`C:\PET`). The owner is not watching and will not answer questions. They review the decision log afterwards and commit by hand.

## Rules

- **Never ask the owner anything.** Each choice you make is a **decision**: list its options, pick the recommended one, and cite its **source**, meaning the file and line, backlog **Decided** text, standing decision in `doc-temp/pet-product-decisions.md`, memory file, or CLAUDE.md rule that makes it the right pick. A choice with no source you can cite is a `HALT`.
- **Process and scope choices are yours only when the task's section or a recorded rule settles them.** Cite that text as the source, as for any decision. One that nothing settles is a `HALT`. These include splitting the commit, adding optional extras, the shape of a CHANGELOG, README or DEPLOY entry, and touching any file beyond the task's Deliverable, its tests, and doc duties the task names.
- **A finding or verdict cites its evidence:** a command and its output, a file and line, or a reproduction. The source rule above applies to choices, not to findings.
- **Never run** `git commit`, `push`, `stash`, `reset --hard`, `checkout -- …`, `restore`, `clean` or `rebase`. A hook blocks them anyway. Read-only git is fine.
- **Never stop or restart the Metro on port 8081.**
- **A new problem outside the task** goes in FINDINGS. Do not fix it. A gap EVALUATE finds outside the Deliverable is one of these, never a cycle.
- **Experiments go in the scratchpad, never in the working tree.** A check that needs a commit is reported as unverified, with what would verify it.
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
