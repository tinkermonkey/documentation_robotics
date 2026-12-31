/**
 * Integration tests: the dr CLI's write commands stage what the MCP tools stage.
 *
 * - #2045: `dr relationship add` given UUIDs stages the relationship against the path ids.
 * - #2046: `dr delete` of an element the changeset itself adds unstages the add and the
 *   relationships naming it, instead of staging a delete over them.
 * - #2022: `dr update --add-source-location <file>[:symbol]` (repeatable) adds locations beside
 *   the element's others; `--source-file` replaces them.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTestWorkdir } from "../helpers/golden-copy.js";
import { Model } from "../../src/core/model.js";
import { StagingAreaManager } from "../../src/core/staging-area.js";
import { StagedChangesetStorage } from "../../src/core/staged-changeset-storage.js";
import { runDr } from "../helpers/cli-runner.js";

const A = "application.applicationcomponent.comp-a";
const B = "application.applicationcomponent.comp-b";

describe("dr write commands stage what the MCP tools stage", () => {
  let TEST_DIR: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const workdir = await createTestWorkdir();
    TEST_DIR = workdir.path;
    cleanup = workdir.cleanup;
  });

  afterEach(async () => {
    try {
      await cleanup();
    } catch {
      // ignore
    }
  });

  async function dr(args: string[]): Promise<string> {
    const result = await runDr(args, { cwd: TEST_DIR });
    if (result.exitCode !== 0) throw new Error(`dr ${args.join(" ")} exited ${result.exitCode}: ${result.stderr}${result.stdout}`);
    return result.stdout;
  }

  async function addComponent(name: string, extra: string[] = []): Promise<void> {
    await dr(["add", "application", "component", name, "--description", "x", "--attributes", '{"type":"internal"}', ...extra]);
  }

  async function activateChangeset(): Promise<void> {
    await dr(["changeset", "create", "cs"]);
    await dr(["changeset", "activate", "cs"]);
  }

  /** What the active changeset stages, as `type elementId`. */
  async function staged(): Promise<string[]> {
    const model = await Model.load(TEST_DIR, { lazyLoad: false });
    const active = await new StagingAreaManager(TEST_DIR, model).getActive();
    expect(active).not.toBeNull();
    return active!.changes.map((c) => `${c.type} ${c.elementId}`);
  }

  async function uuidOf(path: string): Promise<string> {
    const model = await Model.load(TEST_DIR, { lazyLoad: false });
    const element = model.getElementById(path);
    expect(element).toBeDefined();
    return element!.id;
  }

  describe("#2695: changeset unstage keeps an as-built record's account of its files true", () => {
    /** The active changeset with an extraction record beside it, whose `files` this reads. */
    async function withRecord(): Promise<() => Promise<unknown>> {
      const active = await new StagingAreaManager(TEST_DIR, await Model.load(TEST_DIR, { lazyLoad: false })).getActive();
      const file = join(TEST_DIR, "documentation-robotics/changesets", active!.id!, "extraction.json");
      const summary = { version: 1, changesetId: active!.id, changesetName: "cs", gitHead: "abc", since: "main", staged: [], files: { undecided: [], notRead: [] } };
      await writeFile(file, JSON.stringify(summary));
      return async () => JSON.parse(await readFile(file, "utf-8")).files;
    }

    it("makes it unknown for an element, and leaves it for a relationship", async () => {
      await addComponent("Comp A");
      await addComponent("Comp B");
      await activateChangeset();
      await dr(["relationship", "add", A, B, "--predicate", "uses"]);
      await addComponent("Comp C");
      const files = await withRecord();
      await dr(["changeset", "unstage", `${A}::uses::${B}`]);
      expect(await files()).toEqual({ undecided: [], notRead: [] });
      await dr(["changeset", "unstage", "application.applicationcomponent.comp-c"]);
      expect(await staged()).toEqual([]);
      expect(await files()).toBeUndefined();
    });
  });

  describe("#2045: relationship add binds to path ids", () => {
    it("stages the path ids when given the UUIDs of base elements", async () => {
      await addComponent("Comp A");
      await addComponent("Comp B");
      const [a, b] = [await uuidOf(A), await uuidOf(B)];
      await activateChangeset();

      await dr(["relationship", "add", a, b, "--predicate", "uses"]);

      expect(await staged()).toEqual([`relationship-add ${A}::uses::${B}`]);
      const model = await Model.load(TEST_DIR, { lazyLoad: false });
      const active = await new StagingAreaManager(TEST_DIR, model).getActive();
      expect(active!.changes[0].after).toMatchObject({ source: A, target: B, predicate: "uses" });
    });

    it("stages the same change whether given UUIDs or path ids, and finds the duplicate", async () => {
      await addComponent("Comp A");
      await addComponent("Comp B");
      const [a, b] = [await uuidOf(A), await uuidOf(B)];
      await activateChangeset();

      await dr(["relationship", "add", A, B, "--predicate", "uses"]);
      const again = await dr(["relationship", "add", a, b, "--predicate", "uses"]);

      expect(again).toContain("already exists");
      expect(await staged()).toEqual([`relationship-add ${A}::uses::${B}`]);
    });

    it("stages the path ids of elements the changeset adds, given their UUIDs", async () => {
      await activateChangeset();
      await addComponent("Comp A");
      await addComponent("Comp B");
      const model = await Model.load(TEST_DIR, { lazyLoad: false });
      const added = (await new StagingAreaManager(TEST_DIR, model).getActive())!.changes.map(
        (c) => (c.after as { id?: string } | undefined)?.id
      );
      expect(added.every((id) => typeof id === "string")).toBe(true);

      await dr(["relationship", "add", added[0]!, added[1]!, "--predicate", "uses"]);

      expect((await staged()).filter((c) => c.startsWith("relationship-add"))).toEqual([
        `relationship-add ${A}::uses::${B}`,
      ]);
    });
  });

  describe("#2046: delete of an element the changeset adds", () => {
    it("unstages the add and its relationships, leaving nothing of the element", async () => {
      await addComponent("Comp A");
      await activateChangeset();
      await addComponent("Comp B");
      await dr(["relationship", "add", B, A, "--predicate", "uses"]);
      expect(await staged()).toEqual([`add ${B}`, `relationship-add ${B}::uses::${A}`]);

      const out = await dr(["delete", B, "--force"]);

      expect(out).toContain("unstaged");
      expect(await staged()).toEqual([]);
      expect((await Model.load(TEST_DIR, { lazyLoad: false })).getElementById(B)).toBeUndefined();
    });

    it("unstages relationships staged against the element's UUID too", async () => {
      await addComponent("Comp A");
      await activateChangeset();
      await addComponent("Comp B");
      await dr(["relationship", "add", B, A, "--predicate", "uses"]);
      // Rewrite the row the way 0.20.0 staged it for UUIDs: the add must still take it out.
      const model = await Model.load(TEST_DIR, { lazyLoad: false });
      const active = (await new StagingAreaManager(TEST_DIR, model).getActive())!;
      const storage = new StagedChangesetStorage(TEST_DIR);
      const changeset = (await storage.load(active.id))!;
      const uuid = (changeset.changes.find((c) => c.type === "add")!.after as { id: string }).id;
      const row = changeset.changes.find((c) => c.type === "relationship-add")!;
      row.elementId = `${uuid}::uses::${A}`;
      (row.after as { source: string }).source = uuid;
      await storage.save(changeset);

      await dr(["delete", B, "--force"]);

      expect(await staged()).toEqual([]);
    });

    it("still stages a delete (and its relationship removals) for an element in the base model", async () => {
      await addComponent("Comp A");
      await addComponent("Comp B");
      await dr(["relationship", "add", B, A, "--predicate", "uses"]);
      await activateChangeset();

      await dr(["delete", B, "--force"]);

      expect(await staged()).toEqual([`delete ${B}`, `relationship-delete ${B}::uses::${A}`]);
    });

    it("keeps the rest of the changeset when it unstages the add", async () => {
      await addComponent("Comp A");
      await activateChangeset();
      await addComponent("Comp B");
      await addComponent("Comp C");

      await dr(["delete", B, "--force"]);

      expect(await staged()).toEqual(["add application.applicationcomponent.comp-c"]);
    });
  });

  describe("#2022: update --add-source-location", () => {
    async function locationsOf(path: string): Promise<Array<{ file: string; symbol?: string }>> {
      const model = await Model.load(TEST_DIR, { lazyLoad: false });
      return model.getElementById(path)!.getSourceReference()?.locations ?? [];
    }

    it("adds locations beside the existing ones, repeatably", async () => {
      await addComponent("Comp A", ["--source-file", "src/a.ts", "--source-provenance", "manual"]);

      await dr([
        "update", A,
        "--add-source-location", "src/b.ts:helper",
        "--add-source-location", "src/c.ts",
      ]);

      expect(await locationsOf(A)).toEqual([
        { file: "src/a.ts" },
        { file: "src/b.ts", symbol: "helper" },
        { file: "src/c.ts" },
      ]);
    });

    it("does what the MCP model_update addSourceLocation does", async () => {
      await addComponent("Comp A", ["--source-file", "src/a.ts", "--source-provenance", "manual"]);
      await addComponent("Comp B", ["--source-file", "src/a.ts", "--source-provenance", "manual"]);
      await dr(["update", A, "--add-source-location", "src/b.ts:helper"]);

      const { modelUpdateHandler } = await import("../../src/mcp/tools/model-update.js");
      const { clearModelCache } = await import("../../src/mcp/tools/shared.js");
      clearModelCache();
      await modelUpdateHandler({ id: B, addSourceLocation: { file: "src/b.ts", symbol: "helper" }, rootPath: TEST_DIR });

      expect(await locationsOf(B)).toEqual(await locationsOf(A));
    });

    it("puts a symbol on the file's bare location, and never adds a location twice", async () => {
      await addComponent("Comp A", ["--source-file", "src/a.ts", "--source-provenance", "manual"]);

      await dr(["update", A, "--add-source-location", "src/a.ts:run", "--add-source-location", "src/a.ts:run"]);

      expect(await locationsOf(A)).toEqual([{ file: "src/a.ts", symbol: "run" }]);
    });

    it("stages the added locations in the active changeset, beside the base's", async () => {
      await addComponent("Comp A", ["--source-file", "src/a.ts", "--source-provenance", "manual"]);
      await activateChangeset();

      await dr(["update", A, "--add-source-location", "src/b.ts"]);

      const model = await Model.load(TEST_DIR, { lazyLoad: false });
      const active = await new StagingAreaManager(TEST_DIR, model).getActive();
      const update = active!.changes.find((c) => c.type === "update")!;
      expect(JSON.stringify(update.after)).toContain("src/a.ts");
      expect(JSON.stringify(update.after)).toContain("src/b.ts");
    });

    it("adds to an element the changeset itself adds", async () => {
      await activateChangeset();
      await addComponent("Comp A", ["--source-file", "src/a.ts", "--source-provenance", "manual"]);

      await dr(["update", A, "--add-source-location", "src/b.ts"]);

      const model = await Model.load(TEST_DIR, { lazyLoad: false });
      const active = await new StagingAreaManager(TEST_DIR, model).getActive();
      const add = active!.changes.find((c) => c.type === "add")!;
      expect(JSON.stringify(add.after)).toContain("src/a.ts");
      expect(JSON.stringify(add.after)).toContain("src/b.ts");
    });

    it("--source-file still replaces every location, and says so in its help", async () => {
      await addComponent("Comp A", ["--source-file", "src/a.ts", "--source-provenance", "manual"]);
      await dr(["update", A, "--add-source-location", "src/b.ts"]);

      await dr(["update", A, "--source-file", "src/c.ts"]);

      expect(await locationsOf(A)).toEqual([{ file: "src/c.ts" }]);
      const help = await dr(["update", "--help"]);
      expect(help).toContain("Replaces every source location");
      expect(help).toContain("--add-source-location");
    });

    it("--source-file keeps the symbols of a file the element has (#2567)", async () => {
      await addComponent("Comp A", ["--source-file", "src/a.ts", "--source-symbol", "run", "--source-provenance", "manual"]);

      await dr(["update", A, "--source-file", "src/a.ts"]);
      expect(await locationsOf(A)).toEqual([{ file: "src/a.ts", symbol: "run" }]);

      await dr(["update", A, "--source-file", "src/c.ts"]);
      expect(await locationsOf(A)).toEqual([{ file: "src/c.ts" }]);
    });

    it("refuses a value with no file and a clear with an add", async () => {
      await addComponent("Comp A", ["--source-file", "src/a.ts", "--source-provenance", "manual"]);

      const empty = await runDr(["update", A, "--add-source-location", ":sym"], { cwd: TEST_DIR });
      expect(empty.exitCode).not.toBe(0);
      expect(empty.stderr + empty.stdout).toContain("names no file");

      const clear = await runDr(["update", A, "--clear-source-reference", "--add-source-location", "src/b.ts"], {
        cwd: TEST_DIR,
      });
      expect(clear.exitCode).not.toBe(0);
      expect(await locationsOf(A)).toEqual([{ file: "src/a.ts" }]);
    });
  });
});
