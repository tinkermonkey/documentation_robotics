/**
 * A list that settles landing conflicts says what the base held, in the answer (#2863): sending the
 * list again reads every item as unchanged, so nothing else would.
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
import { BATCH_RESULT_LINE_WIDTH, batchReport } from "../../../src/mcp/tools/batch-result.js";
import { clearModelCache, compactJson } from "../../../src/mcp/tools/shared.js";

const feature = (name: string) => `product.feature.${name}`;
const THING = feature("thing");
const OTHER = feature("other-thing");
const BASE_TEXT = "base text";
/** Longer than a batch answer has room for. */
const LONG_BASE = `The base's long text. ${"It goes on at length about what the feature does. ".repeat(600)}`;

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

/** Lands one changeset of `edit`s on the base, leaving no changeset active. */
async function land(name: string, edit: () => Promise<unknown>): Promise<void> {
  await ok("changeset_create", { name, description: name });
  await edit();
  await ok("changeset_commit", { changeset: name });
}

/** The plan sets both descriptions, then the base edits them; the plan is active. */
async function conflicting(base: Record<string, string>, plan: Record<string, unknown> = {}): Promise<void> {
  await ok("changeset_create", { name: "plan", description: "The plan", ...plan });
  await ok("model_update", { updates: Object.keys(base).map((id) => ({ id, description: "plan text" })) });
  await ok("changeset_deactivate");
  await land("moves", () => ok("model_update", { updates: Object.entries(base).map(([id, description]) => ({ id, description })) }));
  await ok("changeset_activate", { changeset: "plan" });
}

/** The arguments of the `model_show {…}` call a `more` names. */
function namedCall(more: string): Record<string, unknown> {
  const from = more.indexOf("model_show {") + "model_show ".length;
  return JSON.parse(more.slice(from, more.lastIndexOf("}") + 1));
}

const items = (answer: any): any[] => answer.causes.flatMap((cause: any) => cause.items);

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-batch-conflicts-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Batch conflicts", version: "0.1.0" });
  const server = new McpServer({ name: "dr-test", version: "0.0.0" });
  new McpToolRegistry().registerAll(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  await land("base", () =>
    ok("model_add", {
      elements: ["thing", "other-thing"].map((name) => ({
        layer: "product",
        type: "feature",
        name,
        description: "original",
        attributes: { priority: "high", status: "planned" },
      })),
    })
  );
});

