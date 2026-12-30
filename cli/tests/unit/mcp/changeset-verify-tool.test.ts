/**
 * Unit tests for the changeset_verify MCP tool and `dr changeset verify`, over a real model on disk.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache, loadModel } from "../../../src/mcp/tools/shared.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { changesetVerifyHandler, fitVerifyReport, runVerify, VERIFY_RESULT_TARGET } from "../../../src/mcp/tools/changeset-verify.js";
import { VERIFY_LIST_LIMIT } from "../../../src/core/changeset-verify.js";
import { compactJson } from "../../../src/mcp/tools/shared.js";
import { DEFAULT_ANSWER_BYTES, USEFUL_PAGE } from "../../../src/core/paging.js";
import { changesetAdoptSourceReferencesHandler } from "../../../src/mcp/tools/changeset-adopt-source-references.js";
import { changesetVerifyCommand, formatVerifyReport } from "../../../src/commands/changeset-verify.js";

function parse(result: any): any {
  return JSON.parse(result.content[0].text);
}

async function ok(result: any): Promise<any> {
  if (result.isError) throw new Error(result.content[0].text);
  return parse(result);
}

const GOAL = "motivation.goal.faster-checkout";
const SERVICE = "application.applicationservice.checkout";
const FUNCTION = "application.applicationfunction.export-orders";
const OPERATION = "api.operation.export-orders";
const OP_ATTRS = { operationId: "exportOrders", summary: "Export orders as CSV", tags: "orders" };

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-mcp-verify-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Verify Test Model", version: "0.1.0" });
  await ok(await modelAddHandler({ layer: "motivation", type: "goal", name: "faster-checkout", attributes: { priority: "high" }, rootPath }));
  await ok(
    await modelAddHandler({
      layer: "application",
      type: "applicationservice",
      name: "checkout",
      attributes: { serviceType: "synchronous" },
      rootPath,
    })
  );
  await ok(await relationshipAddHandler({ source: SERVICE, predicate: "realizes", target: GOAL, rootPath }));
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

/** Stages `name`: a function realizing the checkout service and an operation realizing the function. */
async function stagePlan(name: string, functionName = "export-orders"): Promise<void> {
  await ok(await changesetCreateHandler({ name, rootPath }));
  await ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name: functionName, rootPath }));
  await ok(await modelAddHandler({ layer: "api", type: "operation", name: "export-orders", attributes: OP_ATTRS, rootPath }));
  const fn = `application.applicationfunction.${functionName}`;
  await ok(await relationshipAddHandler({ source: fn, predicate: "realizes", target: SERVICE, rootPath }));
  await ok(await relationshipAddHandler({ source: OPERATION, predicate: "realizes", target: fn, rootPath }));
  await ok(await changesetDeactivateHandler({ rootPath }));
}

describe("changeset_verify", () => {
  it("compares a plan with an as-built changeset, matching a renamed function as probable", async () => {
    await stagePlan("plan");
    await stagePlan("as-built", "export-order-csv");

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "plan", against: { changeset: "as-built" }, rootPath }));
    expect(report.plannedChangeset.name).toBe("plan");
    expect(report.against.kind).toBe("changeset");
    // "export-orders" vs "export-order-csv" do not normalize to the same name: no fuzzy match by name.
    expect(report.elements.missing.map((m: any) => m.planned)).toEqual([FUNCTION]);
    expect(report.elements.unplanned.map((u: any) => u.id)).toEqual(["application.applicationfunction.export-order-csv"]);
    expect(report.elements.matched.map((m: any) => m.planned)).toEqual([OPERATION]);
    expect(report).not.toHaveProperty("verdict");
  });

  it("matches through a rename that only changes case and separators", async () => {
    await stagePlan("plan");
    await stagePlan("as-built", "exportorders");

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "plan", against: { changeset: "as-built" }, rootPath }));
    expect(report).not.toHaveProperty("verdict");
    expect(report.relationships.matched).toHaveLength(2);
    expect(report.relationships.matched.every((m: any) => m.match === "probable")).toBe(true);
  });

  it("compares a plan with the base model after the build landed there", async () => {
    await stagePlan("plan");
    // The build lands directly in the base model, with a different summary and an extra dependency.
    await ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name: "export-orders", rootPath }));
    await ok(
      await modelAddHandler({
        layer: "api",
        type: "operation",
        name: "export-orders",
        attributes: { ...OP_ATTRS, summary: "Export orders" },
        rootPath,
      })
    );
    await ok(await relationshipAddHandler({ source: FUNCTION, predicate: "realizes", target: SERVICE, rootPath }));
    await ok(await relationshipAddHandler({ source: OPERATION, predicate: "realizes", target: FUNCTION, rootPath }));
    const VALIDATE = "application.applicationfunction.validate-orders";
    await ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name: "validate-orders", rootPath }));
    await ok(await relationshipAddHandler({ source: FUNCTION, predicate: "depends-on", target: VALIDATE, rootPath }));

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "plan", against: { base: true }, rootPath }));
    expect(report.against.kind).toBe("base");
    expect(report.elements.divergent).toHaveLength(1);
    expect(report.elements.divergent[0].fields).toEqual([
      { field: "attributes.summary", planned: "Export orders as CSV", built: "Export orders" },
    ]);
    expect(report.relationships.matched).toHaveLength(2);
    expect(report.relationships.unplanned).toEqual([
      {
        source: FUNCTION,
        predicate: "depends-on",
        target: VALIDATE,
        change: "present",
        takeBuilt: [{ field: "relationship", tool: "relationship_add", arguments: { source: FUNCTION, target: VALIDATE, predicate: "depends-on", changeset: expect.stringMatching(/^changeset-/) } }],
      },
    ]);
    expect(report).not.toHaveProperty("verdict");
    expect(report.notes.join(" ")).toContain("base model");
  });

  it("sees a build committed outside MCP after the server cached the model", async () => {
    await stagePlan("plan");
    await stagePlan("as-built");
    const before = await ok(await changesetVerifyHandler({ detail: "full", changeset: "plan", against: { base: true }, rootPath }));
    expect(before).not.toHaveProperty("verdict");
    await loadModel(rootPath); // the server holds a cached model from here on

    // The human commits the as-built changeset with the CLI, in another process.
    const external = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(rootPath, external);
    const asBuiltId = (await manager.list()).find((c) => c.name === "as-built")!.id;
    await manager.commit(external, asBuiltId);

    const after = await ok(await changesetVerifyHandler({ detail: "full", changeset: "plan", against: { base: true }, rootPath }));
    expect(after.elements.missing).toHaveLength(0);
    expect(after.relationships.missing).toHaveLength(0);
    expect(after).not.toHaveProperty("verdict");
  });

  it("defaults the plan to the active changeset", async () => {
    await stagePlan("plan");
    await ok(await changesetCreateHandler({ name: "other", activate: false, rootPath }));
    const { changesetActivateHandler } = await import("../../../src/mcp/tools/changeset-lifecycle.js");
    await ok(await changesetActivateHandler({ changesetId: "plan", rootPath }));
    const report = await ok(await changesetVerifyHandler({ detail: "full", against: { changeset: "other" }, rootPath }));
    expect(report.plannedChangeset.name).toBe("plan");
    expect(report.elements.missing).toHaveLength(2);
  });

  it("errors with suggestions when there is nothing to compare with, or both are given", async () => {
    await stagePlan("plan");
    const none = await changesetVerifyHandler({ detail: "full", changeset: "plan", against: {}, rootPath });
    expect(none.isError).toBe(true);
    expect(parse(none).suggestions.length).toBeGreaterThan(0);
    // The refusal offers the path for a change the extractor can't read, by name (#1965).
    expect(parse(none).suggestions.join(" ")).toContain('"against": {"code": true}');
    expect(parse(none).suggestions.join(" ")).toContain("Ansible, workflow or other configuration files");

    const both = await changesetVerifyHandler({ detail: "full", changeset: "plan", against: { changeset: "plan", base: true }, rootPath });
    expect(both.isError).toBe(true);

    const unknown = await changesetVerifyHandler({ detail: "full", changeset: "plan", against: { changeset: "nope" }, rootPath });
    expect(unknown.isError).toBe(true);
    expect(parse(unknown).error).toContain("nope");
  });

  it("against the code stands alone, and the code is not indexed here (#1465)", async () => {
    await stagePlan("plan");
    const both = await changesetVerifyHandler({ detail: "full", changeset: "plan", against: { code: true, base: true }, rootPath });
    expect(both.isError).toBe(true);
    expect(parse(both).error).toContain('"code": true');

    // Nothing indexed in the test project: said, with the call that indexes it, never a guess.
    const alone = await changesetVerifyHandler({ detail: "full", changeset: "plan", against: { code: true }, rootPath });
    expect(alone.isError).toBe(true);
    expect(JSON.stringify(parse(alone))).toMatch(/not indexed|codebase_index/);
  });
});

