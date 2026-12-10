# Spec tools

Tooling for people who maintain the DR spec. It moves the spec and its mappings to and from [Context Studio](https://github.com/tinkermonkey/context-studio), which is the source of truth for the spec; `spec/` here is an on-disk cache of it. It is not part of the `dr` CLI, which is for end users, and nothing in `cli/` imports it.

Context Studio holds nothing specific to DR. This package does the translation, in Context Studio's standard formats: the taxonomy bundle, the `context-studio-proposal` document and the claims file.

## What is here

| File                            | What it does                                                                                                                                                 |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/cs-decisions-to-spec.ts`   | Lands one or several decided proposals, in order, into `spec/schemas` and `spec/layers`.                                                                     |
| `src/cs-landed.ts`              | Tells Context Studio a proposal has landed, and lists the decided proposals not yet landed.                                                                  |
| `src/spec-to-bundle.ts`         | Exports the spec as a v3 bundle (`export`, `--post` to send it) and checks it against Context Studio's copy (`check`).                                       |
| `src/reflection-plan.ts`        | Turns a reflection plan into a `context-studio-proposal` document (`to-document`, `--post`) and reads the reviewed document back as decisions (`decisions`). |
| `src/claims-file.ts`            | Writes DR's enrichment claims as a `context-studio-claims` file (`export`) and its triage categories for a pipeline configuration (`categories`).            |
| `src/model-to-dataset.ts`       | Exports a DR model as a dataset bundle against the spec (`export`, `--post` to send it).                                                                     |
| `src/mapping-context-studio.ts` | Exchanges each spec mapping with Context Studio: `list`, `to-bundle`, `from-bundle` and `check`, one mapping at a time.                                      |
| `src/lib/`                      | Reading and writing the spec's files, and building and comparing bundles, shared by the above.                                                               |
| `data/cs-decisions/`            | One record per landed proposal, so a later landing can tell what an earlier one changed.                                                                     |
| `data/dr_spec.identifiers.json` | The identifiers Context Studio already holds where the computed ones differ, so a re-import recreates nothing.                                               |
| `tests/`                        | Unit tests. Run `bun test tests` here, or `npm run test:spec-tools` at the repo root.                                                                        |

The spec and each mapping have their own lifecycle: a proposal against one lands without touching the others.

## Proposing a spec change

A gap in the spec (a missing relationship type, attribute or enum value) is proposed in Context Studio, where a person decides it; it is never edited into `spec/` directly. Context Studio needs to hold the current spec first: if its `dr_spec` is behind (`spec-to-bundle.ts check` lists the differences), post it with `spec-to-bundle.ts export --post`.

From an agent with Context Studio's MCP server, use its `propose_changes` tool (it takes `dry_run`). Over HTTP:

1. Find the ids: `GET /api/taxonomies` (the `dr_spec` taxonomy), its classes and their attribute definitions (`GET /api/classes/{id}/attribute-definitions`), or the bundle Context Studio holds (`GET /api/v1/interchange/bundles/{taxonomy_id}`), which names everything by identifier.
2. Check it: `POST /api/proposals?dry_run=true` with `{taxonomy_id, title, rationale, source, operations, review_only: true}`. It validates and stores nothing. `review_only` keeps the taxonomy's approval policy off, so nothing auto-applies and a person decides every operation.
3. Post the same body without `dry_run`.

Each operation is `{seq, op, kind, target_id?, ref?, fields, rationale}`: `op` is `create`, `update`, `move` or `delete`; `kind` is `class`, `property` (a relationship type), `attribute`, `predicate` and so on. A create gives every field and a `ref` later operations can point at as `"$<ref>"`; an update gives only the changed fields (an enum's new `allowed_values`, say) and the `target_id`. Context Studio's `openapi.json` (`ChangeProposalCreateRequest`, `ProposedOperationRequest`) has the full shapes, and `GET /api/proposals?taxonomy_id=...` shows earlier proposals to copy from.

## Landing proposals

```bash
bun spec/tools/src/cs-decisions-to-spec.ts --changes proposal-a.json proposal-b.json [--bundle dr_spec.bundle.json] [--dry-run]
```

Each file is a decided `context-studio-proposal` document, exported from Context Studio (`src/proposal-document.ts` reads it: layers, node types, attributes, relationship types, predicates and layer descriptions; mappings are landed separately). Several files land in order as one unit: a refusal part-way undoes the ones before it. A new attribute needs no DR reference, its DR name comes from its identifier. The proposal's `base_revision` is checked against the spec as it is.

Start to finish:

1. **Export each decided proposal** as a document: `GET /api/proposals/{id}/document` on a running Context Studio, or its `local-server/scripts/export_proposal_document.py PROPOSAL_ID OUT.json`. A 404 on the route means the server runs older code than the document export; restart it on current main. The script stops, naming the command, when its database is behind the code. `--bundle` takes the bundle Context Studio holds (`GET /api/v1/interchange/bundles/{taxonomy_id}`). `cs-landed.ts unlanded` lists the decided proposals not landed yet.
2. **Land them** with the command above. It formats the JSON it writes with the repo's prettier, so run `npm ci` at the repo root first; without it the tool only warns and the files are left unformatted.
3. **Rebuild** `spec/dist` with `npm run build:spec`, then the CLI's bundled copy with `cd cli && bash scripts/sync-spec-schemas.sh`. A landing PR carries both, the layer skills' copies of any value it renamed, and the relationship rewrite table: run `bun scripts/generate-relationship-migration.ts` in `cli/` (a test fails when a landing leaves it stale).
4. **Record it** in `spec/CHANGELOG.md` under `[Unreleased]`. Leave `spec/VERSION` alone: the `release:` commit sets it.
5. **Mark it landed** once the commit holding `data/cs-decisions/applied-cs-<id>.json` is on main: `bun spec/tools/src/cs-landed.ts mark <proposal-id>`. `cs-decisions-to-spec.ts` lands layers, node types, attributes, relationship types, predicates and layer descriptions. Charter text and base-node fields it does not land: make them by hand, then mark the proposal with the commit as the evidence, `bun spec/tools/src/cs-landed.ts mark <proposal-id> --commit <sha>` (the spec version is read at that commit).

## Exporting the spec

```bash
bun spec/tools/src/spec-to-bundle.ts export --out dr_spec.bundle.json   # the spec as a v3 bundle
bun spec/tools/src/spec-to-bundle.ts export --post --dry-run            # what Context Studio would plan from it
bun spec/tools/src/spec-to-bundle.ts check                              # the round trip: exits 1 on any difference
```

The bundle holds the taxonomy with the design charter as its vision, a scheme per layer, the predicate catalog (each predicate's inverse and OWL characteristics from its semantics, the rest in its DR reference's metadata), a class per node type with its attributes, and a relationship type per relationship schema with its source and destination types, predicate and cardinality. Context Studio's loader named things in a way this export repeats, and `data/dr_spec.identifiers.json` keeps the eight identifiers that differ, from the bundle Context Studio handed over (context-studio#1901): re-importing an unchanged spec plans no creates and no deletes.

`check` is the round trip, and replaces Context Studio's `dr_spec_drift`: it exports the spec, reads the bundle Context Studio holds (`--cs URL`, or `--bundle FILE`) and lists each difference, as a spec change not yet landed in Context Studio or one landed there and not yet here.

A node type's `x-dr-standard`, `x-dr-evidence` and `x-dr-distinguish` are its class's `standard_reference`, `evidence_signals` and `distinguish_from` (`[{class, when}]`, the class named by its bundle identifier), and an attribute's JSON Schema beyond its type, description, enum and date format (items, minimum, format and the like) is its `schema`, kept by Context Studio as metadata. These are optional keys of bundle v3 (context-studio#2030); `check` compares them like the rest. The export lists under "Not carried in the bundle" anything the format cannot hold, such as a spec with uncommitted changes.

## Mappings

Each mapping under `spec/mappings/` has its own lifecycle. `mapping-context-studio.ts list` says whether Context Studio holds each one and whether they agree, `check --mapping all` checks them one at a time (one that fails stops only itself), and `to-bundle --mapping ID --post` posts one mapping on top of the spec Context Studio holds, so it plans that mapping's rules and nothing else. Context Studio's identifiers are lowercase letters, digits and underscores, so a mapping whose id has a hyphen is held there with an underscore (`c4-deployment` is `c4_deployment` in the bundle's `mappings[].identifier`); the tool makes the change at that boundary, both ways, and the file's id, its directory, the viewer's route and the manifest keep the hyphen. A mapping can name only what Context Studio's spec already has, so a spec change lands there first (`spec-to-bundle.ts export --post`).

## Reflection plans

```bash
bun spec/tools/src/reflection-plan.ts to-document --plan cli/scripts/spec-enrich/data/triage/reflect/clef/proposals/api.json --out api.document.json
bun spec/tools/src/reflection-plan.ts decisions --plan <same plan> --document reviewed.json --out decisions.json
```

`proposal-export.ts` in `cli/scripts/spec-enrich` still writes the pipeline's own record of a plan (`dr-reflection-plan/1`); Context Studio no longer reads it. `to-document` names each relationship type by its bundle identifier and each end by its class, and stops, listing them, if an operation names something the spec no longer has (`--skip-missing` leaves those out, listed). `decisions` turns the reviewed document Context Studio exports (`GET /api/proposals/{id}/document`) into what `proposal-import.ts --decisions` takes, a reviewer's edits included.

## Claims

```bash
bun spec/tools/src/claims-file.ts export --gold cli/scripts/spec-enrich/data/triage/bench-gold.jsonl --out claims.context-studio-claims.jsonl
bun spec/tools/src/claims-file.ts categories --out categories.json
```

`export` reads the claims `split-notes.ts` writes and names what each is about as the spec bundle does (`api_callback`, `api_callback.operation_id`, a relationship type's identifier). `--gold` carries a gold set's verdicts on the claims it judged. A name that matches nothing in the spec stays on the claim and is listed: Context Studio keeps it as an unresolved reference. Import the file with Context Studio's `scripts/import_claims.py`. `categories` writes DR's triage categories, `{category: when it applies}`, for the pipeline configuration a triage run uses: the categories belong to DR, not to the format.

## Datasets

```bash
bun spec/tools/src/model-to-dataset.ts export --model documentation-robotics/model --dataset my-project --post --dry-run
```

A DR model becomes a dataset bundle: the spec's schema, one individual per element (its DR path is its id and a `documentation_robotics` reference), and one relationship per `relationships.yaml` entry, against the spec's relationship types. What doesn't resolve against the spec (an unknown type, an endpoint that isn't an element, a self loop, a second element with a class's title) is left out and listed. `--post` creates the dataset in Context Studio if it is missing, then plans the bundle for a person to review; `--dry-run` only reports what it would propose. The model reader needs this package's dependencies: run `bun install` here once.

## Where it stands

Done: the move out of `cli/scripts`, reading the proposal document, landing several as one unit, attribute names from identifiers, exporting the spec as a bundle, the round trip check, and mappings checked and posted one at a time. Reflection plans as proposal documents (#1606), claims in the claims format (#1608) and a model as a dataset (#1609) are done.
