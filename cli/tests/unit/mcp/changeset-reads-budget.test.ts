/**
 * The changeset reads on a plan too large for one answer (#2699): each keeps to its size budget,
 * says what it left out, and the calls it names reach everything.
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { COMPACT_ANSWER_BYTES, DEFAULT_ANSWER_BYTES } from "../../../src/core/paging.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetShowHandler } from "../../../src/mcp/tools/changeset-show.js";
import { changesetBriefHandler, changesetImpactHandler } from "../../../src/mcp/tools/changeset-analysis-tools.js";

const SERVICE = "application.applicationservice.checkout";
/** Base functions that realize the service: one changed element's connections outweigh a compact answer. */
const BASE = 400;
/** Functions the plan adds: few enough to be listed, too many to fit the default brief. */
const ADDED = 45;

let rootPath: string;
let changesetId: string;

type Answer = { json: any; bytes: number };

function answer(result: any): Answer {
  const raw = result.content[0].text;
  if (result.isError) throw new Error(raw);
  return { json: JSON.parse(raw), bytes: Buffer.byteLength(raw) };
}

const brief = async (args: Record<string, unknown> = {}, unbounded = false): Promise<Answer> =>
  answer(await changesetBriefHandler({ ...(args as any), rootPath }, undefined, { unbounded }));

/** The arguments of each changeset_brief call a note names. */
function namedCalls(more: string): Array<Record<string, any>> {
  return [...more.matchAll(/changeset_brief (\{.*?\})(?=\.| pages)/g)].map((match) => JSON.parse(match[1]));
}

/** Every page of a call, following the next one the answer names. */
async function pages(args: Record<string, unknown>, budget: number): Promise<any[]> {
  const out: any[] = [];
  let next: Record<string, unknown> | undefined = args;
  while (next) {
    const { json, bytes } = await brief(next);
    expect(bytes).toBeLessThanOrEqual(budget);
    out.push(json);
    next = undefined;
    if (json.page?.nextOffset !== undefined) {
      const named = /Next page: changeset_brief (\{.*?\})\./.exec(json.more);
      expect(named).not.toBeNull();
      next = JSON.parse(named![1]);
      expect(next!.offset).toBe(json.page.nextOffset);
    }
  }
  return out;
}

/** All of one element's connection lines, from its entry and the connectionOffset calls after it. */
async function connectionsOf(entry: any): Promise<string[]> {
  const lines: string[] = [...entry.connections];
  let next = entry.connectionPage?.nextOffset;
  while (next !== undefined) {
    const { json, bytes } = await brief({ changeset: changesetId, sections: ["changes"], ids: [entry.id], connectionOffset: next });
    expect(bytes).toBeLessThanOrEqual(COMPACT_ANSWER_BYTES);
    const [read] = json.changes;
    lines.push(...read.connections);
    next = read.connectionPage?.nextOffset;
  }
  return lines;
}

beforeAll(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-mcp-changeset-reads-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Large Plan Model", version: "0.1.0" });
  const fn = (name: string) => ({ layer: "application", type: "applicationfunction", name });
  const baseName = (i: number) => `writes-one-part-of-the-nightly-order-export-number-${i}`;
  const added = answer(
    await modelAddHandler({
      rootPath,
      elements: [
        { layer: "application", type: "applicationservice", name: "checkout", attributes: { serviceType: "synchronous" } },
        ...Array.from({ length: BASE }, (_, i) => fn(baseName(i))),
      ],
      relationships: Array.from({ length: BASE }, (_, i) => ({
        source: `application.applicationfunction.${baseName(i)}`,
        predicate: "realizes",
        target: SERVICE,
      })),
    } as any)
  );
  expect(JSON.stringify(added.json)).not.toContain('"invalid"');

  changesetId = answer(await changesetCreateHandler({ name: "large-plan", description: "A large plan.", rootPath })).json.id;
  answer(await modelUpdateHandler({ id: SERVICE, description: "Takes orders and exports them.", rootPath } as any));
  answer(
    await modelAddHandler({
      rootPath,
      elements: Array.from({ length: ADDED }, (_, i) => ({
        ...fn(`step-${i}`),
        description: `Step ${i} of the export. ${"Streams rows in batches. ".repeat(6)}`,
      })),
      relationships: Array.from({ length: ADDED }, (_, i) => ({
        source: `application.applicationfunction.step-${i}`,
        predicate: "realizes",
        target: SERVICE,
      })),
    } as any)
  );
  // A verdict with a long note on every element change.
  const storage = new StagedChangesetStorage(rootPath);
  const staged = await storage.load(changesetId);
  await storage.updateReview(changesetId, () =>
    Object.fromEntries(
      staged!.changes.slice(0, ADDED).map((change, i) => [
        String(change.sequenceNumber),
        {
          verdict: i % 10 === 9 ? "drop" : "keep",
          note: "The reviewer explains this choice at some length. ".repeat(8),
          atRevision: 1,
          decidedAt: "2026-12-01T00:00:00.000Z",
        },
      ])
    )
  );
  clearModelCache();
}, 60_000);

