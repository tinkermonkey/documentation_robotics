---
name: dr_change_planning
description: Plan a code change as a staged DR changeset through the dr MCP server, pressure-test it against the model, build from its brief, and verify the build against it. Use when asked to plan, design or scope a change in a project with a DR model.
triggers:
  [
    "plan this change",
    "plan the change",
    "plan a change",
    "plan this feature",
    "how should we build",
    "scope this change",
    "design this change",
    "draft a changeset",
    "changeset brief"
  ]
---

# Plan a change as a DR changeset

In a project with a DR model (`documentation-robotics/model/`), a plan is a staged changeset, not a
prose document. The changeset says what the change will build. The model says what is built. The
graph checks the plan for you. The full design is `docs/CHANGE_MODELING.md` in the DR repository.

## Before you start

- You need the `dr` MCP server. Check for its tools first, before planning: they are named
  (`mcp__plugin_dr_dr__<tool>` from the `dr` plugin, `mcp__dr__<tool>` when the server is registered by hand as `dr`). They may be deferred: load them with ToolSearch (`select:mcp__plugin_dr_dr__project_status`) before deciding they are missing. If there are none, the `dr` plugin is not installed for this user, or `dr` is not on `PATH`: say so first, once, and stop. The fix is `npm install -g @documentation-robotics/cli codebase-memory-mcp`, then `claude plugin marketplace add tinkermonkey/documentation_robotics` and `claude plugin install dr@documentation-robotics --scope user` (or `dr claude install --plugin-only`), then a new session, since plugins load at session start (`integrations/claude_code/docs/MCP_SERVER.md`). Don't fall back to prose.
- Working in a git worktree, or as a subagent in one of your own: pass its absolute path as `rootPath` on
  every `dr` call. The server can't see where a subagent works, only the folders its session gave it. In a
  repository with more than one worktree, or when those folders are in different checkouts, a call that
  writes, stages or indexes without `rootPath` is refused, listing the checkouts, and a read says in `note` or
  `warning` which one it read. So pass it from the main checkout too. When they agree on a separate clone that
  isn't yours, nothing warns you.
- Staging writes files under `documentation-robotics/changesets/`. If the session is in plan mode,
  say that the plan will be a changeset and leave plan mode before staging.
- If the project has no model yet, propose a name and confirm it with the human before
  `project_init`. Then ask whether to bootstrap the model from the code now or let it grow with
  each change, and wait for their answer.
- `codebase_extract` is a head start, and you do the interpreting. It reads the code index and returns
  cards: the declarations the index reports, each with its evidence (signature, decorators, callers and
  callees, docs, cluster) and, where Tier 0's rules, the node mapping or Tier 1's model have a view, a
  suggestion: a type or none, the rule that made it, its confidence. A suggestion is a starting point for
  a bootstrap, never a decision, and no rule says how a piece of code must be modelled. Nothing is
  staged, rejected, hidden, linked or deleted until you decide it. Each run starts with `interpret`:
  suggestion counts by source and rule, what your own kept rules decided (check them again), and where to
  start. Read the code behind the cards before you decide: the cards with no suggestion first, then the
  ones whose suggestion looks odd, then a sample of the rest.
- Decide in bulk where you judge it right. When there are more cards than a page they come grouped
  (`undecided.groups`, `byKind`). Accept the suggestions you agree with as your own decision:
  `decide: [{where: {suggestedBy, suggestedAs or confidence, files...}, as: "suggestion", reason}]`
  (`preview: true` returns each item's count and a sample first, and an item that covers cards you were not shown is held, alone, until you send it with `confirm: true`; an acceptance can't be kept). Decide other
  groups the same way with `as: "<layer.type>"` or `as: "none"`. `keep: true` records an item in
  `documentation-robotics/extraction-rules.yaml`, commit that file: a kept rule is your recorded
  interpretation, re-applied on later runs and listed in `interpret` so you re-check it. `ruleWarnings`, at
  the top of the answer, names each item that decided differently from a suggestion: read it before
  applying. `where.name` matches the bare name, `where.symbol`
  the card's `symbol` (`Class.method`), and `where.file` a path exactly, with no folder or glob
  (`app/users/[id]/page.tsx` names only itself; `where.files` takes a path, folder or glob). A typed
  item takes `attributes` for what its type requires
  and the code can't give. When several items cover a card, the one that names it (`card`) wins, then
  the one whose cards are all among the other's; where two disagree and only partly overlap, or cover the
  same cards, the shared ones stay open (over a kept rule with the same cards, your item wins). Each result's `skipped`
  says which cards an item matched and did not decide, and why. For a card the plan has an element for,
  send `{card, element: "<planned id>", description}` instead of `as`, so the planned element is staged. Add `view` to the call to get the cards it leaves. A page of cards states a
  candidate list several cards share once, in `undecided.candidateLists`, and each such card names
  it in `candidateList` instead of listing `candidates`.
  Read what is left with `view`.
