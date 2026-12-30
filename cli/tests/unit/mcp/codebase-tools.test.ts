/**
 * Unit tests for the codebase MCP tools: codebase_index (start and poll) and codebase_verify.
 *
 * codebase-memory-mcp is not needed: the analyzer, discovery, the child process, process
 * liveness and git are all injected. Verify runs the real VerifyEngine over a faked route graph.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { createCodebaseIndexHandler } from "../../../src/mcp/tools/codebase-index.js";
import {
  codebaseVerifyTool,
  createCodebaseVerifyHandler,
  IN_CODE_ONLY_HINT,
  VERIFY_MIN_PAGE_SIZE,
  VERIFY_PAGE_SIZE,
  VERIFY_SIZE_TARGET,
} from "../../../src/mcp/tools/codebase-verify.js";
import { describeIndex, indexStaleFiles, isCodeSource, isIndexedSource, judgeIndex, requireFreshIndex, staleSuggestions, type CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { finishIndexJob, readIndexJob, recordIndexJobFill, type SpawnFn } from "../../../src/analyzers/index-job.js";
import { readIndexMeta, readSession, writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import { VerifyEngine, apiLayerReport, type DiscoveredRoute } from "../../../src/analyzers/verify-engine.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { followClientRoots, resetProjectRoot } from "../../../src/mcp/project-root.js";
import { registeredToolNames } from "../../../src/mcp/tool-registry.js";
import { drMcpAllowedTools } from "../../../src/coding-agents/drbot-mcp.js";
import { resetGlobalOptions, setGlobalOptions } from "../../../src/utils/globals.js";
import { expectInterpretBlock } from "../../helpers/interpret.js";

const HEAD = "1111111111111111111111111111111111111111";
const NEW_HEAD = "2222222222222222222222222222222222222222";
const META = { git_head: HEAD, timestamp: "2026-11-09T12:00:00.000Z", node_count: 120, edge_count: 340 };

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf-8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function parse(result: any): any {
  return JSON.parse(result.content[0].text);
}

function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return parse(result);
}

function fail(result: any): any {
  expect(result.isError).toBe(true);
  return parse(result);
}

interface Harness {
  deps: CodebaseToolDeps;
  spawns: Array<{ args: string[]; cwd: string; child: EventEmitter }>;
  dead: Set<number>;
  /** Ends every child spawned so far (their pids stop answering). */
  killAll(): void;
  head: { value: string | null };
  installed: { value: boolean };
  discoverCalls: number;
  routes: DiscoveredRoute[];
  kills: Array<[number, string]>;
  gitDirs: string[];
  verifyCalls: Array<{ projectRoot: string; codebaseRoot?: string }>;
}

