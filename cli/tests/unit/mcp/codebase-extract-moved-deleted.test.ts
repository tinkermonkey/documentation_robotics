/**
 * What a `since` run says of moved and deleted code through the tool, in a real git repository: a moved
 * function's card offers the model's element and never stages a second one (#2381), planned deletes say
 * why they are or aren't suggested (#2317), and links whose calls are gone are listed to check (#2712).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { createCodebaseExtractHandler } from "../../../src/mcp/tools/codebase-extract.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelDeleteHandler } from "../../../src/mcp/tools/model-delete.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import type { CardGraph } from "../../../src/analyzers/cards/types.js";
import { CONFIG, P, fakeGraph, type FakeProject } from "../../helpers/fake-cbm-graph.js";

const SLOW = 60_000;
const FUNCTION = "application.applicationfunction";
const id = (name: string) => `${FUNCTION}.${name}`;

const BASE: Record<string, string> = {
  "src/run.ts": `import { loadModel } from "./model.js";\nexport function run() {\n  return loadModel();\n}\n`,
  "src/model.ts": "export function loadModel() {}\n",
  "src/old.ts": "export function formatName(s: string) {\n  return s;\n}\n",
  "src/gone.ts": "export function gone() {}\n",
  "src/kept.ts": "export function two() {}\n",
  "src/dropped.ts": "export function two() {}\n",
};
/** `run` stops calling loadModel, `formatName` moves (still re-exported), and two files are deleted. */
const BUILT: Record<string, string | null> = {
  "src/run.ts": "export function run() {\n  return 1;\n}\n",
  "src/old.ts": `export { formatName } from "./next.js";\n`,
  "src/next.ts": BASE["src/old.ts"],
  "src/gone.ts": null,
  "src/dropped.ts": null,
};

const project: FakeProject = {
  nodes: [
    ["run", "src/run.ts"],
    ["loadModel", "src/model.ts"],
    ["formatName", "src/next.ts"],
    ["two", "src/kept.ts"],
  ].map(([name, file]) => ({ label: "Function", name, qualified_name: `${P}.${file.replace(/\.ts$/, "").replace(/\//g, ".")}.${name}`, file_path: file, start_line: 1, end_line: 3, source: `export function ${name}() {}` })),
  edges: [],
};

let root: string;
const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf-8" }).trim();
const analyzer = {
  name: "cbm",
  detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
  extract: async (_root: string, options: any) => collectExtraction(fakeGraph(project), CONFIG, "cbm", options),
  withCodeGraph: async (_root: string, ask: (graph: CardGraph) => Promise<unknown>) => ask(fakeGraph(project)),
} as unknown as AnalyzerBackend;
const deps = { getAnalyzer: async () => analyzer, discover: async () => ({ found: [], selected: "cbm" }), isAlive: () => true } as unknown as CodebaseToolDeps;

function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}
const run = async (args: Record<string, unknown> = {}) => (clearModelCache(), ok(await createCodebaseExtractHandler(deps)({ rootPath: root, detail: "full", verbose: true, since: "base", plan: "the-plan", ...args } as any)));
const cardOf = (answer: any, symbol: string) => answer.undecided.items.flatMap((c: any) => [c, ...(c.members ?? [])]).find((c: any) => c.symbol === symbol);
const staged = async (name: string) => (clearModelCache(), (await new StagingAreaManager(root, await Model.load(root)).load(name))!.changes as any[]);
const suggested = (answer: any, of: string) => answer.candidateDeletes.items.find((d: any) => d.id === id(of));

const code = async (files: Record<string, string | null>) => {
  for (const [file, text] of Object.entries(files)) {
    if (text === null) await rm(join(root, file));
    else {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), text);
    }
  }
};
const commit = async (message: string) => {
  git("add", "-A");
  git("commit", "-qm", message);
  await writeIndexMeta({ git_head: git("rev-parse", "HEAD"), timestamp: new Date(Date.now() + 1000).toISOString(), node_count: 9, edge_count: 2 } as any, root, "cbm");
};
const add = async (name: string, file: string, symbol: string) =>
  ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name, sourceFile: file, sourceSymbol: symbol, sourceProvenance: "manual", rootPath: root } as any));

