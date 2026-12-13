/**
 * project_status answers sized for the agent (#2033): a root with no model counts the checkouts
 * registered under it, names the nearest few once and pages the rest (#1980, #1996); a checkout is
 * labelled by its real branch, not by the registry key `main` (#1998).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectStatus, projectStatusList } from "../../../src/mcp/tools/project-status.js";
import { McpSessionRoot, runInMcpSession, type SessionCheckoutResolver } from "../../../src/mcp/project-root.js";

let workspace: string;
let savedFarmEnv: { xdg?: string; farm?: string };

beforeEach(async () => {
  workspace = join(tmpdir(), `dr-status-size-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(workspace, { recursive: true });
  // The checkout section reads the farm in use: never the developer's own user farm.
  savedFarmEnv = { xdg: process.env.XDG_CONFIG_HOME, farm: process.env.DR_FARM_PATH };
  process.env.XDG_CONFIG_HOME = join(workspace, ".xdg");
  delete process.env.DR_FARM_PATH;
});

afterEach(async () => {
  if (savedFarmEnv.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedFarmEnv.xdg;
  if (savedFarmEnv.farm !== undefined) process.env.DR_FARM_PATH = savedFarmEnv.farm;
  await rm(workspace, { recursive: true, force: true });
});

/** A session whose registry has `count` checkouts under the workspace, and whose working directory is in one of them. */
function inWorkspace<T>(count: number, cwdIndex: number, fn: () => Promise<T>): Promise<T> {
  const checkouts = Array.from({ length: count }, (_, i) => join(workspace, `repo${String(i).padStart(3, "0")}`));
  const resolver: SessionCheckoutResolver = {
    resolve: async () => null,
    checkoutsUnder: async () => checkouts,
  };
  const session = new McpSessionRoot({ resolver, callerCwd: checkouts[cwdIndex] ? join(checkouts[cwdIndex], "cli") : workspace });
  return runInMcpSession(session, fn);
}

describe("project_status for a root with no model (#1980, #1996)", () => {
  it("names the nearest few checkouts once, counts the rest, and points at list: checkouts", async () => {
    const data = await inWorkspace(300, 7, () => projectStatus({ rootPath: workspace }));

    expect(data.model.status).toBe("absent");
    expect((data.model as { registeredCheckouts: number }).registeredCheckouts).toBe(300);
    const fix = (data.model as { fix: string }).fix;
    // The checkout the session works in is named first; the other 297 are a count.
    expect(fix).toContain(join(workspace, "repo007"));
    expect(fix).toContain("297 more are registered");
    expect(fix.match(new RegExp(`${workspace}/repo`, "g"))?.length).toBe(3);

    // The next step points at the list instead of repeating it.
    expect(data.nextStep.summary.startsWith("Pass rootPath with the checkout you are working in")).toBe(true);
    expect(data.nextStep.summary).toContain("300 registered");
    expect(data.nextStep.summary).toContain('list: "checkouts"');
    expect(data.nextStep.summary).not.toContain("repo007");
    expect(data.nextStep.tool).toBeNull();

    // Each checkout path appears once in the whole answer, and the answer stays small.
    const text = JSON.stringify(data);
    expect(text.match(new RegExp(`${workspace}/repo007`, "g"))?.length).toBe(1);
    expect(text.length).toBeLessThan(6000);
  });

  it("pages every registered checkout with list: checkouts, nearest the working directory first", async () => {
    const first = await inWorkspace(300, 42, () => projectStatusList({ rootPath: workspace, list: "checkouts", limit: 5 }));
    expect(first.list).toBe("checkouts");
    expect(first.page).toEqual({ total: 300, returned: 5, offset: 0, nextOffset: 5 });
    expect(first.items[0]).toBe(join(workspace, "repo042"));
    expect(first.more).toContain('list: "checkouts", offset: 5, limit: 5');

    const rest = await inWorkspace(300, 42, () => projectStatusList({ rootPath: workspace, list: "checkouts", limit: 500 }));
    expect(rest.items).toHaveLength(300);
    expect(new Set(rest.items).size).toBe(300);
    expect(rest.more).toBeUndefined();
  });

  it("returns an empty page, not an error, for an offset past the end", async () => {
    const past = await inWorkspace(10, 0, () => projectStatusList({ rootPath: workspace, list: "checkouts", offset: 50 }));
    expect(past.items).toEqual([]);
    expect(past.page.total).toBe(10);
    expect(past.page.returned).toBe(0);
    expect(past.more).toBeUndefined();
  });

  it("says so when no checkout with a model is registered under the root", async () => {
    const none = await inWorkspace(0, 0, () => projectStatusList({ rootPath: workspace, list: "checkouts" }));
    expect(none.items).toEqual([]);
    expect(none.page).toEqual({ total: 0, returned: 0, offset: 0 });
    expect(none.note).toContain(`No registered checkout with a model is under ${workspace}`);
  });
});
