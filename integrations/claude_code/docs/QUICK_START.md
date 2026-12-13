---
title: DR Quick Start Guide
description: Fastest path from zero to extracted and verified architecture model
---

# Documentation Robotics: Quick Start (5 Minutes)

**TL;DR:** The fastest way to extract and verify your architecture model.

## One-Minute Summary

```bash
# 1. Initialize (30 seconds)
dr init my-project

# 2. Setup analyzer (1 minute)
npm install -g codebase-memory-mcp   # Install the analyzer (0.13.0 or later)
dr analyzer discover      # Detect and select it
dr analyzer index         # Wait for indexing

# 3. Extract (2-5 minutes depending on codebase)
/dr-extract ./src

# 4. Verify (1 minute)
/dr-verify

# Done! Model extracted and verified.
```

---

## The Three Essential Commands

### 1️⃣ Extract: `/dr-extract <path>`

```bash
/dr-extract ./src
```

**What it does:** Reads your codebase into cards with evidence and suggestions; the agent decides each one and stages the model in a changeset for you to review.

**Options:**

- `--layers <layers>` — Specific layers (e.g., `api,application,data-model`)
- `--since <ref>` — Only what changed since a git ref

**Output:** Model elements across all relevant layers with source provenance.

**Time:** 2-5 minutes (depending on size)

---

### 2️⃣ Verify: `/dr-verify [--layer <layer>]`

```bash
/dr-verify --layer api
```

**What it does:** Cross-references your model against the code analyzer.

**Shows:**

- ✓ **Matched** — Elements correctly in both code and model
- ⚠ **Graph-only** — Routes in code but missing from model (gaps)
- ? **Model-only** — Operations in model but not in code (drift)

**Read-only:** reports gaps and drift; `/dr-extract` fixes them.

**Time:** 1-2 minutes

---

### 3️⃣ Validate: `dr validate --strict`

```bash
dr validate --strict
```

**What it does:** Checks model integrity (schema, references, naming).

**Output:** Errors, warnings, and recommendations.

**Time:** 30 seconds

---

## Choosing Your Path

### Path A: New Project (Empty Model)

```
Initialize → Discover Analyzer → Index → Map → Verify → Done
```

**Time:** ~15-20 minutes

### Path B: Existing Project (You Have a Model)

```
Verify → Address Gaps/Drift → Validate → Done
```

**Time:** ~5-10 minutes

### Path C: Incremental Extraction

```
Extract Specific Layers → Verify → Reconcile → Done
```

**Time:** ~5-10 minutes

---

## What Each Step Does

| Step           | Command                | Time | What Happens                                                                                                         |
| -------------- | ---------------------- | ---- | -------------------------------------------------------------------------------------------------------------------- |
| **Initialize** | `dr init <name>`       | 30s  | Creates empty model                                                                                                  |
| **Discover**   | `dr analyzer discover` | 2m   | Detects and selects the installed analyzer (install it first: `npm install -g codebase-memory-mcp`, 0.13.0 or later) |
| **Index**      | `dr analyzer index`    | 1-2m | Scans codebase & builds graph                                                                                        |
| **Extract**    | `/dr-extract <path>`   | 2-5m | Maps code into the model                                                                                             |
| **Verify**     | `/dr-verify`           | 1-2m | Cross-checks against code                                                                                            |
| **Reconcile**  | Interactive prompts    | 2-5m | Fix gaps and drift                                                                                                   |
| **Validate**   | `dr validate --strict` | 30s  | Final integrity check                                                                                                |

**Total for new project:** ~15-20 minutes

---

## Common Workflows

### "I just have code, no model"

```bash
dr init my-service
npm install -g codebase-memory-mcp   # Install the analyzer (0.13.0 or later)
dr analyzer discover      # Detect and select it
dr analyzer index
/dr-extract ./src
/dr-verify --layer api
```

**Result:** Complete model extracted and verified against code.

---

### "I have a model but want to verify it"

```bash
dr analyzer index         # (if not already indexed)
/dr-verify --layer api
```

**Result:** See gaps and drift; reconcile with `/dr-extract`.

---

### "I want to extract just one layer"

```bash
/dr-extract ./src --layers api
/dr-verify --layer api
```

**Result:** API layer extracted, verified, and ready.

---

### "I need a complete model fast"

