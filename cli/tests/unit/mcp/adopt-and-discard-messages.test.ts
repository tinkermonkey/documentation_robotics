/**
 * What changeset_adopt_source_references and changeset_discard say when a call is short of what they
 * need (#2255): a plan whose references are already set says so instead of asking for `against`,
 * `plan` is read as `changeset`, and a discard without `confirm` is refused by name.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";

describe("changeset_adopt_source_references and changeset_discard, short of what they need (#2255)", () => {
  let rootPath: string;
  let client: Client;

  const text = (result: any) => result.content.map((c: any) => c.text).join("\n");
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: { rootPath, ...args } });

  beforeEach(async () => {
    clearModelCache();
    rootPath = join(tmpdir(), `dr-adopt-discard-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(rootPath, "src"), { recursive: true });
    await writeFile(join(rootPath, "src", "orders.ts"), "export function createOrder() {}\n");
    await Model.init(rootPath, { name: "Adopt And Discard", version: "0.1.0" });
    await changesetCreateHandler({ name: "plan", description: "A plan", rootPath });
    await modelAddHandler({
      layer: "application",
      type: "applicationfunction",
      name: "createOrder",
      sourceFile: "src/orders.ts",
      sourceSymbol: "createOrder",
      sourceProvenance: "manual",
      rootPath,
    });
    await modelAddHandler({ layer: "application", type: "applicationfunction", name: "cancelOrder", rootPath });
    await modelAddHandler({ layer: "product", type: "feature", name: "Orders", attributes: { priority: "high", status: "planned" }, rootPath });
    const server = new McpServer({ name: "dr-test", version: "0.0.0" });
    new McpToolRegistry().registerAll(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    clearModelCache();
    await rm(rootPath, { recursive: true, force: true });
  });

  it("adopt with only the plan says which of its references are already set, instead of asking for against", async () => {
    const result = await call("changeset_adopt_source_references", { changeset: "plan" });
    expect(result.isError).toBeFalsy();
    const said = JSON.parse(text(result));
    expect(said.next).toContain('The plan "plan" already sets the source reference of 1 of its 2 code-level element(s)');
    expect(said.referenced).toEqual({ count: 1, ids: ["application.applicationfunction.create-order"] });
    // The element with none is listed for the agent to check; the product feature is not code, so it is not counted.
    expect(said.unreferenced).toEqual({ count: 1, ids: ["application.applicationfunction.cancel-order"] });
    expect(said.next).toContain("pass it in references");
    expect(said.counts).toMatchObject({ written: 0, unreferenced: 1 });
  });

  it("adopt with only a plan whose code elements all carry references says nothing is left to copy", async () => {
    await call("model_delete", { id: "application.applicationfunction.cancel-order" });
    const said = JSON.parse(text(await call("changeset_adopt_source_references", { changeset: "plan" })));
    expect(said.next).toContain("already sets the source references: all 1 code-level element(s)");
    expect(said.unreferenced).toBeUndefined();
  });

  it("counts an element once however its adds and updates name it, and takes a deleted one out", async () => {
    // The same element, updated later under its path: one entry, with the reference the update set.
    await call("model_update", { id: "application.applicationfunction.cancel-order", sourceFile: "src/orders.ts", sourceSymbol: "createOrder", sourceProvenance: "manual" });
    const said = JSON.parse(text(await call("changeset_adopt_source_references", { changeset: "plan" })));
    expect(said.referenced.count).toBe(2);
    expect(said.unreferenced).toBeUndefined();
    expect(said.next).toContain("all 2 code-level element(s)");
  });

  it("still refuses ids with no against, and says why", async () => {
    const refused = await call("changeset_adopt_source_references", { changeset: "plan", ids: ["application.applicationfunction.create-order"] });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("ids confirm matches found by comparing the plan with what was built");
  });

  it("reads plan as changeset, and says so", async () => {
    const said = JSON.parse(text(await call("changeset_adopt_source_references", { plan: "plan" })));
    expect(said.argumentNotes).toEqual(["'plan' was read as 'changeset': changeset_adopt_source_references takes 'changeset'"]);
    expect(said.plannedChangeset.name).toBe("plan");
  });

  it("refuses a discard without confirm by naming confirm, the changeset and what it holds", async () => {
    const refused = await call("changeset_discard", { changeset: "plan" });
    expect(refused.isError).toBe(true);
    const said = text(refused);
    expect(said).toContain("Discarding 'plan' deletes its 3 staged change(s) permanently");
    expect(said).toContain('Pass \\"confirm\\": true to discard it');
    expect(said).not.toContain("Invalid input");
    // Nothing was discarded.
    expect(text(await call("changeset_show", { changeset: "plan" }))).toContain('"name": "plan"');

    const done = JSON.parse(text(await call("changeset_discard", { changeset: "plan", confirm: true })));
    expect(done.status).toBe("discarded");
  });
});
