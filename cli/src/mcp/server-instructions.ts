/**
 * Instructions the dr MCP server sends in its initialize result. Clients such as Claude Code
 * load them into the session at start (alongside only the tool names), so this is the agent's
 * map of how the tools fit together. Claude Code caps it at 4096 characters; a test holds it
 * under that and checks that every tool named here exists.
 */
export const SERVER_INSTRUCTIONS = `Documentation Robotics (DR) keeps the project's architecture model in documentation-robotics/ (layers linked by typed relationships). The base model describes the code as built; a planned change lives in a changeset until it lands. Never tell the user to run dr for what a tool does.

Start with project_status (task: plan, review or reconcile): it ends with nextStep, the tool to call next (and nextStep.also). Call it after each step.

Confirm with the user, and wait, before you create: the model's name (project_init); whether to bootstrap the model from the code now or grow it with each change; a changeset's name and intent (changeset_create).

Behind on spec: project_upgrade previews; apply: true only when the user approves. Read: model_search, model_show, model_trace, model_list. spec_type: a type's attributes and relationships.

Plan a change (the /dr-plan workflow):
1. changeset_create opens a changeset and makes it active. While one is active, writes stage into it and reads show the model as the plan leaves it. Wire several at once: model_add with elements: [...] (and relationships), relationship_add with relationships: [...].
2. Check types with spec_type; link every new element to what it serves, realizes or depends on.
3. Pressure-test with changeset_brief (list unwired links with sections: ["unwired"], unwiredLayers: [...]) and changeset_impact. changeset_overlaps compares plans. Revise with changeset_update and changeset_unstage (changes: [...] for several). changeset_deactivate sets a plan aside; changeset_activate resumes it. A link that doesn't apply: gap_accept with the reason.
4. Review: give the user review_open's url. They comment there; read with annotation_list, answer with annotation_reply.
5. Build from changeset_brief with sections: ["changes"] (large plan: layers: ["<layer>"], one at a time). Don't extract or verify during the build.
6. Verify as its own step, once the build's code is committed to git. It means the as-built record accounts for every change in the diff, checked by reading the code. codebase_extract with since gives the head start; interpret as under Model the code. The as-built is never written by hand or copied from the plan. changeset_verify compares the plan with it; changeset_adopt_source_references copies its sourceReferences. Its unverifiable items and notes need no plan edit; check what the tools can't see in the code. Report what you checked, corrected and couldn't settle. The as-built changeset is left active: changeset_activate the plan (previousActive) before editing it. The plan lands; the as-built changeset is a record, never landed: landing the plan marks a kept one recorded.

Code: codebase_index indexes in the background. Call it with wait: 30, then with status: true and wait: 30 until job.state is done (or failed: report error, logPath). ignoreFile.missing: lines for the user to add. codebase_verify checks api, data-store, technology and testing (not_checked: neither in step nor drifted).

Model the code: codebase_extract is a head start, and you interpret. Rules only suggest: cards carry evidence and any suggestion; nothing is staged until you decide (with intent it makes a changeset even if it stages nothing). Read the code behind the cards, then accept the suggestions you agree with in bulk (decide, as: "suggestion"; keep: true records a rule). model_add the rest and what no card shows (sourceFile, sourceSymbol, sourceProvenance: "extracted"). Run it again for suggested links (acceptLinks) and deletes (acceptDeletes); on a large range add forAdded: true to read only the files of the elements you added (layers, fewer than the run had, and files narrow it too), and a run past its budget names the exact narrower call. Ask the user about cards you can't place, in one short list. Bootstrap: omit since.

Land a change with changeset_commit when the user asks; git and the PR are the gate. changeset_commit_preview is the read-only dry run; changesets: [...] lands several in order (dependsOn first). The result lists overlaps and filesToCommit. A changeset-only (DrBot) session can't land: the user presses Apply in the viewer (review_open), never the dr CLI. Never land on your own initiative. changeset_discard deletes staged work for good; use it only when the user asks.`;
