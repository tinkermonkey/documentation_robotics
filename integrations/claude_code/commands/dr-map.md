---
description: "Deprecated: use the codebase_extract MCP tool. Analyze an existing codebase and generate a Documentation Robotics architecture model"
argument-hint: "<path> [--layers <layers>] [--tech <technology>] [--recipe | --targeted]"
---

# Extract Architecture Model from Codebase

> **Deprecated.** Use the `codebase_extract` tool on the `dr` MCP server instead. It runs the
> extraction cascade on the indexed code (`codebase_index` first) and returns a card for each
> declaration, with its evidence and, where a rule has one, a suggestion. The rules only suggest: you
> read the code and decide every card (accepting suggestions in bulk where you judge them right), and
> you read the code for what no card shows. What you decide is staged in an as-built changeset, never the
> base model, for the user to review and commit. This command still works but is no longer maintained.

Read an existing codebase and build a Documentation Robotics architecture model from it. You interpret the code: the analyzer's output and the layer notes below are evidence and suggestions, never rules for how a piece of code is modelled.

## What This Command Does

1. Analyzes code structure (files, directories, imports)
2. Identifies architectural elements (services, components, APIs, data)
3. Creates corresponding DR model elements across specified layers
4. Establishes cross-layer references
5. Validates the extracted model
6. Provides extraction report with confidence scores

## Two Modes: Recipe vs. Targeted

**Recipe Mode** (default for new/empty models): Extracts all 13 layers in a prescribed bottom-up order with validation checkpoints between each layer. Best for building a complete model from scratch — ensures no layers are skipped and lower layers (infrastructure, data) are populated before higher layers (business, motivation) are inferred.

**Targeted Mode** (default if `--layers` is specified or model has existing elements): Extracts specific layers without step-by-step checkpoints. Best for focused extraction or incremental additions to an existing model.

## Usage

```
/dr-map <path> [--layers <layers>] [--tech <technology>]
```

## Instructions for Claude Code

This command launches a specialized model extraction agent to analyze code and generate the architecture model. Follow this workflow:

### Step 1: Validate Prerequisites

Check that a DR model exists:

```bash
ls -la documentation-robotics/model/manifest.yaml 2>/dev/null
```

If no model exists:

- Inform user: "No DR model found. Initialize one first?"
- Offer to run: `/dr-init <project-name>`
- Wait for model creation before continuing

Also check if the model is empty (no elements yet) and no `--layers` flag was provided:

```bash
dr list motivation --json 2>/dev/null
```

If model has 0 elements and no `--layers` flag: offer **Recipe Mode** vs. **Targeted Mode**.

```
I see this is a new model with no existing elements.

I can extract in two ways:

1. Recipe Mode (recommended) — Walks through all 13 layers in the correct
   architectural order, with checkpoints to review and validate each layer
   before proceeding. Takes longer but produces a complete, well-structured model.

2. Targeted Mode — Extract specific layers only.
   Which layers would you like? (e.g., application, api, data-model)

Which would you prefer?
```

If user selects Recipe Mode: follow the **Recipe Mode Workflow** section below.
If user selects Targeted Mode or `--layers` is specified: continue to Step 2.

---

### Recipe Mode Workflow

In recipe mode, extract all layers in the prescribed bottom-up order. The ordering ensures infrastructure and data layers are populated before business and motivation layers are inferred from them. Each layer is extracted, validated, and reviewed before proceeding to the next.

**Prescribed Extraction Order:**

