/**
 * codebase_verify's summary adds up to the layers' counts (#2262), the testing layer's findings come
 * counted per test file (#2449), and the reject hint for a route in the code only is a call that works (#2189).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { cardsToReject, recordedSpelling } from "../../../src/mcp/tools/codebase-extract-reject.js";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import {
  codebaseVerifyTool,
  createCodebaseVerifyHandler,
  layerTotals,
  rejectRoutesCallFor,
  testFileSummary,
  testFileTable
} from "../../../src/mcp/tools/codebase-verify.js";
import { codebaseExtractTool } from "../../../src/mcp/tools/codebase-extract.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import {
  writeIndexMeta,
  writeSession
} from "../../../src/analyzers/session-state.js";
import {
  VerifyEngine,
  apiLayerReport,
  type DiscoveredRoute
} from "../../../src/analyzers/verify-engine.js";
import {
  decisionKey,
  parseRouteReference,
  routeReference
} from "../../../src/analyzers/extraction-plan.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import type {
  LayerVerifyEntry,
  LayerVerifyReport
} from "../../../src/analyzers/types.js";

const HEAD = "1111111111111111111111111111111111111111";
const META = {
  git_head: HEAD,
  timestamp: "2026-11-09T12:00:00.000Z",
  node_count: 120,
  edge_count: 340
};

const ok = (result: any): any => {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
};

const sketch = (name: string, file: string): LayerVerifyEntry => ({
  id: `testing.testcasesketch.${name}`,
  type: "testing.testcasesketch",
  name,
  files: [file]
});
const suggested = (name: string, file: string): LayerVerifyEntry => ({
  id: `testing.testcasesketch.${name}`,
  type: "testing.testcasesketch",
  name,
  files: [file],
  suggested_by: "js_test_case_call"
});
const link = (source: string) => ({
  source: `testing.testcasesketch.${source}`,
  predicate: "tests",
  target: "application.applicationfunction.f"
});

/** Two test files: a.test.ts has two sketches tied, one more test the model lacks, a link to check; b.test.ts has none tied. */
function testingLayer(): LayerVerifyReport {
  return {
    layer: "testing",
    status: "drifted",
    status_text: "Checked: drifted.",
    coverage: {
      model_elements: 3,
      checked: 3,
      not_checked: 0,
      code_entries: 6
    },
    checks: "test cases against test case sketches",
    buckets: {
      matched: [
        sketch("one", "tests/a.test.ts"),
        sketch("two", "tests/a.test.ts")
      ],
      in_graph_only: [sketch("new", "tests/a.test.ts")],
      in_model_only: [sketch("gone", "tests/c.test.ts")],
      not_indexed: [],
      suggested_to_check: [
        suggested("s1", "tests/a.test.ts"),
        suggested("s2", "tests/b.test.ts"),
        suggested("s3", "tests/b.test.ts")
      ]
    },
    relationships: {
      matched: [],
      in_graph_only: [link("one")],
      tests_to_check: [link("one"), link("two")],
      inferred_to_check: [link("two")]
    },
    summary: {
      matched_count: 2,
      gap_count: 1,
      drift_count: 1,
      not_indexed_count: 0,
      elements_without_source_ref: 4,
      elements_not_checked: 5,
      suggested_to_check_count: 3,
      relationships: {
        matched_count: 0,
        gap_count: 1,
        drift_count: 0,
        tests_to_check_count: 2,
        inferred_to_check_count: 1
      }
    }
  };
}

let rootPath: string;
let routes: DiscoveredRoute[];

