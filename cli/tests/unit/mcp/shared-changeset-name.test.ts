/**
 * A changeset name two changesets share (#2738): two branches that each made a changeset of one name,
 * merged. Every tool that acts on a changeset by name refuses it with each one's id and status, and
 * changes nothing; an id always works, the active changeset's included.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { createCodebaseExtractHandler } from "../../../src/mcp/tools/codebase-extract.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";

const callbacks = new Map<string, (args: Record<string, unknown>) => Promise<any>>();
new McpToolRegistry().registerAll({
  registerTool: (name: string, _config: unknown, callback: (args: Record<string, unknown>) => Promise<any>) => callbacks.set(name, callback),
} as any);

let rootPath: string;
/** The two changesets named "same": the one made on main, and the one merged in from the other branch. */
let ours: string;
let theirs: string;

async function call(tool: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string; [key: string]: any }> {
  const result = await callbacks.get(tool)!({ ...args, rootPath });
  const text = result.content[0].text;
  return { isError: result.isError === true, text, ...(text.startsWith("{") ? JSON.parse(text) : {}) };
}
async function ok(tool: string, args: Record<string, unknown> = {}) {
  const answer = await call(tool, args);
  if (answer.isError) throw new Error(`${tool}: ${answer.text}`);
  return answer;
}

const git = (...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: rootPath, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
};
const commit = (message: string) => {
  git("add", "-A");
  git("commit", "-q", "-m", message);
};

const BASE = "motivation.goal.base-goal";
const goal = (name: string) => ({ layer: "motivation", type: "goal", name, attributes: { priority: "high" } });

/** A staged changeset staging one goal of its own, left inactive; returns its id. */
async function plan(name: string, element: string): Promise<string> {
  const { id } = await ok("changeset_create", { name, intent: `Adds ${element}` });
  await ok("model_add", goal(element));
  await ok("changeset_deactivate");
  return id;
}

const changesetsDir = () => join(rootPath, "documentation-robotics", "changesets");
/** Every changeset file, with its content: what a refused call must leave as it was. */
async function onDisk(): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(changesetsDir(), { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) files[join(entry.parentPath, entry.name)] = await readFile(join(entry.parentPath, entry.name), "utf-8");
  }
  return files;
}

const landed = async () =>
  (await readdir(join(rootPath, "documentation-robotics", "model", "landings"))).filter((f) => f.includes("-committed-"));

/** The refusal names both changesets with their status. */
function expectRefused(tool: string, answer: { isError: boolean; text: string }): void {
  expect([tool, answer.isError]).toEqual([tool, true]);
  expect(answer.text).toContain("More than one changeset is named 'same'");
  expect(answer.text).toContain(`${ours} (staged)`);
  expect(answer.text).toContain(`${theirs} (staged)`);
}

