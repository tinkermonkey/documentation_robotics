/**
 * Instructions the dr MCP server sends in its initialize result. Clients such as Claude Code
 * load them into the session at start (alongside only the tool names), so this is the agent's
 * map of how the tools fit together. Claude Code caps it at 4096 characters; a test holds it
 * under that and checks that every tool named here exists.
 */
export const SERVER_INSTRUCTIONS = `Documentation Robotics (DR) keeps the project's architecture model in documentation-robotics/. Never tell the user to run dr for what a tool does.

Start with project_status (task: plan, review or reconcile): it ends with nextStep, the tool to call next (and nextStep.also). Call it after each step.

Confirm with the user before you create: the model's name (project_init); whether to bootstrap the model from the code now or grow it with each change. A changeset is a communication tool, not a gate: create one (changeset_create) without asking for any change planned or discussed, and keep it accurate.

Behind on spec: project_upgrade previews; apply: true only when the user approves. Read: model_search, model_show, model_trace, model_list; spec_type for a type.

Plan a change (the /dr-plan workflow):
1. changeset_create opens and activates a changeset. While one is active, writes stage into it and reads show the model as the plan leaves it. Wire several at once: model_add with elements: [...] (and relationships), relationship_add with relationships: [...].
2. Check types with spec_type; link every new element to what it serves, realizes or depends on.
3. Pressure-test with changeset_brief (list unwired links with sections: ["unwired"], unwiredLayers: [...]) and changeset_impact. changeset_overlaps compares plans. Revise with changeset_update and changeset_unstage (changes: [...] for several). changeset_deactivate sets a plan aside; changeset_activate resumes. A link that doesn't apply: gap_accept with the reason.
4. Review: give the user review_open's url; read their comments with annotation_list, answer with annotation_reply.
5. Build from changeset_brief with sections: ["changes"] (large plan: layers: ["<layer>"], one at a time). Don't extract or verify during the build.
6. Verify as its own step, once the build's code is committed to git. It means the as-built record accounts for every change in the diff, checked by reading the code. codebase_extract with since gives the head start (interpret as below). The as-built is never written by hand or copied from the plan. changeset_verify compares the plan with it; changeset_adopt_source_references copies its sourceReferences. Its unverifiable items and notes need no plan edit; check them in the code. Report what you checked, corrected and couldn't settle. The as-built changeset is left active: changeset_activate the plan (previousActive) before editing it. The plan lands; the as-built changeset is a record, never landed: landing the plan marks a kept one recorded.

Code: codebase_index indexes in the background. Call it with wait: 30, then with status: true and wait: 30 until job.state is done (or failed: report error, logPath). ignoreFile.missing: lines for the user to add. codebase_verify checks api, data-store, technology and testing (not_checked: neither in step nor drifted). codebase_query asks the code graph (view or cypher), the only way in. codebase_tests groups the test case sketches the model holds under coverage targets and suggests the tests links their cases make (clusters, links; acceptClusters and acceptLinks are your decision).

Model the code: codebase_extract is a head start, and you interpret. Every codebase_extract, codebase_verify and changeset_verify answer carries interpret: read it first. Rules only suggest: cards carry evidence and any suggestion; nothing is staged until you decide (with intent it makes a changeset even if it stages nothing). Read the code behind the cards, then accept the suggestions you agree with in bulk (decide, as: "suggestion"; keep: true records a rule). model_add the rest and what no card shows (sourceFile, sourceSymbol, sourceProvenance: "extracted"). Run it again for suggested links (acceptLinks) and deletes (acceptDeletes). Ask the user about cards you can't place, in one short list. Bootstrap: omit since.

Land a change with changeset_commit, with the code that builds it, once verified; git and the PR are the gate. changeset_commit_preview is the dry run; changesets: [...] lands several in order. The result lists overlaps and filesToCommit. A changeset-only (DrBot) session can't land: the user presses Apply in the viewer (review_open), never the dr CLI. changeset_discard deletes staged work: only when the user asks.`;
