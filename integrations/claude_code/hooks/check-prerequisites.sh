#!/bin/sh
# SessionStart hook of the dr plugin. The MCP server is `dr mcp`; when `dr` is not on PATH
# (a cloud container, a fresh machine) Claude Code starts nothing and the dr tools are
# simply absent. Say so to the agent, plainly. Silent when everything is installed.

missing=""
if ! command -v dr >/dev/null 2>&1; then
  missing="dr (the dr MCP server is dr mcp, so none of the mcp__plugin_dr_dr__* tools exist in this session)"
fi
if ! command -v codebase-memory-mcp >/dev/null 2>&1; then
  [ -n "$missing" ] && missing="$missing; "
  missing="${missing}codebase-memory-mcp (codebase_index, codebase_extract and codebase_verify cannot run without it)"
fi

[ -z "$missing" ] && exit 0

# The message holds no double quote or backslash, so it is JSON-safe as is.
msg="Documentation Robotics plugin, not on PATH: $missing. Tell the user. To install: npm install -g @documentation-robotics/cli codebase-memory-mcp. In a cloud environment put that command in the environment's setup script, then start a new session. Until then do not look for dr tools, and do not edit documentation-robotics/ by hand in place of them."

printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"%s"}}\n' "$msg"
