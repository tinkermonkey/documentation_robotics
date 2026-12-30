/**
 * A codebase_verify answer spends its size budget on the entries (#2673, #2739, #2811): what every
 * answer carries besides them stays small, a follow-up call does not repeat the explanation, and on a
 * large model the lists nobody has to read give up their page to the differences.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache, compactJson } from "../../../src/mcp/tools/shared.js";
import { createCodebaseVerifyHandler, followUpAnswer, limitReduced, USEFUL_PAGE, VERIFY_SIZE_TARGET } from "../../../src/mcp/tools/codebase-verify.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import { VerifyEngine } from "../../../src/analyzers/verify-engine.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import type { LayerVerifyEntry, LayerVerifyReport } from "../../../src/analyzers/types.js";
import { codebaseVerifyInterpret } from "../../../src/core/verify-interpret.js";
import { DEFAULT_ANSWER_BYTES } from "../../../src/core/paging.js";

const HEAD = "1111111111111111111111111111111111111111";
const META = { git_head: HEAD, timestamp: "2026-11-09T12:00:00.000Z", node_count: 120, edge_count: 340 };

const text = (result: any): string => result.content[0].text;
const bytes = (result: any) => Buffer.byteLength(text(result), "utf-8");
function ok(result: any): any {
  if (result.isError) throw new Error(text(result));
  return JSON.parse(text(result));
}

const long = "a-long-test-title-".repeat(5);
const entry = (i: number): LayerVerifyEntry => ({
  id: `testing.testcasesketch.${long}${i}`,
  type: "testing.testcasesketch",
  name: `case ${i} ${"words ".repeat(12)}`,
  files: ["tests/some/long/folder/for/the/file/a.test.ts"],
});
const many = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const link = (i: number) => ({ source: `testing.testcasesketch.${long}${i}`, predicate: "tests", target: `application.applicationfunction.${long}${i}`, edge: "CALLS" });
const notChecked = (n: number) =>
  many(n, (g) => ({
    reason: `group ${g} could not be checked: ${"why the analyzer can't see these elements. ".repeat(3)}`,
    to_check: "how to read them yourself: ".repeat(6),
    count: 40,
    ids: many(40, (i) => `testing.testcasesketch.${long}${g}-${i}`),
  }));

/** A testing layer on which every list is far longer than a page, as on a large model. */
function largeLayer(): LayerVerifyReport {
  return {
    layer: "testing",
    status: "drifted",
    status_text: "Checked 3,000 of the model's 3,160 test case sketches: drifted, 300 relationship difference(s).",
    coverage: { model_elements: 3160, checked: 3000, not_checked: 160, code_entries: 8000 },
    checks: "test cases against test case sketches",
    buckets: {
      matched: many(3000, (i) => entry(20_000 + i)),
      in_graph_only: [],
      in_model_only: [],
      not_indexed: [],
      ignored: many(400, (i) => entry(10_000 + i)),
      suggested_to_check: many(5000, (i) => ({ ...entry(30_000 + i), suggested_by: "js_test_case_call", suggestion: { type: "testing.testcasesketch", confidence: "high" } }) as LayerVerifyEntry),
    },
    not_checked: notChecked(4),
    relationships: { matched: many(2000, link), in_graph_only: many(300, link), tests_to_check: many(5000, link), inferred_to_check: many(20, link) },
    tests_to_check_note: "How to check the tests links the code graph can't confirm. ".repeat(6),
    inferred_to_check_note: "How to check the tests links shown only by inference. ".repeat(7),
    summary: { matched_count: 3000, gap_count: 0, drift_count: 0, not_indexed_count: 0, elements_without_source_ref: 0, elements_not_checked: 160, suggested_to_check_count: 5000, relationships: { matched_count: 2000, gap_count: 300, drift_count: 0, tests_to_check_count: 5000, inferred_to_check_count: 20 } },
  } as LayerVerifyReport;
}

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  const dir = join(tmpdir(), `dr-verify-fixed-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Verify fixed parts test", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  await writeIndexMeta(META, rootPath, "cbm");
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

function deps(layer: LayerVerifyReport = largeLayer()): CodebaseToolDeps {
  const backend = {
    name: "cbm",
    displayName: "codebase-memory-mcp",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    verify: async (projectRoot: string, options: any) => {
      const report = await new VerifyEngine().computeReport(projectRoot, [], { ...options, layers: ["api"] }, "cbm", META);
      return { ...report, layers: [layer] };
    },
  } as unknown as AnalyzerBackend;
  return {
    getAnalyzer: async () => backend,
    discover: async () => ({ found: [], selected: "cbm" }),
    spawn: (() => {
      throw new Error("no spawn");
    }) as any,
    drCommand: { command: "/usr/bin/node", args: [] },
    isAlive: () => false,
    kill: () => {},
    gitHead: () => HEAD,
    codebaseFiles: () => ({ files: [], read: () => "" }),
  };
}

const verify = (args: Record<string, unknown> = {}) => createCodebaseVerifyHandler(deps())({ rootPath, ...args });

/** The bytes of an answer with every entry taken out: what it costs before the first one. */
function fixedBytes(answer: any): number {
  const emptied = (lists: any) => lists && Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, Array.isArray(v) && k !== "not_checked" ? [] : v]));
  const groups = (list: any) => list?.map((g: any) => ({ ...g, ids: [] }));
  const layer = (l: any) => ({
    ...l,
    ...(l.buckets ? { buckets: emptied(l.buckets) } : {}),
    ...(l.relationships ? { relationships: emptied(l.relationships) } : {}),
    ...(l.not_checked ? { not_checked: groups(l.not_checked) } : {}),
    ...(l.test_files ? { test_files: { ...l.test_files, groups: [] } } : {}),
  });
  const { reject_call: _reject, ...rest } = answer;
  return Buffer.byteLength(compactJson({ ...rest, buckets: emptied(rest.buckets), layers: rest.layers.map(layer) }, 1_000), "utf-8");
}

describe("a codebase_verify answer spends its size budget on the entries", () => {
  it("a compact codebase_verify answer's fixed parts stay within their budget", async () => {
    const result = await verify();
    const answer = ok(result);
    // Raise a number here only for something every reader needs: it comes out of the entries.
    expect(fixedBytes(answer)).toBeLessThan(7_500);
    expect(bytes(result)).toBeLessThanOrEqual(VERIFY_SIZE_TARGET);
    expect(answer.page.limit).toBeGreaterThanOrEqual(USEFUL_PAGE);
  });

  it("counts the lists nobody has to read, and gives the page to the differences (#2811)", async () => {
    const answer = ok(await verify());
    const testing = answer.layers.find((l: any) => l.layer === "testing");
    expect(testing.relationships.in_graph_only).toHaveLength(answer.page.limit);
    // Enough of a page without these, so the tests links to check keep theirs.
    expect(testing.relationships.tests_to_check).toHaveLength(answer.page.limit);
    for (const empty of [testing.buckets.matched, testing.buckets.ignored, testing.relationships.matched]) expect(empty).toEqual([]);
    expect(testing.not_checked.map((g: any) => [g.count, g.ids.length])).toEqual([[40, 0], [40, 0], [40, 0], [40, 0]]);
    expect(answer.page.totals).toMatchObject({ "testing.ignored": 400, "testing.matched": 3000, "testing.relationships.tests_to_check": 5000 });
    expect(answer.more).toContain('call with sections: ["matched","ignored","not_checked","relationships.matched"]');
    // Each is one call away, with its reason and how to check it.
    const asked = ok(await verify({ sections: ["ignored", "not_checked"], limit: 3 }));
    const read = asked.layers.find((l: any) => l.layer === "testing");
    expect(read.buckets.ignored).toHaveLength(3);
    expect(read.not_checked[0].ids).toHaveLength(3);
    expect(read.not_checked[0].to_check).toContain("how to read them yourself");
  });

  it("counts the suggestion groups rather than show fewer differences than a useful page", async () => {
    // Many rules over much code: the groups, each with its sample, would take the page from the differences.
    const layer = largeLayer();
    layer.buckets.suggested_to_check = many(800, (i) => ({ ...entry(30_000 + i), suggested_by: `a_project_rule_with_a_long_name_${i % 80}`, suggestion: { type: "testing.testcasesketch", confidence: "high" } }) as LayerVerifyEntry);
    layer.buckets.in_graph_only = many(100, (i) => entry(40_000 + i));
    layer.buckets.in_model_only = many(100, (i) => entry(50_000 + i));
    const answer = ok(await createCodebaseVerifyHandler(deps(layer))({ rootPath }));
    const testing = answer.layers.find((l: any) => l.layer === "testing");
    expect(answer.page.limit).toBeGreaterThanOrEqual(USEFUL_PAGE);
    expect(testing.relationships.in_graph_only).toHaveLength(answer.page.limit);
    expect(testing.buckets.suggested_to_check_groups).toEqual([]);
    expect(testing.buckets.suggested_to_check_total).toBe(800);
    expect(answer.page.totals["testing.suggested_to_check_groups"]).toBe(80);
    expect(answer.more).toContain('"suggested_to_check_groups"');
  });

  it("does not repeat the explanation on a call for some lists", async () => {
    const answer = ok(await verify({ sections: ["relationships.in_graph_only"], limit: 40 }));
    const testing = answer.layers.find((l: any) => l.layer === "testing");
    expect(testing.relationships.in_graph_only).toHaveLength(40);
    expect(testing.not_checked).toBeUndefined();
    expect(testing.tests_to_check_note).toBeUndefined();
    expect(answer.scope).toBeUndefined();
    expect(answer.status.every((s: any) => s.text === undefined)).toBe(true);
    expect(fixedBytes(answer)).toBeLessThan(3_500);
    expect(testing.buckets.suggested_to_check_note).toBeUndefined();
    // The answer still says how to read what it holds.
    expect(answer.interpret.rule).toMatch(/^You judge/);
  });

  it("keeps every not_checked group a sections call asks for, when files left none of its ids (#2673)", async () => {
    const answer = ok(await verify({ files: ["nowhere/x.ts"], sections: ["not_checked"] }));
    const testing = answer.layers.find((l: any) => l.layer === "testing");
    expect(testing.not_checked).toHaveLength(4);
    expect(testing.not_checked[0].ids).toEqual([]);
    expect(testing.not_checked[0].to_check).toContain("how to read them yourself");
  });

  it("measures a caller's limit in bytes, so names outside ASCII stay within one tool result", async () => {
    const layer = largeLayer();
    layer.relationships!.in_graph_only = many(400, (i) => ({ ...link(i), source: `testing.testcasesketch.${"テスト".repeat(30)}${i}` }));
    const result = await createCodebaseVerifyHandler(deps(layer))({ rootPath, sections: ["relationships.in_graph_only"], limit: 400 });
    expect(bytes(result)).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    expect(ok(result).limitAsked).toBe(400);
  });

  it("names one layer in the call that reads a cut list, never the caller's own call", () => {
    const own = { layers: ["api", "testing"], limit: 200 };
    const said = limitReduced(200, 10, { totals: { "api.in_graph_only": 300, "testing.in_graph_only": 30 } }, own.layers, undefined, own);
    expect(said.limitReduced).toContain('{"layers":["api"],"sections":["in_graph_only"],"limit":200}');
  });

  it("describes the links a follow-up asks for, not the elements of the same list name", () => {
    const layer = largeLayer();
    const { evidence } = codebaseVerifyInterpret({ layers: [layer], followUp: { sections: ["relationships.in_graph_only"] } });
    expect(evidence).toEqual([expect.objectContaining({ what: "relationships.in_graph_only", count: 300 })]);
    const mixed = codebaseVerifyInterpret({ layers: [layer], followUp: { sections: ["relationships.in_graph_only", "test_files"] } });
    expect(mixed.evidence.map((e) => e.what)).toEqual(["relationships.in_graph_only"]);
  });

  it("keeps the API caveat when what was not checked, or a later page, is asked for", () => {
    const whole = { status: [{ layer: "api", text: "caveat" }], buckets: {}, note: "no routes read" };
    for (const sections of [["not_checked"], undefined]) expect(followUpAnswer(whole, sections)).toMatchObject({ note: "no routes read", status: [{ text: "caveat" }] });
    expect(followUpAnswer(whole, ["relationships.tests_to_check"]).note).toBeUndefined();
  });

  it("says a reason is a headline on a later page exactly when the page shows one", async () => {
    for (const offset of [0, 10, 40, 200]) {
      const answer = ok(await verify({ offset }));
      const shown = answer.layers.some((l: any) => l.not_checked?.length);
      if (offset > 0) expect((answer.more ?? "").includes("No not_checked entry is drift")).toBe(shown);
    }
  });

  it("calls no reason a headline when the only group shown is the stale index's, which is whole", async () => {
    const layer = largeLayer();
    layer.not_checked = [{ reason: "held out: the index is stale", to_check: "see staleIndex.files", count: 1, ids: ["testing.testcasesketch.stale"] }];
    const answer = ok(await createCodebaseVerifyHandler(deps(layer))({ rootPath }));
    expect(answer.layers.find((l: any) => l.layer === "testing").not_checked[0].to_check).toBe("see staleIndex.files");
    expect(answer.more ?? "").not.toContain("No not_checked entry is drift");
  });
});
