/**
 * The compact changeset_brief and changeset_impact answers count test sketches instead of listing
 * them (#2494): an updated element tested by many sketches grew the answer with the model, not with
 * the plan. The count says the tests exist; the call that lists the rest is in the answer.
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import {
  changesetBriefHandler,
  changesetImpactHandler,
  IMPACT_TEST_SKETCHES
} from "../../../src/mcp/tools/changeset-analysis-tools.js";
import {
  TEST_SKETCH_EXAMPLES,
  countTestSketchConnections
} from "../../../src/core/changeset-brief-compact.js";

const TARGET = "application.applicationfunction.hub";
const TESTS = 80;
const testName = (i: number) =>
  `hub-test-case-${i}-checks-what-the-hub-does-in-some-detail-for-the-reader`;
const testId = (i: number) => `testing.testcasesketch.${testName(i)}`;

const parse = (result: { content: Array<{ text?: string }> }) =>
  JSON.parse(result.content[0].text!);
const size = (result: { content: Array<{ text?: string }> }) =>
  Buffer.byteLength(result.content[0].text!);

let rootPath: string;

beforeAll(async () => {
  clearModelCache();
  rootPath = join(
    tmpdir(),
    `dr-test-sketch-counts-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Test sketch counts", version: "0.1.0" });
  // The base model: one function with 80 test sketches.
  const base = await modelAddHandler({
    rootPath,
    elements: [
      {
        layer: "application",
        type: "applicationfunction",
        name: "hub",
        sourceFile: "src/hub.ts",
        sourceProvenance: "manual"
      },
      ...Array.from({ length: TESTS }, (_, i) => ({
        layer: "testing",
        type: "testcasesketch",
        name: testName(i),
        attributes: { status: "automated", implementationFormat: "automated" }
      }))
    ],
    relationships: Array.from({ length: TESTS }, (_, i) => ({
      source: testId(i),
      predicate: "tests",
      target: TARGET
    }))
  });
  expect(base.isError).toBeFalsy();
  // The plan updates the function.
  await changesetCreateHandler({
    name: "update-hub",
    description: "Change what the hub does.",
    rootPath
  });
  const update = await modelUpdateHandler({
    id: TARGET,
    description: "The hub, changed.",
    rootPath
  });
  expect(update.isError).toBeFalsy();
});

afterAll(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("changeset_brief compact counts test sketches (#2494)", () => {
  it("lists a few of an updated element's test sketches and counts them all, in a small answer", async () => {
    const result = await changesetBriefHandler({ rootPath });
    const brief = parse(result);
    const hub = brief.changes.find((c: any) => c.id === TARGET);
    expect(hub.op).toBe("updated");
    expect(hub.testSketches).toEqual({
      total: TESTS,
      listed: TEST_SKETCH_EXAMPLES
    });
    expect(
      hub.connections.filter((line: string) =>
        line.startsWith("tests ← testing.")
      )
    ).toHaveLength(TEST_SKETCH_EXAMPLES);
    expect(brief.more).toContain("testSketches counts them");
    // 80 lines of about 130 bytes were over 10 KB of this answer.
    expect(size(result)).toBeLessThan(6_000);
  });

  it("sections: changes lists every connection of the element, for the call that lists the rest", async () => {
    const build = parse(
      await changesetBriefHandler({
        sections: ["changes"],
        ids: [TARGET],
        rootPath
      })
    );
    const hub = build.changes.find((c: any) => c.id === TARGET);
    expect(
      hub.connections.filter((line: string) =>
        line.startsWith("tests ← testing.")
      )
    ).toHaveLength(TESTS);
    expect(hub.testSketches).toBeUndefined();
  });

  it("detail: full still lists them all", async () => {
    const full = parse(
      await changesetBriefHandler({ detail: "full", rootPath })
    );
    const hub = full.layers
      .flatMap((l: any) => l.changes)
      .find((c: any) => c.id === TARGET);
    expect(
      hub.connections.filter((c: any) => c.predicate === "tests")
    ).toHaveLength(TESTS);
  });

  it("countTestSketchConnections leaves the lines alone up to the examples, and never counts a staged one", () => {
    const lines = Array.from(
      { length: TEST_SKETCH_EXAMPLES },
      (_, i) => `tests ← testing.testcasesketch.t${i} (base)`
    );
    expect(countTestSketchConnections(lines, lines)).toBeUndefined();
    const staged = "tests ← testing.testcasesketch.new (added)";
    const many = [...lines, `tests ← testing.testcasesketch.extra (base)`];
    const counted = countTestSketchConnections([staged, ...many], many);
    expect(counted?.count).toEqual({
      total: TEST_SKETCH_EXAMPLES + 1,
      listed: TEST_SKETCH_EXAMPLES
    });
    expect(counted?.connections).toContain(staged);
    expect(counted?.connections).not.toContain(
      "tests ← testing.testcasesketch.extra (base)"
    );
  });
});

describe("changeset_impact compact counts test sketches (#2494)", () => {
  it("lists a few reached test sketches and counts them all, in a small answer", async () => {
    const result = await changesetImpactHandler({ rootPath });
    const impact = parse(result);
    expect(impact.reached).toBeGreaterThanOrEqual(TESTS);
    expect(impact.reachedByLayer.testing.count).toBe(TESTS);
    expect(impact.testSketches).toEqual({
      total: TESTS,
      listed: IMPACT_TEST_SKETCHES
    });
    expect(impact.byLayer.testing).toHaveLength(IMPACT_TEST_SKETCHES);
    expect(impact.more).toContain(`${TESTS} test sketches are reached`);
    expect(impact.more).toContain('layers: ["testing"]');
    // Listing every one was about 74 ids of 100+ bytes.
    expect(size(result)).toBeLessThan(4_000);
  });

  it("layers: [testing] lists every reached test sketch, and the counts stay whole", async () => {
    const impact = parse(
      await changesetImpactHandler({ layers: ["testing"], rootPath })
    );
    expect(Object.keys(impact.byLayer)).toEqual(["testing"]);
    expect(impact.byLayer.testing).toHaveLength(TESTS);
    expect(impact.testSketches).toBeUndefined();
    expect(impact.reachedByLayer.testing.count).toBe(TESTS);
    expect(impact.page.total).toBe(TESTS);
  });

  it("refuses a layer name that is not one, rather than listing nothing", async () => {
    const result = await changesetImpactHandler({
      layers: ["Testing"],
      rootPath
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("Unknown layer");
  });

  it("pages the listed elements, so no test sketch counted is also skipped", async () => {
    const first = parse(
      await changesetImpactHandler({ layers: ["testing"], limit: 50, rootPath })
    );
    expect(first.byLayer.testing).toHaveLength(50);
    const next = parse(
      await changesetImpactHandler({
        layers: ["testing"],
        limit: 50,
        offset: first.page.nextOffset,
        rootPath
      })
    );
    expect(next.byLayer.testing).toHaveLength(TESTS - 50);
    expect(next.page.nextOffset).toBeUndefined();
  });

  it("detail: full lists them all, a page at a time, as before", async () => {
    const impact = parse(
      await changesetImpactHandler({ detail: "full", rootPath })
    );
    expect(impact.testSketches).toBeUndefined();
    expect(impact.page.total).toBe(impact.reached);
  });
});
