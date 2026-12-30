/**
 * What a run leaves out, said through the tool in a real git repository: the symbols a range changed that were decided not to be
 * elements, with their recorded reason and what changed (#2800), `files` beside a list it does not filter (#2922), and the test
 * files and calls a run would otherwise leave unsaid (#2789, #2790).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { createCodebaseExtractHandler } from "../../../src/mcp/tools/codebase-extract.js";
import { readDecisions } from "../../../src/mcp/tools/codebase-extract-records.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import { CONFIG, P, fakeGraph, type FakeProject } from "../../helpers/fake-cbm-graph.js";

const SLOW = 60_000;
const HELPERS = `function inline(a: string) {
  return a;
}
function listed(a: string) {
  return a;
}
function edited(a: string) {
  return a;
}
function left(a: string) {
  return a;
}
`;
const BUILT = `export ${HELPERS.replace("function edited(a: string) {\n  return a;", "function edited(a: string) {\n  return a + 1;")}export { listed };
`;
const node = (name: string, start: number, end: number) => ({
  label: "Function",
  name,
  qualified_name: `${P}.src.helpers.${name}`,
  file_path: "src/helpers.ts",
  start_line: start,
  end_line: end,
  source: `function ${name}(a: string) {\n  return a;\n}`,
});
const project: FakeProject = { nodes: [node("inline", 1, 3), node("listed", 4, 6), node("edited", 7, 9), node("left", 10, 12)], edges: [] };

let root: string;
const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf-8" }).trim();
const analyzer = {
  name: "cbm",
  detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
  extract: async (_root: string, options: any) => collectExtraction(fakeGraph(project), CONFIG, "cbm", { ...options, sourceRoot: root }),
  withCodeGraph: async (_root: string, ask: (graph: any) => Promise<unknown>) => ask(fakeGraph(project)),
} as unknown as AnalyzerBackend;
const deps = { getAnalyzer: async () => analyzer, discover: async () => ({ found: [], selected: "cbm" }), isAlive: () => true } as unknown as CodebaseToolDeps;

const answer = async (args: Record<string, unknown>) => (clearModelCache(), createCodebaseExtractHandler(deps)({ rootPath: root, ...args } as any));
const call = async (args: Record<string, unknown>) => {
  const result: any = await answer(args);
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
};

const commit = async (message: string, text: string) => {
  await mkdir(dirname(join(root, "src/helpers.ts")), { recursive: true });
  await writeFile(join(root, "src/helpers.ts"), text);
  git("add", "-A");
  git("commit", "-qm", message);
  await writeIndexMeta({ git_head: git("rev-parse", "HEAD"), timestamp: new Date(Date.now() + 1000).toISOString(), node_count: 4, edge_count: 0 } as any, root, "cbm");
};

/**
 * Dates the file just after the latest decision recorded, for a write meant to follow it. The clock a file's time comes from can
 * lag the one a decision's `at` is read from by a few milliseconds, so a write made at once can carry the earlier time.
 */
const writtenAfterDecisions = async () => {
  const at = new Date(Math.max(...Object.values((await readDecisions(root)).notElements).map((d) => Date.parse(d.at))) + 1);
  await utimes(join(root, "src/helpers.ts"), at, at);
};

