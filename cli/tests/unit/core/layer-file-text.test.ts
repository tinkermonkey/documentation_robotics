/**
 * Layer files are written per entry, in id order (#2286), and a landing on a file not yet in order
 * edits it in place (#2118).
 */

import { describe, expect, it, spyOn } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "yaml";
import { stringifyDrYaml } from "../../../src/core/dr-yaml.js";
import { compareLayerKeys, layerFileText, layerKeysInOrder, sortLayerEntries } from "../../../src/core/layer-file-text.js";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetCommitHandler } from "../../../src/mcp/tools/changeset-commit.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelDeleteHandler } from "../../../src/mcp/tools/model-delete.js";

const LONG = "A description long enough that yaml's default writer folds it at eighty columns, as dr 0.7 did";

function goal(name: string, description = `The ${name} goal`) {
  return {
    id: randomUUID(),
    path: `motivation.goal.${name}`,
    spec_node_id: "motivation.goal",
    type: "goal",
    layer_id: "motivation",
    name,
    description,
    attributes: { priority: "high" },
  };
}

function entries(...names: string[]): Record<string, ReturnType<typeof goal>> {
  return Object.fromEntries(names.map((name) => [`motivation.goal.${name}`, goal(name)]));
}

const keysOf = (text: string) => Object.keys(yaml.parse(text) ?? {});

