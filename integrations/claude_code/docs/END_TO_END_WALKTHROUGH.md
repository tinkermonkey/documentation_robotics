---
title: End-to-End DR Workflow Walkthrough
description: Complete manual walkthrough from fresh project through architecture model extraction, analyzer setup, and verification
---

# End-to-End Documentation Robotics Workflow

This guide walks through the complete Documentation Robotics (DR) workflow: from initializing a fresh project through extracting an architecture model, setting up code analysis, and verifying alignment between your codebase and the generated model.

**Estimated time:** 10-20 minutes (depending on codebase size)

---

## The Complete Workflow Overview

```
┌─────────────────────────────────────────────────────────────────┐
│ START: Fresh Project (or existing codebase)                     │
└────────────────────┬────────────────────────────────────────────┘
                     │
                     ▼
        ┌────────────────────────────┐
        │ 1. Initialize DR Model     │
        │    dr init <project-name>  │
        └────────────┬───────────────┘
                     │
                     ▼
        ┌────────────────────────────────────────────┐
        │ 2. Choose Your Workflow Path               │
        └────────────┬───────────────────────────────┘
                     │
        ┌────────────┴────────────┐
        │                         │
        ▼                         ▼
   ┌─────────────┐        ┌──────────────────────┐
   │ Option A    │        │ Option B              │
   │ (w/ Analyzer)        │ (Skip Analyzer)      │
   │             │        │                      │
   │ dr analyzer │        │ Skip to Step 3      │
   │ discover    │        │                      │
   │ dr analyzer │        │ • Faster setup       │
   │ index       │        │ • Manual control     │
   │             │        │                      │
   │ • Enables   │        │ • No /dr-verify      │
   │   /dr-verify         │   until added later  │
   └────────────┬┘        └──────────────┬───────┘
                │                       │
                └───────────┬───────────┘
                            │
                            ▼
        ┌─────────────────────────────────────────────────────┐
        │ 3. Extract Architecture Model from Codebase        │
        │    /dr-extract [<path>] [--layers] [--since]           │
        │    • Agent interprets the cascade's cards           │
        │    • Creates elements with source provenance        │
        │    • Wires cross-layer references                   │
        │    • Validates extracted model                      │
        └────────────┬────────────────────────────────────────┘
                     │
                     ▼
        ┌─────────────────────────────────────────────────────┐
        │ 4. Verify Model (if analyzer available)             │
        │    /dr-verify [--layer <layer>]                     │
        │    • Reports matched elements ✓                     │
        │    • Shows suspected gaps (graph-only) ⚠            │
        │    • Identifies possible drift (model-only) ?       │
        │    • Generates actionable reports                   │
        └────────────┬────────────────────────────────────────┘
                     │
                     ▼
        ┌─────────────────────────────────────────────────────┐
        │ 5. User Reconciliation & Refinement                │
        │    • Add missing operations from gaps               │
        │    • Remove or update drifted elements              │
        │    • Establish additional relationships             │
        │    • Validate final model                           │
        └────────────┬────────────────────────────────────────┘
                     │
                     ▼
        ┌────────────────────────────┐
        │ COMPLETE: Model Ready      │
        │ Ready for use/export       │
        └────────────────────────────┘
```

---

## Step 1: Initialize a DR Model

**What this does:** Creates a new Documentation Robotics model for your project.

**Command:**

```bash
dr init <project-name>
```

**Example:**

```bash
dr init my-awesome-api
```

**Output:**

```
✓ Model initialized: my-awesome-api
```

**What was created:**

- `documentation-robotics/model/manifest.yaml` — Project metadata
- `documentation-robotics/model/{NN}_{layer-name}/` — Empty layer directories for all 13 layers (e.g., `01_motivation/`, `02_business/`, `03_product/`, ..., `13_testing/`)
- `.dr/` — Local DR configuration directory

(Use `--verbose` to see additional details about the model setup)

---

## Step 2: Choose Your Workflow Path

At this point, you have two options for how to proceed:

### Option A: With Code Analyzer (Recommended for Verification)

If you want to verify extracted elements against your codebase, set up an analyzer and index your code:

#### Install and Discover the Analyzer

**What this does:** `dr analyzer discover` detects the code analyzers installed on your machine and selects one for this project. It does not install anything. The supported analyzer is [codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) (0.13.0 or later), which you install yourself:

```bash
npm install -g codebase-memory-mcp
```

**Command:**

```bash
dr analyzer discover
```

**Output:**

