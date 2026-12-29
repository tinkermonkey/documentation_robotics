/**
 * What listing the sibling plans costs (#2549), in reads and git calls rather than seconds: git is
 * asked the same number of times however many checkouts hold plans, and a metadata.yaml is read
 * again only when its file changed.
 */

import { afterEach, beforeEach, describe, expect, it as bunIt, mock, spyOn } from "bun:test";
import * as childProcess from "child_process";
import * as fsp from "fs/promises";
import { writeFile } from "node:fs/promises";
import path from "node:path";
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