afterEach(async () => {
  await client.close();
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("a model_update list that settles conflicts (#2863)", () => {
  it("carries what the base held on each item, every one of them past the limit", async () => {
    await conflicting({ [THING]: BASE_TEXT, [OTHER]: "other base text" });
    const updates = [THING, OTHER].map((id) => ({ id, description: "settled" }));
    const answer = await ok("model_update", { updates, limit: 1 });
    expect(items(answer).map((item) => [item.id, item.resolvedConflicts])).toEqual([
      [THING, [{ field: "description", base: BASE_TEXT }]],
      [OTHER, [{ field: "description", base: "other base text" }]],
    ]);
    expect(answer.notListed).toBeUndefined();
    expect(answer.more).toBeUndefined();
    // Sent again, the list says nothing of it: the first answer is the only one.
    expect((await ok("model_update", { updates })).causes).toBeUndefined();
  });

  it("gives a long base value as its size, with the call that reads it", async () => {
    await conflicting({ [THING]: LONG_BASE, [OTHER]: BASE_TEXT });
    const result = await call("model_update", { updates: [THING, OTHER].map((id) => ({ id, description: "settled" })) });
    expect(Buffer.byteLength(result.content[0].text)).toBeLessThan(15 * 1024);
    const answer = JSON.parse(result.content[0].text);
    const [long, short] = items(answer);
    expect(long.resolvedConflicts).toEqual([{ field: "description", baseBytes: Buffer.byteLength(JSON.stringify(LONG_BASE)) }]);
    expect(short.resolvedConflicts).toEqual([{ field: "description", base: BASE_TEXT }]);

    expect(namedCall(answer.more)).toEqual({ ids: [THING], base: true, sections: ["description"], rootPath });
    const { rootPath: _, ...args } = namedCall(answer.more);
    expect((await ok("model_show", args)).elements[0].description).toBe(LONG_BASE);
  });

  it("cuts short base values too when a list of them would pass the client's limit", async () => {
    const names = Array.from({ length: 150 }, (_, i) => `many-${i}`);
    await land("many", () =>
      ok("model_add", {
        elements: names.map((name) => ({ layer: "product", type: "feature", name, description: "original", attributes: { priority: "low", status: "planned" } })),
      })
    );
    const short = "The base's own short text, repeated to some length. ".repeat(4);
    await conflicting(Object.fromEntries(names.map((name) => [feature(name), short])));
    const result = await call("model_update", { updates: names.map((name) => ({ id: feature(name), description: "settled" })) });
    expect(Buffer.byteLength(result.content[0].text)).toBeLessThanOrEqual(40 * 1024);
    const answer = JSON.parse(result.content[0].text);
    expect(items(answer)).toHaveLength(names.length);
    const cut = items(answer).filter((item) => "baseBytes" in item.resolvedConflicts[0]);
    expect(cut.length).toBeGreaterThan(0);
    expect((namedCall(answer.more).ids as string[])).toHaveLength(cut.length);
  }, 60_000);

  it("names the id the base has for an element the same item renames", async () => {
    await conflicting({ [THING]: LONG_BASE });
    const answer = await ok("model_update", { updates: [{ id: THING, newId: feature("widget"), description: "settled" }] });
    expect(namedCall(answer.more)).toMatchObject({ ids: [THING], base: true });
  });

  it("carries a long value whole when the plan depends on another, which the committed model may not have", async () => {
    await ok("changeset_create", { name: "first", description: "What the plan builds on" });
    await ok("model_add", { layer: "product", type: "feature", name: "later", description: "A later feature", attributes: { priority: "low", status: "planned" } });
    await ok("changeset_deactivate");
    await conflicting({ [THING]: LONG_BASE }, { dependsOn: ["first"] });
    const answer = await ok("model_update", { updates: [{ id: THING, description: "settled" }] });
    expect(items(answer)[0].resolvedConflicts).toEqual([{ field: "description", base: LONG_BASE }]);
    expect(answer.more).toBeUndefined();
  });
});

describe("gap lists that settle conflicts (#2863)", () => {
  const gap = (element: string, otherType: string, predicate: string) => ({ element, direction: "outgoing", predicate, otherType });
  const persona = gap(THING, "product.persona", "serves");
  const milestone = gap(THING, "product.milestone", "scheduled-for");

  /** A plan with a change to the element, then one changeset of gap calls landed on the base. */
  async function planThenBase(edit: () => Promise<unknown>): Promise<void> {
    await ok("changeset_create", { name: "plan", description: "The plan" });
    await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
    await ok("changeset_deactivate");
    await land("moves", edit);
    await ok("changeset_activate", { changeset: "plan" });
  }
  const long = "The base decided against it. ".repeat(900);

  it("gap_reopen carries the base's accepted gaps on the item, a long list as its size with the call that reads it", async () => {
    await planThenBase(() => ok("gap_accept", { ...persona, reason: long }));
    const answer = await ok("gap_reopen", { gaps: [persona] });
    expect(items(answer)[0].resolvedConflicts).toEqual([{ field: "accepted_gaps", baseBytes: expect.any(Number) }]);
    const { rootPath: _, ...args } = namedCall(answer.more);
    expect(args).toEqual({ ids: [THING], base: true, sections: ["acceptedGaps"] });
    expect((await ok("model_show", args)).elements[0].acceptedGaps).toMatchObject([{ reason: long.trim() }]);
  });

  it("gap_accept carries them too, when it lands a gap again that the base took back", async () => {
    await planThenBase(() => ok("gap_accept", { ...persona, reason: "Base" }));
    await ok("gap_accept", { ...persona, reason: "The plan's own reason" });
    await ok("changeset_deactivate");
    await land("moves-again", () => ok("gap_reopen", persona));
    await ok("changeset_activate", { changeset: "plan" });
    const answer = await ok("gap_accept", { gaps: [{ ...gap(THING, "motivation.value", "delivers"), reason: "Not needed" }] });
    expect(items(answer)[0].resolvedConflicts).toMatchObject([{ field: "accepted_gaps" }]);
  });
});

describe("the size of a list's answer with settled conflicts (#2863)", () => {
  /** `count` written items that each settled one conflict against a base value of `bytes` characters. */
  const settled = (count: number, bytes: number) =>
    Array.from({ length: count }, (_, index) => ({
      index,
      id: feature(`a-feature-with-a-name-${index}`),
      status: "staged",
      warnings: ["Settled a landing conflict on description: this write is what lands. resolvedConflicts has what the base holds."],
      resolvedConflicts: [{ field: "description", base: "b".repeat(bytes) }],
    }));

  /** The report as the tool sends it, with what the server puts around it. */
  function answered(count: number, bytes: number) {
    const report = batchReport(settled(count, bytes), { written: ["staged"], byCause: true, readBase: { rootPath: "/a/project" } });
    const answer = { project: "p", checkout: "c", branch: "b", changeset: "plan", ...report };
    const cut = report.causes!.flatMap((cause) => cause.items).filter((item) => "baseBytes" in (item as any).resolvedConflicts[0]);
    return { size: Buffer.byteLength(compactJson(answer, BATCH_RESULT_LINE_WIDTH)), cut: cut.length };
  }

  // Past about 225 of these, the listed items fill the answer by themselves, with every value left out.
  it("stays within the client's limit wherever the listed items leave room", () => {
    for (const bytes of [80, 150, 250]) {
      for (let count = 90; count <= 220; count++) expect(answered(count, bytes).size).toBeLessThanOrEqual(40 * 1024);
    }
  }, 60_000);

  it("keeps values too short to be worth a second call", () => {
    expect(answered(350, 20).cut).toBe(0);
  });

  it("keeps a value whose call would be longer than the value", () => {
    const refused = Array.from({ length: 800 }, (_, index) => ({ index, id: feature(`refused-${index}`), status: "invalid", reason: "No" }));
    const [one] = settled(1, 120);
    const report = batchReport([...refused, { ...one, index: 800 }], {
      limit: 801,
      written: ["staged"],
      byCause: true,
      readBase: { rootPath: "/a/project" },
    });
    expect(report.more ?? "").not.toContain("baseBytes");
    const item = report.causes!.flatMap((cause) => cause.items).find((i) => i.index === 800) as any;
    expect(item.resolvedConflicts[0].base).toHaveLength(120);
  });
});
