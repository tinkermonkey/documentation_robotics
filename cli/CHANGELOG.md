# CLI Changelog

All notable changes to the Documentation Robotics CLI will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **`GET /api/projects/{project}/checkouts/{checkout}/mappings` lists the spec mappings (#1781):** `{ mappings: [{ id, title, target }] }`, so a viewer can enable a mapping option up front rather than learn one is missing from a 404 on `.../mappings/{id}`. The other two points in #1781 (`/health` reporting cli 0.1.0 from a source build, and the `dr add` required-attributes error) stay open.
- **The `c4-dynamic` spec mapping (#1798, #1799):** each navigation flow read as a C4 Dynamic scenario, beside `c4` and `c4-deployment` (unchanged). The mapped graph gains `sequences`: for each flow, numbered interactions (`sequence`, `sourceId`, `targetId`, `label`, `stepId`, `linkIds`) between a person and containers, ordered by the steps' `sequence`; a person opens the view a step's route renders, then that container calls the service the step, its route or an operation that serves it uses. Element ids are `c4`'s, so a viewer joins them by id. The engine gains the `sequences` rule kind and a `through` second link on `containment` rules (a view inside the UX application whose spec aggregates it).

### Fixed

- **`changeset_adopt_source_references` takes `references` without `against`; the input shapes of `changeset_unstage` and `changeset_create` are stated (#1742):** `against` is optional when `references` is given and `ids` is not (references you confirmed in the code are set on the plan with no comparison); with `ids`, or with neither, it is still required and the error says what to pass. `changeset_unstage`'s description now lists its accepted flat shapes (`{elementId}`, `{source, predicate?, target}`, `{source}`, `{target}`; no nested relationship object) and its error says so, and `changeset_create`'s description names its arguments and that it takes no purpose.
- **`codebase_extract` `acceptLinks` and `acceptDeletes` take `view` and `pageSize` (#1739):** the accept is applied in the run, then the answer is that view's page of the cards left, as with `decide`, so `acceptLinks` with `view: {}` and `pageSize: 1` keeps the answer small. `list`, and `page` without `view`, are still refused (they read the last run), and the refusal says to add `view` or drop `list`.

- **`codebase_extract` says when a `decide` item's attribute value is invalid (#1750):** an item whose `attributes` carry a value the schema refuses (`type: component` for an application component, an array for a string) now comes back `invalid-attributes`, naming the attribute, the value sent and what is allowed (the enum or the expected type), with `requiredAttributes`. `needs-attributes` is kept for attributes that were not sent.
- **`codebase_extract` with `plan` says which changeset is still active (#1761):** a run that names its plan leaves the active changeset alone and answers `previousActive: null` (it replaced nothing), which read as if no changeset were active. The answer now carries `stillActive` (the changeset active after the call, or null) and its first next step names it, so the agent knows what to reactivate. Which changeset ends up active is unchanged.
- **`changeset_commit`'s `filesToCommit` names every file a landing writes (#1754):** it now lists the landing record (`model/landings/<time>-committed-<name>.yaml`) and the folder of each kept as-built (verification) changeset the landing marked `recorded`, so committing the list leaves the model folder clean.

### Changed

- **A fresh git worktree now says what to run (#1740):** `npm run type-check`, `npm run lint` and `npm run build` in `cli/`, and `npm run build:spec` at the repo root, stop with one line naming `npm ci` (root and `cli/`) and `npm run build` when `node_modules` or `cli/src/generated/` is missing, instead of a bare `Cannot find module` or `Cannot find package 'ajv'`. `bun test` already did this.
- **Refusing attributes names the kind the item used (#1764):** `codebase_extract` `decide` and project rules refused attributes with `as: "suggestion"` by saying "not with as: none". The message now names the kind actually given and says to give `as: "<layer.type>"` (the suggested type) with the attributes it requires. Attributes are still not accepted with `as: "suggestion"`.
- **`model_update` names the attributes an `attributes` update drops (#1808):** `attributes` still replaces all of an element's attributes; the result now lists the ones it had that the update left out (`attributesDropped`) with a note to use `attributePatch` to change some and keep the rest, and the parameter says so.
- **Guidance for navigation flow steps (#1801):** the navigation and API layer skills and the extraction `interpret` text now ask agents to compose each step into its flow, link it to its route, and record the service it `uses` or the operation that `serves` it, so the `c4-dynamic` mapping has a call for each step. They say runtime call chains belong to APM; DR does not model them.

## [0.13.0] - 2026-12-05

This release draws the C4 Deployment diagram: a `c4-deployment` spec mapping and the viewer that reads it. It makes the agent calls that read or change a model answer smaller and more exactly (`codebase_extract`, `changeset_brief`, `changeset_verify`, `changeset_commit`), lets two branches stage into one changeset without a git conflict, and adds flagged accepted gaps.

**Specification Support:** v0.19.0
**Bundled viewer:** v0.21.0

### Added

- **The `c4-deployment` spec mapping (#1756, #1766, #1769):** the model read as a C4 Deployment diagram, beside `c4` (unchanged): deployment and infrastructure nodes nested by `composes`, one root per environment, a container hosted on three nodes as three container instances, one `connects` arrow per pair of nodes a path joins, and arrows between container instances from a new `instance_relationships` rule (`pairs: connected` or `all`). The engine gains the `placements` rule kind and `structure.environments`; the C4 taxonomy bundle gains the matching classes. `GET /api/projects/{project}/checkouts/{checkout}/mappings/c4-deployment` answers it.
- **Flagged gaps (#1713):** an accepted gap can carry `disposition: flagged` (`gap_accept`), a real gap kept visible. It shows as a red flag in `changeset_brief`, `model_validate`, `dr validate` and `project_status` (`flaggedGaps`), and clears when the link appears. It is not a warning, so `--strict` is unaffected.
- **`dr upgrade` rewrites renamed values (spec 0.19.0):** `technology.node` `nodeType: kubernetes-cluster` becomes `cluster` on elements and in staged changesets (`attribute-value-migration.ts`).

### Changed

- **Bundled viewer 0.21.0:** the Deployment diagram (environments, nested nodes, container instances, `connects` arrows, arrow-key navigation); the C4 view read from the CLI's mappings; annotations staged in a changeset, drift and recorded changesets; Apply's final state; dotted ids in `?node=`; Heimdall's sidebar and nested layout in place of ELK.
- **Two branches that stage into the same changeset merge in git without a conflict (#1705):** `stats` is computed on load, the tombstones of unstaged changes moved to `unstaged.yaml`, and `documentation-robotics/changesets/.gitattributes` sets `merge=union` for `changes.yaml` and `unstaged.yaml`. Old changesets read as they are and move to the new layout on their next write; run `project_upgrade` to get the merge rule.
- **`codebase_extract` answers a deciding or accepting call with counts (#1650),** gives `next` one call and a pointer, and pages `list` to fit about 28 KB (#1671); `detail: "full"` restores the whole report.
- **`changeset_brief`'s `unwired` section is grouped by type (#1671);** `unwired: "full"` gives every element's own entries.
- **`changeset_create` lists sibling plans briefly (#1617);** `changeset_commit`'s `filesToCommit` names the README and layer reports it regenerates (#1649).
- **Spec tooling (`spec/tools`):** the spec as a Context Studio bundle with a round-trip check, one mapping exchanged on its own, reflection plans as proposal documents and a model as a dataset bundle (#1604, #1606 to #1609, #1703, #1704).

### Fixed

- **`codebase_extract`:** no link from a write to a member of a class the file never names (#1665) or from a cross-language name collision (#1642); `since` suggests only the links the range's own code makes (#1640, #1674); `acceptLinks` with `reject` (#1641), `except` with `decide` (#1692) and `forAdded` with `acceptLinks` (#1664) work in one call; `view` and `page` survive a later commit (#1697); `reject` by `files` records only the cards a run listed (#1648); a changeset's purpose is fixed and says so (#1685); `detect_changes` is retried once (#1695); a suggested delete of a probably renamed symbol says so (#1712).
- **`changeset_verify`:** says when planned links were never compared with the code (#1759); a description rewritten in the build's own words is a note (#1643); a card a `decide` item staged counts as extraction's (#1639); `changeset_adopt_source_references` says why it skipped a hand-added element (#1647).
- **`changeset_commit`:** refuses a landing that would also lay out other files, naming the call to run first (#1651); a changeset marked landed but missing from the base answers `landed-not-in-base` and offers `reland: true` (#1662).
- **`codebase_verify`:** pairs a route with its operation, and reads an empty-path route (#1644); no longer reports a test sketch the file still names as drift (#1645). `codebase_query` `view: components` answers on a large codebase (#1678).
- **`dr upgrade` and `project_status`:** a verification record is not reported as drifted (#1611); `project_upgrade` `modelOnly` stamps the README's versions (#1655) and its preview names the migration kind `project_status` does (#1646).
- **Smaller:** ids keep `macOS`, `iPhone` and `eBay` whole (#1614); `model_update` with a new type renames the element to its id (#1663); a reached or cancelled milestone is not an orphan (#1615); `dr reports regenerate` leaves a report alone when only its `Generated:` line differs (#1658); the stdio bridge reconnects when the central process rejects its token (#1616); `cli/node_modules`, a symlink committed by mistake, is removed from git.

### Known limitation

- **`codebase_extract` misses a call to an injected port typed under `TYPE_CHECKING` (#1618);** check such a call in the code.

## [0.12.0] - 2026-12-04

This release moves the C4 rules out of the viewer into a spec mapping the CLI applies (maintained through Context Studio), and makes the agent workflow work across branches and checkouts: models merge with `changeset_merge`, an as-built record travels with its changeset, the code graph is reached through the dr MCP server, and `/dr-map` runs the cascade with the agent as interpreter.

**Specification Support:** v0.18.0

### Added

- **`changeset_merge` carries another branch's model changes onto this one (#1421):** git can't merge a model's YAML
  (every file both branches touched conflicts), so the tool works on elements. Given a ref, it reads the model there,
  at the merge base and in this checkout, and finds what the other branch added, changed and removed. What needs no
  guess is staged as an ordinary changeset (`stage: true`); an element both branches changed, a removal against an
  edit, and a link to an element missing here are listed for a decision. Elements only the other branch has are
  paired with this branch's by type and source reference as suggestions: a pairing maps ids and carries links only
  once accepted (`acceptPairings`). Accepted gaps travel with added and paired elements, and two branches' gaps on one
  element are merged. `notChecked` lists what the merge did not compare.

- **A viewer reads a model it holds through a spec mapping (#1401):** `POST /api/projects/{project}/checkouts/{checkout}/mappings/{id}` takes a model (`nodes` and `links`, as `GET .../model` returns them) and answers the mapped graph, as `GET` does for the model the checkout holds. A viewer that has laid a changeset over the model, or a plan beside what was built, reads that model through the mapping without running the engine itself. Nothing is stored. The mapped graph's response is typed in `docs/api-spec.yaml` (it was an untyped object), and the spec lists both mapping routes.
- **`codebase_tests` clusters the model's test case sketches and links them to what they test (#1312, #1448):** a
  codebase's tests reach the model as groups of a reviewable size, and none is dropped. The tool reads the test files the
  sketches' source references name, follows each case's calls through the file's imports to the elements sourced from
  that code, and suggests a coverage target per element (`testing.testcoveragetarget` composing its sketches and covering
  the element) and the `tests` links from each sketch to the elements its case exercises. A case that exercises nothing
  takes the subject its outermost `describe` points at; a suite or file with none is grouped by itself. It works on
  sketches extraction made earlier and on elements added since (`elements:` narrows to them), without running
  extraction again. Clusters and links are suggestions with evidence; `acceptClusters` and `acceptLinks` stage them as
  the agent's own decision, and a sketch another coverage target already composes stays there. Lists are pages with
  true totals, and what it could not read (calls on local variables, files that aren't JavaScript or TypeScript,
  sketches with no source file) is counted for the agent to check.
- **`viewer_link` hands the user a viewer link to anything (#1430):** one tool for the model, a layer, an element (with
  `show: neighbourhood` or `trace`), the C4 diagram focused on an element, a spec type, a relationship, an annotation
  thread or a changeset. Elements are named by dotted id, it needs no active changeset, and it starts the central
  process like `review_open`. The server instructions and the planning skills tell agents to link rather than describe.
  The viewer accepts the element, layer, spec type, changeset and diagram forms today; the `show`, `relationship` and
  `annotation` parameters, and a dotted id as the diagram's `node` and `scope`, are for the viewer to accept next.
- **The viewer server's `/api/annotations` routes take a `changeset` (#1493):** by id or name in the query, defaulting
  to the active changeset. A comment made in the viewer while a changeset is open is staged in it, its replies, updates
  and delete stay there, and `annotation.*` messages for a staged annotation carry the changeset's id. The server also
  watches staged annotations, so ones the agent stages through MCP reach the viewer. With no changeset active the routes
  write the base annotations as before.

- **`codebase_query` asks the code graph through the dr MCP server (#1343):** agents reach the code graph only through DR,
  never through the analyzer's own server, so the analyzer behind it stays replaceable. `cypher` runs a read-only graph
  query on the project's own index (the project name is resolved for you) and returns rows as arrays; `view: schema` lists
  the node labels and edge types the graph holds, with counts; `view: components` and `view: clusters` give the analyzer's
  component candidates and call-graph communities. Answers are pages (`limit`, `offset`) with the true total in `page.total`
  and the next offset, never cut off, and need a fresh index like `codebase_verify`. The server instructions, the
  `dr_codebase_memory` skill, the change-modeling tool table and the assess-eval runbook point agents to it.
- **Suggestion drift for `dr farm sync` and `codebase_verify` (#1601):** a full `dr analyzer classify` records a snapshot of what
  the cascade suggested for each symbol (Tier 0's rule outcome, Tier 1's band and type, a hash of the card) under
  `.dr/analyzers/<analyzer>/snapshots/`, and `dr analyzer classify`, `dr farm sync` and `codebase_verify` compare the two
  newest: the symbols whose suggested type moved, new ones and gone ones, and what differs besides the code (spec version,
  rules, Tier 1 answering in one run only). Probabi
