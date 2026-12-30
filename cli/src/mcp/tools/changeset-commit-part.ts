/**
 * Landing part of a plan: changeset_commit and changeset_commit_preview with `ids`, `milestone` or
 * `withSourceReference` (#1388). core/partial-landing.ts chooses the part and finds the links that
 * cross its boundary; this is the tool half.
 *
 * What a landing does, in order:
 * 1. refuses, naming the crossing links, unless `crossing` says what to do with them ("include"
 *    brings the far ends of the links along, one level; "leave" keeps those links staged in the plan),
 *    and refuses a part that takes one half of a move, unless "include" brings the other (#2775);
 * 2. writes the chosen changes into a new staged changeset (`<plan>-landed-<hash of its changes>`),
 *    under the plan's base, and refuses (discarding it) when the part needs elements that are
 *    neither in the base nor in the part: checked by element, not by the status of the plans the
 *    plan depends on, so a part lands when its dependency landed only in parts (#2167);
 * 3. lands that changeset through the ordinary commit (validation, drift, overlaps, rollback): it
 *    is the record of what landed, committed in the manifest's history like any landing;
 * 4. takes those changes out of the plan, which stays staged as the rest, with the part recorded in
 *    a file of its own (`landed/<part id>.yaml`). The plan's metadata.yaml and base are not
 *    rewritten (no re-baseline), so two branches that each land a part of the plan merge cleanly
 *    (#2167); the rest reads the landing as content-free drift unless it overlaps what stays.
 * If step 3 fails nothing changed: the new changeset is discarded and the plan is as it was. If
 * step 4 fails after 3, the plan still holds changes that landed: nothing is lost, and landing the
 * same part again lands them as already in the base and takes them out.
 */

import { z } from "zod";
import type { Changeset } from "../../core/changeset.js";
import type { OnConflict } from "../../core/landing-merge.js";
import { changesOfPart, planPartialLanding, type CrossingLink, type PartLink, type PartPlan, type PartSelection } from "../../core/partial-landing.js";
import { CLIError, getErrorMessage } from "../../utils/errors.js";
import { jsonResult } from "./shared.js";
import { strictItem } from "../strict-schema.js";
import { countStagedChanges } from "../../core/changeset-summary.js";
import { milestoneArgs, milestoneField } from "./changeset-shared.js";
import { landOne, prepareLanding, refusal, summarizeLanding, type LandedChangeset } from "./changeset-commit.js";
import { previewFilesToCommit } from "./changeset-landed.js";
import path from "node:path";
import { assertRunningCodeInstalled, withRunningCodeGuardSuspended, withWritingTool } from "../../utils/running-code.js";

/** The arguments that choose a part of a plan, shared by changeset_commit and its preview. */
export const partFields = {
  ids: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Land only these elements of the changeset (their staged adds, updates and deletes) and the links between them and " +
        "elements the model will have; the rest stays staged as the plan. Combines with milestone and withSourceReference."
    ),
  milestone: milestoneField,
  withSourceReference: z
    .boolean()
    .optional()
    .describe(
      "Land only the elements the plan ties to code (adds and updates with a source reference): what is built; the rest stays staged."
    ),
  crossing: z
    .enum(["refuse", "include", "leave"])
    .optional()
    .describe(
      "With a part chosen: what to do with staged links between a chosen element and an element the part does not take. " +
        '"refuse" (default): land nothing and list them (changeset_commit_preview lists them too). "include": the far end of ' +
        'each link lands with the part (one level; links from those to others stay staged), as does the other half of a move. ' +
        '"leave": land the part and keep the crossing links staged in the plan. A part never takes one half of a move.'
    ),
  leaveStaged: z
    .array(
      strictItem("A leaveStaged[] item", {
        source: z.string().min(1),
        predicate: z.string().min(1).optional().describe("Omit for every link between the two."),
        target: z.string().min(1),
        op: z.enum(["add", "delete"]).optional().describe("Omit for the staged add and removal both."),
      })
    )
    .optional()
    .describe(
      "With a part chosen: staged links the part must not take, though both ends will be in the model, because what they " +
        "describe isn't built yet. They stay staged in the plan. The preview's linksToBase lists the links the part takes " +
        "to elements it doesn't land, in this form. A name that matches no staged link is refused. To land one later, name " +
        "one of its ends in ids."
    ),
};