describe("changeset_verify dogfood regressions", () => {
  it("bug 7: with nothing active, the hint names the 'changeset' parameter", async () => {
    const result = await changesetVerifyHandler({ detail: "full", against: { base: true }, rootPath });
    expect(result.isError).toBe(true);
    const suggestions: string[] = parse(result).suggestions;
    expect(suggestions.join(" ")).toContain('"changeset"');
    expect(suggestions.join(" ")).not.toContain('"changesetId"');
  });

  it("bug 5: against the base, elements that predate the plan are not candidates for its add", async () => {
    // Three operations already in a barrel file before the plan.
    for (const name of ["radial-tree-layout", "force-layout", "grid-layout"]) {
      await ok(
        await modelAddHandler({
          layer: "api",
          type: "operation",
          name,
          attributes: { ...OP_ATTRS, operationId: name },
          sourceFile: "src/index.ts",
          sourceProvenance: "manual",
          rootPath,
        })
      );
    }
    await ok(await changesetCreateHandler({ name: "plan", rootPath }));
    await ok(
      await modelAddHandler({
        layer: "api",
        type: "operation",
        name: "layered-dag-layout",
        attributes: { ...OP_ATTRS, operationId: "layeredDagLayout" },
        sourceFile: "src/index.ts",
        sourceProvenance: "manual",
        rootPath,
      })
    );
    await ok(await changesetDeactivateHandler({ rootPath }));

    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath, { lazyLoad: false }));
    const plan = (await manager.list()).find((c) => c.name === "plan")!;
    expect(await Bun.file(join(rootPath, "documentation-robotics", "changesets", plan.id, "base-index.json")).exists()).toBe(true);

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "plan", against: { base: true }, rootPath }));
    const missing = report.elements.missing.find((m: any) => m.planned === "api.operation.layered-dag-layout");
    expect(missing.candidates).toBeUndefined();
    expect(missing.reason).toBe("not found in the build by id, name or source file");
  });

  it("a planned description update the as-built worded differently is a note with both values, not divergence (#1643)", async () => {
    await ok(await changesetCreateHandler({ name: "plan", rootPath }));
    await ok(
      await modelUpdateHandler({ id: SERVICE, description: "Checkout, with CSV export", rootPath } as any)
    );
    await ok(await changesetDeactivateHandler({ rootPath }));
    await ok(await changesetCreateHandler({ name: "as-built", rootPath }));
    await ok(await modelUpdateHandler({ id: SERVICE, description: "Checkout and order export", rootPath } as any));
    await ok(await changesetDeactivateHandler({ rootPath }));

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "plan", against: { changeset: "as-built" }, rootPath }));
    expect(report.elements.missing).toEqual([]);
    expect(report.elements.divergent).toEqual([]);
    expect(report.elements.matched[0].notes).toEqual([
      { field: "description", planned: "Checkout, with CSV export", built: "Checkout and order export" },
    ]);
    expect(report.summary.elements.matched).toBe(1);
  });
});

