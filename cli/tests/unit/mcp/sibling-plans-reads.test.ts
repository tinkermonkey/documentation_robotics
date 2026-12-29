/**
 * What listing the sibling plans costs (#2549), in reads and git calls rather than seconds: git is
 * asked the same number of times however many checkouts hold plans, and a metadata.yaml is read
 * again only when its file changed.
 */

import { afterEach, beforeEach, describe, expect, it as bunIt, mock, spyOn } from "bun:test";
import * as childProcess from "child_process";
import * as fsp from "fs/promises";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { landedByBranches } from "../../../src/core/sibling-plans.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { collectSiblingPlans } from "../../../src/mcp/tools/sibling-plans.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { centralFarm, git, type CentralFarm, FARM_TEST_TIMEOUT_MS } from "./central-farm-fixture.js";

const it = (name: string, run: () => unknown) => bunIt(name, run as () => Promise<unknown>, FARM_TEST_TIMEOUT_MS);

let farm: CentralFarm;

beforeEach(async () => {
  clearModelCache();
  farm = await centralFarm("Sibling Plan Reads");
  await farm.register();
}, FARM_TEST_TIMEOUT_MS);

afterEach(async () => {
  mock.restore();
  clearModelCache();
  await farm.cleanup();
}, FARM_TEST_TIMEOUT_MS);

/** A worktree on its own branch with a staged plan of that name. */
async function worktreeWithPlan(name: string): Promise<string> {
  const dir = await farm.addWorktree(name);
  await new StagedChangesetStorage(dir).create(`changeset-${name}`, `plan-${name}`, `The ${name} plan.`, "snapshot");
  return dir;
}

/** The branch commits work after its plan was staged, and main takes it in: the plan landed with its branch (#2024). */
function buildAndMerge(dir: string, name: string): void {
  git(dir, "commit", "-q", "--allow-empty", "-m", `build ${name}`);
  git(farm.project, "merge", "-q", "--no-ff", "-m", `merge ${name}`, `branch-${name}`);
}

/** One listing from the main checkout, with the git subcommands it ran and the metadata.yaml files it read. */
async function listing() {
  const gitCalls: string[] = [];
  const metadataReads: string[] = [];
  const real = { spawnSync: childProcess.spawnSync, execFile: childProcess.execFile, readFile: fsp.readFile };
  const subcommand = (args: string[]) => args.find((a) => a !== "-c" && !a.includes("=")) ?? "";
  spyOn(childProcess, "spawnSync").mockImplementation(((command: string, args: string[], options: unknown) => {
    if (command === "git") gitCalls.push(subcommand(args));
    return (real.spawnSync as any)(command, args, options);
  }) as any);
  spyOn(childProcess, "execFile").mockImplementation(((command: string, args: string[], ...rest: unknown[]) => {
    if (command === "git") gitCalls.push(subcommand(args));
    return (real.execFile as any)(command, args, ...rest);
  }) as any);
  spyOn(fsp, "readFile").mockImplementation(((file: unknown, ...rest: unknown[]) => {
    if (String(file).endsWith("metadata.yaml")) metadataReads.push(String(file));
    return (real.readFile as any)(file, ...rest);
  }) as any);
  try {
    const section = await collectSiblingPlans(farm.project, { openRegistry: farm.openRegistry } as any);
    return { plans: section.plans ?? [], gitCalls: gitCalls.sort(), metadataReads };
  } finally {
    mock.restore();
  }
}

