/**
 * A refused model_add says what the type requires, and a model_update of an element whose add was
 * refused says it was never staged (#1935); a field wrapped in `properties` is told where it
 * belongs, and a partly invalid batch gives each refused item's reason up front (#1942).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { registeredInputSchema } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { modelAddHandler, modelAddTool } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler, modelUpdateTool } from "../../../src/mcp/tools/model-update.js";

let rootPath: string;

const parse = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0].text!);

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-mcp-add-hints-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Add Hints Test Model", version: "0.1.0" });
  await changesetCreateHandler({ name: "plan", description: "A plan", rootPath });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("model_add says what a type requires (#1935)", () => {
  it("lists every missing required attribute at once, and points at spec_type, in the single form", async () => {
    const refused = parse(await modelAddHandler({ layer: "product", type: "feature", name: "Export", rootPath }));
    expect(refused.error).toContain("missing required property 'priority'");
    expect(refused.error).toContain("missing required property 'status'");
    expect(refused.suggestions.join("\n")).toContain("product.feature requires: priority (one of [");
    expect(refused.suggestions.join("\n")).toContain('Call "spec_type"');
  });

  it("says before an add fails, in the tool's description", () => {
    expect(modelAddTool.description).toContain("call spec_type for the type first");
    const attributes = (modelAddTool.inputSchema.attributes as { description?: string }).description!;
    expect(attributes).toContain("product.feature: priority and status");
    expect(attributes).toContain("spec_type");
  });

  it("gives each refused item's reason under causes in a partly invalid batch, with what each type requires", async () => {
    const result = parse(
      await modelAddHandler({
        elements: [
          { layer: "product", type: "feature", name: "Export", attributes: { priority: "high", status: "planned" } },
          { layer: "testing", type: "testcasesketch", name: "Exports a file" },
          { layer: "product", type: "feature", name: "Import" },
        ],
        rootPath,
      })
    );
    expect(result.elements.counts).toEqual({ staged: 1, invalid: 2 });
    const reasons = result.elements.causes.map((cause: { reason: string }) => cause.reason).join("\n");
    expect(reasons).toContain("testing.testcasesketch.exports-a-file");
    expect(reasons).toContain("missing required property 'status'");
    expect(reasons).toContain("product.feature.import");
    expect(result.elements.requiredAttributes["testing.testcasesketch"]).toHaveProperty("status");
    expect(result.elements.requiredAttributes["product.feature"]).toHaveProperty("priority");
  });

  it("says a model_update of an element whose add was refused never found it staged, and to model_add it with the attributes", async () => {
    await modelAddHandler({ elements: [{ layer: "product", type: "feature", name: "Import" }], rootPath });
    for (const update of [
      parse(await modelUpdateHandler({ id: "product.feature.import", attributePatch: { status: "planned" }, rootPath })),
      parse(await modelUpdateHandler({ updates: [{ id: "product.feature.import", attributePatch: { status: "planned" } }], rootPath })).causes[0],
    ]) {
      const text = JSON.stringify(update);
      expect(text).toContain("Element product.feature.import not found");
      expect(text).toContain("it was never staged");
      expect(text).toContain("send model_add again with the attributes");
      expect(text).toContain("product.feature requires: priority");
    }
  });
});

describe("model_update says where a field belongs (#1942)", () => {
  it("names the top-level arguments when the fields are wrapped in properties, for the call and for an item", () => {
    const schema = registeredInputSchema(modelUpdateTool.name, modelUpdateTool.inputSchema);
    const call = schema.safeParse({ id: "a.b.c", properties: { description: "d" } });
    expect(call.success).toBe(false);
    const message = call.error!.issues[0].message;
    expect(message).toContain("'properties' is not a field");
    expect(message).toContain("description");
    expect(message).toContain("sourceFile");
    expect(message).toContain("'attributePatch'");

    const item = schema.safeParse({ updates: [{ id: "a.b.c", properties: { description: "d" } }] });
    expect(item.success).toBe(false);
    expect(item.error!.issues[0].message).toContain("An updates[] item doesn't take 'properties'");
    expect(item.error!.issues[0].message).toContain("are top-level arguments");
  });

  it("does the same for model_add, and not for a tool that takes properties", () => {
    const add = registeredInputSchema(modelAddTool.name, modelAddTool.inputSchema).safeParse({ properties: { description: "d" } });
    expect(add.error!.issues[0].message).toContain("'properties' is not a field");
    const relationship = registeredInputSchema("relationship_add", { source: modelUpdateTool.inputSchema.id, properties: modelUpdateTool.inputSchema.attributes });
    expect(relationship.safeParse({ properties: { a: 1 } }).success).toBe(true);
  });
});
