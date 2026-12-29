/**
 * What a run says beside its suggested deletes: what the plan the run is compared with already deletes
 * and why it isn't suggested (#2317), and the model's links whose calls the range removed (#2712).
 * Listed for the agent: nothing here is staged.
 */

import { asSentence, type CandidateDelete, type ElementPlan } from "../../analyzers/extraction-plan.js";
import { linksWithoutCalls, type LinkWithoutCall } from "../../analyzers/removed-calls.js";
import type { CodeChangesResult } from "../../analyzers/code-changes.js";
import type { StagingAreaManager } from "../../core/staging-area.js";
import { relationshipKey, type ChangesetGraph } from "../../core/changeset-graph.js";
import { planFromModel } from "../../core/changeset-verify.js";
import { elementLocations } from "../../core/code-matcher.js";
import type { Model } from "../../core/model.js";

/** What the plan a `since` run is compared with changes, by element id and relationship key. */
export interface PlannedSide {
  adds: ReadonlySet<string>;
  updates: ReadonlySet<string>;
  deletes: ReadonlySet<string>;
  deletedLinks: ReadonlySet<string>;
}

export async function plannedSide(model: Model, manager: Pick<StagingAreaManager, "load">, id: string): Promise<PlannedSide | null> {
  const changeset = await manager.load(id);
  if (!changeset) return null;
  const plan = await planFromModel(model, changeset);
  const of = (op: string) => new Set(plan.elements.filter((e) => e.op === op).map((e) => e.id));
  return {
    adds: of("add"),
    updates: of("update"),
    deletes: of("delete"),
    deletedLinks: new Set(plan.relationships.filter((r) => r.op === "delete").map(relationshipKey)),
  };
}

/** Says on each suggested delete what the plan does with the element. */
export function markPlanned(deletes: CandidateDelete[], planned: PlannedSide): void {
  for (const d of deletes) {
    // An element the plan updates whose symbol is gone was probably renamed or moved (#1712).
    if (planned.updates.has(d.id)) {
      d.plannedUpdate = true;
      d.detail = `${asSentence(d.detail)} The plan updates this element, so the symbol was probably renamed or moved: find the card that is it and update the element, or name its id in acceptDeletes to delete it anyway.`;
    }
    if (planned.deletes.has(d.id)) d.detail = `${asSentence(d.detail)} The plan deletes this element.`;
  }
}

export interface SuggestionContext {
  /** The model as the run reads it: the base, and the changeset it stages into. */
  graph: ChangesetGraph;
  planned: PlannedSide | null;
  layers?: string[];
  changes: Pick<CodeChangesResult, "changed" | "deleted"> | null;
  plan: Pick<ElementPlan, "sketchesToCheck" | "unjudged">;
  /** The deletes held out because their files changed since the index was taken. */
  heldStale: ReadonlyArray<{ id: string }>;
}

/** Why a run suggests no delete of an element: what an agent that expected one does next. */
export function whyNotSuggested(id: string, run: SuggestionContext): string {
  const element = run.graph.getElement(id);
  if (element?.status === "deleted") return "already deleted in what this run reads (the changeset it stages into, or one that builds on), so there is nothing left to stage";
  if (!element) return run.planned?.adds.has(id) ? "only the plan adds it: the model has no element to delete" : "the model this run reads has no element with this id";
  if (run.layers && !run.layers.includes(element.layer)) return `its layer (${element.layer}) is not among the layers asked for (${run.layers.join(", ")})`;
  if (run.plan.sketchesToCheck.some((s) => s.id === id)) return "its test's title is still quoted in its file, so it is in sketchesToCheck to read, not suggested as a delete";
  if (run.plan.unjudged.some((u) => u.id === id)) return "not judged: the run this call was planned from did not read its files (unjudged)";
  if (run.heldStale.some((d) => d.id === id)) return "its file changed since the index was taken, so it is held, not judged (staleIndex)";
  const locations = elementLocations(element);
  if (!locations.length) return "it names no code, so the code can't show that it is gone: model_delete it if the change removed it";
  const places = locations.map((l) => (l.symbol ? `${l.file}#${l.symbol}` : l.file)).join(", ");
  if (run.changes && !locations.some((l) => run.changes!.changed.has(l.file) || run.changes!.deleted.has(l.file))) {
    return `the range changed none of its files (${places}), so it was not judged: model_delete it if the change removed what it stands for`;
  }
  return `the run found its code, or could not show that it is gone (${places}): model_delete it, or remove the location that is gone, after reading the code`;
}

/** The elements the plan deletes that the run neither suggests nor staged as a delete, each with why. */
export function plannedDeletesNotListed(suggested: ReadonlyArray<{ id: string }>, run: SuggestionContext): Array<{ id: string; why: string }> {
  const listed = new Set(suggested.map((d) => d.id));
  return [...(run.planned?.deletes ?? [])]
    .filter((id) => !listed.has(id))
    .sort()
    .map((id) => ({ id, why: whyNotSuggested(id, run) }));
}

export const PLANNED_DELETES_NOTE =
  "Elements the plan deletes that this run does not suggest deleting, each with why. The as-built record shows only what it stages, so where the code is gone, stage the delete yourself (model_delete).";

export interface LinkCheckInput {
  graph: ChangesetGraph;
  changes: CodeChangesResult;
  fileText: (file: string) => string | null | undefined;
  suggested: readonly CandidateDelete[];
  planned: PlannedSide | null;
  layers?: string[];
  root: string;
}

/** The model's links a call supported at the range's base and none does now (#2712). */
export function linksToCheck(input: LinkCheckInput): LinkWithoutCall[] {
  const { graph, layers, planned } = input;
  const element = (id: string) => {
    const found = graph.getElement(id);
    return found && found.status !== "deleted" ? found : undefined;
  };
  const inLayers = (id: string) => !layers || layers.includes(element(id)?.layer ?? "");
  const found = linksWithoutCalls({
    links: graph.relationships().filter((r) => r.status === "unchanged" && (inLayers(r.source) || inLayers(r.target))),
    locationsOf: (id) => elementLocations(element(id)),
    changes: input.changes,
    fileText: input.fileText,
    // An element gone as a whole takes its links with it; one with code still there keeps them to check.
    skip: new Set(input.suggested.filter((d) => !d.stillAt).map((d) => d.id)),
    root: input.root,
  });
  return found.map((l) => (planned?.deletedLinks.has(relationshipKey(l)) ? { ...l, plannedDelete: true as const } : l));
}

export const LINKS_WITHOUT_CALLS_NOTE =
  "Links of the model that a call supported at the start of the range (had) and none does now, read from the text of each element's own code. To check, not drift, and nothing is staged: " +
  "read the code, then relationship_delete (into this changeset) the ones that are no longer true and leave the rest. " +
  "It can't see a call made under another name (an alias, a dispatch table, an injected dependency, an event), so a listed link may still hold; " +
  "links that no call ever supported, and links of elements in candidateDeletes, are not read.";

export function linksStep(count: number): string {
  return `Check linksWithoutCalls (${count} link${count === 1 ? "" : "s"} whose call the range removed): read each caller, and relationship_delete the ones that are no longer true.`;
}
