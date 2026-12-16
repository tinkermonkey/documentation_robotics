/**
 * A merge of main that left git conflict markers in model files (#2240): project_status says so
 * first, with the steps that finish the merge, and a landing is refused with the same steps until
 * then, instead of reading a model with a layer missing.
 */

import { describe, it, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { finishModelMergeSteps, hasConflictMarkers, modelMergeConflicts } from "../../../src/core/model-merge-conflicts.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetCommitHandler } from "../../../src/mcp/tools/changeset-commit.js";
import { projectStatusHandler } from "../../../src/mcp/tools/project-status.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";

const CLI = join(import.meta.dir, "..", "..", "..", "dist", "cli.js");

/** A plan staged in the conflicted repository, then the goal file re-merged by line: only the markers stand in its way. */
async function stageBehindMarkers(rootPath: string): Promise<void> {
  git(rootPath, "checkout", "--theirs", "--", GOALS);
  await changesetCreateHandler({ name: "add-driver", rootPath });
  expect((await modelAddHandler({ layer: "motivation", type: "driver", name: "Merge pressure", attributes: { category: "technical" }, rootPath })).isError).toBeFalsy();
  // The changeset write registered the driver; take it out again so the re-merge is by line here too.
  await rm(join(rootPath, "documentation-robotics", ".gitattributes"), { force: true });
  git(rootPath, "checkout", "-m", "--", GOALS);
  clearModelCache();
}

const parse = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0].text!);
const GOALS = join("documentation-robotics", "model", "01_motivation", "goal.yaml");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
}

