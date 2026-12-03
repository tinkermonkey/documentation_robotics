import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ClassifyResult } from "../../../src/analyzers/cards/classify.js";
import {
  KEEP_SNAPSHOTS,
  compareSnapshots,
  readSnapshots,
  recordSnapshot,
  snapshotOf,
  suggestionDriftFor,
  type SnapshotSource,
} from "../../../src/analyzers/suggestion-drift.js";

const facts = { decorators: [], decorator_names: [], file_importers: 0, methods: 0, usage_files: 0 };
function result(name: string, extra: Partial<ClassifyResult> & { tier1?: unknown } = {}): ClassifyResult {
  return { card_id: `Class:${name}`, label: "Class", name, qualified_name: name, file_path: `src/${name}.ts`, start_line: 1, end_line: 9, tier0: null, facts, ...extra } as ClassifyResult;
}
const decide = (rule: string, layer: string, type: string) => ({ kind: "decide" as const, layer, type, rule, confidence: "high" as const });
function report(results: ClassifyResult[], over: Partial<SnapshotSource> = {}): SnapshotSource {
  return { analyzer: "cbm", project: "proj", card_version: 3, rules: 19, results, ...over } as SnapshotSource;
}
const at = (n: number) => new Date(Date.UTC(2026, 11, 3, 12, n));

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "dr-drift-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("compareSnapshots", () => {
  it("lists a symbol whose suggested type moved, and counts what did not", () => {
    const a = snapshotOf(report([result("A", { tier0: decide("r1", "application", "applicationservice") }), result("B"), result("C")]), { id: "1", now: at(1), specVersion: "0.17.0" });
    const b = snapshotOf(report([result("A", { tier0: decide("r1", "application", "applicationcomponent") }), result("B"), result("D")]), { id: "2", now: at(2), specVersion: "0.17.0" });
    const d = compareSnapshots(a, b);
    expect(d.counts).toEqual({ compared: 2, unchanged: 1, stateChangedSameSuggestion: 0, suggestionChanged: 1, added: 1, removed: 1 });
    expect(d.changed).toHaveLength(1);
    expect(d.changed[0]).toMatchObject({ key: "Class:A", moved: ["tier0"] });
    expect(d.changed[0].before).toContain("application.applicationservice");
    expect(d.changed[0].after).toContain("application.applicationcomponent");
    expect(d.addedSymbols).toEqual(["Class:D"]);
    expect(d.removedSymbols).toEqual(["Class:C"]);
    expect(d.basis).toEqual([]);
    expect(d.note).toContain("nothing was staged");
  });

  it("ignores probabilities: only a band, layer or type change is drift", () => {
    const t1 = (band: string, p: number) => ({ band, status: "answered", layer: "application", type: "applicationservice", p: { layer: p, type: p }, cached: true });
    const a = snapshotOf(report([result("A", { tier1: t1("accept", 0.91) } as never), result("B", { tier1: t1("accept", 0.8) } as never)]), { id: "1", now: at(1) });
    const b = snapshotOf(report([result("A", { tier1: t1("accept", 0.93) } as never), result("B", { tier1: t1("escalate", 0.55) } as never)]), { id: "2", now: at(2) });
    const d = compareSnapshots(a, b);
    expect(d.changed.map((c) => c.key)).toEqual(["Class:B"]);
    expect(d.changed[0].moved).toEqual(["tier1"]);
    expect(d.counts.unchanged).toBe(1);
  });

  it("separates a changed card from a changed suggestion", () => {
    const a = snapshotOf(report([result("A", { start_line: 1 })]), { id: "1", now: at(1) });
    const b = snapshotOf(report([result("A", { start_line: 40 })]), { id: "2", now: at(2) });
    const d = compareSnapshots(a, b);
    expect(d.counts.suggestionChanged).toBe(0);
    expect(d.counts.stateChangedSameSuggestion).toBe(1);
  });

  it("says what differs besides the code, and does not compare Tier 1 against a run without it", () => {
    const t1 = { band: "accept", status: "answered", layer: "ux", type: "view", p: { layer: 0.9, type: 0.9 }, cached: false };
    const a = snapshotOf(report([result("A")], { rules: 19 }), { id: "1", now: at(1), specVersion: "0.16.0" });
    const b = snapshotOf(report([result("A", { tier1: t1 } as never)], { rules: 21, card_version: 4 }), { id: "2", now: at(2), specVersion: "0.17.0" });
    const d = compareSnapshots(a, b);
    expect(d.counts.suggestionChanged).toBe(0);
    expect(d.basis).toEqual([
      "spec version 0.16.0 then 0.17.0",
      "card version 3 then 4",
      "19 Tier-0 rules then 21",
      "Tier 1 answered in the second run only: its suggestions are not compared",
    ]);
  });

  it("caps each list but keeps the true totals", () => {
    const names = Array.from({ length: 30 }, (_, i) => `S${String(i).padStart(2, "0")}`);
    const a = snapshotOf(report(names.map((n) => result(n, { tier0: decide("r", "application", "applicationservice") }))), { id: "1", now: at(1) });
    const b = snapshotOf(report(names.map((n) => result(n, { tier0: decide("r", "application", "applicationcomponent") }))), { id: "2", now: at(2) });
    const d = compareSnapshots(a, b, { limit: 5 });
    expect(d.changed).toHaveLength(5);
    expect(d.page.changed).toEqual({ total: 30, returned: 5 });
    expect(d.counts.suggestionChanged).toBe(30);
  });
});

