/** The elements a staged link was made on (#2866): kept with the link, and out of what a landed part is known by. */
import { describe, expect, it } from "bun:test";
import { renumberDuplicateSequences, type StagedChange } from "../../../src/core/changeset.js";
import { landedChangeHash } from "../../../src/core/landed-part-records.js";
import { applyLinkChanges, madeOnEnds, misplacedLinks, stampLinkEnds } from "../../../src/core/link-ends.js";
import { rewriteStagedChangeset } from "../../../src/core/relationship-migration.js";
import { standInId } from "../../../src/utils/id-generator.js";

const [A, B] = ["product.feature.a", "product.feature.b"];
const element = (id: string, path: string) => ({ id, path, name: id, type: "feature" });
const link = (over: Partial<StagedChange> = {}): StagedChange => ({
  type: "relationship-add",
  elementId: `${A}::depends-on::${B}`,
  layerName: "product",
  after: { source: A, predicate: "depends-on", target: B, layer: "product" },
  timestamp: "2026-01-01T00:00:00.000Z",
  sequenceNumber: 0,
  ...over,
});
const madeOn = { source: { id: "one", name: "one" }, target: { id: "two", name: "two" } };
const model = (...elements: Array<ReturnType<typeof element>>) => ({
  getLayerNames: () => ["product"],
  getBaseLayer: async () => ({
    getElement: (id: string) => {
      const found = elements.find((e) => e.id === id || e.path === id);
      return found && { toJSON: () => found };
    },
  }),
  getBaseRelationships: () => [],
});

describe("the elements a staged link was made on", () => {
  it("are those at its ends, an end that is no element left out, and one said already kept", async () => {
    const [stamped] = await stampLinkEnds([link()], [], [], model(element("one", A)));
    expect(stamped.madeOn).toEqual({ source: madeOn.source });
    const [kept] = await stampLinkEnds([link({ madeOn: { source: madeOn.target } })], [], [], model(element("one", A), element("two", B)));
    expect(kept.madeOn).toEqual({ source: madeOn.target, target: madeOn.target });
  });

  it("are the same element under its stand-in id, and not told apart where nothing is recorded", () => {
    expect(madeOnEnds({ madeOn }, { source: { id: standInId("one", A), name: "one" } }, { source: A, target: B })).toBe(true);
    expect(madeOnEnds({}, madeOn, { source: A, target: B })).toBe(true);
    expect(madeOnEnds({ madeOn }, { source: { id: "three", name: "three" } }, { source: A, target: B })).toBe(false);
  });

  it("do not change what a landed part is known by", () => {
    expect(landedChangeHash(link({ madeOn }))).toBe(landedChangeHash(link()));
  });

  it("win over the copy of the same change an older version saved without them", () => {
    expect(renumberDuplicateSequences([link(), link({ madeOn })])).toEqual([link({ madeOn })]);
    const another = link({ timestamp: "2026-01-02T00:00:00.000Z" });
    expect(renumberDuplicateSequences([another, link({ madeOn })])).toHaveLength(2);
  });

  it("change sides when a spec upgrade turns the link round", () => {
    const table = { triples: { "product.feature.old.product.feature": { to: "product.feature.new.product.feature", swap: true, records: [] } }, predicateRenames: {} };
    const resolve = (id: string) => ({ specNodeId: "product.feature", canonicalId: id });
    const staged = link({ madeOn, elementId: `${A}::old::${B}`, after: { source: A, predicate: "old", target: B, layer: "product" } });
    const { changes } = rewriteStagedChangeset({ id: "plan", changes: [staged] }, { before: [], after: [] }, resolve as any, table as any);
    expect(changes[0]).toMatchObject({ after: { source: B, target: A }, madeOn: { source: madeOn.target, target: madeOn.source } });
  });

  it("are not asked of a plan that records none", async () => {
    expect(await misplacedLinks(model(element("three", A), element("two", B)), [link()])).toEqual([]);
    expect(await misplacedLinks(model(element("three", A), element("two", B)), [link({ madeOn })])).toHaveLength(1);
  });

  it("go with an element that is deleted", () => {
    const row = { source: A, predicate: "depends-on", target: B };
    expect(applyLinkChanges([row], [{ type: "delete", elementId: B, layerName: "product" }])).toEqual([]);
  });
});