function harness(overrides: Partial<CodebaseToolDeps> = {}): Harness {
  const h: Harness = {
    spawns: [],
    dead: new Set<number>(),
    killAll: () => h.spawns.forEach((s: any) => h.dead.add(s.child.pid)),
    head: { value: HEAD },
    installed: { value: true },
    discoverCalls: 0,
    routes: [],
    kills: [],
    gitDirs: [],
    verifyCalls: [],
    deps: undefined as unknown as CodebaseToolDeps,
  };
  const backend = {
    name: "cbm",
    displayName: "codebase-memory-mcp",
    detect: async () => (h.installed.value ? { installed: true, binary_path: "/bin/cbm" } : { installed: false }),
    // The analyzer graph is faked; the comparison is the real engine's.
    verify: async (projectRoot: string, options: any) => {
      h.verifyCalls.push({ projectRoot, codebaseRoot: options.codebaseRoot });
      return new VerifyEngine().computeReport(projectRoot, h.routes, options, "cbm", META);
    },
  } as unknown as AnalyzerBackend;
  const spawn: SpawnFn = (_command, args, options) => {
    const child = Object.assign(new EventEmitter(), { pid: 50000 + h.spawns.length, unref() {} });
    h.spawns.push({ args, cwd: options.cwd, child });
    return child as any;
  };
  h.deps = {
    getAnalyzer: async (name) => (name === "cbm" ? backend : undefined),
    discover: async () => {
      h.discoverCalls++;
      return {
        found: [{ name: "cbm", display_name: "codebase-memory-mcp", description: "", homepage: "https://example.test/cbm", installed: h.installed.value }],
        selected: h.installed.value ? "cbm" : undefined,
      };
    },
    spawn,
    drCommand: { command: "/usr/bin/node", args: ["/opt/dr/dist/cli.js"] },
    isAlive: (pid) => !h.dead.has(pid),
    kill: (pid, signal) => {
      h.kills.push([pid, signal]);
    },
    gitHead: (dir) => {
      h.gitDirs.push(dir);
      return h.head.value;
    },
    ...overrides,
  };
  return h;
}

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  rootPath = await realpath(
    await (async () => {
      const dir = join(tmpdir(), `dr-mcp-codebase-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      await mkdir(dir, { recursive: true });
      return dir;
    })()
  );
  await Model.init(rootPath, { name: "Codebase Tools Test Model", version: "0.1.0" });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

/** Every file under `dir` with its content. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    files[file] = await readFile(file, "utf-8");
  }
  return files;
}

async function selectCbm(): Promise<void> {
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
}

describe("codebase_index", () => {
  it("with status only, reports no run and starts nothing", async () => {
    const h = harness();
    const result = ok(await createCodebaseIndexHandler(h.deps)({ status: true, rootPath }));
    expect(result.projectRoot).toBe(rootPath);
    expect(result.started).toBe(false);
    expect(result.job).toBeNull();
    expect(result.index).toEqual({ indexed: false, fresh: false });
    expect(result.next).toContain("codebase_index");
    expect(h.spawns).toHaveLength(0);
    expect(h.discoverCalls).toBe(0);
  });

  it("starts a background run and returns at once with the running job", async () => {
    await selectCbm();
    const h = harness();
    const result = ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    expect(result.started).toBe(true);
    expect(result.analyzer).toBe("cbm");
    expect(result.job.state).toBe("running");
    expect(result.job.pid).toBe(50000);
    expect(result.next).toContain("status: true");
    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0].cwd).toBe(rootPath);
    expect(h.spawns[0].args).toEqual([
      "/opt/dr/dist/cli.js",
      "--codebase-path",
      rootPath,
      "analyzer",
      "index",
      "--name",
      "cbm",
      "--job",
      result.job.jobId,
    ]);
  });

  it("reports a run in progress when polled, and doesn't start a second one", async () => {
    await selectCbm();
    const h = harness();
    const handler = createCodebaseIndexHandler(h.deps);
    const first = ok(await handler({ rootPath }));

    const polled = ok(await handler({ status: true, rootPath }));
    expect(polled.job.jobId).toBe(first.job.jobId);
    expect(polled.job.state).toBe("running");
    expect(polled.next).toContain("status: true");

    const again = ok(await handler({ rootPath }));
    expect(again.started).toBe(false);
    expect(again.job.jobId).toBe(first.job.jobId);
    expect(h.spawns).toHaveLength(1);
  });

  it("reports a finished run with a fresh index", async () => {
    await selectCbm();
    const h = harness();
    const handler = createCodebaseIndexHandler(h.deps);
    const { job } = ok(await handler({ rootPath }));

    // What the child does when `dr analyzer index` succeeds.
    await writeIndexMeta(META, rootPath, "cbm");
    await finishIndexJob(rootPath, job.jobId, { result: META });
    h.killAll();

    const polled = ok(await handler({ status: true, rootPath }));
    expect(polled.job.state).toBe("done");
    expect(polled.job.result).toEqual(META);
    expect(polled.job.finishedAt).not.toBeNull();
    expect(polled.index).toMatchObject({ indexed: true, fresh: true, gitHead: HEAD, nodeCount: 120, edgeCount: 340 });
    expect(polled.next).toContain("codebase_verify");
  });

  it("reports a run that failed with an error exit", async () => {
    await selectCbm();
    const h = harness();
    const handler = createCodebaseIndexHandler(h.deps);
    const { job } = ok(await handler({ rootPath }));

    await finishIndexJob(rootPath, job.jobId, { error: "Failed to get git HEAD" });
    h.killAll();

    const polled = ok(await handler({ status: true, rootPath }));
    expect(polled.job.state).toBe("failed");
    expect(polled.job.error).toBe("Failed to get git HEAD");
    expect(polled.next).toContain("job.logPath");
  });

  it("reports a run whose child crashed (non-zero exit) as failed", async () => {
    await selectCbm();
    const h = harness();
    const handler = createCodebaseIndexHandler(h.deps);
    ok(await handler({ rootPath }));
    h.spawns[0].child.emit("exit", 134, null);
    await Bun.sleep(20);
    h.killAll();

    const polled = ok(await handler({ status: true, rootPath }));
    expect(polled.job.state).toBe("failed");
    expect(polled.job.error).toContain("exited with code 134");
  });

  it("reports a run whose process died without finishing as failed, and a new call starts another", async () => {
    await selectCbm();
    const h = harness();
    const handler = createCodebaseIndexHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    h.killAll();

    const polled = ok(await handler({ status: true, rootPath }));
    expect(polled.job.state).toBe("failed");
    expect(polled.job.error).toContain("exited without finishing");

    const second = ok(await handler({ rootPath }));
    expect(second.started).toBe(true);
    expect(second.job.jobId).not.toBe(first.job.jobId);
    expect(h.spawns).toHaveLength(2);
  });

  it("skips a fresh index unless forced", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness();
    const handler = createCodebaseIndexHandler(h.deps);

    const skipped = ok(await handler({ rootPath }));
    expect(skipped.started).toBe(false);
    expect(skipped.index.fresh).toBe(true);
    expect(skipped.message).toContain("force: true");
    expect(h.spawns).toHaveLength(0);

    const forced = ok(await handler({ force: true, rootPath }));
    expect(forced.started).toBe(true);
    expect(h.spawns[0].args).toContain("--force");
  });

  it("re-indexes a stale index without force", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness();
    h.head.value = NEW_HEAD;
    const result = ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    expect(result.started).toBe(true);
  });

  it("selects an installed analyzer when none is selected", async () => {
    const h = harness();
    const result = ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    expect(h.discoverCalls).toBe(1);
    expect(result.discovered).toBe(true);
    expect(result.started).toBe(true);
    expect((await readSession(rootPath))?.active_analyzer).toBe("cbm");
  });

  it("says how to install the analyzer when none is installed", async () => {
    const h = harness();
    h.installed.value = false;
    const error = fail(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    // The message carries the command and the minimum version: agents quote the message alone (#2014).
    expect(error.error).toContain("No code analyzer is installed");
    expect(error.error).toContain("npm install -g codebase-memory-mcp (0.13.0 or later)");
    expect(error.suggestions.join("\n")).toContain("codebase_index");
    expect(h.spawns).toHaveLength(0);
    expect(await readSession(rootPath)).toBeNull();
  });

  it("says how to install the selected analyzer when it has gone missing", async () => {
    await selectCbm();
    const h = harness();
    h.installed.value = false;
    const error = fail(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    expect(error.error).toContain("not installed");
    expect(error.suggestions.join("\n")).toContain("PATH");
    expect(h.spawns).toHaveLength(0);
  });

  it("reports a missing model", async () => {
    const h = harness();
    const elsewhere = join(rootPath, "..", `no-model-${Date.now()}`);
    await mkdir(elsewhere, { recursive: true });
    try {
      const error = fail(await createCodebaseIndexHandler(h.deps)({ rootPath: elsewhere }));
      expect(JSON.stringify(error).toLowerCase()).toContain("model");
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it("writes no model files", async () => {
    await selectCbm();
    const h = harness();
    const before = await snapshot(join(rootPath, "documentation-robotics"));
    ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    const job = await readIndexJob(rootPath, { isAlive: () => true });
    expect(job?.logPath.startsWith(join(rootPath, ".dr", "analyzers"))).toBe(true);
    expect(await snapshot(join(rootPath, "documentation-robotics"))).toEqual(before);
  });

  it("keeps DR's own folders out of a cbm index through .cbmignore, and says so once (round 2, bug 9)", async () => {
    await selectCbm();
    const h = harness();
    const handler = createCodebaseIndexHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    expect(first.ignoreFile).toMatchObject({
      path: join(rootPath, ".cbmignore"),
      created: true,
      added: ["/documentation-robotics/", "/.dr/"],
    });
    expect(await readFile(join(rootPath, ".cbmignore"), "utf-8")).toContain("/documentation-robotics/\n/.dr/\n");

    const again = ok(await handler({ rootPath, force: true }));
    expect(again.ignoreFile).toBeUndefined();
  });

  it("doesn't report ignoreFile beside a run that didn't start (review)", async () => {
    await selectCbm();
    const noPid: SpawnFn = () => Object.assign(new EventEmitter(), { pid: undefined, unref() {} }) as any;
    const h = harness({ spawn: noPid });
    const result = ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    expect(result.started).toBe(false);
    expect(result.job.state).toBe("failed");
    expect(result.ignoreFile).toBeUndefined();
  });
});

describe("codebase_verify", () => {
  async function addOperation(): Promise<void> {
    ok(
      await modelAddHandler({
        layer: "api",
        type: "operation",
        name: "get-users",
        attributes: { operationId: "getUsers", summary: "List users", tags: "users" },
        sourceFile: "src/handlers/users.ts",
        sourceSymbol: "getUsers",
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    clearModelCache();
  }

  it("compares the analyzer's routes with the model's operations", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    await addOperation();
    const h = harness();
    h.routes = [
      { id: "r1", http_method: "GET", http_path: "/users", source_file: "src/handlers/users.ts", source_symbol: "getUsers" },
      { id: "r2", http_method: "POST", http_path: "/orders", source_file: "src/handlers/orders.ts", source_symbol: "createOrder" },
    ];

    const report = ok(await createCodebaseVerifyHandler(h.deps)({ rootPath }));
    expect(report.analyzer).toBe("cbm");
    // Every layer with a check, by default.
    expect(report.layers_verified).toEqual(["api", "data-store", "technology", "testing"]);
    expectInterpretBlock(report, "codebase_verify");
    // No suggestion snapshots recorded: says so, never "no drift".
    expect(report.suggestionDrift.state).toBe("not_checked");
    expect(report.suggestionDrift.reason).toContain("suggestion snapshot");
    expect(report.buckets.matched.map((m: any) => m.source_symbol)).toEqual(["getUsers"]);
    expect(report.buckets.in_graph_only.map((g: any) => g.http_path)).toEqual(["/orders"]);
    expect(report.summary.matched_count).toBe(1);
    expect(report.summary.gap_count).toBe(1);
    expect(report.layers_not_verified).toBeUndefined();
    // The result leads with each layer's status: here, checked and drifted (a route the model lacks).
    expect(Object.keys(report)[0]).toBe("status");
    expect(report.status).toEqual([
      {
        layer: "api",
        status: "drifted",
        text: "Checked 1 of the model's 1 API operations: drifted, 1 HTTP routes in the code only.",
        coverage: { model_elements: 1, checked: 1, not_checked: 0, code_entries: 2 },
      },
    ]);
    // The hint names the tools that close the gap, and no dr command or deprecated skill.
    expect(report.hints).toEqual([IN_CODE_ONLY_HINT]);
    expect(report.hints[0]).toContain("codebase_extract");
    expect(report.hints[0]).not.toMatch(/\/dr-map|`dr |dr analyzer/);
  });

  it("says not checked, never in step, when no operation could be compared (#1180)", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    await addOperation();
    // The handler file is there and names the handler; the analyzer read no route from it.
    await mkdir(join(rootPath, "src", "handlers"), { recursive: true });
    await writeFile(join(rootPath, "src", "handlers", "users.ts"), "export function getUsers() {}\n");
    const h = harness();
    h.routes = [];
    const report = ok(await createCodebaseVerifyHandler(h.deps)({ rootPath }));
    expect(report.status[0]).toMatchObject({ layer: "api", status: "not_checked", coverage: { model_elements: 1, checked: 0, not_checked: 1 } });
    expect(report.status[0].text).toContain("none of the model's 1 API operations could be compared");
    expect(report.summary).toMatchObject({ drift_count: 0, elements_without_source_ref: 0, elements_not_checked: 1 });
    expect(report.buckets.not_checked[0]).toMatchObject({ count: 1, ids: ["api.operation.get-users"] });
    expect(report.hints).toBeUndefined();
  });

  it("pages a long list of routes: true totals, the call for the rest, and every route reachable", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness();
    h.routes = Array.from({ length: 130 }, (_, i) => ({
      id: `r${i}`,
      http_method: "GET",
      http_path: `/things/${i}`,
      source_file: "src/things.ts",
      source_symbol: `thing${i}`,
    }));
    // A page of 25, asked for: counts and the status are over all 130, whatever the page holds.
    const first = ok(await createCodebaseVerifyHandler(h.deps)({ rootPath, limit: 25 }));
    expect(first.summary.gap_count).toBe(130);
    expect(first.status[0]).toMatchObject({ status: "drifted", coverage: { code_entries: 130 } });
    expect(first.buckets.in_graph_only).toHaveLength(25);
    // The top-level page is the multi-list form: one offset, every list's true length.
    expect(first.page).toMatchObject({ limit: 25, offset: 0, nextOffset: 25 });
    expect(first.page.totals).toMatchObject({ "api.in_graph_only": 130, "api.matched": 0 });
    expect(first.more).toContain("in_graph_only 25 of 130");
    // The next page is the exact call: the caller's own arguments with the offset (#2553).
    expect(first.more).toContain(`call codebase_verify ${JSON.stringify({ rootPath, limit: 25, offset: 25 })}`);

    const seen: string[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page = ok(await createCodebaseVerifyHandler(h.deps)({ rootPath, offset, limit: 25 }));
      seen.push(...page.buckets.in_graph_only.map((g: any) => g.id));
      expect(page.summary.gap_count).toBe(130);
      expect(page.page.totals["api.in_graph_only"]).toBe(130);
      offset = page.page.nextOffset;
    }
    expect(seen).toEqual(h.routes.map((r) => r.id));

    // Without a limit the page holds as many as fit the 15 KB compact budget, and the named calls read on to every route.
    const fitted = ok(await createCodebaseVerifyHandler(h.deps)({ rootPath }));
    expect(fitted.buckets.in_graph_only.length).toBeLessThan(130);
    expect(fitted.page.nextOffset).toBe(fitted.buckets.in_graph_only.length);
    const rest: string[] = fitted.buckets.in_graph_only.map((g: any) => g.id);
    let next = fitted;
    while (next.page.nextOffset !== undefined) {
      next = ok(await createCodebaseVerifyHandler(h.deps)({ rootPath, offset: next.page.nextOffset }));
      rest.push(...next.buckets.in_graph_only.map((g: any) => g.id));
    }
    expect(rest).toEqual(h.routes.map((r) => r.id));
  });

  it("sizes the default page to the size target at each offset, and the pages stay contiguous", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness();
    // Long paths: far more than fit one result.
    h.routes = Array.from({ length: 400 }, (_, i) => ({
      id: `route-${i}-${"x".repeat(300)}`,
      http_method: "GET",
      http_path: `/${"segment/".repeat(30)}${i}`,
      source_file: `src/${"deep/".repeat(20)}things.ts`,
      source_symbol: `thing${i}`,
    }));
    const seen: string[] = [];
    let offset: number | undefined = 0;
    let calls = 0;
    while (offset !== undefined) {
      const result = await createCodebaseVerifyHandler(h.deps)({ rootPath, offset });
      const text = (result.content[0] as any).text as string;
      // Each page is near the target, whatever its offset.
      expect(text.length).toBeLessThan(VERIFY_SIZE_TARGET + 2_000);
      const page = JSON.parse(text);
      expect(page.page.limit).toBeGreaterThanOrEqual(VERIFY_MIN_PAGE_SIZE);
      expect(page.buckets.in_graph_only).toHaveLength(Math.min(page.page.limit, 400 - offset));
      expect(page.summary.gap_count).toBe(400);
      if (page.page.nextOffset !== undefined) {
        expect(page.more).toContain("sized to keep this result near the 15 KB compact budget");
        // The next page is the exact call: the caller's arguments with the offset (#2553).
        expect(page.more).toContain(`call codebase_verify ${JSON.stringify({ rootPath, offset: page.page.nextOffset })}`);
        // The next page starts where this one ended, whatever size it was given.
        expect(page.page.nextOffset).toBe(offset + page.page.limit);
      }
      seen.push(...page.buckets.in_graph_only.map((g: any) => g.id));
      offset = page.page.nextOffset;
      calls++;
    }
    expect(seen).toEqual(h.routes.map((r) => r.id));
    expect(calls).toBeGreaterThan(1);
    // An explicit limit that fits is taken as given.
    const asked = ok(await createCodebaseVerifyHandler(h.deps)({ rootPath, limit: 5 }));
    expect(asked.buckets.in_graph_only).toHaveLength(5);
    expect(asked.limitReduced).toBeUndefined();
    // One that would overrun the size target is a ceiling, lowered, and says so (#1895).
    const big = ok(await createCodebaseVerifyHandler(h.deps)({ rootPath, limit: 1000 }));
    expect(big.page.limit).toBeLessThan(1000);
    expect(big.limitReduced).toContain("limit 1000");
    // summary: true returns no entries, only the totals.
    const summary = ok(await createCodebaseVerifyHandler(h.deps)({ rootPath, summary: true }));
    expect(summary.buckets).toBeUndefined();
    expect(summary.page.totals["api.in_graph_only"]).toBe(400);
  });

  it("gives a layer with no check the status not_checked", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness();
    const report = ok(await createCodebaseVerifyHandler(h.deps)({ layers: ["api", "ux"], rootPath }));
    expect(report.status.map((s: any) => [s.layer, s.status])).toEqual([
      ["api", "not_checked"],
      ["ux", "not_checked"],
    ]);
    expect(report.status[1].text).toBe("Not checked: No verification available for this layer.");
  });

  it("lists layers it can't verify", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness();
    const report = ok(await createCodebaseVerifyHandler(h.deps)({ layers: ["api", "data-model"], rootPath }));
    // The API check ran and had nothing to compare (no operations, no routes): not checked, so
    // not among the layers verified either.
    expect(report.layers_verified).toEqual([]);
    expect(report.status.map((s: any) => [s.layer, s.status])).toEqual([
      ["api", "not_checked"],
      ["data-model", "not_checked"],
    ]);
    expect(report.layers_not_verified).toEqual([{ layer: "data-model", reason: "No verification available for this layer" }]);

    // With something compared, the layer is verified.
    await addOperation();
    h.routes = [{ id: "r1", http_method: "GET", http_path: "/users", source_file: "src/handlers/users.ts", source_symbol: "getUsers" }];
    const compared = ok(await createCodebaseVerifyHandler(h.deps)({ layers: ["api", "data-model"], rootPath }));
    expect(compared.layers_verified).toEqual(["api"]);

    const none = ok(await createCodebaseVerifyHandler(h.deps)({ layers: ["ux"], rootPath }));
    expect(none.layers_verified).toEqual([]);
    expectInterpretBlock(none, "codebase_verify with no layer it can check");
    expectInterpretBlock(compared, "codebase_verify with a layer compared");
  });

  it("review: keeps the analyzer's failed layers beside the unsupported ones, and doesn't call a failed layer verified", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness();
    // The analyzer's technology check threw: it reports the layer under layers_not_verified.
    const failing = {
      name: "cbm",
      displayName: "codebase-memory-mcp",
      detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
      verify: async (projectRoot: string, options: any) => ({
        ...(await new VerifyEngine().computeReport(projectRoot, [], options, "cbm", META)),
        layers_not_verified: [{ layer: "technology", reason: "query_graph failed" }],
      }),
    } as unknown as AnalyzerBackend;
    const deps = { ...h.deps, getAnalyzer: async (name: string) => (name === "cbm" ? failing : undefined) };
    await addOperation();
    await mkdir(join(rootPath, "src", "handlers"), { recursive: true });
    // The handler file is gone from the code: the operation is compared, and in the model only.
    const report = ok(await createCodebaseVerifyHandler(deps)({ layers: ["api", "technology", "data-model"], rootPath }));
    expect(report.layers_verified).toEqual(["api"]);
    expect(report.layers_not_verified).toEqual([
      { layer: "technology", reason: "query_graph failed" },
      { layer: "data-model", reason: "No verification available for this layer" },
    ]);
  });

  it("points at codebase_index when the code is not indexed", async () => {
    const h = harness();
    const error = fail(await createCodebaseVerifyHandler(h.deps)({ rootPath }));
    expect(error.error).toBe("The code is not indexed");
    expect(error.suggestions[0]).toContain("codebase_index");

    await selectCbm();
    const stillNone = fail(await createCodebaseVerifyHandler(h.deps)({ rootPath }));
    expect(stillNone.error).toBe("The code is not indexed");
  });

  it("points at codebase_index when the index is stale", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness();
    h.head.value = NEW_HEAD;
    const error = fail(await createCodebaseVerifyHandler(h.deps)({ rootPath }));
    expect(error.error).toContain("stale");
    expect(error.error).toContain(NEW_HEAD);
    expect(error.suggestions[0]).toContain("codebase_index");
  });

  it("asks to wait while an index run is in flight", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness();
    h.head.value = NEW_HEAD;
    ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    const error = fail(await createCodebaseVerifyHandler(h.deps)({ rootPath }));
    expect(error.error).toContain("in progress");
    expect(error.suggestions[0]).toContain("status: true");
  });
});

