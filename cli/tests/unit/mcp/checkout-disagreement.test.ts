/**
 * A session's folders can name different checkouts: the client's roots one, the folder the dr server
 * was started in another (#2341). A call that writes, stages or indexes and names no rootPath is then
 * refused, naming the rootPath values to choose from; a read answers and says which checkout it read.
 * A session whose folders agree is never refused.
 */

import { afterEach, beforeEach, describe, expect, it as bunIt } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, symlink } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DR_MCP_READ_TOOLS } from "../../../src/coding-agents/drbot-mcp.js";
import { BASE_MODEL_WRITE_TOOLS } from "../../../src/mcp/changeset-only.js";
import { McpToolRegistry, registeredTools } from "../../../src/mcp/tool-registry.js";
import { Model } from "../../../src/core/model.js";
import { McpSession } from "../../../src/mcp/mcp-session.js";
import { registryCheckoutResolver } from "../../../src/mcp/project-root.js";
import { resetAutoIndexMemo, setAutoIndexDefaults } from "../../../src/mcp/auto-index.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { centralFarm, git, type CentralFarm, FARM_TEST_TIMEOUT_MS } from "./central-farm-fixture.js";

const it = (name: string, run: () => unknown) => bunIt(name, run as () => Promise<unknown>, FARM_TEST_TIMEOUT_MS);

let farm: CentralFarm;

beforeEach(async () => {
  clearModelCache();
  resetAutoIndexMemo();
  setAutoIndexDefaults({ env: { DR_AUTO_INDEX: "0" } });
  farm = await centralFarm("Disagreement Model");
  await farm.register();
}, FARM_TEST_TIMEOUT_MS);

afterEach(async () => {
  clearModelCache();
  resetAutoIndexMemo();
  setAutoIndexDefaults({});
  await farm.cleanup();
}, FARM_TEST_TIMEOUT_MS);

interface Folders {
  /** What the client answers roots/list with; none when it has no roots. */
  roots?: string[];
  /** The folder the dr server was started in. */
  cwd?: string;
  /** Where the session serves without roots (the default checkout, when it isn't cwd). */
  fallback?: string;
  pin?: string;
  /** False for a server that runs in process, with no project registry. */
  registry?: boolean;
}

/** A session with these folders, and a way to call its tools. */
async function session(folders: Folders) {
  const resolver = folders.registry === false ? undefined : registryCheckoutResolver(await farm.openRegistry(farm.project));
  const mcp = new McpSession({
    ...(resolver ? { resolver } : {}),
    ...(folders.pin ? { pinnedRoot: folders.pin } : {}),
    fallback: folders.fallback ?? folders.cwd ?? farm.project,
    callerCwd: folders.cwd,
    env: {},
  });
  if (folders.roots) await mcp.root.follow(async () => ({ roots: folders.roots!.map((root) => ({ uri: pathToFileURL(root).href })) }));
  const callbacks = new Map<string, (args: Record<string, unknown>) => Promise<any>>();
  const server = { registerTool: (name: string, _c: unknown, cb: any) => void callbacks.set(name, cb), server: { getClientCapabilities: () => ({}) } };
  new McpToolRegistry().registerAll(server as any, { session: mcp });
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = await callbacks.get(name)!(args);
    const text: string = result.content.map((part: { text: string }) => part.text).join("\n");
    const first: string = result.content[0].text;
    return { isError: result.isError === true, text, json: first.startsWith("{") ? JSON.parse(first) : undefined };
  };
}

async function changesetsIn(root: string): Promise<number> {
  const dir = path.join(root, "documentation-robotics", "changesets");
  return existsSync(dir) ? (await readdir(dir)).filter((name) => name.startsWith("changeset-")).length : 0;
}

