# CLAUDE.md - AI Assistant Guide

The rules an agent needs before any change. **`docs/CODEBASE.md` is the detailed reference** (cross-model references, CLI architecture, export formats, key files, the relationship audit, changesets, test fixtures, spec validation): read its section for the area you're changing first.

## Project Overview

**Documentation Robotics** is a toolkit for managing federated architecture data models across 13 interconnected layers.

**Components:**

1. **CLI Tool (`cli/`)** - TypeScript implementation for managing architecture models
2. **Metadata Model Specification** - Formal documentation defining the 13-layer model

**Current Versions:** CLI v0.25.0, Spec v0.21.0

## Founding rule: agents interpret everything

_The maintainer's rule, 2026-11-28 ([#1492](https://github.com/tinkermonkey/documentation_robotics/issues/1492), [#1463](https://github.com/tinkermonkey/documentation_robotics/issues/1463)). Read it before designing anything that touches extraction, verification or the model._

DR always interprets everything it uses as input through the configured coding agents (Claude Code, GitHub Copilot). The purpose of extraction, and of DR, is to engage those agents and use their power to interpret raw data: the codebase-memory (CBM) graph, how the code is used, and which spec patterns it fits.

- **Deterministic mappings from CBM to the DR spec are suggestions, never rules.** They are a starting point, a convenience and an efficiency for bootstrapping a model, and they can't be more. Tier 0 rules and the Tier 1 decision model produce suggestions and evidence on a card; the agent interprets the card and decides.
- **No DR code may say "this has to be modelled this way because this code says how to interpret it".** There is no rule for how to read a CommonJS module, an Electron `ipcMain` handler, or any other framework. Nothing is staged, rejected, hidden, deleted or linked until the agent decides. The agent may accept suggestions in bulk, as its own decision.
- **What a tool can't see or confirm is listed for the agent to check.** It is never counted as missing or as drift, and never accepted away.
- **Everything an agent could read as direction must say the same.** Skills, server instructions, tool descriptions, CLI output and error messages reinforce the rule and, where useful, prompt the agent on how to start interpreting.

The rule is the principle `motivation.principle.agents-interpret-everything` in DR's own model. Some code predates it (Tier 0 `decide`/`reject`/`narrow`, Tier 1 hide and stage modes, links and deletes staged from evidence); #1492 changes it in 0.10.0. Where the code and this rule disagree, the rule is the intent and the code is the bug.

When designing, ask first: who interprets this, and what does the agent see on the card that lets it decide?

## Repository Structure

```
documentation_robotics/
├── spec/                        # SPECIFICATION (source of truth)
│   ├── VERSION                  # Spec version number
│   ├── layers/                  # 13 SpecLayer instance files (.layer.json)
│   ├── mappings/                # Spec mappings (C4 first): rules that read the spec as another vocabulary
│   ├── scripts/                 # Spec build tooling
│   │   └── build-spec.ts        #   Compiles spec source → spec/dist/ (run: npm run build:spec)
│   ├── dist/                    # COMPILED SPEC (committed, auto-generated)
│   │   ├── manifest.json        #   Index of all layers
│   │   ├── base.json            #   All base schemas + predicates consolidated
│   │   └── {layer}.json         #   One per layer (13 files): nodeSchemas + relationshipSchemas
│   └── schemas/                 # All JSON Schema definitions (hand-maintained)
│       ├── base/                #   Core schemas: spec-node, spec-layer, spec-node-relationship,
│       │                        #   attribute-spec, source-references, predicates.json
│       ├── nodes/               #   Per-type node schemas (.node.schema.json)
│       │   ├── motivation/      #     Organized by layer
│       │   └── ...
│       ├── relationships/       #   Per-type relationship schemas
│       │   ├── motivation/      #     (.relationship.schema.json)
│       │   └── ...
│       └── relationship-catalog.json  # Semantic relationship type catalog
│
├── package.json                 # Root scripts: npm run build:spec
│
└── cli/                         # TYPESCRIPT CLI
    ├── src/
    │   ├── commands/           # Command implementations
    │   ├── core/               # Domain models & registries
    │   ├── validators/         # Validation pipeline (uses spec node schemas)
    │   ├── export/             # Export handlers
    │   └── schemas/bundled/    # Compiled spec dist files (synced from spec/dist/)
    │       ├── manifest.json   #   Index of all layers
    │       ├── base.json       #   All base schemas + predicates
    │       ├── {layer}.json    #   One per layer (13)
    │       └── analyzers/, mappings/  # Compiled analyzer specs and spec mappings
    └── tests/                  # Unit & integration tests
```

