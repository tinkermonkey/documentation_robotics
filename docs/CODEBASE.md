# Documentation Robotics codebase guide

The detailed reference behind `CLAUDE.md`: cross-model references, the architecture of the CLI, export formats, key files, the relationship audit, changesets, test fixtures and spec validation. `CLAUDE.md` holds the rules an agent needs before any change and points here; read the section for the area you're changing first.

## Cross-Model References

**Overview**: Documentation Robotics supports **federated architecture models**. Your primary model defines the canonical 13-layer architecture. External models (microservices, subdomain architectures, etc.) can be declared in your model's manifest and referenced via **qualified paths**.

**Model Declarations**:

- External models are declared in `documentation-robotics/model/manifest.yaml` under a `models:` section
- Each model declaration is an object with optional `url` and `role` fields:
  - `url` (optional): Git repository URL for documentation (e.g., `https://github.com/org/auth-service.git`)
  - `role` (optional): Informational role descriptor (e.g., `shared` for shared infrastructure)

**Model Declaration Format**:

```yaml
models:
  auth-service:
    url: "https://github.com/org/auth-service.git"
  payment-service:
    url: "https://github.com/org/payment-service.git"
  shared-infra:
    url: "https://github.com/org/shared-infra.git"
    role: "shared"
```

**Minimal Declarations**:

If you want to declare a model without metadata, use an empty object:

```yaml
models:
  auth-service: {}
  payment-service: {}
```

- Declaring a model signals intent to reference elements from it; references will be validated during conformance checks

**Qualified Path Syntax**:

- **Format**: `@{model-name}/{layer}.{type}.{name}`
- **Example**: `@auth-service/api.operation.authenticate`
- **Components**:
  - `@` — Qualifier prefix (indicates cross-model reference)
  - `{model-name}` — The external model name (matches declared model in manifest)
  - `/` — Separator
  - `{layer}.{type}.{name}` — Standard unqualified element path in the external model
- **Unqualified references** remain unchanged: `motivation.goal.increase-revenue`

**Critical Rule: Elements Never Use Qualified Paths for Their Own Identity**:

- **Only references use qualified paths** — The `path` and `id` fields of elements are always unqualified
- ✅ **Correct**: An auth-service element uses `api.operation.authenticate` as its local `path`
- ✅ **Correct**: Your model references it as `@auth-service/api.operation.authenticate`
- ❌ **Incorrect**: An element's `path` is never `@auth-service/api.operation.authenticate`
- This ensures each model owns and manages its own element identities without external dependencies

**Validation Modes**:

- **Local validation (default)**: Validates references within your model only. External model declarations are checked, but references to external models are only validated if the external model can be resolved on disk
- **Composed validation** (optional): Full validation including resolution of all declared external models via configured paths
  - Use `--model-path {modelName}=/path/to/model` to specify external model locations
  - Enables validation that external references point to existing elements
  - Useful for multi-team federated architecture work

**Validation Examples**:

```typescript
// Local validation (default) - validates your model's structure
await validator.validateModel(model);

// Composed validation - requires external model paths
const composedValidator = new ComposedReferenceValidator({
  "auth-service": "/path/to/auth-service",
  "payment-service": "/path/to/payment-service"
});
await composedValidator.validateModel(model);
```

**Relationship Handling**:

- **References field**: Can contain qualified paths (e.g., `@auth-service/api.operation.authenticate`)
- **Relationships**: Intra-layer relationships within a model use unqualified paths only
- Cross-model element references always use the reference field, never relationships
- Example:

  ```yaml
  # Element in your model
  - path: api.operation.create-user
    references:
      - target: @auth-service/api.operation.authenticate
        relationship: 'consumes'
  ```

## Architecture Overview

### Core Domain (`core/`)

- **Model** - Complete architecture model across all layers
- **Layer** - Container for elements within a layer
- **Element** - Individual architecture items
- **Reference Registry** - Tracks cross-layer references
- **Relationship Registry** - Tracks intra-layer relationships

### Validation Pipeline (`validators/`)

1. **Schema Validation** - JSON schema compliance
2. **Naming Validation** - Naming convention enforcement
3. **Reference Validation** - Cross-layer reference integrity
4. **Semantic Validation** - Business rule validation

### Export System (`export/`)

- **ArchiMate** - Layers 1, 2, 5, 6
- **OpenAPI** - Layer 7 (API)
- **JSON Schema** - Layer 8 (Data Model)
- **PlantUML** - Visual diagrams
- **Markdown** - Documentation

