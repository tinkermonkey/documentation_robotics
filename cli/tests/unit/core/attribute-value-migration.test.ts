import { describe, it, expect } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import YAML from "yaml";
import { Model } from "../../../src/core/model.js";
import { upgradeModel } from "../../../src/core/model-upgrade.js";
import { RENAMED_ATTRIBUTE_VALUES, migrateRenamedValues } from "../../../src/core/attribute-value-migration.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { getCliBundledSpecVersion } from "../../../src/utils/spec-version.js";

const VERSION = getCliBundledSpecVersion();
const OLD = "technology.node.prod";
const NEW = "technology.node.edge";
const FINE = "technology.node.vm";

async function withModel(test: (root: string) => Promise<void>, specVersion: string = VERSION): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "dr-value-migration-"));
  try {
    const modelDir = join(root, "documentation-robotics", "model");
    await mkdir(join(modelDir, "06_technology"), { recursive: true });
    await writeFile(
      join(modelDir, "manifest.yaml"),
      YAML.stringify({
        version: "1.0.0",
        schema: "documentation-robotics-v1",
        spec_version: specVersion,
        created: "2026-01-01T00:00:00.000Z",
        updated: "2026-01-01T00:00:00.000Z",
        project: { name: "value-migration-test", version: "1.0.0" },
      })
    );
    const element = (path: string, id: string, attributes: Record<string, unknown>) => {
      const [layerId, type, name] = path.split(".");
      return { [path]: { id, path, spec_node_id: `${layerId}.${type}`, type, layer_id: layerId, name, attributes } };
    };
    await writeFile(
      join(modelDir, "06_technology", "node.yaml"),
      YAML.stringify({
        ...element(OLD, "00000000-0000-4000-8000-0000000000a1", { nodeType: "kubernetes-cluster" }),
        ...element(FINE, "00000000-0000-4000-8000-0000000000a2", { nodeType: "virtual-machine" }),
      })
    );
    await writeFile(join(modelDir, "relationships.yaml"), "# Intra-layer relationships\n\n[]\n");
    await test(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("renamed attribute values (technology.node nodeType, spec 0.19.0)", () => {
  it("lists the rename", () => {
    expect(RENAMED_ATTRIBUTE_VALUES["technology.node"]).toEqual({ nodeType: { "kubernetes-cluster": "cluster" } });
  });

  it("rewrites the value on elements and on staged changesets, and leaves the rest", () =>
    withModel(async (root) => {
      const model = await Model.load(root, { lazyLoad: false });
      const changeset = await new StagingAreaManager(root, model).create("more-nodes", "stage before the upgrade");
      changeset.changes = [
        {
          type: "add",
          elementId: NEW,
          layerName: "technology",
          after: {
            id: "00000000-0000-4000-8000-0000000000a3",
            path: NEW,
            spec_node_id: "technology.node",
            type: "node",
            layer_id: "technology",
            name: "edge",
            attributes: { nodeType: "kubernetes-cluster" },
          },
          timestamp: new Date().toISOString(),
          sequenceNumber: 0,
        },
      ] as never;
      const storage = new StagedChangesetStorage(root);
      await storage.save(changeset);

      const preview = await migrateRenamedValues(await Model.load(root, { lazyLoad: false }), undefined, { dryRun: true });
      expect(preview.changes.map((c) => c.element).sort()).toEqual([NEW, OLD]);
      expect((await Model.load(root, { lazyLoad: false })).layers.get("technology")!.getElement(OLD)?.attributes).toEqual({
        nodeType: "kubernetes-cluster",
      });

      const result = await upgradeModel(root, { fromVersion: "0.18.0", toVersion: "0.19.0" });
      expect(result.migration?.applied.at(-1)?.to).toBe("0.19.0");
      const after = await Model.load(root, { lazyLoad: false });
      const technology = after.layers.get("technology")!;
      expect(technology.getElement(OLD)?.attributes).toEqual({ nodeType: "cluster" });
      expect(technology.getElement(FINE)?.attributes).toEqual({ nodeType: "virtual-machine" });
      const staged = (await storage.load(changeset.id))!.changes[0] as { after: { attributes: unknown } };
      expect(staged.after.attributes).toEqual({ nodeType: "cluster" });

      const again = await migrateRenamedValues(after);
      expect(again).toEqual({ layersModified: 0, changesetsModified: 0, changes: [], errors: [] });
    }, "0.18.0"));
});