beforeEach(async () => {
  clearModelCache();
  rootPath = await mkdtemp(join(tmpdir(), "dr-shared-name-"));
  git("init", "-q", "-b", "main");
  await writeFile(join(rootPath, ".gitignore"), ".dr/\n");
  await Model.init(rootPath, { name: "Shared name", version: "0.1.0" });
  await ok("model_add", goal("base-goal"));
  commit("base");

  git("checkout", "-q", "-b", "other");
  clearModelCache();
  theirs = await plan("same", "from-other");
  commit("other");

  git("checkout", "-q", "main");
  clearModelCache();
  ours = await plan("same", "from-main");
  commit("main");
  git("merge", "-q", "--no-edit", "other");
  clearModelCache();
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("a changeset name two changesets share", () => {
  it("discards nothing by that name, and by id the right one", async () => {
    const before = await onDisk();
    expectRefused("changeset_discard", await call("changeset_discard", { changeset: "same", confirm: true }));
    expect(await onDisk()).toEqual(before);

    await ok("changeset_discard", { changeset: theirs, confirm: true });

    expect(existsSync(join(changesetsDir(), theirs))).toBe(false);
    expect(existsSync(join(changesetsDir(), ours))).toBe(true);
    // Shared no longer: the name works again, and means the one that is left.
    expect((await ok("changeset_show", { changeset: "same" })).text).toContain("from-main");
  });

  it("is refused by every tool that acts on a changeset by name, which changes nothing", async () => {
    await plan("solo", "solo-goal");
    const before = await onDisk();
    const calls: Array<[string, Record<string, unknown>]> = [
      ["changeset_show", { changeset: "same" }],
      ["changeset_brief", { changeset: "same" }],
      ["changeset_impact", { changeset: "same" }],
      ["changeset_activate", { changeset: "same" }],
      ["changeset_update", { changeset: "same", name: "renamed" }],
      ["changeset_update", { changeset: "solo", dependsOn: ["same"] }],
      ["changeset_unstage", { changeset: "same", elementId: "motivation.goal.from-main" }],
      ["changeset_commit_preview", { changeset: "same" }],
      ["changeset_commit", { changeset: "same" }],
      // Refused before the first of the call lands.
      ["changeset_commit", { changesets: ["solo", "same"] }],
      ["changeset_overlaps", { changesets: ["solo", "same"] }],
      ["changeset_verify", { changeset: "same", against: "base" }],
      ["changeset_verify", { changeset: "solo", against: "same" }],
      ["changeset_adopt_source_references", { changeset: "same", against: "solo" }],
      ["changeset_adopt_unplanned", { changeset: "same", against: "solo" }],
      ["model_validate", { changeset: "same" }],
      ["model_trace", { id: BASE, changeset: "same" }],
      ["model_add", { ...goal("written"), changeset: "same" }],
      ["annotation_list", { changeset: "same" }],
    ];
    for (const [tool, args] of calls) {
      expectRefused(tool, await call(tool, args));
    }
    expect(await onDisk()).toEqual(before);
    expect((await new StagingAreaManager(rootPath).getActiveId()) ?? null).toBeNull();
  });

  it("is refused by the manager's own operations, and `load` still answers that the name is taken", async () => {
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    const before = await onDisk();
    for (const act of [
      () => manager.discard("same"),
      () => manager.delete("same"),
      () => manager.setActive("same"),
      () => manager.revert("same"),
      () => manager.update("same", { name: "renamed" }),
    ]) {
      await expect(act()).rejects.toThrow("More than one changeset is named 'same'");
    }
    expect(await onDisk()).toEqual(before);
    expect((await manager.load("same"))?.name).toBe("same");
    expect((await manager.resolve(ours))?.id).toBe(ours);
    expect(await manager.resolve("no-such")).toBeNull();
    expect((await call("changeset_create", { name: "same", intent: "A third" })).isError).toBe(true);
  });

  it("finds the active changeset by id, and takes the id of either everywhere", async () => {
    await ok("changeset_activate", { changeset: theirs });
    await ok("model_add", goal("written-to-theirs"));

    const shown = await ok("changeset_show");
    expect(shown.text).toContain("written-to-theirs");
    expect(shown.text).not.toContain("from-main");
    for (const tool of ["changeset_brief", "changeset_impact", "changeset_commit_preview", "model_validate"]) {
      await ok(tool, tool === "model_validate" ? { changeset: theirs } : {});
    }
    await ok("changeset_unstage", { elementId: "motivation.goal.written-to-theirs" });

    await ok("changeset_commit", { changeset: ours });
    expect((await new StagingAreaManager(rootPath).resolve(ours))?.status).toBe("committed");
    expect((await new StagingAreaManager(rootPath).resolve(theirs))?.status).toBe("staged");
    expect((await new StagingAreaManager(rootPath).getActiveId()) ?? null).toBe(theirs);
  });

  it("tells the two apart in changeset_overlaps, by their ids", async () => {
    const answer = await ok("changeset_overlaps", { detail: "full" });

    expect(answer.text).toContain(`same (${ours})`);
    expect(answer.text).toContain(`same (${theirs})`);
    // The label is not a name a tool takes: the next step says to pass the id.
    expect(answer.next).toContain("Pass the id, not the label");
    await ok("changeset_commit", { changesets: [ours, theirs] });
  });

  it("keeps both landing records when the two land", async () => {
    const first = await ok("changeset_commit", { changeset: ours });
    expect(first.text).not.toContain("no landing record was removed");
    const second = await ok("changeset_commit", { changeset: theirs });
    // It can't tell whose the other record is: it names it, for the agent to check.
    expect(second.text).toContain("no landing record was removed");
    expect(second.text).toContain("-committed-same.yaml");

    expect(second.text).not.toContain("removed the plan's earlier landing record");
    expect(await landed()).toHaveLength(2);
  });

  it("keeps the landing record of an earlier changeset of the name, since removed", async () => {
    for (const element of ["first-solo", "second-solo"]) {
      const id = await plan("solo", element);
      await ok("changeset_commit", { changeset: id });
      await new StagingAreaManager(rootPath, await Model.load(rootPath)).delete(id);
      clearModelCache();
    }

    expect(await landed()).toHaveLength(2);
  });

  it("is suggested by id where a changeset that depends on one is refused", async () => {
    await plan("dependant", "dependant-goal");
    await ok("changeset_update", { changeset: "dependant", dependsOn: [ours] });

    const refused = await call("changeset_commit", { changeset: "dependant" });

    expect(refused.isError).toBe(true);
    expect(refused.suggestions[0]).toContain(`changesets: ["${ours}", "dependant"]`);
  });

  it("is refused by codebase_extract, as the changeset to read into and as the plan", async () => {
    const extract = createCodebaseExtractHandler({
      getAnalyzer: async () => ({ name: "cbm", detect: async () => ({ installed: true, binary_path: "/bin/cbm" }) }),
      discover: async () => ({ found: [], selected: "cbm" }),
      gitHead: () => "1".repeat(40),
      codeChanges: async () => ({ base: "abc123", changed: new Set<string>(), deleted: new Map() }),
    } as unknown as CodebaseToolDeps);
    await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
    await writeIndexMeta({ git_head: "1".repeat(40), timestamp: new Date().toISOString(), node_count: 1, edge_count: 0 }, rootPath, "cbm");
    const before = await onDisk();

    for (const args of [{ changeset: "same" }, { plan: "same" }]) {
      const answer = await extract({ rootPath, since: "main", ...args });
      expectRefused("codebase_extract", { isError: answer.isError === true, text: (answer.content[0] as { text: string }).text });
    }
    expect(await onDisk()).toEqual(before);
  });
});
