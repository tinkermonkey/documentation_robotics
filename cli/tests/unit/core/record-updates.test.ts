/**
 * The calls an as-built record's updates come to, against a plan's projection (#2704).
 */

import { describe, it, expect } from "bun:test";
import { recordUpdates } from "../../../src/core/record-updates.js";
import type { ChangesetGraph, GraphElement } from "../../../src/core/changeset-graph.js";
import type { StagedChange } from "../../../src/core/changeset.js";

const ID = "application.applicationfunction.thing";

const gap = {
  direction: "outgoing",
  predicate: "realizes",
  other_spec_node_id: "application.applicationservice",
  reason: "no service",
  decided_by: "agent",
  decided_at: "2026-01-01T00:00:00.000Z",
  changeset: "built",
};

const base = { id: "uuid", path: ID, type: "applicationfunction", spec_node_id: "application.applicationfunction", name: "Thing", attributes: {} };

const update = (after: Record<string, unknown>, sequenceNumber = 0, before: Record<string, unknown> = base): StagedChange =>
  ({ type: "update", elementId: ID, layerName: "application", before, after: { ...before, ...after }, sequenceNumber, timestamp: "" }) as StagedChange;

/** A plan whose projection holds `element` (the base's, unchanged, by default). */
const planWith = (element: Partial<GraphElement> | undefined): ChangesetGraph =>
  ({
    getElement: () =>
      element && { id: ID, layer: "application", type: "applicationfunction", name: "Thing", attributes: {}, status: "unchanged", ...element },
  }) as unknown as ChangesetGraph;

describe("recordUpdates (#2704)", () => {
  it("takes the fields the record's updates changed together, the later value standing", () => {
    const { updates, notTaken } = recordUpdates(
      [update({ name: "First", attributes: { a: "1" } }, 0), update({ name: "Second", attributes: { a: "1", b: "2" } }, 1)],
      planWith({}),
      "built"
    );
    expect(notTaken).toEqual([]);
    expect(updates[0].fields).toEqual(["attributes.a", "attributes.b", "name"]);
    expect(updates[0].items).toEqual([{ id: ID, name: "Second", attributePatch: { a: "1", b: "2" } }]);
  });

  it("sets every source location, and a type change last", () => {
    const source = { provenance: "extracted", locations: [{ file: "a.ts", symbol: "a" }, { file: "b.ts" }] };
    const { updates } = recordUpdates([update({ type: "applicationprocess", source_reference: source })], planWith({}), "built");
    expect(updates[0].items).toEqual([
      { id: ID, sourceFile: "a.ts", sourceSymbol: "a", sourceProvenance: "extracted" },
      { id: ID, addSourceLocation: { file: "b.ts" } },
      { id: ID, type: "applicationprocess" },
    ]);
  });

  it("clears a reference the new one would merge with, so a symbol the build removed goes", () => {
    const planned = { provenance: "extracted", locations: [{ file: "a.ts", symbol: "oldName" }] };
    const built = { provenance: "extracted", locations: [{ file: "a.ts" }] };
    const before = { ...base, source_reference: planned };
    const change = { ...update({}, 0, before), after: { ...base, source_reference: built } } as StagedChange;
    const plan = planWith({ sourceReference: planned as GraphElement["sourceReference"], status: "unchanged" });
    expect(recordUpdates([change], plan, "built").updates[0].items).toEqual([
      { id: ID, clearSourceReference: true },
      { id: ID, sourceFile: "a.ts", sourceProvenance: "extracted" },
    ]);
  });

  it("offers only the gaps the record changed: one the plan accepted itself is not reopened", () => {
    const own = { ...gap, predicate: "satisfies", other_spec_node_id: "motivation.requirement", reason: "the plan's" };
    const { notTaken } = recordUpdates([update({ accepted_gaps: [gap] })], planWith({ acceptedGaps: [own] as GraphElement["acceptedGaps"] }), "built");
    expect(notTaken[0].calls.map((c) => [c.tool, c.arguments.predicate])).toEqual([["gap_accept", "realizes"]]);
  });

  it("takes nothing the plan already has, and an update that says nothing about the source keeps it", () => {
    const source = { provenance: "extracted", locations: [{ file: "a.ts" }] };
    const before = { ...base, source_reference: source };
    const after = { ...base, name: "Built" };
    const change = { ...update({}, 0, before), after } as StagedChange;
    expect(recordUpdates([change], planWith({ name: "Built", sourceReference: source as GraphElement["sourceReference"] }), "built")).toEqual({
      updates: [],
      notTaken: [],
    });
  });

  it("names a gap with gap_accept, a field no call sets with changeset_show, and an element the plan deletes", () => {
    const gaps = recordUpdates([update({ accepted_gaps: [gap], references: [{ target: "x" }] })], planWith({}), "built");
    expect(gaps.updates).toEqual([]);
    expect(gaps.notTaken.map((n) => [n.what, n.calls.map((c) => c.tool)])).toEqual([
      [`${ID}: accepted_gaps`, ["gap_accept"]],
      [`${ID}: references`, ["changeset_show"]],
    ]);
    expect(gaps.notTaken[0].calls[0].arguments).toMatchObject({
      element: ID,
      otherType: "application.applicationservice",
      reason: "no service",
    });

    const deleted = recordUpdates([update({ name: "Built" })], planWith({ status: "deleted" }), "built");
    expect(deleted.updates).toEqual([]);
    expect(deleted.notTaken[0].why).toBe("the plan deletes the element");
  });
});
