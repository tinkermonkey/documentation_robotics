---
description: "Extract a codebase into the DR model, or reconcile the model with code that changed: DR reads the code into cards with evidence and suggestions, and you interpret them into an as-built changeset"
argument-hint: "[<path>] [--layers <layers>] [--since <ref>]"
---

# Extract a Codebase into the Model

Extract or reconcile the Documentation Robotics model from the code in `$ARGUMENTS` (the current
project if no path is given). It extracts when the model has no elements yet, and reconciles (reads
only what changed since the model was last reconciled) when it does.

## Instructions for Claude Code

Follow the `dr_extract` skill. In short, and in order, through the `dr` MCP server:

1. `project_status` with `task: "reconcile"`: it says which job this is and what to call next.
2. `codebase_index`, then `codebase_extract` (with `since` when reconciling): read `interpret`
   first. The cascade only suggests; **you decide every card**, accepting suggestions in bulk where
   you judge them right (`decide`, `as: "suggestion"`), placing the rest yourself and adding what no
   card shows. What a tool can't confirm is yours to check in the code, never accepted away.
3. Infer the upper layers from the code and docs, run `codebase_extract` again for `acceptLinks` and
   `acceptDeletes`, then `model_validate`, `codebase_verify` and `changeset_brief`; `review_open`
   gives the user a link.

If the `dr` tools are not available, say so and point the user to
`integrations/claude_code/docs/MCP_SERVER.md`. Land the changeset only when the user asks
(`changeset_commit`, with the code that builds it).

## Related Commands

- `/dr-verify` - Check the model against the code without writing anything (read-only)
- `/dr-plan` - Plan a change as a changeset, and verify the build against it
- `/dr-relate` - Wire relationships between elements (run after an extraction to clear orphans)
- `/dr-analyzer` - Set up and inspect the code analyzer
