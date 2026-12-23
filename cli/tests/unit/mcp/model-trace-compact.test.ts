/**
 * model_trace answers compact by default (#2518): next to a hub the default answer listed up to 100
 * ids per list, tens of KB. A byte-size test holds the compact answer to a budget on a hub with
 * hundreds of dependents, and checks that its counts are the true ones and that the call it names
 * reads the rest.
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelTraceHandler, TRACE_COMPACT_LIST_LIMIT, TRACE_LIST_LIMIT } from "../../../src/mcp/tools/model-trace.js";

const HUB = "application.applicationfunction.hub";
const CALLERS = 250;
const SERVICES = 40;
const TESTS = 60;
/** What a hub's default answer has to fit in. The same hub read with detail: "full" is far larger. */
const COMPACT_BUDGET_BYTES = 8 * 1024;

const size = (result: { content: Array<{ text?: string }> }) => Buffer.byteLength(result.content[0].text!);
const parse = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0].text!);

let rootPath: string;

beforeAll(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-model-trace-compact-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Trace compact", version: "0.1.0" });
  const caller = (i: number) => `application.applicationfunction.caller-with-a-fairly-long-name-${i}`;
  const added = await modelAddHandler({
    rootPath,
    elements: [
      { layer: "application", type: "applicationfunction", name: "hub" },
      ...Array.from({ length: CALLERS }, (_, i) => ({ layer: "application", type: "applicationfunction", name: `caller with a fairly long name ${i}` })),
      ...Array.from({ length: SERVICES }, (_, i) => ({
        layer: "application",
        type: "applicationservice",
        name: `service ${i}`,
        attributes: { serviceType: "synchronous" },
      })),
      ...Array.from({ length: TESTS }, (_, i) => ({
        layer: "testing",
        type: "testcasesketch",
        name: `hub test case ${i} with a long name that says what it checks in some detail`,
        attributes: { status: "automated", implementationFormat: "automated" },
      })),
    ],
    relationships: [
      ...Array.from({ length: CALLERS }, (_, i) => ({ source: caller(i), predicate: "depends-on", target: HUB })),
      ...Array.from({ length: SERVICES }, (_, i) => ({ source: HUB, predicate: "realizes", target: `application.applicationservice.service-${i}` })),
      ...Array.from({ length: TESTS }, (_, i) => ({
        source: `testing.testcasesketch.hub-test-case-${i}-with-a-long-name-that-says-what-it-checks-in-some-detail`,
        predicate: "tests",
        target: HUB,
      })),
    ],
  });
  expect(added.isError).toBeFalsy();
  const counts = parse(added);
  expect(counts.elements.counts.invalid ?? 0).toBe(0);
  expect(counts.relationships.counts.invalid ?? 0).toBe(0);
  clearModelCache();
}, 60_000);

afterAll(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("model_trace: compact by default (#2518)", () => {
  it("answers a hub's trace inside the budget, where detail: full is several times larger", async () => {
    const compact = await modelTraceHandler({ id: HUB, rootPath });
    const full = await modelTraceHandler({ id: HUB, detail: "full", rootPath });
    expect(size(compact)).toBeLessThan(COMPACT_BUDGET_BYTES);
    expect(size(full)).toBeGreaterThan(3 * size(compact));
  }, 30_000);

  it("lists a few ids per list and counts the rest, per predicate and per layer and type", async () => {
    const trace = parse(await modelTraceHandler({ id: HUB, rootPath }));
    expect(trace.dependents.direct).toHaveLength(TRACE_COMPACT_LIST_LIMIT);
    const full = parse(await modelTraceHandler({ id: HUB, detail: "full", limit: 1000, rootPath }));
    // The true totals, whatever was listed.
    expect(trace.page.totals).toEqual(full.page.totals);
    expect(trace.page.totals["dependents.direct"]).toBe(full.dependents.direct.length);
    expect(trace.predicates.dependents).toEqual({ "depends-on": CALLERS, tests: TESTS, realizes: SERVICES });
    expect(Object.values(trace.predicates.dependents).reduce((a: number, b) => a + (b as number), 0)).toBe(full.dependents.direct.length);
    expect(trace.predicates.dependencies).toEqual({});
    const layers = trace.summary.dependents.map((l: { layer: string }) => l.layer).sort();
    expect(layers).toContain("application");
    expect(layers).toContain("testing");
  });

  it("names the call that reads the rest, and that call works", async () => {
    const trace = parse(await modelTraceHandler({ id: HUB, rootPath }));
    const calls = [...trace.more.matchAll(/model_trace (\{.*?\})(?=[.;]| \d)/g)].map((m) => JSON.parse(m[1]));
    const next = calls.find((c) => c.offset !== undefined);
    const fullCall = calls.find((c) => c.detail === "full");
    expect(next).toMatchObject({ id: HUB, offset: TRACE_COMPACT_LIST_LIMIT });
    expect(fullCall).toMatchObject({ id: HUB, detail: "full" });
    expect(fullCall.offset).toBeUndefined();

    const second = parse(await modelTraceHandler({ ...next, rootPath }));
    expect(second.page.offset).toBe(TRACE_COMPACT_LIST_LIMIT);
    expect(second.dependents.direct).toHaveLength(TRACE_COMPACT_LIST_LIMIT);
    expect(second.dependents.direct.filter((id: string) => trace.dependents.direct.includes(id))).toEqual([]);

    const whole = parse(await modelTraceHandler({ ...fullCall, rootPath }));
    expect(whole.dependents.direct).toHaveLength(TRACE_LIST_LIMIT);
  });

  it("leaves a small trace as it was: whole, with no summary", async () => {
    const trace = parse(await modelTraceHandler({ id: "application.applicationservice.service-0", rootPath }));
    expect(trace.dependencies.direct).toEqual([HUB]);
    expect(trace.summary).toBeUndefined();
    expect(trace.predicates).toBeUndefined();
    expect(trace.more).toBeUndefined();
  });

  it("keeps an explicit limit as the page size, and narrows predicates with the layer filter", async () => {
    const limited = parse(await modelTraceHandler({ id: HUB, limit: 25, rootPath }));
    expect(limited.dependents.direct).toHaveLength(25);
    expect(limited.more).not.toContain('"detail":"full"');

    const noTests = parse(await modelTraceHandler({ id: HUB, excludeLayers: ["testing"], rootPath }));
    expect(noTests.predicates.dependents.tests).toBeUndefined();
    expect(noTests.predicates.dependents["depends-on"]).toBe(CALLERS);
    expect(noTests.filter.leftOut.dependents).toBe(TESTS);
  });
});
