/**
 * Incremental since re-runs (#2565): after a commit, a since re-run reads again only the files the
 * commits changed and carries the earlier run's cards for the rest. Also the two reads that make
 * every extraction cheaper: one whole-graph read per edge type, and a file-by-file label search.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { createCodebaseExtractHandler } from "../../../src/mcp/tools/codebase-extract.js";
import { decidedByFile, incrementalRerun, mergeRunLists, routeReach, type PriorRun } from "../../../src/mcp/tools/codebase-extract-incremental.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import type { SpawnFn } from "../../../src/analyzers/index-job.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { FILE_BY_FILE_SEARCH, collectExtraction, searchLabel } from "../../../src/analyzers/cards/extract.js";
import { cbmCardGraph, sharedEdgeRead } from "../../../src/analyzers/cards/graph.js";
import type { CardGraph } from "../../../src/analyzers/cards/types.js";
import type { CodeChangesResult } from "../../../src/analyzers/code-changes.js";
import { accountForRangeFiles } from "../../../src/analyzers/range-coverage.js";
import { CONFIG, CONTROLLER_FILE, HELPERS_FILE, P, SERVICE_FILE, fakeGraph, springProject, type FakeProject } from "../../helpers/fake-cbm-graph.js";

const HEAD = "1111111111111111111111111111111111111111";
const NEW_HEAD = "2222222222222222222222222222222222222222";
const META = { git_head: HEAD, timestamp: "2026-11-09T12:00:00.000Z", node_count: 120, edge_count: 340 };

function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

// ---------------------------------------------------------------------------
// incrementalRerun: which files an incremental run reads again, or why it can't be one
// ---------------------------------------------------------------------------

const BASIS = { analyzer: "cbm@0.13.0", readWith: "rules-1" };

function prior(over: Partial<PriorRun> = {}): PriorRun {
  return {
    changesetName: "extract-aaa..bbb",
    gitHead: HEAD,
    since: "main",
    base: "base0",
    layers: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    cards: [{ cardId: "c1", file: "a.ts", symbol: "A" }],
    basis: { ...BASIS, decided: {}, routes: [] },
    ...over,
  };
}

function plan(over: Partial<Parameters<typeof incrementalRerun>[0]> = {}) {
  return incrementalRerun({
    candidates: [prior()],
    head: NEW_HEAD,
    base: "base0",
    layers: null,
    basis: BASIS,
    routes: { reach: [] },
    decidedNow: () => true,
    uncommittedNow: [],
    changedBetween: () => ["b.ts"],
    isAncestor: () => true,
    ...over,
  });
}

describe("incrementalRerun", () => {
  it("reads again the files the commits since the earlier run changed", () => {
    const found = plan() as any;
    expect(found.files).toEqual(["b.ts"]);
    expect(found.why).toEqual({ changedByCommits: 1, uncommitted: 0, decisionsUndone: 0 });
    expect(found.prior.gitHead).toBe(HEAD);
  });

  it("also reads again files uncommitted then or now, and files with a decision undone since", () => {
    const found = plan({
      candidates: [prior({ uncommitted: { "u1.ts": null }, basis: { ...BASIS, decided: { "d.ts": ["d.ts#D"], "e.ts": ["e.ts#E"] }, routes: [] } })],
      uncommittedNow: ["u2.ts", "b.ts"],
      decidedNow: (key) => key !== "d.ts#D",
    }) as any;
    expect(found.files).toEqual(["b.ts", "d.ts", "u1.ts", "u2.ts"]);
    expect(found.why).toEqual({ changedByCommits: 1, uncommitted: 2, decisionsUndone: 1 });
  });

  it("is null when no earlier run is of this range at another commit", () => {
    expect(plan({ candidates: [] })).toBeNull();
    expect(plan({ candidates: [prior({ base: "other" })] })).toBeNull();
    expect(plan({ candidates: [prior({ gitHead: NEW_HEAD })] })).toBeNull();
    expect(plan({ candidates: [prior({ since: null })] })).toBeNull();
    expect(plan({ candidates: [prior({ layers: ["api"] })] })).toBeNull();
  });

  it("takes the newest earlier run of the range", () => {
    const older = prior({ changesetName: "older", createdAt: "2026-11-01T00:00:00.000Z" });
    const newer = prior({ changesetName: "newer", createdAt: "2026-12-10T00:00:00.000Z" });
    expect((plan({ candidates: [older, newer, null] }) as any).prior.changesetName).toBe("newer");
  });

  it("reads the whole range, saying why, when the earlier run can't stand in", () => {
    const why = (over: Partial<Parameters<typeof incrementalRerun>[0]>) => (plan(over) as any).reason as string;
    expect(why({ candidates: [prior({ basis: undefined })] })).toContain("doesn't say what it read the cards with");
    expect(why({ basis: { ...BASIS, analyzer: "cbm@0.14.0" } })).toContain("indexed by cbm@0.14.0");
    expect(why({ basis: { ...BASIS, readWith: "rules-2" } })).toContain("rules, Tier 1");
    expect(why({ baseModified: "2026-12-02" })).toContain("base model changed");
    expect(why({ isAncestor: () => false })).toContain("not an ancestor");
    expect(why({ candidates: [prior({ cards: [{ cardId: "c", file: null, symbol: "S" }] })] })).toContain("no file");
    expect(why({ changedBetween: () => undefined })).toContain("couldn't list");
    expect(why({ changedBetween: () => ["src/[id].ts"] })).toContain("glob characters");
    expect(why({ routes: { reach: ["GET /x <- src/a.ts"] } })).toContain("routes with no file of their own");
    expect(why({ routes: { error: "the routes couldn't be read" } })).toContain("the routes couldn't be read");
    expect(why({ candidates: [prior({ basis: { ...BASIS, decided: {}, routes: undefined } })] })).toContain("couldn't read which routes");
  });
});

describe("accountForRangeFiles with an earlier run's account", () => {
  it("keeps the earlier run's entry for a file this pass didn't read again, its open cards counted now", () => {
    const out = accountForRangeFiles({
      changed: new Set(["a.ts", "b.ts", "gone.ts", "reread.ts", "now-code.sql"]),
      deleted: new Map(),
      read: new Set(["reread.ts"]),
      graphFiles: new Set(["reread.ts"]),
      symbols: new Map([["reread.ts", 1]]),
      cards: new Map([["b.ts", 2]]),
      isCode: () => true,
      isVendored: () => false,
      modelElements: new Map([["gone.ts", 2]]),
      cbmignored: (files) => new Set(files.filter((f) => f === "gone.ts")),
      earlier: [
        // Its one card was decided since; b.ts keeps two of its three.
        { file: "a.ts", status: "carded", symbols: 4, cards: 1 },
        { file: "b.ts", status: "carded", symbols: 5, cards: 3 },
        { file: "gone.ts", status: "noGraphNodes" },
        // Read again, or never read by the earlier run: worked out from this pass.
        { file: "reread.ts", status: "noGraphNodes" },
        { file: "now-code.sql", status: "notCode" },
        { file: "left-the-range.ts", status: "read", symbols: 1 },
      ],
    });
    expect(out).toEqual([
      { file: "gone.ts", status: "noGraphNodes", modelElements: 2, cbmignored: true },
      { file: "now-code.sql", status: "outsidePass" },
      { file: "b.ts", status: "carded", symbols: 5, cards: 2 },
      { file: "a.ts", status: "read", symbols: 4 },
      { file: "reread.ts", status: "read", symbols: 1 },
    ]);
  });
});

describe("routeReach", () => {
  it("lists the routes with no file of their own that the range's files reach", async () => {
    const rows = async () => [["src/router.ts", "", "GET /b"], ["src/handler.ts", null, "GET /b"], ["src/other.ts", "", "GET /c"], ["src/router.ts", "api.yaml", "GET /d"]];
    expect(await routeReach(["src/router.ts", "src/handler.ts"], rows)).toEqual({ reach: ["GET /b <- src/handler.ts", "GET /b <- src/router.ts"] });
    // A route with a file of its own is carried by that file.
    expect(await routeReach(["api.yaml"], rows)).toEqual({ reach: [] });
  });

  it("says why when the routes can't be asked or read", async () => {
    expect(await routeReach(["a.ts"], undefined)).toEqual({ error: expect.stringContaining("can't be asked") });
    expect(await routeReach(["a.ts"], async () => { throw new Error("busy"); })).toEqual({ error: expect.stringContaining("couldn't be read (busy)") });
  });
});

describe("decidedByFile", () => {
  it("files each decided key under its range file, whichever '#' splits it", () => {
    const out = decidedByFile(["a.ts", "b#c.ts"], ["a.ts#X", "b#c.ts#Y#Z", "out.ts#W", "a.ts#B"]);
    expect(out).toEqual({ "a.ts": ["a.ts#B", "a.ts#X"], "b#c.ts": ["b#c.ts#Y#Z"] });
  });
});

describe("mergeRunLists", () => {
  it("keeps a lead's changed reading from a file a pass didn't read, and takes it out of the unchanged-code leads (#2835)", () => {
    const merged = mergeRunLists(
      {
        onChangedFiles: [{ id: "two-files", files: ["a.ts", "b.ts"], reading: "changed", symbols: ["one"] }, { id: "both-changed", files: ["a.ts", "b.ts"], reading: "changed", symbols: ["one"] }],
        usedByChanged: [{ id: "since-edited", viaFile: "a.ts", why: "condition" }, { id: "kept", viaFile: "a.ts", why: "condition" }],
      },
      { onChangedFiles: [{ id: "two-files", files: ["b.ts"], reading: "unchanged" }, { id: "since-edited", files: ["b.ts"], reading: "changed" }, { id: "both-changed", files: ["b.ts"], reading: "changed", symbols: ["two"] }] },
      new Set(["b.ts"])
    );
    expect(merged.onChangedFiles.map((l: any) => [l.id, l.reading, l.files])).toEqual([
      ["two-files", "changed", ["a.ts", "b.ts"]],
      ["since-edited", "changed", ["b.ts"]],
      ["both-changed", "changed", ["a.ts", "b.ts"]],
    ]);
    expect((merged.onChangedFiles[2] as any).symbols).toEqual(["one", "two"]);
    expect(merged.usedByChanged.map((u: any) => u.id)).toEqual(["kept"]);
  });

  it("replaces a range lead by its element, drops one whose calling file was read again, and keeps the lists' order (#2835, #2721)", () => {
    const use = (id: string, why: string, viaFile: string, extra: object = {}) => ({ id, symbol: id, via: "run", viaFile, line: 1, why, ...extra });
    const merged = mergeRunLists(
      {
        usedByChanged: [use("kept", "condition", "a.ts"), use("gone", "condition", "b.ts"), use("moved", "changedLine", "a.ts")],
        onChangedFiles: [{ id: "old", files: ["a.ts"], reading: "changed" }],
      },
      {
        usedByChanged: [use("common", "condition", "b.ts", { callers: 9 }), { ...use("moved", "changedLine", "b.ts"), symbol: "other" }],
        onChangedFiles: [{ id: "idle", files: ["b.ts"], reading: "unchanged" }],
      },
      new Set(["b.ts"])
    );
    expect(merged.usedByChanged.map((u: any) => [u.id, u.viaFile])).toEqual([["kept", "a.ts"], ["moved", "b.ts"], ["common", "b.ts"]]);
    expect(merged.onChangedFiles.map((l: any) => l.id)).toEqual(["old", "idle"]);
  });

  it("keeps this pass's items, and the earlier run's of files not read again that the pass doesn't replace", () => {
    const merged = mergeRunLists(
      {
        storeCandidates: [{ file: "a.ts", symbol: "S" }, { file: "b.ts", symbol: "T" }],
        weakCalls: [{ source: "x", predicate: "p", target: "y", callerFile: "b.ts" }, { source: "u", predicate: "p", target: "v" }],
        unmodelledCalls: [{ callee: "k", file: "c.ts", calls: 1 }],
      },
      { storeCandidates: [{ file: "b.ts", symbol: "T2" }], unmodelledCalls: [{ callee: "k", file: "c.ts", calls: 3 }] },
      new Set(["b.ts"])
    );
    expect(merged.storeCandidates).toEqual([{ file: "b.ts", symbol: "T2" }, { file: "a.ts", symbol: "S" }]);
    expect(merged.weakCalls).toEqual([{ source: "u", predicate: "p", target: "v" }]);
    // The pass's item replaces the earlier one of the same identity.
    expect(merged.unmodelledCalls).toEqual([{ callee: "k", file: "c.ts", calls: 3 }]);
  });
});

// ---------------------------------------------------------------------------
// One whole-graph read per edge type, and the file-by-file label search
// ---------------------------------------------------------------------------

describe("cbmCardGraph's shared edge reads", () => {
  it("knows the whole-graph reads one superset answers, and leaves the rest", () => {
    const calls = sharedEdgeRead("MATCH (a)-[r:CALLS]->(b) RETURN a.qualified_name, b.qualified_name, r.confidence");
    expect(calls?.type).toBe("CALLS");
    expect(calls?.picks).toEqual([0, 3, 7]);
    expect(sharedEdgeRead("MATCH (a)-[r:CALLS]->(b) WHERE a.file_path = 'x' RETURN a.qualified_name")).toBeNull();
    expect(sharedEdgeRead("MATCH (a)-[r:WRITES]->(b) RETURN a.qualified_name")).toBeNull();
    expect(sharedEdgeRead("MATCH (a)-[r:USAGE]->(b) RETURN a.qualified_name, r.local_name")).toBeNull();
  });

  it("reads each shared edge type once and gives every reader its own columns", async () => {
    const queries: string[] = [];
    const tools = {
      queryGraph: async (cypher: string) => {
        queries.push(cypher);
        return { rows: [["a", "a.ts", "A", "b", "b.ts", "B", "local"]] };
      },
    } as any;
    const graph = cbmCardGraph(tools, "p");
    expect(await graph.rows("MATCH (a)-[r:IMPORTS]->(b) RETURN a.file_path, r.local_name, b.file_path")).toEqual([["a.ts", "local", "b.ts"]]);
    expect(await graph.rows("MATCH (a)-[r:IMPORTS]->(b) RETURN a.qualified_name, b.qualified_name")).toEqual([["a", "b"]]);
    expect(queries).toHaveLength(1);
    await graph.rows("MATCH (n:Module) RETURN n.file_path");
    expect(queries).toHaveLength(2);
  });

  it("asks again after a failed read", async () => {
    let n = 0;
    const tools = {
      queryGraph: async () => {
        if (n++ === 0) throw new Error("busy");
        return { rows: [] };
      },
    } as any;
    const graph = cbmCardGraph(tools, "p");
    const read = "MATCH (a)-[r:USAGE]->(b) RETURN a.qualified_name";
    await expect(graph.rows(read)).rejects.toThrow("busy");
    expect(await graph.rows(read)).toEqual([]);
  });
});

describe("searchLabel", () => {
  function recording(project: FakeProject) {
    const scopes: Array<string | undefined> = [];
    const inner = fakeGraph(project);
    const graph: CardGraph = { ...inner, search: (label, file, fields) => (scopes.push(file), inner.search(label, file, fields)) };
    return { graph, scopes };
  }

  it("searches file by file when a run reads a few exact files, keeping exact matches", async () => {
    const { graph, scopes } = recording(springProject());
    const nodes = await searchLabel(graph, "Class", new Set([SERVICE_FILE, HELPERS_FILE]));
    expect(scopes).toEqual([SERVICE_FILE, HELPERS_FILE].sort());
    expect(nodes.map((n) => n.name).sort()).toEqual(["Helpers", "OwnerService"]);
  });

  it("searches the project for Routes, for many files, and for a glob", async () => {
    for (const [label, files] of [
      ["Route", new Set([SERVICE_FILE])],
      ["Class", new Set(Array.from({ length: FILE_BY_FILE_SEARCH + 1 }, (_, i) => `f${i}.ts`))],
      ["Class", new Set(["src/**/*.java"])],
      ["Class", undefined],
    ] as const) {
      const { graph, scopes } = recording(springProject());
      await searchLabel(graph, label, files);
      expect(scopes).toEqual([undefined]);
    }
  });
});

