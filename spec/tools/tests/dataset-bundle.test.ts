/** A DR model as a Context Studio dataset bundle (#1609). */
import { afterAll, describe, expect, it } from "bun:test";
import path from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { buildDatasetBundle } from "../src/lib/dataset-bundle.js";
import { repoRoot } from "../src/lib/paths.js";

const spec = path.join(repoRoot(), "spec");
const roots: string[] = [];

function model(elements: Record<string, object[]>, relationships: object[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), "dr-model-"));
  roots.push(dir);
  mkdirSync(path.join(dir, "01_motivation"));
  mkdirSync(path.join(dir, "landings"));
  writeFileSync(path.join(dir, "manifest.yaml"), "project:\n  name: sample\n  version: 1.2.3\n");
  for (const [file, list] of Object.entries(elements)) {
    writeFileSync(path.join(dir, "01_motivation", `${file}.yaml`), list.map((e: any) => `${e.path}:\n${Object.entries(e).map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`).join("\n")}\n`).join(""));
  }
  // a landing record is not an element: it must be ignored
  writeFileSync(path.join(dir, "landings", "x.yaml"), "a:\n  path: nope\n");
  writeFileSync(path.join(dir, "relationships.yaml"), relationships.map((r: any) => `- source: ${JSON.stringify(r.source)}\n  target: ${JSON.stringify(r.target)}\n  predicate: ${r.predicate}\n`).join("") || "[]\n");
  return dir;
}
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

const goal = (name: string, extra: object = {}) => ({ path: `motivation.goal.${name}`, spec_node_id: "motivation.goal", name, description: `${name} goal`, layer_id: "motivation", ...extra });
const outcome = (name: string) => ({ path: `motivation.outcome.${name}`, spec_node_id: "motivation.outcome", name, layer_id: "motivation" });

describe("buildDatasetBundle", () => {
  it("carries the spec schema, the elements as individuals and the relationships by relationship type", () => {
    const dir = model({ goal: [goal("ship", { attributes: { priority: "high" } })], outcome: [outcome("done")] }, [{ source: "motivation.outcome.done", target: "motivation.goal.ship", predicate: "realizes" }]);
    const { bundle, skipped } = buildDatasetBundle(spec, dir, { dataset: "sample-model" });
    expect(skipped).toEqual([]);
    expect(bundle.version).toBe(3);
    expect(bundle.dataset).toEqual({ identifier: "sample-model", title: "Sample Model" });
    expect(bundle.classes.length).toBeGreaterThan(100);
    expect(bundle.revision.version).toBe("1.2.3");
    expect(bundle.individuals.map((i: any) => i.id)).toEqual(["motivation.goal.ship", "motivation.outcome.done"]);
    expect(bundle.individuals[0]).toMatchObject({
      classes: ["motivation_goal"],
      title: "ship",
      description: "ship goal",
      data: { attributes: { priority: "high" } },
      external_references: [{ source: "documentation_robotics", identifier: "motivation.goal.ship" }],
    });
    const [edge] = bundle.relationships;
    expect(edge).toMatchObject({ source: "motivation.outcome.done", target: "motivation.goal.ship", attributes: {} });
    expect(bundle.properties.find((p: any) => p.identifier === edge.property)).toMatchObject({ predicate: "realizes", domain: "motivation_outcome", range: "motivation_goal" });
  });

  it("lists what it leaves out and why", () => {
    const dir = model(
      { goal: [goal("a"), { ...goal("a"), path: "motivation.goal.a-again" }, { path: "motivation.widget.w", spec_node_id: "motivation.widget", name: "w" }, { path: "motivation.goal.noname", spec_node_id: "motivation.goal" }], outcome: [outcome("o")] },
      [
        { source: "motivation.goal.a", target: "motivation.goal.a", predicate: "composes" },
        { source: "motivation.goal.a", target: "@other/motivation.goal.x", predicate: "composes" },
        { source: "motivation.goal.a", target: "motivation.outcome.o", predicate: "no-such-predicate" },
      ],
    );
    const { bundle, skipped } = buildDatasetBundle(spec, dir, { dataset: "d" });
    expect(bundle.individuals.map((i: any) => i.id)).toEqual(["motivation.goal.a", "motivation.outcome.o"]);
    expect(bundle.relationships).toEqual([]);
    expect(skipped.map((s) => `${s.kind}: ${s.key}`)).toEqual([
      "element: motivation.goal.a-again",
      "element: motivation.widget.w",
      "element: motivation.goal.noname",
      "relationship: motivation.goal.a composes motivation.goal.a",
      "relationship: motivation.goal.a composes @other/motivation.goal.x",
      "relationship: motivation.goal.a no-such-predicate motivation.outcome.o",
    ]);
    expect(skipped[0].reason).toContain("already titled");
    expect(skipped[1].reason).toContain("no node type");
    expect(skipped[2].reason).toContain("missing name");
  });
});
