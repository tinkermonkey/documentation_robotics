/**
 * changeset_verify against {code: true} on an index that is stale in some source files (#2597), through the handler: files outside
 * the plan don't block the answer (they are named, with the call that refreshes), the plan's items in stale files come back not
 * checked with that call, and only an index that isn't there (or is stale as a whole) refuses. codebase_query answers the same way.
 *
 * codebase-memory-mcp is not needed: the analyzer's graph is faked; the plan, the staging, the freshness rule and the reports are the real code.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetVerifyHandler, codeEvidenceAnswer } from "../../../src/mcp/tools/changeset-verify.js";
import { createCodebaseQueryHandler } from "../../../src/mcp/tools/codebase-query.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import type { SpawnFn } from "../../../src/analyzers/index-job.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import type { CardGraph } from "../../../src/analyzers/cards/types.js";

const HEAD = "1111111111111111111111111111111111111111";
const NEW_HEAD = "2222222222222222222222222222222222222222";
const META = { git_head: HEAD, timestamp: "2026-12-20T12:00:00.000Z", node_count: 10, edge_count: 0 };
const P = "proj";
const FILE_A = "apps/worker/src/routes/a.ts";
const FILE_B = "apps/worker/src/routes/b.ts";
const ROUTES = { a: `__route__POST__/api/a`, b: `__route__POST__/api/b` };

const operation = (name: string, file: string, symbol: string) => ({
  layer: "api",
  type: "operation",
  name,
  attributes: { operationId: name, summary: name, tags: "stale" },
  sourceFile: file,
  sourceSymbol: symbol,
  sourceProvenance: "extracted",
  rootPath,
});

/** A graph with two routes, each handled in its own file. `committed` is what commits since the index changed. */
function staleDeps(committed: string[] | null, head: string | null = NEW_HEAD): CodebaseToolDeps {
  const graph = {
    project: P,
    async search() {
      return [];
    },
    async snippet() {
      return null;
    },
    async rows(cypher: string) {
      if (cypher.startsWith("MATCH (n:Route)")) return [[`${P}.${ROUTES.a}`, FILE_A, ROUTES.a, 1, 1], [`${P}.${ROUTES.b}`, FILE_B, ROUTES.b, 1, 1]];
      if (cypher.includes("[:HANDLES]")) return [[`${P}.${ROUTES.a}`, FILE_A], [`${P}.${ROUTES.b}`, FILE_B]];
      return [];
    },
  } as unknown as CardGraph;
  const backend = {
    name: "cbm",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    withCodeGraph: async (_root: string, read: (g: CardGraph) => Promise<unknown>) => read(graph),
    query: async () => ({ columns: ["name"], rows: [["POST /api/a"]] }),
  } as unknown as AnalyzerBackend;
  const spawn: SpawnFn = () => Object.assign(new EventEmitter(), { pid: 60000, unref() {} }) as any;
  return {
    getAnalyzer: async (name) => (name === "cbm" ? backend : undefined),
    discover: async () => ({ found: [], selected: "cbm" }),
    spawn,
    drCommand: { command: "/usr/bin/node", args: ["/opt/dr/dist/cli.js"] },
    isAlive: () => true,
    gitHead: () => head,
    committedChanges: async () => committed,
  };
}

function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

let rootPath: string;

