# /fix-task decision log — <ID>

## 1. Header

| Field        | Value                                                                                   |
| ------------ | --------------------------------------------------------------------------------------- |
| Task         | <ID> — <title>                                                                          |
| Started      | <ISO time>                                                                              |
| Ended        | <ISO time>                                                                              |
| HEAD         | <sha at start>                                                                          |
| Previous run | none / doc-temp/fix-task/<ID>.<suffix>/                                                 |
| Status       | awaiting commit / halted at <stage>: rule <n>, e.g. halted at EVALUATE: rule 7 / denied |

## 2. Gate

| #   | Command | Output | Result |
| --- | ------- | ------ | ------ |
| S   |         |        |        |
| M   |         |        |        |
| C1  |         |        |        |
| C2  |         |        |        |
| C3  |         |        |        |
| C4  |         |        |        |
| C5  |         |        |        |
| C6  |         |        |        |
| E   |         |        |        |
| L   |         |        |        |

## 3. Decisions

| #   | Stage | Question | Options | Recommended | Taken | Source | Reverse by |
| --- | ----- | -------- | ------- | ----------- | ----- | ------ | ---------- |

## 4. Halts

None.

## 5. Verify loops and evaluate cycles

| Cycle | Loop | Stage | Found | Fix or result | Report |
| ----- | ---- | ----- | ----- | ------------- | ------ |

## 6. Checks

- `pnpm validate`:
- `pnpm comment-policy`:
- `pnpm format:check`:
- Source check (every stage):
- Done-when check:
- Environment: <started before VERIFY <cycle>.<loop>: each command and its output / not needed: the three results>
- Emulator smoke:
- Device probe: <ran: result, index.js restored to HEAD / none planned>
- Metro 8081 at finish:
- Evaluate: <solved / solved as scoped>[; filed <ids>][; cited <ids>], cycles <n>
- Comment sweep:

## 7. Files changed

```
<git status --porcelain>
<git diff --stat>
```

## 8. New findings filed

None.

## 9. Commit message

Drafted in `commit-message.txt`. Completeness check:

## 10. Follow-ups for the owner

- Review this log against section 11, then commit.

## 11. Review checklist

- [ ] **Gate:** S, M, C1–C6, E and L each show the command and its output, including whether 8081 answered at the gate, and both outputs of any rerun after a launcher exit 2.
- [ ] **Decisions:** every row has a Source, and every process or scope row cites the entry or a recorded rule that settles it; every stage's rows passed the source check, with any re-ask logged and its first reply kept as `<name>.r0.md` (`plan.c<cycle>.r0.md` after cycle 0).
- [ ] **Traceability:** every path in Files changed is in the in-scope paths (`analysis.md` plus each `diagnosis-<n>.md`), no surface `analysis.md` marks **none** appears, and every doc changed is cited by the task's **Docs:** or by its own line (`_contract.md`'s docs rule).
- [ ] **Checks:** `pnpm validate` (suites and tests), `pnpm comment-policy`, `pnpm format:check`, the Done-when check's own output, the smoke result or "skipped: nothing bundled" with its file list, and the device probe's result or "none planned".
- [ ] **Loops and cycles:** zero to two cycles, each with zero to four fix loops, and each row with what was found, what was done and its report; a repeated deviation appears only as the reason for a rule-3 halt.
- [ ] **Evaluate:** a verdict for each part of the problem with its evidence; in-scope gaps cycled, out-of-scope gaps filed or cited; each "unverified here" item says what would verify it, and limits aren't counted as gaps; and `evaluate-<cycle>.md` quotes no plan step (`P<n>`), revision heading or analysis surface; each cited or filed gap shows `At HEAD: yes` with a HEAD file and line or a scratchpad reproduction.
- [ ] **Sweep:** "clean", or every deletion with its DENY category.
- [ ] **Commit message:** it matches the house style of the last 20 commits, and its completeness verdict is logged.
- [ ] **Findings:** each new FIX entry exists in the backlog, and none duplicates an entry it should have cited.
- [ ] **Clean end:** the marker is gone, and no `stash`, `reset` or `checkout` appears in the run.
