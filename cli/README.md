# Documentation Robotics CLI

A command-line tool for managing comprehensive architecture models that span from business requirements through technical implementation.

For the idea behind Documentation Robotics, a worked example and the adoption path, read the
[field guide](https://tinkermonkey.github.io/documentation_robotics/).

[![npm version](https://img.shields.io/npm/v/@documentation-robotics/cli.svg)](https://www.npmjs.com/package/@documentation-robotics/cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

## What is Documentation Robotics?

Documentation Robotics helps you build and maintain a **federated architecture model** across 13 interconnected layers:

1. **Motivation** - Goals, requirements, stakeholders
2. **Business** - Business processes and services
3. **Product** - Personas, capabilities, features, workflows, milestones
4. **Security** - Authentication, authorization, threats
5. **Application** - Application services and components
6. **Technology** - Infrastructure and platforms
7. **API** - REST APIs and operations
8. **Data Model** - Entities and relationships
9. **Data Store** - Database schemas
10. **UX** - User interface components
11. **Navigation** - Application routing
12. **APM** - Observability and monitoring
13. **Testing** - Test strategies and cases

**Key Benefits:**

- Trace dependencies from business goals to implementation
- Export to industry standards (ArchiMate, OpenAPI, JSON Schema)
- Visualize your architecture in an interactive web interface
- Chat with AI (Claude Code or GitHub Copilot) about your architecture model
- Validate model integrity automatically

## Installation

### Global Installation (Recommended)

```bash
npm install -g @documentation-robotics/cli
```

### Local Installation (Project-Specific)

```bash
npm install @documentation-robotics/cli
```

### Verify Installation

```bash
dr --version
dr --help
```

### System Requirements

| Feature       | Requirement                       | Notes                               |
| ------------- | --------------------------------- | ----------------------------------- |
| Basic CLI     | Node.js 18+                       | All commands work                   |
| Visualization | Node.js 18+                       | Interactive web interface           |
| Chat          | Claude Code CLI or GitHub Copilot | AI-powered architecture discussions |

## Quick Start

### 1. Create Your First Model

```bash
# Initialize a new model
dr init --name "My Architecture" --author "Your Name"

# Add some elements (format: dr add <layer> <type> <name>)
dr add motivation goal "Ensure customer satisfaction" \
  --attributes '{"priority":"high"}'

dr add business businessservice "Order Management"

dr add api operation "Create Order" \
  --attributes '{"operationId":"createOrder","summary":"Create an order","tags":"orders"}'

# Link them: the service realizes the goal
dr relationship add business.businessservice.order-management \
  motivation.goal.ensure-customer-satisfaction --predicate realizes
```

Some types require attributes; `dr add` refuses an element that lacks one and names them, and
`dr schema node <layer>.<type>` (for example `dr schema node api.operation`) lists them first.
Element IDs are derived from the layer, type and name: `api.operation.create-order`.

### 2. View Your Model

```bash
# Show model summary
dr info

# List elements in a layer
dr list api

# Search for elements
dr search order

# Show element details
dr show api.operation.create-order
```

### 3. Visualize Your Architecture

```bash
# Open the viewer at this project (starts the DR process for your farm if it isn't running)
dr visualize

# Opens in your browser at http://127.0.0.1:8080/#/p/<project>/c/<checkout>/
# - Explore layers and relationships
# - Search and filter elements
# - Chat with Claude about your model
```

### 4. Export Your Model

```bash
# Export to ArchiMate (enterprise architecture standard)
dr export archimate --output model.xml

# Export API layer to OpenAPI spec
dr export openapi --layers api --output api-spec.yaml

# Export to Markdown documentation
dr export markdown --output docs/architecture.md
```

## Common Commands

### Model Management

```bash
dr init                     # Initialize new model
dr info                     # Show model information
dr validate                 # Validate model integrity
dr upgrade                  # Check for spec upgrades
dr project status           # Where the project stands with DR, and what to do next
dr merge-model %O %A %B %P  # git's merge driver for model files (git runs it; see below)
dr merge-changeset %O %A %B %P %X %Y  # git's merge driver for staged changesets (git runs it; see below)
```

`dr project status` is the CLI face of the `project_status` MCP tool: a session that has only the CLI runs
it first, as one with the dr MCP tools calls the tool. It prints the tool's JSON (`--task plan|review|reconcile`
says what the session is for, `--list <name>` with `--limit` and `--offset` pages one of its lists,
`--model <path>` names the project). Its `nextStep` names an MCP tool; `nextStep.cli` says which command does the
same thing (`changeset_brief` is `dr changeset brief`), with the step's arguments where the command takes them,
or that none does.

A next call that `dr project status` or `dr changeset brief|impact|verify|commit|show` names is printed as the
command that makes it, between backticks and quoted for a POSIX shell: a next page in `more`, a `next` (as its
`cli`), a warning's call. A call whose tool has no command, or with an argument no option takes, stays the tool
call, whole, with `rootPath`, and says so. When the command was given `--model`, a call an answer names,
`nextStep.cli` and a landing refusal's commands name that project, by `--model` or, having no such option, by `cd`.
A command written into a sentence mostly reads as written.

When `dr project status` or `dr changeset brief|impact` refuses, it says so in CLI terms: no `[mcp]` line on stderr, and the same table names
the command in its suggestions (`dr changeset list`, `--model`), or says that no command does it.

### Model Farms

A farm (`farm.yaml`) groups several projects' models so they can be synced and validated
together with cross-model references.

```bash
dr farm init                              # Create a farm in the current directory
dr farm add my-service                    # Register ./my-service; scaffolds my-service-model
dr farm add my-service --codebase ../my-service   # Sibling checkout outside the farm root
dr farm add my-service --new-model        # Scaffold even if the codebase has its own model
dr farm add my-service --model ../models/my-service   # Register an existing model explicitly
dr farm status                            # Pending changes per project
dr farm validate                          # Validate with farm-aware references
dr farm sync                            # Pull each project, report what changed and the codebase_extract to run
dr farm remove my-service [--delete-model]
```

A codebase that already carries a model (`documentation-robotics/model/manifest.yaml`, or
`model/manifest.yaml`, or `manifest.yaml` at the codebase path) is adopted in place by
`dr farm add` rather than shadowed by an empty duplicate: `farm.yaml` points at it, even outside
the farm root, and the other farm commands read and write it there. `--delete-model` never
deletes an adopted model, and `sync --auto-commit` leaves committing a model in another git
repository to that repository (reported as `git_committed: false` with a warning). See
[docs/FARM_AUTOMATION.md](../docs/FARM_AUTOMATION.md) for flags, JSON output and CI recipes.

### Working with Elements

```bash
dr add <layer> <type> <id>       # Add element
dr update <element-id>           # Update element
dr delete <element-id>           # Delete element
dr show <element-id>             # Show element details
dr list <layer>                  # List layer elements
dr search <query>                # Search elements
```

**Element ID Format**: `{layer}.{ElementType}.{kebab-case-name}`

Examples:

- `motivation.goal.customer-satisfaction`
- `business.service.order-management`
- `api.endpoint.create-order`
- `data-model.entity.user-profile`

**Important**: In CLI commands, element types use **lowercase** (e.g., `goal`, `service`, `endpoint`), while element names use **kebab-case** (e.g., `customer-satisfaction`). In generated element IDs, the type segment matches the CLI format (e.g., `motivation.goal.customer-satisfaction`).

**How a name becomes an ID**: `dr add`, the MCP `model_add` tool and code extraction (`codebase_extract`) derive the last part of an ID from the element's name by one rule, so the same name gives the same ID in each. An ID is derived once, when the element is created; later versions of the rule never rename an element.

| Name                       | ID ends in                 | Rule                                                                                                                 |
| -------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `Customer Management`      | `customer-management`      | Spaces and underscores are word breaks                                                                               |
| `GraphLayoutSnapshot`      | `graph-layout-snapshot`    | camelCase is split                                                                                                   |
| `Tier1Status`              | `tier1-status`             | A digit ends a word when a capitalised word follows (`3D` stays `3d`)                                                |
| `Node.js`                  | `node-js`                  | Dots, slashes and braces are word breaks                                                                             |
| `GET /`                    | `get-root`                 | A route on the root path                                                                                             |
| `3D Object Effect`         | `n-3d-object-effect`       | An ID starts with a letter, so a leading digit gets the prefix `n-`                                                  |
| a name over 100 characters | cut at a word, plus a hash | Long names (test titles) are cut and end with a hash of the whole name; MCP tools also read the uncut ID as this one |

See [Element Type Reference](../docs/ELEMENT_TYPE_REFERENCE.md) for comprehensive documentation of all element types by layer.

### Source File Tracking

Link architecture elements to their implementation source code:

```bash
# Add element with source reference
dr add api operation "Create User" \
  --attributes '{"operationId":"createUser","summary":"Create a user","tags":"users"}' \
  --source-file "src/api/endpoints/users.ts" \
  --source-symbol "createUser" \
  --source-provenance "extracted"

# Update element to add source reference
dr update api.operation.create-user \
  --source-file "src/api/endpoints/users.ts" \
  --source-symbol "createUser" \
  --source-provenance "extracted" \
  --source-repo-remote "https://github.com/example/repo.git" \
  --source-repo-commit "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b"

# Show element with source reference details
dr show api.operation.create-user

# Search elements by source file
dr search "" --source-file "src/api/endpoints/users.ts"

# Add source locations beside the element's others (repeatable; --source-file replaces them all)
dr update api.operation.create-user --add-source-location "src/api/validate.ts:validateUser" --add-source-location "src/api/errors.ts"

# Clear source reference from element
dr update api.operation.create-user --clear-source-reference
```

**Source Reference Options:**

| Option                  | Required                        | Description                                                                                                   | Example                               |
| ----------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `--source-file`         | When using source options       | Path to source file (relative to repo root). On `dr update` it replaces every source location the element has | `src/api/routes.ts`                   |
| `--add-source-location` | Optional, `dr update` only      | Adds `<file>[:symbol]` beside the element's other locations; repeatable                                       | `src/api/errors.ts:ApiError`          |
| `--source-symbol`       | Optional                        | Symbol name (function, class, variable)                                                                       | `createUser`                          |
| `--source-provenance`   | When using source options       | How reference was created: `extracted`, `manual`, `inferred`, `generated`                                     | `extracted`                           |
| `--source-repo-remote`  | Requires `--source-repo-commit` | Git remote URL                                                                                                | `https://github.com/example/repo.git` |
| `--source-repo-commit`  | Requires `--source-repo-remote` | Full 40-character commit SHA                                                                                  | `a1b2c3d4...`                         |

**Examples:**

```bash
# Source reference with minimal information
dr add security policy "Auth Validation" \
  --attributes '{"priority":1,"target":"endpoint"}' \
  --source-file "src/security/auth.ts" \
  --source-provenance "manual"

# Source reference with symbol and repository context
dr add application applicationcomponent "User Service" \
  --attributes '{"type":"service-component"}' \
  --source-file "src/models/user.ts" \
  --source-symbol "User" \
  --source-provenance "extracted" \
  --source-repo-remote "https://github.com/myorg/myapp.git" \
  --source-repo-commit "5a7b3c9d1e2f4a6b8c0d2e4f6a8b0c2d4e6f8a0b"

# Search for all elements in a source file
dr search "" --source-file "src/services/auth.ts"

# Search by file with additional filters
dr search "" --source-file "src/api/endpoints.ts" --layer api --type operation
```

**Provenance Types:**

- **`extracted`**: Automatically detected from source code via parsing/analysis tools
- **`manual`**: Manually linked by a person reviewing source code
- **`inferred`**: Determined through pattern matching and heuristics
- **`generated`**: Created automatically from code generation or model transformation

### Relationships & Dependencies

```bash
# Add relationships between elements (the predicate sets the direction)
dr relationship add business.businessservice.order-management \
                        motivation.goal.ensure-customer-satisfaction \
                        --predicate realizes

# List relationships for an element
dr relationship list business.businessservice.order-management

# Trace dependencies (see which elements depend on this one)
dr trace business.businessservice.order-management
```

### Visualization & Export

```bash
dr visualize                             # Interactive web UI
dr export <format>                       # Export model
  # Formats: archimate, openapi, json-schema, plantuml, markdown, mermaid-markdown, graphml
```

### AI-Powered Features

```bash
dr chat                                  # Auto-detect or use saved preference
dr chat claude-code                      # Use Claude Code, save as preference
dr chat github-copilot                   # Use GitHub Copilot, save as preference
```

**Note**: Chat requires either [Claude Code CLI](https://claude.ai/download) or [GitHub Copilot CLI](https://github.com/github/gh-copilot) to be installed and authenticated. The CLI will auto-detect available clients and prompt you to choose if both are installed. You can also explicitly specify which client to use.

### MCP Server

`dr mcp` connects an MCP-aware AI client to the [Model Context Protocol](https://modelcontextprotocol.io/) interface of your DR process, exposing the architecture model (list/show/search/add/update/delete/validate/export/trace elements, changesets, chat) as tools the client can call directly.

```bash
# The stdio bridge (run by your MCP client, not typically by hand)
dr mcp

# Find or start the DR process and print its MCP endpoint and token file
dr mcp --http
```

**One process for every project**: MCP is served by the DR process for your farm (`dr serve`), the same process that serves the viewer. `dr mcp` over stdio, started from the installed `dr`, is a bridge (a `dr mcp` started from any other binary, such as `node <checkout>/cli/dist/cli.js mcp`, serves in process instead; see **In process** below, and one stderr line at startup says which, with the serving CLI version). The bridge finds that process from its server record, starts it detached when none runs (or replaces one older than this CLI when nothing is using it), and forwards the client's messages to its `/mcp` endpoint with the process's token. The client's configuration holds no token.

**Which checkout**: each MCP session serves its own checkout, resolved through the farm's project registry: `DR_MCP_ROOT_PATH` when set, else the first of the client's MCP roots inside a registered project's checkout, else the first root (whose repository is then registered in the farm). Tool calls can still pass `rootPath`: it must be an existing absolute folder (anything else is refused by name, and nothing is read or written), and it is not looked up outside the git checkout it is in. A repository no farm project owns answers with `project` and `checkout` null and a `note` naming the command that registers it. The client's roots win over the working directory the `dr mcp` bridge started in: when they are in another checkout, the result's `note` says in one line which checkout the call used. Roots in two different checkouts get a `warning` asking for an explicit `rootPath`. A session's folders disagree when its roots are in more than one checkout, when they are in another checkout than the folder the bridge started in, or when a client gives no roots and the bridge started outside the checkout that would be served (a folder above the repositories, or an unregistered one). A call that writes, stages or indexes without `rootPath` is then refused, listing the `rootPath` of each checkout the session knows; reads still answer, with the `note` or `warning`, and start no automatic index. The server can't see the folder of a subagent that shares its coordinator's connection, so the same refusal applies, whether or not the folders agree, when the repository that would be written has more than one worktree (`git worktree list`): it lists the worktrees. A linked worktree counts while its folder is there, with or without a model; one deleted and not yet pruned does not. In such a repository every write passes `rootPath`, from the main worktree too. `DR_MCP_ROOT_PATH` counts as naming the checkout. Every tool result names the `project` and `checkout` it ran in. Nothing changes a process's working directory, so sessions in different checkouts never see each other's model.

**New worktrees index themselves**: the code index is gitignored and per checkout, so a new `git worktree` has none, and extraction and verification can't run until it is built (about 11 s). The first MCP tool call in a checkout that has a model but no code index starts the background `codebase_index` job and goes on without waiting; one start per checkout, even when several calls or sessions arrive together (a run in flight is joined, never started twice). A call with no `rootPath` that could mean another checkout (**Which checkout**, above) starts none, so in a repository with more than one worktree, new ones included, the job starts with the first call that names `rootPath`, or in a session pinned with `DR_MCP_ROOT_PATH`. A checkout whose index run has failed is not retried on every call: the failure is in `project_status` (`indexing.status: failed`, with `error` and `logPath`) and on the server's stderr, and `codebase_index` runs it again once the cause is fixed (no analyzer installed, no git commit yet). It only builds a missing index; a stale one is refreshed by `codebase_index`, or by `codebase_extract`'s `autoIndex`. The `dr` command line does not start it. To opt out, set `DR_AUTO_INDEX=0` (also `false`, `off`, `no`) in the environment of the DR process (`dr serve`, or `dr mcp` with `DR_MCP_IN_PROCESS=1`); restart the DR process (`dr serve --restart`) for it to take effect.

**Configuring an MCP client**: in Claude Code, install the `dr` plugin (see [MCP_SERVER.md](../integrations/claude_code/docs/MCP_SERVER.md)). In a cloud environment, the setup script must install `@documentation-robotics/cli` and `codebase-memory-mcp` and the repo's `.claude/settings.json` must enable the plugin; the plugin's session-start hook tells the agent when either program is missing (see [In a cloud environment](../integrations/claude_code/docs/MCP_SERVER.md#in-a-cloud-environment)). Other clients point at the `dr` binary:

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

**HTTP**: `dr mcp --http` (or `--transport http`) prints `http://127.0.0.1:<port>/mcp` and the `0600` file holding the process's token, then exits; the process keeps serving. Send the token as `Authorization: Bearer <token>`. The port and token change when the process restarts, which is why the stdio bridge is the default. `--port` and `--host` no longer apply (`dr serve --port` sets the port when it starts the process), and `--regenerate-key` only rotates the old standalone key, which nothing uses now.

**In process**: a `dr mcp` that is not the installed `dr` serves the tools in its own process, for one session, without the DR process or the farm's registry: its tools answer with that binary's own code and the session's environment, and its tools register no root in `~/.config/dr/farm.yaml` (the viewer tools, `review_open` and `viewer_link`, register the root they open and start the DR process only when this build is not newer than the running one, or than the installed `dr` when none runs; a newer build refuses and says to open the viewer from the installed `dr` or set `DR_MCP_IN_PROCESS=0`, so a checkout build never starts or takes over the process the installed `dr` shares, and `restart: true` is refused in process). The installed `dr` is the package the `dr` on your PATH resolves to, or the global `node_modules` beside the running node, through symlinks (an install whose `dr` is a Volta or pnpm shim isn't found, so its `dr mcp` serves in process: `DR_MCP_IN_PROCESS=0` bridges it). `DR_MCP_IN_PROCESS=1` serves in process whichever binary runs (for a client that must not start a background process), and `DR_MCP_IN_PROCESS=0` bridges whichever it is. `project_status` says which in `server.serving`, beside `server.version` and `spec.bundledSpec`.

## Configuration

### Model Structure

Model data and changesets are stored in the `documentation-robotics/` directory:

```
your-project/
├── documentation-robotics/
│   ├── .gitignore          # *.tmp: what a write cut short leaves behind
│   ├── model/
│   │   ├── manifest.yaml                    # Model metadata
│   │   ├── 01_motivation/
│   │   │   ├── goals.yaml
│   │   │   └── ...
│   │   ├── 02_business/
│   │   │   ├── services.yaml
│   │   │   └── ...
│   │   └── ...
│   └── changesets/
│       ├── feature-x/
│       │   ├── metadata.yaml   # Changeset metadata
│       │   ├── changes.yaml    # Staged changes (merged by element, see below)
│       │   └── unstaged.yaml   # Tombstones of unstaged changes, once any (merged by entry)
│       ├── ...
│       └── .gitattributes  # merge=union for changes.yaml and unstaged.yaml, for a clone without dr's driver
```

`documentation-robotics/.gitattributes` marks the model's YAML files `merge=dr-model` (see below).

**Merging model files across branches**: `dr merge-model %O %A %B %P` is a git merge driver for the model's layer files and `relationships.yaml`. It merges a layer file by element and `relationships.yaml` by row, three ways and field by field, and writes the result sorted. When both branches changed the same field of one element to different values, it doesn't choose: it leaves conflict markers around that one entry, merges the rest, and git reports the conflict. Metadata stamps (`updated_at`, `version`) are the exception: the later one is kept. A file it can't read as a model file goes to git's own line merge. `documentation-robotics/.gitattributes` marks the model's YAML files `merge=dr-model`, and dr registers the driver in each clone's `.git/config` (git config isn't committed) from `dr init`, `dr upgrade` and the first changeset write there; one registration covers a repository's worktrees. The registered driver runs `dr merge-model` when `dr` is on the PATH of the shell git merges in, and `git merge-file` otherwise (a git client whose PATH lacks `dr` merges by line). GitHub's merge button and other hosts run no custom driver, so a PR merged there relies on the sorted layout alone. `dr upgrade` flags a clone that has the attribute and no driver.

**Merging one changeset across branches**: `dr merge-changeset` is the merge driver for a staged changeset's `changes.yaml` and `unstaged.yaml`. It puts each branch's changes on the element they were made on, also where the other branch renamed it, and stops where the two clash, naming the elements and the calls that settle it; dr doesn't read the changeset until then. dr registers it beside the model's driver, as `merge.dr-changeset` in `.git/config` and two lines in `.git/info/attributes`. To keep it out, set `git config dr.changesetMerge false`, and delete the two lines if they are there. With no `dr` on the PATH, or on a host's merge button, git merges these files by line, and the landing refuses a merge commit that went wrong. See [One plan on two branches](../docs/CHANGE_MODELING.md).

**Spec-version migrations**: When the model's spec version is older than the CLI's bundled spec (e.g. after a layer renumbering), run `dr upgrade` to migrate the on-disk model in place — see `MigrationRegistry` in `cli/src/core/migration-registry.ts` for the supported version paths. `dr upgrade` also applies catalog changes (renamed element types, retired relationship types) to a model already at the current spec version, since the catalog can change between version bumps; see `cli/src/core/catalog-migration.ts`. A relationship whose type was retired with no replacement is dropped from the model and written to a staged changeset, `upgrade-drops-<spec version>`: a record that never lands, listing each dropped relationship and the relationship types the catalog still has between the same element types, to restore from by hand. `dr upgrade --dry-run` counts the drops and names that changeset. See [What an upgrade drops](../docs/CHANGE_MODELING.md#what-an-upgrade-drops). The plan and `dr upgrade --dry-run` list every file the run would touch outside `documentation-robotics/model/`, by group (the spec reference, each installed integration's files, layer reports, `.gitignore` and `.prettierignore` lines, the merge drivers for the model and for a changeset: the model's `.gitattributes`, and this clone's `.git/config` and `.git/info/attributes`), and the dry run rehearses the model step on a copy, so it names the model files that would change and what the upgraded model would still fail validation on. `dr upgrade --model-only` migrates the model (and installs the per-checkout spec reference) and leaves the rest alone. In a repository that tracks files under `.dr/`, installing the reference changes them: the plan names the tracked files it rewrites or removes and the untracked ones it adds. A model file whose data does not change is not rewritten, so an upgrade that only stamps the version changes only the manifest. When the new spec requires attributes the model leaves empty, the values that follow plainly from the element itself (an operation's `operationId` from its name, say) are staged in a changeset, `upgrade-fills-<spec version>`, to review and land with `dr changeset commit`; they are never written to the base model, and what has no such value is listed per element. Files and folders in an integration folder that an earlier CLI installed under that name, and that this CLI's integration no longer has, are listed as leftovers; each is removed only when you pick it in a terminal or name it with `--remove-stale <path>...` (`--remove-stale` alone removes all that are listed). A project's own `dr-` named files are never listed. A second run does not stage derived values that an unlanded `upgrade-fills` changeset already holds. A long list (integration files, model files, derived values, elements with errors) shows its first entries with the true total and how to see the rest; `--full` lists every item, and the counts and the validation result always cover everything.

### Specification Reference

When you run `dr init`, the CLI installs a copy of the compiled Documentation Robotics specification to `.dr/spec/`:

```
your-project/
├── .dr/
│   ├── spec/
│   │   ├── manifest.json        # Index of the layers and the spec version
│   │   ├── base.json            # Base schemas and predicates
│   │   └── {layer}.json         # One per layer (13): node and relationship schemas
│   ├── manifest.json
│   └── README.md
```

**What this enables:**

- `dr schema layers` - List all architecture layers
- `dr schema types <layer>` - Show valid element types for a layer
- `dr schema node <spec_node_id>` - View detailed node type schema
- `dr schema relationship <type>` - Show valid relationships for a type
- `dr conformance` - Validate model against layer specifications

**Important:**

- The `.dr/` directory is ephemeral and should be git-ignored. `dr init` and `dr upgrade` add
  `/.dr/` to the project's `.gitignore` when nothing ignores it yet (commit that change), in place
  of any `.dr` rule or comment already there, and leave a `!/.dr/` line alone. Where the
  `.gitignore` they (or `dr analyzer tier1 enable`) write would not hide a `tier1.json` that holds a
  key, because a removed line was all that hid it, say, the file ends with a line naming it (or
  a folder above it), and the plan says so
- When git already tracks files under `.dr/`, an ignore rule alone would leave them tracked and
  unstageable, so `.gitignore` and the index are left alone until you choose (`dr upgrade` still
  rewrites the spec reference there, and its plan names each file): `dr upgrade` asks in a terminal, and takes
  `--dot-dr untrack` (remove them from the index and ignore `.dr/`), `--dot-dr keep-tracked`
  (ignore the rest of `.dr/`, keep those paths tracked) or `--dot-dr skip` otherwise. The plan
  names the lines each choice writes to `.gitignore`, the lines about `.dr` it removes, the files it
  takes out of git's index and, for `keep-tracked`, the files a removed line hid that `git status`
  will now list
- A `.git` that git can't read (no `HEAD`, unreadable permissions, a broken worktree link) stops
  the upgrade before it writes anything: what git tracks under `.dr/` is unknown there
- A fresh clone or worktree has no `.dr/spec`. `dr validate` says so in one line and validates all
  the same, against the spec the CLI carries; `dr upgrade` installs the reference
- Run `dr upgrade` to update the spec reference after CLI updates

### Tier 1 Classification (Opt-In, Per Checkout)

`dr analyzer classify` sorts the indexed project's symbols into model layers and types. Its rules
(Tier 0) need no network. Tier 1 sends the symbols the rules leave open to a decision model, and
is off until you enable it in a checkout:

```bash
dr analyzer tier1 enable --provider cloudflare-workers-ai --model clef   # prompts for keys, no echo
dr analyzer tier1 enable --provider cloudflare-workers-ai --model clef --use-env --monthly-cap 5
dr analyzer classify                # Tier 0, then Tier 1 (suggestions only; nothing is written)
dr analyzer classify --tier0-only   # never touches the network
```

- The setting lives in `.dr/analyzers/<analyzer>/tier1.json`, created with mode 600. `enable`
  adds `/.dr/` to `.gitignore` when nothing ignores it (commit that change), and won't write it when
  git tracks files in its folder. Tier 1 refuses a `tier1.json` that git tracks, one reached
  through a symbolic link, or one holding keys that others can read.
- No command writes a key into the file when git would add it, or when there is a `.git` and git
  can't say (not installed, or a repository it can't read): `enable` and `set` stop, leave the file
  as it is and say what to fix. A file written outside git can be added after a `git init`, so
  `status`, `test` and the `tier1_status` tool warn once git would add one that holds a key.
- Keys can stay out of the file: `--use-env` takes `CLOUDFLARE_ACCOUNT_ID` and
  `CLOUDFLARE_API_TOKEN` (a token with Workers AI permission), or `OPENROUTER_API_KEY`, from the
  environment. The CLI reads no
  `.env` file. `dr analyzer tier1 status` shows where each key comes from, never its value.
- Each request carries one symbol's card (its name, signature, docstring, callers, callees, file
  imports and up to 40 source lines) to the provider named in the file; every run says so before
  sending. `dr analyzer tier1 test` sends one synthetic card to check the configuration.

**Through OpenRouter.** OpenRouter's Decisions API reaches Clef from several upstreams and Jev
from TypeSafe. **It is in alpha and may change**: if it does, Tier 1 stops with the reason and the
run goes on with Tier 0. You name the upstreams allowed to receive card text; every request pins
them (`only`), with no fallbacks and `data_collection: "deny"`, and a response from any other
upstream stops the run. The run notice names OpenRouter and each upstream that answered. DR checks
the serving provider each response names (DeepInfra, Cloudflare); the exact variant, such as `fp8`
in `deepinfra/fp8`, is enforced by OpenRouter's `only`, since responses don't name it.

```bash
dr analyzer tier1 enable --provider openrouter --model cloudflare/clef --upstreams cloudflare
dr analyzer tier1 enable --provider openrouter --model typesafe/jev-1.14 --upstreams typesafe --use-env
dr analyzer tier1 set upstreams cloudflare,deepinfra/fp8   # OpenRouter provider slugs
dr analyzer tier1 test              # one probe per upstream, each pinned to it, to compare them
```

The key is prompted for, or `--use-env` takes `OPENROUTER_API_KEY`. Models: `cloudflare/clef` and
`cloudflare/clef-flash` (with Clef's thresholds, whichever upstream serves them),
`typesafe/jev-1.14` and `typesafe/jev-1.13` (no thresholds yet: every card escalates with its
hint). Aliases such as `~typesafe/jev-latest` are refused: pin a versioned id. DeepInfra serves Clef
at fp8 (`deepinfra/fp8`), which may answer slightly differently: with a single upstream the cache
keeps its answers apart from other hosts', so allowing exactly one gives the most stable answers.

**Suggest or stage.** In an agent's `codebase_extract` run, Tier 1 either suggests (each card the
rules leave open carries its answer, and nothing is staged or hidden until the agent accepts the
"accept" band with the user's agreement) or, for a model whose recommended thresholds DR verified on
a held-out codebase, stages: the elements it is confident of are staged in the as-built changeset
without the agent (each marked as decided by Tier 1, `confirmed: auto`), and the symbols it is
confident are not elements are left out (counted). Everything else still goes to the agent. No
model is verified yet, so for now every model suggests. Stage mode applies only to the provider the
model was verified through, and only while DR sends the criteria it was verified with. Which one
applies, and why, is in `dr analyzer tier1 status` (`Mode:`). To keep Tier 1 from staging or hiding
anything without the agent, whatever DR's verdict:

```bash
dr analyzer tier1 set mode suggest   # back to DR's verdict with: dr analyzer tier1 set mode auto
```

Thresholds you override in `tier1.json` (`thresholds`) were never verified, so they always suggest.

**Spend.** Tier 1 spends at most $20 a month per checkout by default. Change it with
`dr analyzer tier1 set monthly-cap <dollars>` (0 sends nothing and uses only answers already
cached). See this month's spend with `dr analyzer tier1 status`. When the cap is reached,
classification goes on without Tier 1 until the next month (UTC); answers already cached are still
used. The ledger is per checkout, so it can't see spend from other clones or machines on the same
account: set a spending limit with the provider as well where it offers one. It keeps this month's
and last month's lines; older ones are pruned at the end of a full run.

**The index fills the cache.** Once a checkout has opted in, each `codebase_index` run (the MCP
tool) goes on after the index with a `classifying` phase: it asks Tier 1 about every symbol the
rules leave open, as `dr analyzer classify` does, so a following `codebase_extract` answers from
the cache. The index is ready as soon as it is built; the fill runs in the background and its
progress, estimate and cost are in the job (`job.tier1`), `project_status` and
`dr analyzer tier1 status` (state `warming`). It counts against the monthly cap like any run and
stops at it. It stages nothing and never writes the model. What it costs, with Clef on Workers AI
($0.0011 a card, four at a time): the first fill of a repository of about 4,000 such symbols is
about $4.50 and 12 minutes; later fills ask only what changed, a few cents for a typical commit and
about $1 for a large refactor. A cancelled or replaced run keeps what it asked. To skip the fill
for one run, an agent passes `tier1: false` to `codebase_index`, and `cancelFill: true` stops a
running fill; `dr analyzer index` on the command line never fills.

**Cache.** Answers are cached under `.dr/analyzers/<analyzer>/tier1-cache/`, keyed by everything
the model is sent, so a cached answer is never used for different content; it prunes and repairs
itself and needs no attention. `dr analyzer tier1 cache status` shows it, and
`dr analyzer tier1 cache clear` deletes it (refilling costs money; it prints the estimate).
`dr analyzer tier1 disable` deletes `tier1.json` and keeps the cache and the ledger;
`disable --clear-cache` deletes the cache too.

### AI Chat Setup (for Chat Features)

The chat functionality supports two AI CLI tools. You need at least one installed:

#### Option 1: Claude Code CLI

1. Visit https://claude.ai/download
2. Follow installation instructions for your platform
3. Authenticate with your Anthropic account
4. Verify: `claude --version`

#### Option 2: GitHub Copilot CLI

1. Install GitHub CLI: https://cli.github.com/
2. Install Copilot extension: `gh extension install github/gh-copilot`
3. Authenticate: `gh auth login`
4. Verify: `gh copilot --version`

**Client Selection**:

- **Auto-detection**: The first time you use `dr chat`, if both clients are available, you'll be prompted to choose one.
- **Explicit selection**: You can specify a client directly (e.g., `dr chat github-copilot` or `dr chat claude-code`).
- **Preference storage**: Your client choice is saved in the model manifest for future sessions. You can change it anytime by explicitly specifying a different client.

### Visualization Server

One DR process per farm serves the viewer for every project and checkout (`dr serve`).
`dr visualize` makes sure it runs, starting it in the background when none does, and opens the
viewer at the checkout the path (default: the working directory) is in. A repository with a model
that no project owns yet is added to the farm first, as `dr farm add` would.

```bash
# Open the viewer at this checkout (starts the DR process when it isn't running)
dr visualize

# Another project, or a worktree: same process, its own checkout
dr visualize ../other-project

# Print the link instead of opening the browser
dr visualize --no-browser

# Start-only options: used when dr visualize starts the process
dr visualize --port 3000 --read-only
dr visualize --viewer-path ./dist/embedded/dr-viewer-bundle

# The DR process (pid, port, CLI version, tabs, MCP sessions, DrBot turns) and any older per-project viewers
dr visualize --list

# Stop the DR process; --all also stops older per-project viewers
dr visualize --stop
dr visualize --stop --all
```

- **The link** is `http://127.0.0.1:<port>/#/p/<project>/c/<checkout>/?token=<token>`. The token is
  in the fragment, which a browser never sends. Every route but `/` and `/health` requires it, so
  `--no-auth` and `--token` are refused.
- **Start-only options.** `--port` (where the port search starts), `--viewer-path`,
  `--with-danger`, `--read-only` and `--with-changesets` apply only when `dr visualize` starts the
  process; it passes them to `dr serve`. When the process is already running, a notice says which
  were not applied: `dr visualize --stop`, then run it again, to start it with them.
- **Lifetime.** The process exits after `DR_VIEWER_IDLE_HOURS` (24; `0` means never) with no
  browser tab, MCP session or DrBot turn, and no request. `--idle-exit` and `--exit-with-parent`
  no longer apply and are refused.
- **`--list`** shows the process for the farm in use, from its server record and its `/health`.
  Below it, it lists the per-project viewers that CLI 0.7.x and earlier left running, each with the
  reason the process's start-up sweep kept it: started from a terminal, a browser tab connected,
  its tabs could not be read, or its pids could not be confirmed (an unused one that `review_open`
  started is stopped by the next start). `--json` gives the same to a script.
- **After a CLI upgrade** the running process keeps its old code until it restarts. It restarts
  itself as soon as no browser tab, DrBot turn or request is using it (MCP sessions reconnect on
  their own). While one is using it, the next tool call of a `dr mcp` session is handed to a
  second process on the installed CLI, which takes over the farm's record: the old process keeps
  serving its open tabs until they close, so two processes may run for a while. Until a session
  is handed over, the old process refuses to write the model, saying both versions and the
  installed CLI's command that finishes the write (`dr add`, `dr relationship add`,
  `dr changeset apply`); `changeset_commit_preview` is never refused, it writes nothing.
- **`dr serve --restart`** moves the shared process onto the installed CLI without dropping other
  sessions' work: run it after installing a new `dr` (an install playbook can). The process stops
  taking DrBot turns, waits for a moment with no request or turn in flight (`--wait <seconds>`,
  default 300), gives up its record and exits; a process on the installed CLI starts on the same
  port with the same token, so open tabs and `dr mcp` sessions reconnect to it. If something is
  still running when the wait ends, nothing is cut: the old process serves on and the command
  exits 1, to be run again later. `--json` prints the outcome. A process from CLI 0.22.0 or
  earlier can't hand over: when idle it is replaced on its port, and when in use a new process
  starts beside it (as above). A process attached to a terminal (`--foreground`) is restarted
  there. `dr serve --stop` stops the process every session shares, with its tabs and DrBot turns:
  use it only when nothing else is connected.
- **`--stop`** stops the process with the same confirmed stop as `dr serve --stop`.
  **`--stop --all`** also stops every per-project viewer whose pids are confirmed. A viewer found
  only in the process table (its record was lost, or a session with another `DR_STATE_DIR` started
  it) is named and left running unless you add `--include-unrecorded`.
- `--stop` signals an old per-project viewer only when it is confirmed to be that viewer. Where the
  process table can be read, it decides: the recorded pid started no later than its record, is a
  `dr visualize` launcher, and has a server under it whose script is the dr CLI's. Where it cannot be
  read, the viewer must name itself on `/health`, which it does only for a caller with its token.
  Before a SIGKILL the start time is read again; a reused pid is never signalled.
- **A test suite's own process.** An end-to-end suite (the viewer's Playwright suite, say) runs an
  isolated process with its own farm, state and token, and leaves the user's process alone:

  ```bash
  (umask 077; openssl rand -hex 24 > e2e/token)   # the suite's token, readable by you alone
  DR_FARM_PATH=e2e/farm dr serve --foreground --json \
    --state-dir e2e/state --port 8099 --token-file e2e/token --viewer-path dist/embedded/dr-viewer-bundle
  # prints {"ready":true,"pid":...,"port":8099,"url":"http://127.0.0.1:8099/","projects":[...]} on stdout once it serves
  dr serve --stop --state-dir e2e/state
  ```

  `--state-dir` keeps its record, token file and log in that folder, makes `--port` the exact port
  (it fails rather than move to another), and skips the start-up sweep (`--no-sweep` does that
  alone). It needs a farm of its own: the user farm is refused. `--token-file` is taken only with
  `--state-dir`, and only from a file you own that no one else can read (mode 600), as ssh takes a
  key. With `--json` the process's log goes to stderr, so stdout carries the ready line alone.
  `/health` answers without the token; every other route needs it.

Neither command gives a partial answer as if it were whole:

- `--list` ends with how many per-project viewers it found and where (the registry, the process
  table), what reading the registry removed (stale records, old logs), and what it leaves out:
  viewers the registry has lost when the process table cannot be read (no `ps`, or
  `DR_VIEWER_PROCESS_SCAN=off`), processes it could not confirm to be dr's, other users' viewers, and
  registry records it could not read. `--json` carries the same as `caveats`, `processScan`,
  `counts` and `swept`. It never claims to be complete.
- `--stop --all` ends with how many per-project viewers were running and how many it stopped. It
  names each one it did not stop, with its pid and why, and exits 1 when any is still running.

**Time limits** are settings, each with a default and an environment variable. `dr visualize --list --json`
prints the values in effect (`settings`), and a value that cannot be used is reported instead of being
replaced quietly.

| Variable                             | Default | What it sets                                                                              |
| ------------------------------------ | ------- | ----------------------------------------------------------------------------------------- |
| `DR_VIEWER_IDLE_HOURS`               | 24      | Idle time before the DR process exits. `0` means never.                                   |
| `DR_VIEWER_HEALTH_TIMEOUT_MS`        | 1500    | How long a viewer gets to answer its health check.                                        |
| `DR_VIEWER_HEALTH_RETRY_TIMEOUT_MS`  | 5000    | The second try, made when none answered, before `review_open` calls a viewer unreachable. |
| `DR_VIEWER_STATUS_HEALTH_TIMEOUT_MS` | 500     | How long `project_status` gives a viewer to answer (the retry twice that), to stay fast.  |
| `DR_VIEWER_STOP_TIMEOUT_MS`          | 8000    | How long a viewer gets to exit after SIGTERM before `--stop` or a restart kills it.       |
| `DR_VIEWER_LOG_KEEP_DAYS`            | 7       | How long the log of a viewer that is gone is kept.                                        |
| `DR_VIEWER_LIFETIME_CHECK_MS`        | 30000   | How often the DR process checks whether it is idle.                                       |

`DR_VIEWER_PROCESS_SCAN=off` makes `--list` and `--stop` use the registry alone and never read the process
table; they say so.

**Custom Viewer Path**:

The `--viewer-path` option allows you to serve a custom web UI instead of the default embedded viewer:

- Point to a directory containing `index.html` and supporting files (CSS, JS, assets)
- Useful for developing custom viewers or using bundled distributions
- The server will serve static files from the specified path with proper MIME types
- Path traversal protection is enforced for security

**Example custom viewer structure**:

```
my-viewer/
├── index.html          # Entry point
├── assets/
│   ├── style.css      # Stylesheets
│   ├── script.js      # JavaScript
│   └── logo.png       # Images
└── ...                 # Other static files
```

## Generating Layer Reports

To generate markdown reports for the architecture layers, from the repository root:

```bash
npm run generate:layer-reports
```

This command:

- Loads the node schemas, relationship schemas, layer definitions and predicates from `spec/`
- Computes per-layer statistics and relationship classifications
- Generates 13 markdown reports in `spec/browser/` with Mermaid diagrams
- Generates `spec/browser/README.md` with overview and dependency matrix

**Output Location**: `spec/browser/{NN}-{layer-name}-layer-report.md`

**When to Regenerate**:

- After modifying layer definitions in `spec/layers/*.layer.json`
- After adding/modifying node schemas in `spec/schemas/nodes/`
- After adding/modifying relationship schemas in `spec/schemas/relationships/`
- Before creating a new spec version release

**Git Integration**: The generated reports in `spec/browser/` are committed to git for easy browsing on GitHub. Regenerate them before spec releases to keep documentation in sync with specification changes.

## Example Workflows

### Analyzing Dependencies

```bash
# Find all dependencies and dependents of a business service
dr trace business.businessservice.order-management

# Show only what it depends on
dr trace business.businessservice.order-management --direction up

# Show dependency metrics
dr trace business.businessservice.order-management --metrics
```

### Managing Relationships

```bash
# Add a relationship between business processes
dr relationship add business.businessprocess.order business.businessprocess.payment \
  --predicate flows-to

# List all relationships for an element
dr relationship list business.businessprocess.order

# Delete a relationship (works even when an endpoint element no longer exists)
dr relationship delete business.businessprocess.order business.businessprocess.payment

# Remove rows whose source or target no longer resolves to an element
# (matches both UUID ids and dotted paths; --dry-run lists without writing)
dr relationship prune --dry-run
dr relationship prune --layers api application --format json
```

`dr delete` removes the relationships that name the deleted element, so `prune` is for models
that already carry dangling rows (earlier deletes, hand edits, imports). Inside an active changeset
it stages the removals instead of writing `relationships.yaml`.

### Staging Workflow

The staging feature allows you to safely prepare and review changes before committing them to the base model:

```bash
# Create a changeset for your changes
dr changeset create user-mgmt-v2 \
  --intent "Redesign user management system"

# Activate the changeset to track changes
dr changeset activate user-mgmt-v2

# Now make your changes - they will be tracked automatically
dr add api operation "List Users" \
  --attributes '{"operationId":"listUsers","summary":"List users","tags":"users"}'

# Preview how staged changes will merge with the base model
dr changeset preview

# View changeset details
dr changeset show

# Commit when satisfied (checks for drift and validates changes)
dr changeset commit

# Or discard if you change your mind
dr changeset discard
```

**Key Features:**

- **Activate for tracking**: Activate a changeset to automatically track all changes
- **Virtual preview**: See merged view before committing
- **Drift detection**: Alerts if base model changed since changeset creation
- **Export/Import**: Share changesets across team or save for backup

**Changeset Status:**

- `staged`: Changes are prepared but not applied (default)
- `committed`: Changes have been applied to base model
- `discarded`: Changes were abandoned
- `recorded`: A verification record whose plan has landed; it never lands itself

How a change is planned, verified and landed: [CHANGE_MODELING.md](../docs/CHANGE_MODELING.md).

### Tracking Changes

> ⚠️ **IMPORTANT**: Changesets must be **ACTIVATED** to track changes.
>
> After creating a changeset:
>
> 1. `dr changeset create "my-changes"`
> 2. `dr changeset activate "my-changes"` ← **DON'T FORGET THIS**
> 3. Make your changes (add/update/delete)

```bash
# Create a changeset
dr changeset create "v2.0 API migration" \
  --intent "Update to new API structure"

# Activate the changeset to track changes
dr changeset activate "v2.0 API migration"

# Now make your changes - they will be tracked
dr update api.operation.list-users --name "List users v2"
dr add api operation "Delete User" \
  --attributes '{"operationId":"deleteUser","summary":"Delete a user","tags":"users"}'

# List changesets
dr changeset list

# Review changes
dr changeset show "v2.0 API migration"

# Apply a changeset
dr changeset apply "v2.0 API migration"

# Revert if needed
dr changeset revert "v2.0 API migration"

# Deactivate when done
dr changeset deactivate
```

## Getting Help

### Command-Line Help

Every command includes detailed help:

```bash
dr --help                    # Show all commands
dr <command> --help          # Command-specific help
dr add --help                # Show element add help
dr relationship --help       # Relationship commands
```

### Documentation

- 📚 [Full Specification](https://github.com/tinkermonkey/documentation_robotics/tree/main/spec) - The 13-layer model in detail
- 🛠️ [Contributing Guide](./CONTRIBUTING.md) - For developers working on the CLI
- 📦 [npm Package](https://www.npmjs.com/package/@documentation-robotics/cli)

### Community

- 🐛 [Report Issues](https://github.com/tinkermonkey/documentation_robotics/issues)
- 💬 [Discussions](https://github.com/tinkermonkey/documentation_robotics/discussions)
- 🌟 [GitHub Repository](https://github.com/tinkermonkey/documentation_robotics)

## Utilities

### Export Python Annotations

For migrating Python CLI annotation metadata, a utility script is available:

```bash
bun run src/utils/export-python-annotations.ts
```

This utility exports Python CLI annotations to a processable format, used during migrations between CLI versions.

## Relationship Audit

The relationship audit system provides comprehensive analysis of intra-layer relationships:

- **Coverage Analysis**: Measures isolation, density, and predicate utilization
- **Duplicate Detection**: Identifies semantic overlaps using predicate semantics
- **Gap Analysis**: Detects missing relationships based on layer standards
- **Balance Assessment**: Evaluates relationship density against node type targets
- **AI Assistance**: Optional Claude Code CLI integration for recommendations

See "Relationship Audit" in [docs/CODEBASE.md](../docs/CODEBASE.md#relationship-audit) for detailed usage instructions.

## Validation

### Local Validation

Since pre-commit hooks for validation were removed in favor of CI-based validation, developers who want local feedback before committing can use the following commands to validate their changes:

#### Validate Model Conformance

Validate your architecture model against the layer specifications:

```bash
# Validate entire model
dr conformance

# Validate specific layers
dr conformance --layers motivation,business,api

# Check model statistics and summary
dr info
```

#### Validate Specifications (During Development)

If you're developing locally and modifying the specification files:

```bash
# Validate spec schemas are correct
dr validate --schemas

# List schema information for debugging
dr schema layers           # List all layers
dr schema types <layer>    # List valid types for a layer
dr schema node <id>        # Show node schema details
```

#### Schema Synchronization

After modifying specification files in `spec/`, ensure the CLI has the latest schemas:

```bash
# Sync spec schemas to CLI bundled schemas
npm run sync-schemas

# Build CLI with updated schemas
npm run build
```

These commands provide immediate feedback during development, allowing you to catch validation errors locally before pushing to CI.

## Troubleshooting

### "dr: command not found"

```bash
# Check if npm global bin is in PATH
npm config get prefix

# Add to PATH (macOS/Linux)
export PATH="$(npm config get prefix)/bin:$PATH"

# Make permanent (add to ~/.bashrc or ~/.zshrc)
echo 'export PATH="$(npm config get prefix)/bin:$PATH"' >> ~/.bashrc
source ~/.bashrc
```

### Module or Build Errors

```bash
# Clear and reinstall
rm -rf node_modules package-lock.json
npm install
```

### A fresh worktree: `dist/` for the unit tests (#2236)

A fresh `git worktree` has no `node_modules`, generated sources or `dist/`. Run `npm ci` at the repo root, in `cli/` and in `cli-validation/test-suite`, then `npm run build` in `cli/`. The unit tests import `dist/`, and `npm test`, `npm run test:unit` and the other test scripts stop and say what is missing.

`npm run build` also downloads the viewer bundle, which fails offline and in a sandbox without network access (`src/viewer` stays missing). `npm run build:dist` is the build without it: it generates the sources, runs `tsc` and copies the schemas, which is all the unit tests need. It leaves out the viewer, the esbuild pass and the bundled integrations, so run the full `npm run build` before using `dist/cli.js` as the CLI, and before the integration and smoke tests, which spawn it.

`bun` is in `cli/node_modules/.bin`, and the npm scripts put it on the PATH. To call it yourself (`bun test <file>`), run `export PATH="$PWD/node_modules/.bin:$PATH"` from `cli/` first, or use `npx bun test <file>`.

### "Bun's postinstall script was not run"

`npm run build`, `npm test` and the other test scripts repair this themselves. If you call `bun` directly, run the one-line fix from `cli/`:

```bash
npm rebuild bun
```

This happens in a worktree installed with `--ignore-scripts`: the local `bun` package has no binary and shadows a working global bun.

### Chat Not Working

Ensure at least one AI CLI tool is installed and authenticated:

#### For Claude Code

```bash
# Check installation
which claude

# Verify authentication
claude --version
```

If not installed, visit https://claude.ai/download

#### For GitHub Copilot

```bash
# Check installation
gh copilot --version

# Or check for standalone copilot
which copilot

# Authenticate GitHub CLI
gh auth login
```

If not installed, see instructions above in the "AI Chat Setup" section.

## What's Next?

- ⭐ **Star the project** on [GitHub](https://github.com/tinkermonkey/documentation_robotics)
- 📖 **Read the spec** to understand the 13-layer model
- 🎨 **Try visualization** with `dr visualize`
- 🤖 **Chat with AI** about your architecture (Claude Code or GitHub Copilot)
- 🚀 **Export to standards** (ArchiMate, OpenAPI)

## License

MIT © Documentation Robotics Contributors

---

**Made with ❤️ by the Documentation Robotics community**
