/**
 * A milestone plan that lands after the slices built from it (#2337, #2338). The slices are staged
 * under the plan's ids, with as-built text and source references, and land first. Landing the plan
 * then keeps what they landed (`onConflict: "keep-base"`), and the order suggested for several
 * changesets puts the as-built one first.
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
const NEW = "product.feature.new-thing";
const SECOND = "product.feature.second-thing";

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

async function refused(name: string, args: Record<string, unknown>): Promise<{ error: string; suggestions: string[] }> {
  const result = await call(name, args);
  expect(result.isError).toBe(true);
  return JSON.parse(result.content[0].text);
}

/** An element of the base model, read fresh from disk. */
async function base(id: string): Promise<{ description?: string; size?: unknown; files: string[] } | undefined> {
  const element = (await (await Model.load(rootPath)).getBaseLayer("product"))?.getElement(id)?.toJSON() as any;
  if (!element) return undefined;
  return {
    description: element.description,
    size: element.attributes?.size,
    files: (element.source_reference?.locations ?? []).map((l: any) => l.file),
  };
}

const feature = (name: string, description: string, sourceFile?: string): Record<string, unknown> => ({
  layer: "product",
  type: "feature",
  name,
  description,
  attributes: { priority: "high", status: "planned" },
  ...(sourceFile ? { sourceFile, sourceProvenance: "extracted" } : {}),
});

async function stage(name: string, work: () => Promise<unknown>): Promise<void> {
  await ok("changeset_deactivate");
  await ok("changeset_create", { name, description: name });
  await work();
  await ok("changeset_deactivate");
}

/** The milestone plan: it edits `thing`, and adds `new-thing` and `second-thing`, which depends on it. */
async function milestonePlan(): Promise<void> {
  await stage("milestone", async () => {
    await ok("model_update", { id: THING, description: "planned text", attributePatch: { size: "m" } });
    await ok("model_add", feature("new-thing", "planned new"));
    await ok("model_add", feature("second-thing", "planned second"));
    await ok("relationship_add", { source: SECOND, predicate: "depends-on", target: NEW });
  });
}

/** The first slice, under the plan's ids, landed: `thing` and `new-thing` as built. */
async function firstSliceLanded(): Promise<void> {
  await stage("slice-one", async () => {
    await ok("model_update", { id: THING, description: "built text", sourceFile: "src/thing.ts" });
    await ok("model_add", feature("new-thing", "built new", "src/new.ts"));
  });
  await ok("changeset_commit", { changeset: "slice-one" });
}

/** The second slice: `second-thing` as built, linked to `new-thing`, which the base holds by now. */
async function secondSlice(): Promise<void> {
  await stage("slice-two", async () => {
    await ok("model_add", feature("second-thing", "built second", "src/second.ts"));
    await ok("relationship_add", { source: SECOND, predicate: "depends-on", target: NEW });
  });
}

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-plan-after-slices-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Plan After Slices", version: "0.1.0" });
  const server = new McpServer({ name: "dr-test", version: "0.0.0" });
  new McpToolRegistry().registerAll(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  await ok("changeset_create", { name: "start", description: "start" });
  await ok("model_add", feature("thing", "original text"));
  await ok("changeset_commit", { changeset: "start" });
});