async function newProject(options: { indexed: boolean }): Promise<void> {
  clearModelCache();
  const dir = join(tmpdir(), `dr-verify-stale-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Stale Index", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  if (options.indexed) await writeIndexMeta(META, rootPath, "cbm");
}

async function stagePlan(): Promise<void> {
  ok(await changesetCreateHandler({ name: "plan", description: "Two routes.", rootPath }));
  ok(await modelAddHandler(operation("post-a", FILE_A, "POST /api/a") as any));
  ok(await modelAddHandler(operation("post-b", FILE_B, "POST /api/b") as any));
  ok(await changesetDeactivateHandler({ rootPath }));
  clearModelCache();
}

const callArgs = () => ({ changeset: "plan", against: { code: true }, rootPath }) as any;
const REFRESH = () => `codebase_index ${JSON.stringify({ wait: 30, rootPath })}`;

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("changeset_verify against the code, on an index stale in some files (#2597)", () => {
  beforeEach(() => newProject({ indexed: true }));

  it("answers when the stale files are none of the plan's: it names them and the refresh call, and looks every item up", async () => {
    await stagePlan();
    const answer: any = await codeEvidenceAnswer(callArgs(), staleDeps(["apps/web/src/other.ts", "cli/src/unrelated.ts"]));
    expect(answer.summary.elements).toMatchObject({ found: 2, absent: 0, notChecked: 0 });
    expect(answer.staleIndex).toMatchObject({
      refresh: REFRESH(),
      total: 2,
      inPlan: { total: 0, first: [] },
      outsidePlan: { total: 2, first: ["apps/web/src/other.ts", "cli/src/unrelated.ts"] },
    });
    expect(answer.staleIndex.note).toContain(REFRESH());
    expect(answer.staleIndex.note).toContain("None of them is named by this question");
  }, 120_000);

  it("answers when a plan file is stale: that item is not checked, with the refresh call, and the rest are looked up", async () => {
    await stagePlan();
    const answer: any = await codeEvidenceAnswer(callArgs(), staleDeps([FILE_A, "cli/src/unrelated.ts"]));
    expect(answer.summary.elements).toMatchObject({ found: 1, absent: 0, elsewhere: 0, notChecked: 1 });
    expect(answer.elements).toEqual([expect.stringContaining("api.operation.post-b")]);
    expect(answer.notChecked.elements).toEqual([expect.objectContaining({ count: 1, first: ["api.operation.post-a"], files: [FILE_A], reason: expect.stringContaining("index") })]);
    expect(answer.staleIndex).toMatchObject({ refresh: REFRESH(), inPlan: { total: 1, first: [FILE_A] }, outsidePlan: { total: 1, first: ["cli/src/unrelated.ts"] } });
    expect(answer.staleIndex.note).toContain(FILE_A);
    expect(answer.interpret.start.join(" ")).toContain(REFRESH());
    // The whole report lists the item with its own reason and the exact call.
    const whole: any = await codeEvidenceAnswer({ ...callArgs(), detail: "full" }, staleDeps([FILE_A]));
    expect(whole.elementsNotChecked).toEqual([expect.objectContaining({ planned: "api.operation.post-a", kind: "staleIndex", files: [FILE_A], reason: expect.stringContaining(REFRESH()) })]);
  }, 120_000);

  it("still refuses an index that is stale as a whole (no git HEAD), naming the call that re-indexes", async () => {
    await stagePlan();
    const error: any = await codeEvidenceAnswer(callArgs(), staleDeps([], null)).catch((e: Error) => e);
    expect(error.message).toContain("stale");
    expect(error.suggestions.join(" ")).toContain("codebase_index with wait: 30");
  }, 120_000);
});

describe("changeset_verify against the code, a symbol the index doesn't hold (#2371)", () => {
  beforeEach(() => newProject({ indexed: true }));

  it("reads the plan's file under the project: a declared constant is not checked, a name the file lacks is absent", async () => {
    await mkdir(join(rootPath, "src"), { recursive: true });
    await writeFile(join(rootPath, "src/limits.ts"), "export const MAX_RETRIES = 3;\n");
    const fn = (name: string, sourceSymbol: string) => ({
      layer: "application",
      type: "applicationfunction",
      name,
      sourceFile: "src/limits.ts",
      sourceSymbol,
      sourceProvenance: "extracted",
      rootPath,
    });
    ok(await changesetCreateHandler({ name: "plan", description: "Two constants.", rootPath }));
    ok(await modelAddHandler(fn("max-retries", "MAX_RETRIES") as any));
    ok(await modelAddHandler(fn("max-delay", "MAX_DELAY") as any));
    ok(await changesetDeactivateHandler({ rootPath }));
    clearModelCache();
    const answer: any = await codeEvidenceAnswer({ ...callArgs(), detail: "full" }, staleDeps([]));
    expect(answer.elementsNotChecked).toEqual([expect.objectContaining({ planned: "application.applicationfunction.max-retries", kind: "notIndexed" })]);
    expect(answer.elements).toEqual([expect.objectContaining({ planned: "application.applicationfunction.max-delay", found: "absent" })]);
  }, 120_000);
});

describe("changeset_verify against the code, an element with a second location that is dead (#2744)", () => {
  beforeEach(() => newProject({ indexed: true }));

  it("lists the dead location with its call, though the element is found at the other", async () => {
    await mkdir(join(rootPath, "src"), { recursive: true });
    await writeFile(join(rootPath, "src/limits.ts"), "export const MAX_RETRIES = 3;\n");
    ok(await changesetCreateHandler({ name: "plan", description: "One constant.", rootPath }));
    ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name: "max-retries", sourceFile: "src/limits.ts", sourceSymbol: "MAX_RETRIES", sourceProvenance: "extracted", rootPath } as any));
    ok(await modelUpdateHandler({ id: "application.applicationfunction.max-retries", addSourceLocation: { file: "src/limits.ts", symbol: "MAX_DELAY" }, rootPath } as any));
    ok(await changesetDeactivateHandler({ rootPath }));
    clearModelCache();
    const call = { tool: "model_update", arguments: { id: "application.applicationfunction.max-retries", removeSourceLocation: { file: "src/limits.ts", symbol: "MAX_DELAY" }, changeset: expect.any(String) } };
    const compact: any = await codeEvidenceAnswer(callArgs(), staleDeps([]));
    expect(compact.sourceReferences.stale).toEqual(["application.applicationfunction.max-retries: src/limits.ts#MAX_DELAY (the file does not hold the symbol)"]);
    const section: any = await codeEvidenceAnswer({ ...callArgs(), sections: ["sourceReferences"] }, staleDeps([]));
    expect(section.sourceReferences.stale).toEqual([expect.objectContaining({ call })]);
    const whole: any = await codeEvidenceAnswer({ ...callArgs(), detail: "full" }, staleDeps([]));
    expect(whole.sourceReferences.stale).toEqual([expect.objectContaining({ call })]);
    const other: any = await codeEvidenceAnswer({ ...callArgs(), ids: ["api.operation.nothing"] }, staleDeps([]));
    expect(other.sourceReferences).toBeUndefined();
  }, 120_000);
});

describe("changeset_verify against the code, with no index (#2597)", () => {
  beforeEach(() => newProject({ indexed: false }));

  it("refuses, and names the exact call that makes the index", async () => {
    await stagePlan();
    const error: any = await codeEvidenceAnswer(callArgs(), staleDeps([])).catch((e: Error) => e);
    expect(error.message).toBe("The code is not indexed");
    expect(error.suggestions?.join(" ")).toContain("codebase_index with wait: 30");
    // The handler's own refusal says the same (no index, so the real freshness check needs no git).
    const viaHandler = await changesetVerifyHandler(callArgs());
    expect(viaHandler.isError).toBe(true);
    expect(JSON.stringify(viaHandler)).toContain("codebase_index");
  }, 120_000);
});

describe("codebase_query on an index stale in some files (#2597)", () => {
  beforeEach(() => newProject({ indexed: true }));

  it("answers with a warning that names the stale files and the refresh call", async () => {
    const answer = ok(await createCodebaseQueryHandler(staleDeps(["cli/src/a.ts", "cli/src/b.ts"]))({ cypher: "MATCH (n:Route) RETURN n.name AS name", rootPath } as any));
    expect(answer.rows).toEqual([["POST /api/a"]]);
    expect(answer.warning).toContain("cli/src/a.ts, cli/src/b.ts");
    expect(answer.warning).toContain(REFRESH());
  }, 120_000);

  it("still refuses an index stale as a whole, and a missing one", async () => {
    const whole = await createCodebaseQueryHandler(staleDeps([], null))({ cypher: "MATCH (n) RETURN n LIMIT 1", rootPath } as any);
    expect(whole.isError).toBe(true);
    expect(JSON.parse((whole as any).content[0].text).error).toContain("stale");
  }, 120_000);
});
