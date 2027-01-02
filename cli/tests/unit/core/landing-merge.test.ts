/**
 * Landing a staged update on an element the base edited since (#2072): three-way, field by field.
 * `before` is the common ancestor, `after` the plan's side, the base element the other.
 */
import { describe, expect, it } from "bun:test";
import {
  changesKeepingBase,
  conflictMessage,
  fieldsOf,
  landingConflicts,
  landingMerges,
  mergeFields,
  mergeStagedUpdate,
} from "../../../src/core/landing-merge.js";
import { foldUpdate } from "../../../src/core/staged-snapshot-fold.js";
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
    const after = element({ description: "plan", attributes: { priority: "high", owner: "web", horizon: "q3" } });
    const merge = mergeStagedUpdate(element(), after, element({ attributes: { priority: "critical", owner: "web" } }));
    expect(merge).toMatchObject({ plan: ["attributes.horizon", "description"], base: ["attributes.priority"], conflicts: [] });
    expect(merge.record).toEqual(element({ description: "plan", attributes: { priority: "critical", owner: "web", horizon: "q3" } }));
    expect(merge.kept).toEqual([{ field: "attributes.priority", base: "critical", plan: "high" }]);
  });

  it("removes an attribute the plan removed and keeps the base's other edits", () => {
    const gaps = [{ predicate: "realizes", reason: "none" }];
    const before = element({ accepted_gaps: gaps });
    const after = element({ attributes: { priority: "high" } });
    delete after.description;
    const merge = mergeStagedUpdate(before, after, element({ name: "base", accepted_gaps: gaps }));
    expect(merge.record).toEqual({ ...after, name: "base" });
    expect(merge.base).toEqual(["name"]);
  });

  it("lands the snapshot whole where the base edited nothing", () => {
    const after = element({ description: "plan" });
    const merge = mergeStagedUpdate(element(), after, element());
    expect(merge).toMatchObject({ edited: false, conflicts: [], kept: [] });
    expect(merge.record).toEqual(after);
  });

  it("has the plan's value for a field in conflict, which the landing refuses", () => {
    const merge = mergeStagedUpdate(element(), element({ name: "plan" }), element({ name: "base" }));
    expect(merge.conflicts).toEqual(["name"]);
    expect(merge.record.name).toBe("plan");
  });

  it("treats the source reference as one field: the base's stays, or both changing it conflicts", () => {
    const before = element({ source_reference: reference("a.ts") });
    const base = element({ source_reference: reference("moved.ts") });
    const baseOnly = mergeStagedUpdate(before, element({ source_reference: reference("a.ts"), description: "plan" }), base);
    expect(baseOnly).toMatchObject({ base: ["source_reference"], conflicts: [] });
    expect(baseOnly.record.source_reference).toEqual(reference("moved.ts"));
    expect(mergeStagedUpdate(before, element({ source_reference: reference("plan.ts") }), base).conflicts).toEqual(["source_reference"]);
    expect("source_reference" in mergeStagedUpdate(before, element({ source_reference: null }), before).record).toBe(false);
  });

  it("reads a snapshot that says nothing about the source reference as leaving the element's own", () => {
    const after = element({ description: "plan" });
    delete after.name;
    const merge = mergeStagedUpdate(element({ source_reference: reference("a.ts") }), after, element({ name: "base", source_reference: reference("moved.ts") }));
    expect(merge.conflicts).toEqual([]);
    expect(merge.plan).toEqual(["description"]);
    expect(merge.record).toMatchObject({ name: "base", source_reference: reference("moved.ts") });
  });

  it("treats the references and relationships a snapshot carries as fields", () => {
    const [before, after, base] = [[], [{ target: "x" }], [{ target: "y" }]].map((references) => element({ references }));
    expect(mergeStagedUpdate(before, after, base).conflicts).toEqual(["references"]);
  });

  it("lands an update that records no before whole", () => {
    const after = element({ attributes: { priority: "high" } });
    const merge = mergeStagedUpdate(undefined, after, element({ description: "base", source_reference: reference("a.ts") }));
    expect(merge).toMatchObject({ edited: false, base: [], conflicts: [] });
    expect(merge.record).toEqual({ ...after, source_reference: reference("a.ts") });
  });
});

