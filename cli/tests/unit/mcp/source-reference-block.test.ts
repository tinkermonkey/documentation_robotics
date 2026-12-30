/**
 * model_add and model_update take the `source_reference` block model_show and changeset_show return,
 * with all its locations (#2630). The flat source fields may stand beside it; one that says
 * something the block doesn't is refused.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelShowHandler } from "../../../src/mcp/tools/model-show.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";

const parse = (result: any): any => JSON.parse(result.content[0].text);

function errorText(result: any): string {
  expect(result.isError).toBe(true);
  return parse(result).error;
}

const REPOSITORY = { url: "https://example.com/shop.git", commit: "a".repeat(40) };
const BLOCK = {
  provenance: "extracted" as const,
  locations: [
    { file: "src/orders/export.ts", symbol: "exportOrders" },
    { file: "src/orders/export.ts", symbol: "scheduleExport" },
    { file: "src/orders/format.ts" },
  ],
  repository: REPOSITORY,
};
const EXPORT = "application.applicationfunction.export-orders";

let rootPath: string;

const spec = (name: string, extra: Record<string, unknown> = {}) => ({ layer: "application", type: "applicationfunction", name, ...extra });
const add = (args: Record<string, unknown>) => modelAddHandler({ ...args, rootPath } as any);
const update = (args: Record<string, unknown>) => modelUpdateHandler({ ...args, rootPath } as any);
const referenceOf = async (id: string) => parse(await modelShowHandler({ id, rootPath })).element.source_reference;

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-source-block-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Source Block Test Model", version: "0.1.0" });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("a source_reference block", () => {
  it("is written by model_add as it is, and reads back the same", async () => {
    expect((await add(spec("export-orders", { source_reference: BLOCK }))).isError).toBeFalsy();
    expect(await referenceOf(EXPORT)).toEqual(BLOCK);
  });

  it("copied from one element's read, is written to another by model_update, and sent again changes nothing", async () => {
    await add({ elements: [spec("export-orders", { source_reference: BLOCK }), spec("export-returns")] });
    const read = await referenceOf(EXPORT);
    const other = "application.applicationfunction.export-returns";

    expect(parse(await update({ id: other, source_reference: read })).changedFields).toContain("source_reference");
    expect(await referenceOf(other)).toEqual(BLOCK);
    expect(parse(await update({ id: other, source_reference: read })).status).toBe("unchanged");
    expect(parse(await update({ updates: [{ id: other, source_reference: read }] })).counts).toEqual({ unchanged: 1 });
  });

  it("is staged in a changeset and lands with all its locations", async () => {
    await changesetCreateHandler({ name: "plan", rootPath });
    await add(spec("export-orders", { source_reference: BLOCK }));
    await update({ updates: [{ id: EXPORT, description: "Exports orders", source_reference: BLOCK }] });
    expect(await referenceOf(EXPORT)).toEqual(BLOCK);

    clearModelCache();
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    const changeset = await manager.load("plan");
    expect((await manager.commit(model, changeset!.id, { validate: true })).failed).toBe(0);
    clearModelCache();
    const landed = await Model.load(rootPath, { lazyLoad: false });
    expect((await landed.getLayer("application"))!.getElement(EXPORT)!.getSourceReference()).toEqual(BLOCK);
  });

  it("takes flat fields that agree with it", async () => {
    const agreeing = {
      source_reference: BLOCK,
      sourceFile: "src/orders/export.ts",
      sourceSymbol: "scheduleExport",
      sourceProvenance: "extracted",
      sourceRepoRemote: REPOSITORY.url,
      sourceRepoCommit: REPOSITORY.commit,
    };
    expect((await add(spec("export-orders", agreeing))).isError).toBeFalsy();
    expect(await referenceOf(EXPORT)).toEqual(BLOCK);
  });

  it("refuses a flat field that says otherwise, naming both, and holds no other item", async () => {
    for (const [extra, named] of [
      [{ sourceFile: "src/orders/import.ts" }, 'sourceFile "src/orders/import.ts" is not in source_reference.locations'],
      [{ sourceSymbol: "importOrders" }, 'sourceSymbol "importOrders" is not in source_reference.locations'],
      [{ sourceFile: "src/orders/format.ts", sourceSymbol: "exportOrders" }, "sourceSymbol"],
      [{ sourceProvenance: "manual" }, 'sourceProvenance is "manual" and source_reference.provenance is "extracted"'],
      [{ sourceRepoCommit: "b".repeat(40) }, "source_reference.repository.commit"],
    ] as const) {
      expect(errorText(await add(spec("export-orders", { source_reference: BLOCK, ...extra })))).toContain(named);
    }

    const answer = parse(
      await add({ elements: [spec("export-orders", { source_reference: BLOCK, sourceProvenance: "manual" }), spec("export-returns")] })
    );
    expect(answer.elements.counts).toEqual({ invalid: 1, added: 1 });
    expect(answer.elements.causes[0].reason).toContain("disagree");

    await add(spec("export-orders"));
    expect(errorText(await update({ id: EXPORT, source_reference: BLOCK, sourceFile: "src/other.ts" }))).toContain("not in source_reference");
    expect(await referenceOf(EXPORT)).toBeUndefined();
  });

  it("keeps the element's provenance and repository when it names neither and the files are the element's own", async () => {
    await add(spec("export-orders", { source_reference: BLOCK }));
    await update({ id: EXPORT, source_reference: { locations: [{ file: "src/orders/format.ts", symbol: "toCsv" }] } });
    expect(await referenceOf(EXPORT)).toEqual({
      provenance: "extracted",
      locations: [{ file: "src/orders/format.ts", symbol: "toCsv" }],
      repository: REPOSITORY,
    });

    // A file the element doesn't reference yet is set by hand, as with sourceFile.
    await update({ id: EXPORT, source_reference: { locations: [{ file: "src/orders/queue.ts" }] } });
    expect(await referenceOf(EXPORT)).toEqual({ provenance: "manual", locations: [{ file: "src/orders/queue.ts" }] });

    // Without locations, the element keeps its own.
    await update({ id: EXPORT, source_reference: { provenance: "inferred" } });
    expect(await referenceOf(EXPORT)).toEqual({ provenance: "inferred", locations: [{ file: "src/orders/queue.ts" }] });
  });

  it("refuses what it can't mean", async () => {
    await add(spec("export-orders", { source_reference: BLOCK }));
    for (const [args, named] of [
      [{ source_reference: {} }, "source_reference is empty"],
      [{ source_reference: { ...BLOCK, repository: { url: REPOSITORY.url } } }, "commit is missing"],
      [{ source_reference: { ...BLOCK, repository: { ...REPOSITORY, commit: "abc" } } }, "repository.commit value"],
      [{ source_reference: BLOCK, addSourceLocation: { file: "src/a.ts" } }, "can't be sent with"],
      [{ source_reference: BLOCK, removeSourceLocation: { file: "src/orders/format.ts" } }, "can't be sent with"],
      // The refusal names what was sent: the block's repository with nothing to go on, or the flat field alone.
      [{ source_reference: { repository: REPOSITORY } }, "needs source_reference.locations or provenance"],
      [{ source_reference: { provenance: "extracted" }, sourceRepoRemote: REPOSITORY.url }, "sourceRepoCommit is required"],
      [{ source_reference: BLOCK, clearSourceReference: true }, "Cannot use clearSourceReference"],
    ] as const) {
      expect(errorText(await update({ id: EXPORT, ...args }))).toContain(named);
    }
    expect(await referenceOf(EXPORT)).toEqual(BLOCK);
  });
});

describe("a source_reference block, sent over MCP", () => {
  it("passes the input schema, and a key it does not take is named", async () => {
    const server = new McpServer({ name: "dr-test", version: "0.0.0" });
    new McpToolRegistry().registerAll(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
    await client.connect(clientTransport);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: { ...args, rootPath } });
      return { isError: result.isError, body: JSON.parse((result.content as Array<{ text: string }>)[0].text) };
    };
    try {
      expect((await call("model_add", { elements: [spec("export-orders", { source_reference: BLOCK })] })).isError).toBeFalsy();
      expect(await referenceOf(EXPORT)).toEqual(BLOCK);
      // A null is no block, as for every argument.
      expect((await call("model_update", { id: EXPORT, description: "d", source_reference: null })).isError).toBeFalsy();
      expect(await referenceOf(EXPORT)).toEqual(BLOCK);
      const bad = await call("model_update", { id: EXPORT, source_reference: { locations: [{ file: "a.ts", line: 3 }] } });
      expect(bad.isError).toBe(true);
      expect(bad.body.error).toContain("source_reference.locations[] entry doesn't take 'line'");
    } finally {
      await client.close();
    }
  });
});
