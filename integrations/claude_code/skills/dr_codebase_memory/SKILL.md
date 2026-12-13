---
name: dr_codebase_memory
description: Graph-based code intelligence through the dr MCP server (codebase_index, codebase_query, codebase_verify, codebase_extract, codebase_tests) to understand codebase structure, discover elements and check the model against the code; the dr analyzer commands are the same graph for a terminal
triggers:
  [
    "what endpoints exist",
    "endpoints",
    "what calls",
    "call graph",
    "is the model complete",
    "what services exist",
    "analyzer",
    "codebase memory",
    "reindex",
    "freshness",
    "code structure",
    "extract workflows",
    "code changes verification"
  ]
---

# Codebase Memory Skill

**Purpose:** Teaches agents when and how to ask the code graph, through the dr MCP server, for structural code intelligence rather than running grep+Read loops to understand codebase structure. The `dr analyzer` commands later in this skill are the same graph for a terminal, for when the dr MCP server is not connected.

**What the graph is for:** it is evidence you interpret, never an answer. The analyzer finds what the
index reports (declarations, calls, routes); you read the code and decide what it means for the model
and which spec patterns it fits. Anything the graph can't see or confirm is yours to check by reading
the code: it is not counted as missing, and not accepted away.

**In an MCP session, ask the graph with `codebase_query`.** The graph is reached only through the dr
MCP server, never through the analyzer's own server (the analyzer behind it is meant to be
replaceable, so DR resolves its project name and queries its index for you). Call `codebase_index`
first if the index is not fresh, then:

- `view: "schema"` lists the node labels and edge types the graph holds, with counts. Start here when
  you are unsure what to ask.
- `cypher` runs a read-only graph query and returns rows: routes
  (`MATCH (r:Route) RETURN r.name AS route, r.qualified_name AS qn`), decision records
  (`MATCH (a:ADR) RETURN a.name AS name, a.file_path AS file`), which files import which
  (`MATCH (a)-[:IMPORTS]->(b) RETURN DISTINCT a.file_path AS src, b.file_path AS dst`), counts
  (`MATCH (r:Route) RETURN count(*) AS n`) and callers. Give every returned value an `AS` alias.
- `view: "components"` and `"clusters"` give the analyzer's own groupings of the code, for questions
  about architecture.

Lists are pages with the true total (`page.total`) and the next offset (`page.nextOffset`): repeat
the call with it for the rest. The `dr analyzer` commands below are the same graph for a terminal.

