# Change Modeling with DR

_The design for using a DR changeset as the spec for a change. The vision and the reasons are in
[VISION.md](VISION.md); this document is the working design for the tools. Update it as tools land._

## The rule this design serves (2026-11-28)

**DR always interprets everything it uses as input through the configured coding agents.** A changeset is the spec for a change, and the as-built changeset that `codebase_extract` stages is a record of what the agent decided the code shows. Deterministic mappings from the codebase-memory (CBM) graph to the DR spec are **suggestions, never rules**: Tier 0 rules and the Tier 1 decision model give the agent evidence and suggestions on a card, and the agent decides ([#1492](https://github.com/tinkermonkey/documentation_robotics/issues/1492); [CLAUDE.md](../CLAUDE.md), "Founding rule"). What `codebase_verify` and `changeset_verify` cannot see or confirm is listed for the agent to check, not counted as missing or drift.

This follows the suggestion-and-confirm pattern of mixed-initiative interfaces (Horvitz, "Principles of Mixed-Initiative User Interfaces", CHI 1999: weigh the cost of a wrong guess, and use dialog to resolve uncertainty rather than act on it) and the human-in-the-loop designs that grew from it, with the coding agent in the place of the person at the keyboard. The tools gather and rank evidence; the agent, which can read the code and the spec side by side, decides.

**Where the code follows this.** Elements follow the rule since CLI 0.10.0 ([#1492](https://github.com/tinkermonkey/documentation_robotics/issues/1492)): an extraction stages an element only for an agent decision, and Tier 0, the node mapping and Tier 1 are suggestions on a card. Relationships, routes' `tests` links and deletes staged from evidence are the relationship side and change separately. Where the sections on [what `codebase_extract` stages](#what-codebase_extract-stages) and Tier 1 stage and hide modes say the tools stage elements without an agent, read them as describing the agent's decisions and the suggestions the cards carry.

## The loop

```text
Frame ─▶ Draft ─▶ Pressure-test ─▶ Review ─▶ Build ─▶ Verify ─▶ Land
  │        │            │              │         │        │        │
  │        │            │              │         │        │        └ changeset_commit when the human asks (git and the PR are the gate); or the viewer / CLI
  │        │            │              │         │        └ codebase_extract (since), then changeset_verify: plan vs the as-built changeset
  │        │            │              │         └ Claude builds from changeset_brief
  │        │            │              └ review_open (viewer overlay link), annotations, DrBot (on dr mcp)
  │        │            └ changeset_impact, changeset_brief (reach, gaps, intent), model_validate
  │        └ model_add / model_update / model_delete / relationship_add / relationship_delete / changeset_unstage
  └ changeset_create (activates), spec_type, model_search
```

A changeset stays staged from Frame to Land. The base model describes what is built; the changeset
describes what this change will build.

In Claude Code, `/dr-plan <change>`, or asking to "plan this change" with the `dr_change_planning`
skill installed, walks this loop. `dr claude install` installs both.

## Tools

All tools are on `dr mcp` (stdio and HTTP) and take an optional `rootPath`. A call
that writes, stages or indexes needs it when the repository has more than one worktree or the session's
folders are in different checkouts, and is refused without it (`writes` on each tool's definition says which calls those are). Mutation tools stage
into the active changeset when there is one and write the base model when there isn't, the same as
the CLI. Planning a change therefore always starts with `changeset_create`. In changeset-only mode
(`DR_CHANGESET_ONLY=true`, or `1`/`yes`/`on`, which DrBot sets unless the viewer is `--read-only`) a write with no active changeset,
that names none, is refused with a pointer to `changeset_create`. `project_init` and `project_upgrade` write outside
any changeset, so that mode refuses them outright.

**Which changeset is active.** One file names it: `.dr/active-changeset`, the changeset's id. It is
per-checkout state, so it lives in `.dr/` with the spec reference and the analyzer state, which
`dr init` and `dr upgrade` keep out of git. Until #1218 it was
`documentation-robotics/changesets/.active`, beside the changesets that are committed; that file is
still read when `.dr/` has no marker, and the next activate or deactivate moves it (delete it from
git if a project committed it). The marker counts only while it names a staged changeset: one
that names a changeset that has been committed, discarded or deleted since is no active changeset
on any surface (`Model.load`, the CLI, the MCP tools, the viewer), and writes then go to the base
model. `dr changeset status` says when such a marker is being ignored; `dr changeset deactivate`
removes it (#1218).

Changeset and model files are committed with the code, and dr writes them in its own layout, which
prettier would reformat on every commit; dr would then lay them out its own way again on its next
write (issue 1246). prettier's target is a project's code and documentation, not its DR folder. So
when the project uses prettier (a prettier config file, a `prettier` key or dependency in
`package.json`, or a prettier pre-commit hook, at the git repository root or the project root),
`project_init`, `project_upgrade` with `apply`, `dr init` and `dr upgrade` add
`documentation-robotics/` to that root's `.prettierignore` and say so (`prettierignore` in the
tools' results), in place of the changesets line dr 0.6.0 wrote. A model write also leaves a file
alone when its data would not change, whatever layout it is in, so a change to one element type's
file is not a diff across the layer. The same four say when a pre-commit hook would get in the way
of committing dr's files (`commitHooks` in the tools' results): a prettier hook whose `exclude`
does not cover the folder, which can fail a commit that holds only ignored files, and a
`check-added-large-files` hook that would refuse a large `changes.yaml`. They give the line to add
and leave the hook configuration to the user.

Status: _existing_ predates change modeling; _slice 1_ is the first slice of change-modeling tools;
_slice 2_ is the second (changeset CRUD, verify, DrBot on MCP); _gateway_ is the MCP gateway, which
lets the agent run every DR use case without the developer leaving the conversation; _gaps_ is accepted
gaps (#1026); _tier 1_ is Tier 1 in `codebase_extract` ([TIER1_DESIGN.md](analyzers/TIER1_DESIGN.md)).

| Stage         | Tool                                                         | Status       | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------- | ------------------------------------------------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start         | `project_status`                                             | gateway      | Where the repo stands with DR: model, spec version, changesets, code index, code changed since the model last did (git). Ends with the next step and its tool. The first call in a session. Also `dr project status` on the CLI (`--task plan\|review\|reconcile`, `--list`, `--limit`, `--offset`, `--model`): the same handler, and the answer is the tool's JSON with `nextStep.cli`, which says for each MCP tool the step names the CLI command that does the same thing, or that none does; the other calls the answer names are printed as commands too.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Onboard       | `project_init`                                               | gateway      | Create an empty model at the current spec version in the open folder, without prompts. Fails if it has a model; installs no integration files.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Upgrade       | `project_upgrade`                                            | gateway      | Preview moving the model to the spec this dr carries (version path, type renames, relationship rewrites, what it can't migrate, `dropRecord`: the staged changeset the dropped relationships would be recorded in, and `wouldOrphan`: the elements the migration's own dry-run relationships leave with no relationship or reference, by their new ids); `apply: true` runs it, writes that upgrade record when it dropped any (see [What an upgrade drops](#what-an-upgrade-drops)), lists the model files it wrote, added and removed (`filesModified`, `files`), and validates the base model with the warnings `dr validate` reports (orphans, missing source references); `force: true` with `apply` stamps an additive spec change. The preview also runs the migration on a copy and returns what it would write (`wouldWrite`: the model files, the changeset files, the validation errors left), the values it would derive for required attributes the new spec leaves empty (`derivedValues`) and the ones it has no value for (`unfilledRequired`), and what applying writes outside the model (`outsideModel`: spec reference, ignore-file lines; `modelOnly: true` skips all but the spec reference, and where git tracks files under `.dr/`, `outsideModel.specReferenceInGit` names the ones installing it rewrites, removes or adds); a generated README and layer reports from an earlier dr are listed as a `reports` action and removed (`model_reports` or `dr reports regenerate` writes them on request, #1748). On apply the derived values are staged in a plan changeset, `upgrade-fills-<spec version>`, for the user to review and land, never written to the base model. When git tracks files under `.dr/`, installing the spec reference still rewrites them, and `.gitignore` and git's index are left alone. Without `modelOnly` the result carries `gitignore.options`, and the user's choice comes back as `gitignore` (`untrack`, `keep-tracked`, `skip`). With a choice, `gitignore` also names what it replaces or takes out of git's index, and the files a replaced line hid that git would now show (`unignore`, `unignored` once applied). A `.git` git can't read stops the upgrade before anything is written. Long lists hold their first items beside the true count and say so (`shown`, `omitted`, `more`); `detail: "full"` returns every item.                                                                                                                                                                                                                                |
| Frame         | `changeset_create`                                           | slice 1      | Create a changeset from a name and the change's intent (`intent`, or `description`, the name it is stored under), and activate it in this checkout. The intent is markdown: see [The changeset's intent](#the-changesets-intent).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Frame         | `changeset_activate`                                         | slice 1      | Make an existing staged changeset the one mutations stage into.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Frame         | `changeset_deactivate`                                       | slice 1      | Stop staging; mutations write the base model again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Frame         | `changeset_update`                                           | slice 2      | Rename a changeset or change its intent (`intent` or `description`). Names stay unique. With `rebaseline: true` it re-baselines: the base as it is now becomes the changeset's base, and it returns what moved under it (see [Landing](#landing)). It edits the changeset, not its staged elements: to change a staged element, `model_update` it and name the changeset there.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Frame         | `changeset_list` / `changeset_show`                          | existing     | The staged changesets and which is active, every changeset counted by status (`status` lists the committed, the discarded or all); one changeset with its staged changes, one line each by default (`layers`, `types` and `operations` narrow them, `limit` and `offset` page them).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Orient        | `spec_type`                                                  | slice 1      | A node type's definition, attributes (required, enums), and the relationships the catalog allows to and from it. Without `type`: the layer's types with their required attributes and enum values, or, with `otherLayers`, `otherType`, `predicate`, `types`, `direction` or `relationships: true`, the relationships the catalog allows across the layer's types in one call. `type` also takes a dotted id (`product.feature`) without `layer`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Orient        | `model_search` / `model_show` / `model_trace` / `model_list` | existing     | Find and read elements. Inside a changeset they read the plan (slice 2): `model_show` lists relationships with a status, `model_search` gives a `changeStatus`, `model_trace` follows staged edges. `model_list` fits one result by default (id, name and the first sentence of the description per element, or counts by layer and type past 150 elements); `detail: "full"` returns whole elements. `model_list` with `orphans: true` lists only the elements with no relationship. `model_trace` and `dr trace` read which end depends on the other from the predicate: an element depends on what `serves`, `realizes`, `satisfies`, `delivers` or `supports` it, as on what it uses. `model_trace`'s `changedEdges` holds only the staged edges the trace walked. `model_search` matches id and name by default, descriptions and attribute values with `fields`, the query's words apart with `match`, closest first; `excludeLayers` and `excludeTypes` leave layers and types out. `base: true` (on all five model reads, `model_validate` and `model_trace` among them) reads the committed model while a changeset is active, so an element the plan deletes is still there; `model_trace` takes `layers` and `excludeLayers` to keep a hub's test sketches out of its lists. `model_show` with `ids` reads several elements in one call, a card each. Listings, searches and traces are paged with `limit` and `offset`, never cut off: `page` gives the true totals and `nextOffset`. `model_trace` answers compact by default (ten ids of each list, `predicates` and `summary` counting the rest, `more` naming the next call); `detail: "full"` gives 100 ids a page.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Draft         | `model_add` / `model_update` / `model_delete`                | existing     | Stage element changes. `model_add` takes a list too (`elements`, with `relationships` that may name them), staged in one write; each item is validated on its own and an invalid one is skipped and reported. `model_update` (`updates`) and `model_delete` (`ids`) take lists as well. A list, inline or in a JSON `file`, answers summary first: `total` and `counts` over the whole batch, then `causes`, every item that needs attention grouped by what is wrong, each with its true count and its items by position, up to `limit` items and causes (default 50); `notListed` and `causesTotal` count the rest, and `detail: "full"` returns every item (`verbose: true` is read as it). An element already as sent comes back `unchanged`, so a list can be sent again after a partial failure; `idNotes` says each id rule once. A `sourceFile` sent without `sourceProvenance` gets `manual` unless the element already references that file; `addSourceLocation` and `removeSourceLocation` change one location. A name too long for an id is stored under a cut, hashed one: a list maps each such name to its id (`shortenedIds`), and every tool reads the untruncated id (`layer.type.whole-kebab-name`) as the stored one, saying so in `argumentNotes`. An element the changeset already updates takes a further update into that one staged change (several an older version stacked are folded into one then). `model_add` places a product workflow step with `after` / `before`; a `flows-to` that would contradict a neighbouring step's accepted gap is left out, and `inserted.flowsTo.skipped` gives the calls that would add it. Writes aimed at a changeset that landed are refused, naming it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Draft         | `relationship_add`                                           | slice 1      | Stage relationships, validated against the catalog; works between elements that exist only in the changeset. Takes one or a list (`relationships`, inline or in a JSON `file`), the list staged in one write. It returns counts by status (staged, restored, unchanged, duplicate, invalid), `causes` as `model_add` does, and `readByName` (each end given by name and the id it was read as). A relationship already there is `unchanged`; a repeat within one list is a `duplicate`. A catalog refusal names the predicates allowed between the two types.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Draft         | `relationship_delete`                                        | slice 1      | Stage a relationship removal, or drop a relationship this changeset added. Takes a list too (`relationships: [{source, target, predicate?}]`), removed in one write, answering like `relationship_add`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Draft         | `gap_accept` / `gap_reopen`                                  | gaps         | Record on an element that a connection the catalog allows is deliberately absent, with the reason, or take that back (see [Accepted gaps](#accepted-gaps)). One gap, or a list (`gaps`) answered like the other lists. Staged in a changeset only, the active one or the one it names.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Draft         | `changeset_unstage`                                          | slice 2      | Drop the staged changes to one element, one staged relationship add or delete, or every staged relationship change at one end (`source` or `target` alone). Unstaging an add also drops the staged relationships to it. `changes: [...]` takes several of these in one call and one write, with a result per item.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Pressure-test | `changeset_impact`                                           | slice 1      | Walk the projected graph outward from every changed element; list the existing elements reached, by layer: their ids by default, with how each was reached and its source files in `detail: "full"`. Also `dr changeset impact [changeset]` on the CLI (`--from`, `--depth`, `--detail`, `--limit`, `--offset`, `--hub-threshold`, `--expand-hubs`, `--list`): the same handler, so a session without the dr MCP tools can pressure-test a plan.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Pressure-test | `changeset_overlaps`                                         | #1209        | Compare staged changesets with each other: each element or link two both change, with the drift report's reasons read as the later landing over the earlier, a severity, and for two updates of one element the fields each changed (merged at landing; a conflict only where both set a field differently). Suggests a landing order, which accounts for what the base already holds (see [Landing](#landing)); merges nothing. A changeset can declare `dependsOn` (#1292): its writes and reads resolve what the dependency stages, and it lands only after it. By default it compares this checkout's plans with the plans staged in the project's other worktrees (the set `changeset_create` counts as `siblingPlans`, and `project_status` lists with `list: "siblingPlans"`), leaving out plans that already landed; a name this checkout lacks is looked up there (#2409).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Merge         | `changeset_merge`                                            | #1421        | Carry another branch's model changes onto this checkout's model: reads the model at a ref, the merge base and here, stages what applies without a guess as a changeset (`stage: true`), lists overlaps (changed on both sides, removed against changed, a link to an element missing here, an element moved there and changed or moved here) and suggests pairings of the same code element under two ids (by type and source reference) for the agent to accept. Accepted gaps travel with the elements. Merges nothing for you; `notChecked` says what it didn't compare.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Pressure-test | `changeset_brief`                                            | slice 1      | The changeset as a spec: changes by layer with their connections, layers reached and not, gaps, intent trace, code touched, open annotations, drift. Compact by default; `detail: "full"` or `sections` for the rest. Also `dr changeset brief [changeset]` on the CLI (`--sections a,b`, `--layers`, `--types`, `--ids`, `--detail`, `--unwired`, `--since`, `--limit`, `--offset` and the rest): the same handler, and the answer is the tool's JSON; where it names the next call, it prints the command that makes it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Pressure-test | `model_validate`                                             | existing     | Validate the model (base + active changeset). With `layers`, as `dr validate --layers`: a relationship or reference whose other end lies outside the layers isn't validated, but is still an error when that end exists nowhere in the model. The default is a summary (`view`, `valid`, the errors whole, warnings counted by kind, layer and type); `warnings: ["<kind>"]` lists a kind, `orphans: true` reports orphans alone, `detail: "full"` returns every warning. Motivation, business and product elements are not asked for a source reference. `id-name-mismatch` and `uncomposed-sketch` also come with their first five and the fix. `model_stats` reports the same validity over the same view. The list a call returns (errors, the warnings named, orphans) is paged with `limit` and `offset`; `valid` and every count are of the whole model.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Review        | `review_open`                                                | gateway      | A link that opens a changeset (default the active one) on the graph in the viewer. Links into the farm's central DR process (`dr serve`), starting it when none runs; it keeps running after the session and exits after 24 hours with no browser tab, MCP session or DrBot turn and no request (`DR_VIEWER_IDLE_HOURS`). A process older than the CLI is replaced when nothing uses it; otherwise the result says so (`notice`) and `restart: true` replaces it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Review        | `viewer_link`                                                | gateway      | A link into the viewer to anything the agent is discussing, so it links instead of describing: `target` is `model` (default), `layer`, `element` (`show: neighbourhood` or `trace`), `diagram` (the C4 diagram at a `level`, focused on `element`), `spec_type`, `relationship`, `annotation` or `changeset`. Elements are named by dotted id. It needs no active changeset, and shares `review_open`'s central process, notice and `restart`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Review        | `annotation_*`                                               | existing     | Read and answer the human's comments on elements.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Build         | `changeset_brief`                                            | slice 1      | The same brief is the build's input.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Index         | `codebase_index`                                             | gateway      | Index the code with codebase-memory-mcp in the background. Returns the job: `state` (`running`, `done`, `failed`), `startedAt`, `finishedAt`, `error`, `progress` and `logPath`, and the index's `state`. With `wait` (seconds, at most 50) it blocks until the run ends or the wait does; without it, it returns at once. Start with `wait: 30`, then call it with `status: true, wait: 30` until the job ends. A call during a run returns that run; `force` stops it and starts over. Skips a fresh index unless `force`, after asking the analyzer whether it still holds the project; if it doesn't, the call indexes again and says why, and a status call reads not indexed (`unknown`, with the reason, when the analyzer can't be asked). Re-indexes uncommitted edits newer than the index without `force`. The run indexes the codebase root the server resolved. Selects an installed analyzer if none is, and says how to install codebase-memory-mcp when it is missing. The job is `.dr/analyzers/index-job.json`. With codebase-memory-mcp, each run keeps `/documentation-robotics/` and `/.dr/` out of the index with a `.cbmignore` at the codebase root (the analyzer takes no exclude argument). With none there, DR writes its own, hidden from git through the local exclude (`excludedBy`): nothing needs committing. A tracked `.cbmignore` is never edited; `ignoreFile.missing` lists the lines it lacks. An index of 0 nodes reads stale; a run that cannot read its counts fails. When the checkout opted in to Tier 1, the job goes on after the index with a `classifying` phase that fills Tier 1's answer cache (every Tier-0-undecided card, within the monthly cap; ledger source `index`; never stages or writes the model): `job.state` is `done` as soon as the index is, `job.progress.phase` is `classifying` and `job.tier1` has the fill's state (`running`, `done`, `stopped` at the cap or with the provider down, `cancelled`, `skipped`, `failed`), cards done of total, cost and estimate, and its summary at the end. A status poll with `wait` waits on a running fill; a newer or forced run stops it and fills from where it got to; `cancelFill: true` stops it without re-indexing; `tier1: false` skips it. While it runs, `codebase_extract`, `project_status` and `tier1_status` say Tier 1 is `warming`.                                                                                                                                                                                                                                                               |
| Tests         | `codebase_tests`                                             | #1312, #1448 | Group the test case sketches the model holds under coverage targets and suggest their `tests` links, from the test files the sketches come from (no extraction run is repeated). A cluster is a `testing.testcoveragetarget`: the production element the sketches' tests exercise (calls the file's imports lead to), else the one their outermost `describe` points at, else the suite or file; every sketch with a source file is in one, none is dropped. `elements` narrows to elements added since; `cluster` opens one cluster's members; `acceptClusters` and `acceptLinks` stage what the agent accepts. Lists are paged with true totals. JavaScript and TypeScript test files; the rest is counted in `notRead`. Suggestions, not verdicts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Query         | `codebase_query`                                             | #1343        | Ask the code graph through DR: the agent never reaches the analyzer's own server. `cypher` is a read-only graph query (routes, ADRs, file-to-file imports, callers, counts); `view: schema` lists the labels and edge types the graph holds with counts; `view: components` and `view: clusters` give the analyzer's component candidates and call-graph communities. Rows come back as arrays under `columns`, paged (`limit`, `offset`) with the true total in `page.total` and `page.nextOffset`; nothing is cut off (a page whose rows would pass 8 MB comes back shorter, and `more` says so). Needs an index: one stale only in some source files still answers, with a `warning` that names those files and the exact `codebase_index` call that refreshes it (rows from them may be out of date, and files added since are missing); no index, or one stale as a whole (no git HEAD, another analyzer's), refuses and names the call. What the graph shows is evidence to check against the code. Read-only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Verify        | `codebase_verify`                                            | gateway      | The code against the model, per layer (`layers`, default all four): HTTP routes against API operations, and an OpenAPI file's routes against the operations sourced to it; SQL tables against data-store collections; compose services, Kubernetes objects (a Secret as a configuration artifact), images and launched programs against technology elements, and system software sourced to a dependency manifest against what the manifest lists; test cases (JavaScript and TypeScript `it()` / `test()` calls included) and their `tests` relationships against the testing layer. `status` leads the result: each layer is `in_step` (all compared, nothing differs), `partial` (nothing differs, but not all compared, or code entries held out for a stale index; no threshold), `drifted`, or `not_checked` (nothing compared), with its coverage. Each layer: matched, in the code only, in the model only (each with its reason), not indexed (a parse gap, not drift), and `not_checked` by reason, with what would make each group checkable (`dr analyzer verify --json` lists everything). Over MCP every list is a page (`limit`, by default what fits 15 KB, a limit of the caller's up to 40 KB, and `offset`): `page.totals` gives true lengths, `page.nextOffset` the next offset, and `more` the call for it. A default answer that would give each list under 5 entries counts `matched`, `relationships.matched`, `ignored`, `relationships.ignored`, `relationships.accepted_gaps` and the `not_checked` ids without listing them (then the `tests` links to check and `test_files`, then `suggested_to_check_groups`), and `sections` lists them; a call with `sections` or `offset` does not repeat the first answer's explanation. Symbols `codebase_extract` recorded as not elements, or a kept rule (`extraction-rules.yaml`) excludes, are left out of "in the code only" and listed under the layer's `ignored` (a `tests` link under `relationships.ignored`; one an accepted gap covers is under `relationships.accepted_gaps`); `rejections` says where those decisions were read from (`.dr/`, which git ignores, so another checkout may differ), how many each layer applied, and any read error; `rules` counts them and names a `none` rule that needs `overrideTier0: true`. Needs a fresh index; without one, or mid-run, it points at `codebase_index`. With `sections: ["test_files"]`, a `test_files` row with suggested test cases carries `call`, the `codebase_extract` `decide` call that takes them as sketches, offered and never sent (`tests_to_check` has none). Read-only. |
| Extract       | `codebase_extract`                                           | gateway      | Run the extraction cascade on the indexed code and stage what differs from the model into an as-built changeset (default the staged one of the same range and plan, else `extract-<sha>`; created when a decision stages something, and the active changeset is never replaced). The project's rules (`documentation-robotics/extraction-rules.yaml`) and Tier-0 decisions are staged with their relationships; the rest come back for the agent, grouped and counted when there are more than a page, then as cards by `view` and page. `decide` takes decisions in bulk by a stated rule (`preview: true` for a count and a sample; `keep: true` records the rule in the project's file; when several cover a card, the one that names it wins, then the narrower; `ruleWarnings` says which suggestions each rule overrode; what the call staged beside an element of its type is listed once per file and set of neighbours in `decide.sameFile`), and `reject` records code that is not an element, by card, files or relationship. `since` limits it to files changed since a git ref: its cards are the symbols the range changed, and with a plan active `planCoverage` lists the planned elements with no as-built element yet (a compact answer to a call that decides or accepts counts them, and `list: "planCoverage"` lists them); a `view`, `list`, `page` or `reject` of cards that names `since` is of a run of that range, or is refused naming the runs there are (#2927). Every shortened list gives its total and the call for the rest. Indexes first when the index is missing or stale, within its budget (`index.indexedFirst` says why and how long; `autoIndex: false` refuses instead). Never writes the base model or commits. When the checkout opted in to Tier 1, cards carry its suggestion and `acceptTier1: true` stages the accept band; staged adds and relationships carry `origin`. See [What `codebase_extract` stages](#what-codebase_extract-stages).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Extract       | `tier1_status`                                               | tier 1       | Whether Tier 1 (the opt-in decision model `codebase_extract` asks) is on for this checkout and why not, its provider and model, where each key comes from (never its value), this month's spend against the cap and by source, and its cache. `probe: true` sends the probe (one synthetic card, no project code) and records its cost. Never writes `tier1.json`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Verify        | `changeset_verify`                                           | slice 2      | Compare the plan with what was built: an as-built changeset, or the base model. With no `against`, the plan's only staged as-built record is used and the notes say so; with several the call is refused, naming them. Also `dr changeset verify` on the CLI.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Abandon       | `changeset_discard`                                          | slice 2      | Abandon a changeset. It deletes the staged changes for good, so it needs the changeset named explicitly (id or name) and `confirm: true`. No record is kept: its folder is removed. It waits for a staged change being written into it, and is refused while the changeset is being landed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Land          | `changeset_commit`, `changeset_commit_preview`               | gateway      | Commit a named staged changeset (active or not) to the base model, when the human asks (git and the PR are the gate: no dialog, no token); `changesets: [...]` lands several in order. Also the viewer's Apply and `dr changeset commit`. See [Landing](#landing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

### Writing back a source reference

`model_add` and `model_update` take the `source_reference` block that `model_show` and
`changeset_show` return, with all its locations
([#2630](https://github.com/tinkermonkey/documentation_robotics/issues/2630)):
`{provenance, locations: [{file, symbol?}], repository?: {url, commit}}`. Its locations replace the
element's. A provenance or repository it leaves out is settled as for `sourceFile`, and a block with no
`locations` keeps the element's. The flat `source*` fields may stand beside it; one that says
something the block doesn't is refused, naming both. `addSourceLocation` and `removeSourceLocation`
don't go with it, and `clearSourceReference` is still how a reference is removed.

### Writing to a changeset that isn't active

`model_add`, `model_update`, `model_delete`, `relationship_add`, `relationship_delete`, `gap_accept`,
`gap_reopen` and `codebase_tests` take an optional `changeset`, an id or a name
([#2249](https://github.com/tinkermonkey/documentation_robotics/issues/2249)). The call stages into that
changeset and answers with its name; the active changeset stays as it was, also when the call fails.
It validates against the model as the named changeset (and those it depends on) leaves it: an element
staged only there can be linked, and one staged only in the active plan can't. Without `changeset`, a
write goes to the active changeset, or to the base model when none is active.

An exact id wins, then an exact name. The write is refused, and nothing is staged, when no changeset
has the name (the refusal lists the staged ones; a write never creates a changeset), when several have
it (with their ids), and when the changeset is landed, discarded, a record kept beside a landed plan or
an upgrade record. `rootPath` still says which checkout the call is for.

A name is unique when a changeset is created, renamed or imported (`dr changeset import` saves a
taken name under the next free suffix, `name-2`), but two branches that each made one, merged,
leave two with one name. Every tool, `dr changeset` command and viewer action that acts on a changeset
by name then refuses it, listing each one's id and status, and changes nothing. An id always works.
`changeset_update` with the id and a new `name` ends the sharing (a landed changeset keeps its name).

### The changeset's intent

A changeset's description is its intent: what the change is for, what it covers and what done
looks like. Reviewers read it first, in the viewer and in the brief. It is markdown (CommonMark,
GitHub flavoured: lists, code spans, emphasis, links, short headings; no raw HTML, which readers
may strip), so plain text is valid too. `changeset_create` and `changeset_update` take it as
`intent` (`description`, the name the changeset stores it under, is accepted too; a call that gives
both with different values is refused), and `dr changeset create` as `--intent` (or
`--description`). `metadata.yaml` keeps its line breaks in a block scalar, and `changeset_brief`,
`changeset_show`, the viewer API (`docs/api-spec.yaml`) and `dr changeset show` return it as
written; `dr changeset list` shows its first line. A short shape:

```markdown
One or two sentences: what the change is for.

**In scope**

- `product.feature.order-export`, and the services that realize it
- the export endpoint and its response schema

**Done when** an order can be exported as CSV, and the export endpoint is in the API layer.
```

Which changeset is active is per checkout: the marker is `.dr/active-changeset`, which git
ignores, so the active plan is not shared through git. Someone who checks out a PR's branch finds
its plan staged, not active: `dr changeset show <name>` or `changeset_brief` with `changeset`
reads it, `review_open` opens it, and `project_status` with `task: "review"` points at it. Before
the marker moved there it was `documentation-robotics/changesets/.active`, which git tracked;
`project_status` reports one still on disk or in git (`changesets.legacyMarker`), and once
`.dr/` has a marker (an empty one means none) the old file is never read.

### What a changeset is for

Every changeset declares its purpose when it is made, in its `metadata.yaml` (committed with the
changeset), apart from `origin.kind`, which says who made it. The purpose decides what can happen
to it:

| Purpose          | Made by                                                                                                        | What happens to it                                                                                                                                                                      |
| ---------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan`           | `changeset_create`, `dr changeset create`                                                                      | Lands with the code.                                                                                                                                                                    |
| `chat`           | DrBot (`changeset_create` or `dr` under `dr visualize`)                                                        | Lands after review.                                                                                                                                                                     |
| `bootstrap`      | `codebase_extract` without `since`                                                                             | Lands, and reconciles code drift.                                                                                                                                                       |
| `reconcile`      | `codebase_extract` with `since` equal to the model's reconciled commit, no plan active                         | Lands, and reconciles code drift.                                                                                                                                                       |
| `verification`   | `codebase_extract` with `since` while a plan is active (verify mode), or any other `since` with no plan active | Never lands. `changeset_verify` compares the plan with it; then it is discarded, or kept as a record: staged until its plan lands, then `recorded`, and committed to git with the plan. |
| `upgrade-record` | `dr upgrade`, `project_upgrade` with `apply`, when the migration drops relationships                           | Never lands. It lists the relationships a spec migration dropped; the user restores what still applies by hand, then discards it.                                                       |

- With `since` and no plan active, `codebase_extract` picks the purpose by rule: a `since` that is
  the manifest's `reconciled` code commit (`project_status` `codeDrift.reconciledBy.codeCommit`, or
  `codeDrift.countedFrom.sha` when that is the same commit, as it is in the compact answer)
  makes a `reconcile`, any other `since` a `verification` record. The result's `purposeNote` says
  which, and for a verification record which plan it verifies (the one staged plan) or that it
  found none. An explicit `purpose: "reconcile"` or `"verification"` overrides the rule, with or
  without a plan active. A verification record never lands, so a `since` run can't stamp
  `reconciled` unless it is a reconcile.
- A verification record also carries the plan it verifies (`verifies`, the plan's changeset id)
  and what its extraction read (`scope: {since, codeCommit}`, and `limitedTo` when [limited by
  files](#what-codebase_extract-stages)).
- The changeset `codebase_extract` asks the agent to create for its waiting cards (a run that
  staged nothing) declares the run's purpose when `changeset_create` makes it. `codebase_extract`
  never changes a plan's purpose: `changeset: <a plan>` is refused (a preview too), and the refusal
  says to pass the plan as `plan` with `since`, and a changeset name that doesn't exist yet. An empty
  changeset that says as-built in its name or description, and one a run made, are still the run's.
- A changeset made before purposes were declared has its purpose inferred: from extraction's record
  under `.dr/analyzers/extract/` (its `since`, and the plan active before it), the waiting cards
  under its name, or the description `codebase_extract` writes; else `chat` for DrBot's, else
  `plan` (`cli/src/core/changeset-purpose.ts`).
- `changeset_list`, `changeset_show`, `project_status` and the viewer API
  (`GET /api/changesets`, `GET /api/changesets/:id`) report each changeset's `purpose`, and
  `actions`: the moves its state allows. A staged changeset offers `commit` and `discard`, a
  record (a verification record or an upgrade record) only `discard`, a `recorded` one `discard`,
  and a committed or discarded one nothing.
- **A verification record's lifecycle.** It is staged while its plan is. Landing the plan (the
  CLI, `changeset_commit` or the viewer's Apply) moves the records that name it (`verifies`) to
  the status `recorded`: kept, committed to git with the plan, and no longer staged work. There is
  no tool for this; it is part of the landing. `recorded` is a status, like `committed`, not a
  purpose. `changeset_list` lists staged changesets by default and counts `recorded` ones
  (`status: "recorded"` lists them), `project_status` counts them apart from the staged ones (so
  its `nextStep` never asks about one), and the viewer API reports `status: "recorded"` with
  `actions: ["discard"]`. Discarding a record stays an explicit move (`changeset_discard` with
  `confirm: true`). A record made before this, or one whose plan landed before it, stays staged and
  reads as it did.
- **A record that names no plan** (`codebase_extract` with `since` and no plan active) is tied to a
  plan by what the branch adds to `changesets/` since it left the base branch (#2625,
  `cli/src/core/branch-changes.ts`): landing a plan the branch added, with no other plan on it,
  writes `verifies` into the record and marks it recorded with the rest. Otherwise (more than one
  plan, or a plan the base branch already had) the landing names the record and the call that ties
  it (`changeset_verify` with that plan and the record), which ties it when it finds something of the
  plan in it. Only a landing infers the tie: a verify ties only the record it was given. Outside git
  nothing is tied by itself, and a record that stays untied stays staged until discarded.
- The viewer API reports base drift on the same two endpoints, with no commit attempt (`drift`,
  from `cli/src/core/changeset-drift-status.ts`), so the viewer can show it before Apply. Its
  `state` is `none`, `content-free` (the base changed, as when another changeset lands, but it
  overlaps none of this one's staged changes), `drifted` (the base overlaps a staged change, or
  there is no base index to tell), `not-applicable` (a verification record or an upgrade record,
  which never lands, or a changeset that is no longer staged) or `unknown` (no base snapshot, or
  the check failed). `blocksCommit` is true only for `drifted`: it is the check the commit makes
  (`StagingAreaManager.detectDrift`), so it is true exactly when Apply would be refused for drift.
  `GET /api/changesets/:id` adds what changed when the hash did: the staged changes the base now
  overlaps and the elements and relationships added, removed or changed in the base, with their
  layers (`describeDrift`, as in `changeset_brief`).
- `StagingAreaManager.commit` refuses a verification record, so the CLI,
  `changeset_commit` (and its preview) and the viewer's Apply (409) all refuse it the same way. The
  refusal names the plan and says what to do: land the plan; keep or discard the record; to
  reconcile drift, extract without a plan active.
- An upgrade record is refused the same way, on the same three surfaces. Its refusal says how to
  restore a dropped relationship and to discard the record when done.

### The spec a model declares

A model is checked against the spec its manifest declares (`spec_version`), not only against the
catalog dr carries (#1411). Staging (`relationship_add`, `model_add`, `model_update`, `dr add`,
`dr relationship add`) refuses a type or relationship type that only a later spec has, and
`model_validate`, `dr validate` and `changeset_commit_preview` report one already in the model as
an error, naming the model's version, the version that has it and `project_upgrade`. What each
released spec had is in `cli/src/core/spec-catalog-history.ts`, generated from the released
catalogs in git by `cli/scripts/generate-spec-catalog-history.ts` (run it after a spec release; a
unit test fails until it is). Release preflight runs it with `--release-check`, which fails while
`spec/dist` differs from the catalog tagged for `spec/VERSION`: a changed catalog ships under a new
spec version. A manifest with no `spec_version` is read as 0.6.0 but declares nothing, so a gap
against it is a warning naming `project_upgrade`, and `project_upgrade` migrates it from 0.6.0.

When the model is behind, `project_status` (`spec.migration.kind`) and `project_upgrade`'s preview
(`migration.kind`) say `manifest-only` when the migration writes nothing in the model but
`spec_version` in the manifest, as an additive spec release does (#1435). The preview reads it off
its rehearsal of the model; `project_status` off the steps (`stampsOnly` in
`cli/src/core/migration-registry.ts`).

A layer's element files are written per entry, in id order (#2286, #2118). In a file whose
entries are in key order, and in a new file, a new element goes in its place by key, so two
branches that add different elements to one layer change different places in the file and merge.
A file not yet in order (an earlier dr added entries at the end) is edited in place: a landing
rewrites only the entries it changes, drops the ones it deletes and appends the ones it adds, and
every other entry keeps its bytes, long strings folded at 80 columns included. A landing does not
re-lay out or reorder a whole file. The exception is a file dr can't cut into one block per entry
(a YAML anchor shared between entries, a second document): dr writes it whole, as before, and warns
with the file's name. `project_upgrade` with `relayout: true` (`dr upgrade
--relayout`) does that, as a step of its own to commit apart: it sorts each file's entries and lays
them out as dr writes them, data unchanged (#1439). Without it an upgrade only counts the files
(`relayout`, with `unsorted` for the ones out of order), and `project_status` says how many are not
in id order (`model.layout`). `dr upgrade --relayout-only` (`relayoutOnly: true`) does the sort and
nothing else, so a model with a spec migration pending can be laid out first and the migration
reviewed as a diff of its own (#2346).

### What an upgrade drops

A spec migration rewrites the relationships whose type the catalog retired
(`cli/src/core/relationship-migration.ts`, from the generated table
`relationship-migration-table.ts`). A retired type with a replacement is rewritten, with source
and target swapped when the replacement runs the other way. A retired type with none is dropped:
the relationship is removed from `relationships.yaml`, and a staged add of it is removed from its
changeset.

- **The record.** When an upgrade drops anything, it writes one staged changeset,
  `upgrade-drops-<spec version>` (`-2`, `-3` when that name is taken), with purpose
  `upgrade-record` and `origin.kind: upgrade` (`cli/src/core/upgrade-drop-record.ts`). Each dropped
  relationship is one staged relationship delete: `before` holds the relationship as it was
  recorded, properties included, and the change's `origin` (`by: upgrade`) names the retired type
  and the change record that retired it (`rule: api.operation.delivers.api.response retired by
cs-177ff609-...`). A staged add the upgrade removed from another changeset is recorded the same
  way, its `rule` naming that changeset. A run that drops nothing writes no changeset, so a second
  run writes no second one.
- **Routes.** The record's description counts the drops by type and lists, for each type, the
  relationship types the catalog still has between the same two element types, in either
  direction (`api.operation --[references]--> api.tag (ends swapped)`), or says it has none. They
  are candidates, not replacements: whether one says what the dropped relationship said is the
  reader's call. `dr upgrade --dry-run` prints the same list and the name of the changeset it would
  write; `project_upgrade` returns both as `dropRecord` (`changeset`, `relationships`, `routes`),
  in the preview and in the applied result.
- **`--model-only`.** The upgrade then writes inside `documentation-robotics/model/` and the
  `.dr/` spec reference only (where git tracks files there, the plan names each one it changes): no record
  changeset, no fills changeset, no `.gitattributes` or merge driver, and the generated README and
  `reports/` are left alone (the dry run lists them as left alone). The drops and rewrites are
  listed in the output instead of recorded (#2345).
- **Every change is listed.** The dry run and the run print one line per relationship the migration
  rewrites (`rewritten <old> to <new>`, with the catalog rule), drops as a duplicate of one it
  keeps, or drops with no replacement, so the counts before and after reconcile (#2346).
- **It never lands.** `actions` is `discard` only, base drift is `not-applicable`, and it cannot be
  made active: `dr changeset activate` and `changeset_activate` refuse it, so nothing is staged
  into a changeset that could never land. Later migrations leave it alone, and the upgrade does not re-baseline it. If its
  deletes were applied all the same (by a dr older than the purpose, which reads it as a plan),
  they would find nothing to delete: the model no longer has those relationships.
- **Restoring.** Add a relationship of a type the catalog has now, in a changeset of your own
  (`relationship_add`, `dr relationship add`), then discard the record. The upgrade never does this
  itself: a replacement is wired into the migration only after a Context Studio proposal adds the
  type to the catalog, through a `replace-dropped` action in a change record under
  `cli/scripts/spec-enrich/data/` (see `cli/scripts/generate-relationship-migration.ts`).

The 0.16.0 step changes application interfaces too: REST and HTTPS become HTTP, and a protocol that
says the kind of channel sets `interfaceType`. HTTP, HTTPS and REST don't, so such an interface with no
`interfaceType` keeps none: read the code and set it where you can tell. Every interface changed or
left for review is listed (#2453).

### Landing

`changeset_commit` lands a plan from the conversation when the user asks. Git and the pull request
are the gate (`motivation.requirement.landing-a-change-needs-a-humans-confirmation`, decided
2026-11-26 in #1419, reversing the earlier "always elicit" ruling): the landing's files go into the
PR, and a person approves the landed model there. There is no confirmation dialog, no token and no
permission-prompt flag. The token's hour ran while the person was still reading the prompt that was
supposed to confirm it, and git already shows everything that changed.

- `changeset_commit` takes `changeset`, or `changesets: [...]` to land several in order (#1256). It
  stops at the first refusal: the ones before it stay landed, and the result's `status` is
  `stopped`, with `stoppedAt` and `notAttempted`. Each changeset is checked against the base as the
  ones before it left it, so its drift and overlaps include what the earlier ones landed. Several
  changesets give one result: a `summary` line for each (its counts and overlaps) and each landing's
  full result in `landed`. One changeset gives that landing's result alone.
- The order suggested for several changesets (`changeset_overlaps`, and the landing's `overlaps` when
  it differs from the order asked) puts dependencies first, an element's adder before what links to it
  and a delete last. It reads the base too (#2338): an element the base already holds is no reason to
  land its adder first, since that add is skipped. Where either order lands and neither changeset depends
  on the other, it prefers, strongest first: the changeset that lands an element whole (deletes and adds
  it again); the only one with a source reference, where both add an element differently or where two
  updates of one are refused in both orders; then the order in which two updates merge.
- The result names the paths to commit (#1367): `filesToCommit` lists the model files the landing
  wrote, `manifest.yaml`, and each changeset's own folder under `documentation-robotics/changesets/`,
  which git doesn't track yet. `landedOn` names the branch.
  `dr changeset commit`, `dr changeset apply` and the viewer's Apply (in its response) name the same
  files. `project_status` warns
  (`changesets.untracked`) when a committed or recorded changeset's folder is untracked, or a landing
  record in `model/landings/` is not committed (untracked, staged or changed).
- Only an upgrade moves the `changeset_history` an older dr wrote into `manifest.yaml` out to
  landing files (#2324): a landing leaves it where it is and writes only its own record. The upgrade
  says to commit the files it wrote with the manifest.
- `changeset_commit_preview` is the read-only dry run: validation and the same summary (intent,
  counts, layers, drift, warnings) and `filesToCommit`, with nothing written and no token.
- A landing warns when the base branch changed, since this branch left it, what the plan changes,
  in a way that will conflict when the two meet (#2349, `cli/src/core/branch-model-changes.ts`): a
  field both changed to different values, an element or link one side removed and the other edited,
  or one both added differently. It reads the local base branch (fetch first to see what landed
  since), so merge it into the branch and bring the plan up to date before landing. `project_status`
  says it for the active plan (`changesets.baseConflicts`). A relayout or other edits to the same
  file don't warn: the merge driver merges those by element (see below). GitHub's merge button runs
  no custom driver, so this says nothing about what a merge there does by line.
- After a landing, a merge can bring in model text written without it (#2634).
  `project_status` then says the landing is not the last model change
  (`changesets.landedOnBranch.mergedAfter`), and lists the names, descriptions and attributes those
  merges brought that name an element the plan deleted, by its id or its name, and still do. It is
  a list to read, not drift: a name can be an ordinary word, and text can name what is gone on
  purpose.
- A landing names what it leaves unlinked or misnamed (#2382, #2443,
  `cli/src/core/landing-left-behind.ts`): the elements the changeset renames without moving the id,
  and the test case sketches it adds that no `testing.testcoveragetarget` composes, each a count, the
  first five and the call that fixes it. `changeset_commit` and its preview, `dr changeset commit`
  and the viewer's Apply all say it. `model_validate` and `dr validate` warn about every one in the
  model (`id-name-mismatch`, `uncomposed-sketch`). An id an earlier naming rule gave does not count
  (`idTheNameGives`, `cli/src/utils/id-generator.ts`), and neither does a sketch that accepts having
  no coverage target (`gap_accept`). Warnings only: the agent or the user decides.
- A landing says what it was checked against (#2432, `cli/src/core/verify-note.ts`).
  `changeset_verify` notes each verify of a staged plan in the plan's folder, `last-verify.yaml`:
  what it was compared with (`against`), when this result was first found (`at`, and the code's
  `commit` then; a verify that finds the same leaves the file as it is, #2864), a hash of each element
  and link it judged (`judged`), then `built`, `missing` and `unverifiable` (with
  `notFoundInBuild`, how many of those are links the build doesn't show), or `failed`. It is
  written for a verify against an as-built record, against the base with `extracted: true`, or
  against the code. A compare with the base as it was before the build, a compare with another plan
  and a verify in a read-only chat are not noted. A landing whose branch changes code warns when the
  plan has no note, when the last verify failed or found nothing of what it could see, when elements
  or links were staged after it, or when the note can't be read, and names the calls. It never
  refuses. A branch that changes only the model, changesets and Markdown is not warned; on the base
  branch itself, or outside git, that can't be told, so it is. `verifiedWith` in the result is the
  note a landing went through on, and the viewer's Apply carries the warnings in its response. A part
  of a plan carries the plan's note, named as the plan's (`of`). The warning that a record was read
  before the branch's later commits judges the plan's latest record only.
- It refuses, and writes nothing, in changeset-only mode (DrBot), where no person is in the
  conversation (the viewer's Apply is the route there); for a verification record or an upgrade
  record, which are never landed; and on a validation error the changeset introduces.
- Drift does not refuse a landing, with one exception (#2072): an update to an element the base
  edited after the plan was staged lands by merging only the fields the plan changed (from its
  `before` to its `after`) onto the base's element, field by field: each top-level key of the element
  (name, description, type, source reference, ...) and each key of `attributes` on its own; a value
  below that is one field. It is refused, before anything is written, only when both sides changed
  the same field to different values; the refusal names the element and the fields with both values, and
  neither `force` nor a yes lands it. `onConflict: "keep-base"` does (#2337): below. Or read the element as the base has it (`model_show` with `base: true`), then send each
  named field again (`model_update`, or `dr update`) with the value that should stand, the plan's own
  included. Accepted gaps are settled by `gap_accept` or `gap_reopen`, which change only their own entry of the
  base's list (accept the same gap again with another reason; to take the same one back again, accept it, then reopen it, or, when the plan
  adds that connection, unstage the element's change and make it again). An element with a conflict is not renamed until it is settled. Send a field whole: `description`, not `descriptionPatch`, and for a source reference
  `sourceFile` or `clearSourceReference` (a location added or removed, or a symbol or provenance alone,
  is made on the plan's value and leaves the conflict). A field sent again that conflicts is read as changed from the base's present value; the
  plan's other changes and the base's other edits are untouched, and the answer's `resolvedConflicts`
  holds the base value it now lands over (in a list's answer, on each item concerned, a long value, or any in a very
  large list, as `baseBytes` with the `model_show` call that reads it). An update that recorded no `before` has nothing
  to merge against and lands whole; the next update of that element gives it the base's element as its `before` (#2765).
  Several updates of one element that an older version stacked are read as the one update they amount to, by the landing
  and by the views, before a write folds them.
  The changeset's view (`model_show`, the brief, `changeset_show`) shows the element this same merge leaves, so what it
  shows is what lands (#2732): a field the plan never changed shows the base's present value, and the
  value the plan first found, written over a newer base value, lands (`resolvedConflicts` holds the base's). A value that is
  neither is shown and then refused at the landing until it is sent again, as above. One case can't be
  told apart: a field the plan changed and set back before the base moved reads as untouched, and the base's value stays.
  So the preview and the landing name each field that stays the base's with the value kept and the one the plan holds
  (`kept`), and how to land the plan's: send the field with that value before the landing.
- Every staged change of an element says which one it was made on: `madeOn` in `changes.yaml` (#2775, #2866). An add, an edit or a delete has the stored id (UUID) alone, as the name
  the element had is in `before` (in `after` for an add). An element whose model file gives no stored id has one made from its dotted id. The change a rename stages has the whole
  element, as the plan found it at its old id. So the landing never has to work out from names which element a change is of. It is refused, naming both, where the base can't say it: two
  elements of the base have one stored id, or a 0.25.0 dr landed a swap in the base and left the stored ids at the old places, and the element there has another name than the plan found.
- An element can take the id of one the plan deletes: the plan deletes A and renames B to A's id (`model_update` with `newId`). On an update whose `before` is another
  element (their stored ids differ), the element at that id is replaced, and the one that takes the id lands whole. An element that is renamed, onto a taken id or a free one, keeps its own
  stored id (UUID) when it lands, so a later landing, and a plan that depends on this one, can tell which element the base has (it gets another while the model still holds it
  under its old id too, or when its model file gave it none: no two elements have one stored id); a relationship that named the replaced element by its UUID names the id instead. Once the base has the one that took the id (a slice of
  the plan landed it), the update is an edit of it, compared with `madeOn`, and merged or refused as any other. `changeset_show` marks the update
  `(another element takes this id)`. Undoing the rename puts the element back with the base's edits to it. An older dr (0.25.0)
  reads a changeset with `madeOn` without it, and one that writes to the changeset drops it from every change: the update then merges as an edit there.
  A change an older dr staged keeps having no `madeOn` when this one edits it again, unless the plan still shows which element it is.
- A plan holds the changes made to links, and works out what its deletes and renames do to them (#2866). A link is known by the elements at its ends (their stored
  ids) and its predicate. So a rename changes no link: every link of the element goes along, one the base makes or changes after the rename included. A delete
  takes the links its element has when the plan lands. The view, the validation and the landing all read this from the base as it is now, so what the view shows is what lands.
  - A staged link says which elements it was made on: its `madeOn` holds, for each end (`source`, `target`) that is an element, the stored id, the name,
    where the plan moves the element the `path` it had, and `added` where the element is one this plan, or one it depends on, adds.
  - A link's properties change by `relationship_delete` and then `relationship_add` with the new ones: both changes are staged. Added with the properties it
    had, or with none named, the link is restored with the base's properties, the answer's `status` is `restored`, and nothing is left staged.
  - Deleting an element takes the plan's own adds and changes of its links off the plan. A removal made on purpose stays staged, also once the delete is unstaged.
  - Unstaging an element takes back its own changes, and the links of an element the plan itself adds. Every other link comes back as it was, because nothing had removed
    it; a change the plan made to a link stays. Naming a link (`source`, `target`, `predicate`) takes back the plan's change to that link. One that is there or gone only because of a delete or a
    rename has no change of its own to unstage: unstage the delete or the rename.
  - `keepRelationships` on an unstaged delete keeps its links away: the removals that came with the delete stay, as the plan's own. Without it they come back. A change the plan made to one of those links itself stays as it made it. On an add it keeps the plan's links at the id, which need an element there: the base's, or one staged again.
  - A rename is staged at two ids. Unstaging one of them takes back what is staged there, and the answer says which half stays and gives the call that takes it back too.
    With the change that takes the element from its old id unstaged, it is shown at both: a call is then on the one at the id it names and leaves the other as it is, and the landing is refused while it would be at both.
  - A call at an id takes nothing of another element that had it (#2866). A link change of an element the base has deleted since stays staged, whatever is at the id now, and the landing names it: unstage it by `source` and `target`.
    It follows the element once that is made again under its id and name, by the base or the plan, also where another had the id meanwhile: the plan links A, the base deletes A and gives its id to C, the plan deletes C there and adds A again, and the new A has the link.
    Where the plan deletes an element and gives its id to another, and the base has moved the first, a call that would drop that delete is refused and names both.
  - `changes.yaml` also holds a link change for each link a delete or a rename moves or takes away, marked `implied: true`, because an older dr lands a plan change by change. They are
    nobody's change: this version works out what follows afresh and never reads them as a change someone made, so two copies after a `git merge` do no harm. They are written with the delete or the rename, and stay as they are until a
    write moves the element again or undoes it. `changeset_show` lists them.
- A landing of element changes is refused, whatever `onConflict` says, and writes nothing, where it is seen to put an edit on an element it was not made to,
  or to lose an element, or an edit the base made to one, with a move or a replacement (#2775). That is when:
  - the plan edits or deletes an element the base has moved to another id, or whose id the base has given to another. The stored ids tell, with the name or the place the first one has now: an
    element the base deleted and made again under the same name since the change was staged counts as the same one for an edit, unless nothing says when it was made. A delete of it is refused, since it would take out the new one.
    So is a delete staged at an id the plan had edited another element at, once the base has that other one back there (#2866).
  - the plan deletes an element, and the one at its id has another name now, also where the base only renamed it (#2866): a replacement landed by a 0.25.0 dr leaves the replaced one's stored id there, so the id can't tell the two cases apart. Unstage the delete, and stage it again if it is still meant.
  - the plan deletes an element and gives its id to another, and the base has moved the first away and given its id to the same one (#2866). The delete would be lost: unstage both, and delete the element where it is now.
  - the plan edits an element and renames it, and the base has given it the same new id (#2866). The edit, a new name included, would be lost: unstage both, and edit the element there.
  - the plan renames an element the base has deleted: landing would bring it back (#2866). The refusal gives the call that takes the rename back.
  - the plan adds an element, and the base has moved one it already had to that id, of the same name or not (#2866). Where the base has made a new one there of that name, the add is skipped and the base's stays. With the same name,
    the plan's `base-index.json` tells the two apart; it is committed with the plan, so another clone tells them apart too. Where the file is missing, or the plan was re-baselined after the add was staged, the add is skipped in both cases.
    An element another branch made before the plan, which a merge brought in since, reads the same as a moved one: that add is refused too, and the refusal names both possibilities.
    The same holds for an element the plan made at an id it had freed, once the change that freed it is unstaged.
  - the plan edits an element the base has deleted. The edit was counted as `failed`, and the rest landed without it. An edit the plan's own delete follows is no loss, and neither is
    deleting what the base has deleted: both land.
  - the plan moves an element (a swap, a rename onto a taken id or to a free one) that the base has edited since or moved to a third id, or
    moves it to an id the base gave to another element, whatever that one is called. A rename staged before 0.26.0 is known only by the name and creation
    time its delete shares with the element at the new id: one that also changed the name is not seen, and the base's edit goes with the old id. Nor is a
    rename to a free id that a 0.25.0 dr landed in the base, which gave the element another stored id: the model then has it at both ids.
  - the plan gives an element's id to another, and the base has edited the first since. A plain delete, which gives the id to none, lands over
    such an edit and names it.
  - the plan gives an element's id to another, one it makes included, and the base has since deleted the first or moved it away: nothing is left at the id to replace.
  - the plan gives the id to another element, and the base's could be either of the two or a third. So it is when a 0.25.0 dr landed a
    replacement, which left the element the replaced one's stored id, or when the update was staged before 0.26.0 and has no `madeOn`, its two sides
    were created at different times and the base edited the element since. So it is too where the base gave the element at the id the name that the plan leaves there, and the two read the same otherwise.
  - the plan and the base both changed one link, in different ways (a removal is a change), or both made it with other properties and the plan moves it (#2866). Links are compared three ways,
    properties included: what the plan first found, what it leaves, and what the base has now. Where only one side changed the link, its change stands. A link both sides add stays as the base has it, and
    the drift says when the plan's properties are others.
  - the plan makes or changes a link of an element that is gone: the base has deleted it, or given its id to another, which the link was not made on (#2866). A link made on an
    element that is gone is taken to be on the one of the same id and name there now, if that was made since. If the link's end is marked `added`, it is also taken to be on one another plan
    landed there first, so long as nothing has been done to that element since it was made. Once that one was edited the landing is refused: unstage the link and add it again.
  - the plan gives a link other properties, an older dr has dropped the record of its elements, and nothing shows that its ids still have them (#2866). The plan's `base-index.json` shows it where
    the element's content is as it was when the plan was made, or where it was edited but every other element of its type is as it was. Unstage the link's change and make it again.
  - the plan adds or removes a link, an older dr has staged that or dropped its record, and the base has since given the id it names to another element (#2866). The link reads the same whether it was staged
    before that or after. A changeset this one depends on counts as the base where it moved the element after the link was staged. The base index shows it: the element that has the id now, or the one that had it, is seen by its content or its name to have been at another id. Unstage the link and stage it again
    on the element meant. So is a link the plan makes, changes or removes at an id nothing has any more, where the plan moves the element at the link's other end.
  - an older dr has staged the plan or written to it, an id of a link has had two elements in the plan or in the base, and landing its rows one by one, as that dr does, leaves another
    link than reading them by the elements that had the ids (#2866). Staging or unstaging over such a link is refused too. Unstage the link and stage it again as it is meant.
  - an older dr has dropped the record of an update that gives an element the name of another the plan deletes, both were created in one write, and the rest of their fields doesn't say whether it is an edit or the other's move (#2866).
    The message names both elements. Landing a part with either is refused too. Unstage both and stage again what is meant.
  - an older dr has written to the plan, git has merged two branches of it, and what they leave of a link differs: one removes it or gives it other properties, and the other still has it (#2866). Nothing
    shows which was on purpose. So does one branch that deletes an element where an older dr has given its id to another on the other branch: unstage the elements it names in one call, and stage them again. Unstage a link's change and make it again. Unstaging a delete is refused in the same way, where a link's removal between two deletes at one id could belong to either.
  - an element would be at two ids: the plan renames it and the change that took it from its old id is unstaged, or the plan moves it
    from both the id it had and the one the base has moved it to. For a copy, add a new element (`model_add`).
  - what it comes to would hold a link with nothing at one of its ends, or one element at two ids, whatever staged it, and the base doesn't already (#2866). This reads the model the plan leaves, so the
    validation before the landing says it, and `--no-validate` skips it. The refusal names the link or the ids and gives the `changeset_unstage` call. A fault the base has is no reason to refuse. An edit on another element, or
    an element that is missing, is not seen by this.

  The refusal, and `unclear` in the drift's `merge`, name both elements and the values at stake. `keep-base` can't settle it: a value of one element is
  not one to keep on another. Read them (`model_show` with `base: true`), unstage the plan's changes to those ids
  (`changeset_unstage`, with `source` and `target` for a link; in a longer chain of moves the refusal names every id, and all go together), and stage again what is still to do: deleting the element again, as the base has it now, is how its edit is let go.

  Any other change that can't be applied refuses the landing too, and names the change: the model and the plan stay as they were. With several plans in one `changeset_commit`, the ones before the
  refused one have landed and stay, and the answer says which weren't tried.

  When both sides have renamed an element to the same id and the plan then renames it on and back again, the delete of its first id stays staged and the landing is
  refused for it, since it can't be told from one meant: unstage that delete.

  In a changeset staged before 0.26.0, or that an older dr has written to since, links don't say which elements they were made on, nor whether they only follow from a delete or a rename (#2866). A link the plan adds is then on the element the plan
  has at the id, and one it removes on the element the base has there. A link removal has the time of the delete it came with, or, from an older dr, comes after it in the plan; any other was made on
  purpose, and so is a second one beside one delete. Where an id has changed hands, that reading has to leave the link that landing the rows one by one would, or the call is refused (above). An older dr's rename is known by the name and creation time of the element, or by the rest of its content. Of two elements created in one write, an update that gives one the name of the other, which the plan deletes, is an edit or the other's move by which of the two its remaining fields are. This dr writes it down in every change it stages (`madeOn`).

  So land or finish open changesets before upgrading, and don't have two versions of dr write to one changeset, or one land what the other staged. An older dr drops the record from every change in a changeset it
  writes to. Most orders still land right or are refused, but where an id has changed hands a link or an edit can be lost or land on the other element, and a deleted element can come back. If it has happened, read the
  elements and links the plan renamed or deleted (`model_show`) before and after landing.

  Cases known to land wrong without a word. All need a plan, or a base, that an older dr has staged, written to or landed:
  - The base has given the id a link names to another element, and has edited that one too, so that its name fits the id. The base index then shows nothing, and the link is of the element there now.
  - An older dr landed a swap or a rename onto a taken id in the base, which leaves each stored id at its old place. What the plan does to an element by its id, a delete included, then reaches the one that has the id now.
  - An older dr adds back a link of the base to an element this version has deleted and added again in the plan. The add and the removal that follows from the delete cancel out, and the link isn't there.

  An element whose model file holds no stored id is known by one made from its path, so two such elements that changed places look like themselves. And
  `changeset_merge` stages an element that the other branch moved as that move, with its links, where this branch has neither changed nor moved it or what is at its new id. One that this branch changed or moved too stays where it is here, is listed (`moved-there-changed-here`), and the other branch's new links to it are staged on it there. If the move stands, rename it with `model_update` and `newId`, and set what else the other branch changed on it, which the entry names. Where an element has no stored id, or another has the same one, the merge can't tell whether the other branch moved or deleted it: if its id is then taken by one that stays here, nothing is removed and it is listed. An element that this branch moved or deleted is still compared by id, so what the merge stages at its old id can be on the wrong one, and a deleted one that the other branch moved comes back: read the merge's changes before landing.
  Nor can it say whether the other branch removed a link before it deleted its element: unstaging that delete brings the link back, and `changeset_unstage` names it.

- **One plan on two branches (#2851).** When git merges two branches that both staged into one changeset, dr merges the plan by element, not by line. An edit one branch made stays on its element where the other renamed it,
  a change one branch took back stays out, and two branches that staged different things merge without a conflict, unless what they did meets as below.
  - **Where the two clash, the merge stops.** One branch deletes what the other edits or renames, or unstages a change the other goes on from; both set one field to different values; both rename one element, or two elements come to one id;
    one links an element the other deletes. Git reports the conflict, and the message names the elements, what each branch did, and a `changeset_unstage` call for each branch. So it does where an older dr wrote part of the plan and nothing
    says which element its changes are on. Both sides are left in `changes.yaml` between conflict markers, and every dr call on the plan is refused until that is settled, also if the file is committed like that.
    Abort the merge, run one of the two calls on its branch, commit and merge again, then stage again what is still to do. Or keep one side of the file whole, which drops what the other branch did to the plan.
  - **dr registers this in each clone,** with the merge driver for the model files: `merge.dr-changeset` in `.git/config`, and two lines in `.git/info/attributes`, which all worktrees of the clone share (the committed `.gitattributes` stays at
    git's own union merge, for a clone with no dr). Lines you have there are kept, and a merge you chose for these files yourself is left alone. To take it out: `git config dr.changesetMerge false`, and delete the two lines. A rebase and a cherry-pick use it too.
    With no dr on the PATH git runs in, or one from before 0.26.0, the files are merged by line, and git's output says so.
  - **Without the driver (a host's merge button, say), the landing checks.** It reads the merge commits that joined two branches' versions of this plan, merges them again by element, and refuses, with the call that clears it, where that would have stopped or where
    the lines come to something else. Once something at the ids it names is unstaged, it counts as settled. Where the merge dropped the only change there, no call can name it: stage it again. `--no-validate` skips this check.
    A squash merge and a rebase leave no merge commit, and a merge of three branches or more at once isn't read, so after one of those, made without the driver, nothing is checked, as before this version:
    a change can be lost, come back, or be on another element without a word. Merge two branches of one plan locally, with dr on the PATH. Nor is anything checked where the clone lacks the history (a shallow one), and no plan is refused for that.

- A part of a plan (`ids`, `milestone`, `withSourceReference`) takes both halves of a move or neither: the change that puts the element at its
  new id and the one that takes it from the old. A part with one half is refused with the id to add, where the plan says which that is (one a 0.25.0 dr staged may not), and `crossing: "include"` brings the other.
  A link that goes along with a moved element is two changes, the removal at its old id and the add at its new one. A part takes both or neither, and
  `leaveStaged` with one of the two is refused (#2866).

- A plan that lands after the slices built from it lands with `onConflict: "keep-base"`
  (`changeset_commit` and `changeset_commit_preview`, parts and `changesets: [...]` included;
  `dr changeset commit --on-conflict keep-base`; off by default, and not offered by the viewer's Apply).
  A field both changed stays the base's; the plan's other fields land; adds of elements and links the
  base has are skipped as ever, and deletes are not affected. It applies per field, so a source
  reference or another list is kept whole. The preview, the result's `merged` and the CLI name each
  value kept beside the plan's (`kept`, marked `bothChanged`). The committed record shows the base's
  value as both the `before` and the `after` of a kept field, so it reads as
  landed. An element left with nothing to land is not rewritten, and the preview names it. A list
  (`accepted_gaps`, `references`) is one field: keeping the base's keeps its whole list. Of several changesets in one call, the
  option holds for all of them: land the slices first. The preview of a plan that is refused says which
  values the option would keep.
- The summary, the brief's `drift.overlapping[].merge` and `project_status` (`landing:
refused-on-conflict`) say which; the result's `merged` lists what landed from the plan and what stayed
  the base's. The result gives the true count of staged changes the base
  overlapped and, for every kind of overlap, what landing did about it, naming every one in `drift`
  (`total`, and `kinds` with their `items`). The preview's summary names the first ten of a kind, says
  how many it did not name, and names the call that lists them all (`changeset_brief` with `sections:
["drift"]`); it repeats that in `overlaps` (`total`, `named`) and `more`. `force` is accepted and
  ignored here and on the viewer API. The viewer's Apply lands a drifted changeset the same way and
  reports the same overlaps. The commit is `StagingAreaManager.commit`, the same code `dr changeset
commit` and the viewer's `POST /api/changesets/:id/commit` run, on a fresh read of the model, under
  the project's write lock. An active changeset is deactivated afterwards.
- The viewer API trusts its token: every `/api` route and the websocket require it (401 without,
  403 with a wrong one), and an authenticated `POST /api/changesets/:id/commit` lands. Nothing
  proves a person clicked Apply; whoever holds the token, the agent holding `review_open`'s link
  included, can commit and discard through the API. The central DR process (`dr serve`) has no
  way to turn auth off: `dr visualize --no-auth` is refused.
- `dr changeset commit [changeset]` takes the changeset's id or name too. A named changeset that
  isn't active is activated for the commit, with the same validation handling, and the changeset
  active before is active again afterwards (also when the commit fails). `--on-conflict keep-base`
  is the CLI's `onConflict`.
- On the CLI someone still has to have read what landing does about an overlap, as a person does
  in the viewer. With a terminal attached, `dr changeset commit` lists the overlaps
  (the true count, every one named, with what landing does about each kind) and asks. With no
  terminal (a script, CI) and one or more overlaps it refuses with a non-zero exit and the same
  list, unless `--force` is passed. With no overlap (the base is as it was, or changed elsewhere)
  it lands and exits 0. So `--force` is not retired on the CLI: it means "land over the overlaps
  without being asked". `dr changeset apply` follows the same rule. `force` on `changeset_commit`
  and on the viewer API is the one that is ignored.
- Land the plan, not the as-built changeset. After verify, the as-built changeset from
  `codebase_extract` is the plan's verification record, which is never landed (see
  [What a changeset is for](#what-a-changeset-is-for)): it is discarded or kept as a record. When
  another changeset from `codebase_extract` (a bootstrap or reconcile) is committed while a plan is
  staged, the preview's summary and the result warn that the plan should land instead, since landing it first changes the
  plan's base (the plan's adds of the same elements are then skipped), and the result carries the
  warning in `warnings`.
- A changeset whose base moved can be re-baselined: `changeset_update` with `rebaseline: true`
  records the base as it is now (its hash and base index) and returns what moved under the
  changeset (`moved`), the overlaps that cleared and the ones that remain, each with how the plan
  resolves it. A re-baseline clears the list of base changes and nothing a landing would do: every
  element overlap is read from the base as it is now and from what the staged change recorded, so
  the overlaps that remain are still in the landing summary, which also says the changeset was
  re-baselined (the base index records when, from which base hash and to which). `rebaseline: "preview"`
  returns the same and writes nothing. The lists in `moved`
  are a page (`limit`, default 50, and `offset`; `moved.page` has each list's true total and the
  `nextOffset`), and what moved can't be read again once a re-baseline is applied, so preview first
  when much has moved. It changes no staged change and never hides an overlap that is still true against
  the base as it is now: an update staged on older content of an element stays `changed-in-base`
  until it is restaged. The landing summary says when a changeset was re-baselined.
- A commit regenerates the reports of the layers it changed: each changed element's layer and the
  layers at the other end of its relationships (read before and after the changes apply, so a
  relationship a delete purges still refreshes its other end), and both ends of each relationship change. A report
  (or `documentation-robotics/README.md`) is rewritten only when its content changes; its
  generation time and the README's "Last Updated" row don't count. The CLI, `changeset_commit` and
  the viewer's Apply share this path.

### Settling what a landed record left

A landed plan's as-built record is fixed. What it lists in `recordedNotInModel` and `leftUndecided` is
settled in one of two ways, after reading the code (the second needs the code indexed in that checkout):

- It is an element: add it in a new plan and land that.
- It is not: call `codebase_extract` with only
  `reject: [{card: "<file>#<symbol>", keep: true, reason: "..."}]` and commit
  `documentation-robotics/extraction-rules.yaml`. The judgement is kept there, as a rule on exactly that
  file and symbol, also when a landed record names a symbol whose code or file is gone.

A route is named `<file>#<METHOD> <path>`, its parameters written `{id}` or `:id`: a rule on one route holds for
both. A route no card or record has, which the analyzer doesn't read in that file and the file doesn't quote, is
recorded with a warning and no rule; if the code has it, write the rule by hand.

Drift reads only such a rule: `as: none`, one `file`, one exact `symbol` and `decided.at`. A broader rule, or
one written by hand without a date, stops cards but settles nothing here. The rule holds against records
written before it was decided. An element in the model always wins over it, and a later record that adds
the symbol, or leaves it undecided, is listed again: judge it again if it still isn't one. The rule also
keeps later runs from showing the symbol as a card; a `decide` item that names the card overrides it. An
element recorded with no symbol can't be settled this way and stays listed until the next reconcile.

### Which landings reconcile the model with the code

Code drift is reconciled only by an as-built landing: a changeset whose purpose is `bootstrap` or
`reconcile` (see [What a changeset is for](#what-a-changeset-is-for)), staged by `codebase_extract`
from the whole code or from a branch's changes with no plan active. A plan's verification record
read only the branch's changes, and is never landed. Landing a plan, or any other commit that touches
`documentation-robotics/`, doesn't reconcile it: a plan says what was meant to be built, drawn
before the code existed, and its landing checks nothing against the code.

A reconcile or bootstrap with nothing staged still lands: it is the record that the model matches the
code it read, and the preview says it moves the drift baseline from one commit to another.
`codebase_extract` makes one when given an `intent` (or a `changeset` name) even though it stages
nothing. It does not land empty when its run left cards undecided or candidate deletes unchecked, or
was limited to some layers. When the extraction read source files with uncommitted changes, the
preview and result say to commit the code first; landing after it is committed as it was read
stamps the commit that holds it, provided nothing else changed since.

- `StagingAreaManager.commit` (the CLI, `changeset_commit` and the viewer's Apply) decides it when a
  changeset lands, by its purpose: `bootstrap` and `reconcile` reconcile; any other doesn't
  (`cli/src/core/reconciliation.ts`). For a changeset made before purposes were declared, the
  purpose is inferred from what `codebase_extract` left (its record under `.dr/analyzers/extract/`,
  the waiting cards adopted under its name, or the description it writes). A run that stages nothing leaves its cards waiting
  (`pending.json`) under the name the agent gives `changeset_create`; when a later run removes them
  as stale or replaces them with its own, a changeset the agent already created under that name gets
  a record of its own first, so it stays extraction's and its landing still stamps.
- An as-built landing stamps `documentation-robotics/model/manifest.yaml` with a `reconciled` block:
  `changeset`, `changeset_id`, `landed_at`, and `code_commit` (the commit extraction read, else HEAD).
  Each as-built landing replaces it; every other manifest save keeps it. The manifest is the CLI's own
  file, not a spec-validated one.
- The stamp is committed with the model, so it survives a clone, a rebase or a squash merge.
  `project_status` reads it from HEAD's manifest and finds the commit that brought it in by its
  changeset id (`git log -S`); drift counts from that commit.
- `changeset_commit` returns `reconciled` (the stamp) for an as-built landing, and a `codeDrift`
  sentence saying whether the landing reconciled the model. For a plan landing on a model with no
  stamp yet, it says the earlier rule applies: committing it resets drift.

### The projected graph

`changeset_impact`, `changeset_brief`, `changeset_verify` and the changeset-aware reads see a
changeset through one view (`ChangesetGraph`, `cli/src/core/changeset-graph.ts`): the base model's
elements and relationships with the changeset's changes applied in sequence. Every element and
relationship carries a status: `added`, `updated`, `deleted` or `unchanged`. Unlike the per-layer
projection the CLI uses for elements, it includes staged relationships, so a traversal sees the
connections the change adds and the ones it removes. It works on any changeset by id or name, active
or not. It reads the committed relationships (`Model.getBaseRelationships()`), so staged ones keep
their status after the model is reloaded with the changeset active.

The CLI and the MCP tools stage relationships through the same code
(`cli/src/core/relationship-staging.ts`). In a changeset, `dr relationship add` and
`relationship_add` both report a duplicate, restore a relationship the changeset had deleted, and
match ends whether they are spelled as a UUID or a path.

### What `project_status` reports

It reads local files and git only. It makes no network call and never starts the code analyzer.
Each section comes from its own collector (`cli/src/mcp/tools/project-status-collectors.ts`); one
that fails reports `status: "error"` and the others still answer.

The status opens every session, so it answers compact by default (#2109): every list is counted,
not listed. Each section that holds lists says how many under `pages` (`total`, `returned: 0`,
`offset`, `nextOffset`; `pages.<list>.total` is the one name for a list's true count in every
section) and a `more` string naming the call for each. The other counts stay (`stagedTotal`,
`referencedFilesChanged`, `referencedFilesUncommitted`, `unreferenced.files`, `landedSince.count`,
`changedSinceIndexCount`, `uncommittedEditsCount`, `elementCount`, `overlapping.elements` and
`.relationships`), and so do the per-folder and per-layer counts of `changedSourceSummary` and
`uncommittedSourceSummary`; the prose a count makes redundant (`codeDrift.rule`,
`changesets.staleNext`, the names of `coveredByVerifiedPlans`) is left out. A list with no entries
is `[]`; a counted one is `[]` with its count beside it, never "none". `detail: "full"` shows each
list's first entries instead: 10 staged changesets, 5 changed source files with 3 elements each,
5 unreferenced files, the 5 latest changesets landed since the last as-built landing, 15 files
changed since the index, 10 other checkouts, 10 plans staged in them, and 3 overlapping changes per
drifted changeset. `sections` (`checkout`, `model`, `spec`, `server`, `changesets`, `codeIndex`,
`codeDrift`, `indexing`, `viewer`, `tier1`) returns only the sections named, in full unless `detail`
says compact, with `project` and `nextStep`; `sectionsLeftOut` names the rest. These are defaults,
not cut-offs. `project_status` with `list` returns any list in full: `stagedChangesets`,
`changedSourceFiles`, `uncommittedSourceFiles`, `unreferencedFiles`, `landedSince`,
`changedSinceIndex`, `uncommittedEdits`, `otherCheckouts`, `siblingPlans`, `siblingPlansNotRead`, `recordedNotInModel` or
`leftUndecided`,
paged by bytes: a page holds as many entries as fit 15 KB unless `limit` says otherwise (no upper bound), and
`offset` reads on. The answer is `items` and `page: {total, returned, offset, nextOffset}`, the shape every
paged dr tool uses, with `nextOffset` absent on the last page, and `more` naming the exact call for the next
page with your own arguments. `list` takes neither `detail` nor `sections`. A changeset's
overlapping changes are listed by `changeset_brief` with `sections: ["drift"]`. Every status, count
and `nextStep` is computed over the whole lists before anything is shortened, so they are the same
in every detail.

`task` says what the session is for, so `nextStep` fits it (#1301): `plan` (planning or building
a change), `review` (reviewing a plan, such as a PR's) or `reconcile` (catching the model up with
the code). With `plan` or `review`, small code drift is said in `nextStep.info` and is not the step; a
missing or stale code index is the step for every task (`codebase_index`). Large drift
(`LARGE_DRIFT` in `project-status.ts`: 10 referenced files or more than 25 code commits, the commit
limit being the CI check's, `cli/src/core/drift-rule.ts`) makes a review's step the reconcile
(`codebase_extract` with `since`), flagged `gating: true` (#1981); for a `plan` it stays in
`nextStep.info`, since a change is planned on top of the drift (#2025). Otherwise a review is sent to the staged plan (`changeset_brief`, then `review_open`), or
asked which one when several are staged, and planning goes on to `changeset_activate` or
`changeset_create`. `reconcile`, or no `task`, keeps drift first; without a `task`, a drift step
says how to ask for the other.

- `project`: the root, and how it was found: `rootPath`, `DR_MCP_ROOT_PATH`, `mcp-roots` or `cwd`.
- `model`: `present` or `absent`. No model is not an error. The model is reread when its files
  changed since the server cached it (a CLI command, a pull, a hand edit).
- `spec`: the model's spec version against the CLI's: `current`, `behind` (with the migration
  steps, and whether they reach the CLI's version) or `ahead` (update the CLI, or restart the
  server when `server` is `stale`). A manifest without `spec_version` is read as 0.6.0, as
  `dr upgrade` reads it, with `assumed: true`.
- `server`: the process answering (its `pid` and `startedAt`, so a new pid after the dr tools
  reconnect says it restarted) and its CLI version, against the one installed where it was
  loaded from (`comparedWith`, the package folder; a newer `dr` installed elsewhere is not looked
  for). `stale` when the versions differ, or when they are the same and the installed files were
  written after the process started (the same version installed or built again): the DR process
  started before the change still runs the old code and the old bundled spec, refuses to write the
  model, and restarts itself once no tab or DrBot turn uses it. The fix is to get onto a process
  on the installed CLI, not to update the CLI: the next tool call of a `dr mcp` session started
  after the upgrade is handed to one, and the old process keeps serving its open tabs until they
  close. `dr serve --restart` moves the shared process itself onto the installed CLI: it finishes
  what is in flight and hands its port and token over, and every session reconnects
  (`dr serve --stop` would end every session's tabs and DrBot turns). Until then a refused
  write names the process and the installed CLI's command that finishes it (`dr add`, `dr relationship add`,
  `dr changeset apply`), and `changeset_commit_preview` answers: it writes nothing. `stale` too
  when the session's `dr mcp` bridge was loaded from a newer install than the process's own
  (`installedSeenBy: "bridge"`). `server.bridge` is that bridge: a stdio process per session that
  keeps its code until the client reconnects it, `behind` when it is older than the process or
  the dr it was loaded from, or predates CLI 0.23.0 (which doesn't say its version).
- `changesets`: the active changeset (in this checkout: see [The changeset's intent](#the-changesets-intent)
  for the per-checkout marker) and the staged ones, with change counts by operation,
  `baseDrifted` and, when the base's hash changed since the changeset was created, `drift`: its
  `state` and whether it blocks (`core/changeset-drift-status.ts`, the answer a commit acts on),
  `landing` (`refused-without-force`, `allowed`, `allowed-with-warning`, or `unknown` when the
  drift check failed) and, for `drifted`, the `changeset_brief` call that lists what moved
  (`next`). The active changeset's `drift` also says how many base elements and relationships
  changed (`baseChanges`) and how many of its own changes they overlap (`overlapping`, with the
  first few); describing that costs a pass over the model per changeset, so the others get it from
  `next` or from `list: "stagedChangesets"`, which describes every one. `legacyMarker`, when the
  old `documentation-robotics/changesets/.active` is still on disk or in git: whether it is on disk
  (`onDisk`), whether git tracks it (`tracked`), whether it decides the active changeset here
  (`inUse`: only while there is no `.dr/active-changeset`), the changeset it `names`, and a `note`
  saying what to do (commit its deletion). While it is tracked or in use, `nextStep` says so too.
- `codeIndex`: the record in `.dr/analyzers/` (`dr analyzer status` also asks the analyzer whether
  it still holds the project; this does not), for the active analyzer (or,
  when none is active, the first with an index, and it says so). Its `status` follows the one
  freshness rule the codebase tools share (`judgeIndex` in `cli/src/mcp/tools/codebase-shared.ts`):
  `stale` when commits since the indexed commit changed files the index holds (`changedSinceIndex`):
  source code, YAML and other declarative or configuration files the analyzer makes nodes from, and
  decision records (`isIndexedSource`). Commits that touch only `documentation-robotics/`, `.dr/`,
  other documentation, generated files (lockfiles, snapshots, changelog fragments) or files the
  analyzer skips (`package.json`, say) don't count, and neither do
  files `.cbmignore` leaves out of the index (`ignoredChanges`, the first ten, with
  `ignoredChangesCount`), unless `.cbmignore` itself changed. Files the index read uncommitted and
  that were then committed as it read them don't count either. A file it read uncommitted that is
  clean now but no longer holds what it read (reverted, or committed differently) makes it `stale`
  (`changedSinceRead`). So does an index built by another analyzer version than the one this dr
  runs (`analyzerMismatch`: both versions, each side's binary path where known, and
  `installedIsOlder` when re-indexing would rebuild it with an older analyzer). A terminal and the
  dr MCP server can resolve different installs, so both are named before any rebuild, and DR
  picks neither (#2688).
  `fresh-with-uncommitted-edits` when such files, uncommitted, differ from what the index
  read (`uncommittedEdits`): `codebase_index` records them, with content hashes, as each run starts
  (`.dr/analyzers/<analyzer>/index-worktree.json`), so an edit, delete or rename since then
  shows. For an index without that record, every uncommitted delete and renamed-away path counts,
  plus files written after the index time (the time the run started); an mtime in the future is
  ignored. Vendored and built code doesn't count. `fresh` otherwise, `unknown` without git or without the codebase root,
  `absent` with no index. When the last `codebase_index` run failed but a later index replaced the
  one it left, `indexing` says so (`supersededBy`, with a `note`): the failure is past.
- `codeDrift`: the commit drift is counted from (`countedFrom`), the commits since that changed
  code, and the files changed since that elements reference as source files, committed or not
  (`referencedFilesChanged`, the first of them in `changedSourceFiles` with `detail: "full"`). `countedFrom` is the code
  commit the last as-built landing's extraction read (`reconciledBy.codeCommit`, which the
  compact answer leaves out when it is the same commit) when the
  repository has it, so code that merged between the extraction and the model's own commit
  (`modelCommit`) counts; `rule` (with `detail: "full"`) says which rule applies in a sentence. Changed files that no
  element references can't show as drift: `unreferenced` counts them, the source files and the new
  ones among them; source files `.cbmignore` leaves out of the index are counted apart (`cbmignored`)
  and are in neither source-file count. `landedSince` names the changesets landed after the as-built landing, none of
  which moved the baseline. When the code commit the landing read is not in the repository (a
  shallow clone, a branch never fetched, a commit squashed away), or a shallow clone's history
  stops at the commit the count would start from, the status is `drift` if changed files are seen
  from the later baseline and `unknown` otherwise: never `in-step`. Both carry `incompleteHistory`
  (which case), and `nextStep` then sends the catch-up to `codebase_extract` with no `since`,
  because a `since` run from a baseline that is too late would leave the earlier code unchecked. Files committed between the extraction's commit and the model's count as changed,
  including any the extraction read before they were committed; `rule` says so (with `detail: "full"`). Only an as-built landing
  reconciles the model with the code: a bootstrap, or a keep-as-built changeset staged by
  `codebase_extract` (see [Which landings reconcile](#which-landings-reconcile-the-model-with-the-code)).
  `modelCommit` is the commit that brought in the manifest's current `reconciled` stamp
  (`basis: "last-reconciling-commit"`, with the landing in `reconciledBy`). Landing a plan, a hand
  edit or a spec migration doesn't reset drift; `lastModelCommit` names a newer model commit. A
  verified, landed plan does take out what it covers: the files its kept as-built record names and
  the files its landing merge brought in, while unchanged since that merge or since the code the
  record read, and the commits up to that merge for those files. They are listed in
  `coveredByVerifiedPlans`, `changedAfterRead` and `rangeOnly` marking the ones for the agent to
  check (the decision "what counts as reconciled", #2447; the CI check counts the same way). A plan
  gets no credit for a file on which its as-built record adds an element that never reached the
  model while the element's symbol is still in the file (#2623); the commits its landing reconciled
  stay out of the count. An element reached the model when the model has it, when a commit since
  the baseline took it out again (a merge that lost it did not), or when the model has another
  element for the same file and symbol, new there since the baseline, that the record doesn't add there too.
  `recordedNotInModel` counts those elements and the files that count for them (`filesNotCredited`),
  and `list: "recordedNotInModel"` names each with its file, plan and record; `symbolNotFound` marks
  one whose symbol the file's text no longer has, which is listed and holds nothing back, as does one git could not trace in time (`historyNotRead`). Read them
  in the code and land the ones that are elements in a new plan. Before a plan lands, `changeset_unstage`
  takes an element you decide against out of its as-built record; after, see
  [Settling what a landed record left](#settling-what-a-landed-record-left).
  An as-built record also says what became of its range's files (#2695): `files` in its
  `extraction.json` names the symbols left `undecided`, by file, and the files the run read nothing
  from (`notRead`); the range's other files were read and decided. A symbol only an element made by hand names is
  written there too: it counts once neither the record nor the model has that element. A file with a symbol left undecided
  gets no credit from any plan, and `leftUndecided` counts those symbols and files, with
  `list: "leftUndecided"` naming each. In `coveredByVerifiedPlans`, `notRead` counts the covered files
  the run didn't read, and a listed file's `read` says which: a `rangeOnly` file with `read: true` was
  read and adds nothing. A record without `files` (from dr 0.25.0 or earlier, a run with no `since` or
  of some layers, or one with a decision cleared, replaced or dropped since, or read again for
  fewer layers or, in part, from another base) says neither, and is credited
  as before. A `since` run of the whole range writes it again: make one after removing a rule from `extraction-rules.yaml` by hand, pointing an element at another symbol or deleting one from the model, which nothing else notices.
  `scripts/dr-model-check.mjs drift` prints the same list. It never changes a PR's verdict. A file held
  back this way has lost its credit, so the drift count includes the commits that changed it after the landing. A `package.json` or `plugin.json` change that only moves `version` is
  not drift (`versionOnly`, #2624). An
  as-built landing that isn't committed yet shows as `uncommittedReconciliation`, and
  drift counts from it once `documentation-robotics/` is committed. A model with no stamp (from
  before this rule, or grown plan by plan) keeps the earlier rule: the last commit to
  `documentation-robotics/model/` that isn't a spec migration
  (`basis: "last-non-migration-commit"`). When such a model has elements whose source reference
  provenance is `extracted` and no landed plan explains them (an extraction changeset landed before
  landings were stamped, or nothing has landed at all), `note` says so, informationally: nothing
  needs doing, and landing a changeset `codebase_extract` stages, with the user's go-ahead, records
  one. A model grown plan by plan has extracted references too (adopted onto plans), so landed
  changesets that aren't extraction's leave the note out. In that rule a commit whose diff of `manifest.yaml` changes
  `spec_version` rewrites the model without checking it against the code, so it is walked past
  (up to 50 model commits), and `lastModelCommit` names the newest one with a `note`. Any other
  model commit (a landed changeset, a hand edit) resets drift under that rule.
  A merge that brings in a migration counts as one (its manifest is diffed against its first
  parent). Two limits: other model edits made in a migration commit don't reset drift, and an
  upgrade committed in two parts (the model files first, the manifest after) can under-report,
  since the first part reads as an ordinary model commit. When every recent model commit is a migration, or git can't tell them apart, the last model
  commit (`basis: "last-model-commit"`, with a `note`). A renamed file counts under its old path. `drift`, `in-step`,
  `unlinked` (no element has a source reference), `no-git`, or `unknown` with a reason (the model
  never committed, or the code in another repository).
- `tier1`: Tier 1 (the decision model `codebase_extract` asks, see below) for the active analyzer
  (else `cbm`): its `state` (`off`, `misconfigured`, `no-credentials`, `on`, `warming`, `capped`)
  and why, `provider` and `model`, and this month's spend against the cap (`month`: `spentUsd`,
  `capUsd`, `remainingUsd`, `resetsAt`, `cards`; left out while it is off and nothing was spent).
  `warming` means the `codebase_index` job is filling Tier 1's cache: `warming` has its progress
  (`cards` done of total, `costUsd`, `etaSeconds`), and `indexing.phase` is `classifying` with
  `indexing.tier1`. Never a key, never a request: `tier1_status` has the rest and can send the probe.
- `nextStep`: a sentence and the tool to call, in this order: `project_init` (no model),
  `project_upgrade` (model behind), `changeset_brief` (a changeset is active). An active as-built
  changeset (one `codebase_extract` staged; `changesets.active.asBuilt`) is never "the plan": with
  a plan staged (the one the extraction record names, else the one other staged plan) the step
  is `changeset_verify` with `changeset` and `against: {changeset}`, and `also` is
  `changeset_activate` for the plan; with several plans and no record it names them and picks
  none; with none it is a keep-as-built catch-up, `review_open`, then `changeset_commit` when the
  user asks. An active plan whose as-built record is staged gets `changeset_verify` too. On drift,
  `codebase_index` then `codebase_verify` when the index is not fresh, else
  `codebase_verify` then `codebase_extract` with `since`. Then `codebase_index` when there is no
  index or it is not fresh. Every `codebase_index` step carries `wait: 30`. Otherwise `changeset_activate` for a staged changeset, or
  `changeset_create`. When the call named a `rootPath`, the step's `args` carry it. A step that
  isn't `codebase_index` carries `also` when the index needs attention alongside it: an index run
  in progress (`codebase_index` with `status: true, wait: 30`), or, with a changeset active, an
  index that is stale or predates uncommitted edits (`codebase_index` with `wait: 30`). The
  sentence says it too, so the changeset step and the index both show.

### Decisions work from a saved run

A run of `codebase_extract` saves what it read, and a later call that decides (`decide`, `acceptLinks`,
`acceptDeletes`), rejects or previews is planned from that instead of reading the code again
([#2670](https://github.com/tinkermonkey/documentation_robotics/issues/2670)). `scope.savedRun` in the answer
names the commit that run read.

- **What is read fresh on every call:** the rules file, the plan, the model and the recorded rejections.
- **After a new index.** When the code was indexed again at the same commit and no file the run read changed
  (a changed `.cbmignore`, say), the run is not used: the call reads the code, since the graph may hold other symbols now
  ([#2856](https://github.com/tinkermonkey/documentation_robotics/issues/2856)). A run that doesn't say when
  its index was taken is treated the same. `scope.savedRunNotUsed` says so. With a file it read changed since
  the run, or a commit since, it is still used, so that decisions on the changed files wait, and `scope.savedRun.indexedSince` says the new index
  was not read.
- **What waits.** A decision on a file whose content changed since the run (by a commit or an uncommitted
  edit, or by one made while the run was reading) is not applied: `waiting` names the item, its cards and files, and the call that reads them. The
  call's other decisions apply. Code changed and changed back does not wait. Name the changeset in the call: after
  a commit, one that gives only `since` and `plan` is a run of the new commit.
- **What the run did not read.** An element whose file the saved run does not hold is listed in `unjudged`:
  neither missing nor drift.
- **When there is no run to use** (it was removed, or read by another version of DR or the analyzer), or another
  call replaced it while this one waited its turn, a decision or a rejected card is refused, nothing is staged, and the error gives the call that reads the code again. A first call that
  decides is the run itself, and `acceptTier1` reads the code. So does a decision after a pass that narrows a run to some files (`files`
  beside a run, `forAdded`; not a run limited by files, which is saved as any run) at a newer commit, which saves no run: it applies to the code as it is now, and nothing waits. Outside a git checkout nothing can say what
  changed, so every call reads the code.
- **What is stored.** `.dr/analyzers/extract/runs/<hash>.json.gz`, one file per run: the symbols, edges and card
  excerpts read from the code graph, and the text of the files the run's range covers (for a whole-codebase run, the files
  the model's elements name and the ones routes are in), uncommitted changes included. `.dr/` is git-ignored, so this
  stays in the checkout. A run no record names is removed by a later run once it is an hour old.

### What `codebase_extract` stages

> Since CLI 0.10.0 ([#1492](https://github.com/tinkermonkey/documentation_robotics/issues/1492)) an element is staged only for an agent decision (a `decide` item, a project rule, `model_add`, `acceptTier1`). Where this section says Tier 0 or Tier 1 stages elements, or describes Tier 1 stage and hide modes, read it as what the agent's decisions stage and what the cards suggest; Tier 1 has no stage or hide mode.

The extraction cascade, run on the code the analyzer indexed (`cli/src/analyzers/cards/extract.ts`
reads it, `cli/src/analyzers/extraction-plan.ts` plans the changes). A run whose index is missing
or stale (an index of 0 nodes, or one the analyzer no longer holds, included), or whose index run is
in flight, indexes first:
it starts or joins the run and waits for it, for at most half its budget and never past 48 s, and
`index.indexedFirst` says why, the job and the seconds it took. A run that outlasts that wait is
left running, and the error says how to wait for it (`codebase_index` with `status: true, wait: 30`).
A `view` (page 1) on a stale index indexes first and re-runs, as a plain run does, then answers with
the cards of that run, so cards are never read at an older commit; on a fresh index it only reads
([#1867](https://github.com/tinkermonkey/documentation_robotics/issues/1867),
[#1879](https://github.com/tinkermonkey/documentation_robotics/issues/1879)). A preview never
indexes, since it changes nothing (an index run writes `.dr/` and may write `.cbmignore`); nor does a
later page, a list or a reject-only call, which read the last run's record, nor a decision planned from a
[saved run](#decisions-work-from-a-saved-run). A `since` re-run at a newer commit
reads again only the files the commits since the earlier run of that range changed (and files
uncommitted then or now, or with a decision undone since), takes the other files' symbols from what that
run saved, and plans the whole range again, so its cards are what a full read gives;
`scope.incremental` says which files it read, and `scope.incremental.wholeRead` why a run read the
whole range instead (a different analyzer or DR version, a changed `.cbmignore`, a rewritten history, no saved run)
([#2565](https://github.com/tinkermonkey/documentation_robotics/issues/2565),
[#2670](https://github.com/tinkermonkey/documentation_robotics/issues/2670)). After a new commit a later
page or a list still reads that record, and its `stale` block names the exact run call (the run's
changeset, `since` and `layers`, with `view: {}`) that reads the code as it is now
([#2538](https://github.com/tinkermonkey/documentation_robotics/issues/2538)). With no usable index
or no record they point at that call or `codebase_index`, as does `autoIndex: false`. In a `since` run, the cards for private helpers
and tests of an element the model already holds are folded into one card per element ("N helpers/tests
of X changed", `kind: "group"`), whose `members` are the full cards: a reading aid, nothing hidden or
decided ([#1910](https://github.com/tinkermonkey/documentation_robotics/issues/1910)). A function
declared inside another function, or inside an exported variable's declaration, says so (`nestedIn`)
and is folded only under the element of what encloses it (or the file's one element with no symbol).
An element that cites a file through a secondary source location holds a helper of it only when that
location names what encloses the helper, and never a test
([#2233](https://github.com/tinkermonkey/documentation_robotics/issues/2233)). A card says `sharedUse`
only when at least two other files use the symbol and the graph ties each to that definition (an
import of it, the same package, or a resolved call). In JavaScript and TypeScript the import is matched
by name and followed through any file that passes the name on
([#2714](https://github.com/tinkermonkey/documentation_robotics/issues/2714)). The graph gives only the
local name of an import, so a default, namespace or renamed import, a `require`, a bare import and an
import named like its file (`./format` for `format`) still tie the file, and in other languages every import
does. A function nested in an imported one, or a key of an imported object, reads as a name of its own: it
is tied only where the file is. The graph gives no import for `import()`, an inline
`import("...")` type or a package it can't resolve. Where name
matches would make the difference, a card that is not nested, local or private lists them apart as
`unconfirmedUse` ([#2430](https://github.com/tinkermonkey/documentation_robotics/issues/2430)).
Freshness is the shared
rule above. It runs inline, in a few seconds (this
repository: 4,769 symbols, 25,000 mapped edges, about 8 s), one run per project at a time. A run
that passes 100 s stops before staging anything and says to narrow it with `layers` or `since`;
so does a cancelled call. It warns when source files have uncommitted edits newer than the index
and suggests `codebase_index`; its `index.state` is then `fresh-with-uncommitted-edits`, as
`project_status` says.

1. **Tier 0.** Every candidate symbol gets a card and the first matching rule (the same as
   `dr analyzer classify --tier0-only`). A route no rule covers is an `api.operation` by the node
   mapping, if the code serves it: a route with no `HANDLES` edge and either no file of its own or
   only `HTTP_CALLS` into it is a URL that tests or clients call (`/owners/1` from a test), and is
   never decided. It comes back as an `unhandled-route` card, last. Every Route card carries `reach`:
   the edges into it by type (`HANDLES`, `CALLS`, `HTTP_CALLS`) and the files they come from, so the
   agent can tell a route the code serves from one it calls on another API or only names in a string
   (#2062). A decided symbol becomes an element: its
   name from the symbol (`OwnerController.showOwner`, `GET /owners/{ownerId}`), its description from
   the docstring, the attributes the code gives (an operation's method and path) and defaults for the
   type's other required attributes (an operation's summary, a test sketch's `automated` status), and
   a source reference (`extracted`, file and symbol). A route keeps the code's parameter names: from
   CBM's stored route name, else a path literal in the handler with as many parameters, else the
   handler's path parameters (`{param}` when none of these names them). The root route's id is
   `api.operation.get-root`. One whose attributes still don't validate (a repository query with no
   collection, an `ANY` route) goes to the agent as a `needs-attributes` card instead; its
   `proposed.name` is one `model_add` turns into `proposed.id` (`PetTypeRepository findPetTypes`,
   since `model_add` drops a dot rather than breaking the word there).
2. **Tier 1, opt-in, in suggest or stage mode** ([TIER1_DESIGN.md](analyzers/TIER1_DESIGN.md)). Without
   `.dr/analyzers/<analyzer>/tier1.json` (written by a person with `dr analyzer tier1 enable`, never
   by a tool) it is off: nothing is read or sent, and the result's `tier1` block says `state: "off"`
   and how to enable it. Opted in, a first planning pass finds the cards Tier 0 narrowed or left
   open (`narrowed`, `no-rule`; never a symbol that already has an element, and not the other card
   kinds), and Tier 1 answers those from its cache, then from the decision model within the month's
   cap and the run's time (it stops asking before the 100 s budget ends by a reserve for the rest
   of the run: at least 20 s, or four times the measured first planning pass; the rest escalate).
   Tier 1's time is never counted against the run when it is checked before staging, so Tier 1
   running long can't stop Tier 0's decisions from being staged; a cancelled request stops it at
   once. If the model or the extraction changeset changed while Tier 1 was answering, the run
   stages nothing and says to call it again (the rerun is answered from the cache). Each asked card gets a `tier1` hint: `band` (`accept`,
   `not-element` or `escalate`), `layer`, `type`, `p` (their probabilities), up to two `alt`
   runners-up, `significance` and `concerns`, or a `reason` when it has no answer (the provider
   failed, the cap, the deadline). At `detail: "compact"` only `band`, `layer`, `type` and `p` stay.
   Cards are sorted with the accept band first and the not-element band last (after
   `changedInRange`). The `tier1` block reports `state` (`on`, `warming`, `capped`, `unavailable`,
   `misconfigured`, `no-credentials`, `off`), provider, model, question set, `mode`, thresholds,
   counts (`cards`, `cached`, `sent`, `failed`, `skipped`, `bands`, `staged`), the run's cost and
   the month's spend against the cap, and a `notice` naming who received code (`Cloudflare Workers
AI (@cf/cloudflare/clef, account …3f9a)`); `next` tells the agent to relay it. A provider that
   fails never fails the run: it stays Tier 0, and the block says why.

   **Warming.** While the `codebase_index` job fills Tier 1's cache, the block's `state` is
   `warming`, with the fill's progress (`warming`). A run whose cards without a cached answer fit
   half of what its own time lets Tier 1 ask (at the median 0.74 s a card, `concurrency` at a
   time; half, since it shares the provider with the fill) asks them itself, as it would otherwise,
   and stages. A run with more sends nothing to Tier 1 and stages nothing, and returns
   `warming: true` with what a run would stage (like a preview): asking would
   pay for cards the fill is about to ask and still leave most cards without an answer, while after
   the fill the same call answers every card from the cache at no cost. The agent waits
   (`codebase_index` with `status: true, wait: 30` until `job.tier1.state` isn't `running`) or
   passes `tier1: false`. `acceptTier1` reads the cache only, so it is never held. Both processes
   append to the cache and the spend ledger under their locks (a compaction or a ledger prune
   racing an append loses nothing). Each re-reads the month every 20 cards, at least every second,
   and after every card once the month's remainder is within 40 cards' cost, so together they pass
   the cap by at most the cards they have in flight (unless one spends more than 40 cards' worth in
   about a second, which takes a concurrency well above the default 4); a card both happen to ask
   is paid twice, a fraction of a cent.

   **Stage or suggest.** The block's `mode` says which, and `modeReason` why (`tier1ModeFor`).
   **Stage mode** applies to a (question set, model) whose DR defaults are verified on held-out
   labels (`fit: "held-out"` in `bands.ts`: on B5, the viewer corpus, both bands had at least 30
   cards and Wilson lower bounds at or above the targets; see
   [TIER1_CALIBRATION.md](analyzers/TIER1_CALIBRATION.md) section 7), for the serving and the
   criteria that run had, unless `tier1.json` overrides the thresholds or sets `"mode": "suggest"`.
   **No shipped model is in stage mode**: Clef's defaults are `in-sample`. In stage mode the accept band is planned and staged
   like Tier-0 decisions without the agent: within the run's `layers` (an answer outside them stays an
   escalate card), validated (an add that doesn't validate comes back as a `needs-attributes` card),
   never retyping a modelled element, with its relationships, and with `origin.confirmed: "auto"`.
   The not-element band is hidden: counted in `unchanged.tier1NotElement` and `tier1.hidden`, their
   names listed in `unchanged.tier1NotElementCards`, not carded and not recorded as a decision (the
   next run hides it again from the cache; `dr analyzer classify` lists every card's band in its run
   output). To see the hidden ones as cards, the agent calls the run with `tier1: false` (Tier 0 only),
   or the user sets `mode suggest`; `next` says so. Escalated cards stay cards with their hint, and
   an `acceptTier1` call runs as a normal run (`next` says it was ignored). `preview` asks Tier 1
   nothing, so its counts don't include what stage mode would stage or hide.
   `next` tells the agent to tell the user what was staged and hidden. The user opts out with
   `dr analyzer tier1 set mode suggest` (and back with `set mode auto`); `stage` can't be written,
   and no tool writes `tier1.json`.

   Every other model runs in **suggest mode**: Tier 1 alone stages nothing and hides nothing. `acceptTier1: true` is the agent's one
   call for the accept band, once the user agreed: a normal run with the extraction changeset's
   `since` and `layers` that answers from the cache only (it sends nothing) and plans each accept
   decision through the same code as a Tier-0 decision (matching by type and id, naming,
   attributes, validation, and so its mapped relationships). It stages exactly what the agent was
   shown: only a card the extraction record carried in the accept band with the same layer and
   type. An accept answer the agent wasn't shown (cached by `dr analyzer classify`, moved into the
   band by a threshold change, or changed since) stays an escalate card with a `reason`, and `next`
   says to call `codebase_extract` without `acceptTier1` first. With `layers`, an accept answer in
   a layer outside them is shown as escalate with why, since the run couldn't stage it. It is refused while Tier 1 isn't on, for a model with no thresholds, and with
   `page`, `reject`, `clearRejected`, `preview` or `tier1: false`. `tier1: false` skips Tier 1 for a
   run whatever `tier1.json` says. A Tier-1 answer never retypes a modelled element. A page,
   `reject`, `clearRejected` or `preview` asks Tier 1 nothing; pages show the stored hints.
   `debug.applyNotElement: true` in `tier1.json` (a tuning switch, not in the tool's schema) makes
   `acceptTier1` also record the not-element band, as shown, as not-an-element decisions.

   **Who decided it.** Every add and relationship-add `codebase_extract` stages carries `origin`,
   beside `after` in `changes.yaml`: `{by: "tier0", rule}` for a Tier-0 rule or node mapping (`rule:
"edge:<CBM edge>"` for a relationship between elements the run didn't add), and for an accepted
   Tier-1 decision `{by: "tier1", rule: "tier1:dr-qset-2", provider, model, upstream?, p, confirmed:
"agent"}` (`"auto"` when stage mode staged it). A relationship inherits the origin of the decision that created its end (a Tier-1
   end first). Landing never writes it into an element; an unstaged change's tombstone keeps it;
   changesets without it read as before. The extraction record's `staged` entries carry the same
   origin (`agent` for a card the agent staged). `tier1_status` shows Tier 1's state, provider,
   model, where its keys come from (never their values), the month's spend against the cap and by
   source, and the cache; `probe: true` sends the probe (a fixed synthetic card, no project code)
   and records its cost. The visualization server serves the same body, without the probe, at
   `GET /api/tier1`, and `GET /api/changesets/:changesetId` returns each change's `origin`.
   `changeset_show`'s summary, `changeset_brief` and `dr changeset staged` show it in one line
   (`tier1 clef p=0.82/0.71 confirmed=agent`, `tier0 node-mapping:Route`).

3. **The agent.** Narrowed and undecided symbols come back as cards, 25 a page (at most 50): the
   symbol, its file and lines, signature and docstring, the candidate types (or the analyzer's
   default as a `hint`) and why Tier 0 couldn't decide. A card's `name` is one `model_add` turns into
   the id extraction would give the symbol, with dots and slashes as word breaks: a module's is its
   path without the extension (`src utils graphDegree`, so `…applicationcomponent.src-utils-graph-degree`),
   a route's its method and path (`GET owners ownerId`). A response is kept under about 15 KB, the one
   budget every dr tool keeps to (40 KB with `detail: "full"`,
   [#2589](https://github.com/tinkermonkey/documentation_robotics/issues/2589)), and a `detail: "compact"` view, with what its cards
   repeat (each file's `sameFile` elements, a rule's suggestion fields, a hint) said once per page
   (`sameFileElements`, `suggestionRules`, `hints`;
   [#2542](https://github.com/tinkermonkey/documentation_robotics/issues/2542)). An answer that would pass it first leaves its reading notes out
   (`notesLeftOut` says so). When the other lists alone (candidate deletes, updates,
   `retyped`, recorded decisions) would still pass it, they list fewer items, and `listsShortened` says
   so (each `total` keeps the full count). A run whose evidence sections are still over (a range of many
   data folders and documents) folds them one at a time, in a fixed order, to their counts and the `list:`
   call that reads all of it: `contentChanges` to counts per folder, `acceptedGaps.contradicted` to each
   reason once, `scope.read` and `scope.notRead` to their first files (`list: "rangeFiles"` has every one), then those lists to their totals and `interpret.start` to its first
   lines (`foldedForSize` names each; nothing is dropped,
   [#2612](https://github.com/tinkermonkey/documentation_robotics/issues/2612)). An answer still over
   folds what earlier decisions did (`carried`), the helpers left out of links, the route files and the
   symbols of skipped groups, says once what it says twice, and last gives the range's files as counts;
   held items share one page of symbols
   ([#2911](https://github.com/tinkermonkey/documentation_robotics/issues/2911)). Then a page that would be larger has its cards shortened
   (`undecided.detail: "shortened"`, then `"compact"`, with a note). Before a card is left off a page, the
   other lists shorten further, down to their counts and `list:` calls, and only then is the page cut
   short ([#2879](https://github.com/tinkermonkey/documentation_robotics/issues/2879)): `undecided.cut`, `next` and the next steps all give the paging call that continues right
   after the cut. A cut page, and a read by `offset`, report `offset` and, while cards are left,
   `nextOffset`, with no `page` or `pages`: a page number would pass over the cards a cut left out. A response that can't fit even so says `overBudget`. `page: 2` and on read the run's cards without extracting again
   (`.dr/analyzers/extract/<changeset>.json`), with the run's `since` and `layers`. A page call, or a
   run into an existing extraction changeset, keeps that run's `since` and `layers`; with no
   `changeset`, a page or `reject` call reads the active extraction changeset, else the one staged
   changeset with a run at this commit (with several, it is refused and names them). One that names others, or one at another commit, is refused, and the error quotes
   both values. One read after the base model changed carries a warning. Files of changesets no
   longer staged are pruned. The agent stages its decisions with `model_add` (`sourceFile` and
   `sourceSymbol` from the card, `sourceProvenance: "extracted"`) and calls `codebase_extract` again, which finds those elements by
   their source reference and stages their relationships.
4. **Not-an-element decisions.** Code that is not an element goes back in `reject`
   (`[{card, reason}]`). `card` is a cardId (of the last run, or of an earlier run's card the agent
   has modelled since, even one it then unstaged), a symbol the extraction staged (one Tier 0
   decided, such as a crash demo's controller and route), the id of an element staged from it, or a
   bare symbol, `file#symbol` or qualified name only one of those has. An element id names every
   symbol the element's source locations name. Only an extraction changeset (one with cards, or
   that adopted waiting ones) is looked in, and in it only elements extraction staged or whose
   reference is `extracted`: a hand-written element is never unstaged. Such an element still staged
   for a rejected symbol is unstaged with the relationships staged for it, and the result lists it
   under `unstaged`, so the decision holds now and not only once the changeset lands. One that also
   names code that wasn't rejected stays staged, listed under `kept` with what else it names. One the
   base model already has stays, listed under `inModel`. A call with only `reject`
   or `clearRejected` records them and runs nothing else. They are kept per worktree, by file and symbol
   (a route by its file and normalised path, so a rejected client URL can't hide a served route), in
   `decisions.json` in the worktree's git directory (`<git-dir>/dr/extract/`, which git doesn't track and which goes with the worktree; each worktree starts from a copy of the main checkout's file, and a checkout's own earlier `.dr/analyzers/extract/decisions.json` is merged in the first time), until cleared. An element extraction staged that the
   agent unstages (the changeset keeps a tombstone of it) is recorded on the next run too, and so is
   one its changeset landed without (the first run after the landing records it, from the run's
   `staged` record). It stays recorded while that changeset is staged and after it lands, since
   landing without it confirms it; discarding the changeset drops the decision. Later runs, into
   any changeset, neither stage nor card those symbols, unless one has an element by then, and
   report the count in `notElements.skipped`. `clearRejected` (`true`, or a list of symbols)
   forgets them. Decisions are read and written under the run lock.
5. **Clusters (optional).** With `clusters: true`, the run also asks the analyzer for its
   architecture clusters (CBM's `get_architecture`: `system_structure`, started before the cards are
   built and polled after them for at most 20 s, and the Louvain `clusters` for at most 10 s; each
   call is cut off at its limit, never past the run's budget, and a `preview` asks for neither). A
   card in a component candidate that spans several files carries it as `cluster`, and
   `clusters.proposals` lists the largest such candidates (at most 10) with their known files and
   this run's symbols in them, for the agent to stage as application components or ignore. They
   are evidence only: nothing is decided or staged from them. `clusters.status` is `pending` or
   `unavailable`, with a `reason`, when the analyzer was still computing them or couldn't answer,
   and the run goes on without them; `clusters.communitiesMissing` says the same of the Louvain
   communities. Off by default: on the eval corpora they did not improve component assignment
   (docs/EXTRACTION_STRATEGY.md, "Architecture clusters").

   When several decisions cover one card, one set of rules says which it gets, whatever the order of the
   items and whether each says `none` or a type:
   1. A decision that names the card (`card`) wins over every group.
   2. Among groups (a `where` item, or a rule kept in `extraction-rules.yaml`), the narrower wins: the one
      whose cards are a part of the other's. The cards of the run are compared, not the conditions.
   3. Groups that say the same are no conflict.
   4. Two groups that disagree and only partly overlap, or cover the same cards, leave the shared cards
      open. Over a kept rule with the same cards, the call's item wins.

   Each item's result says what it matched and decided, and `skipped` groups the cards it matched and did
   not decide by reason, with the decision that took them (`by`) and what to do (`next`). An item that
   reaches cards no answer listed is held for `confirm: true`, alone; the call's other items and its
   rejects apply. An item that lacks an attribute its type requires is refused in the call as in its
   preview (`needs-attributes`, with `requiredAttributes`). `recorded` and `keptRules` say what a decision
   leaves behind for later runs, what it covers and how to undo it.

   Rules kept on two branches usually meet in a git conflict at the end of `extraction-rules.yaml`: keep
   both. The name `keep: true` gives a rule on one symbol of one file is that symbol's own, and the same
   rule twice is read as one, as decided last. Two different rules under one name are refused, by name.

   A decision stays in the range its run read. One that names no `since` and no `changeset`, after a run
   that read a range, is refused with the arguments to pass: it would cover the whole repository.

   On a `card` item, `element` names the element the card is, instead of `as`. One the plan has is staged
   under the plan's id and name; one the model has gains the card's code as another source location. A test
   case sketch stands for one test: a case written once and run over many rows (`it.each`, a loop) is one
   test, and any other live test is refused (`separate-test`) and keeps a sketch of its own.
   `description` is the element's, and wins over the docstring.
   On a `card` item `name` is the staged element's name (its id is that name kebab-cased), `attributes`
   also go with `as: suggestion` (for each card's suggested type), and a card that is `ambiguous`
   (its name matches an element another symbol took) is staged as its own element. With `decide` and
   no `changeset`, the active changeset is used when it is an as-built record (an extraction already,
   with the same `since`, or an empty one that says as-built in its name or description); the answer's
   `changesetChosen` says so. `acceptLinks` takes an item, a list, or a string (`"all"`, or one
   `source::predicate::target` key), and in an item `all` beside other conditions takes only what they
   select (as in `acceptDeletes`); `changeset_verify`'s `against` takes the as-built changeset's name
   as a string.

   A `reject` item names one of `card`, `files` or `relationship`. A `card` may name code no run showed, as
   `file#symbol` (a method as `file#Class.method`): it is recorded when the file is there and no element
   names it, with a warning when the file's text does not have the symbol. A file that changed since the
   run waits. When a `since` run has fewer cards than its range changed, `notElements.inRange` counts the
   symbols of the range that earlier decisions left out, and `list: "notElementsInRange"` gives each with
   its recorded reason and what changed: `now exported` (a JS/TS symbol the base declared without
   exporting it), `added` or `edited`. `inRange.nowExported` names the newly exported ones decided before
   their file was last written. The records stand: read the ones that may be elements now and decide
   them again. `files` is a file, a folder or a
   glob relative to the codebase root (`docs/**`, `scripts/`): every undecided card of the last run
   in matching files is recorded, as if each were named; an element the extraction already staged for
   a card in those files is decided, so it stays staged and the item counts it (`staged`; reject its
   element id to unstage one); a pattern that matches no card is refused, and the call's other items are still recorded. `relationship: {source, predicate, target}`, or its key `"source::predicate::target"` as a suggested link carries it, records a relationship that
   is not in the code (one the changeset stages or staged, or one the model has) under
   `notRelationships` in the same file; one still staged in the extraction changeset is unstaged
   (`unstagedRelationships`), and one the base model has stays (`relationshipsInModel`). A
   relationship extraction staged (the run's record keeps `stagedRelationships`) that is gone from
   the changeset while both its ends stay was unstaged: the next run records it too, and so does
   the first run after its changeset lands without it. Like an unstaged element, it stays
   recorded once its changeset lands, since landing without it confirms it; discarding the
   changeset forgets it. Later runs don't stage these (`notRelationships.skipped`), so a rerun on
   unchanged code after the decision creates no changeset. `clearRejected` forgets one by
   `source::predicate::target`. Relationship decisions are keyed by element id. A rejected one is
   never dropped: it lasts until `clearRejected`, even when its changeset is discarded or an end is
   unstaged. An unstaged one whose changeset landed is dropped once an end is gone: in neither the
   base model, read fresh from disk, nor any staged changeset (the element was deleted, or renamed
   to a new id). Element decisions are keyed by file and symbol, so a rename doesn't orphan them.

   When at least 20 cards are undecided and up to three folders that no model element names (the
   outermost such folder of each card) hold more than half of them, the result lists them in
   `ignoreCandidates`, and `next` suggests adding them to `.cbmignore` (and re-indexing) if they
   aren't product code, or rejecting them by `files`. A `since` run that reaches back more than 50
   commits, or leaves more than 200 cards, returns `range`: its commits, changed files and cards,
   and narrower `since` refs (10, 25, 50 and 100 first-parent commits back) with an estimate of the
   cards each would leave (this run's cards in the files it changes). `next` asks to check the
   range with the user. The run is never held back; `preview: true` gives the same counts, and
   what a run would stage, without staging, recording or writing cards, for checking a range first.
   `preview: true` with `view: {}` reads the cards that run would leave.

What it stages is only what differs from the model, the base plus the extraction changeset itself:

- An existing element matches a symbol by source file and symbol (`Parent.method`, the qualified
  name, `METHOD /path` with its parameters named or not), first for every symbol, then by the looser
  spellings: the bare name, a route's method and path (only on an operation that names no code, so
  another service's `GET /health` isn't taken), and a decided symbol's type and id on an element that
  names no code yet. Each element matches one symbol; a second symbol whose only match is taken comes
  back as an `ambiguous` card.
- A match whose code-derived fields are the same is left out. One that differs is an update of those
  fields only: a missing source location, an operation's method and path (compared with parameters
  and a trailing slash normalised and the method's case ignored, so `/owners/{ownerId}` stays), and
  the description from the docstring, only when the element has none or still has the one extraction
  wrote (`.dr/analyzers/extract/descriptions.json`): a description someone wrote stays. An update of
  an element the changeset adds rewrites the add. A match Tier 0 now types differently is listed in
  `retyped`.
- A decided symbol with no match is an add. On an empty model, that is the bootstrap. Re-running on
  unchanged code stages nothing.
- Relationships: the edge mapping's relationship for every mapped CBM edge with an end in scope,
  between two elements (staged, existing, or added by the agent from a card), when the model doesn't
  have it. An end with no element of its own (a method of a class modelled as a component) counts as
  the class or module it is in. `INHERITS` is `specializes` between two elements of a type the catalog
  lets specialize (entity classes); a test case's calls are `tests` where the catalog has the triple
  (functions, interfaces, services, operations); and a test that calls a served route by URL
  (`get("/owners/{ownerId}")`) is an `HTTP_CALLS` edge to it, so the test `tests` the operation.
- **A test case's calls are read where the case makes them.** The code graph holds a test file as one
  module node and its same-named helpers as one node, so DR reads the cases and their scopes from the
  file's text: a helper call follows the helper visible there, and a call of a value a factory made is the
  factory's (through hooks, destructuring, local helpers and wrappers). A test file the graph
  holds no node for still gives its cases (a full run reads every JS/TS test file that `.cbmignore` doesn't
  leave out), and `testFilesNotRead` names one that is there and can't be read. A case card says in
  `notFollowed` what could not be followed (not all of it); `list: "notFollowed"` reads it after the case is
  decided, as something to check, never drift. A pytest test's call through an import of its own
  (`from tools import docker as d`, then `d.container_logs()`) is read from its text, since the code graph
  holds no edge for some of them; a name the test binds or patches itself suggests nothing. A link says the
  case's code makes the call, not that the call is what the case tests.
- **A route is matched to the operation its handler already names.** A model often names an operation
  by its handler function (`list_proposals`) with `http_method` and `http_path` attributes. The route
  card's handler (its HANDLES edge) is that element, so the route matches it (when the element's method
  and path agree with the route's) instead of staging a second operation (#1561).
- **A symbol that moved is not offered as a second element (#2260).** When an element of the card's
  type names the card's symbol in a file where the code no longer has it (the element is a candidate
  delete), the symbol may have moved. The card becomes `ambiguous`, carries `movedFrom` (the element, the
  old file, the evidence) and points at `model_update` of that element; it keeps its suggestion, so the
  agent can still decide it as its own element. The element's candidate delete carries `movedTo`, and
  `acceptDeletes` with `all` leaves it out. A symbol an agent rule decides takes the same path. This is
  evidence from a name and a type, never a match: nothing is updated, staged or deleted until the agent decides.
  A `decide` item on such a card with `element` gives that element the new location in place of the old
  one. One without `element` is held, so no second element is staged by mistake: `separate: true` on that
  item stages it as its own element, and `confirm` does not release it ([#2381](https://github.com/tinkermonkey/documentation_robotics/issues/2381)).
- **Where moved code went is read from the range.** With `since`, `movedTo` also names the files of the
  range that declare the symbol now and did not at the base, so it is listed when the old file still
  imports or re-exports the name, and when no card asks. A declaration is read from the text: an import
  or a re-export is not one. A card whose lines are the lost code unchanged (but for indentation and
  `export`) is tied to the element even when its suggestion is of another type; a shared name alone
  never ties them ([#2797](https://github.com/tinkermonkey/documentation_robotics/issues/2797)).
- **Deletes are never staged.** An element is a candidate delete, with its evidence, when its file
  was deleted or renamed in the `since` range (`replacedBy` names the element staged at the new path; for a route the code no longer has, `replacedByRoute` names the route in the code that is it with segments added, scope parameters for one, or `replacementCandidates` the equally close ones: a suggestion from the path, for the agent to move the element's relationships onto its replacement before deleting it),
  when its file is missing (without `since`), or when the file has no symbol of that name and the name
  appears nowhere in it. With `since`, the file's text at the range's base decides which:
  `symbol-missing` when the file had the name there, or when the range added the file and another file
  the range changed newly declares the symbol; `reference-never-matched` otherwise (the file lacked it at the base, so the
  reference was wrong before the range, or the file wasn't there and the start can't show). The agent stages
  `model_delete` for the ones that are really gone. With `since`, an element with several locations is
  also listed when the range deleted, renamed or moved one of them: the others are in `otherLocations`
  and further gone ones in `alsoGone`, and the agent removes or replaces those locations or deletes the
  element ([#2317](https://github.com/tinkermonkey/documentation_robotics/issues/2317)). An element the
  plan deletes and the run does not suggest is in `plannedDeletesNotSuggested` with why, and so is each
  `acceptDeletes` id that names no suggestion.
- **Links whose calls are gone are listed, never staged.** With `since`, `linksToCheck` lists the model's
  links between elements that name code where one's code called the other's at the base and does not
  now ([#2712](https://github.com/tinkermonkey/documentation_robotics/issues/2712)). Both sides are read
  from the text of each element's own code, with the helpers beside it that the model holds no element
  for and a test file's hooks, so the base needs no index. A method is told from another class's by its
  receiver as far as the text says, and `stillUsed` says what may still hold the two together. Outside
  JavaScript and TypeScript a link is listed only when the caller's file no longer names the callee at
  all, and a call written without parentheses is not seen there. A call
  made under another name (an alias, a dispatch table, an injected dependency, an event) is not seen, a
  link no call ever supported is not read, nor are the links of an element that is gone, and the note
  names the code that could not be read. It is not drift.

`since` (a git ref) limits the run to the files changed between its merge base with HEAD and the
working tree, and a route with no file of its own is read only when its handler is in one of them.
DR's own folders (`documentation-robotics/`, `.dr/`) are never in it, nor are files that are neither
source code nor named by an element (a README, a lockfile). Cards whose own lines the range changed
say `changedInRange: true` and come first; `undecided.changedInRange` counts them. A change is
credited to the innermost card it touched: a class whose only changed lines are in a changed method
card isn't flagged. Code deleted from inside a symbol counts for that symbol, not for the member
whose last line it follows. A module card is flagged only when the range added its file, or renamed
a file to its path.

**One change of a range.** A range can hold other work's commits. `files` with `since`, and no
`changeset` that already holds a run, limits the run to those files of the range: a file, folder or glob
from the codebase root, such as the list `git diff --name-only --no-renames --relative <base> <head>`
prints for the change (a PR's file list does too). A deleted file is named like any other, and a rename
brings both its paths. The scope is by file: in a file another change of the range also touched, that
change's symbols show too. Everything the run returns or records covers only those files. `scope.limitedTo`
counts and names what was left out (`list: "leftOut"` has them all) and, in `notMatched`, each entry that
names no file of the range and why; when none does, or the list is empty, the call is refused. The record
is a verification record of its own (`extract-<base>..<head>-files`), never a reconcile or a bootstrap,
and its metadata carries `scope.limitedTo`. Later calls into it keep the limit, with or without `files`;
a decision that names neither `files` nor `changeset`, when the latest run of the range (at this commit or
an earlier one) was limited, is refused naming that run, or goes on in it when its changeset is active.
When a later commit of the same change touches more files, name the record as `changeset` with all of
them: a longer list that covers the old one extends the limit (it becomes the limit), and the decisions
stand. A pass that
reads or plans only part of the record (fewer layers, `forAdded`, a decision) never extends it. `changeset_verify` against such a record reports a planned item it
can't place in those files as unverifiable, never missing or matched, and the drift rule credits the
record for those files only. A symbol moved into a left-out file reads as removed. A dr older than this
ignores `scope.limitedTo` and reads the record as the whole range's.

With `changeset` naming a run that exists, `files` narrows one pass inside what that run read, as
before: the run's other cards and suggestions stay.

Which symbols changed comes from codebase-memory-mcp's `detect_changes` when the analyzer can
answer for the range: its changed symbols (seeds) flag the cards, in place of DR mapping git's
changed lines to them. DR maps the lines itself when the analyzer has no `detect_changes`, when the
call fails, when the index hasn't seen an uncommitted edit, when CBM diffed from another merge base,
or when CBM missed a file git says changed. `scope.changedSymbols` says which was used
(`method: "detect_changes"` with its seed and caller counts, or `method: "git-hunks"` with the
`fallback` reason). A call that fails because the analyzer can't resolve a commit is asked once
more before falling back; `detectChangesFallback` then says to run again, since git resolved the
range and re-indexing changes nothing. Module and route cards keep the file and line rule either way, since CBM
seeds neither, as do the test case and test suite cards DR makes from `it()` / `describe()` calls
(no CBM node is theirs to seed). So do the cards of a file CBM seeded whole (`whole_file`, which
CBM 0.12.1 does for a pure insertion) unless git says the whole file changed (a file new in the
range); `lineRuleFiles` counts them. The index's freshness is still judged by git HEAD (above): `detect_changes` says
what changed, not whether the index is current. With `detect_changes`, `impacted` lists existing
elements whose code calls what the range changed (CBM's inbound `CALLS` walk, two hops), each with
the calling `symbol`, its `hop`, and `via` and `viaEdge`, the symbol and edge it reaches the change
through; a caller with no element of its own is credited to its class or module (`rolledUp`).
Elements whose own code changed are left out. They are review hints, never staged, and `next`
names the first few.
`layers` limits it to those layers. The changeset (`changeset`, default `extract-<short sha>`,
`extract-<base>..<head>` with `since`, or `extract-<sha>+worktree` for a range of uncommitted edits
only) is created when absent and reused when staged. With none named, a run goes on with the staged
as-built record of the same range and plan, whatever commit it was read at, and `changesetChosen` says
so. A default name says where its range ends, so a call that writes the record at another commit renames
it (`changeset.renamedFrom`); `codebase_extract` in this checkout still takes the old name, and other
tools take the new one or the id. A name you gave is kept. When a `since` run finds an earlier record of
the range that it does not update (other layers or purpose, a commit no longer on the branch),
`changesetChosen` names it, says why and gives the call that goes on with it
([#2914](https://github.com/tinkermonkey/documentation_robotics/issues/2914)). Everything is staged in one write. A run never replaces the active changeset
([#2472](https://github.com/tinkermonkey/documentation_robotics/issues/2472)): `stillActive` names it,
and only a bootstrap or a reconcile becomes active, when nothing is. A write with no
`changeset` stages into the active one, so name the as-built one as `changeset` to add to it by hand. The run is compared with the active
plan (or the plan an active verification record verifies), or with the one `plan: "<id or name>"` names
(with `since`); the result's `plan` says which. A named plan does not decide the purpose: that follows
`since` as it does with no plan (the reconciled commit makes a reconcile, any other `since` a verification
record naming the plan).

A `since` run also names what the range changed, by git's changed lines, with or without
`detect_changes`. `onChangedFiles` lists the model's elements sourced to a changed file, each with its
`reading` as `changeset_verify` gives it: `changed` (a symbol it names holds a changed line, or it names
the whole file), `unplaced` (its symbol could not be placed, as in a file the index is behind on) and
`unchanged` (its file changed elsewhere). The run's own adds and deletes are left out; unlike
`changeset_verify`'s list, elements a plan covers are kept. `usedByChanged` lists elements whose own code
didn't change but that the changed code calls or runs. `why: "condition"` says when the call happens may
differ: a condition around it changed, or, for a call made for what it does, an earlier `if` that leaves
before it changed, or a condition reads what a changed function returns. `why: "changedLine"` says it is
called, or run as a program, on a changed line. A program is tied to the `technology.systemsoftware` element named for it. A
callee that more than 8 symbols outside test files call is listed last with `callers`. Calls the index
matched by name alone are left out, test files are not read, a removed condition leaves nothing to read,
and outside JavaScript and TypeScript only calls on changed lines are found. A run answer shows up to 10
`onChangedFiles`, their counts alone when the cards need the room, and counts `usedByChanged`
(`detail: "full"` names those elements); `list:` reads either list whole. Both lists are leads to read,
never staged: most need no edit.

Decisions stay with their as-built changeset
([#2454](https://github.com/tinkermonkey/documentation_robotics/issues/2454)). Each is recorded with a
hash of the code it was made on, so a later run compares the symbol itself, not its lines: moving it, or
changing only its indentation or blank lines, changes nothing. A decided card whose code changed is listed first with
`checkAgain` (what was decided, and why), and
stays staged until the agent decides it again. A renamed test's sketch follows the test when its body is the
same and only one test fits. A staged item follows its symbol to a new name, or to a file that declares it
under the same name once the old one has neither, when the body is the same. A staged item whose symbol is gone from the code is unstaged; one that can't be
confirmed (the file still has its name, the file left the range, you added the element by hand) is listed to
check. A file the index is behind on, and a run narrowed to some files or layers, settle nothing. `carried` in the answer
has all of these. New cards are always offered: no decision is applied to a card it was not made on, except
by a kept rule.
`planCoverage` pairs the plan's elements with the as-built side by the matcher `changeset_verify`
uses (`matchPlannedElements`: id, name, then source file and symbol). A planned update of an element the
model has is `staged` when the run stages it. Otherwise it is a candidate with `codeChanged` when the range
changed the element's code (read the change, and `model_update` it if it is what the plan says; a deleted
or renamed file counts), and `none` when it did not, or when a run limited by `files` did not read it ([#2720](https://github.com/tinkermonkey/documentation_robotics/issues/2720)).

An element whose code is gone is a suggested deletion (`candidateDeletes`), never staged on its own
(the founding rule, #1492: agents interpret everything). Each carries its evidence (`file-deleted`,
`symbol-missing`, `reference-never-matched`, `file-renamed`, `file-missing`). The agent reads the code
and accepts what is really gone with `acceptDeletes` (by evidence, files or ids), which stages the
delete with the relationships that name it, marked `origin: {by: agent, suggestedBy:
candidate-delete:<evidence>}` and listed in `staged.deleted`. An element other elements still
reference is not staged and says so. A likely rename or move (`renamedTo`, `movedTo`, or an element the
plan updates), or an element with other locations (`otherLocations`), is taken only by its id: `all`, an evidence kind or files leave it out, and the answer's
`deletes.heldBack` names each one, why, and the exact `acceptDeletes: [{ids: [...]}]` call. An item that
matched nothing says why in its `message`, and a shape `acceptDeletes` doesn't take is refused with the
forms it takes ([#2588](https://github.com/tinkermonkey/documentation_robotics/issues/2588)). Relationships work the same way: the edge mapping's links
(calls, usages, tests links inferred from a test file's name) are `suggested.links`, each with the
CBM edge, call sites and resolution confidence, and `acceptLinks` stages the ones the agent accepts
(origin `{by: agent, suggestedBy: edge:<CBM edge>}`). A call belongs to the element whose source names
the calling or called symbol (the function before a feature or service that names it too), then to the
one around it (its class, or for a call the function or method its line is in, as for a closure, also
when that caller's file is outside the range), then to an element sourced at its whole file, which
`rolledUpEnds` says; never to an element whose code is in another file. When the analyzer gives a call to
the file, a variable or another closure of that name, the call site's `writtenIn` names the function its line is in. The analyzer keeps one entry for
all the closures of one name in a file, and gives a closure in a class method to the file: when two
functions reach the same callee through such closures, it has the line of one call only, and the other's
link is not suggested. A call made
through a private function or method with no element is its modelled caller's, as `CALL_VIA_HELPER` with the helper in
`via`, unless the helper's card suggests an element; a private method counts though its class is modelled
([#2774](https://github.com/tinkermonkey/documentation_robotics/issues/2774)); a helper more than three elements call, or one reached only through more than three helpers, is
listed in `helperCallsLeftOut` for you to read instead ([#2367](https://github.com/tinkermonkey/documentation_robotics/issues/2367),
[#2387](https://github.com/tinkermonkey/documentation_robotics/issues/2387)). `changeset_verify` lists a planned link or
deletion that extraction suggested and nobody decided under `suggestedToCheck`, not as missing or
not done. A suggested link nobody decided that names an element the build adds, and is neither planned nor
built, is in no list: a note names it ([#2813](https://github.com/tinkermonkey/documentation_robotics/issues/2813)).

Against an as-built changeset, a planned `depends-on` or `uses` link the built side lacks, suggested or not, is
matched when the source's own code calls the target, closures inside it included: the TypeScript type checker ties
the call to the target's declaration, and the match's `reason` names the line
([#2709](https://github.com/tinkermonkey/documentation_robotics/issues/2709)). Only the code the built side names for each end is read. A link
stays listed when the call is held under a name another element names, when a symbol is declared twice at one
depth, when the two ends are the same code (or a class and its own member), when that link is recorded as not in the
code (a note then gives the call, for you to settle), and when the code is not TypeScript or JavaScript.
Another link the built side holds between the two is named in the match's `reason`. A matched link that only your own
edit of the as-built changeset holds (no suggestion behind it, and the code read shows nothing) is marked
`unbacked`, counted in `summary.relationships.unbacked` and said under `confidence`
([#2806](https://github.com/tinkermonkey/documentation_robotics/issues/2806)); its reason says whether the code was read, or couldn't show it. Extraction stages no relationship deletes, so a planned relationship delete whose link the
built side still has is listed under `deletionsToCheck`, with the files to read (and the call path, when
the code graph still joins the ends), and is not counted as not done (#2400). When the range removed the
call from the source to the target, the source's code makes no such call now and the code graph has both ends and shows no
other path of calls, the delete is a probable match instead, to confirm in the code (#2742); the delete of a `tests` link always stays to check, since a test can reach its
target in ways neither its text nor the graph shows. A planned link with no direct link in the build, whose two ends are matched and name code, is
looked up in the code graph too (when an analyzer has indexed the code): if a path of up to five calls
joins the two symbols (through an inner closure, a private helper, a dynamic import or a method on an
instance), the link is listed with the path under `callPathsToCheck`, not as missing and not as matched.
The agent reads the path and decides whether it is the relationship the plan means. `dr changeset verify`
reads the same code graph as the tool, so both give one answer for one plan, record and index (#2735).

A plan that has already landed has no as-built changeset to compare with: extraction stages only what
differs from the model, and the plan's elements are in the model now. `changeset_verify` with
`against: {code: true}` reads the plan against the code graph instead and returns evidence, not a ruling:
per planned element, whether its symbol is in the code (in its file, or by name in other files, which it may
have moved to), and per link, whether the code calls from one end's symbol to the other's, directly or
through other symbols (with the path). A link that is not about calls can read "no path" and be right.

`absent` is for code that was read: the symbol's file does not name it (or is gone) and the graph has it
nowhere. The graph does not hold every declaration (a C or TypeScript file-level constant, for one), so
a symbol it lacks while the file names it is not checked (`kind: notIndexed`, with the line), and so is a
link with such an end, which no call path could have been looked up for (#2371).

An index stale only in some source files still answers (#2597): an item whose symbols are in a stale file is listed
not checked (`kind: staleIndex`, with the files), never absent or "no path", and stale files the plan doesn't name
are only named in `staleIndex`; each comes with the exact `codebase_index` call that refreshes the index. Only a
missing index, or one stale as a whole (no git HEAD, another analyzer's), refuses, and says the call that makes it.

`codebase_verify` and a `codebase_extract` that does not index first (a preview, `autoIndex: false`) answer the same way
(#2603): what sits in a stale file comes back under `staleIndex` and, in verify, as `not_checked` (neither in step nor
drifted), so a layer that held anything out reads `partial`, `drifted` or `not_checked`, never `in_step`; in extract, candidate deletes and test sketches in those files are held out, counted, and their first few named
(`staleIndex.held`), and every one is listed by `list: "heldDeletes"` and `list: "heldSketches"` (paged: `limit`, `offset`),
and their cards stay for you to read. Nothing is staged, rejected or deleted for it. A test sketch the extract can't judge because its file
still quotes the title is listed in `sketchesToCheck` (#2600), not skipped: once, with each location (`locations`) whose
file quotes the title.

The code form answers compactly by default, so a plan that is mostly beyond the graph's sight (configuration,
Ansible, workflow files) still fits one result: elements and links come back as one line each, and what the
graph can't check is counted and grouped by reason (`notChecked`), each group with a few ids, the files to read
and the call that lists the rest. Those are items to check, never missing. `sections` (`elements`,
`elementsNotChecked`, `relationships`, `relationshipsNotChecked`, `toRead`, `sourceReferences`) pages a list, and with
`detail: "full"` gives it whole; `ids`, `layers`, `milestone`, `limit` and `offset` narrow and page it as they
do the as-built form (#2163, #2458). A planned `depends-on` whose target element stands for a whole file (a
module) is looked up too: if the caller's code reaches another symbol of that file, the link is listed under
`callPathsToCheck` with `toFile`, the path and the other elements that name the reached symbol. It is never
counted as built: whether a call into one export means the module-level link holds is the agent's reading
(#2479).

A run creates a changeset only when it stages something. One that stages nothing creates nothing, so no
empty changeset is left in the tracked tree
([#2284](https://github.com/tinkermonkey/documentation_robotics/issues/2284)); only `intent` on a bootstrap
or a reconcile makes one before that. If it leaves cards or candidate deletes, the decision that stages
first makes the changeset, or `changeset_create` with the name in `next` (which makes it active) for
`model_add`; its cards wait in `.dr/analyzers/extract/pending.json`, where `page` and `reject`
read them, and the changeset of that name adopts them (with the run's `since`, `layers` and plan) on the next `codebase_extract` into it, or on a `reject` that unstages from it.
Waiting cards are only for the commit they were read at: after HEAD moves they are dropped, not
adopted. It returns what it staged by layer, what
it left unchanged, the candidate deletes, the first page of cards and the next steps. A `since` run
with a plan active before it is the verify workflow, and its next steps say so: stage the cards
named after their symbols (never the plan's elements, never copies of them), ask the user about the
ones that can't be placed, re-run for relationships, then `changeset_verify`; after verify the plan
lands, not the as-built changeset, which is discarded or kept as a record. A verify run that stages
nothing says so too: with cards left, the same steps, and the first decision that stages makes the
as-built changeset (the plan stays active); with nothing to
decide, that nothing in the range is observable or differs from the model, that the plan is still
active, and, since no as-built changeset exists, to verify with `against: {code: true}`, which reads
the plan against the code. When no symbol was read from the changed files (Ansible tasks, templates,
other configuration), no verify is offered, since one would have nothing to compare: the steps are to
read those files against the plan (`against: {code: true}` still lists the files to read per element,
if a list helps) and to set the source references confirmed with
`changeset_adopt_source_references`. An answer of no cards says how many of the range's files it
did not read and their kinds ([#2808](https://github.com/tinkermonkey/documentation_robotics/issues/2808)).

Its record of what it staged (`.dr/analyzers/extract/<changeset id>.json`, the `staged` list read by
`changeset_verify`) holds the elements it staged itself and those the agent staged from its cards:
a re-run records a card whose symbol an element added in the changeset now names, with that
element's id. Each entry carries the `name` and `attributes` the element was staged with (for a
card, as the element was when first recorded). The record also lists the updates extraction staged
(`updated`: element id, the fields it changed and, in `values`, the value it wrote for each, keyed
like `fields`: `description`, `source_reference`, `attributes.<key>`; the latest run's value wins;
an update folded into an add included; an entry
goes when its change is unstaged or the element rejected), the ids it listed as candidate deletes
(`candidateDeletes`), both accumulated across runs, and earlier runs' cards whole (`earlierCards`,
with their candidates, name and proposed element). Waiting cards (`pending.json`) carry the same
fields. `isExtractionChangeset(projectRoot, id, name?)` says whether a changeset is one it
stages into.

### What `changeset_brief` reports

By default the brief is compact, so it fits in one tool result: 12–17 KB for a 10–12 element plan
on heimdall, 11 KB for the 144-element petclinic bootstrap (the full brief is 60–68 KB and 470 KB).
It holds:

- the changeset's description in full (decisions are recorded there);
- counts by layer and operation (`byLayer`, `summary`) and the reach;
- gaps, one line each (`element: kind: detail`);
- `descriptionMentions`, when the description names elements the plan changes nothing for, as two
  lists: `unchanged` (the model has them) and `notInModel` (a missed add, or a mistyped id). Only
  full ids of spec types are read, never loose words, and an element named as context is expected there;
- accepted gaps on the changed elements, one line each (`element: accepted: triple: reason`, marked
  `staged here` or `contradicted by` a relationship the plan wires anyway);
- intent: `counts` of the traced, untraced, unanchored and `noCatalogRoute` elements, the first 30
  ids of each list (`limit` changes the 30, and `intent.more` says which lists are not whole), and
  `walk`: the trace's `maxHops` and `hubThreshold`, and how many elements the hub rule stopped (listed apart as `notWalked`, not as untraced);
- `netZero`, when the plan stages an add and a delete of one element: the two cancel, so the element is in no count, and `changeset_unstage` takes the pair out;
- drift, with the overlap as lines and the base changes as counts plus the changed and removed ids;
- unwired connections counted per layer: only the links an element of its type is expected to have (required, high-strength, or carried by an existing element of the type), plus `optional` (the other catalog triples) and `preexisting` (an updated element whose type and relationships the change leaves alone) counted apart; the listing is opt-in: pass `unwired`;
- `codeTouched`, the files of the changed elements, and `neighborFiles`, the files that hold only
  existing elements next to the change (the build must not break them);
- open annotations, one line each;
- `changes`: each changed element's id and operation (its type is the id's second segment), its
  description cut at 160 characters, its `sourceFiles` (the stored repo-relative paths, as
  `model_show` gives them), and its connections as `predicate → id` lines (`predicate ← id` for one from an
  element the change does not touch; `(base)` and `(deleted)` mark relationships the base has or
  the change removes). Attributes are in the full brief.

A large plan (more than 60 changed elements, such as a bootstrap) gets `changesByType` instead of
`changes`: per `layer.type`, the counts by operation and the first 5 ids, with how many more.
`sections: ["changes"]` lists every element. A smaller plan is counted that way too when its elements
would pass the answer's budget. Past 30 entries, the untraced ids are also counted per
`layer.type` (`untracedByType`), the delta's lists hold their first 30 entries with their full
lengths under `counts`, and gaps that say the same thing (a bootstrap's unconnected adds, a peer
pattern many elements of one type lack) share one line with the count and the first ids. Each of
these is a summary of the whole list, and `more` names the `sections` call that pages through the
items. The 30 is `limit` and the 5 ids per type is `idsPerType`: both are the caller's to change.

**The compact brief keeps to 15 KB** (`targetBytes` changes it), whatever the plan (#2699). Past it,
a changed element's connection lines are cut (`connectionTotal` says how many it has), the lists
share the room, `page` gives each cut list's `totals` and `returned`, and `more` names the `sections`
call that reads them. The plan's description is never cut. A `limit` does not override the budget.

`detail: "full"` returns the full brief described below. When that passes 40 KB, what one tool result
holds, it comes a page at a time under the same names: `page` gives each list's total
(`layers`, `intent.untraced`, `unwired` and so on), `more` the next call, and `connectionPage` marks
an element whose connections are themselves a page. `targetBytes` raises the size. On the CLI,
`dr changeset brief --detail full` prints it whole unless `--target-bytes`, `--limit`, `--offset` or `--connection-offset`
is given. `sections: [...]` returns only
the sections named, under a small header: the revision and its token, the changeset's
id, name and status, and the summary counts. Every top-level block of the compact brief is a
section: `summary` and `byLayer` (the counts alone; `summary` also pages a long `netZero` list), `reach`, `changes`, `changesByType`,
`changeset` (the description, and the drift in its compact form unless `drift` is named too, so the
drift is named once), `drift`, `layers`, `unwired`, `intent`, `gaps`, `descriptionMentions`, `acceptedGaps`, `codeTouched`,
`neighborFiles`, `feedback`, `relationshipChanges`, `alreadyInBase`, `delta` and `review` (the
reviewer's verdicts, every one). Other answers carry `review` too, cut to a quarter of their size when
long, the `drop` and `ask` ones first, with `review.counts` of each verdict. With `since`, the
delta comes too, compact, in a quarter of the first page (later pages give its counts, and `more`
names the call that pages it); `unwired` or `unwiredLayers` count as naming `unwired`. With `since` and
no sections, the compact brief leaves out `changes`, since the delta says what changed.

`layers`, `types` and `ids` narrow the element sections: `layers` and `types` together (one
layer's services: `layers: ["application"], types: ["applicationservice"]`), `ids` by themselves.
A layer or type that is not one is named in `more`, since it keeps nothing. With `ids`, an element
lists the staged relationships into it from changed elements the answer leaves out, and ids the plan
does not change come back in `unchanged`, a card each (name, first sentence of the description,
change status, connections as the plan leaves them), paged with the answer's other lists.
`descriptionMentions` is about the plan's description, not its changed elements, so none of these
(nor `milestone`) narrows it.

Each section comes in a compact form:

- `intent`: the counts, the untraced ids, the unanchored as `element → added intent element`, the
  `noCatalogRoute` ids, `notWalked` (the elements the hub rule stopped the trace for: they would trace if hubs were walked through, so they are not counted as untraced) and `walk` (the trace's `maxHops` and `hubThreshold`, and how many elements
  the hub rule stopped). The traced are counted; `traced: true` lists them, each as
  `element → intent element`.
- `gaps`: one line per gap, as in the default brief, without the examples.
- `descriptionMentions`: `unchanged` and `notInModel`, each as its count and a page of its ids.
- `layers`: each changed element with its type, name, description, attributes and changed fields.
  The connections the change adds or deletes are `predicate → id` lines, up to `maxConnections`
  (default 8) per direction, predicate and other layer; every other connection is counted in
  `connectionCounts` (`"tests ← testing": 40`, `"realizes ← application (base)": 5`), so lines and
  counts together are all of them. `otherLayers: [...]` lists only the connections into those layers.
- `unwired`: the expected unwired connections grouped by element type (`byType`: each connection once, with how many existing and added elements carry it and how many of the changed elements lack it), and the elements as a row each beside it (their counts per layer), the elements the change reshapes first and the `preexisting` ones after. Optional catalog triples are counted per element and listed only with `unwired: "full"`, which also gives every element's own entries.
- `codeTouched`: each file with its changed ids and a count of the neighbors in it.
- `drift`: the drift, its base-change lists paged with the answer's other lists (`drift.elementsAdded`
  and so on in `page.totals`); `driftLimit` and `driftOffset` page them apart instead.
- `changesByType`: per type, the counts and the first 5 ids; when a type has more, `more` names the
  `sections: ["changes"], types: [...]` call that lists them all.
- `changes`: the build view, below.

**Long lists page; nothing is dropped.** A limit here is a default, never a cut-off that leaves an
answer looking complete. Every list in a sections answer is the same page: `limit` items from
`offset`. The answer's `page` says where it sits, in the form the MCP tools share for several lists
paged together:

| Field        | Meaning                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------ |
| `offset`     | Where the page starts, in every list.                                                            |
| `totals`     | Each list's true length, by name (`changes`, `gaps`, `intent.untraced`, `delta.elements.added`). |
| `returned`   | How many items of each list this answer holds.                                                   |
| `nextOffset` | Where the next page starts. Absent when no list has more.                                        |
| `summaries`  | For each section the answer holds only part of: counts over the whole of it.                     |

Repeating the same call with `offset` set to `nextOffset` continues every list, and the pages
together are every item, once; `more` names that call with its arguments. With no `limit`, the page
is as long as keeps the answer near `targetBytes` (default 15 KB, `SECTIONS_COMPACT_TARGET_BYTES`,
the compact budget every tool keeps; about 40 KB fits one tool result), every list whole when they
fit, and never shorter than one item. A `limit` is the most a page holds: the page still stays near
`targetBytes`, and `more` says when it holds fewer than the limit; pass a larger `targetBytes` for a
larger page.

One element can have more connections than a page holds. It then lists a page of them, the ones the
plan stages first, with `connectionTotal` and `connectionPage`; `more` names the call that reads on:
the same section with that element's id and `connectionOffset`. Its own text is never cut.

Counts are always over the whole list: the
intent section's `counts` and `untracedByType`, a section's entry in `summaries`, the header's
`summary`.

The delta's lists (elements, relationships, accepted gaps, intent) are lists of the answer when
`delta` is named with `since`, under `delta.<list>` in `page.totals`. When it is not named, the
delta comes with up to 30 entries per list on the first page, fewer to keep to a quarter of it,
and only counts on later pages; `delta.counts` gives the full length of every list that is not whole.

`detail: "full"` with `sections` returns the named sections as the full brief has them, whole when
they fit 40 KB and paged past it: every trace with its path, each gap with its examples, every connection
with the other end's name and layer, the whole delta.

`sections: ["changes"]` is the build view: each changed element with its name, its description in
full, its attributes, for an update each changed field with its value before and after, its files,
and its connections as `predicate → id` lines. It carries what `layers` does for the build without
the other end's name and layer on every connection: 17 KB for a 12-element heimdall plan (`layers`
is 38 KB), 58 KB for the 144-element petclinic bootstrap (`layers` is 165 KB). `layers: [...]` and
`ids: [...]` narrow the element sections (`changes`, `layers`, `gaps`, `unwired`, `intent`,
`feedback`) to the changed elements in those layers or with those ids: the bootstrap's `api` layer
is 8 KB, its `testing` layer 32 KB. Without `sections` they narrow nothing, and the result's `note`
says so. On the 2,364-element bootstrap of this repository's own model, the `application` layer's
build view is 692 KB: the answer holds the first 33 of its 1,454 elements (15 KB), counts all of
them by type, and `more` names the call for the next page. A build reads a big plan page by page
this way, or one layer at a time: when the answer holds only part of the build view and no `layers`
was given, `more` also names the layers with their counts and the call for the first
(`layers: ["<layer>"]`), and each layer's pages follow their own next-page calls.

The full brief:

- **Changes by layer.** Each added, updated or deleted element with its type, description,
  attributes (and for updates, the fields that changed), and its connections in the projected graph.
- **Reach.** Layers the change touches, and layers it does not.
- **Gaps.** Within reason, every connection the spec models for a type is expected, though not
  every one will exist; the gaps below are where the brief can point at one mechanically. The
  planner still checks each changed element's allowed connections (`spec_type`) itself.
  - `unconnected`: an added element with no relationships at all.
  - `missing-required`: an added element lacks a relationship the catalog marks `required`. Which
    relationships are `required` is the spec's decision; none are marked today.
  - `peer-pattern`: the model's own convention. Peers are existing elements of the same type, in
    groups judged apart, so that none dilutes another: those that relate to one of the added
    element's neighbours the same way (another layout function that also realizes the layout
    service), and those sourced from each of its files (the other sketches of its test file, which a
    coverage target composes). Sharing a file says less, so a file's peers only add a direction and
    predicate the element has none of. A connection at least half a group has (and at least two), that the
    added element lacks, and that the catalog still allows, is reported with up to three
    examples. Elements marked `external` or `headless` (`type`, `kind` or `role`) are skipped, as
    is a connection that two or more elements of the type have already accepted as absent. On a copy of heimdall, planning a new layout function this way reports that its sibling
    functions each have an API operation realizing them and a test sketch testing them.
  - `contradicted-accepted`: an accepted gap the plan wires anyway. It is a gap to resolve, with the
    `gap_reopen` call that takes the decision back (or delete the relationship).
  - A peer-pattern gap the element has accepted (its `accepted_gaps`) is not listed here: the
    accepted gap is, under `acceptedGaps`, with `answersPeerPattern`.
  - An `unconnected` gap (an added element with no relationships) is not listed once every connection
    the element is expected to have is an accepted gap: its accepted gaps say `answersUnconnected`,
    with their reasons. A flagged gap does not answer it, and an expected link still open keeps it.
- **Accepted gaps.** Each added or updated element's accepted gaps, with the reason, who decided,
  when and the changeset (`stagedHere` when it is this one). An unwired connection that matches one
  is listed under the element's `accepted` in `unwired`, not counted. `contradictedBy` names a live
  relationship with the triple: the plan wires what the gap says is absent. See
  [Accepted gaps](#accepted-gaps).
- **Intent.** Added and updated elements outside the motivation, business and product layers that
  reach no element in those layers within four hops. A change that serves no stated intent is a
  question for the human. Each trace carries its `path`. The trace doesn't walk through hubs
  (elements with more than 15 relationships). Both numbers are arguments (`maxHops`,
  `hubThreshold`), and `intent.walk` names the values used and lists in `blockedByHub` the elements
  that do not trace but would, within the same hops, if hubs were walked through: the hub rule
  changes the answer, so the answer says where. The compact brief lists the untraced ones among them
  as `notWalked`, apart from `untraced`: the walk did not go far enough to know, so they are for you to
  check, or to trace with a larger `hubThreshold`. An intent element the changeset adds counts only when
  it traces to an existing one (`anchoredBy`) or is a requirement, feature or capability that realizes,
  satisfies or supports a goal or outcome, added or not (a bootstrap writes its goals in the same
  changeset; an added goal or outcome ends the trace); otherwise the elements that reach it are
  untraced and listed in `intent.unanchored`. Where several routes reach intent, the path shown
  prefers realizes, serves, satisfies, supports and composes chains to one through any other
  relationship.
  - A part traces through its whole, and an element through what it realizes. An element the walk
    leaves untraced is traced when an element that composes or aggregates it, or that it realizes,
    traces, at any depth and whether or not that element is a hub: a sub-view of a view that
    realizes a feature, a function that realizes a service with forty other functions. The trace
    names the carrier in `through`. The carrier must trace in its own right: a route down through
    one of its own parts, or through another element that realizes it, does not count, so a service
    that reaches intent only through one of its functions does not carry the others. No other
    relationship is followed through a hub.
  - `untraced` holds only elements that could be linked: their type has a catalog relationship to
    some motivation, business or product type. An element of a type with none (a sub-view, a schema
    composition, an application component) that does not trace is listed in `noCatalogRoute`
    instead: it can trace only through the element that composes, uses or realizes it.
  - Elements in the intent layers are not traced: they are what the others trace to. When a plan
    changes nothing else, `intent.note` says so, so two empty lists are not read as a fault.
- **Code touched.** Source files of the changed elements and of the existing elements one hop away.
  These are the files the build is likely to edit or must not break.
- **Feedback.** Unresolved annotations on changed elements and their neighbours.
- **Drift.** Whether the base model changed since the changeset was created (`isDrifted`), which
  staged changes the base now overlaps (`overlapping`: adds the base already has, deletes of what
  it no longer has, any staged change of an element whose base content is not what that change was
  staged on (`changed-in-base`) or that the base removed, deletes of elements the base has since
  linked (`linked-in-base`), and relationships the plan adds or deletes with an end on a base
  element that was removed since, as `endpoint-removed-in-base` with the `endpoints`) and, when the
  changeset has a base index, what was added, removed or changed in the base (`baseChanges`). The
  overlaps are always all of them; the five `baseChanges` lists are a page of 50 entries each by
  default, with exact `counts` and a `page` (`totals`, `returned`, `nextOffset`) that says what
  there is, and `describeDrift` takes `limit` and `offset` to read the rest (the viewer API passes
  them as `driftLimit` and `driftOffset`). Each
  overlap carries a `consequence` (what landing does about it) and a `resolve` (how the plan
  clears it). An edit to an element the plan only links to is not an overlap: the element keeps
  its id, and with it its layer and type. An update restaged on the base as it is now is not one
  either: a staged change is compared with the base through the `before` it recorded. Staged
  adds the base already has are counted as `alreadyInBase`, apart from the adds, for elements and
  relationships alike. New changesets record the base index (`base-index.json` in the changeset's directory);
  older ones report `baseIndex: "not-recorded"`. A record that never lands (a verification or upgrade record) keeps its `base-index.json` out of git with a `.gitignore` in its folder; a plan commits it, and a record still commits `extraction.json`. Only an overlap is a drift warning, and no drift
  refuses a landing: a commit lands the changeset and reports `overlapping`, and any other base
  change (another plan landing that adds, edits or removes other elements) is content-free. Without
  a base index a changed base hash warns without a full list, since the two can't be told apart.
  What could not be checked is said, not left to read as "no overlap": `notChecked` names staged
  changes that record no element they were made on (compared through the base index alone, and
  listed when the index can't tell), and, without a base index, the relationship changes that
  could not be checked against what the base removed. The landing summary, the CLI and the viewer
  API's drift carry it. A changeset without a base index still lands; `notChecked` says
  `changeset_update` with `rebaseline: true` records one. A re-baseline keeps the earlier index
  entry for an element whose change records no element, so it can't make a base edit read as
  current.
  The base hash (`baseSnapshot`, `v2:sha256:...`) covers the content of the base's elements and its
  relationships only, so a landing or an upgrade that changes no content is not drift; a hash
  recorded before CLI 0.7.0 (`sha256:...`, the whole model with its manifest) is compared with one
  made the same way.

### What `changeset_verify` reports

It compares a planned changeset with what was built. The built side is an as-built changeset
(`against: {"changesetId": ...}`), staged by `codebase_extract` with `since`, or the base model
(`against: {"base": true}`, with `"extracted": true` when the base came from extraction), once the as-built changes are committed. An as-built side the agent
writes itself proves little: a copy of the plan matches by definition.

- The plan is its net changes: an add then a delete is nothing; an add then an update is an add.
- Elements match by id; then by layer, type and name, ignoring case and separators; then by layer
  and name with a different type; then by a shared source file. Anything but an exact id is
  `probable`, with a reason. An ambiguous match is not guessed: it is reported missing, with the
  candidates. A shared file alone pairs no two elements that name different symbols in it (a
  qualified name, `Order.cancel`, keeps its type; a path that starts with `/`
  is compared whole): they must also read
  alike (description and name), and the planned element's own symbol (the first it names there)
  must not be found declared, where verify or `codebase_extract` can read the file (#2693). Test
  sketches name titles, not symbols, and pair on the file as before.
- Relationships match through the element matches. A different predicate or a reversed direction
  is a divergence, not a missing relationship plus an unplanned one.
- An element that existed before the plan (in its base index) is never a candidate for a planned
  add. Without a base index, unchanged elements with no relationship to the plan are left out, and
  the report notes it.
- A planned update is missing only when the build left its fields as they were before the plan; a
  field the build changed to something else is a divergence, with both values.
- The report lists matched, missing, unverifiable, unplanned, divergent (with the differing fields,
  both values, `null` where a side has none), planned deletions that still exist and planned relationship
  deletes to check, with counts in
  `summary`. `summary.matched` counts divergent matches too; `divergent` is the subset.
- **There is no one-word verdict; the evidence and `confidence` are what to read.** The report
  carries `confidence` (`high`, `medium` or `low`, with `because` naming what keeps it from high:
  probable matches, items extraction can't see, items listed for the agent to check, a warning), and `notes` say
  what the lists leave out. The `verdict` and `verdictText` fields were removed in CLI 0.11.0: one word
  can't say what the lists say, and the agent is the judge.
- **Compact by default over MCP.** An as-built changeset carries the branch's test cases, so the
  full report grows with the test suite: a 79-element plan against a bootstrap as-built changeset
  is 159 KB. `changeset_verify` returns the compact report (`compactVerifyReport`): the counts and
  `confidence`; missing, divergent and probable matches one line each; unverifiable items one line per
  reason; unplanned changes counted per `layer.type` (relationships per type pair); the warning;
  extraction's as-built share in counts; and `sourceReferences`. Every list is a page: `limit` lines
  (default 30) from `offset`, with every list's true length in `page.totals`, the next offset in
  `page.nextOffset` (absent on the last page), and `more` naming the exact call for the next page (the call's own
  arguments with the next offset). Without a `limit`, a page holds fewer lines than that when 30 would take
  the answer past 15 KB, the compact budget (`sized` says so), and fixed text gives way before the lines do:
  first the reading notes of the lists to check and of renames, which `sections` still carries, and a warning
  that `confidence.because` already says; then, where a list would still get under 5 lines, the leads of the
  changed files and of tests without a sketch are counted instead of listed and `interpret` says each source in
  a clause; then long notes are cut short, every one still there (`notesLeftOut` and `more` say what reads each
  whole). The summary
  counts are always over everything, unless `layers` or `ids` narrow them. `sections: [...]` returns only the named
  sections, each item in full, paged the same way (default 50 items per list), with the counts but not the explanation and leads the first answer carried; `detail: "full"` returns every field of the report; past one tool result
  (40 KB) its lists are pages too, one `limit` and `offset` over all of them, with `page` and the next call in
  `more`, and a large `limit` takes them whole. `dr changeset verify --json` prints the whole report.
- **A slice reads as itself.** With `ids` or `layers`, the counts are
  computed over the items they keep (an element by its id or layer, a relationship by either end), so
  a slice of a big plan is complete when its own elements are. `wholePlan` holds the whole plan's
  counts beside them, and `subset` says what the numbers cover. Ids that name no
  planned change say so, not "the plan is empty".
- **A plan, or part of it, already in the base.** A planned add already in the base, unchanged by the as-built
  changeset, would match itself. It is matched among the as-built changeset's new elements instead
  (by source symbol, name or file); when none names it, it is unverifiable with the reason, and so
  is a planned relationship already in the base. A committed plan, or any such element or link
  (`alreadyInBase`), is said first in the report's `notes`, and `confidence` is never `high`: only a
  committed plan's matches are called possibly the plan matching itself.
  `changeset_adopt_source_references` counts the planned adds with no source reference anywhere
  (none on the plan, none on an as-built match to copy) as `unreferenced`, with a `next` step.
- **A plan that changes only descriptions** can't be checked against code: every element is
  `unverifiable`, and a note starts "Not checked: the plan changes only descriptions". What can
  be checked is listed in `descriptionOnly`: whether each element's source files changed in the
  range and whether the symbols it names are still in them; elements with no source file have
  nothing to check. Read each description against the code.
- **Unverifiable: what the tools can't judge.** Beyond what extraction can't produce (next item), these cases go on the unverifiable list with a
  reason, never missing or "deletions not done": a planned add whose card a recorded rejection (an
  unstage or `reject`, or a project rule that says `none`) stopped, named with the changeset that
  recorded it and the `clearRejected` call (#2684); a planned add whose source file declares its symbol
  and the range left that file alone ("exists, unchanged in the range"), or changed it but the symbol
  was declared before ("exists from before the range": whether the range changed the symbol is not
  known); a planned delete of an element
  with no source reference; a data-store collection that is not a table (a file); an element
  sourced to files in a language the code index doesn't read (shell scripts); and a planned change whose source
  files are all ones extraction makes no cards from, by the same rule extraction uses (TOML, JSON, a workflow
  file, a vendored folder, a file `.cbmignore` leaves out), with the files to read (#2819). The last needs at
  least one of the files to be there, and covers a staged plan's adds compared with the base too. An add or update still reads missing for a file the as-built record staged or
  offered something from, an operation with a route, and a file whose text would name the symbol and doesn't (code in
  an indexed language, a Kubernetes resource). A delete still reads not done while a file names the
  element's symbol, unless the plan gives that code to another element; a deleted Kubernetes resource is for you to read. The files the index
  skipped are in `extraction.unindexedFiles` and a note: the agent extracts, models and verifies
  them by reading the code. The evidence is the file's text, not the code graph.
- **A link is missing only on evidence that the code lacks it** (#2803). Extraction doesn't derive every link
  the code has, so a link the build doesn't show is no sign that the build left it out. It is `missing` when:
  - an end of the link is not in the build; or
  - the code that would show it was read and doesn't use the other end, directly or through what it names in
    its file or a value of another; and the code index has both ends, and no path of up to five calls leads there.
    Code that holds a value with no type, or a name or type that doesn't resolve to its source, is not such
    evidence, nor is a search of the calls that stopped at its limit. Which end's
    code would show it follows from the predicate: the source's for `accesses`, `depends-on`, `uses`,
    `references`, `composes` and `aggregates`, the target's for `serves` (it runs from the called end), either's
    for `realizes` and `associated-with`. The reason names the code that was read.

  Every other planned link between built ends that the build doesn't show is `unverifiable`, marked
  `notFoundInBuild: true`, with what the code says of it and the files to read:
  - the line that names the other end, though the build has no such link (a class field's or a constant's
    initializer, for one, #2759);
  - the line where a function holds a data shape without naming it (#2707), names the target only inside a
    closure (#2734), or where a data shape names another as a member type (#2734);
  - a line that may be a use: a function of the file, a table of handlers or a base class that uses the target, a
    union the target is part of, a value with no type, the same name or string the compiler doesn't tie to it;
  - why the code could not settle it: another language than TypeScript or JavaScript, an end with no source
    symbol, code that can't be read, no code index of the code as it is
    now (or one without an end) to follow the calls with, or a kind of link no rule covers
    (`specializes`, `triggers`, `flows-to` and any other), which is never read as absent.

  Any of these may be a gap. `summary.relationships.notFoundInBuild` counts them (part of `unverifiable`), a note
  leads with the count, the compact report lists each on its own line before the other `unverifiable` items, and
  `last-verify.yaml` and the landing carry the number.

  A link to software the project runs (an external program or platform software, a technology service, an
  external application component) that has no source reference is `unverifiable` without the mark, against a
  built side from extraction: there is no code of its own to search (#2722). An element of another kind with no
  source reference is still asked for one.

  A planned `tests` link the build lacks is listed to check (`testsToCheck`, never missing) with the test and
  target files and a `reading` of the test (#2446): `refers` (the case names the target), `path` (helpers, a
  factory's result or calls lead there, listed as `file#symbol`), `no-path` (neither the text nor the code
  graph shows one) or `not-followed` (the way can't be followed or looked for: a test that starts the program
  as another process, a target with no code, no index). A planned `composes` link to a sketch stays
  `unverifiable`, since which coverage target holds a case is the model's choice; its reason says whether the
  sketch's file has the case. A link that a sketch rename carried over is a probable match when the built side or the
  base model holds it under the old id and the renamed case still refers to the target (#2713). The code
  behind links and tests is read with the TypeScript compiler, from TypeScript and JavaScript only
  (`cli/src/core/link-evidence.ts`).

- **Renames.** A rename of an element's id stages a delete, an add and one of both for each of its links.
  `renames` lists it as one change, with the links it moved, and `summary` counts what it folds as
  `renamed` (#2742). Deletes and adds staged by one call are paired by the code named, then the links
  moved (unless there are more deletes than adds, when links alone don't say which was renamed), then the
  description. Those that fit several ways are left as they are, with a note. `stillInCode` names code the
  old id named and the new one doesn't that its file still has: read whether the build left it behind.

- **Test cases without a sketch.** `testsWithoutSketch` lists, by file, the cases in the test files the
  range changed that no test case sketch names in the plan, the record or the model: `new` ones the range
  added and `older` ones the file had, `atRunTime` naming those titled when they run (#2419). A sketch of a suite or of the whole file covers the cases in
  it. JavaScript and TypeScript are read; Python, Go, Java, Kotlin, C#, Ruby, Groovy and Scala test files are named in a note, for you to read. Landing the
  plan, and its preview, warn about files with new cases, and about changed test files in other languages
  that have no sketch at all, and never refuse. To set a file aside, keep a rule for its tests:
  `codebase_extract` with `decide: [{where: {files: "tests/x.test.ts", label: "TestCase"}, as: "none", reason: "...", keep: true}]`.

- **Unverifiable.** When the as-built changeset came from extraction (`codebase_extract` has a record
  of it; its description, or elements that declare `sourceProvenance: "extracted"`, don't count), a
  planned change that the build lacks
  and that extraction can't produce is `unverifiable`, not missing, and is counted in no other category.
  What extraction can produce is read from the analyzer's mapping (`spec/analyzers/cbm/`): the
  element types of the node mapping and the Tier-0 rules (with their file conditions), the
  relationships the edge mapping makes between those types (as `relationshipFor` decides them, with
  from_types and to_types), and the attributes the node mapping fills. So intent (motivation,
  business, product) never is; an `api.operation` sourced to a barrel file (a package entry that
  re-exports) with no method and path is not, nor is one planned with no method, path or source
  reference (the reason says to give it a method and path, or the handler's file and symbol, to
  make it verifiable; when the build has unplanned operations, one of them may be it, so it stays
  `missing` with that advice); test cases are not in JavaScript or TypeScript files,
  which get no test cards; edges between infrastructure labels no mapping produces make nothing; a
  component's `assigned-to` a function is only when the function is a class method. Nor is an
  element the build may register by name: a tool, command or event named only in a string
  (`server.registerTool("diff_set", handler)`, `{ name: "diff_set" }`), with no declaration of that
  name for extraction to stage. This applies only to types that can be registered that way
  (application services, interfaces, functions, events and processes, and API operations), and only
  to a string used as a call's argument or a name property in a code file; a component or a schema
  is declared, so one the build only quotes stays `missing`. The reason gives the file, line and
  string. The evidence is the file's text, not the code graph, so a note names each such
  element and `confidence` is not `high` while one is unconfirmed
  (`cli/src/core/build-evidence.ts` reads the planned element's own source files and the files
  changed in the as-built changeset's `since` range). A planned element no file names stays `missing`. A planned update
  to a field extraction never writes (the description, an attribute the node mapping doesn't fill)
  that the build left alone is unverifiable per field (`unverifiableFields` on the match, or `fields`
  on an unverifiable element); `http_method` and `http_path` are code facts and are checked, with
  path parameters compared by position (`{ownerId}`, `:id` and `{}` are the same) and the method
  ignoring case. See `cli/src/core/extraction-observability.ts`. A plan whose observable part matches
  gets `match` with the unverifiable count beside it. Against a hand-written changeset every planned
  change is checked; against the base model too, unless `against` has `extracted: true` (the base
  holds a landed extraction of the build).
- **Descriptions are notes.** A description that differs (prose against a docstring, or extraction's
  placeholder text) is listed as `notes` on the match, not as a divergence. Don't edit the plan to
  match it. A planned update that changes the description still has it checked.
- **Where the as-built side came from.** It is read from `codebase_extract`'s own record of the
  changeset (`.dr/analyzers/extract/<changeset id>.json`), not from the provenance the elements
  declare or the changeset's description. A run that staged nothing leaves its record in
  `pending.json`; it counts for the changeset of its name, with a note when the code has moved
  since the run (a commit between extract and verify). The record is a plain file under `.dr/`: it
  is evidence of what extraction did, not tamper-proof.
  - An add counts as extracted (`fromExtraction`) when extraction staged its id (the agent's adds
    from cards are recorded there on the next run), or when its file and symbol are a staged
    symbol, a card or an earlier card. Its type must be one the card allows; for a card with no
    candidates (open, or an older record's earlier card that didn't keep them), one extraction can
    produce from that file. One that would match a planned add by id or name must also be named
    after its symbol (the symbol, its last part, the card's name, a module's file, or for a route
    the same method and path whatever its parameters are called), not after the plan's element.
  - An update counts when the record's `updated` lists it; a delete, when it is one of the record's
    candidate deletes.
  - An extracted element changed after extraction staged it is listed in `editedAfterExtraction`
    with the edits: an add whose name or attributes differ from what extraction staged, or from the
    value extraction wrote for a field it later updated on it; an update that changes a field the
    record's `updated` entry doesn't list, or holds a value other than the one extraction wrote
    (`values`, when recorded). It counts toward `fromExtraction`, but not as evidence: like an
    agent-added element, its matches are marked `builtByAgent` (with the edits), it counts toward
    the warning, and a note says the match rests on elements extraction didn't stage or that were edited after it.
  - Everything else is `agentAdded`, with its declared provenance and the reason. `byProvenance`
    still counts what was declared. Relationships count as `betweenExtracted` when both ends are
    confirmed. Agent-added adds that share an id with the plan's adds are `copiedFromPlan`, with a
    note, and a match against any agent-added element is marked `builtByAgent`.
  - When more than half the as-built elements (adds, updates and deletes) are agent-added, the
    report has a `warning` saying the comparison says little about the code. The
    extraction rule still applies then: turning it off would report what extraction can't see as
    missing and push the agent to add even more by hand. Without a record, the rule does not apply
    and nothing is confirmed.
  - Extraction makes cards only for symbols, so a new module's component gets in by hand. An added
    application component that names no symbol, each of whose files the range added and holds a symbol
    of an element the record confirms, is marked `notCounted` (`elements.notCounted`): it is left out
    of the warning's count on both sides and doesn't lower the confidence, and its match is still
    `builtByAgent` (#2822). Every other hand add counts.
- A `status` moved to a later lifecycle stage (planned → delivered, draft → automated; see
  `LIFECYCLE_FIELDS` and `LIFECYCLE_STAGES` in `cli/src/core/changeset-verify.ts`) is listed on the
  match as `lifecycle` and in the notes, not as a divergence. A move back, or to `deprecated`,
  `abandoned` or `cancelled`, is a divergence. The plan would still land with its own value, so the
  match carries `takeBuilt`, a ready `model_update` for the built status, on any element type;
  it is offered, never applied (#2831). A test file's sketch built as one per case gets it when every
  case has the later status; a sketch paired on a shared file alone (`fileOnly`) gets none.
- Against the base, verify can't know what the build changed, so "unplanned" covers only new
  relationships on the elements the plan adds. The report says so.
- **Accepted gaps.** An accepted gap on a planned element whose built counterpart has a relationship
  with its triple is listed under `acceptedGaps.contradicted`, with the built relationship; a
  `match` or `probable-match` becomes `diverges`. That holds for a gap staged in the plan, or one a
  relationship the build added contradicts. A gap the element inherits from the base, contradicted
  by a relationship the build didn't add, is older and not the plan's doing: it is listed under
  `acceptedGaps.preexisting` and in the notes, not counted. See [Accepted gaps](#accepted-gaps).
- **Source references the plan lacks.** A plan's code-level elements are drawn before the code
  exists, so they usually have no `sourceFile` or `sourceSymbol`. The plan lands and the as-built
  changeset is discarded, so landed as they are, the model can't tie them to the code, and the next
  `codebase_extract` offers their symbols again (adding one fails: its id exists). `sourceReferences`
  lists each matched plan element (an add or an update, divergent ones too) whose as-built match has
  a source location (file and symbol) the plan's element doesn't: `plannedReference`, the `missing`
  locations, and `adopt`, the reference the plan would carry (the plan's, with the missing locations
  added, a plan location naming only a file the as-built names with a symbol replaced; or the
  as-built's). A location the plan's own update takes off the element is not offered back (#2685).
  Its `next` says how to copy them. `changeset_verify` itself changes no element (it
  only notes what it compared, see [Landing](#landing));
  `changeset_adopt_source_references`, with the same `planned` and `against`, compares them again
  and stages the copies into the plan in one write (`cli/src/core/source-reference-adoption.ts`): an
  element the plan adds has its add rewritten in place, one it updates gets one more update from its
  latest staged state. It returns `adopted`, `skipped` (each with its reason) and what is still
  `missing`. Only an `exact` match is copied by default: a `probable` one (matched by name or source
  file, not id) may be another element, so it is skipped until the agent confirms it in the code and
  passes its planned id in `ids`. A match against an element extraction didn't stage
  (`builtByAgent`, such as a type no extraction rule makes, staged with `decide`) is listed and
  copied only once the agent confirms it in the code and passes its planned id in `ids`, since its
  reference is the agent's reading, not extraction's evidence; it is written with provenance `manual`. An extracted
  element edited only elsewhere (a description) still counts. A plan that is no longer staged is not
  written; the reason says to use `model_update`. A listed reference is also left in `skipped`, for
  the agent to check, when the code no longer holds it (#2275): its file is gone or no longer has the
  symbol's name (the as-built record was read before the symbol moved), or its file changed since the
  record was read while the plan's own reference resolves. Nothing is copied over a reference that
  resolves on a text check alone; the planned id in `ids` copies it once the agent has looked. A call
  with only the plan (no `against`, `references` or `ids`) copies nothing and says which of the plan's
  code-level elements already carry a source reference and which have none (#2255). A planned add extraction can't see (a feature, a
  requirement, a tool registered by name) has no as-built match to copy from: verify lists it under
  `sourceReferences.unreferenced`, with `candidates` when files of the build name it (a file that
  names it, a file named after it, files that carry the words of its name), and
  `changeset_adopt_source_references` takes the references the agent confirmed in the code in
  `references` (`{id, sourceFile, sourceSymbol}`), stored as a file path relative to the codebase
  root with provenance `manual`; a folder, a path outside the root and a path with nothing there
  are skipped with the reason.

  Adoption adds to what an element already references: the staged reference, or the base model's when
  the plan's update says nothing about it, and `references` beside an as-built copy (#2335). It then
  reads every location of the plan's elements in the current code (with `milestone`, those in scope),
  from the file's own text: whole words, comments left out, and in JavaScript and TypeScript a test
  sketch's title path (`suite > case`) among the file's test calls (#2380). What the file can't settle
  is `not checked`, never dead: a name whose qualifier the file doesn't have (`public.users`), a route
  the file doesn't write, a test title in a test file of another language, a name the file itself may give, a file
  the index leaves out. A location naming the file's own dotted module path (`src.utils.graph`) is
  held. A location whose file is gone is removed when another of the element's locations resolves (`replaced`). What the checkout
  can't see is never removed: a path outside the codebase root, or a reference that names a repository.
  Every other location the code does not hold, and those, are listed under `stale` with why and a
  ready `model_update` call that removes it, for the agent to check (#2440);
  the call names the plan as its `changeset`, so the plan need not be active. The plan alone lists
  `stale` and writes nothing.

  `changeset_verify` names the same locations itself, under `sourceReferences.stale`, against the code
  too, one entry per location, so a dead one beside one that resolves is named (#2744).
  `codebase_verify` does not list them for the whole model.

  Its result gives `total` and `counts` over
  everything, then each list in full up to `limit` (default 50): past it a copied reference is
  still named by its element id (`adoptedNotListed`) and every skipped one is listed under its
  reason (`skippedNotListed.groups`); `detail: "full"` returns every item in full (`verbose: true` is read as it). On the CLI,
  `dr changeset verify <plan> --against <as-built> --adopt-source-references` (with `--ids a,b` for
  confirmed probable matches) does the same through the same code; plain `dr changeset verify`
  stays read-only.

- **Taking what the build added into the plan.** `changeset_verify` lists the elements and links the build
  added that the plan lacks (`unplanned`), each with a ready `takeBuilt` call. `changeset_adopt_unplanned`
  (`cli/src/mcp/tools/changeset-adopt-unplanned.ts`) takes them in one call, with the same `changeset` and
  `against`: without `confirm` it previews (counts, elements with their files, what `files`, `types`,
  `layers` and `ids` leave out, descriptions that end in an ellipsis), with `confirm: true` it stages one
  `model_add` batch and one `relationship_add` batch (a link goes with the elements taken), the fields
  the as-built record updated as one `model_update` batch and, with `deletes: true`, the element and link
  deletes. What it won't take by itself is listed in `notTaken` with the calls that do: a delete without
  `deletes`, a field the plan gave a value of its own, an accepted gap, a field no call sets, a built
  element that may be a planned one under another name (taken when `ids` names it). The agent
  still decides what belongs. For a change with no plan (a review fix
  after a landing), `changeset_create` the plan, `codebase_extract` with `since`, then this tool.

## Iterating on a plan

A plan comes into focus over many passes: stage what is known, read what the brief says is
missing, add, assess, remove what turns out to be out of scope, and repeat. Take a new
`POST /orders/export` endpoint with an export-request payload. The first pass stages the
`api.operation` and the `data-model.objectschema` for the payload. The brief then says the change
reaches two layers and traces to no goal. Later passes add the application function the operation
realizes, the data-store collection the schema maps to, the test case sketch, the UX view that
triggers it and the link up to the feature; each pass shows gaps on the elements just added and
closes others. Some passes remove things: the export turns out not to need its own collection.

Within reason, every connection the spec models for a type is expected, though not every one will
exist. Each pass, the planner works through those connections for the elements the change adds or
alters, and decides which the change needs.

The tools make each pass cheap:

| Need                              | Tool                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What is left to wire              | `changeset_brief` lists **unwired** connections: for each added or updated element, the triples the catalog defines for its type, in either direction, that the element has no relationship for. Only links an element of that type is expected to have count (the catalog marks them required or of high strength, or an existing element of that type in the model has them; the layer rules have no structured form to read); the other catalog triples are an `optional` count. An updated element that keeps its type and relationships is `preexisting`: counted apart, not in the headline. They are grouped by the other end's layer, each with `existingCount` (elements of the other type outside this changeset) and `addedCount` (ones this changeset adds), so the planner knows whether to link one or add one. `unwired: "summary"` (the full brief's default; the compact brief only counts them per layer unless `unwired` is set) lists entries only for layers the change reaches and only for types the model has, and counts the rest per layer as `typesNotInModel`; `"full"` lists all; `"none"` leaves it out. `unwiredLayers` lists the entries for chosen layers. |
| What changed since the last pass  | `changeset_brief` returns `revision` and `revisionToken`. Passing the token back as `since` adds a `delta`: elements added, removed and updated (with the fields), relationships added and removed, changes unstaged since, gaps opened and closed, accepted gaps accepted or reopened, unwired connections wired or new, layers newly reached or no longer reached, intent newly traced or untraced. Sequence numbers are never reused: each stage, unstage and in-place rewrite takes the next one, and an unstaged or rewritten change leaves a tombstone in the changeset's metadata (the last 200), so the earlier plan is rebuilt exactly. The token warns if `changes.yaml` was edited by hand.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| What one element touches          | `changeset_impact` with `from` (element ids) walks from those elements instead of every changed one. `perHop` counts what each hop adds. A hub, an element with more relationships than `hubThreshold` (default 15), is listed in `hubs` with its degree and not walked through, unless `expandHubs` is set. The walk is never cut short: `reached` and `perHop` count everything it reaches. A long `hubs` list is cut where the answer would pass its size: `hubTotal` says how many there are, and `list: "hubs"` reads them a page at a time (`limit`, `offset`). A long `from` is counted (`fromTotal`, `unknownFromTotal`), not read back whole; `list: "unknownFrom"` reads the unknown ids. `byLayer` lists the nearest `limit` (default up to 200 ids, 50 in full, fewer where the answer would pass 15 KB compact or 40 KB full; `maxElements` is the older name), `page` says where that list sits (`total`, `returned`, `offset`, and `nextOffset` when more are left: pass it as `offset`), and `more` names the call.                                                                                                                                                         |
| A short view of the plan          | `changeset_show`, compact by default: one line per change (`#sequence operation id (changed fields)`), the `revision` `changeset_brief` reports, totals per operation and per layer counting each element and link once (`totals.stagedEntries` says how many entries are staged when one element or link has several), narrowed with `layers`, `types` and `operations` and paged with `limit` and `offset` (without a `limit`, a page also keeps the answer within 15 KB compact, 40 KB otherwise, and long reviewer verdicts are cut and counted). `detail: "summary"` gives one entry per change (sequence, operation, element or relationship, changed fields); `detail: "full"` the before and after snapshots. `detail: "ids"` lists just the element ids of the matching changes, and `sourceFile` keeps the changes sourced to a file or folder: the ids of a bulk of adds from one folder are one small call.                                                                                                                                                                                                                                                                     |
| Change one attribute              | `model_update` with `attributePatch` (`dr update --attribute-patch`): merged shallowly into the element's attributes, over staged values in a changeset; `null` removes a key. Required attributes need not be repeated. `attributes` still replaces them all.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Change part of a description      | `model_update` with `descriptionPatch`: `{oldText, newText}` (`oldText` occurs exactly once) or `{append}` edits, over the staged description in a changeset. `description` still replaces it all.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Drop everything staged at one end | `changeset_unstage` with `source` alone or `target` alone, optionally with `predicate`, drops every staged relationship add and delete at that end. Changes that follow from a staged delete or rename are kept.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Drop several at once              | `changeset_unstage` with `changes: [{elementId} \| {source, predicate?, target} \| {source} \| {target}]`: each item means what the single form means, all are removed in one write (one revision), and each gets a result: `unstaged`, `already-unstaged` (an earlier item took its changes), `not-staged`, or `invalid` with the reason. What was removed is counted per operation and listed one line per change, the first 25 of each item (`detail: "full"` lists every one as an object).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

On a copy of heimdall, planning a layout-snapshot export endpoint this way took nine passes and settled by the
seventh: seven elements in seven layers, every one tracing to intent, one gap accepted. Most
decisions came from `unwired` (filtered with `unwiredLayers`) and peer-pattern gaps, with focused
impact as the check.

### Accepted gaps

An accepted gap is a connection the catalog allows for an element's type that the planner or the
human decides doesn't apply, with the reason: an internal health endpoint has no business goal; an
export writes to a stream, so it has no data-store collection. It is recorded on the element, in
the base node's optional `accepted_gaps` field (added to the spec after 0.12.0; `spec/DESIGN_CHARTER.md`), so it
travels with the element and every later plan, extraction and verification reads it back
(tinkermonkey/documentation_robotics#1026).

- **One triple per gap**, seen from the element: `direction` (`outgoing` when the element would be
  the source, `incoming` when the target), `predicate` and `other_spec_node_id`, with `reason`,
  `decided_by`, `decided_at` and the `changeset` it was staged in. There are no whole-layer gaps,
  and a gap does not expire: it stays until it is reopened.
- **Staged, then approved.** `gap_accept` (with `element`, `direction`, `predicate`, `otherType`,
  `reason`, and optionally `decidedBy`, default `agent`) and `gap_reopen` stage into the active
  changeset and are refused without one, whatever the changeset-only mode: any agent may accept a
  gap, and the human approves it when the changeset lands, like any other change. `gap_accept`
  refuses a triple the catalog doesn't define, one it marks `required`, and a connection the element
  already has (remove the relationship first if it really doesn't apply).
- **Several in one call (#2533).** `gap_accept` takes `gaps: [{element, direction, predicate,
otherType, reason, disposition?, decidedBy?}]` instead of the single fields, and `gap_reopen` takes
  `gaps: [{element, direction, predicate, otherType}]`. Each item is checked on its own: a refused one
  is reported under `causes` and the rest are staged, one staged change per element. An item already
  as sent is `unchanged`, so a list can be sent again. A `gap_reopen` sent again is `unchanged` while
  the changeset still shows what it took back; a gap it had both accepted and reopened is refused as
  not there. `detail: "full"` returns every item.
- **Planning.** `changeset_brief` lists an unwired connection or peer-pattern gap that matches an
  accepted gap as accepted, with the reason, not as open (see the brief's accepted gaps above). The
  delta lists gaps accepted and reopened since (`acceptedGaps.accepted`, `.reopened`), and doesn't
  count them as wired or new. `model_show` lists an element's accepted gaps next to its
  relationships, and `spec_type` with `element` marks each relationship it accepted as a gap.
- **Contradicted.** When the code shows the connection, the decision is stale or the code drifted;
  either way it is reported, never filled silently. `codebase_extract` doesn't stage a relationship
  an accepted gap on either end says is absent, and lists it under `acceptedGaps.contradicted` with
  the edge. `changeset_verify` reports an accepted gap on a planned element whose built counterpart
  has the triple (`acceptedGaps.contradicted`, with the built relationship), like a divergent element:
  a `match` becomes `diverges`. Only a gap the plan staged, or one a relationship the build added
  contradicts, counts; an inherited gap an older relationship contradicts is `acceptedGaps.preexisting`. `codebase_verify` reports one on a matched API operation whose route
  handler (its file and symbol) the model holds as an application function, for the gap
  `--realizes--> application.applicationfunction` (the triple a route's handler maps to); that list is
  paged with its true total in `page.totals` (#2886).
- **Flagged gaps (#1713).** An entry's optional `disposition` is `not-applicable` (the default: the
  connection doesn't apply) or `flagged`: the connection applies and is missing, a known open gap.
  `gap_accept` takes `disposition: "flagged"`. A flagged gap is not hidden: `changeset_brief` lists it
  under `gaps` as `flagged` (a RED FLAG line with the reason) and in `acceptedGaps`, `model_validate`
  and `dr validate` list it in the `acceptedGaps` block (`flagged`, red on the console) and
  `project_status` lists it on its model section (`flaggedGaps`). When the connection appears the
  flag is cleared, not contradicted: the brief shows it as cleared, and validation says to remove the
  flag with `gap_reopen`. Flags are not warnings, so `strict` is unaffected. The viewer shows them
  once it reads the field.
- **Validation is informational.** A gap never makes validation fail. `model_validate` returns
  `acceptedGaps` beside the result (how many, and notices: malformed entries, triples the catalog
  doesn't define or marks required, the same triple twice, gaps the model's own relationships
  contradict), and `dr validate` prints them; neither counts them as errors or warnings, so
  `strict` is unaffected. A malformed hand-edited entry is kept on save, and skipped everywhere else.

## Using it from Claude Code

Install the `dr` Claude Code plugin once per machine (`dr claude install --plugin-only`, or from
GitHub: `claude plugin marketplace add tinkermonkey/documentation_robotics`, then
`claude plugin install dr@documentation-robotics`). It
registers `dr mcp` for every project. The server serves the project the session has open, which
it learns from the client's MCP roots, and needs no API key over stdio. `DR_MCP_ROOT_PATH` pins it
to one model instead. Registering the server by hand is in
`integrations/claude_code/docs/MCP_SERVER.md`.

Then `/dr-plan <change>` runs the loop:

1. `changeset_create` with a name and intent taken from what was asked, without asking first (a human can rename it); keep it accurate as the change moves.
2. `model_search` for what exists; `spec_type` for what a new element must carry and may connect to.
3. Stage elements and relationships across every layer the change reaches.
4. `changeset_brief`, then `changeset_impact` for anything the brief's reach or gaps question
   (`dr changeset brief` and `dr changeset impact` on the CLI, when the session has no dr MCP tools).
   Revise until the gaps are answered or accepted. Accept a gap with `gap_accept` and the reason;
   it is staged with the plan and read back on every later pass.
5. `review_open` and hand the human its link, which opens the changeset on the graph in the viewer
   (`dr visualize`); read their annotations, revise.
6. Build from the brief. Keep the changeset staged and commit only its own directory on the branch.
   The as-built verification record is created in Verify, after this build commit. Don't extract or
   verify during the build.
7. Verify as its own step, once the build is committed: `codebase_index`, then `codebase_extract`
   with `since` (the branch the work started from) stages the build into an as-built changeset;
   `changeset_verify` the plan against it. The as-built side comes only from extraction: elements
   are named after their cards, and plan elements are never copied into it. Cards the agent can't
   place with confidence go to the developer as one short list of questions. Fix what diverges, in
   the code or in the plan, and copy the source references the report lists
   (`changeset_adopt_source_references`). Then ask
   whether to discard the as-built changeset (`changeset_discard`) or keep it as a record, and
   discard it only if the human chooses that. A kept record stays staged until the plan lands,
   when it becomes `recorded` (kept, no longer staged work), and its directory is committed beside
   the plan's directory in the same PR. It is never landed.
8. The human commits the plan in the PR that ships the code: they ask the agent to land it
   (`changeset_commit`, no dialog or token) and a person approves it in the PR with the files the
   result names (`filesToCommit`), or they commit it in the viewer or the CLI. Once
   the model has an as-built landing, landing the plan doesn't reconcile code drift; only an
   as-built landing does. A model with none yet keeps the earlier rule, so committing the landed
   plan resets drift (`changeset_commit`'s `codeDrift` says which).

The steps live in the skill (`integrations/claude_code/skills/dr_change_planning/`); the command
points at it. Copilot gets a copy of the skill in `integrations/github_copilot/skills/`.

### DrBot

The chat agent that `dr visualize` launches works through the same `dr mcp` server, so a
conversation in the viewer and a session in the terminal see the same changeset with the same
tools. Each launch writes a private MCP config (in a `0700` temp directory, removed when the agent
exits) that runs this dr installation as `dr mcp` over stdio, with `DR_MCP_ROOT_PATH` set to the
served project and, unless the viewer was started with `--read-only`, `DR_CHANGESET_ONLY=true`. It
holds no API key: over stdio there is none.
Its allowed tools follow the mode. Changeset staging is the default: the read tools plus the
changeset and staging tools, in changeset-only mode. `--read-only` leaves the read tools only.
(`--with-changesets` is the old name for the default and is still accepted.) Neither mode gets `chat_launch`, the
annotation writers, `changeset_discard`, `changeset_commit`, `project_init`, `project_upgrade` or
`review_open` (DrBot is already in the viewer). Danger mode skips permissions, as it always has; the
server still refuses `changeset_commit` in changeset-only mode. If the
installed `dr-architect` agent predates MCP, the launch passes it with the mode's dr tools added
(`--agents`) and warns once to run `dr claude upgrade`. If the config can't be written, DrBot
launches through Bash and the server logs a warning.

Under an allowlist (every mode but `--with-danger`) three rules hold whatever a settings file
says: DrBot writes only into a changeset, never lands one, and runs no shell but one plain `dr`
command inside the served project. Three layers keep them, each on its own:

- **The launch.** `claude --restricted` reads no user, project or local settings file, so none can
  add allow rules or a permissive default mode, and it confines the file tools to the project.
  `--tools Bash,Read,Glob,Grep` leaves no editing or network tool, `--permission-mode dontAsk`
  denies whatever the allowlist doesn't name, `--disallowedTools` denies the person's steps
  outright (commit, apply, revert, discard, delete, and `--output` or `--save-snapshot` on a read
  command), and `--strict-mcp-config` loads no MCP server but DrBot's own. The agent is always
  passed with `--agents`, since a restricted launch loads no agent file. The user's sign-in
  settings (`apiKeyHelper`, `env`, `model`) are carried over with `--settings`; nothing else is.
- **A hook.** The same `--settings` registers `dr chat-permission-hook` as the PreToolUse hook on
  Bash. It refuses anything that is not one plain `dr` command the mode allows (another command,
  a pipe, a redirect, a substitution, a file-writing flag, a path outside the project), and its
  reason is what the agent reads for the refused call.
- **dr itself.** Every process of the launch carries `DR_CHAT_MODE`. `dr` refuses a command, a
  file-writing flag or a `--model` path the mode doesn't allow before the command runs, and
  `dr mcp` refuses a tool outside the mode's list and any `rootPath` but the served project.
  This is also what holds for Copilot, whose own permission flags the launch can't rely on.

Every launch tells the agent its mode, what it may run, and that a refused call was shown to
nobody: the allowlist comes from the flags the DR process was started with (`dr serve`, or the
`dr visualize` that started it), not from a settings
file. A refused call says which rule refused it and how to allow it, to the agent (the hook's
reason, or dr's own error) and in the viewer.

DrBot remembers the conversation. The viewer sends its conversation id with each message; the
server starts a Claude Code session for a new id and resumes it for later messages, so a new id
starts a fresh conversation.

The viewer sees each tool call start and finish: `chat.tool.invoke` arrives as `executing`, then as
`completed` or `failed` with the same `tool_use_id`. A call blocked at the permission prompt shows
as failed. Changes to changesets reach the viewer as they happen: the server watches
`documentation-robotics/changesets/` and broadcasts `changesets.updated`, so a changeset made or
staged from the terminal or by DrBot appears without a refresh. The messages are in
`cli/docs/VISUALIZATION_SERVER_PROTOCOL.md`.

### Opening the plan in the viewer

`review_open` returns `{ url, reused, port, changesetId, changesetName }`. The link is
`http://localhost:<port>/?token=<token>#/changesets/list?changeset=<id>`: the viewer reads the
token from the query string before the hash, and the route selects the changeset in the overlay.
Without auth (`--no-auth`) there is no token.

Each `dr visualize` records `{ pid, port, token, projectRoot, startedAt, withChangesets }` once it is
listening, and removes the record on exit. The record is in the user's state directory, never the
repository: `$XDG_STATE_HOME/dr/viewers/`, else `~/.local/state/dr/viewers/` (`DR_STATE_DIR`
overrides), one `0600` file per project, keyed by a hash of the project root, written atomically.
A record counts only while its pid is alive and the server answers `/health` (one retry with a
longer timeout). A record whose pid is dead is removed. One whose pid is alive but doesn't answer
is kept, and `review_open` reports it (pid and log) rather than start a second viewer
(`probeViewer` and `findRunningViewer` in `cli/src/server/viewer-registry.ts`). A viewer
`review_open` starts writes its output next to the record (`<hash>.log`) and a `<hash>.starting`
marker while it loads, so other calls wait for it. A call waits up to 60s; a viewer still loading
after that is left running, and the call says to try again. The viewer runs without the MCP
server's changeset-only setting, since the human commits there.

The viewer listens on the loopback addresses only (`127.0.0.1` and `::1`). `dr visualize` takes the
first port from 8080 (or `--port`) that nothing holds on a loopback or wildcard address, so another
project's viewer on `*:8080` moves it to 8081. If another process takes the port between that check
and the bind, `review_open` starts the viewer again from the next port, up to three times; after
that it says which process holds the port.

Comments left in the viewer and the agent's `annotation_*` calls use the same files,
`documentation-robotics/annotations/<id>.yaml`, one per annotation with its replies. The viewer
server watches the folder and broadcasts changes the agent makes (`annotation.added`, and so on), and
annotations survive a restart. The viewer accepts a comment on an element in the model or on one a
staged changeset adds.

## Known limits

- Impact walks relationships in both directions and does not weigh predicates. Whether, say, a
  `serves` edge carries impact upstream or downstream is a refinement for after real use.
- Verify no longer needs a hand-written as-built side: `codebase_extract` with `since` stages it.
  What Tier 0 can't decide still comes back to the agent as cards, so that part of the as-built side
  is only as independent as the agent is careful. Extraction writes a changeset, so verify reads it
  through `builtFromGraph`; `builtFromSnapshot` stays for a run that doesn't write one.
- Tier 1 stages and hides on its own only in stage mode, and no shipped model is in it: Clef's
  `dr-qset-2` defaults (0.6, 0.4, 0.6, fitted on spec 0.12.0 with the layer criteria rule) did not
  pass B5 (the held-out viewer corpus, [TIER1_CALIBRATION.md](analyzers/TIER1_CALIBRATION.md) section
  7: accept-band type precision 83.6%, lower bound 71.7%, against a 0.88 target). Every card Tier 0
  narrows or leaves open goes to the agent with Tier 1's hint, and the agent stages the accept band
  in one call (`acceptTier1`). Stage mode needs a larger or second held-out corpus. On a TypeScript codebase most cards reach the agent (this repository: 31 of 4,769 symbols staged
  by the rules). The first opted-in run on a large
  codebase can't answer every card within its 100 s budget: the rest escalate without an answer,
  and later runs find more in the cache (the index job's cache fill, which removes the wait, is a
  later change). `origin` is in `changes.yaml` and the REST changeset schema, and Tier 1's spend is
  served at `GET /api/tier1`, but the viewer doesn't show either yet.
- Which descriptions `codebase_extract` wrote is recorded in `.dr/analyzers/extract/`, which git
  doesn't carry. In another clone it treats every existing description as someone's own and leaves
  it.
- `codebase_extract` never stages a delete or a relationship removal. Elements whose code is gone are
  listed for the agent; relationships the code no longer shows are not reported yet.
- `changeset_discard` can't be undone. It is gated by `confirm: true`; `changeset_unstage` and
  `changeset_deactivate` are the gentler choices.
- DrBot on Copilot, and `dr chat` / `chat_launch`, still run `dr` through Bash.
- Through Bash, DrBot can run one `dr` command per call. Its Bash access is one allow rule per
  `dr` command, and Claude Code checks each part of a compound command on its own, so a pipe, `&&`,
  `;` or redirect needs approval that nobody can give under `--print`, and the call is denied. The
  `dr-architect` prompt tells the agent to run single commands with `--json`. The allowlist stays
  narrow on purpose: adding general shell commands would undo the read-safe boundary.
- DrBot on Copilot forgets the conversation between messages. The Copilot CLI can resume a
  session by id, but the server can't set that id or read the one Copilot makes.
- A delta reaching back past the 200 most recent unstages or rewrites can't rebuild the earlier
  plan; it says so.
- `unwired: "full"` is still large for types with many triples (an API operation lists every
  OpenAPI type it may connect to). The default summary leaves out types the model has none of.
- `changeset_commit` has no gate of its own: it lands when called, and relies on the user asking for
  it in the conversation (the tool says so, and the server instructions say never to land
  unasked). Git and the PR are where a person reviews it; the changeset-only (DrBot) refusal is the
  one place the tool itself refuses a session.
- The tools have not yet been used on a real change.
