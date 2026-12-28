/**
 * The remedy a refused landing names must work (#2711): the base edits a field after the plan changed
 * it, the landing is refused, and sending the field again with model_update settles it without losing
 * the plan's other changes to the element or the base's other edits.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";

const THING = "product.feature.thing";

let rootPath: string;
let client: Client;

async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  return client.callTool({ name, arguments: { rootPath, ...args } });
}

async function ok(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await call(name, args);
  expect(result.isError ?? false).toBe(false);
  return JSON.parse(result.content[0].text);
}

/** The element in the base model, read fresh from disk. */
async function baseThing(): Promise<any> {
  return (await (await Model.load(rootPath)).getBaseLayer("product"))!.getElement(THING);
}

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-conflict-remedy-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Conflict Remedy", version: "0.1.0" });
  const server = new McpServer({ name: "dr-test", version: "0.0.0" });
  new McpToolRegistry().registerAll(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);

  await ok("changeset_create", { name: "base", description: "The element" });
  await ok("model_add", { layer: "product", type: "feature", name: "thing", description: "original", attributes: { priority: "high", status: "planned" } });
  await ok("changeset_commit", { changeset: "base" });
  // The plan changes the description and the status.
  await ok("changeset_create", { name: "plan", description: "The plan" });
  await ok("model_update", { id: THING, description: "plan text", attributePatch: { status: "developing" } });
  await ok("changeset_deactivate");
  // The base then edits the description, and a field the plan leaves alone.
  await ok("changeset_create", { name: "other", description: "The base moves" });
  await ok("model_update", { id: THING, description: "base text", attributePatch: { priority: "low" } });
  await ok("changeset_commit", { changeset: "other" });
  await ok("changeset_activate", { changeset: "plan" });
});