```bash
dr init my-project
dr analyzer discover
dr analyzer index
/dr-extract ./src
/dr-verify               # Read-only report of gaps and drift
```

**Pro tip:** A first map asks you only about the cards the agent cannot place; the rest is decided in bulk and reported.

---

## Key Concepts in 30 Seconds

- **Source Provenance:** Every extracted element includes `source_file`, `source_symbol`, `source_provenance` — the link back to code
- **Cards:** `/dr-extract` reads the analyzer's graph into cards with evidence and suggestions, which the agent interprets
- **Three Buckets:** Verification lists **matched** (pairings to check), **graph-only** (possible gaps) and **model-only** (possible drift): leads the agent reads the code to judge
- **Read-only verification:** `/dr-verify` reports each lead and changes nothing; you read the code behind it, then `/dr-extract` adds or removes only what the code confirms
- **Dual-Root Architecture:** Your model (metadata) and codebase (source code) can be in different directories. Configure via `codebase_path` in `manifest.yaml` if needed (relative to the directory that contains `documentation-robotics/`).

---

## Special Setup: Dual-Root Configuration

If your source code and model are in **separate directories** (common in monorepos), configure the codebase root:

**In `documentation-robotics/model/manifest.yaml`:**

```yaml
version: 0.1.0
schema: documentation-robotics-v1
---
codebase_path: src # Relative to the directory that contains documentation-robotics/
```

`codebase_path` is resolved against the model root: the directory that **contains** `documentation-robotics/`, not the `documentation-robotics/model/` folder the manifest sits in. So `src` points at `<model-root>/src`, and a sibling checkout at `<model-root>/../my-app` is `codebase_path: ../my-app`.

**Then re-index:**

```bash
dr analyzer index --force
```

**Don't have separate directories?** No action needed — DR defaults to the model directory.

For complete details, see the dual-root section of the [`dr_codebase_memory` skill](../skills/dr_codebase_memory/SKILL.md).

---

## Output You'll See

### After `/dr-extract`

```
✓ Extraction complete!

Created Elements:
  - 8 application services
  - 35 API operations
  - 12 data models

Validation: ✓ Passed

Next: /dr-verify
```

### After `/dr-verify`

```
Compared 45 graph routes with 40 model operations.
35 paired ✓, 8 graph-only leads ⚠, 2 model-only leads ?

[Interactive prompts: read the code behind each lead, then decide]

Verification Summary
Next Steps: dr validate --strict
```

### After `dr validate --strict`

```
✓ Schema validation passed
✓ Reference validation passed
⚠ 2 semantic warnings (fix them in a changeset with /dr-plan)

Ready for export/sharing
```

---

## Troubleshooting Quick Fixes

| Problem             | Solution                                                               |
| ------------------- | ---------------------------------------------------------------------- |
| "No analyzer"       | `npm install -g codebase-memory-mcp`, then `dr analyzer discover`      |
| "Not indexed"       | `dr analyzer index` to build graph                                     |
| "Index stale"       | `dr analyzer index` to refresh                                         |
| "Many gaps"         | `/dr-extract ./src --layers api` to re-extract                         |
| "Wrong codebase"    | Set `codebase_path` in manifest.yaml, then `dr analyzer index --force` |
| "Validation errors" | `dr validate --strict` to see details, then `/dr-plan` to fix          |
| "Lost in process"   | Read `END_TO_END_WALKTHROUGH.md` for detailed guide                    |

---

## Pro Tips

1. **Map in one pass** — the agent decides every card, then infers the upper layers from what it accepted
2. **Review the changeset in the viewer** before landing it
3. **Always run `/dr-verify`** after `/dr-extract` — catches gaps and drift immediately
4. **Verify, then reconcile** — `/dr-verify` only reports; `/dr-extract` makes the changes
5. **Commit `source_provenance`** — Makes `/dr-extract --since <ref>` work later when code changes

---

## Next Steps

**Ready to start?**

→ Full walkthrough: [END_TO_END_WALKTHROUGH.md](END_TO_END_WALKTHROUGH.md)

**Need command reference?**

- `/dr-extract` — See `commands/dr-extract.md`
- `/dr-verify` — See `commands/dr-verify.md`
- `dr validate` — See `dr validate --help` (in an MCP session, `model_validate`)

**Want to explore your model?**

- `/dr-plan` — Add or edit elements in a changeset
- `dr search` — Query elements
- `dr show <element-id>` — Inspect details
