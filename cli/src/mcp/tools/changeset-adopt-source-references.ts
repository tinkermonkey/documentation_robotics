/**
 * changeset_adopt_source_references — copy the source references changeset_verify lists in
 * `sourceReferences.missing` onto the plan, staged into it in one write. A separate tool from
 * changeset_verify so that verify changes no element (DrBot allows it in read-safe mode, where it
 * writes nothing); this one writes the plan, like the other changeset staging tools. `references` adds
 * the locations the agent confirmed in the code beside what an element already references, mostly for
 * elements extraction can't see (no as-built match exists to copy from).
 * See `cli/src/core/source-reference-adoption.ts` and docs/CHANGE_MODELING.md.
 */

import { z } from "zod";
import { limitArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  adoptVerifiedSourceReferences,
  latestStaged,
  settleStaleLocations,
  staleText,
  type ConfirmedReference,
  type VerifiedAdoptionInputs,
  type VerifiedAdoptionReport,
} from "../../core/source-reference-adoption.js";
import { detailField, jsonResult, reloadModel, runTool, type McpToolDefinition } from "./shared.js";
import { milestoneFilter, runVerify, verifyComparisonInputs } from "./changeset-verify.js";
import { narrowVerifyReport } from "../../core/changeset-verify.js";
import { assertChangesetsExist, changesetArg, milestoneField, resolveChangeset } from "./changeset-shared.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import type { Changeset } from "../../core/changeset.js";
import { ChangesetGraph } from "../../core/changeset-graph.js";
import type { Model } from "../../core/model.js";
import { NON_CODE_LAYERS } from "../../core/changeset-brief-compact.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { strictItem } from "../strict-schema.js";

const inputSchema = {
  ...verifyComparisonInputs,
  // Optional here: references the caller confirmed in the code need no comparison with an as-built side (#1742).
  against: verifyComparisonInputs.against
    .optional()
    .describe(
      'What was built: the as-built changeset\'s name or id, or {"changeset": "..."} or {"base": true} (with "extracted": true after an extraction landed), as for changeset_verify. ' +
        "Optional: with only the plan (and references, or nothing) there is no comparison, and a plan whose elements already carry source references says so."
    ),
  ids: z
    .array(z.string())
    .optional()
    .describe(
      "Planned element ids (as sourceReferences.missing lists them) whose probable match you confirmed in the code. " +
        "Only exact matches are copied otherwise."
    ),
  references: z
    .array(
      strictItem("A references[] item", {
        id: z.string().describe("The planned element's id."),
        sourceFile: z.string().optional().describe("The file that holds its code, relative to the codebase root. Give this, or locations."),
        sourceSymbol: z.string().optional().describe("The symbol in that file, or the string the code registers it by."),
        locations: z
          .array(
            strictItem("A locations[] item", {
              file: z.string().describe("A file that holds part of its code, relative to the codebase root."),
              symbol: z.string().optional().describe("The symbol in that file."),
            })
          )
          .optional()
          .describe("Several places for one element (a main-process file and a renderer file, say): each is appended to the element's locations."),
      })
    )
    .optional()
    .describe(
      "Source references you confirmed in the code, added beside what the element already references (an as-built copy " +
        "included). Mostly for planned elements with no as-built match to copy from: the ones " +
        "extraction can't see (a feature, a requirement, a tool the code registers by a name string), which changeset_verify " +
        "lists under sourceReferences.unreferenced with candidate files. Each is staged onto the plan as a file path relative to " +
        "the codebase root, with provenance manual; a folder or a path outside the root is skipped with the reason. An element may " +
        "appear in several items, or carry a locations list: every location is appended."
    ),
  limit: limitArgument(
      "How many adopted, confirmed and skipped items come back in full (default 50; any size is accepted). counts is always " +
        "over all of them; past the limit each copied reference is still named by its element id and each skipped one is " +
        "listed under its reason."
    ),
  milestone: milestoneField,
  detail: detailField().describe(
    "compact (the default): each list in full up to limit. full: every item in full, with the references still missing (large for a big plan)."
  ),
};

