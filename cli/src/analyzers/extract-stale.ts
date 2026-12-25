/**
 * codebase_extract on an index that is stale in only some source files (#2603).
 *
 * A candidate delete says "the code no longer has this": judged against a graph that is behind in a file, it would
 * read a symbol the graph hasn't seen yet as gone. So those are held out of the plan and listed as not checked
 * (kind staleIndex, with the call that re-indexes); the agent reads the file, or re-indexes and runs again. The cards
 * of a stale file stay in the plan, read from the index as it was, and are counted so the agent knows to check them.
 *
 * Nothing is decided, staged or deleted here (the founding rule): what the graph can't confirm is listed for the agent to check,
 * never counted as missing or as drift.
 */
import type { CandidateDelete, ElementPlan, SketchToCheck } from "./extraction-plan.js";

/** What a plan leaves out, or flags, because its files are stale. */
export interface HeldForStaleIndexPlan {
  /** Candidate deletes in a stale file: not judged, listed to check. */
  candidateDeletes: Array<Pick<CandidateDelete, "id" | "file">>;
  /** Test sketches to check in a stale file (#2600): their file changed since the graph read it, so the check is the agent's. */
  sketchesToCheck: number;
  /** Cards (open, and adds) whose file is stale: kept in the plan, from the index as it was. */
  cardsInStaleFiles: number;
}

/** The plan with candidate deletes and sketches to check in stale files held out; the input is not changed. */
export function holdStaleInPlan(plan: ElementPlan, stale: ReadonlySet<string>): { plan: ElementPlan; held: HeldForStaleIndexPlan } {
  const deletes: CandidateDelete[] = [];
  const heldDeletes: CandidateDelete[] = [];
  for (const d of plan.candidateDeletes) (stale.has(d.file) ? heldDeletes : deletes).push(d);
  const sketches: SketchToCheck[] = plan.sketchesToCheck.filter((s) => !stale.has(s.file));
  const cardsInStale =
    plan.undecided.filter((u) => u.file !== null && stale.has(u.file)).length +
    plan.adds.filter((a) => a.sourceReference?.locations?.some((l) => stale.has(l.file))).length;
  return {
    plan: { ...plan, candidateDeletes: deletes, sketchesToCheck: sketches },
    held: {
      candidateDeletes: heldDeletes.map(({ id, file }) => ({ id, file })),
      sketchesToCheck: plan.sketchesToCheck.length - sketches.length,
      cardsInStaleFiles: cardsInStale,
    },
  };
}
