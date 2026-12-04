/**
 * The model-aware merge (#1421): what one branch's model changed since the merge base, carried onto
 * another branch's model.
 */
import { describe, it, expect } from "bun:test";
import { computeModelMerge, relationshipKey, type MergeElement, type ModelSide } from "../../../src/core/model-merge.js";

type ElSpec = { type?: string; name?: string; description?: string; file?: string; symbol?: string; gaps?: string[]; attrs?: Record<string, unknown> };

function el(path: string, spec: ElSpec = {}): MergeElement {
  const [layer, type] = path.split(".");
  return {
    path,
    layer,
    type: spec.type ?? type,
    record: {
      id: `uuid-${path}`,
      path,
      type: spec.type ?? type,
      layer_id: layer,
      name: spec.name ?? path,
      ...(spec.description ? { description: spec.description } : {}),
      ...(spec.attrs ? { attributes: spec.attrs } : {}),
      ...(spec.file ? { source_reference: { provenance: "manual", locations: [{ file: spec.file, symbol: spec.symbol }] } } : {}),
      ...(spec.gaps
        ? {
            accepted_gaps: spec.gaps.map((p) => ({
              direction: "outgoing",
              predicate: p,
              other_spec_node_id: "business.businessservice",
              reason: "n/a",
              decided_by: "test",
              decided_at: "2026-12-01T00:00:00Z",
              changeset: "cs",
            })),
          }
        : {}),
    },
  };
}

function side(elements: MergeElement[], rels: Array<[string, string, string]> = []): ModelSide {
  return {
    elements: new Map(elements.map((e) => [e.path, e])),
    relationships: new Map(
      rels.map(([source, predicate, target]) => [
        relationshipKey({ source, predicate, target }),
        { source, predicate, target, record: { source, predicate, target, layer: source.split(".")[0] } },
      ])
    ),
  };
}