/**
 * Items returned in full per list by default. The call writes, so there is no offset: it can't be
 * paged by calling it again. Past the limit every item is still accounted for: a copied reference
 * by its element id, a skipped one under its reason.
 */
export const ADOPT_LIST_LIMIT = 50;

export type ChangesetAdoptSourceReferencesArgs = z.infer<z.ZodObject<typeof inputSchema>>;

export async function changesetAdoptSourceReferencesHandler(
  args: ChangesetAdoptSourceReferencesArgs
): Promise<CallToolResult> {
  return runTool(async () => {
    if (!args.against) return adoptConfirmedOnly(args);
    const { model, manager, planned, plannedName, asBuilt, report: whole } = await runVerify({ ...args, against: args.against });
    // With milestone: only the references of the elements in its scope (the rest stay as they are).
    const milestone = await milestoneFilter(model, planned, args.milestone);
    const report = milestone ? narrowVerifyReport(whole, { milestone }) : whole;
    const result = await adoptVerifiedSourceReferences(model, manager, {
      planned,
      asBuilt,
      report,
      confirmed: args.ids,
      references: flattenReferences(args.references),
      ...(milestone ? { only: milestone.elements } : {}),
      sameChangesetHint: plannedName
        ? 'Pass the plan as "changeset" and the as-built changeset as "against.changeset"'
        : 'Pass the plan as "changeset": the active changeset is the as-built one codebase_extract left active',
    });
    if (result.written.copied + result.written.fromReferences > 0 || result.replaced) await reloadModel(args.rootPath);
    return jsonResult(adoptionResult(result, { limit: args.limit, verbose: args.detail === "full", references: flattenReferences(args.references)?.length ?? 0 }));
  });
}

/**
 * A call with references and no `against`: the references are set on the plan with nothing to compare
 * (no as-built side to copy from, so nothing is "missing" or "unreferenced" to report).
 */
async function adoptConfirmedOnly(args: ChangesetAdoptSourceReferencesArgs): Promise<CallToolResult> {
  const references = flattenReferences(args.references);
  if (args.ids?.length) {
    throw new CLIError("ids confirm matches found by comparing the plan with what was built, and this call has no against", ErrorCategory.USER, [
      'Pass "against": {"changeset": "<as-built changeset>"} or {"base": true} to compare, then ids names the probable matches you confirmed in the code',
      "Or pass references ({id, sourceFile, sourceSymbol}) to set the references you confirmed in the code, with no against",
    ]);
  }
  await assertChangesetsExist(args.rootPath, [changesetArg(args, { alias: "planned" })]);
  const model = await reloadModel(args.rootPath);
  const manager = new StagingAreaManager(model.rootPath, model);
  const planned = await resolveChangeset(manager, changesetArg(args, { alias: "planned" }), "changeset");
  // The plan alone: nothing to copy from and nothing confirmed to set, so say where its references stand (#2255).
  const milestone = await milestoneFilter(model, planned, args.milestone);
  const only = milestone ? new Set(milestone.elements) : undefined;
  if (!references?.length) return jsonResult(await planReferencesStanding(model, manager, planned, only));
  const result = await adoptVerifiedSourceReferences(model, manager, {
    planned,
    report: { sourceReferences: { missing: [], unreferenced: [] } } as unknown as VerifiedAdoptionInputs["report"],
    references,
    ...(milestone ? { only: milestone.elements } : {}),
    sameChangesetHint: 'Pass the plan as "changeset"',
  });
  if (result.written.fromReferences > 0 || result.replaced) await reloadModel(args.rootPath);
  return jsonResult(adoptionResult(result, { limit: args.limit, verbose: args.detail === "full", references: references.length }));
}

/**
 * Where a plan's own source references stand, for a call that names the plan and nothing to compare it
 * with or set: the code-level elements it adds or updates that carry a reference, those that have none,
 * and the locations the current code does not hold. A plan whose updates already set sourceFile and
 * sourceSymbol has nothing to copy, and says so instead of asking for `against`; the elements with none
 * are listed for the agent to check.
 */
