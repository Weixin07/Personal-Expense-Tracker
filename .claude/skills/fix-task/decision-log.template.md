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
| E   |         |        |        |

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
- Done-when check:
- Emulator smoke:
- Evaluate: <solved / solved as scoped (filed or cited <ids>)>, cycles <n>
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

- [ ] **Gate:** S, M, C1–C5 and E each show the command and its output, including curl's attempt output for E.
- [ ] **Decisions:** every row has a Source, and every process or scope row cites the entry or a recorded rule that settles it.
- [ ] **Traceability:** every path in Files changed is in the in-scope paths (`analysis.md` plus each `diagnosis-<n>.md`), and no surface `analysis.md` marks **none** appears.
- [ ] **Checks:** `pnpm validate` (suites and tests), `pnpm comment-policy`, `pnpm format:check`, the Done-when check's own output, and the smoke result or "skipped: nothing bundled" with its file list.
- [ ] **Loops and cycles:** zero to two cycles, each with zero to two fix loops, and each row with what was found, what was done and its report.
- [ ] **Evaluate:** a verdict for each part of the problem with its evidence; in-scope gaps cycled, out-of-scope gaps filed or cited; each "unverified here" item says what would verify it, and limits aren't counted as gaps; and `evaluate-<cycle>.md` quotes no plan step (`P<n>`), revision heading or analysis surface.
- [ ] **Sweep:** "clean", or every deletion with its DENY category.
- [ ] **Commit message:** it matches the house style of the last 20 commits, and its completeness verdict is logged.
- [ ] **Findings:** each new FIX entry exists in the backlog, and none duplicates an entry it should have cited.
- [ ] **Clean end:** the marker is gone, and no `stash`, `reset` or `checkout` appears in the run.
