/**
 * changeset_merge (#1421): carry another branch's model changes onto this branch's model as a plan.
 *
 * Reads the model at a ref and at the merge base, and this checkout's own model; computeModelMerge
 * (core/model-merge.ts) finds what the other branch changed and where that meets this branch's work.
 * Without `stage` it only reports. With it, the changes that need no guess are staged as an ordinary
 * changeset, reviewed and landed like any other; pairings and overlaps stay for the agent to decide.
 */

import { z } from "zod";
import { changesetArgument, limitArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { computeModelMerge, loadModelSide, mergeBaseOf, modelSideAtRef, STAGED_BY_MERGE } from "../../core/model-merge.js";
import { resolveOrigin } from "../../core/changeset-review.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { nextPageCall } from "../../core/paging.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { jsonResult, loadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";

const inputSchema = {
  from: z.string().min(1).describe("The branch, tag or commit whose model changes to carry onto this checkout's model."),
  // Its own meaning, not the shared base (true reads the committed model): the merge base's git ref (#2171).
  base: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The common ancestor to compare against: a git ref (branch, tag or commit) both sides contain; not the shared `base` (true or false) other tools take. Default: the merge base of HEAD and `from`."
    ),
  stage: z
    .boolean()
    .optional()
    .describe("Stage what needs no decision as a new changeset (see changeset). Default false: report only."),
  changeset: changesetArgument("The name of the changeset to stage into when stage is true. Default merge-<from>. It must not exist yet.", { minLength: 1 }),
  acceptPairings: z
    .union([z.literal(true), z.array(z.string().min(1))])
    .optional()
    .describe(
      "Pairings you accept, by the id the other branch gave the element, or true for all of them. An accepted pairing maps the other branch's element onto this branch's: its links follow and its accepted gaps are carried onto it. A pairing is a suggestion until you accept it."
    ),
  takeTheirs: z
    .array(z.string().min(1))
    .optional()
    .describe("Elements where the other branch wins, by the id the overlap has or its detail gives: its content where both changed a field or both added it; the element itself, with its links, where this branch removed it or nothing tells it from one here (it is then added as another)."),
  limit: limitArgument("How many pairings and overlaps to list (default 100 of each). A page size: counts are whole."),
  offset: z.number().int().min(0).optional().describe("Where in the lists to start; the call in `more` has it."),
  rootPath: rootPathSchema,
};

export type ChangesetMergeArgs = z.infer<z.ZodObject<typeof inputSchema>>;

const DEFAULT_PAGE = 100;

export async function changesetMergeHandler(args: ChangesetMergeArgs): Promise<CallToolResult> {
  return runTool(async () => {
    const model = await loadModel(args.rootPath);
    const root = model.rootPath;
    let base: string;
    try {
      base = args.base ?? (await mergeBaseOf(root, args.from));
    } catch (error) {
      throw new CLIError(
        `Can't find the merge base of HEAD and ${args.from}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
        ErrorCategory.USER,
        ["Give base: a commit both branches contain", "Check that the ref exists (git branch -a, git fetch)"]
      );
    }
    const [baseSide, theirs, ours] = await Promise.all([modelSideAtRef(root, base), modelSideAtRef(root, args.from), loadModelSide(root)]);
    const result = computeModelMerge(baseSide, theirs, ours, {
      acceptPairings: args.acceptPairings === true ? true : args.acceptPairings ? new Set(args.acceptPairings) : undefined,
      takeTheirs: args.takeTheirs ? new Set(args.takeTheirs) : undefined,
    });

    let staged: { id: string; name: string; changes: number } | undefined;
    if (args.stage) {
      const manager = new StagingAreaManager(root, model);
      const name = args.changeset ?? `merge-${args.from.replace(/[^A-Za-z0-9._-]+/g, "-")}`;
      if (await manager.load(name).catch(() => null)) {
        throw new CLIError(`A changeset named '${name}' exists`, ErrorCategory.USER, [
          "Pass changeset with another name, or changeset_discard it to stage the merge again with your decisions",
        ]);
      }
      if (result.changes.length === 0) {
        throw new CLIError("Nothing to stage: the other branch's model changes are already here or wait on decisions", ErrorCategory.USER, [
          "Read overlaps and pairings in the report without stage, decide, and call again",
        ]);
      }
      const created = await manager.create(
        name,
        `Carry the model changes of ${args.from} since ${base.slice(0, 12)} onto this branch: ${result.counts.elementsAdded} elements added, ${result.counts.elementsUpdated} updated, ${result.counts.elementsRemoved} removed, ${result.counts.relationshipsAdded} links added, ${result.counts.relationshipsRemoved} removed. ${STAGED_BY_MERGE}; the overlaps and pairings it listed were left for decision.`,
        resolveOrigin("cli")
      );
      await manager.stageMany(created.id, result.changes);
      staged = { id: created.id, name, changes: result.changes.length };
    }

    const limit = args.limit ?? DEFAULT_PAGE;
    const offset = args.offset ?? 0;
    const overlaps = result.overlaps.slice(offset, offset + limit);
    const pairings = result.pairings.slice(offset, offset + limit);
    const more = Math.max(result.overlaps.length, result.pairings.length) > offset + limit;
    const unaccepted = result.pairings.filter((p) => !p.accepted).length;
    return jsonResult(
      {
        from: args.from,
        base,
        counts: result.counts,
        ...(staged ? { staged } : { staged: null }),
        pairings: { total: result.pairings.length, unaccepted, listed: pairings },
        ambiguous: result.ambiguous,
        overlaps: { total: result.overlaps.length, listed: overlaps },
        acceptedGapsCarried: result.acceptedGapsCarried,
        notChecked: result.notChecked,
        page: { limit, offset },
        ...(more ? { more: `Pairings and overlaps are paged: ${nextPageCall("changeset_merge", args, offset + limit)} lists the next.` } : {}),
        interpret:
          "Nothing here is a rule. A pairing is a suggestion that two elements are the same thing: read their source and accept it (acceptPairings) only if it is. An overlap is where both branches changed the same thing: decide it (the call its detail gives, takeTheirs, or an edit of this branch's element) and run the merge again. What notChecked lists is yours to check.",
        next: staged
          ? `Review '${staged.name}' (changeset_show, changeset_brief), then land it with changeset_commit. Make the calls that an overlap's detail says to make after landing then.`
          : "Decide the pairings and overlaps, then call again with stage: true (acceptPairings, takeTheirs) to stage the rest as a changeset.",
      },
      { compact: true }
    );
  });
}

export const changesetMergeTool: McpToolDefinition<typeof inputSchema> = {
  name: "changeset_merge",
  description:
    "Carry another branch's model changes onto this checkout's model. Compares the model at `from` with the merge base " +
    "(elements and links added, removed, changed, moved) and with this branch's own model, element by element wherever each branch has it, and suggests pairings " +
    "(one type and source reference under two ids) that you accept or not. Git can't merge a model's YAML; this works on elements. " +
    "Without stage it reports what applies cleanly and what overlaps. With stage it stages what needs no decision as an ordinary changeset, carrying " +
    "accepted gaps with the elements, to review and land like any other. An overlap stays as it is here; its detail gives the call that settles it. " +
    "Kinds: changed-on-both-sides and added-on-both-sides; removed-there-changed-here " +
    "(edited, moved or linked here), moved-there-changed-here and changed-there-removed-here (edited or moved); id-taken-here (another element has its id here); unclear-which-element (no stored id, or two share one); " +
    "endpoint-missing-here (a link) and waits-on-pairing. notChecked says what it did not look at. Counts are whole; limit and offset page the lists.",
  inputSchema,
  writes: (args) => args.stage === true,
  handler: changesetMergeHandler,
};