describe("layerFileText (#2286)", () => {
  it("writes a new file in key order", () => {
    const text = layerFileText(undefined, entries("c", "a", "b"));
    expect(keysOf(text)).toEqual(["motivation.goal.a", "motivation.goal.b", "motivation.goal.c"]);
    expect(layerKeysInOrder(text)).toBe(true);
  });

  it("places a new entry by its key in a sorted file, leaving every other line as it was", () => {
    const before = entries("a", "c", "e");
    const existing = stringifyDrYaml(before);
    const after = { ...before, ...entries("d"), ...entries("b") };
    const text = layerFileText(existing, after);
    expect(keysOf(text)).toEqual(["a", "b", "c", "d", "e"].map((n) => `motivation.goal.${n}`));
    expect(yaml.parse(text)).toEqual(after);
    // Without the two new entries' lines, the text is the old file: the diff is the new entries only
    const withoutNew = ["motivation.goal.b", "motivation.goal.d"].reduce(
      (current, key) => current.replace(stringifyDrYaml({ [key]: after[key] }), ""),
      text
    );
    expect(withoutNew).toBe(existing);
  });

  it("rewrites a changed entry where it is and drops a removed one", () => {
    const before = entries("a", "b", "c");
    const existing = stringifyDrYaml(before);
    const after = { ...before, "motivation.goal.b": { ...before["motivation.goal.b"], name: "renamed" } };
    delete (after as Record<string, unknown>)["motivation.goal.c"];
    const text = layerFileText(existing, after);
    expect(yaml.parse(text)).toEqual(after);
    expect(text).toBe(stringifyDrYaml(after));
  });

  it("edits a file not in order in place: keeps its order and appends a new entry", () => {
    const existing = stringifyDrYaml(entries("c", "a"));
    const data = { ...(yaml.parse(existing) as Record<string, unknown>), ...entries("b") };
    const text = layerFileText(existing, data);
    expect(keysOf(text)).toEqual(["motivation.goal.c", "motivation.goal.a", "motivation.goal.b"]);
    expect(text.startsWith(existing)).toBe(true);
  });

  it("keeps the bytes of an earlier dr's folded entries it does not change", () => {
    const old = { ...entries("z"), "motivation.goal.y": goal("y", LONG), ...entries("x") };
    const existing = yaml.stringify(old); // folded at 80 columns, not in order
    expect(existing).toContain("folds it at\n");
    const data = yaml.parse(existing) as Record<string, unknown>;
    delete data["motivation.goal.x"];
    const text = layerFileText(existing, data);
    // Only the deleted entry's lines are gone; the folded one is untouched
    expect(text).toBe(existing.slice(0, existing.indexOf("motivation.goal.x:")));
    expect(yaml.parse(text)).toEqual(data);
  });

  it("drops undefined fields as the YAML writer does, so an unchanged entry stays unchanged", () => {
    const before = entries("a");
    const existing = stringifyDrYaml(before);
    const data = { "motivation.goal.a": { ...before["motivation.goal.a"], source_reference: undefined } };
    expect(layerFileText(existing, data)).toBe(existing);
  });

  it("keeps a leading comment block and a comment between entries it does not change", () => {
    const existing = `# Goals\n${stringifyDrYaml(entries("a"))}# about b\n${stringifyDrYaml(entries("b"))}`;
    const data = { ...(yaml.parse(existing) as Record<string, unknown>), ...entries("c") };
    const text = layerFileText(existing, data);
    expect(text.startsWith(existing)).toBe(true);
    expect(yaml.parse(text)).toEqual(data);
  });

  it("keeps a leading document marker and edits per entry after it", () => {
    const existing = `---\n${stringifyDrYaml(entries("b"))}`;
    const data = { ...(yaml.parse(existing) as Record<string, unknown>), ...entries("a") };
    const text = layerFileText(existing, data);
    expect(text.startsWith("---\nmotivation.goal.a:")).toBe(true);
    expect(text.endsWith(existing.slice("---\n".length))).toBe(true);
    expect(yaml.parse(text)).toEqual(data);
  });

  it("keeps a comment-only file's comments and writes the entries after them", () => {
    const text = layerFileText("# goals go here\n", entries("a"));
    expect(text.startsWith("# goals go here\n")).toBe(true);
    expect(Object.keys(yaml.parse(text))).toEqual(["motivation.goal.a"]);
  });

  it("writes the whole file when the text can't be cut per entry (an anchor shared between entries)", () => {
    const existing = "motivation.goal.b: &shared\n  name: b\nmotivation.goal.a: *shared\n";
    const data = { "motivation.goal.b": { name: "b" }, "motivation.goal.a": { name: "a" } };
    const text = layerFileText(existing, data);
    expect(yaml.parse(text)).toEqual(data);
    // Not in order before, so the whole-file write keeps the file's order
    expect(keysOf(text)).toEqual(["motivation.goal.b", "motivation.goal.a"]);
  });

  it("warns, naming the file, when it writes a file whole", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const existing = "motivation.goal.a: &shared\n  name: a\nmotivation.goal.b: *shared\n";
      const data = { "motivation.goal.a": { name: "a" }, "motivation.goal.b": { name: "a" }, "motivation.goal.c": { name: "c" } };
      layerFileText(existing, data, "01_motivation/goal.yaml");
      expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toContain("01_motivation/goal.yaml whole");
    } finally {
      warn.mockRestore();
    }
  });

  it("edits a CRLF file per entry and keeps its CRLF line breaks", () => {
    const existing = "a.x:\r\n  id: a.x\r\n  name: A\r\nc.x:\r\n  id: c.x\r\n  name: C\r\n";
    const data = { "a.x": { id: "a.x", name: "A" }, "b.x": { id: "b.x" }, "c.x": { id: "c.x", name: "C" } };
    const text = layerFileText(existing, data);
    expect(text).toBe("a.x:\r\n  id: a.x\r\n  name: A\r\nb.x:\r\n  id: b.x\r\nc.x:\r\n  id: c.x\r\n  name: C\r\n");
    expect(yaml.parse(text)).toEqual(data);
  });

  it("reads quoted keys when checking the order", () => {
    expect(layerKeysInOrder(`"a: one":\n  x: 1\n'b''s':\n  x: 2\nc:\n  x: 3\n`)).toBe(true);
    expect(layerKeysInOrder(`c:\n  x: 1\n"a":\n  x: 2\n`)).toBe(false);
    expect(layerKeysInOrder("")).toBe(true);
  });

  it("orders keys by code unit, the same everywhere", () => {
    expect(["b", "B", "a-b", "a.b", "a"].sort(compareLayerKeys)).toEqual(["B", "a", "a-b", "a.b", "b"]);
    expect(Object.keys(sortLayerEntries({ b: 1, a: 2 }))).toEqual(["a", "b"]);
  });
});