/** A repository with a model whose goal file two branches changed differently, merged by line: a conflict. */
async function withConflictedMerge(test: (rootPath: string) => Promise<void>): Promise<void> {
  clearModelCache();
  const rootPath = join(tmpdir(), `dr-merge-conflicts-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  try {
    git(rootPath, "init", "-q", "-b", "main");
    git(rootPath, "config", "user.email", "test@example.com");
    git(rootPath, "config", "user.name", "test");
    await Model.init(rootPath, { name: "Merge conflicts", version: "0.1.0" });
    // No driver in this clone: git merges the model files by line, as a clone without it did.
    await rm(join(rootPath, "documentation-robotics", ".gitattributes"), { force: true });
    const goal = (name: string) => `motivation.goal.${name}:\n  id: ${name}\n  name: ${name}\n`;
    await writeFile(join(rootPath, GOALS), goal("base"));
    git(rootPath, "add", "-A");
    git(rootPath, "commit", "-qm", "base");
    git(rootPath, "checkout", "-qb", "branch");
    await writeFile(join(rootPath, GOALS), goal("base") + goal("ours"));
    git(rootPath, "commit", "-qam", "ours");
    git(rootPath, "checkout", "-q", "main");
    await writeFile(join(rootPath, GOALS), goal("base") + goal("theirs"));
    git(rootPath, "commit", "-qam", "theirs");
    git(rootPath, "checkout", "-q", "branch");
    try {
      git(rootPath, "merge", "main", "-m", "merge main");
    } catch {
      // The conflict is the point
    }
    clearModelCache();
    await test(rootPath);
  } finally {
    clearModelCache();
    await rm(rootPath, { recursive: true, force: true });
  }
}

describe("model files a merge left with conflict markers (#2240)", () => {
  it("counts a file as conflicted only when it has an opening and a closing marker at line starts", () => {
    expect(hasConflictMarkers("<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n")).toBe(true);
    expect(hasConflictMarkers("description: '<<<<<<< not at a line start'\n")).toBe(false);
    expect(hasConflictMarkers("=======\n")).toBe(false);
  });

  it("finds the files, the merge in progress and this clone's driver state", async () => {
    await withConflictedMerge(async (rootPath) => {
      const conflicts = await modelMergeConflicts(rootPath);
      expect(conflicts?.files).toEqual([GOALS]);
      expect(conflicts?.unmerged).toEqual([GOALS]);
      expect(conflicts?.operation).toBe("merge");
      expect(conflicts?.driver).toBe("missing");
      expect(conflicts?.attribute).toBe(false);
    });
  });

  it("says nothing when no model file holds markers", async () => {
    await withConflictedMerge(async (rootPath) => {
      git(rootPath, "checkout", "--theirs", "--", GOALS);
      expect(await modelMergeConflicts(rootPath)).toBeUndefined();
    });
  });

  it("gives the steps: register the driver, re-merge with git checkout -m, finish, then check the landing", () => {
    const steps = finishModelMergeSteps({ files: [GOALS], unmerged: [GOALS], operation: "rebase", driver: "missing", attribute: true, drOnPath: false });
    expect(steps).toContain("project_upgrade with apply: true");
    expect(steps).toContain("dr 0.22.0 or later on the PATH");
    expect(steps).toContain(`git checkout -m -- ${GOALS}`);
    expect(steps).toContain("git rebase --continue");
    expect(steps).toContain("changeset_commit_preview");
    expect(steps).toContain("reland: true");
    expect(steps).toContain("GitHub's merge button");
    // A clone that has the driver and a dr on the PATH is told neither
    const ready = finishModelMergeSteps({ files: [GOALS], unmerged: [GOALS], operation: "merge", driver: "registered", attribute: true, drOnPath: true });
    expect(ready).not.toContain("project_upgrade");
    expect(ready).not.toContain("on the PATH of the shell");
    expect(ready).toContain("git commit");
  });

  it("says markers git no longer holds as unmerged need editing by hand", () => {
    const steps = finishModelMergeSteps({ files: [GOALS], unmerged: [], driver: "registered", attribute: true, drOnPath: true });
    expect(steps).toContain("not unmerged in git");
    expect(steps).not.toContain("git checkout -m");
    expect(steps).toContain("commit the fixed files");
  });

  it("registers the driver when the model's .gitattributes doesn't give the files it, even with the driver in .git/config", () => {
    const steps = finishModelMergeSteps({ files: [GOALS], unmerged: [GOALS], operation: "merge", driver: "registered", attribute: false, drOnPath: true });
    expect(steps).toContain("merge=dr-model");
    expect(steps).toContain("project_upgrade with apply: true");
  });

  it("makes finishing the merge project_status's next step, and doesn't call the file's order a relayout", async () => {
    await withConflictedMerge(async (rootPath) => {
      const status = parse(await projectStatusHandler({ rootPath }));
      expect(status.model.mergeConflicts.files).toEqual([GOALS]);
      expect(status.nextStep.summary).toContain("hold git conflict markers");
      expect(status.nextStep.summary).toContain("git checkout -m");
      expect(status.nextStep.tool).toBe("project_upgrade");
      expect(status.nextStep.args.apply).toBe(true);
      expect(status.model.layout).toBeUndefined();
    });
  });

  it("refuses a landing until the merge is finished, with the same steps", async () => {
    await withConflictedMerge(async (rootPath) => {
      // A plan staged elsewhere in the model, so only the markers stand in its way
      git(rootPath, "checkout", "--theirs", "--", GOALS);
      await changesetCreateHandler({ name: "add-driver", rootPath });
      expect((await modelAddHandler({ layer: "motivation", type: "driver", name: "Merge pressure", attributes: { category: "technical" }, rootPath })).isError).toBeFalsy();
      // The changeset write registered the driver; take it out again so the re-merge is by line here too.
      await rm(join(rootPath, "documentation-robotics", ".gitattributes"), { force: true });
      git(rootPath, "checkout", "-m", "--", GOALS);
      clearModelCache();
      const refused = await changesetCommitHandler({ changeset: "add-driver", rootPath });
      expect(refused.isError).toBe(true);
      const text = refused.content[0].text!;
      expect(text).toContain("Not landing 'add-driver'");
      expect(text).toContain("git checkout -m");
    });
  });
  it("names a layer file that doesn't parse for another reason, whatever the step", async () => {
    await withConflictedMerge(async (rootPath) => {
      git(rootPath, "checkout", "--theirs", "--", GOALS);
      await writeFile(join(rootPath, GOALS), "motivation.goal.broken: [unclosed\n");
      clearModelCache();
      const status = parse(await projectStatusHandler({ rootPath }));
      expect(status.model.mergeConflicts).toBeUndefined();
      expect(status.model.unparsedFiles.map((u: { file: string }) => u.file)).toEqual([GOALS]);
      expect(status.nextStep.summary).toContain(`Also: ${GOALS} doesn't parse`);
    });
  });
  it("refuses a landing with the steps when the manifest holds markers, which the model can't load with", async () => {
    await withConflictedMerge(async (rootPath) => {
      git(rootPath, "checkout", "--theirs", "--", GOALS);
      await changesetCreateHandler({ name: "add-driver", rootPath });
      const manifest = join(rootPath, "documentation-robotics", "model", "manifest.yaml");
      const { readFile } = await import("node:fs/promises");
      await writeFile(manifest, `<<<<<<< ours\n${await readFile(manifest, "utf-8")}=======\nname: other\n>>>>>>> theirs\n`);
      clearModelCache();
      const refused = await changesetCommitHandler({ changeset: "add-driver", rootPath });
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text!).toContain("hold git conflict markers: documentation-robotics/model/manifest.yaml");
    });
  });

  it("refuses the landing the viewer's Apply makes (StagingAreaManager.commit), with the same steps", async () => {
    await withConflictedMerge(async (rootPath) => {
      await stageBehindMarkers(rootPath);
      const model = await Model.load(rootPath, { lazyLoad: false });
      const manager = new StagingAreaManager(model.rootPath, model);
      const target = await manager.load("add-driver");
      await expect(manager.commit(model, target!.id!)).rejects.toThrow(/Not landing 'add-driver'.*git checkout -m/s);
      expect((await manager.load("add-driver"))?.status).toBe("staged");
    });
  });
  it("refuses dr changeset commit with the same steps, before it reads the model", async () => {
    await withConflictedMerge(async (rootPath) => {
      await stageBehindMarkers(rootPath);
      let output = "";
      let failed = false;
      try {
        execFileSync("node", [CLI, "changeset", "commit", "add-driver"], { cwd: rootPath, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, DR_NO_TELEMETRY: "1" } });
      } catch (error) {
        failed = true;
        const e = error as { stdout?: string; stderr?: string };
        output = `${e.stdout ?? ""}${e.stderr ?? ""}`;
      }
      expect(failed).toBe(true);
      expect(output).toContain("Not landing 'add-driver'");
      expect(output).toContain("git checkout -m");
    });
  });
});
