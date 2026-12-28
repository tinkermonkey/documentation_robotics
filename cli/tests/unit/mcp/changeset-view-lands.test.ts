/**
 * What a changeset's view shows for an updated element is what its landing writes (#2732): the base
 * edits the element after the plan first updated it, the plan writes over the base's value, and the
 * value shown is the one that lands. Where the plan only holds the value it first found, the base's
 * stays, and the preview and the landing say so.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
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
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

type Shown = { name?: string; description?: string; attributes: Record<string, unknown>; files: string[] };

const shown = (element: any): Shown => ({
  name: element.name,
  description: element.description || undefined,
  attributes: element.attributes ?? {},
  files: ((element.source_reference ?? element.sourceReference)?.locations ?? []).map((l: any) => l.file),
});

/** The element in the base model, read fresh from disk. */
async function landed(): Promise<Shown> {
  return shown((await (await Model.load(rootPath)).getBaseLayer("product"))!.getElement(THING)!.toJSON());
}

/** The element as the active plan's view has it. */
async function view(): Promise<Shown> {
  return shown((await ok("model_show", { id: THING })).element);
}

/** One edit landed on the base from another changeset; the plan is active again afterwards. */
async function baseEdits(edit: Record<string, unknown>, name = `other-${Math.random().toString(36).slice(2)}`): Promise<void> {
  await ok("changeset_deactivate");
  await ok("changeset_create", { name, description: "The base moves" });
  await ok("model_update", { id: THING, ...edit });
  await ok("changeset_commit", { changeset: name });
  await ok("changeset_activate", { changeset: "plan" });
}

/** Lands the plan and checks the element is what the plan's view showed. */
async function landsAsShown(): Promise<Shown> {
  const before = await view();
  await ok("changeset_commit", { changeset: "plan" });
  const after = await landed();
  expect(after).toEqual(before);
  return after;
}

/** The fields the plan's brief shows as its changes to the element. */
async function changedInBrief(): Promise<string[]> {
  const brief = await ok("changeset_brief", { changeset: "plan", sections: ["changes"], detail: "full" });
  return brief.changes[0].changedFields.map((c: { field: string }) => c.field).sort();
}

async function start(element: Record<string, unknown>): Promise<void> {
  await ok("changeset_create", { name: "base", description: "The element" });
  await ok("model_add", { layer: "product", type: "feature", name: "thing", attributes: { priority: "high", status: "planned" }, ...element });
  await ok("changeset_commit", { changeset: "base" });
  await ok("changeset_create", { name: "plan", description: "The plan" });
  // The plan's first update of the element, on a field no test below is about.
  await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
}

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-view-lands-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "View Lands", version: "0.1.0" });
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

describe("what the changeset's view shows is what lands (#2732)", () => {
  it("lands a field set back to the value the plan first found, and never calls it unchanged", async () => {
    await start({ description: "original" });
    await baseEdits({ description: "base text" });
    const sent = await ok("model_update", { id: THING, description: "original" });
    expect(sent.status).toBe("staged");
    expect(sent.resolvedConflicts).toEqual([{ field: "description", base: "base text" }]);
    expect(sent.warnings.join(" ")).toContain("lands over the base's");
    expect((await ok("model_update", { id: THING, description: "original" })).status).toBe("unchanged");
    expect(await landsAsShown()).toMatchObject({ description: "original", attributes: { status: "developing" } });
  });

  it("does the same for an attribute, in a list of updates", async () => {
    await start({ description: "original" });
    await baseEdits({ attributePatch: { priority: "low" } });
    const answer = await ok("model_update", { updates: [{ id: THING, attributePatch: { priority: "high" } }], detail: "full" });
    expect(answer.results[0].status).toBe("staged");
    expect((await landsAsShown()).attributes).toMatchObject({ priority: "high", status: "developing" });
  });

  it("lands a source reference cleared that the base added", async () => {
    await start({ description: "original" });
    await baseEdits({ sourceFile: "src/base.ts" });
    expect((await view()).files).toEqual(["src/base.ts"]);
    await ok("model_update", { id: THING, clearSourceReference: true });
    expect((await landsAsShown()).files).toEqual([]);
  });

  it("lands a description cleared that the base added", async () => {
    await start({});
    await baseEdits({ description: "base text" });
    await ok("model_update", { id: THING, description: "" });
    expect((await view()).description).toBeUndefined();
    expect((await landsAsShown()).description).toBeUndefined();
  });

  it("lands an attribute removed that the base added", async () => {
    await start({ description: "original" });
    await baseEdits({ attributePatch: { documentation: "from the base" } });
    await ok("model_update", { id: THING, attributePatch: { documentation: null } });
    expect("documentation" in (await landsAsShown()).attributes).toBe(false);
  });

  it("lands the first value again after the plan and the base made the same change", async () => {
    await start({ description: "original" });
    await ok("model_update", { id: THING, description: "same text" });
    await baseEdits({ description: "same text" });
    await ok("model_update", { id: THING, description: "original" });
    expect((await landsAsShown()).description).toBe("original");
  });

  it("lands the value a patch brings back, naming the base's it replaces", async () => {
    await start({ description: "original" });
    await ok("model_update", { id: THING, descriptionPatch: [{ append: " and more" }] });
    await baseEdits({ description: "base text" });
    const sent = await ok("model_update", { id: THING, descriptionPatch: [{ oldText: " and more", newText: "" }] });
    expect(sent.resolvedConflicts).toEqual([{ field: "description", base: "base text" }]);
    expect((await landsAsShown()).description).toBe("original");
  });
});