## Quick Start

```bash
cd cli && npm install && npm run build
npm run test              # Run all tests

# Pre-commit checks
pre-commit run --all-files
```

A fresh git worktree has no `node_modules` anywhere: run `npm ci` at the repo root, in `cli/` and in `cli-validation/test-suite` (the `test:fs-compatibility` scripts stop and say so when that one is missing), then `npm run build` in `cli/`. Where the build can't download the viewer bundle (offline, or an agent sandbox without network), `npm run build:dist` in `cli/` builds everything the unit tests import without it, and `npm run test:unit` names it when `dist/` is missing. `bun` lives in `cli/node_modules/.bin`: the npm scripts put it on the PATH, and a direct `bun test` needs `export PATH="$PWD/node_modules/.bin:$PATH"` (or `npx bun test`) first.

See `cli/README.md` for complete setup and usage documentation.

## DR practice: this repo keeps its own model

`documentation-robotics/` is DR's model of this codebase, and a change to the code carries its model check. Use the dr MCP tools (pass `rootPath` on every call: writes need it while the repository has more than one worktree); `project_status` says what to call next.

1. **Index a new worktree first.** `codebase_index` (then `status: true` until `job.state` is `done`) before extracting, verifying or planning against the code.
2. **Plan as a changeset before the first source edit.** `/dr-plan`: `changeset_create`, stage the model changes the work implies (`spec_type` for the type, link each new element to what it realizes or serves), pressure-test with `changeset_brief` and `changeset_impact`. A change with no model effect still gets the check in step 4.
3. **Build from `changeset_brief`.** Don't extract or verify mid-build.
4. **At PR time, verify as its own step.** With the build committed, run `codebase_extract` with `since=<the PR's base>`, read the code behind the cards, `changeset_verify`, and `changeset_adopt_source_references`. Zero cards means the change adds nothing to the model that extraction can read: `scope.notRead` names the changed files it read nothing from, so read their diffs too. A card the extract only suggests is not an element still counts: read the code behind it, decide it (`reject` with a reason, or `decide` with `as: none`), run the extract again and record the run that reads 0. The check never decides a card for you.
5. **Land the changeset as the PR's last commit** (`changeset_commit`, with the code), so the merged model describes the merged code. A kept as-built record is committed beside the plan and never landed.
6. **Record a zero-card extract in the PR description** when the PR changes no model, under this heading:

   ```
   ## DR model check
   codebase_extract since=<base>: 0 cards
   ```

**CI behaviour** (`.github/workflows/dr-model-check.yml`, logic and threshold in `scripts/dr-model-check.mjs`; self-test `node --test scripts/dr-model-check.test.mjs`, which the workflow runs with `scripts/release-model-currency.test.mjs`). A PR that changes model-relevant source (`cli/src`, `spec/schemas`, `spec/layers`, `spec/mappings`, `spec/tools`, `spec/scripts`, `integrations`, `scripts`; not the generated `cli/src/schemas/bundled`; a change to a `package.json` or `plugin.json` that only moves its `version` is left out, here and in the drift below, so a release PR reads not-applicable and adds no drift) fails unless it changes `documentation-robotics/` or its description carries the record above with `since` at or before the PR's base. Editing the description re-runs the check. Drift is git-based: the files under those paths changed since the code commit of the model's last as-built landing, less what verified, landed plans cover, and the commits that changed one (`reconciled.code_commit` in `documentation-robotics/model/landings/`; a reconcile on a branch stamps the commit the branch left the base at, which a squash merge keeps on main, so the check's count since a fresh stamp includes the branch's own commits; `read_commit` beside it keeps the commit extraction read for `project_status`); a plan covers a file its kept as-built record names or its landing merge brought in, while the file is unchanged since that merge or since the code the record read, and commits up to that merge stay reconciled for the files it reached (the decision on what counts as reconciled). A file is not covered while its text has the symbol of an element a plan's record adds that never reached the model; `drift` lists those elements for you to read. The rule is in `cli/src/core/drift-rule.ts`, which `project_status` uses and the script imports as it is (Node 22.18 or later strips the types, so that file imports nothing and uses only erasable TypeScript); `cli/tests/unit/core/drift-rule.test.ts` runs both on one repository. More than `MAX_DRIFT_COMMITS` (25) is over the threshold, and only a bootstrap or reconcile moves the stamp. A PR that passes by changing the model still carries a drift note and a warning annotation when drift is over the threshold. An error in the check itself (no stamp, shallow clone) warns and passes. A weekly workflow (`dr-model-reconcile.yml`) opens or updates a "Reconcile the DR model" issue (label `dr-reconcile`) when drift on main passes the threshold, and closes it when it clears.