// ---------------------------------------------------------------------------
// The handler: a since re-run after a commit
// ---------------------------------------------------------------------------

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  rootPath = await realpath(
    await (async () => {
      const dir = join(tmpdir(), `dr-mcp-extract-incr-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      await mkdir(dir, { recursive: true });
      return dir;
    })()
  );
  await Model.init(rootPath, { name: "Incremental Test Model", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  await writeIndexMeta(META, rootPath, "cbm");
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

interface Harness {
  deps: CodebaseToolDeps;
  project: FakeProject;
  head: { value: string };
  changes: CodeChangesResult;
  changedBetween: { value: string[] | undefined };
  readFiles: Array<ReadonlySet<string> | undefined>;
}

function harness(): Harness {
  const h: Harness = {
    project: springProject(),
    head: { value: HEAD },
    changes: { base: "abc123", changed: new Set([SERVICE_FILE, HELPERS_FILE]), deleted: new Map(), hunks: new Map([[SERVICE_FILE, "all"], [HELPERS_FILE, "all"]]) },
    changedBetween: { value: [SERVICE_FILE] },
    readFiles: [],
    deps: undefined as unknown as CodebaseToolDeps,
  };
  const backend = {
    name: "cbm",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    extract: async (_root: string, options: any) => {
      h.readFiles.push(options.files);
      return collectExtraction(fakeGraph(h.project), CONFIG, "cbm", options);
    },
    withCodeGraph: async (_root: string, read: (graph: CardGraph) => Promise<unknown>) => read(fakeGraph(h.project)),
  } as unknown as AnalyzerBackend;
  const spawn: SpawnFn = () => Object.assign(new EventEmitter(), { pid: 60000, unref() {} }) as any;
  h.deps = {
    getAnalyzer: async (name) => (name === "cbm" ? backend : undefined),
    discover: async () => ({ found: [], selected: "cbm" }),
    spawn,
    drCommand: { command: "/usr/bin/node", args: ["/opt/dr/dist/cli.js"] },
    isAlive: () => true,
    gitHead: () => h.head.value,
    codeChanges: async () => h.changes,
    filesChanged: () => h.changedBetween.value,
    isAncestor: () => true,
  };
  return h;
}

const PENDING = () => join(rootPath, ".dr", "analyzers", "extract", "pending.json");
const LAST_RUN = () => join(rootPath, ".dr", "analyzers", "extract", "last-run.json");

/** A commit that changes the service's file: its class says something new, and it gains a method. */
async function commitServiceChange(h: Harness): Promise<void> {
  const service = h.project.nodes.find((n) => n.name === "OwnerService")!;
  service.docstring = "Owner service, second edition.";
  h.project.nodes.push({
    label: "Method",
    name: "audit",
    qualified_name: `${service.qualified_name}.audit`,
    file_path: SERVICE_FILE,
    parent_class: service.qualified_name,
    start_line: 10,
    end_line: 14,
    source: "public void audit() {\n}",
  } as any);
  h.head.value = NEW_HEAD;
  await writeIndexMeta({ ...META, git_head: NEW_HEAD }, rootPath, "cbm");
}

/** A record's cards as a comparable set (the card and where it is). */
function cardSet(record: any): string[] {
  return record.cards.map((c: any) => JSON.stringify(c)).sort();
}

describe("codebase_extract: an incremental since re-run (#2565)", () => {
  it("records what it read the cards with, for the next run", async () => {
    const h = harness();
    ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    const record = JSON.parse(await readFile(PENDING(), "utf-8"));
    expect(record.basis).toMatchObject({ analyzer: expect.stringContaining("cbm"), readWith: expect.any(String), decided: {} });
  });

  it("after a commit, reads again only the changed file, carries the rest, and matches a whole read", async () => {
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ since: "main", rootPath }));
    expect(first.scope.incremental).toBeUndefined();

    await commitServiceChange(h);
    h.readFiles.length = 0;
    const rerun = ok(await handler({ since: "main", rootPath }));
    expect(rerun.scope.incremental).toMatchObject({
      from: { commit: HEAD.slice(0, 7) },
      reread: { total: 1, files: [SERVICE_FILE], changedByCommits: 1, uncommitted: 0, decisionsUndone: 0 },
    });
    expect(rerun.scope.incremental.carriedCards).toBeGreaterThan(0);
    // Only the changed file was read.
    expect([...(h.readFiles[0] ?? [])]).toEqual([SERVICE_FILE]);
    const incremental = JSON.parse(await readFile(PENDING(), "utf-8"));
    expect(incremental.gitHead).toBe(NEW_HEAD);
    // The changed file's cards are of this commit: its new method is there, and its class reads as changed.
    expect(incremental.cards.some((c: any) => c.symbol.endsWith("audit"))).toBe(true);
    expect(JSON.stringify(incremental.cards.filter((c: any) => c.file === SERVICE_FILE))).toContain("second edition");
    // The helper's cards are carried.
    expect(incremental.cards.some((c: any) => c.file === HELPERS_FILE)).toBe(true);

    // A whole read at the same commit (no earlier run to carry from) has the same cards.
    await rm(PENDING(), { force: true });
    await rm(LAST_RUN(), { force: true });
    clearModelCache();
    h.readFiles.length = 0;
    const whole = ok(await handler({ since: "main", rootPath }));
    expect(whole.scope.incremental).toBeUndefined();
    expect(new Set(h.readFiles[0] ?? [])).toEqual(new Set([SERVICE_FILE, HELPERS_FILE]));
    const wholeRecord = JSON.parse(await readFile(PENDING(), "utf-8"));
    expect(cardSet(incremental)).toEqual(cardSet(wholeRecord));
    // So is its account of the range's files, the one it didn't read again included (#2632).
    expect(incremental.lists.rangeFiles.map((f: any) => f.file).sort()).toEqual([HELPERS_FILE, SERVICE_FILE].sort());
    expect(incremental.lists.rangeFiles).toEqual(wholeRecord.lists.rangeFiles);
    expect(rerun.scope).toMatchObject({ changedFiles: 2, files: whole.scope.files });
  });

  it("reads the whole range, and says why, when git can't list what the commits changed", async () => {
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ since: "main", rootPath }));
    await commitServiceChange(h);
    h.changedBetween.value = undefined;
    h.readFiles.length = 0;
    const rerun = ok(await handler({ since: "main", rootPath }));
    expect(rerun.scope.incremental.wholeRead).toContain("couldn't list");
    expect(new Set(h.readFiles[0] ?? [])).toEqual(new Set([SERVICE_FILE, HELPERS_FILE]));
  });

  it("carries a route's card while the routes the range reaches stay the same, and reads the whole range when they change", async () => {
    const h = harness();
    h.changes = { ...h.changes, changed: new Set([SERVICE_FILE, HELPERS_FILE, CONTROLLER_FILE]), hunks: new Map([[SERVICE_FILE, "all"], [HELPERS_FILE, "all"], [CONTROLLER_FILE, "all"]]) };
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ since: "main", rootPath }));
    const first = JSON.parse(await readFile(PENDING(), "utf-8"));
    expect(first.basis.routes).toEqual([`__route__GET__/owners/{} <- ${CONTROLLER_FILE}`]);

    // A commit that leaves the routes alone: the controller's cards, its route's among them, are carried.
    await commitServiceChange(h);
    h.readFiles.length = 0;
    const rerun = ok(await handler({ since: "main", rootPath }));
    expect(rerun.scope.incremental.reread.files).toEqual([SERVICE_FILE]);
    const carried = JSON.parse(await readFile(PENDING(), "utf-8"));
    expect(carried.cards.filter((c: any) => c.file === CONTROLLER_FILE).length).toBe(first.cards.filter((c: any) => c.file === CONTROLLER_FILE).length);

    // A commit that adds a route the controller reaches, though the controller's file isn't among the files it changed.
    const controller = h.project.nodes.find((n) => n.name === "showOwner")!;
    h.project.nodes.push({ label: "Route", name: "__route__GET__/owners/new", qualified_name: "__route__GET__/owners/new", file_path: "", method: "GET" } as any);
    h.project.edges.push({ type: "HANDLES", from: controller.qualified_name, to: "__route__GET__/owners/new" });
    h.head.value = "3333333333333333333333333333333333333333";
    await writeIndexMeta({ ...META, git_head: h.head.value }, rootPath, "cbm");
    h.changedBetween.value = ["src/owner/routes.java"];
    h.readFiles.length = 0;
    const changed = ok(await handler({ since: "main", rootPath }));
    expect(changed.scope.incremental.wholeRead).toContain("routes with no file of their own that the range's files reach changed");
    expect(new Set(h.readFiles[0] ?? [])).toEqual(new Set([SERVICE_FILE, HELPERS_FILE, CONTROLLER_FILE]));
  });

  it("a re-run at the same commit is not incremental", async () => {
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ since: "main", rootPath }));
    const again = ok(await handler({ since: "main", rootPath }));
    expect(again.scope.incremental).toBeUndefined();
  });
});

void P;
