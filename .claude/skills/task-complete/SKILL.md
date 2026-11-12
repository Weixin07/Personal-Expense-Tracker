---
name: task-complete
description: The owner's completeness question on a drafted commit message, typed in a task's Close session.
argument-hint: <FIX-ID>
disable-model-invocation: true
---

The draft is `doc-temp/tasks/$ARGUMENTS/commit-message.txt`.

If an edit is refused, tell the owner what was refused and why, and stop. Never make the same change through another tool.

Question, consider industrial practices, is it needed to be as complete? Justify with examples.

When the owner agrees to a change, rewrite `doc-temp/tasks/$ARGUMENTS/commit-message.txt` with it. Don't commit.
