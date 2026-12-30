/**
 * A model_show answer fits the client, and whatever it leaves out can be read with a call it names
 * (#2795): several ids are paged by size, long relationship lists are cut with their totals, and one
 * element at full detail stays whole whenever it fits.
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Model } from "../../../src/core/model.js";
import { DEFAULT_ANSWER_BYTES } from "../../../src/core/paging.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelShowHandler, modelShowTool } from "../../../src/mcp/tools/model-show.js";

const fn = (name: string) => `application.applicationfunction.${name}`;
/** An element with more relationships than one answer holds. */
const HUB = fn("hub");
const TESTS = 320;
/** Elements a full answer holds only a few of: a long description each. */
const WORDY = Array.from({ length: 6 }, (_, i) => fn(`wordy-${i}`));
const WORDS = "It does a thing, at length, and says so. ".repeat(300);
/** An element whose description alone nearly fills an answer. */
const HUGE = fn("huge");
const HUGE_DESCRIPTION = "Nearly a whole answer on its own. ".repeat(1150);
/** An element whose description alone is past the budget. */
const OVERSIZE = fn("oversize");
const OVERSIZE_DESCRIPTION = "More than a whole answer on its own. ".repeat(1300);
/** An element whose own text fits, with next to no room left for a relationship. */
const BRIM = fn("brim");
const BRIM_DESCRIPTION = "x".repeat(40_200);
/** Elements with many relationships each, for cards. */
const CARDED = Array.from({ length: 25 }, (_, i) => fn(`carded-${i}-with-a-long-name-that-says-what-it-does-in-detail`));

const testName = (i: number) => `hub-test-${i}-with-a-long-name-that-says-what-it-checks-in-some-detail`;
const testId = (i: number) => `testing.testcasesketch.${testName(i)}`;

let rootPath: string;

beforeAll(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-model-show-fits-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Show fits", version: "0.1.0" });
  const element = (id: string, description?: string) => ({
    layer: "application",
    type: "applicationfunction",
    name: id.split(".")[2],
    ...(description ? { description } : {}),
  });
  const result = await modelAddHandler({
    rootPath,
    elements: [
      element(HUB, "The hub."),
      element(HUGE, HUGE_DESCRIPTION),
      element(OVERSIZE, OVERSIZE_DESCRIPTION),
      element(BRIM, BRIM_DESCRIPTION),
      ...WORDY.map((id) => element(id, WORDS)),
      ...CARDED.map((id) => element(id, "Carded. ".repeat(40))),
      ...Array.from({ length: TESTS }, (_, i) => ({
        layer: "testing",
        type: "testcasesketch",
        name: testName(i),
        attributes: { status: "automated", implementationFormat: "automated" },
      })),
    ],
    relationships: [
      ...Array.from({ length: TESTS }, (_, i) => ({ source: testId(i), predicate: "tests", target: HUB })),
      ...Array.from({ length: 30 }, (_, i) => ({ source: testId(i), predicate: "tests", target: HUGE })),
      ...Array.from({ length: 30 }, (_, i) => ({ source: testId(i), predicate: "tests", target: OVERSIZE })),
      ...Array.from({ length: 30 }, (_, i) => ({ source: testId(i), predicate: "tests", target: BRIM })),
      ...CARDED.flatMap((target) => Array.from({ length: 5 }, (_, i) => ({ source: testId(i), predicate: "tests", target }))),
    ],
  });
  expect(result.isError).toBeFalsy();
  clearModelCache();
}, 60_000);

