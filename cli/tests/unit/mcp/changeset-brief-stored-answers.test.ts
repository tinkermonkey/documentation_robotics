/**
 * changeset_brief says what is stored (0.24.0, "Counts and fields match what is stored"): an element the
 * plan stages both an add and a delete of is named as a net-zero pair (#2278), and an element the hub rule
 * stopped the trace for is listed as not walked, not as untraced (#2437).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { readdirSync } from "node:fs";
import { mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "yaml";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { changesetBriefHandler } from "../../../src/mcp/tools/changeset-analysis-tools.js";

function parse(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

const GOAL = "motivation.goal.faster-checkout";
const SERVICE = "application.applicationservice.checkout";
const FUNCTION = "application.applicationfunction.export-orders";
const SCHEMA = "data-model.objectschema.order-export-row";
const OTHER_SCHEMA = "data-model.objectschema.loose-row";

let rootPath: string;

const add = async (args: Record<string, unknown>) => parse(await modelAddHandler({ ...(args as any), rootPath }));
const relate = async (source: string, predicate: string, target: string) => parse(await relationshipAddHandler({ source, predicate, target, rootPath }));
const brief = async (args: Record<string, unknown> = {}) => parse(await changesetBriefHandler({ ...(args as any), rootPath }));

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-mcp-stored-answers-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Stored Answers Model", version: "0.1.0" });
  await add({ layer: "motivation", type: "goal", name: "faster-checkout", attributes: { priority: "high" } });
  await add({ layer: "application", type: "applicationservice", name: "checkout", attributes: { serviceType: "synchronous" } });
  await relate(SERVICE, "realizes", GOAL);
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("a staged add and delete of one element (#2278)", () => {
  /** Stages the add, then writes the delete beside it the way a changeset staged before 0.21.0 held both. */
  async function stageAddAndDelete(): Promise<void> {
    await changesetCreateHandler({ name: "plan", rootPath });
    await add({ layer: "application", type: "applicationfunction", name: "export-orders" });
    await add({ layer: "data-model", type: "objectschema", name: "order-export-row", attributes: { type: "object" } });
    clearModelCache();
    const file = readdirSync(join(rootPath, "documentation-robotics", "changesets"), { withFileTypes: true }).find((e) => e.isDirectory())!.name;
    const path = join(rootPath, "documentation-robotics", "changesets", file, "changes.yaml");
    const changes = yaml.parse(await readFile(path, "utf-8"));
    const added = changes.find((c: any) => c.elementId === SCHEMA && c.type === "add");
    const next = Math.max(...changes.map((c: any) => c.sequenceNumber ?? 0)) + 1;
    changes.push({ type: "delete", elementId: SCHEMA, layerName: added.layerName, before: added.after, timestamp: added.timestamp, sequenceNumber: next });
    await writeFile(path, yaml.stringify(changes), "utf-8");
    clearModelCache();
  }

  it("names the pair in the compact brief, which counts the element as neither added nor deleted", async () => {
    await stageAddAndDelete();
    const result = await brief();
    expect(result.summary).toMatchObject({ elementsAdded: 1, elementsDeleted: 0 });
    expect(result.netZero.count).toBe(1);
    expect(result.netZero.ids).toEqual([SCHEMA]);
    expect(result.netZero.note).toContain("cancel");
    expect(result.netZero.note).toContain("changeset_unstage");
    expect(result.changes.map((c: any) => c.id)).toEqual([FUNCTION]);
  });

  it("names it in the full brief, and in a sections answer's header", async () => {
    await stageAddAndDelete();
    expect((await brief({ detail: "full" })).netZero).toEqual([SCHEMA]);
    const sections = await brief({ sections: ["summary"] });
    expect(sections.netZero.ids).toEqual([SCHEMA]);
  });

  it("does not name a pair a changeset it depends on staged: that pair is the dependency's, not this plan's to unstage", async () => {
    await stageAddAndDelete();
    parse(await changesetCreateHandler({ name: "child", dependsOn: ["plan"], rootPath }));
    clearModelCache();
    await add({ layer: "application", type: "applicationfunction", name: "second-export" });
    const result = await brief();
    expect(result.netZero).toBeUndefined();
    expect((await brief({ detail: "full" })).netZero).toBeUndefined();
  });

  it("says nothing when no element is both added and deleted", async () => {
    await changesetCreateHandler({ name: "plan", rootPath });
    await add({ layer: "application", type: "applicationfunction", name: "export-orders" });
    expect((await brief()).netZero).toBeUndefined();
    expect((await brief({ detail: "full" })).netZero).toBeUndefined();
  });
});

describe("elements the hub rule stopped the trace for (#2437)", () => {
  /** The checkout service becomes a hub: realized by many existing functions, and a function accesses a new schema. */
  async function planHubbedSchema(): Promise<void> {
    for (let i = 0; i < 16; i++) {
      await add({ layer: "application", type: "applicationfunction", name: `peer-${i}` });
      await relate(`application.applicationfunction.peer-${i}`, "realizes", SERVICE);
    }
    await changesetCreateHandler({ name: "plan", rootPath });
    await add({ layer: "data-model", type: "objectschema", name: "order-export-row", attributes: { type: "object" } });
    await relate("application.applicationfunction.peer-0", "accesses", SCHEMA);
    // A second schema with no relationship at all: untraced for a reason the hub rule has nothing to do with.
    await add({ layer: "data-model", type: "objectschema", name: "loose-row", attributes: { type: "object" } });
  }

  it("lists the element the walk did not go through as notWalked, and the one that traces to nothing as untraced", async () => {
    await planHubbedSchema();
    const { intent } = await brief();
    expect(intent.untraced).toEqual([OTHER_SCHEMA]);
    expect(intent.counts).toMatchObject({ untraced: 1, notWalked: 1 });
    expect(intent.notWalked.ids).toEqual([SCHEMA]);
    expect(intent.notWalked.byType).toEqual({ "data-model.objectschema": 1 });
    expect(intent.notWalked.note).toContain("not known to be untraced");
    expect(intent.walk.blockedByHub).toBe(1);
    expect(intent.walk.note).toContain("notWalked");
  });

  it("pages notWalked beside untraced under sections, with counts over all", async () => {
    await planHubbedSchema();
    const { intent, page } = await brief({ sections: ["intent"] });
    expect(intent.untraced).toEqual([OTHER_SCHEMA]);
    expect(intent.notWalked.ids).toEqual([SCHEMA]);
    expect(intent.counts).toMatchObject({ untraced: 1, notWalked: 1 });
    expect(page.totals["intent.notWalked"]).toBe(1);
    expect(page.totals["intent.untraced"]).toBe(1);
  });

  it("leaves the full brief's untraced and walk.blockedByHub as they were: one list, and the ones the hub rule cut", async () => {
    await planHubbedSchema();
    const { intent } = await brief({ detail: "full" });
    expect(intent.untraced.sort()).toEqual([OTHER_SCHEMA, SCHEMA].sort());
    expect(intent.walk.blockedByHub).toEqual([SCHEMA]);
  });

  it("has no notWalked when the hub rule cut nothing", async () => {
    await changesetCreateHandler({ name: "plan", rootPath });
    await add({ layer: "data-model", type: "objectschema", name: "loose-row", attributes: { type: "object" } });
    const { intent } = await brief();
    expect(intent.notWalked).toBeUndefined();
    expect(intent.counts.notWalked).toBeUndefined();
    expect(intent.untraced).toEqual([OTHER_SCHEMA]);
  });
});
