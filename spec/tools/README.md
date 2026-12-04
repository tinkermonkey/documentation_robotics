# Spec tools

Tooling for people who maintain the DR spec. It moves the spec and its mappings to and from [Context Studio](https://github.com/tinkermonkey/context-studio), which is the source of truth for the spec; `spec/` here is an on-disk cache of it. It is not part of the `dr` CLI, which is for end users, and nothing in `cli/` imports it.

Context Studio holds nothing specific to DR. This package does the translation, in Context Studio's standard formats: the taxonomy bundle, the `context-studio-proposal` document and the claims file.

## What is here

| File                            | What it does                                                                                         |
| ------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `src/cs-decisions-to-spec.ts`   | Lands one or several decided proposals, in order, into `spec/schemas` and `spec/layers`.             |
| `src/cs-landed.ts`              | Tells Context Studio a proposal has landed, and lists the decided proposals not yet landed.          |
| `src/mapping-context-studio.ts` | Exchanges one spec mapping with Context Studio: `to-bundle`, `from-bundle` and `check`, per mapping. |
| `src/lib/`                      | Reading and writing the spec's files, shared by the above.                                           |
| `data/cs-decisions/`            | One record per landed proposal, so a later landing can tell what an earlier one changed.             |
| `tests/`                        | Unit tests. Run `bun test tests` here, or `npm run test:spec-tools` at the repo root.                |

The spec and each mapping have their own lifecycle: a proposal against one lands without touching the others.

## Landing proposals

```bash
bun spec/tools/src/cs-decisions-to-spec.ts --changes proposal-a.json proposal-b.json [--bundle dr_spec.bundle.json] [--dry-run]
```

Each file is a decided `context-studio-proposal` document, exported from Context Studio (`src/proposal-document.ts` reads it: layers, node types, attributes, relationship types, predicates and layer descriptions; mappings are landed separately). Several files land in order as one unit: a refusal part-way undoes the ones before it. A new attribute needs no DR reference, its DR name comes from its identifier. The proposal's `base_revision` is checked against the spec as it is.

## Where it stands

Done: the move out of `cli/scripts`, reading the proposal document, landing several as one unit, attribute names from identifiers. Still to do in this package: export the spec and the predicate catalog as a bundle (#1604, #1607) and check the round trip (#1704), export and land each mapping on its own (#1703), write reflection plans and read decisions as proposal documents (#1606), send claims in the claims format (#1608), and export a model as a dataset (#1609).
