---
name: dr_extract
description: Extract a codebase into the DR model, or reconcile the model with code that changed, through the dr MCP server. DR reads the code into cards with evidence and suggestions; you interpret them. Use when asked to extract, map, import, bootstrap or reconcile a model, or to bring it up to date after code changes. To only check the model without writing, use dr_verify.
triggers:
  [
    "extract the model",
    "extract this codebase",
    "build the model from the code",
    "map this codebase",
    "bootstrap the model",
    "reconcile the model",
    "update the model from the code",
    "sync the model"
  ]
---

<!-- Generated from integrations/shared/skills/dr_extract/SKILL.md by scripts/build-shared-skills.ts. Edit the source, then run npm run build:shared-skills. -->

# Extract a codebase into the model, or reconcile it

One workflow does both jobs. **Extract** builds the model from the code when it has no elements yet
(or when the user asks for a rebuild). **Reconcile** catches a model that already has elements up
with the code that changed since it was last reconciled. You interpret the code. The cascade (the
indexed code graph, Tier 0 rules, the node and edge mappings and, if the project opted in, Tier 1's
decision model) gathers evidence and makes suggestions; **it decides nothing.** Nothing is staged,
rejected, hidden, deleted or linked until you decide, and you may accept suggestions in bulk as your
own decision. What a tool cannot see or confirm is listed for you to check in the code. It is never
counted as missing or as drift, and never accepted away.

## Before you start

- You need the `dr` MCP server (`dr mcp`). Check for its tools first. They show up as
  `mcp__plugin_dr_dr__<tool>` from the Claude Code plugin, `mcp__dr__<tool>` when registered by hand
  as `dr`, or under the server's name in other clients such as GitHub Copilot. They may be deferred:
  load them with ToolSearch (`select:mcp__plugin_dr_dr__project_status`) before deciding they are
  missing. If there are none, say so first, once, and stop. In Claude Code the `dr` plugin is not
  installed for this user, or `dr` is not on `PATH`:
  `npm install -g @documentation-robotics/cli codebase-memory-mcp`, then `claude plugin marketplace add tinkermonkey/documentation_robotics` and
  `claude plugin install dr@documentation-robotics --scope user` (or `dr claude install --plugin-only`),
  then a new session, since plugins load at session start (`integrations/claude_code/docs/MCP_SERVER.md`).
  In other clients, `dr copilot install`. Don't fall back to `dr add` or prose.
- Working in a git worktree, or as a subagent in one of your own: pass its absolute path as `rootPath` on
  every `dr` call. The server can't see where a subagent works, only the folders its session gave it. In a
  repository with more than one worktree, or when those folders are in different checkouts, a call that
  writes, stages or indexes without `rootPath` is refused, listing the checkouts, and a read says in `note` or
  `warning` which one it read. So pass it from the main checkout too. When they agree on a separate clone that
  isn't yours, nothing warns you.
- Every step stages into a changeset and never writes the base model. Staging writes files under
  `documentation-robotics/changesets/`.

## 1. Orient

`project_status` with `task: "reconcile"` (or `"plan"` when this is part of a planned change). It
ends with `nextStep`, the tool to call next. With no model yet, confirm the model's name before
`project_init`.

Pick the job from what it says:

- **No elements, or the user asked for a rebuild: Extract.** Omit `since`.
- **Elements and a recorded commit the model was last reconciled with: Reconcile.** That commit is
  the `since` for step 3: you read only what changed, not the whole codebase.
- **Elements but no recorded commit:** tell the user a full pass is the safe baseline, and offer a
  `since` they choose (a release tag, say).

With either `since`, pass `purpose: "reconcile"`: without it, a `since` that isn't the manifest's
own commit makes a verification record, which never lands.

## 2. Index

`codebase_index` with `wait: 30`, then `status: true, wait: 30` until `job.state` is `done` (on
`failed`, report `error` and `logPath`). If it reports `ignoreFile.missing`, ask the user to add those
lines to their `.cbmignore`. Without an index there is nothing for the cascade to read; if the user
declines, read the code yourself and stage with `model_add`.