describe("changeset_verify compact result (#1152)", () => {
  it("returns the compact report by default: verdict, counts, one line per item, unplanned counted", async () => {
    await stagePlan("plan");
    await stagePlan("as-built", "export-order-csv");

    const compact = await ok(await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, rootPath }));
    expect(compact.detail).toBe("compact");
    expect(compact.plannedChangeset.name).toBe("plan");
    expect(compact).not.toHaveProperty("verdict");
    expect(compact.summary.elements).toMatchObject({ planned: 2, matched: 1, missing: 1, unplanned: 1 });
    expect(compact.elements).toBeUndefined();
    expect(compact.missing[0]).toContain(`${FUNCTION} (add): not found in the build by id, name or source file`);
    expect(compact.unplanned.elements).toEqual({
      total: 1,
      byChange: { added: 1 },
      byType: { "application.applicationfunction": 1 },
    });
    expect(compact.more).toContain('detail: "full"');
    expect(compact.more).toContain("sections");
    expect(compact.more).not.toMatch(/\bdr changeset\b/);
  });

  it("lists a probable match to confirm", async () => {
    await stagePlan("plan");
    await stagePlan("as-built", "exportorders");
    const compact = await ok(await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, rootPath }));
    expect(compact).not.toHaveProperty("verdict");
    expect(compact.probable).toEqual([
      `${FUNCTION} → application.applicationfunction.exportorders: same layer and type, name matches ignoring case and separators ("export-orders" ~ "exportorders")`,
    ]);
  });

  it("returns named sections in full, narrowed by layers, and the whole report with detail: full", async () => {
    await stagePlan("plan");
    await stagePlan("as-built", "export-order-csv");

    const sections = await ok(
      await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, sections: ["unplanned"], rootPath })
    );
    expect(sections.sections).toEqual(["unplanned"]);
    expect(sections.unplanned.elements.map((u: any) => u.id)).toEqual(["application.applicationfunction.export-order-csv"]);
    expect(sections.missing).toBeUndefined();

    const apiOnly = await ok(
      await changesetVerifyHandler({
        changeset: "plan",
        against: { changeset: "as-built" },
        sections: ["unplanned"],
        layers: ["api"],
        rootPath,
      })
    );
    expect(apiOnly.unplanned.elements).toEqual([]);

    const full = await ok(
      await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, detail: "full", rootPath })
    );
    expect(full.detail).toBeUndefined();
    expect(full.elements.matched.map((m: any) => m.planned)).toEqual([OPERATION]);
  });
});

describe("changeset_verify sections and limit with detail: full (#2163)", () => {
  it("returns only the sections named, whole, when detail: full comes with them: limit and offset are not applied", async () => {
    await stagePlan("plan");
    await stagePlan("as-built", "export-order-csv");
    const args = { changeset: "plan", against: { changeset: "as-built" }, sections: ["notes"], limit: 1, rootPath } as const;

    const paged = await ok(await changesetVerifyHandler(args));
    expect(paged.sections).toEqual(["notes"]);
    expect(paged.page.limit).toBe(1);

    // The reported call: the whole report came back, ignoring both arguments.
    const full = await ok(await changesetVerifyHandler({ ...args, detail: "full" }));
    expect(full.sections).toEqual(["notes"]);
    expect(full.notes).toBeDefined();
    expect(full).not.toHaveProperty("elements");
    expect(full.page.nextOffset).toBeUndefined();
    expect(JSON.stringify(full).length).toBeLessThan(JSON.stringify(await ok(await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, detail: "full", rootPath }))).length);
  });

  it("refuses a section of the other form, naming the sections this form takes", async () => {
    await stagePlan("plan");
    await stagePlan("as-built", "export-order-csv");
    const asBuilt = await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, sections: ["elementsNotChecked"] as never, rootPath });
    expect(asBuilt.isError).toBe(true);
    const refusal = parse(asBuilt);
    expect(refusal.error).toContain("'elementsNotChecked' is not a section of changeset_verify against an as-built");
    expect(refusal.suggestions.join(" ")).toContain("missing, divergent, probable");
    expect(refusal.suggestions.join(" ")).toContain("Against the code");

    // The code form refuses an as-built section before it asks for the index.
    const code = await changesetVerifyHandler({ changeset: "plan", against: { code: true }, sections: ["unplanned"] as never, rootPath });
    expect(code.isError).toBe(true);
    expect(parse(code).suggestions.join(" ")).toContain("elements, elementsNotChecked, relationships, relationshipsNotChecked, toRead");
  });
});