afterAll(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

const schema = z.object(modelShowTool.inputSchema);

/** The call as the MCP server would take it: the arguments parsed by the tool's own schema. */
async function show(args: Record<string, unknown>): Promise<{ bytes: number; answer: any }> {
  const result = await modelShowHandler(schema.parse({ rootPath, ...args }));
  expect(result.isError).toBeFalsy();
  const text = result.content[0].type === "text" ? result.content[0].text : "";
  return { bytes: Buffer.byteLength(text), answer: JSON.parse(text) };
}

/** The arguments of the `model_show {…}` call a sentence ends with. */
function namedCall(sentence: string): Record<string, unknown> {
  const from = sentence.indexOf("model_show {") + "model_show ".length;
  return JSON.parse(sentence.slice(from, sentence.lastIndexOf("}") + 1));
}

/** Follows relationships.more from `args` and returns every source listed, in order, with each answer's size. */
async function readPages(args: Record<string, unknown>, of: (answer: any) => any) {
  const sources: string[] = [];
  const sizes: number[] = [];
  let next: Record<string, unknown> | undefined = args;
  while (next) {
    const { bytes, answer } = await show(next);
    const relationships = of(answer);
    sizes.push(bytes);
    sources.push(...relationships.incoming.map((r: { source: string }) => r.source));
    next = relationships.more ? namedCall(relationships.more) : undefined;
  }
  return { sources, sizes };
}

const everyTest = Array.from({ length: TESTS }, (_, i) => testId(i)).sort();

describe("model_show with one id (#2795)", () => {
  it("cuts a hub's relationship lists at detail full, and the calls it names read every one once", async () => {
    const { bytes, answer } = await show({ id: HUB, detail: "full" });
    expect(bytes).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    // As many as fit, not a token page.
    expect(bytes).toBeGreaterThan(DEFAULT_ANSWER_BYTES * 0.9);
    expect(answer.relationships.page).toEqual({
      offset: 0,
      totals: { outgoing: 0, incoming: TESTS },
      nextOffset: answer.relationships.incoming.length,
    });
    expect(answer.element.description).toBe("The hub.");

    const { sources, sizes } = await readPages({ id: HUB, detail: "full" }, (a) => a.relationships);
    expect([...sources].sort()).toEqual(everyTest);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
  });

  it("keeps an element whole when it fits, with no page", async () => {
    const { answer } = await show({ id: CARDED[0], detail: "full" });
    expect(answer.relationships.incoming).toHaveLength(5);
    expect(answer.relationships.page).toBeUndefined();
    expect(answer.relationships.more).toBeUndefined();
  });

  it("lowers a default read's cap when the element is too long for it, and never cuts the description", async () => {
    const { bytes, answer } = await show({ id: HUGE });
    expect(bytes).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    expect(answer.element.description).toBe(HUGE_DESCRIPTION);
    const listed = answer.relationships.incoming.length;
    expect(listed).toBeLessThan(25);
    expect(answer.relationships.notListed["tests ← testing"]).toBe(30 - listed);
    expect(answer.relationships.message).toContain("lowered from 25");

    const { sources } = await readPages(namedCall(answer.relationships.message), (a) => a.relationships);
    expect(sources).toHaveLength(30);
  });

  it("pages an element's relationships with limit and offset", async () => {
    const { answer } = await show({ id: HUB, detail: "full", limit: 10, offset: 315 });
    expect(answer.relationships.incoming).toHaveLength(5);
    expect(answer.relationships.page).toEqual({ offset: 315, totals: { outgoing: 0, incoming: TESTS } });
    expect(answer.limitReduced).toBeUndefined();
  });

  it("names the call for what maxConnections leaves off every page", async () => {
    const { answer } = await show({ id: HUB, detail: "full", maxConnections: 300 });
    expect(answer.relationships.page.totals.incoming).toBe(300);
    expect(answer.relationships.message).toContain(`${TESTS - 300} relationships are past maxConnections 300`);
    const rest = namedCall(answer.relationships.message);
    expect(rest.maxConnections).toBeUndefined();
    const { sources } = await readPages(rest, (a) => a.relationships);
    expect([...sources].sort()).toEqual(everyTest);
  });

  it("keeps a default read's relationships when the element's own text is past the budget anyway", async () => {
    const { answer } = await show({ id: OVERSIZE });
    expect(answer.element.description).toBe(OVERSIZE_DESCRIPTION);
    expect(answer.relationships.incoming).toHaveLength(25);

    const paged = await show({ id: OVERSIZE, limit: 100 });
    expect(paged.answer.relationships.incoming).toHaveLength(25);
    expect(paged.answer.relationships.limitReduced).toBeUndefined();
    expect(paged.answer.limitReduced).toContain("own text is past");

    const capped = await show({ id: OVERSIZE, limit: 100, maxConnections: 5 });
    expect(capped.answer.relationships.incoming).toHaveLength(5);
    expect(capped.answer.relationships.more).toBeUndefined();
    expect(capped.answer.limitReduced).toBeUndefined();
  });

  it("lists no relationship next to text that fits with no room for one, and names the call", async () => {
    const { bytes, answer } = await show({ id: BRIM });
    expect(answer.relationships.incoming).toHaveLength(0);
    expect(bytes).toBeLessThan(DEFAULT_ANSWER_BYTES + 1500);
    expect(namedCall(answer.relationships.message).id).toBe(BRIM);
  });

  it("names the call for the connections a card read with id only counts", async () => {
    const { answer } = await show({ id: HUB, detail: "compact" });
    expect(answer.connectionCounts).toBeDefined();
    const { sources } = await readPages(namedCall(answer.message), (a) => a.relationships);
    expect([...sources].sort()).toEqual(everyTest);
  });

  it("says when a limit was lowered to fit", async () => {
    const { bytes, answer } = await show({ id: HUB, sections: ["relationships"], limit: TESTS });
    expect(bytes).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    expect(answer.limitAsked).toBe(TESTS);
    expect(answer.limitReduced).toContain(`not ${TESTS}`);
  });
});

describe("model_show with several ids (#2795)", () => {
  it("pages the ids by size, and the next page's call reads the rest", async () => {
    const seen: string[] = [];
    let args: Record<string, unknown> | undefined = { ids: WORDY, detail: "full" };
    let pages = 0;
    while (args) {
      const { bytes, answer } = await show(args);
      expect(bytes).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
      expect(answer.page).toMatchObject({ total: WORDY.length, returned: answer.elements.length });
      for (const shown of answer.elements) expect(shown.element.description).toBe(WORDS);
      seen.push(...answer.elements.map((shown: any) => shown.element.id ?? shown.element.name));
      args = answer.page.nextOffset === undefined ? undefined : namedCall(answer.more);
      pages++;
    }
    expect(seen).toHaveLength(WORDY.length);
    expect(pages).toBeGreaterThan(1);
  });

  it("honours a larger limit as far as the answer allows, and says so", async () => {
    const { answer } = await show({ ids: WORDY, detail: "full", limit: 6 });
    expect(answer.page.returned).toBeLessThan(6);
    expect(answer.limitAsked).toBe(6);
    expect(answer.limitReduced).toContain("not 6");
  });

  it("cuts an element too big for a page on its own, and gives it its own page", async () => {
    const { bytes, answer } = await show({ ids: [HUB, WORDY[0]], sections: ["description", "relationships"] });
    expect(bytes).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    expect(answer.elements).toHaveLength(1);
    expect(answer.page).toEqual({ total: 2, returned: 1, offset: 0, nextOffset: 1 });
    const { relationships } = answer.elements[0];
    expect(relationships.page.totals.incoming).toBe(TESTS);
    expect(namedCall(relationships.more)).toMatchObject({ id: HUB, sections: ["relationships"] });
    const rest = await show(namedCall(answer.more));
    expect(rest.answer.elements[0].description).toBe(WORDS);
  });

  it("keeps a page of 25 cards whole when it fits, and cuts a larger one by size", async () => {
    const byDefault = await show({ ids: CARDED });
    expect(byDefault.answer.page.returned).toBe(CARDED.length);
    expect(byDefault.answer.page.nextOffset).toBeUndefined();

    const asked = await show({ ids: everyTest, limit: everyTest.length });
    expect(asked.bytes).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    expect(asked.answer.page.returned).toBeLessThan(everyTest.length);
    expect(asked.answer.limitReduced).toContain(`not ${everyTest.length}`);
  });

  it("does not repeat a long list of ids in the next page's call", async () => {
    const { answer } = await show({ ids: CARDED, limit: 10 });
    expect(answer.more).toContain(`call model_show again with the same arguments and offset: ${answer.page.nextOffset}`);
  });

  it("pages unknown ids too, which the answer lists back", async () => {
    const unknown = Array.from({ length: 600 }, (_, i) => fn(`no-such-element-with-a-long-name-${i}`));
    const { bytes, answer } = await show({ ids: unknown, limit: unknown.length });
    expect(bytes).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    expect(answer.notFound).toHaveLength(answer.page.returned);
    expect(answer.page.nextOffset).toBe(answer.page.returned);
    expect(answer.limitAsked).toBe(unknown.length);
  });

  it("starts a new page for an element the unknown ids ahead of it leave no room for", async () => {
    const unknown = Array.from({ length: 120 }, (_, i) => fn(`no-such-element-with-a-long-name-${i}`));
    const args = { ids: [...unknown, HUGE], detail: "full", limit: 121 };
    const { bytes, answer } = await show(args);
    expect(bytes).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    expect(answer.elements).toEqual([]);
    const next = await show({ ...args, offset: answer.page.nextOffset });
    expect(next.bytes).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    expect(next.answer.elements[0].element.description).toBe(HUGE_DESCRIPTION);
  });

  it("counts ids that are not in the model in the page it took them from", async () => {
    const { answer } = await show({ ids: [fn("nope"), ...WORDY], detail: "full" });
    expect(answer.notFound).toEqual([fn("nope")]);
    expect(answer.page.returned).toBe(answer.elements.length + 1);
  });
});