## 3. Read the cards

`codebase_extract` with the `layers` the user named (all that apply by default), `since` as above
(with `files`, a diff's file list, to read only one change of a range that holds others too: the answer's
`scope.limitedTo` says what was left out),
and an `intent` of one or two sentences saying what this run is for (it becomes the as-built
changeset's description). Read `interpret` first: it counts the suggestions by source and rule, lists
what your own kept rules decided so you re-check them, and says how to start.

A card is a declaration with its evidence: where it is, what it calls and what calls it, the
documentation that mentions it, and a suggestion (with the rule, its confidence and where it came
from) when something has one. For a large codebase the cards come back grouped by folder, and the
first step in `next` is the call that reads them a page at a time (`view: {}`); read and
decide by group with `decide`, using `preview: true` first to see what an item would cover; an item that
covers cards you were not shown is held, alone, until you send it again with `confirm: true`. A card
whose symbol an element lost (`movedFrom`) is held too until the item says which it is: `element` for
the same one, `separate: true` for its own. When
Reconciling, also read what changed under elements the model already has (`candidateDeletes` for
code that is gone, `movedTo` on one whose symbol another file now declares, `otherLocations` on one
with locations beside the gone ones; `linksToCheck` for links whose calls a `since` range removed) and
update those elements and links.

## 4. Decide every card

Read the code behind the cards, then decide. A decision is planned from what the run saved, so it is quick and
reads no code (unless the code was indexed again at the same commit with no file it read changed:
then it reads it, and says so). When a file changed since the run, the decisions on it wait (`waiting` in the answer): make the
call it names, read those cards again, and send the decisions again. The call's other decisions have applied.

- **Accept the suggestions you agree with, in bulk**: `decide` with `as: "suggestion"` and a
  `where` that covers them. Tier 1's accept band is likewise a suggestion; `acceptTier1: true` is
  your decision to take it after you read it.
- **Place the rest yourself**: `decide` with `as: "<layer>.<type>"` for a group, `model_add` for a
  single element (`sourceFile`, `sourceSymbol`, `sourceProvenance: "extracted"`), `none` or `reject`
  (with a reason) for code that is not an element. A decision on one `card` takes the element's
  `description`, and `element` when the card is one the plan or the model already has. `spec_type` shows a type's attributes and links, and
  `undecided.requiredAttributes` what each type a card names requires.
- **When decisions overlap**, the one that names a card wins, then the one whose cards are all among
  the other's. Where two disagree and only partly overlap, or cover the same cards, the shared cards stay open
  (over a kept rule with the same cards, your item wins): decide each with `card`. Read each result's `skipped`: it
  lists the cards an item matched and did not decide, and why.
- **Add what no card shows**: an entry point, a file-based route, a configuration file, a framework
  convention. There is no rule for how a framework is read; you read it
  (`sourceProvenance: "manual"`).
- **Check every API client card against the code.** `apiClientCandidates` lists where the code calls
  an API it does not own (a generated client and the API description it came from, a URL, a base URL
  read from the environment). Each is a suggestion, and one read from a generator's config or a
  file name can be wrong: read the code that calls it, confirm the client really calls that API, and
  which of its operations the application uses and through what. Model the client, the `api.operation`
  elements it calls (`sourceProvenance: "extracted"` only for what you confirmed), and an external
  application component (`type: "external"`) that realizes the services behind them, so the client is
  linked to the API it calls. Where a card has `ask`, the code can't name the system (the target is
  a variable, or no description fits): answer from the code or configuration, or ask the user; never
  guess a name. Link the navigation flow steps that use those services or operations.
- **Keep a decision as a rule** (`keep: true`) only when you would make it again on every run; it is
  listed on every later run so you re-check it.