## Critical Rules

### 1. Spec vs. CLI Separation

- **Two separate version numbers**: Spec (`spec/VERSION`) and CLI (`cli/package.json`)
- **Schema synchronization workflow**:
  1. Edit hand-maintained spec source files in `spec/schemas/` and `spec/layers/`
  2. Run `npm run build:spec` at repo root → compiles to `spec/dist/` (15 JSON files)
  3. Commit `spec/dist/` alongside your spec edits
  4. Run `npm run build` in `cli/` → syncs `spec/dist/` → `cli/src/schemas/bundled/`
- **Sources of truth (hand-maintained)**:
  - Spec node schemas: `spec/schemas/nodes/{layer}/*.node.schema.json` (extend `spec-node.schema.json` via `allOf`)
  - Spec relationship schemas: `spec/schemas/relationships/{layer}/*.relationship.schema.json` (extend `spec-node-relationship.schema.json` via `allOf`)
  - Layer instances: `spec/layers/*.layer.json`
- **Compiled distribution (`spec/dist/`)**: Committed to repo as the spec's distribution artifact. CLI developers can run `npm run build` without running `npm run build:spec`. Update `spec/dist/` any time spec sources change.

### 2. When to Ask First

- **ASK before proceeding:**
  - Modifying layer specifications or schemas (`spec/layers`, `spec/schemas`), unless the maintainer already accepted that change
  - A breaking change to a command, MCP tool, file format or public API that no accepted issue asks for
  - Publishing a release (pushing a `cli-v*` or `spec-v*` tag)
  - Changing who a feature is for, or what the issue it comes from asks for
- **PROCEED without asking:**
  - A breaking change that an accepted issue needs (one in a milestone the maintainer set) while the CLI is 0.x, with its changelog entry, an upgrade step for existing models, and the reason in the PR (`## Decisions`: what was chosen, what was set aside, how to undo it)
  - Version bumps for a release that was asked for (use `/dr-release-prep`)
  - Bug fixes in CLI implementation
  - Internal refactoring (no API changes)
  - Adding tests or improving documentation
  - Code quality improvements (typing, linting)

### 3. Version Compatibility

- CLI version can be ahead of spec version
- CLI must remain compatible with current spec version
- Breaking spec changes require spec version bump
- Check `spec/CHANGELOG.md` and `cli/CHANGELOG.md` for version history

### 4. Element Naming Convention

- **Format**: `{layer}.{elementType}.{kebab-case-name}`
- **Example**: `api.endpoint.create-customer`
- **Element ID Type Segment**: Lowercase format (e.g., `endpoint`, `service`, `goal`) - this is what appears in the element ID
- **Conceptual Type Name**: Documentation uses PascalCase (e.g., `Endpoint`, `BusinessService`, `Goal`) for formal reference
- Must be unique across entire model
- Use element utilities for consistency
- **See Also**: [Element Type Reference](docs/ELEMENT_TYPE_REFERENCE.md) for comprehensive type documentation
- See Section 4.1 for canonical layer name requirements in element IDs

### 4.1 Canonical Layer Naming Format

**Internal Layer Names** - The CLI uses canonical **hyphenated, lowercase layer names** for all internal references:

| Layer | Canonical Name | Layer Instance              | Notes                                               |
| ----- | -------------- | --------------------------- | --------------------------------------------------- |
| 1     | `motivation`   | `01-motivation.layer.json`  | Single word, no hyphen                              |
| 2     | `business`     | `02-business.layer.json`    | Single word, no hyphen                              |
| 3     | `product`      | `03-product.layer.json`     | Single word, no hyphen                              |
| 4     | `security`     | `04-security.layer.json`    | Single word, no hyphen                              |
| 5     | `application`  | `05-application.layer.json` | Single word, no hyphen                              |
| 6     | `technology`   | `06-technology.layer.json`  | Single word, no hyphen                              |
| 7     | `api`          | `07-api.layer.json`         | Single word, no hyphen                              |
| 8     | `data-model`   | `08-data-model.layer.json`  | **Hyphenated** - use `data-model`, not `data_model` |
| 9     | `data-store`   | `09-data-store.layer.json`  | **Hyphenated** - use `data-store`, not `datastore`  |
| 10    | `ux`           | `10-ux.layer.json`          | Single word, no hyphen                              |
| 11    | `navigation`   | `11-navigation.layer.json`  | Single word, no hyphen                              |
| 12    | `apm`          | `12-apm.layer.json`         | **Short form internally** - schema uses full name   |
| 13    | `testing`      | `13-testing.layer.json`     | Single word, no hyphen                              |

