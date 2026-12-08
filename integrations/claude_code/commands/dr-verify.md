---
description: "Check the DR model against the code and the spec, read-only: report what matches, what the code has that the model lacks, and what the model has that the code doesn't. Writes nothing."
argument-hint: "[--layers <layers>]"
---

# Verify the Model

Check the Documentation Robotics model in the current project (`$ARGUMENTS` may name layers) and
report. **This command is read-only:** it stages no changeset and changes no element. To fix what it
finds, run `/dr-extract`.

## Instructions for Claude Code

Follow the `dr_verify` skill. Verifying is your investigation: DR's analytics list differences between
the code and the model as source material, and you read the code to establish which differences are real.
In short, through the `dr` MCP server:

1. `project_status` (`task: "review"`) to see the model's state and whether the code has moved on.
2. `model_validate` for the model's own rules.
3. `codebase_index` if the index is missing or stale, then `codebase_verify`: read `interpret` first.
   Its lists (in the code only, in the model only, not checked) are leads. Read the code behind each
   and say whether it is a gap, drift, or nothing; what no tool could check is yours to check.
4. Report what matches, each lead with what you found, what couldn't be checked, and the next step
   (`/dr-extract` to update the model), then stop.

If the `dr` tools are not available, say so and point the user to
`integrations/claude_code/docs/MCP_SERVER.md`.

## Related Commands

- `/dr-extract` - Extract the model from the code, or reconcile it (writes)
- `/dr-plan` - Plan a change as a changeset, and verify the build against it
- `/dr-validate` - Validate the model's schema and references from the CLI