### Data Storage

- **Filesystem-based** (no database)
- **Base model** in `documentation-robotics/model/` directory
  - Manifest: `documentation-robotics/model/manifest.yaml` (project, spec version and external model declarations only: nothing a landing changes, so branches that each land a changeset merge cleanly)
  - Landings: `documentation-robotics/model/landings/`, one small file per landed changeset (its name, time, and the `reconciled` stamp when it made one: `code_commit` is the commit extraction read when the base branch has it, else the commit the branch left the base at, because a squash merge drops the branch's own commits from main (#2079); `read_commit` keeps the commit read when it differs, and `project_status` counts from it; the CI drift check counts from `read_commit` when the clone has it, else `code_commit` (the branch's own commits, once squashed away), by the one rule in `cli/src/core/drift-rule.ts`, which the script imports (`cli/tests/unit/core/drift-rule.test.ts` runs both on one repository); "large" is more than 25 commits for both, and `project_status` with `task: "plan"` is never gated on it (#2352, #2025)); counts are worked out when read
  - Layers: `documentation-robotics/model/{layer-number}_{layer-name}/`, one file per element type, its entries keyed by element path (else id) and kept in key order (`cli/src/core/layer-file-text.ts`, #2286). A write changes only the entries it touches: a new entry goes in its place by key, so two branches that add different elements to a layer merge cleanly. A file not yet in key order (written by a dr before 0.22.0) is edited in place, never reordered by a landing (#2118); `dr upgrade --relayout` (`project_upgrade` with `relayout: true`) sorts it, as a commit of its own.
  - Relationships: `documentation-robotics/model/relationships.yaml`, rows sorted by source, predicate and target with no timestamp (#1748), so it merges the same way
  - Merge driver: `dr merge-model %O %A %B %P` (`cli/src/commands/merge-model.ts`, merge in `cli/src/core/model-file-merge.ts`, #1937) merges a layer file by element key and `relationships.yaml` by row, field by field through `mergeFields`, and writes the result sorted. A field both sides changed differently, or an edit beside a removal, leaves conflict markers on that one entry and exits 1: the driver never picks a side. Metadata stamps (`updated_at`, `version`) both sides moved take the later. A file it can't parse, or one that is neither `relationships.yaml` nor in an `NN_layer/` folder (the manifest, landing records), goes to `git merge-file`, the one place that fallback lives. Registration (#2287): `documentation-robotics/.gitattributes` sets `model/**/*.yaml merge=dr-model` (it travels with the model), and each clone's `.git/config` gets `merge.dr-model.driver` (git config is never committed; worktrees share their repository's config, so one registration covers them). `ensureModelMergeDriver` (`cli/src/core/git-attributes.ts`) writes both, idempotently, from `project_init`, `project_upgrade` / `dr upgrade` and the first changeset write in a clone, so a fresh clone or worktree is registered by the first dr write there; it never runs from the read-only `project_status`. The upgrade scan flags a clone that has the attribute and no driver (`outsideModel.mergeDriver`, `flagged: true`). The registered driver is a small shell line: `dr merge-model` when `dr` is on the PATH where git runs the merge, else `git merge-file`, so a machine without dr merges by line as before. GitHub's merge button and other hosts run no custom driver, so a PR merged there relies on the sorted layout alone (#2286).
  - A merge without the driver (#2240): a clone with no driver registered, or no dr with `merge-model` on the PATH git runs in, merges model files by line, and two PRs' landings in one layer file interleave between conflict markers. A file with markers doesn't parse, so the model loads without its elements. `modelMergeConflicts` (`cli/src/core/model-merge-conflicts.ts`) finds model files holding markers, the git operation in progress and the driver state; `project_status` reports them in `model.mergeConflicts` and makes `finishModelMergeSteps` its next step (register the driver with `project_upgrade` `apply: true`, put dr on the PATH, `git checkout -m -- <files>` to re-merge them with the driver, decide what is still marked, finish the merge, then `changeset_commit_preview` each landed plan), and every landing refuses with the same text (`mergeConflictRefusal`): `StagingAreaManager.commit` for the viewer's Apply, and `changeset_commit`, `changeset_commit_preview` and `dr changeset commit` before they read the model, since a manifest with markers doesn't load. `dr changeset commit` and the viewer's Apply don't check; a landing there still can't overwrite a file that didn't parse. A layer file that doesn't parse for another reason is named in `model.unparsedFiles` (`Model.unparsedLayerFiles`) and in a note on whatever the next step is. The steps are the way through for an agent whose PR's landing conflicts with main: merge main into the branch locally (GitHub's merge button runs no custom driver), keep the landing commit, and reland only when the preview says `landed-not-in-base`. `changeset_commit` with `reland: true` sets the plan back to staged and lands it again; once that landing has succeeded, `landOne` removes the plan's earlier landing records (`removeLandingsOf` in `cli/src/core/landings.ts`: its other `committed` files and the `discarded` markers older relands wrote after them; a record carrying a `reconciled` stamp stays unless the new landing stamped too), so the model records one landing of it and a refused reland removes nothing. The result lists the removed records git tracks in `replacedLandings`, and their removal is in `filesToCommit`.
- **Changesets** in `documentation-robotics/changesets/` directory
  - Each changeset: `{changeset-id}/metadata.yaml`, `changes.yaml` (one line per staged change, a `- {…}` flow mapping, each followed by a `#` line; an empty plan is an empty file) and, once something was unstaged, `unstaged.yaml` (the tombstones). `metadata.yaml` holds no `stats`; `lastSequence` and `modified` are written only when the changes and tombstones don't show them, and are otherwise computed on load. Changesets written before (stats, `lastSequence` and the tombstones in `metadata.yaml`, `[]` for an empty plan) are read as they are and move to this layout on their next write.
  - A folder appears and goes in one step (#2791): a new changeset is written as a hidden `.new-…` folder beside the others and renamed into place, and a deleted one is renamed to `.removed-…` (under the changeset's lock) before it is removed, so a reader never finds one half there. A folder that holds staged work and is missing `metadata.yaml` or `changes.yaml` is damaged, and is refused by name. A folder with neither, holding at most files `dr` derives (`base-index.json`, `extraction.json`, `last-verify.yaml`), is left behind (by a checkout of an earlier commit, #2773): it is no changeset there, and nothing deletes it (one way to make a damaged one is still open: a staged annotation written as its changeset is discarded, #2796). Code that lists the folder asks `isChangesetFolder` (`cli/src/core/staged-changeset-storage.ts`), which leaves out the hidden ones and the write locks (`{changeset-id}.lock`). A hidden folder left by a killed process can be deleted
  - Merging one plan's two branches (#2851): `dr merge-changeset %O %A %B %P %X %Y` (`cli/src/commands/merge-changeset.ts`, `cli/src/core/changeset-file-merge.ts`, with the rows read by `changeset-rows.ts`) reads each version of `changes.yaml` as what it does to each element and link, by stored id (`readPlan`, `cli/src/core/plan-merge.ts`), merges the two readings three ways against the base (`mergePlans`), takes the rows of the branch that did each thing, and reads the result again: rows that don't come to the merged reading are a clash, never a result. Exit 0 is settled and 3 is stopped, with both sides in the file between markers; the registered driver string (`CHANGESET_MERGE_DRIVER`, `cli/src/core/git-attributes.ts`) makes any other code a conflict that holds both files whole, and falls back to git's union merge only where there is no dr or one without the command. `ensureChangesetMergeDriver` writes `merge.dr-changeset` to the clone's config first and then its lines to `info/attributes`, which outrank the committed `merge=union`: a committed driver name would make every merge a conflict in a clone without the registration. `merge.dr-changeset.recursive` is `union`, so a merge with several bases doesn't stop on a virtual one. `git config dr.changesetMerge false` keeps dr from adding it. For merges by line, the validation before a landing asks `lineMergeFaults` (`cli/src/core/line-merged-plans.ts`): it finds the merge commits where both parents changed the plan's file, merges them again, and compares what the plan comes to over the base.
  - `documentation-robotics/changesets/.gitattributes` (written by `project_init`, `project_upgrade` and the first changeset write) sets `merge=union` on `*/changes.yaml` and `*/unstaged.yaml`, so two branches that stage into the same changeset merge in git without a conflict where the clone has no merge driver for them (the item before). A sequence number both branches took is renumbered on load: the later entry in file order takes the next unused number. A review decision made at a revision (`review.yaml`) is the one thing that can shift. Union can bring back an entry one branch unstaged; the load drops a change whose tombstone in `unstaged.yaml` says it was unstaged, and keeps one of two identical tombstones (#1929). A part of a plan that lands on its own (`changeset_commit` with `ids`, `milestone` or `withSourceReference`) is named `<plan>-landed-<hash of its changes and a nonce>` (two branches landing the same part get two names, #2302) and recorded in a file of its own, `landed/<part id>.yaml` in the plan's folder, with the sequence and content hash of each change it took; the plan's `metadata.yaml` and base are left as they are, so parts landed on parallel branches merge without a conflict, and the load drops a landed change that union brings back (#2167). A record that can't be read (conflict markers, invalid YAML) fails the plan's load, so it shows as unreadable in `changeset_list` and `project_status` and the plan can't land until it is fixed (#2302). Plans whose parts landed earlier keep their `landed:` list in `metadata.yaml` and their `-landed-N` names. Entries are one line so a merge never keeps part of one.
  - A model file is replaced, never written in place (#2869, as changeset files since #2132): `writeFile`/`atomicWrite` and `atomicCopy` in `cli/src/utils/file-io.ts` write a temporary file beside the target and rename it over, so a reader in another process sees the old file or the new one. A new writer of a model file, or of another file dr keeps and reads back, uses them, not `node:fs`; a file the user names (`--output`) is written in place with `writeOutput`. The temporary name (`<file>.<pid>.<n>.tmp`) is ignored by the server's file watcher and the upgrade rehearsal, and `documentation-robotics/.gitignore` (kept by `ensureChangesetMergeRule`) keeps one a crash left out of git. Several files changing together are not atomic.
- **Spec-version model migrations** (e.g. layer renumbering) are handled by `dr upgrade`, driven by `cli/src/core/migration-registry.ts` — see `MigrationRegistry` for the version-to-version migration path and `cli/src/commands/upgrade.ts` for the CLI flow

## Cross-Layer References

- Direction follows the predicate, not the layer numbers; use the predicate whose semantics match (an API operation `realizes` an application function, as the catalog declares; an object schema `maps-to` a data-store collection)
- Always validate references exist before creating
- Use the reference registry, don't manually check

## Export Format Compatibility

**Standard-Specific Exporters:**

- **ArchiMate** (layers 1, 2, 5, 6): Exports Motivation, Business, Application, and Technology layers in standard ArchiMate 3.2 XML format
- **OpenAPI** (layer 7): Exports API layer in OpenAPI 3.0 specification format
- **JSON Schema** (layer 8): Exports Data Model layer in JSON Schema Draft 7 format
- **Product Layer** (layer 3): Does NOT participate in ArchiMate, OpenAPI, or JSON Schema export since none of these standards cover product-management concepts (personas, capabilities, features, milestones, workflows)

**Generic Exporters:**

- **Markdown** (all 13 layers): Exports comprehensive markdown documentation including Product layer
- **PlantUML** (all 13 layers): Generates PlantUML diagrams for all layers including Product
- **Mermaid** (all 13 layers): Generates Mermaid diagrams with all layer visualizations
- **GraphML** (all 13 layers): Exports graph format compatible with visualization tools

**Layer Color Scheme:**
Product layer uses color `E6FFD9` (light green) for consistent visualization across all generic exporters.

**Export Validation:**
All exporters validate layer support before exporting. Attempting to export unsupported layers to standard-specific formats will raise an error.

## Key Files

- `cli/src/cli.ts` - CLI entry point, command routing
- `cli/src/core/model.ts` - Central model management
- `cli/src/core/reference-registry.ts` - Reference tracking
- `cli/src/core/relationship-registry.ts` - Relationship tracking
- `cli/src/validators/semantic-validator.ts` - Business rule validation
- `cli/src/core/virtual-projection.ts` - Virtual projection engine
- `cli/src/core/staged-changeset-storage.ts` - Changeset persistence
- `cli/src/core/staging-area.ts` - Changeset staging and drift detection (`StagingAreaManager.detectDrift`)
- `cli/src/analyzers/difference-at-base.ts` - With `since`, whether each drift entry's difference was there at the merge base (#2315): `absent`, `present` or `unknown`, from the base's version of the files and the base's model (no index of the base). `verify-scope.ts` then puts the drift lists in that order (absent, unknown, present) and lists absent entries in the compact form, in a changed file or not. `absent` and `present` each need something the two readings show, and every doubt is `unknown`: extend the reading of a kind of code there, never a default
- `cli/src/analyzers/verify-scope.ts` - How `codebase_verify` reads one PR's drift (#2508, #2531): `since` marks the entries, links and test-file rows whose file the range changed (`in_range`, listed first and the rest counted per list under `range`; the drift lists go by `difference_at_base` first, see `difference-at-base.ts`), `files` narrows every list and counts what it left out under `filter`; statuses, coverage and summary stay over everything, and nothing is decided. The stale-base sentence for every tool that takes `since` is `sinceWarning` in `cli/src/analyzers/code-changes.ts` (#2268); `project_status` reads a base ref without its diff and takes the same sentence through `baseRefWarning` (`codeDrift.branch.sinceWarning`, `changesets.landedOnBranch.sinceWarning`, #2546)
- `cli/src/core/code-matcher.ts` - The one element-to-code matcher `codebase_extract`, `changeset_verify` and `codebase_verify` pair elements with code through: every source location, the base element's, git renames, route keys and router prefixes; evidence only (#2351)
- `cli/src/core/code-evidence-compact.ts` - The forms of `changeset_verify`'s code evidence (`against: {code: true}`): compact (counts, looked-up items as lines, what couldn't be looked up grouped by reason with the files to read once per group), `sections` (a page each, whole with `detail: "full"`), and the whole report (its lists in pages past one tool result); `ids`, `layers` and `milestone` narrow every form (#2458, #2163)
- `spec/schemas/base/spec-node.schema.json` - Base schema for all node types
- `spec/scripts/build-spec.ts` - Compiles the spec sources into `spec/dist/` (`npm run build:spec`)
- `scripts/generate-layer-reports.ts` - Generates the layer reports in `spec/browser/` (`npm run generate:layer-reports`)

## Spec Mappings

A spec mapping reads a DR model in another vocabulary (C4 first). Format, files and the conformance check: `spec/mappings/README.md`. Key files: `spec/schemas/base/spec-mapping.schema.json`, `spec/mappings/c4/c4.mapping.json`, `spec/scripts/lib/mapping-conformance.ts` (run by `npm run build:spec`), compiled to `spec/dist/mappings/` and bundled to `cli/src/schemas/bundled/mappings/`.

The engine is `cli/src/mapping/`: `applyMapping(mapping, graph)` (`engine.ts`), the graph builders (`sources.ts`: `graphFromDrModel`, `graphFromDrPayload`, `graphFromBundle`), `toDrOperations` (`targets.ts`) and `loadMapping` (`load.ts`). It is a pure function, the same to the byte for the same graph in any order, and lists what no rule placed. The viewer API lists the mappings at `GET /api/projects/{project}/checkouts/{checkout}/mappings` (`id`, `title`, `target`), and serves a model read through a mapping at `GET /api/projects/{project}/checkouts/{checkout}/mappings/{id}` (the checkout's model, active changeset projected), and a model the caller sends (`nodes` and `links` as `GET .../model` has them, a node's dotted id optionally as `path`) at `POST` of the same route, for a changeset laid over a model or a plan beside what was built; nothing is stored. Tests: `cli/tests/unit/mapping/` (the viewer's C4 reference cases, ported, and a taxonomy-to-DR case) and `cli/tests/performance/mapping-engine.test.ts`. Context Studio exchange and the coverage audit: `cli/src/mapping/context-studio.ts` (file to and from a bundle's `mappings` section, names resolved through the DR taxonomy bundle), `cli/src/mapping/audit.ts`, and the scripts in `cli/scripts/spec-mapping/`.

## Schema and Validation

Key files: `cli/src/commands/schema.ts`, `cli/src/commands/conformance.ts`

For command reference, see `integrations/claude_code/`.

## Relationship Audit

Audit intra-layer relationships across all 13 layers for coverage, semantic duplicates, gaps, and balance.

**Key Features:**

- Deterministic coverage measurement (isolation %, density, predicate utilization)
- Semantic duplicate detection using predicate categories
- Gap analysis with layer-specific templates (ArchiMate, OpenAPI, NIST SP 800-53, etc.)
- Balance assessment with node type classification (structural, behavioral, enumeration, reference)
- Optional AI-assisted evaluation for low-coverage elements
- Before/after differential analysis

**Usage:**

```bash
# Run full audit (text output to console)
npm run audit:relationships

# Audit specific layer only
npm run audit:relationships -- --layer api

# JSON output for CI/CD integration
npm run audit:relationships -- --format json --output audit.json

# Quality gate mode (exit 1 if quality issues found)
npm run audit:relationships -- --threshold

# Markdown report generation
npm run audit:relationships -- --format markdown --output report.md

# Verbose output with detailed analysis
npm run audit:relationships -- --verbose

# Combine flags
npm run audit:relationships -- --layer security --format json --output security-audit.json --threshold
```

**Output:**

The audit command outputs directly to console (text format) or to the specified file (JSON/Markdown formats). Output includes:

- Coverage metrics (isolation %, density, predicate utilization)
- Duplicate relationship candidates
- Gap analysis (missing relationships)
- Balance assessment (relationship density per node type)
- Connectivity analysis (graph structure, components, chains)

**Output Formats:**

- **text** - Human-readable colored output (default)
- **json** - Machine-parseable for automation
- **markdown** - Documentation-ready reports

**Quality Thresholds:**

- Isolation: ≤ 20% isolated node types
- Density: ≥ 1.5 relationships per node type
- High-Priority Gaps: ≤ 10 gaps
- Duplicates: ≤ 5 duplicate candidates

**Exit Codes:**

- `0` - Success (no issues or below thresholds)
- `1` - Quality issues detected (with `--threshold` flag)
- `2` - Script execution error

**Files:**

- Entry points: `scripts/relationship-audit.ts` (`npm run audit:relationships` at the root) and `cli/src/commands/audit.ts` (`dr audit`)
- Analysis: `cli/src/audit/relationships/analysis/` and `cli/src/audit/nodes/analysis/`
- Reports: `cli/src/audit/reports/`
- Pipeline: `cli/src/audit/pipeline/`
- AI: `cli/src/audit/ai/`

## Changeset Implementation

Key files: `cli/src/commands/changeset.ts`, `cli/src/core/staged-changeset-storage.ts`, `cli/src/core/staging-area.ts`

**What a landing was checked against (#2432, #2625).** `cli/src/core/verify-note.ts` writes the plan's `last-verify.yaml` from `changeset_verify` and reads it for the landing's warnings; `StagingAreaManager.untiedRecords` ties an as-built record that names no plan when the branch adds exactly one plan (`cli/src/core/branch-changes.ts`). A landing warns and never refuses.

**A landed plan is a fixed record (#2327).** Review fixes made after a plan lands go into a new, small plan (`changeset_create`, stage the fixes, verify it) landed as the PR's last commit; the landed plan is never reopened and `reland` never amends it. Every refusal on a landed plan says so with `LANDED_PLAN_NEXT_STEP` (`cli/src/core/changeset-write-refusal.ts`): `changeset_activate`, `changeset_update` (name, intent, `dependsOn` and re-baselining), `changeset_unstage`, staging from `model_add` / `relationship_add` and the rest (`changesetNotStagedError`, `landedActiveChangesetError`), and `dr changeset commit`. `changeset_commit` answers `already-landed` with the step in `next`; with `reland: true` and the landing present it adds `relandRefused`, since a reland is only for a landing missing from the base (`landed-not-in-base`, whose `next` separates the two cases).

See `docs/CHANGE_MODELING.md` for how changesets are planned, verified and landed. For the tools, see the dr MCP server's changeset tools (`changeset_create` … `changeset_commit`) and `dr changeset --help`.

## Store Candidates (files that are not code)

Static analysis does not see every framework's routes, and no framework is special-cased: a run also lists `routeCandidates`, changed lines that register a route with no served Route card for it: `<object>.<http verb>("/path", ...)`, a call whose first argument is a method pattern (`mux.HandleFunc("POST /v1/users", h)`, Go 1.22 `ServeMux`), or `Handle`/`HandleFunc("/path", ...)`. Each comes with the receiver and what to check (how it is mounted, what handler it registers); `byFile` groups them by file, so a file that registers routes the graph has no served Route for stands out (#2062). With `since`, only a registration on a line the range changed is listed; the ones the changed files hold elsewhere are counted in `outsideChangedLines`, and `changedLinesUnread` says git could not give the changed lines, so each changed file is listed whole (#2521). Only a served Route card (one reached by `HANDLES`, or with a file of its own that is not reached by `HTTP_CALLS` alone) hides a candidate, or the graph already reaching that route from the same file: a client's call to the same path does not. The agent reads the code and decides what is an API operation (`cli/src/analyzers/cards/route-candidates.ts`, #1722); nothing is staged, and none is counted as missing or as drift.

A consumed API is not a route: code that calls an API it does not own gives no card. A run lists `apiClientCandidates` for it, from three kinds of evidence read from the files: an API description the codebase holds (an OpenAPI, Swagger or AsyncAPI document, with its title, servers and operations), a generated client (a file whose head names its generator, linked to the description a generator's config or a package script names, or the only one there is), and a URL the code calls (a literal base URL or `fetch` target, or a base URL read from the environment). Each candidate says what it is based on, suggests an external application component (`type: "external"`) with the operations the description lists, and carries `check` lines; where the target is a variable, or no description can be chosen, it carries an `ask`, since the system behind it can't be named from the code (`cli/src/analyzers/cards/api-client-candidates.ts`, #1945, #1944). Evidence and a suggestion only: nothing is staged, and none is counted as missing or as drift.

`codebase_verify` reads the model against the same candidates and returns `consumedApis` (`cli/src/analyzers/consumed-api-check.ts`, #1946): a client the code has and the model lacks (`unmodelled-client`), an element sourced to a client that reaches no `api.operation` and no external application component (`unlinked-client`), and an operation sourced to an API description the code holds that no element is related to (`unreached-operation`). The answer carries the counts (`total`, `groups`, `elements`, `byKind`) and the call that lists the findings; `sections: ["consumedApis"]` lists them grouped per element, named by dotted id, and the code is read only when `layers` includes `api` (#2056, #2422). `files` narrows the findings and their counts, and `since` orders them, as for every other list (#2817). Each is a lead for the agent, never drift; the `dr_extract` skill tells the agent to check every candidate against the code and to answer an `ask` rather than guess the system behind a variable.

Key files: `cli/src/analyzers/cards/store-candidates.ts`, `cli/src/analyzers/codebase-files.ts`, `codebase_extract` (`contentChanges`, `storeCandidates`).

Extraction reads cards from declarations, so it reads nothing from fixtures, sample projects or data files. A run therefore also lists, for the agent to check and never as drift: with `since`, the non-source files the range changed (`contentChanges`, by folder, with the code and tests that name each folder; its `total` counts the folders and its `files` the files in them), and the folders of checked-in files that source code names by path (`storeCandidates`: what the folder holds, the code that reads, writes or only names it, what the reader could not see under `check`, and a suggested FILE_STORE `database` with a `collection` per kind of file). `storeCandidates` also lists directories the code writes (kind `written-directory`): the directory as the code spells it, the writers and readers, the digest lines near a writer (`keyDerivation`, how an entry is named) and eviction lines, with a suggested access pattern whose `keyCondition` the agent states. Both follow the founding rule: evidence and a suggestion, nothing staged, the agent decides. Both are pageable with `list:`.

With `since`, `storeCandidates`, its `unplacedWrites` and `unmodelledCalls` hold only what the range touched ([#2726](https://github.com/tinkermonkey/documentation_robotics/issues/2726)): a folder with a file changed or deleted, or a line that names, writes, reads or keys it (`changedInRange`); a call a changed symbol makes or takes. `outsideRange` counts the rest and names the `list:` call that reads them; the list holds them all, the range's first. Lines only removed from a file that writes, reads or keys a written directory, or a changed line that defines the variable its path starts from, touch it too. Without git's changed lines, every line of a changed file counts, and the calls are narrowed only when the analyzer names the changed symbols. The store scans apply no project rules: a folder a kept `as: "none"` rule covers is still listed when the range touches it.

A `view` or `list` with no `changeset` whose run's record sits in a changeset that is not active names that changeset ([#2904](https://github.com/tinkermonkey/documentation_robotics/issues/2904)). A record kept after its plan landed is read by `view` and `list`; nothing is decided into it.

## Range File Account

Key files: `cli/src/analyzers/range-coverage.ts` (`accountForRangeFiles`, `rangeCoverage`), `codebase_extract` (`scope`, `list: "rangeFiles"`).

A `since` run accounts for every file of its range once ([#2632](https://github.com/tinkermonkey/documentation_robotics/issues/2632)), DR's own folders left out. Each file has one status: `carded` (an open card), `read` (its symbols were read and none is an open card), `noCardKinds` (the graph has nodes in it, none of a kind a card is made from, such as YAML tasks), `staleIndex` (it changed after the index was taken, by a commit or an uncommitted edit; the message and the first step in `next` give the `codebase_index` call, [#2672](https://github.com/tinkermonkey/documentation_robotics/issues/2672)), `noGraphNodes`, `notCode`, `vendored`, `outsidePass` (code a narrower pass left out that no run of the range at this commit read) or `deleted`. `scope.files` counts them and adds up to `changedFiles` plus `deletedFiles`; `scope.read` and `scope.notRead` name the files; the record keeps the whole account as the `rangeFiles` list. A narrower or incremental pass writes its own entries and keeps the earlier run's for the files it didn't read. The answer's message is worked out from the account: a run that read no symbol says nothing was compared, never that the model already says what the code says.

## Golden Copy Test Initialization

Tests use a shared golden copy pattern for fast, isolated test directories:

```typescript
import { createTestWorkdir } from "../helpers/golden-copy.js";

const workdir = await createTestWorkdir(); // Cloned from golden copy
// ... use workdir.path, call workdir.cleanup in afterEach
```

- **Baseline source**: `cli-validation/test-project/baseline/` — edit this to add test data
- **Golden copy helper**: `cli/tests/helpers/golden-copy.ts`
- **Auto-initialized**: Via `cli/tests/setup.ts` (preloaded by Bun)

## Git settings and test leftovers

- **What DR reads with git ignores the developer's display settings** (#2777): a git call whose output is read passes `GIT_READ_CONFIG` (`cli/src/core/git-read-config.ts`). `cli/tests/unit/core/git-read-config.test.ts` fails on a call that doesn't.
- **Git asked about many things goes in one call** (`cli/src/core/git-batch.ts`): the branches a listing of plans asks about, and the files `since` compares with the base (`readAtBase`, which only saves time, so a caller may skip it, #2748).
- **Tests run git without global or system config** (#2778): `cli/.env.test`, which Bun loads from `cli/` before the tests start. Setting the variables inside a test run does not reach every child process.
- **A test's code index goes with its folder** (#2513): `createTempWorkdir`'s `cleanup()` (`cli/tests/helpers/cli-runner.ts`) deletes it. A test that indexes a folder it made another way has to delete that index itself.

## Specification Validation Strategy

**Validation Layers** (Pre-commit + CI):

1. **Pre-commit Hooks** (Local Developer Workflow)
   - **Markdown Linting**: Pre-commit lints all layer documentation and schema-related markdown files
   - **TypeScript Type Checking**: Pre-commit validates CLI TypeScript code for type safety
   - **File Integrity**: Pre-commit checks for trailing whitespace, CRLF line endings, and other basic file hygiene
   - **Purpose**: Catch structural issues early before committing broken specs
   - **Note**: JSON Schema syntax validation is performed in CI (see below) rather than pre-commit for reliability

2. **CI Pipeline Validation** (`.github/workflows/cli-tests.yml` - `spec-validation` job)
   - **Schema Syntax Validation**: All 354 node schemas + 252 relationship schemas validated for valid JSON
   - **Markdown Validation**: Layer specifications markdown linting
   - **Cross-validation**: CLI schema bundling checked against spec schema source
   - **Purpose**: Ensure specs remain valid throughout development, prevent broken commits from reaching main

**Key Points**:

- **Pre-commit prevents broken local commits** — catches file format/syntax errors
- **CI validates spec correctness** — runs comprehensive schema validation on all PRs/merges
- **Removed hooks**: `validate-markdown-specs`, `validate-relationship-catalog`, and `check-jsonschema` were pre-commit hooks that had reliability issues; their validation is now performed by the CI pipeline's `spec-validation` job for more comprehensive and maintainable validation
- **Why moved to CI**:
  - Custom validation logic is fragile when maintained in pre-commit hooks
  - Schema validation needs to check 606 files; better suited for CI where it runs on all PRs
  - Single source of truth (CI) is easier to debug and maintain
  - Developers get better feedback with CI logs than pre-commit errors
- **If you modify specs**: Changes are validated automatically when you push to PR; no need for manual validation
- **If validation fails**: Check the CI logs in the `spec-validation` job for detailed error messages

## Standards

- **ArchiMate 3.2** - Layers 1, 2, 5, 6
- **OpenAPI 3.0** - Layer 7
- **JSON Schema Draft 7** - Layer 8
- **OpenTelemetry** - Layer 12

## Design Philosophy

1. **Separation of Concerns** - Clear boundaries between commands, core logic, validators
2. **Standards Compliance** - Leverage industry standards (ArchiMate, OpenAPI, JSON Schema)
3. **Testability** - Comprehensive test coverage
4. **User Experience** - Clear errors, helpful output
