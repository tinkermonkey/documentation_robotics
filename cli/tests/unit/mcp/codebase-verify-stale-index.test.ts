/**
 * codebase_verify on an index that is stale in only some source files (#2603), through the handler: it answers instead of refusing,
 * the entries in stale files are held out of the comparison (the model's own elements among them listed as not checked, kind
 * staleIndex, with the exact codebase_index call that refreshes), the layers' statuses and counts are over the rest, and only an
 * index that isn't there, or is stale as a whole, refuses.
 *
 * codebase-memory-mcp is not needed: the analyzer's report is faked; the freshness rule, the holding and the answer are the real code.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { createCodebaseVerifyHandler } from "../../../src/mcp/tools/codebase-verify.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import type { SpawnFn } from "../../../src/analyzers/index-job.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import type { LayerVerifyEntry, LayerVerifyReport, VerifyReport } from "../../../src/analyzers/types.js";
import { apiLayerReport } from "../../../src/analyzers/verify-engine.js";
import { LAYER_CHECKS } from "../../../src/analyzers/layer-verify.js";
import { layerStatus } from "../../../src/analyzers/verify-status.js";
import { holdStaleFiles } from "../../../src/analyzers/verify-stale.js";

const HEAD = "1111111111111111111111111111111111111111";
const NEW_HEAD = "2222222222222222222222222222222222222222";
const META = { git_head: HEAD, timestamp: "2026-12-20T12:00:00.000Z", node_count: 10, edge_count: 0 };
const ROUTE_A = "apps/worker/src/routes/a.ts";
const ROUTE_B = "apps/worker/src/routes/b.ts";
const TEST_A = "tests/a.test.ts";
const TEST_B = "tests/b.test.ts";

const op = (name: string, file: string) => ({ id: `uuid-${name}`, type: "operation", source_file: file, source_symbol: `POST /api/${name}`, path: `api.operation.${name}`, name });
const route = (name: string, file: string) => ({ id: `route-${name}`, http_method: "POST", http_path: `/api/${name}`, source_file: file, source_symbol: `POST /api/${name}` });
const sketch = (name: string, file: string): LayerVerifyEntry => ({ id: `testing.testcasesketch.${name}`, type: "testing.testcasesketch", name, files: [file], symbol: name });

/** What the analyzer reports: the API layer (two matched, two in the code only, one in the model only) and the testing layer. */
function analyzerReport(): VerifyReport {
  const base: VerifyReport = {
    generated_at: "2026-12-25T00:00:00.000Z",
    project_root: "/p",
    analyzer: "cbm",
    analyzer_indexed_at: META.timestamp,
    changeset_context: { active_changeset: null, verified_against: "base_model" },
    layers_verified: ["api", "testing"],
    buckets: {
      matched: [op("a", ROUTE_A), op("b", ROUTE_B)],
      in_graph_only: [route("new-a", ROUTE_A), route("new-b", ROUTE_B)],
      in_model_only: [{ ...op("gone-a", ROUTE_A), reason: "no route" }],
      ignored: [],
    },
    summary: { matched_count: 2, gap_count: 2, drift_count: 1, ignored_count: 0, total_graph_entries: 4, total_model_entries: 3, elements_without_source_ref: 0 },
  };
  const matched = [sketch("kept", TEST_A)];
  const inModelOnly = [{ ...sketch("held", TEST_B), reason: "the code has no symbol this element names" }];
  const testing: LayerVerifyReport = {
    layer: "testing",
    ...layerStatus({ matched: 1, inCodeOnly: 0, inModelOnly: 1, notIndexed: 0, notChecked: 0 }, LAYER_CHECKS.testing.nouns),
    checks: LAYER_CHECKS.testing.checks,
    buckets: { matched, in_graph_only: [], in_model_only: inModelOnly, not_indexed: [] },
    summary: { matched_count: 1, gap_count: 0, drift_count: 1, not_indexed_count: 0, elements_without_source_ref: 0, elements_not_checked: 0 },
  };
  return { ...base, layers: [apiLayerReport(base), testing] };
}

