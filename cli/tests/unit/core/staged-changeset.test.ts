import { describe, it, expect } from "bun:test";
import { Changeset } from "../../../src/core/changeset.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { BaseSnapshotManager } from "../../../src/core/base-snapshot-manager.js";
import { Model } from "../../../src/core/model.js";
import { Manifest } from "../../../src/core/manifest.js";
import { Layer } from "../../../src/core/layer.js";
import { Element } from "../../../src/core/element.js";
import { rm, mkdtemp } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

describe("Staged Changeset Data Model", () => {
  describe("Changeset with extended fields", () => {
    it("should serialize and deserialize with extended fields", () => {
      const original = new Changeset({
        id: "test-001",
        name: "test",
        description: "description",
        created: new Date().toISOString(),
        modified: new Date().toISOString(),
        status: "staged",
        baseSnapshot: "sha256:abc123",
        changes: [
          {
            type: "add",
            elementId: "elem-1",
            layerName: "api",
            after: { name: "Test" },
          },
        ],
      });

      const json = original.toJSON();
      const restored = Changeset.fromJSON(json);

      expect(restored.id).toBe("test-001");
      expect(restored.baseSnapshot).toBe("sha256:abc123");
      expect(restored.status).toBe("staged");
      expect(restored.stats.additions).toBe(1);
      expect(restored.changes).toHaveLength(1);
    });

    it("should compute stats automatically from changes", () => {
      const changeset = new Changeset({
        id: "test-001",
        name: "test",
        created: new Date().toISOString(),
        modified: new Date().toISOString(),
        status: "staged",
        baseSnapshot: "sha256:abc",
        changes: [
          { type: "add", elementId: "elem-1", layerName: "api", after: { name: "New" } },
          { type: "add", elementId: "elem-2", layerName: "api", after: { name: "Another" } },
          { type: "update", elementId: "elem-3", layerName: "application", before: {}, after: {} },
          { type: "delete", elementId: "elem-4", layerName: "technology", before: {} },
        ],
      });

      expect(changeset.stats.additions).toBe(2);
      expect(changeset.stats.modifications).toBe(1);
      expect(changeset.stats.deletions).toBe(1);
    });

    it("counts each element once in stats, however many entries it has (#2697)", () => {
      const changeset = new Changeset({
        id: "test-002",
        name: "twice",
        created: new Date().toISOString(),
        modified: new Date().toISOString(),
        status: "staged",
        baseSnapshot: "sha256:abc",
        changes: [
          { type: "delete", elementId: "elem-1", layerName: "api", before: {} },
          { type: "add", elementId: "elem-1", layerName: "api", after: { name: "Again" } },
          { type: "update", elementId: "elem-2", layerName: "api", before: {}, after: {} },
          { type: "update", elementId: "elem-2", layerName: "api", before: {}, after: {} },
        ],
      });

      expect(changeset.stats).toEqual({ additions: 1, modifications: 1, deletions: 0 });
    });

    it("should support status transition methods", () => {
      const changeset = new Changeset({
        id: "test-001",
        name: "test",
        created: new Date().toISOString(),
        modified: new Date().toISOString(),
        status: "staged",
        baseSnapshot: "sha256:abc",
        changes: [],
      });

      // Test initial status
      expect(changeset.status).toBe("staged");

      // Test markCommitted
      changeset.markCommitted();
      expect(changeset.status).toBe("committed");

      // Test markDiscarded
      changeset.markDiscarded();
      expect(changeset.status).toBe("discarded");

      // Test markStaged
      changeset.markStaged();
      expect(changeset.status).toBe("staged");
    });

    it("should update modified timestamp on status transitions", () => {
      const changeset = new Changeset({
        id: "test-001",
        name: "test",
        created: "2024-01-01T00:00:00Z",
        modified: "2024-01-01T00:00:00Z",
        status: "staged",
        baseSnapshot: "sha256:abc",
        changes: [],
      });

      // Capture initial state before calling markCommitted()
      const beforeTransition = changeset.modified;
      changeset.markCommitted();
      const afterTransition = changeset.modified;

      // Verify the timestamp was updated to a new value
      expect(afterTransition).not.toBe(beforeTransition);
      expect(new Date(afterTransition) > new Date(beforeTransition)).toBe(true);
    });

    it("should create changeset with factory method and required parameters", () => {
      const id = "test-factory-001";
      const baseSnapshot = "sha256:xyz789";
      const name = "Factory Test Changeset";
      const description = "Test description";

      const changeset = Changeset.create(name, description, id, baseSnapshot);

      expect(changeset.id).toBe(id);
      expect(changeset.baseSnapshot).toBe(baseSnapshot);
      expect(changeset.name).toBe(name);
      expect(changeset.description).toBe(description);
      expect(changeset.status).toBe("staged");
      expect(changeset.changes).toHaveLength(0);
      expect(changeset.created).toBeDefined();
      expect(changeset.modified).toBeDefined();
    });

    it("should create changeset with factory method without description", () => {
      const id = "test-factory-002";
      const baseSnapshot = "sha256:abc123";
      const name = "Factory Test Changeset";

      const changeset = Changeset.create(name, undefined, id, baseSnapshot);

      expect(changeset.id).toBe(id);
      expect(changeset.baseSnapshot).toBe(baseSnapshot);
      expect(changeset.name).toBe(name);
      expect(changeset.description).toBeUndefined();
      expect(changeset.status).toBe("staged");
    });
  });
});

