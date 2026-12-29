/**
 * Instructions the dr MCP server sends in its initialize result. Clients such as Claude Code
 * load them into the session at start (alongside only the tool names), so this is the agent's
 * map of how the tools fit together.
 *
 * The cap is the client's, not DR's: Claude Code limits the MCP text it loads into a session (it
 * has a client-side setting for it, CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH, that DR can't set for
 * the user), and DR holds to what the client takes so nothing arrives cut. The cap stays; room
 * comes from moving detail out. tests/unit/mcp/server-instructions.test.ts holds the text under
 * the cap, reports the headroom, and when the text is over it names the longest sections.
 *
 * What goes here is what an agent needs before its first call, and any rule only these
 * instructions state. A detail the skills (integrations/claude_code/skills, commands), a tool's
 * answer (interpret, nextStep) or its refusals already say stays there: the test pins the
 * moved details in the skills so they are not lost.
 */
export const SERVER_INSTRUCTIONS_CAP = 4096;

export const SERVER_INSTRUCTIONS = `Documentation Robotics (DR) keeps the project's architecture model in documentation-robotics/. Never tell the user to run dr for what a tool does.

Start with project_status (task: plan, review or reconcile): it ends with nextStep, the tool to call next (and nextStep.also). With git worktrees, pass your checkout's path as rootPath on every call: writes need it.

Confirm with the user before you create: the model's name (project_init); whether to bootstrap the model from the code now or grow it with each change. A changeset is a communication tool, not a gate: create one without asking for any change planned or discussed, and keep it accurate.

Behind on spec: project_upgrade previews; apply: true once approved. Read: model_search, model_show, model_trace, model_list; spec_type. viewer_link links an element or layer.

Plan a change (plan prompt, /dr-plan):
1. changeset_create opens and activates a changeset. While one is active, writes stage into it and reads show the model as the plan leaves it; a write that names a changeset goes there instead. Batch: model_add with elements: [...] (and relationships), relationship_add with relationships: [...].
2. Check types with spec_type; link every new element to what it serves or realizes.
3. Pressure-test with changeset_brief (list unwired links with sections: ["unwired"], unwiredLayers: [...]) and changeset_impact. changeset_overlaps compares plans. changeset_merge brings in another branch's model. Revise with changeset_update and changeset_unstage (changes: [...] for several). A link that doesn't apply: gap_accept with the reason.
4. Review: give the user review_open's url; read with annotation_list, answer with annotation_reply.
5. Build from changeset_brief with sections: ["changes"] (15 KB pages; or layers: ["<layer>"], one at a time). Don't extract or verify during the build.
6. Verify as its own step, once the build's code is committed to git. It means the as-built record accounts for every change in the diff, checked by reading the code. codebase_extract with since gives the head start (interpret as below). The as-built is never written by hand or copied from the plan. changeset_verify compares the plan with it (against) and notes the result in the plan's folder (commit it): a plan with none on record lands with a warning. changeset_adopt_source_references copies its sourceReferences. Unverifiable items need no plan edit. The plan stays active: to model_add into the as-built, name it as changeset. After a commit, extract again: decisions stand. The plan lands; the as-built changeset is a record, never landed.

Code: codebase_index runs in the background: wait: 30, then status: true and wait: 30 until job.state is done. ignoreFile.missing: lines for the user to add. Check the model against the code, read-only (verify prompt, /dr-verify): codebase_verify checks api, data-store, technology and testing (partial or not_checked is not in step). codebase_query asks the code graph (view or cypher), the only way in.

Model the code (extract prompt, /dr-extract): codebase_extract is a head start, and you interpret. Every codebase_extract, codebase_verify and changeset_verify answer carries interpret: read it first. Rules only suggest: cards carry evidence and any suggestion; nothing is staged until you decide. Read the code behind the cards, then accept the suggestions you agree with in bulk (decide, as: "suggestion"). A decision on a file changed since the saved run waits (waiting names the call to make). model_add the rest and what no card shows (sourceFile, sourceSymbol, sourceProvenance: "extracted"). Ask the user about cards you can't place, in one short list.

Land a change with changeset_commit, with the code that builds it, once verified; git and the PR are the gate. changeset_commit_preview previews one; changesets: [...] lands several in order. A changeset-only (DrBot) session can't land: the user presses Apply in the viewer (review_open), never the dr CLI. changeset_discard deletes staged work: only when the user asks. A landed plan is fixed: fixes go in a new plan (changeset_create), landed last.`;