function deps(committed: string[] | null, head: string | null = NEW_HEAD): CodebaseToolDeps {
  const backend = {
    name: "cbm",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    verify: async () => analyzerReport(),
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
const REFRESH = () => `codebase_index ${JSON.stringify({ wait: 30, rootPath })}`;

async function newProject(options: { indexed: boolean }): Promise<void> {
  clearModelCache();
  const dir = join(tmpdir(), `dr-codebase-verify-stale-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Stale Verify", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  if (options.indexed) await writeIndexMeta(META, rootPath, "cbm");
}

const layerOf = (answer: any, name: string) => answer.layers.find((l: any) => l.layer === name);

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("codebase_verify on an index stale in some files (#2603)", () => {
  beforeEach(() => newProject({ indexed: true }));

  it("answers, holds the entries in stale files out of the comparison, and lists the model's elements in them as not checked", async () => {
    const answer = ok(await createCodebaseVerifyHandler(deps([ROUTE_A, TEST_B]))({ layers: ["api", "testing"], rootPath }));
    expect(answer.staleIndex).toMatchObject({
      refresh: REFRESH(),
      total: 2,
      first: [ROUTE_A, TEST_B],
      held: [
        { layer: "api", elements: 2, codeOnly: 1, relationships: 0 },
        { layer: "testing", elements: 1, codeOnly: 0, relationships: 0 },
      ],
    });
    expect(answer.staleIndex.note).toContain(REFRESH());
    expect(answer.staleIndex.note).toContain("call codebase_verify again");

    // The API layer: what is in a stale file is neither matched, in the code only nor in the model only; the rest is compared as always.
    // The API layer's lists are the answer's top-level buckets.
    const api = layerOf(answer, "api");
    expect(answer.buckets.matched.map((e: any) => e.path)).toEqual(["api.operation.b"]);
    expect(answer.buckets.in_graph_only.map((e: any) => e.http_path)).toEqual(["/api/new-b"]);
    expect(answer.buckets.in_model_only).toEqual([]);
    expect(answer.buckets.not_checked).toEqual([
      expect.objectContaining({ count: 2, ids: ["api.operation.a", "api.operation.gone-a"], reason: expect.stringContaining("staleIndex"), to_check: expect.stringContaining("staleIndex.refresh") }),
    ]);
    // The route in the code only in the fresh file still counts; nothing in the stale one does.
    expect(api.status).toBe("drifted");
    const row = answer.status.find((s: any) => s.layer === "api");
    expect(row.text).toContain("3 item(s) in source files the index holds stale were held out");
    expect(row.coverage).toMatchObject({ checked: 1, not_checked: 2 });

    const testing = layerOf(answer, "testing");
    expect(testing.buckets.matched.map((e: any) => e.id)).toEqual(["testing.testcasesketch.kept"]);
    expect(testing.buckets.in_model_only).toEqual([]);
    expect(testing.not_checked).toEqual([expect.objectContaining({ count: 1, ids: ["testing.testcasesketch.held"] })]);
    // One element was held out, so the layer was only partly checked (#2633).
    expect(testing.status).toBe("partial");

    // The totals are over what was compared; the interpret block says what to do about the rest.
    expect(answer.summary).toMatchObject({ matched_count: 2, gap_count: 1, drift_count: 0 });
    expect(answer.interpret.start.join(" ")).toContain("staleIndex.refresh");
    expect(answer.interpret.start.join(" ")).toContain("neither missing nor drift");
    // The exact call is given once in the block, not in every list: the answer stays under the compact budget.
    expect(JSON.stringify(answer).split(REFRESH().replace(/"/g, '\\"')).length - 1).toBeLessThanOrEqual(2);
    expect(answer.page.limit).toBeGreaterThan(1);
  }, 120_000);

  it("compares everything as before when no file is stale: no staleIndex block, drift still reported", async () => {
    const answer = ok(await createCodebaseVerifyHandler(deps(["unrelated.md"], HEAD))({ layers: ["api", "testing"], rootPath }));
    expect(answer.staleIndex).toBeUndefined();
    expect(answer.buckets.in_model_only).toHaveLength(1);
    expect(layerOf(answer, "api").status).toBe("drifted");
    expect(layerOf(answer, "testing").buckets.in_model_only).toHaveLength(1);
  }, 120_000);

  it("still refuses an index stale as a whole (no git HEAD), naming the call that re-indexes", async () => {
    const refused = await createCodebaseVerifyHandler(deps([], null))({ layers: ["api"], rootPath });
    expect(refused.isError).toBe(true);
    const error = JSON.parse((refused as any).content[0].text);
    expect(error.error).toContain("stale");
    expect(error.suggestions.join(" ")).toContain("codebase_index with wait: 30");
  }, 120_000);
});

describe("codebase_verify with no index (#2603)", () => {
  beforeEach(() => newProject({ indexed: false }));

  it("refuses, and names the call that makes the index", async () => {
    const refused = await createCodebaseVerifyHandler(deps([]))({ rootPath });
    expect(refused.isError).toBe(true);
    const error = JSON.parse((refused as any).content[0].text);
    expect(error.error).toBe("The code is not indexed");
    expect(error.suggestions.join(" ")).toContain("codebase_index with wait: 30");
  }, 120_000);
});

describe("holdStaleFiles", () => {
  it("changes nothing when no file is stale, and does not change its input", () => {
    const report = analyzerReport();
    const before = JSON.stringify(report);
    expect(holdStaleFiles(report, new Set()).report).toBe(report);
    holdStaleFiles(report, new Set([ROUTE_A, TEST_B]));
    expect(JSON.stringify(report)).toBe(before);
  });

  it("holds a tests link whose test case is held, and drops the note for a list it empties", () => {
    const report = analyzerReport();
    const testing = report.layers![1];
    testing.relationships = {
      matched: [{ source: "testing.testcasesketch.held", predicate: "tests", target: "application.applicationfunction.f", edge: "TEST_CALL" }],
      in_graph_only: [],
      tests_to_check: [{ source: "testing.testcasesketch.held", predicate: "tests", target: "application.applicationfunction.g", reason: "no call" }],
    };
    testing.tests_to_check_note = "check them";
    testing.summary.relationships = { matched_count: 1, gap_count: 0, drift_count: 0, tests_to_check_count: 1 };
    const { report: held, held: rows } = holdStaleFiles(report, new Set([TEST_B]));
    const out = held.layers![1];
    expect(out.relationships).toMatchObject({ matched: [], in_graph_only: [], tests_to_check: [] });
    expect(out.tests_to_check_note).toBeUndefined();
    expect(out.summary.relationships).toMatchObject({ matched_count: 0, tests_to_check_count: 0 });
    expect(rows.find((r) => r.layer === "testing")).toMatchObject({ elements: 1, relationships: 2 });
  });

  // A rule or a rejection decided these already: they stay, so the counts `rules` and `rejections` give still match the list.
  it("keeps a link a rule left out when its test case is held", () => {
    const report = analyzerReport();
    const testing = report.layers![1];
    const ignored = [{ source: "testing.testcasesketch.held", predicate: "tests", target: "application.applicationfunction.f", reason: "a rule" }];
    testing.relationships = { matched: [], in_graph_only: [], tests_to_check: [], ignored } as any;
    testing.summary.relationships = { matched_count: 0, gap_count: 0, drift_count: 0, tests_to_check_count: 0, ignored_count: 1 };
    const out = holdStaleFiles(report, new Set([TEST_B])).report.layers![1];
    expect(out.relationships!.ignored).toEqual(ignored);
    expect(out.summary.relationships!.ignored_count).toBe(1);
  });

  it("zeroes the inferred-to-check count when every inferred link is held", () => {
    const report = analyzerReport();
    const testing = report.layers![1];
    testing.relationships = {
      matched: [],
      in_graph_only: [],
      tests_to_check: [],
      inferred_to_check: [{ source: "testing.testcasesketch.held", predicate: "tests", target: "application.applicationfunction.f", reason: "name only" }],
    } as any;
    testing.inferred_to_check_note = "check them";
    testing.summary.relationships = { matched_count: 0, gap_count: 0, drift_count: 0, tests_to_check_count: 0, inferred_to_check_count: 1 };
    const out = holdStaleFiles(report, new Set([TEST_B])).report.layers![1];
    expect(out.relationships.inferred_to_check).toEqual([]);
    expect(out.inferred_to_check_note).toBeUndefined();
    expect(out.summary.relationships.inferred_to_check_count).toBe(0);
  });

  // Every model element compared, and the one stale entry in the code only: the held entry alone keeps the layer from in_step.
  it.each(["api", "testing"])("reads partial for the %s layer when only a code entry is held out", (name) => {
    const report = analyzerReport();
    report.buckets = { matched: [op("a", ROUTE_A)], in_graph_only: [route("new-b", ROUTE_B)], in_model_only: [], ignored: [] };
    report.summary = { matched_count: 1, gap_count: 1, drift_count: 0, ignored_count: 0, total_graph_entries: 2, total_model_entries: 1, elements_without_source_ref: 0 };
    const testing = report.layers![1];
    testing.buckets = { matched: [sketch("kept", TEST_A)], in_graph_only: [sketch("new", TEST_B)], in_model_only: [], not_indexed: [] };
    testing.summary = { matched_count: 1, gap_count: 1, drift_count: 0, not_indexed_count: 0, elements_without_source_ref: 0, elements_not_checked: 0 };
    testing.coverage = { ...testing.coverage, checked: 1, not_checked: 0 };
    report.layers = [apiLayerReport(report), testing];
    const out = holdStaleFiles(report, new Set([ROUTE_B, TEST_B])).report.layers!.find((l) => l.layer === name)!;
    expect(out.status).toBe("partial");
    expect(out.coverage.not_checked).toBe(0);
  });
});
