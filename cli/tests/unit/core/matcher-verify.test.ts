/**
 * changeset_verify pairs through the one matcher (#2351): against the code, a route is looked up by
 * its route key (#2274), every location of an element is tried and an update's base locations count
 * (#2159); against an as-built, route symbols pair whatever their parameter names.
 */
import { describe, expect, it } from "bun:test";
import { findSymbol } from "../../../src/analyzers/call-path.js";
import type { CardGraph } from "../../../src/analyzers/cards/types.js";
import { verifyAgainstCode, type CodeProbe } from "../../../src/core/code-evidence.js";
import { matchPlannedElements } from "../../../src/core/changeset-matching.js";
import { verifyChangeset } from "../../../src/core/changeset-verify.js";
import type { BuiltSide, Plan, PlannedElementChange, VerifyElement } from "../../../src/core/changeset-verify.js";

/** A fake graph's files say nothing of a symbol it lacks. */
const lacks = () => ({ state: "lacks" as const });

const ROUTE_FILE = "apps/worker/src/routes/generate.ts";

/** A graph holding one route, served by a handler in ROUTE_FILE, registered from another file. */
function routeGraph(routeName: string, routeFile: string, handlerFile: string): CardGraph {
  return {
    project: "p",
    async search() {
      return [];
    },
    async snippet() {
      return null;
    },
    async rows(cypher) {
      if (cypher.startsWith("MATCH (n:Route)")) return [[`p.${routeName}`, routeFile, routeName, 4, 4]];
      if (cypher.includes("[:HANDLES]")) return [[`p.${routeName}`, handlerFile]];
      return [];
    },
  };
}

describe("findSymbol looks a route up by its route key (#2274)", () => {
  it("finds a parameterized route the plan spells with {}", async () => {
    const g = routeGraph("__route__POST__/api/boards/{}/generate", "apps/worker/src/index.ts", ROUTE_FILE);
    const hit = await findSymbol(g, { file: ROUTE_FILE, symbol: "POST /api/boards/{}/generate" });
    expect(hit.exact).toEqual({ file: ROUTE_FILE, symbol: "POST /api/boards/{}/generate", line: null });
  });

  it("finds it spelled :boardId in the code and {boardId} in the plan", async () => {
    const g = routeGraph("__route__POST__/api/boards/:boardId/generate", ROUTE_FILE, ROUTE_FILE);
    const hit = await findSymbol(g, { file: ROUTE_FILE, symbol: "POST /api/boards/{boardId}/generate" });
    expect(hit.exact?.line).toBe(4);
  });

  it("finds a route read without its router's prefix (#2159)", async () => {
    const g = routeGraph("__route__GET__/review-value", "app/routes.py", "app/routes.py");
    const at = { file: "app/routes.py", symbol: "GET /api/review-value" };
    expect((await findSymbol(g, at)).exact).toBeNull();
    expect((await findSymbol(routeGraph("__route__GET__/review-value", "app/routes.py", "app/routes.py"), at, { prefixesOf: () => ["/api"] })).exact).not.toBeNull();
  });

  it("says elsewhere when only another file serves the route", async () => {
    const g = routeGraph("__route__GET__/x", "src/other.ts", "src/other.ts");
    expect(await findSymbol(g, { file: "src/mine.ts", symbol: "GET /x" })).toEqual({ exact: null, elsewhere: ["src/other.ts#GET /x"] });
  });
});

const planned = (id: string, op: PlannedElementChange["op"], locations: Array<{ file: string; symbol?: string }>): PlannedElementChange => {
  const [layer, type] = id.split(".");
  return { id, layer, type, name: id, attributes: {}, op, ...(locations.length ? { sourceReference: { provenance: "manual", locations } } : {}) } as PlannedElementChange;
};

/** A probe whose code has the given `file#symbol`s, and calls between them. */
function probe(present: string[], calls: Array<[string, string]> = []): CodeProbe {
  const has = new Set(present);
  return {
    inFile: lacks,
    async symbols(sites) {
      return sites.map((s) => ({ exact: has.has(`${s.file}#${s.symbol}`) ? { ...s, line: 1 } : null, elsewhere: [] }));
    },
    async paths(pairs) {
      return pairs.map(({ from, to }) => (calls.some(([a, b]) => a === `${from.file}#${from.symbol}` && b === `${to.file}#${to.symbol}`) ? [`${from.file}#${from.symbol}`, `${to.file}#${to.symbol}`] : null));
    },
  };
}

