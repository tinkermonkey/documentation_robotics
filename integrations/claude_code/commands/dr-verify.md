---
description: "Check the DR model against the code and the spec, read-only: report what matches, what the code has that the model lacks, and what the model has that the code doesn't. Writes nothing."
argument-hint: "[--layers <layers>]"
---

# Verify the Model

Check the Documentation Robotics model in the current project (`$ARGUMENTS` may name layers) and
report. **This command is read-only:** it stages no changeset and changes no element. To fix what it
finds, run `/dr-extract`.

## Instructions for Claude Code

**No dr tools in this session?** Before anything else, look for `mcp__plugin_dr_dr__*` (the `dr` plugin) or `mcp__dr__*` (a server registered by hand) in your tools. They may be deferred: load them with ToolSearch (`select:mcp__plugin_dr_dr__project_status`) before deciding they are missing. If there are none, the `dr` plugin is not installed for this user, or `dr` is not on `PATH`. Say so first, once, with the fix, and stop: `npm install -g @documentation-robotics/cli codebase-memory-mcp`, then `claude plugin marketplace add tinkermonkey/documentation_robotics` and `claude plugin install dr@documentation-robotics --scope user` (or `dr claude install --plugin-only`), then a new session: plugins load at session start. See `integrations/claude_code/docs/MCP_SERVER.md`. Don't fall back to prose or by-hand model edits.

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

## Related Commands

- `/dr-extract` - Extract the model from the code, or reconcile it (writes)
- `/dr-plan` - Plan a change as a changeset, and verify the build against it
