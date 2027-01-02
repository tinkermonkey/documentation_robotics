---
description: Plan a change as a staged DR changeset through the dr MCP server, pressure-test it, build from its brief, and verify the build. The human commits it in the PR.
argument-hint: "<the change to plan, in plain words>"
---

# Plan a Change

Plan `$ARGUMENTS` as a staged DR changeset instead of a prose plan.

## Instructions for Claude Code

**No dr tools in this session?** Before anything else, look for `mcp__plugin_dr_dr__*` (the `dr` plugin) or `mcp__dr__*` (a server registered by hand) in your tools. They may be deferred: load them with ToolSearch (`select:mcp__plugin_dr_dr__project_status`) before deciding they are missing. If there are none, the `dr` plugin is not installed for this user, or `dr` is not on `PATH`. Say so first, once, with the fix, and stop: `npm install -g @documentation-robotics/cli codebase-memory-mcp`, then `claude plugin marketplace add tinkermonkey/documentation_robotics` and `claude plugin install dr@documentation-robotics --scope user` (or `dr claude install --plugin-only`), then a new session: plugins load at session start. See `integrations/claude_code/docs/MCP_SERVER.md`. Don't fall back to prose or by-hand model edits.

Follow the `dr_change_planning` skill for this change.
In short:

A changeset is for a change to the model; a change to behavior only, which leaves the model as it is, needs none.

1. **Frame**: start with `project_status` with `task: "plan"`. Create a changeset without asking
   (it is a communication tool, not a gate): `changeset_create` with a kebab-case `name` and the
   change's `intent` taken from what was asked, which a human can rename (or `changeset_activate`
   an existing one), and keep it accurate as the change moves. Write the intent as markdown: one or two
   sentences of intent, an **In scope** list naming the elements or areas (ids in code spans), and a
   **Done when** line. Find or stage the goal, requirement or feature it serves.
   With no model yet, confirm the model's name before `project_init`, and ask whether to bootstrap
   it from the code or let it grow with each change.
   If `codebase_index` answers "No code analyzer is installed", plan anyway and say plainly, in the
   intent and to the human, that the plan was made without a code index: nothing in it was checked
   against the code, and Verify can't run until there is one. The user installs the analyzer
   (`npm install -g codebase-memory-mcp`, 0.13.0 or later; restart the client after).
2. **Orient**: `model_search`, `model_show`, `model_trace` for what exists; `spec_type` for each
   type you will add. Within reason, every connection the spec models for a type is expected,
   though not every one will exist.
3. **Draft**: `model_add` / `model_update` / `model_delete` / `relationship_add` /
   `relationship_delete` across every layer the change reaches. Wire several at once with the
   lists: `model_add` `elements: [...]` (with `relationships` among them) and `relationship_add`
   `relationships: [...]`; invalid items are skipped and reported. A planned element with no code
   yet gets no source fields. `model_update` with
   `attributePatch` to change one attribute and `descriptionPatch` to change part of a description;
   `changeset_unstage` to back out (`source` or `target`
   alone drops every staged connection at that end; `changes: [...]` drops several in one call).
