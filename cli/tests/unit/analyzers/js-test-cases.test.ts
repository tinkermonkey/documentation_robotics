/**
 * JavaScript and TypeScript test cases read from test files' text (src/analyzers/cards/js-tests.ts
 * and test-cases.ts): the parser, the cards, the attribution of the file's calls to its cases, and
 * the `tests` relationships the plan makes from them.
 */
import { describe, it, expect } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { loadTypeScript, parseJsTestCalls } from "@/analyzers/cards/js-tests";
import { TEST_CASE_RULE, TEST_SUITE_RULE, collectJsTestCases, isJsTestFile, quotesUrl, testCaseLinesIn } from "@/analyzers/cards/test-cases";
import { CbmAnalyzer } from "@/analyzers/cbm-analyzer";
import { classifyTier0 } from "@/analyzers/cards/classify";
import { collectExtraction, extractionConfigFrom, type ExtractionGraph } from "@/analyzers/cards/extract";
import type { CardGraph } from "@/analyzers/cards/types";
import { MAX_ID_SLUG, extractedElementId, needsAttributesCard, planElements, planRelationships } from "@/analyzers/extraction-plan";
import { tier0RulesFrom } from "@/analyzers/tier0-rules";
import type { AnalyzerHeuristic } from "@/analyzers/types";
import { getValidRelationships } from "@/generated/relationship-index";

const FIXTURE = readFileSync(resolve(import.meta.dir, "../../fixtures/js-test-cases/panel.test.tsx.txt"), "utf-8");
const CBM = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../../spec/dist/analyzers/cbm.json"), "utf-8"));
const CONFIG = extractionConfigFrom(
  tier0RulesFrom(CBM.heuristics.heuristics as AnalyzerHeuristic[]),
  Object.values(CBM.edges_by_type),
  Object.values(CBM.nodes_by_label)
);

const P = "proj";
const TEST_FILE = "src/ui/panel.test.tsx";
const MODULE = `${P}.src.ui.panel.test`;
const LOADER = `${P}.src.core.loader`;


/** A test file whose callbacks are literals, wrapped in a call, or a named function given to a wrapper (#2592). */
const WRAPPED_TESTS = [
  'describe("Exporter", () => {',
  '  it("plain literal", async () => { run(); });',
  '  it("wrapped literal", withFixture(async () => { run(); }));',
  '  it("wrapped named", withFixture(namedBody));',
  '  describe("nested", () => {',
  '    test("wrapped in a nested suite", retry(3, async () => { run(); }), 5000);',
  '    it("options then a wrapped callback", { timeout: 10 }, wrap(() => { run(); }));',
  "  });",
  "});",
  'describe("wrapped suite", wrap(() => {',
  '  it("inside a wrapped suite", () => {});',
  "}));",
  "",
].join("\n");

describe("parseJsTestCalls", () => {
  it("reads suites and cases with their titles, nesting, modifiers and lines", async () => {
    const ts = await loadTypeScript();
    const calls = parseJsTestCalls(ts, TEST_FILE, FIXTURE);
    expect(calls.map((c) => [c.kind, [...c.suites, c.title].join(" > "), c.startLine, c.endLine])).toEqual([
      ["suite", "ModelLoader", 18, 46],
      ["case", "ModelLoader > loads every layer", 25, 28],
      ["case", 'ModelLoader > skips the ${"slow"} path', 30, 32],
      ["suite", "ModelLoader > when the cache is warm", 34, 45],
      ["case", "ModelLoader > when the cache is warm > reuses the cache", 35, 37],
      ["case", "ModelLoader > when the cache is warm > maps %s to %d", 39, 44],
      ["suite", "table %i", 48, 55],
      ["case", "table %i > adds $a and $b", 49, 54],
      ["case", "renders the panel", 57, 60],
      ["case", "NAME", 63, 63],
      ["case", "loads every layer", 65, 67],
      ["suite", "Playwright suite", 72, 76],
      ["case", "Playwright suite > logs in", 73, 75],
    ]);
  });

  it("records the callee, parameterized and skipped calls, and the names each callback calls", async () => {
    const ts = await loadTypeScript();
    const byTitle = new Map(parseJsTestCalls(ts, TEST_FILE, FIXTURE).map((c) => [c.title, c]));
    expect(byTitle.get('skips the ${"slow"} path')).toMatchObject({ callee: "it.skip", skipped: true, calls: ["loader.reload"] });
    expect(byTitle.get("reuses the cache")).toMatchObject({ callee: "test.only", skipped: false });
    expect(byTitle.get("maps %s to %d")).toMatchObject({ callee: "it.each", parameterized: true });
    expect(byTitle.get("table %i")).toMatchObject({ kind: "suite", callee: "describe.each", parameterized: true });
    expect(byTitle.get("adds $a and $b")).toMatchObject({ callee: "test.each", parameterized: true });
    expect(byTitle.get("Playwright suite")).toMatchObject({ kind: "suite", callee: "test.describe" });
    // The top-level case of that title (the nested one calls loader.load()).
    expect(byTitle.get("loads every layer")!.calls.sort()).toEqual(["expect", "loadLayers", "toBeTruthy"]);
    // An options object before the callback; a JSX component counts as a call.
    expect(byTitle.get("renders the panel")!.calls).toContain("renderPanel");
    expect(byTitle.get("NAME")!.calls).toContain("test2");
  });

  it("leaves out hooks, to-dos, calls without a callback and helpers that aren't test functions", async () => {
    const ts = await loadTypeScript();
    const titles = parseJsTestCalls(ts, TEST_FILE, FIXTURE).map((c) => c.title);
    expect(titles).not.toContain("handles a corrupt manifest");
    expect(titles).not.toContain("no callback");
    expect(parseJsTestCalls(ts, "a.test.ts", "beforeAll(() => setup());\nafterEach(() => {});\nfunction testThing() { test2(1); }\n")).toEqual([]);
  });

  it("reads JSX components rendered in a case, and JavaScript files", async () => {
    const ts = await loadTypeScript();
    const [jsx] = parseJsTestCalls(ts, "x.test.jsx", 'it("renders", () => { render(<Toolbar mode="x" />); });\n');
    expect(jsx.calls.sort()).toEqual(["Toolbar", "render"]);
    const [js] = parseJsTestCalls(ts, "x.spec.js", "describe('api', function () { it('works', function () { client.get('/x'); }); });\n");
    expect(js.kind).toBe("suite");
  });

  it("spells calls as CBM spells callees: bare names, receiver.name, and the name on any other receiver", async () => {
    const ts = await loadTypeScript();
    const [c] = parseJsTestCalls(
      ts,
      "x.test.ts",
      'it("x", async () => { writeFile(p); await fs.writeFile(p); this.loader.load(); new Model(); new ns.Store(); expect(a).toBe(b); });\n'
    );
    expect(c.calls.sort()).toEqual(["Model", "expect", "fs.writeFile", "loader.load", "ns.Store", "toBe", "writeFile"]);
  });

  it("review: takes a referenced callback only after a written title, not Playwright's test.skip(condition, reason)", async () => {
    const ts = await loadTypeScript();
    const calls = parseJsTestCalls(ts, "x.spec.ts", 'test.skip(isMobile, reason);\ntest("named", runIt);\ntest(TITLE, runIt);\n');
    expect(calls.map((c) => c.title)).toEqual(["named"]);
  });

  it("reads a test whose callback is a call: a literal, wrap(async () => ...), wrap(namedFn) and a nested describe", async () => {
    const ts = await loadTypeScript();
    const calls = parseJsTestCalls(ts, "x.test.ts", WRAPPED_TESTS);
    expect(calls.map((c) => [c.kind, [...c.suites, c.title].join(" > "), c.startLine])).toEqual([
      ["suite", "Exporter", 1],
      ["case", "Exporter > plain literal", 2],
      ["case", "Exporter > wrapped literal", 3],
      ["case", "Exporter > wrapped named", 4],
      ["suite", "Exporter > nested", 5],
      ["case", "Exporter > nested > wrapped in a nested suite", 6],
      ["case", "Exporter > nested > options then a wrapped callback", 7],
      ["suite", "wrapped suite", 10],
      ["case", "wrapped suite > inside a wrapped suite", 11],
    ]);
    const byTitle = new Map(calls.map((c) => [c.title, c]));
    // The wrapper's own name and what its function literal calls are what the case calls.
    expect(byTitle.get("wrapped literal")!.calls).toEqual(expect.arrayContaining(["withFixture", "run"]));
    expect(byTitle.get("wrapped named")!.calls).toEqual(["withFixture"]);
    expect(byTitle.get("plain literal")!.calls).toEqual(["run"]);
  });

  it("a call as the callback needs a written title: test.skip(cond, reason()) is no test", async () => {
    const ts = await loadTypeScript();
    const calls = parseJsTestCalls(ts, "x.spec.ts", 'test.skip(isCI(), reason());\ntest(TITLE, wrap(fn));\ntest("named", wrap(fn));\n');
    expect(calls.map((c) => c.title)).toEqual(["named"]);
  });

  it("recovers from a syntax error and still reads the calls before it", async () => {
    const ts = await loadTypeScript();
    const calls = parseJsTestCalls(ts, "x.test.ts", 'it("first", () => { run(); });\nit("broken", () => { if ( });\n');
    expect(calls[0]).toMatchObject({ title: "first", calls: ["run"] });
  });
});

