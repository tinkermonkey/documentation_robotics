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
import { Changeset } from "./changeset.js";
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
  /**
   * The changeset has landed, and `model` holds every landing of its call: a link a later one added,
   * or a gap it accepted, counts, and only what still stands is named.
   */
  landed?: boolean;
}

/** The warnings, or one saying the check could not run. */
export async function landingLeftBehind(args: LandingLeftBehindArgs): Promise<string[]> {
  try {
    return await leftBehind(args);
  } catch (error) {
    return [`The changeset's element ids and test sketches could not be checked (${getErrorMessage(error)}); model_validate checks them.`];
  }
}

/** The elements the changeset adds or renames, and the model's state with them in it. */
async function named(model: Model, changeset: Changeset, landed: boolean) {
  if (!landed) {
    const graph = await ChangesetGraph.build(model, changeset);
    const elements = graph.changedElements().filter((e) => e.status === "added" || (e.status === "updated" && e.before?.name !== e.name));
    return { graph, elements };
  }
  // Read over a changeset that stages nothing: the model already holds what this one changed.
  const { id = changeset.name, name, description, created, modified, status, baseSnapshot } = changeset;
  const graph = await ChangesetGraph.build(model, new Changeset({ id, name, description, created, modified, status, baseSnapshot, changes: [] }));
  const ids = changeset.changes.filter((c) => {
    if (c.type === "add") return true;
    const after = (c.after as { name?: string } | undefined)?.name;
    return c.type === "update" && after !== undefined && after !== (c.before as { name?: string } | undefined)?.name;
  });
  const elements = [...new Set(ids.flatMap((c) => graph.getElement(c.elementId) ?? []))];
  return { graph, elements };
}

async function leftBehind({ model, changeset, preview, planOfPart, landed = false }: LandingLeftBehindArgs): Promise<string[]> {
  const { graph, elements } = await named(model, changeset, landed);
  const existing = existingElementsIn([...graph.elements.values()].filter((e) => e.status !== "deleted"));

  const renamed = elements.flatMap((e) => {
    const gives = idTheNameGives(e, existing);
    return gives ? [`${e.id} (named "${e.name}", which gives ${gives})`] : [];
  });
  // A link staged in the plan a part leaves behind is not missing.
  const stagedLinks = (planOfPart?.changes ?? []).flatMap((c) => {
    const after = c.type === "relationship-add" ? (c.after as { source?: string; predicate?: string; target?: string } | undefined) : undefined;
    return after?.source && after.predicate && after.target ? [{ source: after.source, predicate: after.predicate, target: after.target }] : [];
  });
  const added = new Set(changeset.changes.filter((c) => c.type === "add").map((c) => graph.resolve(c.elementId)));
  const loose = uncomposedSketches(
    // An added sketch: by the graph's status before the landing, by the changeset's adds after it.
    elements.filter((e) => e.layer === "testing" && e.type === "testcasesketch" && (landed ? added.has(e.id) : e.status === "added")),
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
  const firstFew = (items: string[], kind: string) => {
    const rest = items.length - LANDING_NAMED;
    const listAll = `model_validate {changeset: "${listed}", warnings: ["${kind}"]}`;
    return items.slice(0, LANDING_NAMED).join("; ") + (rest > 0 ? `; and ${rest} more (${listAll} lists them)` : "");
  };
  const lands = preview ? "would land" : "lands";
  return [
    ...(renamed.length > 0
      ? [
          `${renamed.length} element(s) this ${lands} under an id their name doesn't give: ${firstFew(renamed, "id-name-mismatch")}. ` +
            `To rename one, with its relationships: model_update {id, name, renameId: true} ${where}. Leave the id if that was meant.`,
        ]
      : []),
    ...(loose.length > 0
      ? [
          `${loose.length} test case sketch(es) this ${lands} are composed by no testing.testcoveragetarget: ${firstFew(loose, "uncomposed-sketch")}. ` +
            `Link each ${where}: ${COMPOSE_FIX}.`,
        ]
      : []),
  ];
}
