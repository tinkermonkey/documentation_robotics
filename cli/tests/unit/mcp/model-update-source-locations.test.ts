/**
 * model_update and an element's source locations (#1260): a source file set by hand is 'manual',
 * sourceFile replaces the locations, and addSourceLocation / removeSourceLocation add or remove one
 * without touching the others.
 */

import { describe, it, expect } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { modelShowHandler } from "../../../src/mcp/tools/model-show.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";

const ID = "application.applicationfunction.load-orders";

async function newProject(): Promise<string> {
  clearModelCache();
  const rootPath = join(tmpdir(), `dr-update-locations-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Update Locations", version: "0.1.0" });
  await modelAddHandler({
    layer: "application",
    type: "applicationfunction",
    name: "load-orders",
    sourceFile: "src/orders.ts",
    sourceSymbol: "loadOrders",
    sourceProvenance: "extracted",
    rootPath,
  });
  return rootPath;
}

const parse = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0].text!);

async function reference(rootPath: string) {
  clearModelCache();
  return parse(await modelShowHandler({ id: ID, rootPath })).element.source_reference;
}

async function inEachMode(fn: (rootPath: string) => Promise<void>): Promise<void> {
  for (const staged of [false, true]) {
    const rootPath = await newProject();
    try {
      if (staged) await changesetCreateHandler({ name: "plan", rootPath });
      await fn(rootPath);
    } finally {
      clearModelCache();
      await rm(rootPath, { recursive: true, force: true });
    }
  }
}

describe("model_update and source locations (#1260)", () => {
  it("gives a source file set by hand 'manual', and replaces the locations with it", async () => {
    await inEachMode(async (rootPath) => {
      const result = parse(await modelUpdateHandler({ id: ID, sourceFile: "src/hooks/use-orders.ts", rootPath }));
      expect(result.changedFields).toContain("source_reference");
      expect(await reference(rootPath)).toEqual({ provenance: "manual", locations: [{ file: "src/hooks/use-orders.ts" }] });
    });
  });

  it("adds a second location beside the first, keeping the provenance", async () => {
    await inEachMode(async (rootPath) => {
      await modelUpdateHandler({ id: ID, addSourceLocation: { file: "src/hooks/use-orders.ts", symbol: "useOrders" }, rootPath });
      expect(await reference(rootPath)).toEqual({
        provenance: "extracted",
        locations: [
          { file: "src/orders.ts", symbol: "loadOrders" },
          { file: "src/hooks/use-orders.ts", symbol: "useOrders" },
        ],
      });
      // Never twice.
      const again = parse(
        await modelUpdateHandler({ id: ID, addSourceLocation: { file: "src/hooks/use-orders.ts", symbol: "useOrders" }, rootPath })
      );
      expect((await reference(rootPath)).locations.length).toBe(2);
      expect(again.status).not.toBe("invalid");
    });
  });

  it("removes one location, and the reference with its last one", async () => {
    await inEachMode(async (rootPath) => {
      await modelUpdateHandler({ id: ID, addSourceLocation: { file: "src/hooks/use-orders.ts" }, rootPath });
      await modelUpdateHandler({ id: ID, removeSourceLocation: { file: "src/orders.ts" }, rootPath });
      expect(await reference(rootPath)).toEqual({ provenance: "extracted", locations: [{ file: "src/hooks/use-orders.ts" }] });

      const last = parse(await modelUpdateHandler({ id: ID, removeSourceLocation: { file: "src/hooks/use-orders.ts" }, rootPath }));
      expect(last.warnings.join(" ")).toContain("its source reference was removed");
      expect(await reference(rootPath)).toBeUndefined();
    });
  });

  it("refuses a removal that matches nothing, naming the locations", async () => {
    const rootPath = await newProject();
    try {
      const nothing = await modelUpdateHandler({ id: ID, removeSourceLocation: { file: "src/elsewhere.ts" }, rootPath });
      expect(nothing.isError).toBe(true);
      expect(nothing.content[0].text).toContain("src/orders.ts#loadOrders");
      expect(await reference(rootPath)).toEqual({ provenance: "extracted", locations: [{ file: "src/orders.ts", symbol: "loadOrders" }] });
    } finally {
      clearModelCache();
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it("takes sourceFile and sourceSymbol with addSourceLocation: the first sets the primary location, the second adds another (#1939)", async () => {
    await inEachMode(async (rootPath) => {
      const result = parse(
        await modelUpdateHandler({
          id: ID,
          sourceFile: "src/a.ts",
          sourceSymbol: "a",
          addSourceLocation: { file: "src/b.ts", symbol: "b" },
          rootPath,
        })
      );
      expect(result.changedFields).toContain("source_reference");
      expect(await reference(rootPath)).toEqual({
        provenance: "manual",
        locations: [
          { file: "src/a.ts", symbol: "a" },
          { file: "src/b.ts", symbol: "b" },
        ],
      });
    });
  });

  it("keeps the provenance of a file the element has when sourceFile names it, and a removal acts on the locations sourceFile sets", async () => {
    await inEachMode(async (rootPath) => {
      // Removal goes after the replacement and before the add: nothing of the old reference is left to remove.
      const refused = await modelUpdateHandler({
        id: ID,
        sourceFile: "src/orders.ts",
        sourceSymbol: "loadAllOrders",
        removeSourceLocation: { file: "src/orders.ts", symbol: "loadOrders" },
        rootPath,
      });
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain("src/orders.ts#loadAllOrders");
      await modelUpdateHandler({
        id: ID,
        sourceFile: "src/orders.ts",
        sourceSymbol: "loadAllOrders",
        addSourceLocation: { file: "src/hooks.ts", symbol: "useOrders" },
        rootPath,
      });
      expect(await reference(rootPath)).toEqual({
        provenance: "extracted",
        locations: [
          { file: "src/orders.ts", symbol: "loadAllOrders" },
          { file: "src/hooks.ts", symbol: "useOrders" },
        ],
      });
    });
  });

  it("refuses clearSourceReference beside a location change, naming the call to make instead", async () => {
    const rootPath = await newProject();
    try {
      const both = await modelUpdateHandler({
        id: ID,
        clearSourceReference: true,
        addSourceLocation: { file: "src/b.ts" },
        rootPath,
      });
      expect(both.isError).toBe(true);
      expect(both.content[0].text).toContain("clearSourceReference removes the source reference");
      expect(both.content[0].text).toContain("alone");
      expect(await reference(rootPath)).toEqual({ provenance: "extracted", locations: [{ file: "src/orders.ts", symbol: "loadOrders" }] });
    } finally {
      clearModelCache();
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it("keeps the symbol when sourceFile names the file the element already has (#2567)", async () => {
    await inEachMode(async (rootPath) => {
      const same = parse(await modelUpdateHandler({ id: ID, sourceFile: "src/orders.ts", rootPath }));
      expect(same.status).toBe("unchanged");
      expect(await reference(rootPath)).toEqual({ provenance: "extracted", locations: [{ file: "src/orders.ts", symbol: "loadOrders" }] });

      // Its other files are still replaced, and every symbol of the named one stays.
      await modelUpdateHandler({ id: ID, addSourceLocation: { file: "src/orders.ts", symbol: "saveOrders" }, rootPath });
      await modelUpdateHandler({ id: ID, addSourceLocation: { file: "src/b.ts" }, rootPath });
      const narrowed = parse(await modelUpdateHandler({ id: ID, sourceFile: "src/orders.ts", rootPath }));
      expect((await reference(rootPath)).locations).toEqual([
        { file: "src/orders.ts", symbol: "loadOrders" },
        { file: "src/orders.ts", symbol: "saveOrders" },
      ]);
    });
  });

  it("keeps the repository when the element's own file and symbol are sent again", async () => {
    await inEachMode(async (rootPath) => {
      const repository = { sourceRepoRemote: "https://example.com/r.git", sourceRepoCommit: "a".repeat(40) };
      await modelUpdateHandler({ id: ID, sourceFile: "src/orders.ts", ...repository, rootPath });
      const same = parse(await modelUpdateHandler({ id: ID, sourceFile: "src/orders.ts", sourceSymbol: "loadOrders", rootPath }));
      expect(same.status).toBe("unchanged");
    });
  });

  it("takes sourceSymbol alone when the element already has it, and says how to add one among several files", async () => {
    await inEachMode(async (rootPath) => {
      await modelUpdateHandler({ id: ID, addSourceLocation: { file: "src/b.ts", symbol: "b" }, rootPath });
      const held = parse(await modelUpdateHandler({ id: ID, sourceSymbol: "b", rootPath }));
      expect(held.status).toBe("unchanged");

      const refused = await modelUpdateHandler({ id: ID, sourceSymbol: "c", rootPath });
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain("src/orders.ts#loadOrders, src/b.ts#b");
      expect(refused.content[0].text).toContain("addSourceLocation: {file:");
    });
  });
});