Name each element (a kebab-case id fragment, a name and a one-sentence description) from what the
code and its documentation say, and keep names consistent across a file and its neighbours. Ask the
user about cards you cannot place with confidence, in one short batched list, instead of guessing.

## 5. The upper layers

Business, motivation and product elements are not in the code graph. Infer them from the elements you
accepted, the README and docs, and the `decision-record` cards (one per active architecture decision
record, for a principle, constraint or assessment), and cite the evidence each rests on in its
description. When the evidence is thin, a gap to fill from the code is better than an invented intent,
so ask the user. A layer left empty is data to fill, not a result. When Reconciling, do this only for
what the change touches.

## 6. Relationships

Run `codebase_extract` again: it suggests relationships (calls and the other graph edges, and `tests`
links inferred from a test file's name) with their evidence in `suggested.links`, and candidate deletes
in `candidateDeletes`. A `CALL_VIA_HELPER` link is a call made through a private helper with
no element (`via` names it); `helperCallsLeftOut` lists the helpers too shared or too deep to link, for
you to read. Accept the links you judge right with `acceptLinks` and the deletes with
`acceptDeletes`; reject a wrong one with `reject` and `relationship: {source, predicate, target}`. Wire
the remaining orphans with `model_add` `relationships` or `relationship_add`, and accept a link that
truly does not apply with `gap_accept` and the reason (several in one call: `gaps: [...]`).

A test case's `tests` links are the calls its code makes, followed through the file's helpers and the
factories that made what it calls, so setup calls are among them: read the case before you accept. An open
card says in `notFollowed` calls that could not be followed, and `list: "notFollowed"` still reads them once
the case is decided: check them in the test, they are not drift. It doesn't list every one: a method called
on a value, or a factory imported from a package, may not be seen.

A `since` run also counts, in `notElements.inRange`, the symbols it changed that were decided not to be
elements. `list: "notElementsInRange"` gives each with its reason and what changed. Read the ones now
exported first (`inRange.nowExported`): model the one that is an element now.

A `since` run also lists `linksToCheck`: links of the model that a call supported at `since` and none
does now. Read each caller (`stillUsed` says what may still hold the link) and `relationship_delete`
the ones that are no longer true. Nothing is staged for them, a call made under another name is not
seen, and they are not drift.

It names what the range changed too, as leads to read: `onChangedFiles`, the model's elements sourced to a
changed file, as `changeset_verify` lists them (`reading: changed` when their own code did, `unchanged` when
only their file did), and `usedByChanged`, elements whose code didn't change but that the changed code calls
on a changed line or under a changed condition, calls for what it does where when may have changed, or runs
as a program (a run answer counts these: `list: "usedByChanged"` names them). Check what each says its code does or when, and `model_update` only one that is now wrong: most
need no edit.

## 7. Verify and report

`model_validate`, then `codebase_verify` for the layers it covers (api, data-store, technology,
testing). Read what it lists as unverifiable and check each in the code: it is yours to check, never
a gap or drift until you have. `changeset_brief` summarises what was staged, and `review_open` gives
the user a link to read it in the viewer.

End with a short report: what you decided in bulk and what you placed one by one, what you inferred
for the upper layers and from what evidence, what you could not settle, and what the tools could not
confirm. Land the changeset only when the user asks, with `changeset_commit`, with the code that
builds it; git and the PR are the gate.

Commits that land on the base branch while a reconcile is being decided can still come in: call
`codebase_extract` again with `changeset` set to the reconcile's name and its own `since`, or `since`
set to the head it read (any commit inside its range). The run is extended to the current head, keeps its decisions, and its
landing stamps the newest head it read. The decided cards the new
commits changed come back first, with `checkAgain`: read their code again and confirm or change each decision.

## Related

- `dr_change_planning`: plan a change as a changeset, then verify the build against it.
- `dr_verify`: check the model against the code and the spec, read-only; it reports and this workflow fixes.
- `dr_codebase_memory`: ask the code graph questions with `codebase_query`.