describe("snapshot store", () => {
  it("records, reads the newest two oldest first, and keeps only the newest", async () => {
    for (let i = 0; i < KEEP_SNAPSHOTS + 3; i++) await recordSnapshot(root, snapshotOf(report([result("A")]), { id: `2026120312${String(i).padStart(2, "0")}`, now: at(i) }));
    const { snapshots } = await readSnapshots(root, "cbm", 2);
    expect(snapshots.map((s) => s.id)).toEqual([`2026120312${String(KEEP_SNAPSHOTS + 1).padStart(2, "0")}`, `2026120312${String(KEEP_SNAPSHOTS + 2).padStart(2, "0")}`]);
    expect((await readSnapshots(root, "cbm", 100)).snapshots).toHaveLength(KEEP_SNAPSHOTS);
  });

  it("refuses an analyzer name that is a path", async () => {
    await expect(readSnapshots(root, "../x")).rejects.toThrow("Invalid analyzer name");
  });
});

describe("suggestionDriftFor", () => {
  it("says not_checked, never no drift, until two snapshots exist", async () => {
    const none = await suggestionDriftFor(root, "cbm");
    expect(none).toMatchObject({ state: "not_checked" });
    expect((none as { reason: string }).reason).toContain("No suggestion snapshot");
    await recordSnapshot(root, snapshotOf(report([result("A")]), { id: "1", now: at(1) }));
    const one = await suggestionDriftFor(root, "cbm");
    expect((one as { reason: string }).reason).toContain("Only one");
    expect((one as { resolve: string }).resolve).toContain("dr analyzer classify");
  });

  it("compares the two newest, and refuses snapshots of different projects", async () => {
    await recordSnapshot(root, snapshotOf(report([result("A", { tier0: decide("r", "ux", "view") })]), { id: "1", now: at(1) }));
    await recordSnapshot(root, snapshotOf(report([result("A", { tier0: decide("r", "ux", "subview") })]), { id: "2", now: at(2) }));
    const r = await suggestionDriftFor(root, "cbm");
    expect(r.state).toBe("compared");
    if (r.state === "compared") expect(r.drift.counts.suggestionChanged).toBe(1);
    await recordSnapshot(root, snapshotOf(report([result("A")], { project: "other" }), { id: "3", now: at(3) }));
    expect((await suggestionDriftFor(root, "cbm")).state).toBe("not_checked");
  });

  it("skips an unreadable snapshot and says so", async () => {
    await recordSnapshot(root, snapshotOf(report([result("A")]), { id: "1", now: at(1) }));
    await Bun.write(path.join(root, ".dr", "analyzers", "cbm", "snapshots", "9.json"), "{ torn");
    const r = await suggestionDriftFor(root, "cbm");
    expect(r.state).toBe("not_checked");
    expect((r as { reason: string }).reason).toContain("1 unreadable snapshot skipped");
  });
});
