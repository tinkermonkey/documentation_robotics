/**
 * changeset_create, changeset_activate, changeset_deactivate — open and switch the changeset
 * that model and relationship mutations stage into. Mirrors `dr changeset create|activate|deactivate`.
 *
 * Every one of these reloads the cached model afterwards: the model decides at load time whether
 * its layers are projected through an active changeset.
 *
 * Commit, apply and delete are deliberately not exposed over MCP: landing a change is the
 * human's step (viewer or CLI). Rename, unstage and (confirmed) discard are in
 * changeset-editing.ts. See docs/CHANGE_MODELING.md.
 */

import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { countStagedChanges } from "../../core/changeset-summary.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { resolveOrigin } from "../../core/changeset-review.js";
import { emptyPlanNote, isPlanPurpose } from "../../core/empty-plan.js";
import { LANDED_PLAN_NEXT_STEP } from "../../core/changeset-write-refusal.js";
import { CLIError, ErrorCategory, getErrorMessage } from "../../utils/errors.js";
import { jsonResult, loadModel, reloadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";
import { collectSiblingPlans, matchSiblingPlans, siblingPlanFields } from "./sibling-plans.js";
import { assertChangesetsExist, changesetArg, changesetArgFields, dependsOnField, intentArg, intentFields, resolveChangeset } from "./changeset-shared.js";

// ---------------------------------------------------------------------------
// changeset_create
// ---------------------------------------------------------------------------

const createInputSchema = {
  name: z.string().min(1).describe("Short name for the change, e.g. 'add-order-export'."),
  ...intentFields(
    "The change's intent: what it is for, what it covers and what done looks like. Stored as the changeset's " +
      "description, returned as written, and shown to the human reviewing it."
  ),
  activate: z
    .boolean()
    .optional()
    .describe("Make it the active changeset so mutations stage into it (default true)."),
  dependsOn: dependsOnField,
  rootPath: rootPathSchema,
};

export type ChangesetCreateArgs = z.infer<z.ZodObject<typeof createInputSchema>>;

export async function changesetCreateHandler(args: ChangesetCreateArgs): Promise<CallToolResult> {
  return runTool(async () => {
    const model = await loadModel(args.rootPath);
    const manager = new StagingAreaManager(model.rootPath, model);

    if (await manager.load(args.name)) {
      throw new CLIError(`Changeset '${args.name}' already exists`, ErrorCategory.USER, [
        `Use "changeset_activate" with "${args.name}" to continue it`,
        "Or choose another name",
      ]);
    }

    // Plans already staged for the same work in the project's other checkouts (#1368): a warning,
    // never a refusal. Read before creating so the warning is about the world this plan joins.
    const siblings = await collectSiblingPlans(model.rootPath);
    const intent = intentArg(args);
    const siblingMatches = siblings.status === "ok" ? matchSiblingPlans({ name: args.name, description: intent, branch: siblings.branch }, siblings.plans) : [];

    // A plan, unless DrBot (in `dr visualize`) is the one creating it. Its purpose is declared by
    // StagingAreaManager.create: `plan`, `chat` for DrBot, or the extraction's when it is the
    // changeset codebase_extract's waiting cards name.
    const created = await manager.create(args.name, intent, resolveOrigin("plan"));
    const changeset = args.dependsOn?.length
      ? await manager.declareDependsOn(created.id, args.dependsOn).catch(async (error) => {
          // A refused declaration leaves no half-made changeset behind.
          await manager.discard(created.id);
          throw new CLIError(getErrorMessage(error), ErrorCategory.USER, ['Use "changeset_list" to find a staged changeset to depend on']);
        })
      : created;
    const activate = args.activate ?? true;
    const previouslyActive = activate ? await manager.getActiveId() : null;
    if (activate) {
      await manager.setActive(changeset.id);
      await reloadModel(args.rootPath);
    }

    return jsonResult({
      id: changeset.id,
      name: changeset.name,
      ...(changeset.description ? { description: changeset.description } : {}),
      status: changeset.status,
      ...(changeset.purpose ? { purpose: changeset.purpose } : {}),
      ...(changeset.dependsOn?.length ? { dependsOn: changeset.dependsOn } : {}),
      active: activate,
      ...(previouslyActive && previouslyActive !== changeset.id ? { deactivated: previouslyActive } : {}),
      // A plan with no model effect stays empty: the check for it is the extract at PR time (#2516). Not said of a changeset DrBot or an extraction made.
      ...(changeset.status === "staged" && isPlanPurpose(changeset.purpose) ? { emptyPlan: emptyPlanNote(model.rootPath, { staged: false, rootPath: args.rootPath }) } : {}),
      ...siblingPlanFields(siblings, siblingMatches),
    });
  });
}

export const changesetCreateTool: McpToolDefinition<typeof createInputSchema> = {
  name: "changeset_create",
  description:
    "Start planning a change: create a changeset carrying the change's intent and (by default) activate it, " +
    "so model_add / model_update / model_delete / relationship_add / relationship_delete stage into it instead " +
    "of writing the model. Call it for any change being planned or discussed that no changeset describes, without asking: " +
    "take the name and intent from what was asked (a human can rename it) and keep it accurate with changeset_update as the change moves. " +
    "The intent is markdown, stored as the changeset's description (description is accepted for it too). Land it with the code that builds it: changeset_commit " +
    "(git and the PR are the gate), or the human applies it in the viewer. The result counts the plans staged in the project's other checkouts (worktrees) and lists only those that look like the same work, " +
    "saying what matched (siblingPlans: total, landed, records, matching; siblingWarning; a plan that already landed is counted, not warned about; project_status with list: \"siblingPlans\" lists every plan); when the farm can't list them it says so. dependsOn names staged " +
    "changesets this one builds on: their staged elements resolve as targets for its writes and reads, and it lands only after they have. " +
    "A change with no model effect leaves the plan empty: the answer's emptyPlan says its check is codebase_extract with since=<the PR's base> (0 cards means the change adds nothing to the model that extraction can read; the files scope.notRead names are yours to read in the diff). " +
    "Arguments: name (required), intent (or description), activate (default true), dependsOn and rootPath. It takes no purpose: " +
    "a plan's purpose is set when it is made, except that a changeset codebase_extract is waiting to make (the run staged nothing) takes the run's purpose.",
  inputSchema: createInputSchema,
  writes: () => true,
  handler: changesetCreateHandler,
};

// ---------------------------------------------------------------------------
// changeset_activate
// ---------------------------------------------------------------------------

const activateInputSchema = {
  ...changesetArgFields("Changeset ID or name to activate. Required."),
  rootPath: rootPathSchema,
};

export type ChangesetActivateArgs = z.infer<z.ZodObject<typeof activateInputSchema>>;

export async function changesetActivateHandler(args: ChangesetActivateArgs): Promise<CallToolResult> {
  return runTool(async () => {
    const named = changesetArg(args, { required: true });
    await assertChangesetsExist(args.rootPath, [named]);
    const model = await loadModel(args.rootPath);
    const manager = new StagingAreaManager(model.rootPath, model);
    const changeset = await resolveChangeset(manager, named);

    if (changeset.status !== "staged") {
      throw new CLIError(
        `Changeset '${changeset.name}' is ${changeset.status === "committed" ? "landed (committed)" : changeset.status} and cannot accept changes`,
        ErrorCategory.USER,
        [changeset.status === "committed" ? LANDED_PLAN_NEXT_STEP : 'Use "changeset_create" to start a new one']
      );
    }

    const previouslyActive = await manager.getActiveId();
    await manager.setActive(changeset.id);
    await reloadModel(args.rootPath);

    return jsonResult({
      id: changeset.id,
      name: changeset.name,
      active: true,
      changes: countStagedChanges(changeset.changes).total,
      ...(previouslyActive && previouslyActive !== changeset.id ? { deactivated: previouslyActive } : {}),
    });
  });
}

export const changesetActivateTool: McpToolDefinition<typeof activateInputSchema> = {
  name: "changeset_activate",
  description:
    "Make an existing staged changeset the active one, so mutations stage into it. An upgrade record (the " +
    "relationships a spec migration dropped) is refused: it never lands, so nothing may be staged into it.",
  inputSchema: activateInputSchema,
  writes: () => true,
  handler: changesetActivateHandler,
};

// ---------------------------------------------------------------------------
// changeset_deactivate
// ---------------------------------------------------------------------------

const deactivateInputSchema = {
  rootPath: rootPathSchema,
};

export type ChangesetDeactivateArgs = z.infer<z.ZodObject<typeof deactivateInputSchema>>;

export async function changesetDeactivateHandler(args: ChangesetDeactivateArgs): Promise<CallToolResult> {
  return runTool(async () => {
    const model = await loadModel(args.rootPath);
    const manager = new StagingAreaManager(model.rootPath, model);
    const activeId = await manager.getActiveId();
    // A marker left by a changeset that is no longer staged is not the active changeset (#1218),
    // but this is the moment to remove it.
    const stale = activeId ? null : await manager.staleActiveMarker();
    // A landing of the active changeset leaves a note that refuses writes (#1437): deactivating is
    // how the agent says writes go to the base model now.
    const landed = activeId ? null : await manager.landedNote();
    if (activeId || stale || landed) {
      await manager.clearActive();
      await reloadModel(args.rootPath);
    }
    return jsonResult({
      deactivated: activeId ?? null,
      ...(stale ? { clearedLeftoverMarker: { changeset: stale.name ?? stale.id, status: stale.status } } : {}),
      ...(landed
        ? { clearedLanded: { changeset: landed.name, landedAt: landed.landedAt, writes: "go to the base model now" } }
        : {}),
    });
  });
}

export const changesetDeactivateTool: McpToolDefinition<typeof deactivateInputSchema> = {
  name: "changeset_deactivate",
  description:
    "Deactivate the active changeset. Its changes stay staged; afterwards mutations write the base model directly. " +
    "After the active changeset was landed, writes are refused until a changeset is activated or created, or this " +
    "is called: then they write the base model.",
  inputSchema: deactivateInputSchema,
  writes: () => true,
  handler: changesetDeactivateHandler,
};