describe("codebase_index wait (D5)", () => {
  it("blocks until the run finishes, then returns the done job and a fresh index", async () => {
    await selectCbm();
    // The run finishes when the wait first polls it, not after a fixed delay: the handler loads
    // the model and runs git before it spawns, so a timer could fire before the job exists.
    // The first liveness check of the spawned pid is that poll (the job is only read before
    // the spawn, when there is none), so the handler is blocked on a running job by then.
    let finishing: Promise<void> | undefined;
    const h = harness({
      pollIntervalMs: 10,
      isAlive: (pid): boolean => {
        finishing ??= (async () => {
          const job = await readIndexJob(rootPath, { isAlive: () => true });
          await writeIndexMeta(META, rootPath, "cbm");
          await finishIndexJob(rootPath, job!.jobId, { result: META });
          h.killAll();
        })();
        return !h.dead.has(pid);
      },
    });
    const handler = createCodebaseIndexHandler(h.deps);

    // A wait that ran out would return the job still running; done means it returned early.
    const result = ok(await handler({ wait: 5, rootPath }));
    expect(finishing).toBeDefined();
    await finishing;
    expect(result.started).toBe(true);
    expect(result.job.state).toBe("done");
    expect(result.index).toMatchObject({ indexed: true, fresh: true, state: "fresh" });
    expect(typeof result.waitedSeconds).toBe("number");
  });

  it("returns the running job when the wait ends first, and says to wait again", async () => {
    await selectCbm();
    const h = harness({ pollIntervalMs: 10 });
    const handler = createCodebaseIndexHandler(h.deps);
    ok(await handler({ rootPath }));

    const started = Date.now();
    const polled = ok(await handler({ status: true, wait: 0.1, rootPath }));
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
    expect(polled.job.state).toBe("running");
    expect(polled.next).toContain("status: true and wait: 30");
    expect(h.spawns).toHaveLength(1);
  });

  it("stops waiting when the request is cancelled", async () => {
    await selectCbm();
    const h = harness({ pollIntervalMs: 10 });
    const handler = createCodebaseIndexHandler(h.deps);
    ok(await handler({ rootPath }));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);

    const started = Date.now();
    const polled = ok(await handler({ status: true, wait: 30, rootPath }, { signal: controller.signal }));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(polled.job.state).toBe("running");
  });

  it("without wait returns at once, as before", async () => {
    await selectCbm();
    const h = harness({ pollIntervalMs: 10 });
    const handler = createCodebaseIndexHandler(h.deps);
    const result = ok(await handler({ rootPath }));
    expect(result.job.state).toBe("running");
    expect(result.waitedSeconds).toBeUndefined();
  });
});

