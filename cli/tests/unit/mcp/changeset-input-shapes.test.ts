/**
 * The input shapes of changeset_adopt_source_references (against is optional with references),
 * changeset_unstage and changeset_create are stated where an agent reads them (#1742).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler, changesetCreateTool } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetUnstageHandler, changesetUnstageTool } from "../../../src/mcp/tools/changeset-editing.js";
import { changesetAdoptSourceReferencesHandler, changesetAdoptSourceReferencesTool } from "../../../src/mcp/tools/changeset-adopt-source-references.js";

let rootPath: string;

function parse(result: any): any {
  return JSON.parse(result.content[0].text);
}

beforeEach(async () => {
  rootPath = join(tmpdir(), `dr-input-shapes-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(rootPath, "src"), { recursive: true });
  clearModelCache();
  await Model.init(rootPath, { name: "Input Shapes Test", version: "0.1.0" });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("changeset_adopt_source_references without against (#1742)", () => {
  it("accepts references alone and sets them on the plan", async () => {
    await writeFile(join(rootPath, "src", "export.ts"), "export function exportOrders() {}\n");
    await changesetCreateHandler({ name: "plan", description: "Plan", rootPath });
    await modelAddHandler({ layer: "product", type: "feature", name: "export-orders", description: "Export", attributes: { priority: "high", status: "planned" }, rootPath });

    const schema = z.object(changesetAdoptSourceReferencesTool.inputSchema);
    const args = { changeset: "plan", references: [{ id: "product.feature.export-orders", sourceFile: "src/export.ts", sourceSymbol: "exportOrders" }], rootPath };
    expect(schema.safeParse(args).success).toBe(true);

    const result = await changesetAdoptSourceReferencesHandler(args);
    expect(result.isError).toBeFalsy();
    expect(parse(result).counts).toMatchObject({ confirmed: 1, written: 1, skipped: 0 });
    const plan = (await new StagingAreaManager(rootPath, await Model.load(rootPath)).load("plan"))!;
    expect(JSON.stringify(plan.changes)).toContain("src/export.ts");
  });

  it("with only the plan it says where the plan's references stand; ids still need against, and it says what to pass", async () => {
    await changesetCreateHandler({ name: "plan", description: "Plan", rootPath });
    const none = await changesetAdoptSourceReferencesHandler({ changeset: "plan", rootPath });
    // Not a refusal (#2255): nothing to copy from and nothing to set, so it says what the plan holds.
    expect(none.isError).toBeFalsy();
    expect(parse(none).next).toContain("adds or updates no code-level element");
    const withIds = await changesetAdoptSourceReferencesHandler({ changeset: "plan", ids: ["product.feature.x"], references: [{ id: "a", sourceFile: "src/export.ts" }], rootPath });
    expect(withIds.isError).toBe(true);
    expect(withIds.content[0].text).toContain("ids confirm matches");
    // adopt refuses against.code, so it is not offered there.
    expect(withIds.content[0].text).not.toContain('"code": true');
  });
});

describe("tool descriptions state the accepted shapes (#1742)", () => {
  it("changeset_unstage names its flat shapes and says to use flat fields when neither an element nor a relationship is named", async () => {
    expect(changesetUnstageTool.description).toContain("{source, predicate?, target}");
    expect(changesetUnstageTool.description).toContain("no nested relationship object");
    await changesetCreateHandler({ name: "plan", description: "Plan", rootPath });
    const empty = await changesetUnstageHandler({ source: undefined, rootPath });
    expect(empty.content[0].text).toContain("not a nested relationship object");
  });

  it("changeset_create names its arguments and says it takes no purpose", () => {
    expect(changesetCreateTool.description).toContain("Arguments: name (required), intent (or description), activate");
    expect(changesetCreateTool.description).toContain("takes no purpose");
  });
});