beforeEach(async () => {
  clearModelCache();
  root = await realpath(await mkdtemp(join(tmpdir(), "dr-moved-")));
  git("init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".dr/\n");
  await Model.init(root, { name: "Moved Test Model", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, root);
  await code(BASE);
  await add("run", "src/run.ts", "run");
  await add("load-model", "src/model.ts", "loadModel");
  await add("format-name", "src/old.ts", "formatName");
  await add("gone", "src/gone.ts", "gone");
  await add("two", "src/dropped.ts", "two");
  clearModelCache();
  const model = await Model.load(root);
  const layer = (await model.getLayer("application"))!;
  const two = layer.getElement(id("two"))!;
  two.source_reference = { provenance: "manual", locations: [{ file: "src/dropped.ts", symbol: "two" }, { file: "src/kept.ts", symbol: "two" }] };
  layer.updateElement(two);
  await model.saveLayer("application");
  await model.saveManifest();
  clearModelCache();
  ok(await relationshipAddHandler({ source: id("run"), predicate: "depends-on", target: id("load-model"), rootPath: root } as any));
  await commit("base");
  git("tag", "base");
  await code(BUILT);
  await commit("build");
  ok(await changesetCreateHandler({ name: "the-plan", rootPath: root } as any));
  ok(await modelDeleteHandler({ id: id("gone"), rootPath: root } as any));
  ok(await modelDeleteHandler({ id: id("two"), rootPath: root } as any));
});

afterEach(async () => {
  clearModelCache();
  await rm(root, { recursive: true, force: true });
});

describe("a since run over moved and deleted code", () => {
  it("lists the moved function, the element with a deleted location, and the link whose call is gone", async () => {
    const r = await run();
    expect(suggested(r, "format-name")).toMatchObject({ evidence: "symbol-missing", movedTo: [{ file: "src/next.ts" }] });
    expect(cardOf(r, "formatName")).toMatchObject({ movedFrom: [{ id: id("format-name") }] });
    expect(suggested(r, "two")).toMatchObject({ evidence: "file-deleted", file: "src/dropped.ts", otherLocations: [{ file: "src/kept.ts", symbol: "two" }] });
    expect(suggested(r, "two").detail).toContain("The plan deletes this element");
    expect(suggested(r, "gone").detail).toContain("The plan deletes this element");
    expect(r.plannedDeletesNotSuggested).toBeUndefined();
    expect(r.linksToCheck).toMatchObject({ total: 1, items: [{ source: id("run"), predicate: "depends-on", target: id("load-model"), callAtBase: { caller: "src/run.ts#run", callee: "loadModel" } }] });
    expect(r.next.join(" ")).toContain("Check linksToCheck (1 link");
  }, SLOW);

  it("says why an acceptDeletes id matched nothing, and why a planned delete is no longer suggested", async () => {
    const first = await run({ changeset: "as-built", acceptDeletes: [{ ids: [id("gone")] }] });
    expect(first.staged.deleted.items.map((d: any) => d.id)).toEqual([id("gone")]);
    const second = await run({ changeset: "as-built", acceptDeletes: [{ ids: [id("gone"), id("run")] }] });
    expect(second.suggested.accepted.deletes.items[0]).toMatchObject({ matched: 0 });
    const why = new Map(second.suggested.accepted.deletes.items[0].notSuggested.map((n: any) => [n.id, n.why]));
    expect(why.get(id("gone"))).toContain("already deleted");
    expect(why.get(id("run"))).toContain("found its code");
    expect(second.plannedDeletesNotSuggested.items).toEqual([{ id: id("gone"), why: expect.stringContaining("already deleted") }]);
    expect((await staged("as-built")).filter((c) => c.type === "relationship-delete")).toEqual([]);
  }, SLOW);

  it("holds a card decided as its own element while the model's element lost the symbol, and offers that element", async () => {
    const first = await run({ changeset: "as-built" });
    const card = cardOf(first, "formatName").cardId;
    const held = await run({ changeset: "as-built", decide: [{ card, as: FUNCTION, reason: "a helper" }] });
    expect(held.decide.results[0]).toMatchObject({ status: "held", hold: "moved-symbol" });
    expect(held.decide.results[0].reason).toContain(`element: "${id("format-name")}"`);

    const given = await run({ changeset: "as-built", decide: [{ card, element: id("format-name"), reason: "it moved" }] });
    expect(given.decide.results[0]).toMatchObject({ status: "applied" });
    const changes = await staged("as-built");
    expect(changes.filter((c) => c.type === "add")).toEqual([]);
    const update = changes.find((c) => c.type === "update" && c.elementId === id("format-name"));
    expect(update.after.source_reference.locations).toEqual([{ file: "src/next.ts", symbol: "formatName" }]);
  }, SLOW);

  it("stages the card as its own element with separate: true, never with confirm", async () => {
    const first = await run({ changeset: "as-built" });
    const card = cardOf(first, "formatName").cardId;
    const confirmed = await run({ changeset: "as-built", confirm: true, decide: [{ card, as: FUNCTION, reason: "a second helper" }] });
    expect(confirmed.decide.results[0]).toMatchObject({ status: "held", hold: "moved-symbol" });
    const own = await run({ changeset: "as-built", decide: [{ card, as: FUNCTION, separate: true, reason: "a second helper" }] });
    expect(own.decide.results[0]).toMatchObject({ status: "applied" });
    expect((await staged("as-built")).filter((c) => c.type === "add")).toHaveLength(1);
    // A later run keeps the element the call staged.
    await run({ changeset: "as-built" });
    expect((await staged("as-built")).filter((c) => c.type === "add")).toHaveLength(1);
  }, SLOW);
});
