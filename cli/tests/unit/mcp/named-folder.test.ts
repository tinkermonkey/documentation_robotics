/**
 * A call reads and writes only the folder it names: a rootPath that is not there is refused by name
 * and never walked up into the project around it (#2312), and a worktree of a registered checkout
 * is named with its project, checkout and branch, while an unregistered repository's answers name
 * the command that registers it (#2457).
 */

import { afterEach, beforeEach, describe, expect, it as bunIt } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Model } from "../../../src/core/model.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { McpSession } from "../../../src/mcp/mcp-session.js";
import { registryCheckoutResolver, rootPathRefusal } from "../../../src/mcp/project-root.js";
import { setAutoIndexDefaults } from "../../../src/mcp/auto-index.js";
import { normalizeToolArguments } from "../../../src/mcp/strict-schema.js";
import { collectSiblingPlans } from "../../../src/mcp/tools/sibling-plans.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { findProjectRoot } from "../../../src/utils/project-paths.js";
import { centralFarm, git, type CentralFarm, FARM_TEST_TIMEOUT_MS } from "./central-farm-fixture.js";

const it = (name: string, run: () => unknown) => bunIt(name, run as () => Promise<unknown>, FARM_TEST_TIMEOUT_MS);

let farm: CentralFarm;

beforeEach(async () => {
  clearModelCache();
  setAutoIndexDefaults({ env: { DR_AUTO_INDEX: "0" } });
  farm = await centralFarm("Named Folder Model");
}, FARM_TEST_TIMEOUT_MS);

afterEach(async () => {
  clearModelCache();
  setAutoIndexDefaults({});
  await farm.cleanup();
}, FARM_TEST_TIMEOUT_MS);

/** The registered tools, as a session of the central process serves them when `session` is given. */
function tools(session?: McpSession) {
  const callbacks = new Map<string, (args: Record<string, unknown>) => Promise<any>>();
  const server = { registerTool: (name: string, _c: unknown, cb: any) => void callbacks.set(name, cb), server: { getClientCapabilities: () => ({}) } };
  new McpToolRegistry().registerAll(server as any, session ? { session } : {});
  return async (name: string, args: Record<string, unknown>) => {
    const result = await callbacks.get(name)!(args);
    const text: string = result.content[0].text;
    return { isError: result.isError === true, text, json: text.startsWith("{") ? JSON.parse(text) : undefined };
  };
}

/** A git repository with no model inside the project's folder: a nested clone. */
async function nestedClone(): Promise<string> {
  const dir = path.join(farm.project, "nested");
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

async function modelFiles(root: string): Promise<string> {
  const dir = path.join(root, "documentation-robotics");
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile());
  const texts = await Promise.all(files.map(async (f) => `${f.name}:${await readFile(path.join(f.parentPath, f.name), "utf-8")}`));
  return texts.sort().join("\n");
}

