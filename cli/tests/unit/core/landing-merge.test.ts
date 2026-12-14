/**
 * Landing a staged update on an element the base edited since (#2072): three-way, field by field.
 * `before` is the common ancestor, `after` the plan's side, the base element the other.
 */
import { describe, expect, it } from "bun:test";
import {
  conflictMessage,
  fieldsOf,
  landingConflicts,
  landingMerges,
  mergeFields,
  mergeStagedUpdate,
} from "../../../src/core/landing-merge.js";
import type { Change } from "../../../src/core/changeset.js";

const ID = "motivation.goal.faster-checkout";

function element(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    path: ID,
    spec_node_id: "motivation.goal",
    type: "goal",
    layer_id: "motivation",
    name: "faster-checkout",
    description: "Checkout in under two minutes",
    attributes: { priority: "high", owner: "web" },
    metadata: { created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", version: 1 },
    ...overrides,
  };
}

const reference = (file: string) => ({ provenance: "extracted", locations: [{ file }] });

describe("fieldsOf", () => {
  it("makes each attribute its own field and leaves metadata out", () => {
    const fields = fieldsOf(element());
    expect([...fields.keys()].sort()).toEqual(
      ["attributes.owner", "attributes.priority", "description", "id", "layer_id", "name", "path", "spec_node_id", "type"].sort()
    );
  });

  it("reads the source reference under either key, and a cleared one as absent", () => {
    expect(fieldsOf(element({ source_reference: reference("a.ts") })).get("source_reference")).toEqual(reference("a.ts"));
    expect(fieldsOf(element({ sourceReference: reference("b.ts"), source_reference: reference("a.ts") })).get("source_reference")).toEqual(
      reference("b.ts")
    );
    expect(fieldsOf(element({ source_reference: null })).has("source_reference")).toBe(false);
  });
});

describe("mergeFields", () => {
  it("takes what only the plan changed, keeps what only the base changed, and conflicts on the rest", () => {
    const before = fieldsOf(element());
    const after = fieldsOf(element({ description: "plan", attributes: { priority: "high", owner: "plan" } }));
    const base = fieldsOf(element({ name: "base", attributes: { priority: "critical", owner: "base" } }));
    const merge = mergeFields(before, after, base);
    expect(merge.plan).toEqual(["description"]);
    expect(merge.base).toEqual(["attributes.priority", "name"]);
    expect(merge.conflicts).toEqual(["attributes.owner"]);
    expect(merge.edited).toBe(true);
  });

  it("is not a conflict when both sides made the same change, and is not an edit when the base kept what the plan found", () => {
    const before = fieldsOf(element());
    const after = fieldsOf(element({ description: "same" }));
    expect(mergeFields(before, after, fieldsOf(element({ description: "same" }))).conflicts).toEqual([]);
    const untouched = mergeFields(before, after, fieldsOf(element()));
    expect(untouched).toMatchObject({ plan: ["description"], base: [], conflicts: [], edited: false });
  });

  it("reads an empty value and a missing one as the same", () => {
    const before = fieldsOf(element({ description: undefined }));
    const base = fieldsOf(element({ description: "" }));
    expect(mergeFields(before, fieldsOf(element({ description: undefined })), base).edited).toBe(false);
  });
});

