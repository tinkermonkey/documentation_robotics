/**
 * codebase_verify says when it caps a list below `limit`, takes `sections` for one list, and keeps its
 * consumed-APIs block to counts and the call that lists them (#2197, #2056, #2422): a byte-size test of the answer.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { codebaseVerifyTool, createCodebaseVerifyHandler, limitReduced, VERIFY_SIZE_TARGET } from "../../../src/mcp/tools/codebase-verify.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { DEFAULT_ANSWER_BYTES } from "../../../src/core/paging.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import { VerifyEngine } from "../../../src/analyzers/verify-engine.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import type { LayerVerifyEntry, LayerVerifyReport } from "../../../src/analyzers/types.js";

const HEAD = "1111111111111111111111111111111111111111";
const META = { git_head: HEAD, timestamp: "2026-11-09T12:00:00.000Z", node_count: 120, edge_count: 340 };

const text = (result: any): string => result.content[0].text;
const bytes = (result: any) => Buffer.byteLength(text(result), "utf-8");
function ok(result: any): any {
  if (result.isError) throw new Error(text(result));
  return JSON.parse(text(result));
}

const entry = (i: number): LayerVerifyEntry => ({
  id: `testing.testcasesketch.${"a-long-test-title-".repeat(6)}${i}`,
  type: "testing.testcasesketch",
  name: `case ${i} ${"words ".repeat(12)}`,
  files: ["tests/some/long/folder/for/the/file/a.test.ts"],
});

/** A testing layer whose lists are far longer than any page: the case that cut a limit of 60 to 9 without a word. */
function testingLayer(): LayerVerifyReport {
  return {
    layer: "testing",
    status: "drifted",
    status_text: "Checked 3 test case sketches: drifted.",
    coverage: { model_elements: 3, checked: 3, not_checked: 0, code_entries: 3003 },
    checks: "test cases against test case sketches",
    buckets: {
      matched: [entry(-1)],
      in_graph_only: Array.from({ length: 3000 }, (_, i) => entry(i)),
      in_model_only: [],
      not_indexed: [],
      ignored: Array.from({ length: 400 }, (_, i) => entry(10_000 + i)),
    },
    relationships: {
      matched: [],
      in_graph_only: Array.from({ length: 300 }, (_, i) => ({ source: `testing.testcasesketch.case-${i}`, predicate: "tests", target: "application.applicationfunction.f" })),
      tests_to_check: [],
    },
    summary: { matched_count: 1, gap_count: 3000, drift_count: 0, not_indexed_count: 0, elements_without_source_ref: 0, elements_not_checked: 0, relationships: { matched_count: 0, gap_count: 300, drift_count: 0 } },
  };
}

let rootPath: string;
let filesRead: number;
/** The client files the consumed-APIs reader sees: one client reading a base URL from five variables. */
let files: Record<string, string>;