describe("quotesUrl", () => {
  it("matches CBM's {} parameters against a template substitution or a literal segment", () => {
    const route = "/api/changesets/{}/commit";
    expect(quotesUrl("await post(`/api/changesets/${changeset.id}/commit`)", route)).toBe(true);
    expect(quotesUrl('post("/api/changesets/cs-1/commit")', route)).toBe(true);
    expect(quotesUrl('post("/api/changesets/cs-1/discard")', route)).toBe(false);
    expect(quotesUrl('get("/aXb")', "/a.b")).toBe(false);
  });

  it("review: matches the whole path of a literal, not a prefix of a longer one, and / only itself", () => {
    expect(quotesUrl('await client.get("/api/models/abc/elements")', "/api/models")).toBe(false);
    expect(quotesUrl('await client.get("/api/models/abc/elements")', "/api/models/{id}")).toBe(false);
    expect(quotesUrl('await client.get("/api/models")', "/api/models")).toBe(true);
    expect(quotesUrl('await client.get("/api/models?page=2")', "/api/models")).toBe(true);
    expect(quotesUrl('await client.get("/api/models#top")', "/api/models")).toBe(true);
    // A host or a base substitution before the path.
    expect(quotesUrl('await fetch("http://localhost:3000/api/models")', "/api/models")).toBe(true);
    expect(quotesUrl("await fetch(`${baseUrl}/api/models/${id}`)", "/api/models/{id}")).toBe(true);
    // Not inside a longer string or a path that only starts the same.
    expect(quotesUrl('const note = "see /api/models for more"', "/api/models")).toBe(false);
    expect(quotesUrl('await client.get("/api/modelsX")', "/api/models")).toBe(false);
    // The root route matches only a literal "/", in a call whose method the code says.
    expect(quotesUrl('await client.get("/api/models"); await page.goto("/settings")', "/")).toBe(false);
    expect(quotesUrl('await client.get("/")', "/")).toBe(true);
    expect(quotesUrl('await fetch("/")', "/")).toBe(true);
    expect(quotesUrl('await page.goto("/")', "/")).toBe(false);
    expect(quotesUrl('const parts = file.split("/")', "/")).toBe(false);
  });

  it("review: compares the method when the code says it", () => {
    expect(quotesUrl('await client.post("/api/models", body)', "/api/models", "POST")).toBe(true);
    expect(quotesUrl('await client.get("/api/models")', "/api/models", "POST")).toBe(false);
    expect(quotesUrl('await fetch("/api/models")', "/api/models", "POST")).toBe(false);
    expect(quotesUrl('await fetch("/api/models", { method: "POST", body })', "/api/models", "POST")).toBe(true);
    // A URL the code doesn't call with a known method matches any.
    expect(quotesUrl('await page.goto("/api/models")', "/api/models", "DELETE")).toBe(true);
  });

  it("review: reads fetch's method past nested options, and leaves an unreadable one unknown", () => {
    // Nested objects before the method.
    const nested = 'await fetch("/api/models", { headers: { "Content-Type": "application/json" }, method: "POST", body })';
    expect(quotesUrl(nested, "/api/models", "POST")).toBe(true);
    expect(quotesUrl(nested, "/api/models", "GET")).toBe(false);
    // Options the code doesn't spell out: the method is unknown, so it is not compared.
    expect(quotesUrl('await fetch("/api/models", init)', "/api/models", "POST")).toBe(true);
    expect(quotesUrl('await fetch("/api/models", { ...init })', "/api/models", "POST")).toBe(true);
    // fetch(url) alone is a GET.
    expect(quotesUrl('await fetch( "/api/models" )', "/api/models", "POST")).toBe(false);
    expect(quotesUrl('await fetch( "/api/models" )', "/api/models", "GET")).toBe(true);
    // A later call's method isn't read as this one's.
    expect(quotesUrl('await fetch("/api/models", { headers }); await fetch("/x", { method: "POST" })', "/api/models", "DELETE")).toBe(true);
  });
});