describe("computeModelMerge (#1421)", () => {
  const goal = el("motivation.goal.keep");

  it("stages an element only the other branch added, with the links that need it", () => {
    const base = side([goal]);
    const theirs = side([goal, el("application.applicationservice.new")], [["application.applicationservice.new", "realizes", "motivation.goal.keep"]]);
    const result = computeModelMerge(base, theirs, side([goal]));
    expect(result.counts).toMatchObject({ elementsAdded: 1, relationshipsAdded: 1 });
    expect(result.changes.map((c) => c.type)).toEqual(["add", "relationship-add"]);
    expect(result.overlaps).toEqual([]);
  });

  it("applies an edit this branch left alone and merges disjoint edits field by field", () => {
    const b = el("motivation.goal.a", { description: "one" });
    const base = side([b]);
    const theirs = side([el("motivation.goal.a", { description: "two", attrs: { x: 1 } })]);
    const ours = side([el("motivation.goal.a", { description: "one", attrs: { y: 2 } })]);
    const result = computeModelMerge(base, theirs, ours);
    expect(result.overlaps).toEqual([]);
    const update = result.changes.find((c) => c.type === "update")!;
    expect(update.after).toMatchObject({ description: "two", attributes: { x: 1, y: 2 } });
  });

  it("lists a field both branches changed, keeps this branch's value, and takes theirs on a decision", () => {
    const base = side([el("motivation.goal.a", { description: "one" })]);
    const theirs = side([el("motivation.goal.a", { description: "theirs" })]);
    const ours = side([el("motivation.goal.a", { description: "ours" })]);
    const held = computeModelMerge(base, theirs, ours);
    expect(held.overlaps).toHaveLength(1);
    expect(held.overlaps[0]).toMatchObject({ kind: "changed-on-both-sides", fields: ["description"] });
    expect(held.changes).toEqual([]);
    const taken = computeModelMerge(base, theirs, ours, { takeTheirs: new Set(["motivation.goal.a"]) });
    expect(taken.overlaps).toEqual([]);
    expect(taken.changes[0].after).toMatchObject({ description: "theirs" });
  });

  it("removes what the other branch removed unless this branch changed it", () => {
    const a = el("motivation.goal.a");
    const c = el("motivation.goal.c", { description: "base" });
    const base = side([a, c], [["motivation.goal.a", "influences", "motivation.goal.c"]]);
    const theirs = side([]);
    const ours = side([a, el("motivation.goal.c", { description: "edited here" })], [["motivation.goal.a", "influences", "motivation.goal.c"]]);
    const result = computeModelMerge(base, theirs, ours);
    expect(result.changes.filter((x) => x.type === "delete").map((x) => x.elementId)).toEqual(["motivation.goal.a"]);
    expect(result.overlaps.map((o) => o.kind)).toEqual(["removed-there-changed-here"]);
    // the link to a removed element goes with it, so nothing dangles
    expect(result.changes.some((x) => x.type === "relationship-delete")).toBe(true);
  });

  it("lists an edit to an element this branch removed", () => {
    const base = side([el("motivation.goal.a", { description: "one" })]);
    const theirs = side([el("motivation.goal.a", { description: "two" })]);
    const result = computeModelMerge(base, theirs, side([]));
    expect(result.overlaps[0].kind).toBe("changed-there-removed-here");
    expect(result.changes).toEqual([]);
  });

  it("does not stage a link whose end this branch doesn't have", () => {
    const base = side([goal]);
    const theirs = side([goal, el("application.applicationservice.n")], [["application.applicationservice.n", "realizes", "motivation.goal.keep"]]);
    // this branch retired the goal
    const result = computeModelMerge(base, theirs, side([]));
    expect(result.overlaps.some((o) => o.kind === "endpoint-missing-here")).toBe(true);
    expect(result.changes.filter((c) => c.type === "relationship-add")).toEqual([]);
  });

  it("suggests, never applies, a pairing by type and source reference", () => {
    const ours = side([el("application.applicationfunction.parse", { file: "src/p.ts", symbol: "parse" })]);
    const theirs = side([goal, el("application.applicationfunction.parse-input", { file: "src/p.ts", symbol: "parse" })], [["application.applicationfunction.parse-input", "serves", "motivation.goal.keep"]]);
    const base = side([goal]);
    const held = computeModelMerge(base, theirs, side([goal, ...ours.elements.values()]));
    expect(held.pairings).toEqual([expect.objectContaining({ theirs: "application.applicationfunction.parse-input", ours: "application.applicationfunction.parse", accepted: false })]);
    expect(held.changes).toEqual([]);
    expect(held.overlaps[0].kind).toBe("waits-on-pairing");
    // accepted: the link follows onto this branch's element
    const accepted = computeModelMerge(base, theirs, side([goal, ...ours.elements.values()]), { acceptPairings: true });
    const link = accepted.changes.find((c) => c.type === "relationship-add")!;
    expect(link.elementId).toBe("application.applicationfunction.parse::serves::motivation.goal.keep");
    expect(accepted.changes.some((c) => c.type === "add")).toBe(false);
  });

  it("carries accepted gaps with an add and onto a paired element", () => {
    const base = side([]);
    const added = computeModelMerge(base, side([el("application.applicationfunction.f", { gaps: ["serves"] })]), side([]));
    expect(added.acceptedGapsCarried).toEqual([{ element: "application.applicationfunction.f", gaps: 1 }]);
    expect((added.changes[0].after as { accepted_gaps: unknown[] }).accepted_gaps).toHaveLength(1);

    const mine = el("application.applicationfunction.g", { file: "a.ts", symbol: "g" });
    const paired = computeModelMerge(
      base,
      side([el("application.applicationfunction.g2", { file: "a.ts", symbol: "g", gaps: ["serves", "realizes"] })]),
      side([mine]),
      { acceptPairings: new Set(["application.applicationfunction.g2"]) }
    );
    const update = paired.changes.find((c) => c.type === "update")!;
    expect(update.elementId).toBe("application.applicationfunction.g");
    expect((update.after as { accepted_gaps: unknown[] }).accepted_gaps).toHaveLength(2);
  });

  it("merges accepted gaps both branches added to one element instead of conflicting", () => {
    const base = side([el("application.applicationfunction.f")]);
    const theirs = side([el("application.applicationfunction.f", { gaps: ["serves"] })]);
    const ours = side([el("application.applicationfunction.f", { gaps: ["realizes"] })]);
    const result = computeModelMerge(base, theirs, ours);
    expect(result.overlaps).toEqual([]);
    expect((result.changes[0].after as { accepted_gaps: unknown[] }).accepted_gaps).toHaveLength(2);
  });

  it("agrees with itself: identical models change nothing", () => {
    const s = side([goal], []);
    const result = computeModelMerge(s, s, s);
    expect(result.changes).toEqual([]);
    expect(result.overlaps).toEqual([]);
  });

  it("lists an ambiguous pairing and holds the element", () => {
    const ours = side([
      el("application.applicationfunction.one", { file: "a.ts", symbol: "f" }),
      el("application.applicationfunction.two", { file: "a.ts", symbol: "f" }),
    ]);
    const theirs = side([el("application.applicationfunction.other", { file: "a.ts", symbol: "f" })]);
    const result = computeModelMerge(side([]), theirs, ours, { acceptPairings: true });
    expect(result.ambiguous[0].candidates.sort()).toEqual(["application.applicationfunction.one", "application.applicationfunction.two"]);
    expect(result.changes).toEqual([]);
  });
});
