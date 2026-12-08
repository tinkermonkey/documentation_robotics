---
title: Documentation Robotics (DR) Documentation Hub
description: Complete documentation for the DR workflow, commands, and features
---

# Documentation Robotics Documentation Hub

Welcome to the Documentation Robotics documentation. This directory contains guides, walkthroughs, and references for using DR to extract, verify, and maintain your architecture model.

---

## 🚀 Getting Started

**New to DR?** Start here:

### [QUICK_START.md](QUICK_START.md) — 5-Minute Overview

The fastest path from zero to an extracted and verified architecture model. Includes:

- One-minute summary of essential commands
- Three command reference (extract, verify, validate)
- Common workflows
- Troubleshooting quick fixes

**Time:** 5 minutes to understand the basics

---

### [END_TO_END_WALKTHROUGH.md](END_TO_END_WALKTHROUGH.md) — Complete Workflow

The comprehensive manual walkthrough covering every step from fresh project through verification and reconciliation. Includes:

- Visual workflow diagram
- Detailed step-by-step instructions with examples
- Pre-brief concepts and source provenance explained
- Complete example (Python FastAPI)
- Interactive reconciliation process
- Key concepts and troubleshooting

**Time:** 20 minutes to read, 15-20 minutes to execute

---

## 📚 Documentation By Topic

### Architecture & Concepts

- **[END_TO_END_WALKTHROUGH.md](END_TO_END_WALKTHROUGH.md)** — The complete workflow from fresh project to verified model
- **[QUICK_START.md](QUICK_START.md)** — Five-minute overview of essential commands

### Command Reference

- **[dr-plan.md](../commands/dr-plan.md)** — Plan a change as a staged changeset over the `dr` MCP server
  - Frame, draft, pressure-test (`changeset_brief`, `changeset_impact`), review, build, verify
  - The human commits the changeset in the PR

- **[dr-analyzer.md](../commands/dr-analyzer.md)** — Discover, install, and manage code analyzers
  - Dual-root architecture (separate metadata and codebase roots)
  - Index and query code graphs
  - Analyzer endpoints, services, datastores
  - Pre-index configuration for dual-root setups

- **[dr-extract.md](../commands/dr-extract.md)** — Extract the model from your codebase, or reconcile it with code that changed (writes)
  - Extracts when the model is empty; reconciles what changed when it is not
  - Cards with evidence and suggestions; the agent decides every card

- **[dr-verify.md](../commands/dr-verify.md)** — Check the model against the code and the spec (read-only: reports, changes nothing)
  - Three-bucket reporting (matched, gaps, drift)
  - Interactive reconciliation
  - Ignore lists and drift management
  - Works with dual-root analyzer setup

- **[dr-validate.md](../commands/dr-validate.md)** — Validate model integrity
  - Schema and reference validation
  - Semantic rules checking
  - Orphan analysis

- **[dr-model.md](../commands/dr-model.md)** — Manually add and edit elements

- **[dr-init.md](../commands/dr-init.md)** — Initialize new models

### MCP Integration

- **[MCP_SERVER.md](MCP_SERVER.md)** — Configure an MCP client (Claude Code or otherwise) to connect to `dr mcp`, over stdio (no key) or HTTP (API key setup and rotation)

### Skills & Agents

- **[dr_change_planning/SKILL.md](../skills/dr_change_planning/SKILL.md)** — "Plan this change" as a DR changeset (the steps behind `/dr-plan`)
- **[dr-codebase-memory/SKILL.md](../skills/dr_codebase_memory/SKILL.md)** — Codebase memory and context management
- Layer-specific skills (Layer 1-13)

### Agents in the plugin

The `dr` plugin ships two agents, `dr:dr-architect` and `dr:dr-advisor`. The extraction agent (`dr-extractor`) is retired: `/dr-extract` and the `dr_extract` skill carry that workflow, and `dr claude upgrade` removes the old file.

- **Sources.** Each agent has one source in [`agents/`](../agents/). `dr claude install` copies the sources into a project's `.claude/agents`, where they name the dr tools `mcp__dr__<tool>` (a server registered as `dr`).
- **Plugin copies.** Inside the plugin the same tools are named `mcp__plugin_dr_dr__<tool>`. `scripts/build-plugin-agents.ts` writes the plugin's copies to [`plugin-agents/`](../plugin-agents/) with the tool names rewritten, and drops frontmatter that plugin agents ignore (`hooks`, `mcpServers`, `permissionMode`, `initialPrompt`). Tool lists stay explicit, so `dr-advisor` stays read-only. `plugin.json` lists the copies.
- **Regenerate** after editing a source, from the repo root, and commit both files (the plugin installs from git):

  ```bash
  npm run build:plugin-agents
  npm run check:plugin-agents   # fails when a copy has drifted; CI runs it
  ```

Don't edit `plugin-agents/` by hand.