describe("changeset_verify against the code reads every location, the base's too (#2159)", () => {
  it("finds an element by its second location", async () => {
    const plan: Plan = { label: "p", elements: [planned("api.operation.get-review-value", "add", [{ file: "app/routes.py", symbol: "GET /api/review-value" }, { file: "app/routes.py", symbol: "get_review_value" }])], relationships: [], notes: [] };
    const report = await verifyAgainstCode(plan, probe(["app/routes.py#get_review_value"]));
    expect(report.elements).toMatchObject([{ found: "found", site: { symbol: "get_review_value" } }]);
  });

  it("finds an update whose change names no source by its base's location", async () => {
    const plan: Plan = { label: "p", elements: [planned("application.applicationfunction.f", "update", [])], relationships: [], notes: [] };
    const base: VerifyElement = { id: "application.applicationfunction.f", layer: "application", type: "applicationfunction", name: "f", attributes: {}, sourceReference: { provenance: "extracted", locations: [{ file: "src/f.ts", symbol: "f" }] } };
    const report = await verifyAgainstCode(plan, probe(["src/f.ts#f"]), { lookup: (id) => (id === base.id ? base : undefined) });
    expect(report.elements).toMatchObject([{ planned: base.id, found: "found" }]);
    expect(report.elementsNotChecked).toEqual([]);
  });

  it("finds a link's call through the target's second location, and an end the plan doesn't change", async () => {
    const source: VerifyElement = { id: "application.applicationfunction.initialize-schema", layer: "application", type: "applicationfunction", name: "s", attributes: {}, sourceReference: { provenance: "extracted", locations: [{ file: "db.py", symbol: "_initialize_schema" }] } };
    const target: VerifyElement = {
      id: "application.applicationfunction.execute-sql-with-retry",
      layer: "application",
      type: "applicationfunction",
      name: "t",
      attributes: {},
      sourceReference: { provenance: "extracted", locations: [{ file: "db.py", symbol: "DatabaseManager.execute_update" }, { file: "db.py", symbol: "_run_with_lock_retry" }] },
    };
    const plan: Plan = { label: "p", elements: [], relationships: [{ source: source.id, predicate: "depends-on", target: target.id, op: "add" }], notes: [] };
    const lookup = (id: string) => [source, target].find((e) => e.id === id);
    const report = await verifyAgainstCode(plan, probe([], [["db.py#_initialize_schema", "db.py#_run_with_lock_retry"]]), { lookup });
    expect(report.relationships).toMatchObject([{ reach: "direct" }]);
  });
});

describe("changeset_verify against an as-built pairs route symbols whatever their parameter names (#2274)", () => {
  it("pairs {boardId} with {} as the same source symbol, exactly", () => {
    const plan: Plan = { label: "p", elements: [planned("api.operation.post-generate", "add", [{ file: ROUTE_FILE, symbol: "POST /api/boards/{boardId}/generate" }])], relationships: [], notes: [] };
    const builtElement = { id: "api.operation.post-api-boards-board-id-generate", layer: "api", type: "operation", name: "POST /api/boards/{param}/generate", attributes: {}, sourceReference: { provenance: "extracted", locations: [{ file: ROUTE_FILE, symbol: "POST /api/boards/{}/generate" }] }, change: "added" };
    const built = { label: "b", kind: "changeset", elements: [builtElement], relationships: [], changedElements: [builtElement], changedRelationships: [], notes: [] } as unknown as BuiltSide;
    const pair = matchPlannedElements(plan, built).pairs.get("api.operation.post-generate");
    expect(pair).toMatchObject({ built: "api.operation.post-api-boards-board-id-generate", match: "exact", bySource: true });
  });
});

describe("changeset_verify against the code reads test sketches the way codebase_verify does (#2103, #2245)", () => {
  const sketch = (id: string, file: string, symbol: string) => planned(id.replace(/^/, "testing.testcasesketch."), "add", [{ file, symbol }]);

  it("looks a Python test sketch up as a symbol, as for any element", async () => {
    const plan: Plan = { label: "p", elements: [sketch("t", "tests/test_x.py", "TestX.test_y")], relationships: [], notes: [] };
    const report = await verifyAgainstCode(plan, probe(["tests/test_x.py#TestX.test_y"]));
    expect(report.elements).toMatchObject([{ found: "found" }]);
    expect(report.elementsNotChecked).toEqual([]);
  });

  it("finds a JS sketch by a title under suites, a describe block, and an each-template", async () => {
    const titles = { "a.test.ts": { cases: ["suite (#1) > keeps roots clear", "Drawer open state > closes"], suites: ["suite (#1)", "Drawer open state"] } };
    const plan: Plan = {
      label: "p",
      elements: [sketch("a", "a.test.ts", "keeps roots clear"), sketch("b", "a.test.ts", "suite (#1)"), sketch("c", "a.test.ts", "%s open state > closes"), sketch("d", "a.test.ts", "gone")],
      relationships: [],
      notes: [],
    };
    const report = await verifyAgainstCode(plan, { ...probe([]), testTitles: async () => titles });
    expect(report.elements.map((e) => e.found)).toEqual(["found", "found", "found"]);
    expect(report.elementsNotChecked.map((e) => e.planned)).toEqual(["testing.testcasesketch.d"]);
  });
});

describe("changeset_verify against an as-built: a sketch paired by its test file alone (#2245)", () => {
  it("offers no rename and no source reference to copy, and reports the match as probable", () => {
    const file = "src/page.test.ts";
    const plan: Plan = {
      label: "p",
      elements: [{ ...planned("testing.testcasesketch.both-blocks", "add", [{ file, symbol: "both describe blocks" }]), name: "both blocks" }],
      relationships: [],
      notes: [],
      baseElementIds: [],
    };
    const case1: VerifyElement = {
      id: "testing.testcasesketch.one-case",
      layer: "testing",
      type: "testcasesketch",
      name: "block > the one case",
      attributes: {},
      sourceReference: { provenance: "extracted", locations: [{ file, symbol: "block > the one case" }] },
    };
    const report = verifyChangeset(plan, { label: "b", kind: "changeset", elements: [case1], relationships: [], changedElements: [case1], notes: [] });
    expect(report.elements.matched).toMatchObject([{ planned: "testing.testcasesketch.both-blocks", match: "probable", fileOnly: true }]);
    expect(report.elements.divergent).toEqual([]);
    expect(report.sourceReferences?.missing ?? []).toEqual([]);
  });
});
