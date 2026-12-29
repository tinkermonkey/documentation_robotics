/**
 * The landing's warning for test cases its range added that no sketch names (#2419). The range is the one the
 * plan's as-built record was read over, else the branch since its base. Silent when the plan has no verify on
 * record (landingVerifyWarnings already says to run one). Said by the MCP landing and its preview,
 * `dr changeset commit` and the viewer's Apply; a landing is never refused for it.
 */

import { getErrorMessage } from "../utils/errors.js";
import { branchMayChangeCode } from "./branch-changes.js";
import { ChangesetGraph } from "./changeset-graph.js";
import type { Changeset } from "./changeset.js";
import type { Model } from "./model.js";
import { baseRef } from "./reconciliation.js";
import type { StagingAreaManager } from "./staging-area.js";
import { caseCount, isSketch, SKETCH_OR_SILENCE, testFileText, testsWithoutSketchSince } from "./tests-without-sketch.js";
import { readVerifyNote } from "./verify-note.js";

/** The files a warning names before it says where the rest are. */
const LANDING_NAMED = 5;

type Element = { id: string; layer: string; type: string };

/** What a landing's tests are checked over, read before it: landing moves the plan's records. */
export interface LandingTestRange {
  /** The plan, as changeset_verify is called on it. */
  plan: string;
  since: string;
  /** The sketches of the as-built record, and of the plan a part leaves staged. */
  sketches: Element[];
}

export interface LandingTestsArgs {
  manager: StagingAreaManager;
  model: Model;
  changeset: Changeset;
  /** The plan `changeset` is a part of: a sketch it keeps staged is not missing. */
  planOfPart?: Changeset;
}

async function stagedSketches(model: Model, changeset: Changeset): Promise<Element[]> {
  return (await ChangesetGraph.build(model, changeset)).changedElements().filter((e) => e.status !== "deleted" && isSketch(e));
}

export async function landingTestRange({ manager, model, changeset, planOfPart }: LandingTestsArgs): Promise<LandingTestRange | null> {
  if (!["plan", "chat"].includes((await manager.purposeOf(changeset)).purpose)) return null;
  const codeRoot = model.codebaseRoot ?? model.rootPath;
  const plan = planOfPart ?? changeset;
  const note = await readVerifyNote(model.rootPath, plan.id!);
  if (!note || note === "unreadable" || !branchMayChangeCode(codeRoot)) return null;
  const record = note.against.id ? await manager.load(note.against.id).catch(() => null) : null;
  const since = record?.scope?.since ?? baseRef(codeRoot);
  if (!since) return null;
  const sketches = [...(record ? await stagedSketches(model, record) : []), ...(planOfPart ? await stagedSketches(model, planOfPart) : [])];
  return { plan: plan.name, since, sketches };
}

/** One line for the tests of these ranges that nothing in `elements` or the ranges' own sketches names, or none. */
export async function testsWithoutSketchWarnings(model: Model, ranges: readonly LandingTestRange[], elements: Iterable<Element>): Promise<string[]> {
  const known = [...elements, ...ranges.flatMap((r) => r.sketches)].filter(isSketch);
  const warnings: string[] = [];
  const said = new Set<string>();
  for (const { plan, since } of ranges) {
    const { files, notRead } = await testsWithoutSketchSince({ rootPath: model.rootPath, codebaseRoot: model.codebaseRoot ?? model.rootPath, since, elements: known });
    const unread = notRead.filter((f) => f.sketches === 0 && !said.has(f.file)).map((f) => f.file);
    for (const file of unread) said.add(file);
    if (unread.length > 0) {
      warnings.push(
        `${unread.length} test file(s) changed since ${since} have no test case sketch, and their language is not read here, so which cases are new is yours to check: ` +
          `${unread.slice(0, LANDING_NAMED).join(", ")}${unread.length > LANDING_NAMED ? ` and ${unread.length - LANDING_NAMED} more` : ""}. ${SKETCH_OR_SILENCE}.`
      );
    }
    const added = files.filter((f) => f.new.length > 0 && !said.has(f.file));
    if (added.length === 0) continue;
    for (const { file } of added) said.add(file);
    const rest = added.length - LANDING_NAMED;
    warnings.push(
      `${caseCount(added, "new")} test case(s) added since ${since}, in ${added.length} file(s), have no test case sketch: ${added.slice(0, LANDING_NAMED).map(testFileText).join("; ")}` +
        `${rest > 0 ? `; and ${rest} more` : ""}. changeset_verify ${JSON.stringify({ changeset: plan, sections: ["testsWithoutSketch"] })} names each case while the plan is staged. ${SKETCH_OR_SILENCE}.`
    );
  }
  return warnings;
}

export const testsNotChecked = (error: unknown) => `The tests this landing's range added could not be checked for sketches (${getErrorMessage(error)}).`;

/** The warning for one landing, read before it; or one saying the check could not run. */
export async function landingTestsWithoutSketch(args: LandingTestsArgs): Promise<string[]> {
  try {
    const range = await landingTestRange(args);
    if (!range) return [];
    const graph = await ChangesetGraph.build(args.model, args.changeset);
    return await testsWithoutSketchWarnings(args.model, [range], [...graph.elements.values()].filter((e) => e.status !== "deleted"));
  } catch (error) {
    return [testsNotChecked(error)];
  }
}
