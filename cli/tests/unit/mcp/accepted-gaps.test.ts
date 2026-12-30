/**
 * Accepted gaps (#1026): an element records that a connection the catalog allows for its type is
 * deliberately absent. gap_accept and gap_reopen stage it into the active changeset; the brief lists
 * matching unwired connections and peer-pattern gaps as accepted; model_show and spec_type show it;
 * extraction, changeset_verify and codebase_verify report it as contradicted when the code has the
 * connection; validation is informational only. See docs/CHANGE_MODELING.md.
 */

import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "yaml";
import { Model } from "../../../src/core/model.js";
import { Element } from "../../../src/core/element.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { MutationHandler } from "../../../src/core/mutation-handler.js";
import {
  acceptedGapNotices,
  acceptedGapProblem,
  catalogEntryForGap,
  gapCatalogProblem,
  readAcceptedGaps,
  resetAcceptedGapValidatorForTests,
  type AcceptedGap,
} from "../../../src/core/accepted-gaps.js";
import {
  checkPlanAcceptedGaps,
  routeHandlerContradictions,
  splitByAcceptedGaps,
} from "../../../src/core/accepted-gaps-verify.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelShowHandler } from "../../../src/mcp/tools/model-show.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { modelValidateHandler } from "../../../src/mcp/tools/model-validate.js";
import { changesetCreateHandler, changesetActivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { changesetBriefHandler } from "../../../src/mcp/tools/changeset-analysis-tools.js";
import { changesetVerifyHandler } from "../../../src/mcp/tools/changeset-verify.js";
import { changesetMergeHandler } from "../../../src/mcp/tools/changeset-merge.js";
import { specTypeHandler } from "../../../src/mcp/tools/spec-type.js";
import { gapAcceptHandler, gapReopenHandler } from "../../../src/mcp/tools/gap-tools.js";
import { validateCommand } from "../../../src/commands/validate.js";

function parse(result: any): any {
  return JSON.parse(result.content[0].text);
}

function errorText(result: any): string {
  expect(result.isError).toBe(true);
  return result.content[0].text;
}

const GOAL = "motivation.goal.faster-checkout";
const SERVICE = "application.applicationservice.checkout";
const FUNCTION = "application.applicationfunction.export-orders";
const OPERATION = "api.operation.export-orders";

/** The triple the tests accept: no API operation realizes the export function. */
const NO_OPERATION = {
  direction: "incoming" as const,
  predicate: "realizes",
  otherType: "api.operation",
};

let rootPath: string;

async function add(args: Record<string, unknown>): Promise<void> {
  const result = await modelAddHandler({ ...(args as any), rootPath });
  if (result.isError) throw new Error((result.content[0] as any).text);
}

async function relate(source: string, predicate: string, target: string): Promise<void> {
  const result = await relationshipAddHandler({ source, predicate, target, rootPath });
  if (result.isError) throw new Error((result.content[0] as any).text);
}

/** Plans "export orders": a function realizing the checkout service, and nothing in the API. */
async function planExport(name = "export-orders"): Promise<void> {
  await changesetCreateHandler({ name, description: "Nightly order export job", rootPath });
  await add({ layer: "application", type: "applicationfunction", name: "export-orders" });
  await relate(FUNCTION, "realizes", SERVICE);
}

async function accept(extra: Record<string, unknown> = {}) {
  return gapAcceptHandler({ element: FUNCTION, ...NO_OPERATION, reason: "A nightly job: no API exposes it", ...extra, rootPath } as any);
}

async function commit(name: string): Promise<void> {
  clearModelCache();
  const model = await Model.load(rootPath, { lazyLoad: false });
  const manager = new StagingAreaManager(model.rootPath, model);
  const changeset = await manager.load(name);
  const result = await manager.commit(model, changeset!.id, { validate: true });
  expect(result.failed).toBe(0);
  // As changeset_commit does: the landed changeset is no longer the active one.
  await manager.clearActive();
  clearModelCache();
}

async function layerFileWith(id: string): Promise<string> {
  const dir = join(rootPath, "documentation-robotics", "model");
  const files = (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile() && e.name.endsWith(".yaml"))
    .map((e) => join(e.parentPath, e.name));
  for (const file of files) {
    if ((await readFile(file, "utf8")).includes(`${id}:`)) return file;
  }
  throw new Error(`no layer file holds ${id}`);
}

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-accepted-gaps-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Accepted Gaps Test Model", version: "0.1.0" });
  await add({ layer: "motivation", type: "goal", name: "faster-checkout", attributes: { priority: "high" } });
  await add({ layer: "application", type: "applicationservice", name: "checkout", attributes: { serviceType: "synchronous" } });
  await relate(SERVICE, "realizes", GOAL);
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("accepted gap helpers", () => {
  it("review: an unreadable accepted_gaps schema is a notice, never a throw", () => {
    const entry = {
      direction: "incoming",
      predicate: "realizes",
      other_spec_node_id: "api.operation",
      reason: "job",
      decided_by: "agent",
      decided_at: "2026-11-12T00:00:00.000Z",
      changeset: "cs-1",
    };
    try {
      resetAcceptedGapValidatorForTests(join(tmpdir(), "no-such-dir-for-accepted-gaps", "base.json"));
      expect(() => acceptedGapProblem(entry)).not.toThrow();
      expect(acceptedGapProblem(entry)).toContain("could not be loaded");
      expect(() => readAcceptedGaps([entry])).not.toThrow();
      expect(() => acceptedGapNotices("application.applicationfunction", [entry])).not.toThrow();
    } finally {
      resetAcceptedGapValidatorForTests();
    }
    // The bundled base.json is read again: the entry is well-formed.
    expect(acceptedGapProblem(entry)).toBeNull();
  });

  it("keeps only well-formed entries and reports the rest as notices", () => {
    const good: AcceptedGap = {
      direction: "incoming",
      predicate: "realizes",
      other_spec_node_id: "api.operation",
      reason: "job",
      decided_by: "agent",
      decided_at: "2026-11-12T00:00:00.000Z",
      changeset: "cs-1",
    };
    const stored = [good, { direction: "sideways" }, { ...good }, { ...good, predicate: "nonsense-predicate" }];
    expect(readAcceptedGaps(stored)).toHaveLength(3);
    const notices = acceptedGapNotices("application.applicationfunction", stored);
    expect(notices.some((n) => n.includes("accepted_gaps[1] is ignored"))).toBe(true);
    expect(notices.some((n) => n.includes("repeats"))).toBe(true);
    expect(notices.some((n) => n.includes("does not define"))).toBe(true);
    expect(acceptedGapNotices("application.applicationfunction", "not a list")).toEqual(["accepted_gaps is not a list; it is ignored."]);
  });

  it("judges an entry by the spec's accepted_gaps item schema", () => {
    const good: AcceptedGap = {
      direction: "outgoing",
      predicate: "realizes",
      other_spec_node_id: "application.applicationservice",
      reason: "job",
      decided_by: "agent",
      decided_at: "2026-11-12T00:00:00.000Z",
      changeset: "cs-1",
    };
    const problem = (entry: unknown) => acceptedGapProblem(entry);
    expect(problem(good)).toBeNull();
    // The schema allows a reason of spaces (minLength 1); it is not ours to be stricter.
    expect(problem({ ...good, reason: "  " })).toBeNull();
    expect(problem({ ...good, extra: 1 })).toContain("unknown field extra");
    expect(problem({ ...good, predicate: "Realizes" })).toContain("predicate must match pattern");
    expect(problem({ ...good, decided_at: "yesterday" })).toContain("decided_at must match format");
    expect(problem({ ...good, direction: "sideways" })).toContain("direction must be 'outgoing' or 'incoming'");
    const { changeset: _changeset, ...missing } = good;
    expect(problem(missing)).toContain("changeset is missing");
    expect(problem("x")).toBe("not an object");

    const stored = [good, { ...good, extra: 1 }, { ...good, decided_at: "yesterday" }];
    expect(readAcceptedGaps(stored)).toHaveLength(1);
    const notices = acceptedGapNotices("application.applicationfunction", stored);
    expect(notices.filter((n) => n.includes("is ignored"))).toHaveLength(2);
  });

  it("refuses a triple the catalog marks required", () => {
    const entry = catalogEntryForGap("application.applicationfunction", "incoming", "realizes", "api.operation")!;
    expect(entry).toBeDefined();
    const triple = { direction: "incoming" as const, predicate: "realizes", other_spec_node_id: "api.operation" };
    expect(gapCatalogProblem("application.applicationfunction", triple)).toBeNull();
    const was = entry.required;
    try {
      (entry as { required: boolean }).required = true;
      expect(gapCatalogProblem("application.applicationfunction", triple)?.kind).toBe("required");
    } finally {
      (entry as { required: boolean }).required = was;
    }
  });

  it("extraction leaves a relationship an accepted gap contradicts unstaged, and reports it", () => {
    const gap: AcceptedGap = {
      direction: "incoming",
      predicate: "realizes",
      other_spec_node_id: "api.operation",
      reason: "job",
      decided_by: "agent",
      decided_at: "2026-11-12T00:00:00.000Z",
      changeset: "cs-1",
    };
    const types: Record<string, string> = {
      [FUNCTION]: "application.applicationfunction",
      [OPERATION]: "api.operation",
      [SERVICE]: "application.applicationservice",
    };
    const { kept, contradicted } = splitByAcceptedGaps(
      [
        { source: OPERATION, predicate: "realizes", target: FUNCTION, edge: "HANDLES" },
        { source: FUNCTION, predicate: "realizes", target: SERVICE },
      ],
      (id) => types[id],
      (id) => (id === FUNCTION ? [gap] : undefined)
    );
    expect(kept).toEqual([{ source: FUNCTION, predicate: "realizes", target: SERVICE }]);
    expect(contradicted).toHaveLength(1);
    expect(contradicted[0].element).toBe(FUNCTION);
    expect(contradicted[0].evidence).toEqual({ source: OPERATION, predicate: "realizes", target: FUNCTION, edge: "HANDLES" });
  });

  it("codebase_verify reports a gap the route's handler contradicts", () => {
    const gap: AcceptedGap = {
      direction: "outgoing",
      predicate: "realizes",
      other_spec_node_id: "application.applicationfunction",
      reason: "thin proxy",
      decided_by: "agent",
      decided_at: "2026-11-12T00:00:00.000Z",
      changeset: "cs-1",
    };
    const found = routeHandlerContradictions(
      [{ id: "uuid-op", source_file: "src/orders.ts", source_symbol: "exportOrders" }],
      [
        { id: "uuid-op", path: OPERATION, layer: "api", type: "operation", locations: [], acceptedGaps: [gap] },
        {
          id: "uuid-fn",
          path: FUNCTION,
          layer: "application",
          type: "applicationfunction",
          locations: [{ file: "src/orders.ts", symbol: "exportOrders" }],
        },
      ]
    );
    expect(found).toHaveLength(1);
    expect(found[0].element).toBe(OPERATION);
    expect(found[0].evidence.handledBy).toBe(FUNCTION);
    expect(routeHandlerContradictions([{ id: "uuid-op", source_file: "src/other.ts", source_symbol: "x" }], [])).toEqual([]);
  });

  it("review: codebase_verify reports a handler-side gap against the handler", () => {
    const gap: AcceptedGap = {
      direction: "incoming",
      predicate: "realizes",
      other_spec_node_id: "api.operation",
      reason: "background job",
      decided_by: "agent",
      decided_at: "2026-11-12T00:00:00.000Z",
      changeset: "cs-1",
    };
    const found = routeHandlerContradictions(
      [{ id: "uuid-op", source_file: "src/orders.ts", source_symbol: "exportOrders" }],
      [
        { id: "uuid-op", path: OPERATION, layer: "api", type: "operation", locations: [] },
        {
          id: "uuid-fn",
          path: FUNCTION,
          layer: "application",
          type: "applicationfunction",
          locations: [{ file: "src/orders.ts", symbol: "exportOrders" }],
          acceptedGaps: [gap],
        },
      ]
    );
    expect(found).toHaveLength(1);
    expect(found[0].element).toBe(FUNCTION);
    expect(found[0].direction).toBe("incoming");
    expect(found[0].evidence).toMatchObject({ handledBy: FUNCTION, operation: OPERATION });
  });

  it("review: a snapshot built side's relationships count as added through changedRelationships", () => {
    const gap: AcceptedGap = {
      direction: "incoming",
      predicate: "realizes",
      other_spec_node_id: "api.operation",
      reason: "inherited",
      decided_by: "agent",
      decided_at: "2026-11-12T00:00:00.000Z",
      changeset: "some-older-changeset",
    };
    const plan = {
      changedElements: () => [{ id: FUNCTION, status: "updated", acceptedGaps: [gap] }],
    } as any;
    const elements = [
      { id: FUNCTION, layer: "application", type: "applicationfunction" },
      { id: OPERATION, layer: "api", type: "operation" },
    ];
    const rel = { source: OPERATION, predicate: "realizes", target: FUNCTION };
    // Plain relationship, no change marker, but the snapshot lists it as changed: added by the build.
    const snapshot = checkPlanAcceptedGaps(plan, { elements, relationships: [rel], changedRelationships: [{ ...rel, change: "added" }] }, new Map(), "plan");
    expect(snapshot.contradicted).toHaveLength(1);
    // Without a change list it was already there: an inherited gap is preexisting.
    const base = checkPlanAcceptedGaps(plan, { elements, relationships: [rel] }, new Map(), "plan");
    expect(base.contradicted).toHaveLength(0);
    expect(base.preexisting).toHaveLength(1);
  });
});

describe("gap_accept and gap_reopen", () => {
  it("refuses without an active changeset", async () => {
    await add({ layer: "application", type: "applicationfunction", name: "export-orders" });
    expect(errorText(await accept())).toContain("none is active");
  });

  it("refuses a triple the catalog doesn't define, and one the element already has", async () => {
    await planExport();
    expect(errorText(await accept({ predicate: "serves", otherType: "motivation.goal" }))).toContain("does not define");
    const wired = await gapAcceptHandler({
      element: FUNCTION,
      direction: "outgoing",
      predicate: "realizes",
      otherType: "application.applicationservice",
      reason: "no",
      rootPath,
    });
    expect(errorText(wired)).toContain("not a gap");
  });

  it("stages the gap, shows it in model_show and spec_type, and lands it on commit", async () => {
    // The function is already in the base model, so accepting the gap updates a base element.
    await add({ layer: "application", type: "applicationfunction", name: "export-orders" });
    await relate(FUNCTION, "realizes", SERVICE);
    await changesetCreateHandler({ name: "export-orders", description: "Record the export job's gap", rootPath });
    const result = parse(await accept({ decidedBy: "alice" }));
    expect(result.status).toBe("staged");
    expect(result.gap).toMatchObject({ direction: "incoming", predicate: "realizes", otherType: "api.operation", decidedBy: "alice" });

    // Nothing reaches the base model before the changeset lands.
    expect(await readFile(await layerFileWith(FUNCTION), "utf8")).not.toContain("accepted_gaps");

    const shown = parse(await modelShowHandler({ id: FUNCTION, rootPath }));
    expect(shown.acceptedGaps).toHaveLength(1);
    expect(shown.acceptedGaps[0].reason).toBe("A nightly job: no API exposes it");

    const spec = parse(await specTypeHandler({ layer: "application", element: FUNCTION, rootPath }));
    expect(spec.specNodeId).toBe("application.applicationfunction");
    const marked = spec.incoming.find((r: any) => r.source === "api.operation" && r.predicate === "realizes");
    expect(marked.accepted.reason).toBe("A nightly job: no API exposes it");
    expect(spec.element.acceptedGaps).toHaveLength(1);
    // The element's id names its layer, so layer may be left out (#1280)
    expect(parse(await specTypeHandler({ element: FUNCTION, rootPath })).specNodeId).toBe("application.applicationfunction");

    // Accepting it again with the same reason is a no-op.
    expect(parse(await accept({ decidedBy: "alice" })).status).toBe("already-accepted");

    await commit("export-orders");
    const model = await Model.load(rootPath, { lazyLoad: false });
    const element = (await model.getLayer("application"))!.getElement(FUNCTION)!;
    expect(element.acceptedGaps()).toHaveLength(1);
    expect(element.acceptedGaps()[0].changeset).toBe(result.changeset.id);
    expect(await readFile(await layerFileWith(FUNCTION), "utf8")).toContain("accepted_gaps");

    // Reopen it in another changeset; it leaves the element when that one lands.
    await changesetCreateHandler({ name: "reopen", rootPath });
    const reopened = parse(await gapReopenHandler({ element: FUNCTION, ...NO_OPERATION, rootPath }));
    expect(reopened.status).toBe("staged");
    expect(reopened.remaining).toBe(0);
    expect(errorText(await gapReopenHandler({ element: FUNCTION, ...NO_OPERATION, rootPath }))).toContain("no accepted gap");
    await commit("reopen");
    expect(await readFile(await layerFileWith(FUNCTION), "utf8")).not.toContain("accepted_gaps");
  }, 180_000);

  it("keeps a malformed hand-edited entry and reports it for information only", async () => {
    await planExport();
    await accept();
    await commit("export-orders");
    const file = await layerFileWith(FUNCTION);
    const data = yaml.parse(await readFile(file, "utf8"));
    data[FUNCTION].accepted_gaps.unshift({ direction: "sideways" });
    await writeFile(file, yaml.stringify(data));
    clearModelCache();

    // detail: "full" lists every warning; the default only counts them.
    const validation = parse(await modelValidateHandler({ rootPath, strict: false, detail: "full" }));
    expect(Array.isArray(validation.warnings)).toBe(true);
    expect(validation.acceptedGaps.informational).toBe(true);
    expect(validation.acceptedGaps.total).toBe(1);
    expect(validation.acceptedGaps.notices.some((n: any) => n.message.includes("is ignored"))).toBe(true);
    const issues = [...(validation.errors ?? []), ...(validation.warnings ?? [])].map((i: any) => JSON.stringify(i));
    expect(issues.some((i) => i.includes("accepted_gaps"))).toBe(false);

    // A save keeps the entry as it was.
    const model = await Model.load(rootPath, { lazyLoad: false });
    const layer = (await model.getLayer("application"))!;
    const element = layer.getElement(FUNCTION)!;
    expect(element.accepted_gaps).toHaveLength(2);
    layer.updateElement(new Element({ ...element.toJSON(), description: "edited" }));
    await model.saveLayer("application");
    expect(await readFile(file, "utf8")).toContain("direction: sideways");
  }, 120_000);

  it("dr validate --output writes the accepted gaps into the JSON and Markdown reports", async () => {
    await planExport();
    await accept();
    await commit("export-orders");
    const file = await layerFileWith(FUNCTION);
    const data = yaml.parse(await readFile(file, "utf8"));
    data[FUNCTION].accepted_gaps.unshift({ direction: "sideways" });
    await writeFile(file, yaml.stringify(data));
    clearModelCache();

    const jsonPath = join(rootPath, "validation.json");
    const mdPath = join(rootPath, "validation.md");
    const originalLog = console.log;
    console.log = () => {};
    try {
      for (const output of [jsonPath, mdPath]) {
        try {
          await validateCommand({ model: rootPath, output });
        } catch {
          // Throws when the model is invalid, after writing the report: the report is what is checked.
        }
      }
    } finally {
      console.log = originalLog;
    }

    // The same block model_validate returns.
    const report = JSON.parse(await readFile(jsonPath, "utf8"));
    const validation = parse(await modelValidateHandler({ rootPath, strict: false }));
    expect(report.acceptedGaps).toEqual(validation.acceptedGaps);
    expect(report.acceptedGaps.informational).toBe(true);
    expect(report.acceptedGaps.total).toBe(1);
    expect(report.acceptedGaps.notices.some((n: any) => n.elementId === FUNCTION && n.message.includes("is ignored"))).toBe(true);

    const markdown = await readFile(mdPath, "utf8");
    expect(markdown).toContain("## Accepted Gaps (informational)");
    expect(markdown).toContain("1 recorded");
    expect(markdown).toContain(`\`${FUNCTION}\``);
    expect(markdown).toContain("is ignored");
  }, 120_000);

  it("dr validate --output leaves the accepted gaps out when the model records none", async () => {
    const jsonPath = join(rootPath, "validation.json");
    const mdPath = join(rootPath, "validation.md");
    const originalLog = console.log;
    console.log = () => {};
    try {
      for (const output of [jsonPath, mdPath]) {
        try {
          await validateCommand({ model: rootPath, output });
        } catch {
          // See above.
        }
      }
    } finally {
      console.log = originalLog;
    }
    expect(JSON.parse(await readFile(jsonPath, "utf8")).acceptedGaps).toBeUndefined();
    expect(await readFile(mdPath, "utf8")).not.toContain("Accepted Gaps");
  }, 120_000);
});

describe("changeset_brief", () => {
  it("lists a matching unwired connection as accepted, and the gap in the delta", async () => {
    await planExport();
    const before = parse(await changesetBriefHandler({ unwired: "full", rootPath }));
    const unwiredOf = (brief: any) => brief.unwired.elements.find((e: any) => e.element === FUNCTION);
    const isNoOperation = (e: any) => e.direction === "in" && e.predicate === "realizes" && e.otherType === "api.operation";
    expect(unwiredOf(before).byLayer.flatMap((l: any) => l.entries).some(isNoOperation)).toBe(true);

    await accept();
    const after = parse(await changesetBriefHandler({ unwired: "full", since: before.revisionToken, detail: "full", rootPath }));
    expect(unwiredOf(after).byLayer.flatMap((l: any) => l.entries).some(isNoOperation)).toBe(false);
    expect(unwiredOf(after).accepted).toEqual([
      { direction: "in", predicate: "realizes", otherType: "api.operation", reason: "A nightly job: no API exposes it" },
    ]);
    // This catalog triple is optional for the type (nothing of it is carried), so it leaves the optional count.
    expect(unwiredOf(after).optional).toBe(unwiredOf(before).optional - 1);
    expect(after.acceptedGaps).toHaveLength(1);
    expect(after.acceptedGaps[0]).toMatchObject({ element: FUNCTION, stagedHere: true, otherType: "api.operation" });
    expect(after.acceptedGaps[0].contradictedBy).toBeUndefined();

    // The delta: accepted since, and not counted as wired.
    expect(after.delta.acceptedGaps.accepted).toEqual([
      { element: FUNCTION, direction: "in", predicate: "realizes", otherType: "api.operation", reason: "A nightly job: no API exposes it" },
    ]);
    expect(after.delta.unwired.wired.some(isNoOperation)).toBe(false);

    // The compact brief lists it in one line, and its delta too.
    const compact = parse(await changesetBriefHandler({ since: before.revisionToken, rootPath }));
    expect(compact.acceptedGaps).toEqual([
      `${FUNCTION}: accepted: api.operation --realizes--> it: A nightly job: no API exposes it (staged here)`,
    ]);
    expect(compact.delta.acceptedGaps.accepted).toHaveLength(1);
    expect(parse(await changesetBriefHandler({ sections: ["acceptedGaps"], rootPath })).acceptedGaps).toHaveLength(1);

    // Reopened: back in the delta as reopened.
    const mid = parse(await changesetBriefHandler({ rootPath }));
    await gapReopenHandler({ element: FUNCTION, ...NO_OPERATION, rootPath });
    const reopened = parse(await changesetBriefHandler({ since: mid.revisionToken, sections: ["delta"], rootPath }));
    expect(reopened.delta.acceptedGaps.reopened).toHaveLength(1);
  }, 120_000);

  it("an added element with no relationships leaves the unconnected gaps once its expected connections are accepted (#1933)", async () => {
    // An existing function realizes the service, so a function is expected to.
    await add({ layer: "application", type: "applicationfunction", name: "import-orders" });
    await relate("application.applicationfunction.import-orders", "realizes", SERVICE);
    await changesetCreateHandler({ name: "lone-job", description: "A job nothing connects to", rootPath });
    await add({ layer: "application", type: "applicationfunction", name: "export-orders" });
    const unconnected = (brief: any) => brief.gaps.filter((g: any) => g.kind === "unconnected" && g.element === FUNCTION);
    const gapsOf = async () => parse(await changesetBriefHandler({ sections: ["gaps", "acceptedGaps", "unwired"], unwired: "full", detail: "full", rootPath }));
    const expectedLeft = (brief: any) =>
      brief.unwired.elements.find((e: any) => e.element === FUNCTION).byLayer.flatMap((l: any) => l.entries).filter((e: any) => e.expected);

    const open = await gapsOf();
    expect(unconnected(open)).toHaveLength(1);
    const expected = expectedLeft(open);
    expect(expected.length).toBeGreaterThan(0);

    // An accepted gap on an optional connection does not answer it while an expected link is open.
    await accept();
    const partial = await gapsOf();
    expect(unconnected(partial)).toHaveLength(1);
    expect(partial.acceptedGaps[0].answersUnconnected).toBeUndefined();

    // Every expected connection accepted: the element stands alone by decision, with the reasons.
    for (const entry of expected) {
      const result = await gapAcceptHandler({
        element: FUNCTION,
        direction: entry.direction === "out" ? "outgoing" : "incoming",
        predicate: entry.predicate,
        otherType: entry.otherType,
        reason: `Not applicable: ${entry.predicate}`,
        rootPath,
      } as any);
      expect(result.isError).toBeUndefined();
    }
    const decided = await gapsOf();
    expect(expectedLeft(decided)).toHaveLength(0);
    expect(unconnected(decided)).toHaveLength(0);
    expect(decided.acceptedGaps.length).toBe(expected.length + 1);
    expect(decided.acceptedGaps.every((g: any) => g.answersUnconnected === true)).toBe(true);
    // The compact brief's gap lines no longer name it either.
    const compact = parse(await changesetBriefHandler({ sections: ["gaps"], rootPath }));
    expect(compact.gaps.filter((line: string) => line.includes(FUNCTION) && line.includes("unconnected"))).toEqual([]);

    // One flagged gap among decided ones keeps it listed: a flagged expected link also leaves the
    // unwired list, so the rest being answered must not hide it.
    const first = expected[0];
    const target = {
      element: FUNCTION,
      direction: first.direction === "out" ? "outgoing" : "incoming",
      predicate: first.predicate,
      otherType: first.otherType,
      rootPath,
    } as any;
    await gapReopenHandler(target);
    await gapAcceptHandler({ ...target, reason: "Check this one", disposition: "flagged" });
    const mixed = await gapsOf();
    expect(unconnected(mixed)).toHaveLength(1);
    expect(mixed.acceptedGaps.some((g: any) => g.answersUnconnected === true)).toBe(false);
    await gapReopenHandler(target);
    await gapAcceptHandler({ ...target, reason: `Not applicable: ${first.predicate}` });

    // A flagged gap is a known open flag: it does not answer the unconnected gap.
    await gapReopenHandler({ element: FUNCTION, ...NO_OPERATION, rootPath });
    for (const entry of expected) {
      await gapReopenHandler({
        element: FUNCTION,
        direction: entry.direction === "out" ? "outgoing" : "incoming",
        predicate: entry.predicate,
        otherType: entry.otherType,
        rootPath,
      } as any);
    }
    await accept({ disposition: "flagged" });
    const flagged = await gapsOf();
    expect(unconnected(flagged)).toHaveLength(1);
  }, 120_000);

  it("answers a peer-pattern gap with an accepted gap, and marks one the plan wires anyway", async () => {
    // Two existing functions realize the service, each realized by an operation: the convention.
    for (const name of ["import-orders", "list-orders"]) {
      await add({ layer: "application", type: "applicationfunction", name });
      await add({
        layer: "api",
        type: "operation",
        name,
        attributes: { operationId: name, summary: name, tags: "orders" },
      });
      await relate(`application.applicationfunction.${name}`, "realizes", SERVICE);
      await relate(`api.operation.${name}`, "realizes", `application.applicationfunction.${name}`);
    }
    await planExport();
    const open = parse(await changesetBriefHandler({ sections: ["gaps"], detail: "full", rootPath }));
    const peer = (gaps: any[]) => gaps.filter((g) => g.kind === "peer-pattern" && g.element === FUNCTION);
    expect(peer(open.gaps)).toHaveLength(1);

    await accept();
    const answered = parse(await changesetBriefHandler({ sections: ["gaps", "acceptedGaps"], detail: "full", rootPath }));
    expect(peer(answered.gaps)).toHaveLength(0);
    expect(answered.acceptedGaps[0].answersPeerPattern).toContain("api.operation");

    // Wiring the triple anyway contradicts the gap.
    await add({ layer: "api", type: "operation", name: "export-orders", attributes: { operationId: "x", summary: "x", tags: "orders" } });
    await relate(OPERATION, "realizes", FUNCTION);
    const contradicted = parse(await changesetBriefHandler({ sections: ["acceptedGaps"], rootPath }));
    expect(contradicted.acceptedGaps[0].contradictedBy).toEqual({ source: OPERATION, predicate: "realizes", target: FUNCTION });
  }, 120_000);

  it("lists a contradicted accepted gap under gaps, with the gap_reopen call (#1391)", async () => {
    await planExport();
    await accept();
    await add({ layer: "api", type: "operation", name: "export-orders", attributes: { operationId: "x", summary: "x", tags: "orders" } });
    await relate(OPERATION, "realizes", FUNCTION);

    const full = parse(await changesetBriefHandler({ sections: ["gaps"], detail: "full", rootPath }));
    const gap = full.gaps.find((g: any) => g.kind === "contradicted-accepted");
    expect(gap).toMatchObject({
      element: FUNCTION,
      reopen: { tool: "gap_reopen", element: FUNCTION, direction: "incoming", predicate: "realizes", otherType: "api.operation" },
    });
    expect(gap.detail).toContain("gap_reopen");

    // The compact brief always shows it under gaps, however many other gaps there are.
    const compact = parse(await changesetBriefHandler({ rootPath }));
    expect(compact.gaps.some((line: string) => line.includes("contradicted-accepted") && line.includes("gap_reopen"))).toBe(true);

    // Reopening resolves it.
    await gapReopenHandler({ element: FUNCTION, ...NO_OPERATION, rootPath });
    const after = parse(await changesetBriefHandler({ sections: ["gaps"], detail: "full", rootPath }));
    expect(after.gaps.some((g: any) => g.kind === "contradicted-accepted")).toBe(false);
  }, 120_000);

  it("peer patterns skip an external element and learn from accepted gaps of the same type (#1392)", async () => {
    for (const name of ["import-orders", "list-orders", "sync-orders"]) {
      await add({ layer: "application", type: "applicationfunction", name });
      await add({ layer: "api", type: "operation", name, attributes: { operationId: name, summary: name, tags: "orders" } });
      await relate(`application.applicationfunction.${name}`, "realizes", SERVICE);
      await relate(`api.operation.${name}`, "realizes", `application.applicationfunction.${name}`);
    }
    // Three components realize the service, each provides an interface: their convention.
    for (const name of ["web", "worker", "cron"]) {
      await add({ layer: "application", type: "applicationcomponent", name, attributes: { type: "internal" } });
      await add({ layer: "application", type: "applicationinterface", name: `${name}-api`, attributes: { protocol: "REST" } });
      await relate(`application.applicationcomponent.${name}`, "realizes", SERVICE);
      await relate(`application.applicationcomponent.${name}`, "provides", `application.applicationinterface.${name}-api`);
    }
    await changesetCreateHandler({ name: "peers", rootPath });
    const peerGaps = async (id: string) =>
      parse(await changesetBriefHandler({ sections: ["gaps"], detail: "full", rootPath })).gaps.filter(
        (g: any) => g.kind === "peer-pattern" && g.element === id
      );

    // An internal component lacking the interface is flagged; an external one is not.
    const internal = "application.applicationcomponent.billing";
    const external = "application.applicationcomponent.payment-gateway";
    await add({ layer: "application", type: "applicationcomponent", name: "billing", attributes: { type: "internal" } });
    await add({ layer: "application", type: "applicationcomponent", name: "payment-gateway", attributes: { type: "external" } });
    await relate(internal, "realizes", SERVICE);
    await relate(external, "realizes", SERVICE);
    expect(await peerGaps(internal)).toHaveLength(1);
    expect(await peerGaps(external)).toHaveLength(0);

    // Two functions of the type already accepted the gap: a third one learns from them.
    for (const name of ["upload-frames", "purge-frames"]) {
      await add({ layer: "application", type: "applicationfunction", name });
      await relate(`application.applicationfunction.${name}`, "realizes", SERVICE);
      expect((await peerGaps(`application.applicationfunction.${name}`)).length).toBe(1);
      await gapAcceptHandler({ element: `application.applicationfunction.${name}`, ...NO_OPERATION, reason: "no API", rootPath });
    }
    await add({ layer: "application", type: "applicationfunction", name: "reap-frames" });
    await relate("application.applicationfunction.reap-frames", "realizes", SERVICE);
    expect(await peerGaps("application.applicationfunction.reap-frames")).toHaveLength(0);
  }, 120_000);
});

describe("changeset_verify", () => {
  async function buildAsBuilt(withOperation: boolean): Promise<void> {
    await changesetCreateHandler({ name: "as-built", rootPath });
    await add({ layer: "application", type: "applicationfunction", name: "export-orders" });
    await relate(FUNCTION, "realizes", SERVICE);
    if (withOperation) {
      await add({ layer: "api", type: "operation", name: "export-orders", attributes: { operationId: "x", summary: "x", tags: "orders" } });
      await relate(OPERATION, "realizes", FUNCTION);
    }
  }

  it("reports an accepted gap in the plan that the build contradicts", async () => {
    await planExport();
    await accept();
    await buildAsBuilt(true);
    await changesetActivateHandler({ changesetId: "export-orders", rootPath });

    const report = parse(await changesetVerifyHandler({ detail: "full", changeset: "export-orders", against: { changeset: "as-built" }, rootPath }));
    expect(report.acceptedGaps.checked).toBe(1);
    expect(report.acceptedGaps.contradicted).toHaveLength(1);
    expect(report.acceptedGaps.contradicted[0]).toMatchObject({
      element: FUNCTION,
      builtElement: FUNCTION,
      evidence: { source: OPERATION, predicate: "realizes", target: FUNCTION },
    });
    expect(report).not.toHaveProperty("verdict");
    expect(report.notes.join(" ")).toContain("accepted gap");
  }, 120_000);

  /** Lands the gap in the base, then plans and builds a description-only edit of the function. */
  async function editDescriptionOverBaseGap(buildAddsOperation: boolean): Promise<any> {
    await planExport();
    await accept();
    await commit("export-orders");
    if (!buildAddsOperation) {
      // An older inconsistency: the base already wires what the gap says is absent.
      await add({ layer: "api", type: "operation", name: "export-orders", attributes: { operationId: "x", summary: "x", tags: "orders" } });
      await relate(OPERATION, "realizes", FUNCTION);
    }
    await changesetCreateHandler({ name: "edit-description", rootPath });
    await modelUpdateHandler({ id: FUNCTION, description: "Exports the day's orders", rootPath });
    await changesetCreateHandler({ name: "as-built-edit", rootPath });
    await modelUpdateHandler({ id: FUNCTION, description: "Exports the day's orders", rootPath });
    if (buildAddsOperation) {
      await add({ layer: "api", type: "operation", name: "export-orders", attributes: { operationId: "x", summary: "x", tags: "orders" } });
      await relate(OPERATION, "realizes", FUNCTION);
    }
    return parse(await changesetVerifyHandler({ detail: "full", changeset: "edit-description", against: { changeset: "as-built-edit" }, rootPath }));
  }

  it("reports a base gap an older relationship contradicts as a note, not against the plan", async () => {
    const report = await editDescriptionOverBaseGap(false);
    expect(report.acceptedGaps.checked).toBe(1);
    expect(report.acceptedGaps.contradicted).toEqual([]);
    expect(report.acceptedGaps.preexisting).toHaveLength(1);
    expect(report.acceptedGaps.preexisting[0].evidence).toEqual({ source: OPERATION, predicate: "realizes", target: FUNCTION });
    expect(report).not.toHaveProperty("verdict");
    expect(report.notes.join(" ")).not.toContain("contradicted by the build");
    expect(report.notes.some((n: string) => n.includes("acceptedGaps.preexisting"))).toBe(true);
  }, 180_000);

  it("holds a base gap against the plan when the build adds the contradicting relationship", async () => {
    const report = await editDescriptionOverBaseGap(true);
    expect(report.acceptedGaps.contradicted).toHaveLength(1);
    expect(report.acceptedGaps.preexisting).toBeUndefined();
    expect(report).not.toHaveProperty("verdict");
    expect(report.notes.join(" ")).toContain("1 accepted gap(s) in the plan are contradicted by the build");
  }, 180_000);

  it("finds nothing to report when the build leaves the gap open", async () => {
    await planExport();
    await accept();
    await buildAsBuilt(false);
    const report = parse(await changesetVerifyHandler({ detail: "full", changeset: "export-orders", against: { changeset: "as-built" }, rootPath }));
    expect(report.acceptedGaps).toEqual({ checked: 1, contradicted: [] });
    expect(report).not.toHaveProperty("verdict");
  }, 120_000);
});

describe("gap_accept and gap_reopen with a gaps list (#2533)", () => {
  const FUNCTIONS = ["export-orders", "export-returns", "export-refunds", "export-credits"];
  const idOf = (name: string) => `application.applicationfunction.${name}`;
  const NO_EVENT = { direction: "outgoing" as const, predicate: "triggers", otherType: "application.applicationevent" };
  const eight = () =>
    FUNCTIONS.flatMap((name) => [NO_OPERATION, NO_EVENT].map((triple) => ({ element: idOf(name), ...triple, reason: "A nightly job" })));

  async function planFour(): Promise<void> {
    await changesetCreateHandler({ name: "exports", description: "Nightly export jobs", rootPath });
    for (const name of FUNCTIONS) await add({ layer: "application", type: "applicationfunction", name });
  }

  const acceptList = async (gaps: unknown[], extra: Record<string, unknown> = {}) =>
    parse(await gapAcceptHandler({ gaps, rootPath, ...extra } as any));
  const reopenList = async (gaps: unknown[], extra: Record<string, unknown> = {}) =>
    parse(await gapReopenHandler({ gaps, rootPath, ...extra } as any));
  const gapsOf = async (name: string) => parse(await modelShowHandler({ id: idOf(name), rootPath })).acceptedGaps ?? [];

  it("accepts eight gaps on four elements in one call, reporting the one refused", async () => {
    await planFour();
    const items = [...eight(), { element: idOf("no-such-job"), ...NO_OPERATION, reason: "A nightly job" }];

    const answer = await acceptList(items);
    expect(answer.changeset).toBe("exports");
    expect(answer.counts).toEqual({ staged: 8, invalid: 1 });
    expect(answer.causes).toHaveLength(1);
    expect(answer.causes[0].reason).toContain("not found");
    expect(answer.causes[0].items).toEqual([{ index: 8 }]);
    for (const name of FUNCTIONS) expect(await gapsOf(name)).toHaveLength(2);

    // Sent again, nothing is written twice.
    const again = await acceptList(items);
    expect(again.counts).toEqual({ unchanged: 8, invalid: 1 });
    for (const name of FUNCTIONS) expect(await gapsOf(name)).toHaveLength(2);
  }, 120_000);

  it("answers every item with detail: full, and notes an acceptance it replaced", async () => {
    await planFour();
    await acceptList(eight().slice(0, 1));
    const answer = await acceptList([{ ...eight()[0], reason: "Runs from a timer" }, eight()[1]], { detail: "full" });
    expect(answer.results.map((r: any) => r.status)).toEqual(["staged", "staged"]);
    expect(answer.results[0].id).toBe(idOf("export-orders"));
    expect(answer.results[0].triple).toContain("realizes");
    expect(answer.results[0].notes[0]).toContain("A nightly job");
    expect((await gapsOf("export-orders")).map((g: any) => g.reason)).toEqual(["Runs from a timer", "A nightly job"]);
  });

  it("counts a repeated item once and refuses one that contradicts an earlier one", async () => {
    await planFour();
    const [first] = eight();
    const answer = await acceptList([first, first, { ...first, reason: "Something else" }, { ...first, reason: "  " }], {
      detail: "full",
    });
    expect(answer.results.map((r: any) => r.status)).toEqual(["staged", "duplicate", "invalid", "invalid"]);
    expect(answer.results[2].reason).toContain("says otherwise");
    expect(answer.results[3].reason).toContain("reason is empty");
    expect((await gapsOf("export-orders")).map((g: any) => g.reason)).toEqual(["A nightly job"]);
  });

  it("refuses the single form's fields beside the list, a half-given single gap, and a list with no changeset", async () => {
    await planFour();
    expect(errorText(await accept({ gaps: eight() }))).toContain("not both");
    expect(errorText(await gapReopenHandler({ predicate: "realizes", gaps: [], rootPath } as any))).toContain("not both");
    expect(errorText(await gapAcceptHandler({ element: FUNCTION, ...NO_OPERATION, rootPath } as any))).toContain("missing: reason");
    await commit("exports");
    expect(errorText(await gapAcceptHandler({ gaps: eight(), rootPath } as any))).toContain("none is active");
  }, 120_000);

  it("reopens several, and reads one this changeset already reopened as unchanged", async () => {
    await planFour();
    await acceptList(eight());
    await commit("exports");
    await changesetCreateHandler({ name: "reopen", rootPath });
    const two = [
      { element: idOf("export-orders"), ...NO_OPERATION },
      { element: idOf("export-orders"), ...NO_EVENT },
    ];
    const never = { element: idOf("export-returns"), ...NO_EVENT, predicate: "uses" };

    const answer = await reopenList([...two, two[0], never], { detail: "full" });
    expect(answer.results.map((r: any) => r.status)).toEqual(["staged", "staged", "duplicate", "invalid"]);
    expect(answer.results[3].reason).toContain("no accepted gap");
    expect(await gapsOf("export-orders")).toHaveLength(0);
    expect(await gapsOf("export-returns")).toHaveLength(2);

    expect((await reopenList(two)).counts).toEqual({ unchanged: 2 });
    await commit("reopen");
    const model = await Model.load(rootPath, { lazyLoad: false });
    const layer = (await model.getLayer("application"))!;
    expect(layer.getElement(idOf("export-orders"))!.acceptedGaps()).toHaveLength(0);
    expect(layer.getElement(idOf("export-credits"))!.acceptedGaps()).toHaveLength(2);
  }, 180_000);

  it("doesn't read a gap another plan reopened as reopened by a plan that holds it unchanged", async () => {
    await planFour();
    const gap = { element: idOf("export-orders"), ...NO_OPERATION };
    await acceptList([{ ...gap, reason: "A nightly job" }]);
    await commit("exports");
    await changesetCreateHandler({ name: "describe", rootPath });
    await modelUpdateHandler({ id: idOf("export-orders"), description: "Exports orders", rootPath });
    await changesetCreateHandler({ name: "reopen", rootPath });
    await reopenList([gap]);
    await commit("reopen");
    await changesetActivateHandler({ changesetId: "describe", rootPath });

    const answer = await reopenList([gap], { detail: "full" });
    expect(answer.results[0].status).toBe("invalid");
    expect(answer.results[0].reason).toContain("no accepted gap");
  }, 180_000);

  it("reads a reopen that changeset_merge carried in as already reopened", async () => {
    const git = (...args: string[]) => {
      const run = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: rootPath, encoding: "utf-8" });
      if (run.status !== 0) throw new Error(run.stderr);
    };
    await planFour();
    const gap = { element: idOf("export-orders"), ...NO_OPERATION };
    await acceptList([{ ...gap, reason: "A nightly job" }]);
    await commit("exports");
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-qm", "base");
    git("checkout", "-qb", "other");
    await changesetCreateHandler({ name: "reopen", rootPath });
    await reopenList([gap]);
    await commit("reopen");
    git("add", "-A");
    git("commit", "-qm", "reopen");
    git("checkout", "-q", "main");
    clearModelCache();
    // Through a symlink, which the merge has to resolve to read the other branch's model.
    const link = `${rootPath}-link`;
    await symlink(rootPath, link);
    const merged = await changesetMergeHandler({ from: "other", stage: true, changeset: "carry", rootPath: link } as any);
    await rm(link);
    expect(merged.isError).toBeFalsy();
    clearModelCache();
    await changesetActivateHandler({ changesetId: "carry", rootPath });

    expect((await reopenList([gap])).counts).toEqual({ unchanged: 1 });
  }, 180_000);

  it("refuses an element's items, their duplicates too, when its write fails, and stages the rest", async () => {
    await planFour();
    const item = (name: string, reason = "A nightly job") => ({ element: idOf(name), ...NO_OPERATION, reason });
    await acceptList([item("export-orders", "Old")]);
    const write = MutationHandler.prototype.executeUpdate;
    const spy = spyOn(MutationHandler.prototype, "executeUpdate").mockImplementationOnce(async () => {
      throw new Error("disk full");
    });
    let answer: any;
    try {
      answer = await acceptList([item("export-orders"), item("export-orders"), item("export-returns")], { detail: "full" });
    } finally {
      spy.mockRestore();
    }
    expect(MutationHandler.prototype.executeUpdate).toBe(write);
    expect(answer.results.map((r: any) => r.status)).toEqual(["invalid", "invalid", "staged"]);
    expect(answer.results.slice(0, 2).map((r: any) => r.reason)).toEqual(["disk full", "disk full"]);
    expect(answer.results[0]).not.toHaveProperty("notes");
    expect((await gapsOf("export-orders")).map((g: any) => g.reason)).toEqual(["Old"]);
    expect(await gapsOf("export-returns")).toHaveLength(1);
  }, 120_000);
});
