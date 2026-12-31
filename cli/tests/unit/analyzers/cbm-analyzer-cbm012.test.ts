/**
 * CbmAnalyzer against codebase-memory-mcp 0.12.1 response shapes
 *
 * Replays responses recorded from CBM 0.12.1 on spring-petclinic
 * (tests/fixtures/cbm-0.13.0/) through a patched StdioClient and checks the analyzer's
 * own output: every call asks for JSON, Route nodes get their HANDLES handler, and
 * trace_path rows get their files.
 */

import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import * as layerVerify from "@/analyzers/layer-verify.js";
import { readFileSync } from "fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { Model } from "@/core/model.js";
import { CbmAnalyzer } from "@/analyzers/cbm-analyzer.js";
import { MappingLoader } from "@/analyzers/mapping-loader.js";
import { StdioClient } from "@/analyzers/stdio-client.js";
import { CbmIndexChangedError, CbmTools, ROUTE_EDGE_TYPES_QUERY, ROUTE_HANDLERS_QUERY } from "@/analyzers/cbm-responses.js";
import { ErrorCategory } from "@/utils/errors.js";
import { VerifyEngine } from "@/analyzers/verify-engine.js";

const FIXTURES = join(import.meta.dir, "../../fixtures/cbm-0.13.0");
const PETCLINIC = "Users-austinsand-workspace-documentation_robotics-eval-corpus-spring-petclinic";
const CODEBASE_ROOT = "/nonexistent/spring-petclinic";
const OWNER_CONTROLLER =
  `${PETCLINIC}.src.main.java.org.springframework.samples.petclinic.owner.OwnerController`;

function payload(name: string): Record<string, unknown> {
  const f = JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf-8"));
  return JSON.parse(f.response.content[0].text);
}

/** The recorded first page with paging switched off, plus extra rows. */
function lastPage(name: string, extraRows: unknown[][] = []): Record<string, unknown> {
  const p = payload(name);
  return { ...p, rows: [...((p.rows as unknown[][]) ?? []), ...extraRows], has_more: false, truncated: false, next_cursor: undefined };
}