beforeEach(async () => {
  clearModelCache();
  root = await realpath(await mkdtemp(join(tmpdir(), "dr-left-out-")));
  git("init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".dr/\n");
  await Model.init(root, { name: "Left Out Test Model", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, root);
  await commit("base", HELPERS);
  git("tag", "base");
  await call({ reject: ["inline", "listed", "edited", "left"].map((name) => ({ card: `src/helpers.ts#${name}`, reason: `internal helper ${name}` })) });
  await commit("build", BUILT);
  await writtenAfterDecisions();
}, SLOW);

afterEach(async () => {
  clearModelCache();
  await rm(root, { recursive: true, force: true });
});

describe("recorded not-an-element decisions a range changed (#2800)", () => {
  it("names each with its reason and what changed, the newly exported first", async () => {
    const r = await call({ since: "base", detail: "full" });
    expect(r.notElements.inRange).toMatchObject({ total: 3, rejected: 3, nowExported: { total: 2 } });
    expect(r.notElements.inRange.nowExported.first.map((i: any) => i.symbol)).toEqual(["inline", "listed"]);
    const list = await call({ list: "notElementsInRange" });
    expect(list.items).toEqual([
      { symbol: "inline", file: "src/helpers.ts", how: "rejected", reason: "internal helper inline", changed: "now exported" },
      { symbol: "listed", file: "src/helpers.ts", how: "rejected", reason: "internal helper listed", changed: "now exported" },
      { symbol: "edited", file: "src/helpers.ts", how: "rejected", reason: "internal helper edited", changed: "edited" },
    ]);
  }, SLOW);
});

describe("a decision made with the range's code to read (#2800)", () => {
  it("is not asked about again as newly exported", async () => {
    await Bun.sleep(20);
    await call({ clearRejected: ["src/helpers.ts#inline"] });
    await call({ reject: [{ card: "src/helpers.ts#inline", reason: "exported for a test only" }] });
    const r = await call({ since: "base", detail: "full" });
    expect(r.notElements.inRange.nowExported).toMatchObject({ total: 1, first: [{ symbol: "listed" }] });
    expect((await call({ list: "notElementsInRange" })).items.map((i: any) => i.symbol)).toContain("inline");
  }, SLOW);
});

describe("a decision a later edit or run goes past (#2800)", () => {
  it("asks again about an export made after the decision, committed or not", async () => {
    await Bun.sleep(20);
    await call({ clearRejected: ["src/helpers.ts#left"] });
    await call({ reject: [{ card: "src/helpers.ts#left", reason: "internal" }] });
    await writeFile(join(root, "src/helpers.ts"), BUILT.replace("export { listed };", "export { listed, left };"));
    await writtenAfterDecisions();
    const r = await call({ since: "base", detail: "full" });
    expect(r.notElements.inRange.nowExported.first.map((i: any) => i.symbol)).toContain("left");
  }, SLOW);

  it("is compared with the base when the run is planned again from what it saved", async () => {
    await call({ clearRejected: ["src/helpers.ts#inline", "src/helpers.ts#listed", "src/helpers.ts#edited", "src/helpers.ts#left"] });
    await call({ since: "base", changeset: "c" });
    await call({ reject: ["inline", "listed", "edited", "left"].map((name) => ({ card: `src/helpers.ts#${name}`, reason: `internal helper ${name}` })) });
    const again = await call({ since: "base", changeset: "c", preview: true, detail: "full" });
    expect(again.scope.savedRun).toBeDefined();
    expect(again.notElements.inRange).toMatchObject({ total: 3, rejected: 3 });
    expect((await call({ since: "base", changeset: "c", preview: true, list: "notElementsInRange" })).items.map((i: any) => i.changed)).toEqual(["now exported", "now exported", "edited"]);
  }, SLOW);
});

describe("files beside a list it does not filter (#2922)", () => {
  it("is refused, naming what filters the list", async () => {
    await call({ since: "base", intent: "check", changeset: "c" });
    for (const [list, filter] of [["candidateDeletes", "files filters list"], ["suggestedLinks", "linkFilter"], ["groups", "view: {files}"], ["notRelationships", "files filters list"]]) {
      const r: any = await answer({ list, files: ["src/other.ts"], changeset: "c" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain(`files doesn't filter list: \\"${list}`);
      expect(JSON.parse(r.content[0].text).suggestions[0]).toContain(filter);
    }
    const viewed: any = await answer({ list: "candidateDeletes", view: { files: "src/**" }, changeset: "c" });
    expect(viewed.content[0].text).toContain("view doesn't filter list");
  }, SLOW);

  it("filters the lists it names", async () => {
    await call({ since: "base", intent: "check", changeset: "c" });
    for (const list of ["notElements", "notElementsInRange"]) {
      const one = await call({ list, files: ["src/helpers.ts#edited"], changeset: "c" });
      expect(one.items.map((i: any) => i.symbol)).toEqual(["edited"]);
      expect((await call({ list, files: ["docs"], changeset: "c" })).total).toBe(0);
    }
  }, SLOW);

  it("filters a preview's list without limiting the preview", async () => {
    const read = await call({ since: "base", preview: true, list: "notElementsInRange", files: ["src/helpers.ts#listed"] });
    expect(read.items.map((i: any) => i.symbol)).toEqual(["listed"]);
    expect(read.scope.limitedTo).toBeUndefined();
  }, SLOW);
});

describe("test files the graph holds no node for (#2789, #2790)", () => {
  const TESTS = `import { it } from "bun:test";
import { edited } from "../src/helpers.js";
it("calls edited", () => { edited("a"); });
`;

  beforeEach(async () => {
    await mkdir(join(root, "tests"), { recursive: true });
    await writeFile(join(root, "tests/helpers.test.ts"), TESTS);
    await writeFile(join(root, "tests/skipped.test.ts"), TESTS);
    await writeFile(join(root, ".cbmignore"), "tests/skipped.test.ts\n");
    await commit("tests", BUILT);
  }, SLOW);

  it("a full run reads them, and their cases' unfollowed calls stay readable once the case is decided", async () => {
    const run = await call({ changeset: "c", detail: "full" });
    expect(run.notFollowed).toMatchObject({ total: 1 });
    expect(run.testFilesNotRead).toBeUndefined();
    const list = await call({ list: "notFollowed", changeset: "c" });
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ file: "tests/helpers.test.ts", symbol: "calls edited", calls: [{ reason: expect.stringContaining("holds no node") }] });
    await call({ changeset: "c", decide: [{ where: { file: "tests/helpers.test.ts" }, as: "suggestion", reason: "a case of edited" }] });
    const after = await call({ list: "notFollowed", changeset: "c" });
    expect(after.items).toEqual([{ ...list.items[0], element: expect.stringMatching(/^testing\.testcasesketch\./) }]);
    expect((await call({ list: "notFollowed", files: ["src"], changeset: "c" })).total).toBe(0);
  }, SLOW);

  it("says when git couldn't list the project's files", async () => {
    clearModelCache();
    const unlisted = { ...deps, codebaseFiles: () => ({ files: [], read: () => undefined, error: "not a git repository" }) } as CodebaseToolDeps;
    const result: any = await createCodebaseExtractHandler(unlisted)({ rootPath: root, changeset: "c", detail: "full" } as any);
    expect(JSON.parse(result.content[0].text).testFilesNotRead.note).toContain("Git couldn't list the project's files (not a git repository)");
  }, SLOW);

  it("a test file that can't be read is said", async () => {
    await symlink(join(tmpdir(), `${basename(root)}-outside`), join(root, "tests/link.test.ts"));
    await writeFile(join(tmpdir(), `${basename(root)}-outside`), TESTS);
    try {
      const run = await call({ changeset: "c", detail: "full" });
      expect(run.testFilesNotRead).toMatchObject({ total: 1, files: ["tests/link.test.ts"] });
    } finally {
      await rm(join(tmpdir(), `${basename(root)}-outside`), { force: true });
    }
  }, SLOW);
});