/** Refused on a write, with nothing written in any of `untouched` and every one of `named` offered as a rootPath. */
async function expectRefused(folders: Folders, named: string[], untouched: string[]) {
  const call = await session(folders);
  for (const [tool, args] of [
    ["changeset_create", { name: "stray" }],
    ["model_add", { layer: "motivation", type: "goal", name: "Stray" }],
    ["codebase_index", {}],
  ] as const) {
    const result = await call(tool, args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain(`${tool} was not run and nothing was written`);
    for (const root of named) expect(result.text).toContain(`rootPath ${root}: `);
  }
  for (const root of untouched) {
    expect(await changesetsIn(root)).toBe(0);
    expect(git(root, "status", "--porcelain")).toBe("");
  }
  return call;
}

describe("a call that writes and names no rootPath (#2341)", () => {
  it("is refused when the server started in the main worktree and the roots name a linked one, and one retry with rootPath runs", async () => {
    const feature = await farm.addWorktree("feature");
    const call = await expectRefused({ roots: [feature], cwd: farm.project }, [feature, farm.project], [feature]);

    const refused = await call("changeset_create", { name: "plan" });
    // What the session knows, never which one is right: a subagent may work in neither.
    expect(refused.text).toContain("Pass rootPath with the checkout you are working in, on this call and on every later call");
    expect(refused.text).toContain("If you work in another checkout");
    expect(refused.text).toContain("worktree feature of project, branch branch-feature, where the client's roots are");
    expect(refused.text).not.toContain("Used worktree");

    expect((await call("changeset_create", { name: "plan", rootPath: feature })).json).toMatchObject({ checkout: "feature", active: true });
    expect(await changesetsIn(feature)).toBe(1);
    expect(await changesetsIn(farm.project)).toBe(0);
    // Not remembered: the next write names it too.
    expect((await call("model_add", { layer: "motivation", type: "goal", name: "Later" })).isError).toBe(true);
  });

  it("is refused when the roots name the main worktree and the server started in a linked one", async () => {
    const feature = await farm.addWorktree("feature");
    await expectRefused({ roots: [farm.project], cwd: feature }, [feature, farm.project], [feature]);
    // With no project registry (a server that runs in process) too.
    await expectRefused({ roots: [farm.project], cwd: feature, registry: false }, [feature, farm.project], [feature]);
  });

  it("is refused when the client's roots are in two checkouts", async () => {
    const feature = await farm.addWorktree("feature");
    const clone = await farm.addClone("other");
    await expectRefused({ roots: [feature, clone] }, [feature, clone], [feature, clone]);
    await expectRefused({ roots: [feature, clone], cwd: feature }, [feature, clone], [feature, clone]);
  });

  it("is refused when the server started above the repositories or in an unregistered one and would serve the default checkout", async () => {
    const feature = await farm.addWorktree("feature");
    const call = await expectRefused({ cwd: farm.farmRoot, fallback: farm.project }, [farm.project, feature], [feature]);
    expect((await call("model_stats")).json.note).toContain(`Read ${farm.project}, the DR process's default`);

    const clone = await farm.addClone("other");
    await expectRefused({ cwd: clone, fallback: farm.project }, [clone, farm.project], [clone]);
  });

  it("names the folder that holds the model when it sits below the top of the checkout", async () => {
    const low = path.join(farm.farmRoot, "low");
    const linked = path.join(farm.farmRoot, "low-linked");
    await mkdir(path.join(low, "backend"), { recursive: true });
    git(low, "init", "-q", "-b", "main");
    await Model.init(path.join(low, "backend"), { name: "Low", version: "0.1.0" });
    git(low, "add", "-A");
    git(low, "commit", "-qm", "model");
    git(low, "worktree", "add", "-q", "-b", "linked", linked);
    await (await farm.openRegistry(farm.project)).registerProject(low, { model: "backend/documentation-robotics/model" });
    const named = [path.join(low, "backend"), path.join(linked, "backend")];
    await expectRefused({ roots: [linked, low], cwd: linked }, named, named);
    const call = await expectRefused({ roots: [linked], cwd: low }, named, named);
    expect((await call("changeset_create", { name: "plan", rootPath: named[1] })).isError).toBe(false);
    expect((await (await session({ roots: [linked], cwd: linked }))("changeset_create", { name: "agree" })).isError).toBe(false);
  });

  it("runs with no refusal and no note when the session's folders agree", async () => {
    const feature = await farm.addWorktree("feature");
    const sub = path.join(feature, "src");
    const docs = path.join(farm.scratch, "docs");
    await mkdir(sub);
    await mkdir(docs);
    const dotfiles = path.join(farm.scratch, "dotfiles");
    const submodule = path.join(feature, "vendor", "lib");
    for (const repo of [dotfiles, submodule]) {
      await mkdir(repo, { recursive: true });
      git(repo, "init", "-q");
    }
    const link = path.join(farm.scratch, "link");
    await symlink(feature, link);
    const agreeing: Folders[] = [
      { roots: [feature], cwd: feature },
      { roots: [feature], cwd: sub },
      { roots: [sub], cwd: feature },
      { roots: [feature, sub], cwd: feature },
      // No roots, or no working directory: nothing to disagree with.
      { cwd: feature },
      { cwd: sub },
      { roots: [feature] },
      { fallback: feature },
      // A server started in no checkout, and a second root with no model, say nothing against the roots.
      { roots: [feature], cwd: "/" },
      { roots: [feature, docs], cwd: feature },
      // Neither does a repository with no model that no project owns: a home folder kept in git, a submodule.
      { roots: [feature], cwd: dotfiles },
      { roots: [feature, dotfiles], cwd: feature },
      { roots: [feature], cwd: submodule },
      { roots: [link], cwd: feature },
      // A workspace folder above the checkouts resolves to the one the session runs in (#1925).
      { roots: [farm.scratch], cwd: feature },
      // The launcher named the checkout.
      { pin: feature, cwd: farm.project },
      { roots: [feature], cwd: feature, registry: false },
      { cwd: sub, registry: false },
    ];
    for (const [index, folders] of agreeing.entries()) {
      const call = await session(folders);
      const made = await call("changeset_create", { name: `plan-${index}` });
      expect({ folders, isError: made.isError }).toEqual({ folders, isError: false });
      expect(await changesetsIn(feature)).toBe(index + 1);
      if (!folders.pin && folders.registry !== false) expect(made.json.note).toBeUndefined();
    }
    expect(await changesetsIn(farm.project)).toBe(0);
  });

  it("leaves reads answering, with a note naming the checkout they read", async () => {
    const feature = await farm.addWorktree("feature");
    const call = await session({ roots: [feature], cwd: farm.project });
    for (const [tool, args] of [
      ["model_stats", {}],
      ["changeset_list", {}],
      ["codebase_index", { status: true }],
    ] as const) {
      const read = await call(tool, args);
      expect(read.isError).toBe(false);
      expect(read.json).toMatchObject({ checkout: "feature" });
      expect(read.json.note).toContain("the one the client's roots are in");
    }
    expect((await call("model_stats", { rootPath: feature })).json.note).toBeUndefined();

    const inProcess = await session({ roots: [feature], cwd: farm.project, registry: false });
    expect((await inProcess("model_stats")).json.note).toContain(`Read ${feature}, where the client's roots are.`);
  });

  it("starts no automatic index from a read when the folders disagree", async () => {
    const feature = await farm.addWorktree("feature");
    const asked: string[] = [];
    // The first thing an automatic index asks of a checkout with no index is its git HEAD.
    setAutoIndexDefaults({ env: {}, log: () => {}, deps: { gitHead: (root: string) => (asked.push(root), null) } as any });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

    await (await session({ roots: [feature], cwd: farm.project }))("model_stats");
    await settle();
    expect(asked).toEqual([]);

    await (await session({ roots: [feature], cwd: feature }))("model_stats");
    for (let i = 0; i < 40 && asked.length === 0; i++) await settle();
    expect(asked).toEqual([feature]);
  });
});

describe("what each tool says it writes (#2341)", () => {
  it("is said by every tool", () => {
    const silent = registeredTools().filter((tool) => typeof tool.writes !== "function").map((tool) => tool.name);
    if (silent.length > 0) {
      throw new Error(
        `${silent.join(", ")}: add a "writes" member to the tool's definition, (args) => boolean: whether a call with those arguments ` +
          "writes, stages or indexes in the checkout. A call that does, and names no rootPath, is refused when the session's folders " +
          "disagree about the checkout. When in doubt, return true (McpToolDefinition in src/mcp/tools/shared.ts)."
      );
    }
  });

  it("agrees with the tools DrBot may only read with, and tells the calls of a tool that does both apart", () => {
    const writes = (name: string, args: Record<string, unknown> = {}) => registeredTools().find((tool) => tool.name === name)!.writes(args as any);
    // On DrBot's list, model_export writes its file under .dr/ unless it is read a page at a time, and
    // changeset_verify notes the verify in the plan's folder (a read-only chat notes nothing).
    for (const name of DR_MCP_READ_TOOLS) expect({ name, writes: writes(name) }).toEqual({ name, writes: ["model_export", "changeset_verify"].includes(name) });
    for (const name of BASE_MODEL_WRITE_TOOLS) expect({ name, writes: writes(name) }).toEqual({ name, writes: true });

    expect(writes("model_export", { format: "markdown", offset: 0 })).toBe(false);
    expect([writes("codebase_index"), writes("codebase_index", { status: true }), writes("codebase_index", { cancelFill: true })]).toEqual([true, false, true]);
    expect([writes("model_validate"), writes("model_validate", { reports: true })]).toEqual([false, true]);
    expect([writes("model_delete", { id: "x" }), writes("model_delete", { id: "x", dryRun: true })]).toEqual([true, false]);
    expect([writes("changeset_adopt_unplanned"), writes("changeset_adopt_unplanned", { confirm: true })]).toEqual([false, true]);
    expect(writes("codebase_extract", { status: true, wait: 30 })).toBe(false);
    expect([{ code: true }, "as-built", { base: true, extracted: true }, { base: true }].map((against) => writes("changeset_verify", { against }))).toEqual([true, true, true, false]);
    expect([writes("project_upgrade"), writes("project_upgrade", { apply: true })]).toEqual([false, true]);
    expect([writes("changeset_merge", { from: "x" }), writes("changeset_merge", { from: "x", stage: true })]).toEqual([false, true]);
    expect([writes("changeset_update", { name: "x" }), writes("changeset_update", { rebaseline: true }), writes("changeset_update", { rebaseline: "preview" })]).toEqual([true, true, false]);
    expect([writes("codebase_tests"), writes("codebase_tests", { acceptLinks: [{ all: true }] })]).toEqual([false, true]);
    expect([writes("tier1_status"), writes("tier1_status", { probe: true })]).toEqual([false, true]);
    expect([
      writes("codebase_extract", { since: "main" }),
      writes("codebase_extract", { since: "main", preview: true }),
      writes("codebase_extract", { list: "suggestedLinks" }),
      writes("codebase_extract", { list: "suggestedLinks", decide: [{ where: {}, as: "none" }] }),
    ]).toEqual([true, false, false, true]);
  });
});
