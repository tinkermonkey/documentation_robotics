# Spec mappings

A spec mapping says how a DR model reads in another vocabulary: another spec, a notation or an ontology. The first is [C4](https://c4model.com), moved here from the viewer, where its rules were TypeScript data (`documentation_robotics_viewer/src/apps/embedded/data/c4/c4Rules.ts`). A mapping is data, checked against the spec on every build, and changed through proposals the way the spec is.

A mapping is a suggestion about how things usually read in the target. The rules are the common case, never the last word: a tool that applies them lists what it could not place, and an agent or a person decides what a model element is in the target.

Presentation is not here. Layout, diagram marks, diffs and export stay in the viewer.

## Where things are

| Path                                         | What it is                                                                                          |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `spec/schemas/base/spec-mapping.schema.json` | The format (JSON Schema, draft-07). Hand-maintained.                                                |
| `spec/mappings/{id}/{id}.mapping.json`       | One mapping. Hand-maintained until Context Studio proposals land them (see below).                  |
| `spec/mappings/{id}/{id}.bundle.json`        | The target's taxonomy, in Context Studio's bundle form, so a rule's kinds and relations have terms. |
| `spec/dist/mappings/`                        | Compiled by `npm run build:spec`: `manifest.json` and `{id}.json`, stamped with the spec version.   |
| `cli/src/schemas/bundled/mappings/`          | The CLI's copy, synced by `npm run build` in `cli/`.                                                |
| `spec/scripts/lib/mapping-conformance.ts`    | The conformance check `build:spec` runs.                                                            |

Mappings are versioned with the spec: a compiled mapping carries `specVersion`, and the build fails when the spec orphans a rule, so a mapping can't drift behind it.

## Why this shape

The format is a small JSON dialect of its own, with the curation fields of [SSSOM](https://mapping-commons.github.io/sssom/) on every rule. It is not SHACL rules, SPARQL CONSTRUCT or RML, and it is not SSSOM alone:

- SSSOM (Matentzoglu et al., _Database_ 2022) is the standard for sharing term correspondences, with justification, confidence, author and review recorded. It holds flat class-to-class mappings with no conditions, structure or precedence, so it can't say "a security actor is a person when its type is human" or "an element claimed by several parents goes to their nearest common ancestor".
- SHACL rules and SPARQL CONSTRUCT can express guards and flips, but need an RDF runtime, and shared containment and depth-limited folds are computations, not patterns.

So the rules are our own, and each carries SSSOM's fields (`justification`, `confidence`, `author`, `reviewer`, `date`, `comment`), plus an optional SKOS `match` on element rules. The decision is recorded in the House gate "Mapping format basis" (2026-11-29).

## The file

```json
{
  "$schema": "../../schemas/base/spec-mapping.schema.json",
  "format": "dr-spec-mapping",
  "version": 1,
  "id": "c4",
  "title": "C4",
  "source": { "vocabulary": "dr-spec" },
  "target": { "vocabulary": "c4", "kinds": [...], "relations": [...], "shapes": [...] },
  "curation": { "justification": "semapv:ManualMappingCuration", "author": "..." },
  "options": { "fold_depth": 2, "merge_by_name": ["person", "external-system"] },
  "structure": { "root": {...}, "under_root": ["container"], "orphans": {...} },
  "rules": { "elements": [], "identities": [], "containment": [], "placements": [], "folds": [], "relationships": [], "derived": [], "sequences": [] }
}
```

- `source` names the vocabulary the rules are written in. `dr-spec` is the only one defined: node types are `layer.type` ids, predicates and attributes are the spec's.
- `target` declares what the mapping reads into: its `kinds` (C4's person, system, external system, container, component), its `relations` and the `shapes` a box can take. `class` and `property` give the term in the Context Studio taxonomy that owns the target.
- `curation` is the default curation block for every rule; a rule's own `curation` overrides field by field.
- `options` and `structure` hold what is true of the whole reading: how far a fold may travel, which kinds merge by name, the synthetic root (or one root per environment, see below), the kinds that sit under it, and where an element with no owner goes. Nothing is invented silently: what the model doesn't say is a stand-in, flagged `synthetic`, with an issue.

### Rules

Every rule has an `id`, stable and unique in the mapping, so a Context Studio proposal and an audit finding name the same rule. They are applied in this order:

| Kind                     | Says                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `elements`               | A node type, with an optional attribute guard (`when`: `in` or `not_in` values), becomes a target kind. First match wins, so a guarded rule precedes the unguarded one for its type. May set a `shape` and take a technology line from an attribute (`technology_from`, `technology_suffix`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `identities`             | Two target elements of one kind joined by a predicate are one thing; the link's source end, the whole, survives and keeps every part among its sources (a persona that `references` business roles, an actor `assigned-to` the roles it fills).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `containment`            | Which element is inside which, by predicate and the two node types, with the `parent` end and a `mode` (and optionally a `through` second link: a UX application aggregates a UX spec that aggregates a view). `strict`: the first parent claimed wins. `shared`: an element claimed by several parents goes to their nearest common ancestor. Strict rules run first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `placements`             | A hosting link makes one element per host: a container hosted on three nodes is three instances, each with its own id (`<element>@<host>`), `instanceOf` the container and the node as its `parent`. The rule names the link (`predicate`, `source_type`, `target_type`), which end is the `host`, the kinds of the hosted element (`of_kind`) and of the host (`host_kind`), and the `kind` an instance gets. Runs after containment, so a node's own nesting is settled. The hosted element gets an `instanceCount`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `folds`                  | A node that is not a target element attaches to the one it tests, realizes, accesses and so on, up to `fold_depth` links away. `technology: true` puts the node's name on the technology line instead.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `relationships`          | Which predicates become target relationships, `keep` (as the model has it) or `flip` (the model reads provider to consumer, the target the other way), with a `label` and the target `relation`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `derived`                | A relationship the model holds only as a two-link path through a node that is not a target element (`via`): each element at the far end of the `from` leg gets one to each at the far end of the `to` leg. `symmetric: true` reads the two legs as an unordered set (the ends of a path, which has no direction): each pair gets one relationship, from the lower element id, not one each way.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `instance_relationships` | Last: a relationship between two hosted elements, drawn between their instances. A link with one of the rule's `predicates` between two elements of `of_kind` (`direction`: `keep` or `flip`, as for `relationships`) becomes an arrow from each instance of the one to the instances of the other. `pairs: "all"` is every pair (3 callers and 3 callees draw 9 arrows). `pairs: "connected"`, the default, keeps a pair only when its hosts are connected: the hosts' chains (a host and each node containing it, an environment root left out) share a node (the same host, one inside the other, a common containing node), or a relationship carrying the `connected_by` relation joins a node of one chain to a node of the other (for C4 Deployment, the `connects` arrows a path makes). A hosted element with no instance draws nothing.                                                                                                                                                                                                                                              |
| `sequences`              | Last: one ordered scenario for each node of a type (a navigation flow), for a Dynamic diagram. The scenario's steps are the nodes of `steps.type` its `steps.predicate` links reach, ordered by `steps.order_by`. For each step the rule's `interactions` walk paths of hops (`predicate`, `direction` `out` or `in`, `type`) from the step node; each node a path ends on becomes an interaction, lifted at both ends to the nearest element of kind `participants` at or above the one the node is. An interaction starts from the `actor` (a person a path reaches, else the synthetic `stand_in`) or from an earlier interaction's targets. A label is the first of a list of attributes of the step or of the end node. The result is `sequences` on the mapped graph: for each scenario its `id`, `name`, `participants` and `steps` (`sequence` 1..n with no gaps, `sourceId`, `targetId`, `label`, `stepId`, `stepSequence`, `rule`, `linkIds`), and `issues` (a stand-in person, an end in a stand-in container, interactions inside one container, which are counted and not drawn). |

A placement rule, as C4 Deployment needs it (the names are mapping data; the hosting predicate and types are whatever the spec has):

```json
{
  "id": "placement.container-on-node",
  "predicate": "serves",
  "source_type": "technology.node",
  "target_type": "application.applicationcomponent",
  "host": "source",
  "of_kind": "container",
  "host_kind": "deployment-node",
  "kind": "container-instance"
}
```

`structure.environments` is the alternative to `structure.root`: instead of one synthetic root, one per value of an attribute of the source node, for the parentless elements of the listed kinds. Elements that carry no value go to the `unassigned` root, with an issue. The attribute need only exist on one of the node types behind the kinds (a device has no `environment`; its box goes to `unassigned`). The mapped graph lists the roots in `rootIds` (`rootId` is null).

```json
"structure": {
  "environments": {
    "kind": "deployment-environment",
    "id": "environment",
    "attribute": "environment",
    "kinds": ["deployment-node"],
    "unassigned": { "id": "environment:unassigned", "name": "Unassigned" }
  }
}
```

The engine that applies them is the CLI's (`cli/src/mapping/`): a pure function, `applyMapping(mapping, graph)`, from a mapping and a typed graph to the mapped graph, the same to the byte for the same graph in any order. It reports how often each rule fired, what each element was made from and what no rule placed. Nothing is dropped silently, and what the rules leave open is listed for an agent or a person to decide.

A mapping can run either way round. `source.vocabulary: "dr-spec"` reads a DR model (C4 is one); any other identifier names a taxonomy whose individuals are read onto `target.vocabulary: "dr-spec"`, where each kind is a node type (`business.businessprocess`) and each relation a predicate. The engine has a helper for each end: `graphFromDrModel` (the model with the active changeset projected), `graphFromBundle` (a Context Studio bundle) and `toDrOperations` (elements and relationships shaped for `model_add` and `relationship_add`, for an agent to stage). The viewer reads the C4 graph from `GET /api/projects/{project}/checkouts/{checkout}/mappings/c4`, and sends the models it builds itself (a changeset laid over the model, a plan beside what was built) to `POST` of the same route.

### Curation

`justification` is an SSSOM mapping justification from the [Semantic Mapping Vocabulary](https://mapping-commons.github.io/semantic-mapping-vocabulary/) (`semapv:ManualMappingCuration`, `semapv:LexicalMatching`, ...). `confidence` is 0 to 1. `author` and `reviewer` say who proposed and who decided, `date` is `YYYY-MM-DD`, and `comment` says why. An element rule may also give `match`, how close the type is to the kind, as a SKOS property (`skos:exactMatch`, `closeMatch`, `broadMatch`, `narrowMatch`, `relatedMatch`). All of it is optional and none of it changes what a rule does; leave `match` out unless someone has judged it.

## The conformance check

`npm run build:spec` checks every mapping and stops the build, naming the rule, when:

- the file does not match the format, or its `id` is not its directory name;
- a node type, predicate or attribute a rule names does not exist in the spec;
- a guard value is not one of the attribute's allowed values (where its schema lists them);
- a containment rule's `source_type predicate target_type` is not a relationship the spec defines;
- a rule id is used twice, or a rule uses a target kind, relation or shape the mapping does not declare.

CI runs `build:spec` and fails when `spec/dist/` differs from what is committed, so a spec change that orphans a rule fails the pull request that makes it.

## Changing a mapping

A rule change is a proposal in Context Studio, decided by a person, then landed here. Context Studio holds the mapping in its generic bundle form (the `mappings` section of the taxonomy that owns it, `dr_spec`) and knows nothing of DR; DR does the translation, in `cli/src/mapping/context-studio.ts`, both ways, and `spec/tools/src/mapping-context-studio.ts` runs it. That tooling is for spec maintainers and lives apart from the end-user `dr` CLI ([`spec/tools/README.md`](../tools/README.md)):

```bash
bun spec/tools/src/mapping-context-studio.ts to-bundle   --mapping c4 --post [--dry-run]   # first import: propose the file's rules
bun spec/tools/src/mapping-context-studio.ts from-bundle --mapping c4 --write              # after a proposal is decided: land it here
bun spec/tools/src/mapping-context-studio.ts check       --mapping c4                      # does Context Studio agree with the file?
```

After `from-bundle --write`, run `npm run build:spec` at the repo root and `npm run build` in `cli/`, and commit `spec/dist/` and the bundled copy with the change. The target's taxonomy (`{id}.bundle.json`) must be in Context Studio before the mapping can be: import it as a bundle with `POST /api/v1/interchange/bundles` (`?dry_run=true` first to see the plan). The mapping can name only what Context Studio's `dr_spec` holds, so when `to-bundle` stops on a relationship type the spec has, Context Studio's copy is behind: post the spec first (`spec-to-bundle.ts export --post`). A gap in the spec itself is proposed as [`spec/tools/README.md`](../tools/README.md#proposing-a-spec-change) says.

Context Studio's rules have no place for `structure` (the root or the environments, what sits under it, where orphans go), for `placements` or `instance_relationships` rules (context-studio#2018) or for a derived rule's `symmetric`, the target's `shapes` or the mapping-level `curation`: those stay as the file has them and are edited here (`to-bundle` lists each placement and instance-relationship rule as not carried; `from-bundle` keeps them), or for a containment rule's `through` second link (listed and kept the same way). A containment rule's `parent_kind` and `child_kind` are read from the element rules. What the translation could not carry is printed, not dropped silently.

The round trip has been run twice on C4, with no hand edit to the mapping file (2026-12-03, #1400 and #1551). The first imported the file's 50 rules into Context Studio (`to-bundle --post`, 1 mapping and 50 rules, accepted by a person) and `check` agreed. The second was a real rule change: an agent proposed a comment on the `serves` rule saying why it flips direction, a person accepted it, and `from-bundle --write` landed it as a five-line change to `c4.mapping.json`. After the rebuild, `check` agreed again and a re-import dry run proposed nothing. `check` compares content, not bytes, and `from-bundle` keeps the file's key order, so a landing changes only what the proposal changed.

## Coverage

`cli/scripts/spec-mapping/audit.ts` reports, for a mapping: the DR node types and predicates no rule names, the rules that fire on none of the models it is given (`--models` takes project roots), and the element rules an earlier unguarded rule for the same type shadows. It is evidence, not a verdict: a type no rule names may rightly be outside the reading.

```bash
cd cli && bun scripts/spec-mapping/audit.ts --mapping c4 --models ../../heimdall,../../stagecraft
```

## The C4 Deployment mapping

`c4-deployment` is a second reading of the same model next to `c4`, for the [C4 Deployment diagram](https://c4model.com/diagrams/deployment). It is a mapping of its own so that `c4` keeps its technology-line fold and its external-system rule; both mappings have the C4 taxonomy (`c4/c4.bundle.json`) as their target.

| Kind                     | Made from                                                                                                                                                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deployment-environment` | One synthetic root per `environment` value of the top-level nodes (`structure.environments`); nodes without one go to `Unassigned`.                                                                                                                                 |
| `deployment-node`        | `technology.node` (except `network-infrastructure`), `technology.device` (except `network-device`), and `technology.systemsoftware` that other things run in (operating system, container runtime, browser, DBMS, broker, cache, middleware). Nested by `composes`. |
| `infrastructure-node`    | `technology.node` with `nodeType` `network-infrastructure`; `technology.device` with `deviceType` `network-device`.                                                                                                                                                 |
| `container`              | `application.applicationcomponent` and `ux.uxapplication`. Not drawn itself: it is what instances are of, with `instanceCount`; one no node serves has no instance.                                                                                                 |
| `container-instance`     | A `placements` rule on `serves` from a node, device or system software to the component (a node to a `ux.uxapplication` too): one instance per host, `<container>@<host>`, with the host as its parent.                                                             |

The technology line of a node is its `zone`; its `nodeType` and `instanceCount` stay on the source node (the mapped element lists it in `sources`). Software that runs a container without being a box (language runtime, library) is the container's technology line, and its instances show it. Arrows are `connects` between nodes, derived through a `technology.path` and made once per pair (`symmetric`). A `communicationnetwork` is not read as arrows: one network joining ten hosts would draw forty-five. Arrows between container instances come from `instance_relationships`: the model's `uses` links between two containers (the spec allows no other use between application components) are drawn from each instance of the one to the instances of the other whose hosts are connected (`pairs: "connected"`; a pair on hosts that share a node or that a path joins). They are ordinary entries in `relationships`, between instance ids (`orders@vm-a`), labelled `uses` (`uses`), with `relations: ["uses"]` and the model's link in `linkIds`.

## The C4 Dynamic mapping

`c4-dynamic` is a third reading, for the [C4 Dynamic diagram](https://c4model.com/diagrams/dynamic): one scenario for each `navigation.navigationflow` (decided 2026-12-07: most codebases have navigation flows rather than product workflows). It keeps `c4`'s element, identity and containment rules, so an element has the id `c4` gives it and a viewer joins the two by id, and its containment rules for a view in the UX application that aggregates its spec, a component in a UX application and a component under a runnable unit, which `c4` has too (#1800), so a view or component sits in its container in the Container and Component diagrams as well as in a scenario. Context Studio has no rule kind for the view rule's second link (`through`), so it stays in the file: `to-bundle` lists it as not carried and `from-bundle` keeps it. It has no folds, relationships or derived arrows: the arrows are the scenario's steps.

For each step, ordered by its `sequence`: the person opens the view the step `navigates-to` through its route (`maps-to` a `ux.view`; the person is the business role the view `serves`, else a synthetic `User`), an arrow to the container that holds the view; then that container calls the application service the step `uses`, its route `uses`, or that an operation which `serves` the step `references`, an arrow to the container that realizes the service. No spec change is needed: each of those links exists in the spec.

What it cannot draw is listed, not guessed. A flow with no steps is a scenario with an issue. A step with no route link, or a service no container realizes, draws nothing for that interaction. Calls beyond the first container (the API writing to a database) are not read: the model has no ordered, step-scoped calls. Few models carry the links yet: of the models on the maintainer's machine, five have flows (eight steps in one, two in another, none in the rest) and none has a step that uses a service or is served by an operation, so today a scenario is mostly a person opening views.

To give a scenario its calls, an agent models, for each step: the flow `composes` the step, the step `navigates-to` its route, and either the step `uses` the application service it relies on or an `api.operation` `serves` the step (and `references` its service). The `dr_11_navigation_layer` and `dr_07_api_layer` skills and the extraction `interpret` text say so. The diagram shows the one call a step makes; DR does not model call cascades or span-like call chains, and runtime call chains belong to APM (decided 2026-12-07).

## Adding a mapping

Create `spec/mappings/{id}/{id}.mapping.json`, declare the target's kinds and relations, write the rules, and build. If the target has a taxonomy in Context Studio, put its bundle beside the mapping and name each kind's `class` and each relation's `property`.
