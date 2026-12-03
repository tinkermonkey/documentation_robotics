---
description: "Model an existing codebase with the extraction cascade: DR reads the code into cards with evidence and suggestions, and you interpret them into an as-built changeset"
argument-hint: "[<path>] [--layers <layers>] [--since <ref>]"
---

# Map a Codebase into the Model

Build or refresh the Documentation Robotics model from the code in `$ARGUMENTS` (the current project
if no path is given). You interpret the code. The cascade (the indexed code graph, Tier 0 rules, the
node and edge mappings and, if the project opted in, Tier 1's decision model) gathers evidence and
makes suggestions; **it decides nothing.** Nothing is staged, rejected, hidden, deleted or linked
until you decide, and you may accept suggestions in bulk as your own decision. What a tool cannot see
or confirm is listed for you to check in the code. It is never counted as missing or as drift, and
never accepted away.

Every step runs through the `dr` MCP server, which stages into a changeset and never writes the base
model. If its tools are not available, say so and point the user to
`integrations/claude_code/docs/MCP_SERVER.md`.

## Instructions for Claude Code

### 1. Orient

`project_status` with `task: "reconcile"` (or `"plan"` when this map is part of a planned change). It
ends with `nextStep`, the tool to call next. With no model yet, confirm the model's name before
`project_init`.

If the model already has elements and `project_status` gives the commit it was last reconciled with,
that commit is the `since` for step 3: you reconcile only what changed, not the whole codebase. A
bootstrap (an empty model, or a rebuild the user asked for) omits `since`.

### 2. Index

`codebase_index` with `wait: 30`, then `status: true, wait: 30` until `job.state` is `done` (on
`failed`, report `error` and `logPath`). If it reports `ignoreFile.missing`, ask the user to add those
lines to their `.cbmignore`. Without an index there is nothing for the cascade to read. Offer
`dr analyzer discover` for setup options, and carry on with reading the code yourself if the user
declines.

### 3. Read the cards

`codebase_extract` with the `layers` the user named (all that apply by default), `since` as above, and
an `intent` of one or two sentences saying what this map is for (it becomes the as-built changeset's
description). Read `interpret` first: it counts the suggestions by source and rule, lists what your
own kept rules decided so you re-check them, and says how to start.

A card is a declaration with its evidence: where it is, what it calls and what calls it, the
documentation that mentions it, and a suggestion (with the rule, its confidence and where it came
from) when something has one. For a large codebase the cards come back grouped by folder; read and
decide by group with `decide`, using `preview: true` first to see what an item would cover.

### 4. Decide every card

Read the code behind the cards, then:

- **Accept the suggestions you agree with, in bulk**: `decide` with `as: "suggestion"` and a
  `where` that covers them. Tier 1's accept band is likewise a suggestion; `acceptTier1: true` is
  your decision to take it after you read it.
- **Place the rest yourself**: `decide` with `as: "<layer>.<type>"` for a group, `model_add` for a
  single element (`sourceFile`, `sourceSymbol`, `sourceProvenance: "extracted"`), `none` or `reject`
  (with a reason) for code that is not an element. `spec_type` shows a type's attributes and links, and
  `undecided.requiredAttributes` what each type a card names requires.
- **Add what no card shows**: an entry point, a file-based route, a configuration file, a framework
  convention. There is no rule for how a framework is read; you read it
  (`sourceProvenance: "manual"`).
- **Keep a decision as a rule** (`keep: true`) only when you would make it again on every run; it is
  listed on every later run so you re-check it.

Name each element (a kebab-case id fragment, a name and a one-sentence description) from what the
code and its documentation say, and keep names consistent across a file and its neighbours. Ask the
user about cards you cannot place with confidence, in one short batched list, instead of guessing.

### 5. The upper layers

Business, motivation and product elements are not in the code graph. Infer them from the elements you
accepted, the README and docs, and the `decision-record` cards (one per active architecture decision
record, for a principle, constraint or assessment), and cite the evidence each rests on in its
description. When the evidence is thin, a gap to fill from the code is better than an invented intent,
so ask the user. A layer left empty is data to fill, not a result.

### 6. Relationships

Run `codebase_extract` again: it suggests relationships (calls and the other graph edges, and `tests`
links inferred from a test file's name) with their evidence in `suggested.links`, and candidate deletes
in `candidateDeletes`. Accept the links you judge right with `acceptLinks` and the deletes with
`acceptDeletes`; reject a wrong one with `reject` and `relationship: {source, predicate, target}`. Wire
the remaining orphans with `model_add` `relationships` or `relationship_add`, and accept a link that
truly does not apply with `gap_accept` and the reason.

### 7. Verify and report

`model_validate`, then `codebase_verify` for the layers it covers (api, data-store, technology,
testing). Read what it lists as unverifiable and check each in the code. `changeset_brief` summarises
what was staged, and `review_open` gives the user a link to read it in the viewer.

End with a short report: what you decided in bulk and what you placed one by one, what you inferred
for the upper layers and from what evidence, what you could not settle, and what the tools could not
confirm. Land the changeset only when the user asks, with `changeset_commit`, with the code that
builds it; git and the PR are the gate.

## Related Commands

- `/dr-plan` - Plan a change as a changeset, and verify the build against it
- `/dr-relate` - Wire relationships between elements (run after a map to clear orphans)
- `/dr-verify` - Check the model against the code
- `/dr-sync` - Refresh the model after the code changes
- `/dr-analyzer` - Set up and inspect the code analyzer