**Which `dr-architect` runs.** Claude Code reads every `.md` under `.claude/agents/` (subfolders included) in the session's folder and each parent up to the git root, then the user folder (`$CLAUDE_CONFIG_DIR/agents`, or `~/.claude/agents`), then plugins. An agent's name is its frontmatter `name:`, or the file name without one. `claude --agent dr-architect` picks the nearest match, so the plugin's `dr:dr-architect` comes last. `claude --agent dr:dr-architect` always picks the plugin's.

DrBot (the `dr visualize` chat) connects its own server named `dr`, so it needs a copy with the `mcp__dr__*` names. It looks for an installed copy the same way Claude Code does. With none, it passes the CLI's bundled source with `--agents`, which outranks the plugin's copy. If it can't pass it, the chat runs without the dr MCP tools and uses `dr` commands through Bash.

---

## 🔄 The DR Workflow at a Glance

```
1. Initialize Model
   ↓
2. Setup Code Analyzer (discover + index)
   ↓
3. Extract Architecture (/dr-extract)
   • Reads the code into cards
   • The agent interprets them
   • Creates elements with source provenance
   ↓
4. Verify Alignment (/dr-verify)
   • Read-only: reports matched, gaps, drift
   • You read the code behind each lead
   ↓
5. Reconcile (/dr-extract) & Validate
   • Add missing elements (gaps)
   • Remove/update drifted elements
   • Final validation
   ↓
6. Model Ready for Use
   • Export, share, or enhance further
```

**Total Time:** 15-20 minutes for new project

---

## 🎯 Choose Your Path

### "I have code, need a model"

→ Read [QUICK_START.md](QUICK_START.md) → Follow "Path A: New Project"

- Time: ~20 minutes
- Commands: `dr init` → `dr analyzer discover` → `dr analyzer index` → `/dr-extract` → `/dr-verify`

### "I have a model, want to verify it"

→ Read [QUICK_START.md](QUICK_START.md) → Follow "Path B: Existing Project"

- Time: ~5-10 minutes
- Commands: `/dr-verify` → `/dr-extract` (reconcile) → `dr validate`

### "I want detailed guidance"

→ Read [END_TO_END_WALKTHROUGH.md](END_TO_END_WALKTHROUGH.md)

- Time: ~20 minutes reading + 15-20 minutes execution
- Covers every step, concept, and decision point

### "I need command reference"

