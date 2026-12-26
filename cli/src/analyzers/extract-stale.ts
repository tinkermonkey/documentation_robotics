/**
 * codebase_extract on an index that is stale in only some source files (#2603).
 *
 * A candidate delete says "the code no longer has this": judged against a graph that is behind in a file, it would
 * read a symbol the graph hasn't seen yet as gone. So those are held out of the plan and listed as not checked
 * (kind staleIndex, with the call that re-indexes); the agent reads the file, or re-indexes and runs again. The cards
 * of a stale file stay in the plan, read from the index as it was, and are counted so the agent knows to check them.
 *
 * What is held out is kept whole (#2609), not counted: the run records it as the `heldDeletes` and `heldSketches` lists, so every
 * held item is one `list` call away, in pages.
 *
 * Nothing is decided, staged or deleted here (the founding rule): what the graph can't confirm is listed for the agent to check,
 * never counted as missing or as drift.
 */
import type { CandidateDelete, ElementPlan, SketchToCheck } from "./extraction-plan.js";
import { sketchToCheckDetail } from "./extraction-plan.js";

/** What a plan leaves out, or flags, because its files are stale. */
export interface HeldForStaleIndexPlan {
  /** Candidate deletes in a stale file: not judged, listed to check. */
  candidateDeletes: Array<Pick<CandidateDelete, "id" | "layer" | "type" | "file" | "symbol">>;
  /**
   * Test sketches with a location to check in a stale file (#2600): their file changed since the graph read it, so the check is the agent's.
   * Each is listed once with the locations held, which are all of its locations to check when none is left in the plan.
   */
  sketchesToCheck: SketchToCheck[];
  /** Cards (open, and adds) whose file is stale: kept in the plan, from the index as it was. */
  cardsInStaleFiles: number;
}

/**
 * The plan with candidate deletes and sketches to check in stale files held out; the input is not changed.
 * A sketch with locations in current files too stays in the plan with those, and its stale locations are held.
 */
export function holdStaleInPlan(plan: ElementPlan, stale: ReadonlySet<string>): { plan: ElementPlan; held: HeldForStaleIndexPlan } {
  const deletes: CandidateDelete[] = [];
  const heldDeletes: CandidateDelete[] = [];
  for (const d of plan.candidateDeletes) (stale.has(d.file) ? heldDeletes : deletes).push(d);
  const sketches: SketchToCheck[] = [];
  const heldSketches: SketchToCheck[] = [];
  for (const s of plan.sketchesToCheck) {
    const here = s.locations.filter((l) => !stale.has(l.file));
    const held = s.locations.filter((l) => stale.has(l.file));
    if (here.length) sketches.push(here.length === s.locations.length ? s : { ...s, locations: here, detail: sketchToCheckDetail(s.id, here) });
    if (held.length) heldSketches.push({ ...s, locations: held, detail: sketchToCheckDetail(s.id, held) });
  }
  const cardsInStale =
    plan.undecided.filter((u) => u.file !== null && stale.has(u.file)).length +
    plan.adds.filter((a) => a.sourceReference?.locations?.some((l) => stale.has(l.file))).length;
  return {
    plan: { ...plan, candidateDeletes: deletes, sketchesToCheck: sketches },
    held: {
      candidateDeletes: heldDeletes.map(({ id, layer, type, file, symbol }) => ({ id, layer, type, file, ...(symbol ? { symbol } : {}) })),
      sketchesToCheck: heldSketches,
      cardsInStaleFiles: cardsInStale,
    },
  };
}
