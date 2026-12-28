/**
 * The ready call on a testing layer test_files row (#2471): sent to codebase_extract, it takes that
 * file's suggested test cases as sketches, as the agent's decision, and no other file's.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { createCodebaseExtractHandler } from "../../../src/mcp/tools/codebase-extract.js";
import { pageLayerReport, testFileCall, type TestFileRow } from "../../../src/mcp/tools/codebase-verify.js";
import type { LayerVerifyEntry, LayerVerifyReport } from "../../../src/analyzers/types.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import { CONFIG, fakeGraph, type FakeProject } from "../../helpers/fake-cbm-graph.js";

const HEAD = "1111111111111111111111111111111111111111";
const META = { git_head: HEAD, timestamp: "2026-12-28T12:00:00.000Z", node_count: 2, edge_count: 0 };
const SLOW = 120_000;
const A = "tests/a.test.ts";
const B = "tests/b.test.ts";

const project: FakeProject = {
  nodes: [],
  edges: [],
  modules: [
    { file: A, qualified_name: "proj.tests.a", is_test: true },
    { file: B, qualified_name: "proj.tests.b", is_test: true },
  ],
};

const deps = {
  getAnalyzer: async () =>
    ({
      name: "cbm",
      detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
      // As the real analyzer does: the test files are read under the codebase root.
      extract: async (root: string, options: any) => collectExtraction(fakeGraph(project), CONFIG, "cbm", { sourceRoot: root, ...options }),
    }) as unknown as AnalyzerBackend,
  discover: async () => ({ found: [], selected: "cbm" }),
  drCommand: { command: "/usr/bin/node", args: [] },
  isAlive: () => true,
  gitHead: () => HEAD,
} as unknown as CodebaseToolDeps;

const row = (file: string, suggested_to_check: number): TestFileRow => ({
  file,
  matched: 0,
  in_model_only: 0,
  in_graph_only: 0,
  suggested_to_check,
  tests_to_check: 3,
  inferred_to_check: 0,
  links_in_graph_only: 0,
});

const ok = (result: any): any => {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
};

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  const dir = join(tmpdir(), `dr-verify-file-call-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(dir, "tests"), { recursive: true });
  rootPath = await realpath(dir);
  await writeFile(join(rootPath, A), 'it("adds", () => {});\nit("removes", () => {});\n');
  await writeFile(join(rootPath, B), 'it("renames", () => {});\n');
  await Model.init(rootPath, { name: "Verify file call", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  await writeIndexMeta(META, rootPath, "cbm");
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("a test file's ready call (#2471)", () => {
  it("is offered only for a file with suggested test cases, never for tests_to_check alone", () => {
    expect(testFileCall(row(A, 0))).toBeUndefined();
    expect(testFileCall(row("(no file)", 2))).toBeUndefined();
    expect(testFileCall(row(A, 2))).toEqual({
      tool: "codebase_extract",
      arguments: { layers: ["testing"], decide: [{ where: { file: A, suggestedAs: "testing.testcasesketch" }, as: "suggestion", reason: expect.stringContaining("<") }] },
    });
    expect(testFileCall(row(A, 2), "/w")?.arguments.rootPath).toBe("/w");
  });

  it("stages that file's sketches once the agent has seen what it covers, and nothing before", async () => {
    const extract = createCodebaseExtractHandler(deps);
    const call = testFileCall(row(A, 2), rootPath)!;
    const held = ok(await extract(call.arguments));
    expect(held.staged?.adds ?? 0).toBe(0);
    expect(JSON.stringify(held)).toContain("confirm: true");

    const done = ok(await extract({ ...call.arguments, confirm: true }));
    expect(done.staged.adds).toBe(2);
    clearModelCache();
    const staged = await new StagingAreaManager(rootPath, await Model.load(rootPath)).load(done.changeset.id);
    const adds = staged!.changes.filter((c) => c.type === "add" && !c.elementId.includes("::"));
    expect(adds.map((c) => (c.after as { name: string }).name).sort()).toEqual(["adds", "removes"]);
    for (const a of adds) expect(a.origin).toMatchObject({ by: "agent" });
  }, SLOW);

  it("takes only the listed tests where an ignore rule covers others of the file", async () => {
    const entry = (name: string): LayerVerifyEntry => ({
      id: `testing.testcasesketch.${name}`,
      type: "testing.testcasesketch",
      name,
      files: [A],
      symbol: name,
      suggestion: { as: "testing.testcasesketch", rule: "js_test_case_call", source: "tier0", confidence: "high" },
    });
    const layer: LayerVerifyReport = {
      layer: "testing",
      status: "partial",
      status_text: "",
      checks: "",
      buckets: { matched: [], in_graph_only: [], in_model_only: [], not_indexed: [], suggested_to_check: [entry("adds")], ignored: [{ ...entry("removes"), reason: "ignored" }] },
      summary: { matched_count: 0, gap_count: 0, drift_count: 0, not_indexed_count: 0, elements_without_source_ref: 0, elements_not_checked: 0 },
      coverage: { checked: 0, not_checked: 0, not_indexed: 0 },
    } as unknown as LayerVerifyReport;
    const paged = pageLayerReport(layer, {}, (name) => name === "test_files", undefined, rootPath).layer;
    const call = paged.test_files!.groups.find((g) => g.file === A)!.call!;

    const done = ok(await createCodebaseExtractHandler(deps)({ ...call.arguments, confirm: true }));
    expect(done.staged.adds).toBe(1);
  }, SLOW);
});