export interface PartArgs {
  changeset?: string;
  changesets?: string[];
  ids?: string[];
  milestone?: string | string[];
  withSourceReference?: boolean;
  crossing?: "refuse" | "include" | "leave";
  leaveStaged?: PartSelection["leaveStaged"];
  onConflict?: OnConflict;
  rootPath?: string;
}

/** Whether a call chooses a part of the plan instead of the whole. */
export function choosesPart(args: PartArgs): boolean {
  // A field that is given chooses a part even when it is empty: an empty part is refused, never the whole plan.
  return args.ids !== undefined || args.milestone !== undefined || args.withSourceReference === true;
}

function selectionOf(args: PartArgs): PartSelection {
  return {
    ...(args.ids?.length ? { ids: args.ids } : {}),
    ...(milestoneArgs(args.milestone).length > 0 ? { milestone: milestoneArgs(args.milestone) } : {}),
    ...(args.withSourceReference ? { withSourceReference: true } : {}),
    crossing: args.crossing ?? "refuse",
    ...(args.leaveStaged?.length ? { leaveStaged: args.leaveStaged } : {}),
  };
}

const linkText = (l: CrossingLink) => `${l.source} --${l.predicate}--> ${l.target}`;

/** The crossing links as a sentence-ready listing: every one, with the end that is not in the part. */
function crossingSection(plan: PartPlan, limit = 50) {
  return {
    count: plan.crossing.length,
    links: plan.crossing.slice(0, limit).map((l) => `${linkText(l)} (${l.op === "relationship-add" ? "adds" : "deletes"}; not in the part: ${l.outside})`),
    ...(plan.crossing.length > limit ? { notListed: plan.crossing.length - limit, outsideEnds: [...new Set(plan.crossing.map((l) => l.outside))].sort() } : {}),
  };
}

function crossingRefusal(plan: PartPlan, changesetName: string): CLIError {
  const ends = new Set(plan.crossing.map((l) => l.outside)).size;
  return refusal(
    `${plan.crossing.length} staged link(s) of "${changesetName}" cross the boundary of the part chosen (${plan.selection}): ` +
      `one end lands, the other (${ends} element${ends === 1 ? "" : "s"} the plan adds) does not. Nothing was landed.`,
    [
      ...plan.crossing.slice(0, 10).map((l) => `${linkText(l)}: ${l.outside} is not in the part`),
      ...(plan.crossing.length > 10 ? [`... and ${plan.crossing.length - 10} more: changeset_commit_preview lists them all`] : []),
      'crossing: "include" lands the far ends with the part (one level)',
      'crossing: "leave" lands the part and keeps these links staged in the plan',
      "Or add those elements to ids (or choose by another milestone) and preview again",
    ]
  );
}

/**
 * What `crossing: "include"` adds, each far end with the links that pulled it in. An included element
 * lands whole, so its own links to elements outside the part stay staged and it may not validate alone
 * (a parent that is not landing, say): the agent checks each one.
 */
function includedBecause(plan: PartPlan) {
  return plan.included.map((id) => {
    const stays = plan.crossing.filter((l) => l.inside === id);
    return {
      element: id,
      because: [
        ...plan.includedVia.filter((l) => l.outside === id).map((l) => `${linkText(l)} (${l.inside} is in the part)`),
        ...plan.includedMoves.filter((move) => move.outside === id).map((move) => `the plan moves ${move.from} to ${move.to}, and both halves land together`),
      ],
      ...(stays.length > 0 ? { linksStayStaged: stays.map((l) => `${linkText(l)} (not in the part: ${l.outside})`) } : {}),
    };
  });
}