describe("changeset_verify sized pages (#1350)", () => {
  it("holds fewer entries per list than the default when the default would pass about 15 KB, and pages on contiguously", async () => {
    await stagePlan("plan");
    await stagePlan("as-built", "export-order-csv");
    const { report } = await runVerify({ changeset: "plan", against: { changeset: "as-built" }, rootPath });
    const big = structuredClone(report);
    big.elements.missing = Array.from({ length: 200 }, (_, i) => ({ planned: `application.applicationfunction.f-${i}`, op: "add", reason: `r${i} ${"x".repeat(2000)}` })) as any;
    const size = (r: unknown) => Buffer.byteLength(compactJson(r), "utf-8");

    const first = fitVerifyReport(big, {}) as any;
    expect(size(first)).toBeLessThanOrEqual(VERIFY_RESULT_TARGET);
    expect(first.page.limit).toBeLessThan(VERIFY_LIST_LIMIT);
    expect(first.sized).toContain(`not the default ${VERIFY_LIST_LIMIT}`);
    // The true total is given, and the next page starts where this one ended.
    expect(first.page.totals.missing).toBe(200 + big.relationships.missing.length);
    expect(first.page.nextOffset).toBe(first.page.limit);
    const second = fitVerifyReport(big, { offset: first.page.nextOffset }) as any;
    expect(second.missing[0]).toStartWith(`application.applicationfunction.f-${first.page.limit} (add)`);

    // An explicit limit is taken as given; a small answer keeps the default.
    expect((fitVerifyReport(big, { limit: VERIFY_LIST_LIMIT }) as any).sized).toBeUndefined();
    expect((fitVerifyReport(report, {}) as any).sized).toBeUndefined();
    // Sections are sized the same way.
    const sections = fitVerifyReport(big, { sections: ["missing"] }) as any;
    expect(size(sections)).toBeLessThanOrEqual(VERIFY_RESULT_TARGET);
    expect(sections.sized).toBeDefined();
  });

  // The first answer carries the explanation and the leads; a call for some sections follows it (#2739).
  it("a changeset_verify default answer on a big record counts the leads to keep a useful page", async () => {
    await stagePlan("plan");
    await stagePlan("as-built", "export-order-csv");
    const { report } = await runVerify({ changeset: "plan", against: { changeset: "as-built" }, rootPath });
    const big = structuredClone(report);
    // Leads this long leave no room for a page: they are what a first answer gives up.
    big.onChangedFiles = Array.from({ length: 10 }, (_, i) => ({ id: `${FUNCTION}-${i}`, files: ["src/a.ts"], reading: "changed", symbols: ["x".repeat(1_300)] })) as any;
    big.elements.missing = Array.from({ length: 40 }, (_, i) => ({ planned: `${FUNCTION}-${i}`, op: "add", reason: "no element like it was built" })) as any;

    const answer = fitVerifyReport(big, {}) as any;
    expect(answer.page.limit).toBeGreaterThanOrEqual(USEFUL_PAGE);
    expect(Buffer.byteLength(compactJson(answer))).toBeLessThanOrEqual(VERIFY_RESULT_TARGET);
    expect(answer.onChangedFiles.first).toBeUndefined();
    expect(answer.onChangedFiles.total).toBe(10);
    expect(answer.onChangedFiles.next).toContain('"sections":["onChangedFiles"]');
    expect(answer.more).toContain("Counted here, not listed: the leads of onChangedFiles");

    // The note that grows with the plan names a few moves; the report's own note keeps them all.
    const moves = Array.from({ length: 7 }, (_, i) => `element-${i} attributes.status draft → automated`);
    const note = `Lifecycle progress, not counted as divergence (stages): ${moves.join("; ")}. The plan would land with its own value: read it.`;
    const moved = fitVerifyReport({ ...big, notes: [note] }, {}) as any;
    expect(moved.notes[0]).toContain('element-4 attributes.status draft → automated; +2 more (sections: ["notes"] has them all). The plan would land');
    expect(moved.notes[0]).not.toContain("element-5");
    expect((fitVerifyReport({ ...big, notes: [note] }, { limit: 2 }) as any).notes[0]).toBe(note);

    // A later page follows the first answer: the leads are not said again.
    const next = fitVerifyReport(big, { limit: 2, offset: 2 }) as any;
    expect(next.onChangedFiles.first).toBeUndefined();
    expect(next.interpret.start.at(-1)).toContain("without sections or offset");

    // With a page size of the caller's own, or few leads, they stay listed.
    expect((fitVerifyReport(big, { limit: 2 }) as any).onChangedFiles.first).toHaveLength(10);
    const small = structuredClone(big);
    small.elements.missing = [];
    small.onChangedFiles = big.onChangedFiles!.slice(0, 1);
    expect((fitVerifyReport(small, {}) as any).onChangedFiles.first).toHaveLength(1);
  });

  it("a changeset_verify sections answer leaves out the explanation and the leads", async () => {
    await stagePlan("plan");
    await stagePlan("as-built", "export-order-csv");
    const { report } = await runVerify({ changeset: "plan", against: { changeset: "as-built" }, rootPath });
    const led = structuredClone(report);
    led.onChangedFiles = [{ id: FUNCTION, file: "src/a.ts", changed: "yes" }] as any;
    led.unreferencedChangedFiles = [{ file: "src/b.ts", reading: "new" }] as any;
    led.testsWithoutSketch = [{ file: "tests/a.test.ts", new: ["one"], older: [], atRunTime: 0 }] as any;

    const first = fitVerifyReport(led, {}) as any;
    const asked = fitVerifyReport(led, { sections: ["missing"] }) as any;
    // The section asked for is listed right there: its header names no call for it.
    const own = fitVerifyReport(led, { sections: ["onChangedFiles"] }) as any;
    expect(own.onChangedFiles.next).toBeUndefined();
    for (const section of ["onChangedFiles", "unreferencedChangedFiles", "testsWithoutSketch"]) {
      expect(first[section].first).toBeDefined();
      // The counts stay, with the call that lists them.
      expect(asked[section].first).toBeUndefined();
      expect(asked[section].next).toContain(`"sections":["${section}"]`);
    }
    expect(asked.summary).toEqual(first.summary);
    expect(asked.confidence).toEqual(first.confidence);
    expect(asked.interpret.rule).toMatch(/^You judge/);
    expect(Buffer.byteLength(compactJson(asked.interpret))).toBeLessThan(Buffer.byteLength(compactJson(first.interpret)) / 2);
  });

  it("changeset_verify compact pages to the 15 KB compact budget (#2541), each page naming the exact call for the next, and detail full pages past one tool result", async () => {
    // A plan of 150 functions with long names, against a build that has none of them.
    await ok(await changesetCreateHandler({ name: "big-plan", rootPath }));
    const names = Array.from({ length: 150 }, (_, i) => `export-orders-to-the-warehouse-system-and-confirm-delivery-number-${i}`);
    await ok(
      await modelAddHandler({
        elements: names.map((name) => ({ layer: "application", type: "applicationfunction", name })),
        relationships: names.map((name) => ({ source: `application.applicationfunction.${name}`, predicate: "realizes", target: SERVICE })),
        rootPath,
      } as any)
    );
    await ok(await changesetDeactivateHandler({ rootPath }));
    await stagePlan("as-built", "something-else");

    const call = { changeset: "big-plan", against: { changeset: "as-built" }, rootPath } as const;
    const bytesOf = (result: any) => Buffer.byteLength(result.content.map((p: any) => p.text).join(""), "utf-8");
    const missing: string[] = [];
    let args: Record<string, unknown> = { ...call };
    let pages = 0;
    for (;;) {
      const result = await changesetVerifyHandler(args as any);
      const json = await ok(result);
      expect(bytesOf(result)).toBeLessThanOrEqual(VERIFY_RESULT_TARGET);
      expect(VERIFY_RESULT_TARGET).toBe(15 * 1024);
      missing.push(...json.missing);
      pages++;
      expect(json.page.totals.missing).toBe(150 + 150);
      if (json.page.nextOffset === undefined) break;
      // The answer names the call: the caller's own arguments with the next offset.
      const named = /Next page: changeset_verify (\{.*?\}); /.exec(json.more)![1];
      args = JSON.parse(named);
      expect(args).toEqual({ ...call, offset: json.page.nextOffset });
    }
    expect(pages).toBeGreaterThan(2);
    expect(missing).toHaveLength(300);
    expect(new Set(missing).size).toBe(300);

    // The same for sections.
    const sections = await ok(await changesetVerifyHandler({ ...call, sections: ["missing"] } as any));
    expect(sections.more).toContain(`Next page: changeset_verify ${JSON.stringify({ ...call, sections: ["missing"], offset: sections.page.nextOffset })}`);
    // detail: full past one tool result pages its lists and names the next call (#2885); a limit of the caller's own takes it whole.
    const fitted = await changesetVerifyHandler({ ...call, detail: "full" } as any);
    expect(bytesOf(fitted)).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    const page = await ok(fitted);
    expect(page.page.totals["elements.missing"]).toBe(150);
    expect(page.more).toContain(`Next page: changeset_verify ${JSON.stringify({ ...call, detail: "full", offset: page.page.nextOffset })}`);
    const whole = await ok(await changesetVerifyHandler({ ...call, detail: "full", limit: 100_000 } as any));
    expect(whole.elements.missing).toHaveLength(150);
    expect(whole.sized).toBeUndefined();
    expect(whole.page.nextOffset).toBeUndefined();
  }, 60_000);
});