describe("codebase_index with Tier 1's cache fill (TIER1_DESIGN.md section 4.4)", () => {
  /** A run whose index is done and whose fill is running, as the child records them. */
  async function indexedAndFilling(h: Harness): Promise<string> {
    const handler = createCodebaseIndexHandler(h.deps);
    ok(await handler({ rootPath }));
    const job = (await readIndexJob(rootPath, { isAlive: () => true }))!;
    await writeIndexMeta(META, rootPath, "cbm");
    await finishIndexJob(rootPath, job.jobId, { result: META });
    const now = new Date().toISOString();
    await recordIndexJobFill(rootPath, job.jobId, {
      state: "running",
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
      cards: { done: 40, total: 400 },
      cached: 10,
      sent: 30,
      failed: 0,
      skipped: 0,
      costUsd: 0.033,
      etaSeconds: 250,
    });
    return job.jobId;
  }

  it("tier1: false passes --no-tier1-fill to the child; by default it isn't passed", async () => {
    await selectCbm();
    const h = harness();
    const handler = createCodebaseIndexHandler(h.deps);
    ok(await handler({ rootPath }));
    expect(h.spawns[0].args).not.toContain("--no-tier1-fill");
    ok(await handler({ rootPath, force: true, tier1: false }));
    expect(h.spawns[1].args).toContain("--no-tier1-fill");
  });

  it("the index done and the fill running: job.state is done, the phase classifying, and next says codebase_extract can run", async () => {
    await selectCbm();
    const h = harness({ pollIntervalMs: 10 });
    await indexedAndFilling(h);
    const status = ok(await createCodebaseIndexHandler(h.deps)({ status: true, rootPath }));
    expect(status.job).toMatchObject({ state: "done", progress: { phase: "classifying" }, tier1: { state: "running", cards: { done: 40, total: 400 } } });
    expect(status.index.state).toBe("fresh");
    expect(status.next).toContain("Tier 1 is filling its answer cache after the index (job.tier1: 40 of 400 cards, about 4 min left, $0.03 so far)");
    expect(status.next).toContain("codebase_extract can run now");
    // A plain call while the index is fresh starts nothing: the fill goes on.
    const again = ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    expect(again.started).toBe(false);
    expect(h.spawns).toHaveLength(1);
    expect(h.kills).toHaveLength(0);
  });

  it("a status poll with wait waits on the fill and returns when it ends", async () => {
    await selectCbm();
    let finishing: Promise<void> | undefined;
    const h = harness({ pollIntervalMs: 10 });
    const jobId = await indexedAndFilling(h);
    h.deps.isAlive = (pid) => {
      finishing ??= (async () => {
        const job = (await readIndexJob(rootPath, { isAlive: () => true }))!;
        await recordIndexJobFill(rootPath, jobId, { ...job.tier1!, state: "done", finishedAt: new Date().toISOString(), cards: { done: 400, total: 400 } });
      })();
      return !h.dead.has(pid);
    };
    const polled = ok(await createCodebaseIndexHandler(h.deps)({ status: true, wait: 5, rootPath }));
    await finishing;
    expect(polled.job).toMatchObject({ state: "done", progress: { phase: "done" }, tier1: { state: "done", cards: { done: 400, total: 400 } } });
    expect(typeof polled.waitedSeconds).toBe("number");
    expect(polled.next).not.toContain("Tier 1 is filling");
  });

  it("cancelFill: true stops a running fill without re-indexing; with no fill it says so; it stands alone", async () => {
    await selectCbm();
    const h = harness({ pollIntervalMs: 10 });
    await indexedAndFilling(h);
    const handler = createCodebaseIndexHandler(h.deps);
    const r = ok(await handler({ rootPath, cancelFill: true }));
    expect(r.cancelFill).toMatchObject({ stopped: true });
    expect(r.started).toBe(false);
    expect(h.kills).toEqual([[-50000, "SIGTERM"]]);
    expect(h.spawns).toHaveLength(1);
    expect(fail(await handler({ rootPath, cancelFill: true, force: true })).error).toContain("cancelFill only stops the running fill");

    // The fill over: nothing to stop.
    const job = (await readIndexJob(rootPath, { isAlive: () => true }))!;
    await recordIndexJobFill(rootPath, job.jobId, { ...job.tier1!, state: "cancelled", finishedAt: new Date().toISOString() });
    const none = ok(await handler({ rootPath, cancelFill: true }));
    expect(none.cancelFill).toMatchObject({ stopped: false });
    expect(h.kills).toHaveLength(1);
  });

  it("a forced run while the fill runs stops the fill's process and reports it cancelled", async () => {
    await selectCbm();
    const h = harness({ pollIntervalMs: 10 });
    await indexedAndFilling(h);
    const forced = ok(await createCodebaseIndexHandler(h.deps)({ rootPath, force: true }));
    expect(forced.started).toBe(true);
    expect(h.kills).toEqual([[-50000, "SIGTERM"]]);
    expect(forced.replaced).toMatchObject({ state: "done", tier1: { state: "cancelled" } });
    expect(forced.job.tier1).toBeUndefined();
  });
});