describe("BaseSnapshotManager", () => {
  // Each test builds its own model in its own directory. The unit block runs with `bun test --concurrent`,
  // so tests of one file interleave at their awaits: a model shared by the describe was changed by the
  // drift test while the others snapshotted it, and the other describe's tests used the directory this
  // one's afterAll removed (#2582).
  const withTestModel = async (testFn: (testModel: Model) => Promise<void>) => {
    const testDir = await mkdtemp(join(tmpdir(), "dr-snapshot-test-"));
    try {
      const manifest = new Manifest({
        name: "Test Model",
        version: "1.0.0",
        created: new Date().toISOString(),
        modified: new Date().toISOString(),
      });

      const testModel = new Model(testDir, manifest);

      // Add some test layers
      const apiLayer = new Layer("api");
      apiLayer.addElement(
        new Element({
          id: "api-endpoint-test",
          type: "endpoint",
          name: "Test Endpoint",
          attributes: { method: "GET", path: "/test" },
        })
      );
      testModel.layers.set("api", apiLayer);

      const appLayer = new Layer("application");
      appLayer.addElement(
        new Element({
          id: "app-component-test",
          type: "component",
          name: "Test Component",
          attributes: {},
        })
      );
      testModel.layers.set("application", appLayer);

      await testFn(testModel);
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  };

  it("should capture snapshot hash", async () => {
    await withTestModel(async (testModel) => {
      const manager = new BaseSnapshotManager();
      const snapshot = await manager.captureSnapshot(testModel);

      // The content snapshot carries its version prefix (#1169); the full snapshot is the earlier format.
      expect(snapshot).toMatch(/^v2:sha256:[a-f0-9]{64}$/);
      expect(await manager.captureFullSnapshot(testModel)).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(await manager.captureSnapshotLike(testModel, "sha256:abc")).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(await manager.captureSnapshotLike(testModel, snapshot)).toBe(snapshot);
    });
  });

  it("should produce consistent snapshot hash", async () => {
    await withTestModel(async (testModel) => {
      const manager = new BaseSnapshotManager();
      const snapshot1 = await manager.captureSnapshot(testModel);
      const snapshot2 = await manager.captureSnapshot(testModel);

      expect(snapshot1).toBe(snapshot2);
    });
  });

  it("should detect no drift for identical models", async () => {
    await withTestModel(async (testModel) => {
      const manager = new BaseSnapshotManager();
      const snapshot = await manager.captureSnapshot(testModel);

      const report = await manager.detectDrift(snapshot, testModel);

      expect(report.hasDrift).toBe(false);
      expect(report.baseSnapshotHash).toBe(snapshot);
      expect(report.currentModelHash).toBe(snapshot);
    });
  });

  it("should detect drift after model changes", async () => {
    await withTestModel(async (testModel) => {
      const manager = new BaseSnapshotManager();
      const originalSnapshot = await manager.captureSnapshot(testModel);

      // Modify model by adding new element
      const apiLayer = testModel.layers.get("api");
      if (apiLayer) {
        apiLayer.addElement(
          new Element({
            id: "api-endpoint-new",
            type: "endpoint",
            name: "New Endpoint",
            attributes: { method: "POST", path: "/new" },
          })
        );
      }

      const report = await manager.detectDrift(originalSnapshot, testModel);

      expect(report.hasDrift).toBe(true);
      expect(report.baseSnapshotHash).toBe(originalSnapshot);
      expect(report.currentModelHash).not.toBe(originalSnapshot);
    });
  });

  it("should compare snapshots", async () => {
    const manager = new BaseSnapshotManager();
    const snapshot1 = "sha256:abc123";
    const snapshot2 = "sha256:def456";

    const identical = await manager.compareSnapshots(snapshot1, snapshot1);
    expect(identical.identical).toBe(true);
    expect(identical.difference).toBeNull();

    const different = await manager.compareSnapshots(snapshot1, snapshot2);
    expect(different.identical).toBe(false);
    expect(different.difference).toBeDefined();
  });
});

describe("StagedChangesetStorage", () => {
  // Helper to create isolated test directory for each test
  const withTestDir = async (testFn: (testDir: string) => Promise<void>) => {
    const testDir = await mkdtemp(join(tmpdir(), "dr-storage-test-"));
    try {
      await testFn(testDir);
    } finally {
      try {
        await rm(testDir, { recursive: true });
      } catch {
        // Ignore
      }
    }
  };

  it("should create changeset with YAML files", async () => {
    await withTestDir(async (testDir) => {
      const storage = new StagedChangesetStorage(testDir);
      const changeset = await storage.create(
        "test-001",
        "Test Changeset",
        "Test description",
        "sha256:abc123"
      );

      expect(changeset.id).toBe("test-001");
      expect(changeset.name).toBe("Test Changeset");
      expect(changeset.baseSnapshot).toBe("sha256:abc123");
      expect(changeset.status).toBe("staged");
    });
  });

  it("should load changeset from YAML files", async () => {
    await withTestDir(async (testDir) => {
      const storage = new StagedChangesetStorage(testDir);
      await storage.create("load-test", "Load Test", "Test", "sha256:def456");

      const loaded = await storage.load("load-test");

      expect(loaded).not.toBeNull();
      expect(loaded?.name).toBe("Load Test");
      expect(loaded?.baseSnapshot).toBe("sha256:def456");
    });
  });

  it("should return null for non-existent changeset", async () => {
    await withTestDir(async (testDir) => {
      const storage = new StagedChangesetStorage(testDir);
      const loaded = await storage.load("non-existent");

      expect(loaded).toBeNull();
    });
  });

  it("should save changeset with updates", async () => {
    await withTestDir(async (testDir) => {
      const storage = new StagedChangesetStorage(testDir);
      let changeset = await storage.create("save-test", "Save Test", "Test", "sha256:xyz789");

      // Add changes
      changeset.addChange("add", "elem-1", "api", undefined, { name: "New" });
      changeset.addChange("update", "elem-2", "application", {}, {});

      // Save
      await storage.save(changeset);

      // Reload and verify
      const loaded = await storage.load("save-test");
      expect(loaded?.changes).toHaveLength(2);
      expect(loaded?.stats?.additions).toBe(1);
      expect(loaded?.stats?.modifications).toBe(1);
    });
  });

  it("should list all changesets", async () => {
    await withTestDir(async (testDir) => {
      const storage = new StagedChangesetStorage(testDir);

      // Create test changesets
      await storage.create("cs-1", "Changeset 1", "", "sha256:aaa");
      await storage.create("cs-2", "Changeset 2", "", "sha256:bbb");

      const list = await storage.list();

      expect(list.length).toBeGreaterThanOrEqual(2);
      const ids = list.map((c) => c.id);
      expect(ids).toContain("cs-1");
      expect(ids).toContain("cs-2");
    });
  });

  it("should delete changeset", async () => {
    await withTestDir(async (testDir) => {
      const storage = new StagedChangesetStorage(testDir);

      // Create and delete
      await storage.create("to-delete", "To Delete", "", "sha256:zzz");
      let loaded = await storage.load("to-delete");
      expect(loaded).not.toBeNull();

      await storage.delete("to-delete");
      loaded = await storage.load("to-delete");
      expect(loaded).toBeNull();
    });
  });

  it("should throw error when deleting non-existent changeset", async () => {
    await withTestDir(async (testDir) => {
      const storage = new StagedChangesetStorage(testDir);

      try {
        await storage.delete("non-existent");
        expect(true).toBe(false); // Should not reach
      } catch (error) {
        expect(error instanceof Error).toBe(true);
      }
    });
  });

  it("should add change to changeset", async () => {
    await withTestDir(async (testDir) => {
      const storage = new StagedChangesetStorage(testDir);
      await storage.create("change-test", "Change Test", "", "sha256:aaa");

      await storage.addChanges("change-test", [{
        type: "add",
        elementId: "elem-1",
        layerName: "api",
        timestamp: new Date().toISOString(),
        after: { name: "New Element" },
      }]);

      const loaded = await storage.load("change-test");
      expect(loaded?.changes).toHaveLength(1);
      expect(loaded?.changes[0].elementId).toBe("elem-1");
    });
  });

  it("should remove change from changeset", async () => {
    await withTestDir(async (testDir) => {
      const storage = new StagedChangesetStorage(testDir);
      await storage.create("remove-test", "Remove Test", "", "sha256:aaa");

      // Add multiple changes
      await storage.addChanges("remove-test", [{
        type: "add",
        elementId: "elem-1",
        layerName: "api",
        timestamp: new Date().toISOString(),
        after: { name: "Elem 1" },
      }]);

      await storage.addChanges("remove-test", [{
        type: "add",
        elementId: "elem-2",
        layerName: "api",
        timestamp: new Date().toISOString(),
        after: { name: "Elem 2" },
      }]);

      // Remove one
      await storage.addChanges("remove-test", [], [], ["elem-1"]);

      const loaded = await storage.load("remove-test");
      expect(loaded?.changes).toHaveLength(1);
      expect(loaded?.changes[0].elementId).toBe("elem-2");
    });
  });

  describe("ID sanitization edge cases", () => {
    it("should handle IDs starting with numbers", async () => {
      await withTestDir(async (testDir) => {
        const storage = new StagedChangesetStorage(testDir);
        const changeset = await storage.create("123-test", "test", undefined, "snapshot");
        expect(changeset.id).toBeDefined();
        // Verify the ID starts with a number (not prefixed or removed)
        expect(changeset.id).toMatch(/^123/);
      });
    });

    it("should handle IDs longer than 100 characters", async () => {
      await withTestDir(async (testDir) => {
        const storage = new StagedChangesetStorage(testDir);
        const longId = "a".repeat(150);
        const changeset = await storage.create(longId, "test", undefined, "snapshot");
        // Verify the ID is created (behavior: preserve full length)
        expect(changeset.id).toBeDefined();
        expect(changeset.id).toBe("a".repeat(150));
      });
    });

    it("should sanitize IDs with special characters", async () => {
      await withTestDir(async (testDir) => {
        const storage = new StagedChangesetStorage(testDir);
        const changeset = await storage.create("test@#$%-feature", "test", undefined, "snapshot");
        // Should sanitize special characters out (@ # $ % removed)
        expect(changeset.id).toBeDefined();
        expect(changeset.id).toMatch(/^[a-z0-9-]+$/);
        expect(changeset.id).toBe("test-feature");
      });
    });

    it("should reject IDs that become empty after sanitization", async () => {
      await withTestDir(async (testDir) => {
        const storage = new StagedChangesetStorage(testDir);
        await expect(storage.create("@#$%", "test", undefined, "snapshot")).rejects.toThrow();
      });
    });
  });
});
