---
name: dr_changeset_reviewer
description: Review a DR changeset's staged changes for naming consistency, reference validity and layer-appropriate properties, and suggest improvements before it lands. Use when the user works with changesets or asks for a review of one.
---

<!-- Generated from integrations/shared/skills/dr_changeset_reviewer/SKILL.md by scripts/build-shared-skills.ts. Edit the source, then run npm run build:shared-skills. -->

# Changeset Reviewer Skill

Review a staged changeset through the dr MCP server before it lands, and say what to fix. A
changeset is how a change to the model is communicated, not a gate: the review helps the plan say
accurately what will be built. Git and the pull request are where it is approved.

## When to Activate

- The user asks for a review of a changeset, or "what changed", "what did I add"
- A plan is about to be built from, or landed (`changeset_commit`)
- After a run of changes in one changeset

## Tools

Use the dr MCP tools (in Claude Code `mcp__plugin_dr_dr__<tool>` from the `dr` plugin; they may be deferred, so load them with ToolSearch before deciding they are missing). Run `dr` through Bash only when the server is not connected, and then say so, with what the user installs to connect it: the `dr` plugin (`claude plugin install dr@documentation-robotics --scope user`, then a new session; see `integrations/claude_code/docs/MCP_SERVER.md`).

- `project_status` (with `task: "review"`): the active changeset and the staged ones, with drift
- `changeset_list` and `changeset_show`: which changesets there are; one changeset's status,
  purpose and changes
- `changeset_brief`: the review's main read. Compact by default: counts by layer, the layers it
  reaches, gaps, intent trace, unwired connections, drift and each changed element with its
  connections. `sections: ["changes"]` gives each element's attributes and changed fields, a page of
  about 15 KB at a time when the plan is big (each answer names the exact call for the next, and
  for the rest of an element's connections); the default answer cuts long lists the same way and
  names the call that reads each;
  `sections: ["unwired"]` with `unwiredLayers` lists the expected links that are missing
- `changeset_impact`: the existing elements the change reaches (what it can break or must update)
- `changeset_overlaps`: other staged changesets that touch the same elements
- `model_show`, `model_search`, `model_trace`: the elements a change names, as the plan leaves them
- `spec_type`: the attributes and connections the spec models for a type
- `annotation_list`: comments a reviewer left in the viewer (`review_open` gives the link)

## Workflow

1. **Find the changeset.** `project_status` with `task: "review"`, or `changeset_list`. On a pull
   request's branch the plan is staged, not active: name it with `changeset`.
2. **Read the brief.** `changeset_brief` with the changeset. Note its intent (the description),
   the layers it reaches and does not, its gaps, and `descriptionMentions` (elements the
   description names that the plan changes nothing for: context, or a change not staged).
3. **Review each change** (`changeset_brief` with `sections: ["changes"]`):
   - **Additions:** a name that follows the layer's existing names, required attributes present
     (check with `spec_type`), a description that says what it is, a source reference when there
     is code (none for a planned element with no code yet)
   - **Updates:** the changed fields make sense and the description still says what it does
   - **Deletes:** nothing still depends on the element (`changeset_impact` with `from`)
4. **Check the connections.** Every gap the brief lists is either staged or accepted with a reason
   (`gap_accept`, or `gaps: [...]` for several). `unwired` lists the links an element of that type is expected to have: each one
   is wired, or the reviewer says why not. Every element outside motivation, business and product
   traces to a goal, requirement or feature (`intent.untraced` is empty or explained).
5. **Check what it touches.** `changeset_impact` for what the change reaches; `changeset_overlaps`
   for another plan changing the same elements; the brief's drift for base changes under it.
6. **Report.** What is good, what to fix (with the call that fixes it: `model_update`,
   `relationship_add`, `gap_accept`, `changeset_unstage`), and what is a question for the author.
   Suggest; don't rewrite the plan unless asked.

## Example

**User:** "Can you review the caching plan before we build it?"

**Assistant:** `changeset_brief` on `explore-caching`:

- ✅ `application.applicationservice.cache-service`: clear description, serves
  `api.operation.get-user-profile`
- ⚠️ `technology.systemsoftware.redis`: no version attribute; `spec_type` lists one
- ❌ `api.operation.invalidate-cache`: unwired: no application service realizes it. Stage
  `relationship_add` from `cache-service`, or say why not
- Intent: `cache-service` traces to nothing. Link it to `motivation.goal.fast-profile-pages`, or
  stage the goal it serves
- Impact: reaches `application.applicationservice.user-profile` (unchanged): check its description
- Overlaps: none

## Review Checklist

For each addition:

- [ ] Its name and id follow the layer's existing names (kebab-case ids, `layer.type.name`)
- [ ] Required attributes for its type are present (`spec_type`)
- [ ] Its source reference names a file (and symbol) when the code exists
- [ ] The connections the spec models for its type are present where the change needs them; within
      reason every modeled connection is expected, though not every one will exist

For each update:

- [ ] The changed fields make sense, and its description still says what it does

For each delete:

- [ ] No element still depends on it

For the changeset as a whole:

- [ ] Its intent says what it is for, what is in scope and what done looks like
- [ ] The changes are one cohesive change
- [ ] Gaps are staged or accepted with a reason; unwired links are wired or explained
- [ ] It traces to a goal, requirement or feature
- [ ] Its drift and overlaps are understood

## Best Practices

- Review a plan before it is built, and again after the build is verified, before it lands
- Explain why something might be an issue, and name the call that fixes it
- Suggest improvements without being overly strict
- Give a `viewer_link` or the `review_open` url when pointing at an element or the plan