describe("foldUpdate", () => {
  const staged = { before: element(), after: element({ name: "plan" }) };
  const seen = element({ name: "plan", description: "base", attributes: { priority: "low", owner: "web" } });

  it("keeps what the update only saw out of the plan's change", () => {
    const folded = foldUpdate(staged, { before: seen, after: { ...seen, name: "plan again" } });
    expect(folded).toEqual({ before: element(), after: element({ name: "plan again" }), rebased: [] });
  });

  it("reads a field set back to the value first found, over a newer one, as changed from the newer one", () => {
    const folded = foldUpdate(staged, { before: seen, after: { ...seen, description: element().description } });
    expect(folded).toEqual({
      before: element({ description: "base" }),
      after: element({ name: "plan" }),
      rebased: [{ field: "description", base: "base" }],
    });
  });

  it("leaves a field the plan itself changed and sets back as untouched", () => {
    const folded = foldUpdate(staged, { before: seen, after: { ...seen, name: element().name } });
    expect(folded).toEqual({ before: element(), after: element(), rebased: [] });
  });

  it("removes a cleared attribute and nothing else", () => {
    const folded = foldUpdate(staged, { before: seen, after: { ...seen, attributes: { priority: "low" } } });
    expect(folded.after).toEqual(element({ name: "plan", attributes: { priority: "high" } }));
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

  it("reports only the updates that met an edited element, or one the base no longer has", () => {
    const changes = [update(element(), element({ description: "plan" }), 0)];
    expect(landingMerges(changes, () => element())).toEqual([]);
    expect(landingMerges(changes, () => undefined)).toMatchObject([{ elementId: ID, unclear: expect.stringContaining("the base no longer has it") }]);
    const merges = landingMerges(changes, () => element({ name: "base" }));
    expect(merges).toMatchObject([{ elementId: ID, plan: ["description"], base: ["name"], conflicts: [] }]);
    expect(landingConflicts(merges)).toEqual([]);
  });

  it("lands an update that records no before whole, as before", () => {
    const changes: Change[] = [{ type: "update", elementId: ID, layerName: "motivation", after: element({ description: "plan" }) }];
    expect(landingMerges(changes, () => element({ description: "base" }))).toEqual([]);
  });

  it("reads several updates an older version stacked on one element as the one they amount to", () => {
    // The first update changes the description; the second changes it again from there.
    const first = update(element(), element({ description: "one" }), 0);
    const second = update(element({ description: "one" }), element({ description: "two" }), 1);
    // The base edited the name only: no conflict.
    const merges = landingMerges([first, second], () => element({ name: "base" }));
    expect(landingConflicts(merges)).toEqual([]);
    expect(merges).toMatchObject([{ plan: ["description"], base: ["name"], sequence: 0 }]);
    // The base edited the description: the first conflicts.
    expect(landingConflicts(landingMerges([first, second], () => element({ description: "base" })))).toMatchObject([
      { conflicts: ["description"] },
    ]);
  });

  it("refuses a field a later stacked update changes over the base's, as it does once the two are folded (#2765)", () => {
    const first = update(element(), element({ name: "plan" }), 0);
    const second = update(element({ name: "plan", description: "base" }), element({ name: "plan", description: "plan" }), 1);
    const merges = landingMerges([first, second], () => element({ description: "base" }));
    expect(merges).toMatchObject([{ plan: ["name"], conflicts: ["description"] }]);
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

  it("refuses an older version's update whose two sides are different elements, once the base edited the one there (#2775)", () => {
    const made = (day: number) => ({ metadata: { created_at: `2026-01-0${day}T00:00:00Z` } });
    const replaces = update(element(made(1)), element({ ...made(2), name: "taker" }), 0);
    const [merge] = landingConflicts(landingMerges([replaces], () => element({ ...made(1), description: "base" }), "keep-base"));
    expect(merge.conflicts).toEqual(["description", "name"]);
    expect(merge.unclear).toContain('with "taker"');
    // Nothing of the base's to lose: it lands.
    expect(landingMerges([replaces], () => element(made(1)))).toEqual([]);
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

describe("keeping the base across several updates of one element (#2337)", () => {
  it("records the updates an older version stacked as one, without the plan's value", () => {
    const element = (description: string, size: string) => ({ id: "x", type: "feature", name: "X", description, attributes: { size } });
    const { changes } = changesKeepingBase(
      [
        { type: "update", layerName: "product", elementId: "x", sequenceNumber: 0, before: element("old", "s"), after: element("planned", "s") },
        { type: "update", layerName: "product", elementId: "x", sequenceNumber: 1, before: element("planned", "s"), after: element("planned", "m") },
      ] as any,
      () => element("built", "s")
    );
    expect(changes.map((c: any) => [c.before.description, c.after.description, c.after.attributes.size])).toEqual([
      ["built", "built", "m"],
    ]);
  });
});
