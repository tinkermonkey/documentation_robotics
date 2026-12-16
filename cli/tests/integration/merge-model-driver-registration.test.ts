/**
 * Registering the dr-model merge driver (#2287): the attribute in the model folder, the driver in
 * each clone's .git/config, the fallback when `dr` isn't installed, and the upgrade scan's flag.
 * Real repositories and real `git merge`s in temp directories.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import yaml from "yaml";
import {
  ensureModelMergeDriver,
  keepModelMergeDriver,
  modelMergeStatus,
  MODEL_MERGE_DRIVER,
} from "../../src/core/git-attributes.js";
import { scanOutsideModel, outsideModelLines } from "../../src/core/upgrade-outside-model.js";
import type { UpgradeScan } from "../../src/core/upgrade-plan.js";

const CLI = new URL("../../dist/cli.js", import.meta.url).pathname;
const LAYER = "documentation-robotics/model/05_application/application_function.yaml";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

function element(key: string) {
  return {
    [`application.applicationfunction.${key}`]: {
      id: `id-${key}`,
      path: `application.applicationfunction.${key}`,
      type: "applicationfunction",
      name: key,
      metadata: { created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z", version: 1 },
    },
  };
}

const layerText = (...keys: string[]) => yaml.stringify(Object.assign({}, ...keys.map(element)), { lineWidth: 0 });

let root: string;
let scratch: string;

async function write(file: string, text: string) {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), text);
}

function commit(message: string) {
  git(root, "add", "-A");
  expect(git(root, "commit", "-qm", message).status).toBe(0);
}

/** Base on main, then `theirs` and `ours` each add one element (at the same place); merge theirs into ours. */
async function mergeTwoAdds(env: NodeJS.ProcessEnv) {
  await write(LAYER, layerText("a", "z"));
  commit("base");
  git(root, "checkout", "-qb", "theirs");
  await write(LAYER, layerText("a", "m-theirs", "z"));
  commit("theirs");
  git(root, "checkout", "-q", "main");
  git(root, "checkout", "-qb", "ours");
  await write(LAYER, layerText("a", "m-ours", "z"));
  commit("ours");
  const r = spawnSync("git", ["merge", "--no-edit", "theirs"], { cwd: root, encoding: "utf-8", env });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "dr-merge-reg-"));
  root = join(scratch, "repo");
  await mkdir(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  await mkdir(join(root, "documentation-robotics", "model"), { recursive: true });
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe("ensureModelMergeDriver", () => {
  it("writes the attribute and registers the driver, and a second call writes nothing", async () => {
    const first = await ensureModelMergeDriver(root);
    expect(first?.wrote.sort()).toEqual(["attribute", "driver"]);
    const attrs = await readFile(join(root, "documentation-robotics/model/.gitattributes"), "utf-8");
    expect(attrs).toContain("*.yaml merge=dr-model");
    expect(git(root, "config", "--local", "--get", "merge.dr-model.driver").out.trim()).toBe(MODEL_MERGE_DRIVER);
    expect(git(root, "config", "--local", "--get", "merge.dr-model.name").out.trim()).toBe("Documentation Robotics model merge");

    const second = await ensureModelMergeDriver(root);
    expect(second?.wrote).toEqual([]);
    expect(await readFile(join(root, "documentation-robotics/model/.gitattributes"), "utf-8")).toBe(attrs);
    expect(git(root, "config", "--local", "--get-all", "merge.dr-model.driver").out.trim().split("\n")).toHaveLength(1);
  });

  it("keeps other lines in the attributes file and replaces a stale driver", async () => {
    await write("documentation-robotics/model/.gitattributes", "*.md -diff\n");
    git(root, "config", "merge.dr-model.driver", "dr merge-model %O %A %B");
    expect((await modelMergeStatus(root)).driver).toBe("stale");
    const result = await ensureModelMergeDriver(root);
    expect(result?.wrote.sort()).toEqual(["attribute", "driver"]);
    const attrs = await readFile(join(root, "documentation-robotics/model/.gitattributes"), "utf-8");
    expect(attrs).toContain("*.md -diff");
    expect(attrs).toContain("*.yaml merge=dr-model");
    expect((await modelMergeStatus(root)).driver).toBe("registered");
  });

  it("does nothing for a project with no model folder", async () => {
    await rm(join(root, "documentation-robotics"), { recursive: true });
    expect(await ensureModelMergeDriver(root)).toBeUndefined();
  });

  it("writes the attribute outside a git repository and reports no-repo", async () => {
    const plain = join(scratch, "plain");
    await mkdir(join(plain, "documentation-robotics", "model"), { recursive: true });
    const result = await ensureModelMergeDriver(plain);
    expect(result?.wrote).toEqual(["attribute"]);
    expect(result?.driver).toBe("no-repo");
  });

  it("keepModelMergeDriver never throws and registers on the first write", async () => {
    expect(await keepModelMergeDriver(root)).toEqual({});
    expect((await modelMergeStatus(root)).driver).toBe("registered");
  });
});

describe("a fresh clone", () => {
  it("has the committed attribute but no driver until dr registers it", async () => {
    await ensureModelMergeDriver(root);
    await write(LAYER, layerText("a"));
    commit("model");
    const clone = join(scratch, "clone");
    expect(spawnSync("git", ["clone", "-q", root, clone]).status).toBe(0);
    expect(await modelMergeStatus(clone)).toEqual({ attribute: true, driver: "missing" });

    const result = await ensureModelMergeDriver(clone);
    expect(result?.wrote).toEqual(["driver"]);
    expect(await modelMergeStatus(clone)).toEqual({ attribute: true, driver: "registered" });
  });

  it("is flagged by the upgrade scan, and clears once registered", async () => {
    await ensureModelMergeDriver(root);
    await write(LAYER, layerText("a"));
    commit("model");
    const clone = join(scratch, "clone");
    spawnSync("git", ["clone", "-q", root, clone]);
    const scan = { actions: [] } as unknown as UpgradeScan;

    const flagged = await scanOutsideModel(clone, scan);
    expect(flagged.mergeDriver?.flagged).toBe(true);
    expect(outsideModelLines(flagged, []).join("\n")).toContain("no driver");

    await ensureModelMergeDriver(clone);
    expect((await scanOutsideModel(clone, scan)).mergeDriver).toBeUndefined();
  });
});

describe("git merge through the registered driver", () => {
  it("merges two branches that add different elements cleanly when dr is on the PATH", async () => {
    await ensureModelMergeDriver(root);
    const bin = join(scratch, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "dr"), `#!/bin/sh\nexec node "${CLI}" "$@"\n`);
    await chmod(join(bin, "dr"), 0o755);
    const r = await mergeTwoAdds({ ...process.env, PATH: `${bin}:${process.env.PATH}` });
    expect(r.status).toBe(0);
    const merged = await readFile(join(root, LAYER), "utf-8");
    expect(merged).toContain("m-ours");
    expect(merged).toContain("m-theirs");
    expect(merged).not.toContain("<<<<<<<");
  });

  it("falls back to git's line merge when dr is not installed", async () => {
    const gitDir = dirname(spawnSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).stdout.trim());
    const PATH = `${gitDir}:/usr/bin:/bin`;
    if (spawnSync("sh", ["-c", "command -v dr"], { env: { ...process.env, PATH } }).status === 0) return; // dr installed on the fallback PATH
    await ensureModelMergeDriver(root);
    const r = await mergeTwoAdds({ ...process.env, PATH });
    // Both add at the same place: git's line merge conflicts where dr's element merge would not
    expect(r.status).not.toBe(0);
    expect(r.out).not.toContain("command not found");
    expect(await readFile(join(root, LAYER), "utf-8")).toContain("<<<<<<< ours");
  });

  it("falls back to git's line merge when the dr on the PATH has no merge-model command", async () => {
    await ensureModelMergeDriver(root);
    const bin = join(scratch, "old-bin");
    await mkdir(bin);
    await writeFile(join(bin, "dr"), "#!/bin/sh\necho \"error: unknown command\" >&2\nexit 1\n");
    await chmod(join(bin, "dr"), 0o755);
    const r = await mergeTwoAdds({ ...process.env, PATH: `${bin}:${process.env.PATH}` });
    expect(r.status).not.toBe(0);
    expect(await readFile(join(root, LAYER), "utf-8")).toContain("<<<<<<< ours");
  });
});
