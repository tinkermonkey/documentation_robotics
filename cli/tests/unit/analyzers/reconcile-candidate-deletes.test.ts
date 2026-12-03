/**
 * A reconcile run proposes the drift codebase_verify reports on the same files (#1557): an
 * operation an API description no longer declares and a dependency its manifest no longer lists
 * are candidate deletes, with evidence, and a path item, the info block or the document of an API
 * description is never one (#1556). Nothing is staged: the agent decides.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_CALL_GATE } from "../../../src/analyzers/call-evidence.js";
import { extractionConfigFrom, type ExtractionGraph } from "../../../src/analyzers/cards/extract.js";
import { planElements } from "../../../src/analyzers/extraction-plan.js";
import { tier0RulesFrom } from "../../../src/analyzers/tier0-rules.js";
import type { AnalyzerHeuristic } from "../../../src/analyzers/types.js";

const CBM = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../../spec/dist/analyzers/cbm.json"), "utf-8"));
const CONFIG = extractionConfigFrom(tier0RulesFrom(CBM.heuristics.heuristics as AnalyzerHeuristic[]), Object.values(CBM.edges_by_type), Object.values(CBM.nodes_by_label), DEFAULT_CALL_GATE);

const SPEC = "docs/api-spec.yaml";
const element = (layer: string, type: string, name: string, file: string, symbol: string, attributes: Record<string, unknown> = {}) => ({
  id: `${layer}.${type}.${name}`,
  layer,
  type,
  name,
  status: "active",
  attributes,
  sourceReference: { provenance: "extracted", locations: [{ file, symbol }] },
});

const model = (...elements: ReturnType<typeof element>[]) => ({ elements: new Map(elements.map((e) => [e.id, e])), getRelationship: () => undefined }) as any;

const extraction = {
  analyzer: "cbm",
  project: "p",
  config: CONFIG,
  symbols: [],
  edges: [],
  fileSymbols: {},
  // The routes the graph has, the API description's among them: only /health is still declared.
  routes: ["GET /health"],
  summary: { cards: 0, decided: 0, rejected: 0, narrowed: 0, undecided: 0, no_source: 0 },
} as unknown as ExtractionGraph;

const changed = (...files: string[]) => ({ changed: new Set(files), deleted: new Map<string, string | null>() }) as any;

describe("candidate deletes for what extraction makes no element from", () => {
  const existing = model(
    element("api", "operation", "get-health", SPEC, "paths./health.get", { http_method: "GET", http_path: "/health" }),
    element("api", "operation", "list-projects", SPEC, "paths./projects.get", { http_method: "GET", http_path: "/projects" }),
    element("api", "pathitem", "health", SPEC, "paths./health"),
    element("api", "info", "info", SPEC, "info"),
    element("api", "openapidocument", "doc", SPEC, "openapi"),
    element("technology", "systemsoftware", "left-pad", "package.json", "dependencies.left-pad"),
    element("technology", "systemsoftware", "react", "package.json", "dependencies.react")
  );
  const fileText = (file: string) =>
    file === "package.json" ? JSON.stringify({ dependencies: { react: "^18" } }) : file === SPEC ? "openapi: 3.0.0\ninfo:\n  title: x\npaths:\n  /health: {}\n" : null;

  it("lists an operation the description no longer declares and a dependency the manifest no longer lists", () => {
    const plan = planElements(extraction, existing, { fileExists: () => true, fileText, changes: changed(SPEC, "package.json") });
    expect(plan.candidateDeletes.map((d) => [d.id, d.evidence])).toEqual([
      ["api.operation.list-projects", "symbol-missing"],
      ["technology.systemsoftware.left-pad", "symbol-missing"],
    ]);
    expect(plan.candidateDeletes[0].detail).toContain("doesn't declare GET /projects");
    expect(plan.candidateDeletes[1].detail).toContain("package.json doesn't list dependencies.left-pad");
  });

  it("judges only files the range changed", () => {
    const plan = planElements(extraction, existing, { fileExists: () => true, fileText, changes: changed("src/other.ts") });
    expect(plan.candidateDeletes).toEqual([]);
    // And says how many it didn't judge, so a quiet run isn't read as "in step".
    expect(plan.outsideRange).toBe(7);
    expect(planElements(extraction, existing, { fileExists: () => true, fileText, changes: changed(SPEC) }).outsideRange).toBe(2);
  });

  it("judges the whole model without a range", () => {
    const plan = planElements(extraction, existing, { fileExists: () => true, fileText });
    expect(plan.candidateDeletes.map((d) => d.id)).toEqual(["api.operation.list-projects", "technology.systemsoftware.left-pad"]);
  });
});