| Order | Layer           | What to Detect                                                                                 |
| ----- | --------------- | ---------------------------------------------------------------------------------------------- |
| 1     | Technology (5)  | Frameworks, platforms, infra deps (package.json, requirements.txt, Dockerfiles, K8s manifests) |
| 2     | Data Store (8)  | DB schemas, tables, migrations (.sql files, migration scripts, ORM table configs)              |
| 3     | Data Model (7)  | Entity classes, JSON schemas, type defs (ORM models, Pydantic, TypeScript interfaces)          |
| 4     | Application (4) | Services, components, orchestrators (@Service classes, business logic modules)                 |
| 5     | API (6)         | REST endpoints, OpenAPI specs, route handlers (@route decorators, router files)                |
| 6     | UX (9)          | UI components, screens, forms — skip automatically if no frontend detected                     |
| 7     | Navigation (10) | Routing, menu structures — skip automatically if no frontend detected                          |
| 8     | APM (11)        | Monitoring instrumentation, metrics, spans (OpenTelemetry, Datadog, custom metrics)            |
| 9     | Testing (12)    | Test files, strategies, coverage patterns (_.test._, _.spec._, test directories)               |
| 10    | Business (2)    | Infer from application services + domain naming patterns                                       |
| 11    | Security (3)    | Auth patterns, RBAC, middleware (auth middleware, policy files, permission decorators)         |
| 12    | Motivation (1)  | Infer from README, docs/, comments, OKR references                                             |

**Prerequisite checks before specific layers:**

- **Before API (6)**: If Application layer has no services yet, warn: "API operations typically expose application services. Proceeding without application services may result in incomplete cross-layer references."
- **Before Business (2)**: If Application layer has fewer than 3 services, warn: "Business services are inferred from application services. Consider adding more application services first for better coverage."
- **Before Motivation (1)**: Scan README.md and docs/ before extracting — "Checking README.md and docs/ for goals, principles, and requirements..."

**Between-layer checkpoint (repeat after each layer):**

After extracting each layer:

1. **Wire intra-layer relationships** for elements just created in this layer:
   - Run `dr relationship add` for element pairs within this layer that are semantically connected
   - A shared `source_file` is the first thing to read when looking for related pairs
   - Only attempt relationship schema combinations that are valid per `dr schema relationship <type>`
   - Aim to wire at least the highest-confidence pairs before moving on

2. **Wire cross-layer references to already-populated lower layers** (if applicable):
   - If a just-extracted element references a type that already exists in a lower layer, wire it now
   - Example: when extracting API layer, wire `api.operation →[references]→ application.applicationservice` for elements already in the Application layer
   - This eliminates a significant portion of the inter-layer pass in `/dr-relate`

3. **Pause and display checkpoint:**

```
Checkpoint: [Layer Name] Layer Complete
==========================================
Extracted N elements:
  - [element-id-1] (from [source-file:line])
  - [element-id-2] (from [source-file:line])
  ...

Validation: ✓ Passed
  — or —
⚠ N warnings, M errors: [brief description]

What would you like to do?
  [c] Continue to next layer ([Next Layer Name])
  [a] Add a missing element (describe it and I'll create it)
  [s] Skip to a specific layer
  [r] Re-extract this layer with different parameters
  [q] Finish here (model saved, resume later with /dr-map)
```

**After completing all layers:**

```
Recipe Extraction Complete!
============================
[layer list with element counts and status]

Total: N elements across M layers
```

Proceed immediately to Steps 6–6c (validation → connectivity → code alignment → synthesis). Do not prompt the user for next steps here — the completion protocol handles that.

---

### Step 2: Gather Information

**Required:**

- **Path**: Directory to analyze (provided by user or current directory)

**Optional:**

- **Layers**: Which layers to extract (default: business, application, api, data-model)
- **Technology**: Tech stack hints (e.g., "Python FastAPI", "Node.js Express", "Java Spring")

**Examples:**

```
/dr-map ./src
/dr-map ./src/api --layers application,api
/dr-map ./backend --tech "Python FastAPI PostgreSQL"
```

If user didn't specify layers or tech, ask:

```
I'll analyze the codebase at ./src

Quick questions:
1. Which layers should I extract?
   - All relevant (recommended)
   - Specific layers: business, application, api, data-model, etc.

2. Technology stack (optional, helps with analysis):
   - Auto-detect
   - Manual: e.g., "Python FastAPI, PostgreSQL, Redis"
```

### Step 3: Preliminary Code Analysis

Before launching the full extraction agent, do a quick scan:

