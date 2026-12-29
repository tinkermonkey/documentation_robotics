/**
 * A plan landed on a branch, a relayout on main, then a merge (#2349): git's line merge leaves
 * conflicts, and the model merge driver (`dr merge-model`, #2287) merges it by element with none.
 */

import { describe, it, expect, afterEach } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "yaml";
import { Model } from "../../src/core/model.js";
import { relayoutModelFiles } from "../../src/core/model-relayout.js";
import { clearModelCache } from "../../src/mcp/tools/shared.js";
import { changesetCreateHandler } from "../../src/mcp/tools/changeset-lifecycle.js";
import { changesetCommitHandler } from "../../src/mcp/tools/changeset-commit.js";
import { modelAddHandler } from "../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../src/mcp/tools/model-update.js";

const CLI = new URL("../../dist/cli.js", import.meta.url).pathname;
const GOALS = "documentation-robotics/model/01_motivation/goal.yaml";

const root = join(tmpdir(), `dr-merge-relayout-${Date.now()}-${Math.random().toString(36).slice(2)}`);

afterEach(async () => {
  clearModelCache();
  await rm(root, { recursive: true, force: true });
});

function git(...args: string[]) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf-8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

function commit(message: string) {
  git("add", "-A");
  expect(git("commit", "-qm", message).status).toBe(0);
  clearModelCache();
}

async function addGoal(name: string) {
  clearModelCache();
  await modelAddHandler({ layer: "motivation", type: "goal", name, description: `About ${name}`, attributes: { priority: "high" }, rootPath: root });
}

const keys = async () => Object.keys(yaml.parse(await readFile(join(root, GOALS), "utf-8")));

describe("a plan landed on a branch, a relayout on main, then a merge (#2349)", () => {
  it("conflicts by line, and merges clean by element", async () => {
    clearModelCache();
    await mkdir(root, { recursive: true });
    await Model.init(root, { name: "Relayout", version: "0.1.0" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    await writeFile(join(root, ".gitignore"), ".dr/\n");
    const names = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
    for (const name of names) await addGoal(name);
    // As an older dr appended them: not in id order
    const entries = yaml.parse(await readFile(join(root, GOALS), "utf-8"));
    const appended = ["delta", "alpha", "foxtrot", "charlie", "echo", "bravo"].map((name) => `motivation.goal.${name}`);
    await writeFile(join(root, GOALS), yaml.stringify(Object.fromEntries(appended.map((id) => [id, entries[id]])), { lineWidth: 0 }));
    commit("base");

    git("checkout", "-qb", "feature");
    await changesetCreateHandler({ name: "the-plan", rootPath: root });
    clearModelCache();
    for (const name of ["alpha", "charlie", "echo"]) {
      await modelUpdateHandler({ id: `motivation.goal.${name}`, description: "The plan says", rootPath: root });
      clearModelCache();
    }
    await addGoal("zulu");
    clearModelCache();
    const landed = JSON.parse((await changesetCommitHandler({ changeset: "the-plan", rootPath: root })).content[0].text!);
    expect(landed.error).toBeUndefined();
    commit("land");

    git("checkout", "-q", "main");
    expect((await relayoutModelFiles(root)).files.length).toBeGreaterThan(0);
    commit("relayout");
    git("checkout", "-q", "feature");

    // Without the driver, the files conflict
    git("config", "--remove-section", "merge.dr-model");
    const byLine = git("merge", "--no-edit", "main");
    expect(byLine.out).toContain("CONFLICT");
    expect(byLine.status).not.toBe(0);
    git("merge", "--abort");

    git("config", "merge.dr-model.name", "Documentation Robotics model merge");
    git("config", "merge.dr-model.driver", `node ${CLI} merge-model %O %A %B %P`);
    const merged = git("merge", "--no-edit", "main");
    expect(merged.out).not.toContain("CONFLICT");
    expect(merged.status).toBe(0);
    expect((await keys()).sort()).toEqual([...names, "zulu"].map((name) => `motivation.goal.${name}`));
    const model = await Model.load(root, { lazyLoad: false });
    expect((await model.getLayer("motivation"))!.getElement("motivation.goal.alpha")!.description).toBe("The plan says");
  }, 120_000);
});
