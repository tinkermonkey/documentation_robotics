/**
 * `dr merge-model` as git's merge driver (#1937): real two-branch `git merge`s in a temp
 * repository with the driver configured, over a layer file and relationships.yaml.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "yaml";

const CLI = new URL("../../dist/cli.js", import.meta.url).pathname;
const LAYER = "documentation-robotics/model/05_application/application_function.yaml";
const RELATIONSHIPS = "documentation-robotics/model/relationships.yaml";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

function element(key: string, fields: Record<string, unknown> = {}) {
  return {
    [`application.applicationfunction.${key}`]: {
      id: `id-${key}`,
      path: `application.applicationfunction.${key}`,
      type: "applicationfunction",
      name: key,
      ...fields,
      metadata: { created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z", version: 1 },
    },
  };
}

function layerText(...entries: Array<Record<string, unknown>>): string {
  return yaml.stringify(Object.assign({}, ...entries), { lineWidth: 0 });
}

function row(source: string, target: string, predicate = "depends-on") {
  return { source, target, predicate, layer: "application", targetLayer: "application", category: "structural" };
}

function relationshipsText(...rows: Array<Record<string, unknown>>): string {
  return `# Intra-layer relationships\n# Format: source_id -> predicate -> target_id\n\n${yaml.stringify(rows, { lineWidth: 0 })}`;
}

let root: string;

async function write(file: string, text: string) {
  await mkdir(join(root, file, ".."), { recursive: true });
  await writeFile(join(root, file), text);
}

function commit(message: string) {
  git(root, "add", "-A");
  expect(git(root, "commit", "-qm", message).status).toBe(0);
}

/** Base commit on main, then branch `ours` and branch `theirs` from it; merge theirs into ours. */
async function mergeBranches(
  files: Record<string, { base: string; ours: string; theirs: string }>
): Promise<{ status: number | null; out: string }> {
  for (const [file, text] of Object.entries(files)) await write(file, text.base);
  commit("base");
  git(root, "checkout", "-qb", "theirs");
  for (const [file, text] of Object.entries(files)) await write(file, text.theirs);
  commit("theirs");
  git(root, "checkout", "-q", "main");
  git(root, "checkout", "-qb", "ours");
  for (const [file, text] of Object.entries(files)) await write(file, text.ours);
  commit("ours");
  return git(root, "merge", "--no-edit", "theirs");
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dr-merge-driver-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  git(root, "config", "merge.dr-model.name", "Documentation Robotics model merge");
  git(root, "config", "merge.dr-model.driver", `node ${CLI} merge-model %O %A %B %P`);
  await write(".gitattributes", "documentation-robotics/model/**/*.yaml merge=dr-model\n");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("dr merge-model as git's merge driver (#1937)", () => {
  it("merges two branches that add different elements at the end of a layer file", async () => {
    const base = layerText(element("alpha"));
    const result = await mergeBranches({
      [LAYER]: { base, ours: layerText(element("alpha"), element("yankee")), theirs: layerText(element("alpha"), element("zulu")) },
    });
    expect(result.out).not.toContain("CONFLICT");
    expect(result.status).toBe(0);
    const text = await readFile(join(root, LAYER), "utf-8");
    expect(Object.keys(yaml.parse(text))).toEqual([
      "application.applicationfunction.alpha",
      "application.applicationfunction.yankee",
      "application.applicationfunction.zulu",
    ]);
    expect(text).not.toContain("<<<<<<<");
  });

  it("takes an element one branch removed, and merges different fields of one element field by field", async () => {
    const base = layerText(element("alpha", { description: "old" }), element("bravo"));
    const ours = layerText(element("alpha", { description: "new from ours" }), element("bravo"));
    const theirsAlpha = element("alpha", { description: "old", name: "Alpha renamed", attributes: { kind: "x" } });
    (theirsAlpha["application.applicationfunction.alpha"] as any).metadata.updated_at = "2026-12-09T00:00:00.000Z";
    (theirsAlpha["application.applicationfunction.alpha"] as any).metadata.version = 2;
    const result = await mergeBranches({ [LAYER]: { base, ours, theirs: layerText(theirsAlpha) } });
    expect(result.status).toBe(0);
    const data = yaml.parse(await readFile(join(root, LAYER), "utf-8"));
    expect(Object.keys(data)).toEqual(["application.applicationfunction.alpha"]);
    const alpha = data["application.applicationfunction.alpha"];
    expect(alpha.description).toBe("new from ours");
    expect(alpha.name).toBe("Alpha renamed");
    expect(alpha.attributes).toEqual({ kind: "x" });
    expect(alpha.metadata.updated_at).toBe("2026-12-09T00:00:00.000Z");
    expect(alpha.metadata.version).toBe(2);
  });

  it("leaves markers around the one entry whose field both branches changed, merges the rest and reports a conflict", async () => {
    const base = layerText(element("alpha", { description: "old" }), element("mike"));
    const ours = layerText(element("alpha", { description: "ours says" }), element("mike"));
    const theirs = layerText(element("alpha", { description: "theirs says", name: "Alpha" }), element("mike"), element("zulu"));
    const result = await mergeBranches({ [LAYER]: { base, ours, theirs } });
    expect(result.status).not.toBe(0);
    expect(result.out).toContain("CONFLICT");
    expect(result.out).toContain("application.applicationfunction.alpha: both sides changed description");
    const text = await readFile(join(root, LAYER), "utf-8");
    expect(text.match(/^<<<<<<< /gm)?.length).toBe(1);
    const [before, rest] = text.split("<<<<<<< ours\n");
    expect(before).toBe("");
    const [oursSide, afterMarker] = rest.split("=======\n");
    const [theirsSide, after] = afterMarker.split(">>>>>>> theirs\n");
    // Each side carries the field that did merge (theirs' name); only description differs
    expect(yaml.parse(oursSide)["application.applicationfunction.alpha"]).toMatchObject({ description: "ours says", name: "Alpha" });
    expect(yaml.parse(theirsSide)["application.applicationfunction.alpha"]).toMatchObject({ description: "theirs says", name: "Alpha" });
    // The rest of the file is merged: theirs' new element is there, outside the markers
    expect(Object.keys(yaml.parse(after))).toEqual(["application.applicationfunction.mike", "application.applicationfunction.zulu"]);
  });

  it("merges relationships.yaml by row: both branches' new rows, and a row one branch removed", async () => {
    const base = relationshipsText(row("a", "b"), row("c", "d"));
    const result = await mergeBranches({
      [RELATIONSHIPS]: {
        base,
        ours: relationshipsText(row("a", "b"), row("c", "d"), row("x", "y")),
        theirs: relationshipsText(row("a", "b"), row("a", "z")),
      },
    });
    expect(result.out).not.toContain("CONFLICT");
    expect(result.status).toBe(0);
    const text = await readFile(join(root, RELATIONSHIPS), "utf-8");
    expect(text.startsWith("# Intra-layer relationships\n")).toBe(true);
    expect(yaml.parse(text).map((r: any) => `${r.source}>${r.target}`)).toEqual(["a>b", "a>z", "x>y"]);
  });

  it("leaves markers around a relationship row both branches changed", async () => {
    const base = relationshipsText(row("a", "b"));
    const result = await mergeBranches({
      [RELATIONSHIPS]: {
        base,
        ours: relationshipsText({ ...row("a", "b"), category: "behavioral" }, row("m", "n")),
        theirs: relationshipsText({ ...row("a", "b"), category: "dependency" }),
      },
    });
    expect(result.status).not.toBe(0);
    const text = await readFile(join(root, RELATIONSHIPS), "utf-8");
    expect(text).toContain("<<<<<<< ours\n- source: a\n");
    expect(text).toContain(">>>>>>> theirs\n- source: m\n");
  });

  it("falls back to git's line merge for a file it can't parse, and exits with its result", async () => {
    const base = "first: [\nsecond\nthird\nfourth\nfifth\n";
    const result = await mergeBranches({
      [LAYER]: { base, ours: base.replace("second", "second ours"), theirs: base.replace("fifth", "fifth theirs") },
    });
    expect(result.out).toContain("falling back to git's line merge");
    expect(result.status).toBe(0);
    expect(await readFile(join(root, LAYER), "utf-8")).toBe("first: [\nsecond ours\nthird\nfourth\nfifth theirs\n");
  });
});