- When `codebase_extract` returns cards (in a bootstrap, or when you verify), ask the developer about
  the ones you can't place with confidence: whether a card is a model element at all, which type it
  is, or whether to reject it. Don't guess. Collect them and ask once, in one short list (the card,
  your best guess, the question), then stage or reject from the answers. `reject` takes `{card}`,
  `{files: "docs/**"}` for every card in a folder that isn't product code, or
  `{relationship: {source, predicate, target}}` for a relationship extraction staged that the code
  doesn't have; each needs a `reason`, and later runs leave them out. Recorded rejections are this
  checkout's (`.dr/` is not in git); `keep: true` on an item writes it as a rule in the rules file
  instead. A `files` item skips cards an element names and those its `except` lists, and with
  `decide` in the same call it covers only the cards the decide items leave. `preview: true` with
  `reject` says what it would record and records nothing. When the checkout opted in to Tier 1, cards carry its
  suggestion (`tier1`: band, layer, type, p), accept band first. It only suggests and never stages or hides
  a card: read those cards' code against its layer and type, show the developer what you would take, and
  once you agree call `codebase_extract` with `acceptTier1: true`, your own decision to stage the accept
  band you were shown (reject the ones you disagree with first). Tell them what `tier1.notice` says (who
  received code, and the month's spend). When `next` suggests folders
  for `.cbmignore`, ask the developer before adding them, and have them commit the file
  (`git add -f .cbmignore`: DR's local exclude hides it until it is tracked), so every checkout
  and clone indexes the same files; DR never edits a tracked `.cbmignore`. When a `since` run reports `range` (it
  reaches far back), check the range with the developer before working through its cards;
  `preview: true` counts a narrower `since` without staging anything, and `preview: true` with
  `view: {}` reads the cards that run would leave.
- `codebase_extract` cards come from the declarations the code index reports (classes, interfaces,
  functions, methods, routes, types). A file is never a card: it is where an element was found,
  recorded as its source reference. So no card arrives for what has no declaration: an entry point
  made of top-level statements (`Program.cs`, `main.tsx`), a file-based route (a Next.js page), a
  top-level constant that holds a store or a schema, or a buildable project (a build manifest). In
  a bootstrap, read the code for these and stage what you find with `model_add`, with `sourceFile`
  and, where there is one, `sourceSymbol`. Never stage an element for a file as such.
- Cards carry documentation evidence when the code has it. A `decision-record` card is an
  architecture decision record: propose the motivation element it states (a principle, constraint or
  assessment, named for what it decides), sourced to the record, or reject it; superseded records
  get no card. A card's `docs` are doc sections that mention its code: write its description from
  them, and use them as evidence for features and requirements. `documentation.describe` lists
  staged elements with no description that the docs describe.
- Land the plan with the code that builds it, once you have read the verify evidence against the code and settled it (`changeset_commit`);
  git and the PR are the gate, so there is no dialog or token. Apply is not an MCP tool. Never
  discard the plan on your own: discard only when the human agrees.

## The loop

A changeset is for a change to the model; a change to behavior only, which leaves the model as it is, needs none.

1. **Frame.** `project_status` with `task: "plan"` (drift is then information, never the step; a missing or stale index is the step),
   then `changeset_list`: if a changeset for this change exists, `changeset_activate` it and
   continue. Otherwise create one without asking: a changeset is a communication tool, not a gate.
   Call `changeset_create` with a short kebab-case `name` and the change's `intent`, both taken from
   what was asked (a human can rename it), and keep it accurate with `changeset_update` as the change
   moves (the intent is stored as the changeset's description; `description` is accepted for it too). Write the intent as markdown,
   which the viewer and `dr changeset show` keep as written, in this shape:

   ```markdown
   One or two sentences: what the change is for.

   **In scope**

   - `product.feature.order-export`, and the services that realize it
   - the export endpoint and its response schema

   **Done when** an order can be exported as CSV, and the export endpoint is in the API layer.
   ```

   Wait for their answer. Find the goal,
   requirement or feature it serves (`model_search` in motivation, business, product). If there is
   none, stage one, or ask the human what the change is for.

   If the index can't be made (`codebase_index` answers "No code analyzer is installed"), plan anyway,
   and say plainly, in the changeset's intent and to the human, that **the plan was made without a code
   index**: nothing in it was checked against the code, and Verify can't run until there is one. The
   analyzer is `codebase-memory-mcp` 0.13.0 or later, installed with `npm install -g codebase-memory-mcp`
   by the user (a global install is theirs to run); once it is on the dr MCP server's PATH (restart the
   client), `codebase_index` works.

2. **Orient.** `model_search` / `model_show` / `model_trace` for the elements the change touches.
   Inside a changeset these read the plan as it stands (each result carries a change status).
   `model_search` with `excludeLayers: ["testing"]` leaves test sketches out, and with
   `fields: ["name", "description"]` finds words in descriptions (`fields` takes only `id`, `name`,
   `description` and `attributes`); to find the elements tied to a file, pass `sourceFile: "<path>"`
   instead of a query (source symbols are not searchable); `model_show` with `ids: [...]`
   reads several elements in one call.
   `spec_type` for a type you will add: its required attributes, enums, and the relationships the
   catalog allows to and from it. Within reason, every connection the spec models for a type is
   expected, though not every one will exist: treat the catalog's list as the checklist for each
   element the change adds or alters.
3. **Draft.** Stage the change in every layer it reaches: `model_add`, `model_update`,
   `model_delete`, `relationship_add`, `relationship_delete`. Relationships may join elements that
   exist only in the changeset. When you wire several, use the lists: `model_add` with
   `elements: [...]` (plus `relationships` that may name elements added in the same call), and
   `relationship_add` with `relationships: [{source, predicate, target, properties?}]`. Each list is
   staged in one write; an invalid item is skipped and reported. The result leads with `counts`,
   then `causes`: the items that need attention grouped by what is wrong, each with its true count
   (one missing element named by many links is one cause). Fix each cause and send the whole list
   again: what is already there comes back `unchanged`, so nothing is staged twice (`detail: "full"`
   lists every item). `idNotes` says once what id derivation did to some names. A large batch goes
   in a JSON file passed as `file`, not in the call. `model_update` takes a list too
   (`updates: [...]`), and so do `model_delete` (`ids: [...]`) and `relationship_delete`
   (`relationships: [{source, target, predicate?}]`): use them to move or remove several links or
   elements in one call. To put a product workflow step between two others, send it to `model_add`
   with `after` (or `before`): it rewires the `flows-to` links and renumbers `sequence` for you. A
   hand-off a neighbouring step's accepted gap says it doesn't have is left out, and
   `inserted.flowsTo.skipped` gives the calls that would add it. A name too long for an id is stored
   under a cut one: a `model_add` list gives it in `shortenedIds`, and an id argument holding the
   untruncated id is read as that one. For
   a planned element with no code yet, send no source fields. Pass `sourceFile` and `sourceSymbol`
   (with `sourceProvenance: "manual"`) only when you know where the code goes. On `model_update`,
   `sourceFile` replaces the element's locations (a file it already has keeps its symbols);
   `addSourceLocation` adds one beside them and `removeSourceLocation` removes one. To write back a
   reference `model_show` or `changeset_show` returned, send its `source_reference` block as it is, with
   all its locations, to `model_add` or `model_update`.
   Change one attribute with `model_update` `attributePatch`, not by repeating every attribute, and
   part of a description with `descriptionPatch` (`{oldText, newText}` or `{append}`), not by sending
   the whole text again. Fix a
   mistake with `changeset_unstage` (one element, one relationship, or `source` or `target` alone for
   every staged connection at that end), not by staging the reverse. To drop several, send them as
   `changes: [...]`: one call, one write, a result per item.
4. **Pressure-test.** `changeset_brief`, then `changeset_impact` for anything the brief questions.
   The brief is compact by default and keeps to 15 KB: a list it cuts is in `page`, and `more` names
   the call that reads it, so follow those before you judge the plan. Pass `detail: "full"` only when
   you need every section in full.
   Steps 3 and 4 are a loop: a plan comes into focus over many passes. Each pass, stage a little,
   then:
   - Pass the last brief's `revisionToken` as `since`; read the `delta` first. It covers unstages
     too (`unstaged`). If it warns (a hand-edited `changes.yaml`, or a reach back past the last 200
     unstages), read the brief itself.
   - Work through `unwired` for each element you added or changed. It counts only the links an
     element of that type is expected to have (required, high-strength, or carried by existing elements of the type); the other
     catalog triples come as a separate `optional` count and are not listed by default. An updated
     element whose type and relationships the change leaves alone is counted apart as `preexisting`:
     not this change's gap. The default brief only counts per layer, and `sections` returns only the
     sections it names, so list the expected links with
     `sections: ["unwired"], unwiredLayers: [<the layers the change reaches>]`, narrowed further with
     `layers` or `ids` if you like; it pages with a true total. The answer is grouped by type (`byType`):
     each expected link once, with how many existing elements and added ones carry it and how many of the
     elements lack it, and the elements as rows beside it. Where an entry has existing elements, link an
     existing one; otherwise decide whether the change needs a new one.
   - Walk `changeset_impact` with `from` set to what you just added, not the whole changeset.
   - Read the plan with `changeset_show`: one line per change by default, narrowed with `layers`,
     `types` or `operations` and paged with `limit` and `offset`; not `detail: "full"`, which
     carries every snapshot.

   Read the brief's gaps:
   - `peer-pattern`: most elements like this one (wired like it, or from its source file) have a
     connection it lacks.
   - `unconnected`: an added element with no relationships.
   - `descriptionMentions`: ids your description names that the plan changes nothing for. Context is
     expected there; a change you meant to stage, or a mistyped id, gets fixed before the build.
   - Intent: a change that reaches no motivation, business or product element.
   - Layers not reached: a new API operation with nothing in data model, testing or APM is a small
     change or an unfinished plan. Decide which.
   - Connections the brief can't flag: for each changed element, compare what `spec_type` says its
     type can connect to with what the plan has. Stage the ones the change needs; leave the ones it
     doesn't, but don't skip the comparison.

   For each gap, either stage what is missing or accept it. Accept a gap with `gap_accept`: the
   element, the triple as the brief names it (`direction`: `outgoing` or `incoming`, `predicate`,
   `otherType`) and the reason. Accept several in one call, on one element or many, with
   `gaps: [...]`, one item with those fields per gap: a refused item is reported and the rest are
   staged. It is staged in the changeset, so the human approves it when the
   plan lands, and it stays on the element after that: later briefs list it under `acceptedGaps`
   (and under `accepted` in `unwired`) instead of as open, and extraction and verification report
   it as contradicted if the code turns out to have the connection. `gap_reopen` takes one back. A
   relationship the catalog marks required can't be accepted. `model_show`, and `spec_type` with
   `element`, show an element's accepted gaps. `model_validate` should pass on the projected model
   (accepted gaps are informational there, never errors).

5. **Review.** Stop and show the human the brief: changes by layer, gaps fixed and gaps accepted,
   impact, code touched. Call `review_open` and give them its `url`: it opens the plan on the graph
   in the viewer, reusing the viewer already running for the project or starting one. The human
   comments on elements there, including ones the plan adds. Read their comments with
   `annotation_list`, answer with `annotation_reply`, revise, and run the brief again. Don't start building until they agree.
   Which changeset is active is per checkout (`.dr/active-changeset`, which git ignores), so it is
   not shared through git: a reviewer who checks out the PR's branch finds the plan staged but not
   active. They read it with `changeset_brief` (`changeset: "<name>"`) or open it with `review_open`
   rather than expect it active; `project_status` with `task: "review"` points at it.
6. **Build.** Build from the brief. At the start of the build, read it with
   `sections: ["changes"]`: each changed element's attributes and changed fields, and its
   connections as `predicate → id` lines. A big plan comes a page at a time (about 15 KB, the compact
   budget): `page` gives each list's total (`totals`) and how many items the answer holds (`returned`),
   so while `page` has a `nextOffset`, make the exact call `more` names (the same arguments with
   `offset`) until it has none. An element with `connectionPage` lists part of its connections; `more`
   names the call for the rest. To read it one layer at a time instead, add `layers: ["<layer>"]`
   (the first page names the layers with their counts, and the default brief has `byLayer`); each layer's
   pages follow their own next-page calls. The default brief's "code touched" list is what you will edit or must not
   break. Keep the changeset staged and commit only the plan's own directory
   (`documentation-robotics/changesets/<id>/`, with the id `changeset_show` reports) on the branch
   with the code. Don't add the whole `changesets/` directory.
   The as-built verification record is created in Verify, after this build commit. If the build has
   to differ from the plan,
   change the plan to match and say why. Don't verify during the build: no `codebase_extract`, no
   as-built changeset and no `changeset_verify` until the build is committed. Verify is the next
   step, on its own.
7. **Verify.** Verify as its own step, after the build (the code and the plan's directory) is
   committed, not in the turn that builds it. It means the as-built record accounts for every change in
   the diff, and you checked that by reading the code. Extraction is the head start, not the check.

   _Start._ Re-index the committed code: `codebase_index` with `wait: 30` (it re-indexes when files the index holds
   changed since the last index, source code or declarative files such as YAML, committed or not), then `status: true` and `wait: 30` until the job is
   done; don't call it in a quick loop. DR's own `.cbmignore` (it keeps DR's folders out of the index) is
   hidden from git, so there is nothing to commit; if the result reports `ignoreFile.missing`, the
   developer's own `.cbmignore` lacks those lines: ask them to add them. Then `codebase_extract` with
   `since` set to the branch the work started from (e.g. `main`) and `changeset: "<name>-as-built"`. It
   returns cards for the changed code, with their evidence and suggestions. The plan stays active: the first
   decision that stages something makes `<name>-as-built`, and later decisions, reruns and pages find it.

   If the range also holds other work's commits, pass `files` with `since`: the files this change touched
   (`git diff --name-only --no-renames --relative <base> <head>`, or a PR's file list). The run is limited to
   them, `scope.limitedTo` says what it left out, and `changeset_verify` then judges only those files, so
   say in your report that the check was limited. After a fix that touches more files, call again with that
   `changeset` and the longer list.

   _Read._ Read the diff (`git diff <since>...HEAD`) and the code it touches, not only the cards. The
   as-built changeset is your reading of what was built, made from the cards and the code. Never copy plan
   elements into it, and name each element after its card (the code's symbol), not the plan's element;
   don't add what the code doesn't show (tests, intent) to make the comparison match.
   - Decide the cards. Accept the suggestions you agree with in bulk (`decide` with `as: "suggestion"`),
     and place the other cards that are model elements with `decide` too (`as`, `name`, `attributes`), and ask the developer about the cards you can't place, in one short
     list.
   - Fill what extraction couldn't see. Go through the diff for changes no card covers (an entry point
     made of top-level statements, a file-based route, a configuration or build file, a constant that holds
     a schema) and stage what the code shows with `model_add`, with `sourceFile` and, where there is one,
     `sourceSymbol` (`sourceProvenance: "manual"`). `model_add` stages into the active changeset, which is
     the plan: name the as-built one as `changeset` on the write.
   - Stage at the plan's granularity: one element for each planned element, with the symbols of its file as
     its locations, not one symbol picked to stand for the file. One code file can back several elements in
     different layers (an application component and a UX sub-view), and staging one doesn't cover the
     other. `planCoverage` lists the planned elements that have no as-built element yet, with the cards
     that could be them (after a decide it counts them: `list: "planCoverage"`), and a card whose symbol a
     planned element names says `planned` (`view: {planned: true}`): decide a card that is the planned
     element with `decide: [{card, as, reason}]` (`card` takes the cardId or `file#symbol`). A planned
     update with `codeChanged` has no card: read its change, and `model_update` it if it was built.
     `decide.sameFile` lists, once per file, what you staged beside an element of the same type: check
     whether an added one is another location of it.
   - Relationships: call `codebase_extract` again. It suggests the relationships the edge mapping gives
     your elements (`suggested.links`, each with its evidence: the CBM edge, call sites, resolution
     confidence) and stages none. Read a sample against the code, then accept in bulk as your own
     decision with `acceptLinks` (by `edge`, `predicate`, `files`, `minConfidence`, `keys` or `all`);
     `reject` the wrong ones. `CALL_VIA_HELPER` is a call made through a private helper with no element
     (`via` names it): read both calls, and the helpers `helperCallsLeftOut` lists with no link. A call is how the code runs, not what the architecture relates, so add the
     links the code shows that no edge suggested.
   - Elements whose code is gone are `candidateDeletes`, suggested with their evidence (a deleted file, a
     symbol gone from a file that had it): confirm in the code (moved or renamed code is not a deletion),
     then `acceptDeletes` (by `evidence`, `files`, `ids`) or `model_delete`. `movedTo` names the files that
     declare the symbol now: give that element the new location (a `decide` item on the card with
     `element`, or `model_update`) instead of adding a second one; a card held as `moved-symbol` that
     really is its own element takes `separate: true`. An element with `otherLocations` has a location
     that is gone (and `alsoGone`, further ones) beside others: remove or replace the gone ones.
     `plannedDeletesNotSuggested` says why an element the plan deletes is not suggested.
   - `linksToCheck` are the model's links that a call supported at `since` and none does now: read each
     caller (`stillUsed` says what may still hold the link) and `relationship_delete` the ones that are
     no longer true. A call made under another name is not seen, so they are to check, not drift.
   - `onChangedFiles` (`reading: changed`) and `usedByChanged` name elements the model already has whose
     code the range changed, or that the changed code calls or runs (`list: "usedByChanged"` names these):
     read whether each still says what its
     code does. They are leads, nothing is staged, and most need no edit.
   - After a later commit (a review fix, a merge), call `codebase_extract` again with the same `since`. Your
     decisions stand and need not be sent again. A card whose code changed since you decided it comes back
     first, with `checkAgain`: read it and decide it again. `carried` names the test sketches that followed a
     renamed test, the staged items dropped because their symbol is gone, and those to check yourself.

   _Compare._ The run is compared with the active plan; `plan: "<plan id or name>"` names another. Then `changeset_verify` with `changeset: <name>` and
   `against: {"changeset": "<name>-as-built"}`. It returns a compact report: counts and a `confidence`;
   missing, divergent and probable matches one line each; unverifiable items one line per reason;
   unplanned changes counted per type; and `sourceReferences`, whose `stale` names each source location of the
   plan's elements the code doesn't confirm, a second location included (against the code too). A `not checked` one
   isn't known to be dead: read where the code is, and send its call only for a location you found dead or moved,
   adding `addSourceLocation` to it when it moved. `sections: [...]` returns only some
   sections in full (`["unplanned"]` lists the unplanned items, `["matched"]` every match with its notes),
   narrowed with `layers` or `ids`; `detail: "full"` returns every field, its lists in pages when large. Settle each missing,
   unplanned or divergent item by reading the code: fix it in the code or in the plan, or correct the
   as-built record. `changeset_adopt_unplanned` takes into the plan what the build added and updated that
   you agree with (with `deletes: true`, what it deleted too); its `notTaken` names the rest with the calls. A match whose status the build moved forward (`lifecycle`) carries `takeBuilt`: send those the code bears out, or the plan lands with its old status. `unverifiable` items are the parts of the plan the tools can't see (motivation,
   re-exports, TypeScript tests): they are yours to check by reading the code, never counted as missing or
   drifted, and never accepted away. Each `unverifiable` reason says what the tools couldn't see; check it like this: for an update of fields extraction doesn't write (an api attribute, a description), open the element's source and confirm the code says what the plan now says; for a link into a plan this one `dependsOn`, confirm in the code that the two ends are joined (a call, an import, a handler); for a link to an intent element (motivation, business), confirm the code realizes it; for an add the base model can't hold, confirm the named symbol exists and does what the element says; a link marked `notFoundInBuild` may be a gap, since the build could have shown it and nothing shows the code lacks it: settle each one, first, at the line its reason gives or in the files it names, and if the code doesn't have the link, build it or drop it from the plan; for a link to software the project runs, confirm in the files it names, or the configuration, that the code uses it. A `testsToCheck` link says how its test reaches the target (`reading`): the case names it (`refers`), helpers or calls lead there (`path`, with the way), nothing does (`no-path`), or the way can't be followed (`not-followed`, such as a test that starts the program as another process). Read the test and confirm that it checks the target. `renames` lists each planned rename as one change, with the links it moved; `stillInCode` names code the old id named that is still there: read whether the build left it behind. A planned relationship delete whose element is deleted too is done once the element is. Any other planned relationship delete the built side still has is in `deletionsToCheck`, not "not done": extraction stages no relationship deletes, so read the files it names. One whose call the range removed is a probable match, to confirm in the code, except a `tests` link, which always stays to check. If the link is gone from the code, the delete is built and the plan's own delete lands it (stage nothing in the as-built record). When an `unverifiable` item lists `candidates` (built elements in the same file, or several that could be it), read that file: a module the plan models as one element is backed by the per-symbol elements in it, a test sketch the plan named for the behaviour may be the extracted one under its suite name; confirm which, then update the plan's element (name, sourceFile, sourceSymbol) so the two pair, or stage what is missing. An as-built element you staged by hand for code no card shows is your reading of the code: confirm it, then `changeset_adopt_source_references` with its planned id in `ids`. A matched link marked `unbacked` is held only by your own edit of the as-built changeset, with nothing from extraction or the code read behind it: check it against what it links (its reason says whether the code was read, or couldn't show it), and unstage the edit only if it isn't so. `testsWithoutSketch` lists the test cases of changed files that no sketch names, new ones apart from older: add a sketch for each that matters, or keep a rule that a file's tests are not modelled. The landing warns about the new ones and is never refused for them. Say in the report what you checked and how, never just that it is unverifiable. `notes` are description-only differences and need no plan edit; never
   edit the plan to match extracted placeholder text. A report where every planned item is `unverifiable` means the plan has nothing
   the tools can check: check it yourself and say so, rather than call it a pass or a failure. If the report
   warns that the as-built changeset is thin (most planned links the build doesn't show have an end with no as-built
   element), the as-built side is the weak part, not the code: stage the elements it lacks from the code,
   extract again for their relationships, and verify again before you report anything missing. Look for
   missing connections in the as-built too: for each element, compare what the spec models for its type with
   what was staged, and look for evidence of each absent one in the code (and the analyzer's graph,
   `dr analyzer callers` / `callees`). Confirm or reject every `probable` match.

   _Adopt._ Carry the code's source references into the plan: the plan's code-level elements were drawn
   before the code existed, so they have no `sourceFile` or `sourceSymbol`. When the report has
   `sourceReferences`, its `missing` list names the matched plan elements whose as-built match has a source
   reference the plan lacks; call `changeset_adopt_source_references` with the same `changeset` and
   `against` to stage them into the plan. Without them the landed model can't tie those elements to the
   code, and the next `codebase_extract` offers their symbols again. It copies exact matches only: confirm
   a `probable` one in the code, then pass its planned id in `ids`. A match marked `builtByAgent` is not
   copied either way until you confirm it in the code and pass its planned id in `ids`. A reference that no longer resolves in the current code, or whose file changed since the as-built was read while the plan's own reference resolves, is not copied either: it is listed in `skipped` with the reason; check where the code is now, then pass its planned id in `ids` or set the reference yourself.
   Copies and `references` are added beside what an element already references. The result also reads every
   source location of the plan's elements in the current code: one whose file is gone is removed when another
   of the element's resolves (`replaced`), and the rest it does not find or can't see (outside the codebase
   root, in a named repository; never removed) are listed under `stale` with why, each with a
   `model_update` call that removes it: read where the code is now, set that with `references`, then make the
   call (it names the plan as `changeset`). Its
   `unreferenced` list names planned adds with no source reference and no as-built match, so nothing can
   copy one (a product feature extraction can't see, say), with `candidates`, the build's files that name
   it: for each one the build has code for, confirm the file in the code and pass
   `{id, sourceFile, sourceSymbol}` in `references` to `changeset_adopt_source_references`.

   _Code the extractor can't read._ A change to Ansible, GitHub workflow files or other configuration
   gives `codebase_extract` no cards, so there is no as-built changeset to verify against or to adopt from.
   That is not a failed verify: verify by reading. `changeset_verify` with `against: {"code": true}` (the
   code indexed; it takes the plan alone, with no as-built changeset) reads the plan against the code
   graph. For files the graph holds no symbols for, every element comes back not checked, counted and grouped
   by reason under `notChecked` (with the files to read under `notChecked.toRead`, and `noSourceFile` the
   elements that name none; `sections: ["toRead"]` lists each file with its elements); that is what the tool
   can't see, not drift and not missing. Read each file in `toRead` for its elements, one at a time (does the file say what the
   element says; is each link true in it), and report what you checked per element. Then set the source references you
   confirmed: `changeset_adopt_source_references` with `references: [{id, sourceFile, sourceSymbol}]` and
   no `against` (`sourceFile` alone is fine for a file with no symbol). Don't stage an as-built changeset by hand to
   get a comparison.

   _On record._ `changeset_verify` notes what it compared the plan with, and what it found, in the plan's
   folder (`last-verify.yaml`): commit that with the plan. The landing reads it. A plan with no verify on
   record, whose last one failed or found nothing it planned, or that had changes staged after it, still
   lands when the branch changes code, with a warning that names these steps: verify again after you
   stage more into the plan.

   _Report._ Tell the human what you checked against the diff (the files and changes you read, and how),
   what you added or corrected in the as-built record or the plan, and what you couldn't settle. After
   verify, the plan is what lands (step 8), not the as-built changeset: it is the plan's verification
   record, and `changeset_commit` refuses to land it, `force` or not. Ask the human whether to discard it
   or keep it as a record, and discard it only when they agree. To discard it, call `changeset_discard`
   with `confirm: true`. To keep it, leave it staged and commit its directory with the plan's directory on
   the same branch and in the same PR. Landing the plan then moves the record to `recorded` (kept, no longer
   staged work; there is no tool for it, and discarding stays your explicit move). A record that names no
   plan (extracted with no plan active) is tied to the branch's plan when the branch added only one;
   otherwise the landing names it and the `changeset_verify` call that ties it. The record is never
   landed, so it doesn't reconcile code drift (to reconcile it, see Reconcile below). Until they decide, add
   only the plan's directory when you commit fixes. If an as-built changeset was landed before DR refused
   it, `against: {"base": true, "extracted": true}` compares the plan with the model, with extraction's
   blind spots applied.

8. **Land.** The PR carries the code and the staged plan, and a person approves the plan there, not the
   as-built changeset. Land it with the code that builds it, once you have read the verify evidence against the code and settled it: call `changeset_commit` with its name (`changesets:
[...]` lands several in order and stops at the first refusal). No dialog and no token:
   `changeset_commit_preview(changeset=<id>)` is the read-only dry run (`changeset`, the id or name, defaults to the active changeset; it previews one at a time, and `changeset_commit` always names the one it lands), if you want its `summary` first. Drift doesn't
   refuse it: the result lists each staged change the base overlapped and what landing did about it, so
   tell them that (`force` is ignored; `changeset_update` with `rebaseline: true` re-baselines a plan
   whose base moved). One thing does refuse it: a field both the plan and the base changed, named with
   both values. For a plan that lands after slices built from it under its ids (a milestone plan, say),
   land the slices first, then preview and commit the plan with `onConflict: "keep-base"`: the base's
   value stays for those fields, the plan's other fields land, and the result names each value kept
   beside the plan's (`kept`, `bothChanged`): tell them. Where the plan's value should stand instead,
   send that field again with `model_update`. Then commit the result's `filesToCommit`: the model's changed files, the manifest
   and the changeset's folder, with the code on the branch (`project_status` warns when a landed
   changeset's folder is untracked, or a landing record is not committed). A validation error refuses it, and so does a changeset-only
   (DrBot) session: there the user lands it in the viewer (`review_open`, then Apply on the changeset).
   The preview, and the landing, also warn when the base branch changed what the plan changes, so that
   the two will conflict (`project_status` says it for the active plan): fetch, merge it into the branch
   and bring those elements up to date first.
   The preview, and the landing, also name elements the plan renames without moving the id, and test
   case sketches it adds that no coverage target composes. Preview before landing and settle each in the
   plan: `model_update` with `renameId: true` (or leave the id if you meant to), and `relationship_add`
   with `composes` from a `testing.testcoveragetarget`. They are warnings and hold nothing.
   Part of a plan can land while the rest stays planned (what is built, say): choose it with `ids`, `milestone`
   or `withSourceReference` on `changeset_commit_preview` (it lists the staged links that cross the boundary;
   `crossing: "include"` brings their far ends, `"leave"` keeps those links staged). A part takes both halves of a rename or neither (`"include"` brings the other). A link to an element that
   is or will be in the model lands with the part even when what it describes isn't built: check the preview's
   `linksToBase` against the code and keep those in `leaveStaged`. Then call `changeset_commit`
   with the same arguments. The part lands as its own committed changeset; the plan stays staged with the rest. It is named
   `<plan>-landed-<hash of its changes>` and recorded in a file of its own in the plan's folder, so parts
   of one plan landed on parallel branches merge cleanly. It lands when the elements it needs are in the
   base, even when a plan it depends on landed only in parts; otherwise it is refused, naming them.
   After a part lands, the rest reads the base as moved (content-free drift): it needs no re-baseline,
   which would rewrite the plan's base files on this branch and bring back the merge conflict.
   Never point them to the `dr` CLI. Once the model has an as-built landing
   (a bootstrap, or a keep-as-built changeset from `codebase_extract`), landing the plan doesn't
   reconcile the model with the code: `project_status` keeps counting code drift from that landing.
   A model with none yet counts drift from its last commit, so committing the landed plan resets
   it. `changeset_commit`'s `codeDrift` says which applies.
   `codeDrift.recordedNotInModel` and `leftUndecided` list what landed as-built records name and nobody
   settled. Read each in the code: add an element in a new plan; for one that is not, call
   `codebase_extract` with only `reject: [{card: "<file>#<symbol>", keep: true, reason}]` and commit the rules file.

   **When two branches stage into one plan.** Merge them locally with dr on the PATH, not with the
   host's merge button or a squash: git then merges the plan by element. If it stops because the
   two clash, its message names the elements and a `changeset_unstage` call for each branch: abort,
   run one of them on its branch, commit, merge again, and stage again what is still to do. dr
   refuses the plan while its file holds conflict markers.

   **When main moves after the landing.** Another PR's landing into the same model files is
   normal while several branches build at once. Merge main into the branch locally (GitHub's merge
   button runs no custom merge driver), and keep the landing commit: don't drop or skip it to get
   past a conflict, since it carries the plan's folder and landing record. With DR's merge driver
   (`dr merge-model`, registered in each clone by the first dr write, with a dr 0.22.0 or later on
   the PATH) the model files merge by element and the landing survives. If the merge stops with
   conflict markers in model files, `project_status` gives the steps that finish it (register the
   driver, `git checkout -m -- <files>`, decide what is still marked), and every landing
   (`changeset_commit`, its preview, the viewer's Apply) refuses until then. After the merge, `changeset_commit_preview` on each plan the branch landed:
   `already-landed` means nothing more to do; `landed-not-in-base` means `changeset_commit` with
   `reland: true`, which lands it again and replaces its earlier landing record (commit the
   removal with the rest of `filesToCommit`).
   Once a merge has brought model changes in after the landing, `project_status` says the landing is no
   longer the last model change and lists the text they brought that names an element the plan deleted
   (`changesets.landedOnBranch.mergedAfter`). Read each: it may describe what is gone, or use an ordinary
   word. Fix what is out of date in a new plan.

   A landed plan stays a fixed record. Fixes made after it landed (review fixes, say) go into a new, small plan: `changeset_create`, stage the fixes, verify it, and land it as the PR's last commit. Don't reactivate or edit the landed plan, and don't `reland` it to amend it: `changeset_activate`, `changeset_update`, `changeset_unstage` and staging into a landed plan are refused with this step, and `reland: true` lands a plan again only when its landing is missing from the base after a merge, answering `already-landed` (with this step) when the landing is there.

## Bootstrap and reconcile

These say the same as Verify. A bootstrap (`codebase_extract` with no `since`) and a reconcile of code
drift (no plan active, `purpose: "reconcile"` and `since` set to the commit `project_status` names;
without the purpose, a `since` that isn't the manifest's own commit makes a verification record) start from extraction and finish with your reading of the
code. Read `interpret`, decide the cards (accept the suggestions you agree with in bulk, as your own
decision), read the code for what no card shows (entry points, file-based routes, configuration, schemas
held in constants), and accept or reject each suggested link and delete after reading its evidence. Then
say what you checked, what you added or corrected, and what you couldn't settle. What the tools can't see
or confirm is listed for you to check: it is never counted as missing or as drift, and never accepted away.
Landing the as-built changeset is the human's call, after you have read the diff against it.

## A change that only edits content

A change that edits no code (a fixture, a sample project, data files, an Ansible role) still has a plan. No card
comes from such files, and that says nothing about whether the model matches them: `scope.notRead` names each one with the
reason, `list: "rangeFiles"` has every file of the range, and their diffs are yours to read. Run
`codebase_extract` with `since`: `contentChanges` lists the files it changed, by folder (its `total` counts the folders,
its `files` the files in them), with the code and tests that name each folder, and `storeCandidates` offers the folders that code names as files it uses, each
with a suggested FILE_STORE `database` and a `collection` per kind of file (with `since`, only the folders the range touched:
`outsideRange` counts the rest and names the `list:` call that reads them). These are evidence, not drift,
and nothing is staged: read the code that names the folder, then `model_add` the database and collections
you agree with and link the tests and scripts that access them, so `changeset_impact` shows what the change
touches and a later content change starts from the model. When the folder is not worth modelling, the plan
is the changeset's intent plus an annotation (`annotation_create`) on each test or script it affects, saying
the change is content-only; landing it records that.

## Tolerance

Tools report odd input and carry on instead of failing. Read the report each time:

- `relationship_add` reports a duplicate, or restores a relationship the plan had deleted. In a
  list, an element or relationship already there as sent is `unchanged`; one already there with other
  content is refused, naming what differs (`model_update` changes it).
- Once the changeset you were writing into is landed (by you, or by the user in the viewer), writes
  are refused, naming it, instead of going to the base model. To keep planning, `changeset_create`
  (or name another staged one as `changeset` on the write: a landed one can't be reopened); to write the
  base model, `changeset_deactivate` first. A write that
  arrives while it is landing is refused the same way: send it again into the next changeset.
  `changeset_commit_preview` on a changeset that is already landed answers `already-landed`: there
  is nothing to do.
- To write to a changeset that isn't the active one (a link the as-built record lacks, a fix to another
  plan), pass its id or name as `changeset` to `model_add`, `model_update`, `model_delete`,
  `relationship_add`, `relationship_delete`, `gap_accept`, `gap_reopen` or `codebase_tests`. The call
  reads the model as that changeset leaves it and the active one stays as it was, so don't switch the
  active changeset for it. A name two changesets share (two merged branches each made one) is refused,
  with their ids: pass the id.
- `changeset_unstage` reports `not-staged` when there was nothing to drop.
- In a changeset-only session (DrBot with `--with-changesets`), a write with no active changeset is
  refused. Call `changeset_create`, or name a staged one as `changeset`, and retry.
- `changeset_commit` is refused on a validation error, for a verification or upgrade record, and in
  DrBot, which has neither it nor `changeset_commit_preview`. Nothing is written; in DrBot the
  human lands it in the viewer (`review_open`, then Apply).
- DrBot cannot write annotations (`annotation_create` and `annotation_reply` are not among its
  tools). There, accept gaps with `gap_accept` and answer the human's comments in the chat.
- `project_status` reports a leftover `documentation-robotics/changesets/.active`, the marker from
  before it moved to `.dr/`, as `changesets.legacyMarker`: while git still tracks it, commit its
  deletion. Once `.dr/` has a marker, the old file is never read.
- `gap_accept` and `gap_reopen` are refused with no active changeset and none named, and `gap_accept` for a triple
  the catalog doesn't define or marks required, or a connection the element already has.
- DrBot has no `review_open` or `viewer_link`: it runs in the viewer, so the human already has the plan in front
  of them. Point them to the changeset in the viewer's Changesets view instead.

## Link, don't describe

When you talk about something the viewer can show (an element and what it is linked to, a layer, the C4 diagram around an element, a spec type, a relationship, an annotation thread), call `viewer_link` and give the human the `url`, with one line on what it shows, instead of describing the picture in prose. It takes a `target`: `model`, `layer`, `element` (with `show: "neighbourhood"` or `"trace"`), `diagram` (with `level`, focused on `element`), `spec_type`, `relationship`, `annotation` or `changeset`, and names elements by the dotted id you already have (`api.operation.create-order`). It works with no changeset active and starts the viewer's process when none runs. Offer a link whenever you point at a part of the model; a notice in the result (an element the model doesn't have yet, an older process) is for you to relay.

## Keep it short

Model at the grain of the change. One function, one operation and one test sketch beat a
speculative tree. Add detail as the build firms up.