describe("a field the plan never changed (#2732)", () => {
  it("shows and lands the base's newer value, also after the plan writes another field and the base moves again", async () => {
    await start({ description: "original" });
    await baseEdits({ description: "base text", attributePatch: { priority: "low" } });
    expect(await view()).toMatchObject({ description: "base text", attributes: { priority: "low", status: "developing" } });
    // A write to one field takes nothing else from the base for a change of the plan's.
    expect((await ok("model_update", { id: THING, name: "Thing renamed" })).changedFields).toEqual(["name"]);
    await baseEdits({ description: "base text again", attributePatch: { priority: "medium" } });
    expect(await changedInBrief()).toEqual(["attributes.status", "name"]);
    expect(await landsAsShown()).toMatchObject({
      name: "Thing renamed",
      description: "base text again",
      attributes: { priority: "medium", status: "developing" },
    });
  });

  it("is named in the preview and the landing, with the value kept, the plan's and how to land that one", async () => {
    await start({ description: "original" });
    // Set and set back: the plan holds the value it first found, and can't say it was a decision.
    await ok("model_update", { id: THING, description: "plan text" });
    await ok("model_update", { id: THING, description: "original" });
    await baseEdits({ description: "base text" });
    const preview = JSON.stringify(await ok("changeset_commit_preview", { changeset: "plan" }));
    expect(preview).toContain("base text");
    expect(preview).toContain("original");
    expect(preview).toContain("model_update");
    expect((await view()).description).toBe("base text");
    const result = await ok("changeset_commit", { changeset: "plan" });
    expect(result.merged.elements).toEqual([
      {
        element: THING,
        landedFromPlan: ["attributes.status"],
        keptFromBase: ["description"],
        kept: [{ field: "description", base: "base text", plan: "original" }],
      },
    ]);
    expect(result.merged.note).toContain("in a new changeset");
    expect((await landed()).description).toBe("base text");
  });
});

describe("a changeset that depends on another (#2732)", () => {
  it("reads what the one it depends on stages as the base its landing will meet", async () => {
    await start({ description: "original" });
    await ok("model_update", { id: THING, description: "first plan" });
    await ok("changeset_create", { name: "second", description: "Builds on the plan", dependsOn: ["plan"] });
    await ok("model_update", { id: THING, description: "second plan" });
    // Sent again, and another value: neither is an answer to a base edit, for there is none.
    expect((await ok("model_update", { id: THING, description: "second plan" })).status).toBe("unchanged");
    expect((await ok("model_update", { id: THING, description: "second plan, revised" })).resolvedConflicts).toBeUndefined();
    await ok("changeset_commit", { changesets: ["plan", "second"] });
    expect((await landed()).description).toBe("second plan, revised");
  });
});

describe("a changeset an older version staged (#2732)", () => {
  /** Rewrites the plan's staged update of the element on disk, as an older version left it. */
  async function rewrite(edit: (change: any) => void): Promise<void> {
    const storage = new StagedChangesetStorage(rootPath);
    const plan = (await storage.list()).find((c) => c.name === "plan")!;
    edit(plan.changes.find((c) => c.type === "update"));
    await storage.save(plan);
    clearModelCache();
  }

  it("lands as it did, keeping the base's value where the plan holds the one it first found", async () => {
    await start({ description: "original" });
    await rewrite((change) => {
      change.before.source_reference = null;
      change.after.source_reference = null;
    });
    await baseEdits({ description: "base text", sourceFile: "src/base.ts" });
    expect(await landsAsShown()).toMatchObject({ description: "base text", files: ["src/base.ts"], attributes: { status: "developing" } });
  });

  it("lands whole when it records no before, as the view shows it", async () => {
    await start({ description: "original" });
    await rewrite((change) => {
      delete change.before;
    });
    await baseEdits({ attributePatch: { documentation: "from the base" } });
    const result = await landsAsShown();
    expect(result.description).toBe("original");
    expect("documentation" in result.attributes).toBe(false);
  });
});
