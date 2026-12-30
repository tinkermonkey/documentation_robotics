/**
 * What a `since` run names of its range through the tool, in a real git repository: the model's elements
 * sourced to the changed files, read against the changed lines (#2835), and the unchanged ones the changed
 * code calls or runs (#2721). Counted, listed, read back with list:, and never staged.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { createCodebaseExtractHandler } from "../../../src/mcp/tools/codebase-extract.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import { CONFIG, P, fakeGraph, type FakeProject } from "../../helpers/fake-cbm-graph.js";

const SLOW = 60_000;
const fn = (name: string) => `application.applicationfunction.${name}`;
const GIT = "technology.systemsoftware.git";

const STATE = "export function ready() {\n  return true;\n}\nexport function idle() {\n  return false;\n}\n";
const HELPERS = "export function announce() {}\nexport function send(s: string) {}\nexport function format(s: string) { return s; }\n";
const RUN = `import { announce, format, send } from "./helpers.js";
export function run(name: string) {
  send(format(name));
  if (name) {
    announce();
  }
}
`;
const BASE: Record<string, string> = { "src/run.ts": RUN, "src/state.ts": STATE, "src/helpers.ts": HELPERS };
/** `run` announces only when ready, which changed, and now runs git. */
const BUILT: Record<string, string> = {
  "src/run.ts": RUN.replace("if (name) {", 'execFileSync("git", ["status"]);\n  if (ready()) {'),
  "src/state.ts": STATE.replace("return true;", "return Date.now() > 0;"),
};

const node = (name: string, file: string, start: number, end: number) => ({
  label: "Function",
  name,
  qualified_name: `${P}.${file.replace(/\.ts$/, "").replace(/\//g, ".")}.${name}`,
  file_path: file,
  start_line: start,
  end_line: end,
  source: `export function ${name}() {}`,
});
const nodes = [
  node("run", "src/run.ts", 2, 8),
  node("ready", "src/state.ts", 1, 3),
  node("idle", "src/state.ts", 4, 6),
  node("announce", "src/helpers.ts", 1, 1),
  node("send", "src/helpers.ts", 2, 2),
  node("format", "src/helpers.ts", 3, 3),
];
const qnOf = (name: string) => nodes.find((n) => n.name === name)!.qualified_name;
const project: FakeProject = {
  nodes,
  edges: ["send", "format", "ready", "announce"].map((to) => ({ type: "CALLS", from: qnOf("run"), to: qnOf(to) })),
};

let root: string;
const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf-8" }).trim();
const analyzer = {
  name: "cbm",
  detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
  extract: async (_root: string, options: any) => collectExtraction(fakeGraph(project), CONFIG, "cbm", { ...options, sourceRoot: root }),
  withCodeGraph: async (_root: string, ask: (graph: any) => Promise<unknown>) => ask(fakeGraph(project)),
} as unknown as AnalyzerBackend;
const deps = { getAnalyzer: async () => analyzer, discover: async () => ({ found: [], selected: "cbm" }), isAlive: () => true } as unknown as CodebaseToolDeps;

function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}
const call = async (args: Record<string, unknown>) => (clearModelCache(), ok(await createCodebaseExtractHandler(deps)({ rootPath: root, ...args } as any)));
const run = (args: Record<string, unknown> = {}) => call({ since: "base", detail: "full", ...args });

const code = async (files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text);
  }
};
const commit = async (message: string) => {
  git("add", "-A");
  git("commit", "-qm", message);
  await writeIndexMeta({ git_head: git("rev-parse", "HEAD"), timestamp: new Date(Date.now() + 1000).toISOString(), node_count: 6, edge_count: 4 } as any, root, "cbm");
};

beforeEach(async () => {
  clearModelCache();
  root = await realpath(await mkdtemp(join(tmpdir(), "dr-leads-")));
  git("init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".dr/\n");
  await Model.init(root, { name: "Leads Test Model", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, root);
  await code(BASE);
  for (const [name, file] of [["run", "src/run.ts"], ["ready", "src/state.ts"], ["idle", "src/state.ts"], ["announce", "src/helpers.ts"], ["send", "src/helpers.ts"], ["format", "src/helpers.ts"]]) {
    clearModelCache();
    ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name, sourceFile: file, sourceSymbol: name, sourceProvenance: "manual", rootPath: root } as any));
  }
  ok(await modelAddHandler({ layer: "technology", type: "systemsoftware", name: "git", attributes: { softwareType: "developer-tool" }, rootPath: root } as any));
  await commit("base");
  git("tag", "base");
  await code(BUILT);
  await commit("build");
}, SLOW);

