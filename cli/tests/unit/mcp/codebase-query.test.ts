/**
 * codebase_query (#1343): the agent asks the code graph through DR. The analyzer is faked; the
 * index judgement, paging and result shapes are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { cardLabelNote, codebaseQueryTool, createCodebaseQueryHandler, QUERY_PAGE_SIZE, TEST_FILES_QUERY } from "../../../src/mcp/tools/codebase-query.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import { registeredToolNames } from "../../../src/mcp/tool-registry.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";

const HEAD = "1111111111111111111111111111111111111111";
const META = { git_head: HEAD, timestamp: "2026-11-09T12:00:00.000Z", node_count: 120, edge_count: 340 };

const parse = (r: any) => JSON.parse(r.content[0].text);
const ok = (r: any) => {
  if (r.isError) throw new Error(r.content[0].text);
  return parse(r);
};

let rootPath: string;
const queries: string[] = [];
const archCalls: Array<Record<string, unknown>> = [];

function deps(answers: Record<string, { columns: string[]; rows: unknown[][] }>, architecture: Record<string, unknown> = {}): CodebaseToolDeps {
  const backend = {
    name: "cbm",
    query: async (_root: string, q: string) => {
      queries.push(q);
      const a = answers[q];
      if (!a) throw new Error(`unexpected query ${q}`);
      return { ...a, total: a.rows.length };
    },
    withCodeGraph: async (_root: string, read: (g: any) => Promise<any>) =>
      read({
        project: "p",
        architecture: async (args: Record<string, unknown>) => {
          archCalls.push(args);
          return architecture[(args.aspects as string[])[0]];
        },
      }),
  } as unknown as AnalyzerBackend;
  return {
    getAnalyzer: async (n) => (n === "cbm" ? backend : undefined),
    discover: async () => ({ found: [], selected: "cbm" }),
    isAlive: () => false,
    gitHead: () => HEAD,
  };
}

beforeEach(async () => {
  clearModelCache();
  queries.length = 0;
  archCalls.length = 0;
  const dir = join(tmpdir(), `dr-mcp-query-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Query Test Model", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  await writeIndexMeta(META, rootPath, "cbm");
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("codebase_query", () => {
  it("is registered", () => {
    expect(registeredToolNames()).toContain("codebase_query");
    expect(codebaseQueryTool.description).toContain("never through the analyzer's own server");
  });

  it("runs a cypher query and returns every row of a short result with its true total", async () => {
    const q = "MATCH (r:Route) RETURN r.name AS route";
    const r = ok(await createCodebaseQueryHandler(deps({ [q]: { columns: ["route"], rows: [["/a"], ["/b"]] } }))({ cypher: q, rootPath }));
    expect(r.columns).toEqual(["route"]);
    expect(r.rows).toEqual([["/a"], ["/b"]]);
    expect(r.page).toEqual({ total: 2, returned: 2, offset: 0 });
    expect(r.more).toBeUndefined();
    expect(r.evidence).toContain("not a verdict");
  });

  it("pages a long result: true total, next offset, and the pages together are the whole list", async () => {
    const q = "MATCH (a)-[:IMPORTS]->(b) RETURN a.file_path AS src";
    const rows = Array.from({ length: QUERY_PAGE_SIZE + 30 }, (_, i) => [`f${i}`]);
    const h = createCodebaseQueryHandler(deps({ [q]: { columns: ["src"], rows } }));
    const first = ok(await h({ cypher: q, rootPath }));
    expect(first.rows).toHaveLength(QUERY_PAGE_SIZE);
    expect(first.page).toEqual({ total: QUERY_PAGE_SIZE + 30, returned: QUERY_PAGE_SIZE, offset: 0, nextOffset: QUERY_PAGE_SIZE });
    expect(first.more).toContain(`offset: ${QUERY_PAGE_SIZE}`);
    const second = ok(await h({ cypher: q, offset: first.page.nextOffset, rootPath }));
    expect(second.rows).toHaveLength(30);
    expect(second.page.nextOffset).toBeUndefined();
    expect([...first.rows, ...second.rows]).toEqual(rows);
  });

  it("view: schema lists labels and edge types with counts, labels read plainly", async () => {
    const labels = "MATCH (n) RETURN labels(n) AS label, count(*) AS n";
    const edges = "MATCH ()-[r]->() RETURN type(r) AS edge, count(*) AS n";
    const r = ok(
      await createCodebaseQueryHandler(
        deps({
          [labels]: { columns: ["label", "n"], rows: [['["File"]', "10"], ['["Route"]', "535"]] },
          [edges]: { columns: ["edge", "n"], rows: [["CALLS", "5"], ["IMPORTS", "9"]] },
        })
      )({ view: "schema", rootPath })
    );
    expect(r.node_labels.rows).toEqual([["Route", "535"], ["File", "10"]]);
    expect(r.edge_types.rows).toEqual([["IMPORTS", "9"], ["CALLS", "5"]]);
    expect(r.next).toContain("cypher");
  });

  it("says TestCase and TestSuite are extraction's cards, not graph labels, and gives the query that lists the test files (#2451)", async () => {
    const labels = "MATCH (n) RETURN labels(n) AS label, count(*) AS n";
    const edges = "MATCH ()-[r]->() RETURN type(r) AS edge, count(*) AS n";
    const count = "MATCH (t:TestCase) RETURN count(t) AS n";
    const h = createCodebaseQueryHandler(
      deps({
        [labels]: { columns: ["label", "n"], rows: [['["Module"]', "10"]] },
        [edges]: { columns: ["edge", "n"], rows: [["CALLS", "5"]] },
        [count]: { columns: ["n"], rows: [] },
        [TEST_FILES_QUERY]: { columns: ["file"], rows: [["tests/a.test.ts"], ["tests/b.test.ts"]] },
      })
    );

    // The empty answer says why, and the call it names works: it lists the files extraction reads the cases from.
    const empty = ok(await h({ cypher: count, rootPath }));
    expect(empty.rows).toEqual([]);
    expect(empty.note).toContain("TestCase is not a label in the graph");
    expect(empty.note).toContain(TEST_FILES_QUERY);
    const files = ok(await h({ cypher: TEST_FILES_QUERY, rootPath }));
    expect(files.rows).toEqual([["tests/a.test.ts"], ["tests/b.test.ts"]]);
    expect(files.note).toBeUndefined();

    // view: schema says it too, and the tool description does.
    const schema = ok(await h({ view: "schema", rootPath }));
    expect(schema.card_labels).toContain("TestCase and TestSuite are not graph labels");
    expect(schema.card_labels).toContain(TEST_FILES_QUERY);
    expect(codebaseQueryTool.description).toContain(TEST_FILES_QUERY);
  });

  it("adds no note to an empty answer that names no card label, or to one that found rows", async () => {
    const none = "MATCH (r:Route) RETURN r.name AS route";
    const some = "MATCH (t:TestCase) RETURN t.name AS name";
    const h = createCodebaseQueryHandler(deps({ [none]: { columns: ["route"], rows: [] }, [some]: { columns: ["name"], rows: [["x"]] } }));
    expect(ok(await h({ cypher: none, rootPath })).note).toBeUndefined();
    expect(ok(await h({ cypher: some, rootPath })).note).toBeUndefined();
  });

  it("finds a card label in a node, relationship or quoted label, and only those", () => {
    expect(cardLabelNote("MATCH (t:TestSuite) RETURN t")).toContain("TestSuite is not a label");
    expect(cardLabelNote("MATCH (t : TestCase)-[:CALLS]->(f) RETURN f")).toContain("TestCase is not a label");
    expect(cardLabelNote("MATCH (t:`TestCase`) RETURN t")).toContain("TestCase");
    expect(cardLabelNote("MATCH (a:TestCase), (b:TestSuite) RETURN a, b")).toContain("TestCase and TestSuite are not a label in the graph");
    expect(cardLabelNote("MATCH (m:Module) WHERE m.name = 'TestCase' RETURN m")).toBeUndefined();
    expect(cardLabelNote("MATCH (t:TestCaseFoo) RETURN t")).toBeUndefined();
  });

  it("view: components pages the analyzer's component candidates and asks the aspect alone", async () => {
    const components = Array.from({ length: 3 }, (_, i) => ({ id: `component-${i}`, label: `c${i}`, basis: "declared_module", member_count: i, file_count: 1, role: "non_test" }));
    const r = ok(
      await createCodebaseQueryHandler(deps({}, { system_structure: { status: "ready", result: { components, totals: { components: 3 } } } }))({
        view: "components",
        limit: 2,
        rootPath,
      })
    );
    expect(archCalls[0]).toEqual({ aspects: ["system_structure"] });
    expect(r.components).toHaveLength(2);
    expect(r.page).toEqual({ total: 3, returned: 2, offset: 0, nextOffset: 2 });
    expect(r.analyzer_totals).toEqual({ components: 3 });
  });

  it("view: clusters returns the communities as objects", async () => {
    const r = ok(
      await createCodebaseQueryHandler(
        deps({}, { clusters: { clusters: { cols: ["id", "label", "members"], rows: [[1, "auth", 40], [2, "ui", 12]] } } })
      )({ view: "clusters", rootPath })
    );
    expect(r.clusters).toEqual([{ id: 1, label: "auth", members: 40 }, { id: 2, label: "ui", members: 12 }]);
    expect(r.page.total).toBe(2);
  });

  it("says what failed, and what to ask instead, when the analyzer can't answer a view", async () => {
    const d = deps({}, {});
    const backend = (await d.getAnalyzer("cbm")) as any;
    backend.withCodeGraph = async (_root: string, read: (g: any) => Promise<any>) =>
      read({ project: "p", architecture: async () => { throw new Error("response too large: 11625582 bytes"); } });
    const r = await createCodebaseQueryHandler(d)({ view: "components", rootPath });
    expect(r.isError).toBe(true);
    const body = parse(r);
    expect(body.error).toContain("can't answer components");
    expect(body.error).toContain("response too large");
    expect(body.suggestions.join(" ")).toContain("view: clusters");
    expect(body.suggestions.join(" ")).toContain("nothing was cut off");
  });

  it("view: components pages the directories when the analyzer's view is too large to carry (#1678)", async () => {
    const files = [["src/a/x.ts"], ["src/a/y.ts"], ["src/a/z.ts"], ["src/b/w.ts"], ["tests/unit/t.test.ts"], ["README.md"]];
    const d = deps({ "MATCH (f:File) RETURN f.file_path AS file": { columns: ["file"], rows: files } });
    const backend = (await d.getAnalyzer("cbm")) as any;
    backend.withCodeGraph = async (_root: string, read: (g: any) => Promise<any>) =>
      read({ project: "p", architecture: async () => { throw new Error("[Error -32603] response too large: 11625582 bytes exceeds the 10485744 byte transport limit"); } });
    const first = ok(await createCodebaseQueryHandler(d)({ view: "components", limit: 2, rootPath }));
    expect(first.components).toEqual([
      { id: "directory:src/a", label: "src/a", basis: "directory", file_count: 3, role: "non_test" },
      { id: "directory:.", label: ".", basis: "directory", file_count: 1, role: "non_test" },
    ]);
    expect(first.page).toEqual({ total: 4, returned: 2, offset: 0, nextOffset: 2 });
    expect(first.basis_note).toContain("directories");
    const second = ok(await createCodebaseQueryHandler(d)({ view: "components", limit: 2, offset: 2, rootPath }));
    expect(second.components.map((c: any) => c.label)).toEqual(["src/b", "tests/unit"]);
    expect(second.components[1].role).toBe("test");
  });

  it("holds a page of big rows under the byte budget, with the true total and the next offset (#1676)", async () => {
    const q = "MATCH (n) RETURN n.name AS name, n.body AS body";
    const rows = Array.from({ length: 10 }, (_, i) => [`n${i}`, "x".repeat(1000)]);
    const h = createCodebaseQueryHandler(deps({ [q]: { columns: ["name", "body"], rows } }), 3500);
    const first = ok(await h({ cypher: q, limit: 10, rootPath }));
    expect(first.rows.length).toBeLessThan(10);
    expect(first.rows.length).toBeGreaterThan(0);
    expect(first.page.total).toBe(10);
    expect(first.page.nextOffset).toBe(first.rows.length);
    expect(first.more).toContain("fewer than asked for");
    // Following nextOffset returns the rest: the pages together are the whole list.
    const seen = [...first.rows];
    let next = first.page.nextOffset;
    while (next !== undefined) {
      const r = ok(await h({ cypher: q, limit: 10, offset: next, rootPath }));
      seen.push(...r.rows);
      next = r.page.nextOffset;
    }
    expect(seen).toEqual(rows);
  });

  it("an entry bigger than the budget still comes back, alone", async () => {
    const q = "MATCH (n) RETURN n.body AS body";
    const rows = [["x".repeat(5000)], ["y"]];
    const r = ok(await createCodebaseQueryHandler(deps({ [q]: { columns: ["body"], rows } }), 100)({ cypher: q, rootPath }));
    expect(r.rows).toEqual([rows[0]]);
    expect(r.page).toEqual({ total: 2, returned: 1, offset: 0, nextOffset: 1 });
  });

  it("refuses both or neither of cypher and view", async () => {
    const h = createCodebaseQueryHandler(deps({}));
    expect((await h({ rootPath })).isError).toBe(true);
    expect((await h({ cypher: "MATCH (n) RETURN n", view: "schema", rootPath })).isError).toBe(true);
    expect(queries).toHaveLength(0);
  });

  it("says to index when there is no index, and doesn't query", async () => {
    await rm(join(rootPath, ".dr"), { recursive: true, force: true });
    const r = await createCodebaseQueryHandler(deps({}))({ cypher: "MATCH (n) RETURN n", rootPath });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("codebase_index");
    expect(queries).toHaveLength(0);
  });
});
