/**
 * Why a code edge becomes no relationship (withheld-core.ts): the catalog triples between two
 * element types that the edge mapping does not produce, with what the mapping lacks. Evidence
 * only: nothing here changes a mapping.
 */
import { describe, expect, it } from "bun:test";
import type { Catalog, Triple } from "../../../scripts/assess-eval/catalog.js";
import type { Claims, CodeGraph } from "../../../scripts/assess-eval/code-graph.js";
import type { El } from "../../../scripts/assess-eval/model.js";
import {
  explainWithheld,
  unmatchedGroups
} from "../../../scripts/assess-eval/withheld-core.js";
import type { AnalyzerEdgeMapping } from "../../../src/analyzers/types.js";

const triple = (source: string, predicate: string, destination: string): Triple => ({
  id: `${source}.${predicate}.${destination}`,
  source,
  predicate,
  destination
});

function catalogOf(triples: Triple[], mappings: AnalyzerEdgeMapping[]): Catalog {
  const byId = new Map(triples.map((t) => [t.id, t]));
  const byTypePair = new Map<string, Triple[]>();
  for (const t of triples) {
    const key = `${t.source}|${t.destination}`;
    byTypePair.set(key, [...(byTypePair.get(key) ?? []), t]);
  }
  return {
    specVersion: "test",
    layers: [],
    nodeTypes: [],
    triples,
    byId,
    byTypePair,
    edgeMappings: mappings,
    reachable: new Map()
  };
}

const mapping = (
  cbm_edge: string,
  predicates: unknown[],
  conditions: Record<string, unknown> = {}
): AnalyzerEdgeMapping =>
  ({
    cbm_edge,
    usage: "verification_and_mapping",
    conditions: { predicates, ...conditions }
  }) as unknown as AnalyzerEdgeMapping;

const VIEW = "ux.view";
const DATA = "ux.dataconfig";
const SVC = "application.applicationservice";
const IFACE = "application.applicationinterface";

describe("explainWithheld", () => {
  it("names a triple whose predicate no preference lists, with a narrowed suggestion", () => {
    const catalog = catalogOf([triple(VIEW, "binds-to", DATA)], []);
    const calls = mapping("CALLS", ["uses", "depends-on"]);
    const [w] = explainWithheld(calls, VIEW, DATA, catalog);
    expect(w.reason).toBe("predicate-not-listed");
    expect(w.inverted).toBe(false);
    expect(w.suggestedPreference).toEqual({
      predicate: "binds-to",
      invert: false,
      from_types: [VIEW],
      to_types: [DATA]
    });
  });

  it("reads a triple that runs against the edge as needing an inverted preference", () => {
    const catalog = catalogOf([triple(IFACE, "serves", SVC)], []);
    const calls = mapping("CALLS", ["serves"]);
    const [w] = explainWithheld(calls, SVC, IFACE, catalog);
    expect(w.inverted).toBe(true);
    expect(w.reason).toBe("listed-other-direction");
    expect(w.suggestedPreference.invert).toBe(true);
  });

  it("says when the preference exists but is scoped to other types", () => {
    const catalog = catalogOf([triple(SVC, "depends-on", SVC)], []);
    const m = mapping("USAGE", [
      { predicate: "depends-on", from_types: ["testing.testcasesketch"] }
    ]);
    expect(explainWithheld(m, SVC, SVC, catalog)[0].reason).toBe(
      "preference-types"
    );
  });

  it("says when the mapping's own types exclude the pair", () => {
    const catalog = catalogOf([triple(SVC, "depends-on", SVC)], []);
    const m = mapping("USAGE", ["depends-on"], { to_types: ["application.dataobject"] });
    expect(explainWithheld(m, SVC, SVC, catalog)[0].reason).toBe("mapping-types");
  });

  it("says when only an edge resolved a given way would be mapped", () => {
    const catalog = catalogOf([triple(VIEW, "composes", DATA)], []);
    const m = mapping("CALLS", [{ predicate: "composes", strategy: "^lsp_ts_jsx" }]);
    expect(explainWithheld(m, VIEW, DATA, catalog)[0].reason).toBe(
      "needs-resolution-strategy"
    );
  });

  it("lists nothing for a triple the mapping produces", () => {
    const catalog = catalogOf([triple(VIEW, "uses", DATA)], []);
    expect(explainWithheld(mapping("CALLS", ["uses"]), VIEW, DATA, catalog)).toEqual([]);
  });
});

describe("unmatchedGroups", () => {
  const el = (type: string, name: string): El => ({
    id: `${type}.${name}`,
    type,
    layer: type.split(".")[0],
    name,
    locations: []
  });
  const node = (qn: string, file: string) => ({ qn, name: qn, file, label: "Function" });

  it("groups edges by kind and element types, counting edges and element pairs", () => {
    const view = el(VIEW, "a-view");
    const cfg1 = el(DATA, "use-one");
    const cfg2 = el(DATA, "use-two");
    const nodes = ["v1", "v2", "c1", "c2"].map((q) => node(q, q.startsWith("v") ? "ui.tsx" : "hooks.ts"));
    const graph = {
      project: "t",
      nodes: new Map(nodes.map((n) => [n.qn, n])),
      edges: [
        { type: "CALLS", from: "v1", to: "c1" },
        { type: "CALLS", from: "v2", to: "c1" },
        { type: "CALLS", from: "v1", to: "c2" }
      ],
      byFile: new Map(),
      out: new Map(),
      in: new Map()
    } as CodeGraph;
    const claims: Claims = {
      byNode: new Map([
        ["v1", [view]],
        ["v2", [view]],
        ["c1", [cfg1]],
        ["c2", [cfg2]]
      ]),
      byElement: new Map()
    };
    const catalog = catalogOf(
      [triple(VIEW, "binds-to", DATA)],
      [mapping("CALLS", ["uses"])]
    );
    const elements = new Map([view, cfg1, cfg2].map((e) => [e.id, e]));
    const [g, ...rest] = unmatchedGroups(graph, claims, catalog, elements);
    expect(rest).toEqual([]);
    expect(g.edgeType).toBe("CALLS");
    expect(g.fromType).toBe(VIEW);
    expect(g.toType).toBe(DATA);
    expect(g.edges).toBe(3);
    expect(g.pairs).toBe(2);
    expect(g.inOneFile).toBe(0);
    expect(g.withheld.map((w) => w.triple.id)).toEqual([`${VIEW}.binds-to.${DATA}`]);
    expect(g.examples).toHaveLength(2);
  });

  it("leaves out an edge the mapping does produce", () => {
    const a = el(SVC, "a");
    const b = el(SVC, "b");
    const graph = {
      project: "t",
      nodes: new Map([["x", node("x", "f.ts")], ["y", node("y", "f.ts")]]),
      edges: [{ type: "CALLS", from: "x", to: "y" }],
      byFile: new Map(),
      out: new Map(),
      in: new Map()
    } as CodeGraph;
    const claims: Claims = {
      byNode: new Map([["x", [a]], ["y", [b]]]),
      byElement: new Map()
    };
    const catalog = catalogOf([triple(SVC, "depends-on", SVC)], [mapping("CALLS", ["depends-on"])]);
    expect(unmatchedGroups(graph, claims, catalog, new Map([a, b].map((e) => [e.id, e])))).toEqual([]);
  });
});