**Key Rules**:

- Always use the canonical name in code (e.g., `--layer data-store` not `--layer datastore`)
- Accept only canonical names in validators (no underscore variants)

### 5. Cross-Layer References

- **Direction is defined by the predicate, not by the layers** (see `spec/DESIGN_CHARTER.md`): `realizes` runs from the realizing element to what it realizes, `serves` from provider to consumer, `composes` from whole to part, and so on, whether or not the elements share a layer. Layer numbers are presentation order and carry no reference rule.
- The relationship catalog (`spec/schemas/relationships/`) is the authority on which source-type, predicate, destination-type triples are valid
- Always validate references exist before creating
- Use reference registry for lookups and validation

### 6. Cross-Model References

Models can reference elements in other models with qualified paths, `@{model-name}/{layer}.{type}.{name}` (for example `@auth-service/api.operation.authenticate`), after declaring the model under `models:` in `documentation-robotics/model/manifest.yaml`. An element's own `path` and `id` are never qualified: only references are. Declarations, validation modes and examples: `docs/CODEBASE.md` "Cross-Model References".

## The 13-Layer Architecture Model

Federated architecture model spanning 13 interconnected layers:

1. **Motivation** - Goals, requirements, stakeholders (ArchiMate)
2. **Business** - Business processes and services (ArchiMate)
3. **Product** - Personas, capabilities, features, workflows, milestones
4. **Security** - Authentication, authorization, threats
5. **Application** - Application services and components (ArchiMate)
6. **Technology** - Infrastructure and platforms (ArchiMate)
7. **API** - REST APIs and operations (OpenAPI)
8. **Data Model** - Entities and relationships (JSON Schema)
9. **Data Store** - Database schemas
10. **UX** - User interface components
11. **Navigation** - Application routing
12. **APM** - Observability and monitoring (OpenTelemetry)
13. **Testing** - Test strategies, test cases, test data

**Key Principle:** Relationships are directed by their predicate (`realizes`, `serves`, `accesses`, ...), and most cross-layer relationships run from implementation layers toward intent layers because `realizes`, `satisfies` and `supports` point that way. Together they form a traceability graph from code to motivation; layer numbers themselves impose no direction.

## Common Pitfalls

Direction of cross-layer references and export format support: `docs/CODEBASE.md`.

### 1. Schema Synchronization

**CRITICAL**: After editing any hand-maintained spec file, run the full two-step sync:

```bash
npm run build:spec      # Recompile spec/schemas/ → spec/dist/ (at repo root)
cd cli && npm run build # Sync spec/dist/ → cli/src/schemas/bundled/
```

This applies to any change in:

- `spec/schemas/base/` — base schemas
- `spec/schemas/nodes/{layer}/` — node type schemas
- `spec/schemas/relationships/{layer}/` — relationship schemas
- `spec/layers/` — layer instances

Do NOT manually edit files in `spec/dist/` or `cli/src/schemas/bundled/` — they are auto-generated.

### 2. Element IDs

- **Must** follow `{layer}.{elementType}.{kebab-case}` convention
- Element type segment uses **lowercase**: `goal`, `service`, `endpoint`, `component`, etc. (not PascalCase in the ID itself)
- Element names are **kebab-case**: `customer-satisfaction`, `order-management`
- Must be unique across entire model
- Use element utilities, don't manually construct IDs
- Example: `motivation.goal.customer-satisfaction` (✅ Correct)
- Example: `api.endpoint.create-order` (✅ Correct)
- Example: `api-endpoint-create-order` (❌ Incorrect - wrong format)
- Example: `motivation.Goal.customer-satisfaction` (❌ Incorrect - type segment should be lowercase)

### 3. Version Bumps

- **Never** manually edit version numbers
- Use `/dr-release-prep` command for proper release preparation
- Maintains consistency across changelogs and versions

## Development Quick Reference

