---
title: DR MCP Server
description: Configure an MCP client to connect to the Documentation Robotics MCP server
---

# Documentation Robotics MCP Server

`dr mcp` connects a client over stdio to the [Model Context Protocol](https://modelcontextprotocol.io/) interface of your DR process (`dr serve`, one process for every project and checkout; `dr mcp` starts it when none runs), exposing model tools (list/show/search/add/update/delete/validate/export/trace elements, changesets, chat, annotations) to any MCP-aware AI client — Claude Code included.

Annotation tools (`annotation_list`, `annotation_get`, `annotation_create`, `annotation_update`, `annotation_delete`, `annotation_reply`) mirror the capabilities of the REST server's `/api/annotations/*` endpoints. Unlike the REST server's in-memory, per-process annotation store, the MCP tools persist annotations to `documentation-robotics/annotations/` on disk, so they survive across MCP sessions.

## Tools

| Group                    | Tools                                                                                                                                                                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Read the model           | `model_list`, `model_show`, `model_search`, `model_trace`, `model_stats`, `model_info`, `model_validate`, `model_export`, `model_reports` (the README and layer reports as files, on request), `model_reload`                                                      |
| Change the model         | `model_add`, `model_update`, `model_delete`, `relationship_add`, `relationship_delete`, `gap_accept`, `gap_reopen` (accepted gaps stage only into a changeset)                                                                                                     |
| Look up the spec         | `spec_type`                                                                                                                                                                                                                                                        |
| Changesets               | `changeset_list`, `changeset_show`, `changeset_create`, `changeset_activate`, `changeset_deactivate`, `changeset_update`, `changeset_unstage`, `changeset_discard`                                                                                                 |
| Pressure-test and verify | `changeset_brief`, `changeset_impact`, `changeset_overlaps` (how staged changesets overlap each other), `changeset_verify`, `changeset_adopt_source_references` (copies verify's source references into the plan)                                                  |
| Land                     | `changeset_commit_preview`, `changeset_commit` (lands one or several, in order; refuses an as-built verification record)                                                                                                                                           |
| Code                     | `project_status` (call first: what to do next), `codebase_index` (index the code; re-run when `project_status` or `codebase_verify` says it is stale), `codebase_extract`, `codebase_verify`, `codebase_query`, `codebase_tests` (they need `codebase-memory-mcp`) |
| Annotations              | `annotation_list`, `annotation_get`, `annotation_create`, `annotation_update`, `annotation_delete`, `annotation_reply`                                                                                                                                             |
| Review                   | `review_open` (a link that opens a changeset in the viewer; starts the DR process (`dr serve`) when none runs)                                                                                                                                                     |
| Links                    | `viewer_link` (a link into the viewer to the model, a layer, an element and its neighbourhood or trace, the C4 diagram on an element, a spec type, a relationship, an annotation thread or a changeset; no changeset needed)                                       |
| Chat                     | `chat_launch`, `chat_status`                                                                                                                                                                                                                                       |

`model_list` fits one result by default. When 150 elements or fewer match, it is a compact listing: one line per element with its id (`layer.type.name`), name and the first sentence of its description, paged by size (at most 15 KB with `detail: "compact"`, 40 KB by default; at least one entry), and a page that stops short ends with the exact call for the next one. When more match, it is a summary: counts by layer and type, with a line saying how to list the elements (`layer`, `type`, or `detail: "compact"` for all of them). `detail: "full"` returns every element whole (attributes, source reference, metadata; about 1 KB each), 30 a page; `layer` and `type` narrow every form; an explicit `limit` is taken as given. A layer with no elements is an empty list, and only a name that is no layer is refused.

`model_export` writes the export to a file (`.dr/exports/<format>.<ext>` under the project root, or the `out` path) and answers with the path, its size, its first lines and, for markdown, an outline with each heading's line offset. To read it through the tool instead (no file access), pass `offset` (and `limit`): the answer is a page of the export's lines within 15 KB, with the exact call for the next. `changeset_overlaps` lists the plans that overlap or depend on one another by default and counts the others, with the calls that list more (`detail: "full"`, `project_status` `list: "siblingPlans"`); its overlaps page by size the same way.

With a changeset active, the "change the model" tools stage into it, and the read tools show the model as the changeset leaves it. The tools that add, update or delete elements and relationships also take `changeset` (id or name) to stage into another staged changeset, which leaves the active one active. `changeset_commit` lands a changeset like any other write (no dialog, no token: git and the PR are the gate; `changeset_commit_preview` is its read-only dry run). A changeset-only session (DrBot) can't land: the human presses Apply in the viewer. `changeset_discard` deletes staged changes for good, so it needs the changeset named explicitly (id or name) and `confirm: true`. A name two changesets share (after two branches that each made one are merged) is refused by every tool, with their ids: pass the id.

To plan a change with these tools, use `/dr-plan` (or the `dr_change_planning` skill). The design is in [`docs/CHANGE_MODELING.md`](../../../docs/CHANGE_MODELING.md).

## Installing in Claude Code

### No dr tools in the session?

A session has the dr tools when the `dr` plugin is installed at user scope and `dr` is on `PATH`; the tools are then named `mcp__plugin_dr_dr__<tool>` (or `mcp__dr__<tool>` when the server is registered by hand as `dr`). Check in this order:

1. **They may be deferred.** Claude Code can list MCP tools by name only and load their schemas on demand. Load them with ToolSearch (for example `select:mcp__plugin_dr_dr__project_status`) before deciding they are missing. A subagent with no ToolSearch gets the tools its agent file lists, so `dr:dr-architect` lists them all.
2. **The plugin may not be installed.** `claude plugin list` shows `dr@documentation-robotics` (or `dr@documentation-robotics-bundled`). Without it, no session, subagent or `/build-milestone` build session has any dr tool, and the SessionStart hook below doesn't run either. Install it once per user: `dr claude install --plugin-only`, or `claude plugin marketplace add tinkermonkey/documentation_robotics` then `claude plugin install dr@documentation-robotics --scope user`.
3. **Start a new session after installing.** Plugins load at session start; one already running doesn't gain the tools.
4. **The server runs the installed CLI.** `dr mcp` is the `dr` on `PATH`, not the checkout you are working in: an older global `dr` serves older tools. `project_status` says when the server is behind the checkout or the CLI; update with `npm install -g @documentation-robotics/cli`. To try a checkout's own build without replacing the installed `dr`, point the client at `node <checkout>/cli/dist/cli.js mcp`: a `dr mcp` that is not the installed `dr` serves in process with its own code, and says so at startup and in `project_status` (`server.serving`). Its viewer tools (`review_open`, `viewer_link`) register the checkout and start the shared DR process only when this build is not newer than the running shared process (or than the installed `dr`, when none runs): a checkout build never starts or takes over the process the installed `dr` shares. When it is newer they open nothing and say so; open the viewer from the installed `dr`, or set `DR_MCP_IN_PROCESS=0` to bridge. `restart: true` is refused in process.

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

The server serves the project the session has open: it asks Claude Code for its MCP roots (the folder the session started in) and moves there, so one registration covers every project. Tool calls can still pass `rootPath` to work on another project. When the repository has more than one worktree, or the session's folders are in different checkouts, a call that writes, stages or indexes needs `rootPath` and is refused without it, listing the checkouts; reads answer and say which checkout they read. A subagent shares its coordinator's connection, so the server can't see where it works: pass the checkout you are working in on every call. `DR_MCP_ROOT_PATH` counts as naming it. From the plugin, the tools are named `mcp__plugin_dr_dr__<tool>`.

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

| Variable            | Effect                                                                                                                                                                                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DR_MCP_ROOT_PATH`  | Pin the session to the checkout at this path instead of the client's roots. `dr mcp` sends it to the DR process with the session; a path no project owns has its repository registered in the farm.                                                                                                    |
| `DR_CHANGESET_ONLY` | `true`/`1`/`yes`/`on` refuses model writes unless a staged changeset is active (an unrecognised value also turns it on, with a warning). DrBot sets it unless the DR process was started with `--read-only` (or `--with-danger`). `dr mcp` sends it with the session, so it limits that session only.  |
| `DR_MCP_IN_PROCESS` | `1` serves the tools in the `dr mcp` process itself, for one session, without the DR process or the farm's registry; `0` bridges to the DR process. Unset, a `dr mcp` that is not the installed `dr` serves in process, and the installed one bridges. `project_status` (`server.serving`) says which. |

## HTTP

`dr mcp --http` finds or starts the DR process and prints its MCP endpoint, `http://127.0.0.1:<port>/mcp`, and the `0600` file holding its token, then exits. HTTP clients send the token as a bearer token (`Authorization: Bearer <token>`). The port and token change when the process restarts; the stdio bridge follows them, which is why it is the default.

See [cli/README.md](../../../cli/README.md#mcp-server) for the full command reference.