beforeEach(async () => {
  clearModelCache();
  filesRead = 0;
  files = {
    "src/client.ts": ["A", "B", "C", "D", "E"].map((n) => `export const u${n} = process.env.SERVICE_${n}_URL;`).join("\n"),
  };
  rootPath = await realpath(await (async () => {
    const dir = join(tmpdir(), `dr-verify-size-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(dir, { recursive: true });
    return dir;
  })());
  await Model.init(rootPath, { name: "Verify size test", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  await writeIndexMeta(META, rootPath, "cbm");
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

function deps(layer: LayerVerifyReport | undefined = testingLayer()): CodebaseToolDeps {
  const backend = {
    name: "cbm",
    displayName: "codebase-memory-mcp",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    verify: async (projectRoot: string, options: any) => {
      const report = await new VerifyEngine().computeReport(projectRoot, [], { ...options, layers: ["api"] }, "cbm", META);
      return { ...report, layers: layer ? [layer] : undefined };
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
    codebaseFiles: () => {
      filesRead++;
      return { files: Object.keys(files), read: (f: string) => files[f] };
    },
  };
}

async function addClient(options: { linkedBy?: "path" | "id" } = {}): Promise<void> {
  ok(
    await modelAddHandler({
      layer: "application",
      type: "applicationcomponent",
      name: "service-client",
      attributes: { type: "internal" },
      sourceFile: "src/client.ts",
      sourceSymbol: "uA",
      sourceProvenance: "extracted",
      rootPath,
    })
  );
  if (options.linkedBy) {
    ok(await modelAddHandler({ layer: "application", type: "applicationcomponent", name: "the-service", attributes: { type: "external" }, rootPath }));
    ok(
      await relationshipAddHandler({
        source: "application.applicationcomponent.service-client",
        predicate: "uses",
        target: "application.applicationcomponent.the-service",
        rootPath,
      })
    );
  }
  clearModelCache();
}

const verify = async (args: Record<string, unknown> = {}, layer?: LayerVerifyReport) => createCodebaseVerifyHandler(deps(layer))({ rootPath, ...args } as any);

describe("codebase_verify says when it caps a list below limit (#2197)", () => {
  it("names the limit asked for, the one used, what bounds it, the longest lists and the call that reads one at the limit asked", async () => {
    const result = await verify({ layers: ["testing"], limit: 100 });
    const answer = ok(result);
    expect(answer.page.limit).toBeLessThan(100);
    expect(answer.limitAsked).toBe(100);
    expect(answer.limitReduced).toContain(`each list holds ${answer.page.limit}, not 100`);
    expect(answer.limitReduced).toContain("testing.in_graph_only (3000)");
    expect(answer.limitReduced).toContain('"sections":["in_graph_only"]');
    expect(answer.limitReduced).toContain("40 KB one tool result holds");
    expect(answer.limitReduced.split("Or call")[0]).toContain('"limit":100');
    expect(answer.limitReduced).toContain(`"offset":${answer.page.nextOffset}`);
    // A limit of the caller's own fills one tool result, not just the compact budget (#2673).
    expect(bytes(result)).toBeGreaterThan(VERIFY_SIZE_TARGET);
    expect(bytes(result)).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    // And the call it names returns more of that list than the reduced page: the whole limit asked.
    const named = ok(await verify({ layers: ["testing"], sections: ["in_graph_only"], limit: 80 }));
    expect(named.limitReduced).toBeUndefined();
    expect(named.layers.find((l: any) => l.layer === "testing").buckets.in_graph_only).toHaveLength(80);
    expect(answer.page.limit).toBeLessThan(80);
  });

  it("limitReduced names no list that is shorter than the limit used", () => {
    const text = limitReduced(60, 9, { totals: { "testing.matched": 3, "testing.in_graph_only": 9739, "testing.ignored": 356 } }, ["testing"]);
    expect(text.limitReduced).toContain("testing.in_graph_only (9739), testing.ignored (356)");
    expect(text.limitReduced).not.toContain("testing.matched");
  });

  it("sections gives one list at the limit asked: the others are counted in page.totals and left empty, and nothing is lowered", async () => {
    // The same limit over every list is lowered; over the one list asked for it fits.
    expect(ok(await verify({ layers: ["testing"], limit: 100 })).limitReduced).toContain("each list holds");
    expect(ok(await verify({ layers: ["testing"], sections: ["in_graph_only"], limit: 80 })).limitReduced).toBeUndefined();
    const answer = ok(await verify({ layers: ["testing"], sections: ["in_graph_only"], limit: 10 }));
    expect(answer.limitReduced).toBeUndefined();
    expect(answer.page.limit).toBe(10);
    expect(answer.page.sections).toEqual(["in_graph_only"]);
    const testing = answer.layers.find((l: any) => l.layer === "testing");
    expect(testing.buckets.in_graph_only).toHaveLength(10);
    expect(testing.buckets.ignored).toEqual([]);
    expect(testing.relationships.in_graph_only).toEqual([]);
    expect(answer.page.totals["testing.ignored"]).toBe(400);
    expect(answer.page.totals["testing.relationships.in_graph_only"]).toBe(300);
    // The next page of the one list is the same call with the offset.
    expect(answer.page.nextOffset).toBe(10);
    expect(answer.more).toContain('"offset":10');
    const next = ok(await verify({ layers: ["testing"], sections: ["in_graph_only"], limit: 10, offset: 10 }));
    expect(next.layers.find((l: any) => l.layer === "testing").buckets.in_graph_only[0].name).toBe(entry(10).name);
  });

  it("a section a list of the api layer has is read for the top-level buckets too", async () => {
    const answer = ok(await verify({ layers: ["testing"], sections: ["matched"] }));
    expect(answer.layers.find((l: any) => l.layer === "testing").buckets.matched).toHaveLength(1);
    expect(answer.layers.find((l: any) => l.layer === "testing").buckets.in_graph_only).toEqual([]);
  });

  it("refuses a section it does not have, naming the ones it has", () => {
    const refused = codebaseVerifyTool.inputSchema.sections.safeParse(["everything"]);
    expect(refused.success).toBe(false);
    expect(JSON.stringify(refused.error!.issues)).toContain("sections takes matched, in_graph_only");
    expect(codebaseVerifyTool.inputSchema.sections.safeParse(["consumedApis", "relationships.in_graph_only"]).success).toBe(true);
  });
});

describe("codebase_verify's consumed-APIs block (#2056, #2422)", () => {
  it("is counts and the call that lists them, within a small byte budget, and does not lower the limit asked for", async () => {
    await addClient();
    const result = await verify({ limit: 5 }, undefined);
    const answer = ok(result);
    const block = answer.consumedApis;
    expect(block.total).toBe(5);
    expect(block.groups).toBe(1);
    expect(block.elements).toBe(1);
    expect(block.byKind).toEqual({ "unlinked-client": 5 });
    expect(block.items).toBeUndefined();
    // The call keeps the caller's own checkout, as the other follow-up calls do.
    expect(block.more).toContain(`codebase_verify {"sections":["consumedApis"],"rootPath":${JSON.stringify(rootPath)}}`);
    expect(Buffer.byteLength(JSON.stringify(block), "utf-8")).toBeLessThan(700);
    expect(answer.limitReduced).toBeUndefined();
    expect(answer.page.limit).toBe(5);
  });

  it("lists the findings grouped per element, named by dotted id, with sections: consumedApis", async () => {
    await addClient();
    const answer = ok(await verify({ sections: ["consumedApis"] }));
    const items = answer.consumedApis.items;
    expect(items).toHaveLength(1);
    expect(items[0].element).toBe("application.applicationcomponent.service-client");
    expect(items[0].name).toBe("service-client");
    expect(items[0].kind).toBe("unlinked-client");
    expect(items[0].findings).toBe(5);
    expect([...items[0].where].sort()).toEqual(["A", "B", "C", "D", "E"].map((n) => `SERVICE_${n}_URL`));
    expect(JSON.stringify(items)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(answer.page.totals["api.consumedApis"]).toBe(1);
  });

  it("pages the grouped findings with limit and offset, and says when the page is not whole", async () => {
    files["src/other.ts"] = "export const x = process.env.OTHER_URL;";
    await addClient();
    ok(await modelAddHandler({ layer: "application", type: "applicationcomponent", name: "other-client", attributes: { type: "internal" }, sourceFile: "src/other.ts", sourceSymbol: "x", sourceProvenance: "extracted", rootPath }));
    clearModelCache();
    const first = ok(await verify({ sections: ["consumedApis"], limit: 1 }));
    expect(first.consumedApis.items).toHaveLength(1);
    expect(first.page.totals["api.consumedApis"]).toBe(2);
    expect(first.page.nextOffset).toBe(1);
    expect(first.more).toContain("consumedApis (1 of 2 groups)");
    const second = ok(await verify({ sections: ["consumedApis"], limit: 1, offset: 1 }));
    expect(second.consumedApis.items[0].element).not.toBe(first.consumedApis.items[0].element);
    expect(second.page.nextOffset).toBeUndefined();
  });

  it("pages sections: [consumedApis] at the default size without a layer to count, and names no empty layers hint", async () => {
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    for (let i = 0; i < 400; i++) files[`src/c${i}.ts`] = `export const u = process.env.SVC_${letters[i % 26]}${letters[Math.floor(i / 26)]}_URL;`;
    const result = await verify({ sections: ["consumedApis"] });
    const answer = ok(result);
    expect(answer.page.nextOffset).toBeDefined();
    expect(answer.more).toContain("consumedApis (");
    expect(answer.more).not.toContain("Infinity");
    expect(answer.more).not.toContain("layers: []");
    expect(bytes(result)).toBeLessThanOrEqual(VERIFY_SIZE_TARGET);
  });

  it("limitReduced leaves out a list that sections excluded", () => {
    const totals = { "testing.matched": 500, "testing.in_graph_only": 3000 };
    const text = limitReduced(100, 20, { totals }, ["testing"], (name) => name === "matched").limitReduced;
    expect(text).toContain("testing.matched (500)");
    expect(text).not.toContain("in_graph_only");
  });

  it("is not read when layers leaves out the api layer, and the answer says so", async () => {
    await addClient();
    const answer = ok(await verify({ layers: ["testing"], limit: 5 }));
    expect(filesRead).toBe(0);
    expect(answer.consumedApis.notChecked).toContain("layers leaves out the api layer");
    expect(answer.consumedApis.notChecked).toContain('"layers":["testing"]');
    // The call it names reads them.
    const asked = ok(await verify({ layers: ["testing"], sections: ["consumedApis"] }));
    expect(asked.consumedApis.items).toHaveLength(1);
  });

  it("does not flag a client the model already links to an external component, whichever id the relationship row uses", async () => {
    await addClient({ linkedBy: "path" });
    const answer = ok(await verify({}));
    // Linked by its dotted id, it leaves nothing to say: no block (it was five findings before the lookup read both ids).
    expect(answer.consumedApis).toBeUndefined();
  });

  it("a layer-scoped answer with a small limit stays within the byte budget, and the summary keeps only counts", async () => {
    await addClient();
    const result = await verify({ layers: ["testing"], limit: 2 });
    expect(bytes(result)).toBeLessThan(12_000);
    const summary = ok(await verify({ summary: true, sections: ["consumedApis"] }));
    expect(summary.consumedApis.items).toBeUndefined();
    expect(summary.consumedApis.total).toBe(5);
  });
});