/**
 * A made-up report of an ordinary build, about 33 elements and 36 links, with the lists, long reason lines,
 * notes and leads a landed one carries: only its names are invented (#2923).
 */
async function ordinaryReport(): Promise<any> {
  await stagePlan("plan");
  await stagePlan("as-built", "export-order-csv");
  const { report } = await runVerify({ changeset: "plan", against: { changeset: "as-built" }, rootPath });
  const made = structuredClone(report) as any;
  const id = (i: number) => `application.applicationfunction.answer-fits-its-budget-step-${i}`;
  const link = (i: number, predicate = "realizes") => ({ source: id(i), predicate, target: SERVICE });
  const many = <T,>(length: number, item: (i: number) => T) => Array.from({ length }, (_, i) => item(i));
  const prose = (what: string, length: number) => `${what} ${"read the code at the line the reason names and decide ".repeat(30)}`.slice(0, length);
  made.elements.matched = many(23, (i) => ({ planned: id(i), built: id(i), layer: "application", type: "applicationfunction", match: "id" }));
  made.elements.divergent = [];
  made.elements.missing = [];
  made.elements.unplanned = [];
  made.elements.unverifiable = many(10, (i) => ({ planned: id(23 + i), layer: "application", type: "applicationfunction", name: `step-${i}`, op: "update", reason: prose(`Change ${i}: only its description changed.`, 160) }));
  made.relationships.matched = many(21, (i) => ({ planned: link(i), built: link(i), match: "exact" }));
  made.relationships.missing = [];
  made.relationships.unplanned = [];
  made.relationships.unverifiable = many(8, (i) => ({ planned: link(i, "depends-on"), op: "add", reason: prose(`Link ${i}: extraction cannot see it.`, 200) }));
  made.relationships.testsToCheck = many(5, (i) => ({ planned: link(i, "tests"), reason: prose(`Case ${i}: the test file has none by that name.`, 350), files: ["cli/tests/unit/mcp/changeset-verify-tool.test.ts"] }));
  made.relationships.suggestedToCheck = many(4, (i) => ({ planned: link(i, "accesses"), reason: prose(`Suggestion ${i}: extraction made it and nobody decided.`, 180) }));
  made.warning = prose("This as-built record was read at an older commit than the branch is at now.", 500);
  made.notes = [made.warning, ...many(10, (i) => prose(`Note ${i} on what this verify did not check.`, 330))];
  made.onChangedFiles = many(200, (i) => ({ id: id(100 + i), file: "cli/src/core/changeset-verify.ts", changed: "no" }));
  made.unreferencedChangedFiles = many(5, (i) => ({ file: `docs/page-${i}.md`, reading: "not-source" }));
  made.testsWithoutSketch = [{ file: "cli/tests/unit/mcp/changeset-verify-tool.test.ts", new: ["one case"], older: [], atRunTime: 0 }];
  return made;
}

