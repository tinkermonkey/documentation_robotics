---
title: DR MCP Server
description: Configure an MCP client to connect to the Documentation Robotics MCP server
---

# Documentation Robotics MCP Server

`dr mcp` connects a client over stdio to the [Model Context Protocol](https://modelcontextprotocol.io/) interface of your DR process (`dr serve`, one process for every project and checkout; `dr mcp` starts it when none runs), exposing model tools (list/show/search/add/update/delete/validate/export/trace elements, changesets, chat, annotations) to any MCP-aware AI client — Claude Code included.

Annotation tools (`annotation_list`, `annotation_get`, `annotation_create`, `annotation_update`, `annotation_delete`, `annotation_reply`) mirror the capabilities of the REST server's `/api/annotations/*` endpoints. Unlike the REST server's in-memory, per-process annotation store, the MCP tools persist annotations to `documentation-robotics/annotations/` on disk, so they survive across MCP sessions.

## Tools

| Group                    | Tools                                                                                                                                                                                                                        |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read the model           | `model_list`, `model_show`, `model_search`, `model_trace`, `model_stats`, `model_info`, `model_validate`, `model_export`, `model_reports` (the README and layer reports as files, on request), `model_reload`                |
| Change the model         | `model_add`, `model_update`, `model_delete`, `relationship_add`, `relationship_delete`, `gap_accept`, `gap_reopen` (accepted gaps stage only into a changeset)                                                               |
| Look up the spec         | `spec_type`                                                                                                                                                                                                                  |
| Changesets               | `changeset_list`, `changeset_show`, `changeset_create`, `changeset_activate`, `changeset_deactivate`, `changeset_update`, `changeset_unstage`, `changeset_discard`                                                           |
| Pressure-test and verify | `changeset_brief`, `changeset_impact`, `changeset_overlaps` (how staged changesets overlap each other), `changeset_verify`, `changeset_adopt_source_references` (copies verify's source references into the plan)            |
| Annotations              | `annotation_list`, `annotation_get`, `annotation_create`, `annotation_update`, `annotation_delete`, `annotation_reply`                                                                                                       |
| Review                   | `review_open` (a link that opens a changeset in the viewer; starts the DR process (`dr serve`) when none runs)                                                                                                               |
| Links                    | `viewer_link` (a link into the viewer to the model, a layer, an element and its neighbourhood or trace, the C4 diagram on an element, a spec type, a relationship, an annotation thread or a changeset; no changeset needed) |
| Chat                     | `chat_launch`, `chat_status`                                                                                                                                                                                                 |

`model_list` fits one result by default. When 150 elements or fewer match, it is a compact listing: one line per element with its id (`layer.type.name`), name and the first sentence of its description, about 20 KB per 100 elements. When more match, it is a summary: counts by layer and type, with a line saying how to list the elements (`layer`, `type`, or `detail: "compact"` for all of them). `detail: "full"` returns every element whole (attributes, source reference, metadata; about 1 KB each); `layer` and `type` narrow every form.

With a changeset active, the "change the model" tools stage into it, and the read tools show the model as the changeset leaves it. Committing or applying a changeset is not a tool: the human does that in the viewer or with `dr changeset commit`. `changeset_discard` deletes staged changes for good, so it needs the changeset named explicitly (id or name) and `confirm: true`.

To plan a change with these tools, use `/dr-plan` (or the `dr_change_planning` skill). The design is in [`docs/CHANGE_MODELING.md`](../../../docs/CHANGE_MODELING.md).

## Installing in Claude Code

Install the `dr` plugin once per machine. It registers the MCP server for every project and adds `/dr-plan` and the DR skills. It needs the `dr` CLI on `PATH`:

```bash
npm install -g @documentation-robotics/cli
dr claude install --plugin-only
```

That installs the plugin from the copy bundled with the CLI, as `dr@documentation-robotics-bundled`. To install it from GitHub instead:

```bash
claude plugin marketplace add tinkermonkey/documentation_robotics
claude plugin install dr@documentation-robotics
```

Install it from one place: `dr claude install` leaves an already-installed `dr` plugin alone, but installing the second one by hand loads the tools twice. `dr claude remove --plugin` uninstalls the bundled one.

Inside a session, `/plugin marketplace add tinkermonkey/documentation_robotics` and `/plugin install dr@documentation-robotics` do the same.

The server serves the project the session has open: it asks Claude Code for its MCP roots (the folder the session started in) and moves there, so one registration covers every project. Tool calls can still pass `rootPath` to work on another project. From the plugin, the tools are named `mcp__plugin_dr_dr__<tool>`.

The plugin also ships the `dr:dr-architect` and `dr:dr-advisor` agents, with tool lists that use those names. See [Agents in the plugin](README.md#agents-in-the-plugin).

### In a cloud environment

A cloud container has neither program, so the plugin's MCP server cannot start and the `dr` tools are absent. A repo that uses DR from the cloud needs two things:

1. The environment's setup script installs both programs (`codebase-memory-mcp` is needed for `codebase_index`, `codebase_extract` and `codebase_verify`):

   ```bash
   npm install -g @documentation-robotics/cli codebase-memory-mcp
   ```

2. The repo's `.claude/settings.json` registers and enables the plugin:

   ```json
   {
     "extraKnownMarketplaces": {
       "documentation-robotics": {
         "source": {
           "source": "github",
           "repo": "tinkermonkey/documentation_robotics"
         }
       }
     },
     "enabledPlugins": { "dr@documentation-robotics": true }
   }
   ```

When `dr` or `codebase-memory-mcp` is not on `PATH`, the plugin's SessionStart hook tells the agent which one is missing and the install command, so the tools are not just silently gone. The hook prints nothing when both are installed.

### Registering the server by hand

Without the plugin, add the server to a project's `.mcp.json` (or your user-scope MCP config). Name it `dr`, so its tools are `mcp__dr__<tool>`, which the `dr-architect` agent and DrBot expect:

```json
{
  "mcpServers": {
    "dr": {
      "command": "dr",
      "args": ["mcp"]
    }
  }
}
```

Other MCP clients follow the same shape: a `command`/`args` pair that launches `dr mcp`. No token goes into the client's configuration: `dr mcp` reads the DR process's token from its `0600` file. An older config that still sets `DR_MCP_API_KEY` keeps working; it is ignored. Each session serves the checkout the client has open (its MCP roots), and every tool result names its `project` and `checkout`.

## Environment

| Variable            | Effect                                                                                                                                                                                                                                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DR_MCP_ROOT_PATH`  | Pin the session to the checkout at this path instead of the client's roots. `dr mcp` sends it to the DR process with the session; a path no project owns has its repository registered in the farm.                                                                                                   |
| `DR_CHANGESET_ONLY` | `true`/`1`/`yes`/`on` refuses model writes unless a staged changeset is active (an unrecognised value also turns it on, with a warning). DrBot sets it unless the DR process was started with `--read-only` (or `--with-danger`). `dr mcp` sends it with the session, so it limits that session only. |
| `DR_MCP_IN_PROCESS` | `1` serves the tools in the `dr mcp` process itself, for one session, without the DR process or the farm's registry.                                                                                                                                                                                  |

## HTTP

`dr mcp --http` finds or starts the DR process and prints its MCP endpoint, `http://127.0.0.1:<port>/mcp`, and the `0600` file holding its token, then exits. HTTP clients send the token as a bearer token (`Authorization: Bearer <token>`). The port and token change when the process restarts; the stdio bridge follows them, which is why it is the default.

See [cli/README.md](../../../cli/README.md#mcp-server) for the full command reference.
