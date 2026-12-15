/**
 * One argument vocabulary (#2032): a tool reads the common alternative name for an argument as the
 * canonical one and says so (`argumentNotes`), a null argument is absent, and nothing is renamed
 * (#1973, #1968).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { McpToolRegistry, registeredInputSchema } from "../../../src/mcp/tool-registry.js";
import { normalizeToolArguments } from "../../../src/mcp/strict-schema.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateTool } from "../../../src/mcp/tools/model-update.js";
import { changesetUnstageTool } from "../../../src/mcp/tools/changeset-editing.js";
import { gapAcceptTool } from "../../../src/mcp/tools/gap-tools.js";

describe("normalizeToolArguments", () => {
  const accepted = ["id", "updates", "attributePatch", "description", "rootPath"];

  it("drops a null argument and a null on a key of a list's item, and keeps the nulls inside a value", () => {
    const { args } = normalizeToolArguments("model_update", {
      id: "a.b.c",
      attributePatch: null,
      description: "d",
      updates: [{ id: "a.b.c", attributePatch: null, attributes: { note: null } }, "text"],
    }, accepted);
    expect(args).toEqual({ id: "a.b.c", description: "d", updates: [{ id: "a.b.c", attributes: { note: null } }, "text"] });
    // A null that is a value of the patch means "remove that key": untouched.
    expect(normalizeToolArguments("model_update", { id: "a.b.c", attributePatch: { old: null } }, accepted).args).toEqual({
      id: "a.b.c",
      attributePatch: { old: null },
    });
  });

  it("reads path as id, with a note naming the canonical argument", () => {
    const { args, notes } = normalizeToolArguments("model_update", { path: "a.b.c", description: "d" }, accepted);
    expect(args).toEqual({ description: "d", id: "a.b.c" });
    expect(notes).toEqual(["'path' was read as 'id': model_update takes 'id'"]);
  });

  it("leaves a call that sent the canonical argument too, so the strict refusal names the synonym", () => {
    const { args, notes } = normalizeToolArguments("model_update", { id: "a.b.c", path: "x.y.z" }, accepted);
    expect(args).toEqual({ id: "a.b.c", path: "x.y.z" });
    expect(notes).toEqual([]);
  });

  it("reads a synonym only for a tool that doesn't take the name itself", () => {
    // changeset_update takes `name` (the changeset's new name); model_update has no synonym for it.
    expect(normalizeToolArguments("changeset_update", { name: "n" }, ["changeset", "name"]).notes).toEqual([]);
    expect(normalizeToolArguments("changeset_commit", { name: "n" }, ["changeset", "name"]).notes).toEqual([]);
  });

  it("reads changes as updates, wrapping a single update", () => {
    expect(normalizeToolArguments("model_update", { changes: { id: "a.b.c", description: "d" } }, accepted).args).toEqual({
      updates: [{ id: "a.b.c", description: "d" }],
    });
    expect(normalizeToolArguments("model_update", { changes: [{ id: "a.b.c" }] }, accepted).args).toEqual({ updates: [{ id: "a.b.c" }] });
  });

  it("reads ids as elementId for one, as a changes list for several, and leaves a call with both a changes list and several", () => {
    const takes = ["changeset", "elementId", "changes"];
    expect(normalizeToolArguments("changeset_unstage", { ids: ["a.b.c"] }, takes).args).toEqual({ elementId: "a.b.c" });
    expect(normalizeToolArguments("changeset_unstage", { ids: "a.b.c" }, takes).args).toEqual({ elementId: "a.b.c" });
    expect(normalizeToolArguments("changeset_unstage", { ids: ["a.b.c", "d.e.f"] }, takes).args).toEqual({
      changes: [{ elementId: "a.b.c" }, { elementId: "d.e.f" }],
    });
    const both = normalizeToolArguments("changeset_unstage", { ids: ["a.b.c", "d.e.f"], changes: [{ elementId: "x.y.z" }] }, takes);
    expect(both.notes).toEqual([]);
    expect(both.args).toEqual({ ids: ["a.b.c", "d.e.f"], changes: [{ elementId: "x.y.z" }] });
  });

  it("passes what is not an object through", () => {
    expect(normalizeToolArguments("model_update", undefined, accepted).args).toBeUndefined();
    expect(normalizeToolArguments("model_update", [1], accepted).args).toEqual([1]);
  });
});

describe("registeredInputSchema reads synonyms and nulls", () => {
  it("accepts the names agents used in #1973, and the canonical ones still", () => {
    const parse = (tool: { name: string; inputSchema: any }, args: Record<string, unknown>) =>
      registeredInputSchema(tool.name, tool.inputSchema).safeParse(args);
    expect(parse(modelUpdateTool, { path: "a.b.c", description: "d" })).toMatchObject({ success: true, data: { id: "a.b.c" } });
    expect(parse(modelUpdateTool, { id: "a.b.c", description: "d" }).success).toBe(true);
    expect(parse(changesetUnstageTool, { ids: ["a.b.c"] })).toMatchObject({ success: true, data: { elementId: "a.b.c" } });
    expect(
      parse(gapAcceptTool, { element: "a.b.c", direction: "outgoing", predicate: "serves", type: "api.operation", reason: "r" })
    ).toMatchObject({ success: true, data: { otherType: "api.operation" } });
  });

  it("keeps the schema, and so tools/list, to the canonical names", () => {
    const json = z.toJSONSchema(registeredInputSchema(modelUpdateTool.name, modelUpdateTool.inputSchema)) as {
      properties: Record<string, unknown>;
      additionalProperties: boolean;
    };
    expect(json.additionalProperties).toBe(false);
    expect(json.properties).toHaveProperty("id");
    expect(json.properties).not.toHaveProperty("path");
  });

  it("still refuses a name nothing maps, and a synonym beside its canonical argument", () => {
    const schema = registeredInputSchema(modelUpdateTool.name, modelUpdateTool.inputSchema);
    const refused = schema.safeParse({ id: "a.b.c", path: "x.y.z" });
    expect(refused.success).toBe(false);
    expect(refused.error!.issues[0].message).toContain("did you mean 'id' for 'path'");
    expect(schema.safeParse({ id: "a.b.c", elementId: "x" }).success).toBe(false);
  });

  it("treats attributePatch: null as absent, for the call and for an updates item", () => {
    const schema = registeredInputSchema(modelUpdateTool.name, modelUpdateTool.inputSchema);
    expect(schema.safeParse({ id: "a.b.c", description: "d", attributePatch: null }).success).toBe(true);
    expect(schema.safeParse({ updates: [{ id: "a.b.c", attributePatch: null, description: "d" }] }).success).toBe(true);
    // A key of the patch set to null still removes it.
    expect(schema.safeParse({ id: "a.b.c", attributePatch: { gone: null } }).success).toBe(true);
    // Not-null values are still checked.
    expect(schema.safeParse({ id: "a.b.c", attributePatch: "x" }).success).toBe(false);
  });
});

describe("a call through the tool surface", () => {
  let rootPath: string;
  let client: Client;

  const parse = (result: any) => JSON.parse(result.content[0].text);
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: { rootPath, ...args } });

  beforeEach(async () => {
    clearModelCache();
    rootPath = join(tmpdir(), `dr-mcp-synonyms-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(rootPath, { recursive: true });
    await Model.init(rootPath, { name: "Synonyms Test Model", version: "0.1.0" });
    await changesetCreateHandler({ name: "plan", description: "A plan", rootPath });
    await modelAddHandler({ layer: "product", type: "feature", name: "Export", attributes: { priority: "high", status: "planned" }, rootPath });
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

  it("changeset_show with id or name answers, and says which argument it read", async () => {
    for (const key of ["id", "name"]) {
      const result = await call("changeset_show", { [key]: "plan" });
      expect(result.isError).toBeFalsy();
      const shown = parse(result);
      expect(shown.argumentNotes).toEqual([`'${key}' was read as 'changeset': changeset_show takes 'changeset'`]);
      expect(shown.name).toBe("plan");
    }
    // The canonical name carries no note.
    expect(parse(await call("changeset_show", { changeset: "plan" })).argumentNotes).toBeUndefined();
  });

  it("changeset_commit_preview with name reads it as changeset", async () => {
    const shown = parse(await call("changeset_commit_preview", { name: "plan" }));
    expect(shown.argumentNotes).toEqual(["'name' was read as 'changeset': changeset_commit_preview takes 'changeset'"]);
    expect(shown.name).toBe("plan");
  });

  it("model_update with path, and with a single update sent as changes, stages the update", async () => {
    const byPath = parse(await call("model_update", { path: "product.feature.export", description: "one" }));
    expect(byPath.status).toBe("staged");
    expect(byPath.argumentNotes).toEqual(["'path' was read as 'id': model_update takes 'id'"]);

    const asChanges = parse(await call("model_update", { changes: { id: "product.feature.export", description: "two" } }));
    expect(asChanges.argumentNotes).toEqual(["'changes' was read as 'updates': model_update takes 'updates'"]);
    expect(asChanges.counts).toEqual({ staged: 1 });
  });

  it("model_update with attributePatch: null updates what else it was sent", async () => {
    const result = parse(await call("model_update", { id: "product.feature.export", description: "three", attributePatch: null }));
    expect(result.status).toBe("staged");
    expect(result.changedFields).toEqual(["description"]);
    expect(result.argumentNotes).toBeUndefined();
  });

  it("changeset_unstage with ids unstages the element", async () => {
    const result = parse(await call("changeset_unstage", { ids: ["product.feature.export"] }));
    expect(result.argumentNotes).toEqual(["'ids' was read as 'elementId': changeset_unstage takes 'elementId'"]);
    expect(JSON.stringify(result)).toContain("product.feature.export");
  });

  it("an error result carries the note as a text line", async () => {
    const result = await call("model_update", { path: "product.feature.missing", description: "x" });
    expect(result.isError).toBe(true);
    expect(result.content.map((c: any) => c.text).join("\n")).toContain("'path' was read as 'id'");
  });

  it("a name no tool maps is refused with the arguments it takes", async () => {
    const result = await call("model_update", { id: "product.feature.export", properties: { description: "x" } });
    const text = JSON.stringify(result);
    expect(text).toContain("'properties' is not a field");
    expect(text).toContain("top-level");
  });
});

describe("a boolean sent as a string (#2173)", () => {
  const schema = registeredInputSchema("t", {
    rebaseline: z.union([z.boolean(), z.literal("preview")]).optional(),
    flag: z.boolean().optional(),
    name: z.string().optional(),
    mode: z.enum(["true", "other"]).optional(),
  });

  it("reads \"true\" and \"false\" as booleans for a field that takes a boolean", () => {
    expect(schema.parse({ rebaseline: "true", flag: "false" })).toMatchObject({ rebaseline: true, flag: false });
    expect(schema.parse({ rebaseline: "preview" })).toMatchObject({ rebaseline: "preview" });
  });

  it("leaves a field that takes the string as sent", () => {
    expect(schema.parse({ name: "true", mode: "true" })).toMatchObject({ name: "true", mode: "true" });
  });

  it("still refuses a string that is not a boolean", () => {
    expect(schema.safeParse({ flag: "yes" }).success).toBe(false);
  });
});