describe("changeset_verify answers on a plan of ordinary size (#2923, #2885)", () => {
  const bytes = (r: unknown) => Buffer.byteLength(compactJson(r), "utf-8");
  /** The entries a full report's list holds, by the list's name in page.totals. */
  const listAt = (answer: any, name: string): any[] => name.split(".").reduce((at, key) => at?.[key], answer) ?? [];

  it("gives fixed text up before list entries: a useful page of every list within 15 KB", async () => {
    const made = await ordinaryReport();
    const answer = fitVerifyReport(made, {}) as any;
    expect(bytes(answer)).toBeLessThanOrEqual(VERIFY_RESULT_TARGET);
    expect(answer.page.limit).toBeGreaterThanOrEqual(USEFUL_PAGE);
    expect(answer.unverifiable.length).toBeGreaterThanOrEqual(USEFUL_PAGE);
    expect(answer.testsToCheck).toHaveLength(5);
    expect(answer.suggestedToCheck).toHaveLength(4);
    // interpret is still there, with the rule and the first steps.
    expect(answer.interpret.rule).toStartWith("You judge");
    expect(answer.interpret.start[0]).toContain("confidence.because");
    // What gave way says where it is: the reading notes, the warning said twice, and every note still there.
    expect(answer.testsToCheckNote).toBeUndefined();
    expect(answer.notesLeftOut).toContain("sections: [that list]");
    expect(answer.warning).toBe("Said in confidence.because: read it.");
    expect(answer.confidence.because).toContain(made.warning);
    expect(answer.notes).toHaveLength(11);
    expect(answer.onChangedFiles).toMatchObject({ total: 200 });
    expect(answer.onChangedFiles.next).toContain('"sections":["onChangedFiles"]');
    expect((fitVerifyReport(made, { sections: ["testsToCheck"] }) as any).testsToCheck.note).toBeString();
    expect((fitVerifyReport(made, { sections: ["notes"] }) as any).notes).toEqual(made.notes);

    // A report that fits keeps every word.
    const small = structuredClone(made);
    small.relationships.testsToCheck = made.relationships.testsToCheck.slice(0, 1);
    for (const list of ["unverifiable", "suggestedToCheck"]) small.relationships[list] = [];
    small.elements.unverifiable = [];
    small.notes = [];
    delete small.warning;
    delete small.onChangedFiles;
    const whole = fitVerifyReport(small, {}) as any;
    expect(whole.sized).toBeUndefined();
    expect(whole.notesLeftOut).toBeUndefined();
    expect(whole.testsToCheckNote).toBeString();
  });

  it("pages detail: full to one tool result, every field kept and every entry reached", async () => {
    const made = await ordinaryReport();
    // Unverifiable changes carry both texts of each description, which is what makes a full report large.
    for (const item of made.elements.unverifiable) item.fields = [{ field: "description", planned: "p".repeat(3_000), built: "b".repeat(3_000) }];

    const first = fitVerifyReport(made, { detail: "full" }) as any;
    expect(bytes(first)).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    expect(first.sized).toContain("within one tool result");
    expect(first.more).toStartWith("Not the whole report");
    expect(first.more).toContain('sections: [...] without detail: "full"');
    expect(first.page.totals).toMatchObject({ "elements.unverifiable": 10, "elements.matched": 23, "relationships.testsToCheck": 5, onChangedFiles: 200, notes: 11 });
    expect(first.summary).toEqual(made.summary);
    expect(first.elements.unverifiable[0].fields).toEqual(made.elements.unverifiable[0].fields);
    expect(first.interpret.start[0]).toContain("confidence.because");

    const seen: any[] = [];
    for (let offset: number | undefined = 0; offset !== undefined; ) {
      const answer = fitVerifyReport(made, { detail: "full", offset }) as any;
      expect(bytes(answer)).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
      // A last page read with no limit names no page size.
      expect(answer.more).not.toContain(String(Number.MAX_SAFE_INTEGER));
      seen.push(...listAt(answer, "elements.unverifiable"));
      offset = answer.page.nextOffset;
    }
    expect(seen).toEqual(made.elements.unverifiable);

    // A limit of the caller's own takes the lists whole, however large that is.
    const whole = fitVerifyReport(made, { detail: "full", limit: 100_000 }) as any;
    expect(whole.onChangedFiles).toHaveLength(200);
    expect(whole.page.nextOffset).toBeUndefined();
    expect(whole.sized).toBeUndefined();
  });

  it("pages the lists the header and the extraction carry too, and says when an answer can't fit", async () => {
    const made = await ordinaryReport();
    const files = Array.from({ length: 2_000 }, (_, i) => `scripts/provisioning/roles/role-number-${i}/tasks/main.unread`);
    made.extraction = { applied: true, reason: "made up", unindexedFiles: files };

    const compact = fitVerifyReport(made, {}) as any;
    expect(bytes(compact)).toBeLessThanOrEqual(VERIFY_RESULT_TARGET);
    expect(compact.page.totals["extraction.unindexedFiles"]).toBe(2_000);
    expect(compact.extraction.unindexedFiles.length).toBeLessThan(2_000);

    const full = fitVerifyReport(made, { detail: "full" }) as any;
    expect(bytes(full)).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    expect(full.page.totals["extraction.unindexedFiles"]).toBe(2_000);

    const section = fitVerifyReport(made, { sections: ["extraction"] }) as any;
    expect(bytes(section)).toBeLessThanOrEqual(VERIFY_RESULT_TARGET);
    expect(section.page.totals["extraction.unindexedFiles"]).toBe(2_000);

    // Contradicted accepted gaps and a description-only plan's attention are pages too, in every form.
    delete made.extraction;
    const link = { source: "application.applicationfunction.a", predicate: "depends-on", target: "application.applicationfunction.b" };
    made.acceptedGaps = {
      checked: 300,
      contradicted: Array.from({ length: 300 }, (_, i) => ({ element: `application.applicationfunction.made-up-${i}`, builtElement: `application.applicationfunction.made-up-${i}`, evidence: link, reason: "made up" }) as any),
    };
    made.descriptionOnly = {
      elements: [],
      withoutSourceReference: [],
      rangeKnown: true,
      counts: { elements: 400, filesChanged: 0, filesUnchanged: 400, symbolsFound: 0, symbolsNotFound: 0 },
      attention: Array.from({ length: 400 }, (_, i) => `application.applicationfunction.made-up-${i}: the range changed none of the files it names`),
    };
    for (const options of [{}, { sections: ["unverifiable"] }, { detail: "full" }] as const) {
      const answer = fitVerifyReport(made, options as any) as any;
      expect(bytes(answer)).toBeLessThanOrEqual("detail" in options ? DEFAULT_ANSWER_BYTES : VERIFY_RESULT_TARGET);
      expect(answer.page.totals["descriptionOnly.attention"]).toBe(400);
      expect(answer.descriptionOnly.attention.length).toBeLessThan(400);
      if (!("sections" in options)) expect(answer.page.totals["acceptedGaps.contradicted"]).toBe(300);
    }
    // ids narrow the description-only check with everything else.
    const one = fitVerifyReport(made, { ids: ["application.applicationfunction.made-up-7"] }) as any;
    expect(one.descriptionOnly.attention).toEqual([made.descriptionOnly.attention[7]]);
    expect(one.descriptionOnly.counts.elements).toBe(one.subset.planned.elements);
    made.extraction = { applied: true, reason: "made up" };

    // One entry larger than a tool result can't be paged smaller: the answer says so.
    made.extraction.unindexedFiles = ["x".repeat(DEFAULT_ANSWER_BYTES)];
    const over = fitVerifyReport(made, { detail: "full" }) as any;
    expect(over.sized).toContain("even so it is larger");
  });
});