- With codebase-memory-mcp installed, discover selects it (it prompts when more than one analyzer is installed) and saves the choice to `.dr/analyzers/session.json`:

  ```
  ✓ Selected analyzer: cbm (saved to .dr/analyzers/session.json)
  ```

- With no analyzer installed, it lists the supported analyzers with their homepages and asks you to install one.

#### Index Your Codebase

**What this does:** Scans your codebase and builds an indexed code graph for later verification.

**Important: If Your Codebase is in a Different Directory**

If your source code lives in a different directory than your model (common in monorepos), configure it first:

**In `documentation-robotics/model/manifest.yaml`:**

```yaml
codebase_path: src # Relative to the directory that contains documentation-robotics/
```

Then proceed with indexing.

**Command:**

```bash
dr analyzer index
```

**Output:**

```
Indexing codebase...

Scanning files:
  ✓ 245 files scanned
  ✓ 8 layers detected
  ✓ 45 endpoints identified
  ✓ 12 services mapped
  ✓ 35 data models indexed

Building graph:
  ✓ 892 nodes created
  ✓ 1,247 edges created

Index complete and fresh.
  Endpoints summary: /tmp/dr-analyzer-endpoints.json
  Services summary: /tmp/dr-analyzer-services.json
  Datastores summary: /tmp/dr-analyzer-datastores.json

Ready for extraction with /dr-extract
```

**What happens:**

- Your codebase is scanned for architectural elements (endpoints, services, data models)
- The code graph is ready for `/dr-extract`, which reads it into cards the agent interprets
- The index is saved locally; you can verify freshness before running `/dr-verify`

**Then proceed to Step 3** with the analyzer installed. This enables `/dr-verify` for gap and drift detection.

For complete analyzer documentation including dual-root configuration, see the [`dr_codebase_memory` skill](../skills/dr_codebase_memory/SKILL.md).

---

### Option B: Without Code Analyzer (Faster, Manual-First Approach)

If you prefer to build your model without code analysis, **skip the analyzer setup entirely** and go straight to Step 3:

```bash
# Skip dr analyzer discover and dr analyzer index
# Go directly to Step 3: /dr-extract
```

**When to use this path:**

- You prefer to manually define your architecture model
- Your codebase is small and doesn't need systematic verification
- You want to iterate quickly without indexing overhead
- You'll add an analyzer later if needed

**Tradeoffs:**

- ❌ You won't have `/dr-verify` until you add an analyzer later
- ❌ No automated gap/drift detection
- ✅ Faster initial setup (no indexing wait)
- ✅ Full manual control over model creation

**Adding an analyzer later:**

If you decide later that you want verification capabilities, you can add an analyzer at any time:

```bash
npm install -g codebase-memory-mcp   # Install the analyzer (0.13.0 or later)
dr analyzer discover      # Detect and select it
dr analyzer index         # Index your code
/dr-verify                # Now verification is available
```

---

## Step 3: Extract Architecture Model with `/dr-extract`

**What this does:** The agent reads your codebase and builds DR model elements across the relevant layers from what it reads. It reads the analyzer's graph as cards with evidence and suggestions, and decides each element.

### 3a: Start the Mapping

**Command:**

```bash
/dr-extract [<path>] [--layers <layers>] [--since <ref>]
```

**Examples:**

```bash
/dr-extract                                   # all layers that apply
/dr-extract --layers application,api,data-model
/dr-extract --since main                      # only what changed since a ref
```

### 3b: How It Runs

