/**
 * changeset_verify maps a planned relationship's ends through the element pairing (#1995): a plan element the build named
 * another id (matched by its source file and symbol) does not make its relationships missing.
 */
import { describe, it, expect } from "bun:test";
import { Changeset, type Change } from "../../../src/core/changeset.js";
import { ChangesetGraph } from "../../../src/core/changeset-graph.js";
import type { Model } from "../../../src/core/model.js";
import { builtFromGraph, planFromChangeset, verifyChangeset, type BuiltSide } from "../../../src/core/changeset-verify.js";

const emptyModel = { getLayerNames: () => [], getBaseLayer: async () => undefined, relationships: { getAll: () => [] } } as unknown as Model;

function changeset(name: string, changes: Change[]): Changeset {
  return new Changeset({
    id: `${name}-id`,
    name,
    created: "2026-11-01T00:00:00Z",
    modified: "2026-11-01T00:00:00Z",
    status: "staged",
    baseSnapshot: "x",
    changes: changes.map((c, i) => ({ ...c, sequenceNumber: i })),
  });
}
function addEl(id: string, file: string | null, symbol?: string): Change {
  const [layer, type, ...rest] = id.split(".");
  return {
    type: "add",
    elementId: id,
    layerName: layer,
    after: {
      id,
      path: id,
      layer_id: layer,
      type,
      name: rest.join("."),
      attributes: {},
      ...(file ? { source_reference: { provenance: "extracted", locations: [{ file, ...(symbol ? { symbol } : {}) }] } } : {}),
    },
  };
}
function addRel(source: string, predicate: string, target: string): Change {
  return { type: "relationship-add", elementId: `${source}::${predicate}::${target}`, layerName: source.split(".")[0], after: { source, predicate, target, layer: source.split(".")[0] } };
}
async function asBuilt(changes: Change[]): Promise<BuiltSide> {
  return builtFromGraph(await ChangesetGraph.build(emptyModel, changeset("as-built", changes)));
}

const PLANNED = "application.applicationservice.graph-edge-reveal";
const BUILT = "application.applicationservice.page-route-reveal";
const MODULE = "application.applicationcomponent.heimdall-ui-library-module";

describe("verifyChangeset, a planned element the build named another id", () => {
  it("pairs the element by its source and does not report its relationship missing", async () => {
    const plan = planFromChangeset(
      changeset("plan", [addEl(PLANNED, "src/reveal.ts", "pageRouteReveal"), addEl(MODULE, "src/index.ts", "heimdallUiLibraryModule"), addRel(MODULE, "realizes", PLANNED)])
    );
    const built = await asBuilt([
      addEl(BUILT, "src/reveal.ts", "pageRouteReveal"),
      addEl(MODULE, "src/index.ts", "heimdallUiLibraryModule"),
      addRel(MODULE, "realizes", BUILT),
    ]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.missing).toEqual([]);
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.matched.length).toBe(1);
  });

  it("pairs a planned element with no source reference by its layer, type and name when the build named it the same", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(PLANNED, null), addEl(MODULE, null), addRel(MODULE, "realizes", PLANNED)]));
    const built = await asBuilt([addEl(PLANNED, "src/reveal.ts", "graphEdgeReveal"), addEl(MODULE, "src/index.ts", "m"), addRel(MODULE, "realizes", PLANNED)]);
    const report = verifyChangeset(plan, built);
    expect(report.relationships.missing).toEqual([]);
  });
});
