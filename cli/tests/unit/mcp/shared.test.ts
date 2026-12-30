/**
 * Unit tests for MCP shared tool helpers (`cli/src/mcp/tools/shared.ts`):
 * `loadModel`'s error translation, the model cache, and `runTool`'s
 * unconditional stderr logging.
 */

import { describe, it, expect, vi, beforeEach, spyOn } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadModel,
  reloadModel,
  clearModelCache,
  runTool,
  jsonResult,
} from "../../../src/mcp/tools/shared.js";
import { CLIError, ModelNotFoundError, ErrorCategory } from "../../../src/utils/errors.js";
import { Model } from "../../../src/core/model.js";
import { trackModelWrite } from "../../../src/core/model-write-tracker.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { McpSessionRoot, runInMcpSession } from "../../../src/mcp/project-root.js";
import { createTestWorkdir } from "../../helpers/golden-copy.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { landedChangeHash, writeLandedRecord } from "../../../src/core/landed-part-records.js";

function tmpProjectDir(): string {
  return join(tmpdir(), `dr-mcp-shared-unit-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

describe("MCP shared tool helpers", () => {
  describe("loadModel", () => {
    it("translates 'No DR project found' into a ModelNotFoundError", async () => {
      const rootPath = tmpProjectDir();
      await mkdir(rootPath, { recursive: true });
      try {
        await expect(loadModel(rootPath)).rejects.toThrow(ModelNotFoundError);
      } finally {
        await rm(rootPath, { recursive: true, force: true });
      }
    });

    it("translates 'but no model found' into a ModelNotFoundError", async () => {
      const rootPath = tmpProjectDir();
      await mkdir(join(rootPath, "documentation-robotics"), { recursive: true });
      try {
        await expect(loadModel(rootPath)).rejects.toThrow(ModelNotFoundError);
      } finally {
        await rm(rootPath, { recursive: true, force: true });
      }
    });

    it("translates the DR_MODEL_PATH 'Model not found' error into a ModelNotFoundError", async () => {
      const rootPath = tmpProjectDir();
      await mkdir(rootPath, { recursive: true });
      const previous = process.env.DR_MODEL_PATH;
      process.env.DR_MODEL_PATH = join(rootPath, "manifest.yaml");
      try {
        await expect(loadModel(rootPath)).rejects.toThrow(ModelNotFoundError);
      } finally {
        if (previous === undefined) {
          delete process.env.DR_MODEL_PATH;
        } else {
          process.env.DR_MODEL_PATH = previous;
        }
        await rm(rootPath, { recursive: true, force: true });
      }
    });

    it("re-throws CLIError instances from Model.load unchanged", async () => {
      // ModelNotFoundError produced above is itself a CLIError; confirm loadModel
      // preserves category/suggestions rather than re-wrapping it generically.
      const rootPath = tmpProjectDir();
      await mkdir(rootPath, { recursive: true });
      try {
        await expect(loadModel(rootPath)).rejects.toMatchObject({
          name: "ModelNotFoundError",
          exitCode: ErrorCategory.NOT_FOUND,
        });
      } finally {
        await rm(rootPath, { recursive: true, force: true });
      }
    });
  });

  describe("a session root with no model (#1723)", () => {
    it("names the root, where it came from and the registered checkouts, and says to pass rootPath", async () => {
      const root = tmpProjectDir();
      await mkdir(root, { recursive: true });
      const checkout = join(root, "repo");
      const session = new McpSessionRoot({
        fallback: root,
        resolver: {
          resolve: async () => null,
          checkoutsUnder: async (under) => (under === root ? [checkout] : []),
        },
      });
      try {
        const error = await runInMcpSession(session, () => loadModel()).then(
          () => null,
          (e) => e
        );
        expect(error).toBeInstanceOf(ModelNotFoundError);
        expect(error.message).toContain(`No DR model at ${root}`);
        expect(error.message).toContain("the folder the server was launched in");
        expect(error.message).toContain(`Nearest checkouts with a model: ${checkout}`);
        expect(error.message).toContain("Pass rootPath");
        expect(error.mcpSuggestions[0]).toContain("Pass rootPath");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("names at most three checkouts and counts the rest (#1906, #1925)", async () => {
      const root = tmpProjectDir();
      await mkdir(root, { recursive: true });
      const many = Array.from({ length: 8 }, (_, i) => join(root, `wt${i}`));
      const session = new McpSessionRoot({ fallback: root, resolver: { resolve: async () => null, checkoutsUnder: async () => many } });
      try {
        const error = await runInMcpSession(session, () => loadModel()).then(
          () => null,
          (e) => e
        );
        expect(error.message).toContain(`${many[2]}`);
        expect(error.message).toContain("5 more are registered under it");
        expect(error.message).not.toContain(many[3]);
        // The fix leads, and the suggestions don't list the registry either.
        expect(error.message.startsWith("Pass rootPath")).toBe(true);
        expect(error.mcpSuggestions.join("\n")).not.toContain(many[3]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("lists no checkouts when the registry knows none", async () => {
      const root = tmpProjectDir();
      await mkdir(root, { recursive: true });
      const session = new McpSessionRoot({ fallback: root });
      try {
        const error = await runInMcpSession(session, () => loadModel()).then(
          () => null,
          (e) => e
        );
        expect(error.message).not.toContain("registered under");
        expect(error.message).toContain("Pass rootPath");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("model cache", () => {
    beforeEach(() => {
      clearModelCache();
    });

    it("returns the identical Model instance across repeated loadModel() calls (cache hit)", async () => {
      const workdir = await createTestWorkdir();
      try {
        const first = await loadModel(workdir.path);
        const second = await loadModel(workdir.path);
        expect(second).toBe(first);
      } finally {
        await workdir.cleanup();
      }
    });

    it("rereads when a changeset the active one depends on changes, however far down (#2893)", async () => {
      const workdir = await createTestWorkdir();
      const write = async (id: string, dependsOn: string[], note = "") => {
        const dir = join(workdir.path, "documentation-robotics", "changesets", id);
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, "metadata.yaml"),
          stringifyYaml({ id, name: id, description: note, created: "2026-01-01T00:00:00.000Z", status: "staged", baseSnapshot: "", ...(dependsOn.length ? { dependsOn } : {}) })
        );
        await writeFile(join(dir, "changes.yaml"), "[]\n");
      };
      try {
        await write("base-plan", []);
        await write("middle-plan", ["base-plan"]);
        await write("top-plan", ["middle-plan", "gone-plan"]);
        await writeFile(join(workdir.path, "documentation-robotics", "changesets", ".active"), "top-plan\n");
        const first = await loadModel(workdir.path);
        expect(first.getActiveChangesetId()).toBe("top-plan");
        expect(await loadModel(workdir.path)).toBe(first);

        // Another process stages into the changeset at the bottom of the chain.
        await write("base-plan", [], "changed elsewhere");
        const second = await loadModel(workdir.path);
        expect(second).not.toBe(first);
        expect(await loadModel(workdir.path)).toBe(second);

        // And one that was missing appears.
        await write("gone-plan", []);
        expect(await loadModel(workdir.path)).not.toBe(second);
      } finally {
        await workdir.cleanup();
      }
    });

    it("reads again after a write that is refused, so the retry is not taken as already there (#2893)", async () => {
      const workdir = await createTestWorkdir();
      const goal = "motivation.goal.refused-write";
      const description = async () => (await (await loadModel(workdir.path)).getLayer("motivation"))?.getElement(goal)?.description;
      try {
        const added = await modelAddHandler({ rootPath: workdir.path, layer: "motivation", type: "goal", name: "Refused Write", description: "stored", attributes: { priority: "low" } });
        expect(added.isError).toBeUndefined();
        const plan = await changesetCreateHandler({ rootPath: workdir.path, name: "refused-write-plan" });
        expect(plan.isError).toBeUndefined();

        for (const [form, args] of [
          ["one", (text: string) => ({ rootPath: workdir.path, id: goal, description: text })],
          ["list", (text: string) => ({ rootPath: workdir.path, updates: [{ id: goal, description: text }] })],
        ] as const) {
          const before = await description();
          // As when another process holds the changeset's lock: the element is changed in memory, nothing is stored.
          const stage = spyOn(StagingAreaManager.prototype, "stage").mockRejectedValue(new Error("Lock acquisition failed"));
          const restage = spyOn(StagingAreaManager.prototype, "restage").mockRejectedValue(new Error("Lock acquisition failed"));
          let answer;
          try {
            answer = await modelUpdateHandler(args(`sent as ${form}`));
          } finally {
            stage.mockRestore();
            restage.mockRestore();
          }
          expect(JSON.stringify(answer.content)).toContain("Lock acquisition failed");
          expect(await description()).toBe(before);

          const retried = await modelUpdateHandler(args(`sent as ${form}`));
          expect(retried.isError).toBeUndefined();
          expect(await description()).toBe(`sent as ${form}`);
        }
      } finally {
        await workdir.cleanup();
      }
    });

    it("keeps a model whose active changeset depends on one with damaged metadata (#2893)", async () => {
      const workdir = await createTestWorkdir();
      const changesets = join(workdir.path, "documentation-robotics", "changesets");
      try {
        for (const id of ["top-plan", "torn-plan"]) {
          await mkdir(join(changesets, id), { recursive: true });
          await writeFile(join(changesets, id, "changes.yaml"), "[]\n");
        }
        await writeFile(
          join(changesets, "top-plan", "metadata.yaml"),
          stringifyYaml({ id: "top-plan", name: "top-plan", created: "2026-01-01T00:00:00.000Z", status: "staged", baseSnapshot: "", dependsOn: ["torn-plan", "???"] })
        );
        await writeFile(join(changesets, "torn-plan", "metadata.yaml"), "<<<<<<< HEAD\ndependsOn: [\n=======\n");
        await writeFile(join(changesets, ".active"), "top-plan\n");
        const first = await loadModel(workdir.path);
        expect(await loadModel(workdir.path)).toBe(first);
      } finally {
        await workdir.cleanup();
      }
    });

    it("returns a different instance than a prior loadModel() after reloadModel() (cache replacement)", async () => {
      const workdir = await createTestWorkdir();
      try {
        const loaded = await loadModel(workdir.path);
        const reloaded = await reloadModel(workdir.path);
        expect(reloaded).not.toBe(loaded);

        // Subsequent loadModel() calls should now return the reloaded instance.
        const cached = await loadModel(workdir.path);
        expect(cached).toBe(reloaded);
      } finally {
        await workdir.cleanup();
      }
    });

    it("rereads the model when another process changed its files (a landing, a pull, a hand edit)", async () => {
      const workdir = await createTestWorkdir();
      try {
        const cached = await loadModel(workdir.path);
        // `dr changeset commit` in a terminal, or the viewer's Apply: another Model writes the files.
        const elsewhere = await Model.load(workdir.path, { lazyLoad: false });
        elsewhere.manifest.description = "changed outside the MCP server";
        await elsewhere.saveManifest();

        const fresh = await loadModel(workdir.path);
        expect(fresh).not.toBe(cached);
        expect(fresh.manifest.description).toBe("changed outside the MCP server");
        // And it is cached again until the files change.
        expect(await loadModel(workdir.path)).toBe(fresh);
      } finally {
        await workdir.cleanup();
      }
    });

    it("rereads the model when a changeset is activated outside the server, and sees what is staged into it there", async () => {
      const workdir = await createTestWorkdir();
      try {
        const cached = await loadModel(workdir.path);
        expect(cached.getActiveChangesetId()).toBeNull();
        // Another cache key stands in for another process: the cache under workdir.path is untouched.
        const elsewhere = `${workdir.path}/`;
        const created = await changesetCreateHandler({ name: "made-elsewhere", rootPath: elsewhere });
        expect(created.isError).toBeUndefined();
        const id = JSON.parse((created.content[0] as { text: string }).text).id as string;

        const activated = await loadModel(workdir.path);
        expect(activated).not.toBe(cached);
        expect(activated.getActiveChangesetId()).toBe(id);

        const added = await modelAddHandler({ layer: "application", type: "applicationfunction", name: "refund-elsewhere", rootPath: elsewhere });
        expect(added.isError).toBeUndefined();
        const staged = await loadModel(workdir.path);
        expect(staged).not.toBe(activated);
        expect((await staged.getLayer("application"))?.getElement("application.applicationfunction.refund-elsewhere")).toBeDefined();
      } finally {
        await workdir.cleanup();
      }
    });

    it("rereads the model when a part record arrives in the active plan's landed/ folder (#2167)", async () => {
      const workdir = await createTestWorkdir();
      try {
        const elsewhere = `${workdir.path}/`;
        const created = await changesetCreateHandler({ name: "plan-with-parts", rootPath: elsewhere });
        const id = JSON.parse((created.content[0] as { text: string }).text).id as string;
        await modelAddHandler({ layer: "application", type: "applicationfunction", name: "landed-elsewhere", rootPath: elsewhere });
        const cached = await loadModel(workdir.path);
        expect((await cached.getLayer("application"))?.getElement("application.applicationfunction.landed-elsewhere")).toBeDefined();

        // A pull brings in another branch's part record and nothing else: the load drops the change it names.
        const storage = new StagedChangesetStorage(workdir.path);
        const plan = await storage.load(id);
        const change = plan!.changes.find((c) => c.elementId === "application.applicationfunction.landed-elsewhere")!;
        await writeLandedRecord(storage.getChangesetPath(id), {
          changeset: "plan-with-parts-landed-abcdef12",
          id: "changeset-part",
          at: new Date().toISOString(),
          selection: "ids",
          elements: [change.elementId],
          relationships: 0,
          changes: [{ sequence: change.sequenceNumber, hash: landedChangeHash(change) }],
        });

        const fresh = await loadModel(workdir.path);
        expect(fresh).not.toBe(cached);
        expect((await fresh.getLayer("application"))?.getElement("application.applicationfunction.landed-elsewhere")).toBeUndefined();
      } finally {
        await workdir.cleanup();
      }
    });

    it("keeps the server's own writes through the cached model", async () => {
      const workdir = await createTestWorkdir();
      try {
        const cached = await loadModel(workdir.path);
        cached.manifest.description = "written by a tool";
        await cached.saveManifest();

        const next = await loadModel(workdir.path);
        expect(next.manifest.description).toBe("written by a tool");
      } finally {
        await workdir.cleanup();
      }
    });

    it("rereads a model that changed during its first read", async () => {
      const workdir = await createTestWorkdir();
      const manifestPath = join(workdir.path, "documentation-robotics", "model", "manifest.yaml");
      const realLoad = Model.load.bind(Model);
      // Another process lands a change while the server reads the model for the first time.
      const loadSpy = vi.spyOn(Model, "load").mockImplementationOnce(async (startPath, options) => {
        const model = await realLoad(startPath, options);
        const manifest = parseYaml(await readFile(manifestPath, "utf-8"));
        manifest.project = { ...manifest.project, description: "landed during the first read" };
        await writeFile(manifestPath, stringifyYaml(manifest));
        return model;
      });
      try {
        const first = await loadModel(workdir.path);
        const next = await loadModel(workdir.path);
        expect(next).not.toBe(first);
        expect(next.manifest.description).toBe("landed during the first read");
      } finally {
        loadSpy.mockRestore();
        await workdir.cleanup();
      }
    });

    it("reads again when a write in this process begins during the read", async () => {
      const workdir = await createTestWorkdir();
      const manifestPath = join(workdir.path, "documentation-robotics", "model", "manifest.yaml");
      const realLoad = Model.load.bind(Model);
      // The read finishes from the old files; a landing in this process begins before it resolves.
      const loadSpy = vi.spyOn(Model, "load").mockImplementationOnce(async (startPath, options) => {
        const model = await realLoad(startPath, options);
        await trackModelWrite(workdir.path, undefined, async () => {
          const manifest = parseYaml(await readFile(manifestPath, "utf-8"));
          manifest.project = { ...manifest.project, description: "landed during the read" };
          await writeFile(manifestPath, stringifyYaml(manifest));
        });
        return model;
      });
      try {
        const model = await loadModel(workdir.path);
        expect(model.manifest.description).toBe("landed during the read");
        expect(loadSpy).toHaveBeenCalledTimes(2);
      } finally {
        loadSpy.mockRestore();
        await workdir.cleanup();
      }
    });

    it("rereads after another writer lands a change, even when the cached model saves before the next load", async () => {
      const workdir = await createTestWorkdir();
      try {
        const cached = await loadModel(workdir.path);
        // Another Model in this process (changeset_commit's own load, say) lands a change.
        const elsewhere = await Model.load(workdir.path, { lazyLoad: false });
        const layer = (await elsewhere.getLayer("motivation"))!;
        const element = layer.listElements()[0];
        element.name = "Landed by another writer";
        layer.updateElement(element);
        await elsewhere.saveLayer("motivation");
        // A call still holding the model from before that landing saves through it.
        await cached.saveManifest();

        const next = await loadModel(workdir.path);
        expect(next).not.toBe(cached);
        expect((await next.getLayer("motivation"))!.getElement(element.id)?.name).toBe("Landed by another writer");
      } finally {
        await workdir.cleanup();
      }
    });

    it("rereads after the cached model's own write fails", async () => {
      const workdir = await createTestWorkdir();
      try {
        const cached = await loadModel(workdir.path);
        const layer = (await cached.getLayer("motivation"))!;
        const element = layer.listElements()[0];
        // A cascade delete edits the model in memory, then its save fails.
        layer.deleteElement(element.id);
        const writeSpy = vi
          .spyOn(Model.prototype as unknown as { writeLayer: (name: string) => Promise<void> }, "writeLayer")
          .mockImplementation(async () => {
            throw new Error("EIO: i/o error");
          });
        try {
          await expect(cached.saveLayer("motivation")).rejects.toThrow("EIO");
        } finally {
          writeSpy.mockRestore();
        }

        const next = await loadModel(workdir.path);
        expect(next).not.toBe(cached);
        expect((await next.getLayer("motivation"))!.getElement(element.id)).toBeDefined();
      } finally {
        await workdir.cleanup();
      }
    });

    it("keeps every element when two model_add calls run in parallel over a large layer", async () => {
      const workdir = await createTestWorkdir();
      const layerDir = join(workdir.path, "documentation-robotics", "model", "01_motivation");
      const types = ["assessment", "constraint", "driver", "goal", "meaning", "outcome", "principle", "requirement", "stakeholder", "value"];
      const perType = 50;
      try {
        for (const type of types) {
          let yaml = "";
          for (let n = 0; n < perType; n++) {
            const id = `motivation.${type}.bulk-${n}`;
            yaml += `${id}:\n  id: ${crypto.randomUUID()}\n  path: ${id}\n  spec_node_id: motivation.${type}\n  type: ${type}\n  layer_id: motivation\n  name: Bulk ${n}\n  description: Item ${n}\n`;
          }
          await writeFile(join(layerDir, `${type}.yaml`), yaml);
        }
        // A layer save removes the layer's files and writes them one by one: a second call that
        // reread the model while the first is saving would see part of the layer and save that.
        for (const delay of [1, 3, 6]) {
          clearModelCache();
          const before = (await (await loadModel(workdir.path)).getLayer("motivation"))!.listElements().length;
          const add = (name: string) =>
            modelAddHandler({ layer: "motivation", type: "goal", name, description: "d", attributes: { priority: "high" }, rootPath: workdir.path });
          const first = add(`parallel-a-${delay}`);
          await new Promise((resolve) => setTimeout(resolve, delay));
          const results = await Promise.all([first, add(`parallel-b-${delay}`)]);
          expect(results.map((r) => r.isError)).toEqual([undefined, undefined]);

          const onDisk = await Model.load(workdir.path, { lazyLoad: false });
          expect((await onDisk.getLayer("motivation"))!.listElements().length).toBe(before + 2);
        }
      } finally {
        await workdir.cleanup();
      }
    }, 60000);

    it("evicts a failed loadModel() so a subsequent call retries (cache eviction on failure)", async () => {
      const rootPath = tmpProjectDir();
      await mkdir(rootPath, { recursive: true });
      try {
        await expect(loadModel(rootPath)).rejects.toThrow(ModelNotFoundError);

        // The failure must not have poisoned the cache: a retry should hit disk
        // again rather than replay the cached rejection.
        const loadSpy = vi.spyOn(Model, "load").mockResolvedValueOnce({} as Model);
        try {
          await expect(loadModel(rootPath)).resolves.toBeDefined();
          expect(loadSpy).toHaveBeenCalledTimes(1);
        } finally {
          loadSpy.mockRestore();
        }
      } finally {
        await rm(rootPath, { recursive: true, force: true });
      }
    });

    it("does not let a stale rejection from an older promise evict a newer cache entry (race fix)", async () => {
      const rootPath = tmpProjectDir();
      // A manifest for the cache to fingerprint (with no model files, every load would reread).
      await mkdir(join(rootPath, "documentation-robotics", "model"), { recursive: true });
      await writeFile(join(rootPath, "documentation-robotics", "model", "manifest.yaml"), "version: 0.1.0\n");

      // loadModel("A") creates P1 (kept pending); reloadModel("A") then replaces
      // the cache entry with P2, which resolves immediately. P1 rejecting afterwards
      // must not evict P2 from the cache.
      let rejectFirst: (error: unknown) => void = () => {};
      const firstLoad = new Promise<Model>((_resolve, reject) => {
        rejectFirst = reject;
      });
      const secondModel = {} as Model;
      const loadSpy = vi
        .spyOn(Model, "load")
        .mockImplementationOnce(() => firstLoad)
        .mockImplementationOnce(async () => secondModel);

      try {
        const p1 = loadModel(rootPath);
        p1.catch(() => {}); // expected to reject later; avoid an unhandled-rejection warning

        const reloaded = await reloadModel(rootPath);
        expect(reloaded).toBe(secondModel);

        rejectFirst(new Error("stale failure"));
        // Flush the microtask queue so the stale .catch() handler runs.
        await new Promise((resolve) => setTimeout(resolve, 0));

        const cached = await loadModel(rootPath);
        expect(cached).toBe(reloaded);
        expect(loadSpy).toHaveBeenCalledTimes(2);
      } finally {
        loadSpy.mockRestore();
        await rm(rootPath, { recursive: true, force: true });
      }
    });
  });

  describe("runTool", () => {
    it("logs the error to stderr and returns a structured result for a CLIError", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const result = await runTool(async () => {
          throw new CLIError("boom", ErrorCategory.VALIDATION, ["fix it"]);
        });
        expect(result.isError).toBe(true);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy.mock.calls[0][0]).toContain("boom");
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("logs the stack trace to stderr for a generic Error", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const result = await runTool(async () => {
          throw new Error("unexpected failure");
        });
        expect(result.isError).toBe(true);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        const logged = errorSpy.mock.calls[0][0] as string;
        expect(logged).toContain("unexpected failure");
        expect(logged).toContain("Error:");
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("does not log anything when the handler succeeds", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const result = await runTool(async () => jsonResult({ ok: true }));
        expect(result.isError).toBeUndefined();
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });
  });
});
