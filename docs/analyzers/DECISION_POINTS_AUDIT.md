# Deterministic decision points in extraction and verify

An audit of where DR's code still decides something an agent could decide, written against `main` after
#1492 (Tier 0 rules, the node mapping and Tier 1 became suggestions) and measured against the founding rule
in `CLAUDE.md`: _DR always interprets everything it uses as input through the configured coding agents._
It is the first pass of the 0.11.0 workstream "Agent interpretation surface", and each row names the issue
or House task that replaces it.

How to read it. A **site** is a place in the code. **Decides** says what the code settles without the agent.
**Switch** is how a user turns it off today. **Verdict** is one of:

- **suggestion**: the code only proposes; the agent decides (nothing to do beyond saying so on the card).
- **hidden**: the code drops or settles something and the agent never sees it, or sees only a count.
- **verdict**: the code reports a conclusion (matched, missing, drift) where it should report evidence.
- **agent's**: recorded because the agent said so; listed so the agent can re-check it.

This is a reading of the code, not a measurement. Rows marked _check_ were read quickly and want a second
look when their task starts.

## Cards: what becomes a card at all

| Site | Decides | Switch | Verdict | Replacement |
| --- | --- | --- | --- | --- |
| `cards/build.ts` `VENDOR_EXCLUDE`, `isCandidate` | No card for `dist/`, `build/`, `node_modules/`, `vendor/`, virtualenvs; none for files without a source extension, for a constructor or `__init__`, for a non-JS/TS `Variable`, or for a Route that looks like a URL in a test | `--exclude` on `classify` only | hidden | Count what was left out by reason on the run's output, and list the paths (not the symbols) so the agent can ask for them. Build output and vendored code stay out; the rest are claims about code and become cards with a suggestion |
| `cards/shapes.ts` `isDeclaredVariable` | A `Variable` is a card only if it is exported and not a primitive constant | none | hidden | Same: count and reason, or build the card with `visibility` in its evidence |
| `cards/classify.ts` `defaultLabels` | Which CBM labels become cards | `options.labels` | hidden | List the labels read and not read on the run |
| `cards/hand-routes.ts`, `cards/routes.ts` | Hand-written route registrations become Route cards, by a file-name test (`HAND_ROUTED_FILE`) | none | _check_ | A route is a card with the registration as evidence; the file-name test only chooses where to look |
| `cbm-analyzer.ts` `isTestCode`, filtering rule `test_code_exclusion` | Test paths are excluded from the legacy analyzer mapping | `filtering_rules` in `extraction-heuristics.json` | hidden | The legacy path (`dr analyzer` mapping, below) stops filtering; tests are modelled through `cards/test-cases.ts` |
| `cards/js-tests.ts`, `cards/test-cases.ts` | Which `it()` / `test()` cases exist, read from the file text | none | suggestion | Cases are cards; the test-sketch-to-element links are suggestions (#1448) |
| `decision-records.ts` | Which markdown files are decision records (the `adr/` convention) | none | _check_ | Recognise by content and say what was read (#1303 C2, C3) |

## Tier 0 and the node mapping: what a card is suggested to be

| Site | Decides | Switch | Verdict | Replacement |
| --- | --- | --- | --- | --- |
| `spec/analyzers/cbm/extraction-heuristics.json` `tier0_*` (31 rules; `decide`, `none`, `narrow`), run by `tier0-rules.ts` | A card's suggested type, or that it is not an element (`none`), or two candidates (`narrow`) | `tier0` keys; a project rule | suggestion | Done in #1492. The card says `suggestion: {as, rule, confidence, source}`. The `none` rules (generated code, test support, props types, accessors, other env vars) are the ones to re-read: a `none` suggestion that the card hides from the list rather than shows would still be a decision. Sweep task |
| `node-mapping.json`, `cbm-analyzer.ts` heuristics `min_fan_in`, `naming_patterns`, `directory_match`, `class_is_service`, `service_class_naming`, `is_entry_point`, `handles_route`, `datastore_detection` | The legacy analyzer promotes a function to `applicationservice` when it has 5+ callers, a service-like name or directory, or a decorator | `heuristics` in `extraction-heuristics.json` | hidden | Each becomes evidence on the card (`fan_in: 7`, `in directory services/`) and not a promotion. These rules were written for the pre-card analyzer and are the clearest examples of interpretation baked in |
| `classifier/` (Tier 1 decision model) | A suggested type and a probability | `tier1.json` | suggestion | Done in #1492: always suggest; `config.ts` accepts only `auto` and `suggest`. Whether an old `tier1.json` with `mode: stage` or `hide` loads, and says so, is unchecked: the migration task covers it |
| `cards/classify.ts` `Tier0Outcome` counts (`decided`, `rejected`, `narrowed`) | Names suggestion kinds `decided` and `rejected` in the report | none | verdict (wording) | Rename to `suggested-as`, `suggested-not`, `suggested-one-of`, so the report does not read as a decision |

## Planning: what is staged

| Site | Decides | Switch | Verdict | Replacement |
| --- | --- | --- | --- | --- |
| `extraction-plan.ts` `planElements` | An element is planned only for an agent decision (project rule, `decide`, accepted Tier 1 answer); everything else is a card | none | agent's | Done. Guard test for "no agent decision, nothing staged" (House task) |
| `extraction-plan.ts` `mergeKey`, `uniqueName`, `modelAddName` | Two symbols with one name become one element, or get a suffix | none | _check_ | The merge or the suffix is on the card as a suggestion |
| `extraction-plan.ts` `ownerTypeResolver`, `fileOwner`, `soleElementOf` | Which element a file's other symbols belong to, so an edge between files attaches to one element | none | hidden | The owner is a suggestion named on the link's evidence |
| `extraction-plan.ts` `candidateDeletes`, `judgeLocation` | An element whose code is gone is a candidate delete | none | suggestion | Done: `candidateDeletes` with evidence, staged only by `acceptDeletes` (origin `agent`, `suggestedBy: candidate-delete:<evidence>`) |
| `extraction-plan.ts` `planRelationships`, `edge-relationships.ts`, `edge-mapping.json` | A relationship from a CBM edge, including `tests` links inferred from a file name (`TEST_FILE_NAME`) | `edge-mapping.json` | suggestion | Done: `suggested.links` with evidence, staged only by `acceptLinks`. The inferred `tests` links are the weakest evidence; see #1448 for proposing them from existing sketches |
| `call-evidence.ts`, heuristic `call_edge_evidence` | A low-confidence `CALLS` edge is dropped unless a receiver, `this.m()` or an import corroborates it; an edge to a callee with no `importance` is always dropped | `call_edge_evidence` parameters | hidden (counted) | The dropped edges are `weakCalls` in the plan and a count on the output; list them as suggestions with their resolution strategy and confidence and let `acceptLinks` take them. About half are wrong, which is what the confidence tells the agent |
| `codebase-extract.ts` "unstaged" inference | When the agent unstages an element, extraction records "not an element" for its symbol | none | agent's | Recorded as `how: unstaged`; keep, and list in every run (below) |
| `codebase-extract.ts` `reject` with `files` | Records every undecided card in the files as not an element | `except`, `keep` | agent's | The agent's own bulk decision. A card an element now names was unstaged by mistake in #1461; a regression test now holds it (fixed in this workstream) |
| `project-rules.ts` | A project rule (`as: none` or a type) decides every matching card on every run | `.dr/` rules file | agent's | Listed with what each decided on every run, for the agent to re-check (House task). `keep: true` writes one |

## Verify

| Site | Decides | Switch | Verdict | Replacement |
| --- | --- | --- | --- | --- |
| `layer-verify.ts` with `suggestionsAsDecisions: true` | `codebase_verify` plans elements as if Tier 0 suggestions were decisions, then matches the model against that plan | none | verdict | Report what the code suggests next to what the model has; the agent judges. This is the largest remaining place where a rule rules |
| `verify-engine.ts` buckets `matched`, `graphOnly`, `modelOnly`, `ignored` | Calls a route matched, a graph-only entry a suspected gap, a model-only entry possible drift | `verify-ignore` | verdict | Evidence per entry (the card, the element, why they pair, how sure) and a prompt on how to start judging |
| `verify-status.ts` `layerStatus`, `groupNotChecked` | A layer's status line and what counts as not checked | none | verdict | Keep "not checked" as a list for the agent, never as drift (already the rule: a tool never counts what it can't see as missing) |
| `core/changeset-verify.ts` pairing and verdicts (`matched exact / probable`, `divergent`, `missing`, `unplanned`) | A planned element is built, divergent or missing | none | verdict | Evidence with match confidence; the verdict is the agent's (workstream "Verify as evidence, agent as judge": #1464, #1465, #1468, #1469) |

## What this says to build

1. **Cards say what was left out.** A run reports, by reason, what `VENDOR_EXCLUDE`, `isCandidate` and
   `isDeclaredVariable` kept out, and the weak calls and `none` suggestions it did not turn into links or
   elements. Nothing is dropped without a count the agent can see and a call that brings it back.
2. **The legacy analyzer heuristics become evidence.** `min_fan_in`, `naming_patterns`, `directory_match`
   and the rest are measurements about code. They belong on the card as facts.
3. **Verify reports evidence.** Retire `suggestionsAsDecisions` in `codebase_verify` and the matcher
   verdicts in `changeset_verify`, as the verify workstream does.
4. **Every output says how to start.** Each list that asks the agent to decide carries the call that decides
   in bulk and the question to ask of the code first (the card format task).

Sources: `cli/src/analyzers/` and `cli/src/mcp/tools/codebase-extract.ts` on `main` at the time of writing;
`spec/analyzers/cbm/extraction-heuristics.json` (40 heuristics: 31 `tier0_*` rules, 8 service, route and datastore
heuristics and the call-edge gate; plus two filtering rules and one deduplication rule).
