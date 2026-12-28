/**
 * A checkout with a model and no code index (a new git worktree) starts the background index job
 * by itself (#1982, #1978): once, without waiting, never when an index exists or a run is in
 * flight, and a failure is logged and shown in project_status. DR_AUTO_INDEX=0 opts out.
 *
 * The analyzer and the child process are fakes (as in codebase-extract-index-first.test.ts).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { autoIndexEnabled, autoIndexIfMissing, resetAutoIndexMemo, setAutoIndexDefaults } from "../../../src/mcp/auto-index.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { projectStatus } from "../../../src/mcp/tools/project-status.js";
import { createCodebaseIndexHandler } from "../../../src/mcp/tools/codebase-index.js";
import { readIndexJob, type SpawnFn } from "../../../src/analyzers/index-job.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";

const HEAD = "1111111111111111111111111111111111111111";
const ON = {}; // an environment without DR_AUTO_INDEX

let rootPath: string;
let spawns: string[][];
let logs: string[];
let discovery: { selected?: string };

function deps(): CodebaseToolDeps {
  const backend = { name: "cbm", detect: async () => ({ installed: true, binary_path: "/bin/cbm" }) } as unknown as AnalyzerBackend;
  const spawn: SpawnFn = (_command, args) => {
    spawns.push(args);
    return Object.assign(new EventEmitter(), { pid: 62000 + spawns.length, unref() {} }) as any;
  };
  return {
    getAnalyzer: async (name) => (name === "cbm" ? backend : undefined),
    discover: async () => ({ found: [], selected: discovery.selected }),
    spawn,
    drCommand: { command: "/usr/bin/node", args: ["/opt/dr/dist/cli.js"] },
    isAlive: () => true,
    gitHead: () => HEAD,
  };
}

const run = (overrides: Partial<CodebaseToolDeps> = {}, env: NodeJS.ProcessEnv = ON) =>
  autoIndexIfMissing(rootPath, { deps: { ...deps(), ...overrides }, env, log: (m) => logs.push(m) });

beforeEach(async () => {
  clearModelCache();
  resetAutoIndexMemo();
  spawns = [];
  logs = [];
  discovery = { selected: "cbm" };
  const dir = join(tmpdir(), `dr-auto-index-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Auto Index Test Model", version: "0.1.0" });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("automatic indexing of a checkout with no code index (#1982)", () => {
  it("starts the index job once when there is no index, and says so in the log", async () => {
    expect(await run()).toBe("started");
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toContain("index");
    const job = await readIndexJob(rootPath, { isAlive: () => true });
    expect(job?.state).toBe("running");
    expect(logs.join("\n")).toContain("started the background index job");
  });

  it("says what it wrote to .cbmignore, in codebase_index and project_status (#2334)", async () => {
    expect(await run()).toBe("started");
    expect(await readFile(join(rootPath, ".cbmignore"), "utf-8")).toContain("/documentation-robotics/");

    const answer = await createCodebaseIndexHandler(deps())({ status: true, rootPath });
    const text = (answer.content[0] as { text: string }).text;
    expect(JSON.parse(text).ignoreFile).toMatchObject({ path: join(rootPath, ".cbmignore"), created: true });
    const status = await projectStatus({ rootPath });
    expect(status.indexing.ignoreFile).toMatchObject({ added: expect.arrayContaining(["/documentation-robotics/"]) });
    // The next run a caller asks for finds the file complete: its answer still says DR wrote it,
    // beside the job, and the run after that says nothing more.
    const rerun = async () => {
      const result = await createCodebaseIndexHandler({ ...deps(), kill: () => {} })({ rootPath, force: true });
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    const next = await rerun();
    expect(next.started).toBe(true);
    expect(next.ignoreFile).toMatchObject({ created: true });
    expect(next.job.ignoreFile).toBeUndefined();
    expect((await rerun()).ignoreFile).toBeUndefined();
  });

  it("does nothing when an index exists", async () => {
    await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
    await writeIndexMeta({ git_head: HEAD, timestamp: new Date().toISOString(), node_count: 10, edge_count: 20 }, rootPath, "cbm");
    expect(await run()).toBe("indexed");
    expect(spawns).toHaveLength(0);
  });

  it("does nothing when a run is already in flight", async () => {
    expect(await run()).toBe("started");
    resetAutoIndexMemo();
    expect(await run()).toBe("running");
    expect(spawns).toHaveLength(1);
  });

  it("starts one job for concurrent calls", async () => {
    const outcomes = await Promise.all([run(), run(), run(), run()]);
    expect(spawns).toHaveLength(1);
    expect(outcomes.every((o) => o === "started")).toBe(true);
  });

  it("a second process (empty memo) finds the run in flight and starts nothing", async () => {
    expect(await run()).toBe("started");
    resetAutoIndexMemo(); // what another process has
    const outcomes = await Promise.all([run(), run()]);
    expect(outcomes).toEqual(["running", "running"]);
    expect(spawns).toHaveLength(1);
  });

  it("is off with DR_AUTO_INDEX=0 (and false, off, no)", async () => {
    for (const value of ["0", "false", "OFF", "no"]) {
      expect(autoIndexEnabled({ DR_AUTO_INDEX: value })).toBe(false);
      expect(await run({}, { DR_AUTO_INDEX: value })).toBe("disabled");
    }
    expect(autoIndexEnabled({ DR_AUTO_INDEX: "1" })).toBe(true);
    expect(autoIndexEnabled({})).toBe(true);
    expect(spawns).toHaveLength(0);
  });

  it("does nothing where there is no model", async () => {
    const bare = await realpath(await (async () => { const d = join(tmpdir(), `dr-auto-index-bare-${Date.now()}`); await mkdir(d, { recursive: true }); return d; })());
    try {
      expect(await autoIndexIfMissing(bare, { deps: deps(), env: ON, log: (m) => logs.push(m) })).toBe("no-model");
      expect(spawns).toHaveLength(0);
    } finally {
      await rm(bare, { recursive: true, force: true });
    }
  });

  it("a failure to start is logged, never thrown, and shown in project_status", async () => {
    discovery = {}; // no analyzer installed
    expect(await run()).toBe("failed");
    expect(spawns).toHaveLength(0);
    expect(logs.join("\n")).toContain("Automatic indexing could not start");

    clearModelCache();
    const status = await projectStatus({ rootPath });
    expect(status.indexing.status).toBe("failed");
    expect(status.indexing.error).toContain("Automatic indexing could not start");
  });

  it("a checkout with no git HEAD fails visibly instead of starting a run that can't succeed", async () => {
    expect(await run({ gitHead: () => null })).toBe("failed");
    expect(spawns).toHaveLength(0);
    const job = await readIndexJob(rootPath, { isAlive: () => true });
    expect(job?.state).toBe("failed");
    expect(job?.error).toContain("no git HEAD");
  });

  it("does not retry after a failed run on every call: the failure is for the caller to act on", async () => {
    discovery = {};
    expect(await run()).toBe("failed");
    resetAutoIndexMemo();
    discovery = { selected: "cbm" };
    expect(await run()).toBe("previous-run-failed");
    expect(spawns).toHaveLength(0);
  });

  it("the MCP tool dispatch starts it on a tool call, without waiting for it", async () => {
    const callbacks = new Map<string, (args: any) => Promise<any>>();
    new McpToolRegistry().registerAll({ registerTool: (name: string, _c: unknown, cb: any) => void callbacks.set(name, cb) } as any);
    setAutoIndexDefaults({ deps: deps(), env: ON, log: (m) => logs.push(m) });
    try {
      const result = await callbacks.get("project_status")!({ rootPath });
      expect(result.isError).not.toBe(true);
      // The job starts beside the call: wait for it, with a bound.
      for (let i = 0; i < 100 && spawns.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(spawns).toHaveLength(1);
      await callbacks.get("project_status")!({ rootPath });
      expect(spawns).toHaveLength(1);
    } finally {
      setAutoIndexDefaults({});
    }
  });
});
