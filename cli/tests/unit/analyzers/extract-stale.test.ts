/**
 * holdStaleInPlan (#2603, #2609): what a plan holds out because the index is stale in some files.
 * Held deletes and sketch locations are kept whole, for the lists that make every one reachable.
 */
import { describe, expect, it } from "bun:test";
import { holdStaleInPlan } from "../../../src/analyzers/extract-stale.js";
import type { CandidateDelete, ElementPlan, SketchToCheck } from "../../../src/analyzers/extraction-plan.js";

const del = (id: string, file: string, symbol?: string): CandidateDelete => ({
  id,
  layer: "application",
  type: "applicationcomponent",
  file,
  ...(symbol ? { symbol } : {}),
  evidence: "symbol-missing",
  detail: `${file} no longer has ${symbol ?? id}`,
});

const sketch = (id: string, ...files: string[]): SketchToCheck => ({
  id,
  layer: "testing",
  type: "testcasesketch",
  locations: files.map((file) => ({ file, symbol: "a quoted title" })),
  why: "title-still-quoted",
  detail: "the original detail",
});

function plan(parts: Partial<ElementPlan>): ElementPlan {
  return { candidateDeletes: [], sketchesToCheck: [], undecided: [], adds: [], ...parts } as unknown as ElementPlan;
}

describe("holdStaleInPlan", () => {
  it("returns the plan as it was, with nothing held, when no file is stale", () => {
    const input = plan({ candidateDeletes: [del("a.b.c", "src/a.ts")], sketchesToCheck: [sketch("testing.testcasesketch.x", "src/a.test.ts")] });
    const { plan: out, held } = holdStaleInPlan(input, new Set());
    expect(out.candidateDeletes).toEqual(input.candidateDeletes);
    expect(out.sketchesToCheck).toEqual(input.sketchesToCheck);
    expect(held).toEqual({ candidateDeletes: [], sketchesToCheck: [], cardsInStaleFiles: 0 });
  });

  it("holds every candidate delete in a stale file out of the plan and keeps each whole, in the plan's order", () => {
    const deletes = Array.from({ length: 12 }, (_, i) => del(`application.applicationcomponent.c${String(i).padStart(2, "0")}`, `src/stale/F${i}.ts`, `C${i}`));
    const current = del("application.applicationcomponent.current", "src/current.ts", "Current");
    const input = plan({ candidateDeletes: [current, ...deletes] });
    const { plan: out, held } = holdStaleInPlan(input, new Set(deletes.map((d) => d.file)));
    expect(out.candidateDeletes).toEqual([current]);
    // All twelve, not the first few: the run lists them.
    expect(held.candidateDeletes).toHaveLength(12);
    expect(held.candidateDeletes[0]).toEqual({ id: deletes[0].id, layer: "application", type: "applicationcomponent", file: "src/stale/F0.ts", symbol: "C0" });
    expect(held.candidateDeletes.map((d) => d.id)).toEqual(deletes.map((d) => d.id));
  });

  it("leaves a delete with no symbol without one, and never changes its input", () => {
    const input = plan({ candidateDeletes: [del("application.applicationcomponent.legacy", "src/legacy/Importer.java")] });
    const before = JSON.stringify(input);
    const { held } = holdStaleInPlan(input, new Set(["src/legacy/Importer.java"]));
    expect(held.candidateDeletes).toEqual([{ id: "application.applicationcomponent.legacy", layer: "application", type: "applicationcomponent", file: "src/legacy/Importer.java" }]);
    expect(Object.keys(held.candidateDeletes[0])).not.toContain("symbol");
    expect(JSON.stringify(input)).toBe(before);
  });

  it("holds a sketch whose every location is stale, and keeps one with a location in a current file, listing the stale location held", () => {
    const allStale = sketch("testing.testcasesketch.all-stale", "src/stale/a.test.ts", "src/stale/b.test.ts");
    const partly = sketch("testing.testcasesketch.partly", "src/stale/a.test.ts", "src/current/c.test.ts");
    const current = sketch("testing.testcasesketch.current", "src/current/d.test.ts");
    const { plan: out, held } = holdStaleInPlan(plan({ sketchesToCheck: [allStale, partly, current] }), new Set(["src/stale/a.test.ts", "src/stale/b.test.ts"]));
    // The plan keeps the sketch with its current location only (one entry, not one per location), and the untouched one as it was.
    expect(out.sketchesToCheck.map((s) => [s.id, s.locations.map((l) => l.file)])).toEqual([
      ["testing.testcasesketch.partly", ["src/current/c.test.ts"]],
      ["testing.testcasesketch.current", ["src/current/d.test.ts"]],
    ]);
    expect(out.sketchesToCheck[1]).toBe(current);
    expect(out.sketchesToCheck[0].detail).toContain("src/current/c.test.ts");
    expect(out.sketchesToCheck[0].detail).not.toContain("src/stale");
    // The held side lists each sketch once with the locations held, its detail naming those files.
    expect(held.sketchesToCheck.map((s) => [s.id, s.locations.map((l) => l.file)])).toEqual([
      ["testing.testcasesketch.all-stale", ["src/stale/a.test.ts", "src/stale/b.test.ts"]],
      ["testing.testcasesketch.partly", ["src/stale/a.test.ts"]],
    ]);
    expect(held.sketchesToCheck[0].detail).toContain("src/stale/a.test.ts, src/stale/b.test.ts");
  });

  it("counts the cards in stale files, open ones and adds, and keeps them in the plan", () => {
    const undecided = [{ file: "src/stale/a.ts" }, { file: "src/current/b.ts" }, { file: null }];
    const adds = [
      { sourceReference: { locations: [{ file: "src/stale/a.ts" }, { file: "src/current/b.ts" }] } },
      { sourceReference: { locations: [{ file: "src/current/b.ts" }] } },
      {},
    ];
    const input = plan({ undecided, adds } as unknown as Partial<ElementPlan>);
    const { plan: out, held } = holdStaleInPlan(input, new Set(["src/stale/a.ts"]));
    expect(held.cardsInStaleFiles).toBe(2);
    expect(out.undecided).toBe(input.undecided);
    expect(out.adds).toBe(input.adds);
  });
});