describe("changeset_verify and changeset_adopt_source_references argument names (#1158)", () => {
  it("accepts the older names planned and against.changesetId", async () => {
    await stagePlan("plan");
    await stagePlan("as-built");
    const older = await ok(
      await changesetVerifyHandler({ planned: "plan", against: { changesetId: "as-built" }, detail: "full", rootPath })
    );
    const canonical = await ok(
      await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, detail: "full", rootPath })
    );
    expect(older.plannedChangeset.name).toBe("plan");
    expect(older).not.toHaveProperty("verdict");
    expect(older).toEqual(canonical);

    // Both names with the same value is the same call.
    const both = await ok(
      await changesetVerifyHandler({
        changeset: "plan",
        planned: "plan",
        against: { changeset: "as-built", changesetId: "as-built" },
        rootPath,
      })
    );
    expect(both).not.toHaveProperty("verdict");
  });

  it("refuses a call that names the plan twice with different values", async () => {
    await stagePlan("plan");
    await stagePlan("as-built");
    const result = await changesetVerifyHandler({
      changeset: "plan",
      planned: "as-built",
      against: { changeset: "as-built" },
      rootPath,
    });
    expect(result.isError).toBe(true);
    const error = parse(result);
    expect(error.error).toContain(`"changeset" ('plan') and "planned" ('as-built') name different changesets`);
    expect(error.suggestions.join(" ")).toContain('Pass only "changeset"');
  });

  it("refuses a call that names the as-built changeset twice with different values", async () => {
    await stagePlan("plan");
    await stagePlan("as-built");
    const result = await changesetVerifyHandler({
      changeset: "plan",
      against: { changeset: "as-built", changesetId: "plan" },
      rootPath,
    });
    expect(result.isError).toBe(true);
    expect(parse(result).error).toContain(
      `In "against": "changeset" ('as-built') and "changesetId" ('plan') name different changesets`
    );
  });

  it("changeset_adopt_source_references takes the same names and refuses the same conflicts", async () => {
    await stagePlan("plan");
    await stagePlan("as-built");
    const older = await ok(
      await changesetAdoptSourceReferencesHandler({ planned: "plan", against: { changesetId: "as-built" }, rootPath })
    );
    expect(older.plannedChangeset.name).toBe("plan");
    const canonical = await ok(
      await changesetAdoptSourceReferencesHandler({ changeset: "plan", against: { changeset: "as-built" }, rootPath })
    );
    expect(canonical.plannedChangeset.name).toBe("plan");

    const conflict = await changesetAdoptSourceReferencesHandler({
      changeset: "plan",
      planned: "as-built",
      against: { changeset: "as-built" },
      rootPath,
    });
    expect(conflict.isError).toBe(true);
    expect(parse(conflict).error).toContain("name different changesets");
  });

  it("declares the older names in the schema as such", async () => {
    const { changesetVerifyTool } = await import("../../../src/mcp/tools/changeset-verify.js");
    const schema = changesetVerifyTool.inputSchema as any;
    expect(schema.planned.description).toContain("Older name for 'changeset'");
    expect(schema.against.unwrap().options.find((o: any) => o.shape).shape.changesetId.description).toContain("Older name for 'changeset'");
    expect(schema.changeset.description).toContain("planned changeset");
  });
});

