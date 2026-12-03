# Extraction and Spec Refinement Strategy (October 2026)

Status: **active plan**. Set on 2026-10-24 after a month-long pause; the current plan is "Plan from 2026-11-05" below. This document is
the reference for _why_ the eval harness, the spec enrichment pass, and the
decision-model cascade exist, and in what order they are meant to land. Update it when
a phase completes or the plan changes.

## The rule this plan serves (2026-11-28)

**DR always interprets everything it uses as input through the configured coding agents** (Claude Code, GitHub Copilot). The CBM graph, how the code is used and the spec's patterns are raw material for the agent to read. A deterministic mapping from CBM to the DR spec is a **suggestion**: a starting point and a convenience for bootstrapping a model, never a rule. No DR code says "this must be modelled this way because this code says so", and there is no rule for how to read a CommonJS module, an Electron handler or any other framework. The source is [#1492](https://github.com/tinkermonkey/documentation_robotics/issues/1492); the short form for contributors is "Founding rule" in [CLAUDE.md](../CLAUDE.md), and the model carries it as `motivation.principle.agents-interpret-everything`.

This follows the suggestion-and-confirm pattern of mixed-initiative interfaces (Horvitz, "Principles of Mixed-Initiative User Interfaces", CHI 1999: weigh the cost of a wrong guess, and use dialog to resolve uncertainty rather than act on it) and the human-in-the-loop designs that grew from it, with the coding agent in the place of the person at the keyboard. The tools gather and rank evidence; the agent, which can read the code and the spec side by side, decides.

What this means for the pieces below:

- **Tier 0 rules** produce a suggestion on the card (an element type, "not an element" or a narrower set of types) with the rule that made it, as evidence the agent can weigh.
- **Tier 1, the decision model**, produces its answer and confidence as a suggestion on the card. Its calibration measures how good a suggestion is, not whether it may act alone.
- **The agent** decides each card, and may accept suggestions in bulk as its own decision. Project rules the agent records with `decide` and `keep: true` are its interpretation, re-applied and listed on every run so it can re-check them.