```bash
# Detect languages
find <path> -type f -name "*.py" -o -name "*.js" -o -name "*.ts" -o -name "*.java" -o -name "*.go" | head -20

# Check for common files
ls -la <path> | grep -E "(package\.json|requirements\.txt|pom\.xml|go\.mod|Cargo\.toml)"

# Look for API definitions
find <path> -type f -name "*api*" -o -name "*route*" -o -name "*controller*" | head -10

# Check for database files
find <path> -type f -name "*model*" -o -name "*schema*" -o -name "*.sql" | head -10

# Detect graph visualization libraries (React Flow, Cytoscape, D3, etc.)
grep -l "@xyflow\|react-flow\|d3\|cytoscape\|vis-network" <path>/package.json 2>/dev/null

# If React Flow detected, expand scan to include graph subsystem directories:
find <path>/src/core/nodes -type f -name "*.tsx" 2>/dev/null | head -20
find <path>/src/core/edges -type f -name "*.tsx" 2>/dev/null | head -10
find <path>/src/core/layout -type f 2>/dev/null | head -10
ls <path>/src/core/nodes/nodeConfig.json 2>/dev/null
```

Show user what you found:

```
Preliminary scan of ./src:

Detected:
✓ Language: Python (45 .py files)
✓ Framework: FastAPI (found fastapi imports)
✓ API: 8 route files detected
✓ Database: SQLAlchemy models found (12 files)
✓ Tests: npm test structure detected

[If React Flow detected, also show:]
✓ Graph Visualization: React Flow detected (@xyflow/react)
  → Will scan src/core/nodes/ for custom node types
  → Will scan src/core/edges/ for custom edge types
  → Will scan src/core/layout/ for layout engines
  → Will check for nodeConfig.json configuration registry

Estimated extraction:
- Business services: ~5
- Application services: ~8
- API operations: ~35
- Data models: ~12

This will take approximately 2-3 minutes.
Proceed with extraction?
```

### Check Analyzer Availability

The extraction workflow can consult the dr-analyzer if one is installed and active.

**Important: Dual-Root Configuration**

If your codebase root (source code location) differs from your model root (metadata location):

1. Ensure `codebase_path` is configured in `documentation-robotics/model/manifest.yaml`
2. If you recently changed `codebase_path`, re-index before extraction:

   ```bash
   dr analyzer index --force
   ```

See [dr-analyzer.md](dr-analyzer.md) for complete dual-root setup instructions.

**Check analyzer status:**

Run the following command and save the result (it will guide the extraction agent):

```bash
dr analyzer status --json 2>/dev/null
```

**If analyzer is active and indexed:**

Fetch all three pre-briefs to temporary files:

```bash
dr analyzer endpoints --json > /tmp/dr-analyzer-endpoints.json 2>/dev/null
dr analyzer services --json --layer application > /tmp/dr-analyzer-services.json 2>/dev/null
dr analyzer datastores --json > /tmp/dr-analyzer-datastores.json 2>/dev/null
```

Inform user:

```
✓ Analyzer is active and indexed
  → Endpoints summary saved for extraction
  → Services summary saved for extraction
  → Datastores summary saved for extraction
  → Read these as evidence and suggestions; you decide each element from the code
```

**If analyzer is installed but not indexed:**

Show:

```
⚠ Analyzer is installed but has not indexed the codebase yet.

Option 1: Index the codebase now (recommended for better extraction)
  Run: dr analyzer index

Option 2: Continue without analyzer (uses code inspection only)
  Proceed with /dr-map
```

Ask user: "Would you like to run `dr analyzer index` now? (Y/n)"

If yes: Run `dr analyzer index` and proceed to fetch pre-briefs (as above).
If no: Continue to Step 4 without pre-briefs (pre-brief files will be marked 'not available').

**If no analyzer is installed:**

Show once:

```
ℹ Extraction will use code inspection only.

Tip: Installing an analyzer like codebase-memory-mcp would give you graph-based evidence
to read when you decide. See `dr analyzer discover` for setup options.
```

Continue to Step 4 (no blocking).

### Step 3b: Capture Baseline Element Counts

**Before launching any extraction**, record the current element count per layer. This is the "before" snapshot — do this now, not inside the extraction agent, to avoid counting elements added mid-execution.

```bash
dr list --json 2>/dev/null | jq -r 'group_by(.layer) | map("\(.[0].layer): \(length)") | .[]'
```

Store the output as `BASELINE_COUNTS`. Pass it verbatim into the extraction agent's prompt so the final summary report can display accurate Before / After / Net-new columns.

