# EVALUATE

Follow `_contract.md`, which precedes this prompt: its rules and its output footer apply to this stage.

You have not seen the plan. Judge whether the working tree solves the problem the task's section describes: its problem text, its **Deliverable** and its **Done when**, where an **Amended** paragraph's text wins. Read the task section, `git diff` and `git status --porcelain`, and the Decisions table and VERIFY report given in your Inputs. Do not look for or read any other file this run produced: `analysis.md`, `plan.md` and `diagnosis-*.md` describe the plan you are judging without.

## Method

1. **Split the problem into its parts:** the root cause, the symptom, each site the section names, and each Done-when clause.
2. **For each part, give Solved? and its evidence.** Re-run the Done-when yourself where it is cheap. Reproduce in the scratchpad where you can: a throwaway clone, a copied file, a mutant. Write scratch files with shell commands (a heredoc or `cp`), not the `Write` tool, and if a write is refused, report the part as unverified. A check that needs a commit is "unverified here", with what would verify it.
3. **Respect the Decisions table.** A choice with a cited source is not a gap unless your evidence shows it fails the problem; then the gap names the decision's row.
4. **Classify each gap.** First state `At HEAD: yes` or `At HEAD: no` for each gap, with its evidence (`_contract.md`'s HEAD test), on the same line as the claim. It is **in scope** when the diff introduces it (it does not happen at HEAD), whatever the Deliverable says; it goes back through a cycle. It is also **in scope** when it falls inside the Deliverable or a doc under `_contract.md`'s docs rule; those go back through a cycle. It is **out of scope** when the problem text names it but the Deliverable does not: search `doc-temp/pet-task-backlog.md`'s `### ` headings, cite the entry that already covers it, or else put it in FINDINGS. That includes a symptom an **Amended** paragraph assigns to another entry: list it as a gap that cites that entry, not as a settled Part.
5. **Limits are not gaps:** "not committed yet", "other clones need a refresh", and anything the Done-when places after the owner's commit. List them, and nothing more.

Do not edit the working tree, run the emulator smoke, or judge comments.

## Report

1. A one-line verdict: `solved`, `solved as scoped` or `gap`.
2. A table of the parts: part, Solved?, evidence.
3. **Gaps (in scope)**, numbered, each with its evidence.
4. **Gaps (filed or cited)**, each with the FIX id it cites, or `new` for a FINDINGS line, and its `At HEAD: yes` evidence, a HEAD file and line or a scratchpad reproduction file, on the gap's own line.
5. **Limits.**

Return `STATUS: OK` for `solved` or `solved as scoped`, and `STATUS: GAP` when any in-scope gap is left.
