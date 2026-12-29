/**
 * An older dr's manifest.yaml (history, counts, timestamp, reconciled stamp) is moved out by the
 * upgrade's manifest action, losing no history (#1619).
 */
import { describe, it, expect } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { Model } from "../../../src/core/model.js";
import { readLandings } from "../../../src/core/landings.js";
import { manifestVolatileData, moveManifestVolatileData } from "../../../src/core/manifest-migration.js";
import { scanUpgrades } from "../../../src/core/upgrade-plan.js";

describe("manifest volatile data migration", () => {
  it("finds nothing in a manifest this dr wrote, and moves everything out of an older one", async () => {
    const rootPath = join(tmpdir(), `dr-manifest-migration-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(rootPath, { recursive: true });
    try {
      await Model.init(rootPath, { name: "Migration", version: "0.1.0" });
      expect(await manifestVolatileData(rootPath)).toBeNull();

      const path = join(rootPath, "documentation-robotics", "model", "manifest.yaml");
      const manifest = parse(await readFile(path, "utf-8"));
      manifest.updated = "2026-01-01T00:00:00.000Z";
      manifest.layers.motivation.elements = { goal: 2 };
      manifest.changeset_history = [
        { name: "one", committed_at: "2026-01-01T00:00:00.000Z", action: "committed" },
        { name: "two", committed_at: "2026-01-02T00:00:00.000Z", action: "committed" },
      ];
      manifest.reconciled = { changeset: "two", changeset_id: "cs-2", landed_at: "2026-01-02T00:00:00.000Z" };
      await writeFile(path, stringify(manifest));

      expect(await manifestVolatileData(rootPath)).toEqual({ historyEntries: 2, reconciled: true, counts: true });
      const scan = await scanUpgrades(rootPath, { targetBundledSpec: true });
      expect(scan.actions.some((a) => a.type === "manifest")).toBe(true);

      // A plain save leaves the history where it is (#2324)
      await (await Model.load(rootPath, { lazyLoad: true })).saveManifest();
      expect(await readLandings(rootPath)).toEqual([]);
      expect((await manifestVolatileData(rootPath))?.historyEntries).toBe(2);

      const moved = await moveManifestVolatileData(rootPath);
      expect(moved?.landingFiles).toEqual([
        "documentation-robotics/model/landings/20260101T000000000Z-committed-one.yaml",
        "documentation-robotics/model/landings/20260102T000000000Z-committed-two.yaml",
      ]);
      expect(await manifestVolatileData(rootPath)).toBeNull();
      const landings = await readLandings(rootPath);
      expect(landings.map((l) => l.entry.name)).toEqual(["one", "two"]);
      expect(landings[1].reconciled?.changeset_id).toBe("cs-2");

      const reloaded = await Model.load(rootPath, { lazyLoad: true });
      expect(reloaded.manifest.changeset_history?.map((e) => e.name)).toEqual(["one", "two"]);
      expect(reloaded.manifest.reconciled?.changeset_id).toBe("cs-2");
      expect(reloaded.manifest.modified).toBe("2026-01-02T00:00:00.000Z");
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });
});