---

### Step 4: Launch Extraction Agent

Use the Task tool to launch the specialized extraction agent:

````python
Task(
    subagent_type="dr-architect",
    prompt=f"""Extract Documentation Robotics model from codebase.

**Source Path:** {path}
**Target Layers:** {layers}
**Technology:** {technology}
**Baseline Element Counts (captured before extraction):** {baseline_counts}

**Analyzer Pre-Brief (if available):**

If the analyzer was active during Step 3, the following files contain pre-analysis summaries:
- Endpoints: /tmp/dr-analyzer-endpoints.json (if file exists, use it; otherwise 'not available')
- Services: /tmp/dr-analyzer-services.json (if file exists, use it; otherwise 'not available')
- Datastores: /tmp/dr-analyzer-datastores.json (if file exists, use it; otherwise 'not available')

**How to use the pre-briefs:**

1. **Endpoints Checklist (a starting list):** Treat the endpoints summary as a checklist to work through for the API layer, not as the answer: read each handler in the code. Each candidate endpoint in the brief must either:
   - Produce a corresponding `api.operation` element you create, OR
   - Include a documented rejection reason if it should be skipped (e.g., "internal utility, not a user-facing operation")

2. **Services and Datastores (Suggestions):** Use the services and datastores summaries as suggestions, but rely on code inspection as your primary signal. Verify each candidate against actual code before creating elements.

3. **Source Preservation:** For all elements you create from analyzer pre-briefs, **preserve the exact `source_file` and `source_symbol` values** from the brief in your `dr add` commands. Use `source_start_line` as navigational context to locate the correct part of the file, but do not pass it as a CLI flag (no `--source-start-line` parameter exists). These source file and symbol fields are mandatory for traceability.

**Your Task:**
1. Analyze the codebase structure
2. Identify architectural elements:
   - Services and components
   - API endpoints and operations
   - Data models and schemas
   - Database tables (if applicable)
   - Business capabilities (infer from code)

3. Create DR model elements with **mandatory source provenance**:
   - Use `dr add` commands for each element
   - **Always** pass `--source-file <relative-path>` pointing to the file the element was extracted from (relative to the repository root, e.g. `src/services/OrderService.ts`)
   - Pass `--source-symbol <name>` when the element maps to a specific class, function, or exported symbol
   - Pass `--source-provenance extracted` for all elements identified directly from code; use `inferred` for elements reasoned from patterns rather than a specific file
   - Establish cross-layer references (realizes, exposes, stores, etc.)
   - Set appropriate properties (criticality, descriptions, etc.)

   Source provenance is not optional metadata — it is the traceability link that makes the model useful:
   - `/dr-sync` uses `source_reference` to detect drift when code changes
   - `dr validate` can verify referenced files still exist
   - Without provenance, the model is a snapshot with no connection back to the code that produced it

   Example `dr add` invocations with provenance:
   ```bash
   dr add application service "Order Service" \
     --description "Handles order lifecycle" \
     --source-file "src/services/OrderService.ts" \
     --source-symbol "OrderService" \
     --source-provenance extracted

   dr add api operation "Create Order" \
     --description "POST /api/v1/orders" \
     --source-file "src/routes/orders.ts" \
     --source-symbol "createOrder" \
     --source-provenance extracted

   dr add business capability "Order Management" \
     --description "Inferred from OrderService and order routes" \
     --source-provenance inferred
````

4. Validate the extracted model:
   - Run `dr validate` after extraction
   - Fix any obvious issues

5. Provide extraction report:
   - Elements created per layer
   - Source files referenced (list unique files)
   - Confidence scores (high/medium/low)
   - Warnings about uncertain mappings or missing provenance
   - Recommendations for manual review

**Analysis Guidelines:**

For Business Layer:

- Infer business services from high-level modules/packages
- Look for domain concepts in naming
- Group related functionality

For Application Layer:

- Map classes/modules to components
- Services exposed via APIs become application services
- Set criticality based on usage patterns

For API Layer:

- Extract REST/GraphQL endpoints
- Map HTTP methods to operations
- Extract request/response schemas

For Data Model Layer:

- Parse ORM models (SQLAlchemy, TypeORM, JPA, etc.)
- Extract JSON schemas if present
- Document relationships

For React Flow Applications (when `@xyflow/react` detected in package.json):

- Scan `src/core/nodes/` or similar for custom node components → `ux.librarycomponent` (type: graph-node)
- Look for a unified/shared node component that is configuration-driven → single `ux.librarycomponent` entry (do NOT create one per node type)
- Scan `src/core/edges/` for custom edge types → `ux.librarycomponent` (type: graph-edge)
- Scan `src/core/layout/engines/` for LayoutEngine class implementations → `application.applicationcomponent` (type: internal)
- Look for standalone layout utility files (e.g., `verticalLayerLayout.ts`) → `application.applicationfunction`
- Check for `nodeConfig.json` or similar configuration registry → `data-model.objectschema`

**Output Format:**

Provide a detailed report:

```

# Extraction Complete

Summary:

- Business services: X created
- Application services: Y created
- API operations: Z created
- Data models: N created

Details by Layer:
[... detailed breakdown ...]

Confidence Assessment (your own, for the elements you decided; what you could not confirm is listed for the user to check):

- Read in the code: X% of elements
- Judged from the analyzer's evidence alone: Y% of elements
- Inferred: Z% of elements

Validation Results:
[... validation output ...]

Recommendations:

1. Re-read the elements you judged from evidence alone or inferred
2. Add business goal references
3. Consider adding security policies
   [... more recommendations ...]

```

**Important:**

- Create realistic, meaningful descriptions
- Use proper kebab-case for IDs
- **Every `dr add` call must include `--source-file` and `--source-provenance`** — elements without provenance are untraceable and will fail the `source_files_exist` assertion in the test suite
- Establish cross-layer references where clear
- Flag uncertain mappings for review
- Run validation and fix obvious errors
  """
  )