afterEach(async () => {
  clearModelCache();
  await rm(root, { recursive: true, force: true });
});

describe("what a since run names of its range (#2835, #2721)", () => {
  it("names the elements whose code changed, apart from those whose file did, and the ones the changed code calls or runs", async () => {
    const r = await run();
    expect(r.onChangedFiles).toMatchObject({ total: 3, changed: 2, unplaced: 0, unchanged: 1 });
    expect(r.onChangedFiles.items.map((l: any) => [l.id, l.reading])).toEqual([
      [fn("ready"), "changed"],
      [fn("run"), "changed"],
      [fn("idle"), "unchanged"],
    ]);
    // `announce` is under a condition the range changed; `send` and `format` are called as before; `ready` changed itself.
    expect(r.usedByChanged).toMatchObject({ total: 2, condition: 1, changedLine: 1 });
    expect(r.usedByChanged.items).toEqual([
      { id: fn("announce"), symbol: "announce", via: "run", viaFile: "src/run.ts", line: 6, why: "condition" },
      { id: GIT, program: "git", via: "run", viaFile: "src/run.ts", line: 4, why: "changedLine" },
    ]);
    expect(r.next.join(" ")).toContain("Leads to read, nothing staged: 2 element(s) whose own code this range changed");
    expect(r.staged).toMatchObject({ adds: 0, updates: 0, relationships: 0 });
    expect(r.changeset).toBeNull();
  }, SLOW);

  it("counts a list the run already gave, reads it with list:, and keeps a preview's pointers on the preview", async () => {
    const preview = await run({ preview: true });
    expect(preview.onChangedFiles).toMatchObject({ total: 3, items: [] });
    expect(preview.usedByChanged.more).toContain('preview: true, list: "usedByChanged"');

    await run();
    const again = await run();
    expect(again.onChangedFiles.items).toBeUndefined();
    expect(again.usedByChanged).toMatchObject({ total: 2 });
    expect(again.usedByChanged.same).toContain('list: "usedByChanged"');
    expect(again.next.join(" ")).not.toContain("Leads to read");
    expect((await call({ list: "usedByChanged" })).items.map((u: any) => u.id)).toEqual([fn("announce"), GIT]);
    expect((await call({ list: "onChangedFiles" })).total).toBe(3);
  }, SLOW);

  it("does not name a callee as unchanged when its own code changed in a file a limited run leaves out", async () => {
    // `announce` is also sourced to `ready`, which changed in the file the run leaves out.
    clearModelCache();
    ok(await modelUpdateHandler({ id: fn("announce"), addSourceLocation: { file: "src/state.ts", symbol: "ready" }, rootPath: root } as any));
    const r = await run({ files: ["src/run.ts"] });
    expect(r.usedByChanged.items.map((u: any) => u.id)).toEqual([GIT]);
    // And an element of the files it reads is read against the whole range.
    clearModelCache();
    ok(await modelUpdateHandler({ id: fn("idle"), addSourceLocation: { file: "src/run.ts", symbol: "run" }, rootPath: root } as any));
    const other = await run({ files: ["src/state.ts"] });
    expect(other.onChangedFiles.items.find((l: any) => l.id === fn("idle"))).toMatchObject({ reading: "changed", symbols: ["run"] });
  }, SLOW);

  it("reads a test case in a changed test file the run leaves out", async () => {
    const spec = 'it("reads idle", () => {\n  expect(1).toBe(1);\n});\n';
    await code({ "tests/state.test.ts": spec });
    await commit("spec");
    git("tag", "-f", "base");
    await code({ ...BUILT, "tests/state.test.ts": spec.replace("toBe(1)", "toBe(2)"), "src/state.ts": BUILT["src/state.ts"].replace("> 0", "> 2") });
    await commit("case changed");
    clearModelCache();
    ok(await modelUpdateHandler({ id: fn("idle"), addSourceLocation: { file: "tests/state.test.ts", symbol: "reads idle" }, rootPath: root } as any));
    const r = await run({ files: ["src/state.ts"] });
    expect(r.onChangedFiles.items.find((l: any) => l.id === fn("idle"))).toMatchObject({ reading: "changed", symbols: ["reads idle"] });
  }, SLOW);

  it("reads a limited run's decision against the whole range too", async () => {
    clearModelCache();
    ok(await modelUpdateHandler({ id: fn("announce"), addSourceLocation: { file: "src/state.ts", symbol: "ready" }, rootPath: root } as any));
    project.nodes.push(node("fresh", "src/run.ts", 9, 9));
    try {
      await code({ "src/run.ts": `${BUILT["src/run.ts"]}export function fresh() {}\n` });
      await commit("fresh");
      const first = await run({ files: ["src/run.ts"] });
      const card = first.undecided.items.find((c: any) => c.symbol === "fresh");
      await run({ files: ["src/run.ts"], decide: [{ card: card.cardId, as: "application.applicationfunction", reason: "new" }] });
      expect((await call({ list: "usedByChanged" })).items.map((u: any) => u.id)).toEqual([GIT]);
    } finally {
      project.nodes.splice(nodes.length);
    }
  }, SLOW);

  it("does not read a file the index is behind on against the changed lines", async () => {
    // The range changed `idle`, not `ready`, and the file was edited again after the index: its lines can't be told apart.
    await code({ "src/state.ts": STATE.replace("return false;", "return !true;") });
    await commit("only idle");
    await code({ "src/state.ts": STATE.replace("return false;", "return !!false;") });
    git("add", "-A");
    git("commit", "-qm", "after the index");
    const r = await run({ autoIndex: false });
    expect(r.onChangedFiles.items.filter((l: any) => l.id === fn("ready") || l.id === fn("idle")).map((l: any) => l.reading)).toEqual(["unplaced", "unplaced"]);
    expect(r.usedByChanged.items.map((u: any) => u.id)).not.toContain(fn("ready"));
  }, SLOW);

  it("gives up the leads' items before a card: counts and the list call take no room from the page", async () => {
    const modelled = Array.from({ length: 40 }, (_, i) => `modelledOperationNumber${i}`);
    const added = Array.from({ length: 6 }, (_, i) => `brandNewFunctionNumber${i}`);
    const text = (names: string[], v: number) => names.map((n) => `export function ${n}(input: string) { return input + ${v}; }\n`).join("");
    const file = "src/services/orders/order-processing.ts";
    await code({ [file]: text(modelled, 1) });
    for (const name of modelled) {
      clearModelCache();
      ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name, sourceFile: file, sourceSymbol: name, sourceProvenance: "manual", rootPath: root } as any));
    }
    await commit("modelled");
    git("tag", "modelled");
    project.nodes.push(...modelled.map((n, i) => node(n, file, i + 1, i + 1)), ...added.map((n, i) => node(n, "src/services/orders/new.ts", i + 1, i + 1)));
    try {
      await code({ "src/services/orders/new.ts": text(added, 1) });
      await commit("added");
      const before = await run({ since: "modelled", detail: undefined });
      await code({ [file]: text(modelled, 2) });
      await commit("changed");
      const after = await run({ since: "modelled", detail: undefined });
      expect(after.onChangedFiles).toMatchObject({ total: 40, changed: 40 });
      expect(after.onChangedFiles.more).toContain('list: "onChangedFiles"');
      // These six cards fit whole beside the counts and not beside the names, so the names give way.
      expect(after.onChangedFiles.items).toEqual([]);
      expect(after.onChangedFiles.note).toBeUndefined();
      expect(after.undecided.items.length).toBeGreaterThanOrEqual(before.undecided.items.length);
      expect(after.undecided.detail).toBe(before.undecided.detail);
    } finally {
      project.nodes.splice(nodes.length);
    }
  }, SLOW);

  it("answers counts and the list calls in a compact answer", async () => {
    const r = await run({ detail: "compact" });
    expect(r.onChangedFiles).toMatchObject({ total: 3, changed: 2, items: [] });
    expect(r.onChangedFiles.more).toContain('list: "onChangedFiles"');
    expect(r.usedByChanged).toMatchObject({ total: 2, items: [] });
    expect(r.onChangedFiles.note).toBeUndefined();
  }, SLOW);
});
