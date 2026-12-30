---
name: dr_verify
description: Check the DR model against the code and against the spec, read-only, through the dr MCP server, and report what matches, what the code has that the model lacks, and what the model has that the code doesn't. Writes nothing. Use when asked to verify, check, audit or validate the model, or to ask whether it is complete, current or still matches the code.
triggers:
  [
    "verify the model",
    "check the model against the code",
    "is the model up to date",
    "is the model complete",
    "does the model match the code",
    "audit the model",
    "validate the model",
    "has the model drifted"
  ]
---

<!-- Generated from integrations/shared/skills/dr_verify/SKILL.md by scripts/build-shared-skills.ts. Edit the source, then run npm run build:shared-skills. -->

# Verify the model

Verify reads the model and the code and **reports; it changes nothing.** It stages no changeset, edits
no element and accepts no card. To fix what it finds, hand the report to `dr_extract` (reconcile),
which is the workflow that writes. Verify is also safe to run at any time, on any branch, with a plan
active or not.

**Verification is your work, not a tool's.** DR can't tell you whether a model is right. Its analytics
(`codebase_verify`, `model_validate`, `changeset_verify`) compare the indexed code graph with the model
and list the differences. That is source material: a place to start reading, not a result. The value
is the investigation you do on each difference:

- For something in the code and not the model, open the code and decide whether it is an element the
  model should hold, something the model already holds under another name or shape, or code that
  isn't architecture at all.