````

### Step 5: Process Agent Results

When the agent completes, read the current element counts (the "after" state) and display the report. Use `BASELINE_COUNTS` (captured in Step 3b) for the Before column — do NOT re-derive it from within the agent's output, which may reflect an intermediate state.

```bash
dr list --json 2>/dev/null | jq -r 'group_by(.layer) | map("\(.[0].layer): \(length)") | .[]'
````

```

# Extraction Complete

Created Elements (Before → After, Net-new):
├─ Business Layer:      N → M  (+X services)
├─ Application Layer:   N → M  (+X services, +Y components)
├─ API Layer:           N → M  (+X operations)
└─ Data Model Layer:    N → M  (+X schemas)

Cross-Layer References:
✓ 8 realizes references (app → business)
✓ 35 exposes references (app → api)
✓ 12 stores references (data-store → data model)

Connectivity: [orphan count reported automatically in Step 6b]

Validation: ⚠️ 2 warnings, 0 errors

Confidence:
✓ High: 85% (very confident in these mappings)
⚠ Medium: 12% (review recommended)
❌ Low: 3% (manual review needed)

Files Modified:

- documentation-robotics/model/02_business/services.yaml (3 elements)
- documentation-robotics/model/04_application/services.yaml (8 elements)
- documentation-robotics/model/04_application/components.yaml (3 elements)
- documentation-robotics/model/06_api/operations.yaml (25 elements)
- documentation-robotics/model/07_data-model/schemas.yaml (12 elements)

```

### Step 6: Schema Validation

Run strict schema validation:

```bash
dr validate --strict
```

**If there are schema errors:** Stop. Report them, fix them, and re-validate before proceeding. Do not move to Step 6b until errors are 0.

**If only warnings:** Note them — they will appear in the Step 6c synthesis — and continue. Do not ask the user to address warnings now.

```
Schema Validation
=================
✓ 0 errors, 2 warnings
  ⚠ application.service.order-service — no security policy assigned
  ⚠ application.service.payment-service — critical service, no monitoring
```

### Step 6b: Connectivity — Wire Orphans

Check which extracted elements are not yet connected to the rest of the model:

```bash
dr validate --orphans
```

Parse the output. Report the count and layer breakdown:

```
Connectivity
============
8 orphaned elements (not yet wired):
  api (5 orphans): 4 connectable, 1 dead-end
  application (2 orphans): 2 connectable
  business (1 orphan): 1 connectable