describe("isJsTestFile", () => {
  it("takes CBM's is_test or the test-path pattern, for JS and TS files outside vendored paths", () => {
    expect(isJsTestFile("src/a.ts", "true")).toBe(true);
    expect(isJsTestFile("tests/unit/a.test.ts", "")).toBe(true);
    expect(isJsTestFile("src/a.ts", "")).toBe(false);
    expect(isJsTestFile("tests/test_a.py", "true")).toBe(false);
    expect(isJsTestFile("node_modules/x/a.test.js", "true")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Cards and attribution, over a fake graph
// ---------------------------------------------------------------------------

type Row = unknown[];

interface FakeCall {
  from: string;
  fromLabel?: string;
  to: string;
  toLabel?: string;
  toName: string;
  toFile: string;
  callee: string | null;
  line: number | null;
  strategy?: string;
}

/** The graph CBM gives for the fixture: the test module's calls, a helper's call, HTTP calls and imports. */
function fixtureGraph(extra: { calls?: FakeCall[]; http?: Array<{ to: string; url: string | null; line: number | null }> } = {}): {
  graph: CardGraph;
  queries: string[];
} {
  const calls: FakeCall[] = [
    ...(extra.calls ?? []),
    { from: MODULE, to: `${LOADER}.ModelLoader.load`, toName: "load", toFile: "src/core/loader.ts", callee: "loader.load", line: 26, strategy: "unique_name" },
    { from: MODULE, to: `${LOADER}.ModelLoader.reload`, toName: "reload", toFile: "src/core/loader.ts", callee: "loader.reload", line: 31, strategy: "unique_name" },
    { from: MODULE, to: `${LOADER}.ModelLoader.cached`, toName: "cached", toFile: "src/core/loader.ts", callee: "loader.cached", line: 36, strategy: "unique_name" },
    // No callee name: placed by its line only.
    { from: MODULE, to: `${LOADER}.ModelLoader.isWarm`, toName: "isWarm", toFile: "src/core/loader.ts", callee: null, line: 36, strategy: "unique_name" },
    // First called at module scope, then by a case: CBM keeps the first line.
    { from: MODULE, to: `${LOADER}.loadLayers`, toName: "loadLayers", toFile: "src/core/loader.ts", callee: "loadLayers", line: 8, strategy: "import_map" },
    // Only in beforeEach: no case makes it.
    { from: MODULE, to: `${LOADER}.ModelLoader`, toLabel: "Class", toName: "ModelLoader", toFile: "src/core/loader.ts", callee: "ModelLoader", line: 22, strategy: "import_map" },
    // A helper in the test file, and its own call.
    { from: MODULE, to: `${MODULE}.renderPanel`, toName: "renderPanel", toFile: TEST_FILE, callee: "renderPanel", line: 58, strategy: "same_module" },
    { from: `${MODULE}.renderPanel`, fromLabel: "Function", to: `${P}.src.ui.Panel.Panel`, toName: "Panel", toFile: "src/ui/Panel.tsx", callee: "Panel", line: 11, strategy: "import_map" },
    { from: MODULE, to: `${MODULE}.test2`, toName: "test2", toFile: TEST_FILE, callee: "test2", line: 63, strategy: "same_module" },
    // Bound by a bare name into a file the test doesn't import.
    { from: MODULE, to: `${P}.src.audit.thing.index`, toName: "index", toFile: "src/audit/thing.ts", callee: "index", line: 42, strategy: "unique_name" },
    // Qualified: only a case calling `Model.load()` makes it, not one calling `loader.load()`.
    { from: MODULE, to: `${LOADER}.Model.load`, toName: "load", toFile: "src/core/loader.ts", callee: "Model.load", line: 99, strategy: "import_map_suffix" },
    // Bound to a symbol of another name: `path.join` to a function `path`.
    { from: MODULE, to: `${LOADER}.path`, toName: "path", toFile: "src/core/loader.ts", callee: "join", line: 27, strategy: "import_map" },
    // Test support outside a test file.
    { from: MODULE, to: `${P}.src.ui.testing.fakeLoader`, toName: "fakeLoader", toFile: "src/ui/testing.ts", callee: "fakeLoader", line: 26, strategy: "import_map" },
    // The runner's `it`, bound to a TOML key; and a test helper module.
    { from: MODULE, to: `${P}.bunfig.test`, toName: "test", toFile: "bunfig.toml", callee: "it", line: 25, strategy: "import_map" },
    { from: MODULE, to: `${P}.tests.helpers.h.goto`, toName: "goto", toFile: "tests/helpers/h.ts", callee: "goto", line: 74, strategy: "import_map" },
  ];
  const http = [
    ...(extra.http ?? []),
    { to: "__route__GET__/login", url: "/login", line: null },
    { to: "__route__POST__/sync", url: null, line: null },
  ];
  const queries: string[] = [];
  const graph: CardGraph = {
    project: P,
    async search() {
      return [];
    },
    async rows(cypher): Promise<Row[]> {
      queries.push(cypher);
      if (cypher.startsWith("MATCH (m:Module) RETURN m.file_path, m.qualified_name, m.is_test")) {
        return [
          [TEST_FILE, MODULE, "true"],
          ["src/core/loader.ts", LOADER, ""],
          ["tests/helpers/h.ts", `${P}.tests.helpers.h`, "true"],
          ["src/missing.test.ts", `${P}.src.missing.test`, "true"],
        ];
      }
      if (cypher.startsWith("MATCH (a)-[r:CALLS]->(b) WHERE a.file_path IN")) {
        return calls.map((c) => [c.from, c.fromLabel ?? "Module", TEST_FILE, c.to, c.toLabel ?? "Function", c.toName, c.toFile, c.callee, c.line, c.strategy ?? null]);
      }
      if (cypher.startsWith("MATCH (a)-[r:HTTP_CALLS]->(b) WHERE a.file_path IN")) {
        return http.map((h) => [MODULE, "Module", TEST_FILE, h.to, "Route", h.to, "", h.url, h.line]);
      }
      if (cypher.startsWith("MATCH (a)-[r:IMPORTS]->(b) WHERE a.file_path IN")) {
        return [
          [TEST_FILE, "src/ui/Panel.tsx"],
          [TEST_FILE, "src/core/loader.ts"],
        ];
      }
      return [];
    },
    async snippet() {
      return null;
    },
  };
  return { graph, queries };
}

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "dr-js-tests-"));
  mkdirSync(join(root, "src/ui"), { recursive: true });
  writeFileSync(join(root, TEST_FILE), FIXTURE);
  return root;
}

const EDGE_TYPES = new Set(["CALLS", "HTTP_CALLS"]);

describe("collectJsTestCases", () => {
  it("makes a decided card per case and a rejected card per suite, named by the title path", async () => {
    const { graph } = fixtureGraph();
    const tc = await collectJsTestCases(graph, (qn) => `id:${qn}`, { sourceRoot: fixtureRoot(), edgeTypes: EDGE_TYPES });
    const cases = tc.symbols.filter((s) => s.card.label === "TestCase");
    const suites = tc.symbols.filter((s) => s.card.label === "TestSuite");
    expect(cases).toHaveLength(9);
    expect(suites).toHaveLength(4);
    expect(cases.every((s) => s.tier0?.kind === "decide" && s.tier0.layer === "testing" && s.tier0.type === "testcasesketch" && s.tier0.rule === TEST_CASE_RULE)).toBe(true);
    expect(suites.every((s) => s.tier0?.kind === "reject" && s.tier0.rule === TEST_SUITE_RULE)).toBe(true);
    const first = cases[0];
    expect(first.qualifiedName).toBe(`${MODULE}::ModelLoader > loads every layer`);
    expect(first.card).toMatchObject({
      id: `id:${MODULE}::ModelLoader > loads every layer`,
      name: "ModelLoader > loads every layer",
      qualified_name: "src.ui.panel.test::ModelLoader > loads every layer",
      file_path: TEST_FILE,
      start_line: 25,
      end_line: 28,
      signature: "it",
    });
    expect(first.card.source).toContain("loader.load()");
    // A file it couldn't read (missing on disk) is skipped.
    expect(tc.filesRead).toEqual([TEST_FILE]);
    expect(tc.fileSymbols[TEST_FILE]).toContain("Playwright suite > logs in");
  });

  it("gives a repeated title in a file a numbered name", async () => {
    const { graph } = fixtureGraph();
    const root = fixtureRoot();
    writeFileSync(join(root, TEST_FILE), 'it("works", () => {});\nit("works", () => {});\n');
    const tc = await collectJsTestCases(graph, (qn) => qn, { sourceRoot: root, edgeTypes: EDGE_TYPES });
    expect(tc.symbols.map((s) => s.card.name)).toEqual(["works", "works #2"]);
  });

  it("attributes each call to the cases that make it, through helpers, and keeps only production calls the file imports", async () => {
    const { graph } = fixtureGraph();
    const tc = await collectJsTestCases(graph, (qn) => qn, { sourceRoot: fixtureRoot(), edgeTypes: EDGE_TYPES });
    const callsOf = (name: string) =>
      tc.edges
        .filter((e) => e.from.name === name)
        .map((e) => `${e.type} ${e.to.name}`)
        .sort();
    // POST /sync has no line and no case quotes its URL: in a file of several cases it goes to none.
    expect(callsOf("ModelLoader > loads every layer")).toEqual(["CALLS load"]);
    expect(callsOf('ModelLoader > skips the ${"slow"} path')).toEqual(["CALLS reload"]);
    // By name (cached) and by line only (isWarm, which CBM gives no callee for).
    expect(callsOf("ModelLoader > when the cache is warm > reuses the cache")).toEqual(["CALLS cached", "CALLS isWarm"]);
    // `index` was bound by name into a file the test doesn't import: dropped.
    expect(callsOf("ModelLoader > when the cache is warm > maps %s to %d")).toEqual([]);
    // Through the helper renderPanel to the component it renders.
    expect(callsOf("renders the panel")).toEqual(["CALLS Panel"]);
    // CBM's line for loadLayers is the module-scope call; the case is found by the name it calls.
    expect(callsOf("loads every layer")).toEqual(["CALLS loadLayers"]);
    // A route by the URL the case's text quotes; the test helper module's goto is not production code.
    expect(callsOf("Playwright suite > logs in")).toEqual(["HTTP_CALLS __route__GET__/login"]);
    expect(tc.edges.some((e) => e.to.name === "__route__POST__/sync")).toBe(false);
    // No edge ever reaches the TOML key, a test file or a suite.
    expect(tc.edges.some((e) => ["bunfig.toml", "tests/helpers/h.ts", "src/ui/testing.ts", TEST_FILE].includes(e.to.file ?? ""))).toBe(false);
    expect(tc.edges.some((e) => e.to.name === "path" || e.to.qualifiedName === `${LOADER}.Model.load`)).toBe(false);
    expect(tc.edges.some((e) => tc.symbols.find((s) => s.qualifiedName === e.from.qualifiedName)?.card.label === "TestSuite")).toBe(false);
    expect(tc.stats).toEqual({
      files: 1,
      filesWithTests: 1,
      cases: 9,
      suites: 4,
      casesWithCalls: 6,
      calls: 12,
      byName: 6,
      byLine: 1,
      byFile: 0,
      outsideCases: 3,
      notImported: 1,
      misbound: 1,
      edges: 7,
    });
    const card = tc.symbols.find((s) => s.card.name === "renders the panel")!.card;
    expect(card.callees).toContain("src.ui.Panel.Panel");
  });

  it("review: a call goes to the cases that name it and to the case its line is in", async () => {
    // Named by "ModelLoader > loads every layer" (loader.load), first called on line 31, in the
    // case that skips the slow path.
    const { graph } = fixtureGraph({
      calls: [{ from: MODULE, to: `${LOADER}.Cache.load`, toName: "load", toFile: "src/core/loader.ts", callee: "loader.load", line: 31, strategy: "unique_name" }],
    });
    const tc = await collectJsTestCases(graph, (qn) => qn, { sourceRoot: fixtureRoot(), edgeTypes: EDGE_TYPES });
    const casesCalling = tc.edges.filter((e) => e.to.qualifiedName === `${LOADER}.Cache.load`).map((e) => e.from.name).sort();
    expect(casesCalling).toEqual(["ModelLoader > loads every layer", 'ModelLoader > skips the ${"slow"} path']);
  });

  it("review: an HTTP call no case quotes, with no line, goes to the case only in a file of one case; a plain one to every case", async () => {
    const http = [
      { to: "__route__GET__/api/models", url: "/api/models", line: null },
      { to: "__route__POST__/sync", url: null, line: null },
    ];
    const calls: FakeCall[] = [{ from: MODULE, to: `${LOADER}.warmUp`, toName: "warmUp", toFile: "src/core/loader.ts", callee: "warmUp", line: null, strategy: "import_map" }];
    const root = fixtureRoot();
    // A longer path that starts with the route's is not a call of it.
    writeFileSync(join(root, TEST_FILE), 'it("lists elements", async () => { await client.get("/api/models/abc/elements"); });\n');
    const one = await collectJsTestCases(fixtureGraph({ http, calls }).graph, (qn) => qn, { sourceRoot: root, edgeTypes: EDGE_TYPES });
    expect(one.edges.map((e) => e.to.name).sort()).toEqual(["__route__GET__/api/models", "__route__GET__/login", "__route__POST__/sync", "warmUp"]);
    expect(one.stats.byFile).toBe(4);

    writeFileSync(
      join(root, TEST_FILE),
      'it("lists elements", async () => { await client.get("/api/models/abc/elements"); });\nit("lists models", async () => { await client.get("/api/models"); });\n'
    );
    const two = await collectJsTestCases(fixtureGraph({ http, calls }).graph, (qn) => qn, { sourceRoot: root, edgeTypes: EDGE_TYPES });
    const edges = two.edges.map((e) => `${e.from.name} -> ${e.to.name}`).sort();
    expect(edges).toEqual(["lists elements -> warmUp", "lists models -> __route__GET__/api/models", "lists models -> warmUp"]);
    expect(two.stats).toMatchObject({ byName: 1, byFile: 1 });
    // GET /login and POST /sync: counted as made by no case.
    expect(two.stats.outsideCases).toBe(one.stats.outsideCases + 2);
  });

  it("reads only the test files in scope, and makes no edge of a type the mapping doesn't map", async () => {
    const { graph, queries } = fixtureGraph();
    const none = await collectJsTestCases(graph, (qn) => qn, { sourceRoot: fixtureRoot(), files: new Set(["src/core/loader.ts"]), edgeTypes: EDGE_TYPES });
    expect(none.symbols).toEqual([]);
    const callsOnly = await collectJsTestCases(graph, (qn) => qn, { sourceRoot: fixtureRoot(), edgeTypes: new Set(["CALLS"]) });
    expect(callsOnly.edges.every((e) => e.type === "CALLS")).toBe(true);
    expect(queries.some((q) => q.includes("HTTP_CALLS"))).toBe(false);
  });
});

describe("an instance's method called in a test (#2774)", () => {
  const FILE = "tests/storage.test.ts";
  const T = `${P}.tests.storage.test`;
  const CORE = "src/core/storage.ts";
  const OTHER = "src/other/storage.ts";
  const method = (cls: string, name: string, file: string): Row => [`${P}.${file.replace(/\.ts$/, "").replaceAll("/", ".")}.${cls}.${name}`, name, file, `${P}.${file.replace(/\.ts$/, "").replaceAll("/", ".")}.${cls}`];
  const METHODS = [method("Storage", "load", CORE), method("Storage", "save", CORE), method("Storage", "load", OTHER), method("Storage", "wipe", OTHER)];

  /** The methods each case links, by title. `users` are other test files that import Storage's file. */
  async function linked(source: string, users: Record<string, string> = {}, returns = ": Promise<Storage | null>", world: { calls?: Row[]; imports?: Row[] } = {}) {
    const root = mkdtempSync(join(tmpdir(), "dr-instance-"));
    mkdirSync(join(root, "tests"), { recursive: true });
    const files: Record<string, string> = { [FILE]: source, ...users };
    for (const [f, text] of Object.entries(files)) writeFileSync(join(root, f), text);
    const queries: string[] = [];
    const graph: CardGraph = {
      project: P,
      async search() {
        return [];
      },
      async rows(cypher): Promise<Row[]> {
        queries.push(cypher);
        if (cypher.startsWith("MATCH (m:Module) RETURN")) return Object.keys(files).map((f) => [f, `${P}.${f.replace(/\.ts$/, "").replaceAll("/", ".")}`, "true"]);
        if (cypher.startsWith("MATCH (a)-[r:CALLS]->(b) WHERE a.file_path IN")) return world.calls ?? [[T, "Module", FILE, `${P}.src.core.open.openStorage`, "Function", "openStorage", "src/core/open.ts", "openStorage", 1, "import_map"]];
        if (cypher.startsWith("MATCH (a)-[r:IMPORTS]->(b) WHERE a.file_path IN")) return world.imports?.filter(([from]) => from === FILE) ?? [[FILE, CORE], [FILE, "src/core/open.ts"]];
        if (cypher.startsWith("MATCH (m:Method)")) return METHODS;
        if (cypher.includes("f.return_type")) return [[`${P}.src.core.open.openStorage`, returns]];
        if (cypher.includes("WHERE a.file_path IN")) return [["src/core/open.ts", CORE]];
        if (cypher.includes("WHERE b.file_path IN") && world.imports) return world.imports.filter(([, to]) => cypher.includes(`'${to}'`));
        if (cypher.includes("WHERE b.file_path IN")) return Object.keys(files).map((f) => [f, CORE]);
        return [];
      },
      async snippet() {
        return null;
      },
    };
    const tc = await collectJsTestCases(graph, (qn) => qn, { sourceRoot: root, edgeTypes: new Set(["CALLS"]), files: new Set([FILE]) });
    const calls: Record<string, string[]> = {};
    for (const e of tc.edges) if (e.to.qualifiedName.includes(".Storage.")) (calls[e.from.name] ??= []).push(e.to.qualifiedName.slice(P.length + 1));
    return { calls, testFiles: tc.methodTestFiles, queries };
  }
  const IMPORTS = 'import { Storage } from "../src/core/storage.js";\nimport { openStorage } from "../src/core/open.js";\n';
  const LOAD = "src.core.storage.Storage.load";

  it("links the method of a class the test constructs, also through a hook or a helper of the file", async () => {
    const { calls } = await linked(
      `${IMPORTS}let s: Storage;\nbeforeEach(() => { s = new Storage(); });\nfunction make() { return new Storage(); }\nasync function saved(x: Storage) { const own = new Storage(); await own.save(); }\n` +
        'it("here", () => { const own = new Storage(); own.load(); });\nit("hook", async () => { await s.load(); });\nit("maker", () => { make().load(); });\nit("helper", async () => { await saved(s); });\nit("two", () => { s.load(); s.save(); });\n'
    );
    expect(calls).toEqual({ here: [LOAD], hook: [LOAD], maker: [LOAD], helper: ["src.core.storage.Storage.save"], two: [LOAD, "src.core.storage.Storage.save"] });
  });

  it("links the method of what a production factory is declared to return", async () => {
    const body = `${IMPORTS}it("made", async () => { const s = await openStorage(); await s!.load(); });\n`;
    expect((await linked(body)).calls).toEqual({ made: [LOAD] });
    expect((await linked(body, {}, ": Promise<Storage | Cache>")).calls).toEqual({});
    expect((await linked(body, {}, ": Storage[]")).calls).toEqual({});
  });

  it("links nothing for a stand-in, a parameter or a class of another module", async () => {
    const { calls } = await linked(
      `${IMPORTS}import { Remote } from "remote-kit";\nclass Fake extends Storage {}\nfunction use(s: any) { s.load(); }\n` +
        'it("stand-in", () => { new Fake().load(); });\nit("object", () => { const s = { load() {} }; s.load(); });\nit("parameter", () => { use(new Fake()); });\nit("package", () => { new Remote().load(); });\n' +
        'it("either", () => { const s = flag ? new Storage() : other; s.load(); });\nit("shadowed", () => { const Storage = Fake; new Storage().load(); });\nit("elsewhere", () => { new Storage().wipe(); });\n'
    );
    expect(calls).toEqual({});
  });

  it("reads the class from the module its name is imported by, not from another the file imports", async () => {
    const constructed = (cls: string, file: string): Row => [T, "Module", FILE, `${P}.${file.replace(/\.ts$/, "").replaceAll("/", ".")}.${cls}`, "Class", cls, file, "Storage", 1, "import_map"];
    const both = { imports: [[FILE, CORE], [FILE, OTHER]] as Row[], calls: [constructed("Storage", OTHER)] };
    const other = 'import { Storage } from "../src/other/storage.js";\nimport { helper } from "../src/core/storage.js";\n';
    // `save` is inherited there: whose it is, is not said.
    expect((await linked(`${other}it("a", () => { const s = new Storage(); s.load(); s.save(); });\n`, {}, undefined, both)).calls).toEqual({ a: ["src.other.storage.Storage.load"] });
    const stub = 'import Storage from "./memory-storage.js";\nimport { Storage as Real } from "../src/core/storage.js";\n';
    expect((await linked(`${stub}it("a", () => { new Storage().load(); });\n`, {}, undefined, { imports: [[FILE, CORE], [FILE, "tests/memory-storage.ts"]], calls: [] })).calls).toEqual({});
    const index = 'import { Storage } from "../src/index.js";\nit("a", () => { new Storage().load(); });\n';
    const users = Object.fromEntries(["b", "c", "d"].map((f) => [`tests/${f}.test.ts`, index]));
    const imports = [FILE, ...Object.keys(users)].map((f): Row => [f, "src/index.ts"]);
    const { calls, testFiles } = await linked(index, users, undefined, { imports, calls: [constructed("Storage", CORE)] });
    expect(calls).toEqual({ a: [LOAD] });
    expect(testFiles.get(`${P}.${LOAD}`)).toBe(4);
    // One that takes another class from the same index file calls another `load`.
    const config = Object.fromEntries(Object.keys(users).map((f) => [f, index.replaceAll("Storage", "Config")]));
    expect((await linked(index, config, undefined, { imports, calls: [constructed("Storage", CORE)] })).testFiles.get(`${P}.${LOAD}`)).toBe(1);
  });

  it("counts the files that call a factory by its own name, when the run's test renames it", async () => {
    const user = 'import { openStorage } from "../src/core/open.js";\nit("a", async () => { (await openStorage()).load(); });\n';
    const users = Object.fromEntries(["b", "c", "d"].map((f) => [`tests/${f}.test.ts`, user]));
    const imports = [FILE, ...Object.keys(users)].map((f): Row => [f, "src/core/open.ts"]);
    const calls: Row[] = [[T, "Module", FILE, `${P}.src.core.open.openStorage`, "Function", "openStorage", "src/core/open.ts", "open", 1, "import_map"]];
    const { testFiles } = await linked('import { openStorage as open } from "../src/core/open.js";\nit("a", async () => { (await open()).load(); });\n', users, undefined, { imports, calls });
    expect(testFiles.get(`${P}.${LOAD}`)).toBe(4);
  });

  it("links nothing for a class of a module the file mocks", async () => {
    const call = 'it("a", () => { new Storage().load(); });\n';
    for (const mock of ['vi.mock("../src/core/storage.js")', 'jest.mock("../src/core/storage")', 'vi.mock(import("../src/core/storage.js"))']) expect((await linked(`${mock};\n${IMPORTS}${call}`)).calls).toEqual({});
    // A package is not the project's file of that name.
    expect((await linked(`vi.mock("storage");\n${IMPORTS}${call}`)).calls).toEqual({ a: [LOAD] });
    expect((await linked(`vi.mock("../src/core/open.js");\n${IMPORTS}${call}`)).calls).toEqual({ a: [LOAD] });
  });

  it("counts the project's test files that call the method, and asks nothing of the graph for a file that calls none", async () => {
    const user = 'import { Storage } from "../src/core/storage.js";\nit("x", () => { new Storage().load(); });\n';
    const { testFiles } = await linked(`${IMPORTS}it("a", () => { new Storage().load(); });\n`, { "tests/b.test.ts": user, "tests/c.test.ts": user.replace("load", "save") });
    expect([...testFiles]).toEqual([[`${P}.${LOAD}`, 2]]);
    const { queries } = await linked(`${IMPORTS}it("a", () => { openStorage(); });\n`);
    expect(queries.some((q) => q.startsWith("MATCH (m:Method)"))).toBe(false);
  });
});

describe("testCaseLinesIn (#2607)", () => {
  it("gives each case's lines under its title path, cases only, for the test files asked for", async () => {
    const { graph } = fixtureGraph();
    const lines = await testCaseLinesIn(graph, [TEST_FILE, "src/core/loader.ts"], fixtureRoot());
    expect([...lines.keys()]).toEqual([TEST_FILE]);
    const cases = lines.get(TEST_FILE)!;
    expect(cases).toHaveLength(9);
    expect(cases[0]).toEqual({ qualifiedName: `${MODULE}::ModelLoader > loads every layer`, name: "ModelLoader > loads every layer", start: 25, end: 28 });
    // A describe block is no sketch: its title is not among them.
    expect(cases.map((c) => c.name)).not.toContain("ModelLoader");
    expect(cases.map((c) => c.name)).toContain("Playwright suite > logs in");
  });

  it("names a repeated title as the sketch's symbol does, and reads nothing for a file not asked for", async () => {
    const { graph } = fixtureGraph();
    const root = fixtureRoot();
    writeFileSync(join(root, TEST_FILE), 'it("works", () => {});\nit("works", () => {});\n');
    const lines = await testCaseLinesIn(graph, [TEST_FILE], root);
    expect(lines.get(TEST_FILE)!.map((c) => [c.name, c.start, c.end])).toEqual([["works", 1, 1], ["works #2", 2, 2]]);
    expect((await testCaseLinesIn(graph, ["src/other.test.ts"], root)).size).toBe(0);
  });

  it("asks the graph for no edges and no imports: only what the test cases' lines need", async () => {
    const { graph, queries } = fixtureGraph();
    await testCaseLinesIn(graph, [TEST_FILE], fixtureRoot());
    expect(queries.filter((q) => /CALLS|IMPORTS/.test(q))).toEqual([]);
  });

  it("CbmAnalyzer.symbolLines keeps the graph's own lines when the test reader fails, and says so", async () => {
    const failing: CardGraph = {
      project: P,
      async search() {
        return [];
      },
      async rows(cypher) {
        if (cypher.includes("(m:Module)")) throw new Error("module query timed out");
        return [[`${P}.src.core.loader.load`, "src/core/loader.ts", "load", 3, 9]];
      },
      async snippet() {
        return null;
      },
    };
    const analyzer = Object.create(CbmAnalyzer.prototype) as CbmAnalyzer;
    (analyzer as any).withCodeGraph = async (_root: string, read: (g: CardGraph) => Promise<unknown>) => read(failing);
    const warned: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => void warned.push(args.join(" "));
    try {
      const lines = await analyzer.symbolLines("/repo", ["src/core/loader.ts"]);
      expect(lines.get("src/core/loader.ts")).toEqual([{ qualifiedName: `${P}.src.core.loader.load`, name: "load", start: 3, end: 9 }]);
    } finally {
      console.warn = original;
    }
    expect(warned.join("\n")).toContain("module query timed out");
  });
});

// ---------------------------------------------------------------------------
// Through extraction and the plan
// ---------------------------------------------------------------------------

function hasTriple(id: string): boolean {
  const p = id.split(".");
  return p.length === 5 && getValidRelationships(`${p[0]}.${p[1]}`, p[2], `${p[3]}.${p[4]}`).length > 0;
}

const EMPTY_MODEL = { elements: new Map(), getRelationship: () => undefined } as any;

/** The agent's own decision for every Tier 0 outcome (a kept project rule): planElements stages only decisions, never suggestions (#1579). */
function asDecisions<T extends { symbols: Array<{ tier0?: { rule: string } | null }> }>(extraction: T): T {
  return { ...extraction, symbols: extraction.symbols.map((s) => (s.tier0 ? { ...s, tier0: { ...s.tier0, rule: `project:${s.tier0.rule}` } } : s)) };
}

describe("test cases through extraction and the plan", () => {
  it("stages each case as an automated test case sketch with its source, and counts the cards", async () => {
    const { graph } = fixtureGraph();
    const root = fixtureRoot();
    const extraction = await collectExtraction(graph, CONFIG, "cbm", { sourceRoot: root });
    expect(extraction.summary).toMatchObject({ cards: 13, decided: 9, rejected: 4 });
    expect(extraction.testCases).toMatchObject({ cases: 9, suites: 4 });
    expect(extraction.testFiles).toEqual([TEST_FILE]);
    const plan = planElements(asDecisions(extraction), EMPTY_MODEL, { fileExists: () => true });
    const add = plan.adds.find((a) => a.name === "ModelLoader > when the cache is warm > reuses the cache")!;
    expect(add).toMatchObject({
      id: "testing.testcasesketch.model-loader-when-the-cache-is-warm-reuses-the-cache",
      layer: "testing",
      type: "testcasesketch",
      attributes: { status: "automated" },
      sourceReference: { provenance: "extracted", locations: [{ file: TEST_FILE, symbol: "ModelLoader > when the cache is warm > reuses the cache" }] },
      rule: `project:${TEST_CASE_RULE}`,
    });
    expect(plan.adds.filter((a) => a.layer === "testing")).toHaveLength(9);
    expect(plan.rejected).toBe(4);
  });

  it("lists a modelled sketch named for a describe block as gone: no test has that title (#1589)", async () => {
    const { graph } = fixtureGraph();
    const extraction = await collectExtraction(graph, CONFIG, "cbm", { sourceRoot: fixtureRoot() });
    const sketch = (id: string, symbol: string) => ({
      id,
      layer: "testing",
      type: "testcasesketch",
      name: id,
      attributes: {},
      status: "unchanged",
      sourceReference: { provenance: "extracted", locations: [{ file: TEST_FILE, symbol }] },
    });
    const model = {
      elements: new Map([
        ["testing.testcasesketch.suite", sketch("testing.testcasesketch.suite", "ModelLoader")],
        ["testing.testcasesketch.case", sketch("testing.testcasesketch.case", "ModelLoader > when the cache is warm > reuses the cache")],
        ["testing.testcasesketch.nothing", sketch("testing.testcasesketch.nothing", "ModelLoader > a test nobody wrote")],
      ]),
      getRelationship: () => undefined,
    } as any;
    const gone = planElements(extraction, model, { fileExists: () => true }).candidateDeletes;
    expect(gone.map((d) => d.id)).toEqual(["testing.testcasesketch.nothing", "testing.testcasesketch.suite"]);
    expect(gone.find((d) => d.id.endsWith(".suite"))!.detail).toContain("describe block titled ModelLoader");
    expect(gone.find((d) => d.id.endsWith(".nothing"))!.detail).toContain("no test titled");
  });

  it("classify --tier0-only counts the same test cards as extraction", async () => {
    const { graph } = fixtureGraph();
    const root = fixtureRoot();
    const report = await classifyTier0(graph, CONFIG.rules, "cbm", { sourceRoot: root });
    const extraction = await collectExtraction(graph, CONFIG, "cbm", { sourceRoot: root });
    expect(report.summary).toMatchObject({ cards: extraction.summary.cards, decided: extraction.summary.decided, rejected: extraction.summary.rejected });
    expect(report.summary).toMatchObject({ cards: 13, decided: 9, rejected: 4, by_rule: { [TEST_CASE_RULE]: 9, [TEST_SUITE_RULE]: 4 }, by_target: { "testing.testcasesketch": 9 } });
    const loads = report.results.find((r) => r.name === "ModelLoader > loads every layer")!;
    expect(loads).toMatchObject({ label: "TestCase", file_path: TEST_FILE, start_line: 25, tier0: { kind: "decide", rule: TEST_CASE_RULE } });
  });

  it("classify filters test cards by label, file pattern, exclusion and limit, and needs the source root", async () => {
    const { graph } = fixtureGraph();
    const root = fixtureRoot();
    const only = await classifyTier0(graph, CONFIG.rules, "cbm", { sourceRoot: root, labels: ["TestCase"] });
    expect(only.summary).toMatchObject({ cards: 9, decided: 9, rejected: 0 });
    expect((await classifyTier0(graph, CONFIG.rules, "cbm", { sourceRoot: root, labels: ["Class"] })).summary.cards).toBe(0);
    expect((await classifyTier0(graph, CONFIG.rules, "cbm", { sourceRoot: root, filePattern: "src/ui/**" })).summary.cards).toBe(13);
    expect((await classifyTier0(graph, CONFIG.rules, "cbm", { sourceRoot: root, filePattern: "src/core/**" })).summary.cards).toBe(0);
    expect((await classifyTier0(graph, CONFIG.rules, "cbm", { sourceRoot: root, exclude: /\.test\.tsx$/ })).summary.cards).toBe(0);
    expect((await classifyTier0(graph, CONFIG.rules, "cbm", { sourceRoot: root, limit: 5 })).summary.cards).toBe(5);
    const progress: Array<[number, number]> = [];
    await classifyTier0(graph, CONFIG.rules, "cbm", { sourceRoot: root, onProgress: (d, t) => progress.push([d, t]) });
    expect(progress.every(([, t]) => t === 13)).toBe(true);
    expect((await classifyTier0(graph, CONFIG.rules, "cbm")).summary.cards).toBe(0);
  });

  it("links a case to what it calls with tests, a class's member only when the test file refers to the class", async () => {
    const { graph } = fixtureGraph();
    const tc = await collectJsTestCases(graph, (qn) => qn, { sourceRoot: fixtureRoot(), edgeTypes: EDGE_TYPES });
    const extraction = (refersToClass: boolean): ExtractionGraph => ({
      analyzer: "cbm",
      project: P,
      config: CONFIG,
      symbols: tc.symbols,
      edges: [
        ...tc.edges,
        // The module's own `new ModelLoader(...)`: the file refers to the class.
        ...(refersToClass
          ? [{ type: "CALLS", from: { qualifiedName: MODULE, name: TEST_FILE, file: TEST_FILE }, to: { qualifiedName: `${LOADER}.ModelLoader`, name: "ModelLoader", file: "src/core/loader.ts" } }]
          : []),
      ],
      fileSymbols: {},
      routes: [],
      summary: { cards: 0, decided: 0, rejected: 0, narrowed: 0, undecided: 0, no_source: 0 },
    });
    const elementOf = new Map<string, string>();
    const elements = new Map<string, { layer: string; type: string }>();
    for (const s of tc.symbols) {
      if (s.card.label !== "TestCase") continue;
      const id = `testing.testcasesketch.case-${elementOf.size}`;
      elementOf.set(s.qualifiedName, id);
      elements.set(id, { layer: "testing", type: "testcasesketch" });
    }
    elementOf.set(`${LOADER}.ModelLoader`, "application.applicationcomponent.model-loader");
    elements.set("application.applicationcomponent.model-loader", { layer: "application", type: "applicationcomponent" });
    elementOf.set(`${LOADER}.loadLayers`, "application.applicationfunction.load-layers");
    elements.set("application.applicationfunction.load-layers", { layer: "application", type: "applicationfunction" });

    const loads = elementOf.get(`${MODULE}::ModelLoader > loads every layer`)!;
    const topLoads = elementOf.get(`${MODULE}::loads every layer`)!;
    const withClass = planRelationships(extraction(true), EMPTY_MODEL, elementOf, elements, hasTriple).relationships;
    expect(withClass).toContainEqual(
      expect.objectContaining({ source: loads, predicate: "tests", target: "application.applicationcomponent.model-loader", edge: "CALLS" })
    );
    expect(withClass).toContainEqual(
      expect.objectContaining({ source: topLoads, predicate: "tests", target: "application.applicationfunction.load-layers", edge: "CALLS" })
    );
    expect(withClass.every((r) => r.predicate === "tests" && r.sourceLayer === "testing")).toBe(true);

    // Without a reference to the class, a call to one of its members is a name match, not a test of it.
    const withoutClass = planRelationships(extraction(false), EMPTY_MODEL, elementOf, elements, hasTriple).relationships;
    expect(withoutClass.some((r) => r.target === "application.applicationcomponent.model-loader")).toBe(false);
    expect(withoutClass.some((r) => r.target === "application.applicationfunction.load-layers")).toBe(true);
  });

  it("lists a modelled test case whose title the file no longer has as a candidate delete", async () => {
    const { graph } = fixtureGraph();
    const extraction = await collectExtraction(graph, CONFIG, "cbm", { sourceRoot: fixtureRoot(), checkFiles: [TEST_FILE] });
    const element = (id: string, symbol: string, provenance = "extracted") => ({
      id,
      layer: "testing",
      type: "testcasesketch",
      name: symbol,
      status: "active",
      attributes: {},
      sourceReference: { provenance, locations: [{ file: TEST_FILE, symbol }] },
    });
    const existing = {
      elements: new Map([
        ["testing.testcasesketch.gone", element("testing.testcasesketch.gone", "ModelLoader > loads a layer that was renamed")],
        ["testing.testcasesketch.kept", element("testing.testcasesketch.kept", "renders the panel")],
        // Written by hand: its symbol may be prose that names no title, so it isn't judged by titles.
        ["testing.testcasesketch.by-hand", element("testing.testcasesketch.by-hand", "the panel's loading states", "manual")],
      ]),
      getRelationship: () => undefined,
    } as any;
    const plan = planElements(asDecisions(extraction), existing, { fileExists: () => true, fileText: () => FIXTURE });
    expect(plan.candidateDeletes.map((d) => [d.id, d.evidence])).toEqual([["testing.testcasesketch.gone", "symbol-missing"]]);
  });

  it("a test whose callback is a call is a case, and its sketch is not a candidate delete (#2592)", async () => {
    const { graph } = fixtureGraph();
    const root = fixtureRoot();
    writeFileSync(join(root, TEST_FILE), WRAPPED_TESTS);
    const extraction = await collectExtraction(graph, CONFIG, "cbm", { sourceRoot: root, checkFiles: [TEST_FILE] });
    expect(extraction.testCases).toMatchObject({ cases: 6, suites: 3 });
    expect(extraction.testCaseTitles?.[TEST_FILE]).toContain("Exporter > wrapped literal");
    expect(extraction.testCaseTitles?.[TEST_FILE]).toContain("Exporter > wrapped named");
    const sketch = (symbol: string) => ({
      id: `testing.testcasesketch.${symbol.replace(/\W+/g, "-")}`,
      layer: "testing",
      type: "testcasesketch",
      name: symbol,
      status: "active",
      attributes: {},
      sourceReference: { provenance: "extracted", locations: [{ file: TEST_FILE, symbol }] },
    });
    const symbols = ["Exporter > plain literal", "Exporter > wrapped literal", "Exporter > wrapped named", "Exporter > nested > wrapped in a nested suite", "Exporter > deleted test"];
    const model = { elements: new Map(symbols.map((s) => [sketch(s).id, sketch(s)])), getRelationship: () => undefined } as any;
    const plan = planElements(extraction, model, { fileExists: () => true, fileText: () => WRAPPED_TESTS });
    expect(plan.candidateDeletes.map((d) => d.symbol)).toEqual(["Exporter > deleted test"]);
    expect(plan.candidateDeletes[0].detail).toContain("no test titled");
  });

  it("a sketch whose title the file still quotes, that no read test names, is not called missing (#2592)", async () => {
    const { graph } = fixtureGraph();
    const root = fixtureRoot();
    // `scenario(...)` is a runner's own test function: the reader doesn't know it, so it reads no case for it.
    const text = ['it("read as a test", () => {});', 'scenario("a title only a custom function names", () => {});', 'it("repeated", () => {});', ""].join("\n");
    writeFileSync(join(root, TEST_FILE), text);
    const extraction = await collectExtraction(graph, CONFIG, "cbm", { sourceRoot: root, checkFiles: [TEST_FILE] });
    expect(extraction.testCaseTitles?.[TEST_FILE]).toEqual(["read as a test", "repeated"]);
    const sketch = (symbol: string) => ({
      id: `testing.testcasesketch.${symbol.replace(/\W+/g, "-")}`,
      layer: "testing",
      type: "testcasesketch",
      name: symbol,
      status: "active",
      attributes: {},
      sourceReference: { provenance: "extracted", locations: [{ file: TEST_FILE, symbol }] },
    });
    const symbols = ["a title only a custom function names", "a title nobody writes", "repeated #2"];
    const model = { elements: new Map(symbols.map((s) => [sketch(s).id, sketch(s)])), getRelationship: () => undefined } as any;
    const plan = planElements(extraction, model, { fileExists: () => true, fileText: () => text });
    // The quoted title is left for the agent to check; a title the file never writes, and a second of a repeated title the file has once, are gone.
    expect(plan.candidateDeletes.map((d) => d.symbol).sort()).toEqual(["a title nobody writes", "repeated #2"]);
    // ... and it is listed, not skipped silently (#2600): the sketch, its file and title, why, and what to read. Not a candidate delete.
    expect(plan.sketchesToCheck).toHaveLength(1);
    expect(plan.sketchesToCheck[0]).toMatchObject({
      id: "testing.testcasesketch.a-title-only-a-custom-function-names",
      locations: [{ file: TEST_FILE, symbol: "a title only a custom function names" }],
      why: "title-still-quoted",
    });
    expect(plan.sketchesToCheck[0].detail).toContain("still quotes the title");
    expect(plan.candidateDeletes.map((d) => d.id)).not.toContain(plan.sketchesToCheck[0].id);
  });

  it("a sketch with several locations that quote the title is listed once, with its locations (#2609)", async () => {
    const { graph } = fixtureGraph();
    const root = fixtureRoot();
    const text = ['scenario("a title only a custom function names", () => {});', ""].join("\n");
    writeFileSync(join(root, TEST_FILE), text);
    const extraction = await collectExtraction(graph, CONFIG, "cbm", { sourceRoot: root, checkFiles: [TEST_FILE] });
    const symbol = "a title only a custom function names";
    const id = "testing.testcasesketch.a-title-only-a-custom-function-names";
    const element = {
      id,
      layer: "testing",
      type: "testcasesketch",
      name: symbol,
      status: "active",
      attributes: {},
      // The same title twice in one file, and once more: three locations, two of them the same place.
      sourceReference: {
        provenance: "extracted",
        locations: [
          { file: TEST_FILE, symbol },
          { file: TEST_FILE, symbol },
        ],
      },
    };
    const model = { elements: new Map([[id, element]]), getRelationship: () => undefined } as any;
    const plan = planElements(extraction, model, { fileExists: () => true, fileText: () => text });
    expect(plan.sketchesToCheck).toHaveLength(1);
    expect(plan.sketchesToCheck[0]).toMatchObject({ id, locations: [{ file: TEST_FILE, symbol }] });
  });

  it("a sketch quoted in two files is one entry naming both, and not a candidate delete (#2609)", async () => {
    const { graph } = fixtureGraph();
    const root = fixtureRoot();
    const text = ['scenario("a title only a custom function names", () => {});', ""].join("\n");
    writeFileSync(join(root, TEST_FILE), text);
    const extraction = await collectExtraction(graph, CONFIG, "cbm", { sourceRoot: root, checkFiles: [TEST_FILE] });
    const symbol = "a title only a custom function names";
    const id = "testing.testcasesketch.a-title-only-a-custom-function-names";
    const other = "src/other/quoted.test.ts";
    const element = {
      id,
      layer: "testing",
      type: "testcasesketch",
      name: symbol,
      status: "active",
      attributes: {},
      sourceReference: {
        provenance: "extracted",
        locations: [
          { file: TEST_FILE, symbol },
          { file: other, symbol },
        ],
      },
    };
    const model = { elements: new Map([[id, element]]), getRelationship: () => undefined } as any;
    // Both files quote the title and neither has a test with it. The second is a test file the reader read too.
    const twice = { ...extraction, testFiles: [...(extraction.testFiles ?? []), other], testCaseTitles: { ...(extraction.testCaseTitles ?? {}), [other]: [] } };
    const plan = planElements(twice, model, { fileExists: () => true, fileText: () => text });
    expect(plan.sketchesToCheck).toHaveLength(1);
    expect(plan.sketchesToCheck[0].locations.map((l) => l.file).sort()).toEqual([other, TEST_FILE].sort());
    expect(plan.sketchesToCheck[0].detail).toContain("2 files still quote the title");
    expect(plan.candidateDeletes.map((d) => d.id)).not.toContain(id);
  });

  it("review: caps a long test title's id with a stable hash, and keeps the full title as name and symbol", async () => {
    const root = fixtureRoot();
    const long = (end: string) =>
      `exports the whole model with every layer, relationship and annotation intact when the user asks for a full backup ${end}`;
    writeFileSync(join(root, TEST_FILE), `describe("export", () => {\n  it("${long("first")}", () => {});\n  it("${long("second")}", () => {});\n});\n`);
    const { graph } = fixtureGraph();
    const extraction = await collectExtraction(graph, CONFIG, "cbm", { sourceRoot: root });
    const adds = planElements(asDecisions(extraction), EMPTY_MODEL, { fileExists: () => true }).adds.filter((a) => a.layer === "testing");
    expect(adds).toHaveLength(2);
    for (const [i, end] of ["first", "second"].entries()) {
      const a = adds[i];
      expect(a.name).toBe(`export > ${long(end)}`);
      expect(a.sourceReference?.locations[0].symbol).toBe(`export > ${long(end)}`);
      const slug = a.id.slice("testing.testcasesketch.".length);
      expect(slug.length).toBeLessThanOrEqual(MAX_ID_SLUG + 9);
      expect(slug).toMatch(/^export-exports-the-whole-model[a-z0-9-]*-[0-9a-f]{8}$/);
      // Stable: the same title gives the same id.
      expect(extractedElementId("testing", "testcasesketch", a.name)).toBe(a.id);
    }
    // Titles that differ only past the cut get different ids.
    expect(adds[0].id).not.toBe(adds[1].id);
    // A short name is kept whole.
    expect(extractedElementId("testing", "testcasesketch", "renders the panel")).toBe("testing.testcasesketch.renders-the-panel");
  });

  it("stages only the test cases a since range changed, leaving the untouched ones in a touched file alone (#1364)", async () => {
    const { graph } = fixtureGraph();
    const extraction = await collectExtraction(graph, CONFIG, "cbm", { sourceRoot: fixtureRoot() });
    // Lines 25-28 hold "loads every layer": the range changed only those.
    const changes = { base: "abc", changed: new Set([TEST_FILE]), deleted: new Map(), hunks: new Map([[TEST_FILE, [[26, 26]] as Array<[number, number]>]]) } as any;
    const plan = planElements(asDecisions(extraction), EMPTY_MODEL, { fileExists: () => true, changes });
    expect(plan.adds.filter((a) => a.layer === "testing").map((a) => a.name)).toEqual(["ModelLoader > loads every layer"]);
    expect(plan.tally.untouched).toBe(8);
    // A file the range added is all new: every case is staged.
    const added = { ...changes, hunks: new Map([[TEST_FILE, "all"]]) };
    expect(planElements(asDecisions(extraction), EMPTY_MODEL, { fileExists: () => true, changes: added }).adds.filter((a) => a.layer === "testing")).toHaveLength(9);
    // Without the changed lines, every case of a changed file is the range's.
    const noLines = { ...changes, hunks: undefined };
    expect(planElements(asDecisions(extraction), EMPTY_MODEL, { fileExists: () => true, changes: noLines }).adds.filter((a) => a.layer === "testing")).toHaveLength(9);
  });

  it("reports a planned sketch a test is likely the build of instead of staging a duplicate (#1255)", async () => {
    const { graph } = fixtureGraph();
    const extraction = await collectExtraction(graph, CONFIG, "cbm", { sourceRoot: fixtureRoot() });
    const sketch = (id: string, name: string, locations: Array<{ file: string; symbol?: string }>) => ({
      id,
      layer: "testing",
      type: "testcasesketch",
      name,
      status: "active",
      attributes: {},
      sourceReference: { provenance: "manual", locations },
    });
    const existing = {
      elements: new Map([
        // Short planned names: a suffix of the full title, and a prefix of another.
        ["testing.testcasesketch.reuses-the-cache", sketch("testing.testcasesketch.reuses-the-cache", "reuses the cache", [{ file: TEST_FILE }])],
        ["testing.testcasesketch.renders-the-panel-planned", sketch("testing.testcasesketch.renders-the-panel-planned", "renders the panel when it loads", [{ file: TEST_FILE, symbol: "renders the panel when it loads" }])],
        // Too short to say anything, and another file's.
        ["testing.testcasesketch.loads", sketch("testing.testcasesketch.loads", "loads", [])],
        ["testing.testcasesketch.other", sketch("testing.testcasesketch.other", "maps a to 1", [{ file: "src/other.test.ts", symbol: "maps a to 1" }])],
      ]),
      getRelationship: () => undefined,
    } as any;
    const plan = planElements(asDecisions(extraction), existing, { fileExists: () => true });
    expect(plan.adds.find((a) => a.name === "ModelLoader > when the cache is warm > reuses the cache")).toBeUndefined();
    const card = plan.undecided.find((c) => c.symbol === "ModelLoader > when the cache is warm > reuses the cache")!;
    expect(card).toMatchObject({ kind: "ambiguous", candidates: ["testing.testcasesketch"] });
    expect(card.reason).toContain("testing.testcasesketch.reuses-the-cache");
    expect(card.reason).not.toContain("testing.testcasesketch.other");
    // A test with no near sketch is staged as before.
    expect(plan.adds.find((a) => a.name === "ModelLoader > loads every layer")).toBeDefined();
  });

  it("keeps the line rule for a test case card under detect_changes seeds, which never name DR's own cards", () => {
    const testCase = (label: string, qn: string, lines: [number, number]) =>
      ({
        id: "testing.testcasesketch.x",
        layer: "testing",
        type: "testcasesketch",
        name: "x",
        attributes: {},
        rule: TEST_CASE_RULE,
        symbol: {
          qualifiedName: qn,
          card: { id: qn, label, name: "x", qualified_name: qn, file_path: TEST_FILE, start_line: lines[0], end_line: lines[1], signature: null, docstring: null },
          facts: { decorators: [], decorator_names: [], file_importers: 0, methods: 0, usage_files: 0 },
          tier0: null,
        },
      }) as any;
    const hunks = new Map([[TEST_FILE, [[12, 12]] as Array<[number, number]>]]);
    // Seeds from the analyzer name only its own nodes: neither case is among them.
    const seeds = { seeds: new Set(["proj.src.core.loader.ModelLoader.load"]) };
    const inHunk = needsAttributesCard(testCase("TestCase", "loader.test.ts > reuses the cache", [10, 14]), ["bad"], hunks, seeds);
    const outside = needsAttributesCard(testCase("TestSuite", "loader.test.ts > ModelLoader", [20, 30]), ["bad"], hunks, seeds);
    expect(inHunk.changedInRange).toBe(true);
    expect(outside.changedInRange).toBeUndefined();
    // A CBM symbol in the same place goes by the seeds.
    const method = needsAttributesCard(testCase("Method", "proj.src.other", [10, 14]), ["bad"], hunks, seeds);
    expect(method.changedInRange).toBeUndefined();
  });
});

describe("helpers deeper than a case is followed (#2789)", () => {
  it("says so on the case, rather than leave the calls out in silence", async () => {
    const root = mkdtempSync(join(tmpdir(), "dr-deep-"));
    const file = "deep.test.ts";
    const helpers = [1, 2, 3, 4, 5, 6];
    writeFileSync(join(root, file), `${helpers.map((n) => `function h${n}() { ${n < 6 ? `h${n + 1}` : "work"}(); }`).join("\n")}\nit("goes deep", () => { h1(); });\nit("calls the deep one too", () => { h1(); h5(); });\n`);
    const qn = (name: string) => `${P}.deep.test.${name}`;
    const graph: CardGraph = {
      project: P,
      search: async () => [],
      snippet: async () => null,
      rows: async (cypher) => {
        if (cypher.startsWith("MATCH (m:Module)")) return [[file, `${P}.deep.test`, true]];
        if (!cypher.startsWith("MATCH (a)-[r:CALLS]->(b) WHERE")) return [];
        const call = (from: string, to: string, toFile: string, line: number) => [qn(from), "Function", file, qn(to), "Function", to, toFile, to, line, ""];
        const own = (name: string, line: number) => [`${P}.deep.test`, "Module", file, qn(name), "Function", name, file, name, line, ""];
        return [own("h1", 7), own("h5", 8), ...helpers.slice(0, -1).map((n) => call(`h${n}`, `h${n + 1}`, file, n)), call("h6", "work", "src/work.ts", 6)];
      },
    };
    const read = await collectJsTestCases(graph, (q) => q, { sourceRoot: root, edgeTypes: new Set(["CALLS"]) });
    const card = read.symbols.find((s) => s.card.name === "goes deep")!.card;
    expect(card.notFollowed).toEqual([{ call: "h5", reason: expect.stringContaining("more than 4 helpers deep") }]);
    // A helper the case also calls nearer is followed from there, so nothing is said of it.
    expect(read.symbols.find((s) => s.card.name === "calls the deep one too")!.card.notFollowed).toBeUndefined();
  });
});
