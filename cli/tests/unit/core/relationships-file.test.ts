/**
 * relationships.yaml is written sorted with no timestamp, so landings on two branches merge (#1748);
 * an older dr's file is rewritten once by the upgrade's relationships action.
 */
import { describe, it, expect } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import type { Relationship } from "../../../src/core/relationships.js";
import {
  RELATIONSHIPS_HEADER,
  relationshipsFileNeedsRewrite,
  relationshipsFileText,
  sortRelationships,
} from "../../../src/core/relationships-file.js";
import { relationshipsNeedRewrite, rewriteRelationshipsFile } from "../../../src/core/relationships-file-migration.js";
import { extractRelationshipsHeader } from "../../../src/core/relationship-prune.js";
import { scanUpgrades } from "../../../src/core/upgrade-plan.js";

const rel = (source: string, predicate: string, target: string): Relationship => ({
  source,
  predicate,
  target,
  layer: "application",
});

const OLD_HEADER = `# Intra-layer relationships
# Format: source_id -> predicate -> target_id
# Last updated: 2026-01-01T00:00:00.000Z

`;

async function withRoot(test: (root: string, file: string) => Promise<void>): Promise<void> {
  const root = join(tmpdir(), `dr-relationships-file-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(root, { recursive: true });
  try {
    await Model.init(root, { name: "Sorted", version: "0.1.0" });
    await test(root, join(root, "documentation-robotics", "model", "relationships.yaml"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("relationships.yaml writer", () => {
  it("sorts by source, predicate, target as written, and is stable", () => {
    const rows = [rel("b", "x", "a"), rel("a", "y", "z"), rel("a", "x", "z"), rel("a", "x", "b"), rel("B", "x", "a")];
    const sorted = sortRelationships(rows).map((r) => `${r.source} ${r.predicate} ${r.target}`);
    expect(sorted).toEqual(["B x a", "a x b", "a x z", "a y z", "b x a"]);
    expect(relationshipsFileText(rows)).toBe(relationshipsFileText([...rows].reverse()));
    expect(rows[0].source).toBe("b"); // the input is not reordered
  });

  it("writes a header with no timestamp, on init and on save", async () => {
    await withRoot(async (root, file) => {
      expect(await readFile(file, "utf-8")).toBe(RELATIONSHIPS_HEADER + "[]\n");
      const model = await Model.load(root, { lazyLoad: true });
      model.relationships.add(rel("a.b.c", "realizes", "a.b.d"));
      await model.saveRelationships();
      const text = await readFile(file, "utf-8");
      expect(text).not.toContain("Last updated");
      expect(text.startsWith(RELATIONSHIPS_HEADER)).toBe(true);
    });
  });

  it("loads a file with the old header, and saving drops its timestamp line but keeps its other comments", async () => {
    await withRoot(async (root, file) => {
      await writeFile(file, OLD_HEADER + "- source: b.b.b\n  predicate: x\n  target: c.c.c\n  layer: application\n- source: a.a.a\n  predicate: x\n  target: c.c.c\n  layer: application\n");
      expect(extractRelationshipsHeader(await readFile(file, "utf-8"))).toContain("Last updated");
      const model = await Model.load(root, { lazyLoad: true });
      expect(model.relationships.getAll()).toHaveLength(2);
      await model.saveRelationships({ preserveHeader: true });
      const text = await readFile(file, "utf-8");
      expect(text).not.toContain("Last updated");
      expect(text.startsWith("# Intra-layer relationships\n# Format:")).toBe(true);
      expect(text.indexOf("a.a.a")).toBeLessThan(text.indexOf("b.b.b"));
    });
  });

  it("two landings that append different relationships change different places in the file", async () => {
    await withRoot(async (root, file) => {
      const base = [rel("a.a.a", "x", "z.z.z"), rel("m.m.m", "x", "z.z.z"), rel("t.t.t", "x", "z.z.z")];
      const landed = (extra: Relationship) => relationshipsFileText([...base, extra]);
      const baseText = relationshipsFileText(base);
      const one = landed(rel("c.c.c", "x", "z.z.z"));
      const two = landed(rel("p.p.p", "x", "z.z.z"));
      const added = (text: string) => text.split("\n").filter((line, i) => line !== baseText.split("\n")[i]);
      // Each landing inserts rows between different existing rows, so a three-way merge has two hunks
      expect(one.indexOf("c.c.c")).toBeLessThan(one.indexOf("m.m.m"));
      expect(two.indexOf("p.p.p")).toBeGreaterThan(two.indexOf("m.m.m"));
      expect(two.indexOf("p.p.p")).toBeLessThan(two.indexOf("t.t.t"));
      expect(added(one).length).toBeGreaterThan(0);
      // The same two additions in either order give the same file
      expect(relationshipsFileText([...base, rel("c.c.c", "x", "z.z.z"), rel("p.p.p", "x", "z.z.z")])).toBe(
        relationshipsFileText([...base, rel("p.p.p", "x", "z.z.z"), rel("c.c.c", "x", "z.z.z")])
      );
      expect(file.length).toBeGreaterThan(0);
      expect(root.length).toBeGreaterThan(0);
    });
  });
});

describe("the relationships upgrade action", () => {
  const ROWS =
    "- source: b.b.b\n  predicate: x\n  target: c.c.c\n  layer: application\n- source: a.a.a\n  predicate: x\n  target: c.c.c\n  layer: application\n";

  it("scans a timestamp line or unsorted rows, and not a file this dr wrote", async () => {
    expect(relationshipsFileNeedsRewrite(RELATIONSHIPS_HEADER + "[]\n")).toBe(false);
    expect(relationshipsFileNeedsRewrite(OLD_HEADER + "[]\n")).toBe(true);
    expect(relationshipsFileNeedsRewrite(RELATIONSHIPS_HEADER + ROWS)).toBe(true);
    await withRoot(async (root, file) => {
      expect(await relationshipsNeedRewrite(root)).toBe(false);
      expect((await scanUpgrades(root, { targetBundledSpec: true })).actions.some((a) => a.type === "relationships")).toBe(false);

      await writeFile(file, OLD_HEADER + "[]\n");
      expect((await scanUpgrades(root, { targetBundledSpec: true })).actions.some((a) => a.type === "relationships")).toBe(true);
    });
  });

  it("rewrites the file once, sorted and without the timestamp, keeping every relationship", async () => {
    await withRoot(async (root, file) => {
      await writeFile(file, OLD_HEADER + ROWS);
      expect(await rewriteRelationshipsFile(root)).toBe(true);
      const text = await readFile(file, "utf-8");
      expect(text).not.toContain("Last updated");
      expect(text.indexOf("a.a.a")).toBeLessThan(text.indexOf("b.b.b"));
      expect((await Model.load(root, { lazyLoad: true })).relationships.getAll()).toHaveLength(2);

      expect(await rewriteRelationshipsFile(root)).toBe(false);
      expect(await readFile(file, "utf-8")).toBe(text);
      expect((await scanUpgrades(root, { targetBundledSpec: true })).actions.some((a) => a.type === "relationships")).toBe(false);
    });
  });
});