→ See [Command Reference](#command-reference) section above

- Detailed usage, options, examples for each command

---

## 📖 Documentation Structure

```
integrations/claude_code/
├── docs/                        ← You are here
│   ├── README.md               ← This file
│   ├── QUICK_START.md          ← 5-minute overview
│   └── END_TO_END_WALKTHROUGH.md ← Complete workflow
│
├── commands/                    ← Command documentation
│   ├── dr-extract.md           ← Extract the model, or reconcile it with the code
│   ├── dr-verify.md            ← Check the model against the code (read-only)
│   ├── dr-validate.md          ← Validate model
│   ├── dr-model.md             ← Edit elements
│   ├── dr-init.md              ← Initialize model
│   ├── dr-design.md            ← Design elements
│   ├── dr-info.md              ← Get model information
│   ├── dr-plan.md              ← Plan a change as a changeset
│   ├── dr-changeset.md         ← Manage changesets
│   └── dr-relate.md            ← Establish relationships
│
├── skills/                      ← Specialized knowledge modules
│   ├── dr_change_planning/
│   ├── dr_codebase_memory/
│   ├── dr_01_motivation_layer/
│   ├── ... (all 13 layers)
│   └── dr_engineering_guide/
│
└── agents/                      ← Specialized agents
    ├── dr-architect.md
    └── dr-advisor.md
```

---

## 🔑 Key Concepts

### Dual-Root Architecture

Your Documentation Robotics project has two roots:

- **Model Root** — Where your `documentation-robotics/` directory lives (contains manifest, layers, changesets)
- **Codebase Root** — Where your actual source code is located

These can be the same directory (typical) or different directories (useful for monorepos or federated architectures). Analyzer commands automatically respect this configuration.

**Resolution Priority:**

The codebase root is resolved in this order:

1. **`--codebase-path` CLI flag** — Global option that overrides all other resolution methods
2. **`manifest.codebase_path`** — Configured in `documentation-robotics/model/manifest.yaml`; resolved relative to the model root, the directory that contains `documentation-robotics/`
3. **Farm auto-resolution** — If your model is in a farm, resolved from farm configuration
4. **Default** — Uses the model root itself

**Configure via `manifest.codebase_path`:**

```yaml
# documentation-robotics/model/manifest.yaml
codebase_path: ../my-app # Relative to the directory that contains documentation-robotics/, points to actual source code
```

After configuration, re-index for changes to take effect:

```bash
dr analyzer index --force
```

For details, see [dr-analyzer.md](../commands/dr-analyzer.md).

### Source Provenance

Every extracted element includes:

- **source_file** — The file path (relative to codebase root)
- **source_symbol** — The specific class/function/symbol
- **source_provenance** — "extracted" (from code) or "inferred" (from patterns)

This link back to code is critical for:

- `/dr-extract --since <ref>` — Detecting when code changes
- `dr validate` — Verifying files still exist
- Reconciliation — Tracing elements to source

### Analyzer Cards

When `/dr-extract` runs with an indexed analyzer, each declaration becomes a card:

- **Evidence** — where it is, what it calls, what calls it, the docs that mention it
- **A suggestion** — where a rule or mapping has one, with its confidence
- **A list of what the tools can't confirm** — for the agent to check in the code

The cards give the agent a head start; the agent reads the code and decides every one.

### Three-Bucket Verification

`/dr-verify` always reports:

- ✓ **Matched** — Routes in code AND model (good alignment)
- ⚠ **Graph-only** — Routes in code but NOT in model (suspected gaps)
- ? **Model-only** — Routes in model but NOT in code (possible drift)

Goal: Maximize matched, minimize gaps and drift.

---

## ❓ FAQ

### "How long does extraction take?"

2-5 minutes depending on codebase size. The agent reports what it could not settle at the end.

### "Do I need a code analyzer?"

No, it's optional. `/dr-extract` works without one. But with an analyzer:

- Verification is possible (`/dr-verify`)
- Cards give the agent more evidence to read when it maps
- Verification lists leads for gaps and drift; the agent reads the code and judges each

### "Can I extract incrementally?"

Yes. Use `/dr-extract --layers <layers>` for specific layers, or `--since <ref>` for what changed since a ref.

### "What if I already have a model?"

Run `/dr-verify` (read-only) to see leads for gaps and drift and read the code behind each. Then run `/dr-extract` to add what is missing and remove what drifted, and validate.

### "Where's the CLI documentation?"

See the [main CLI README](../../cli/README.md)

### "Where are the changelog and version info?"

- Spec version: `spec/VERSION`
- Spec changelog: `spec/CHANGELOG.md`
- CLI version: `cli/package.json` (version field)
- CLI changelog: `cli/CHANGELOG.md`

---

## 🔗 Related Documentation

- **[CLI README](../../cli/README.md)** — Complete CLI reference and usage
- **[Specification](../../spec/)** — Layer definitions, schemas, and constraints
- **[Architecture Guide](./END_TO_END_WALKTHROUGH.md)** — How all pieces fit together
- **[CLAUDE.md](../../CLAUDE.md)** — Project-wide conventions and guidelines

---

## 🎬 Quick Examples

### Extract Python FastAPI backend

```bash
/dr-extract ./backend
```

### Verify API layer

```bash
/dr-verify --layer api
```

### Search for an element

```bash
dr search "order"
```

### View element details

```bash
dr show api.operation.create-order
```

### Add a new element

```bash
dr add api operation "list-orders" \
  --description "GET /api/v1/orders" \
  --source-file "src/routes/orders.ts"
```

### Export to ArchiMate

```bash
dr export archimate --output model.xml
```

---

## 🤝 Getting Help

- **Quick answer?** → [QUICK_START.md](QUICK_START.md)
- **Step-by-step guide?** → [END_TO_END_WALKTHROUGH.md](END_TO_END_WALKTHROUGH.md)
- **Specific command?** → See [Command Reference](#command-reference)
- **Stuck?** → Check troubleshooting sections in relevant docs
- **Bug or feature request?** → See CLAUDE.md for contributing guidelines

---

## 📋 Workflow Checklist

**First Time Using DR?**

- [ ] Read QUICK_START.md (5 min)
- [ ] Run `dr init my-project`
- [ ] Run `dr analyzer discover` and select an analyzer
- [ ] Run `dr analyzer index` (wait for completion)
- [ ] Run `/dr-extract ./src`
- [ ] Run `/dr-verify` (see gaps and drift), then `/dr-extract` to reconcile them
- [ ] Run `dr validate --strict` (check for issues)
- [ ] ✓ Done! Model is ready.

**Verifying Existing Model?**

- [ ] Run `/dr-verify --layer api`
- [ ] Follow interactive prompts to add/remove/update
- [ ] Run `dr validate --strict`
- [ ] ✓ Done!

**Extracting Incrementally?**

- [ ] Run `/dr-extract ./src --layers <specific-layers>`
- [ ] Run `/dr-verify --layer <same-layers>`
- [ ] Reconcile
- [ ] Repeat for other layers

---

## 🌟 Start Now

**Just want to get started?** → [QUICK_START.md](QUICK_START.md)

**Want comprehensive walkthrough?** → [END_TO_END_WALKTHROUGH.md](END_TO_END_WALKTHROUGH.md)

**Looking for specific command?** → [Command Reference](#command-reference)

---

**Last Updated:** 2026-04-21