describe("index freshness (bug 11)", () => {
  it("keeps the index fresh when commits since it touched only DR's folders", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness({
      committedChanges: async () => ["documentation-robotics/model/manifest.yaml", ".dr/analyzers/session.json", "README.md"],
    });
    h.head.value = NEW_HEAD;

    const index = ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    expect(index.started).toBe(false);
    expect(index.index).toMatchObject({ fresh: true, state: "fresh" });
    expect(index.message).toContain("nothing to do");

    const report = ok(await createCodebaseVerifyHandler(h.deps)({ rootPath }));
    // The index is usable: the checks ran. (The API layer had nothing to compare, so it is not
    // listed as verified; this harness's analyzer reports no status for the other three.)
    expect(report.status[0]).toMatchObject({ layer: "api", status: "not_checked" });
    expect(report.layers_verified).toEqual(["data-store", "technology", "testing"]);
  });

  it("calls the index stale when commits since it changed source files", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness({ committedChanges: async () => ["documentation-robotics/model/manifest.yaml", "src/app.ts"] });
    h.head.value = NEW_HEAD;

    // An index stale in only some source files answers (#2603): the files are named, with the call that refreshes it.
    const answer = ok(await createCodebaseVerifyHandler(h.deps)({ rootPath }));
    expect(answer.staleIndex).toMatchObject({ total: 1, first: ["src/app.ts"], refresh: `codebase_index ${JSON.stringify({ wait: 30, rootPath })}` });
    expect(answer.staleIndex.note).toContain("src/app.ts");

    const index = ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    expect(index.started).toBe(true);
    expect(h.spawns[0].args).not.toContain("--force");
  });

  it("re-indexes uncommitted source edits newer than the index, forcing the child past its HEAD check", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness({ sourceEdits: async () => ["src/app.ts"] });

    const status = ok(await createCodebaseIndexHandler(h.deps)({ status: true, rootPath }));
    expect(status.index).toMatchObject({ fresh: false, state: "fresh-with-uncommitted-edits", uncommittedEdits: ["src/app.ts"] });
    expect(status.next).toContain("codebase_index");

    // verify still runs, with a warning.
    const report = ok(await createCodebaseVerifyHandler(h.deps)({ rootPath }));
    expect(report.warning).toContain("src/app.ts");

    const index = ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    expect(index.started).toBe(true);
    expect(h.spawns[0].args).toContain("--force");
  });

  it("keeps requireFreshIndex's signature, adding the judgement", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness({ sourceEdits: async () => ["src/app.ts"] });
    // The old call: edits are not checked, and never block.
    const plain = await requireFreshIndex(rootPath, rootPath, h.deps, "codebase_extract");
    expect(plain.analyzer).toBe("cbm");
    expect(plain.freshness.currentGitHead).toBe(HEAD);
    expect(plain.index.state).toBe("fresh");

    const result = await requireFreshIndex(rootPath, rootPath, h.deps, "codebase_extract", { uncommittedEdits: true });
    expect(result.index.state).toBe("fresh-with-uncommitted-edits");
    expect(result.index.editedSince).toEqual(["src/app.ts"]);
  });

  it("describes the index as project_status does when given requireFreshIndex's judgement (round 2, bug 6)", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness({ sourceEdits: async () => ["src/app.ts"] });
    const { freshness, index } = await requireFreshIndex(rootPath, rootPath, h.deps, "codebase_extract", { uncommittedEdits: true });

    expect(describeIndex(freshness, index)).toMatchObject({
      indexed: true,
      fresh: false,
      state: "fresh-with-uncommitted-edits",
      reason: expect.stringContaining("src/app.ts"),
      uncommittedEdits: ["src/app.ts"],
    });
    // Without the judgement, the freshness alone reads plain fresh: the contradiction bug 6 saw.
    expect(describeIndex(freshness)).toMatchObject({ fresh: true, state: "fresh" });
  });

  it("judges by source files only, outside DR's folders", () => {
    expect(isIndexedSource("src/app.ts")).toBe(true);
    expect(isIndexedSource("README.md")).toBe(false);
    expect(isIndexedSource("documentation-robotics/model/x.ts")).toBe(false);
    expect(isIndexedSource("pkg/.dr/tool.py")).toBe(false);
  });

  it("counts what the analyzer makes nodes from, not only source code: YAML, other declarative files and decision records (#2815)", () => {
    for (const file of [
      "roles/web/tasks/main.yml",
      ".github/workflows/ci.yaml",
      "db/schema.sql",
      "infra/main.tf",
      "api/service.proto",
      "Dockerfile",
      "deploy/Makefile",
      "docs/adr/0001-use-queues.md",
      "decisions/why.md",
      "docs/ADR-7-queues.rst",
      "docs/architecture-decisions/use-queues.md",
      "docs/adr_0002.md",
      "templates/nginx.conf.j2",
      "chart/templates/_helpers.tpl",
      "build.gradle",
      "web/Views/Home.cshtml",
      "public/index.html",
      "go.mod",
      ".devcontainer/Dockerfile",
      ".env.example",
      "scripts/deploy.sh",
      "Dockerfile-prod",
      "Containerfile_arm",
      "tasks.justfile",
    ]) {
      expect([file, isIndexedSource(file)]).toEqual([file, true]);
      // None of them is source code, which is what the model's drift counts.
      expect(isCodeSource(file)).toBe(false);
    }
  });

  it("leaves out documentation, generated files and what the analyzer skips (#2815)", () => {
    for (const file of [
      "README.md",
      "docs/guide.mdx",
      "CHANGELOG.md",
      "notes.txt",
      "changelog.d/12.fixed.yml",
      "pnpm-lock.yaml",
      "poetry.lock",
      "src/__snapshots__/a.json",
      "package.json",
      "Dockerfile-notes.md",
      "Dockerfile.dockerignore",
      "settings.json",
      ".prettierrc.json",
      "docs/flow.drawio",
      "assets/logo.svg",
      "LICENSE",
      ".gitignore",
      "tmp/scratch.yml",
      "pkg/tsconfig.json",
      ".vscode/settings.json",
      ".claude/settings.json",
      "documentation-robotics/model/01_motivation/goals.yaml",
      "node_modules/x/config.yml",
      "assets/logo.png",
    ]) {
      expect([file, isIndexedSource(file)]).toEqual([file, false]);
    }
  });

  it("is stale after a committed change to an Ansible task file, and fresh after one to a README (#2815)", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const changed = { value: ["roles/local-agents/tasks/main.yml"] };
    const h = harness({ committedChanges: async () => changed.value });
    h.head.value = NEW_HEAD;
    const stale = ok(await createCodebaseIndexHandler(h.deps)({ status: true, rootPath }));
    expect(stale.index).toMatchObject({ fresh: false, state: "stale" });

    changed.value = ["README.md"];
    const fresh = ok(await createCodebaseIndexHandler(h.deps)({ status: true, rootPath }));
    expect(fresh.index).toMatchObject({ fresh: true, state: "fresh" });
  });

  it("covers every language the analyzer reads, and leaves out vendored and built code", () => {
    for (const file of ["src/a.cpp", "src/a.h", "src/a.hpp", "src/a.lua", "src/a.mts", "src/a.cts", "build.gradle.kts", "lib/a.dart", "src/A.groovy"]) {
      expect(isIndexedSource(file)).toBe(true);
    }
    expect(isIndexedSource("node_modules/x/index.js")).toBe(false);
    expect(isIndexedSource("dist/app.js")).toBe(false);
  });

  it("gives extract a freshness that follows the rule, so its describeIndex isn't HEAD equality (review: bug 3)", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness({ committedChanges: async () => ["documentation-robotics/model/manifest.yaml"] });
    h.head.value = NEW_HEAD;
    const { freshness } = await requireFreshIndex(rootPath, rootPath, h.deps, "codebase_extract");
    expect(describeIndex(freshness)).toMatchObject({ fresh: true, state: "fresh" });

    // Without a judgement, a HEAD mismatch is not called stale.
    const raw = { indexed: true as const, fresh: false, meta: META, currentGitHead: NEW_HEAD };
    expect(describeIndex(raw)).toMatchObject({ fresh: false, state: "unknown" });
  });

  it("records the working tree as a run starts, for the run that writes the index", async () => {
    git(rootPath, "init", "-q");
    await mkdir(join(rootPath, "src"), { recursive: true });
    await writeFile(join(rootPath, "src", "app.ts"), "export const app = 1;\n");
    await selectCbm();
    const h = harness();
    const { job } = ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    const snapshot = JSON.parse(await readFile(join(rootPath, ".dr", "analyzers", "cbm", "index-worktree.json"), "utf-8"));
    expect(snapshot.jobId).toBe(job.jobId);
    expect(Object.keys(snapshot.files)).toContain("src/app.ts");
  });

  it("lists the uncommitted files the index read, apart from edits it hasn't seen (#1330)", async () => {
    const probe = { changedBetween: async () => [], editedSince: async () => ["src/new.ts"], dirtyFiles: async () => ["src/app.ts", "src/new.ts"] };
    const unseen = await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp }, HEAD, probe);
    expect(unseen.state).toBe("fresh-with-uncommitted-edits");

    const read = await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp }, HEAD, { ...probe, editedSince: async () => [] });
    // The state still says fresh (re-indexing wouldn't change it); the files the index read are named.
    expect(read.state).toBe("fresh");
    expect(read.uncommittedRead).toEqual(["src/app.ts", "src/new.ts"]);
    const shown = describeIndex({ indexed: true, fresh: true, meta: META, currentGitHead: HEAD } as any, read);
    expect(shown.uncommittedInIndex).toEqual(["src/app.ts", "src/new.ts"]);
    expect(String(shown.uncommittedNote)).toContain("exists in no commit");

    const clean = await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp }, HEAD, { ...probe, editedSince: async () => [], dirtyFiles: async () => [] });
    expect(clean.uncommittedRead).toBeUndefined();
  });

  it("names the files edited since the index when it is also stale in commits, so a per-file answer holds them out too (#2603)", async () => {
    const probe = { changedBetween: async () => ["src/a.ts"], editedSince: async () => ["src/b.ts", "src/a.ts"] };
    const stale = await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp }, "f".repeat(40), probe);
    expect(stale.state).toBe("stale");
    expect(stale.committedSince).toEqual(["src/a.ts"]);
    // src/a.ts is held as committed; src/b.ts is an edit the index hasn't seen.
    expect(stale.editedSince).toEqual(["src/b.ts"]);
    expect(indexStaleFiles(stale)).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("is stale when another analyzer version built the index, at the same HEAD", async () => {
    const probe = { changedBetween: async () => [], editedSince: async () => [] };
    const judgement = await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp, analyzerVersion: "0.12.0" }, HEAD, probe, "0.12.1");
    expect(judgement.state).toBe("stale");
    expect(judgement.reason).toContain("0.12.0");
    expect(judgement.reason).toContain("0.12.1");

    // The same version, or a version unknown on either side, leaves the code to decide.
    expect((await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp, analyzerVersion: "0.12.1" }, HEAD, probe, "0.12.1")).state).toBe("fresh");
    expect((await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp }, HEAD, probe, "0.12.1")).state).toBe("fresh");
    expect((await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp, analyzerVersion: "0.12.0" }, HEAD, probe, null)).state).toBe("fresh");
  });

  it("asks for a re-index after the analyzer is upgraded (requireFreshIndex, codebase_index)", async () => {
    await selectCbm();
    await writeIndexMeta({ ...META, analyzer_version: "0.12.0" }, rootPath, "cbm");
    const installed = { value: "0.12.1" };
    const h = harness({ analyzerVersion: async () => installed.value });

    await expect(requireFreshIndex(rootPath, rootPath, h.deps, "codebase_verify")).rejects.toThrow(
      "it was built by analyzer version 0.12.0, and this dr runs 0.12.1"
    );
    // codebase_index starts a run instead of calling the index fresh.
    ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    expect(h.spawns).toHaveLength(1);
    h.killAll();

    installed.value = "0.12.0";
    const { freshness, index } = await requireFreshIndex(rootPath, rootPath, h.deps, "codebase_verify");
    expect(describeIndex(freshness, index)).toMatchObject({ state: "fresh", analyzerVersion: "0.12.0" });
  });

  it("names the binary and version on each side, and codebase_index says so as it rebuilds (#2688)", async () => {
    await selectCbm();
    await writeIndexMeta({ ...META, analyzer_version: "0.12.0", analyzer_path: "/opt/a/codebase-memory-mcp" }, rootPath, "cbm");
    const h = harness({ analyzerBinary: async () => ({ name: "codebase-memory-mcp", path: "/opt/b/codebase-memory-mcp", version: "0.12.1" }) });

    await expect(requireFreshIndex(rootPath, rootPath, h.deps, "codebase_verify")).rejects.toThrow(
      "it was built by analyzer version 0.12.0 (/opt/a/codebase-memory-mcp), and this dr runs 0.12.1 (/opt/b/codebase-memory-mcp)"
    );
    const result = ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    expect(result.message).toBe(
      "Rebuilding the index with analyzer 0.12.1 (/opt/b/codebase-memory-mcp): it was built by 0.12.0 (/opt/a/codebase-memory-mcp)."
    );
    h.killAll();
  });

  it("is stale when git can't compare the indexed commit with HEAD", async () => {
    const judgement = await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp }, NEW_HEAD, {
      changedBetween: async () => null,
      editedSince: async () => [],
    });
    expect(judgement.state).toBe("stale");
    expect(judgement.reason).toContain(NEW_HEAD);
  });
});

