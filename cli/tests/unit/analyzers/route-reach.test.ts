/**
 * Route cards carry how the code graph reaches each Route (#2062): the edges into it by type and
 * from where. Only a route a handler serves carries the node mapping's suggestion; a route the code
 * only calls, or only names, is a card with its reach for the agent to read.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "fs";
import { readFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { collectExtraction, extractionConfigFrom, type ExtractionGraph } from "../../../src/analyzers/cards/extract.js";
import { describeRouteReach, routeReach, ROUTE_REACH_LISTED } from "../../../src/analyzers/cards/routes.js";
import { planElements } from "../../../src/analyzers/extraction-plan.js";
import { tier0RulesFrom } from "../../../src/analyzers/tier0-rules.js";
import type { CardGraph, GraphNode } from "../../../src/analyzers/cards/index.js";
import type { AnalyzerHeuristic } from "../../../src/analyzers/types.js";

const CBM = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../../spec/dist/analyzers/cbm.json"), "utf-8"));
const CONFIG = extractionConfigFrom(
  tier0RulesFrom(CBM.heuristics.heuristics as AnalyzerHeuristic[]),
  Object.values(CBM.edges_by_type),
  Object.values(CBM.nodes_by_label)
);

describe("routeReach", () => {
  it("counts the edges by type, HANDLES first, and lists where they come from", () => {
    const reach = routeReach([
      { edge: "HTTP_CALLS", from: "p.client.go.List", file: "client/client.go" },
      { edge: "HANDLES", from: "p.handler.go.list", file: "internal/handler.go" },
      { edge: "HTTP_CALLS", from: "p.client_test.go.TestList", file: "client/client_test.go" },
    ]);
    expect(reach.edges).toEqual({ HANDLES: 1, HTTP_CALLS: 2 });
    expect(reach.from.map((f) => `${f.edge} ${f.file}${f.test ? " test" : ""}`)).toEqual([
      "HANDLES internal/handler.go",
      "HTTP_CALLS client/client.go",
      "HTTP_CALLS client/client_test.go test",
    ]);
    expect(reach.testOnly).toBeUndefined();
  });

  it("says when every edge is from a test file, and lists only the first ones", () => {
    const many = Array.from({ length: ROUTE_REACH_LISTED + 3 }, (_, i) => ({ edge: "HTTP_CALLS", from: `t${i}`, file: `src/a${i}.test.ts` }));
    const reach = routeReach(many);
    expect(reach.testOnly).toBe(true);
    expect(reach.edges).toEqual({ HTTP_CALLS: ROUTE_REACH_LISTED + 3 });
    expect(reach.from).toHaveLength(ROUTE_REACH_LISTED);
  });

  it("describes a route no edge reaches as a string the graph holds", () => {
    expect(routeReach([]).edges).toEqual({});
    expect(describeRouteReach(routeReach([]))).toContain("No edge reaches this route");
    expect(describeRouteReach(routeReach([{ edge: "CALLS", from: "p.r.newRouter", file: "internal/http/server/routes.go" }]))).toBe(
      "Reached by CALLS 1, from internal/http/server/routes.go."
    );
  });

  it("keeps every file an edge comes from, and the reason counts the ones it does not name", () => {
    const edges = [
      ...Array.from({ length: ROUTE_REACH_LISTED }, (_, i) => ({ edge: "HTTP_CALLS", from: `p.client.go.Call${i}`, file: "client/client.go" })),
      { edge: "HTTP_CALLS", from: "p.ui.entry.go.Show", file: "internal/ui/entry.go" },
      { edge: "HTTP_CALLS", from: "p.a.go.A", file: "internal/a.go" },
      { edge: "HTTP_CALLS", from: "p.b.go.B", file: "internal/b.go" },
    ];
    const reach = routeReach(edges);
    expect(reach.from.map((f) => f.file)).not.toContain("internal/ui/entry.go");
    expect(reach.files).toEqual(["client/client.go", "internal/a.go", "internal/b.go", "internal/ui/entry.go"]);
    expect(describeRouteReach(reach)).toBe(
      "Reached by HTTP_CALLS 9, from client/client.go, internal/a.go, internal/b.go and 1 more file (reach.files lists them all)."
    );
  });
});

function graph(routes: GraphNode[], edges: Array<[string, string | null, string, string]>): CardGraph {
  return {
    project: "p",
    async search(label) {
      return label === "Route" ? routes : [];
    },
    async rows(cypher) {
      if (/MATCH \(r:Route\) RETURN r\.qualified_name, r\.name/.test(cypher)) return routes.map((r) => [r.qualified_name, r.name]);
      if (/HANDLES\]->\(x:Route\)/.test(cypher)) return edges.filter((e) => e[3] === "HANDLES").map(([from, , to]) => [from, to]);
      if (/-\[r\]->\(x:Route\)/.test(cypher)) return edges;
      return [];
    },
    async snippet() {
      return null;
    },
  };
}

const route = (method: string, path: string, file: string): GraphNode => ({
  label: "Route",
  name: `__route__${method}__${path}`,
  qualified_name: `__route__${method}__${path}`,
  file_path: file,
  method,
});

describe("Route cards and their reach in extraction (#2062)", () => {
  const routes = [
    route("GET", "/v1/feeds", ""), // served: a HANDLES edge
    route("POST", "/v1/users", ""), // the Go client calls it
    route("GET", "/api/bookmarks", "internal/integration/shiori.go"), // a file of its own, but only HTTP_CALLS reach it
    route("GET", "/owners", "src/server.ts"), // a file of its own, reached by a registration CALLS
    route("ANY", "/jaeger/ux/trace", ""), // no edge at all
  ];
  const edges: Array<[string, string | null, string, string]> = [
    ["p.internal.api.listFeeds", "internal/api/feed.go", "__route__GET__/v1/feeds", "HANDLES"],
    ["p.client.client.go.CreateUser", "client/client.go", "__route__POST__/v1/users", "CALLS"],
    ["p.internal.integration.shiori.Send", "internal/integration/shiori.go", "__route__GET__/api/bookmarks", "HTTP_CALLS"],
    ["p.src.server.register", "src/server.ts", "__route__GET__/owners", "CALLS"],
  ];

  it("gives every route its reach and suggests api.operation only for one the code serves", async () => {
    const extraction = await collectExtraction(graph(routes, edges), CONFIG, "cbm", { sourceRoot: mkdtempSync(join(tmpdir(), "dr-reach-")) });
    const by = new Map(extraction.symbols.map((s) => [s.card.name, s]));
    expect(by.get("__route__GET__/v1/feeds")?.reach?.edges).toEqual({ HANDLES: 1 });
    expect(by.get("__route__GET__/v1/feeds")?.tier0?.rule).toBe("node-mapping:Route");
    expect(by.get("__route__GET__/owners")?.tier0?.rule).toBe("node-mapping:Route");

    const client = by.get("__route__POST__/v1/users")!;
    expect(client.unhandled).toBe(true);
    expect(client.tier0).toBeNull();
    expect(client.reach?.from[0]).toEqual({ edge: "CALLS", symbol: "client.client.go.CreateUser", file: "client/client.go" });

    // A file of its own is no longer enough when only HTTP_CALLS reach the route.
    const outbound = by.get("__route__GET__/api/bookmarks")!;
    expect(outbound.unhandled).toBe(true);
    expect(outbound.tier0).toBeNull();
    expect(outbound.reach?.edges).toEqual({ HTTP_CALLS: 1 });

    expect(by.get("__route__ANY__/jaeger/ux/trace")?.reach?.edges).toEqual({});
  });

  it("puts the reach on the card, and the unhandled card's reason says which edges reach it", async () => {
    const extraction = await collectExtraction(graph(routes, edges), CONFIG, "cbm", { sourceRoot: mkdtempSync(join(tmpdir(), "dr-reach-")) });
    const existing = { elements: new Map(), getRelationship: () => undefined } as any;
    const plan = planElements(extraction as ExtractionGraph, existing, { fileExists: () => true });
    const card = plan.undecided.find((c) => c.symbol === "GET /api/bookmarks")!;
    expect(card.kind).toBe("unhandled-route");
    expect(card.suggestion).toBeUndefined();
    expect(card.reach?.edges).toEqual({ HTTP_CALLS: 1 });
    expect(card.reason).toContain("Reached by HTTP_CALLS 1, from internal/integration/shiori.go.");
    // The cause is the card's own: it has a file, but only HTTP_CALLS reach it.
    expect(card.reason).toContain("it has a file of its own (internal/integration/shiori.go), but only HTTP_CALLS reach it");
    expect(card.reason).not.toContain("no file of its own");
    const clientCard = plan.undecided.find((c) => c.symbol === "POST /v1/users")!;
    expect(clientCard.reason).toStartWith("No HANDLES edge reaches this route and it has no file of its own in product code");
    expect(card.reason).toContain("dependency on that API");
    const served = plan.undecided.find((c) => c.symbol === "GET /v1/feeds");
    expect(served?.reach?.edges).toEqual({ HANDLES: 1 });
  });
});