`/dr-extract` drives the extraction cascade through the `dr` MCP server. The cascade (the code index, Tier 0
rules, the node and edge mappings and, if you enabled it, Tier 1's decision model) reads the code into
**cards**: one per declaration, with its evidence and, where something has one, a suggestion. It
decides nothing. The agent reads the code behind the cards and decides each one.

1. `codebase_index` indexes the code (once; it re-indexes when stale).
2. `codebase_extract` returns the cards, grouped by folder for a large codebase, with an `interpret`
   block saying how to start and listing the decisions your own project rules made, for the agent to
   re-check.
3. The agent accepts the suggestions it agrees with in bulk, places the rest one by one or by group,
   adds what no card shows (an entry point, a configuration file), and rejects non-elements with a
   reason.
4. It names and describes each element, then infers the business, motivation and product layers from
   the elements, the README and the documentation evidence, citing what each inference rests on.
5. A second `codebase_extract` suggests relationships and deletes with their evidence; the agent
   accepts the ones it judges right.
6. `model_validate` and `codebase_verify` check the result, and what the tools could not confirm is
   listed for the agent to check in the code. It is never counted as missing or as drift.

Everything is staged in an as-built changeset, never the base model, for you to review in the viewer
and land with `changeset_commit`.

### 3c: The Report

```
Map complete (changeset extract-1a2b3c4)
========================================
Decided in bulk: 61 cards (suggestions accepted, with the rules named)
Placed by the agent: 13 cards; rejected as not elements: 22 (reasons recorded)
Upper layers inferred: 5 business, 2 security, 1 motivation, each with its evidence
Relationships: 48 accepted, 6 rejected; orphans left: 3 (wire them in a changeset with /dr-plan)

Could not settle: 2 (asked in one list)
Tools could not confirm: 9 (checked in the code: 8 confirmed, 1 noted)

Next steps:
  - Review the changeset in the viewer (review_open)
  - Verify against code: /dr-verify
  - Wire the orphans: /dr-plan (relationship_add in a changeset)
```

### 3f: Source Provenance

All extracted elements include **source provenance**:

- `source_file` — The file the element was extracted from
- `source_symbol` — The specific class, function, or symbol
- `source_provenance` — How the element was identified (extracted or inferred)

This traceability is critical for:

- `/dr-extract --since <ref>` — Detecting drift when code changes
- `dr validate` — Verifying referenced files still exist
- Reconciliation — Linking model elements back to their code origins

**Example element with provenance:**

```bash
dr show api.operation.create-order
```

```
Element: api.operation.create-order
Description: POST /api/v1/orders
Layer: API (Layer 6)

Source Reference:
  File: src/routes/orders.ts
  Symbol: createOrder
  Provenance: extracted
  Lines: 45-60
```

---

## Step 4: Verify Model Against Code with `/dr-verify`

**⚠️ This step only applies if you chose Option A (with Code Analyzer) in Step 2.** If you chose Option B (no analyzer), skip to Step 5 or refer to [Adding an analyzer later](#option-b-without-code-analyzer-faster-manual-first-approach) for instructions on adding verification capability.

**What this does:** Cross-references your extracted model against the code analyzer's index and reports on alignment. Shows what's matched, what's missing (gaps), and what's out of sync (drift).

### 4a: Run Verification

**Command:**

```bash
/dr-verify [--layer <layer>]
```

**Check analyzer status first:**

```bash
dr analyzer status
```

```
Analyzer Status
===============
Analyzer: codebase-memory
Status: installed and indexed
Index freshness: fresh (updated 2 minutes ago)
Ready for verification.
```

**Run verification:**

```bash
/dr-verify --layer api
```

### 4b: Verification Results

**Summary:**

```
Compared 45 graph routes with 40 model operations.
35 paired, 8 graph-only (leads: possible gaps), 2 model-only (leads: possible drift).
Each lead is read in the code before it is called a gap or drift.

Verifying against base model (no active changeset).
```

**Where:**

- **Matched (35)** — Routes found in code AND in your model ✓
- **Graph-only (8)** — Routes found in code but NOT in model (suspected gaps) ⚠
- **Model-only (2)** — Operations in model but NOT in code (possible drift) ?

### 4c: Matched Elements

```
Matched Operations (35):
========================
✓ api.operation.create-order (POST /api/v1/orders)
  Source: src/routes/orders.ts:createOrder

✓ api.operation.get-order (GET /api/v1/orders/{id})
  Source: src/routes/orders.ts:getOrder

✓ api.operation.update-order (PUT /api/v1/orders/{id})
  Source: src/routes/orders.ts:updateOrder

[... and 32 more matched operations ...]
```

**These are good!** Your model has correct coverage for these elements.

### 4d: Graph-Only Entries (Suspected Gaps)

```
Graph-Only Routes (8 suspected gaps):
======================================
⚠ POST /api/v1/orders/bulk-create
  Source: src/routes/orders.ts:bulkCreate

  Add this operation to the model?
  [a] Add with command
  [i] Ignore (not a public operation)
  [s] Skip
```

**Process gaps:**

**Option 1: Add to Model**

- Select [a]
- A pre-populated `dr add` command is generated with all source info from the analyzer:

  ```bash
  dr add api operation "bulk-create-orders" \
    --description "POST /api/v1/orders/bulk-create" \
    --source-file "src/routes/orders.ts" \
    --source-symbol "bulkCreate" \
    --source-provenance extracted
  ```

- Command is executed and element is added

**Option 2: Ignore**

- Select [i]
- Provide a reason: "Internal utility, not user-facing"
- Entry is added to `.dr-verify-ignore.yaml` for future reference

  ```yaml
  version: 1
  ignore:
    - patterns:
        - path: "/api/v1/orders/bulk-create"
      reason: "Internal utility, not user-facing"
      match: "graph_only"
  ```

**Option 3: Skip**

- Select [s]
- Move to next gap, decide later

### 4e: Model-Only Entries (Possible Drift)

```
Model-Only Operations (2):
==========================
? api.operation.legacy-endpoint
  Description: GET /api/v1/legacy/old-endpoint
  Source: src/legacy/endpoints.ts:oldEndpoint

  Possible reasons:
    - Code was refactored or removed
    - Route handler is in a file the analyzer didn't scan
    - Confidence threshold filtered it out

  Options:
  [s] Show element details
  [q] Query analyzer for pattern
  [r] Remove from model
  [u] Update element
  [i] Ignore (still valid but not found)
  [n] Next entry
```

**Process drift:**

**Option 1: Show Details** ([s])

- Display full element information from the model
- Helps you decide if it's truly obsolete

**Option 2: Query Analyzer** ([q])

- Search the code graph for related patterns
- "Are there any routes similar to this?"
- If found, maybe the naming changed in code

**Option 3: Remove** ([r])

- Delete from model if confirmed obsolete
- `dr delete api.operation.legacy-endpoint`
- Clean up outdated elements

**Option 4: Update** ([u])

- Modify the element if it's still valid but renamed
- Update description, source file, etc.

**Option 5: Ignore** ([i])

- Keep it in the model but note that analyzer didn't find it
- Useful for deprecated endpoints you're tracking

### 4f: Verification Summary

```
Verification Summary
=====================

Summary:
✓ 35 paired with a model operation (checked in the code: <how>)
⚠ 8 graph-only leads (read each: add it, or record why it is not an operation)
? 2 model-only leads (read each: drift, or code the analyzer can't see)

Changeset Context:
Verifying against base model (no active changeset)

Next Steps:

1. Review added operations:
   dr validate --strict

2. View detailed report:
   /dr-verify --output verify.json

3. Wire what is still disconnected:
   /dr-plan

4. Review the changeset in the viewer:
   review_open
```

---

## Step 5: User Reconciliation & Refinement

### 5a: Address Gaps

**For each suspected gap from `/dr-verify`:**

1. **Understand the gap** — Why wasn't this operation extracted initially?
   - Low confidence? Hidden in less-obvious code pattern?
   - Newer code added after `/dr-extract` ran?
   - Multi-file route registration?

2. **Add to model** (if confirmed valid)

   ```bash
   dr add api operation "bulk-create-orders" \
     --description "POST /api/v1/orders/bulk-create" \
     --source-file "src/routes/orders.ts" \
     --source-symbol "bulkCreate"
   ```

3. **Add to ignore list** (if confirmed not user-facing)

   ```bash
   echo "- path: /api/v1/internal/debug
     reason: Internal debug endpoint
     match: graph_only" >> .dr-verify-ignore.yaml
   ```

### 5b: Address Drift

**For each model-only entry from `/dr-verify`:**

1. **Investigate** — Is the code still there?

   ```bash
   dr analyzer query "MATCH (n) WHERE n.name CONTAINS 'oldEndpoint' RETURN n"
   ```

2. **Remove** (if code no longer exists)

   ```bash
   dr delete api.operation.legacy-endpoint
   ```

3. **Update** (if code was refactored)

   ```bash
   dr update api.operation.legacy-endpoint \
     --source-file "src/routes/new-location.ts" \
     --source-symbol "newName"
   ```

4. **Keep** (if it's intentionally deprecated but tracked)
   - Add to ignore list for future verification runs

### 5c: Establish Relationships

**If you extracted the model but `/dr-extract` didn't fully wire relationships:**

Plan the missing relationships as a changeset with `/dr-plan`: `changeset_brief` with `sections: ["unwired"]` lists the expected links each element lacks, and `relationship_add` with `relationships: [...]` wires several at once.

### 5d: Final Validation

**Run strict validation:**

```bash
dr validate --strict
```

```
Validation Results
==================

✓ Schema validation passed (all elements valid)
✓ Reference validation passed (all cross-layer references exist)
⚠ 2 semantic warnings:

1. api.operation.create-order
   Warning: No security policy assigned
   Recommendation: Add authentication in a changeset with /dr-plan

2. application.service.payment-service
   Warning: Critical service not monitored
   Recommendation: Add APM metrics in a changeset with /dr-plan
```

---

## Complete Example: Start to Finish

### Scenario: Extracting a Python FastAPI backend

```bash
# Step 1: Initialize model
dr init order-service

# Step 2: Setup analyzer
dr analyzer discover          # Select codebase-memory
dr analyzer index             # Index the codebase (~2 minutes)

# Step 3: Extract architecture
/dr-extract ./src

# The agent decides every card, names the elements, infers the upper layers
# and reports what it could not settle; review the changeset in the viewer

# Step 4: Verify alignment
/dr-verify --layer api

# Process results:
# - Add 3 graph-only operations (pre-populated commands provided)
# - Review and remove 1 model-only drift item
# - Keep 2 operations in ignore list

# Step 5: Final check
dr validate --strict

# All done!
✓ Model extracted and verified
✓ 74 elements across 9 layers
✓ 98% analyzer alignment
✓ Ready for team use
```

**Time to completion: ~20 minutes** (mostly spent reviewing the changeset and the cards the agent could not place)

---

## Key Concepts

### Cards from the Analyzer

When `/dr-extract` runs and an analyzer is indexed, each declaration becomes a card:

- **Evidence** — where it is, what it calls and what calls it, the documentation that mentions it
- **A suggestion**, where a rule, the node mapping or Tier 1 has one, with the rule and its confidence
  - Suggestions are a starting point; the agent reads the code and decides each card
- **What the tools can't confirm** is listed for the agent to check, never counted as missing

### Source Provenance

Every extracted element includes:

- **source_file** — Where the element came from (relative to repo root)
- **source_symbol** — The specific class/function/symbol name
- **source_provenance** — "extracted" (from code) or "inferred" (from patterns)

This is **mandatory** for traceability. Without it:

- `/dr-extract --since <ref>` can't detect drift
- `dr validate` can't verify file existence
- Model becomes a snapshot with no connection to source code

### Three-Bucket Verification

`/dr-verify` always reports three buckets:

```
Graph-only  ⚠  ← Routes in code but not in model (gaps to fill)
Matched     ✓  ← Routes in code AND in model (good alignment)
Model-only  ?  ← Operations in model but not in code (drift to fix)
```

The goal: Maximize matched, minimize gaps and drift.

---

## Troubleshooting

### "No analyzer installed"

```bash
npm install -g codebase-memory-mcp   # Install the analyzer first (0.13.0 or later)
dr analyzer discover      # Detect and select it
dr analyzer index         # Then index your codebase
/dr-verify               # Then verify
```

### "Index is stale"

```bash
dr analyzer status        # Check freshness
dr analyzer index         # Reindex if stale
/dr-verify               # Reverify
```

### "Verification found many gaps"

```bash
/dr-extract ./src --layers api    # Re-extract API layer specifically
/dr-verify --layer api         # Reverify just that layer
```

### "Model validation errors"

```bash
dr validate --strict      # See all errors
/dr-plan                  # Fix them in a changeset
dr validate --strict      # Revalidate
```

---

## Related Commands

- **Plan:** `/dr-plan` — Plan a change as a changeset (it creates the model with `project_init` when there is none)
- **Map:** `/dr-extract [<path>]` — Map the codebase into the model
- **Verify:** `/dr-verify` — Cross-reference against analyzer
- **Validate:** `dr validate` — Validate model integrity
- **Sync:** `/dr-extract --since <ref>` — Update when code changes
- **Search:** `dr search` — Query extracted elements
- **Show:** `dr show <element-id>` — Inspect element details

---

## Next Steps After Extraction

Once your model is extracted and verified:

1. **Document Business Goals**
   - `/dr-plan Add the goals the code serves`

2. **Add Security Policies**
   - `/dr-plan Add authentication to public endpoints`

3. **Establish Monitoring**
   - `/dr-plan Add APM metrics to critical services`

4. **Plan the Next Change**
   - `/dr-plan <the change>` — a staged changeset for the next feature

5. **Export for Stakeholders**
   - `dr export archimate` — Export to ArchiMate format
   - `dr export openapi` — Export API documentation
   - `dr export markdown` — Generate markdown docs

---

## Summary

The end-to-end workflow:

1. **Initialize** — Create fresh model
2. **Analyze** — Setup and index code analyzer
3. **Extract** — Run `/dr-extract`: the agent reads the code, with the analyzer's cards, and builds the model from it
4. **Verify** — Run `/dr-verify` to cross-reference against code
5. **Reconcile** — Address gaps and drift discovered during verification
6. **Validate** — Confirm final model integrity and completeness

**Result:** A complete, verified, traceable architecture model ready for team use, exports, and ongoing synchronization.