describe("codebase_verify wording (D6)", () => {
  it("says which layers it checks, that not-indexed is not drift, and that no routes is not drift", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness();
    h.routes = [];
    const report = ok(await createCodebaseVerifyHandler(h.deps)({ rootPath }));
    expect(report.scope).toContain("checks the api, data-store, technology, testing layers");
    expect(report.scope).toContain("not_indexed");
    expect(report.scope).toContain("A partial or unchecked layer is not in step");
    expect(report.note).toContain("not as drift");

    const tool = codebaseVerifyTool;
    expect(tool.description).not.toContain("API layer only");
    expect(tool.description).toContain("not_indexed");
    expect(tool.description).toContain("not drift");

    // Without the API layer there is no routes note.
    const infra = ok(await createCodebaseVerifyHandler(h.deps)({ layers: ["technology"], rootPath }));
    expect(infra.layers_verified).toEqual(["technology"]);
    expect(infra.note).toBeUndefined();
    expect(infra.buckets).toEqual({ matched: [], in_graph_only: [], in_model_only: [], ignored: [] });
  });

  it("leaves out the no-routes note when the code has routes", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness();
    h.routes = [{ id: "r1", http_method: "GET", http_path: "/users", source_file: "src/u.ts", source_symbol: "getUsers" }];
    const report = ok(await createCodebaseVerifyHandler(h.deps)({ rootPath }));
    expect(report.note).toBeUndefined();
    expect(report.scope).toContain("against the code");
  });

  it("reports an operation whose file the analyzer didn't index as not indexed, not drift (#1082)", async () => {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    for (const [name, file] of [
      ["get-users", "src/handlers/users.ts"],
      ["get-legacy", "src/legacy/old.ts"],
    ]) {
      ok(
        await modelAddHandler({
          layer: "api",
          type: "operation",
          name,
          attributes: { operationId: name, summary: name, tags: "x" },
          sourceFile: file,
          sourceSymbol: name,
          sourceProvenance: "extracted",
          rootPath,
        })
      );
    }
    clearModelCache();
    await mkdir(join(rootPath, "src", "handlers"), { recursive: true });
    await mkdir(join(rootPath, "src", "legacy"), { recursive: true });
    await writeFile(join(rootPath, "src", "handlers", "users.ts"), "export {}\n");
    await writeFile(join(rootPath, "src", "legacy", "old.ts"), "export {}\n");

    const report = await new VerifyEngine().computeReport(rootPath, [], { layers: ["api"] }, "cbm", META, async (files) =>
      new Map(files.filter((f) => f.startsWith("src/legacy/")).map((f) => [f, "the analyzer does not index it (excluded subtree)"]))
    );
    // users.ts is indexed but the analyzer reads no route from it: for the agent to check, not drift (#1321).
    expect(report.buckets.in_model_only).toEqual([]);
    expect(report.buckets.not_checked?.flatMap((g) => g.ids)).toEqual(["api.operation.get-users"]);
    expect(report.buckets.not_indexed).toEqual([
      {
        id: expect.any(String),
        type: "operation",
        source_file: "src/legacy/old.ts",
        source_symbol: "get-legacy",
        reason: "the analyzer does not index it (excluded subtree)",
        path: "api.operation.get-legacy",
        name: "get-legacy",
      },
    ]);
    // The file is there and no longer names the operation: still for the agent to check, not drift.
    expect(report.buckets.not_checked?.[0].reason).toContain("no longer names its path or symbol literally");
    expect(report.summary).toMatchObject({ drift_count: 0, elements_not_checked: 1, not_indexed_count: 1, total_model_entries: 2 });
    expect(apiLayerReport(report).buckets.not_indexed.map((e) => e.files)).toEqual([["src/legacy/old.ts"]]);
  });
});

describe("project resolution", () => {
  const startDir = process.cwd();

  afterEach(() => {
    process.chdir(startDir);
    resetProjectRoot(startDir);
    clearModelCache();
  });

  it("serves the project from the client's roots, not the server's start directory", async () => {
    await selectCbm();
    const h = harness();
    // The server starts outside the project; the client's roots name the project.
    process.chdir(tmpdir());
    resetProjectRoot(process.cwd());
    await followClientRoots(async () => ({ roots: [{ uri: pathToFileURL(rootPath).href }] }), { log: () => {} });

    const status = ok(await createCodebaseIndexHandler(h.deps)({ status: true }));
    expect(status.projectRoot).toBe(rootPath);
    const started = ok(await createCodebaseIndexHandler(h.deps)({}));
    expect(h.spawns[0].cwd).toBe(rootPath);
    expect(started.job.logPath.startsWith(rootPath)).toBe(true);

    const verify = fail(await createCodebaseVerifyHandler(h.deps)({}));
    expect(verify.error).toContain("in progress");
  });
});

describe("registration", () => {
  it("registers both tools", () => {
    expect(registeredToolNames()).toEqual(expect.arrayContaining(["codebase_index", "codebase_verify"]));
  });

  it("keeps them away from DrBot", () => {
    for (const mode of ["read-safe", "changesets"] as const) {
      expect(drMcpAllowedTools(mode)).not.toContain("mcp__dr__codebase_index");
      expect(drMcpAllowedTools(mode)).not.toContain("mcp__dr__codebase_verify");
    }
  });
});

