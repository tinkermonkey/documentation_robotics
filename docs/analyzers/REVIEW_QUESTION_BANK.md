# Review question bank

Track B of [SELF_ASSESSMENT_ROADMAP.md](SELF_ASSESSMENT_ROADMAP.md). Version 0.2 (0.1 was curated with the
maintainer on 2026-11-21; 0.2 is the fixes from the heimdall pilot, rows B1 to B9 of the roadmap,
[#1304](https://github.com/tinkermonkey/documentation_robotics/issues/1304)). The bank itself is data, in `cli/scripts/assess-eval/questions.json`;
`witnesses.ts` checks it against the spec (`--check`) and computes its model witnesses, and the
agent follows `cli/scripts/assess-eval/RUNBOOK.md`. The JSON is the source of truth for the
witnesses. This page explains the bank.

## What a question is

A concern a complete model must be able to answer, asked the way an architect asks it in a review.
Each one has these parts:

- **Applies when:** a precondition read from the gap ledger. The agent skips a question that cannot
  apply, and records that it skipped it.
- **Witnesses:** deterministic queries that list what the answer is missing, computed before the
  agent reads any code. Two kinds:
  - _model witnesses_ (`has`, the form of today's review checks, and `trace`: does a chain of
    predicates from this element reach that type);
  - _code witnesses_: counts from the CBM index compared with the model, for example 12 `Route`
    nodes against 3 API operations.
- **Evidence:** where the agent looks to resolve each witness.
- **Answer:** what the agent may stage, and with which predicates. The predicates come from the
  layer's modelling rules (`spec/layers/*.layer.json`).
- **Verdict per witness:** each witness ends in one of these:
  - `wired`: links staged;
  - `added`: elements staged;
  - `expected-absent`: the system genuinely has none, with the reason;
  - `blind-spot`: the agent cannot tell from the code;
  - `spec-gap`: the spec has no type or triple for it, which becomes a candidate Context Studio
    proposal;
  - `unsure`.
- **Done when:** every witness has a verdict.

The ledger's empty pairs and open types are not separate questions. Each one is assigned to the
question that covers its layers (a question can pin a pair with `ledgerPairs`, or stay out of the
narrowest-fit rule with `ledgerFit: false`), and any left over go to an "other" witness on the closest
question. That way nothing the ledger raises goes unasked, and it can be measured which question
answered it.

## The questions

Each question is ordered by the view it serves. "Today's checks" are the 14 in
`cli/scripts/assess-eval/checks.json` that become its witnesses.

### Context and purpose

**Q1. Who is the system for, and what do they use it for?**

- Applies when: always.
- Witnesses:
  - no `product.persona`, `business.businessactor`, `business.businessrole` or
    `motivation.stakeholder`;
  - features with no `serves` to a persona (today's check `feature-persona`);
  - personas with no `references` to a stakeholder or role.
- Evidence: README, docs, CBM doc sections and `ADR` nodes, the UI's top-level views.
- Answer: personas, roles and stakeholders; `feature serves persona`;
  `persona references stakeholder`.
- Risk: everything here is inferred from documentation. Without docs, the answer is mostly
  `blind-spot`.

**Q2. Why does each part exist? Trace each service to a feature or capability, and on to a goal.**

- Applies when: the application layer is populated.
- Witnesses:
  - application services with no `realizes` to a feature, software capability, business service or
    goal (today's check `service-purpose`);
  - features with no `realizes` to a software capability (`feature-capability`);
  - capabilities with no `supports` to a goal;
  - goals that nothing supports or realizes.
- Evidence: docs, ADRs, names, the shape of the UI.
- Answer: `realizes` and `supports` along the intent chain. Product and motivation elements only
  where the evidence names them.
- Risk: the highest invention risk in the bank. Intent may be inferred with no document naming
  it (decision 1), staged with `inferred` provenance, so step C measures how good that inference
  is.

**Q3. Which decisions, principles and constraints shape the design?**

- Applies when: always.
- Witnesses:
  - CBM `ADR` nodes and decision sections in docs with no motivation element;
  - principles and constraints that nothing `satisfies`.
- Evidence: ADR files, docs, CLAUDE.md and contributing guides, lint and CI configuration as
  enforced constraints.
- Answer: principles, constraints, requirements; `satisfies` from the elements that follow them.

### Building blocks

**Q4. What are the main building blocks, and how do they depend on each other?**

- Applies when: the application layer is present, or the code has more than one package or module
  cluster.
- Witnesses:
  - components with no `assigned-to` to a function and no `realizes` to a service
    (`component-realizes-service`);
  - functions with no `realizes` (`function-realizes-service`);
  - CBM architecture clusters and packages with no component holding them;
  - components with no `uses` or `composes` to another component, and that no service `serves`.
- Evidence: CBM clusters, `IMPORTS`, package manifests, entry points.
- Answer: components, collaborations, functions; `assigned-to`, `realizes`, `serves`, `uses`,
  `composes`.

**Q5. What does each interface expose, what implements it, and who calls it?**

- Applies when: the API layer is present, CBM has `Route` nodes, or the system is a library with
  package entry points that export functions or hooks.
- Witnesses:
  - operations with no `realizes` to an application function (`operation-realized`);
  - operations not composed by a path item (`operation-in-path`);
  - operations that nothing calls: no UX action component that `triggers` it, no navigation element
    it `serves`, no test that `tests` it;
  - interfaces that expose no service, or that no component provides;
  - exported functions in the code (CBM `is_exported`) against the services and interfaces modelled;
  - the CBM `Route` count against the operation count.
- Evidence: routes, handlers, OpenAPI files, client code that calls the API, a library's package
  entry points (`main`, `exports`, `bin`).
- Answer: operations and path items; `realizes`, `composes`, `triggers`, `serves`. A library's
  public API follows ruling S1: one `application.applicationinterface` per entry point, exported
  functions and hooks as application services assigned to it, exported UI components as
  `ux.librarycomponent`. `api.operation` stays HTTP-only.

### Runtime

**Q6. Show how the model represents the full stack: from each client entry point, through the API
and application logic, to the stores and data sources, including the schemas and types on the
way.**

- Applies when: at least two of the ux, navigation, api, application, data-model and data-store
  layers are present.
- Witnesses:
  - for each entry point (a route, a view, an operation, a CLI command), a `trace` along the
    predicates the modelling rules name. For example:
    - `route maps-to view`;
    - `view binds-to dataconfig`, then `dataconfig maps-to` an API response, request body or
      schema, or a data-model object schema;
    - `operation realizes function`;
    - `function accesses` an object schema or collection;
    - `objectschema maps-to collection`.

    The witness is each entry point whose trace stops before a store or an external source, and
    the last element the trace reached.

  - the schemas on a reached chain with no `maps-to` to the next layer.

- Evidence: CBM `trace_call_path` from each entry point's handler, `DATA_FLOWS`, the model's
  source references.
- Answer: the missing link or element at the point where the trace stopped.
- Note: this is the maintainer's original question, and it absorbs the path probe. It samples
  vertical slices, where Q4, Q5 and Q7 are exhaustive per type. The pilot will show whether both
  are needed.

**Q7. Where does each piece of data live, persisted or exposed as a public type? What is its
schema, and what reads and writes it?**

- Applies when: the data-model or data-store layer is present, or CBM has `Table` nodes, ORM models
  or SQL files, or a library exports types, interfaces or enums.
- Witnesses:
  - collections with no `maps-to` from a schema (`collection-schema`);
  - collections that nothing `accesses` (`collection-accessed`);
  - collections not composed by a database or namespace (`collection-in-database`);
  - ORM-shaped object schemas with no `maps-to` to a collection;
  - the data-store layer absent while the code has a store;
  - object schemas that no application element `accesses`;
  - exported types, interfaces and enums in the code against the schemas modelled.
- Evidence: migrations, ORM models, connection setup, repository or DAO code, file and cache
  stores.
- Answer: databases, collections and fields; `maps-to`, `accesses`, `composes`. A public type is a
  data-model schema that the services using it `access`; it needs no store.

**Q8. What happens asynchronously or on a user action? Who produces and who consumes each event,
message, job or UI event?**

- Applies when: CBM has `EMITS`, `LISTENS_ON`, `ASYNC_CALLS` or queue and pub-sub library use, or
  the model has application events or messages or UX action components, or the code has UI event
  handlers.
- Witnesses:
  - events nothing raises, or that trigger nothing;
  - messages with no sender or no handler;
  - async call sites in the code with no event or message;
  - UX action components that `trigger` no function, service or operation and navigate nowhere.
- Evidence: event buses, queues, websockets, schedulers, cron, workers.
- Answer: events, messages, processes; `triggers`, `flows-to`, and `realizes` from object schemas.
  A UI event: the action component `triggers` the function or service that handles it.

**Q9. Where and how does it run, or for a library how is it packaged and distributed, and what
does it depend on outside itself?**

- Applies when: always.
- Witnesses:
  - the technology layer absent or thin while CBM has `Resource`, `Image`, `Chart` or `Process`
    nodes, Dockerfiles or compose files;
  - application components with nothing in technology serving or hosting them;
  - artifacts that `realizes` no component, or that no node, system software or artifact holds (a
    registry, a CDN, a runtime);
  - outbound `HTTP_CALLS` to external hosts, and major SDKs and frameworks in the manifests, with no
    modelled counterpart (system software or a technology service that `serves` the component,
    or an external node).
- Evidence: Dockerfiles, compose, k8s, CI workflows, environment variables, package manifests, a
  published package's manifest (`main`, `exports`, `files`, `publishConfig`), build and bundle
  configuration, release and publish workflows.
- Answer: nodes, system software, artifacts, technology services; `serves`, `depends-on`,
  `realizes`, `composes`. A published package is a `technology.artifact` realizing the library's
  component, held by the registry or CDN it goes to.

### Cross-cutting

**Q10. How is a caller authenticated and authorised, what is the system protected against, and
which data is sensitive?**

- Applies when: CBM shows authentication code (middleware, decorators, token libraries, session
  handling), or the security layer or `api.securityscheme` is present, or the system has
  client-side or supply-chain exposure: untrusted markdown or HTML rendered, external links opened
  from the app (tabnabbing), a published package or release that could be tampered with.
- Witnesses: the full layer, by its modelling rules (decision 2), 17 in all. Among them:
  - no security model, no authentication configuration or security scheme;
  - authentication that `authenticates` no actor or `protects` no resource;
  - actors with no role, roles with no permissions, permissions that `authorizes` no resource
    operation, resources that compose no operations;
  - policies with no rules, rules that protect nothing, schemes that `realizes` no policy;
  - no threats, threats that no countermeasure `mitigates` or that `targets` nothing,
    countermeasures no policy `mandates`;
  - no data classification, classifications that `governs` nothing.
- Evidence: middleware, guards, identity-provider configuration, RBAC tables; input validation,
  rate limits and secrets handling as countermeasures; markdown and HTML sanitising, `rel=noopener`
  on external links; release workflows (provenance, signing, pinned dependencies).
- Answer: the security layer in full. Threats are inferred from what the code defends against, and
  client-side threats (markdown injection, tabnabbing) and supply-chain threats (a tampered release)
  count with or without authentication code.

**Q11. What does it record about itself in production, and what watches it?**

- Applies when: CBM shows logging, metrics or tracing libraries or `OTEL_*` variables, or the APM
  layer is present, or the code has dev-mode warnings (`console.warn` behind a development flag or
  `NODE_ENV` check) or benchmarks.
- Witnesses:
  - telemetry code with no APM element;
  - signals that `monitors` nothing;
  - components that produce telemetry but have no `resource` that `maps-to` them.
- Evidence: logger setup, OpenTelemetry configuration, metrics registries, dashboards and alert
  files.
- Answer: resources, scopes, instruments, log records; `monitors`, `maps-to`, `aggregates`. A
  library with no production telemetry still reports about itself: dev-mode warnings are log
  records, benchmarks are metric instruments or spans. Where the spec has no home, the verdict is
  `spec-gap`.

**Q12. What screens and routes are there, and which user flows do they make up?**

- Applies when: the UX or navigation layer is present, or the code has a front end.
- Witnesses:
  - routes with no `maps-to` to a view (`route-view`);
  - views with no `realizes` to a feature (`view-feature`);
  - data configurations with no `maps-to`;
  - navigation flows with no `realizes` to a user workflow.
- Evidence: router configuration, page components, menus.
- Answer: views, routes, flows; `maps-to`, `realizes`, `binds-to`, `composes`.

**Q13. What is tested, at what level, by what reasoning about inputs and outcomes, and what is
not tested?**

- Applies when: the code has tests.
- Witnesses: the full layer, by its modelling rules (decision 2), 12 in all. Among them:
  - no coverage model;
  - services, components and operations that nothing `tests` or `covers`;
  - test case sketches that test nothing or sit in no coverage target;
  - targets that cover nothing, sit in no coverage model or compose no requirements;
  - requirements with no partition selections, partitions with no values, input fields with no
    partition.
- Evidence: test files, CBM `TESTS` and `TESTS_FILE`, parameterised tests and fixtures (the input
  partitions and values), coverage configuration and exclusions.
- Answer: the testing layer in full: coverage model, targets, requirements, partitions and values,
  selections, test case sketches; `tests` and `covers` to what they exercise. Partitions come from
  what the tests vary.
- Note: on models with many test cases this question floods. The viewer has 984 elements flagged
  and stagecraft 3,434, almost all sketches with no coverage target. The runbook has the agent work
  by file. The pilot will show whether that is affordable.

### Quality attributes

**Q14. Which quality attributes does the system commit to (performance budgets, accessibility,
reduced motion, server rendering, browser support), and what checks each one?**

- Applies when: the code shows a performance budget or benchmark, accessibility checks or
  reduced-motion handling, server rendering, a bundle-size or browser-support limit, or the docs
  state a quality requirement.
- Witnesses:
  - no `motivation.requirement` or `motivation.constraint` at all;
  - requirements that nothing `satisfies`;
  - requirements that no test case sketch, coverage model or metric instrument `satisfies` (so
    nothing checks them).
- Evidence: performance budgets, benchmarks and bundle-size limits in CI and configuration;
  accessibility checks and reduced-motion or contrast handling; server-rendering set-up; browserslist;
  README and docs on browser support, accessibility or performance.
- Answer: requirements and constraints that the code, tests and instruments `satisfy`. A budget or
  limit is a constraint. Where the spec has no home for an attribute, the verdict is `spec-gap`.
- Note: it takes no ledger row by layer fit (`ledgerFit: false`), since its layers overlap every
  other question's.

### Coverage

**P0. What significant code does the model not cover?** This is a pre-pass, not a question.

- How: re-run extraction (`codebase_extract`, tiers 0 and 1) against the model, and hand the agent
  the cards extraction would add that the model lacks, grouped by layer.
- Why it is here: it replaces the residual and frontier finders, which ranked the whole codebase
  and put a removed element's code in the top 100 in 14 of 129 trials.
- Its card groups become the "added" candidates that Q4 to Q14 work through.

## What is out, and why

- **One question per layer pair or relationship type.** That is the ledger, and its rows are
  assigned to these questions as witnesses.
- **Business layer processes, functions and capabilities as a question of their own.** Few of these
  systems automate an organisation's business process. Q2 reaches the business layer where the
  evidence names it.
- **API document detail** (headers, examples, encodings, media types). Extraction and OpenAPI
  import cover these mechanically. They are not review concerns.
- **Quality attributes as ATAM scenarios** (utility trees, stimulus and response). Q14 asks which
  attributes the system commits to and what checks them, as requirements and constraints, which is
  all the spec has a home for.

## Decisions (maintainer, 2026-11-21)

1. **Intent from code.** The agent may propose goals, outcomes, capabilities, personas and
   threats with no document naming them, staged with `inferred` provenance and its reason logged.
2. **Depth in security and testing.** The full layer spec, not a subset.
3. **The full-stack trace (Q6) beside Q4, Q5 and Q7.** Both are kept for the pilot, and the
   set-cover curve decides.
4. **The extraction re-run (P0).** A pre-pass whose cards are worked through under the questions.

Still open: wording, additions and cuts for Q1 to Q14. Revise only between rounds (the roadmap's
held-out rule).

## First witness counts (2026-11-21)

`cli/scripts/assess-eval/data/witness-report.md` has the counts for the four models in the
harness. In brief:

- every ledger row is assigned to a question, and none is left over;
- Q5 and Q13 flag the most elements;
- Q1 fires nowhere except stagecraft, which has no product layer;
- Q8, Q10, Q11 and Q12 depend on a code precondition for at least one model.

## What changed in 0.2

From the heimdall pilot ([#1304](https://github.com/tinkermonkey/documentation_robotics/issues/1304)):

| Row | Change                                                                                                                                                                |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1  | Q10 applies to client-side and supply-chain exposure, not only authentication code                                                                                    |
| B2  | Q11 counts dev-mode warnings and benchmarks                                                                                                                           |
| B3  | Q5 covers a library's public API, per ruling S1                                                                                                                       |
| B4  | Q7 covers public types                                                                                                                                                |
| B5  | Q9 covers packaging and distribution                                                                                                                                  |
| B6  | New Q14, quality attributes                                                                                                                                           |
| B7  | Q8 covers UI events                                                                                                                                                   |
| B8  | The ledger assigns `application ~ data-model` to Q6 (`ledgerPairs`), not Q8                                                                                           |
| B9  | Runbook: `outside` key, `stale` and `not-fired` verdicts, a close step that does not need the unwired count (`log-check.ts`), log lines written when the work happens |