describe("#2549: what listing the sibling plans costs", () => {
  it("asks git the same number of times for two merged branches as for five, and still says each landed", async () => {
    for (const name of ["one", "two"]) buildAndMerge(await worktreeWithPlan(name), name);
    const two = await listing();

    for (const name of ["three", "four", "five"]) buildAndMerge(await worktreeWithPlan(name), name);
    const five = await listing();

    expect(two.plans.map((p) => Boolean(p.landed))).toEqual([true, true]);
    expect(five.plans).toHaveLength(5);
    for (const plan of five.plans) expect(plan.landed).toContain(`its branch "branch-${plan.checkout}" is merged into main`);
    // The spies saw the calls, so equal counts mean something.
    expect(two.gitCalls).toContain("for-each-ref");
    expect(five.gitCalls).toEqual(two.gitCalls);
  });

  it("tells a merged branch from one that was not, in the same listing", async () => {
    buildAndMerge(await worktreeWithPlan("merged"), "merged");
    const open = await worktreeWithPlan("open");
    git(open, "commit", "-q", "--allow-empty", "-m", "build open, not merged");
    // At the base with no commit of its own: an ancestor of main, but nothing was built on it.
    await worktreeWithPlan("untouched");

    const { plans } = await listing();

    expect(Object.fromEntries(plans.map((p) => [p.checkout, Boolean(p.landed)]))).toEqual({
      merged: true,
      open: false,
      untouched: false,
    });
  });

  it("says a plan whose folder is outside the repository landed, without losing the others", async () => {
    for (const name of ["inside", "outside"]) buildAndMerge(await worktreeWithPlan(name), name);
    const candidate = (name: string, planFolder: string) => ({
      plan: { id: `changeset-${name}`, name, checkout: name, path: farm.project, branch: `branch-${name}`, created: new Date(0).toISOString(), active: false },
      planFolder,
    });
    const inside = candidate("inside", "documentation-robotics/changesets/changeset-inside");
    const outside = candidate("outside", "../elsewhere/documentation-robotics/changesets/changeset-outside");

    const landed = landedByBranches([inside, outside], farm.project, "main");

    expect([landed.has(inside), landed.has(outside)]).toEqual([true, true]);
  });

  it("finds a plan folder the base has under a name git would quote", async () => {
    // Committed composed (NFC) and asked for decomposed (NFD), as a macOS folder name can be.
    const planFolder = 'model "a"/documentation-robotics/changesets/changeset-quoted-\u00e9';
    await mkdir(path.join(farm.project, planFolder), { recursive: true });
    await writeFile(path.join(farm.project, planFolder, "metadata.yaml"), "id: changeset-quoted\n");
    git(farm.project, "add", "-A");
    git(farm.project, "commit", "-q", "-m", "a plan committed to main");
    buildAndMerge(await worktreeWithPlan("quoted"), "quoted");
    const candidate = {
      plan: { id: "changeset-quoted", name: "quoted", checkout: "quoted", path: farm.project, branch: "branch-quoted", created: new Date(0).toISOString(), active: false },
      planFolder: planFolder.normalize("NFD"),
    };

    expect(landedByBranches([candidate], farm.project, "main").size).toBe(0);
  });

  it("keeps the other branches' landings when one branch is deleted while they are read", async () => {
    const dirs = [await worktreeWithPlan("one"), await worktreeWithPlan("two")];
    buildAndMerge(dirs[0], "one");
    buildAndMerge(dirs[1], "two");
    const real = childProcess.spawnSync;
    let deleted = false;
    spyOn(childProcess, "spawnSync").mockImplementation(((command: string, args: string[], options: unknown) => {
      const result = (real as any)(command, args, options);
      if (!deleted && args.includes("for-each-ref")) {
        deleted = true;
        git(dirs[1], "checkout", "-q", "--detach");
        git(farm.project, "branch", "-q", "-D", "branch-two");
      }
      return result;
    }) as any);

    const section = await collectSiblingPlans(farm.project, { openRegistry: farm.openRegistry } as any);

    expect(deleted).toBe(true);
    expect(Object.fromEntries((section.plans ?? []).map((p) => [p.checkout, Boolean(p.landed)]))).toEqual({ one: true, two: false });
  });

  it("reads an unchanged plan's metadata once, and a changed one again", async () => {
    const dirs = [await worktreeWithPlan("one"), await worktreeWithPlan("two")];
    const first = await listing();
    expect(first.metadataReads).toHaveLength(2);

    const second = await listing();
    expect(second.metadataReads).toEqual([]);
    expect(second.plans).toEqual(first.plans);

    // Another process rewrites one plan's metadata where it lies, keeping its size.
    const metadata = path.join(dirs[0], "documentation-robotics", "changesets", "changeset-one", "metadata.yaml");
    await writeFile(metadata, (await fsp.readFile(metadata, "utf-8")).replace("plan-one", "plan-uno"));

    const third = await listing();
    expect(third.metadataReads).toEqual([metadata]);
    expect(third.plans.map((p) => p.name).sort()).toEqual(["plan-two", "plan-uno"]);
  });
});