/** A list of links, the first `limit` of them, with what is left of the count. */
function linkList(links: PartLink[], limit = 50) {
  return {
    count: links.length,
    links: links.slice(0, limit),
    ...(links.length > limit ? { notListed: links.length - limit } : {}),
  };
}

/** What the part is, counted: what lands, what stays, what crosses. */
function partSection(plan: PartPlan, changeset: Changeset) {
  return {
    selection: plan.selection,
    crossingPolicy: plan.policy,
    lands: { elements: plan.elements.length, relationships: plan.relationships, changes: plan.changes },
    elements: plan.elements,
    ...(plan.included.length > 0 ? { includedForCrossingLinks: plan.included, includedBecause: includedBecause(plan) } : {}),
    stays: { ...plan.remaining, of: countStagedChanges(changeset.changes).total },
    ...(plan.linksToBase.length > 0 ? { linksToBase: linkList(plan.linksToBase) } : {}),
    ...(plan.leftStaged.length > 0 ? { leftStaged: linkList(plan.leftStaged) } : {}),
    ...(plan.crossing.length > 0 ? { crossing: crossingSection(plan) } : {}),
    ...(plan.unknownIds.length > 0 ? { unknownIds: plan.unknownIds, unknownNote: "The plan neither changes nor links any of these ids, so they are not part of it." } : {}),
  };
}

function describePart(plan: PartPlan, changeset: Changeset): string {
  return (
    `Landed from the plan "${changeset.name}": ${plan.selection}. ${plan.elements.length} element(s) and ${plan.relationships} link(s); ` +
    `the plan keeps the other ${plan.remaining.changes} staged change(s).`
  );
}

/** changeset_commit_preview for a part: the checks and summary of landing it, nothing written for good. */
export async function previewPart(args: PartArgs & { changeset: string }) {
  const prepared = await prepareLanding({ changeset: args.changeset, rootPath: args.rootPath });
  if ("answer" in prepared) return jsonResult(prepared.answer);
  const { rootPath, model, manager, changeset } = prepared.landing;
  const plan = await planPartialLanding(model, changeset, selectionOf(args));
  const base = { id: changeset.id, name: changeset.name, partial: partSection(plan, changeset) };
  if (plan.policy === "refuse" && plan.crossing.length > 0) {
    return jsonResult({
      ...base,
      status: "crossing-links",
      summary: crossingRefusal(plan, changeset.name).message,
      next: 'Choose what to do with them: crossing: "include" or "leave" (or change the part), then preview again.',
    });
  }
  // The dry run needs the part as a changeset: made now and discarded before this returns.
  // It is discarded below, so a process on old code makes it too: a preview is never refused for one (#2181).
  const part = await withRunningCodeGuardSuspended(() =>
    manager.createPart(changeset, changesOfPart(changeset, plan), describePart(plan, changeset))
  );
  try {
    const needs = await manager.partNeedsRefusal(changeset, part);
    if (needs) {
      return jsonResult({ ...base, status: "needs-elements", summary: needs.message, next: needs.suggestions?.join("; ") });
    }
    const target = await prepareLanding({ changeset: part.id!, rootPath: args.rootPath, onConflict: args.onConflict });
    if ("answer" in target) return jsonResult({ ...base, status: "nothing-to-commit", ...target.answer });
    const { message, overlaps } = await summarizeLanding(target.landing, "changeset_commit_preview", changeset);
    return jsonResult({
      ...base,
      status: "ready-to-commit",
      drifted: target.landing.hash.isDrifted,
      summary: message.replace(`"${part.name}"`, `part of "${changeset.name}"`),
      overlaps,
      filesToCommit: [...new Set([...(await previewFilesToCommit(rootPath, part, manager)), path.join("documentation-robotics", "changesets", changeset.id!)])].sort(),
      next:
        (plan.linksToBase.length > 0
          ? "Check partial.linksToBase against the code: each lands with the part, and one that isn't built yet goes in leaveStaged (preview again). "
          : "") +
        `When the user asks to land it, call changeset_commit with the same ids, milestone or withSourceReference (and crossing and leaveStaged)${args.onConflict === "keep-base" ? ' and onConflict: "keep-base"' : ""}.`,
    });
  } finally {
    await manager.discard(part.id!).catch((error) => console.error(`[mcp] could not discard the preview part '${part.name}': ${getErrorMessage(error)}`));
  }
}