**Where the code follows this.** Elements follow the rule since CLI 0.10.0 ([#1492](https://github.com/tinkermonkey/documentation_robotics/issues/1492)): Tier 0 `decide`, `reject` and `narrow`, the node mapping (routes included) and Tier 1 are suggestions on a card, and an element, or an update to one the model already has, is staged only for an agent decision (`decide` with `as: "suggestion"` accepts suggestions in bulk). Tier 1 has no stage or hide mode; the House gate "Tier 1 accept band staged" was decided on 2026-11-28 as never. Since CLI 0.11.0 the staging write itself refuses an add, relationship add or delete whose origin is not the agent's (`assertAgentDecided`), a guard test (`extraction-guard.test.ts`) covers every shape of run with no decision, and a `tier1.json` written with `"mode": "stage"` or `"hide"` is read as `suggest` with a notice. Relationships, `tests` links and candidate deletes staged from evidence are the relationship side of #1492 and change separately; several sections below describe Tier 1 stage and hide mode and Tier 0 staging as they were measured and built, which is no longer what the code does with them.

## Where the project stood on 2026-10-24

- CLI 0.2.0, spec 0.10.0, `main` at `749a455e`.
- Shipped in the month before the pause: MCP server over stdio and HTTP (#772, #934),
  model hierarchy and Model Farm (#897, #913), field-reported CLI fixes and `--json` on
  mutating commands (#849, #889), DrBot read permissions and the maintained
  `documentation-robotics/README.md` (#868, #882).
- Open at the time: PR #961 (codebase-memory indexing must honor `codebase_path`,
  blocks farm mode), PR #965 (agent image fixes), issues #960 (no UX to application
  predicate path), #962 (`dr farm add` duplicates a self-hosted model), #963/#964
  (dangling relationship rows after `dr delete`).
- Extraction today: `/dr-map` and `/dr-sync` are Claude Code skills that read files.
  `dr analyzer` wraps codebase-memory-mcp (CBM) and `spec/analyzers/cbm` maps 5 node
  labels and 2 edge types; promotion heuristics are regex and fan-in thresholds.

### Spec quality baseline (measured 2026-10-24)

| Measure                                                                        | Value            |
| ------------------------------------------------------------------------------ | ---------------- |
| Node types / relationship schemas                                              | 191 / 1,589      |
| Relationship descriptions that are boilerplate (`Defines relationship: X p Y`) | 1,589 of 1,589   |
| Attributes with no description                                                 | 342 of 823 (42%) |
| Node types with a description under 80 characters                              | 16               |

The thinnest definitions are the core application-layer types
(ApplicationService, ApplicationComponent, ApplicationInterface), which are exactly
the types the CBM mapping targets. The existing `dr audit` AI path shells out to the
`claude` CLI serially (`cli/src/audit/ai/runner.ts`); it was never built for bulk
token spend.

## The two directions

### Direction A: spend bulk Claude API tokens refining the spec

Run through the Messages API with the Batch API and prompt caching. Output is
changesets against `spec/schemas/`, reviewed per layer as PRs. Stages:

1. **Operational definitions for every node type.** Fixed template: genus-and-
   differentia definition; the standard it aligns to with a section reference
   (ArchiMate 3.2, OpenAPI, OTel, XACML); inclusion and exclusion rules ("use this
   rather than ApplicationFunction when..."); two or three concrete code-level
   signatures of what the type looks like in a repository. The last field doubles as
   classifier criteria text (Direction B).
2. **Attribute descriptions** for the blanks, generated with the node definition and
   sibling attributes in context.
3. **Relationship semantics.** Replace every boilerplate description with a sentence of
   meaning plus an _evidence_ line: what in code, config or infrastructure would prove
   the relationship holds. Generate from the predicate definition and both node
   definitions so wording is uniform.
4. **Gap and overlap sweep.** For every pair of types in adjacent layers ask "should a
   relationship exist, with which predicate, or none?" (~36k pairs; a decision-model
   task, a few dollars). Would have caught #960. Pair with a Claude judge on a sample
   for "could these two types be confused?" to find semantic duplicates.
5. **Measurable quality loop.** Claude writes the definition; a decision model
   classifies held-out labelled examples using only that definition as criteria. Low
   accuracy means a weak definition. _Zero-shot classifiability_ becomes the spec's
   quality score.

### Direction B: AST-first extraction with decision models

**Decision models** (Jev from TypeSafe AI; Cloudflare's Jev-compatible open-weight
Clef and Clef-flash on Workers AI, launched 2026-10-01): send a `state` plus named
questions of type `choice`, `score` or `noul` (yes/no); get calibrated probabilities,
no generated text. Clef is Apache 2.0, 27B (Clef) and 9B (Clef-flash), 64k context,
roughly $0.24 and $0.09 per million input tokens, ~200ms and ~40ms median latency.
Cloudflare also offers an RL fine-tuning platform (forward-deployed as of Oct 2026).
Cisco's independent evaluation: zero-shot Jev beat a prompted 31B LLM judge on AUC on
7 of 8 benchmarks with usable calibration, but a fine-tuned 1B classifier beat both at
strict false-positive budgets. Plan accordingly: start zero-shot with rich criteria,
measure, fine-tune later.

Operating rules from the field: one specific question per evaluation and combine in
code; always include a `none`/`other` option; set thresholds on held-out validation
data; version the question set like a model; keep an LLM before (build the state) and
after (act on the answer).

CBM offers far more than the current mapping uses: Process, Package, Image, Chart,
Resource and EnvVar nodes; EMITS, LISTENS_ON, ASYNC_CALLS, DATA_FLOWS, CONNECTS_TO,
DEPLOYS and CONFIGURES edges; embedded semantic search; `get_architecture` clusters;
`trace_path` in topology mode; runtime trace ingestion. These reach technology,
data-store, APM and security, not only application and API.

**Target architecture: a three-tier cascade.**

- **Tier 0, deterministic.** CBM graph plus mapping produces candidate symbols and
  clusters. Each candidate gets a _state card_: signature, docstring, decorators,
  file path, package, one-hop callers and callees, referenced env vars and string
  literals, cluster from `get_architecture`.
- **Tier 1, decision model.** Per card: `choice` for layer (criteria = the enriched
  layer definitions); `choice` for element type within the layer; `score` for
  architectural significance (replaces fan-in and naming-suffix promotion heuristics);
  a bank of `noul` questions for cross-cutting concerns (authentication,
  authorization, persistence boundary, external integration, observability). Per graph
  edge between modelled candidates, a `noul` per candidate predicate. Probabilities
  above a threshold go straight into a changeset, a middle band escalates, the rest is
  dropped.
- **The calling agent (formerly "Tier 2").** Not an escalation band: it interprets every card (#1492, #1600), for naming and describing elements,
  for writing the changeset, and for the layers the AST cannot see (business,
  motivation, product), inferred from the classified lower layers.

Example: "which parts of this codebase are authentication?" becomes: run the concern
questions over every cluster and path, aggregate positives structurally, and have
Claude assemble AuthenticationConfig, Roles and AccessConditions from that subgraph
with evidence attached.

Why rebuild: decisions are reproducible (so `dr farm sync` and `dr verify` can compare
probabilities across runs and detect real drift), every human-approved changeset
becomes a labelled example, and the question bank gives cheap gates elsewhere ("does
this diff change architecture?" per changed symbol lets a cron farm skip the Claude
pass on most commits).

## Phase 0 results (2026-10-24)

Three corpora, gold labels from Opus 5.5 (high effort, full card context, with the design
charter in context since 2026-10-25; the pre-charter labels are kept as `gold@baseline`),
classifiers see a 40-line state card. Layer accuracy / end-to-end type accuracy against gold:

| corpus    | cards | clef          | clef-flash    | claude-sonnet | claude-haiku  |
| --------- | ----- | ------------- | ------------- | ------------- | ------------- |
| petclinic | 106   | 86.8% / 78.3% | 69.8% / 50.9% | 84.0% / 81.1% | 59.4% / 51.9% |
| fastapi   | 200   | 76.5% / 67.5% | 78.5% / 60.5% | 72.5% / 60.5% | 72.0% / 63.0% |
| dr-cli    | 300   | 77.3% / 53.0% | 60.3% / 46.7% | 77.7% / 66.7% | 59.0% / 50.7% |

Cost and latency per card: Clef about $0.001 and 650-700 ms median; Sonnet about $0.008 and
1.6 s; Haiku about $0.0005 and 1.6 s; Clef-flash about $0.0003 and 1.0-1.2 s.

What the numbers say:

- **Zero-shot Clef is at least as accurate as Sonnet on layer choice on all three corpora**
  (86.8 vs 84.0, 76.5 vs 72.5, 77.3 vs 77.7), at roughly a tenth of the cost and 2.4x the
  speed, with nothing but the spec's layer descriptions as criteria. Sonnet wins on end-to-end
  type accuracy on two of three (81.1 vs 78.3 on petclinic, 66.7 vs 53.0 on dr-cli); Clef
  wins it on fastapi (67.5 vs 60.5).
- **Clef's probabilities are underconfident but monotonic**, which is what a cascade needs:
  a layer threshold of 0.60 gives 92-97% precision on 36-41% of cards on every corpus, and
  0.50 gives 87-96% on about 65%. Sonnet's self-reported confidence is better calibrated on
  average (ECE 0.07-0.14) but discriminates less: on dr-cli precision only climbs from 79% at
  0.50 to 90% at 0.80, so there is no clean auto-accept band. Haiku's confidence is not usable
  as a gate.
- **Type selection is the weak link.** Given the correct layer, Clef picks the right element
  type 90% of the time on petclinic and 88% on fastapi but only 69% on dr-cli, where almost
  everything is `application` and the choice is among applicationfunction /
  applicationcomponent / applicationservice / dataobject (Sonnet manages 86% there). Those criteria are the node-schema
  descriptions, which are exactly the thin definitions Direction A is meant to fix.
  Type-given-layer accuracy is now the measurable target for the enrichment pass.
- **Systematic misses.** Clef recalled zero `technology` symbols on all three corpora
  (technology elements come from manifests and Dockerfiles, not code symbols, so symbol
  classification is the wrong extraction path for that layer). On dr-cli it sends borderline
  application code to `none` (22) or `data-model` (19); on fastapi it labels trivial UI helpers
  as `ux` (19). Sonnet errs the other way: it under-uses `none` (40% recall on fastapi, 51% on
  dr-cli, 73% on petclinic) and over-assigns `application`, `api` and `ux`. Haiku swings the
  opposite way on dr-cli, sending 55 application symbols to `none`.
- **"none" is a large class**: 30-48% of sampled symbols per corpus are not architecturally
  meaningful on their own. The significance score agrees with gold within one level on
  88-95% of cards for Clef.
- **Clef-flash is not a candidate on its own** (weaker layer accuracy except on fastapi, worse
  calibration); it may still serve as a cheap first gate once fine-tuned.

Implications: Tier 1 of the cascade is viable now with Clef at a 0.6 layer threshold; the
0.5-0.6 band and the rest escalate to Claude. The next experiments are the `none`-handling
variants, richer type criteria from the enrichment pass, and a non-symbol path for the
technology layer. Harness details and per-backend tables: `cli/scripts/classify-eval/data/*/report.md`.

## Phase 1 status (2026-10-25, updated 2026-10-28)

The enrichment pipeline exists at `cli/scripts/spec-enrich/` (README there): `inventory.ts`
measures coverage; `propose-nodes.ts` asks Opus 5.5 for an operational definition, sibling
distinctions, a standard reference, three code-evidence signals and missing attribute
descriptions per type; `propose-relationships.ts` asks for a meaning and an evidence sentence
per relationship, grouped per source type; `apply.ts` writes proposals into `spec/schemas/**`
(`description`, `x-dr-standard`, `x-dr-evidence`, `x-dr-distinguish`, attribute descriptions).
`spec/scripts/build-spec.ts` now passes relationship `description` and `evidence` through to
`spec/dist`, which previously carried no relationship descriptions at all.

**Pilot: application layer, measured on the Phase 0 gold labels.** Nine type definitions and
87 relationship descriptions were proposed (about $0.70 synchronously), applied, and the spec
rebuilt. Clef was rerun with the enriched criteria (`clef@enriched-v1`):

| corpus    | type-given-layer before | after enrichment | after enrichment + kind narrowing |
| --------- | ----------------------- | ---------------- | --------------------------------- |
| dr-cli    | 68.5%                   | 78.9%            | 82.3%                             |
| fastapi   | 88.2%                   | 88.2%            | n/a                               |
| petclinic | 90.2%                   | 89.1%            | n/a                               |

Layer accuracy was unchanged (layer criteria did not change). Numbers above are against the
charter-labelled gold. Against the original gold the enriched definitions had looked useless
(70.5% to 71.3% on dr-cli): Clef had started calling classes components and methods functions,
which the old labels, with 20 TypeScript interfaces filed under data-model.objectschema,
disagreed with. The charter-labelled gold files those interfaces as application.dataobject, as
the enriched definitions do, and the same predictions score 68.5% to 78.9%, 82.3% with kind
narrowing. The gold labels are strongly driven by symbol kind (classes are components, methods
are functions, interfaces are data objects), Sonnet uses that signal (80-100% per kind), and
Clef did not until the candidate set was narrowed by kind.

**Finding:** two levers matter for element-type choice: definitions that state the boundary
between siblings (worth about 10 points once the gold is consistent with the charter), and the
classifier's use of structural facts the card already states. A Tier-0 narrowing of the
candidate set by symbol kind (`classify.ts --kind-narrow`, map in `backends/clef.ts`) is worth
another 3-4 points; the next steps are making the kind rule part of the question framing for every
layer, and treating `Module` separately (gold splits modules across five types). Richer
definitions remain valuable for the spec itself and for Claude-tier reasoning, and the
proposal `notes` surfaced real spec issues: `applicationcomponent.type` conflates ownership
with style, `applicationprocess` has no attributes for trigger/steps/outcome,
`applicationinterface.protocol` mixes protocols with styles, and `applicationinterface
depends-on applicationservice` duplicates `serves`.

**Triage of the maintainer notes (2026-10-25).** The 376 notes split into 1,462 atomic claims
(`split-notes.ts`, Sonnet, about $3). Each claim is decided by a backend (`triage.ts`): validity
(real defect / works as designed / judgment call / out of scope), category, severity, fix scope,
and two yes/no questions. A ten-claim benchmark with hand-verified gold (`bench-gold.jsonl`,
drafted by Claude, pending the user's review) compares configurations:

| configuration          | validity agreement | category | cost / claim |
| ---------------------- | ------------------ | -------- | ------------ |
| clef                   | 40%                | 90%      | $0.0005      |
| clef + evidence pack   | 70%                | 80%      | $0.0005      |
| claude-haiku           | 30%                | 100%     | $0.0002      |
| claude-sonnet          | 70%                | 80%      | $0.0049      |
| claude-sonnet + evid.  | 70%                | 90%      | $0.0053      |
| claude-opus + evidence | 80%                | 90%      | $0.0138      |

Categorising a claim is easy for every backend; deciding whether it is true is not, because
the answer lives in facts the state did not show (how siblings declare an attribute, the exact
relationships between two types). A deterministic evidence pack built from the schema sources
closed most of that gap for Clef at no extra cost, and is the pattern to keep: give the decision
model the facts, let it decide. Across all 1,462 claims, Clef with evidence flags 593 as real
defects (250 with severity 2 or above), 685 as judgment calls, 178 as working as designed. One
split claim ("self-relationship listed twice") was an artifact of the proposer prompt listing
outgoing and incoming relationships separately; the benchmark includes it.

**Design charter (2026-10-25).** `spec/DESIGN_CHARTER.md` now states what the spec is for,
what nodes and relationships model, and how to judge a change; triage prepends it by default.
On the ten-claim benchmark it raised every backend's mean probability on the gold answer and
exposed one gold-versus-charter inconsistency (the `api.operation realizes applicationfunction`
claim, re-adjudicated as a real defect in predicate choice once the layer-direction rule was
withdrawn). **It must not be prepended to the symbol-classification state:** Clef's layer
accuracy on dr-cli fell from 81.3% to 34.3% with it (`clef@enriched-v1-kind-charter`), the
charter's layer and relationship prose swamping the card. A one-paragraph summary of the charter
is less damaging (56.7%) but still pushes Clef toward `none`: its granularity sentence
("implementation details are not elements") moves 96 application symbols to `none` on dr-cli.
The Phase 0 gold was then re-labelled with the full charter in the labeler's context
(`gold@charter.jsonl`, Opus 5.5, about $25): layer agreement with the original gold is 89.3%
(dr-cli), 95.0% (fastapi) and 89.6% (petclinic), and only 6, 4 and 5 symbols respectively
moved to `none`. So the charter's granularity rule is not what Clef made of it: Opus reading
the same sentence kept the same granularity, and the Clef-with-charter variants score as badly
against the new gold (37% and 57% on dr-cli) as against the old. The charter stays out of
classification; the Phase 0 gold stands. The relabelling did settle one boundary the triage
found: with the charter, Opus moved 20 TypeScript interfaces on dr-cli from
`data-model.objectschema` to `application.dataobject` (in-code data structures are application
data objects; published schemas are data-model), which is the precedence rule claim
`application.dataobject#4` asked for. The charter-labelled set is the reference gold from 2026-10-25 (`gold.jsonl`; the
pre-charter labels are `gold@baseline.jsonl`); all tables in this document use it. For triage
the summary is the better choice: it matches evidence-only accuracy, raises mean probability on
the gold answer for Clef and Sonnet, and costs a fifth more than no charter, where the full text
cost one claim of accuracy. `--charter short` is now the triage default.

**Proposals complete (2026-10-25):** definitions for all 192 node types and descriptions
for all 1,611 relationships are in `cli/scripts/spec-enrich/data/proposals/` as reviewable
files (about $5 via the Batch API), not yet applied beyond the application layer. Every type
came back with maintainer notes; `data/notes-digest.md` collects them per layer.

**Reflection: the sorting questions (2026-10-26).** The benchmark's one unresolved claim,
`api.operation realizes applicationfunction`, was adjudicated by the user as a fair fit
(works_as_designed), and their reasoning became a pipeline stage: if an operation does not
realize a function, then what does? `triage-reflect.ts` asks Clef three sorting questions per
relationship claim before judging it (best source of `pred dst`, best destination of
`src pred`, best predicate between the pair, each over the current answer, the catalog's other
answers, siblings of the current answer and `none`), then appends the answers to the state and
asks the normal triage questions. Over all 755 relationship claims (about $1), plus a second
pass over the 405 further relationships that 313 of those claims also name (`--extra-triples`,
$0.52, decisions under `clef@reflect2`): of 1,160 reflections, 274 reproduced the current
triple, 174 found no better answer, 712 named a concrete alternative. `reflect-plan.ts` groups
the alternatives per catalog triple and classifies the implied change: 526 triples, of which 79
are duplicate removals (the preferred predicate already exists between the pair), 62 predicate
renames, 96 reversals, 164 retargets, 65 compound changes and 60 conflicts between claims;
184 clear p >= 0.6 and 108 clear p >= 0.7. The user reviewed the first-pass summary, found
nothing wrong in a spot check, and accepted the findings in principle; applying them is a
breaking spec change (renames, removals), so the plan is applied in tiers with a migration to
follow once the changeset settles. One finding was applied at once: `implements` and `realizes`
had the same meaning, so `implements` is retired (18 schemas, spec changelog). The
alternatives are coherent where a reviewer can check them: in the application layer
`delivers-value` to a service is answered with `realizes` (p 0.75-0.82) on every pair it
appears, `depends-on` a data object with `accesses` (0.76-0.86), and each aggregates/composes
duplicate with `composes` (0.78-0.86); in the api layer `parameter references tag` is answered
with `operation` as the source (0.68, OpenAPI has no parameter tags). Validity agreement with
evidence-only Clef is 69.9%; the moves are mostly between judgment_call and real_defect in both
directions (92 up, 69 down), so the stage changes decisions rather than merely sharpening
them, and the outcome bucket is the signal a reviewer should sort by. On the three benchmark
claims that name a relationship it fixes `accesscondition composes policyrule` (reverse:uses at
0.81, now real_defect as gold says), keeps the self-relationship false claim right, and calls
the operation/function claim a judgment call (no candidate beat `none` or the current triple),
one step from the user's works_as_designed. `reflect-summary.ts` writes the outcome-by-validity
table, the transitions and every alternative per layer
(`data/triage/reflect/summary-clef.md`).

**Applying the plan (2026-10-26).** `apply-reflect-plan.ts` applied tier 1 (duplicate removals
at p >= 0.6, reversals and renames at p >= 0.7: 86 schemas removed, 5 renamed, 2 reversals
resolved to existing schemas), and the maintainer walked the 18 application rows the plan could
not apply automatically, one at a time with the claim, the catalog state and the sorting answers
in view (`walk-application.jsonl`, applied by `apply-walk.ts`; 6 deleted, 7 renamed, 1 reversed,
1 added, 4 kept). Two lessons from the walk. The sorting question had never offered the ArchiMate
structural predicates, and three rows needed `assigned-to`; the candidate list now leads with the
ArchiMate 3.2 core relationships. And when two claims about one pair each prefer the other's
predicate, the plan files them as two rows, and tier 1 applied whichever row's replacement
already existed, which once kept the wrong twin (`applicationcomponent composes
applicationfunction` over `assigned-to`); conflicts between rows about the same pair should be
detected across rows, not only within one. The model migration (`dr upgrade`, table generated
from every `applied-*.json` record) treats retargets as drops, since an existing relationship
cannot be moved to a different element type mechanically.

**Context Studio as the review queue (2026-10-27).** Context Studio's Workbench Phase B
(tinkermonkey/context-studio#1351) imports the DR spec as one property definition per
relationship schema and adds a change-proposal model: agents propose, people accept or reject
in a review queue, scope (editorial / additive / breaking) is computed by the system and
breaking changes never auto-apply. Its issue #1366 imports DR plan rows as proposals and
exports decisions back as `walk-<layer>.jsonl`; Gate B (#1370) scores one DR layer walk in that
queue against the spreadsheet walk. The DR side is built: `proposal-export.ts --layer <id>`
writes `reflect/clef/proposals/<layer>.json` (format `dr-reflection-plan/1`: one operation per
plan row, delete / update / create on the relationship's property definition, with the claims
and the sorting answers as evidence and the plan's p as probability; rows already decided carry
their decision so a round trip can be checked), and `proposal-import.ts` reads a decided
proposal back into the walk file. The api layer is the fixture: 63 operations, 11 deletes and
52 updates.

Manual baseline for Gate B, from the application walk (2026-10-26): 18 rows in 3 h 54 min of
wall-clock (tier-1 commit 09:41 to walk commit 13:35, including building the walk tooling and
one row per conversational turn); every row followed the reviewer's recommendation, and in all
18 the final replacement differed from the plan's mechanical replacement (6 deletes, 5 renames,
2 retargets, 1 reversal, 4 keeps). Tier 1's 87 automatic changes had one wrong twin, found in
the walk (`applicationcomponent composes applicationfunction`, restored to `assigned-to`). Two
consequences for the review-queue design (#1359): a reviewer must be able to choose a different
replacement than the one proposed, or the proposal must carry alternatives, because accept /
reject alone would have rejected every one of these 18 rows; and conflicts between claims about
the same pair should be shown together, since the plan's split rows are how tier 1 kept the wrong
twin. The spreadsheet remains the interim queue (`sheet-export.py`, `sheet-import.py`).

**API and UX layers applied (2026-10-28).** The node proposals for all 27 api and all 22 ux
types were applied with `apply.ts --layer api --nodes-only` and `--layer ux --nodes-only`
(definitions with sibling distinctions, `x-dr-standard`, `x-dr-evidence`, `x-dr-distinguish`,
and 55 api plus 49 ux attribute descriptions filled where missing); the relationship proposals
for both layers were deliberately left out because the relationship schemas are being reworked
separately. The spec and the CLI bundle were rebuilt and Clef rerun on all three corpora as
`clef@enriched-v2`, with the kind rule as `clef@enriched-v2-kind`:

```bash
cd cli/scripts/spec-enrich
bun apply.ts --layer api --nodes-only && bun apply.ts --layer ux --nodes-only
cd ../../.. && npm run build:spec && (cd cli && npm run build)
cd cli/scripts/classify-eval
for c in fastapi petclinic dr-cli; do
  bun classify.ts --corpus $c --backend clef --tag enriched-v2 --force
  bun classify.ts --corpus $c --backend clef --tag enriched-v2-kind --kind-narrow --force
  bun report.ts --corpus $c
done
```

Type-given-layer as `report.ts` defines it (layer-correct cards, `none` included):

| corpus    | before (clef) | application only (enriched-v1) | api + ux applied (enriched-v2) | enriched-v2 + kind narrowing |
| --------- | ------------- | ------------------------------ | ------------------------------ | ---------------------------- |
| dr-cli    | 68.5%         | 78.9%                          | 78.0%                          | 83.2%                        |
| fastapi   | 88.2%         | 88.2%                          | 88.9%                          | 89.5%                        |
| petclinic | 90.2%         | 89.1%                          | 89.1%                          | 88.0%                        |

The same runs restricted to the layers the change touched, counting only cards whose gold
layer is not `none` and whose layer Clef got right (so the denominator is the cards on which
the element-type question was actually asked):

| corpus / layer       | cards | before (clef) | enriched-v1 | enriched-v2 | enriched-v2 + kind |
| -------------------- | ----- | ------------- | ----------- | ----------- | ------------------ |
| fastapi / ux         | 44    | 72.7%         | 72.7%       | 72.7%       | 72.7%              |
| fastapi / api        | 29    | 86.2%         | 86.2%       | 89.7%       | 89.7%              |
| petclinic / api      | 23    | 100%          | 100%        | 100%        | 100%               |
| dr-cli / application | 135   | 47.4%         | 65.2%       | 63.7%       | 72.6%              |

Reading the numbers:

- **The application result reproduces.** The application criteria did not change between
  enriched-v1 and enriched-v2, so the dr-cli movement (78.9% to 78.0% plain, 82.3% to 83.2%
  with kind narrowing; two cards of 135 each way) is within sampling error. (Corrected
  2026-11-03: this was first described as run-to-run variance with a one-point noise floor. Clef
  returns identical probabilities for identical input, so differences of a few cards come from the
  input or from sampling; at 300 cards and about 80% accuracy the binomial standard error is about
  2.3 points. Comparisons from Phase 2 on are paired tests, `classify-eval/compare.ts`.)
- **api was close to saturated already.** PetClinic's 23 api cards were all right before and
  after. On fastapi the four misses were all route modules filed as `paths` instead of
  `pathitem`; with the new definitions they become three misses spread over `operation` and
  `tag`, one card gained. The kind rule has no entries for api or ux (`KIND_CANDIDATES` in
  `backends/clef.ts` covers application only), so the "+ kind" columns differ from the plain
  ones only through application cards.
- **ux did not move, but the errors changed shape.** Twelve of 44 ux cards are wrong under
  every configuration, not the same twelve. Before enrichment the misses were concrete versus
  reusable (`actioncomponent` to `librarycomponent` three times, `subview` to
  `librarycomponent`); after it they are placement versus definition (`librarysubview` to
  `subview` or `view`, `subview` to `view`). The gold tells those apart by facts of routing
  and reuse (is the component the target of a route; is it embedded in one parent or imported
  from several), which the new definitions state as the boundary and the state card does not
  surface as a fact. Same conclusion as for application: once the definition names the
  boundary, the classifier needs the structural fact, which is a Tier-0 rule for the card
  builder (routed or not, reused or placed once), not more prose.
- **Longer criteria flatten Clef's type confidence.** The criteria text per layer went from
  about 16K characters for application's 10 options to 39K for api's 28 and 36K for ux's 23.
  Accuracy held, but the mean element-type probability on layer-correct cards fell from 0.46
  to 0.12 on fastapi ux, 0.31 to 0.17 on fastapi api, 0.33 to 0.23 on PetClinic api, and
  0.25 to 0.13 on dr-cli application (0.09 without the kind rule). A type-level auto-accept
  threshold is therefore meaningless under the enriched criteria. The sibling sentences are
  what grew the text; the harness could send Clef the definition and evidence only and keep the
  "Use X instead when ..." sentences for `x-dr-distinguish` and for Claude-tier reasoning. That
  is a harness experiment, not a spec change, and it is the next thing to measure. Cost per
  card rose with the text: $0.0010 to $0.0017 on fastapi, $0.0009 to $0.0014 on PetClinic.

## Phase 2 results (2026-10-29, corrected 2026-11-03)

Design: [analyzers/CASCADE_DESIGN.md](analyzers/CASCADE_DESIGN.md). The catalog-independent slice
landed first: the cbm mapping made truthful and widened (inventory steps 1 to 7), and the
framework conventions written as Tier-0 rules, data in
`spec/analyzers/cbm/extraction-heuristics.json` run by `cli/src/analyzers/tier0-rules.ts`. The
harness gained `facts.ts` (decorators, importers, methods, usage per card, kept beside the cards so
the gold stays valid), `tier0-report.ts`, `compare.ts` (paired tests), `edges-cache.ts` and
`edges-report.ts`, and three `classify.ts` flags (`--tier0`, `--facts`, `--criteria core`).

**Corrections on 2026-11-03.** An independent review of the first write-up found two rule bugs
(declarations read wrongly when decorators or base classes span lines; route handlers filed as a
second `api.operation`), wrong-meaning edge fallbacks, a scoring bug (rule-decided cards, which
are not asked significance or concerns, were scored as significance 0 and all concerns negative,
and flattered calibration), a baseline run on an older spec, and three overstated claims. All are
fixed and every run below was redone. Two labelling decisions came with the fixes (maintainer,
2026-11-03): a route handler is the application function its route's operation realizes, and an
ORM table class is a data-model object schema whatever the framework. `gold-revise.ts` applied them
to the gold (17 labels: 15 decorated handlers on fastapi and petclinic, 2 SQLModel table classes);
the previous labels are `gold@pre-handlers.jsonl`.

All runs use Clef with the kind rule, against the revised gold. Layer accuracy / end-to-end type
accuracy / type given layer / cost per card; "base" is the baseline rerun on the current spec:

| corpus    | base                            | + core criteria                 | + Tier 0                        | + Tier 0 + facts                |
| --------- | ------------------------------- | ------------------------------- | ------------------------------- | ------------------------------- |
| dr-cli    | 77.3% / 64.3% / 83.2% / $0.0011 | 77.3% / 61.7% / 79.7% / $0.0010 | 88.0% / 75.0% / 85.2% / $0.0010 | 86.3% / 73.7% / 85.3% / $0.0010 |
| fastapi   | 74.5% / 67.0% / 89.9% / $0.0017 | 74.5% / 66.0% / 88.6% / $0.0014 | 85.0% / 78.5% / 92.4% / $0.0009 | 86.0% / 79.0% / 91.9% / $0.0009 |
| petclinic | 80.2% / 68.9% / 85.9% / $0.0014 | 80.2% / 68.9% / 85.9% / $0.0012 | 96.2% / 94.3% / 98.0% / $0.0008 | 96.2% / 94.3% / 98.0% / $0.0008 |

Paired tests (exact McNemar on the cards one configuration gets right and the other wrong;
`compare.ts`), Tier 0 against base. The revised cards are left out of the second column, because
the rules that decide them agree with the revised gold by construction:

| corpus    | layer, all cards (lost / gained, p) | layer, revised cards left out      |
| --------- | ----------------------------------- | ---------------------------------- |
| dr-cli    | 77.3% to 88.0% (4 / 36, p < 0.001)  | same (no revised cards)            |
| fastapi   | 74.5% to 85.0% (2 / 23, p < 0.001)  | 76.6% to 84.4% (2 / 17, p = 0.001) |
| petclinic | 80.2% to 96.2% (0 / 17, p < 0.001)  | 86.6% to 95.9% (0 / 9, p = 0.004)  |

Reading the numbers:

- **Tier 0 is a real, significant gain on every corpus**: 7.8 to 10.7 points of layer accuracy on
  the cards the gold revision did not touch, and more end to end. Rules decide 26% of fastapi's
  cards and 31% of petclinic's without a model call, which halves the cost per card there; dr-cli
  (TypeScript, no decorators) is helped only by narrowing its 60 interfaces, from 18 to 50 with the
  right layer.
- **The rules are measured in-sample.** They encode framework conventions (`@GetMapping`,
  `@Entity`, `table=True`, Spring Data repositories, generated client code, component props), but
  they were written after reading these gold labels, and where a rule decides it agrees with gold
  every time (85 of 85). That says the rules are consistent with the labels, not that they
  generalise; a held-out corpus in a framework the rules name (Django, NestJS) is the test before
  any threshold is set on them. Of the 52 fastapi cards the rules decide, 33 were already right in
  the baseline, so the marginal gain there is about 19. The interface narrowing gives up three
  dr-cli interfaces that gold files as `data-model.objectschema` (57 of 60 golds stay reachable, 14
  of them because gold says `none`).
- **Core criteria restore confidence, not accuracy.** Dropping the sibling sentences raises the
  mean element-type probability on layer-correct cards from 0.42 to 0.50 (dr-cli), 0.38 to 0.50
  (fastapi) and 0.53 to 0.66 (petclinic), and cuts cost per card 10 to 20%. Type accuracy is flat on
  petclinic and fastapi (3 lost / 1 gained, p = 0.63) and worse on dr-cli (9 lost / 1 gained,
  p = 0.021), where the sibling sentences separate the application types. Full criteria stay the
  default.
- **Facts rendered into the state have no measurable effect**: dr-cli 14 lost / 9 gained on layer
  (p = 0.41), fastapi 3 / 5 (p = 0.73), petclinic none. Structural facts belong in Tier 0 as
  constraints on the question, as the kind rule and the Tier-0 results show, not in the state as
  text. (The first write-up said facts as text pulled fastapi's ux cards back from 79% to 74%; that
  was noise, and the ux movement it described came from the spec change the old baseline predated.
  On the rerun baseline Tier 0 leaves ux unchanged.)
- **Significance, concerns, calibration and latency are scored on model-asked cards only.**
  `report.ts` now counts rule-decided cards separately ("(52 by rule)") and leaves them out of
  those columns. The cascade's band rule ("drop below 0.5 unless a concern flag fires") needs a
  concern answer for rule-decided cards too, so production either asks the concern questions on
  them or the rules carry concerns.

**Edges.** All 48 CBM edge types are in the mapping, 17 of them creating relationships
(corrected 2026-11-12: the totals match again, but the members changed. CBM 0.12.1 dropped three
edges and `READS`, `SUPERSEDES` and `DIAGRAM_ARROW` were added as traversal-only; `HTTP_CALLS`
and `INHERITS` now create relationships and `ASYNC_CALLS` and `LISTENS_ON` no longer do), and a
relationship is the first preferred predicate with a catalog triple between the two classified
types, among the end types the mapping allows (`cli/src/analyzers/edge-relationships.ts`).
`edges-report.ts` measures it against gold node labels, since there is no edge gold, on the CBM
edges between cards (`edges-cache.ts` extracts them from the index into committed
`data/<corpus>/edges.jsonl`, so the report reruns from the repository). With duplicates across edge
types removed: 72 relationships on gold types; with the predicted types of `clef@v2-kind-tier0`,
66 produced, of which 29 are identical to the gold-typed one (precision 44%, recall 40%), and 3
have an end gold says is not an element. Two caveats: the predicate preference lists were tuned
after seeing these pairs, so the yield is in-sample like the rules; and `HANDLES` is unmeasured,
because CBM's HANDLES edges name routes by path and do not reach the Route cards (corrected
2026-11-12: on CBM 0.12.1 a HANDLES edge's target is the Route node itself, whose `qualified_name`
is `__route__METHOD__/path`, so the join to Route cards is possible and `HANDLES` should be
re-measured). Edge precision is
bounded by node-type accuracy, most visibly on dr-cli's `IMPORTS` between modules, so the `Module`
question below is the edge question too. The remaining unfitted pairs are mostly linked through an
intermediate element by design (view to library component through a component instance, operation
to object schema through a request body or response), plus the eleven catalog additions proposed
to Context Studio.

(2026-11-18: the `Module` question is settled. A file is a source link and never a candidate
element, so no card is built for one, and an import joins the one element each file declares or is
dropped; see "Files are source links" in docs/analyzers/CBM_MAPPING_INVENTORY.md.)

Next measurements: the held-out corpus; `Module` handling (gold splits modules across five types);
a manifest-based card path for `technology` (Dockerfiles, compose, package manifests), where symbol
classification still recalls nothing. (2026-11-12: compose services, Kubernetes objects, images
and SQL tables now come from CBM's own infrastructure nodes; see "Infrastructure from CBM nodes".
Package manifests and Dockerfiles as elements are still open.)

### Re-measured on CBM 0.12.1 (2026-11-05)

The cards were built under CBM 0.10 and the published runs used the 3 November spec, so both
changed under the numbers above. To separate the two effects, the harness:

1. Re-ran Clef with the kind rule, base and Tier 0, on the committed 0.10 cards with today's spec
   (`cbm010-kind-*`).
2. Rebuilt every card for the same symbols from the 0.12.1 indexes (`rebuild-cards.ts`), so the
   card ids and gold labels stay valid, regenerated facts and edges, and ran the same two
   configurations (`cbm012-kind-*`). dr-cli's cards were rebuilt from a checkout of `cli/` at
   `450e650f`, the commit they were sampled from, so the code the gold labels saw did not change.

Clef is deterministic, so run 1 against the published runs is the spec effect, and run 2 against
run 1 is the CBM effect. The 0.10 files are kept as `cards@cbm010.jsonl`, `facts@cbm010.jsonl`
and `edges@cbm010.jsonl`. Layer accuracy / end-to-end type accuracy / type given layer:

| corpus    | base, 0.12.1          | + Tier 0, 0.12.1      | published + Tier 0    |
| --------- | --------------------- | --------------------- | --------------------- |
| dr-cli    | 81.0% / 68.3% / 84.4% | 91.3% / 78.3% / 85.8% | 88.0% / 75.0% / 85.2% |
| fastapi   | 74.0% / 66.5% / 89.9% | 86.5% / 79.0% / 91.3% | 85.0% / 78.5% / 92.4% |
| petclinic | 84.0% / 80.2% / 95.5% | 96.2% / 94.3% / 98.0% | 96.2% / 94.3% / 98.0% |

- **CBM 0.12.1 changes nothing significant.** Paired against the same cards on 0.10, no layer or
  type difference reaches p < 0.1. The largest is dr-cli base, layer 79.3% to 81.0% (6 lost / 11
  gained, p = 0.33). Card content did change: source on most cards, but almost always only a
  trailing newline; callers on 26 to 45 cards per corpus, imports on 27 to 55, base classes on 16 to
  20; and docstrings on 115 dr-cli cards, which 0.12 now supplies.
- **The spec change since 3 November helps where rules do not decide.** Same 0.10 cards, base
  configuration: petclinic end-to-end type 68.9% to 78.3% (0 lost / 10 gained, p = 0.002). Nine
  of the ten are JPA entity classes the classifier had put in data-model without a type and now
  calls `objectschema`. This is the data-model node enrichment (#984), which landed after the
  published runs. With Tier 0 the same cards were already decided by the entity rule, so the
  Tier-0 numbers barely move. Elsewhere the spec effect is +1 to +2 points and not significant.
- **Tier 0's gain holds on 0.12.1**:
  - dr-cli: layer 81.0% to 91.3% (3 lost / 34 gained);
  - fastapi: 74.0% to 86.5% (1 / 26);
  - petclinic: 84.0% to 96.2% (0 / 13).

  All three are p < 0.001. Leaving out the gold-revised cards: fastapi 76.0% to 85.9% (p < 0.001)
  and petclinic 89.7% to 95.9% (p = 0.031). The in-sample caveat above still applies.

- **Edges are unchanged within noise.** On `cbm012-kind-tier0`, 65 distinct relationships are
  produced and 27 are identical to gold: precision 42%, recall 38% of 72, against 44% and 40%
  published. The published edge graph counts were 0.10.2's (dr-cli `USAGE` 9,780), so this is the
  first edge measurement on a 0.12 index. Between the sampled cards the edges barely changed
  (dr-cli `USAGE` 18 to 24, fastapi `IMPORTS` 77 to 85, `SEMANTICALLY_RELATED` 17 to 1), even
  though 0.12 halved `USAGE` graph-wide.

These are the baseline for the rest of Track B.

### Infrastructure from CBM nodes (B4, 2026-11-12, #1081)

The technology and data-store layers now get elements from what CBM 0.12.1 already extracts, with
no new parsing:

- `Table` → `data-store.collection`;
- `Image` and `Chart` → `technology.artifact`;
- `Resource` by kind: a compose service, Deployment, StatefulSet or DaemonSet → `technology.node`, a
  Kubernetes Service → `technology.technologyservice`, a Secret → `technology.artifact`
  (artifactType `configuration`);
- `Process` → `technology.systemsoftware`.

`INFRA_MAPS`, compose `DEPENDS_ON` and `USAGE` from a node to an artifact it references (`composes`) create
relationships. A name declared in several files (a table per SQL
dialect, a service per compose file) is one element. The symbol cards these nodes get are not the
sampled card sets above, so they are scored on their own: every CBM `Table`, `Resource`, `Image`,
`Chart` and `Process` node on petclinic and fastapi was labelled by hand against the spec before
the run (`cli/scripts/classify-eval/data/<corpus>/infra-gold.json`), and `infra-report.ts` runs
the CLI's extraction over the live index:

| corpus    | before (elements / relationships) | after: elements found / extracted / gold | precision | recall | gold relationships produced |
| --------- | --------------------------------- | ---------------------------------------- | --------- | ------ | --------------------------- |
| petclinic | 0 / 0                             | 17 / 18 / 17                             | 94%       | 100%   | 6 of 11 (2 before `USAGE`)  |
| fastapi   | 0 / 0                             | 11 / 16 / 11                             | 69%       | 100%   | 6 of 9 (2 before `USAGE`)   |

Every element gold expects is found with the right type. The false positives are development and
test tooling that gold leaves out (a dev-container image, a mail catcher, a browser-test runner),
plus a Dockerfile build stage CBM reads as an image. Relationships were the gap. A node running its
image is a CBM `USAGE` edge, and the `USAGE` mapping now carries a preference scoped to a node and
an image (`technology.node composes technology.artifact`), which found all 8 such gold relationships
(12 of 20 now, 4 before) and 3 that gold lacks: the mail catcher's image, and petclinic's two
workloads composing the Secret they read. The 8 still missing are carried by nothing extraction
reads:

- foreign keys between tables have no CBM edge (5);
- an image's base images and its `CMD` program are reached only through a Dockerfile, which has no
  element (3).

Three of the 34 extracted elements (Kubernetes Services, the launched program) need an attribute
the graph doesn't give and come back as needs-attributes cards. A `since` extraction finds
infrastructure through changed files, so it never picks up an image or a launched program, which
have no file: a full extraction does. Details:
[CBM_MAPPING_INVENTORY.md](analyzers/CBM_MAPPING_INVENTORY.md), "Infrastructure mapping".

### Call-edge evidence gate (2026-11-12, #1086)

CBM records on every `CALLS` edge how it resolved the call (strategy, confidence, candidates), and
`codebase_extract` now reads that in its existing edge query and drops a call below confidence 0.5
unless something corroborates it (a unique member name on a receiver, `this.m()` in the same file,
or a static import of the name); details and the hand-checked sample are in
[CBM_MAPPING_INVENTORY.md](analyzers/CBM_MAPPING_INVENTORY.md), "Call-edge evidence".

- **Edge report: unchanged by the gate, and the baseline has moved.** On today's mapping the edge
  report gives 51% precision and 47% recall (74 produced, 38 identical to gold, 81 gold-typed), with
  or without the gate: none of the 80 call edges between sampled cards is weak. The rise from 42% and
  38% is the `INHERITS` → `specializes` mapping (11 relationships, all agreeing) and the catalog
  changes since #1001, not the gate. The edge report measures predicate and type choice with gold
  node labels; it has no edge gold, so it cannot tell a real call from a name match.
- **Edge truth, hand-checked** (agent-labelled, `call-gate-report.ts`): above 0.5, 211 of 218 sampled
  calls are real (97%); below it, 38 of 89 (43%). The gate keeps 26 of those 38 and none of the 51
  wrong ones. On the held-out half: 10 of 18 real kept, 18 of 18 wrong dropped. On whole graphs it
  drops 0.5% (fastapi) to 12% (petclinic, heimdall) of calls. The 3% of wrong edges above 0.5 are an
  upstream import-map bug.
- **Cost:** no `trace_path` calls (its evidence is the same confidence with a coarser strategy, one
  call per function); one extra `query_graph` per run for the project's `IMPORTS` names.

### Architecture clusters (2026-11-12, #1086)

Whether codebase-memory-mcp's `get_architecture` clusters help decide component boundaries, that
is, which symbols belong to the same `application.applicationcomponent`. What CBM returns is in the
inventory ([CBM_MAPPING_INVENTORY.md](analyzers/CBM_MAPPING_INVENTORY.md), "Architecture
clusters"). In short, `system_structure` gives component candidates (mostly one per file or class,
plus _interaction communities_ that merge files) with one representative each, and the Louvain
`clusters` give at most 12 communities named by five top symbols. Only cross-file candidates say
more than a card's own file, so a card's evidence is the cross-file candidate it is in.
`cli/scripts/classify-eval/clusters.ts` attaches it to the gold cards with the production code and
reports against gold (`data/clusters-report.md`; dr-cli from an index of `cli/` at `450e650f`). The
gold labels each card's type, not the component it belongs to, so there is no membership gold. The
two measures it supports:

| corpus    | gold cards in a cross-file cluster | "structural card in a cluster is a component": lost / gained, p | same gold type, pairs in one cluster / pairs in one directory |
| --------- | ---------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------- |
| dr-cli    | 45 of 300 (15%)                    | 9 / 0, p = 0.004 (24 cards; 33% are gold components)            | 31% of 16 / 24% of 34                                         |
| fastapi   | 30 of 200 (15%)                    | 6 / 0, p = 0.031 (10 cards; none is a gold component)           | 43% of 30 / 67% of 42                                         |
| petclinic | 0 of 106                           | no cards                                                        | no pairs                                                      |

- **Membership does not pick out components.** Calling every Class, Module or Interface card in a
  cross-file cluster an application component, against the current predictions
  (`clef@cbm012-kind-tier0`), loses 15 correct cards and gains none. Gold components are no more
  common inside clusters than among structural cards overall (dr-cli 33% against 35%).
- **Clusters do not group like with like better than directories.** Over the same cards, two
  cards sharing a cluster share their gold type about as often as two sharing a directory on
  dr-cli, and less often on fastapi; the pair counts are small. The large communities are
  heterogeneous: dr-cli's biggest, labelled `StdioClient`, holds the CBM analyzer, the OTLP
  exporter and JSON-RPC types; fastapi's holds its generated API client.
- **Coverage is thin.** 15% of cards on two corpora and none on petclinic, where every component
  candidate a gold card is in is a single file. The Louvain top symbols are bare names, matching 9,
  17 and 27 cards by name only.

So cluster evidence stays optional: `codebase_extract` attaches it only with `clusters: true`, as
evidence on cards and as component proposals for the agent to name or dismiss, and never changes a
Tier-0 decision. On this repository it costs about 1 s of extra wait after the cards are built
(`system_structure` is started first and computed while they are) and about 5 KB of response.
Worth re-measuring with membership gold, or if CBM lists component members.

## Where things stand (2026-11-13)

- **Released.** CLI 0.4.0 with spec 0.12.0 (#1072, tagged 2026-11-11), with viewer 0.9.0 (#1069).
  Since then #1100 to #1121 have merged: the CBM issues #1076 to #1086 are closed (#1088, #1105 to
  #1111), as are the post-release issues #1094 to #1098 (#1100, #1103, #1104) and accepted gaps
  (#1026, #1102). #1121 landed the Context Studio decisions for #1090 and #1091 (testing catalog)
  and the triple `api.operation serves application.applicationfunction`; they are in the spec's
  Unreleased changelog.
- **Spec (track A): complete.** Every layer went through the method and was released in spec
  0.11.0. Catalog changes since then come in as Context Studio proposals (#1121).
- **Extraction (track B), step by step:**
  - B1, re-measure on 0.12.1: done (#1001).
  - B2, clean-ups: done. `codebase_verify` and `dr analyzer endpoints` drop `external` routes
    (#1088); `evidence_fields` name only properties CBM sets (#1598, kept honest by a test against
    the recorded CBM vocabulary).
  - B3, catalog additions: the review is done (#1004). `INHERITS` → `specializes` is mapped
    (#1061), and so is compose `DEPENDS_ON` (`technology.node depends-on technology.node`, with B4
    in #1107). `OVERRIDE`, `EMITS`, `CONTAINS_FOLDER`, `CONNECTS_TO` and production `HTTP_CALLS` are
    mapped (#1599), as suggestions with the edge as evidence. Production `HTTP_CALLS` uses
    `api.operation serves application.applicationfunction` (#1121) and `serves
application.applicationcomponent` (#1004); `Channel` became a hint-only node mapping with
    cards, so `EMITS` has ends to resolve. `Folder` stays unmapped (a directory is often only a
    place files live): `CONTAINS_FOLDER` links two elements the agent modelled as directory components.
  - B4, infrastructure: done (#1107, issue #1081); see "Infrastructure from CBM nodes" above.
  - B5, held-out corpus: done 2026-11-16 (Tier 1 rollout PR 8). The viewer codebase
    (`classify-eval/data/viewer`, 300 cards at 607ca095, labelled with `label.ts`) scores below the
    in-sample pool: Clef layer accuracy 83.3% (in-sample 88.9%), end-to-end type 74.0% (80.0%), on
    the bundled spec with the layer criteria rule; Tier 0 decides 3.3% of its cards at 90% (9 of 10) and keeps gold reachable for 95.1% of those it narrows. See
    [TIER1_CALIBRATION.md](analyzers/TIER1_CALIBRATION.md) section 7.
  - B6, Tier 1: built ([TIER1_DESIGN.md](analyzers/TIER1_DESIGN.md), rollout PRs 1-8): opt-in per
    checkout, suggest mode with `acceptTier1`, and stage mode for a model whose defaults pass the
    held-out test (both bands at least 30 cards, Wilson lower bounds at the targets). Clef doesn't
    pass (accept-band precision 83.6% on the viewer), so it stays in suggest mode; stage mode needs a
    larger or second held-out corpus. Layer criteria now leave out the layers' modelling rules,
    which had cost Clef 11 points of layer accuracy on spec 0.12.0. A Claude Haiku 5.5 baseline on
    the same conditions (2026-11-16, TIER1_CALIBRATION.md section 11) is 17-19 points below Clef end
    to end on the viewer, and agreement between the two is no better a gate than Clef's bands; the
    viewer's 9 accept-band misses are all TypeScript interfaces and wait on the maintainer's rulings.
  - B7: changeset staging is done as the `codebase_extract` MCP tool (#1055), which also deprecated
    `/dr-map` in its favour. The calling agent interprets every card (#1492); `/dr-map` now drives
    the cascade (#1600). Cache and drift (#1601, 2026-12-03): Tier 1's answers were already cached by rendered state; a full `dr analyzer classify` now records a snapshot of the suggestions, and `dr farm sync`, `codebase_verify` and `classify` list the symbols whose suggestion moved between the last two as leads for the agent.
- **Measurements.** Edges: 47% precision, 46% recall (76 produced, 36 identical to gold, 79
  gold-typed; `cli/scripts/classify-eval/data/edges-report.md`, regenerated 2026-12-03 with the
  call-edge gate), against the #1001 baseline of 42% and 38%. The earlier 51% and 47% (74 produced,
  38 identical, 81 gold-typed) predate the 2026-11-16 gold relabel; the 2026-12-03 run with the
  mapping before and after #1598 and #1599 (PR 1666) gives the same totals, because the new edges
  (`OVERRIDE`, `EMITS`, `CONTAINS_FOLDER`, `CONNECTS_TO`, production `HTTP_CALLS`) join no two
  labelled cards of these corpora: they number 7, 0, 145, 3 and 134 (test calls included) in the whole graphs, and
  their ends (folders, channels, other repositories' symbols) are not in the sampled cards or
  the gold. What they suggest on a full run is for the agent to judge; no gold covers it yet. The fastapi and petclinic edges were re-read from their live indexes on 2026-12-03 (unchanged); dr-cli's scratch index no longer exists, so its edges are the 2026-11-12 extraction. The rise is the `INHERITS` mapping and the
  catalog changes since #1001, not the gate. Node classification has not been re-measured since
  track A finished: the last classify-eval runs are #1001's (`cbm012-kind-*`, 2026-11-05), before
  most layers' rules landed. Re-running it on the settled catalog is Phase 1's deliverable number,
  still to produce.
- **Extraction features landed 2026-11-12 and 13**, each in `codebase_extract`:
  - infrastructure from CBM's `Table`, `Image`, `Chart`, `Resource` and `Process` nodes (#1107; a
    node composing the artifacts it references, #1118);
  - `codebase_verify` beyond the API layer: data-store, technology, security and testing (#1107,
    issue #1082);
  - JavaScript and TypeScript test cases from `it()` / `test()` calls (#1105, issue #1083);
  - ADRs and doc sections as evidence (#1106, issue #1085);
  - `detect_changes` seeds for `since` runs, with impacted callers (#1108, issue #1084);
  - the call-edge evidence gate (#1109), optional architecture clusters (`clusters: true`, #1110)
    and cross-repository HTTP edges as cross-model references (opt-in `crossRepo`, #1111, with
    staleness reports in #1117), all from issue #1086.

Earlier state (2026-11-07): spec 0.11.0 and CLI 0.3.0 released (#1033); track A done, the catalog
down from about 1,370 relationship types to 975 and from 69 predicates to 57; the 11 CBM catalog
additions reviewed (#1004).

Earlier state (2026-11-05): CBM 0.12.1 on its JSON contract (#987); node definitions enriched in all
13 layers (#981, #984); Tier 0 in the CLI (#992); the mapping inventory re-taken for 0.12.1 (#996).

## Plan from 2026-11-05

Two tracks that meet at the classifier. The spec track settles the catalog layer by layer; the
extraction track builds the cascade on it. The classifier's questions quote the spec's definitions,
so each settled layer also improves classification, and the Phase 1 deliverable (re-running
classify-eval once the catalog settles) waits for the spec track.

### Track A: one method per layer

Business showed what works. Each remaining layer goes through the same five steps, one PR per
layer:

1. **State the rules.** Add the layer's modelling rules to its `spec/layers/NN-<layer>.layer.json`
   description: which types play which role (for an ArchiMate layer, active structure, behaviour
   and passive structure), which predicate expresses each kind of link, and what is deliberately
   not modelled. The rules come from the layer's standard and the design charter, and are agreed
   before step 3.
2. **Import the decisions.** The layer's proposals are reviewed in Context Studio and imported
   (`proposal-import.ts`, or the decisions writer from context-studio#1397 once it lands). Deletes
   whose replacement links a different pair are recorded as drops.
3. **Check them against the rules.** A maintainer pass, recorded as
   `cli/scripts/spec-enrich/data/applied-<layer>-principles.json` after the walk record: renames
   that bring the layer onto one predicate per meaning, removals of what the rules exclude, and
   additions the rules require. This is where business found synonyms, a category error and a rule
   applied unevenly.
4. **Describe every relationship type** in the layer in the application layer's style: one
   sentence on what the relationship means and when to use it rather than a sibling. Node
   descriptions that contradict the rules are corrected in the same pass.
5. **Ship it.** Rebuild the spec and CLI, regenerate the migration table, check every retired
   type migrates or drops by a rule, run `npm run check:skill-relationships` and fix skill rows,
   add the changelog entry.

Order, smallest first so the method settles before the large layers:

| Order | Layer       | Proposals | Relationship types | Note                                                                                                   |
| ----- | ----------- | --------- | ------------------ | ------------------------------------------------------------------------------------------------------ |
| 0     | application | walked    | 66                 | Done 2026-11-05: rules stated and the catalog made to follow them (78 to 66 types)                     |
| 1     | product     | 8         | 21                 | Done 2026-11-05: rules stated; capability split into software and business capability                  |
| 2     | data-model  | 15        | 74                 | Done 2026-11-06: rules stated; schemas passive, inline vs named (74 to 55 types)                       |
| 3     | motivation  | 24        | 72                 | Done 2026-11-06: rules stated; fulfills, delivers-value retired (72 to 61)                             |
| 4     | data-store  | 24        | 100                | Done 2026-11-06: rules stated; stored data passive, one-level containment (100 to 71)                  |
| 5     | navigation  | 24        | 116                | Done 2026-11-06: rules stated; guards protect, no direct data-store or business links (116 to 78)      |
| 6     | technology  | 28        | 121                | Done 2026-11-06: rules stated (ArchiMate); deferred links settled; B4 unblocked (122 to 80)            |
| 7     | apm         | 39        | 137                | Done 2026-11-06: rules stated (OTel data model); only signals monitor (134 to 90)                      |
| 8     | testing     | 53        | 198                | Done 2026-11-06: rules stated (IEEE 829); one owner per type, targets cover, sketches test (198 to 89) |
| 9     | security    | 54        | 172                | Done 2026-11-06: rules stated (NIST, XACML); access chain, only countermeasures mitigate (172 to 103)  |
| 10    | ux          | 58        | 181                | Done 2026-11-06 via Context Studio (e08cc84a): placement is composition, renders retired (177 to 96)   |
| 11    | api         | 63        | 183                | Done 2026-11-06 via Context Studio (177ff609): the OpenAPI tree is composition (184 to 96)             |

### Track B: the extraction cascade

1. **Re-measure on 0.12.1.** Done 2026-11-05: no significant change from CBM, a significant
   type gain on petclinic from the data-model enrichment, Tier 0's gain intact, and edges
   unchanged within noise ("Re-measured on CBM 0.12.1" above). These runs are the baseline.
2. **Clean-ups with no behaviour change** (inventory step 4): drop `external` routes (done
   2026-11-12, #1088), point `evidence_fields` at properties CBM sets (done 2026-12-03, #1598).
3. **Catalog additions.** Review done 2026-11-06 (#1004): 8 landed (3 reversed into `serves`), 2
   rejected by the application rules, 1 already in from #1002. `INHERITS` (#1061) and compose
   `DEPENDS_ON` (#1107) are mapped. `OVERRIDE`, `EMITS` (function level only),
   `CONTAINS_FOLDER`, production `HTTP_CALLS` and `CONNECTS_TO` are mapped onto the accepted triples
   in `spec/analyzers/cbm/edge-mapping.json` (`HTTP_CALLS` and `CONNECTS_TO` reversed, #1599);
   re-running the edge report against the #1001 baseline is still to do. Production `HTTP_CALLS` has
   `api.operation serves application.applicationfunction` since #1121.
4. **Infrastructure** (inventory step 9): `Table`, `Image`, `Resource` by kind and `Process`, with
   their edges; gold labels for the new nodes first. Unblocked 2026-11-06 (A6, #1013). Done
   2026-11-12 (#1081): see "Infrastructure from CBM nodes" above.
5. **Held-out corpus.** The Tier-0 rules were written after reading the three corpora's gold, so
   their numbers are in-sample. Add a fourth codebase, labelled but not read while writing rules,
   and measure Tier 0 on it before Tier 1 builds on Tier 0's coverage. Done 2026-11-16: the viewer
   codebase (decision 8 of TIER1_DESIGN.md), [TIER1_CALIBRATION.md](analyzers/TIER1_CALIBRATION.md)
   section 7.
6. **Tier 1: Clef behind the per-project opt-in** (cascade build step 3). Built 2026-11-13 to
   2026-11-16 (rollout PRs 1-8 of [TIER1_DESIGN.md](analyzers/TIER1_DESIGN.md)), with stage mode for
   held-out verified models (none yet: Clef stays in suggest mode).
7. **Changeset staging and edges** (build step 4; done 2026-11-09 as the `codebase_extract` MCP tool), **the agent as interpreter and the `/dr-map` switch** (step 5, done 2026-12-03, #1600),
   **cache and drift for `dr farm sync` and `dr verify`** (step 6, done 2026-12-03, #1601).

JavaScript and TypeScript test cases (closed 2026-11-12, #1083): they are anonymous `it()`
callbacks with no CBM node, so extraction reads each test file's text with the TypeScript parser and
makes a card per `it` / `test` (decided `testing.testcasesketch`) and per `describe` (rejected; its
title prefixes its cases). The test module's `CALLS` and `HTTP_CALLS` are attributed to the cases
that make them and become `tests` links into imported production code. dr-cli: 5,256 cases, 6,220
`tests` links under a simulated bootstrap; stagecraft: 1,262 cases, 1,819 links. Details and the
precision sample are in [analyzers/CBM_MAPPING_INVENTORY.md](analyzers/CBM_MAPPING_INVENTORY.md).

### `detect_changes` for `since` runs (measured 2026-11-12, #1084)

`codebase_extract` with `since` now asks CBM's `detect_changes` which symbols the range changed
and which callers they reach, and falls back to mapping git's changed lines to the cards itself
(see [CHANGE_MODELING.md](CHANGE_MODELING.md), `scope.changedSymbols`). Measured on DR's own
`cli/`, indexed with CBM 0.12.1 at `42ce640`, clean working tree, for ranges ending at HEAD:
the cards a `since` run builds, with an empty model, and which of them each path marks
`changedInRange` (after the innermost-card credit both paths apply).

"Raw seeds" is every seed taken as given; "seeds" is what DR uses, with the line rule kept for the
files CBM seeded whole while git places their lines (`lineRuleFiles`; `-` where the first pass
didn't record it, since raw seeds already matched the hunks there).

| `since`    | Source files | Cards | Seeds (hunk / whole file) | By hunks | By raw seeds | By seeds | Overlap | Line-rule files | Impacted callers (hop 1 / 2) | `detect_changes` |
| ---------- | ------------ | ----- | ------------------------- | -------- | ------------ | -------- | ------- | --------------- | ---------------------------- | ---------------- |
| `HEAD~2`   | 16           | 236   | 58 (46 / 12)              | 23       | 23           | 23       | 23      | -               | 36 (26 / 10)                 | 2.0 s            |
| `HEAD~5`   | 18           | 238   | 73 (46 / 27)              | 23       | 23           | 23       | 23      | 4               | 47 (31 / 16)                 | 2.4 s            |
| `ca80e41a` | 16           | 236   | 58 (46 / 12)              | 23       | 23           | 23       | 23      | -               | 36 (26 / 10)                 | 1.5 s            |
| `1558db11` | 18           | 238   | 73 (46 / 27)              | 23       | 23           | 23       | 23      | -               | 47 (31 / 16)                 | 2.1 s            |
| `2c30d582` | 39           | 469   | 260 (107 / 153)           | 35       | 43           | 35       | 35      | 13              | 76 (53 / 23)                 | 4.1 s            |
| `6f350bb5` | 136          | 1,379 | 1,381 (1,267 / 114)       | 774      | 791          | 774      | 774     | 21              | 414 (284 / 130)              | 10.2 s           |

What it shows:

- **The cards are the same.** CBM places a hunk on the symbols whose indexed lines it touches, as
  DR's mapping does, from the same index; where it does, the two agree card for card. Seeds DR has
  no card for (variables, JSON keys, test-file constants) are most of the difference in counts and
  change nothing. CBM's merge base matched git's every time, and it saw every changed source file.
- **`whole_file` seeds over-mark.** CBM also seeds every symbol of some files that existed at the
  base: in the files checked, those whose only hunks were pure insertions (`@@ -931,0 +932,26 @@`),
  where it places no hunk. Taken as given, they marked 8 and 17 more cards on the two larger ranges
  (interfaces and functions far from the edit, such as the test harness types of a test file that
  only gained a test). DR keeps the line rule for those files, which brings the two to the same
  cards; a file new in the range is all changed either way.
- **The new information is the impacted list**: callers outside the range, which the hunk path
  can't see at all. Two caveats from DR's own index: CBM's `CALLS` resolution binds some calls by
  name (the eval scripts' calls to `node` are bound to a test file's `node` helper, so a change to
  that test makes the scripts "impacted"), and a test module is a
  `Module` caller. Hence review hints, matched to existing elements only, never staged.
- **Uncommitted edits the index hasn't seen** make CBM seed the edited file's symbols as
  `whole_file` from stale line numbers, and a symbol added since the index isn't seeded at all.
  DR falls back to the hunk mapping then (it says so), the conservative choice; both paths read the
  same stale cards in that case, so neither is right until the code is re-indexed.
- **Cost**: one `detect_changes` call (all pages) took 1.5 to 10.2 s on a heavily loaded machine,
  against 1.1 to 4.5 s for the git diff DR still runs for the file scope, deletions and the base
  text.

Not done: `compare_graphs` against an index of the base revision, for candidate deletions. DR keeps
one index per codebase, at HEAD; a base-revision index would have to be built (and kept fresh)
implicitly on every `since` run, which this change avoids. Candidate deletes still come from the
range's deleted files and the base text. Follow-up if deletions prove to be missed.

### Next steps, in order

Updated 2026-11-13; see "Where things stand (2026-11-13)" above.

| #   | Step                                                                                                                                                             | Track   | Needs from the maintainer                                                                                                                       |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Done: the DR-side changes for context-studio#1397 and #1398 merged as #1000 and #998                                                                             | A       | -                                                                                                                                               |
| 2   | Done: re-measured on 0.12.1 (baseline)                                                                                                                           | B1      | -                                                                                                                                               |
| 3   | Done: every layer through the method (track A), released in spec 0.11.0                                                                                          | A       | -                                                                                                                                               |
| 4   | Done: infrastructure from CBM nodes (#1107) and changeset staging as `codebase_extract` (#1055)                                                                  | B4, B7  | -                                                                                                                                               |
| 5   | Re-run classify-eval on the settled catalog (Phase 1's deliverable number)                                                                                       | Phase 1 | -                                                                                                                                               |
| 6   | Map `OVERRIDE`, `EMITS`, `CONTAINS_FOLDER`, `CONNECTS_TO` and production `HTTP_CALLS` onto their triples, re-run the edge report; the `evidence_fields` clean-up | B2, B3  | -                                                                                                                                               |
| 7   | Done: held-out corpus, the viewer codebase (TIER1_CALIBRATION.md section 7)                                                                                      | B5      | -                                                                                                                                               |
| 8   | Done: Tier 1 behind the opt-in, suggest and stage modes (TIER1_DESIGN.md rollout PRs 1-8)                                                                        | B6      | Fix the precision targets (`TIER1_TARGETS`, provisional); a larger or second held-out corpus before stage mode (TIER1_CALIBRATION.md section 7) |

Track A is complete (released as spec 0.11.0; catalog changes since come through Context Studio,
as in #1121). B5 came before stage mode: Tier 1 builds on Tier 0's coverage, whose numbers were
in-sample until the held-out corpus measured them (2026-11-16). The DrBot issues (#988 to #991) were a separate track and
closed on 2026-11-10 (#1052).

## Sequencing

| Phase | Deliverable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Status                                                                                                                                                                                                 |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0     | **Eval harness.** Three corpora (this repo's `cli/`, the FastAPI full-stack template, Spring PetClinic). Claude via the Batch API produced gold labels for 606 symbol cards. `cli/scripts/classify-eval/` builds cards from CBM, labels them, runs classify backends (Clef, Clef-flash, Claude), and reports accuracy and calibration. Results: "Phase 0 results" above.                                                                                                                                                                                                                                                                                                                                                                                                                                                      | done 2026-10-25                                                                                                                                                                                        |
| 1     | **Spec enrichment pass** (Direction A, stages 1-3). Pipeline built; proposals generated for all 192 node types and 1,611 relationships; node enrichment applied to the application, api and ux layers (58 of 192 types; type-given-layer with kind narrowing on dr-cli 68.5% to 83.2%, fastapi 88.2% to 89.5%, petclinic 90.2% to 88.0%); 1,462 maintainer-note claims triaged, reflected and planned; relationship catalog cleaned (`implements`, `supports-goals`, `fulfills-requirements` retired; tier 1 and the application walk applied; 1,611 to 1,526 schemas) with the `dr upgrade` model migration; since then node definitions are enriched in all 13 layers (#981, #984) and every layer went through track A (released in spec 0.11.0, 975 relationship types). See "Phase 1 status" and "Plan from 2026-11-05". | in progress: enrichment and track A done; the deliverable, classify-eval re-run on the settled catalog, is not measured yet (2026-11-13; see "Where things stand (2026-11-13)")                        |
| 2     | **Cascade wiring.** Widen `spec/analyzers/cbm` to the rest of CBM's vocabulary; wire the tiers into `/dr-map` and `dr analyzer`. Mapping inventory (CBM labels and edges against the current mappings, candidates checked against the catalog, widening order): [analyzers/CBM_MAPPING_INVENTORY.md](analyzers/CBM_MAPPING_INVENTORY.md) (2026-10-28). Production design: [analyzers/CASCADE_DESIGN.md](analyzers/CASCADE_DESIGN.md). Inventory steps 1 to 7 and 9 applied, Tier 0 and the edge lookup measured, the eleven catalog additions reviewed (#1004); Tier 0 runs in `dr analyzer classify --tier0-only` and, with the mapped edges, in the `codebase_extract` MCP tool (see "Phase 2 results").                                                                                                                    | in progress: Tier 0, the test pass, infrastructure and changeset staging (`codebase_extract`) built; Tier 1 not built, held-out corpus not started (2026-11-13; see "Where things stand (2026-11-13)") |
| 3     | **Fine-tuning** Clef on accumulated approved changesets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | planned                                                                                                                                                                                                |
| -     | Gap/overlap sweep and the classifiability loop (Direction A, stages 4-5).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | after phase 1                                                                                                                                                                                          |

Preconditions, both met on 2026-10-28: PR #961 (the analyzer honours the configured codebase
root; farm-mode use of the pipeline) is merged, and #963 (`dr delete` leaves dangling
relationship rows; nothing automated may delete elements until fixed) is fixed by PR #976, which
also added `dr relationship prune` for models that already carry orphans.

## What Phase 0 has taught us so far (2026-10-24)

- **The spec had no layer definitions.** Every `*.layer.json` description was literally
  `Layer N: Name`. Fixed the same day: all 13 layer files now carry purpose-and-scope
  definitions (spec changelog, Unreleased), and the harness reads its layer criteria from
  `spec/dist`. Element-type criteria still come from the node-schema descriptions, which is
  where Direction A's enrichment matters next.
- **`08-data-model.layer.json` lists no node types** (`node_types: []`) although nine
  data-model node schemas exist and compile into `spec/dist/data-model.json`. The build reads
  the schema directory, so nothing breaks, but the layer file is wrong. Not fixed yet (spec
  change; needs a decision).
- **CBM 0.10.x surface.** `query_graph` returns text tables unless `format: "json"` is
  passed (not in its advertised schema); its Cypher ignores `LIMIT` and aggregations
  (corrected 2026-11-12: historical; CBM 0.10.0 fixed `LIMIT` and 0.10.8 fixed aggregates);
  `search_graph` and `trace_path` have a `format: "json"` mode with per-field columns;
  `get_code_snippet` returns the source. Bulk edge pulls (CALLS, IMPORTS, CONFIGURES,
  HANDLES, HTTP_CALLS, INHERITS/IMPLEMENTS) take ~100ms each, so building an in-memory
  adjacency map is the right pattern for whole-repo work.
- **Route identity.** CBM Route nodes are named `__route__METHOD__/path/{}`; HANDLES
  edges reference them by path only (corrected 2026-11-12: on CBM 0.12.1 a HANDLES edge's
  target is the Route node, whose `qualified_name` is `__route__METHOD__/path`, so handlers
  join to routes directly; re-measure). FastAPI decorator handlers are not always linked by
  HANDLES, so the card builder falls back to "the function in a referencing file whose
  source contains the path".
- **`dr analyzer index` indexes the cwd**, not `codebase_path` (issue #953 / PR #961);
  running it from `cli/` produced a project rooted at `cli/`.
- **Gold labeling cost.** Opus 5.5 at high effort with the full spec reference as a cached
  system prompt runs about $0.10 per card uncached and far less with cache hits; the Batch
  API halves it. A 500-card gold set is a few tens of dollars.

## Decisions log

- 2026-10-25: adopted `spec/DESIGN_CHARTER.md` and withdrew the layer-direction rule. The rule
  turned out to be two contradictory conventions (reference validator: motivation → testing;
  relationship catalog: implementation → intent) with no design record; direction now follows the
  predicate, and the reference validator's direction check was removed. Triage prepends the charter
  by default; classification can with `--charter`.
- 2026-10-24: eval harness lives in `cli/scripts/classify-eval/` (experimental tooling),
  not a public `dr` command, until the measurements justify promoting it.
- 2026-10-24: eval corpora cloned under `eval-corpus/` (gitignored); cards and gold
  labels are committed under `cli/scripts/classify-eval/data/` because they are the
  dataset.
- 2026-10-24: Clef backend is built first (API shape known, pricing known); Jev added
  when a TypeSafe key is available.
- 2026-10-24: three corpora for Phase 0: `dr-cli` (this repo's `cli/src`, TypeScript),
  `fastapi` (full-stack-fastapi-template: Python API + React frontend), `petclinic`
  (Spring PetClinic: Java, JPA, controllers, Thymeleaf). The cli-validation projects are
  too small (3 source files) to serve as a corpus.

## Sources

- Cloudflare, "Introducing Clef": https://blog.cloudflare.com/clef-decision-models
- Clef on Workers AI changelog: https://developers.cloudflare.com/changelog/post/2026-10-01-clef-workers-ai/
- Hands-on with Clef (request/response shapes, limits): https://dev.to/akari_iku/hands-on-with-cloudflares-decision-model-clef-on-workers-ai-del
- Cisco, "Jev: decision models on trial": https://blogs.cisco.com/ai/jev-decision-models-on-trial
- TypeSafe Jev docs: https://docs.typesafe.ai/
- LangChain, "Building a harness with Jev": https://www.langchain.com/blog/building-a-harness-with-jev
- codebase-memory-mcp: https://github.com/DeusData/codebase-memory-mcp