describe("mergeStagedUpdate", () => {
  it("lands the plan's fields on the base's edit: the base's other fields and attributes stay", () => {
    const before = element();
    const after = element({ description: "plan", attributes: { priority: "high", owner: "web", horizon: "q3" } });
    const base = element({ attributes: { priority: "critical", owner: "web" } });
    const merge = mergeStagedUpdate(before, after, { ...after }, base);
    expect(merge).toMatchObject({ plan: ["attributes.horizon", "description"], base: ["attributes.priority"], conflicts: [] });
    expect(merge.data).toMatchObject({ description: "plan", attributes: { priority: "critical", owner: "web", horizon: "q3" } });
  });

  it("removes an attribute the plan removed and keeps the base's other edits", () => {
    const before = element();
    const after = element({ attributes: { priority: "high" } });
    const base = element({ description: "base wording" });
    const merge = mergeStagedUpdate(before, after, { ...after }, base);
    expect(merge.data!.attributes).toEqual({ priority: "high" });
    // The base's description is not assigned over.
    expect("description" in merge.data!).toBe(false);
    expect(merge.base).toEqual(["description"]);
  });

  it("gives no data when nothing was edited, so the snapshot lands whole as before", () => {
    const before = element();
    const after = element({ description: "plan" });
    const merge = mergeStagedUpdate(before, after, { ...after }, element());
    expect(merge).toMatchObject({ edited: false, conflicts: [] });
    expect(merge.data).toBeUndefined();
  });

  it("gives no data on a conflict, naming the field", () => {
    const merge = mergeStagedUpdate(element(), element({ name: "plan" }), element({ name: "plan" }), element({ name: "base" }));
    expect(merge.conflicts).toEqual(["name"]);
    expect(merge.data).toBeUndefined();
  });

  it("treats the source reference as one field: the base's stays, or both changing it conflicts", () => {
    const before = element({ source_reference: reference("a.ts") });
    const baseOnly = mergeStagedUpdate(before, element({ source_reference: reference("a.ts"), description: "plan" }), element({ description: "plan" }), element({
      source_reference: reference("moved.ts"),
    }));
    expect(baseOnly).toMatchObject({ base: ["source_reference"], keepSourceReference: true, conflicts: [] });
    expect("source_reference" in baseOnly.data!).toBe(false);

    const both = mergeStagedUpdate(before, element({ source_reference: reference("plan.ts") }), element(), element({ source_reference: reference("moved.ts") }));
    expect(both.conflicts).toEqual(["source_reference"]);
  });

  it("reads a snapshot that says nothing about the source reference as leaving the element's own", () => {
    const before = element({ source_reference: reference("a.ts") });
    const after = element({ description: "plan" });
    const merge = mergeStagedUpdate(before, after, { ...after }, element({ source_reference: reference("moved.ts") }));
    expect(merge.conflicts).toEqual([]);
    expect(merge.plan).toEqual(["description"]);
  });

  it("treats the references and relationships a snapshot carries as fields", () => {
    const before = element({ references: [] });
    const after = element({ references: [{ target: "x" }] });
    const base = element({ references: [{ target: "y" }] });
    expect(mergeStagedUpdate(before, after, { ...after }, base).conflicts).toEqual(["references"]);
  });
});

describe("landingMerges", () => {
  const update = (before: Record<string, unknown>, after: Record<string, unknown>, sequenceNumber: number): Change & { sequenceNumber: number } => ({
    type: "update",
    elementId: ID,
    layerName: "motivation",
    before,
    after,
    sequenceNumber,
  });

  it("reports only the updates that met an edited element, and nothing for an element it has no record of", () => {
    const changes = [update(element(), element({ description: "plan" }), 0)];
    expect(landingMerges(changes, () => element())).toEqual([]);
    expect(landingMerges(changes, () => undefined)).toEqual([]);
    const merges = landingMerges(changes, () => element({ name: "base" }));
    expect(merges).toMatchObject([{ elementId: ID, plan: ["description"], base: ["name"], conflicts: [] }]);
    expect(landingConflicts(merges)).toEqual([]);
  });

  it("lands an update that records no before whole, as before", () => {
    const changes: Change[] = [{ type: "update", elementId: ID, layerName: "motivation", after: element({ description: "plan" }) }];
    expect(landingMerges(changes, () => element({ description: "base" }))).toEqual([]);
  });

  it("reads several updates to one element in order, each against what the one before leaves", () => {
    // The first update changes the description; the second changes it again from there.
    const first = update(element(), element({ description: "one" }), 0);
    const second = update(element({ description: "one" }), element({ description: "two" }), 1);
    // The base edited the name only: no conflict, and the second update is read against the first's result.
    const merges = landingMerges([first, second], () => element({ name: "base" }));
    expect(landingConflicts(merges)).toEqual([]);
    expect(merges).toHaveLength(2);
    // The base edited the description: the first conflicts.
    expect(landingConflicts(landingMerges([first, second], () => element({ description: "base" })))).toMatchObject([
      { conflicts: ["description"] },
    ]);
  });

  it("reads an update after an add the base already has against the base's element, and after a new add against nothing", () => {
    const add: Change & { sequenceNumber: number } = { type: "add", elementId: ID, layerName: "motivation", after: element(), sequenceNumber: 0 };
    const change = update(element(), element({ description: "plan" }), 1);
    // The base has the element, so the add is skipped when it lands and the update merges onto the base's.
    expect(landingConflicts(landingMerges([add, change], () => element({ description: "base" })))).toMatchObject([
      { conflicts: ["description"] },
    ]);
    // The base has no such element: the add creates it, and there is nothing to merge against.
    expect(landingMerges([add, change], () => undefined)).toEqual([]);
  });

  it("names every element and field in the refusal", () => {
    const merges = landingMerges([update(element(), element({ description: "plan", name: "plan" }), 0)], () =>
      element({ description: "base", name: "base" })
    );
    const message = conflictMessage(landingConflicts(merges));
    expect(message).toContain(ID);
    expect(message).toContain("'description', 'name'");
    expect(message).toContain("Nothing was landed");
  });
});