### Adding a Command

1. Create in `cli/src/commands/`
2. Register in `cli/src/cli.ts`
3. Add tests in `cli/tests/integration/`
4. Run `npm run test`

### Modifying a Layer

1. **ASK FIRST**, unless the maintainer already accepted the change - Layer changes affect spec
2. Update `spec/layers/{NN}-{layer}.layer.json`
3. Update node schemas in `spec/schemas/nodes/{layer}/*.node.schema.json` if adding/changing types
4. Update relationship schemas in `spec/schemas/relationships/{layer}/` if needed
5. Run `npm run build:spec` at repo root to recompile `spec/dist/`
6. Run `cd cli && npm run build` to sync to `cli/src/schemas/bundled/`
7. Commit both `spec/dist/` and the edited spec source files
8. Update validators and tests as needed

### Testing

**What CI runs** (`.github/workflows/cli-tests.yml`, on every pull request against `main` and every push to it): the whole unit suite, one job per block (`Unit Tests (<block>)`) and four for the slow `mcp` block (`Unit Tests (mcp 1/4)` to `(mcp 4/4)`, cut by how long each file took before), with `Unit Tests` green only when all of them are, and the smoke suite. Beyond the smoke suite's files, the integration tests don't run there, nor do the compatibility and performance tests: run them locally. The release gate (`release.yml`) runs `npm test`.

**Test Commands:**

```bash
npm run test                       # Unit + integration regression suite (run before pushing)
npm run test:unit                  # Unit tests only
npm run test:unit -- mcp           # One block of them (CI runs mcp in four shards)
npm run test:integration           # Integration tests only
npm run test:smoke                 # Smoke suite (CI's Build & Smoke Tests job)
npm run test:fs-compatibility      # CLI golden-data compatibility tests (all priorities)
npm run test:fs-compatibility:high # High-priority compatibility tests only (faster)
npm run test:perf                  # Performance benchmarks
```

- `npm test` is authoritative for daily development — run before pushing
- The blocks of `test:unit` and `test`, and CI's jobs, are defined once, in `cli/scripts/test-blocks.mjs`. A test file under `cli/tests` that no block runs (a new folder, say) or that two run stops all three and is named: add it to one block there (`tests/performance/` and `tests/fixtures/` are left out on purpose)
- A block with `shards` there (`mcp`) runs in CI as that many jobs: bun's `--shard` cuts its files, balanced by the times in `cli/.test-timings/`, which the workflow keeps in the Actions cache from the last run whose unit jobs all passed. Nothing to maintain: a new file is counted at the median until it has a time. `npm run test:unit -- mcp 1/4` runs one shard, but without CI's times the files in it differ from CI's; a CI job's log names the ones it ran
- `test`, `test:unit`, `test:all` and `test:coverage*` run several `bun test` blocks through `cli/scripts/run-test-blocks.sh`: every block runs even after one fails, and the script exits 1 if any block failed (so a failure in the first, `--concurrent` block fails `npm test`, the release gate). Scroll up for an earlier block's counts; the last lines list the failed blocks
- `npm run test:smoke` is a quick local check of the built CLI
- Smoke test manifest: `cli/tests/ci-smoke.manifest.ts`

### Orchestrator Repair Cycle Test Commands

When running automated repair cycles, use these exact commands. Do not substitute alternatives.

| Test type           | Working directory | Command                                 |
| ------------------- | ----------------- | --------------------------------------- |
| `pre-commit`        | `cli/`            | `npx lint-staged` (or pre-commit hooks) |
| `unit`              | `cli/`            | `npm run test:unit`                     |
| `integration`       | `cli/`            | `npm run test:integration`              |
| `cli-compatibility` | project root      | `npm run test:fs-compatibility`         |
| `ci`                | `cli/`            | `npm run test:smoke`                    |

**Do not run `npm run test` (the full regression suite) or `npm run test:all` during repair cycles.** Those commands overlap with the separate `unit` and `integration` test types and waste time re-running tests that have already passed.

The `cli-compatibility` cycle runs `cli-validation/test-suite/` — a golden-data test suite that executes real CLI commands against known test projects and validates the filesystem output. This is the true regression check: did we break existing CLI behavior?

## Documentation References

- Main README: `/README.md`
- Specification: `/spec/` (especially `spec/layers/` and `spec/CHANGELOG.md`)
- CLI README: `/cli/README.md`
- Release preparation: Use `/dr-release-prep` command