- For something in the model and not found in the code, search for what it stands for (a renamed
  symbol, a framework the graph can't follow, code on another branch) before calling it drift.
- For what the analytics can't see or confirm, read the code and say what you found. It is never
  counted as a gap or as drift until you have.
- A layer that comes back `partial` or `not_checked`, or a clean `in_step`, is not a finding either way:
  `in_step` means only that what the tool compares agrees.

A tool can only compare what it can see, so a verification is as good as the reading behind it. Report
what you established, with the code that shows it, and what you couldn't settle.

## Before you start

You need the `dr` MCP server (`dr mcp`); its tools are named under the server's name in your client.
In Claude Code they are `mcp__plugin_dr_dr__<tool>` from the `dr` plugin, or `mcp__dr__<tool>` when the
server is registered by hand as `dr`. They may be deferred: load them with ToolSearch
(`select:mcp__plugin_dr_dr__project_status`) before deciding they are missing. If there are none, say so
first, once, and stop. In Claude Code the `dr` plugin is not installed for this user, or `dr` is not on
`PATH`: `npm install -g @documentation-robotics/cli codebase-memory-mcp`, then
`claude plugin marketplace add tinkermonkey/documentation_robotics` and
`claude plugin install dr@documentation-robotics --scope user` (or `dr claude install --plugin-only`),
then a new session, since plugins load at session start (`integrations/claude_code/docs/MCP_SERVER.md`).
In other clients, `dr copilot install` and add the `dr mcp` server.

## 1. Orient

`project_status` (use `task: "review"`). It reports the model's spec version, whether the code has
moved since the model was last reconciled (code drift), and the active changeset if there is one.

## 2. Check the model itself

`model_validate`: schema, naming, reference and relationship rules, against the active changeset's
view when one is active. Report the errors and warnings as they are. Two warnings name a likely fix:
`id-name-mismatch` (an element whose name no longer gives its id; `model_update` with `renameId: true`
renames it) and `uncomposed-sketch` (a test case sketch no coverage target composes). Each is for you
or the user to decide, never applied for you.

## 3. Check the model against the code

`codebase_index` with `wait: 30` (then `status: true, wait: 30` until `job.state` is `done`) if
`project_status` says the index is missing or stale, then `codebase_verify`. Read `interpret` first.
On a large model the first answer gives its page to the differences: `more` names the lists it only
counted (read them with `sections`) and `not_checked` reasons are in brief: their ids and `to_check`
come with `sections: ["not_checked"]`. A call with `sections` or
`offset` follows the first answer and does not repeat its explanation.
For each layer it covers (api, data-store, technology, testing) it says:

- `in_step` (every element compared, nothing differs), `partial`, `drifted`, or `not_checked`.
  `partial` and `not_checked` are **not** "fine": `partial` found no difference in what it compared but
  left elements uncompared, however many (1 of 144 compared is `partial`), and `not_checked` compared
  nothing. Say how many were checked (`coverage`), and read what `not_checked` lists.
- `in_graph_only`: in the code, not in the model. A possible gap.
  A route here you decide is not product code (a test fixture, a dev stub) is recorded with `codebase_extract` `reject: [{card: "<source_file>#<METHOD> <path>", reason}]`; `reject_call` in the answer holds that call for the routes on the page, for you to fill in. A route in a test file stays listed until you record it.
  Every list is a page: `limitReduced` says when `limit` was lowered to fit the answer and gives the call that reads the longest list at the limit you asked; `sections: ["in_graph_only"]` (or any one list) gives entries for that list only.
- `ignored`, and `relationships.ignored` for tests links: what a kept rule (`documentation-robotics/extraction-rules.yaml`) or a recorded rejection keeps out of the code-only lists, each with why. Not a difference, and counted so it stays in sight: if a reason no longer holds, say so. A link an accepted gap covers is under `relationships.accepted_gaps`.
- `in_model_only`: in the model, not found in the code. Possible drift.
- To read one PR's drift in one call, pass `since` (the branch it started from, `origin/main`): every entry, link and test-file row in a file the range changed or deleted is marked `in_range: true`, and `range.lists` counts per list what it did not list (compact is the default with `since`; `detail: "full"` lists all). `files` (paths, folders or globs) narrows every list to those files, and `filter` counts what it left out. `in_range` goes by the file; each drift entry (`in_graph_only`, `in_model_only`, `relationships.in_graph_only`) also says `difference_at_base`: `absent` (not there at the merge base, so it came with the range; listed first, in a changed file or not), `present` (already there) or `unknown` (read the code and the base yourself). `range.difference_at_base` counts them. None of it says whose a difference is to fix; statuses and `summary` stay over everything. A `since` naming a local branch behind its upstream (a `main` not pulled) answers `sinceWarning`, naming the `since` to pass.
- `summary` (top level) is the sum of the layers' own summaries; each layer's is under `layers`. The testing layer carries `test_files`: one row per test file with how many of its tests the model ties to a sketch and what is left to read there (`sections: ["test_files"]` lists the rows; a `summary: true` answer keeps their counts). With `sections: ["test_files"]`, a row with suggested tests also carries `call`, the `codebase_extract` call that takes that file's suggestions as sketches. It writes, so verify doesn't send it: list it in your report as something the user can ask for. `tests_to_check` has no call; that list stays until the model changes.
- `consumedApis` (when present): where the model leaves an API the code calls unlinked. The answer holds its counts and the call that lists them (`sections: ["consumedApis"]`, grouped per element). An
  `unmodelled-client` is a client the code has and the model doesn't; an `unlinked-client` is an
  element sourced to one that reaches no `api.operation` and no external application component; an
  `unreached-operation` is an operation of an API description the code holds that no element is
  related to. Each is a lead: read the code, then model the link, or say why the model leaves it out.
- `suggested_to_check` (codebase_verify groups it as `suggested_to_check_groups`, counted with a sample), `not_indexed` and `unverifiable`: yours to read in the code.
  Each `unverifiable` reason says what the tools couldn't see; check it like this: for an update of fields extraction doesn't write (an api attribute, a description), open the element's source and confirm the code says what the plan now says; for a link into a plan this one `dependsOn`, confirm in the code that the two ends are joined (a call, an import, a handler); for a link to an intent element (motivation, business), confirm the code realizes it; for an add the base model can't hold, confirm the named symbol exists and does what the element says; a link marked `notFoundInBuild` may be a gap, since the build could have shown it and nothing shows the code lacks it: settle each one, first, at the line its reason gives or in the files it names, and if the code doesn't have the link, build it or drop it from the plan; for a link to software the project runs, confirm in the files it names, or the configuration, that the code uses it. A `testsToCheck` link says how its test reaches the target (`reading`): the case names it (`refers`), helpers or calls lead there (`path`, with the way), nothing does (`no-path`), or the way can't be followed (`not-followed`, such as a test that starts the program as another process). Read the test and confirm that it checks the target. `renames` lists each planned rename as one change, with the links it moved; `stillInCode` names code the old id named that is still there: read whether the build left it behind. A planned relationship delete whose element is deleted too is done once the element is. Any other planned relationship delete the built side still has is in `deletionsToCheck`, not "not done": extraction stages no relationship deletes, so read the files it names. One whose call the range removed is a probable match, to confirm in the code, except a `tests` link, which always stays to check. If the link is gone from the code, the delete is built and the plan's own delete lands it (stage nothing in the as-built record). When an `unverifiable` item lists `candidates` (built elements in the same file, or several that could be it), read that file: a module the plan models as one element is backed by the per-symbol elements in it, a test sketch the plan named for the behaviour may be the extracted one under its suite name; confirm which, then update the plan's element (name, sourceFile, sourceSymbol) so the two pair, or stage what is missing. An as-built element you staged by hand for code no card shows is your reading of the code: confirm it, then `changeset_adopt_source_references` with its planned id in `ids`. A matched link marked `unbacked` is held only by your own edit of the as-built changeset, with nothing from extraction or the code read behind it: check it against what it links (its reason says whether the code was read, or couldn't show it), and unstage the edit only if it isn't so. `testsWithoutSketch` lists the test cases of changed files that no sketch names, new ones apart from older: add a sketch for each that matters, or keep a rule that a file's tests are not modelled. The landing warns about the new ones and is never refused for them. Say in the report what you checked and how, never just that it is unverifiable.

Lists are pages with true totals (`page.totals`); page through them with the call it names.

## 4. When a plan is active

`changeset_verify` compares the plan with the as-built record and `changeset_brief` summarises the
plan. This is step 6 of `dr_change_planning`; run it there when you are verifying a build.

## 5. Report

Investigate each lead in the code and report, in this order: what matches; each possible gap and
possible drift with what you found when you read the code (confirmed, not a gap, or couldn't settle);
what no tool could check (the layers `partial` or `not_checked` and the unverifiable items); and the model's own
validation result. Give the user the viewer link for anything you name (`viewer_link`).

End by saying what to do next, in one line each: run `dr_extract` (the `/dr-extract` command, or the
`extract` prompt) to bring the model up to date, `dr_change_planning` to plan a change, or nothing if
the model is in step. Don't start any of them unasked.

## Related

- `dr_extract`: extract the model from the code, or reconcile it. It writes; verify doesn't.
- `dr_change_planning`: plan a change as a changeset, then verify the build against it.
- `dr_codebase_memory`: ask the code graph questions with `codebase_query`.