**Tests are modelled whole and grouped.** Every test case stays in the model as a `testing.testcasesketch`; none is
dropped by a folder or pattern rule. `codebase_tests` reads the test files the sketches come from and suggests how
they group: a coverage target (`testing.testcoveragetarget`) per production element their cases exercise (read from
the calls the test file's imports lead to), else per `describe` or file, and the `tests` links from each sketch to
the elements its case exercises, including elements you added after extraction (`elements: [ids]`). Open a cluster
(`cluster: key`), read the tests, then accept the ones you agree with (`acceptClusters`, `acceptLinks`). A cluster with
no element behind it covers nothing yet: link its target to what it covers. Calls it could not follow (a local
variable, a file that isn't JavaScript or TypeScript) are counted in `stats` and `notRead` for you to check.

---

## When to Activate

This skill activates when:

- User asks **structural codebase questions**: "What endpoints exist?", "What services are in this codebase?", "Is the model complete?", "What calls what?"
- User asks about **call graphs and dependencies**: "Who calls this function?", "What does this endpoint depend on?"
- **Before extraction workflows**: Agent is about to grep the codebase to discover elements (the `dr_extract` skill is the workflow; this skill is the graph it reads)
- **After code changes**: User asks "Is this fresh?", "Did I miss anything?", "What changed?" — check with analyzer before manual inspection
- User mentions **analyzer**, **codebase memory**, **reindex**, or **freshness**
- User mentions **verification** or **verification scenarios**

---

## The MCP tools

In an MCP session these are the tools, and the first choice:

| Question | Tool |
| --- | --- |
| Is there an index, and is it fresh? | `project_status` (its `codeIndex`), then `codebase_index` with `wait: 30` (and `status: true` until `job.state` is `done`) |
| What does the code have: routes, callers, imports, ADRs? | `codebase_query` with `view: "schema"` first, then `cypher` |
| How is the code grouped? | `codebase_query` with `view: "components"` or `"clusters"` |
| Is the model complete against the code? | `codebase_verify` (read-only; `/dr-verify`) |
| Model the code, or reconcile it after changes | `codebase_extract` (`/dr-extract`), or with `since` to verify a build (`/dr-plan` step 7) |
| How do the tests group, and what do they cover? | `codebase_tests` |

Every `codebase_extract`, `codebase_verify` and `changeset_verify` answer carries `interpret`: read
it first. The graph is reached only through these tools, never through the analyzer's own MCP
server.

## In a terminal: `dr analyzer`

When the dr MCP server is not connected, the `dr analyzer` commands read the same graph. Each has a
specific purpose and confidence level:

### 1. `dr analyzer discover`

**Purpose:** Scan for installed analyzers and select the active analyzer.

**What it does:**

- Detects which analyzers are installed and available on the system
- Prompts for selection if multiple analyzers are found
- Persists the selected analyzer to session state for subsequent commands
- Can force re-selection with `--reselect` flag

**Confidence:** Medium — Use to **bootstrap analyzer selection** before other commands

**Example:**

```bash
dr analyzer discover
dr analyzer discover --reselect         # Force new selection
```

**Use when:**

- User wants to see what analyzers are available
- No analyzer is currently selected
- User wants to switch to a different analyzer

---

### 2. `dr analyzer status`

**Purpose:** Probe analyzer state and project index freshness before any other query.

**What it does:**

- Detects if an analyzer is installed and active
- Reports project index state (indexed, not indexed, stale)
- Indicates which analyzer is selected (e.g., codebase-memory, source-graph)
- Shows index metadata (last indexed time, schema version)

**Confidence:** Medium — Use to make **graceful degradation decisions** (see protocol below)

**Example:**

```bash
dr analyzer status
```

**Output indicates:**

- Analyzer installed and active → Use other commands with full confidence
- Analyzer available but not indexed → Offer to `dr analyzer index` first
- No analyzer → Fall back to code inspection, mention capability once

---

### 3. `dr analyzer index`

**Purpose:** Index the project codebase with the active analyzer.

**What it does:**

- Scans the project for code structures (endpoints, services, database schemas, call relationships)
- Builds internal graph of codebase elements
- Persists index state for subsequent queries
- Reports indexing progress and completion

**Confidence:** Medium — Indexing takes time; offer only if user has explicit freshness concerns

**Example:**

```bash
dr analyzer index
```

**Use when:**

- `status` shows index is stale or missing
- User asks "Is this fresh?" and index needs updating
- Extracting a large feature (multiple endpoints/services)

---

### 4. `dr analyzer endpoints`

**Purpose:** List all API endpoints discovered in the indexed project.

**What it does:**

- Enumerates HTTP endpoints (routes, methods, parameters)
- Infers endpoint details from code (path, verb, description)
- Returns structured data: path, HTTP method, handler, parameters, return type

**Confidence:** **HIGH for what it lists** — each endpoint is evidence the index found a route declaration. Read the handler before you model it. A route the index can't see (a file-based route, a hand-written router) is not in the list: find those in the code.

**Example:**

```bash
dr analyzer endpoints
```

**Trust this for:**

- ✅ "What API endpoints does the index find in this codebase?" (a starting list; read the code for the rest)
- ✅ A lead for checking that the endpoints you read in the code are modeled
- ✅ Discovering endpoints to read and, if you agree, add to the model

---

### 5. `dr analyzer services`

**Purpose:** Query for services/components in the indexed project.

**What it does:**

- Identifies application services and components (business logic groupings)
- Infers from code organization (package/module structure, class hierarchy)
- Returns service names, description, dependencies, exposed interfaces

**Confidence:** **MEDIUM-to-LOW** — Treat as a **checklist, not ground truth**. Code organization ≠ intended architecture.

**Example:**

```bash
dr analyzer services
```

**Trust this for:**

- ✅ As a **checklist**: "Did we model all the major code packages?"
- ✅ Discovering services not yet in the model
- ❌ As an answer: the analyzer's grouping is a suggestion, and it may not match the intended architecture

**When uncertain:**

- Ask the user: "Analyzer sees these services; does this match your intended architecture?"
- Compare against layer 2 (Business) or layer 4 (Application) model definitions

---

### 6. `dr analyzer datastores`

**Purpose:** Identify database schemas and data storage patterns inferred from code.

**What it does:**

- Detects database connections, ORM models, migration files
- Infers schema structure from code (table names, columns, relationships)
- Returns database names, tables, columns, inferred types

**Confidence:** **LOW** — Treat as **"consider this"**, not definitive. Inferred schemas may be incomplete, stale, or speculative.

**Example:**

```bash
dr analyzer datastores
```

**Trust this for:**

- ✅ As a starting point: "What databases and tables exist?"
- ✅ Discovering schemas not yet modeled in layer 7/8
- ✅ Finding orphaned tables or stale schemas
- ❌ As ground truth: Inferred schemas can miss columns, relationships, or constraints

**When uncertain:**

- Always cross-check against actual schema definitions (SQL migrations, ORM models)
- Ask the user: "Analyzer inferred these tables; can you confirm this matches your database?"

---

### 7. `dr analyzer callers <qualified-name>`

**Purpose:** Analyze incoming call relationships for a function/method.

**What it does:**

- Finds all functions that call the given function
- Builds call graph from code analysis (static analysis, type information)
- Returns caller information: names, locations, call context
- Useful for understanding callers and reverse dependencies

**Confidence:** Medium — Accurate for explicit calls; may miss dynamic/reflection-based calls

**Example:**

```bash
dr analyzer callers "auth.service.validateToken"
```

**Trust this for:**

- ✅ Understanding who calls a given function
- ✅ Reverse dependency analysis
- ✅ Finding unexpected callers
- ⚠️ Be aware: this follows `CALLS` edges only. A callback passed by value (a handler registration, `app.register(pluginFn)`) is a separate `CALL_REFERENCE` edge, which this command does not follow; find those with `dr analyzer query`. Reflection and dynamically rebound calls are not resolved at all

---

### 8. `dr analyzer callees <qualified-name>`

**Purpose:** Analyze outgoing call relationships for a function/method.

**What it does:**

- Finds all functions that the given function calls
- Builds call graph from code analysis (static analysis, type information)
- Returns callee information: names, locations, call context
- Useful for understanding dependencies and call chains

**Confidence:** Medium — Accurate for explicit calls; may miss dynamic/reflection-based calls

**Example:**

```bash
dr analyzer callees "api.handler.createOrder"
```

**Trust this for:**

- ✅ Understanding function dependencies
- ✅ Forward impact analysis ("What does this function depend on?")
- ✅ Discovering call chains and dependency graphs
- ⚠️ Be aware: this follows `CALLS` edges only. A callback passed by value (a handler registration, `app.register(pluginFn)`) is a separate `CALL_REFERENCE` edge, which this command does not follow; find those with `dr analyzer query`. Reflection and dynamically rebound calls are not resolved at all

---

### 9. `dr analyzer query <cypher>`

**Purpose:** Execute custom graph queries against the indexed codebase.

**What it does:**

- Accepts Cypher query language for flexible graph traversal
- Queries the underlying codebase graph directly (bypassing predefined commands)
- Returns raw graph results based on custom query logic
- Powerful for advanced analysis beyond standard commands

**Confidence:** HIGH for graph structure, but requires Cypher knowledge — Use when standard commands don't fit

**Example:**

```bash
dr analyzer query "MATCH (fn:Function) WHERE fn.name CONTAINS 'payment' RETURN fn.qualified_name, fn.docstring"
```

**Trust this for:**

- ✅ Custom graph traversals (e.g., "functions that call X and are called by Y")
- ✅ Finding all nodes of a specific type with filters
- ✅ Complex relationship analysis
- ✅ Exploring graph structure itself

**When to use:**

- Standard commands (`endpoints`, `services`, `callers`, `callees`) don't meet your needs
- You need to filter or combine results in a custom way
- Analyzing complex graph patterns

**Before using:**

- Run `get_graph_schema` MCP tool first to understand available node/edge types
- See "MCP Escape Hatch" section below for protocol

---

### 10. `dr analyzer verify`

**Purpose:** Verify that code-discovered routes align with model endpoints and validate against active changeset.

**What it does:**

- Compares endpoints found in code against endpoints defined in the model (layer 6)
- Reports **matches** (endpoint in code and model), **graph-only** (in code but not modeled), **model-only** (modeled but not in code)
- Reports against the **active changeset view** if a changeset is staged
- Returns JSON with detailed mappings and changeset context

**Confidence:** **HIGH for diffs, MEDIUM for absolute alignment** — Shows what changed; absolute alignment depends on model accuracy. Every bucket is a lead you check by reading the code: graph-only and model-only are what the index and the model each hold, not verdicts, and a model-only element may sit in code the index can't see (list it for the agent to check; it is not drift).

**Example:**

```bash
dr analyzer verify --json
```

**Output includes:**

```json
{
  "generated_at": "2026-04-21T15:30:45.123Z",
  "project_root": "/path/to/project",
  "analyzer": "codebase-memory-mcp",
  "analyzer_indexed_at": "2026-04-21T15:20:00.000Z",
  "changeset_context": {
    "active_changeset": "feat-payments",
    "verified_against": "changeset_view"
  },
  "layers_verified": ["api"],
  "buckets": {
    "matched": [...],
    "in_graph_only": [...],
    "in_model_only": [...],
    "ignored": [...]
  },
  "summary": {
    "matched_count": 45,
    "gap_count": 2,
    "drift_count": 1,
    "ignored_count": 0,
    "total_graph_entries": 47,
    "total_model_entries": 46
  }
}
```

**Trust this for:**

- ✅ Finding endpoints in code that aren't modeled yet (in_graph_only)
- ✅ Finding modeled endpoints that don't exist in code (in_model_only)
- ✅ Verifying model freshness after code changes
- ✅ Checking what changed when a changeset is active (via `changeset_context`)

**When reporting results to user:**

- Always **quote the `changeset_context` fields** (`active_changeset` and `verified_against`) to indicate which model version was compared
- Use terminology: **"graph-only"** for `in_graph_only` (suspected gaps), **"model-only"** for `in_model_only` (possible drift)

---

## Dual-root projects: where the code is

Your Documentation Robotics project has two roots:

- **Model Root** (project root): The directory that **contains** your `documentation-robotics/` folder (manifest, changesets, layers live under `documentation-robotics/model/`)
- **Codebase Root**: Where your actual source code is located

These can be the **same directory** (typical case) or **different directories** (useful for monorepos, federated architectures, or farms).

### How the codebase root is found

When `codebase_index` or an analyzer command runs, the codebase root is resolved in this order:

1. **`--codebase-path` CLI flag** — Global option that overrides all other resolution methods
2. **`manifest.codebase_path`** — Path relative to the model root, i.e. the directory that contains `documentation-robotics/`, **not** the `documentation-robotics/model/` folder the manifest sits in (configured in `documentation-robotics/model/manifest.yaml`; an absolute path also works)
3. **Farm auto-resolution** — If your model is inside a farm, resolved from farm configuration
4. **Default** — Uses the model root itself

**Example Resolution:**

```
Model root:    /workspace/my-app-model/           (contains documentation-robotics/model/manifest.yaml)
Codebase root: /workspace/my-app/                 (source code lives here)

Configure in /workspace/my-app-model/documentation-robotics/model/manifest.yaml:
  codebase_path: ../my-app

Resolved as /workspace/my-app-model/../my-app = /workspace/my-app

Monorepo variant: model root /workspace/monorepo/, code in /workspace/monorepo/services/api/
  codebase_path: services/api

Or configure via farm (auto-detected if model is in a farm)
```

### Re-index after changing it

If you have a pre-existing CBM project entry that was indexed under the old (incorrect) model root, you need to re-index after enabling the dual-root configuration:

```bash
# After configuring codebase_path in manifest.yaml (in an MCP session: codebase_index with force: true)
dr analyzer index --force
```

This ensures the analyzer indexes the correct codebase root.

---

---

## Files the code writes: caches and file stores

`codebase_extract` lists directories the code writes as `storeCandidates` of kind `written-directory`: where
the directory starts (an OS lookup such as Electron's `app.getPath('userData')` is named), the code that
writes and reads it, `keyDerivation` (the lines near a writer that digest values: a hash of a path, a size, an
mtime) and `eviction` lines. They are evidence, never staged: read the writers, then decide. A cache's key is
the fact most worth recording, because it decides whether the entries can move to another machine: model the
directory as a FILE_STORE `database` with a `collection` per folder, an `accesspattern` on the writer
(`UPSERT` or `POINT_READ`) whose `keyCondition` states the key in words (for example
`sha256(path | size | mtime)`), and a `retentionpolicy` only if the eviction code says how long entries live.
Do not model the hash function as an element. Paths built at run time and keys the reader could not read
are in the candidate's `check`: read the code, and say what you could not settle.

## Federated Extraction (Multi-Repo)

**Purpose:** When this code calls services in other repositories, `codebase_extract` can stage
cross-model references (`@{model}/{layer}.{type}.{name}` in the calling element's `references`)
to what those repositories' models have for the routes it calls. Opt-in; a single-repository
project sees no change.

**Set it up once (MCP):**

1. Declare each other repository's model under `models:` in
   `documentation-robotics/model/manifest.yaml`, with its git `url`.
2. Call `codebase_index` with `crossRepo: [{ codebase: "/path/to/other-repo" }]` (add
   `model: "<declared name>"` when the repository's origin remote doesn't match a declared `url`,
   and `modelPath` when its DR model lives outside the repository). Then wait for the run as usual.
   Each index run ends with codebase-memory-mcp's cross-repo-intelligence pass against those
   repositories, indexing one it has not indexed. `crossRepo: false` turns it off.
3. Call `codebase_extract`. Its `crossModel` section lists the references it staged, each
   `verified` (checked against the other model on disk) or not (no model there: the target is the
   id extraction gives that route in that repository), plus `unresolved` calls with the reason.

**What maps:**

- Only `CROSS_HTTP_CALLS` from the caller's side. CBM's copy in the serving repository is skipped:
  the reference belongs to the caller's model.
- The predicate is the first catalog triple from the caller's type: to the other model's
  `api.operation` (`tests`, `triggers`, `references`), else to the handler's element (`flows-to`,
  from application code). An application caller has no catalog triple to `api.operation`, so it
  needs the handler modelled in the other repository.
- `CROSS_CHANNEL` is counted, not mapped (no element for a channel yet); `CROSS_ASYNC_CALLS`,
  `CROSS_GRPC_CALLS`, `CROSS_GRAPHQL_CALLS` and `CROSS_TRPC_CALLS` were not observed on CBM 0.12.1.
- A caller that is only a card gets its reference on the run after you stage it.

**Check it:** `dr validate` checks that the referenced model is declared; `dr validate --scope composed
--model-path <model>=/path/to/other-repo` checks that the target element exists.

---

## Confidence Interpretation Table

| Command      | Confidence | Use As                                  | Caveats                                                   |
| ------------ | ---------- | --------------------------------------- | --------------------------------------------------------- |
| `discover`   | Medium     | Bootstrap analyzer selection            | Only used once per session                                |
| `status`     | Medium     | Decision gate (is analyzer available?)  | Only probes; doesn't query codebase                       |
| `index`      | Medium     | Refresh command (accept if user asks)   | Takes time; only offer if freshness concerns              |
| `endpoints`  | **HIGH**   | Evidence: routes the index found        | Read each handler; routes the index can't see are missing |
| `services`   | Medium-Low | Checklist, starting point for discovery | Inferred; may not match intended architecture             |
| `datastores` | **LOW**    | Consider as a lead, verify manually     | Inferred schemas may be incomplete/stale                  |
| `callers`    | Medium     | Reverse dependency analysis             | `CALLS` only: no `CALL_REFERENCE` callbacks or reflection |
| `callees`    | Medium     | Forward dependency analysis             | `CALLS` only: no `CALL_REFERENCE` callbacks or reflection |
| `query`      | **HIGH**   | Custom graph traversal                  | Requires Cypher knowledge and graph schema                |
| `verify`     | **HIGH**   | Leads for gaps and drift, freshness     | Evidence with an `interpret` block; you judge each lead   |

---

## When NOT to Use

Do NOT activate this skill when:

- **Text search needed** → User asks "find all uses of variable X" → Use Grep/Glob instead
- **Single file edits** → User asks "show me this file" → Use Read instead
- **Analyzer unavailable** → `dr analyzer status` shows "no analyzer active" → Fall back to code inspection (see Graceful Degradation below)
- **Ad-hoc symbol lookup** → User asks "what does this function return?" → Code inspection is faster than analyzer query
- **Low-level code review** → User asks "is this implementation correct?" → Read and analyze the code directly

**Summary:** Analyzer excels at **structural questions** (what exists, how are things connected). Use traditional tools for **content questions** (what does this do, is it correct).

---

## Graceful Degradation Protocol

The analyzer may not be installed or indexed. Handle with four-tier degradation:

### Level 1: Full Capability (Analyzer Active and Indexed, Fresh)

**Condition:** `dr analyzer status` shows analyzer installed and index is current (fresh).

**Action:** Use all ten commands freely, and read the code behind what they return.

---

### Level 2: Stale Index (Analyzer Active and Indexed, But Stale)

**Condition:** `dr analyzer status` shows analyzer installed and indexed, but index is stale.

**Action:**

1. Ask to reindex: "The codebase index is stale. Would you like me to run `dr analyzer index` to get current data?"
2. If user accepts, run `dr analyzer index` and proceed with full commands
3. If user declines, continue with stale data (clearly label results as "stale")
4. Do NOT repeatedly offer; accept user's choice once per session

**Note:** Stale data may miss recent code changes but is more accurate than no index at all.

---

### Level 3: Available But Not Indexed (Analyzer Installed, Not Indexed)

**Condition:** `dr analyzer status` shows analyzer installed but index is missing.

**Action:**

1. Offer to index: "I can index the codebase for faster structural queries. Run `dr analyzer index`?"
2. If user declines, fall back to code inspection
3. Do NOT repeatedly offer; accept user's choice once per session

---

### Level 4: No Analyzer (Not Installed)

**Condition:** `dr analyzer status` shows no analyzer active.

**Action:**

1. **Mention capability once:** "This codebase could be indexed for structural queries—see `dr analyzer discover` if interested."
2. **Step aside:** Do not mention analyzer again this session; proceed with code inspection
3. Use Read/Glob/Grep to answer structural questions the traditional way

**Why this protocol:**

- Respects user choice (don't nag if they prefer manual inspection)
- Avoids repeated offers that clutter conversation
- Transitions cleanly to fallback tools
- Keeps focus on solving the user's immediate problem

---

## Custom graph queries

For a question no listed tool or command answers, ask the graph directly with `codebase_query`.

**Always ask for the schema first** (`view: "schema"`). It lists:

- The node labels (`Route`, `Function`, `Method`, `Class`, `Interface`, `Module`, `File`, `Table`, `Resource`, etc.)
- The edge types, in uppercase (`CALLS`, `CALL_REFERENCE`, `USAGE`, `IMPORTS`, `HANDLES`, `HTTP_CALLS`, `DEPENDS_ON`, etc.)
- How many of each the graph holds

**Example:**

```text
codebase_query { view: "schema" }
codebase_query { cypher: "MATCH (fn:Function) WHERE fn.name CONTAINS 'payment' RETURN fn.qualified_name AS qn, fn.file_path AS file" }
```

Give every returned value an `AS` alias. In a terminal, `dr analyzer query <cypher>` runs the same
query. Use a custom query for:

- Finding all nodes of a kind (e.g., all "Payment" related functions)
- Graph traversals (e.g., "functions that call X and are called by Y")
- Filtering on node properties
- Exploring the graph's structure itself

---

## Changeset Awareness

When a user has an active changeset, `dr analyzer verify` reports **against the active changeset view** — i.e., the model as it would exist after applying the staged changes.

### How to Report Results

When summarizing verify output to the user:

1. **Quote the `changeset_context` field** from the verify JSON response
2. **Indicate what model version was checked:** "Verified against changeset X" or "Verified against current model"
3. **Highlight graph-only/model-only in context:**
   - Graph-only = "The index finds these endpoints in code, and changeset X doesn't have them"
   - Model-only = "These endpoints are in changeset X and the index doesn't find them"
4. **Say what you checked.** Read the code behind each item and report what you confirmed, added or corrected, and what you couldn't settle, rather than the counts alone.

**Example:**

**User:** "Is the API model fresh?"

**Assistant:** Let me verify...

```bash
dr analyzer verify --json
```

**Result (in JSON):**

```json
{
  "changeset_context": {
    "active_changeset": "feat-payments",
    "verified_against": "changeset_view"
  },
  "buckets": {
    "matched": [...],
    "in_graph_only": [{ "id": "route-1", "http_method": "POST", "http_path": "/api/v1/payments/refund", "source_file": "src/routes.ts", "source_symbol": "refundPayment" }],
    "in_model_only": [],
    "ignored": []
  },
  "summary": {
    "matched_count": 45,
    "gap_count": 1,
    "drift_count": 0,
    "ignored_count": 0,
    "total_graph_entries": 46,
    "total_model_entries": 45
  }
}
```

**Response to user:**
"Verified against changeset `feat-payments`. Found 1 graph-only entry: `POST /api/v1/payments/refund` is in code but not in the changeset yet. All 45 existing endpoints match. Would you like me to add the missing endpoint to the changeset?"

### Why This Matters

- User understands which model version was verified (important if they're comparing drafts)
- Helps debug: "Did you add this in the changeset?" → Check changeset_context
- Surfaces discrepancies early before applying changes

---

## Quick Reference

**Activation Triggers** (MCP tool; terminal command):

- "What endpoints exist?" → `codebase_query` (`MATCH (r:Route) ...`); `dr analyzer endpoints`
- "Is the model complete?" → `codebase_verify`, then read the code behind each item it lists; `dr analyzer verify`
- "What services are here?" → `codebase_query` with `view: "components"` (+ user confirmation); `dr analyzer services`
- "What databases?" → `codebase_query` on imports (verify manually); `dr analyzer datastores`
- "Does this call that?" → `codebase_query` on `CALLS`; `dr analyzer callers|callees <fqn>`

**Confidence Levels:**

- 🟢 HIGH: `endpoints` (routes the index found), `verify` (graph-only/model-only leads), `query` (custom traversal)
- 🟡 MEDIUM: `discover`, `status`, `index`, `callers`, `callees`, `services` (checklist only)
- 🔴 LOW: `datastores` (consider, verify manually)

**Fallback When Analyzer Unavailable:**

- Mention capability once: "`codebase_index` builds the index (in a terminal, `dr analyzer discover` installs analyzer support)"
- Use Read/Glob/Grep for structural questions
- Do NOT repeatedly offer analyzer

**With Changesets:**

- Always quote `changeset_context.active_changeset` and `changeset_context.verified_against` from verify output
- Clarify which model version was checked (base_model vs changeset_view)
- Use terminology: **graph-only** for in_graph_only, **model-only** for in_model_only