4. **Pressure-test**: `changeset_brief` (compact; `detail: "full"` only when you need everything)
   and `changeset_impact`. Answer each gap by staging what is
   missing, or accept it with `gap_accept` and the reason (several in one call: `gaps: [...]`; `gap_reopen` takes one back). Steps 3 and 4 repeat:
   stage a little, then pass the brief's `revisionToken` back as `since` to see what changed, work
   through `unwired` (the expected links only: required, high-strength, or carried by existing elements; list it with
   `sections: ["unwired"], unwiredLayers: [...]`, naming the layers the change reaches; `optional`
   and `preexisting` are counted apart, not this change's to resolve), and walk `changeset_impact` with `from` set to what
   you just added.
5. **Review**: show the human the brief, then call `review_open` and give them its `url`, which
   opens the plan on the graph in the viewer. The human comments there; read the comments with
   `annotation_list`, answer with `annotation_reply`, revise. Wait for agreement before building.
   The active changeset is per checkout (`.dr/active-changeset`), not shared through git: a reviewer
   on the PR's branch finds the plan staged, not active, and opens it by name. Any time you point
   at an element, layer or diagram, give a `viewer_link` url rather than describing it.
6. **Build** from the brief: `changeset_brief` with `sections: ["changes"]` for each changed
   element's attributes and connections (a big plan comes in pages of about 15 KB, each naming the
   exact call for the next, and for the rest of an element's connections; or one layer at a time with `layers: ["<layer>"]`, from the default
   brief's `byLayer`). Commit only the plan's own changeset directory
   (`documentation-robotics/changesets/<id>/`) on the branch with the code.
   The as-built verification record is created in Verify, after this build commit. Don't verify
   during the build: no `codebase_extract`, no as-built changeset and no `changeset_verify` until
   the build is committed.
7. **Verify**, as its own step after the build is committed. It means the as-built record accounts for
   every change in the diff, and you checked that by reading the code; extraction is the head start, not
   the check. `codebase_index` with `wait: 30` (then `status: true`, `wait: 30` until it is done; if it
   reports `ignoreFile.missing`, ask the developer to add those lines to their `.cbmignore`), then
   `codebase_extract` with `since` (the branch the work started from) and `changeset: "<name>-as-built"`
   (and `files`, this change's file list, when the range also holds other work).
   It returns a card for each changed declaration with its evidence and, where a rule has one, a
   suggestion; it stages nothing for you. Read the diff and the code, then decide: accept the suggestions
   you agree with in bulk (`decide` with `as: "suggestion"`), and place the other cards that are elements
   with `decide` too (`as`, `name`, `attributes`). Stage from the code what no card shows (an entry point,
   a file-based route, a configuration file) with `model_add` (`sourceProvenance: "manual"`): the plan
   stays the active changeset, so name the as-built one as `changeset` on the write. Decisions stand when you extract again after a later commit: only cards whose code changed
   come back, with `checkAgain`. Call it again for
   relationships: it suggests them with their evidence, and you accept the ones you judge right with
   `acceptLinks`. Then `changeset_verify` the plan against `<name>-as-built`. The as-built comes from the
   cards and the code, never copied from the plan: name each element after its card, not the plan. Ask
   the developer about the cards you can't place with confidence, batched in one short list, instead of
   guessing. Fix what diverges, in the code or in the plan.
   `unverifiable` items (what the tools can't see) are yours to check by reading the code; they are
   never counted as missing or drifted, and never accepted away. Each `unverifiable` reason says what the tools couldn't see; check it like this: for an update of fields extraction doesn't write (an api attribute, a description), open the element's source and confirm the code says what the plan now says; for a link into a plan this one `dependsOn`, confirm in the code that the two ends are joined (a call, an import, a handler); for a link to an intent element (motivation, business), confirm the code realizes it; for an add the base model can't hold, confirm the named symbol exists and does what the element says; a link marked `notFoundInBuild` may be a gap, since the build could have shown it and nothing shows the code lacks it: settle each one, first, at the line its reason gives or in the files it names, and if the code doesn't have the link, build it or drop it from the plan; for a link to software the project runs, confirm in the files it names, or the configuration, that the code uses it. A `testsToCheck` link says how its test reaches the target (`reading`): the case names it (`refers`), helpers or calls lead there (`path`, with the way), nothing does (`no-path`), or the way can't be followed (`not-followed`, such as a test that starts the program as another process). Read the test and confirm that it checks the target. `renames` lists each planned rename as one change, with the links it moved; `stillInCode` names code the old id named that is still there: read whether the build left it behind. A planned relationship delete whose element is deleted too is done once the element is. Any other planned relationship delete the built side still has is in `deletionsToCheck`, not "not done": extraction stages no relationship deletes, so read the files it names. One whose call the range removed is a probable match, to confirm in the code, except a `tests` link, which always stays to check. If the link is gone from the code, the delete is built and the plan's own delete lands it (stage nothing in the as-built record). When an `unverifiable` item lists `candidates` (built elements in the same file, or several that could be it), read that file: a module the plan models as one element is backed by the per-symbol elements in it, a test sketch the plan named for the behaviour may be the extracted one under its suite name; confirm which, then update the plan's element (name, sourceFile, sourceSymbol) so the two pair, or stage what is missing. An as-built element you staged by hand for code no card shows is your reading of the code: confirm it, then `changeset_adopt_source_references` with its planned id in `ids`. A matched link marked `unbacked` is held only by your own edit of the as-built changeset, with nothing from extraction or the code read behind it: check it against what it links (its reason says whether the code was read, or couldn't show it), and unstage the edit only if it isn't so. `testsWithoutSketch` lists the test cases of changed files that no sketch names, new ones apart from older: add a sketch for each that matters, or keep a rule that a file's tests are not modelled. The landing warns about the new ones and is never refused for them. Say in the report what you checked and how, never just that it is unverifiable. `notes` (description-only
   differences) need no plan edit; never edit the plan to match extracted placeholder text. End with
   a report: what you checked against the diff, what you added or corrected, and what you couldn't
   settle. Then the plan is what lands; ask the human whether to discard the as-built changeset or keep
   it as a record. It is the plan's verification record: `changeset_commit` refuses to land it,
   `force` or not. If they choose to discard it, call `changeset_discard` with `confirm: true`; if
   they choose to keep it, leave it staged and commit its directory with the plan's directory on
   the same branch and in the same PR; landing the plan moves it to `recorded` (kept, no longer
   staged work, no tool needed; a record that names no plan is tied to the branch's plan when the branch
   added only one). `changeset_verify` notes its result in the plan's folder (`last-verify.yaml`, commit it
   with the plan): a plan with no verify on record lands with a warning. Never land the verification record. To reconcile code drift, run
   `codebase_extract` with no plan active, `purpose: "reconcile"` and `since` set to the commit
   `project_status` names: without the purpose, a `since` that isn't the manifest's own commit makes a
   verification record. A bootstrap and a
   reconcile work the same way: extraction first, then your own reading of the code.
   **Code the extractor can't read** (Ansible, GitHub workflow files, other configuration): `codebase_extract` stages nothing, so there is no as-built changeset. Verify by reading: `changeset_verify` with `against: {code: true}` (alone: no as-built changeset) counts the elements it can't check by reason under `notChecked`, with the files to read under `notChecked.toRead` (`sections: ["toRead"]` lists them with their elements); that is what the tool can't see, never drift or missing. Read each file for its elements and say what you checked, then set the source references you confirmed with `changeset_adopt_source_references` and `references: [{id, sourceFile, sourceSymbol}]` and no `against`.
8. **Land**: the PR carries the plan, not the as-built changeset, and a person approves it there.
   Land it with the code that builds it, once you have read the verify evidence against the code and settled it: `changeset_commit` (no dialog, no token: git and the PR
   are the gate; `changesets: [...]` lands several in order). A field both the plan and the base changed refuses it: for a plan landing after slices built from it under its ids, land the slices first, then pass `onConflict: "keep-base"` to the preview and the commit (the base's value stays for those fields, the rest of the plan lands; tell the user what was kept). Then commit its `filesToCommit`, the
   changeset folder among them, with the code. `changeset_commit_preview(changeset=<id>)` is the read-only dry run (`changeset` defaults to the active changeset, `changesets: [...]` previews several as landed in that order; `changeset_commit` always names what it lands).
   A changeset-only (DrBot) session can't land: the user presses Apply in the viewer (`review_open`);
   never point them to the `dr` CLI. Never discard the plan yourself.
   A landed plan stays a fixed record. Fixes made after it landed (review fixes, say) go into a new, small plan: `changeset_create`, stage the fixes, verify it, and land it as the PR's last commit. Don't reactivate or edit the landed plan, and don't `reland` it to amend it: `changeset_activate`, `changeset_update`, `changeset_unstage` and staging into a landed plan are refused with this step, and `reland: true` lands a plan again only when its landing is missing from the base after a merge, answering `already-landed` (with this step) when the landing is there.
