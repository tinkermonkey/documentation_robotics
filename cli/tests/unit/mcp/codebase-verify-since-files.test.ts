/**
 * codebase_verify takes `since`, `files` and `detail` (#2508, #2531, #2268): one PR's drift in one call. `since` marks the entries
 * the range's files touch and counts the rest; `files` narrows the lists and counts what it left out; a `since` that names a local
 * branch behind its upstream says so. Nothing is hidden or decided: statuses and summary stay over everything. A byte-size test of
 * the compact answer on a layer of thousands of entries.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { gapAcceptHandler } from "../../../src/mcp/tools/gap-tools.js";
import { recordSnapshot, snapshotOf } from "../../../src/analyzers/suggestion-drift.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { codebaseVerifyTool, createCodebaseVerifyHandler, VERIFY_SIZE_TARGET } from "../../../src/mcp/tools/codebase-verify.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { clearModelCache, loadModel } from "../../../src/mcp/tools/shared.js";
import { trackModelWrite } from "../../../src/core/model-write-tracker.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import { VerifyEngine } from "../../../src/analyzers/verify-engine.js";
import { VerifyScope, verifyScopeBlocks } from "../../../src/analyzers/verify-scope.js";
import { behindUpstreamWarning, sinceWarning, type CodeChangesResult } from "../../../src/analyzers/code-changes.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import type { LayerVerifyEntry, LayerVerifyReport } from "../../../src/analyzers/types.js";
import { findApiClientCandidates } from "../../../src/analyzers/cards/api-client-candidates.js";

const HEAD = "1111111111111111111111111111111111111111";
const META = { git_head: HEAD, timestamp: "2026-11-09T12:00:00.000Z", node_count: 120, edge_count: 340 };

const text = (result: any): string => result.content[0].text;
const bytes = (result: any) => Buffer.byteLength(text(result), "utf-8");
function ok(result: any): any {
  if (result.isError) throw new Error(text(result));
  return JSON.parse(text(result));
}

const entry = (name: string, file: string): LayerVerifyEntry => ({ id: `testing.testcasesketch.${name}`, type: "testing.testcasesketch", name, files: [file] });

/** Three test files: a is changed in the range, b is deleted in it, c is untouched. */
function testingLayer(): LayerVerifyReport {
  return {
    layer: "testing",
    status: "drifted",
    status_text: "Checked 6 test case sketches: drifted.",
    coverage: { model_elements: 6, checked: 6, not_checked: 0, code_entries: 9 },
    checks: "test cases against test case sketches",
    buckets: {
      matched: [entry("a-one", "tests/a.test.ts"), entry("c-one", "tests/c.test.ts")],
      in_graph_only: [entry("c-new", "tests/c.test.ts"), entry("a-new", "tests/a.test.ts"), entry("c-new-2", "tests/c.test.ts")],
      in_model_only: [entry("b-gone", "tests/b.test.ts"), entry("c-gone", "tests/c.test.ts")],
      not_indexed: [],
      ignored: [],
    },
    relationships: {
      matched: [],
      in_graph_only: [
        { source: "application.applicationfunction.fa", predicate: "tests", target: "application.applicationfunction.fc" },
        { source: "application.applicationfunction.fc", predicate: "tests", target: "application.applicationfunction.fc2" },
      ],
      tests_to_check: [],
    },
    summary: { matched_count: 2, gap_count: 3, drift_count: 2, not_indexed_count: 0, elements_without_source_ref: 0, elements_not_checked: 0, relationships: { matched_count: 0, gap_count: 2, drift_count: 0 } },
  };
}

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  rootPath = await realpath(await (async () => {
    const dir = join(tmpdir(), `dr-verify-since-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(dir, { recursive: true });
    return dir;
  })());
  await Model.init(rootPath, { name: "Verify since test", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  await writeIndexMeta(META, rootPath, "cbm");
  for (const [name, file] of [["fa", "src/a.ts"], ["fc", "src/c.ts"], ["fc2", "src/c2.ts"]]) {
    ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name, sourceFile: file, sourceSymbol: name, sourceProvenance: "extracted", rootPath }));
  }
  clearModelCache();
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

/** What `codeChangesSince` reads for the stubbed range: tests/a.test.ts and src/a.ts changed, tests/b.test.ts deleted. */
const range = (extra: Partial<CodeChangesResult> = {}): CodeChangesResult => ({
  base: "abc1234567890abc",
  changed: new Set(["tests/a.test.ts", "src/a.ts"]),
  deleted: new Map([["tests/b.test.ts", null]]),
  ...extra,
});

function deps(layer: LayerVerifyReport = testingLayer(), changes: CodeChangesResult | Error = range(), buckets?: Record<string, unknown>): CodebaseToolDeps & { asked: string[] } {
  const asked: string[] = [];
  const backend = {
    name: "cbm",
    displayName: "codebase-memory-mcp",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    verify: async (projectRoot: string, options: any) => {
      const report = await new VerifyEngine().computeReport(projectRoot, [], { ...options, layers: ["api"] }, "cbm", META);
      return { ...report, ...(buckets ? { buckets: { ...report.buckets, ...buckets } } : {}), layers: [layer] };
    },
  } as unknown as AnalyzerBackend;
  return {
    asked,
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
    codeChanges: async (_root: string, since: string) => {
      asked.push(since);
      if (changes instanceof Error) throw changes;
      return changes;
    },
  };
}

const verify = async (args: Record<string, unknown> = {}, d: CodebaseToolDeps = deps()) =>
  createCodebaseVerifyHandler(d)({ rootPath, layers: ["testing"], ...args } as any);
const testing = (answer: any) => answer.layers.find((l: any) => l.layer === "testing");

describe("codebase_verify hands the check the model it loaded (#2893)", () => {
  it("passes it as read, and none once this server has written through it", async () => {
    const handed: unknown[] = [];
    const d = deps();
    const backend = (await d.getAnalyzer("cbm")) as any;
    const check = backend.verify;
    backend.verify = async (projectRoot: string, options: any) => {
      handed.push(options.model);
      return check(projectRoot, options);
    };
    ok(await verify({}, d));
    const model = await loadModel(rootPath);
    expect(handed).toEqual([model]);

    await trackModelWrite(rootPath, model, async () => {});
    ok(await verify({}, d));
    expect(handed[1]).toBeUndefined();
    clearModelCache();
  });
});

describe("codebase_verify since marks what the range touched (#2531)", () => {
  it("marks the in-range entries and lists them first; compact lists them and counts an old one outside the range", async () => {
    const answer = ok(await verify({ since: "origin/main" }));
    const t = testing(answer);
    // a is changed, b is deleted, c is untouched.
    expect(t.buckets.in_graph_only.map((e: any) => e.name)).toEqual(["a-new"]);
    expect(t.buckets.in_graph_only[0].in_range).toBe(true);
    expect(t.buckets.in_model_only.map((e: any) => e.name)).toEqual(["b-gone"]);
    expect(t.buckets.matched.map((e: any) => e.name)).toEqual(["a-one"]);
    expect(answer.range.since).toBe("origin/main");
    expect(answer.range.base).toBe("abc1234");
    expect(answer.range.changedFiles).toBe(2);
    expect(answer.range.deletedFiles).toBe(1);
    expect(answer.range.detail).toBe("compact");
    expect(answer.range.lists["testing.in_graph_only"]).toMatchObject({ in_range: 1, outside_range: 2 });
    expect(answer.range.lists["testing.in_model_only"]).toMatchObject({ in_range: 1, outside_range: 1 });
    expect(answer.range.note).toContain('detail":"full"');
    expect(answer.range.note).toContain("never a decision");
  });

  it("keeps the statuses, coverage and summary over everything", async () => {
    const plain = ok(await verify());
    const scoped = ok(await verify({ since: "origin/main" }));
    expect(scoped.summary).toEqual(plain.summary);
    expect(scoped.status).toEqual(plain.status);
    expect(testing(scoped).coverage).toEqual(testing(plain).coverage);
    expect(plain.range).toBeUndefined();
    expect(plain.filter).toBeUndefined();
  });

  it("detail: full lists the entries outside the range after the in-range ones, without in_range", async () => {
    const answer = ok(await verify({ since: "origin/main", detail: "full" }));
    const list = testing(answer).buckets.in_graph_only;
    expect(list.map((e: any) => e.name)).toEqual(["a-new", "c-new", "c-new-2"]);
    expect(list.map((e: any) => e.in_range)).toEqual([true, undefined, undefined]);
    expect(answer.range.detail).toBe("full");
    expect(answer.range.note).toContain("Every entry is listed");
  });

  it("marks a link when either end is in a changed file, and a test-file row by its file", async () => {
    const answer = ok(await verify({ since: "origin/main" }));
    // fa (src/a.ts) is in the range; the second link's ends (src/c.ts, src/c2.ts) are not.
    expect(testing(answer).relationships.in_graph_only).toEqual([
      { source: "application.applicationfunction.fa", predicate: "tests", target: "application.applicationfunction.fc", in_range: true, difference_at_base: "unknown" },
    ]);
    expect(answer.range.lists["testing.relationships.in_graph_only"]).toMatchObject({ in_range: 1, outside_range: 1 });
    const rows = testing(answer).test_files.groups.map((r: any) => r.file);
    expect(rows).toContain("tests/a.test.ts");
    expect(rows).not.toContain("tests/c.test.ts");
  });

  it("summary: true keeps the counts per list and no entries", async () => {
    const answer = ok(await verify({ since: "origin/main", summary: true }));
    expect(answer.range.lists["testing.in_graph_only"]).toMatchObject({ in_range: 1, outside_range: 2 });
    expect(testing(answer).buckets).toBeUndefined();
  });

  it("with a range that touches nothing, lists none and counts all", async () => {
    const answer = ok(await verify({ since: "origin/main" }, deps(testingLayer(), range({ changed: new Set(["docs/x.md"]), deleted: new Map() }))));
    expect(testing(answer).buckets.in_graph_only).toEqual([]);
    expect(answer.range.lists["testing.in_graph_only"]).toMatchObject({ in_range: 0, outside_range: 3 });
  });

  it("refuses a since that is not a commit with what the range read said", async () => {
    const { CLIError, ErrorCategory } = await import("../../../src/utils/errors.js");
    const result = await verify({ since: "nope" }, deps(testingLayer(), new CLIError("since is not a commit in this repository: nope", ErrorCategory.USER)));
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("since is not a commit in this repository: nope");
  });
});

describe("codebase_verify files narrows the lists and counts what it left out (#2508)", () => {
  it("keeps the entries in matching files (a path, a folder or a glob) and counts the rest per list", async () => {
    for (const files of ["tests/a.test.ts", "tests/", "tests/a*.ts", ["tests/a.test.ts", "tests/nothing.ts"]]) {
      const answer = ok(await verify({ files }));
      const t = testing(answer);
      if (files === "tests/") expect(t.buckets.in_graph_only).toHaveLength(3);
      else expect(t.buckets.in_graph_only.map((e: any) => e.name)).toEqual(["a-new"]);
    }
    const answer = ok(await verify({ files: "tests/a.test.ts" }));
    expect(answer.filter.files).toEqual(["tests/a.test.ts"]);
    expect(answer.filter.lists["testing.in_graph_only"]).toEqual({ left_out: 2, kept: 1 });
    expect(answer.filter.lists["testing.matched"]).toEqual({ left_out: 1, kept: 1 });
    expect(answer.page.totals["testing.in_graph_only"]).toBe(1);
    expect(answer.range).toBeUndefined();
    // The summary and statuses are the whole layer's.
    expect(answer.summary.gap_count).toBe(3);
  });

  it("keeps a link when an end of it is in a matching file", async () => {
    const answer = ok(await verify({ files: "src/c2.ts" }));
    expect(testing(answer).relationships.in_graph_only.map((l: any) => l.source)).toEqual(["application.applicationfunction.fc"]);
  });

  it("with since too, the entries of those files in the range come first and are marked", async () => {
    const answer = ok(await verify({ files: "tests/", since: "origin/main", detail: "full" }));
    expect(testing(answer).buckets.in_graph_only.map((e: any) => e.name)).toEqual(["a-new", "c-new", "c-new-2"]);
    expect(answer.filter.lists["testing.in_graph_only"]).toBeUndefined();
  });
});

describe("codebase_verify says when since names a base that is behind its upstream (#2268)", () => {
  const behindUpstream = { branch: "main", upstream: "origin/main", upstreamBase: "def4567890abcdef", behind: 4, files: 40, upstreamFiles: 9 };

  it("answers sinceWarning, the one sentence codebase_extract gives, naming the since to pass", async () => {
    const answer = ok(await verify({ since: "main" }, deps(testingLayer(), range({ behindUpstream }))));
    expect(answer.sinceWarning).toBe(behindUpstreamWarning(behindUpstream, { base: "abc1234567890abc" }));
    expect(answer.sinceWarning).toContain("since: main is a local branch 4 commit(s) behind origin/main");
    expect(answer.sinceWarning).toContain('call again with since: "origin/main"');
    // The range asked for is the one read.
    expect(answer.range.since).toBe("main");
  });

  it("says nothing for a base that is level, and the shared helper adds a tool's own next step", () => {
    expect(sinceWarning(range())).toBeUndefined();
    expect(sinceWarning(range({ behindUpstream }), "a new run")).toEndWith('since: "origin/main" (a new run).');
  });
});

describe("codebase_verify reads a real stale local main (#2268)", () => {
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf-8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };

  it("names origin/main when the local main is behind it, and reads the range the since asked for", async () => {
    const origin = `${rootPath}-origin.git`;
    git(rootPath, "init", "-q", "-b", "main");
    await writeFile(join(rootPath, ".gitignore"), ".dr/\n");
    await writeFile(join(rootPath, "base.ts"), "export const base = 1;\n");
    git(rootPath, "add", "-A");
    git(rootPath, "commit", "-q", "-m", "base");
    git(rootPath, "init", "-q", "--bare", origin);
    git(rootPath, "remote", "add", "origin", origin);
    git(rootPath, "push", "-q", "-u", "origin", "main");
    // origin/main moves on (another PR merges); the local main is not pulled; the branch is cut from the new tip.
    await writeFile(join(rootPath, "merged.ts"), "export const merged = 1;\n");
    git(rootPath, "add", "-A");
    git(rootPath, "commit", "-q", "-m", "an earlier PR");
    git(rootPath, "push", "-q", "origin", "main");
    git(rootPath, "checkout", "-q", "-b", "work");
    await writeFile(join(rootPath, "mine.ts"), "export const mine = 1;\n");
    git(rootPath, "add", "-A");
    git(rootPath, "commit", "-q", "-m", "my change");
    git(rootPath, "update-ref", "refs/heads/main", git(rootPath, "rev-parse", "HEAD~2"));
    git(rootPath, "update-ref", "refs/remotes/origin/main", git(rootPath, "rev-parse", "HEAD~1"));
    try {
      const d = deps();
      delete (d as any).codeChanges;
      const stale = ok(await verify({ since: "main" }, d));
      expect(stale.sinceWarning).toContain("since: main is a local branch 1 commit(s) behind origin/main");
      expect(stale.sinceWarning).toContain('since: "origin/main"');
      const right = ok(await verify({ since: "origin/main" }, d));
      expect(right.sinceWarning).toBeUndefined();
      expect(right.range.changedFiles).toBe(1);
    } finally {
      await rm(origin, { recursive: true, force: true });
    }
  });
});

describe("codebase_verify files and since scope every list (#2817)", () => {
  const url = (host: string) => `export const x = () => fetch("https://${host}/v1/things");\n`;
  const sources: Record<string, string> = { "src/a.ts": url("api.alpha.io"), "src/c.ts": url("api.gamma.io") };
  const withClients = (): CodebaseToolDeps => ({ ...deps(), codebaseFiles: () => ({ files: Object.keys(sources), read: (f: string) => sources[f] }) });
  const api = (args: Record<string, unknown>) => verify({ layers: ["api"], ...args }, withClients());
  const listed = async (args: Record<string, unknown>) => ok(await api({ sections: ["consumedApis"], ...args }));

  it("narrows the consumed-API findings and their counts by files", async () => {
    const all = await listed({});
    expect(all.consumedApis.total).toBe(2);
    expect(all.consumedApis.items).toHaveLength(2);

    const one = await listed({ files: "src/a.ts" });
    expect(one.consumedApis.items.map((i: any) => i.element)).toEqual(["application.applicationfunction.fa"]);
    expect(one.consumedApis).toMatchObject({ total: 1, groups: 1, elements: 1, byKind: { "unlinked-client": 1 } });
    expect(one.filter.lists["api.consumedApis"]).toEqual({ left_out: 1, kept: 1 });
    expect(one.page.totals["api.consumedApis"]).toBe(1);

    const none = await listed({ files: "docs/" });
    expect(none.consumedApis.items).toBeUndefined();
    expect(none.consumedApis.total).toBe(0);
    expect(none.consumedApis.note).toContain("No finding is about the files asked for");
  });

  it("counts them the same when only counted, and the call for the list carries files and since", async () => {
    const answer = ok(await api({ files: "src/a.ts", since: "origin/main" }));
    expect(answer.consumedApis.total).toBe(1);
    expect(answer.consumedApis.more).toContain(`"since":"origin/main","files":"src/a.ts","rootPath":${JSON.stringify(rootPath)}`);
  });

  it("orders them by since and counts the rest, as for every list", async () => {
    const answer = await listed({ since: "origin/main" });
    expect(answer.consumedApis.items.map((i: any) => [i.element, i.in_range])).toEqual([["application.applicationfunction.fa", true]]);
    expect(answer.range.lists["api.consumedApis"]).toMatchObject({ in_range: 1, outside_range: 1, not_listed: 1 });
    // The counts are of the findings, not of the page: since only orders.
    expect(answer.consumedApis.total).toBe(2);
  });

  it("scopes a finding by its element's own file when several files call the same host", async () => {
    const shared = { "src/a.ts": url("api.alpha.io"), "src/c.ts": url("api.alpha.io") };
    const run = async (args: Record<string, unknown>) =>
      ok(await verify({ layers: ["api"], sections: ["consumedApis"], ...args }, { ...deps(), codebaseFiles: () => ({ files: Object.keys(shared), read: (f: string) => shared[f as keyof typeof shared] }) }));
    expect((await run({})).consumedApis.items).toHaveLength(2);
    const one = await run({ files: "src/a.ts" });
    expect(one.consumedApis.items.map((i: any) => i.element)).toEqual(["application.applicationfunction.fa"]);
    expect(one.filter.lists["api.consumedApis"]).toEqual({ left_out: 1, kept: 1 });
    const ranged = await run({ since: "origin/main" });
    expect(ranged.consumedApis.items.map((i: any) => i.element)).toEqual(["application.applicationfunction.fa"]);
    expect(ranged.range.lists["api.consumedApis"]).toMatchObject({ in_range: 1, outside_range: 1 });
  });

  it("finds the modelled client in any calling file, not only the sample the card lists", async () => {
    const many = [...Array.from({ length: 6 }, (_, i) => `src/x${i}.ts`), "src/c.ts"];
    const read = () => url("api.alpha.io");
    const answer = ok(await verify({ layers: ["api"], sections: ["consumedApis"] }, { ...deps(), codebaseFiles: () => ({ files: many, read }) }));
    expect(answer.consumedApis.items.map((i: any) => [i.kind, i.element])).toEqual([["unlinked-client", "application.applicationfunction.fc"]]);
    expect(findApiClientCandidates({ files: many, read }, ["src/c.ts"]).candidates).toHaveLength(1);
  });

  it("narrows the accepted-gap contradictions", async () => {
    ok(await modelAddHandler({ layer: "api", type: "operation", name: "get-things", attributes: { operationId: "getThings", summary: "Get things", tags: "things" }, sourceFile: "src/c.ts", sourceSymbol: "getThings", sourceProvenance: "extracted", rootPath }));
    ok(await changesetCreateHandler({ name: "accept-the-gap", rootPath } as any));
    ok(await gapAcceptHandler({ element: "api.operation.get-things", direction: "outgoing", predicate: "realizes", otherType: "application.applicationfunction", reason: "served by a proxy", rootPath } as any));
    clearModelCache();
    const matched = [{ id: "api.operation.get-things", source_file: "src/c.ts", source_symbol: "fc", http_method: "GET", http_path: "/things" }];
    const run = async (args: Record<string, unknown>) => ok(await verify({ layers: ["api"], ...args }, deps(testingLayer(), range(), { matched })));
    expect((await run({})).acceptedGaps.contradicted).toHaveLength(1);
    expect((await run({ files: "src/c.ts" })).acceptedGaps.contradicted).toHaveLength(1);
    // `since` only orders it: the range left src/c.ts alone, and a model change alone can bring a contradiction.
    const ranged = await run({ since: "origin/main" });
    expect(ranged.acceptedGaps.contradicted).toHaveLength(1);
    expect(ranged.range.lists["api.acceptedGaps.contradicted"]).toEqual({ in_range: 0, outside_range: 1 });
    const other = await run({ files: "src/a.ts" });
    expect(other.acceptedGaps).toBeUndefined();
    expect(other.filter.lists["api.acceptedGaps.contradicted"]).toEqual({ left_out: 1, kept: 0 });
  });

  it("pages the accepted-gap contradictions with their true total, inside the size budget (#2886)", async () => {
    const names = Array.from({ length: 80 }, (_, i) => `get-thing-${i}`);
    ok(await modelAddHandler({ elements: names.map((name) => ({ layer: "api", type: "operation", name, attributes: { operationId: name, summary: "Get a thing", tags: "things" }, sourceFile: "src/c.ts", sourceSymbol: name, sourceProvenance: "extracted" })), rootPath } as any));
    ok(await changesetCreateHandler({ name: "accept-the-gaps", rootPath } as any));
    ok(await gapAcceptHandler({ gaps: names.map((name) => ({ element: `api.operation.${name}`, direction: "outgoing", predicate: "realizes", otherType: "application.applicationfunction", reason: "served by a proxy" })), rootPath } as any));
    clearModelCache();
    const matched = names.map((name, i) => ({ id: `api.operation.${name}`, source_file: "src/c.ts", source_symbol: "fc", http_method: "GET", http_path: `/things/${i}` }));
    const run = async (args: Record<string, unknown>) => verify({ layers: ["api"], ...args }, deps(testingLayer(), range(), { matched }));
    const first = await run({});
    expect(bytes(first)).toBeLessThanOrEqual(VERIFY_SIZE_TARGET);
    const answer = ok(first);
    expect(answer.page.totals["api.acceptedGaps.contradicted"]).toBe(80);
    const shown = answer.acceptedGaps.contradicted.length;
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(80);
    expect(answer.page.nextOffset).toBeGreaterThan(0);
    // The pages together are the whole list, each element once.
    const seen: string[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page: any = ok(await run({ sections: ["acceptedGaps.contradicted"], limit: 30, offset }));
      seen.push(...(page.acceptedGaps?.contradicted ?? []).map((c: any) => c.element));
      offset = page.page.nextOffset;
    }
    expect([...seen].sort()).toEqual(names.map((n) => `api.operation.${n}`).sort());
    // The summary counts them all, whatever a page holds.
    expect(ok(await run({ summary: true })).acceptedGaps.contradictedCount).toBe(80);
  });

  it("narrows the suggestion drift lists, and leaves its counts over every symbol", async () => {
    const facts = { decorators: [], decorator_names: [], file_importers: 0, methods: 0, usage_files: 0 };
    const card = (name: string, file: string, type: string) => ({ card_id: `Class:${name}`, label: "Class", name, qualified_name: name, file_path: file, start_line: 1, end_line: 2, tier0: { kind: "decide", layer: "application", type, rule: "r", confidence: "high" }, facts });
    const snap = (id: string, type: string, extra: string[]) =>
      snapshotOf({ analyzer: "cbm", project: "proj", card_version: 3, rules: 1, results: [card("A", "src/a.ts", type), card("C", "src/c.ts", type), ...extra.map((f) => card(f, `src/${f}.ts`, type))] } as any, { id, now: new Date(Date.UTC(2026, 0, Number(id))) });
    await recordSnapshot(rootPath, snap("1", "applicationservice", []));
    await recordSnapshot(rootPath, snap("2", "applicationcomponent", ["a", "c"]));
    const run = async (args: Record<string, unknown>) => ok(await verify(args)).suggestionDrift.drift;
    expect((await run({})).changed.map((c: any) => c.key)).toEqual(["Class:A", "Class:C"]);
    const drift = await run({ files: "src/a.ts" });
    expect(drift.changed.map((c: any) => c.key)).toEqual(["Class:A"]);
    expect(drift.addedSymbols).toEqual(["Class:a"]);
    expect(drift.page.changed).toEqual({ total: 1, returned: 1 });
    expect(drift.counts.suggestionChanged).toBe(2);
  });

  it("pages the ignored and accepted-gap links, narrowed by files like the rest", async () => {
    const layer = testingLayer();
    const link = (source: string, reason: string) => ({ source: `application.applicationfunction.${source}`, predicate: "tests", target: "application.applicationfunction.fc2", reason });
    layer.relationships!.ignored = [link("fa", "a rule"), link("fc", "a rule")];
    layer.relationships!.accepted_gaps = [link("fa", "a gap")];
    const answer = ok(await verify({ sections: ["relationships.ignored", "relationships.accepted_gaps"] }, deps(layer)));
    expect(testing(answer).relationships.ignored).toHaveLength(2);
    expect(testing(answer).relationships.accepted_gaps).toHaveLength(1);
    expect(testing(answer).relationships.in_graph_only).toEqual([]);
    expect(answer.page.totals["testing.relationships.ignored"]).toBe(2);
    const narrowed = ok(await verify({ files: "src/a.ts" }, deps(layer)));
    expect(testing(narrowed).relationships.ignored).toEqual([link("fa", "a rule")]);
    expect(narrowed.filter.lists["testing.relationships.ignored"]).toEqual({ left_out: 1, kept: 1 });
  });
});

describe("VerifyScope", () => {
  const scope = (options: Partial<ConstructorParameters<typeof VerifyScope>[0]> = {}) =>
    new VerifyScope({ compact: true, range: { since: "main", base: "abc1234567", changed: new Set(["x.ts"]), deleted: new Set(["gone.ts"]) }, ...options });

  it("passes every list through when neither files nor since was asked", () => {
    const items = [{ f: "a" }, { f: "b" }];
    const s = new VerifyScope({ compact: true });
    expect(s.active).toBe(false);
    expect(s.list("x", items, (i) => [i.f])).toBe(items);
    expect(s.counts).toEqual({});
  });

  it("marks objects, puts in-range items first in the order they came, and leaves strings unmarked", () => {
    const s = scope({ compact: false });
    expect(s.list("l", [{ f: "a.ts" }, { f: "gone.ts" }, { f: "x.ts" }], (i) => [i.f])).toEqual([{ f: "gone.ts", in_range: true }, { f: "x.ts", in_range: true }, { f: "a.ts" }]);
    expect(s.list("ids", ["a.ts", "x.ts"], (id) => [id])).toEqual(["x.ts", "a.ts"]);
    expect(s.counts["l"]).toEqual({ whole: 3, in_range: 2, outside_range: 1 });
  });

  it("is compact only with a range, whatever detail says", () => {
    expect(new VerifyScope({ compact: true, files: "a.ts" }).compact).toBe(false);
    expect(scope().compact).toBe(true);
  });

  it("an item with no file never matches files, and is counted as left out", () => {
    const s = new VerifyScope({ compact: true, files: ["a.ts"] });
    expect(s.list("l", [{ f: ["a.ts"] }, { f: [] }], (i) => i.f)).toEqual([{ f: ["a.ts"] }]);
    expect(s.counts["l"]).toEqual({ whole: 2, left_out: 1 });
  });

  it("blocks leave out lists the scope found empty, and name the call that lists the outside entries", () => {
    const s = scope();
    s.list("a", [{ f: "x.ts" }, { f: "y.ts" }], (i) => [i.f]);
    s.list("empty", [], () => []);
    const blocks = verifyScopeBlocks(s, 'codebase_verify {"detail":"full"}');
    expect(Object.keys(blocks.range!.lists as object)).toEqual(["a"]);
    expect(blocks.range!.note).toContain('only counted: 1 entries, none of them in_range. codebase_verify {"detail":"full"} lists them');
    expect(blocks.filter).toBeUndefined();
  });
});

describe("codebase_verify's compact since answer stays small on a layer of thousands (#2508)", () => {
  /** Thousands of entries in thousands of files: the range changes five of them. */
  function bigLayer(): LayerVerifyReport {
    const layer = testingLayer();
    const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => entry(`${prefix}-${"a-long-test-title-".repeat(4)}${i}`, `tests/many/f${i}.test.ts`));
    layer.buckets.in_graph_only = many("g", 3000);
    layer.buckets.ignored = many("i", 400);
    layer.buckets.matched = many("m", 200);
    return layer;
  }
  const changes = range({ changed: new Set(["tests/many/f1.test.ts", "tests/many/f2.test.ts", "tests/many/f3.test.ts", "tests/many/f4.test.ts", "tests/many/f5.test.ts"]), deleted: new Map() });

  it("lists the five files' entries and counts the thousands, within the compact budget, paging on to all five", async () => {
    const first = await verify({ since: "origin/main" }, deps(bigLayer(), changes));
    let answer = ok(first);
    // Every page is within the 15 KB compact budget (#2553); the in-range entries come first, and the call for the next page reads on.
    expect(bytes(first)).toBeLessThanOrEqual(VERIFY_SIZE_TARGET + 2_000);
    expect(answer.range.lists["testing.in_graph_only"]).toMatchObject({ in_range: 5, outside_range: 2995 });
    expect(answer.limitReduced).toBeUndefined();
    const seen: any[] = [...testing(answer).buckets.in_graph_only];
    while (seen.length < 5) {
      expect(answer.page.nextOffset).toBeDefined();
      expect(answer.more).toContain(`codebase_verify ${JSON.stringify({ rootPath, layers: ["testing"], since: "origin/main", offset: answer.page.nextOffset })}`);
      const next = await verify({ since: "origin/main", offset: answer.page.nextOffset }, deps(bigLayer(), changes));
      expect(bytes(next)).toBeLessThanOrEqual(VERIFY_SIZE_TARGET + 2_000);
      answer = ok(next);
      seen.push(...testing(answer).buckets.in_graph_only);
    }
    // Compact lists only the five in-range entries: nothing outside the range is listed.
    expect(seen.filter((e: any) => e.in_range === true)).toHaveLength(5);
    expect(seen).toHaveLength(5);
  });

  it("the full form of the same call still fits the size target and pages the rest", async () => {
    const result = await verify({ since: "origin/main", detail: "full" }, deps(bigLayer(), changes));
    const answer = ok(result);
    expect(testing(answer).buckets.in_graph_only.slice(0, 5).every((e: any) => e.in_range === true)).toBe(true);
    expect(answer.page.nextOffset).toBeDefined();
    expect(bytes(result)).toBeLessThanOrEqual(VERIFY_SIZE_TARGET + 2_000);
  });

  it("files for one folder is one small call, and says what it left out", async () => {
    const result = await verify({ files: "tests/many/f1.test.ts" }, deps(bigLayer(), changes));
    const answer = ok(result);
    expect(answer.filter.lists["testing.in_graph_only"]).toEqual({ left_out: 2999, kept: 1 });
    expect(bytes(result)).toBeLessThanOrEqual(15_000);
  });
});

describe("the arguments are the shared fragments", () => {
  it("builds since and files from the vocabulary, and accepts a string or a list for files", () => {
    expect(codebaseVerifyTool.inputSchema.files.safeParse("a/").success).toBe(true);
    expect(codebaseVerifyTool.inputSchema.files.safeParse(["a/", "b/**/*.ts"]).success).toBe(true);
    expect(codebaseVerifyTool.inputSchema.files.safeParse([]).success).toBe(false);
    expect(codebaseVerifyTool.inputSchema.since.safeParse("").success).toBe(false);
    expect(codebaseVerifyTool.inputSchema.detail.safeParse("compact").success).toBe(true);
    expect(codebaseVerifyTool.inputSchema.detail.safeParse("everything").success).toBe(false);
  });
});

describe("codebase_verify review fixes (#2545)", () => {
  it("places a link by the active plan's elements too: a planned sketch in a changed file marks its link", async () => {
    ok(await changesetCreateHandler({ name: "plan-only-sketch", description: "A sketch only the plan has", rootPath } as any));
    ok(await modelAddHandler({ layer: "testing", type: "testcasesketch", name: "planned", attributes: { status: "draft" }, sourceFile: "tests/a.test.ts", sourceSymbol: "planned", sourceProvenance: "extracted", rootPath } as any));
    clearModelCache();
    const layer = testingLayer();
    layer.relationships!.in_graph_only = [
      { source: "testing.testcasesketch.planned", predicate: "tests", target: "application.applicationfunction.fc" },
      { source: "application.applicationfunction.fc", predicate: "tests", target: "application.applicationfunction.fc2" },
    ];
    const answer = ok(await verify({ since: "origin/main" }, deps(layer)));
    expect(testing(answer).relationships.in_graph_only.map((l: any) => [l.source, l.in_range])).toEqual([["testing.testcasesketch.planned", true]]);
    const kept = ok(await verify({ files: "tests/a.test.ts" }, deps(layer)));
    expect(testing(kept).relationships.in_graph_only).toHaveLength(1);
  });

  it("the call that reads the rest carries files, sections and rootPath, so it returns what the count promised", async () => {
    const answer = ok(await verify({ since: "origin/main", files: "tests/", sections: ["in_graph_only"] }));
    const note: string = answer.range.note;
    const call = JSON.parse(note.slice(note.indexOf("codebase_verify ") + "codebase_verify ".length).split(" lists them")[0]);
    expect(call).toEqual({ since: "origin/main", files: "tests/", layers: ["testing"], sections: ["in_graph_only"], detail: "full", rootPath });
  });

  it("summary: true under since says its totals are the scoped lists and points at range and filter", async () => {
    const answer = ok(await verify({ since: "origin/main", summary: true }));
    expect(answer.more).toContain("range.lists");
    expect(answer.more).not.toContain("true length");
    expect(answer.range.lists["testing.in_graph_only"]).toMatchObject({ in_range: 1, outside_range: 2 });
    expect(answer.page.totals["testing.in_graph_only"]).toBe(1);
    const plain = ok(await verify({ summary: true }));
    expect(plain.more).toContain("true length");
  });

  it("scopes the top-level API lists: routes by their file, an ignored file#METHOD by its file, not-checked ids by their elements", async () => {
    const route = (id: string, file: string) => ({ id, type: "api.operation", source_file: file, source_symbol: id });
    const buckets = {
      matched: [route("m-in", "src/a.ts"), route("m-out", "src/c.ts")],
      in_graph_only: [route("g-in", "src/a.ts"), route("g-out", "src/c.ts")],
      ignored: [{ id: "src/a.ts#GET /x", reason: "r" }, { id: "src/c.ts#GET /y", reason: "r" }],
      not_checked: [{ reason: "r", ids: ["application.applicationfunction.fa", "application.applicationfunction.fc"] }],
    };
    // ignored is listed when asked (#2811), so every list is named.
    const sections = ["matched", "in_graph_only", "ignored", "not_checked"];
    const answer = ok(await verify({ since: "origin/main", sections }, deps(testingLayer(), range(), buckets as any)));
    expect(answer.buckets.matched.map((e: any) => [e.id, e.in_range])).toEqual([["m-in", true]]);
    expect(answer.buckets.in_graph_only.map((e: any) => e.id)).toEqual(["g-in"]);
    expect(answer.buckets.ignored.map((e: any) => e.id)).toEqual(["src/a.ts#GET /x"]);
    expect(answer.buckets.not_checked[0].ids).toEqual(["application.applicationfunction.fa"]);
    expect(answer.range.lists["api.matched"]).toMatchObject({ in_range: 1, outside_range: 1 });
    const filtered = ok(await verify({ files: "src/c.ts", sections }, deps(testingLayer(), range(), buckets as any)));
    expect(filtered.buckets.matched.map((e: any) => e.id)).toEqual(["m-out"]);
    expect(filtered.buckets.ignored.map((e: any) => e.id)).toEqual(["src/c.ts#GET /y"]);
    expect(filtered.filter.lists["api.matched"]).toEqual({ left_out: 1, kept: 1 });
  });
});