export async function planReferencesStanding(
  model: Model,
  manager: StagingAreaManager,
  planned: Changeset,
  only?: ReadonlySet<string>
): Promise<Record<string, unknown>> {
  const graph = await ChangesetGraph.build(model, planned);
  const referenced: string[] = [];
  const without: string[] = [];
  for (const [id, { layerName }] of latestStaged(graph, planned)) {
    if (NON_CODE_LAYERS.has(layerName) || (only && !only.has(id))) continue;
    const named = (graph.getElement(id)?.sourceReference?.locations ?? []).some((l) => typeof l?.file === "string" && l.file.length > 0);
    (named ? referenced : without).push(id);
  }
  const { stale } = await settleStaleLocations(model, manager, planned, only ? { only } : {});
  const total = referenced.length + without.length;
  const list = (ids: string[]) => ({ count: ids.length, ids: ids.slice(0, ADOPT_LIST_LIMIT), ...(ids.length > ADOPT_LIST_LIMIT ? { notListed: ids.length - ADOPT_LIST_LIMIT } : {}) });
  const lead =
    total === 0
      ? `The plan "${planned.name}" adds or updates no code-level element, so it has no source reference to set or copy.`
      : without.length === 0
        ? `The plan "${planned.name}" already sets the source references: all ${total} code-level element(s) it adds or updates carry a sourceFile (referenced). Nothing to copy, and nothing is written.`
        : `The plan "${planned.name}" already sets the source reference of ${referenced.length} of its ${total} code-level element(s) (referenced); nothing is written for them.`;
  const rest =
    without.length > 0
      ? ` ${without.length} have none (unreferenced): for each one the build has code for, confirm the file in the code and pass it in references ({id, sourceFile, sourceSymbol}), or pass against to copy from an as-built changeset.`
      : total > 0
        ? ' Pass against ({"changeset": "<as-built changeset>"}) only to check the plan\'s references against what extraction read.'
        : "";
  return {
    plannedChangeset: { id: planned.id, name: planned.name },
    total: 0,
    counts: {
      adopted: 0,
      confirmed: 0,
      written: 0,
      alreadyPresent: referenced.length,
      skipped: 0,
      unknownIds: 0,
      ...(without.length > 0 ? { unreferenced: without.length } : {}),
      ...(stale.length > 0 ? { stale: stale.length } : {}),
    },
    referenced: list(referenced),
    ...(without.length > 0 ? { unreferenced: list(without) } : {}),
    ...(stale.length > 0 ? { stale: stale.slice(0, ADOPT_LIST_LIMIT), ...(stale.length > ADOPT_LIST_LIMIT ? { staleNotListed: stale.length - ADOPT_LIST_LIMIT } : {}) } : {}),
    next: `${lead}${rest}${stale.length > 0 ? ` ${staleText(stale.length)}` : ""}`,
  };
}

/** The call's references as one location per entry: an item's sourceFile and each of its locations. */
export function flattenReferences(
  items: ChangesetAdoptSourceReferencesArgs["references"]
): ConfirmedReference[] | undefined {
  if (!items) return undefined;
  return items.flatMap((item) => {
    const entries: ConfirmedReference[] = [];
    if (item.sourceFile) entries.push({ id: item.id, sourceFile: item.sourceFile, ...(item.sourceSymbol ? { sourceSymbol: item.sourceSymbol } : {}) });
    for (const l of item.locations ?? []) entries.push({ id: item.id, sourceFile: l.file, ...(l.symbol ? { sourceSymbol: l.symbol } : {}) });
    if (entries.length === 0) throw new Error(`references item for ${item.id} names no file: give sourceFile or locations`);
    return entries;
  });
}

