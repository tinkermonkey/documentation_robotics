/**
 * What landing a changeset leaves behind in the model that nothing else would say (#2382, #2443):
 * the elements it gives a name that no longer gives their id, and the test case sketches it adds that
 * no coverage target composes. The MCP landing and its preview, `dr changeset commit` and the
 * viewer's Apply all say it. Warnings only: a landing is never refused for them.
 */

import { existingElementsIn, idTheNameGives } from "../utils/id-generator.js";
import { COMPOSE_FIX, uncomposedSketches } from "../validators/model-warnings.js";
import { getErrorMessage } from "../utils/errors.js";
import { ChangesetGraph } from "./changeset-graph.js";
import type { Changeset } from "./changeset.js";
import type { Model } from "./model.js";

/** The elements a warning names before it says where the rest are. */
const LANDING_NAMED = 5;

export interface LandingLeftBehindArgs {
  model: Model;
  changeset: Changeset;
  /** The landing is only previewed: the fix can still go into the plan. */
  preview?: boolean;
  /** The plan `changeset` is a part of: it stays staged, with whatever the part leaves in it. */
  planOfPart?: Changeset;
  /** The changesets the same call lands after this one. */
  landingAfter?: readonly Changeset[];
}

/** The warnings, or one saying the check could not run. */
export async function landingLeftBehind(args: LandingLeftBehindArgs): Promise<string[]> {
  try {
    return await leftBehind(args);
  } catch (error) {
    return [`The changeset's element ids and test sketches could not be checked (${getErrorMessage(error)}); model_validate checks them.`];
  }
}

async function leftBehind({ model, changeset, preview, planOfPart, landingAfter = [] }: LandingLeftBehindArgs): Promise<string[]> {
  const graph = await ChangesetGraph.build(model, changeset);
  const existing = existingElementsIn([...graph.elements.values()].filter((e) => e.status !== "deleted"));
  const changed = graph.changedElements();

  const renamed = changed.flatMap((e) => {
    if (e.status !== "added" && !(e.status === "updated" && e.before?.name !== e.name)) return [];
    const gives = idTheNameGives(e, existing);
    return gives ? [`${e.id} (named "${e.name}", which gives ${gives})`] : [];
  });
  // A link staged in the plan a part leaves behind, or in a changeset this call lands next, is not missing.
  const stagedLinks = [planOfPart, ...landingAfter].flatMap((other) => other?.changes ?? []).flatMap((c) => {
    const after = c.type === "relationship-add" ? (c.after as { source?: string; predicate?: string; target?: string } | undefined) : undefined;
    return after?.source && after.predicate && after.target ? [{ source: after.source, predicate: after.predicate, target: after.target }] : [];
  });
  const loose = uncomposedSketches(
    changed.filter((e) => e.status === "added" && e.layer === "testing" && e.type === "testcasesketch"),
    [...graph.relationships().filter((r) => r.status !== "deleted"), ...stagedLinks]
  ).map((e) => e.id);

  const planName = planOfPart?.name ?? changeset.name;
  const where = preview
    ? `in plan "${planName}", before it lands`
    : planOfPart
      ? `in plan "${planName}", which stays staged`
      : "in a new plan (changeset_create): a landed plan is fixed";
  // A preview of a part has no changeset of its own to read once it returns: the plan stands for it.
  const listed = preview ? planName : changeset.name;
  const named = (items: string[], kind: string) => {
    const rest = items.length - LANDING_NAMED;
    const listAll = `model_validate {changeset: "${listed}", warnings: ["${kind}"]}`;
    return items.slice(0, LANDING_NAMED).join("; ") + (rest > 0 ? `; and ${rest} more (${listAll} lists them)` : "");
  };
  const lands = preview ? "would land" : "lands";
  return [
    ...(renamed.length > 0
      ? [
          `${renamed.length} element(s) this ${lands} under an id their name doesn't give: ${named(renamed, "id-name-mismatch")}. ` +
            `To rename one, with its relationships: model_update {id, name, renameId: true} ${where}. Leave the id if that was meant.`,
        ]
      : []),
    ...(loose.length > 0
      ? [
          `${loose.length} test case sketch(es) this ${lands} are composed by no testing.testcoveragetarget: ${named(loose, "uncomposed-sketch")}. ` +
            `Link each ${where}: ${COMPOSE_FIX}.`,
        ]
      : []),
  ];
}