describe("review fixes", () => {
  afterEach(() => {
    resetGlobalOptions();
  });

  it("passes the server's codebase root to the child, before the subcommand (--codebase-path on the server)", async () => {
    await selectCbm();
    const code = await realpath(await mkdtempDir("dr-mcp-codebase-code-"));
    try {
      setGlobalOptions({ codebasePath: code });
      clearModelCache();
      // An index from an older HEAD, so the freshness check runs git and the run starts.
      await writeIndexMeta(META, rootPath, "cbm");
      const h = harness();
      h.head.value = NEW_HEAD;
      ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
      const args = h.spawns[0].args;
      expect(args.slice(1, 3)).toEqual(["--codebase-path", code]);
      expect(args.indexOf("--codebase-path")).toBeLessThan(args.indexOf("analyzer"));
      // Freshness is read from the same root the child indexes.
      expect(h.gitDirs.length).toBeGreaterThan(0);
      expect(h.gitDirs.every((dir) => dir === code)).toBe(true);
    } finally {
      await rm(code, { recursive: true, force: true });
    }
  });

  it("uses one canonical spelling of the roots on both sides of the spawn", async () => {
    await selectCbm();
    const link = join(tmpdir(), `dr-mcp-codebase-link-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await symlink(rootPath, link);
    try {
      const h = harness();
      const result = ok(await createCodebaseIndexHandler(h.deps)({ rootPath: link }));
      expect(result.projectRoot).toBe(rootPath);
      expect(h.spawns[0].cwd).toBe(rootPath);
      expect(h.spawns[0].args.slice(1, 3)).toEqual(["--codebase-path", rootPath]);
      expect(h.gitDirs.every((dir) => dir === rootPath)).toBe(true);

      // verify reaches the analyzer with the same spellings.
      await writeIndexMeta(META, rootPath, "cbm");
      await finishIndexJob(rootPath, result.job.jobId, { result: META });
      clearModelCache();
      ok(await createCodebaseVerifyHandler(h.deps)({ rootPath: link }));
      expect(h.verifyCalls).toEqual([{ projectRoot: rootPath, codebaseRoot: rootPath }]);
    } finally {
      await rm(link, { force: true });
    }
  });

  it("force replaces a stuck running job: stops its process group and starts fresh", async () => {
    await selectCbm();
    const h = harness();
    const handler = createCodebaseIndexHandler(h.deps);
    const stuck = ok(await handler({ rootPath }));

    const forced = ok(await handler({ force: true, rootPath }));
    expect(forced.started).toBe(true);
    expect(forced.job.jobId).not.toBe(stuck.job.jobId);
    expect(forced.replaced.jobId).toBe(stuck.job.jobId);
    expect(forced.replaced.state).toBe("failed");
    expect(h.kills).toEqual([[-stuck.job.pid, "SIGTERM"]]);
    expect(h.spawns).toHaveLength(2);
    expect(h.spawns[1].args).toContain("--force");

    // The stopped child's exit doesn't touch the new run's record.
    h.spawns[0].child.emit("exit", null, "SIGTERM");
    await Bun.sleep(20);
    const polled = ok(await handler({ status: true, rootPath }));
    expect(polled.job.jobId).toBe(forced.job.jobId);
    expect(polled.job.state).toBe("running");
  });
});

async function mkdtempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

describe("index time (review: bug 2)", () => {
  it("cbm records the index time before it reads the code, so edits made during a run are newer", async () => {
    const source = await readFile(join(import.meta.dir, "../../../src/analyzers/cbm-analyzer.ts"), "utf-8");
    const run = source.indexOf("await tools.indexRepository(");
    const stamp = source.lastIndexOf("const timestamp = new Date().toISOString();", run);
    expect(run).toBeGreaterThan(0);
    expect(stamp).toBeGreaterThan(0);
    expect(source.slice(stamp, run)).not.toContain("indexRepository");
  });
});

describe("an index that holds no code (#1345)", () => {
  const EMPTY = { ...META, node_count: 0, edge_count: 0 };

  it("is stale whatever its commit, and says why", async () => {
    const probe = { changedBetween: async () => [], editedSince: async () => [] };
    const judgement = await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp, nodeCount: 0 }, HEAD, probe);
    expect(judgement.state).toBe("stale");
    expect(judgement.reason).toContain("it holds no code");
    // A count left out (older callers) is not judged by it; one with nodes is fresh as before.
    expect((await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp }, HEAD, probe)).state).toBe("fresh");
    expect((await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp, nodeCount: 120 }, HEAD, probe)).state).toBe("fresh");
  });

  it("an index joined from another process's run is stale too, and says so", async () => {
    const probe = { changedBetween: async () => [], editedSince: async () => [] };
    const judgement = await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp, nodeCount: 120, joined: true }, HEAD, probe);
    expect(judgement.state).toBe("stale");
    expect(judgement.reason).toContain("another process's index run");

    await selectCbm();
    await writeIndexMeta({ ...META, joined: true }, rootPath, "cbm");
    const h = harness();
    const status = ok(await createCodebaseIndexHandler(h.deps)({ status: true, rootPath }));
    expect(status.index).toMatchObject({ fresh: false, state: "stale", joined: true });
    // Not skipped as fresh: a run starts, and the child's own check agrees (CbmAnalyzer.status).
    expect(ok(await createCodebaseIndexHandler(h.deps)({ rootPath })).started).toBe(true);
  });

  it("a run that finishes done but joined another process's says the index is still stale, with the next call (#2232)", async () => {
    await selectCbm();
    const h = harness();
    const handler = createCodebaseIndexHandler(h.deps);
    const { job } = ok(await handler({ rootPath }));
    // What the child records when another process indexed the code during both of its attempts.
    await writeIndexMeta({ ...META, joined: true }, rootPath, "cbm");
    await finishIndexJob(rootPath, job.jobId, { result: META });
    h.killAll();

    const polled = ok(await handler({ status: true, rootPath }));
    expect(polled.job.state).toBe("done");
    expect(polled.index).toMatchObject({ state: "stale", joined: true });
    expect(polled.next).toContain("The run is done (job.state done), but the index is still stale");
    expect(polled.next).toContain("call codebase_index with wait: 30 again");
    await expect(requireFreshIndex(rootPath, rootPath, h.deps, "codebase_verify")).rejects.toThrow("once that process is done");
  });

  it("names the analyzer binary dr runs, and says re-indexing would downgrade when it is older (#2396)", async () => {
    const probe = { changedBetween: async () => [], editedSince: async () => [] };
    const index = { indexedCommit: HEAD, indexedAt: META.timestamp, analyzerVersion: "0.13.0" };
    const older = await judgeIndex(index, HEAD, probe, { name: "codebase-memory-mcp", path: "/old/bin/codebase-memory-mcp", version: "0.12.1" });
    expect(older.state).toBe("stale");
    expect(older.analyzerMismatch).toEqual({ indexedWith: "0.13.0", installed: "0.12.1", binary: "/old/bin/codebase-memory-mcp", installedIsOlder: true });
    expect(older.reason).toContain("this dr runs 0.12.1 (/old/bin/codebase-memory-mcp)");
    expect(older.reason).toContain("re-indexing would rebuild it with 0.12.1");
    const suggestions = staleSuggestions(older, "Call codebase_index");
    expect(suggestions[0]).toContain("/old/bin/codebase-memory-mcp");
    expect(suggestions[1]).toBe("Or, to use 0.12.1: Call codebase_index");

    // An upgrade (the index is older): re-indexing is the fix, as before.
    const newer = await judgeIndex({ ...index, analyzerVersion: "0.12.1" }, HEAD, probe, { name: "codebase-memory-mcp", path: "/bin/cbm", version: "0.13.0" });
    expect(newer.analyzerMismatch?.installedIsOlder).toBe(false);
    expect(newer.reason).not.toContain("re-indexing would");
    expect(staleSuggestions(newer, "Call codebase_index")).toEqual(["Call codebase_index"]);

    // Through the tools: the refusal names the binary, codebase_index doesn't tell the agent to re-index.
    await selectCbm();
    await writeIndexMeta({ ...META, analyzer_version: "0.13.0" }, rootPath, "cbm");
    const h = harness({ analyzerBinary: async () => ({ name: "codebase-memory-mcp", path: "/old/bin/codebase-memory-mcp", version: "0.12.1" }) });
    await expect(requireFreshIndex(rootPath, rootPath, h.deps, "codebase_query")).rejects.toThrow("/old/bin/codebase-memory-mcp");
    const status = ok(await createCodebaseIndexHandler(h.deps)({ status: true, rootPath }));
    expect(status.index.analyzerMismatch).toMatchObject({ installedIsOlder: true });
    expect(status.next).toContain("make one only if that is the version you mean to use");
    // codebase_extract's index-first doesn't rebuild it with the older analyzer either: it refuses, and starts nothing.
    const { indexFirst } = await import("../../../src/mcp/tools/codebase-index.js");
    const refused = indexFirst({ projectRoot: rootPath, codebaseRoot: rootPath }, h.deps, { tool: "codebase_extract", deadline: Date.now() + 2000 });
    await expect(refused).rejects.toThrow("doesn't index first here");
    expect(h.spawns).toHaveLength(0);
  });

  it("doesn't count changes to files .cbmignore leaves out, unless .cbmignore itself changed (#2239)", async () => {
    const ignored = async (files: readonly string[]) => new Set(files.filter((f) => f.startsWith("scripts/")));
    const probe = { changedBetween: async () => ["scripts/bench.py", "README.md"], editedSince: async () => ["scripts/carry.py"], ignored };
    const judged = await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp }, NEW_HEAD, probe);
    expect(judged.state).toBe("fresh");
    expect(judged.ignoredChanges).toEqual(["scripts/bench.py", "scripts/carry.py"]);
    expect(judged.reason).toContain(".cbmignore leaves out the ones that changed: scripts/bench.py");

    // A commit that changed .cbmignore changes what the index holds: its lines don't excuse anything.
    const changedIgnore = await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp }, NEW_HEAD, {
      ...probe,
      changedBetween: async () => ["scripts/bench.py", ".cbmignore"],
    });
    expect(changedIgnore.state).toBe("stale");
    expect(changedIgnore.committedSince).toEqual(["scripts/bench.py"]);

    // .cbmignore written after the index (uncommitted, or hidden from git): its lines excuse nothing either.
    const editedIgnore = await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp }, NEW_HEAD, {
      ...probe,
      ignoreFileWrittenSince: async () => true,
    });
    expect(editedIgnore.state).toBe("stale");
    expect(editedIgnore.committedSince).toEqual(["scripts/bench.py"]);

    // A file the index read uncommitted and that was reverted since is still left out when .cbmignore leaves it out.
    const reverted = await judgeIndex({ indexedCommit: HEAD, indexedAt: META.timestamp }, HEAD, {
      changedBetween: async () => [],
      editedSince: async () => [],
      readThenCommitted: async () => ({ same: [], changed: ["scripts/bench.py"] }),
      ignored,
    });
    expect(reverted.state).toBe("fresh");
    expect(reverted.changedSinceRead).toBeUndefined();
    expect(reverted.ignoredChanges).toEqual(["scripts/bench.py"]);
  });

  it("never reads fresh: codebase_index re-indexes it at the same HEAD, and the tools refuse it", async () => {
    await selectCbm();
    await writeIndexMeta(EMPTY, rootPath, "cbm");
    const h = harness();

    const status = ok(await createCodebaseIndexHandler(h.deps)({ status: true, rootPath }));
    expect(status.index).toMatchObject({ indexed: true, fresh: false, state: "stale", nodeCount: 0 });
    expect(status.index.reason).toContain("holds no code");
    expect(status.next).toContain("holds no code");
    expect(status.next).toContain("codebase_index with wait: 30");

    await expect(requireFreshIndex(rootPath, rootPath, h.deps, "codebase_extract")).rejects.toThrow("The index is stale: it holds no code");
    const verify = fail(await createCodebaseVerifyHandler(h.deps)({ rootPath }));
    expect(verify.error).toContain("holds no code");

    // Not skipped as fresh: a run starts, and the child's own check (CbmAnalyzer.status) agrees.
    const run = ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    expect(run.started).toBe(true);
  });

  it("the background run's own freshness check doesn't skip an empty index (CbmAnalyzer.status)", async () => {
    const { CbmAnalyzer } = await import("../../../src/analyzers/cbm-analyzer.js");
    const { MappingLoader } = await import("../../../src/analyzers/mapping-loader.js");
    git(rootPath, "init", "-q");
    await writeFile(join(rootPath, "a.ts"), "export const a = 1;\n");
    git(rootPath, "add", "-A");
    git(rootPath, "commit", "-qm", "init");
    const head = git(rootPath, "rev-parse", "HEAD");
    const analyzer = new CbmAnalyzer(await MappingLoader.load("cbm"));
    (analyzer as any).detect = async () => ({ installed: true, binary_path: "/bin/cbm" });

    await writeIndexMeta({ ...EMPTY, git_head: head }, rootPath, "cbm");
    expect((await analyzer.status(rootPath)).fresh).toBe(false);
    await writeIndexMeta({ ...META, git_head: head, joined: true }, rootPath, "cbm");
    expect((await analyzer.status(rootPath)).fresh).toBe(false);
    await writeIndexMeta({ ...META, git_head: head }, rootPath, "cbm");
    expect((await analyzer.status(rootPath)).fresh).toBe(true);
  });
});

describe("a recorded index the analyzer no longer holds (#2812)", () => {
  /** A harness whose analyzer answers `holdsIndex` as given, with a record of a fresh index. */
  async function recorded(holdsIndex: () => Promise<boolean>) {
    await selectCbm();
    await writeIndexMeta(META, rootPath, "cbm");
    const h = harness();
    const base = await h.deps.getAnalyzer("cbm");
    h.deps.getAnalyzer = async () => ({ ...base!, holdsIndex });
    return h;
  }

  it("codebase_index indexes again and says why, instead of calling the index fresh", async () => {
    const h = await recorded(async () => false);
    const result = ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    expect(result.started).toBe(true);
    expect(result.message).toContain("holds no index of this project");
    expect(h.spawns).toHaveLength(1);
    expect(await readIndexMeta(rootPath, "cbm")).toBeNull();
  });

  it("a status call says the code is not indexed, why, and the next call, and changes nothing", async () => {
    const h = await recorded(async () => false);
    const result = ok(await createCodebaseIndexHandler(h.deps)({ status: true, rootPath }));
    expect(result.index).toEqual({ indexed: false, fresh: false, reason: expect.stringContaining("holds no index") });
    expect(result.next).toContain("codebase_index");
    expect(h.spawns).toHaveLength(0);
    expect(await readIndexMeta(rootPath, "cbm")).not.toBeNull();
  });

  it("says it couldn't ask, never fresh, when the analyzer can't be asked", async () => {
    const h = await recorded(async () => {
      throw new Error("MCP server did not start");
    });
    const status = ok(await createCodebaseIndexHandler(h.deps)({ status: true, rootPath }));
    expect(status.index).toMatchObject({ fresh: false, state: "unknown", reason: expect.stringContaining("MCP server did not start") });
    const run = await createCodebaseIndexHandler(h.deps)({ rootPath });
    expect(run.isError).toBe(true);
    expect(JSON.stringify(run.content)).toContain("MCP server did not start");
    expect(await readIndexMeta(rootPath, "cbm")).not.toBeNull();
  });

  it("indexFirst indexes again, however fresh the record reads", async () => {
    const h = await recorded(async () => false);
    const { indexFirst } = await import("../../../src/mcp/tools/codebase-index.js");
    // The fake run never finishes: the call runs out of its wait, saying why it started one.
    await expect(
      indexFirst({ projectRoot: rootPath, codebaseRoot: rootPath }, h.deps, { tool: "codebase_extract", deadline: Date.now() + 200 })
    ).rejects.toThrow("The code was not indexed (the analyzer holds no index of this project");
    expect(h.spawns).toHaveLength(1);
    expect(await readIndexMeta(rootPath, "cbm")).toBeNull();
  });

  it("asks once, and only of an index the rule would call fresh", async () => {
    let asked = 0;
    const h = await recorded(async () => (asked++, true));
    expect(ok(await createCodebaseIndexHandler(h.deps)({ rootPath })).message).toContain("The index is fresh");
    expect(asked).toBe(1);
    expect(ok(await createCodebaseIndexHandler(h.deps)({ status: true, rootPath })).index).toMatchObject({ fresh: true });
    expect(asked).toBe(2);
    await rm(join(rootPath, ".dr", "analyzers", "cbm", "index-meta.json"));
    ok(await createCodebaseIndexHandler(h.deps)({ status: true, rootPath }));
    expect(asked).toBe(2);
  });
});

describe(".cbmignore stays out of the tree (#1300)", () => {
  async function repo(): Promise<void> {
    git(rootPath, "init", "-q");
    await mkdir(join(rootPath, "src"), { recursive: true });
    await writeFile(join(rootPath, "src", "app.ts"), "export const app = 1;\n");
    await writeFile(join(rootPath, ".gitignore"), ".dr/\n");
    git(rootPath, "add", "-A");
    git(rootPath, "commit", "-qm", "init");
  }
  const status = () => git(rootPath, "status", "--porcelain", "--untracked-files=all");

  it("writes DR's .cbmignore hidden from git: ignoreFile says nothing needs committing, and the tree is unchanged", async () => {
    await repo();
    await selectCbm();
    const h = harness();
    const first = ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    expect(first.ignoreFile).toMatchObject({
      path: join(rootPath, ".cbmignore"),
      created: true,
      added: ["/documentation-robotics/", "/.dr/"],
      excludedBy: join(rootPath, ".git", "info", "exclude"),
    });
    expect(first.ignoreFile.note).toContain("nothing to commit");
    expect(first.ignoreFile.note).not.toContain("Commit the file");
    expect(status()).toBe("");
    h.killAll();

    const again = ok(await createCodebaseIndexHandler(h.deps)({ rootPath, force: true }));
    expect(again.ignoreFile).toBeUndefined();
  });

  it("leaves a .cbmignore the developer tracks alone, and lists what it lacks for the developer", async () => {
    await repo();
    await writeFile(join(rootPath, ".cbmignore"), "fixtures/\n");
    git(rootPath, "add", ".cbmignore");
    git(rootPath, "commit", "-qm", "fixtures");
    await selectCbm();
    const h = harness();
    const result = ok(await createCodebaseIndexHandler(h.deps)({ rootPath }));
    expect(result.ignoreFile).toMatchObject({ path: join(rootPath, ".cbmignore"), missing: ["/documentation-robotics/", "/.dr/"] });
    expect(result.ignoreFile.note).toContain("add these lines to it and commit it");
    expect(await readFile(join(rootPath, ".cbmignore"), "utf-8")).toBe("fixtures/\n");
    expect(status()).toBe("");
  });
});
