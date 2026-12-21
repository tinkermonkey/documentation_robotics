/**
 * Cross-model references pair through the one code matcher (#2376): every location of the other
 * model's elements, normalised route keys and the router prefixes the handler's file declares.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { indexExternalModel, operationsForRoute, planCrossModelReferences, handlerRoutes, type ExternalElement } from "../../../src/analyzers/cross-model.js";
import type { CrossEdge, ExtractionGraph } from "../../../src/analyzers/cards/extract.js";
import type { ChangesetGraph } from "../../../src/core/changeset-graph.js";
import { catalogHasTriple } from "../../../src/core/extraction-observability.js";

const op = (id: string, locations: ExternalElement["locations"], attributes: Record<string, unknown> = {}): ExternalElement => ({
  id,
  layer: "api",
  type: "operation",
  attributes,
  locations,
});

describe("operationsForRoute", () => {
  it("pairs by attributes, by any location's route symbol, and any method when the call's is unknown", () => {
    const ext = indexExternalModel("svc", "/m", [
      op("api.operation.by-attrs", [], { http_method: "get", http_path: "/orders/{order_id}/" }),
      op("api.operation.by-second-location", [{ file: "a.py" }, { file: "b.py", symbol: "__route__POST__/orders/:id" }]),
    ]);
    expect(operationsForRoute(ext, "GET", "/orders/{}").map((o) => o.id)).toEqual(["api.operation.by-attrs"]);
    expect(operationsForRoute(ext, "POST", "/orders/{x}").map((o) => o.id)).toEqual(["api.operation.by-second-location"]);
    expect(operationsForRoute(ext, null, "/orders/{}").map((o) => o.id).sort()).toEqual(["api.operation.by-attrs", "api.operation.by-second-location"]);
    expect(operationsForRoute(ext, "DELETE", "/orders/{}")).toEqual([]);
  });

  it("finds a route under a router prefix the handler's file declares", () => {
    const ext = indexExternalModel("svc", "/m", [op("api.operation.get-order", [], { http_method: "GET", http_path: "/v1/orders/{id}" })]);
    expect(operationsForRoute(ext, "GET", "/orders/{}")).toEqual([]);
    expect(operationsForRoute(ext, "GET", "/orders/{}", ["/v1"]).map((o) => o.id)).toEqual(["api.operation.get-order"]);
  });

  it("only offers API operations, not other elements that spell a route", () => {
    const ext = indexExternalModel("svc", "/m", [
      { id: "application.applicationfunction.h", layer: "application", type: "applicationfunction", attributes: {}, locations: [{ file: "a.py", symbol: "GET /x" }] },
    ]);
    expect(operationsForRoute(ext, "GET", "/x")).toEqual([]);
  });
});

describe("handlerRoutes", () => {
  it("reads the route from the graph's qualified name", () => {
    const routes = handlerRoutes([["get_order", "main.py", "__route__GET__/orders/:id", "/orders/:id"], ["x", "main.py", "not-a-route", "n"]]);
    expect(routes.get("main.py#get_order")).toEqual([{ method: "GET", path: "/orders/:id" }]);
    expect(routes.size).toBe(1);
  });
});

describe("planCrossModelReferences with router prefixes", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "dr-xm-matcher-"));
    await mkdir(dirname(join(root, "app/orders.py")), { recursive: true });
    await writeFile(join(root, "app/orders.py"), 'router = APIRouter(prefix="/v1")\n');
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it("pairs the call with the operation whose path carries the prefix the handler's file declares", () => {
    const caller = "application.applicationcomponent.client";
    const edge: CrossEdge = {
      type: "CROSS_HTTP_CALLS",
      from: { qualifiedName: "p.client.fetch", name: "fetch", file: "client.py", label: "Function" },
      to: { qualifiedName: "__route__GET__/orders/{}", name: "/orders/{}" },
      targetProject: "orders",
      targetFunction: "get_order",
      targetFile: "app/orders.py",
      urlPath: "http://svc/orders/{}",
      transport: "GET",
      served: false,
      targetRoute: { method: "GET", path: "/orders/{order_id}" },
    };
    const external = indexExternalModel("svc-orders", join(root, "m"), [op("api.operation.get-order", [{ file: "app/orders.py", symbol: "get_order" }], { http_method: "GET", http_path: "/v1/orders/{id}" })]);
    const plan = planCrossModelReferences({
      extraction: { project: "p", symbols: [], crossEdges: [edge] } as unknown as ExtractionGraph,
      existing: { elements: new Map(), getRelationship: () => undefined } as unknown as ChangesetGraph,
      elementOf: new Map([[edge.from.qualifiedName, caller]]),
      elements: new Map([[caller, { layer: "application", type: "applicationcomponent" }]]),
      hasTriple: catalogHasTriple,
      targets: new Map([["orders", { target: { model: "svc-orders", codebase: root }, external }]]),
    });
    expect(plan.references.map((r) => r.target)).toEqual(["@svc-orders/api.operation.get-order"]);
    expect(plan.references[0].verified).toBe(true);
  });
});