afterEach(async () => {
  await client.close();
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("a plan landing after its slices keeps what they landed (#2337)", () => {
  beforeEach(async () => {
    await milestonePlan();
    await firstSliceLanded();
  });

  it("is refused without the option, and says what keep-base would keep", async () => {
    for (const tool of ["changeset_commit_preview", "changeset_commit"]) {
      const { error: message } = await refused(tool, { changeset: "milestone" });
      expect(message).toContain(THING);
      expect(message).toContain('onConflict: "keep-base"');
      expect(message).toContain('the base has "built text", the plan "planned text"');
    }
    expect(await base(THING)).toEqual({ description: "built text", size: undefined, files: ["src/thing.ts"] });
    expect(await base(SECOND)).toBeUndefined();
  });

  it("previews and lands with keep-base: the base's value stays, the plan's own fields land", async () => {
    const preview = await ok("changeset_commit_preview", { changeset: "milestone", onConflict: "keep-base" });
    expect(preview.summary).toContain('\'description\' stays "built text", where the plan has "planned text"');
    expect(await base(SECOND)).toBeUndefined();

    const result = await ok("changeset_commit", { changeset: "milestone", onConflict: "keep-base" });
    expect(result.status).toBe("committed");
    const merged = result.merged.elements.find((e: any) => e.element === THING);
    expect(merged.keptFromBase).toContain("description");
    expect(merged.landedFromPlan).toContain("attributes.size");
    expect(merged.kept).toContainEqual({ field: "description", base: "built text", plan: "planned text", bothChanged: true });
    expect(await base(THING)).toEqual({ description: "built text", size: "m", files: ["src/thing.ts"] });
    expect(await base(NEW)).toEqual({ description: "built new", size: undefined, files: ["src/new.ts"] });
    expect((await base(SECOND))?.description).toBe("planned second");

    // The record reads as landed: it does not claim the value it did not write.
    const again = await ok("changeset_commit", { changeset: "milestone" });
    expect(again.status).toBe("already-landed");
  });

  it("writes nothing to an element where keep-base leaves the plan nothing", async () => {
    await stage("text-only", async () => {
      await ok("model_update", { id: THING, description: "another plan's text" });
    });
    await stage("moves", async () => {
      await ok("model_update", { id: THING, description: "moved on" });
    });
    await ok("changeset_commit", { changeset: "moves" });
    const version = async () =>
      ((await (await Model.load(rootPath)).getBaseLayer("product"))!.getElement(THING)!.toJSON() as any).metadata?.version;
    const before = await version();
    const result = await ok("changeset_commit", { changeset: "text-only", onConflict: "keep-base" });
    expect(result.status).toBe("committed");
    expect(await version()).toBe(before);
    expect((await base(THING))?.description).toBe("moved on");
  });

  it("lands a part of the plan with keep-base", async () => {
    const { error: message, suggestions } = await refused("changeset_commit", { changeset: "milestone", ids: [THING] });
    expect(message).toContain('onConflict: "keep-base"');
    // The part's changeset goes with the refusal: what to call next names the plan.
    expect(message).toContain("Changeset 'milestone' was not committed");
    expect(suggestions.join("\n")).not.toContain("milestone-landed-");
    const preview = await ok("changeset_commit_preview", { changeset: "milestone", ids: [THING], onConflict: "keep-base" });
    expect(preview.summary).toContain('"built text"');
    const result = await ok("changeset_commit", { changeset: "milestone", ids: [THING], onConflict: "keep-base" });
    expect(result.status).toBe("committed");
    expect(await base(THING)).toEqual({ description: "built text", size: "m", files: ["src/thing.ts"] });
    // The landed change leaves the plan: the kept field doesn't stay behind to refuse its next landing.
    expect(JSON.stringify(result.warnings ?? [])).not.toContain("stay staged");
    const rest = await ok("changeset_show", { changeset: "milestone", detail: "ids" });
    expect(JSON.stringify(rest)).not.toContain(`"${THING}"`);
    expect(JSON.stringify(rest)).toContain(`"${SECOND}"`);
  });

  it("lands several in one call with keep-base", async () => {
    await secondSlice();
    const result = await ok("changeset_commit", { changesets: ["slice-two", "milestone"], onConflict: "keep-base" });
    expect(result.landed.map((c: any) => c.status)).toEqual(["committed", "committed"]);
    expect(await base(SECOND)).toEqual({ description: "built second", size: undefined, files: ["src/second.ts"] });
    expect(await base(THING)).toEqual({ description: "built text", size: "m", files: ["src/thing.ts"] });
  });
});

describe("the suggested order for a plan and its slices (#2338)", () => {
  it("does not put the plan first for an element the base already holds", async () => {
    await milestonePlan();
    await firstSliceLanded();
    await secondSlice();

    const report = await ok("changeset_overlaps", { changesets: ["milestone", "slice-two"] });
    expect(report.suggestedOrder).toEqual(["slice-two", "milestone"]);
    const link = report.overlaps.find((o: any) => o.endpoint === NEW);
    if (link) {
      expect(link.severity).toBe("info");
      expect(link.consequence).toContain("the base already holds");
    }
    for (const note of report.orderNotes) expect(note).not.toContain(`${NEW} that 'milestone' adds`);
  });

  it("puts the changeset whose version of a shared add has a source reference first", async () => {
    await milestonePlan();
    await stage("slice", async () => {
      await ok("model_add", feature("new-thing", "built new", "src/new.ts"));
    });

    const report = await ok("changeset_overlaps", { changesets: ["milestone", "slice"] });
    expect(report.suggestedOrder).toEqual(["slice", "milestone"]);
    expect(report.orderNotes.join(" ")).toContain("source reference");
    const overlap = report.overlaps.find((o: any) => o.id === NEW);
    expect(overlap.severity).toBe("ordered");
    expect(overlap.consequence).toContain("source reference");

    const result = await ok("changeset_commit", { changesets: ["milestone", "slice"] });
    expect(result.overlaps.suggestedOrder).toEqual(["slice", "milestone"]);
  });

  it("says two updates of one element are merged, or refused for the fields both change", async () => {
    await stage("size", async () => {
      await ok("model_update", { id: THING, attributePatch: { size: "l" } });
    });
    await stage("text", async () => {
      await ok("model_update", { id: THING, description: "one text" });
    });
    await stage("other-text", async () => {
      await ok("model_update", { id: THING, description: "another text" });
    });

    const apart = await ok("changeset_overlaps", { changesets: ["size", "text"] });
    expect(apart.overlaps[0].severity).toBe("info");
    expect(apart.overlaps[0].consequence).toContain("field by field");

    const both = await ok("changeset_overlaps", { changesets: ["text", "other-text"] });
    expect(both.overlaps[0].severity).toBe("conflict");
    expect(both.overlaps[0].consequence).toContain("keep-base");
    expect(both.overlaps[0].consequence).not.toContain("silently");
  });
});
