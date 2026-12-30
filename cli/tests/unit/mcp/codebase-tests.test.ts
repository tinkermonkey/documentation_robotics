/**
 * codebase_tests (#1312, #1448): clusters and tests links suggested from the sketches a model
 * already holds and the test files they come from. Elements are made with the real model_add; test
 * files are real files in the project root.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { codebaseTestsHandler, codebaseTestsTool, selectClusters, selectLinks } from "../../../src/mcp/tools/codebase-tests.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { registeredToolNames } from "../../../src/mcp/tool-registry.js";
import { suggestTests } from "../../../src/analyzers/test-suggestions.js";
import { loadTypeScript, parseJsImports, parseJsTestCalls } from "../../../src/analyzers/cards/js-tests.js";

const parse = (r: any) => JSON.parse(r.content[0].text);
const ok = (r: any) => {
  if (r.isError) throw new Error(r.content[0].text);
  return parse(r);
};

let rootPath: string;

async function put(file: string, text: string) {
  await mkdir(dirname(join(rootPath, file)), { recursive: true });
  await writeFile(join(rootPath, file), text);
}

const REACH = `export function reachRelationships() { return []; }\nexport function reachSummaryText() { return ""; }\n`;
const REACH_TEST = `
import { describe, it, expect } from "vitest";
import { reachRelationships, reachSummaryText } from "../src/reach.js";
describe("reach", () => {
  it("lists relationships", () => { expect(reachRelationships()).toEqual([]); });
  it("lists them again", () => { reachRelationships(); });
  it("summarises", () => { expect(reachSummaryText()).toBe(""); });
});
describe("unrelated", () => {
  it("does something with a local", () => { const x = { a() {} }; x.a(); });
});
`;
const OTHER_TEST = `
import { it } from "vitest";
it("top-level case", () => {});
`;

async function seed() {
  await put("src/reach.ts", REACH);
  await put("tests/reach.test.ts", REACH_TEST);
  await put("tests/other.test.ts", OTHER_TEST);
  ok(
    await modelAddHandler({
      rootPath,
      elements: [
        { layer: "application", type: "applicationfunction", name: "Reach relationships", sourceFile: "src/reach.ts", sourceSymbol: "reachRelationships", sourceProvenance: "extracted" },
        { layer: "application", type: "applicationfunction", name: "Reach summary text", sourceFile: "src/reach.ts", sourceSymbol: "reachSummaryText", sourceProvenance: "extracted" },
        { layer: "testing", type: "testcasesketch", name: "reach lists relationships", attributes: { status: "automated" }, sourceFile: "tests/reach.test.ts", sourceSymbol: "reach > lists relationships", sourceProvenance: "extracted" },
        { layer: "testing", type: "testcasesketch", name: "reach lists them again", attributes: { status: "automated" }, sourceFile: "tests/reach.test.ts", sourceSymbol: "reach > lists them again", sourceProvenance: "extracted" },
        { layer: "testing", type: "testcasesketch", name: "reach summarises", attributes: { status: "automated" }, sourceFile: "tests/reach.test.ts", sourceSymbol: "reach > summarises", sourceProvenance: "extracted" },
        { layer: "testing", type: "testcasesketch", name: "unrelated local", attributes: { status: "automated" }, sourceFile: "tests/reach.test.ts", sourceSymbol: "unrelated > does something with a local", sourceProvenance: "extracted" },
        { layer: "testing", type: "testcasesketch", name: "top level case", attributes: { status: "automated" }, sourceFile: "tests/other.test.ts", sourceSymbol: "top-level case", sourceProvenance: "extracted" },
        { layer: "testing", type: "testcasesketch", name: "hand written", attributes: { status: "draft" }, sourceFile: "tests/manual.test.py", sourceProvenance: "manual" },
        { layer: "testing", type: "testcasesketch", name: "no source", attributes: { status: "draft" } },
      ],
    })
  );
}

beforeEach(async () => {
  clearModelCache();
  const dir = join(tmpdir(), `dr-mcp-tests-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Tests Model", version: "0.1.0" });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("codebase_tests", () => {
  it("is registered", () => {
    expect(registeredToolNames()).toContain("codebase_tests");
    expect(codebaseTestsTool.description).toContain("none is dropped");
  });

  it("suggests the links each case's imports lead to, and groups every sketch with a source file", async () => {
    await seed();
    const r = ok(await codebaseTestsHandler({ rootPath }));
    const keys = r.links.map((l: any) => `${l.sketch}->${l.target}`);
    expect(keys).toContain("testing.testcasesketch.reach-lists-relationships->application.applicationfunction.reach-relationships");
    expect(keys).toContain("testing.testcasesketch.reach-summarises->application.applicationfunction.reach-summary-text");
    expect(r.links).toHaveLength(3);
    const link = r.links.find((l: any) => l.sketch.endsWith("reach-summarises"));
    expect(link.evidence).toMatchObject({ callee: "reachSummaryText", importedFrom: "../src/reach.js", sourceFile: "src/reach.ts", sourceSymbol: "reachSummaryText" });

    const clusterKeys = r.clusters.map((c: any) => c.key);
    expect(clusterKeys).toEqual(
      expect.arrayContaining(["covers:application.applicationfunction.reach-relationships", "covers:application.applicationfunction.reach-summary-text", "suite:tests/reach.test.ts#unrelated", "file:tests/other.test.ts", "file:tests/manual.test.py"])
    );
    // every sketch with a source file is in a cluster; the one with none is counted, not hidden
    expect(r.summary.sketchesInClusters).toBe(6);
    expect(r.stats.withoutSource).toBe(1);
    expect(r.notRead.sketches).toBe(1);
    expect(r.stats.callsNotImported).toBeGreaterThan(0);
    expect(r.evidence).toContain("not verdicts");
  });

  it("puts a case with no call of its own under the subject its suite points at", () => {
    const calls = [
      { kind: "case", callee: "it", title: "a", suites: ["S"], startLine: 1, endLine: 1, calls: ["f"], parameterized: false, skipped: false },
      { kind: "case", callee: "it", title: "b", suites: ["S"], startLine: 2, endLine: 2, calls: [], parameterized: false, skipped: false },
    ] as any;
    const out = suggestTests({
      sketches: [
        { id: "sk-a", name: "a", file: "tests/t.test.ts", symbol: "S > a" },
        { id: "sk-b", name: "b", file: "tests/t.test.ts", symbol: "S > b" },
      ],
      subjects: [{ id: "application.applicationfunction.f", layer: "application", type: "applicationfunction", name: "f", file: "src/f.ts", symbol: "f" }],
      files: new Map([["tests/t.test.ts", { file: "tests/t.test.ts", calls, imports: [{ module: "../src/f", local: "f", imported: "f" }] }]]),
      canTest: () => true,
      linked: new Set(),
      removed: new Set(),
    });
    expect(out.clusters).toHaveLength(1);
    expect(out.clusters[0].members.map((m) => `${m.sketch}:${m.by}`)).toEqual(["sk-a:symbol", "sk-b:describe"]);
    expect(out.links).toHaveLength(1);
  });

  it("leaves out an element called from many test files: a shared helper is no case's subject", () => {
    const one = (file: string) => ({
      file,
      calls: [{ kind: "case", callee: "it", title: "x", suites: [], startLine: 1, endLine: 1, calls: ["reset"], parameterized: false, skipped: false }] as any,
      imports: [{ module: "../src/reset", local: "reset", imported: "reset" }],
    });
    const out = suggestTests({
      sketches: ["a", "b", "c"].map((n) => ({ id: `sk-${n}`, name: n, file: `tests/${n}.test.ts`, symbol: "x" })),
      subjects: [{ id: "application.applicationfunction.reset", layer: "application", type: "applicationfunction", name: "reset", file: "src/reset.ts", symbol: "reset" }],
      files: new Map(["a", "b", "c"].map((n) => [`tests/${n}.test.ts`, one(`tests/${n}.test.ts`)])),
      canTest: () => true,
      linked: new Set(),
      removed: new Set(),
    });
    expect(out.stats.sharedHelpers).toBe(1);
    expect(out.links).toHaveLength(0);
    expect(out.clusters.map((c) => c.key)).toEqual(["file:tests/a.test.ts", "file:tests/b.test.ts", "file:tests/c.test.ts"]);
  });

  it("keeps a shared function for the case whose title names it (#2774)", () => {
    const titles: Record<string, string> = { a: "resetCache > empties it", b: "x", c: "y" };
    const files = ["a", "b", "c"].map((n) => {
      const file = `tests/${n}.test.ts`;
      return [file, { file, calls: [{ kind: "case", callee: "it", title: titles[n], suites: [], startLine: 1, endLine: 1, calls: ["resetCache"], parameterized: false, skipped: false }] as any, imports: [{ module: "../src/cache", local: "resetCache", imported: "resetCache" }] }] as const;
    });
    const out = suggestTests({
      sketches: ["a", "b", "c"].map((n) => ({ id: `sk-${n}`, name: n, file: `tests/${n}.test.ts`, symbol: titles[n] })),
      subjects: [{ id: "application.applicationfunction.reset-cache", layer: "application", type: "applicationfunction", name: "resetCache", file: "src/cache.ts", symbol: "resetCache" }],
      files: new Map(files),
      canTest: () => true,
      linked: new Set(),
      removed: new Set(),
    });
    expect(out.stats.sharedHelpers).toBe(1);
    expect(out.links.map((l) => l.sketch)).toEqual(["sk-a"]);
  });

  it("does not suggest a link the model has or had", async () => {
    await seed();
    ok(await relationshipAddHandler({ rootPath, source: "testing.testcasesketch.reach-summarises", predicate: "tests", target: "application.applicationfunction.reach-summary-text" }));
    const r = ok(await codebaseTestsHandler({ rootPath }));
    expect(r.links).toHaveLength(2);
    expect(r.stats.alreadyLinked).toBe(1);
  });

  it("narrows to elements and to files", async () => {
    await seed();
    const e = ok(await codebaseTestsHandler({ rootPath, elements: ["application.applicationfunction.reach-summary-text"] }));
    expect(e.links.map((l: any) => l.target)).toEqual(["application.applicationfunction.reach-summary-text"]);
    expect(e.clusters.map((c: any) => c.key)).toEqual(["covers:application.applicationfunction.reach-summary-text"]);
    const f = ok(await codebaseTestsHandler({ rootPath, files: ["tests/other.test.ts"] }));
    expect(f.clusters.map((c: any) => c.key)).toEqual(["file:tests/other.test.ts"]);
  });

  it("pages the lists with true totals and opens one cluster", async () => {
    await seed();
    const first = ok(await codebaseTestsHandler({ rootPath, limit: 1 }));
    expect(first.page.totals.clusters).toBe(5);
    expect(first.page.nextOffset).toBe(1);
    expect(first.more).toContain(`codebase_tests`);
    expect(first.more).toContain(`"offset":1`);
    expect(first.clusters).toHaveLength(1);
    const open = ok(await codebaseTestsHandler({ rootPath, cluster: "covers:application.applicationfunction.reach-relationships" }));
    expect(open.cluster.members.total).toBe(2);
    expect(open.more).toBeUndefined();
    const paged = ok(await codebaseTestsHandler({ rootPath, cluster: "covers:application.applicationfunction.reach-relationships", limit: 1 }));
    expect(paged.more).toContain(`"cluster":"covers:application.applicationfunction.reach-relationships"`);
    expect(paged.more).toContain(`"offset":1`);
    expect(open.cluster.members.listed.map((m: any) => m.case)).toEqual(["reach > lists relationships", "reach > lists them again"]);
    expect(open.accepts.relationships.join(" ")).toContain("covers application.applicationfunction.reach-relationships");
  });

  it("stages nothing until accepted, then a coverage target composing its sketches and covering the element", async () => {
    await seed();
    const before = ok(await codebaseTestsHandler({ rootPath }));
    expect(before.summary.clusters).toBe(5);
    const accepted = ok(await codebaseTestsHandler({ rootPath, acceptClusters: [{ keys: ["covers:application.applicationfunction.reach-relationships"] }], acceptLinks: [{ target: "application.applicationfunction.reach-relationships" }] }));
    expect(accepted.clusters.accepted).toBe(1);
    expect(accepted.clusters.coverageTargetsAdded).toBe(1);
    expect(accepted.links.accepted).toBe(2);
    clearModelCache();
    const after = ok(await codebaseTestsHandler({ rootPath }));
    const cluster = after.clusters.find((c: any) => c.key === "covers:application.applicationfunction.reach-relationships");
    expect(cluster.target.exists).toBe(true);
    expect(cluster.toCompose).toBe(0);
    // the links went in too
    expect(after.links.map((l: any) => l.target)).not.toContain("application.applicationfunction.reach-relationships");
    // a second accept stages no second target and no repeated relationship
    const again = ok(await codebaseTestsHandler({ rootPath, acceptClusters: [{ keys: [cluster.key] }] }));
    expect(again.clusters.coverageTargetsAdded).toBe(0);
    expect(again.clusters.relationshipsStaged).toBe(0);
  });

  it("reads from and accepts into the changeset it names, leaving the active one alone (#2249)", async () => {
    const manager = () => new StagingAreaManager(rootPath);
    await changesetCreateHandler({ name: "other", rootPath });
    await seed();
    await changesetCreateHandler({ name: "active", rootPath });
    expect(ok(await codebaseTestsHandler({ rootPath })).summary.clusters).toBe(0);
    const accepted = ok(await codebaseTestsHandler({ rootPath, changeset: "other", acceptClusters: [{ keys: ["covers:application.applicationfunction.reach-relationships"] }], acceptLinks: [{ target: "application.applicationfunction.reach-relationships" }] }));
    expect([accepted.clusters.accepted, accepted.links.accepted]).toEqual([1, 2]);
    const added = (await manager().load("other"))!.changes.map((c) => c.elementId);
    expect(added.some((id) => id.startsWith("testing.testcoveragetarget."))).toBe(true);
    expect((await manager().getActive())!.name).toBe("active");
    expect((await manager().getActive())!.changes).toHaveLength(0);
  });

  it("refuses an accept item that names nothing", async () => {
    await seed();
    const r: any = await codebaseTestsHandler({ rootPath, acceptLinks: [{}] });
    expect(r.isError).toBe(true);
  });
});

describe("accepting with all: true beside other conditions (#2768)", () => {
  it("takes only the links the other conditions select", () => {
    const links = ["a", "b"].map((n) => ({ key: `${n}::tests::e.${n}`, target: `e.${n}`, evidence: { testFile: `tests/${n}.test.ts` } })) as any;
    expect(selectLinks([{ all: true }], links)).toHaveLength(2);
    expect(selectLinks([{ all: true, target: "e.a" }], links).map((l) => l.target)).toEqual(["e.a"]);
    expect(selectLinks([{ all: true, files: "tests/b.test.ts" }], links).map((l) => l.target)).toEqual(["e.b"]);
  });

  it("takes only the clusters the other conditions select", () => {
    const clusters = ["covers:e.a", "file:tests/b.test.ts"].map((key) => ({ key, members: [1, 2] })) as any;
    expect(selectClusters([{ all: true }], clusters)).toHaveLength(2);
    expect(selectClusters([{ all: true, minMembers: 3 }], clusters)).toEqual([]);
    expect(selectClusters([{ all: true, covers: true }], clusters).map((c) => c.key)).toEqual(["covers:e.a"]);
    expect(selectClusters([{ all: true, keys: ["file:tests/b.test.ts"] }], clusters).map((c) => c.key)).toEqual(["file:tests/b.test.ts"]);
    expect(selectClusters([{ all: true, keys: ["covers:e.a"], minMembers: 3 }], clusters)).toEqual([]);
    expect(selectClusters([{ keys: ["covers:e.a"], minMembers: 2 }], clusters).map((c) => c.key)).toEqual(["covers:e.a"]);
  });
});

describe("test file readers", () => {
  it("reads imports, leaving type-only ones out", async () => {
    const ts = await loadTypeScript();
    const imports = parseJsImports(ts, "a.test.ts", `import a, { b as c, type D } from "./m";\nimport type { E } from "./n";\nimport * as ns from "../p";\n`);
    expect(imports).toEqual([
      { module: "./m", local: "a", imported: "default" },
      { module: "./m", local: "c", imported: "b" },
      { module: "../p", local: "ns", imported: "*" },
    ]);
    expect(parseJsTestCalls(ts, "a.test.ts", `it("x", () => {})`)).toHaveLength(1);
  });
});
