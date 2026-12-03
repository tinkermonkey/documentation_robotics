/**
 * The spec mapping engine on large graphs (#1399): C4 over a synthetic model sized past the
 * biggest real ones, and over real models when their roots are named in DR_MAPPING_PERF_MODELS
 * (comma-separated paths to project roots, for example the heimdall, stagecraft and viewer
 * checkouts). The budget is generous: the check is that it doesn't go quadratic.
 */

import { describe, test, expect } from "bun:test";
import { Model } from "../../src/core/model.js";
import { applyMapping, graphFromDrModel, graphFromDrPayload, loadMapping, type DrPayload } from "../../src/mapping/index.js";

const BUDGET_MS = 2000;

/** A small seeded generator, so the graph is the same on every run. */
function rng(seed: number) {
  let s = seed;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

function syntheticModel(nodeCount: number, linkCount: number): DrPayload {
  const random = rng(7);
  const kinds: Array<[string, string, Record<string, unknown>]> = [
    ["application", "applicationcomponent", { type: "internal" }],
    ["application", "applicationservice", { serviceType: "synchronous" }],
    ["ux", "view", {}],
    ["api", "operation", {}],
    ["data-model", "objectschema", { type: "object" }],
    ["testing", "testcasesketch", { status: "automated" }],
    ["product", "persona", {}],
    ["business", "businessrole", {}],
    ["product", "feature", {}],
    ["security", "actor", { type: "human" }],
  ];
  const predicates = ["composes", "realizes", "serves", "uses", "accesses", "tests", "references", "depends-on"];
  const nodes = Array.from({ length: nodeCount }, (_, i) => {
    const [layer_id, type, attributes] = kinds[i % kinds.length]!;
    return { id: `uuid-${i}`, type, layer_id, name: `Element ${i}`, attributes };
  });
  const links = Array.from({ length: linkCount }, (_, i) => ({
    id: `link-${i}`,
    source: `uuid-${Math.floor(random() * nodeCount)}`,
    target: `uuid-${Math.floor(random() * nodeCount)}`,
    type: predicates[Math.floor(random() * predicates.length)]!,
  }));
  return { nodes, links };
}

describe("mapping engine performance", () => {
  test("C4 over a synthetic model of 5,000 nodes and 15,000 links", async () => {
    const mapping = await loadMapping("c4");
    const { graph } = graphFromDrPayload(syntheticModel(5000, 15000));
    const start = performance.now();
    const mapped = applyMapping(mapping, graph);
    const elapsed = performance.now() - start;
    expect(mapped.elements.length).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(BUDGET_MS);
  });

  const roots = (process.env.DR_MAPPING_PERF_MODELS ?? "").split(",").map((r) => r.trim()).filter(Boolean);
  for (const root of roots) {
    test(`C4 over the model at ${root}`, async () => {
      const mapping = await loadMapping("c4");
      const model = await Model.load(root);
      const { graph } = graphFromDrModel(model);
      const start = performance.now();
      const mapped = applyMapping(mapping, graph);
      const elapsed = performance.now() - start;
      console.log(`${root}: ${graph.nodes.length} nodes, ${graph.links.length} links, ${mapped.elements.length} elements in ${elapsed.toFixed(0)} ms`);
      expect(elapsed).toBeLessThan(BUDGET_MS);
    });
  }
});