describe("a rootPath that is not a folder (#2312)", () => {
  it("is refused by name, and nothing is read or written in the project above it", async () => {
    const call = tools();
    const missing = path.join(farm.project, ".claude", "worktrees", "removed");
    const before = await modelFiles(farm.project);

    for (const [name, args] of [
      ["model_stats", {}],
      ["model_add", { layer: "motivation", type: "goal", name: "Stray" }],
      ["changeset_create", { name: "stray" }],
      ["codebase_index", {}],
      ["project_status", {}],
    ] as const) {
      const result = await call(name, { ...args, rootPath: missing });
      expect(result.isError).toBe(true);
      expect(result.text).toContain(`rootPath ${missing} does not exist`);
    }

    expect(await modelFiles(farm.project)).toBe(before);
    expect(existsSync(path.join(farm.project, ".claude"))).toBe(false);
  });

  it("refuses a relative path and a file, and takes a folder or no rootPath", async () => {
    expect((await rootPathRefusal("project"))?.message).toContain("must be an absolute path: project");
    const file = path.join(farm.project, "a-file");
    await writeFile(file, "");
    expect((await rootPathRefusal(file))?.message).toContain(`${file} is not a folder`);
    expect((await rootPathRefusal(path.join(file, "below")))?.message).toContain("does not exist");
    expect(await rootPathRefusal(farm.project)).toBeUndefined();
    expect(await rootPathRefusal(undefined)).toBeUndefined();
  });

  it("reads an empty rootPath as none", () => {
    expect(normalizeToolArguments("model_stats", { rootPath: "" }, ["rootPath"]).args).toEqual({});
  });

  it("loads no model from above a folder that is not there", async () => {
    await expect(Model.load(path.join(farm.project, "removed"), { lazyLoad: true })).rejects.toThrow("does not exist");
  });

  it("is not looked up outside its own git checkout, though a folder of the same checkout is", async () => {
    const nested = await nestedClone();
    const sub = path.join(farm.project, "src");
    await mkdir(sub);
    expect(await findProjectRoot(sub, { withinCheckout: true })).toBe(farm.project);
    expect(await findProjectRoot(nested, { withinCheckout: true })).toBeNull();
    expect(await findProjectRoot(path.join(farm.project, "removed"), { withinCheckout: true })).toBeNull();
    // The CLI's own search from its working directory is unchanged.
    expect(await findProjectRoot(nested)).toBe(farm.project);

    const result = await tools()("model_stats", { rootPath: nested });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("No DR model");
  });

  it("is in no registered checkout, even under one's folder", async () => {
    await farm.register();
    const registry = await farm.openRegistry(farm.project);
    expect(await registry.resolvePath(path.join(farm.project, "removed"))).toBeNull();
    expect((await registry.resolvePath(farm.project))?.ref.checkout).toBe("main");
  });
});

describe("a worktree of a registered checkout (#2457)", () => {
  /** A session of a process that opened the farm before the call, as the central process does. */
  async function sessionOverFarm(root: string) {
    const registry = await farm.openRegistry(farm.project);
    await registry.listProjects();
    return new McpSession({ resolver: registryCheckoutResolver(registry), pinnedRoot: root, env: {} });
  }

  it("is named with its project, checkout and branch, registered after the process started or not", async () => {
    const call = tools(await sessionOverFarm(farm.project));
    await farm.register();
    const worktree = await farm.addWorktree("feature");

    const result = await call("model_search", { query: "goal", rootPath: worktree });
    // model_stats has a `project` of its own (the model's name): its answer still names the checkout.
    const stats = await call("model_stats", { rootPath: worktree });

    expect(result.json).toMatchObject({ project: "project", checkout: "feature", branch: "branch-feature" });
    expect(result.json.note).toBeUndefined();
    expect(stats.json).toMatchObject({ checkout: "feature", branch: "branch-feature", project: { name: "Named Folder Model" } });
  });

  it("is named for a call with no rootPath once the session's folder is registered", async () => {
    const worktree = await farm.addWorktree("feature");
    const registry = await farm.openRegistry(farm.project);
    await registry.listProjects();
    // A client with no roots: the session serves its working directory, unregistered at start.
    const session = new McpSession({ resolver: registryCheckoutResolver(registry), fallback: worktree, env: {} });
    expect(await session.checkoutFor(undefined)).toBeNull();

    await farm.register();

    expect(await session.checkoutFor(undefined)).toMatchObject({ project: "project", checkout: "feature" });
  });

  it("in an unregistered repository, the answer names the command that registers the repository", async () => {
    const worktree = await farm.addWorktree("feature");
    // The session's own root is no repository, so nothing has registered the project.
    const call = tools(await sessionOverFarm(farm.scratch));
    const register = `dr farm add project --codebase ${farm.project}`;

    const result = await call("model_search", { query: "goal", rootPath: worktree });

    expect(result.json).toMatchObject({ project: null, checkout: null });
    expect(result.json.note).toContain(register);
    expect(result.json.note).not.toContain(`--codebase ${worktree}`);
  });

  it("and so does the sibling-plan check", async () => {
    const worktree = await farm.addWorktree("feature");

    const plans = await collectSiblingPlans(worktree, { openRegistry: farm.openRegistry });

    expect(plans).toMatchObject({ status: "unavailable" });
    expect((plans as { reason: string }).reason).toContain(`dr farm add project --codebase ${farm.project}`);
  });
});