afterEach(async () => {
  await client.close();
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

async function refusal(): Promise<string> {
  const preview = await call("changeset_commit_preview", { changeset: "plan" });
  expect(preview.isError).toBe(true);
  return preview.content[0].text;
}

describe("settling a field both the plan and the base changed (#2711)", () => {
  it("takes the value model_update sends, and keeps the plan's other changes and the base's", async () => {
    expect(await refusal()).toContain("'description' was changed by the plan and by the base");

    const restaged = await ok("model_update", { id: THING, description: "base text and plan text" });
    expect(restaged.resolvedConflicts).toEqual([{ field: "description", base: "base text" }]);
    expect(restaged.warnings.join(" ")).toContain("lands over the base's");

    await ok("changeset_commit", { changeset: "plan" });
    const landed = await baseThing();
    expect(landed.description).toBe("base text and plan text");
    expect(landed.attributes).toMatchObject({ status: "developing", priority: "low" });
  });

  it("takes the plan's own value sent again, which changes nothing in the plan's view", async () => {
    await refusal();
    const restaged = await ok("model_update", { id: THING, description: "plan text" });
    expect(restaged.status).toBe("staged");
    expect(restaged.resolvedConflicts).toEqual([{ field: "description", base: "base text" }]);

    await ok("changeset_commit", { changeset: "plan" });
    expect((await baseThing()).description).toBe("plan text");
  });

  it("works for a list of updates too", async () => {
    const answer = await ok("model_update", { updates: [{ id: THING, description: "plan text" }], detail: "full" });
    expect(answer.results[0].resolvedConflicts).toEqual([{ field: "description", base: "base text" }]);
    await ok("changeset_commit_preview", { changeset: "plan" });
  });

  it("leaves the conflict when the update sends other fields, or is refused", async () => {
    const other = await ok("model_update", { id: THING, name: "Thing renamed" });
    expect(other.resolvedConflicts).toBeUndefined();
    const invalid = await call("model_update", { id: THING, description: "merged", attributePatch: { status: "not-a-status" } });
    expect(invalid.isError).toBe(true);
    expect(await refusal()).toContain("'description'");
  });

  it("leaves the conflict when the description is patched, which would drop the base's text unread", async () => {
    const patched = await ok("model_update", { id: THING, descriptionPatch: [{ append: " and more" }] });
    expect(patched.resolvedConflicts).toBeUndefined();
    expect(await refusal()).toContain("'description'");
  });

  it("settles on the value the plan first found, sent again", async () => {
    await ok("model_update", { id: THING, description: "original" });
    await ok("changeset_commit", { changeset: "plan" });
    expect((await baseThing()).description).toBe("original");
  });

  it("does not settle a field on the first value sent for it, which may not have seen the base's", async () => {
    const first = await ok("model_update", { id: THING, attributePatch: { priority: "medium" } });
    expect(first.resolvedConflicts).toBeUndefined();
    expect(await refusal()).toContain("'attributes.priority'");

    const again = await ok("model_update", { id: THING, attributePatch: { priority: "medium" }, description: "plan text" });
    expect(again.resolvedConflicts.map((r: any) => r.field).sort()).toEqual(["attributes.priority", "description"]);
    await ok("changeset_commit", { changeset: "plan" });
    expect((await baseThing()).attributes.priority).toBe("medium");
  });

  /** A plan's and the base's source reference, on an element that had none when the plan found it. */
  async function addSourceOnBothSides(plan: Record<string, unknown>): Promise<void> {
    await ok("model_update", { id: THING, ...plan });
    await ok("changeset_deactivate");
    await ok("changeset_create", { name: "moved", description: "The base gets a reference" });
    await ok("model_update", { id: THING, sourceFile: "src/base.ts" });
    await ok("changeset_commit", { changeset: "moved" });
    await ok("changeset_activate", { changeset: "plan" });
  }

  it("settles on no source reference when the plan found none and clears its own", async () => {
    await addSourceOnBothSides({ sourceFile: "src/plan.ts" });
    const sent = await ok("model_update", { id: THING, clearSourceReference: true, description: "plan text" });
    expect(sent.resolvedConflicts.map((r: any) => r.field).sort()).toEqual(["description", "source_reference"]);
    await ok("changeset_commit", { changeset: "plan" });
    expect((await baseThing()).getSourceReference()).toBeUndefined();
  });

  it("settles a reference with no file on its provenance sent again", async () => {
    await addSourceOnBothSides({ sourceProvenance: "inferred" });
    const sent = await ok("model_update", { id: THING, sourceProvenance: "inferred", description: "plan text" });
    expect(sent.resolvedConflicts.map((r: any) => r.field).sort()).toEqual(["description", "source_reference"]);
    await ok("changeset_commit", { changeset: "plan" });
    expect((await baseThing()).getSourceReference()).toEqual({ provenance: "inferred" });
  });

  /** Both sides also change the source reference: the base had src/seed.ts when the second plan began. */
  async function divergeSource(plan: Record<string, unknown>): Promise<void> {
    await ok("changeset_deactivate");
    await ok("changeset_create", { name: "seed", description: "A reference" });
    await ok("model_update", { id: THING, sourceFile: "src/seed.ts" });
    await ok("changeset_commit", { changeset: "seed" });
    await ok("changeset_create", { name: "plan-source", description: "The plan's reference" });
    await ok("model_update", { id: THING, ...plan });
    await ok("changeset_deactivate");
    await ok("changeset_create", { name: "moved", description: "The base's reference moves" });
    await ok("model_update", { id: THING, sourceFile: "src/base.ts" });
    await ok("changeset_commit", { changeset: "moved" });
    await ok("changeset_activate", { changeset: "plan-source" });
  }

  const sourceFiles = async () => (await baseThing()).getSourceReference()?.locations?.map((l: any) => l.file);

  it("settles a source reference with sourceFile, not with a location added", async () => {
    await divergeSource({ sourceFile: "src/plan.ts" });
    const added = await ok("model_update", { id: THING, addSourceLocation: { file: "src/more.ts" } });
    expect(added.resolvedConflicts).toBeUndefined();
    const refused = await call("changeset_commit_preview", { changeset: "plan-source" });
    expect(refused.content[0].text).toContain("'source_reference'");

    const sent = await ok("model_update", { id: THING, sourceFile: "src/plan.ts" });
    expect(sent.resolvedConflicts.map((r: any) => r.field)).toEqual(["source_reference"]);
    await ok("changeset_commit", { changeset: "plan-source" });
    expect(await sourceFiles()).toEqual(["src/plan.ts"]);
  });

  it("settles a cleared source reference with clearSourceReference sent again", async () => {
    await divergeSource({ clearSourceReference: true });
    const sent = await ok("model_update", { id: THING, clearSourceReference: true });
    expect(sent.resolvedConflicts.map((r: any) => r.field)).toEqual(["source_reference"]);
    await ok("changeset_commit", { changeset: "plan-source" });
    expect(await sourceFiles()).toBeUndefined();
  });

  it("does not settle a source reference on a provenance that was ignored for want of a file", async () => {
    await divergeSource({ clearSourceReference: true });
    const sent = await ok("model_update", { id: THING, attributePatch: { status: "developing" }, sourceProvenance: "extracted" });
    expect(sent.resolvedConflicts).toBeUndefined();
    const refused = await call("changeset_commit_preview", { changeset: "plan-source" });
    expect(refused.content[0].text).toContain("'source_reference'");
  });

  it("reads a later value against the base's once the base's value was sent", async () => {
    const taken = await ok("model_update", { id: THING, description: "base text" });
    expect(taken.resolvedConflicts).toBeUndefined();
    await ok("model_update", { id: THING, description: "plan text after all" });
    await ok("changeset_commit", { changeset: "plan" });
    const landed = await baseThing();
    expect(landed.description).toBe("plan text after all");
    expect(landed.attributes).toMatchObject({ status: "developing", priority: "low" });
  });
});