/** A skipped item's reason with what is particular to it (ids, files, quoted text) taken out, so items with one cause share a group. */
function reasonPattern(reason: string): string {
  return reason
    .replace(/"[^"]*"/g, '"…"')
    .replace(/\([^)]*\)/g, "(…)")
    .replace(/\b[a-z][a-z-]*\.[a-z]+\.[\w.-]*[\w]/g, "<element>")
    .replace(/[\w.@-]+(?:\/[\w.@-]+)+/g, "<file>");
}

/**
 * The tool's result, as the batch writes shape theirs: `total` and `counts` over everything; each
 * list in full up to `limit`; past it, a copied or confirmed reference is still named by its
 * element id, and every skipped one is listed under its reason. No item is dropped, and no count
 * is taken over the part returned. `detail: "full"` returns the adoption report unshortened.
 */
export function adoptionResult(
  report: VerifiedAdoptionReport,
  options: { limit?: number; verbose?: boolean; references?: number } = {}
): Record<string, unknown> {
  const skipped = report.skipped ?? [];
  const confirmed = report.confirmed ?? [];
  const unknownIds = report.unknownIds ?? [];
  const replaced = report.replaced ?? [];
  const stale = report.stale ?? [];
  const totals = {
    // What verify listed to copy, and the references the caller sent.
    total: report.adopted.length + (report.missing?.length ?? 0) + (options.references ?? 0),
    // written is what is now on the plan: references copied from the as-built side (adopted) plus
    // locations set from references; alreadyPresent is what needed no write (#1324).
    counts: {
      adopted: report.adopted.length,
      confirmed: confirmed.length,
      written: report.written.copied + report.written.fromReferences,
      alreadyPresent: report.alreadyPresent?.length ?? 0,
      skipped: skipped.length,
      unknownIds: unknownIds.length,
      // Planned elements with no source reference anywhere: not "nothing to copy" (#1307).
      ...(report.unreferenced ? { unreferenced: report.unreferenced.count } : {}),
      // Locations the current code does not hold: replaced ones are removed, stale ones are the agent's to check (#2440).
      ...(replaced.length > 0 ? { replaced: replaced.length } : {}),
      ...(stale.length > 0 ? { stale: stale.length } : {}),
    },
  };
  if (options.verbose) {
    const { plannedChangeset, ...rest } = report;
    return { plannedChangeset, ...totals, ...rest };
  }

  const limit = Math.max(options.limit ?? ADOPT_LIST_LIMIT, 1);
  const where = (locations: Array<{ file: string; symbol?: string }>) => locations.map((l) => (l.symbol ? `${l.file}#${l.symbol}` : l.file));
  const more = (what: string) => `${what}: pass limit: <count> for them in full, or detail: "full" for everything.`;
  const adopted = report.adopted.slice(0, limit).map((g) => ({
    planned: g.planned,
    ...(g.built !== g.planned ? { built: g.built } : {}),
    op: g.op,
    match: g.match,
    locations: where(g.missing),
  }));
  const groups = new Map<string, { reason: string; count: number; ids: string[] }>();
  for (const item of skipped.slice(limit)) {
    const reason = reasonPattern(item.reason);
    const group = groups.get(reason) ?? { reason, count: 0, ids: [] };
    group.count++;
    group.ids.push(item.planned);
    groups.set(reason, group);
  }
  return {
    plannedChangeset: report.plannedChangeset,
    ...totals,
    adopted,
    ...(report.adopted.length > limit
      ? {
          adoptedNotListed: {
            count: report.adopted.length - limit,
            ids: report.adopted.slice(limit).map((g) => g.planned),
            more: more("Copied too, named by element id"),
          },
        }
      : {}),
    ...(confirmed.length > 0 ? { confirmed: confirmed.slice(0, limit) } : {}),
    ...(confirmed.length > limit
      ? { confirmedNotListed: { count: confirmed.length - limit, ids: confirmed.slice(limit).map((c) => c.planned), more: more("Set too, named by element id") } }
      : {}),
    ...((report.alreadyPresent?.length ?? 0) > 0 ? { alreadyPresent: report.alreadyPresent!.slice(0, limit) } : {}),
    ...(skipped.length > 0 ? { skipped: skipped.slice(0, limit) } : {}),
    ...(skipped.length > limit
      ? {
          skippedNotListed: {
            count: skipped.length - limit,
            groups: [...groups.values()].sort((a, b) => b.count - a.count),
            more: more("Skipped too, each under its reason"),
          },
        }
      : {}),
    ...(report.unreferenced ? { unreferenced: report.unreferenced } : {}),
    ...(replaced.length > 0 ? { replaced: replaced.slice(0, limit) } : {}),
    ...(replaced.length > limit
      ? { replacedNotListed: { count: replaced.length - limit, ids: replaced.slice(limit).map((r) => r.planned), more: more("Replaced too, named by element id") } }
      : {}),
    ...(stale.length > 0 ? { stale: stale.slice(0, limit) } : {}),
    ...(stale.length > limit
      ? { staleNotListed: { count: stale.length - limit, ids: [...new Set(stale.slice(limit).map((r) => r.planned))], more: more("Stale too, by element id") } }
      : {}),
    ...(unknownIds.length > 0 ? { unknownIds, ...(report.unknownIdReasons ? { unknownIdReasons: report.unknownIdReasons } : {}) } : {}),
    next: report.next,
  };
}

