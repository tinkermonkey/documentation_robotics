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
}

/** What one landing leaves to rename or link, as read before it. */
export interface LeftBehind {
  changeset: Changeset;
  renamed: Array<{ id: string; name: string; gives: string }>;
  loose: string[];
  /** Read for a preview: what is said of it is still said of a landing that has not run. */
  preview?: boolean;
}

/** The warnings, or one saying the check could not run. */
export async function landingLeftBehind(args: LandingLeftBehindArgs): Promise<string[]> {
  try {
    return leftBehindWarnings(await findLeftBehind(args), args);
  } catch (error) {
    return [notChecked(error)];
  }
}

export function notChecked(error: unknown): string {
  return `The changeset's element ids and test sketches could not be checked (${getErrorMessage(error)}); model_validate checks them.`;
}

/** Reads the changeset against the model it has not landed in yet. */
export async function findLeftBehind({ model, changeset, preview, planOfPart }: LandingLeftBehindArgs): Promise<LeftBehind> {
  const graph = await ChangesetGraph.build(model, changeset);
  const existing = existingElementsIn([...graph.elements.values()].filter((e) => e.status !== "deleted"));
  const changed = graph.changedElements();

  const renamed = changed.flatMap((e) => {
    if (e.status !== "added" && !(e.status === "updated" && e.before?.name !== e.name)) return [];
    const gives = idTheNameGives(e, existing);
    return gives ? [{ id: e.id, name: e.name, gives }] : [];
  });
  // A link staged in the plan a part leaves behind is not missing.
  const stagedLinks = (planOfPart?.changes ?? []).flatMap((c) => {
    const after = c.type === "relationship-add" ? (c.after as { source?: string; predicate?: string; target?: string } | undefined) : undefined;
    return after?.source && after.predicate && after.target ? [{ source: after.source, predicate: after.predicate, target: after.target }] : [];
  });
  const loose = uncomposedSketches(
    changed.filter((e) => e.status === "added" && e.layer === "testing" && e.type === "testcasesketch"),
    [...graph.relationships().filter((r) => r.status !== "deleted"), ...stagedLinks]
  ).map((e) => e.id);
  return { changeset, renamed, loose, preview };
}

/**
 * For a call that lands several changesets: what `found` still says once every landing is in `model`.
 * A link a later one added, a gap it accepted or a rename it made counts, and a call that stopped
 * partway still names what the missing landing would have linked. `said` holds what a later landing
 * of the call already named, so each is named once.
 */
export async function stillLeftBehind(model: Model, found: LeftBehind, said: Set<string>): Promise<string[]> {
  try {
    // Read over a changeset that stages nothing: the model's own elements and relationships.
    const { id = found.changeset.name, name, description, created, modified, status, baseSnapshot } = found.changeset;
    const graph = await ChangesetGraph.build(model, new Changeset({ id, name, description, created, modified, status, baseSnapshot, changes: [] }));
    const existing = existingElementsIn([...graph.elements.values()]);
    const renamed = found.renamed.flatMap((was) => {
      const now = graph.getElement(was.id);
      const gives = now && now.name === was.name ? idTheNameGives(now, existing) : undefined;
      return gives ? [{ ...was, gives }] : [];
    });
    const sketches = found.loose.flatMap((sketch) => graph.getElement(sketch) ?? []);
    const once = (key: string) => !said.has(key) && Boolean(said.add(key));
    const left = {
      ...found,
      renamed: renamed.filter((e) => once(`renamed ${e.id}`)),
      loose: uncomposedSketches(sketches, graph.relationships())
        .map((e) => e.id)
        .filter((id) => once(`loose ${id}`)),
    };
    return leftBehindWarnings(left, { preview: found.preview });
  } catch (error) {
    return [notChecked(error)];
  }
}

function leftBehindWarnings(
  { changeset, renamed, loose }: LeftBehind,
  { preview, planOfPart }: { preview?: boolean; planOfPart?: Changeset } = {}
): string[] {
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
  const misnamed = renamed.map((e) => `${e.id} (named "${e.name}", which gives ${e.gives})`);
  return [
    ...(misnamed.length > 0
      ? [
          `${misnamed.length} element(s) this ${lands} under an id their name doesn't give: ${firstFew(misnamed, "id-name-mismatch")}. ` +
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
