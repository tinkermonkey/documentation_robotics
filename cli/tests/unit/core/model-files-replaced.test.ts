/**
 * The model's files are replaced by every writer of them, never rewritten in place (#2869). A hard
 * link to a file keeps its old content after a replacement, and takes the new one after a rewrite.
 */

import { describe, it, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { ensureChangesetMergeRule } from "../../../src/core/git-attributes.js";
import { writeGoal } from "../../helpers/landing-writer.js";

async function withProject<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "dr-replaced-"));
  try {
    await Model.init(root, { name: "Replaced", version: "0.1.0" });
    await writeGoal(root, "first");
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const modelDir = (root: string): string => join(root, "documentation-robotics", "model");
const FILES = ["manifest.yaml", "relationships.yaml", "01_motivation/goal.yaml"];

/** Hard links to the model's files, and what each held when linked. */
async function linked(root: string): Promise<Array<{ file: string; keep: string; text: string }>> {
  await mkdir(join(root, "links"), { recursive: true });
  return Promise.all(
    FILES.map(async (file, i) => {
      const keep = join(root, "links", `${i}-${Math.random().toString(36).slice(2)}`);
      await link(join(modelDir(root), file), keep);
      return { file, keep, text: await readFile(keep, "utf-8") };
    })
  );
}

async function expectReplaced(links: Array<{ file: string; keep: string; text: string }>): Promise<void> {
  for (const { file, keep, text } of links) {
    expect([file, await readFile(keep, "utf-8")]).toEqual([file, text]);
  }
}

describe("the writers of the model's files (#2869)", () => {
  it("replace the manifest, the layer files and relationships.yaml", async () => {
    await withProject(async (root) => {
      const links = await linked(root);
      const model = await Model.load(root, { lazyLoad: false });
      model.manifest.description = "changed";
      await model.saveManifest();
      model.relationships.add({ source: "motivation.goal.first", target: "motivation.goal.second", predicate: "composes" });
      await model.saveRelationships();
      await writeGoal(root, "second");
      await expectReplaced(links);
    });
  });

  it("replace them when a backup is restored", async () => {
    await withProject(async (root) => {
      const model = await Model.load(root, { lazyLoad: false });
      const backup = await model.createBackup("test");
      await writeGoal(root, "second");
      const links = await linked(root);
      await model.restoreFromBackup(backup);
      await expectReplaced(links);
      expect(await readFile(join(modelDir(root), "01_motivation/goal.yaml"), "utf-8")).not.toContain("second");
    });
  });

  it("leave nothing a crash could strand where dr would read it or git would take it", async () => {
    await withProject(async (root) => {
      const stranded = join(modelDir(root), "01_motivation", "goal.yaml.4321.1.tmp");
      await writeFile(stranded, "motivation.goal.half:\n  id: ");
      const model = await Model.load(root, { lazyLoad: false });
      expect(model.unparsedLayerFiles()).toEqual([]);
      expect((await model.getLayer("motivation"))?.listElements().map((e) => e.path)).toEqual(["motivation.goal.first"]);

      await writeFile(join(root, "documentation-robotics", ".gitignore"), "kept-line");
      await ensureChangesetMergeRule(root);
      await ensureChangesetMergeRule(root);
      const rules = await readFile(join(root, "documentation-robotics", ".gitignore"), "utf-8");
      expect(rules.split("\n").filter(Boolean)).toEqual(["kept-line", "*.tmp"]);
      execFileSync("git", ["init", "-q"], { cwd: root });
      const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: root, encoding: "utf-8" });
      expect(untracked).toContain("01_motivation/goal.yaml");
      expect(untracked).not.toContain(".tmp");
      expect(await readdir(join(modelDir(root), "01_motivation"))).toContain("goal.yaml.4321.1.tmp");
    });
  });

  // Root reads a file whatever its mode says
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keep the lines of a .gitignore that can't be read", async () => {
    await withProject(async (root) => {
      const file = join(root, "documentation-robotics", ".gitignore");
      await writeFile(file, "kept-line\n");
      await chmod(file, 0o200);
      await expect(ensureChangesetMergeRule(root)).rejects.toThrow();
      await chmod(file, 0o644);
      expect(await readFile(file, "utf-8")).toBe("kept-line\n");
    });
  });
});