export const changesetAdoptSourceReferencesTool: McpToolDefinition<typeof inputSchema> = {
  name: "changeset_adopt_source_references",
  description:
    "Copy onto a planned changeset the source references changeset_verify lists in sourceReferences.missing: " +
    "as-built matches that name a source file and symbol the plan's element lacks. Takes the same changeset (the plan) and " +
    "against as changeset_verify (against is optional: with references and no ids, what you confirmed in the code is set with no comparison; with only the plan, it says which of the plan's elements already carry a source reference and which have none), compares them again, and writes the copies into the plan's staged " +
    "adds and updates in one write. Do it before the plan lands, so the landed model ties " +
    "those elements to the code. It takes the matches changeset_verify lists in sourceReferences.missing: every exact one, and a probable one, or one against an element extraction didn't stage (builtByAgent: a type no extraction rule makes, staged with decide), only when its planned id is in ids (once you have confirmed it in the code); an id verify matched exactly but that has nothing to copy (the plan already names every location) comes back in alreadyPresent with the reason; a probable match with nothing to copy and an id verify did not compare come back in unknownIds with unknownIdReasons saying why and what to do. " +
    "An agent-staged one is copied with provenance manual. " +
    "skipped says why each one wasn't copied, and lists for you to check a reference whose location no longer resolves in the current code (a moved or renamed symbol in an as-built read before the move), or whose file changed since the as-built was read while the plan's own reference resolves: nothing is copied over a reference that resolves unless its planned id is in ids. For a planned element extraction can't see (it has no as-built match: a " +
    "feature, a requirement, a tool the code registers by a name string), pass the reference you confirmed in the code in " +
    "references ({id, sourceFile, sourceSymbol}); changeset_verify lists candidates under sourceReferences.unreferenced. " +
    "Copies and references are added beside the locations an element already has. Every location of the plan's elements is then read in the current code " +
    "(a test sketch's title among its file's tests): one whose file is gone is removed when another of the element's resolves (replaced); the rest the code " +
    "does not hold, and what this checkout can't see (a path outside the codebase root, a file of a named repository that isn't here: never removed), " +
    "are listed under stale with why, each with a model_update call that removes it, for you to check. " +
    "The result gives total and counts over everything, then each list in full up to limit (default 50): past it a copied " +
    "reference is still named by its element id and every skipped one is listed under its reason; detail: \"full\" returns " +
    "every item in full. With milestone, only the elements scheduled for it and what the plan has that realizes, serves or composes " +
    "them are copied to, read and listed; the rest stay as they are (references go to the elements they name).",
  inputSchema,
  writes: () => true,
  handler: changesetAdoptSourceReferencesHandler,
};
