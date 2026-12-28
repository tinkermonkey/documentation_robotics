/**
 * A staged edit reads back as written: the untruncated id of a long name reaches the element in every
 * call (#2248), one element is counted once however many entries it has (#2319), every tool reports the
 * same revision (#2323), and a workflow step placement leaves a neighbour's accepted gap alone (#2343).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { randomUUID } from "node:crypto";
import { countStagedChanges } from "../../../src/core/changeset-summary.js";
import type { StagedChange } from "../../../src/core/changeset.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { deriveElementId, shortenedElementId } from "../../../src/utils/id-generator.js";

const LONG_NAME =
  "Measures how far the documentation robotics model has drifted from the code it describes by counting the commits and files " +
  "that touched model relevant paths since the last reconciling landing";
const long = deriveElementId("application", "applicationfunction", LONG_NAME);
const uncut = long.uncutId!;

let rootPath: string;
let client: Client;

const text = (result: any): string => result.content[0].text;
async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  clearModelCache();
  const result: any = await client.callTool({ name, arguments: { rootPath, ...args } });
  if (result.isError) throw new Error(text(result));
  return JSON.parse(text(result));
}

const fn = (name: string) => ({ layer: "application", type: "applicationfunction", name });
const step = (name: string, sequence: number) => ({
  layer: "product",
  type: "workflowstep",
  name,
  attributes: { action: `does ${name}`, sequence },
});
const S = (name: string) => `product.workflowstep.${name}`;

/** The active changeset as stored. */
async function stored() {
  clearModelCache();
  const model = await Model.load(rootPath);
  const manager = new StagingAreaManager(model.rootPath, model);
  return { manager, changeset: (await manager.getActive())! };
}

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-read-back-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Read Back", version: "0.1.0" });
  const server = new McpServer({ name: "dr-test", version: "0.0.0" });
  new McpToolRegistry().registerAll(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  await call("changeset_create", { name: "plan" });
});

