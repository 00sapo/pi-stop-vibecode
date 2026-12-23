---
name: budget-workflow
description: "Workflow active when /budget is set: block-based edits, no heredoc, final check with questions."
---

# Budget workflow

When `/budget <limit>` is active:

1. Do not use heredoc in bash commands (`<<EOF`, `<<-`, ...). Use `write` for new files and `edit` for edits.
2. The total number of lines added with `write` and `edit` in the turn must not exceed `<limit>`: any call that would exceed it is blocked and the file reverts to its state before the edit. The counter resets at the start of each turn.
3. Large changes (multiple files or more than the limit, so they must be split into blocks within the limit):
   - first create only function and class signatures (parameters, return types, fields, interfaces) without bodies;
   - stop and ask the user to confirm;
   - after confirmation, write the function bodies (the next turn starts with the budget reset).
4. Small changes (one file, a few lines, under the limit): create functions and classes in a single pass.
5. Do not use subagents provided by any extension (`Agent`, `SubagentWorkflow` or similar tools).
6. Do not use the `codemode` tool.
