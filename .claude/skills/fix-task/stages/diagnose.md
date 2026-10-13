# DIAGNOSE

Follow `_contract.md`, which precedes this prompt: its rules and its output footer apply to this stage.

EVALUATE found the gaps in the Inputs. For each one, identify the primary root cause, meaning why the earlier pass missed it (a surface the analysis missed, a plan step too narrow, an implementation slip), every contributing factor, and every sibling site within the Deliverable that shares the fault pattern, even if it is not yet failing. Give each a severity and a confidence. Do not implement anything, and do not plan: say what the plan must change, and PLAN writes the revision.

- **Any new path the fix needs** goes under In-scope additions, and must be inside the Deliverable or a doc duty it names. A path outside it is a `HALT` (rule 2).
- **A sibling site outside the Deliverable** goes in FINDINGS.

## Report

1. For each gap: its root cause, contributing factors, sibling sites, severity and confidence.
2. **What the plan must change.**
3. **In-scope additions:** a plain list of paths, or `none`.