/** changeset_commit for a part: lands it, and leaves the rest of the plan staged. */
export async function landPart(args: PartArgs & { changeset: string; relayout?: "with-landing" }, forceIgnored: boolean): Promise<LandedChangeset> {
  // Refused before the part is made, so a process on old code leaves no part changeset behind (#2181).
  await withWritingTool("changeset_commit_part", () => assertRunningCodeInstalled());
  const prepared = await prepareLanding({ changeset: args.changeset, rootPath: args.rootPath });
  if ("answer" in prepared) return prepared.answer as LandedChangeset;
  const { model, manager, changeset } = prepared.landing;
  const plan = await planPartialLanding(model, changeset, selectionOf(args));
  if (plan.policy === "refuse" && plan.crossing.length > 0) throw crossingRefusal(plan, changeset.name);

  const part = await manager.createPart(changeset, changesOfPart(changeset, plan), describePart(plan, changeset));
  let landed: LandedChangeset;
  try {
    const needs = await manager.partNeedsRefusal(changeset, part);
    if (needs) throw needs;
    landed = await landOne(part.id!, args.rootPath, forceIgnored, { relayout: args.relayout, planOfPart: changeset, onConflict: args.onConflict });
  } catch (error) {
    // Nothing landed: the plan is as it was, and the part's changeset goes.
    await manager.discard(part.id!).catch((discardError) => console.error(`[mcp] could not discard the part '${part.name}': ${getErrorMessage(discardError)}`));
    throw error;
  }
  if (landed.status !== "committed") {
    await manager.discard(part.id!).catch((discardError) => console.error(`[mcp] could not discard the part '${part.name}': ${getErrorMessage(discardError)}`));
    return landed;
  }

  const warnings: string[] = [...(landed.warnings ?? [])];
  const record = {
    changeset: part.name,
    id: part.id!,
    at: new Date().toISOString(),
    selection: plan.selection,
    elements: plan.elements,
    relationships: plan.relationships,
    ...(plan.crossing.length + plan.leftStaged.length > 0 ? { leftStaged: plan.crossing.length + plan.leftStaged.length } : {}),
  };
  let trimmed = true;
  try {
    const kept = await manager.removeLanded(changeset.id!, changesOfPart(changeset, plan), record);
    if (kept.length > 0) {
      warnings.push(
        `${kept.length} staged change(s) of the plan were edited while the part landed (sequences ${kept.join(", ")}), so they stay staged: ` +
          "the base has the version that landed, and the plan holds the newer one as an update to apply with the rest."
      );
    }
  } catch (error) {
    trimmed = false;
    warnings.push(
      `The part landed as "${part.name}", but taking its changes out of the plan "${changeset.name}" failed (${getErrorMessage(error)}). ` +
        "Nothing is lost: the plan still holds them, and landing the same part again lands them as already in the base and takes them out."
    );
  }
  const left = await manager.load(changeset.id!);
  const rest = left ?? changeset;
  const staged = countStagedChanges(rest.changes).total;
  return {
    ...landed,
    ...(warnings.length > 0 ? { warnings } : {}),
    partOf: {
      plan: { id: changeset.id, name: changeset.name, status: "staged" },
      part: partSection(plan, changeset),
      remaining: trimmed
        ? { changes: staged, landedParts: rest.landed?.length ?? 0 }
        : { changes: staged, note: "the plan was not trimmed (see warnings)" },
      record: `Landed: changeset "${part.name}" (committed, in the manifest's history). Still planned: "${changeset.name}", staged, with ${staged} change(s); its folder records the part in landed/.`,
    },
    filesToCommit: [...new Set([...(landed.filesToCommit ?? []), path.join("documentation-robotics", "changesets", changeset.id!)])].sort(),
  } as LandedChangeset;
}