describe("dr changeset verify", () => {
  it("prints the report as JSON and as text", async () => {
    await stagePlan("plan");
    await stagePlan("as-built");

    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => lines.push(args.join(" "));
    try {
      await changesetVerifyCommand("plan", { model: rootPath, against: "as-built", json: true });
    } finally {
      console.log = original;
    }
    const report = JSON.parse(lines.join("\n"));
    expect(report).not.toHaveProperty("verdict");

    // CI terminals get colour (GitHub Actions), which puts escape codes between ✓ and the id.
    const text = formatVerifyReport(report).replace(/\u001b\[[0-9;]*m/g, "");
    expect(text).toContain("Confidence:");
    expect(text).not.toContain("deprecated");
    expect(text).toContain(`✓ ${OPERATION}`);
  });
});

describe("changeset_verify, a plan with no source references (#1647, #1759)", () => {
  async function stageAsBuiltWithoutLinks(): Promise<void> {
    await ok(await changesetCreateHandler({ name: "as-built", rootPath }));
    await ok(
      await modelAddHandler({ layer: "application", type: "applicationfunction", name: "export-orders", sourceFile: "src/export.ts", sourceSymbol: "exportOrders", sourceProvenance: "extracted", rootPath })
    );
    await ok(
      await modelAddHandler({ layer: "api", type: "operation", name: "export-orders", attributes: OP_ATTRS, sourceFile: "src/routes.ts", sourceSymbol: "exportOrders", sourceProvenance: "extracted", rootPath })
    );
    await ok(await changesetDeactivateHandler({ rootPath }));
  }

  it("pairs plan elements that name no source file with the as-built by id, and adopt copies their references (#1647)", async () => {
    // The code the references name, so the copied ones are confirmed (#2744).
    await mkdir(join(rootPath, "src"), { recursive: true });
    await writeFile(join(rootPath, "src/export.ts"), "export function exportOrders() {}\n");
    await writeFile(join(rootPath, "src/routes.ts"), "export const exportOrders = 1;\n");
    await stagePlan("plan");
    await stageAsBuiltWithoutLinks();
    const report = await ok(await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, rootPath }));
    expect(report.summary.elements).toMatchObject({ planned: 2, matched: 2, missing: 0 });
    expect(report.sourceReferences.missing).toHaveLength(2);

    const adopted = await ok(
      await changesetAdoptSourceReferencesHandler({ changeset: "plan", against: { changeset: "as-built" }, ids: [FUNCTION, OPERATION], rootPath })
    );
    expect(JSON.stringify(adopted)).toContain(FUNCTION);
    const again = await ok(await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, rootPath }));
    expect(again.sourceReferences).toBeUndefined();
  });

  it("keeps a planned link missing when an end was not built, though the as-built has no relationships (#2742)", async () => {
    await stagePlan("plan");
    await ok(await changesetCreateHandler({ name: "as-built", rootPath }));
    await ok(
      await modelAddHandler({ layer: "application", type: "applicationfunction", name: "export-orders", sourceFile: "src/export.ts", sourceSymbol: "exportOrders", sourceProvenance: "extracted", rootPath })
    );
    await ok(await changesetDeactivateHandler({ rootPath }));
    const report = await ok(await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, detail: "full", rootPath }));
    expect(report.relationships.missing.map((m: any) => m.planned.source)).toEqual([OPERATION]);
    expect(report.relationships.unverifiable.map((m: any) => m.planned.source)).toEqual([FUNCTION]);
  });

  it("says in confidence that planned links were never compared when the as-built has no relationships at all (#1759)", async () => {
    await stagePlan("plan");
    await stageAsBuiltWithoutLinks();
    const report = await ok(await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, rootPath }));
    expect(report.confidence.because.join(" ")).toContain("no relationships at all");
    expect(report.confidence.because.join(" ")).toContain("2 planned link");
  });

  it("says the same of a link to an element the build has without its planned update (#2803)", async () => {
    await stagePlan("plan");
    const { changesetActivateHandler } = await import("../../../src/mcp/tools/changeset-lifecycle.js");
    await ok(await changesetActivateHandler({ changesetId: "plan", rootPath }));
    await ok(await modelUpdateHandler({ id: SERVICE, attributePatch: { serviceType: "asynchronous" }, rootPath } as any));
    await ok(await changesetDeactivateHandler({ rootPath }));
    await stageAsBuiltWithoutLinks();
    const report = await ok(await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, detail: "full", rootPath }));
    expect(report.relationships.missing).toEqual([]);
    expect(report.noBuiltRelationships).toBe(2);
  });

  it("reports planned links as unverifiable, not missing, when the as-built has no relationships (#2276)", async () => {
    await stagePlan("plan");
    await stageAsBuiltWithoutLinks();
    const report = await ok(await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, detail: "full", rootPath }));
    // The link to a service the plan leaves alone moves too: the build has it, as the model does (#2742).
    expect(report.relationships.missing).toHaveLength(0);
    expect(report.relationships.unverifiable).toHaveLength(2);
    expect(report.relationships.unverifiable[0].reason).toContain("the as-built changeset has no relationships");
    expect(report.noBuiltRelationships).toBe(2);
    expect(report.notes.join(" ")).toContain("The as-built changeset has no relationships");
  });
});

describe("changeset_verify with no against (#2297)", () => {
  async function markAsBuilt(name: string, plan: string): Promise<void> {
    const manager = new StagingAreaManager(rootPath, await loadModel(rootPath));
    const planned = await manager.load(plan);
    await manager.declarePurpose(name, { purpose: "verification", verifies: planned!.id! });
  }

  it("uses the plan's only staged as-built record and says so", async () => {
    await stagePlan("plan");
    await stagePlan("as-built", "export-order-csv");
    await markAsBuilt("as-built", "plan");

    const report = await ok(await changesetVerifyHandler({ changeset: "plan", rootPath }));
    expect(JSON.stringify(report)).toContain("the plan's only staged as-built record, 'as-built', was used");
    expect(report.against.kind).toBe("changeset");
  });

  it("with the as-built record active and no plan named, compares it with the plan it verifies", async () => {
    await stagePlan("plan");
    await stagePlan("as-built", "export-order-csv");
    await markAsBuilt("as-built", "plan");
    const manager = new StagingAreaManager(rootPath, await loadModel(rootPath));
    await manager.setActive((await manager.load("as-built"))!.id!);

    const report = await ok(await changesetVerifyHandler({ rootPath }));
    expect(report.plannedChangeset.name).toBe("plan");
    expect(JSON.stringify(report)).toContain("the active one is the as-built record, so the plan it verifies");
  });

  it("refuses naming the records when the plan has several", async () => {
    await stagePlan("plan");
    await stagePlan("as-built-1", "export-order-csv");
    await stagePlan("as-built-2", "export-order-csv");
    await markAsBuilt("as-built-1", "plan");
    await markAsBuilt("as-built-2", "plan");

    const result = await changesetVerifyHandler({ changeset: "plan", rootPath });
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("has 2 staged as-built records");
    expect(text).toContain("'as-built-1'");
    expect(text).toContain("'as-built-2'");
  });

  it("with no as-built record, says how to make one", async () => {
    await stagePlan("plan");
    const result = await changesetVerifyHandler({ changeset: "plan", rootPath });
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("Nothing to verify against");
    expect(text).toContain("Run codebase_extract with since");
  });
});