afterAll(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("changeset_brief keeps to its budget on a large plan (#2699)", () => {
  it("counts the elements per type when listing them would pass it, and names the call that lists them", async () => {
    const { json, bytes } = await brief();
    expect(bytes).toBeLessThanOrEqual(COMPACT_ANSWER_BYTES);
    expect(json.summary).toMatchObject({ elementsAdded: ADDED, elementsUpdated: 1 });
    expect(json.changes).toBeUndefined();
    expect(json.changesByType.length).toBeGreaterThan(0);

    const calls = namedCalls(json.more);
    expect(calls.map((call) => call.sections)).toContainEqual(["changes"]);
    const changes: any[] = [];
    for (const call of calls) {
      for (const page of await pages(call, COMPACT_ANSWER_BYTES)) changes.push(...(page.changes ?? []));
    }
    expect(new Set(changes.map((c) => c.id)).size).toBe(ADDED + 1);
  }, 60_000);

  it("cuts its lists under a smaller targetBytes, with true totals, and the named calls read them whole", async () => {
    const { json, bytes } = await brief({ changeset: changesetId, targetBytes: 5000 });
    // At least one item of every list: a very small target is not reached.
    expect(bytes).toBeLessThan(COMPACT_ANSWER_BYTES);
    const cut = Object.keys(json.page.totals);
    expect(cut.length).toBeGreaterThan(0);
    for (const list of cut) expect(json.page.returned[list]).toBeLessThan(json.page.totals[list]);

    const read: Record<string, number> = {};
    for (const call of namedCalls(json.more).filter((c) => !c.sections.includes("changes"))) {
      for (const page of await pages(call, COMPACT_ANSWER_BYTES)) {
        for (const [list, count] of Object.entries(page.page?.returned ?? {})) read[list] = (read[list] ?? 0) + (count as number);
        // A section that is a summary comes whole on each page, outside `page`.
        if (page.changesByType) read.changesByType = page.changesByType.length;
      }
    }
    for (const list of cut) expect(read[list]).toBe(json.page.totals[list]);
  }, 60_000);

  it("pages one element's connections when they alone pass the budget", async () => {
    const { json, bytes } = await brief({ changeset: changesetId, sections: ["changes"], ids: [SERVICE] });
    expect(bytes).toBeLessThanOrEqual(COMPACT_ANSWER_BYTES);
    const [service] = json.changes;
    expect(service.connectionTotal).toBe(BASE + ADDED); // the base functions and the added ones
    expect(service.connections.length).toBeLessThan(BASE + ADDED);
    expect(json.more).toContain("connectionOffset");
    const lines = await connectionsOf(service);
    expect(new Set(lines).size).toBe(BASE + ADDED);
    expect(lines.length).toBe(BASE + ADDED);
  }, 60_000);

  it("pages a full answer past one tool result, and only an in-process caller gets it whole", async () => {
    const full = await pages({ changeset: changesetId, detail: "full" }, DEFAULT_ANSWER_BYTES);
    expect(full.length).toBeGreaterThan(1);
    const ids = full.flatMap((page) => (page.layers ?? []).flatMap((layer: any) => layer.changes.map((c: any) => c.id)));
    expect(new Set(ids).size).toBe(ADDED + 1);

    const whole = await brief({ changeset: changesetId, detail: "full" }, true);
    expect(whole.bytes).toBeGreaterThan(DEFAULT_ANSWER_BYTES);
    expect(whole.json.page).toBeUndefined();
  }, 60_000);

  it("cuts long reviewer verdicts visibly, the drop ones first, and sections review pages them all", async () => {
    const { json } = await brief();
    expect(json.review.counts).toEqual({ keep: 41, drop: 4 });
    expect(json.review.decisions.length).toBeLessThan(ADDED);
    expect(json.review.decisions.slice(0, 4).map((d: any) => d.verdict)).toEqual(["drop", "drop", "drop", "drop"]);

    const read = await pages({ changeset: changesetId, sections: ["review"] }, COMPACT_ANSWER_BYTES);
    expect(new Set(read.flatMap((page) => page.review.decisions.map((d: any) => d.sequence))).size).toBe(ADDED);
  }, 60_000);
});

describe("changeset_show and changeset_impact size their pages by bytes (#2699)", () => {
  it("changeset_show holds fewer changes than its count, unless a limit is given", async () => {
    const sequences: number[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const { json, bytes } = answer(await changesetShowHandler({ changeset: changesetId, detail: "summary", offset, rootPath } as any));
      expect(bytes).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
      sequences.push(...json.changes.map((c: any) => c.sequence));
      offset = json.page.nextOffset;
    }
    const compact = answer(await changesetShowHandler({ changeset: changesetId, rootPath } as any));
    expect(compact.bytes).toBeLessThanOrEqual(COMPACT_ANSWER_BYTES);
    expect(compact.json.page.nextOffset).toBeDefined();
    expect(new Set(sequences).size).toBe(compact.json.page.total);

    const limited = answer(await changesetShowHandler({ changeset: changesetId, limit: 500, rootPath } as any));
    expect(limited.json.page.returned).toBe(limited.json.page.total);
  }, 60_000);

  it("changeset_impact reads on from a page sized to the budget", async () => {
    const first = answer(await changesetImpactHandler({ changeset: changesetId, rootPath } as any));
    expect(first.bytes).toBeLessThanOrEqual(COMPACT_ANSWER_BYTES);
    expect(first.json.page.total).toBe(BASE);
    expect(first.json.page.returned).toBeLessThan(200);
    expect(first.json.more).toContain("pass limit for more");

    const limited = answer(await changesetImpactHandler({ changeset: changesetId, limit: BASE, rootPath } as any));
    expect(limited.json.page.returned).toBe(BASE);
  }, 60_000);

  it('changeset_impact cuts a long hubs list, and list: "hubs" reads on to every hub', async () => {
    // Every element with a relationship is a hub here, so there are far more hubs than an answer holds.
    const args = { changeset: changesetId, hubThreshold: 0, expandHubs: true, rootPath };
    const sized = answer(await changesetImpactHandler(args as any));
    expect(sized.bytes).toBeLessThanOrEqual(COMPACT_ANSWER_BYTES);
    expect(sized.json.hubTotal).toBeGreaterThan(sized.json.hubs.length);
    expect(sized.json.page.returned).toBeGreaterThan(25);

    // Fewer elements asked for never means a larger answer.
    const few = answer(await changesetImpactHandler({ ...args, limit: 5 } as any));
    expect(few.bytes).toBeLessThanOrEqual(COMPACT_ANSWER_BYTES);
    expect(few.json.page.returned).toBe(5);

    const hubs: unknown[] = [...sized.json.hubs];
    let named = /The rest: changeset_impact (\{.*?\})\./.exec(sized.json.more);
    expect(JSON.parse(named![1])).toMatchObject({ list: "hubs", offset: hubs.length });
    while (named) {
      const read = answer(await changesetImpactHandler(JSON.parse(named[1])));
      expect(read.bytes).toBeLessThanOrEqual(COMPACT_ANSWER_BYTES);
      expect(read.json.page.total).toBe(sized.json.hubTotal);
      hubs.push(...read.json.items);
      named = /Next page: changeset_impact (\{.*?\})\./.exec(read.json.more ?? "");
    }
    // The same hubs, each once, as one call for them all lists them.
    const all = answer(await changesetImpactHandler({ ...args, list: "hubs", limit: 100_000 } as any));
    expect(all.json.page.nextOffset).toBeUndefined();
    expect(hubs).toEqual(all.json.items);
  }, 60_000);

  it("changeset_impact counts a long from instead of reading it back, and lists the unknown ids when asked", async () => {
    const from = [
      ...Array.from({ length: ADDED }, (_, i) => `application.applicationfunction.step-${i}`),
      ...Array.from({ length: 200 }, (_, i) => `application.applicationfunction.no-such-function-in-this-model-${i}`),
    ];
    const { json, bytes } = answer(await changesetImpactHandler({ changeset: changesetId, from, hubThreshold: 0, rootPath } as any));
    expect(bytes).toBeLessThanOrEqual(COMPACT_ANSWER_BYTES);
    expect(json.fromTotal).toBe(ADDED);
    expect(json.unknownFromTotal).toBe(200);
    expect(json.unknownFrom).toHaveLength(20);
    const call = /Every unknown id: changeset_impact (\{.*?\}) with the same from\./.exec(json.more);
    expect(call).not.toBeNull();
    const ids: string[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const read: Answer = answer(await changesetImpactHandler({ ...JSON.parse(call![1]), from, offset }));
      expect(read.bytes).toBeLessThanOrEqual(COMPACT_ANSWER_BYTES);
      ids.push(...read.json.items);
      offset = read.json.page.nextOffset;
    }
    expect(ids).toEqual(from.slice(ADDED));
  }, 60_000);
});

describe("the calls a cut changeset_brief names keep to what the caller asked (#2699)", () => {
  /** The added functions and 150 base ones: far more ids than an answer should repeat. */
  const manyIds = () => [
    ...Array.from({ length: ADDED }, (_, i) => `application.applicationfunction.step-${i}`),
    ...Array.from({ length: 150 }, (_, i) => `application.applicationfunction.writes-one-part-of-the-nightly-order-export-number-${i}`),
  ];

  it("repeats unwired, unwiredLayers, hubThreshold and maxHops in the calls they shape, and only there", async () => {
    const asked = { unwired: "full", unwiredLayers: ["testing"], hubThreshold: 3, maxHops: 1 };
    // A size small enough that the intent lists are cut too.
    const { json, bytes } = await brief({ changeset: changesetId, targetBytes: 8_000, ...asked });
    expect(bytes).toBeLessThanOrEqual(8_000);
    const calls = namedCalls(json.more);
    const unwired = calls.filter((call) => call.sections.includes("unwired"));
    const intent = calls.filter((call) => call.sections.includes("intent"));
    expect(unwired.length).toBeGreaterThan(0);
    expect(intent.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.unwiredLayers).toEqual(call.sections.includes("unwired") ? asked.unwiredLayers : undefined);
      expect(call.unwired).toBe(call.sections.includes("unwired") ? asked.unwired : undefined);
      expect(call.hubThreshold).toBe(call.sections.includes("intent") ? asked.hubThreshold : undefined);
      expect(call.maxHops).toBe(call.sections.includes("intent") ? asked.maxHops : undefined);
    }
    // What intent says of its lists is true of the lists the answer holds.
    expect(json.intent.more ?? "").not.toContain("first 30");
  }, 60_000);

  it("holds none of a list whose one entry would pass the budget, and names the call that reads it", async () => {
    const { json, bytes } = await brief({ changeset: changesetId, unwired: "full", targetBytes: 5_000 });
    expect(bytes).toBeLessThanOrEqual(5_000);
    expect(json.page.returned["unwired.elements"]).toBe(0);
    expect(json.page.totals["unwired.elements"]).toBe(ADDED + 1);
    expect(namedCalls(json.more).find((call) => call.sections.includes("unwired"))).toMatchObject({ unwired: "full" });
  }, 60_000);

  it("keeps a sections answer with since to its budget, the delta on the first page and named after it", async () => {
    const args = { changeset: changesetId, sections: ["changes"], since: -1 };
    const read = await pages(args, COMPACT_ANSWER_BYTES);
    // The delta leaves room: the pages after the one giant element hold many changes each.
    expect(read.length).toBeLessThan(10);
    expect(read.flatMap((json) => json.changes)).toHaveLength(ADDED + 1);
    const named = namedCalls(read[0].more).find((call) => call.sections.includes("delta"));
    expect(named).toMatchObject({ since: -1, sections: ["delta"] });
    for (const json of read.slice(1)) expect(json.delta.elements.added).toHaveLength(0);
  }, 60_000);

  it("pages the full delta's unwired lists with its other lists", async () => {
    const { json, bytes } = await brief({ changeset: changesetId, sections: ["delta"], since: -1, detail: "full", targetBytes: 8_000 });
    expect(bytes).toBeLessThanOrEqual(8_000);
    expect(json.page.totals).toHaveProperty(["delta.unwired.newElements"]);
    expect(json.page.totals).toHaveProperty(["delta.unwired.wired"]);
    expect(json.delta.unwired.newElements.length).toBe(json.page.returned["delta.unwired.newElements"]);
  }, 60_000);

  it("keeps a long ids filter to the budget: counted in filter, and not repeated in the next call", async () => {
    const ids = manyIds();
    const { json, bytes } = await brief({ changeset: changesetId, sections: ["changes"], ids });
    expect(bytes).toBeLessThanOrEqual(COMPACT_ANSWER_BYTES);
    expect(json.filter.idsTotal).toBe(ids.length);
    expect(json.filter.ids).toHaveLength(20);
    expect(json.more).toMatch(/Next page: changeset_brief \{[^}]*"offset":\d+\} with the same ids\./);
    // A layer would add to the ids rather than narrow them, so no one-layer call is named.
    expect(json.more).not.toContain("one layer at a time");
  }, 60_000);

  it("names the call for each element's unwired connections when byType leaves them out", async () => {
    // A function wired to nothing, where its peers realize a service: an expected connection to list.
    const orphans = answer(await changesetCreateHandler({ name: "orphans", description: "Unwired.", rootPath })).json.id;
    answer(await modelAddHandler({ layer: "application", type: "applicationfunction", name: "wired-to-nothing", rootPath } as any));
    const whole = await brief({ changeset: orphans, sections: ["unwired"] });
    expect(whole.json.unwired.byType.some((type: any) => type.byLayer.some((layer: any) => layer.entries))).toBe(true);

    const { json } = await brief({ changeset: orphans, sections: ["unwired"], targetBytes: 600 });
    expect(json.unwired.byType.some((type: any) => type.byLayer.some((layer: any) => layer.entries))).toBe(false);
    const named = JSON.parse(/changeset_brief (\{.*\})/.exec(json.unwired.rows)![1]);
    expect(named).toMatchObject({ changeset: orphans, sections: ["unwired"], detail: "full" });
  }, 60_000);

  it("gives the call that reads a cut delta the arguments its trace depends on", async () => {
    const { json } = await brief({ changeset: changesetId, since: 0, hubThreshold: 100_000, targetBytes: 8_000 });
    const delta = namedCalls(json.more).find((call) => call.sections.includes("delta"));
    expect(delta).toMatchObject({ since: 0, hubThreshold: 100_000 });
  }, 60_000);

  it("names a call on in one element's connections with that element's id, never as the same ids", async () => {
    const ids = [SERVICE, ...manyIds()];
    const { json } = await brief({ changeset: changesetId, sections: ["changes"], ids, targetBytes: 2_000 });
    const named = [...json.more.matchAll(/next: changeset_brief (\{.*?\})( with the same ids)?/g)];
    expect(named.length).toBeGreaterThan(0);
    for (const [, call, same] of named) {
      expect(same).toBeUndefined();
      expect(JSON.parse(call).ids).toHaveLength(1);
    }
  }, 60_000);

  it("counts the unknown ids of a long filter instead of naming them all", async () => {
    const ids = Array.from({ length: 300 }, (_, i) => `application.applicationfunction.no-such-function-in-this-model-${i}`);
    const { json, bytes } = await brief({ changeset: changesetId, sections: ["changes"], ids });
    expect(bytes).toBeLessThanOrEqual(COMPACT_ANSWER_BYTES);
    expect(json.more).toContain("and 280 more of the ids");
  }, 60_000);

  it("sizes the other lists again when one entry is too heavy to hold, and does not claim a size it passes", async () => {
    const roomy = await brief({ changeset: changesetId, unwired: "full", targetBytes: 9_000 });
    expect(roomy.bytes).toBeLessThanOrEqual(9_000);
    const tight = await brief({ changeset: changesetId, targetBytes: 2_000 });
    expect(tight.bytes).toBeGreaterThan(2_000);
    expect(tight.json.more).toStartWith("The counts and calls alone pass the size asked for");
  }, 60_000);

  it("drops the entries of as many lists as it takes to keep a small size, before saying it cannot", async () => {
    for (const targetBytes of [6_000, 7_000, 8_000]) {
      const { json, bytes } = await brief({ changeset: changesetId, since: 0, targetBytes });
      // It says it cannot keep the size only when it does not.
      expect(bytes > targetBytes).toBe(json.more.startsWith("The counts and calls alone"));
    }
  }, 60_000);

  it("repeats neither a from nor an ids list of a few dozen in the calls it names", async () => {
    const some = Array.from({ length: 30 }, (_, i) => `application.applicationfunction.step-${i}`);
    const listed = await brief({ changeset: changesetId, sections: ["changesByType", "unwired"], ids: some });
    expect(listed.bytes).toBeLessThanOrEqual(COMPACT_ANSWER_BYTES);
    expect(listed.json.more).not.toContain(some[29]);
    const from = [...some, ...some.map((id) => `${id}-that-no-model-has`)];
    const walked = answer(await changesetImpactHandler({ changeset: changesetId, from, hubThreshold: 0, rootPath } as any));
    expect(walked.bytes).toBeLessThanOrEqual(COMPACT_ANSWER_BYTES);
    expect(walked.json.more).toContain("with the same from");
    expect(walked.json.more).not.toContain('"from":');
  }, 60_000);
});
