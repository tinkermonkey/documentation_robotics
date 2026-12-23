/**
 * The three tools pair elements with code through the one matcher (#2351), end to end through
 * their handlers: codebase_extract follows a file git renamed (#2107), changeset_verify pairs a
 * planned route with the built one however the path parameter is spelled (#2274), and
 * codebase_verify's API check reads every location and a router's prefix (#2159).
 *
 * codebase-memory-mcp is not needed: the analyzer's graph is faked; cards, Tier 0, the plan, the
 * staging and the reports are the real code.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Model } from "../../src/core/model.js";
import { clearModelCache } from "../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../src/mcp/tools/model-add.js";
import { changesetCreateHandler, changesetDeactivateHandler } from "../../src/mcp/tools/changeset-lifecycle.js";
import { changesetVerifyHandler, codeEvidenceAnswer, verifyAgainstCodeGraph } from "../../src/mcp/tools/changeset-verify.js";
import { createCodebaseExtractHandler } from "../../src/mcp/tools/codebase-extract.js";
import type { CodebaseToolDeps } from "../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../src/analyzers/session-state.js";
import type { SpawnFn } from "../../src/analyzers/index-job.js";
import type { AnalyzerBackend } from "../../src/analyzers/base-analyzer.js";
import { collectExtraction, extractionConfigFrom } from "../../src/analyzers/cards/extract.js";
import type { CardGraph, GraphNode } from "../../src/analyzers/cards/types.js";
import type { CodeChangesResult } from "../../src/analyzers/code-changes.js";
import { tier0RulesFrom } from "../../src/analyzers/tier0-rules.js";
import type { AnalyzerHeuristic } from "../../src/analyzers/types.js";

const HEAD = "1111111111111111111111111111111111111111";
const META = { git_head: HEAD, timestamp: "2026-12-20T12:00:00.000Z", node_count: 1, edge_count: 0 };
const CBM = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../spec/dist/analyzers/cbm.json"), "utf-8"));
const CONFIG = extractionConfigFrom(
  tier0RulesFrom(CBM.heuristics.heuristics as AnalyzerHeuristic[]),
  Object.values(CBM.edges_by_type),
  Object.values(CBM.nodes_by_label)
);
const P = "proj";

function fakeGraph(nodes: GraphNode[]): CardGraph {
  return {
    project: P,
    async search(label, filePattern) {
      return nodes.filter((n) => n.label === label && (!filePattern || n.file_path === filePattern));
    },
    async rows(cypher) {
      const inFiles = /WHERE n\.file_path IN \[(.*)\]/.exec(cypher);
      if (inFiles) {
        const files = [...inFiles[1].matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]);
        return nodes.filter((n) => files.includes(n.file_path)).map((n) => [n.file_path, n.qualified_name, n.name, n.label]);
      }
      return [];
    },
    async snippet() {
      return { source: "public class Helpers {\n}" };
    },
  } as CardGraph;
}

function deps(nodes: GraphNode[], changes?: CodeChangesResult): CodebaseToolDeps {
  const backend = {
    name: "cbm",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    extract: async (_root: string, options: any) => collectExtraction(fakeGraph(nodes), CONFIG, "cbm", options),
  } as unknown as AnalyzerBackend;
  const spawn: SpawnFn = () => Object.assign(new EventEmitter(), { pid: 60000, unref() {} }) as any;
  return {
    getAnalyzer: async (name) => (name === "cbm" ? backend : undefined),
    discover: async () => ({ found: [], selected: "cbm" }),
    spawn,
    drCommand: { command: "/usr/bin/node", args: ["/opt/dr/dist/cli.js"] },
    isAlive: () => true,
    gitHead: () => HEAD,
    codeChanges: async () => {
      if (!changes) throw new Error("no since in this test");
      return changes;
    },
  };
}

function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  const dir = join(tmpdir(), `dr-matcher-pairing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Matcher Pairing", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  await writeIndexMeta(META, rootPath, "cbm");
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("codebase_extract follows a file git renamed (#2107)", () => {
  const OLD = "src/old/Helpers.java";
  const NEW = "src/util/Helpers.java";

  it("pairs the element with its symbol at the new path, never a candidate delete and a new card", async () => {
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name: "Helpers",
        attributes: { type: "internal" },
        sourceFile: OLD,
        sourceSymbol: "Helpers",
        sourceProvenance: "extracted",
        rootPath,
      } as any)
    );
    await mkdir(join(rootPath, "src", "util"), { recursive: true });
    await writeFile(join(rootPath, NEW), "public class Helpers {\n}\n");
    clearModelCache();
    const nodes = [{ label: "Class", name: "Helpers", qualified_name: `${P}.src.util.Helpers.Helpers`, file_path: NEW, start_line: 1, end_line: 2 } as GraphNode];
    const changes = { base: "abc1234", changed: new Set([NEW]), deleted: new Map([[OLD, NEW]]), hunks: new Map([[NEW, "all" as const]]) } as CodeChangesResult;
    const answer = ok(await createCodebaseExtractHandler(deps(nodes, changes))({ rootPath, since: "main" } as any));
    // One suggested update moves the location; nothing is staged, nothing is offered for deletion, no new card.
    expect(answer.staged).toMatchObject({ adds: 0, updates: 0 });
    expect(answer.candidateDeletes.total).toBe(0);
    expect(answer.suggested.updates.total).toBe(1);
    expect(answer.suggested.updates.items).toEqual([{ id: "application.applicationcomponent.helpers", symbol: "Helpers", file: NEW, fields: ["source_reference"] }]);
    expect(answer.undecided?.total ?? 0).toBe(0);
  }, 120_000);
});

describe("changeset_verify pairs a parameterized route however the plan spells it (#2274)", () => {
  const ROUTE_FILE = "apps/worker/src/routes/generate.ts";
  const ROUTE = "__route__POST__/api/boards/:boardId/generate";
  const operation = (name: string, symbol: string) => ({
    layer: "api",
    type: "operation",
    name,
    attributes: { operationId: name, summary: "Generate from a board", tags: "boards" },
    sourceFile: ROUTE_FILE,
    sourceSymbol: symbol,
    sourceProvenance: "extracted",
    rootPath,
  });

  /** A graph with one route, handled in ROUTE_FILE. */
  function routeDeps(): CodebaseToolDeps {
    const graph = {
      project: P,
      async search() {
        return [];
      },
      async snippet() {
        return null;
      },
      async rows(cypher: string) {
        if (cypher.startsWith("MATCH (n:Route)")) return [[`${P}.${ROUTE}`, "apps/worker/src/index.ts", ROUTE, 4, 4]];
        if (cypher.includes("[:HANDLES]")) return [[`${P}.${ROUTE}`, ROUTE_FILE]];
        return [];
      },
    } as unknown as CardGraph;
    const base = deps([]);
    const backend = { name: "cbm", detect: async () => ({ installed: true, binary_path: "/bin/cbm" }), withCodeGraph: async (_root: string, read: (g: CardGraph) => Promise<unknown>) => read(graph) };
    return { ...base, getAnalyzer: async (name) => (name === "cbm" ? (backend as unknown as AnalyzerBackend) : undefined) };
  }

  it("against the code: the route the plan spells {boardId} is found where the code spells :boardId", async () => {
    ok(await changesetCreateHandler({ name: "generate", description: "Generate from a board.", rootPath }));
    ok(await modelAddHandler(operation("generate-from-board", "POST /api/boards/{boardId}/generate") as any));
    ok(await changesetDeactivateHandler({ rootPath }));
    clearModelCache();
    const report: any = await verifyAgainstCodeGraph({ changeset: "generate", against: { code: true }, rootPath } as any, routeDeps());
    expect(report.elements).toEqual([
      { planned: "api.operation.generate-from-board", op: "add", site: { file: ROUTE_FILE, symbol: "POST /api/boards/{boardId}/generate" }, found: "found", line: null },
    ]);
    expect(report.summary.elements).toMatchObject({ found: 1, absent: 0 });
  }, 120_000);

  it("against the code, the answer is the compact form by default, sections on request, and the report with detail: full (#2458, #2163)", async () => {
    ok(await changesetCreateHandler({ name: "generate", description: "Generate from a board.", rootPath }));
    ok(await modelAddHandler(operation("generate-from-board", "POST /api/boards/{boardId}/generate") as any));
    ok(await modelAddHandler({ layer: "technology", type: "node", name: "docs", attributes: { nodeType: "artifact-host" }, sourceFile: "docs/README.md", sourceProvenance: "manual", rootPath } as any));
    ok(await changesetDeactivateHandler({ rootPath }));
    clearModelCache();
    const args = { changeset: "generate", against: { code: true }, rootPath } as any;
    const compact: any = await codeEvidenceAnswer(args, routeDeps());
    expect(compact.detail).toBe("compact");
    expect(compact.elements).toEqual([`api.operation.generate-from-board (add): found at ${ROUTE_FILE}#POST /api/boards/{boardId}/generate`]);
    expect(compact.notChecked.elements).toMatchObject([{ count: 1, first: ["technology.node.docs"], files: ["docs/README.md"], filesTotal: 1 }]);

    const sections: any = await codeEvidenceAnswer({ ...args, sections: ["elementsNotChecked"], detail: "full", limit: 1 }, routeDeps());
    expect(sections.sections).toEqual(["elementsNotChecked"]);
    expect(sections.elementsNotChecked).toMatchObject([{ planned: "technology.node.docs", kind: "noSymbol" }]);

    const whole: any = await codeEvidenceAnswer({ ...args, detail: "full" }, routeDeps());
    expect(whole.elementsNotChecked).toHaveLength(1);
    expect(whole.elements).toHaveLength(1);

    const only: any = await codeEvidenceAnswer({ ...args, ids: ["technology.node.docs"] }, routeDeps());
    expect(only.summary.elements).toMatchObject({ found: 0, notChecked: 1 });
    expect(only.wholePlan.summary.elements).toMatchObject({ found: 1, notChecked: 1 });
  }, 120_000);

  it("against an as-built changeset: {boardId} in the plan pairs exactly with {} in the build", async () => {
    ok(await changesetCreateHandler({ name: "generate", description: "Generate from a board.", rootPath }));
    ok(await modelAddHandler(operation("generate-from-board", "POST /api/boards/{boardId}/generate") as any));
    ok(await changesetDeactivateHandler({ rootPath }));
    ok(await changesetCreateHandler({ name: "generate-as-built", rootPath }));
    ok(await modelAddHandler(operation("post-boards-generate", "POST /api/boards/{}/generate") as any));
    ok(await changesetDeactivateHandler({ rootPath }));
    clearModelCache();
    const report = ok(await changesetVerifyHandler({ detail: "full", changeset: "generate", against: { changeset: "generate-as-built" }, rootPath } as any));
    // Paired by its source (the names differ, which the agent reads as divergent), never missing and unplanned.
    expect(report.elements.missing).toEqual([]);
    expect(report.elements.unplanned).toEqual([]);
    expect(report.elements.divergent.map((d: any) => [d.planned, d.built, d.match])).toEqual([["api.operation.generate-from-board", "api.operation.post-boards-generate", "exact"]]);
  }, 120_000);
});