/** A project of its own with a model, for tests that write through Model and the MCP tools. */
async function withProject(test: (rootPath: string) => Promise<void>): Promise<void> {
  clearModelCache();
  const rootPath = await mkdtemp(join(tmpdir(), "dr-layer-file-text-"));
  try {
    await Model.init(rootPath, { name: "Layer file text", version: "0.1.0" });
    await test(rootPath);
  } finally {
    clearModelCache();
    await rm(rootPath, { recursive: true, force: true });
  }
}

const goalFile = (root: string) => join(root, "documentation-robotics", "model", "01_motivation", "goal.yaml");

describe("Model.saveLayer writes in id order (#2286)", () => {
  it("writes elements added in any order sorted by key", () => withProject(async (rootPath) => {
    // No changeset active: each add writes the base model
    for (const name of ["Zeta", "Alpha", "Mid"]) {
      await modelAddHandler({ layer: "motivation", type: "goal", name, attributes: { priority: "high" }, rootPath });
    }
    expect(keysOf(await readFile(goalFile(rootPath), "utf8"))).toEqual([
      "motivation.goal.alpha",
      "motivation.goal.mid",
      "motivation.goal.zeta",
    ]);
  }));
});

describe("a landing on a file not in id order (#2118)", () => {
  it("deletes one element in place: no refusal, no reorder, only its lines go", () => withProject(async (rootPath) => {
    const old = { ...entries("zeta"), "motivation.goal.beta": goal("beta", LONG), ...entries("alpha") };
    const folded = yaml.stringify(old);
    await mkdir(join(rootPath, "documentation-robotics", "model", "01_motivation"), { recursive: true });
    await writeFile(goalFile(rootPath), folded);
    clearModelCache();

    await changesetCreateHandler({ name: "drop-zeta", rootPath });
    await modelDeleteHandler({ id: "motivation.goal.zeta", rootPath });
    const landed = JSON.parse((await changesetCommitHandler({ changeset: "drop-zeta", rootPath })).content[0].text!);
    expect(landed.status).toBe("committed");

    const text = await readFile(goalFile(rootPath), "utf8");
    expect(text).toBe(folded.slice(folded.indexOf("motivation.goal.beta:")));
  }));
});

describe("two branches adding elements to a sorted layer file merge in git (#2286)", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

  async function addGoal(rootPath: string, branch: string, name: string): Promise<void> {
    git(rootPath, "checkout", "-q", branch);
    clearModelCache();
    await changesetCreateHandler({ name: `add-${name}`, rootPath });
    await modelAddHandler({ layer: "motivation", type: "goal", name, attributes: { priority: "high" }, rootPath });
    const landed = JSON.parse((await changesetCommitHandler({ changeset: `add-${name}`, rootPath })).content[0].text!);
    expect(landed.status).toBe("committed");
    git(rootPath, "add", "-A");
    git(rootPath, "commit", "-q", "-m", `add ${name}`);
  }

  it("merges without a conflict, every element kept and the file still in order", () => withProject(async (rootPath) => {
    // A base with goals spread through the alphabet, landed through dr so the file is dr's own
    await mkdir(join(rootPath, "documentation-robotics", "model", "01_motivation"), { recursive: true });
    await writeFile(goalFile(rootPath), stringifyDrYaml(sortLayerEntries(entries("b", "h", "p", "w"))));
    // .dr/ is each checkout's own state, which a project keeps out of git
    await writeFile(join(rootPath, ".gitignore"), ".dr/\n");
    git(rootPath, "init", "-q", "-b", "main");
    git(rootPath, "add", "-A");
    git(rootPath, "commit", "-q", "-m", "base");
    git(rootPath, "branch", "left");
    git(rootPath, "branch", "right");

    await addGoal(rootPath, "left", "Delta");
    await addGoal(rootPath, "left", "Tango");
    await addGoal(rootPath, "right", "Kilo");
    await addGoal(rootPath, "right", "Zulu");

    git(rootPath, "checkout", "-q", "left");
    // Throws on a conflict
    git(rootPath, "merge", "-q", "--no-edit", "right");

    const text = await readFile(goalFile(rootPath), "utf8");
    expect(keysOf(text)).toEqual(
      ["b", "delta", "h", "kilo", "p", "tango", "w", "zulu"].map((name) => `motivation.goal.${name}`)
    );
    expect(layerKeysInOrder(text)).toBe(true);
  }));
});