beforeEach(async () => {
  clearModelCache();
  routes = [];
  rootPath = await realpath(
    await (async () => {
      const dir = join(
        tmpdir(),
        `dr-verify-totals-${Date.now()}-${Math.random().toString(36).slice(2)}`
      );
      await mkdir(dir, { recursive: true });
      return dir;
    })()
  );
  await Model.init(rootPath, { name: "Verify totals test", version: "0.1.0" });
  await writeSession(
    { active_analyzer: "cbm", selected_at: new Date().toISOString() },
    rootPath
  );
  await writeIndexMeta(META, rootPath, "cbm");
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

/** The real engine over the faked routes, with the testing layer beside the API layer when `testing` is given. */
function deps(testing?: LayerVerifyReport): CodebaseToolDeps {
  const backend = {
    name: "cbm",
    displayName: "codebase-memory-mcp",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    verify: async (projectRoot: string, options: any) => {
      const report = await new VerifyEngine().computeReport(
        projectRoot,
        routes,
        { ...options, layers: ["api"] },
        "cbm",
        META
      );
      return {
        ...report,
        layers: [apiLayerReport(report), ...(testing ? [testing] : [])]
      };
    }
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
    codebaseFiles: () => ({ files: [], read: () => "" })
  };
}

describe("summary totals add up to the layers' counts (#2262)", () => {
  it("is the testing layer's own counts on a call for the testing layer, not the API layer's zeros", async () => {
    const answer = ok(
      await createCodebaseVerifyHandler(deps(testingLayer()))({
        layers: ["testing"],
        rootPath
      })
    );
    const testing = answer.layers.find((l: any) => l.layer === "testing");
    expect(answer.summary.matched_count).toBe(2);
    expect(answer.summary.gap_count).toBe(1);
    expect(answer.summary.drift_count).toBe(1);
    expect(answer.summary.suggested_to_check_count).toBe(3);
    expect(answer.summary.relationships).toEqual({
      matched_count: 0,
      gap_count: 1,
      drift_count: 0,
      tests_to_check_count: 2,
      inferred_to_check_count: 1
    });
    expect(answer.summary.matched_count).toBe(testing.summary.matched_count);
  });

  it("sums the layers when several are verified, and keeps the API layer's own totals", async () => {
    routes = [
      {
        id: "r1",
        http_method: "GET",
        http_path: "/a",
        source_file: "src/a.ts",
        source_symbol: "a"
      },
      {
        id: "r2",
        http_method: "GET",
        http_path: "/b",
        source_file: "src/b.ts",
        source_symbol: "b"
      }
    ];
    const answer = ok(
      await createCodebaseVerifyHandler(deps(testingLayer()))({
        layers: ["api", "testing"],
        rootPath
      })
    );
    const layers = answer.layers as Array<{
      layer: string;
      summary: Record<string, number>;
    }>;
    for (const key of [
      "matched_count",
      "gap_count",
      "drift_count",
      "not_indexed_count",
      "elements_without_source_ref",
      "elements_not_checked"
    ]) {
      expect(answer.summary[key]).toBe(
        layers.reduce((n, l) => n + (l.summary[key] ?? 0), 0)
      );
    }
    expect(answer.summary.gap_count).toBe(3);
    expect(answer.summary.total_graph_entries).toBe(2);
    // The summary answer keeps the totals.
    const summary = ok(
      await createCodebaseVerifyHandler(deps(testingLayer()))({
        layers: ["api", "testing"],
        summary: true,
        rootPath
      })
    );
    expect(summary.summary).toEqual(answer.summary);
  });

  it("layerTotals leaves out the optional counts no layer has", () => {
    const layer = {
      ...testingLayer(),
      summary: {
        matched_count: 1,
        gap_count: 0,
        drift_count: 0,
        not_indexed_count: 0,
        elements_without_source_ref: 0,
        elements_not_checked: 0
      }
    } as LayerVerifyReport;
    const totals = layerTotals([layer]);
    expect(totals).not.toHaveProperty("ignored_count");
    expect(totals).not.toHaveProperty("relationships");
    expect(totals).not.toHaveProperty("total_graph_entries");
  });
});

describe("the testing layer's findings per test file (#2449)", () => {
  it("counts each file's tied sketches and what is left to read there, most to read first", () => {
    const rows = testFileTable(testingLayer())!;
    expect(rows.map((r) => r.file)).toEqual([
      "tests/a.test.ts",
      "tests/b.test.ts",
      "tests/c.test.ts"
    ]);
    expect(rows[0]).toMatchObject({
      file: "tests/a.test.ts",
      matched: 2,
      in_graph_only: 1,
      suggested_to_check: 1,
      tests_to_check: 2,
      inferred_to_check: 1,
      links_in_graph_only: 1
    });
    expect(rows[1]).toMatchObject({
      file: "tests/b.test.ts",
      matched: 0,
      suggested_to_check: 2
    });
    expect(rows[2]).toMatchObject({
      file: "tests/c.test.ts",
      in_model_only: 1
    });
    expect(testFileSummary(rows)).toEqual({
      files: 3,
      with_sketches: 1,
      with_open_items: 3,
      sketches_tied: 2,
      suggested_to_check: 3,
      tests_to_check: 2,
      suggested_in_files_with_sketches: 1
    });
  });

  it("is only for the testing layer, and groups what no file says under one row", () => {
    expect(
      testFileTable({ ...testingLayer(), layer: "data-store" })
    ).toBeUndefined();
    const layer = testingLayer();
    layer.relationships!.tests_to_check.push(link("unknown-sketch"));
    expect(
      testFileTable(layer)!.find((r) => r.file === "(no file)")
    ).toMatchObject({ tests_to_check: 1 });
  });

  it("lists the rows with sections: [test_files], paged, with zero counts left out; the lists stay whole", async () => {
    const answer = ok(
      await createCodebaseVerifyHandler(deps(testingLayer()))({
        layers: ["testing"],
        sections: ["test_files"],
        limit: 2,
        rootPath
      })
    );
    const testing = answer.layers.find((l: any) => l.layer === "testing");
    expect(testing.test_files.files).toBe(3);
    expect(testing.test_files.groups).toHaveLength(2);
    expect(testing.test_files.groups[1]).toEqual({
      file: "tests/b.test.ts",
      suggested_to_check: 2,
      call: {
        tool: "codebase_extract",
        arguments: {
          layers: ["testing"],
          decide: [
            {
              where: {
                file: "tests/b.test.ts",
                suggestedAs: "testing.testcasesketch"
              },
              as: "suggestion",
              reason: expect.stringContaining("<")
            }
          ],
          rootPath
        }
      }
    });
    expect(testing.test_files.note).toContain("confirm: true");
    expect(answer.page.totals["testing.test_files"]).toBe(3);
    expect(answer.page.nextOffset).toBe(2);
    // The other lists are counted, not listed.
    expect(testing.buckets.matched).toEqual([]);
    expect(testing.relationships.tests_to_check).toEqual([]);
    expect(answer.page.totals["testing.relationships.tests_to_check"]).toBe(2);
  });

  it("leaves the calls out of an answer that does not ask for test_files, and says how to get them (#2471)", async () => {
    const answer = ok(
      await createCodebaseVerifyHandler(deps(testingLayer()))({
        layers: ["testing"],
        rootPath
      })
    );
    const testing = answer.layers.find((l: any) => l.layer === "testing");
    expect(testing.test_files.groups.filter((g: any) => g.call)).toEqual([]);
    expect(testing.test_files.note).toContain('sections: ["test_files"]');
  });

  it("keeps the counts, not the rows, in the summary answer", async () => {
    const answer = ok(
      await createCodebaseVerifyHandler(deps(testingLayer()))({
        layers: ["testing"],
        summary: true,
        rootPath
      })
    );
    const testing = answer.layers.find((l: any) => l.layer === "testing");
    expect(testing.test_files).toMatchObject({
      files: 3,
      with_sketches: 1,
      sketches_tied: 2
    });
    expect(testing.test_files.groups).toBeUndefined();
    expect(answer.page.totals["testing.test_files"]).toBe(3);
  });

  it("names test_files as a section", () => {
    expect(
      codebaseVerifyTool.inputSchema.sections.safeParse(["test_files"]).success
    ).toBe(true);
  });
});

describe("the spelling a landed record gives a symbol (#2930)", () => {
  it("is the same text, else the same route, never another route of one decision key", () => {
    const spellings = ["POST /v1/files:batch", "GET /users/{id}"];
    expect(recordedSpelling(spellings, "POST /v1/files:batch")).toBe("POST /v1/files:batch");
    expect(recordedSpelling(spellings, "GET /users/:id")).toBe("GET /users/{id}");
    expect(recordedSpelling(spellings, "POST /v1/files:copy")).toBeUndefined();
    expect(recordedSpelling(undefined, "helper")).toBeUndefined();
  });
});

describe("a route named with its router's prefix, as a landed record spells it (#2930)", () => {
  const app = "src/api/app.py";
  const evidence = {
    owners: () => [],
    read: () => "in-file" as const,
    recorded: (_file: string, symbol: string) => (symbol === "GET /api/items/{id}" ? symbol : undefined),
    spelled: () => "GET /items/{id}",
  };
  const ref = [{ card: `${app}#GET /api/items/{id}`, reason: "internal", index: 0 }];

  it("is one entry under the code's spelling, which stops its cards, carrying the record's, which settles drift", () => {
    const { found } = cardsToReject(null, [], "extract", ref, evidence);
    expect(found.map((f) => [f.symbol, f.alsoAs])).toEqual([["GET /items/{id}", "GET /api/items/{id}"]]);
  });

  it("carries the record's other path when a record also has the code's spelling", () => {
    const { found } = cardsToReject(null, [], "extract", ref, { ...evidence, recorded: (_file: string, symbol: string) => symbol });
    expect(found.map((f) => [f.symbol, f.alsoAs])).toEqual([["GET /items/{id}", "GET /api/items/{id}"]]);
  });

  it("is the card a run showed under the code's spelling, with what its code hashed to", () => {
    const card = { cardId: "c1", file: app, symbol: "GET /items/{id}", label: "Route", code: { hash: "h" } };
    const { found } = cardsToReject({ cards: [card] } as never, [], "extract", ref, evidence);
    expect(found.map((f) => [f.symbol, f.alsoAs, f.outsideCards ?? null, f.code])).toEqual([["GET /items/{id}", "GET /api/items/{id}", null, { hash: "h" }]]);
  });
});

describe("the reject hint for a route in the code only is a call that works (#2189)", () => {
  const stub: DiscoveredRoute = {
    id: "__route__POST__/api/client-errors",
    http_method: "POST",
    http_path: "/api/client-errors",
    source_file: "apps/web/dev/stub-api.mjs",
    source_symbol: "stub"
  };
  const fixture: DiscoveredRoute = {
    id: "__route__GET__/todos/{todo_id}",
    http_method: "GET",
    http_path: "/todos/{todo_id}",
    source_file: "tests/fixtures/app.py",
    source_symbol: "list_todos"
  };

  it("offers one reject item per route on the page, keyed file#METHOD /path, with the reason left to write", async () => {
    routes = [stub, fixture];
    const answer = ok(
      await createCodebaseVerifyHandler(deps())({ layers: ["api"], rootPath })
    );
    expect(answer.reject_call.tool).toBe("codebase_extract");
    expect(answer.reject_call.arguments.reject.map((r: any) => r.card)).toEqual(
      [
        "apps/web/dev/stub-api.mjs#POST /api/client-errors",
        "tests/fixtures/app.py#GET /todos/{todo_id}"
      ]
    );
    expect(answer.reject_call.arguments.reject[0].reason).toContain("<why");
    // The hint says what the call is, and that a route in a test file is still listed.
    expect(answer.hints.join(" ")).toContain("reject_call");
    expect(answer.hints.join(" ")).toContain("<source_file>#<METHOD> <path>");
    // Both routes are listed: none is left out for its path.
    expect(answer.buckets.in_graph_only.map((g: any) => g.http_path)).toEqual([
      "/api/client-errors",
      "/todos/{todo_id}"
    ]);
  });

  it("is a call codebase_extract's own schema accepts", async () => {
    routes = [stub];
    const answer = ok(
      await createCodebaseVerifyHandler(deps())({ layers: ["api"], rootPath })
    );
    const schema = z.object(codebaseExtractTool.inputSchema as z.ZodRawShape);
    const parsed = schema.safeParse({
      ...answer.reject_call.arguments,
      rootPath
    });
    expect(parsed.success).toBe(true);
  });

  it("names a route that the verify check then leaves out of the code-only list", async () => {
    routes = [stub, fixture];
    const call = rejectRoutesCallFor(routes as any)!;
    const keys = new Set(
      call.arguments.reject.map((r) => {
        const parsed = parseRouteReference(r.card)!;
        return decisionKey(parsed.file, parsed.symbol);
      })
    );
    const report = await new VerifyEngine().computeReport(
      rootPath,
      routes,
      { changesetAware: false },
      "cbm",
      META,
      undefined,
      { notElements: keys }
    );
    expect(report.buckets.in_graph_only).toEqual([]);
    expect(report.buckets.ignored.map((e) => e.id).sort()).toEqual(
      routes.map((r) => r.id).sort()
    );
  });

  it("is absent with no route in the code only, in the summary answer, and when sections leaves the routes out", async () => {
    expect(
      ok(
        await createCodebaseVerifyHandler(deps())({ layers: ["api"], rootPath })
      ).reject_call
    ).toBeUndefined();
    routes = [stub];
    expect(
      ok(
        await createCodebaseVerifyHandler(deps())({
          layers: ["api"],
          summary: true,
          rootPath
        })
      ).reject_call
    ).toBeUndefined();
    expect(
      ok(
        await createCodebaseVerifyHandler(deps())({
          layers: ["api"],
          sections: ["matched"],
          rootPath
        })
      ).reject_call
    ).toBeUndefined();
  });

  it("leaves out a route with no file to name", () => {
    expect(
      rejectRoutesCallFor([
        { http_method: "GET", http_path: "/x", source_file: "" }
      ])
    ).toBeUndefined();
  });

  it("offers a route registered for every method, and leaves out one reject could not read back", () => {
    const call = rejectRoutesCallFor([
      { http_method: "ANY", http_path: "/health", source_file: "src/app.ts" },
      { http_method: "GET", http_path: "users", source_file: "src/app.ts" },
      { http_method: "GET", http_path: "/a b", source_file: "src/app.ts" }
    ]);
    expect(call?.arguments.reject.map((r: { card: string }) => r.card)).toEqual(["src/app.ts#ANY /health"]);
    expect(parseRouteReference("src/app.ts#ANY /health")).toEqual({ file: "src/app.ts", symbol: "ANY /health" });
  });
});

describe("a route as reject names it", () => {
  it("is written file#METHOD /path and read back from either spelling", () => {
    expect(routeReference("src/a.ts", "post", "/x/{id}")).toBe(
      "src/a.ts#POST /x/{id}"
    );
    expect(parseRouteReference("src/a.ts#POST /x/{id}")).toEqual({
      file: "src/a.ts",
      symbol: "POST /x/{id}"
    });
    expect(parseRouteReference("src/a.ts:get /x")).toEqual({
      file: "src/a.ts",
      symbol: "GET /x"
    });
    expect(parseRouteReference("src/a.ts#getUsers")).toBeNull();
    expect(parseRouteReference("GET /x")).toBeNull();
  });
});