```

**If connectable orphans exist**, run the `/dr-relate --orphans` workflow inline immediately — do not ask the user first. Follow the `/dr-relate` instructions for orphan mode: work through connectable orphans layer by layer, skip dead-ends, re-validate at the end.

After wiring, re-run `dr validate --orphans` and report the final state:

```
Connectivity (after wiring)
===========================
✓ 7 orphans wired
  1 dead-end remaining: api.info.x (needs: api.contact, api.license)
```

**If no orphans:** Report "✓ All elements connected" and proceed.

### Step 6c: Code Alignment (External Grounding)

Check whether an analyzer is available — **regardless of whether it was used during extraction**:

```bash
dr analyzer status 2>/dev/null
```

**If an analyzer is available and indexed**, run a cross-model verification across all extracted layers:

```bash
dr analyzer verify --json 2>/dev/null
```

Parse the JSON output and present the three-bucket summary:

```
Code Alignment Assessment
=========================
Source: codebase-memory (indexed 6 minutes ago)

✓ matched (in model + in code):         38 elements
⚠ model-only (in model, not in code):    2 elements  ← review for drift
? graph-only (in code, not in model):    7 elements  ← suspected gaps

Gaps by layer:
  api (5): POST /orders/bulk, DELETE /orders/{id}, GET /orders/export, ...
  application (1): OrderBatchProcessor
  data-store (1): order_audit_log table

Run /dr-verify to review and resolve each gap interactively.
```

**If no analyzer is available:** Skip this step silently.

### Step 6d: Completion Synthesis

Produce a single unified summary that consolidates Steps 6–6c:

```
/dr-map Complete
================
Extracted:     74 elements across 9 layers
Relationships: 142 wired  |  1 dead-end orphan remaining
Code coverage: 38/45 confirmed by analyzer (84%)  |  7 gaps detected

What needs attention:
  ? 7 elements in code not yet in model → run /dr-verify to process
  ! 1 dead-end orphan (api.info.x) → needs api.contact or api.license to wire
  ⚠ 2 semantic warnings → held for enhancement step below
```

Omit the "Code coverage" line if no analyzer was available. Omit "What needs attention" if the model is fully clean.

### Step 7: Post-Extraction Enhancements

After the structural assessment above is complete, offer targeted enhancements based on what was found. Only offer an enhancement if the relevant signal was actually seen during extraction.

**If critical or public services exist without security policies:**

```
⚠ 2 services lack security policies.
Add authentication schemes now? (OAuth2 for public APIs, JWT for internal)
[Y/N]
```

**If critical services exist without APM coverage:**

```
⚠ 1 critical service has no monitoring.
Add standard APM metrics? (availability, latency P95, error rate)
[Y/N]
```

**If motivation layer is empty or thin (< 3 elements):**

```
The motivation layer has few elements — business goals were hard to infer.
Add goals manually with /dr-model, or skip for now?
[M]anual  [S]kip
```

## Analysis Patterns by Technology

### Python FastAPI

**Look for:**

- `@app.get/post/put/delete` decorators → API operations
- `class Model(Base)` → Data models (SQLAlchemy)
- `class Service` → Application services
- `pydantic.BaseModel` → Request/response schemas

**Example extraction:**

```python
# In routes/orders.py
@app.post("/api/v1/orders")
def create_order(order: OrderCreate):
    return order_service.create(order)

# Extracts to:
# - api.operation.create-order (path: /api/v1/orders, method: POST)
# - application.service.order-service (if referenced)
# - data-model.objectschema.order-create (from Pydantic model)
```

### Node.js Express

**Look for:**

- `router.get/post/put/delete()` → API operations
- `class Service` or exported functions → Application services
- `mongoose.Schema` or TypeORM entities → Data models
- `export interface` → Type definitions

**Example extraction:**

```typescript
// In routes/orders.ts
router.post('/api/v1/orders', async (req, res) => {
  const order = await OrderService.create(req.body);
  res.json(order);
});