afterEach(async () => {
  await client.close();
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("the untruncated id of a long name (#2248)", () => {
  it("is what shortenedElementId cuts to the stored id, and nothing else is", () => {
    expect(shortenedElementId(uncut)).toBe(long.id);
    expect(shortenedElementId(long.id)).toBeUndefined();
    expect(shortenedElementId("application.applicationfunction.short")).toBeUndefined();
    expect(shortenedElementId(`a sentence ${uncut}`)).toBeUndefined();
  });

  it("is answered by model_add as requested name to stored id", async () => {
    const answer = await call("model_add", { elements: [fn(LONG_NAME), fn("short one")] });
    expect(answer.shortenedIds).toEqual([{ name: LONG_NAME, id: long.id }]);
    // Sent again: nothing is written, and the answer still says where the name is.
    expect((await call("model_add", { elements: [fn(LONG_NAME)] })).shortenedIds).toEqual([{ name: LONG_NAME, id: long.id }]);
  });

  it("reaches the element in later calls, which say how it was read", async () => {
    await call("model_add", { elements: [fn(LONG_NAME), fn("caller")] });
    const linked = await call("relationship_add", {
      source: "application.applicationfunction.caller",
      predicate: "depends-on",
      target: uncut,
    });
    expect(linked.target).toBe(long.id);
    expect(linked.argumentNotes.join(" ")).toContain(`was read as ${long.id}`);

    const updated = await call("model_update", { id: uncut, description: "Says how far behind the model is." });
    expect(updated.id).toBe(long.id);
    const shown = await call("model_show", { id: uncut });
    expect(shown.element.path ?? shown.element.id).toBe(long.id);
    expect(shown.element.description).toBe("Says how far behind the model is.");

    await call("relationship_delete", {
      source: "application.applicationfunction.caller",
      predicate: "depends-on",
      target: uncut,
    });
    expect((await stored()).changeset.changes.filter((c) => c.type === "relationship-add")).toHaveLength(0);
  });

  it("stays as sent when an element holds the untruncated id itself", async () => {
    await call("model_add", { elements: [fn(LONG_NAME)] });
    const { manager, changeset } = await stored();
    const [cut] = changeset.changes as StagedChange[];
    const { sequenceNumber: _sequence, ...rest } = cut;
    // As an older release, which cut no ids, staged it.
    changeset.changes.push({
      ...rest,
      elementId: uncut,
      after: { ...(cut.after as Record<string, unknown>), id: randomUUID(), path: uncut, description: "uncut" },
      sequenceNumber: cut.sequenceNumber + 1,
    } as StagedChange);
    await (manager as unknown as { storage: { save(c: unknown): Promise<void> } }).storage.save(changeset);
    const shown = await call("model_show", { id: uncut });
    expect(shown.element.path ?? shown.element.id).toBe(uncut);
    expect(shown.argumentNotes).toBeUndefined();
  });

  it("is read in a batch file too", async () => {
    await call("model_add", { elements: [fn(LONG_NAME)] });
    await writeFile(join(rootPath, "batch.json"), JSON.stringify({ updates: [{ id: uncut, description: "From a file." }] }));
    const answer = await call("model_update", { file: "batch.json" });
    expect(answer.counts).toEqual({ staged: 1 });
    expect(answer.argumentNotes.join(" ")).toContain(`was read as ${long.id}`);
  });

  it("is accepted as the id of the element it is sent with", async () => {
    const answer = await call("model_add", { elements: [{ ...fn(LONG_NAME), id: uncut }] });
    expect(answer.elements.counts).toEqual({ staged: 1 });
  });

  it("stays as sent when nothing holds the shortened id", async () => {
    await expect(call("model_update", { id: uncut, description: "x" })).rejects.toThrow(uncut);
  });
});

describe("one element is counted once (#2319)", () => {
  const change = (type: StagedChange["type"], elementId: string, sequenceNumber: number) =>
    ({ type, elementId, layerName: "application", sequenceNumber, timestamp: "2026-01-01T00:00:00Z" }) as StagedChange;

  it("counts what each element and link comes to", () => {
    expect(
      countStagedChanges([
        change("add", "a", 1),
        change("update", "a", 2),
        change("update", "b", 3),
        change("update", "b", 4),
        change("delete", "c", 5),
        change("add", "c", 6),
        change("delete", "c", 7),
        change("relationship-add", "a::depends-on::b", 8),
      ])
    ).toEqual({ byOperation: { add: 1, update: 1, delete: 1, "relationship-add": 1 }, total: 4, stagedEntries: 8 });
  });

  /** A base element with two updates stacked, as an older version staged a second one. */
  async function stacked(): Promise<string> {
    const id = "application.applicationfunction.stacked";
    await call("changeset_create", { name: "seed" });
    await call("model_add", fn("stacked"));
    await call("changeset_commit", { changeset: "seed" });
    await call("changeset_create", { name: "stack" });
    await call("model_update", { id, description: "first" });
    const { manager, changeset } = await stored();
    const [first] = changeset.changes as StagedChange[];
    const { sequenceNumber: _sequence, ...rest } = first;
    // A second update on top of the first, straight into storage, as a version that did not fold
    // appended it: its before is the element as the first one left it.
    const data = manager as unknown as { storage: { save(c: unknown): Promise<void> } };
    changeset.changes.push({
      ...rest,
      before: first.after,
      after: { ...(first.after as Record<string, unknown>), description: "second" },
      sequenceNumber: first.sequenceNumber + 1,
    } as StagedChange);
    await data.storage.save(changeset);
    return id;
  }

  it("counts stacked updates once, and says how many entries there are", async () => {
    await stacked();
    const shown = await call("changeset_show");
    expect(shown.totals.update).toBe(1);
    expect(shown.totals.total).toBe(1);
    expect(shown.totals.stagedEntries).toBe(2);
    expect(shown.byLayer.application).toEqual({ update: 1 });
    expect(shown.more).toContain("the last takes effect");
    const listed = Object.values((await call("changeset_list")).changesets as Record<string, any>);
    expect(listed.find((c) => c.name === "stack").changes_count).toBe(1);
    await call("changeset_create", { name: "other" });
    await call("model_add", fn("other"));
    const overlapped = await call("changeset_overlaps", { changesets: ["stack", "other"] });
    expect(overlapped.changesets.find((c: any) => c.name === "stack").changes).toBe(1);
  });

  it("folds stacked updates into one on the next update", async () => {
    const id = await stacked();
    const updated = await call("model_update", { id, attributePatch: { documentation: "how" } });
    expect(updated.foldedIntoUpdate).toBe(true);
    const { changeset } = await stored();
    expect(changeset.changes).toHaveLength(1);
    const [only] = changeset.changes as StagedChange[];
    expect((only.before as any).description ?? "").toBe("");
    expect(only.after).toMatchObject({ description: "second", attributes: { documentation: "how" } });
  });

  it("keeps the source reference an earlier stacked update set when it folds them", async () => {
    const id = await stacked();
    const { manager, changeset } = await stored();
    const [first, second] = changeset.changes as StagedChange[];
    const reference = { provenance: "manual", locations: [{ file: "src/a.ts" }] };
    (first.after as Record<string, unknown>).source_reference = reference;
    delete (second.after as Record<string, unknown>).source_reference;
    await (manager as unknown as { storage: { save(c: unknown): Promise<void> } }).storage.save(changeset);
    await call("model_update", { id, attributePatch: { documentation: "how" } });
    const { changes } = (await stored()).changeset;
    expect(changes).toHaveLength(1);
    expect(((changes[0] as StagedChange).after as any).source_reference).toEqual(reference);
  });

  it("commits stacked updates as one change", async () => {
    await stacked();
    const committed = await call("changeset_commit", { changeset: "stack" });
    expect(committed.changes).toBe(1);
    expect(committed.byOperation).toEqual({ update: 1 });
    expect(committed.stagedEntries).toBe(2);
  });

  it("counts a delete and then an add of one element once, and says why there are more entries", async () => {
    await call("changeset_create", { name: "seed" });
    await call("model_add", fn("replaced"));
    await call("changeset_commit", { changeset: "seed" });
    await call("changeset_create", { name: "replace" });
    await call("model_delete", { id: "application.applicationfunction.replaced" });
    await call("model_add", fn("replaced"));
    const shown = await call("changeset_show");
    expect(shown.totals).toMatchObject({ add: 1, delete: 0, total: 1, stagedEntries: 2 });
    expect(shown.more).toContain("a delete and then an add");
  });

  it("discards stacked updates as one change", async () => {
    await stacked();
    expect((await call("changeset_discard", { changeset: "stack", confirm: true })).discardedChanges).toBe(1);
  });
});

describe("one revision in every tool (#2323)", () => {
  it("is the same in changeset_show and changeset_brief", async () => {
    await call("model_add", { elements: [fn("one"), fn("two")] });
    await call("model_update", { id: "application.applicationfunction.one", description: "x" });
    const shown = await call("changeset_show");
    const brief = await call("changeset_brief");
    expect(shown.revision).toBe(brief.revision);
  });
});

describe("a step placed beside an accepted gap (#2343)", () => {
  async function twoSteps(): Promise<void> {
    await call("model_add", { elements: [step("one", 1), step("two", 2)] });
  }
  const accept = (element: string, direction: "incoming" | "outgoing", disposition?: string) =>
    call("gap_accept", {
      element,
      direction,
      predicate: "flows-to",
      otherType: "product.workflowstep",
      reason: "the workflow ends here",
      ...(disposition ? { disposition } : {}),
    });
  const place = (where: Record<string, string>) =>
    call("model_add", { layer: "product", type: "workflowstep", name: "three", attributes: { action: "a" }, ...where });
  const flows = async () =>
    (await stored()).changeset.changes.filter((c) => c.type === "relationship-add").map((c) => c.elementId);

  it("leaves out the hand-off after a step that has none, and says how to add it", async () => {
    await twoSteps();
    await accept(S("two"), "outgoing");
    const answer = await place({ after: S("two") });
    expect(answer.inserted.flowsTo.added).toEqual([]);
    expect(answer.inserted.flowsTo.skipped).toHaveLength(1);
    expect(answer.inserted.flowsTo.skipped[0]).toMatchObject({
      link: `${S("two")} -> ${S("three")}`,
      reason: "the workflow ends here",
    });
    expect(await flows()).toEqual([]);
    // The calls it gives, made as given, add the link.
    for (const { tool, arguments: given } of answer.inserted.flowsTo.skipped[0].toAdd) await call(tool, given);
    expect(await flows()).toEqual([`${S("two")}::flows-to::${S("three")}`]);
  });

  it("leaves out the hand-off before a step nothing flows to on purpose", async () => {
    await twoSteps();
    await accept(S("one"), "incoming");
    const answer = await place({ before: S("one") });
    expect(answer.inserted.flowsTo.skipped.map((s: any) => s.link)).toEqual([`${S("three")} -> ${S("one")}`]);
    expect(await flows()).toEqual([]);
  });

  it("stages the hand-off when the gap is already contradicted: the step has one that way", async () => {
    await twoSteps();
    await accept(S("two"), "outgoing");
    await call("relationship_add", { source: S("two"), predicate: "flows-to", target: S("one") });
    const answer = await place({ after: S("two") });
    expect(answer.inserted.flowsTo.skipped).toBeUndefined();
    expect(await flows()).toContain(`${S("two")}::flows-to::${S("three")}`);
  });

  it("stages the hand-off when the gap is flagged: it is missing and wanted", async () => {
    await twoSteps();
    await accept(S("two"), "outgoing", "flagged");
    const answer = await place({ after: S("two") });
    expect(answer.inserted.flowsTo.skipped).toBeUndefined();
    expect(await flows()).toEqual([`${S("two")}::flows-to::${S("three")}`]);
  });
});