describe("CbmAnalyzer with CBM 0.12.1 responses", () => {
  let analyzer: CbmAnalyzer;
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const original = {
    spawn: StdioClient.prototype.spawn,
    close: StdioClient.prototype.close,
    initialize: StdioClient.prototype.initialize,
    invokeTool: StdioClient.prototype.invokeTool,
  };

  beforeEach(async () => {
    analyzer = new CbmAnalyzer(await MappingLoader.load("cbm"));
    (analyzer as any).status = async () => ({
      indexed: true,
      fresh: true,
      detected: { installed: true, binary_path: "/bin/mock", contract_ok: true, mcp_registered: false },
    });
    calls.length = 0;

    StdioClient.prototype.spawn = function () { /* noop */ };
    StdioClient.prototype.close = function () { /* noop */ };
    StdioClient.prototype.initialize = async function () { return { capabilities: {} } as any; };
    StdioClient.prototype.invokeTool = async function (tool: string, params?: unknown) {
      const args = (params ?? {}) as Record<string, unknown>;
      calls.push({ tool, args });
      if (tool === "list_projects") {
        return { projects: [{ name: PETCLINIC, root_path: CODEBASE_ROOT }], has_more: false };
      }
      if (tool === "search_graph") {
        return { ...payload("search_graph.route.page1"), has_more: false };
      }
      if (tool === "query_graph") {
        const query = String(args.query);
        if (query === ROUTE_HANDLERS_QUERY) {
          return lastPage("query_graph.handles.page1", payload("query_graph.handles.page2").rows as unknown[][]);
        }
        if (query === ROUTE_EDGE_TYPES_QUERY) {
          return lastPage("query_graph.route-edge-types");
        }
        if (query.includes("IN [")) {
          return {
            columns: ["qualified_name", "file_path"],
            rows: [[`${OWNER_CONTROLLER}.findPaginatedForOwnersLastName`, "src/main/java/org/springframework/samples/petclinic/owner/OwnerController.java"]],
            has_more: false,
          };
        }
        return { columns: [], rows: [], has_more: false };
      }
      if (tool === "trace_path") {
        return payload("trace_path.outbound");
      }
      return {};
    };
  });

  afterEach(() => {
    Object.assign(StdioClient.prototype, original);
  });

  it("endpoints(): attaches HANDLES handlers and recovers files routes lack", async () => {
    const endpoints = await analyzer.endpoints(CODEBASE_ROOT);
    const byPath = new Map(endpoints.map((e) => [`${e.http_method} ${e.http_path}`, e]));

    expect(byPath.get("GET /")).toMatchObject({
      source_file: "src/main/java/org/springframework/samples/petclinic/system/WelcomeController.java",
      source_symbol: "welcome",
      handler_qualified_name: `${PETCLINIC}.src.main.java.org.springframework.samples.petclinic.system.WelcomeController.welcome`,
      source_start_line: 25,
      source_end_line: 28,
    });
    // The Route node has no file; its handler does
    expect(byPath.get("GET /oups")?.source_file).toBe(
      "src/main/java/org/springframework/samples/petclinic/system/CrashController.java"
    );
    // A route nothing handles and no file names is dropped
    expect(byPath.has("GET /owners/1")).toBe(false);

    expect(calls.every((c) => c.args.format === "json")).toBe(true);
    expect(calls.find((c) => c.tool === "search_graph")?.args).toMatchObject({ label: "Route", project: PETCLINIC });
  });

  it("verify() route shaping: routes carry handler symbols", async () => {
    // verify() runs fetchRoutes() then shapeRoute(); the comparison itself is VerifyEngine's
    const nodes = await (analyzer as any).fetchRoutes(new CbmTools(new StdioClient()), PETCLINIC, "Route");
    const routes = nodes.map((n: any) => analyzer.shapeRoute(n));
    const welcome = routes.find((r: any) => r.http_path === "/");
    expect(welcome).toMatchObject({
      http_method: "GET",
      source_symbol: "welcome",
      id: "src/main/java/org/springframework/samples/petclinic/system/WelcomeController.java:welcome",
    });
  });

  describe("routes that aren't served here", () => {
    const WELCOME = "src/main/java/org/springframework/samples/petclinic/system/WelcomeController.java";
    // A search_graph page with the route fields extraction asks for: the fixture's served route,
    // its handled file-less route, and three Route nodes this codebase does not serve.
    const routePage = {
      cols: ["name", "label", "lines", "in", "out", "method", "source", "external"],
      groups: [
        { qn_prefix: "", file: WELCOME, rows: [["__route__GET__/", "Route", "", 0, 0, "GET", "decorator", null]] },
        // No file, but a HANDLES edge (CrashController.triggerException): served.
        { qn_prefix: "", file: "", rows: [["__route__GET__/oups", "Route", "", 1, 0, "GET", "decorator", null]] },
        // No file and no handler: a URL the code calls.
        { qn_prefix: "", file: "", rows: [["__route__GET__/owners/1", "Route", "", 1, 0, "GET", null, null]] },
        // Declared in an OpenAPI file only: it has a file, but no code serves it.
        { qn_prefix: "", file: "openapi.yaml", rows: [["__route__GET__/pets", "Route", "", 0, 0, "GET", "openapi", null]] },
        // Another host's route the code calls.
        { qn_prefix: "", file: "", rows: [["__route__GET__/health", "Route", "", 1, 0, "GET", null, "true"]] },
        // A file of its own, but only HTTP_CALLS reach it: another API's URL the code calls (#2110).
        { qn_prefix: "", file: "src/main/java/org/springframework/samples/petclinic/vet/VetsClient.java", rows: [["__route__GET__/api/vets", "Route", "", 1, 0, "GET", null, null]] },
      ],
      has_more: false,
    };
    let computeReport: typeof VerifyEngine.prototype.computeReport;

    beforeEach(() => {
      const replay = StdioClient.prototype.invokeTool;
      StdioClient.prototype.invokeTool = async function (tool: string, params?: unknown) {
        if (tool === "search_graph") {
          calls.push({ tool, args: (params ?? {}) as Record<string, unknown> });
          return routePage;
        }
        if (tool === "query_graph" && (params as { query?: string })?.query === ROUTE_EDGE_TYPES_QUERY) {
          calls.push({ tool, args: (params ?? {}) as Record<string, unknown> });
          return lastPage("query_graph.route-edge-types", [["__route__GET__/api/vets", "HTTP_CALLS"]]);
        }
        return replay.call(this, tool, params);
      };
      computeReport = VerifyEngine.prototype.computeReport;
    });

    afterEach(() => {
      VerifyEngine.prototype.computeReport = computeReport;
    });

    it("endpoints(): keeps a route only HTTP_CALLS reach if the edge query fails, and says so (#2110)", async () => {
      const replay = StdioClient.prototype.invokeTool;
      StdioClient.prototype.invokeTool = async function (tool: string, params?: unknown) {
        if (tool === "query_graph" && (params as { query?: string })?.query === ROUTE_EDGE_TYPES_QUERY) {
          throw new Error("query failed");
        }
        return replay.call(this, tool, params);
      };
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const endpoints = await analyzer.endpoints(CODEBASE_ROOT);
        expect(endpoints.map((e) => `${e.http_method} ${e.http_path}`).sort()).toEqual(["GET /", "GET /api/vets", "GET /oups"]);
      } finally {
        warn.mockRestore();
      }
    });

    it("endpoints(): keeps only routes with a file or handler, not external, not OpenAPI-only", async () => {
      const endpoints = await analyzer.endpoints(CODEBASE_ROOT);
      expect(endpoints.map((e) => `${e.http_method} ${e.http_path}`).sort()).toEqual(["GET /", "GET /oups"]);
      // The route discovery asks for the fields the filter reads.
      expect(calls.find((c) => c.tool === "search_graph")?.args.fields).toEqual(["method", "source", "external"]);
    });

    it("codeRoutes(): the served routes and the ones an OpenAPI file declares, as verify() reads them (#2930)", async () => {
      const routes = await analyzer.codeRoutes(CODEBASE_ROOT);
      expect(routes.map((r) => `${r.file}#${r.symbol}`).sort()).toContain("openapi.yaml#GET /pets");
      // Not the ones only called (another host's, or a URL with no handler).
      expect(routes.map((r) => r.symbol).sort()).toEqual(["GET /", "GET /oups", "GET /pets"]);
    });

    it("codeRoutes(): names a route's parameters as CBM stores them, which search_graph leaves out (#2930)", async () => {
      const replay = StdioClient.prototype.invokeTool;
      StdioClient.prototype.invokeTool = async function (tool: string, params?: unknown) {
        if (tool === "search_graph") {
          return { ...routePage, groups: [{ qn_prefix: "", file: WELCOME, rows: [["__route__GET__/owners/{}", "Route", "", 0, 0, "GET", "decorator", null], ["__route__GET__/pets/{}", "Route", "", 0, 0, "GET", "decorator", null]] }] };
        }
        if (tool === "query_graph" && (params as { query?: string })?.query === "MATCH (r:Route) RETURN r.qualified_name, r.name") {
          // No stored name for the second one: it stays `{}`.
          return lastPage("query_graph.route-edge-types", [["__route__GET__/owners/{}", "/owners/{ownerId}"]]);
        }
        return replay.call(this, tool, params);
      };
      const routes = await analyzer.codeRoutes(CODEBASE_ROOT);
      expect(routes.map((r) => r.symbol).sort()).toEqual(["GET /owners/{ownerId}", "GET /pets/{}"]);
    });

    it("verify(): compares only served routes with the model", async () => {
      let compared: Array<{ http_method: string; http_path: string }> = [];
      VerifyEngine.prototype.computeReport = async function (_root: string, routes: any[]) {
        compared = routes;
        return {} as any;
      } as any;
      await analyzer.verify(CODEBASE_ROOT);
      expect(compared.map((r) => `${r.http_method} ${r.http_path}`).sort()).toEqual(["GET /", "GET /oups"]);
    });

    it("verify(): hands the routes an OpenAPI file declares, and the recorded rejections, to the comparison", async () => {
      // A project with one recorded rejection, in a folder of its own (the code stays the fixture's).
      const projectRoot = await realpath(await mkdtemp(join(tmpdir(), "dr-cbm-verify-")));
      try {
        await Model.init(projectRoot, { name: "verify wiring", version: "0.1.0" });
        await mkdir(join(projectRoot, ".dr", "analyzers", "extract"), { recursive: true });
        await writeFile(
          join(projectRoot, ".dr", "analyzers", "extract", "decisions.json"),
          JSON.stringify({ version: 1, notElements: { "fixtures/main.py#GET /todos": { how: "rejected", reason: "a fixture", symbol: "GET /todos", file: "fixtures/main.py" } } })
        );
        let context: any;
        VerifyEngine.prototype.computeReport = async function (...args: any[]) {
          context = args[6];
          return {} as any;
        } as any;
        const report = await analyzer.verify(projectRoot, { codebaseRoot: CODEBASE_ROOT, layers: ["api"] });
        // Without these two the API check cannot compare a frontend's operations, nor leave out a
        // rejected route: the comparison must receive both.
        expect(context.declaredRoutes.map((r: any) => [r.http_method, r.http_path, r.source_file])).toEqual([["GET", "/pets", "openapi.yaml"]]);
        expect([...context.notElements]).toEqual(["fixtures/main.py#GET /todos"]);
        // And the report says which decisions it had.
        expect(report.rejections).toMatchObject({ found: true, recorded: { elements: 1, relationships: 0 } });

        // The other layers get the same decisions: without them technology would list what someone
        // rejected as in the code only.
        let layerInput: any;
        const spy = spyOn(layerVerify, "verifyLayers").mockImplementation(async (input: any) => {
          layerInput = input;
          return { reports: [], notVerified: [] };
        });
        try {
          await analyzer.verify(projectRoot, { codebaseRoot: CODEBASE_ROOT, layers: ["api", "technology"] });
        } finally {
          spy.mockRestore();
        }
        expect([...layerInput.notElements]).toEqual(["fixtures/main.py#GET /todos"]);
        expect(report.rejections!.note).toContain("not in git");
      } finally {
        await rm(projectRoot, { recursive: true, force: true });
      }
    });

    it("verify(): applies the project's kept rules to every layer, routes included, and reports them (#1414)", async () => {
      const projectRoot = await realpath(await mkdtemp(join(tmpdir(), "dr-cbm-verify-rules-")));
      try {
        await Model.init(projectRoot, { name: "verify rules", version: "0.1.0" });
        await writeFile(
          join(projectRoot, "documentation-robotics", "extraction-rules.yaml"),
          "version: 1\nrules:\n" +
            "  - name: launched-processes\n    where: { label: Process }\n    as: none\n    reason: modelled by hand\n" +
            "  - name: fixture-routes\n    where: { files: fixtures/ }\n    as: none\n    reason: a fixture\n    overrideTier0: true\n"
        );
        let context: any;
        VerifyEngine.prototype.computeReport = async function (...args: any[]) {
          context = args[6];
          return {} as any;
        } as any;
        let layerInput: any;
        const spy = spyOn(layerVerify, "verifyLayers").mockImplementation(async (input: any) => {
          layerInput = input;
          return { reports: [], notVerified: [] };
        });
        let report: any;
        try {
          report = await analyzer.verify(projectRoot, { codebaseRoot: CODEBASE_ROOT, layers: ["api", "technology"] });
        } finally {
          spy.mockRestore();
        }
        expect(layerInput.rules.map((r: any) => r.rule.name)).toEqual(["launched-processes", "fixture-routes"]);
        // A served route is Tier 0's: only a rule that says overrideTier0 takes it.
        expect(context.ruleExcluded({ http_method: "GET", http_path: "/todos", source_file: "fixtures/main.py" })).toContain("fixture-routes: a fixture");
        expect(context.ruleExcluded({ http_method: "GET", http_path: "/owners", source_file: "src/app.py" })).toBeNull();
        expect(report.rules).toMatchObject({ file: join("documentation-robotics", "extraction-rules.yaml"), read: 2 });

        // A rules file that can't be used is said, and no rule is applied.
        await writeFile(join(projectRoot, "documentation-robotics", "extraction-rules.yaml"), "version: 2\nrules: []\n");
        const broken = await analyzer.verify(projectRoot, { codebaseRoot: CODEBASE_ROOT, layers: ["api"] });
        expect(broken.rules).toMatchObject({ read: 0 });
        expect(broken.rules!.error).toContain("version 2");
      } finally {
        await rm(projectRoot, { recursive: true, force: true });
      }
    });
  });

  it("callees(): reads grouped trace rows and looks up their files", async () => {
    const callees = await analyzer.callees(CODEBASE_ROOT, `${OWNER_CONTROLLER}.processFindForm`, 2);
    expect(callees).toHaveLength(5);
    const find = callees.find((c) => c.source_symbol === "findPaginatedForOwnersLastName");
    expect(find).toMatchObject({
      qualified_name: `${OWNER_CONTROLLER}.findPaginatedForOwnersLastName`,
      source_file: "src/main/java/org/springframework/samples/petclinic/owner/OwnerController.java",
      depth: 1,
      edge_type: "CALLS",
    });
    expect(callees.find((c) => c.source_symbol === "findByLastNameStartingWith")?.depth).toBe(2);

    const trace = calls.find((c) => c.tool === "trace_path");
    expect(trace?.args).toMatchObject({ direction: "outbound", depth: 2, format: "json" });
  });

  it("callers(): reports an unknown symbol as not found", async () => {
    StdioClient.prototype.invokeTool = async function (tool: string) {
      if (tool === "list_projects") return { projects: [{ name: PETCLINIC, root_path: CODEBASE_ROOT }] };
      return payload("trace_path.not-found");
    };
    await expect(analyzer.callers(CODEBASE_ROOT, "nonexistentThing")).rejects.toThrow(
      "Symbol not found in the code graph: nonexistentThing"
    );
  });

  it("names the project by index_status, and lists projects only when that names another root (#2893)", async () => {
    const asked: string[] = [];
    const answering = (root_path: string) => {
      StdioClient.prototype.invokeTool = async function (tool: string, args?: unknown) {
        asked.push(tool);
        if (tool === "index_status") return { project: PETCLINIC, root_path };
        if (tool === "list_projects") return { projects: [{ name: PETCLINIC, root_path: CODEBASE_ROOT }], has_more: false };
        expect((args as { project?: string }).project).toBe(PETCLINIC);
        return { columns: ["n"], rows: [["x"]], has_more: false };
      };
    };
    answering(CODEBASE_ROOT);
    await analyzer.query(CODEBASE_ROOT, "MATCH (n) RETURN n");
    expect(asked).toEqual(["index_status", "query_graph"]);

    // The analyzer answers for the deepest indexed project above a folder it holds no index of.
    asked.length = 0;
    answering(dirname(CODEBASE_ROOT));
    await analyzer.query(CODEBASE_ROOT, "MATCH (n) RETURN n");
    expect(asked).toEqual(["index_status", "list_projects", "query_graph"]);
  });

  it("keeps index_status's own reason when the analyzer dies on it, and doesn't wait twice for one that hangs (#2893)", async () => {
    const asked: string[] = [];
    const failing = (first: string, then?: string) => {
      asked.length = 0;
      StdioClient.prototype.invokeTool = async function (tool: string) {
        asked.push(tool);
        throw new Error(asked.length === 1 || !then ? first : then);
      };
    };
    failing("Process exited with code 3: store is corrupt", "Process not spawned");
    await expect(analyzer.query(CODEBASE_ROOT, "MATCH (n) RETURN n")).rejects.toThrow("store is corrupt");
    expect(asked).toEqual(["index_status", "list_projects"]);

    // An analyzer that did answer is asked for the listing, whatever its error says.
    asked.length = 0;
    StdioClient.prototype.invokeTool = async function (tool: string) {
      asked.push(tool);
      if (tool === "index_status") return { error: "the index job timed out after 30s" };
      if (tool === "list_projects") return { projects: [{ name: PETCLINIC, root_path: CODEBASE_ROOT }], has_more: false };
      return { columns: ["n"], rows: [["x"]], has_more: false };
    };
    await analyzer.query(CODEBASE_ROOT, "MATCH (n) RETURN n");
    expect(asked).toEqual(["index_status", "list_projects", "query_graph"]);

    failing("Tool call 'index_status' timed out after 30000ms");
    await expect(analyzer.query(CODEBASE_ROOT, "MATCH (n) RETURN n")).rejects.toThrow("timed out");
    expect(asked).toEqual(["index_status"]);
  });

  it("verify(): reads the model once for all of it, and leaves it as read (#2893)", async () => {
    const projectRoot = await realpath(await mkdtemp(join(tmpdir(), "dr-cbm-verify-model-")));
    const computeReport = VerifyEngine.prototype.computeReport;
    try {
      await Model.init(projectRoot, { name: "verify model", version: "0.1.0" });
      const held = async (model: Model) =>
        JSON.stringify([model.getLayerNames(), await Promise.all(model.getLayerNames().map(async (n) => (await model.getLayer(n))!.listElements())), model.relationships.getAll()]);
      let handed: Model | undefined;
      let before = "";
      // The engine runs as it is: it is one of the readers that must not load a model of its own.
      VerifyEngine.prototype.computeReport = async function (this: VerifyEngine, ...args: Parameters<typeof computeReport>) {
        handed = args[2].model;
        before = handed ? await held(handed) : "";
        return computeReport.apply(this, args);
      };
      const layers = spyOn(layerVerify, "verifyLayers").mockImplementation(async () => ({ reports: [], notVerified: [] }));
      const load = spyOn(Model, "load");
      try {
        await analyzer.verify(projectRoot, { codebaseRoot: CODEBASE_ROOT, layers: ["api", "technology"] });
        expect(load).toHaveBeenCalledTimes(1);
        expect(layers).toHaveBeenCalledTimes(1);
        expect(handed).toBeDefined();
        expect(await held(handed!)).toBe(before);
      } finally {
        load.mockRestore();
        layers.mockRestore();
      }
    } finally {
      VerifyEngine.prototype.computeReport = computeReport;
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  it("query(): surfaces a Cypher error as a query failure", async () => {
    StdioClient.prototype.invokeTool = async function (tool: string) {
      if (tool === "list_projects") return { projects: [{ name: PETCLINIC, root_path: CODEBASE_ROOT }] };
      return "expected token type 87, got 85 at pos 39";
    };
    await expect(analyzer.query(CODEBASE_ROOT, "MATCH (n) RETURN n LIMIT x")).rejects.toThrow(
      "Query failed: expected token type 87"
    );
  });

  it("query(): a read that reindexes keep interrupting says to repeat the call, as a system error (#2111)", async () => {
    let reads = 0;
    StdioClient.prototype.invokeTool = async function (tool: string, args?: unknown) {
      if (tool === "list_projects") return { projects: [{ name: PETCLINIC, root_path: CODEBASE_ROOT }] };
      const a = (args ?? {}) as Record<string, unknown>;
      if (!a.cursor) return { columns: ["n"], rows: [[++reads]], has_more: true, next_cursor: `c${reads}` };
      return "stale_cursor: the project was reindexed since this cursor was issued";
    };
    const error = await analyzer.query(CODEBASE_ROOT, "MATCH (n) RETURN n").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CbmIndexChangedError);
    expect((error as CbmIndexChangedError).exitCode).toBe(ErrorCategory.SYSTEM);
    expect((error as CbmIndexChangedError).message).toContain("Repeat the call");
  });
});