// Extracts to:
# - api.operation.create-order
# - application.service.order-service
```

### Java Spring Boot

**Look for:**

- `@RestController` classes → Application services + API operations
- `@Service` classes → Application services
- `@Entity` classes → Data models
- `@Table` annotations → Database tables

**Example extraction:**

```java
@RestController
@RequestMapping("/api/v1/orders")
public class OrderController {
    @PostMapping
    public Order createOrder(@RequestBody OrderRequest request) {
        return orderService.create(request);
    }
}

// Extracts to:
# - api.operation.create-order
# - application.service.order-controller
# - data-model.objectschema.order-request
```

## Handling Edge Cases

### Large Codebases (>100 files)

```
This is a large codebase (500+ files).

Options:
1. Extract all (may take 5-10 minutes)
2. Extract specific directories:
   - ./src/api → API layer only
   - ./src/services → Application layer
   - ./src/models → Data model layer
3. Extract incrementally (one layer at a time)

Which approach?
```

### Monorepo

```
Detected monorepo structure:

packages/
├── api/
├── web/
├── mobile/
└── shared/

Should I:
1. Extract entire monorepo
2. Extract specific package(s)
3. Create separate models per package
```

### Missing Information

```
Extraction complete with gaps:

Could not determine:
❌ Business capabilities (no clear domain structure)
❌ Service criticality (no indicators found)
❌ Security requirements (no auth code found)

Recommendations:
1. Manually add business services: /dr-model
2. Review and set criticality levels
3. Add security policies for public endpoints
```

### Conflicting Patterns

```
Found conflicting patterns:

Issue: Multiple services named "OrderService"
- src/api/orders/service.py (REST API)
- src/jobs/order_processor.py (Background job)
- src/admin/order_admin.py (Admin interface)

Created as:
- application.service.order-api
- application.service.order-processor
- application.service.order-admin

Please review and adjust if needed.
```

## Error Handling

### Error: Path not found

```
Error: Directory ./src not found

Please check the path and try again:
/dr-map <correct-path>
```

### Error: No code files found

```
Warning: No recognizable code files found in ./src

Supported languages:
- Python (.py)
- JavaScript/TypeScript (.js, .ts)
- Java (.java)
- Go (.go)
- C# (.cs)

Is this the correct directory?
```

### Error: Extraction failed

```
Error: Extraction agent encountered an error

Last successful step: Analyzed 45 files
Issue: [error details]

Options:
1. Retry extraction
2. Extract specific layer only
3. Manual extraction with /dr-model
```

## Example Interactions

### Example 1: Simple Extraction

```
User: /dr-map ./src/api

You:
Scanning ./src/api...

Found:
- Python FastAPI application
- 8 route files
- 25 endpoints
- 12 Pydantic models

Launching extraction agent...

[Agent runs...]

✓ Extraction complete!

Created:
- 8 application services
- 25 API operations
- 12 data models

Validation: ✓ Passed

Next: Review documentation-robotics/model/04_application/ and documentation-robotics/model/06_api/
```

### Example 2: With Technology Hints

```
User: /dr-map ./backend --tech "Python FastAPI PostgreSQL"

You:
Analyzing Python FastAPI application...

Using technology hints:
✓ FastAPI patterns recognized
✓ PostgreSQL schema extraction enabled
✓ SQLAlchemy ORM detection active

Extraction progress:
[Progress indicator]

✓ Complete!

Created full model with:
- Business services (inferred)
- Application services (from code)
- API operations (from routes)
- Data models (from ORM)
- Database tables (from migrations)
```

### Example 3: Incremental Extraction

```
User: /dr-map ./src --layers api

You:
Extracting API layer only...

Found 45 HTTP endpoints.

Creating elements:
✓ api.operation.create-user
✓ api.operation.get-user
✓ api.operation.update-user
[... 42 more ...]

✓ Complete! Created 45 API operations.

Next steps:
- Extract application layer: /dr-map ./src --layers application
- Link to business: /dr-model Add business services
```

## Related Commands

- `/dr-init` - Initialize new model first
- `/dr-model` - Manually add/adjust elements
- `/dr-sync` - Update model when code changes arrive (PR sync, branch diff)
- `/dr-design` - Speculate on new features before implementation
- `/dr-validate` - Validate extracted model
- `dr search` - Query extracted elements
