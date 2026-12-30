/**
 * changeset_verify against an as-built changeset that came from extraction (FINDINGS.md D1).
 *
 * Reproduces the heimdall-build walkthrough: a TypeScript library change planned with a requirement,
 * re-exports from the package entry and Vitest cases, built, and extracted. Extraction can't see the
 * requirement or the re-exports, and planned TS test cases are not compared yet, so they are
 * unverifiable, not missing, and the verdict is decided by what it can see.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { changesetActivateHandler, changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { changesetVerifyHandler, changesetVerifyTool } from "../../../src/mcp/tools/changeset-verify.js";
import { changesetAdoptSourceReferencesHandler } from "../../../src/mcp/tools/changeset-adopt-source-references.js";
import { changesetAdoptUnplannedHandler } from "../../../src/mcp/tools/changeset-adopt-unplanned.js";
import { formatVerifyReport } from "../../../src/commands/changeset-verify.js";
import { loadExtractionCoverage } from "../../../src/core/extraction-observability.js";
import { changesetCommitHandler } from "../../../src/mcp/tools/changeset-commit.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { asBuiltWarning, compactVerifyReport, verifyChangesetInModel, type CompactVerifyReport, type VerifySectionsReport } from "../../../src/core/changeset-verify.js";

function parse(result: any): any {
  return JSON.parse(result.content[0].text);
}

async function ok(result: any): Promise<any> {
  if (result.isError) throw new Error(result.content[0].text);
  return parse(result);
}

const REQUIREMENT = "motivation.requirement.expose-node-degrees";
const FUNCTION = "application.applicationfunction.compute-node-degrees";
const COMPONENT = "application.applicationcomponent.graph-degree";
const DATA = "application.dataobject.node-degree";
const OPERATION = "api.operation.compute-node-degrees";
const TEST_CASE = "testing.testcasesketch.compute-node-degrees-counts-degrees";

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  rootPath = join(realpathSync(tmpdir()), `dr-mcp-verify-extract-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Heimdall Like", version: "0.1.0" });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

async function add(args: Record<string, unknown>): Promise<void> {
  await ok(await modelAddHandler({ ...(args as any), rootPath }));
}

async function link(source: string, predicate: string, target: string): Promise<void> {
  await ok(await relationshipAddHandler({ source, predicate, target, rootPath }));
}

/** The plan, as the agent staged it in the walkthrough. */
async function stagePlan(): Promise<void> {
  await ok(await changesetCreateHandler({ name: "add-graph-degree-utils", rootPath }));
  await add({
    layer: "motivation",
    type: "requirement",
    name: "expose-node-degrees",
    description: "Consumers can compute node degrees.",
    attributes: { requirementType: "functional", priority: "low" },
  });
  await add({
    layer: "application",
    type: "applicationfunction",
    name: "compute-node-degrees",
    description: "Returns a map of node id to in, out and total degree.",
    sourceFile: "src/utils/graphDegree.ts",
    sourceSymbol: "computeNodeDegrees",
    sourceProvenance: "manual",
  });
  await add({
    layer: "application",
    type: "applicationcomponent",
    name: "graph-degree",
    description: "Module src/utils/graphDegree.ts: standalone graph degree helpers.",
    attributes: { type: "internal" },
    sourceFile: "src/utils/graphDegree.ts",
    sourceSymbol: "src.utils.graphDegree",
    sourceProvenance: "manual",
  });
  await add({
    layer: "application",
    type: "dataobject",
    name: "node-degree",
    description: "Per-node result of computeNodeDegrees. Exported type.",
    sourceFile: "src/utils/graphDegree.ts",
    sourceSymbol: "NodeDegree",
    sourceProvenance: "manual",
  });
  // The package entry re-exports the function: not an HTTP route, so extraction has no card for it.
  await add({
    layer: "api",
    type: "operation",
    name: "compute-node-degrees",
    attributes: { operationId: "computeNodeDegrees", summary: "Compute node degrees", tags: "graph" },
    sourceFile: "src/index.ts",
    sourceSymbol: "computeNodeDegrees",
    sourceProvenance: "manual",
  });
  // A Vitest case, planned: extraction stages its own test cases, named after their titles, and
  // planned ones are not compared with them yet.
  await add({
    layer: "testing",
    type: "testcasesketch",
    name: "compute-node-degrees-counts-degrees",
    attributes: { status: "automated", implementationFormat: "automated" },
    sourceFile: "src/utils/graphDegree.test.ts",
    sourceSymbol: "computeNodeDegrees",
    sourceProvenance: "manual",
  });
  await link(FUNCTION, "satisfies", REQUIREMENT);
  await link(COMPONENT, "assigned-to", FUNCTION);
  await link(FUNCTION, "accesses", DATA);
  await link(OPERATION, "realizes", FUNCTION);
  await link(TEST_CASE, "tests", OPERATION);
  await ok(await changesetDeactivateHandler({ rootPath }));
}

type RecordEntry = {
  id?: string;
  file: string | null;
  symbol: string;
  label?: string;
  name?: string;
  candidates?: string[];
  hint?: string;
  attributes?: Record<string, unknown>;
};

/**
 * codebase_extract's record of a changeset (.dr/analyzers/extract/<id>.json): what it staged, and the
 * cards of its last run. Verify reads it to tell extracted elements from hand-added ones.
 */
async function writeExtractionRecord(changesetId: string, record: { staged?: RecordEntry[]; cards?: RecordEntry[]; [extra: string]: unknown }): Promise<void> {
  const dir = join(rootPath, ".dr", "analyzers", "extract");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `${changesetId.replace(/[^\w.-]/g, "_")}.json`),
    JSON.stringify({ changesetId, changesetName: "as-built", gitHead: "9f6f50f", since: "main", layers: null, createdAt: "", ...record, cards: record.cards ?? [], staged: record.staged ?? [] })
  );
}

const GRAPH_DEGREE = "src/utils/graphDegree.ts";
/** What extraction staged in the walkthrough: the function, the module and the type. */
const STAGED: RecordEntry[] = [
  { id: FUNCTION, file: GRAPH_DEGREE, symbol: "computeNodeDegrees", label: "Function" },
  { id: COMPONENT, file: GRAPH_DEGREE, symbol: "src.utils.graphDegree", label: "Module" },
  { id: DATA, file: GRAPH_DEGREE, symbol: "NodeDegree", label: "Interface" },
];

/** The as-built changeset, the way codebase_extract writes it: extracted elements and edges only. */
async function stageExtraction(name = "add-graph-degree-utils-as-built", staged: RecordEntry[] = STAGED): Promise<string> {
  const created = await ok(
    await changesetCreateHandler({
      name,
      description: "As-built extraction of the code at 9f6f50f, files changed since main. Staged by codebase_extract.",
      rootPath,
    })
  );
  await writeExtractionRecord(created.id, { staged });
  const extracted = { sourceFile: "src/utils/graphDegree.ts", sourceProvenance: "extracted" };
  await add({ layer: "application", type: "applicationfunction", name: "compute-node-degrees", sourceSymbol: "computeNodeDegrees", ...extracted });
  await add({
    layer: "application",
    type: "applicationcomponent",
    name: "graph-degree",
    description: "Module src/utils/graphDegree.ts.",
    attributes: { type: "internal" },
    sourceSymbol: "src.utils.graphDegree",
    ...extracted,
  });
  // Extraction's placeholder text where the code has no doc comment.
  await add({
    layer: "application",
    type: "dataobject",
    name: "node-degree",
    description: "Interface NodeDegree in src/utils/graphDegree.ts.",
    sourceSymbol: "NodeDegree",
    ...extracted,
  });
  await link(FUNCTION, "accesses", DATA);
  return created.id;
}

describe("changeset_verify against an extracted as-built changeset (D1)", () => {
  it("names the recorded rejection that kept a planned symbol out of the as-built side (#2684)", async () => {
    await stagePlan();
    // An as-built record without the function: the rejection kept its card off.
    const created = await ok(await changesetCreateHandler({ name: "add-graph-degree-utils-as-built", description: "As-built extraction. Staged by codebase_extract.", rootPath }));
    await writeExtractionRecord(created.id, { staged: [STAGED[2]] });
    await add({ layer: "application", type: "dataobject", name: "node-degree", sourceFile: GRAPH_DEGREE, sourceSymbol: "NodeDegree", sourceProvenance: "extracted" });
    await ok(await changesetDeactivateHandler({ rootPath }));
    await mkdir(join(rootPath, "src", "utils"), { recursive: true });
    await writeFile(join(rootPath, GRAPH_DEGREE), "export function computeNodeDegrees() {}\n");
    await writeFile(
      join(rootPath, ".dr", "analyzers", "extract", "decisions.json"),
      JSON.stringify({ version: 1, notElements: { d: { file: GRAPH_DEGREE, symbol: "computeNodeDegrees", reason: "a helper", how: "rejected", changeset: "extract-1" } }, notRelationships: {} })
    );

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "add-graph-degree-utils-as-built" }, rootPath }));
    const item = report.elements.unverifiable.find((u: any) => u.planned === FUNCTION);
    expect(item.reason).toContain("a recorded rejection stopped its card");
    expect(item.reason).toContain("changeset 'extract-1'");
  });

  it("reports what extraction can't see as unverifiable, and matches on the rest", async () => {
    await stagePlan();
    await stageExtraction();

    const report = await ok(
      await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "add-graph-degree-utils-as-built" }, rootPath })
    );

    expect(report).not.toHaveProperty("verdict");
    expect(report.summary.elements.unverifiable).toBeGreaterThan(0);
    expect(report.extraction.applied).toBe(true);
    expect(report.extraction.analyzer).toBe("cbm");

    expect(report.elements.matched.map((m: any) => m.planned).sort()).toEqual([COMPONENT, DATA, FUNCTION].sort());
    // A planned TypeScript test case is compared with extraction's test-case cards (#2245): the extraction staged none for it.
    expect(report.elements.missing.map((m: any) => m.planned)).toEqual(["testing.testcasesketch.compute-node-degrees-counts-degrees"]);
    expect(report.elements.divergent).toEqual([]);
    const unverifiable = Object.fromEntries(report.elements.unverifiable.map((u: any) => [u.planned, u.reason]));
    expect(Object.keys(unverifiable).sort()).toEqual([OPERATION, REQUIREMENT].sort());
    expect(unverifiable[REQUIREMENT]).toContain("intent");
    expect(unverifiable[OPERATION]).toContain("HTTP routes");

    expect(report.relationships.matched.map((m: any) => m.planned.predicate)).toEqual(["accesses"]);
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable.map((u: any) => u.planned.predicate).sort()).toEqual(
      ["assigned-to", "realizes", "satisfies", "tests"].sort()
    );
    const assigned = report.relationships.unverifiable.find((u: any) => u.planned.predicate === "assigned-to");
    expect(assigned.reason).toContain("DEFINES_METHOD");

    expect(report.summary.elements).toMatchObject({ planned: 6, matched: 3, missing: 1, unverifiable: 2 });
    expect(report.summary.relationships).toMatchObject({ planned: 5, matched: 1, missing: 0, unverifiable: 4 });

    // Description differences (prose against the placeholder) are notes, not divergence.
    const data = report.elements.matched.find((m: any) => m.planned === DATA);
    expect(data.notes).toEqual([
      { field: "description", planned: "Per-node result of computeNodeDegrees. Exported type.", built: "Interface NodeDegree in src/utils/graphDegree.ts." },
    ]);

    // How much of the as-built side came from extraction.
    expect(report.extraction.asBuilt).toEqual({
      elements: { total: 3, byProvenance: { extracted: 3 }, fromExtraction: 3, fromCards: 3, agentAdded: 0 },
      relationships: { total: 1, betweenExtracted: 1, other: 0 },
      record: "found",
    });
    expect(report.warning).toBeUndefined();

    const text = formatVerifyReport(report);
    expect(text).toContain("Unverifiable elements");
    expect(text).toContain("As-built: 3 elements (3 extracted declared; 3 from extraction, 0 added by the agent)");
  });

  it("still reports what extraction can see and the build lacks as missing", async () => {
    await stagePlan();
    const partial = await ok(
      await changesetCreateHandler({
        name: "partial-build",
        description: "As-built extraction of the code at 9f6f50f. Staged by codebase_extract.",
        rootPath,
      })
    );
    await writeExtractionRecord(partial.id, { staged: [STAGED[1]] });
    await add({
      layer: "application",
      type: "applicationcomponent",
      name: "graph-degree",
      attributes: { type: "internal" },
      sourceFile: "src/utils/graphDegree.ts",
      sourceSymbol: "src.utils.graphDegree",
      sourceProvenance: "extracted",
    });

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "partial-build" }, rootPath }));
    expect(report).not.toHaveProperty("verdict");
    expect(report.elements.missing.map((m: any) => m.planned).sort()).toEqual([DATA, FUNCTION, "testing.testcasesketch.compute-node-degrees-counts-degrees"].sort());
    expect(report.relationships.missing.map((m: any) => m.planned.predicate)).toEqual(["accesses"]);
    expect(report.elements.unverifiable).toHaveLength(2);
  });

  it("flags plan elements copied by hand into an extracted as-built changeset", async () => {
    await stagePlan();
    await stageExtraction("as-built-with-copies");
    // The circular comparison from the walkthrough: the plan's operation added by hand.
    await add({
      layer: "api",
      type: "operation",
      name: "compute-node-degrees",
      attributes: { operationId: "computeNodeDegrees", summary: "Compute node degrees", tags: "graph" },
    });

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "as-built-with-copies" }, rootPath }));
    expect(report.extraction.asBuilt.elements.byProvenance).toEqual({ extracted: 3, none: 1 });
    expect(report.extraction.asBuilt.elements).toMatchObject({ fromExtraction: 3, agentAdded: 1 });
    expect(report.extraction.asBuilt.copiedFromPlan).toEqual([OPERATION]);
    expect(report.notes.join(" ")).toContain("did not come from extraction");
  });

  it("checks every planned change when the as-built side was not extracted", async () => {
    await stagePlan();
    await ok(await changesetCreateHandler({ name: "hand-written", rootPath }));
    await add({ layer: "application", type: "applicationfunction", name: "compute-node-degrees" });

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "hand-written" }, rootPath }));
    expect(report.extraction.applied).toBe(false);
    expect(report.elements.unverifiable).toEqual([]);
    expect(report.elements.missing.map((m: any) => m.planned)).toContain(REQUIREMENT);
    expect(report).not.toHaveProperty("verdict");
  });

  it("does not apply the rule against the base model", async () => {
    await stagePlan();
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { base: true }, rootPath }));
    expect(report.extraction.applied).toBe(false);
    expect(report.elements.unverifiable).toEqual([]);
  });

  it("says the as-built side should come from codebase_extract, not be written by hand", () => {
    const asBuilt: string = (changesetVerifyTool.inputSchema.against as any).unwrap().options.find((o: any) => o.shape).shape.changeset.description;
    expect(asBuilt).toContain("codebase_extract");
    expect(asBuilt).not.toContain("or by hand");
    expect(changesetVerifyTool.description).toContain("codebase_extract");
    expect(changesetVerifyTool.description).toContain("unverifiable");
  });
});

describe("extraction coverage, from the cbm mapping", () => {
  it("derives the observable element types from the node mapping and the Tier-0 rules", async () => {
    const coverage = (await loadExtractionCoverage("cbm"))!;
    const types = coverage.observableTypes();
    for (const t of ["api.operation", "application.applicationfunction", "application.dataobject", "testing.testcasesketch", "data-model.objectschema"]) {
      expect(types).toContain(t);
    }
    expect(types.some((t) => /^(motivation|business|product)\./.test(t))).toBe(false);
    expect(types).not.toContain("testing.testcoveragetarget");
  });

  it("decides by the element's file and symbol where the rules do", async () => {
    const coverage = (await loadExtractionCoverage("cbm"))!;
    const at = (layer: string, type: string, file: string, symbol?: string, attributes?: Record<string, unknown>) => ({
      layer,
      type,
      ...(attributes ? { attributes } : {}),
      sourceReference: { provenance: "manual" as const, locations: [{ file, ...(symbol ? { symbol } : {}) }] },
    });

    // Test cases: cards exist for Java and Python tests, not for JS/TS ones.
    expect(coverage.element(at("testing", "testcasesketch", "src/test/java/OwnerControllerTests.java", "OwnerControllerTests.testShow")).observable).toBe(true);
    // ... and for JS/TS ones: extraction's test-case cards pair with planned sketches (#2245).
    expect(coverage.element(at("testing", "testcasesketch", "src/utils/graphDegree.test.ts")).observable).toBe(true);
    // With no file of its own, the build's files decide.
    expect(coverage.element({ layer: "testing", type: "testcasesketch" }, ["src/a.test.ts", "src/a.ts"]).observable).toBe(true);
    expect(coverage.element({ layer: "testing", type: "testcasesketch" }, ["src/OwnerTests.java"]).observable).toBe(true);

    // Operations come from HTTP routes only.
    expect(coverage.element(at("api", "operation", "src/main/java/OwnerController.java", "GET /owners/{ownerId}")).observable).toBe(true);
    expect(coverage.element(at("api", "operation", "src/index.ts", "computeNodeDegrees")).observable).toBe(false);
    expect(coverage.element(at("api", "operation", "src/index.ts", "computeNodeDegrees", { http_method: "GET" })).observable).toBe(true);

    // A Tier-0 rule with a file condition: views come from route files.
    expect(coverage.element(at("ux", "view", "src/routes/home.tsx")).observable).toBe(true);
    // Observable means extraction can produce evidence for the type, not that a rule decides it (#1492). A shape rule has no file
    // condition, and DR does not say which files a component can live in (that would interpret the framework), so a view is observable anywhere.
    expect(coverage.element(at("ux", "view", "src/lib/format.ts")).observable).toBe(true);

    expect(coverage.element({ layer: "motivation", type: "goal" }).observable).toBe(false);
  });

  it("decides relationships by the edge mapping, within what each edge links", async () => {
    const coverage = (await loadExtractionCoverage("cbm"))!;
    const fn = (symbol: string) => ({
      layer: "application",
      type: "applicationfunction",
      sourceReference: { provenance: "extracted" as const, locations: [{ file: "src/x.ts", symbol }] },
    });
    const component = { layer: "application", type: "applicationcomponent" };
    const data = { layer: "application", type: "dataobject" };

    expect(coverage.relationship(fn("run"), "accesses", data).observable).toBe(true);
    expect(coverage.relationship(fn("run"), "depends-on", fn("other")).observable).toBe(true);
    // DEFINES_METHOD links a class to its methods, not a module to its functions.
    expect(coverage.relationship(component, "assigned-to", fn("OwnerController.showOwner")).observable).toBe(true);
    expect(coverage.relationship(component, "assigned-to", fn("computeNodeDegrees")).observable).toBe(false);
    // HANDLES: an operation realizes the function handling it.
    expect(coverage.relationship({ layer: "api", type: "operation" }, "realizes", fn("OwnerController.showOwner")).observable).toBe(true);
    expect(coverage.relationship(fn("run"), "satisfies", { layer: "motivation", type: "requirement" }).observable).toBe(false);
  });
});

describe("changeset_verify review fixes (PR 1057)", () => {
  const EXISTING = "application.applicationfunction.existing-fn";
  const GET_OWNER = "api.operation.get-owner";
  const LIST_OWNERS = "api.operation.list-owners";

  /** A bootstrapped base: code elements from an earlier extraction. */
  async function extractedBase(): Promise<void> {
    await add({
      layer: "application",
      type: "applicationfunction",
      name: "existing-fn",
      description: "Loads owners.",
      sourceFile: "src/main/java/OwnerRepository.java",
      sourceSymbol: "OwnerRepository.load",
      sourceProvenance: "extracted",
    });
    for (const [name, path] of [
      ["get-owner", "/owners/{ownerId}"],
      ["list-owners", "/owners"],
    ]) {
      await add({
        layer: "api",
        type: "operation",
        name,
        attributes: { operationId: name, summary: `GET ${path}`, tags: "owners", http_method: "GET", http_path: path },
        sourceFile: "src/main/java/OwnerController.java",
        sourceSymbol: `GET ${path}`,
        sourceProvenance: "extracted",
      });
    }
  }

  it("bug: a hand-written as-built changeset that updates an extracted base element is not extraction output", async () => {
    await extractedBase();
    await stagePlan();
    await ok(await changesetCreateHandler({ name: "hand-built", rootPath }));
    await ok(await modelUpdateHandler({ id: EXISTING, description: "Loads owners, cached.", rootPath } as any));

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "hand-built" }, rootPath }));
    expect(report.extraction.applied).toBe(false);
    expect(report.extraction.asBuilt.elements.byProvenance).toEqual({ sourceUnchanged: 1 });
    expect(report.extraction.asBuilt.record).toBe("not-found");
    expect(report.elements.unverifiable).toEqual([]);
    expect(report.relationships.unverifiable).toEqual([]);
    expect(report.elements.missing.map((m: any) => m.planned).sort()).toEqual(
      [COMPONENT, DATA, FUNCTION, OPERATION, REQUIREMENT, TEST_CASE].sort()
    );
    // The planned tests link is for the agent to check, not missing (#1413).
    expect(report.relationships.missing).toHaveLength(4);
    expect(report.relationships.testsToCheck).toHaveLength(1);
    expect(report).not.toHaveProperty("verdict");
  });

  it("risk 5: planned updates to fields extraction never writes are unverifiable, per field; code fields still count", async () => {
    await extractedBase();
    await ok(await changesetCreateHandler({ name: "touch-ups", rootPath }));
    await ok(await modelUpdateHandler({ id: EXISTING, description: "Loads owners, cached.", rootPath } as any));
    await ok(await modelUpdateHandler({ id: GET_OWNER, attributePatch: { deprecated: true }, rootPath } as any));
    await ok(await modelUpdateHandler({ id: LIST_OWNERS, attributePatch: { http_path: "/owners/all" }, rootPath } as any));
    await ok(await changesetDeactivateHandler({ rootPath }));
    await stageExtraction("touch-ups-as-built");

    const report = await ok(
      await changesetVerifyHandler({ detail: "full", changeset: "touch-ups", against: { changeset: "touch-ups-as-built" }, rootPath })
    );
    expect(report.extraction.applied).toBe(true);
    const unverifiable = Object.fromEntries(report.elements.unverifiable.map((u: any) => [u.planned, u.fields.map((f: any) => f.field)]));
    expect(unverifiable).toEqual({ [EXISTING]: ["description"], [GET_OWNER]: ["attributes.deprecated"] });
    // A method and path are code facts extraction writes: an update the build lacks is missing.
    expect(report.elements.missing.map((m: any) => m.planned)).toEqual([LIST_OWNERS]);

    // Against the base, the same rule on request (a landed extraction), and not without it.
    const landed = await ok(await changesetVerifyHandler({ detail: "full", changeset: "touch-ups", against: { base: true, extracted: true }, rootPath }));
    expect(landed.extraction.applied).toBe(true);
    expect(landed.elements.unverifiable.map((u: any) => u.planned).sort()).toEqual([EXISTING, GET_OWNER].sort());
    expect(landed.elements.missing.map((m: any) => m.planned)).toEqual([LIST_OWNERS]);
    const plain = await ok(await changesetVerifyHandler({ detail: "full", changeset: "touch-ups", against: { base: true }, rootPath }));
    expect(plain.extraction.applied).toBe(false);
    expect(plain.elements.missing).toHaveLength(3);

    const refused = await changesetVerifyHandler({
      changeset: "touch-ups",
      against: { changeset: "touch-ups-as-built", extracted: true },
      rootPath,
    } as any);
    expect(refused.isError).toBe(true);
  });

  it("a name-only update of an existing element is unverifiable, not missing, since extraction never writes names (#2112)", async () => {
    await extractedBase();
    await ok(await changesetCreateHandler({ name: "rename-plan", rootPath }));
    await ok(await modelUpdateHandler({ id: EXISTING, name: "Owner loader", rootPath } as any));
    await ok(await changesetDeactivateHandler({ rootPath }));
    await stageExtraction("rename-as-built");

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "rename-plan", against: { changeset: "rename-as-built" }, rootPath }));
    expect(report.elements.missing.map((m: any) => m.planned)).not.toContain(EXISTING);
    const entry = report.elements.unverifiable.find((u: any) => u.planned === EXISTING);
    expect(entry.reason).toContain("extraction doesn't write name");
    expect(entry.fields.map((f: any) => f.field)).toEqual(["name"]);
  });

  it("risk 5: a planned attribute extraction doesn't fill, absent from an extracted add, is unverifiable, not divergent", async () => {
    await ok(await changesetCreateHandler({ name: "plan-attrs", rootPath }));
    await add({
      layer: "application",
      type: "applicationcomponent",
      name: "graph-degree",
      attributes: { type: "internal", documentation: "Degree helpers." },
      sourceFile: "src/utils/graphDegree.ts",
      sourceProvenance: "manual",
    });
    await ok(await changesetDeactivateHandler({ rootPath }));
    await stageExtraction("attrs-as-built");

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "plan-attrs", against: { changeset: "attrs-as-built" }, rootPath }));
    // The build's other extracted elements are unplanned; the component itself matches.
    expect(report.elements.divergent).toEqual([]);
    const match = report.elements.matched.find((m: any) => m.planned === COMPONENT);
    expect(match.unverifiableFields).toEqual([{ field: "attributes.documentation", planned: "Degree helpers.", built: null }]);
  });
});

describe("extraction coverage review fixes (PR 1057)", () => {
  it("risk 3: bounds edges as extraction does, by from/to types and the catalog, not dr_pattern layers", async () => {
    const coverage = (await loadExtractionCoverage("cbm"))!;
    const fn = (symbol: string) => ({
      layer: "application",
      type: "applicationfunction",
      sourceReference: { provenance: "extracted" as const, locations: [{ file: "src/x.tsx", symbol }] },
    });
    // CALLS from a UI action component to a function: extraction stages it as triggers.
    expect(coverage.relationship({ layer: "ux", type: "actioncomponent" }, "triggers", fn("save")).observable).toBe(true);
    // DEPLOYS links infrastructure resources, which never become elements: no component assigned-to from it.
    expect(
      coverage.relationship({ layer: "application", type: "applicationcomponent" }, "assigned-to", fn("computeNodeDegrees")).observable
    ).toBe(false);
  });

  it("risk 4: an operation is a re-export only on evidence: a barrel file", async () => {
    const coverage = (await loadExtractionCoverage("cbm"))!;
    const op = (file: string, symbol: string) => ({
      layer: "api",
      type: "operation",
      sourceReference: { provenance: "manual" as const, locations: [{ file, symbol }] },
    });
    expect(coverage.element(op("src/main/java/OwnerController.java", "OwnerController.showVisits")).observable).toBe(true);
    expect(coverage.element(op("app/api/routes/items.py", "read_items")).observable).toBe(true);
    expect(coverage.element(op("src/index.ts", "computeNodeDegrees")).observable).toBe(false);
    expect(coverage.element(op("pkg/__init__.py", "compute")).observable).toBe(false);
    expect(coverage.element(op("src/index.ts", "GET /health")).observable).toBe(true);
  });

  it("risk 5: knows which fields extraction writes", async () => {
    const coverage = (await loadExtractionCoverage("cbm"))!;
    const op = { layer: "api", type: "operation" };
    expect(coverage.field(op, "attributes.http_path")).toBe(true);
    expect(coverage.field(op, "attributes.operationId")).toBe(true);
    expect(coverage.field(op, "attributes.deprecated")).toBe(false);
    expect(coverage.field(op, "description")).toBe(false);
    expect(coverage.field(op, "name")).toBe(true);
    // An update of an element the model has: extraction never writes its name or type (#2112).
    expect(coverage.field({ ...op, op: "update" }, "name")).toBe(false);
    expect(coverage.field({ ...op, op: "update" }, "type")).toBe(false);
    expect(coverage.field({ ...op, op: "add" }, "name")).toBe(true);
    expect(coverage.field({ ...op, op: "update" }, "attributes.http_path")).toBe(true);
  });
});

describe("changeset_verify fix wave 3 (FINDINGS-ROUND2.md)", () => {
  const PLAN_FUNCTION = "application.applicationfunction.graph-node-degree-computation";
  const TARGET = "testing.testcoveragetarget.graph-degree-utilities";
  const TEST_FILE = "src/utils/graphDegree.test.ts";
  /** The cards of the run: the function, and the test module hinted as a component. */
  const CARDS: RecordEntry[] = [
    { file: GRAPH_DEGREE, symbol: "computeNodeDegrees", label: "Function", name: "computeNodeDegrees", candidates: [], hint: "application.applicationfunction" },
    { file: TEST_FILE, symbol: "src.utils.graphDegree.test", label: "Module", candidates: [], hint: "application.applicationcomponent" },
  ];

  async function stageShapedPlan(): Promise<void> {
    await ok(await changesetCreateHandler({ name: "graph-degree-plan", rootPath }));
    await add({ layer: "application", type: "applicationfunction", name: "graph-node-degree-computation", description: "Degrees per node." });
    await add({ layer: "testing", type: "testcoveragetarget", name: "graph-degree-utilities", attributes: { targetType: "integration-flow", priority: "medium" } });
    await ok(await changesetDeactivateHandler({ rootPath }));
  }

  async function createAsBuilt(name: string): Promise<string> {
    const created = await ok(
      await changesetCreateHandler({ name, description: "As-built extraction of the code at 57168fb. Staged by codebase_extract.", rootPath })
    );
    return created.id;
  }

  it("bug 3: an element marked extracted that extraction didn't stage counts as agent-added, and warns", async () => {
    await stageShapedPlan();
    const id = await createAsBuilt("shaped-as-built");
    await writeExtractionRecord(id, { cards: CARDS });
    // The round-2 build turn: the function named after the plan, and a test target extraction never makes.
    await add({
      layer: "application",
      type: "applicationfunction",
      name: "graph-node-degree-computation",
      sourceFile: GRAPH_DEGREE,
      sourceSymbol: "computeNodeDegrees",
      sourceProvenance: "extracted",
    });
    await add({
      layer: "testing",
      type: "testcoveragetarget",
      name: "graph-degree-utilities",
      attributes: { targetType: "integration-flow", priority: "medium" },
      sourceFile: TEST_FILE,
      sourceProvenance: "extracted",
    });

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "graph-degree-plan", against: { changeset: "shaped-as-built" }, rootPath }));
    const share = report.extraction.asBuilt;
    expect(share.elements).toEqual({ total: 2, byProvenance: { extracted: 2 }, fromExtraction: 0, agentAdded: 2 });
    const why = Object.fromEntries(share.agentAdded.map((a: any) => [a.id, a]));
    expect(why[PLAN_FUNCTION]).toMatchObject({ declared: "extracted", reason: "named after the plan's element, not after its card" });
    expect(why[TARGET]).toMatchObject({
      declared: "extracted",
      reason: "extraction can't produce it: the cbm mapping produces no testing.testcoveragetarget elements",
    });
    expect([...share.copiedFromPlan].sort()).toEqual([PLAN_FUNCTION, TARGET].sort());

    expect(report.warning).toContain("2 of the 2 as-built elements were not staged by extraction");
    expect(report.warning).toContain("Extraction's blind spots were still applied");
    expect(report.notes.join(" ")).toContain("rest on elements extraction didn't stage (builtByAgent)");
    expect(report.elements.matched.length).toBeGreaterThan(0);
    expect(report.elements.matched.every((m: any) => m.builtByAgent === true)).toBe(true);
    expect(formatVerifyReport(report)).toContain("Warning: 2 of the 2 as-built elements");
  });

  it("asks for no re-extract of a copied element whose type extraction can't produce (#2727)", async () => {
    await stageShapedPlan();
    const id = await createAsBuilt("hand-added-target");
    await writeExtractionRecord(id, { cards: CARDS });
    // No mapping or rule produces a coverage target: it gets into the as-built side by hand, under the plan's name.
    await add({
      layer: "testing",
      type: "testcoveragetarget",
      name: "graph-degree-utilities",
      attributes: { targetType: "integration-flow", priority: "medium" },
      sourceFile: TEST_FILE,
      sourceProvenance: "extracted",
    });
    const copiedNote = async () => {
      const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "graph-degree-plan", against: { changeset: "hand-added-target" }, rootPath }));
      expect(report.extraction.asBuilt.copiedFromPlan).toContain(TARGET);
      return report.notes.find((n: string) => n.includes("share an id with the plan's adds"));
    };
    const only = await copiedNote();
    expect(only).toContain(`Extraction can't produce ${TARGET}`);
    expect(only).toContain("confirm it in the code");
    expect(only).not.toContain("extract again with codebase_extract");

    // Beside one it can produce, the re-extract is asked for that one alone.
    await add({ layer: "application", type: "applicationfunction", name: "graph-node-degree-computation" });
    const mixed = await copiedNote();
    expect(mixed).toContain(`For ${PLAN_FUNCTION}: if copied from the plan`);
    expect(mixed).toContain("extract again with codebase_extract");
    expect(mixed).toContain(`Extraction can't produce ${TARGET}`);
  });

  it("asks for no re-extract of a copied element whose file extraction makes no cards from (#2727)", async () => {
    await stageShapedPlan();
    const id = await createAsBuilt("hand-added-workflow");
    await writeExtractionRecord(id, { cards: CARDS });
    await mkdir(join(rootPath, ".github", "workflows"), { recursive: true });
    await writeFile(join(rootPath, ".github", "workflows", "ci.yml"), "name: ci\n");
    // A type extraction produces, but not from this file.
    await add({ layer: "application", type: "applicationfunction", name: "graph-node-degree-computation", sourceFile: ".github/workflows/ci.yml", sourceProvenance: "extracted" });
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "graph-degree-plan", against: { changeset: "hand-added-workflow" }, rootPath }));
    const note = report.notes.find((n: string) => n.includes("share an id with the plan's adds"));
    expect(note).toContain(`Extraction can't produce ${PLAN_FUNCTION}`);
    expect(note).not.toContain("extract again with codebase_extract");
  });

  it("bug 3: an element staged from a card and named after it counts as extracted", async () => {
    await stageShapedPlan();
    const id = await createAsBuilt("honest-as-built");
    await writeExtractionRecord(id, {
      cards: [...CARDS, { file: GRAPH_DEGREE, symbol: "findIsolatedNodes", candidates: ["application.applicationfunction"] }],
      staged: [{ id: DATA, file: GRAPH_DEGREE, symbol: "NodeDegree", label: "Interface" }],
    });
    await add({ layer: "application", type: "applicationfunction", name: "computeNodeDegrees", sourceFile: GRAPH_DEGREE, sourceSymbol: "computeNodeDegrees", sourceProvenance: "extracted" });
    await add({ layer: "application", type: "dataobject", name: "node-degree", sourceFile: GRAPH_DEGREE, sourceSymbol: "NodeDegree", sourceProvenance: "extracted" });
    // A card's symbol given a type the card doesn't allow does not count.
    await add({ layer: "application", type: "dataobject", name: "find-isolated-nodes", sourceFile: GRAPH_DEGREE, sourceSymbol: "findIsolatedNodes", sourceProvenance: "extracted" });

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "graph-degree-plan", against: { changeset: "honest-as-built" }, rootPath }));
    const share = report.extraction.asBuilt;
    expect(share.elements).toMatchObject({ total: 3, fromExtraction: 2, agentAdded: 1 });
    expect(share.agentAdded).toEqual([
      { id: "application.dataobject.find-isolated-nodes", declared: "extracted", reason: "its card allows application.applicationfunction, not application.dataobject" },
    ]);
    expect(share.copiedFromPlan).toBeUndefined();
    expect(report.warning).toBeUndefined();
  });

  it("an add declared extracted with its own file and symbol is not called hand-added, and is listed to confirm (#1324)", async () => {
    await stageShapedPlan();
    const id = await createAsBuilt("declared-as-built");
    // No card, no staged entry: extraction missed the symbol; the agent read it from the code.
    await writeExtractionRecord(id, { cards: CARDS });
    await mkdir(join(rootPath, "src", "utils"), { recursive: true });
    await writeFile(join(rootPath, GRAPH_DEGREE), "export function findOrphanNodes() {}\n");
    await add({ layer: "application", type: "applicationfunction", name: "findOrphanNodes", sourceFile: GRAPH_DEGREE, sourceSymbol: "findOrphanNodes", sourceProvenance: "extracted" });

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "graph-degree-plan", against: { changeset: "declared-as-built" }, rootPath }));
    const share = report.extraction.asBuilt;
    expect(share.agentAdded).toBeUndefined();
    expect(share.declaredExtracted).toEqual(["application.applicationfunction.find-orphan-nodes"]);
    expect(report.notes.join(" ")).toContain("staged by the agent with provenance extracted");
    // A symbol the file doesn't hold (made up) stays the agent's.
    await add({ layer: "application", type: "applicationfunction", name: "madeUp", sourceFile: GRAPH_DEGREE, sourceSymbol: "madeUp", sourceProvenance: "extracted" });
    const made = await ok(await changesetVerifyHandler({ detail: "full", changeset: "graph-degree-plan", against: { changeset: "declared-as-built" }, rootPath }));
    expect(made.extraction.asBuilt.agentAdded.map((a: any) => a.id)).toEqual(["application.applicationfunction.made-up"]);
    // Without a source symbol it stays the agent's.
    await add({ layer: "application", type: "applicationfunction", name: "noSymbol", sourceFile: GRAPH_DEGREE, sourceProvenance: "extracted" });
    const again = await ok(await changesetVerifyHandler({ detail: "full", changeset: "graph-degree-plan", against: { changeset: "declared-as-built" }, rootPath }));
    expect(again.extraction.asBuilt.agentAdded.map((a: any) => a.id)).toEqual(["application.applicationfunction.made-up", "application.applicationfunction.no-symbol"]);
  });

  it("#2393: an element named like the plan's, with a symbol the plan didn't name that the file holds, is read from the code", async () => {
    await stageShapedPlan();
    const id = await createAsBuilt("read-from-code");
    // Extraction offered no card for the symbol: the agent read it from the code.
    await writeExtractionRecord(id, { cards: [] });
    await mkdir(join(rootPath, "src", "utils"), { recursive: true });
    await writeFile(join(rootPath, GRAPH_DEGREE), "export function computeNodeDegrees() {}\n");
    await add({
      layer: "application",
      type: "applicationfunction",
      name: "graph-node-degree-computation",
      sourceFile: GRAPH_DEGREE,
      sourceSymbol: "computeNodeDegrees",
      sourceProvenance: "extracted",
    });
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "graph-degree-plan", against: { changeset: "read-from-code" }, rootPath }));
    const share = report.extraction.asBuilt;
    expect(share.agentAdded).toBeUndefined();
    expect(share.declaredExtracted).toEqual([PLAN_FUNCTION]);
    expect(report.warning).toBeUndefined();
  });

  it("bug 3: a staged id the plan also adds still has to be named after its symbol", async () => {
    await stageShapedPlan();
    const id = await createAsBuilt("staged-plan-named");
    // The record lists the element (as a re-run records what was staged from a card), but its name is the plan's.
    await writeExtractionRecord(id, { staged: [{ id: PLAN_FUNCTION, file: GRAPH_DEGREE, symbol: "computeNodeDegrees", label: "Function" }] });
    await add({
      layer: "application",
      type: "applicationfunction",
      name: "graph-node-degree-computation",
      sourceFile: GRAPH_DEGREE,
      sourceSymbol: "computeNodeDegrees",
      sourceProvenance: "extracted",
    });

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "graph-degree-plan", against: { changeset: "staged-plan-named" }, rootPath }));
    expect(report.extraction.asBuilt.agentAdded).toEqual([
      { id: PLAN_FUNCTION, declared: "extracted", reason: "named after the plan's element, not after the symbol extraction staged it from" },
    ]);
    expect(report.extraction.asBuilt.copiedFromPlan).toEqual([PLAN_FUNCTION]);
  });

  it("#2243: an element a decide staged from a card is extraction's, though the plan holds the same id", async () => {
    await stageShapedPlan();
    const id = await createAsBuilt("decided-plan-named");
    await writeExtractionRecord(id, { staged: [{ id: PLAN_FUNCTION, file: GRAPH_DEGREE, symbol: "computeNodeDegrees", label: "Function", origin: { by: "agent" } }] });
    await add({
      layer: "application",
      type: "applicationfunction",
      name: "graph-node-degree-computation",
      sourceFile: GRAPH_DEGREE,
      sourceSymbol: "computeNodeDegrees",
      sourceProvenance: "extracted",
    });
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "graph-degree-plan", against: { changeset: "decided-plan-named" }, rootPath }));
    expect(report.extraction.asBuilt.agentAdded).toBeUndefined();
    expect(report.extraction.asBuilt.copiedFromPlan).toBeUndefined();
    expect(report.extraction.asBuilt.elements.fromExtraction).toBe(1);
  });

  it("#2388: an element a decide staged from a card is extraction's when the mapping can't produce its type", async () => {
    await stageShapedPlan();
    const target = "testing.testcoveragetarget.node-degree-coverage";
    const fields = {
      layer: "testing",
      type: "testcoveragetarget",
      name: "node-degree-coverage",
      attributes: { targetType: "library" },
      sourceFile: GRAPH_DEGREE,
      sourceSymbol: "computeNodeDegrees",
      sourceProvenance: "extracted",
    };
    ok(await changesetActivateHandler({ changeset: "graph-degree-plan", rootPath }));
    ok(await modelAddHandler({ ...fields, rootPath } as any));
    ok(await changesetDeactivateHandler({ rootPath }));
    const id = await createAsBuilt("decided-coverage-target");
    await writeExtractionRecord(id, { staged: [{ id: target, file: GRAPH_DEGREE, symbol: "computeNodeDegrees", label: "Function", origin: { by: "agent" } }] });
    await add(fields);
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "graph-degree-plan", against: { changeset: "decided-coverage-target" }, rootPath }));
    expect(report.extraction.asBuilt.agentAdded).toBeUndefined();
    expect(report.extraction.asBuilt.copiedFromPlan).toBeUndefined();
    expect(report.extraction.asBuilt.elements.fromExtraction).toBe(1);
  });

  it("#2174: with no plan named and the as-built changeset active, the plan it verifies is used", async () => {
    await stageShapedPlan();
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    const plan = (await manager.load("graph-degree-plan"))!;
    const id = await createAsBuilt("verifying-as-built");
    await writeExtractionRecord(id, { cards: CARDS });
    await manager.declarePurpose("verifying-as-built", { purpose: "verification", verifies: plan.id });
    // createAsBuilt left the as-built changeset active.
    const report = await ok(await changesetVerifyHandler({ against: { changeset: "verifying-as-built" }, rootPath }));
    expect(report.plannedChangeset.name).toBe("graph-degree-plan");
    expect(report.notes[0]).toContain("verifies, 'graph-degree-plan'");
    expect(report.notes.join(" ")).not.toContain("same changeset");
  });

  it("#2174: with no plan to default to, the as-built changeset is not compared with itself", async () => {
    await stageShapedPlan();
    const id = await createAsBuilt("no-plan-as-built");
    await writeExtractionRecord(id, { cards: CARDS });
    const result = await changesetVerifyHandler({ against: { changeset: "no-plan-as-built" }, rootPath });
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("compared with itself");
  });

  it("#2488: against names the as-built record and changeset the plan, with the plan active or not", async () => {
    await stageShapedPlan();
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    const plan = (await manager.load("graph-degree-plan"))!;
    const id = await createAsBuilt("both-ways-as-built");
    await writeExtractionRecord(id, { cards: CARDS });
    await manager.declarePurpose("both-ways-as-built", { purpose: "verification", verifies: plan.id });
    // The as-built record is active: against alone reads the plan it verifies, never the record as the plan.
    const fromRecord = await ok(await changesetVerifyHandler({ against: "both-ways-as-built", rootPath }));
    expect(fromRecord.plannedChangeset.name).toBe("graph-degree-plan");
    // The plan is active: the same call reads the same way.
    await manager.setActive(plan.id);
    const fromPlan = await ok(await changesetVerifyHandler({ against: "both-ways-as-built", rootPath }));
    expect(fromPlan.plannedChangeset.name).toBe("graph-degree-plan");
    expect(fromPlan.summary).toEqual(fromRecord.summary);
  });

  it("#2488: an active as-built record whose plan can't be found is refused with the call that names the plan", async () => {
    await stageShapedPlan();
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    const id = await createAsBuilt("orphan-as-built");
    await writeExtractionRecord(id, { cards: CARDS });
    await manager.declarePurpose("orphan-as-built", { purpose: "verification", verifies: "changeset-that-is-gone" });
    const result = await changesetVerifyHandler({ against: "orphan-as-built", rootPath });
    expect(result.isError).toBe(true);
    const { error, suggestions } = JSON.parse((result.content[0] as any).text);
    expect(error).toContain("changeset-that-is-gone");
    expect(suggestions.join("\n")).toContain('"changeset":"<the plan>","against":"orphan-as-built"');
  });

  it("#2488: with nothing active, against alone reads the plan the record verifies", async () => {
    await stageShapedPlan();
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    const plan = (await manager.load("graph-degree-plan"))!;
    const id = await createAsBuilt("nothing-active-as-built");
    await writeExtractionRecord(id, { cards: CARDS });
    await manager.declarePurpose("nothing-active-as-built", { purpose: "verification", verifies: plan.id });
    await manager.clearActive();
    const report = await ok(await changesetVerifyHandler({ against: "nothing-active-as-built", rootPath }));
    expect(report.plannedChangeset.name).toBe("graph-degree-plan");
    expect(report.notes[0]).toContain("none is active");
  });

  it("#2488: an active plan other than the one the record verifies is the plan, and the notes say so", async () => {
    await stageShapedPlan();
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    const plan = (await manager.load("graph-degree-plan"))!;
    const id = await createAsBuilt("other-plan-as-built");
    await writeExtractionRecord(id, { cards: CARDS });
    await manager.declarePurpose("other-plan-as-built", { purpose: "verification", verifies: plan.id });
    const other = await manager.create("some-other-plan", "A different plan");
    await manager.setActive(other.id);
    const report = await ok(await changesetVerifyHandler({ against: "other-plan-as-built", rootPath }));
    expect(report.plannedChangeset.name).toBe("some-other-plan");
    expect(report.notes[0]).toContain("though 'other-plan-as-built' records a build of");
  });

  it("#2488: against the base with the as-built record active reads the plan it verifies, not the record", async () => {
    await stageShapedPlan();
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    const plan = (await manager.load("graph-degree-plan"))!;
    const id = await createAsBuilt("base-as-built");
    await writeExtractionRecord(id, { cards: CARDS });
    await manager.declarePurpose("base-as-built", { purpose: "verification", verifies: plan.id });
    const report = await ok(await changesetVerifyHandler({ against: { base: true }, rootPath }));
    expect(report.plannedChangeset.name).toBe("graph-degree-plan");
  });

  it("#2488: the adopt tools read against the same way: a record named as the plan is refused, the active record's plan is used", async () => {
    await stageShapedPlan();
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    const plan = (await manager.load("graph-degree-plan"))!;
    const id = await createAsBuilt("adopt-as-built");
    await writeExtractionRecord(id, { cards: CARDS });
    await manager.declarePurpose("adopt-as-built", { purpose: "verification", verifies: plan.id });
    for (const handler of [changesetAdoptSourceReferencesHandler, changesetAdoptUnplannedHandler] as const) {
      const swapped = await (handler as any)({ changeset: "adopt-as-built", against: "graph-degree-plan", rootPath });
      expect(swapped.isError).toBe(true);
      expect((swapped.content[0] as any).text).toContain("the wrong way round");
    }
    // The record is active and no plan is named: the plan it verifies is the one adopted into.
    const adopted = await (changesetAdoptUnplannedHandler as any)({ against: "adopt-as-built", rootPath });
    expect(adopted.isError).not.toBe(true);
    expect(JSON.parse((adopted.content[0] as any).text).plannedChangeset.name).toBe("graph-degree-plan");
  });

  it("#2488: a record named as both the changeset and against is refused", async () => {
    await stageShapedPlan();
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    const plan = (await manager.load("graph-degree-plan"))!;
    const id = await createAsBuilt("self-as-built");
    await writeExtractionRecord(id, { cards: CARDS });
    await manager.declarePurpose("self-as-built", { purpose: "verification", verifies: plan.id });
    const result = await changesetVerifyHandler({ changeset: "self-as-built", against: "self-as-built", rootPath });
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("compared with itself");
  });

  it("#2488: a record named as the plan beside a plan named as against is refused, never swapped", async () => {
    await stageShapedPlan();
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    const plan = (await manager.load("graph-degree-plan"))!;
    const id = await createAsBuilt("swapped-as-built");
    await writeExtractionRecord(id, { cards: CARDS });
    await manager.declarePurpose("swapped-as-built", { purpose: "verification", verifies: plan.id });
    const result = await changesetVerifyHandler({ changeset: "swapped-as-built", against: "graph-degree-plan", rootPath });
    expect(result.isError).toBe(true);
    const { error, suggestions } = JSON.parse((result.content[0] as any).text);
    expect(error).toContain("the wrong way round");
    expect(suggestions.join("\n")).toContain(`"changeset":"${plan.id}","against":"swapped-as-built"`);
  });

  it("#2176: against the base, a committed plan reads low confidence and counts what matched itself", async () => {
    await stageShapedPlan();
    await ok(await changesetCommitHandler({ changeset: "graph-degree-plan", rootPath }));
    const report = await ok(await changesetVerifyHandler({ changeset: "graph-degree-plan", against: { base: true }, rootPath }));
    expect(report.confidence.level).toBe("low");
    expect(report.confidence.because.join(" ")).toContain("the plan itself");
    expect(report.alreadyInBase).toMatchObject({ planCommitted: true, selfComparison: true });
    expect(report.alreadyInBase.elements).toBeGreaterThan(0);
  });

  it("#2418: a landed plan against its recorded as-built says the record holds nothing to compare, and names the call that checks the plan now", async () => {
    await stageShapedPlan();
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    const plan = (await manager.load("graph-degree-plan"))!;
    const id = await createAsBuilt("landing-as-built");
    await writeExtractionRecord(id, { cards: CARDS });
    await add({ layer: "application", type: "applicationfunction", name: "graph-node-degree-computation", sourceFile: GRAPH_DEGREE, sourceSymbol: "computeNodeDegrees", sourceProvenance: "extracted" });
    await manager.declarePurpose("landing-as-built", { purpose: "verification", verifies: plan.id });
    await ok(await changesetCommitHandler({ changeset: "graph-degree-plan", rootPath }));
    const report = await ok(await changesetVerifyHandler({ changeset: "graph-degree-plan", against: { changeset: "landing-as-built" }, rootPath }));
    const notes = report.notes.join(" ");
    expect(notes).toContain("holds nothing to compare");
    expect(notes).toContain("against: {code: true}");
    expect(notes).toContain("codebase_index");
    expect(report.confidence.level).toBe("low");
  });

  it("#2175: an element sourced to a file the range changed that neither record touches is listed to check", async () => {
    await stageShapedPlan();
    // A modelled element the plan never touches, sourced to a file the build changes.
    await ok(await changesetCreateHandler({ name: "untouched-element", rootPath }));
    await add({ layer: "application", type: "applicationfunction", name: "orthogonal-layout", description: "Old.", sourceFile: "src/utils/layout.ts", sourceSymbol: "layout", sourceProvenance: "manual" });
    await ok(await changesetCommitHandler({ changeset: "untouched-element", rootPath }));
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: rootPath, stdout: "pipe", stderr: "pipe" });
    git("init", "-q");
    git("-c", "user.email=t@t", "-c", "user.name=t", "add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base");
    await mkdir(join(rootPath, "src", "utils"), { recursive: true });
    await writeFile(join(rootPath, "src/utils/layout.ts"), "export function layout() {}\n");
    await writeFile(join(rootPath, "src/utils/orphan.ts"), "export const x = 1;\n");
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    const plan = (await manager.load("graph-degree-plan"))!;
    const id = await createAsBuilt("range-as-built");
    await writeExtractionRecord(id, { cards: CARDS });
    await manager.declarePurpose("range-as-built", { purpose: "verification", verifies: plan.id, scope: { since: "HEAD" } });
    const report = await ok(await changesetVerifyHandler({ changeset: "graph-degree-plan", against: { changeset: "range-as-built" }, rootPath }));
    // A file new in the range changed whole, so its element is a changed lead (#2605).
    expect(report.onChangedFiles).toMatchObject({ total: 1, changed: 1, unplaced: 0, unchanged: 0 });
    expect(report.onChangedFiles.first).toEqual([{ id: "application.applicationfunction.orthogonal-layout", files: ["src/utils/layout.ts"], reading: "changed" }]);
    expect(report.notes.join(" ")).toContain("leads to check, not drift and not missing");
    // #2389: a changed file no element references is a lead too.
    expect(report.unreferencedChangedFiles).toMatchObject({ total: 1, new: 1, changed: 0 });
    expect(report.unreferencedChangedFiles.first).toEqual([{ file: "src/utils/orphan.ts", reading: "new" }]);
    expect(report.notes.join(" ")).toContain("named by no element's source reference");
  });

  describe("#2605: onChangedFiles reads each lead against the lines the range changed", () => {
    const LAYOUT = "src/utils/layout.ts";
    const BASE_TEXT = ["export function layout() {", "  return 1;", "}", "", "export function other() {", "  return 2;", "}", ""].join("\n");
    /** The graph's symbols for the file at those lines, as the analyzer's symbolLines gives them. */
    const symbols = new Map([
      [
        LAYOUT,
        [
          { qualifiedName: "p.src.utils.layout.layout", name: "layout", start: 1, end: 3 },
          { qualifiedName: "p.src.utils.layout.other", name: "other", start: 5, end: 7 },
        ],
      ],
    ]);

    /** A committed file with four elements sourced to it, then an edit inside `layout` only; the plan and as-built are staged as the #2175 test does. */
    async function rangeOverEdit() {
      await stageShapedPlan();
      await ok(await changesetCreateHandler({ name: "untouched-elements", rootPath }));
      await add({ layer: "application", type: "applicationfunction", name: "layout-fn", description: "Lays out.", sourceFile: LAYOUT, sourceSymbol: "layout", sourceProvenance: "manual" });
      await add({ layer: "application", type: "applicationfunction", name: "other-fn", description: "Other.", sourceFile: LAYOUT, sourceSymbol: "other", sourceProvenance: "manual" });
      await add({ layer: "application", type: "applicationfunction", name: "layout-module", description: "The module.", sourceFile: LAYOUT, sourceProvenance: "manual" });
      await add({ layer: "application", type: "applicationfunction", name: "gone-fn", description: "Not in the graph.", sourceFile: LAYOUT, sourceSymbol: "gone", sourceProvenance: "manual" });
      await ok(await changesetCommitHandler({ changeset: "untouched-elements", rootPath }));
      await mkdir(join(rootPath, "src", "utils"), { recursive: true });
      await writeFile(join(rootPath, LAYOUT), BASE_TEXT);
      const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: rootPath, stdout: "pipe", stderr: "pipe" });
      git("init", "-q");
      git("-c", "user.email=t@t", "-c", "user.name=t", "add", "-A");
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base");
      // The edit: line 2, inside layout.
      await writeFile(join(rootPath, LAYOUT), BASE_TEXT.replace("return 1;", "return 11;"));
      const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
      const plan = (await manager.load("graph-degree-plan"))!;
      const id = await createAsBuilt("range-as-built");
      await writeExtractionRecord(id, { cards: CARDS });
      await manager.declarePurpose("range-as-built", { purpose: "verification", verifies: plan.id, scope: { since: "HEAD" } });
      const model = await Model.load(rootPath);
      const verifyManager = new StagingAreaManager(model.rootPath, model);
      return { model, planned: (await verifyManager.load("graph-degree-plan"))!, asBuilt: (await verifyManager.load("range-as-built"))! };
    }

    it("puts the elements whose symbol holds a changed line, or that name the whole file, first, and counts the rest", async () => {
      const { model, planned, asBuilt } = await rangeOverEdit();
      const report = await verifyChangesetInModel(model, { planned, against: { changeset: asBuilt }, symbolLines: async () => symbols });
      expect(report.onChangedFiles!.map((l) => [l.id.split(".").pop(), l.reading])).toEqual([
        ["layout-fn", "changed"],
        ["layout-module", "changed"],
        ["gone-fn", "unplaced"],
        ["other-fn", "unchanged"],
      ]);
      expect(report.onChangedFiles![0].symbols).toEqual(["layout"]);
      const compact = compactVerifyReport(report, { callArgs: { changeset: "graph-degree-plan", against: { changeset: "range-as-built" } } }) as CompactVerifyReport;
      expect(compact.onChangedFiles).toMatchObject({ total: 4, changed: 2, unplaced: 1, unchanged: 1 });
      // The unchanged one is not in the header's first, and the exact call lists every one.
      expect(compact.onChangedFiles!.first.map((l) => l.reading)).toEqual(["changed", "changed", "unplaced"]);
      expect(compact.onChangedFiles!.next).toBe('changeset_verify {"changeset":"graph-degree-plan","against":{"changeset":"range-as-built"},"sections":["onChangedFiles"]}');
      const section = compactVerifyReport(report, { sections: ["onChangedFiles"], callArgs: {} }) as VerifySectionsReport;
      expect(section.changedFileLeads!.leads).toHaveLength(4);
      expect(section.changedFileLeads!.leads.at(-1)).toMatchObject({ reading: "unchanged" });
      expect(section.page.totals.onChangedFiles).toBe(4);
      expect(report.notes.join(" ")).toContain("2 changed, 1 unplaced, 1 unchanged");
    });

    it("#2613: an added document reads new and an edited one changed, though git places no lines for either, and the text report lists both", async () => {
      const { model, planned, asBuilt } = await rangeOverEdit();
      const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: rootPath, stdout: "pipe", stderr: "pipe" });
      await mkdir(join(rootPath, "docs"), { recursive: true });
      await writeFile(join(rootPath, "docs/new.md"), "# New\n");
      await writeFile(join(rootPath, "README.md"), "# Base\n");
      git("add", "README.md");
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "readme");
      // Added in the index, so git lists it as an add; its extension is outside the lines git is asked for.
      git("add", "docs/new.md");
      await writeFile(join(rootPath, "README.md"), "# Edited\n");
      const report = await verifyChangesetInModel(model, { planned, against: { changeset: asBuilt }, symbolLines: async () => symbols });
      expect(report.unreferencedChangedFiles).toEqual([
        { file: "docs/new.md", reading: "new" },
        { file: "README.md", reading: "changed" },
      ]);
      const text = formatVerifyReport(report);
      expect(text).toContain("docs/new.md [new]");
      expect(text).toContain("README.md [changed]");
      expect(text).toContain("[changed] src/utils/layout.ts");
    });

    it("leaves every lead with a symbol unplaced, and says why, when the graph's lines can't be read", async () => {
      const { model, planned, asBuilt } = await rangeOverEdit();
      const report = await verifyChangesetInModel(model, {
        planned,
        against: { changeset: asBuilt },
        symbolLines: async () => {
          throw new Error("The index is stale: HEAD moved");
        },
      });
      expect(report.onChangedFiles!.map((l) => [l.id.split(".").pop(), l.reading])).toEqual([
        ["layout-module", "changed"],
        ["gone-fn", "unplaced"],
        ["layout-fn", "unplaced"],
        ["other-fn", "unplaced"],
      ]);
      const notes = report.notes.join(" ");
      expect(notes).toContain("symbol lines could not be read (The index is stale: HEAD moved)");
      expect(notes).toContain("each is unplaced");
    });

    it("#2613: the compact header lists leads by reading and stays within the compact budget however many there are", async () => {
      const { model, planned, asBuilt } = await rangeOverEdit();
      const report = await verifyChangesetInModel(model, { planned, against: { changeset: asBuilt }, symbolLines: async () => symbols });
      const long = "packages/some/deeply/nested/folder/with/a/long/path/";
      // 400 leads in the worst order for the header (unchanged first by id), and 300 unreferenced files (docs first by path).
      report.onChangedFiles = [
        ...Array.from({ length: 200 }, (_, i) => ({ id: `application.applicationfunction.a-unchanged-${i}`, files: [`${long}f${i}.ts`], reading: "unchanged" as const })),
        ...Array.from({ length: 100 }, (_, i) => ({ id: `application.applicationfunction.b-unplaced-${i}`, files: [`${long}u${i}.ts`], reading: "unplaced" as const })),
        ...Array.from({ length: 100 }, (_, i) => ({ id: `application.applicationfunction.c-changed-${i}`, files: [`${long}c${i}.ts`], reading: "changed" as const, symbols: [`symbol${i}`] })),
      ].sort((a, b) => ["changed", "unplaced", "unchanged"].indexOf(a.reading) - ["changed", "unplaced", "unchanged"].indexOf(b.reading));
      report.unreferencedChangedFiles = [
        ...Array.from({ length: 20 }, (_, i) => ({ file: `${long}new${i}.ts`, reading: "new" as const })),
        ...Array.from({ length: 280 }, (_, i) => ({ file: `${long}docs${i}.md`, reading: "changed" as const, lines: i })),
      ];
      const compact = compactVerifyReport(report, { callArgs: { changeset: "graph-degree-plan", against: { changeset: "range-as-built" } } }) as CompactVerifyReport;
      expect(compact.onChangedFiles).toMatchObject({ total: 400, changed: 100, unplaced: 100, unchanged: 200 });
      // The first leads are the ones to read, each with its reading, changed ahead of unplaced; the exact call lists the rest.
      expect(compact.onChangedFiles!.first).toHaveLength(10);
      expect(compact.onChangedFiles!.first.every((l) => l.reading === "changed")).toBe(true);
      expect(compact.onChangedFiles!.next).toContain('"sections":["onChangedFiles"]');
      expect(compact.unreferencedChangedFiles).toMatchObject({ total: 300, new: 20, changed: 280 });
      expect(compact.unreferencedChangedFiles!.first).toHaveLength(20);
      expect(compact.unreferencedChangedFiles!.first.every((f) => f.reading === "new")).toBe(true);
      expect(compact.unreferencedChangedFiles!.next).toContain('"sections":["unreferencedChangedFiles"]');
      expect(Buffer.byteLength(JSON.stringify(compact), "utf-8")).toBeLessThan(15 * 1024);
      const section = compactVerifyReport(report, { sections: ["unreferencedChangedFiles"], callArgs: {} }) as VerifySectionsReport;
      expect(section.unreferencedFiles!.files[0]).toEqual({ file: `${long}new0.ts`, reading: "new" });
      expect(Buffer.byteLength(JSON.stringify(section), "utf-8")).toBeLessThan(40 * 1024);
    });

    it("pages the leads in the section: a page, and the exact call for the next", async () => {
      const { model, planned, asBuilt } = await rangeOverEdit();
      const report = await verifyChangesetInModel(model, { planned, against: { changeset: asBuilt }, symbolLines: async () => symbols });
      const page = compactVerifyReport(report, { sections: ["onChangedFiles"], limit: 3, callArgs: { changeset: "graph-degree-plan", sections: ["onChangedFiles"], limit: 3 } }) as VerifySectionsReport;
      expect(page.changedFileLeads!.leads).toHaveLength(3);
      expect(page.page.nextOffset).toBe(3);
      expect(page.more).toContain('changeset_verify {"changeset":"graph-degree-plan","sections":["onChangedFiles"],"limit":3,"offset":3}');
    });
  });

  it("#2170: a small as-built record against a big plan says the rest is unbuilt and names the scoped call", async () => {
    await stageShapedPlan();
    await ok(await changesetCreateHandler({ name: "big-plan", rootPath }));
    for (let i = 0; i < 12; i++) await add({ layer: "application", type: "applicationfunction", name: `planned-part-${i}`, description: "A part." });
    await ok(await changesetDeactivateHandler({ rootPath }));
    const id = await createAsBuilt("one-part-built");
    await writeExtractionRecord(id, { cards: CARDS });
    await add({ layer: "application", type: "applicationfunction", name: "planned-part-0", description: "A part." });
    const report = await ok(await changesetVerifyHandler({ changeset: "big-plan", against: { changeset: "one-part-built" }, rootPath }));
    expect(report.notes.join(" ")).toContain("the rest is unbuilt, not missing");
    const scoped = await ok(await changesetVerifyHandler({ changeset: "big-plan", against: { changeset: "one-part-built" }, ids: ["application.applicationfunction.planned-part-0"], rootPath }));
    expect(scoped.summary.elements.missing).toBe(0);
  });

  it("bug 3: without codebase_extract's record, declared provenance confirms nothing", async () => {
    await stageShapedPlan();
    await ok(await changesetCreateHandler({ name: "hand-marked", rootPath }));
    await add({ layer: "application", type: "applicationfunction", name: "computeNodeDegrees", sourceFile: GRAPH_DEGREE, sourceSymbol: "computeNodeDegrees", sourceProvenance: "extracted" });

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "graph-degree-plan", against: { changeset: "hand-marked" }, rootPath }));
    // Declared extracted adds alone no longer turn the extraction rule on.
    expect(report.extraction.applied).toBe(false);
    expect(report.extraction.asBuilt).toMatchObject({ record: "not-found", elements: { fromExtraction: 0, agentAdded: 1 } });
    expect(report.warning).toContain("1 of the 1 as-built elements were not staged by extraction");
    expect(report.warning).toContain("extraction's blind spots were not applied");
    expect(report.warning).not.toContain("were still applied");
  });

  it("bug 4: a planned operation with no method, path or source reference is unverifiable, and says how to fix it", async () => {
    await ok(await changesetCreateHandler({ name: "reexport-plan", rootPath }));
    // As model_add advises for planned elements: no source fields.
    await add({ layer: "api", type: "operation", name: "compute-node-degrees", attributes: { operationId: "computeNodeDegrees", summary: "Compute node degrees", tags: "graph" } });
    await add({ layer: "application", type: "applicationfunction", name: "compute-node-degrees" });
    await link(OPERATION, "realizes", FUNCTION);
    await ok(await changesetDeactivateHandler({ rootPath }));
    await stageExtraction("reexport-as-built");

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "reexport-plan", against: { changeset: "reexport-as-built" }, rootPath }));
    expect(report.elements.missing).toEqual([]);
    const op = report.elements.unverifiable.find((u: any) => u.planned === OPERATION);
    expect(op.reason).toContain("no method, path or source reference");
    expect(op.reason).toContain("http_method and http_path");
    expect(op.reason).toContain("sourceFile and sourceSymbol");
    expect(report.relationships.unverifiable.map((u: any) => u.planned.predicate)).toEqual(["realizes"]);
    expect(report).not.toHaveProperty("verdict"); // the build's other extracted elements are unplanned
    expect(report.summary.elements).toMatchObject({ matched: 1, missing: 0, unverifiable: 1 });
  });

  it("bug 4: handler-symbol and method-and-path operations stay observable", async () => {
    const coverage = (await loadExtractionCoverage("cbm"))!;
    const bare = coverage.element({ layer: "api", type: "operation", attributes: { operationId: "computeNodeDegrees" } });
    expect(bare.observable).toBe(false);
    expect(bare.reason).toContain("no method, path or source reference");
    expect(coverage.element({ layer: "api", type: "operation", attributes: { http_method: "GET", http_path: "/owners" } }).observable).toBe(true);
    expect(
      coverage.element({
        layer: "api",
        type: "operation",
        sourceReference: { provenance: "manual", locations: [{ file: "src/main/java/OwnerController.java", symbol: "OwnerController.showVisits" }] },
      }).observable
    ).toBe(true);
  });
});

describe("changeset_verify PR 1066 review", () => {
  const EXISTING = "application.applicationfunction.existing-fn";
  const OLD = "application.applicationfunction.old-fn";
  const GET_OWNER = "api.operation.get-owner";

  async function base(): Promise<void> {
    for (const [name, symbol] of [
      ["existing-fn", "OwnerRepository.load"],
      ["old-fn", "OwnerRepository.old"],
    ]) {
      await add({
        layer: "application",
        type: "applicationfunction",
        name,
        sourceFile: "src/main/java/OwnerRepository.java",
        sourceSymbol: symbol,
        sourceProvenance: "extracted",
      });
    }
  }

  async function asBuiltChangeset(name: string): Promise<string> {
    return (await ok(await changesetCreateHandler({ name, description: "As-built extraction. Staged by codebase_extract.", rootPath }))).id;
  }

  async function emptyPlan(): Promise<void> {
    await ok(await changesetCreateHandler({ name: "plan", rootPath }));
    await add({ layer: "application", type: "applicationfunction", name: "unrelated-plan-fn" });
    await ok(await changesetDeactivateHandler({ rootPath }));
  }

  it("1: an update counts as extracted only when the record lists it; a delete only when it is a candidate delete", async () => {
    await base();
    await emptyPlan();
    const id = await asBuiltChangeset("updates-as-built");
    await writeExtractionRecord(id, { updated: [{ id: EXISTING, fields: ["sourceReference"] }], candidateDeletes: [] });
    // Both updates stage an extracted source reference; only one is in the record.
    await ok(await modelUpdateHandler({ id: EXISTING, sourceFile: "src/main/java/OwnerRepo.java", sourceSymbol: "OwnerRepository.load", sourceProvenance: "extracted", rootPath } as any));
    await ok(await modelUpdateHandler({ id: OLD, sourceFile: "src/main/java/OwnerRepo.java", sourceSymbol: "OwnerRepository.old", sourceProvenance: "extracted", rootPath } as any));

    let report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "plan", against: { changeset: "updates-as-built" }, rootPath }));
    expect(report.extraction.asBuilt.elements).toMatchObject({ total: 2, fromExtraction: 1, agentAdded: 1 });
    expect(report.extraction.asBuilt.agentAdded).toEqual([{ id: OLD, declared: "extracted", reason: "an update extraction did not stage" }]);

    // A delete: extraction's only when it was a candidate delete.
    await writeExtractionRecord(id, { updated: [{ id: EXISTING }, { id: OLD }], candidateDeletes: [] });
    clearModelCache();
    const deleting = await asBuiltChangeset("deletes-as-built");
    await writeExtractionRecord(deleting, { candidateDeletes: [OLD] });
    const { modelDeleteHandler } = await import("../../../src/mcp/tools/model-delete.js");
    await ok(await modelDeleteHandler({ id: OLD, force: true, rootPath } as any));
    await ok(await modelDeleteHandler({ id: EXISTING, force: true, rootPath } as any));
    report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "plan", against: { changeset: "deletes-as-built" }, rootPath }));
    expect(report.extraction.asBuilt.elements).toMatchObject({ total: 2, byProvenance: { deleted: 2 }, fromExtraction: 1, agentAdded: 1 });
    expect(report.extraction.asBuilt.agentAdded).toEqual([
      { id: EXISTING, declared: "deleted", reason: "a delete that is not one of extraction's candidate deletes" },
    ]);
  });

  it("1: an extracted add whose name or attributes changed after extraction is still extracted, and the match lists the edits", async () => {
    await stagePlan();
    const id = await stageExtraction("edited-as-built", [
      { ...STAGED[0] },
      { ...STAGED[1], name: "graph-degree", attributes: { type: "library" } },
      { ...STAGED[2] },
    ]);
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "edited-as-built" }, rootPath }));
    expect(id).toBeTruthy();
    expect(report.extraction.asBuilt.elements).toMatchObject({ fromExtraction: 3, agentAdded: 0 });
    expect(report.extraction.asBuilt.editedAfterExtraction).toEqual([
      { id: COMPONENT, edits: [{ field: "attributes.type", extracted: "library", now: "internal" }] },
    ]);
    const match = report.elements.matched.find((m: any) => m.planned === COMPONENT);
    expect(match.editedAfterExtraction).toEqual([{ field: "attributes.type", extracted: "library", now: "internal" }]);
    expect(report.notes.join(" ")).toContain("changed after extraction staged them");

    // An update extraction folded into the add is its own, not an edit.
    await writeExtractionRecord(id, {
      staged: [{ ...STAGED[0] }, { ...STAGED[1], name: "graph-degree", attributes: { type: "library" } }, { ...STAGED[2] }],
      updated: [{ id: COMPONENT, fields: ["attributes.type"] }],
    });
    const again = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "edited-as-built" }, rootPath }));
    expect(again.extraction.asBuilt.editedAfterExtraction).toBeUndefined();
  });

  it("2: a card-staged element carried into staged still needs a type its card allows", async () => {
    await stagePlan();
    const id = await asBuiltChangeset("carried");
    const TEST_FILE = "src/utils/graphDegree.test.ts";
    // As a re-run records it: the agent's element under staged, its card under earlierCards.
    await writeExtractionRecord(id, {
      staged: [{ id: "application.dataobject.degree-suite", file: TEST_FILE, symbol: "degreeSuite", label: "Function", name: "degree-suite" }],
      earlierCards: [{ file: TEST_FILE, symbol: "degreeSuite", label: "Function", candidates: ["application.applicationfunction"] }],
    });
    await add({ layer: "application", type: "dataobject", name: "degree-suite", sourceFile: TEST_FILE, sourceSymbol: "degreeSuite", sourceProvenance: "extracted" });
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "carried" }, rootPath }));
    expect(report.extraction.asBuilt.agentAdded).toEqual([
      { id: "application.dataobject.degree-suite", declared: "extracted", reason: "its card allows application.applicationfunction, not application.dataobject" },
    ]);
  });

  it("2: a card a decide item staged with a type other than its suggestion counts as extraction's staging (#1639)", async () => {
    await stagePlan();
    const id = await asBuiltChangeset("decided");
    const TEST_FILE = "src/utils/graphDegree.test.ts";
    await writeExtractionRecord(id, {
      staged: [{ id: "application.dataobject.degree-suite", file: TEST_FILE, symbol: "degreeSuite", label: "Function", name: "degree-suite", origin: { by: "agent" } }],
      earlierCards: [{ file: TEST_FILE, symbol: "degreeSuite", label: "Function", candidates: ["application.applicationfunction"] }],
    });
    await add({ layer: "application", type: "dataobject", name: "degree-suite", sourceFile: TEST_FILE, sourceSymbol: "degreeSuite", sourceProvenance: "extracted" });
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "decided" }, rootPath }));
    expect(report.extraction.asBuilt.agentAdded).toBeUndefined();
    expect(report.extraction.asBuilt.elements).toMatchObject({ fromExtraction: 1, agentAdded: 0 });
  });

  it("2: cards modelled in earlier runs (earlierCards) still confirm the elements staged from them", async () => {
    await stagePlan();
    const id = await ok(await changesetCreateHandler({ name: "earlier-cards", description: "Staged by codebase_extract.", rootPath }));
    await writeExtractionRecord(id.id, {
      cards: [],
      earlierCards: [{ file: GRAPH_DEGREE, symbol: "computeNodeDegrees", label: "Function", cardId: "c1" }],
    });
    await add({ layer: "application", type: "applicationfunction", name: "compute-node-degrees", sourceFile: GRAPH_DEGREE, sourceSymbol: "computeNodeDegrees", sourceProvenance: "extracted" });
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "earlier-cards" }, rootPath }));
    expect(report.extraction.asBuilt.elements).toMatchObject({ fromExtraction: 1, agentAdded: 0 });
  });

  it("2: a run that staged nothing confirms the changeset of its name through pending.json, with a note once HEAD moved", async () => {
    await stagePlan();
    // The project is not a git repository here, so make the head known: the codebase root is the project.
    const { spawnSync } = await import("node:child_process");
    spawnSync("git", ["init", "-q"], { cwd: rootPath });
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: rootPath });
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: rootPath, encoding: "utf-8" }).stdout.trim();
    const dir = join(rootPath, ".dr", "analyzers", "extract");
    await mkdir(dir, { recursive: true });
    const pending = (gitHead: string) =>
      writeFile(
        join(dir, "pending.json"),
        JSON.stringify({ pending: true, changesetId: "", changesetName: "from-pending", gitHead, staged: [], cards: [{ file: GRAPH_DEGREE, symbol: "computeNodeDegrees", label: "Function", candidates: [] }] })
      );
    await ok(await changesetCreateHandler({ name: "from-pending", rootPath }));
    await add({ layer: "application", type: "applicationfunction", name: "compute-node-degrees", sourceFile: GRAPH_DEGREE, sourceSymbol: "computeNodeDegrees", sourceProvenance: "extracted" });

    await pending(head);
    let report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "from-pending" }, rootPath }));
    expect(report.extraction.applied).toBe(true);
    expect(report.extraction.asBuilt).toMatchObject({ record: "pending", elements: { fromExtraction: 1, agentAdded: 0 } });

    expect(report.notes.join(" ")).not.toContain("the code has moved");

    // The agent committed between extract and verify: still the record, with a note.
    await pending("0000000aaaa");
    report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "from-pending" }, rootPath }));
    expect(report.extraction.applied).toBe(true);
    expect(report.extraction.asBuilt).toMatchObject({ record: "pending", elements: { fromExtraction: 1 } });
    expect(report.notes.join(" ")).toContain("at 0000000; the code has moved");

    // Another changeset's pending record is not this one's.
    await writeFile(join(dir, "pending.json"), JSON.stringify({ pending: true, changesetId: "", changesetName: "other", gitHead: head, staged: [], cards: [] }));
    report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "from-pending" }, rootPath }));
    expect(report.extraction.asBuilt.record).toBe("not-found");
  });

  describe("1 (re-check): an element edited after extraction is no evidence", () => {
    const OWNERS = "api.operation.list-owners";
    const CONTROLLER = "src/main/java/OwnerController.java";
    const op = { operationId: "listOwners", summary: "GET /owners", tags: "owners", http_method: "GET" };

    /** A base operation, and a plan that moves its path to /owners/all. */
    async function planPathChange(): Promise<void> {
      await add({ layer: "api", type: "operation", name: "list-owners", attributes: { ...op, http_path: "/owners" }, sourceFile: CONTROLLER, sourceSymbol: "GET /owners", sourceProvenance: "extracted" });
      await ok(await changesetCreateHandler({ name: "path-plan", rootPath }));
      await ok(await modelUpdateHandler({ id: OWNERS, attributePatch: { http_path: "/owners/all" }, rootPath } as any));
      await ok(await changesetDeactivateHandler({ rootPath }));
    }

    it("an update changing a field extraction's update didn't list is an edit, and the match is not clean", async () => {
      await planPathChange();
      const id = await asBuiltChangeset("moved-source");
      // Extraction updated only the source reference (the controller moved); the agent also set the plan's path.
      await writeExtractionRecord(id, { updated: [{ id: OWNERS, fields: ["source_reference"] }] });
      await ok(await modelUpdateHandler({ id: OWNERS, sourceFile: "src/main/java/owner/OwnerController.java", sourceSymbol: "GET /owners", sourceProvenance: "extracted", attributePatch: { http_path: "/owners/all" }, rootPath } as any));

      const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "path-plan", against: { changeset: "moved-source" }, rootPath }));
      expect(report.extraction.asBuilt.elements).toMatchObject({ total: 1, fromExtraction: 1, agentAdded: 0 });
      expect(report.extraction.asBuilt.editedAfterExtraction).toEqual([
        { id: OWNERS, edits: [{ field: "attributes.http_path", extracted: "/owners", now: "/owners/all" }] },
      ]);
      const match = report.elements.matched.find((m: any) => m.planned === OWNERS);
      expect(match).toMatchObject({ builtByAgent: true, editedAfterExtraction: [{ field: "attributes.http_path", extracted: "/owners", now: "/owners/all" }] });
      expect(report).not.toHaveProperty("verdict");
      expect(report.notes.join(" ")).toContain("edited after it");
      expect(report.warning).toContain("or were edited after it (1)");
    });

    it("an update holding a value extraction didn't write is an edit", async () => {
      await planPathChange();
      const id = await asBuiltChangeset("wrong-value");
      // Extraction did update the path, but to /owners/list; the agent changed it to the plan's.
      await writeExtractionRecord(id, { updated: [{ id: OWNERS, fields: ["attributes.http_path"], values: { "attributes.http_path": "/owners/list" } }] });
      await ok(await modelUpdateHandler({ id: OWNERS, attributePatch: { http_path: "/owners/all" }, rootPath } as any));

      const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "path-plan", against: { changeset: "wrong-value" }, rootPath }));
      expect(report.extraction.asBuilt.editedAfterExtraction).toEqual([
        { id: OWNERS, edits: [{ field: "attributes.http_path", extracted: "/owners/list", now: "/owners/all" }] },
      ]);
      expect(report).not.toHaveProperty("verdict");

      // The value extraction wrote is no edit.
      await writeExtractionRecord(id, { updated: [{ id: OWNERS, fields: ["attributes.http_path"], values: { "attributes.http_path": "/owners/all" } }] });
      const clean = await ok(await changesetVerifyHandler({ detail: "full", changeset: "path-plan", against: { changeset: "wrong-value" }, rootPath }));
      expect(clean.extraction.asBuilt.editedAfterExtraction).toBeUndefined();
      expect(clean).not.toHaveProperty("verdict");
    });

    it("a field extraction updated on its own add is checked against the value it wrote", async () => {
      await ok(await changesetCreateHandler({ name: "add-plan", rootPath }));
      await add({ layer: "api", type: "operation", name: "list-owners", attributes: { ...op, http_path: "/owners/all" } });
      await ok(await changesetDeactivateHandler({ rootPath }));
      const id = await asBuiltChangeset("folded");
      await add({ layer: "api", type: "operation", name: "list-owners", attributes: { ...op, http_path: "/owners/all" }, sourceFile: CONTROLLER, sourceSymbol: "GET /owners", sourceProvenance: "extracted" });
      await writeExtractionRecord(id, {
        staged: [{ id: OWNERS, file: CONTROLLER, symbol: "GET /owners", label: "Route", name: "list-owners", attributes: { ...op, http_path: "/owners" } }],
        // A later run updated the path on the add, to /owners; the agent then set the plan's.
        updated: [{ id: OWNERS, fields: ["attributes.http_path"], values: { "attributes.http_path": "/owners" } }],
      });
      const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-plan", against: { changeset: "folded" }, rootPath }));
      expect(report.extraction.asBuilt.editedAfterExtraction).toEqual([
        { id: OWNERS, edits: [{ field: "attributes.http_path", extracted: "/owners", now: "/owners/all" }] },
      ]);
      expect(report.elements.matched.find((m: any) => m.planned === OWNERS).builtByAgent).toBe(true);
      expect(report).not.toHaveProperty("verdict");
    });
  });

  it("3: a route element is named after its card whatever the path parameters are called", async () => {
    const op = { operationId: "showOwner", summary: "Show an owner", tags: "owners" };
    await ok(await changesetCreateHandler({ name: "route-plan", rootPath }));
    // The build has the plan's id, so it must be named after its card: GET /owners/{} is GET /owners/{ownerId}.
    await add({ layer: "api", type: "operation", name: "GET /owners/{}", attributes: { ...op, http_method: "GET", http_path: "/owners/{ownerId}" } });
    await ok(await changesetDeactivateHandler({ rootPath }));
    const id = await asBuiltChangeset("route-as-built");
    const built = await ok(
      await modelAddHandler({
        layer: "api",
        type: "operation",
        name: "GET /owners/{}",
        attributes: { ...op, http_method: "GET", http_path: "/owners/{}" },
        sourceFile: "src/main/java/OwnerController.java",
        sourceSymbol: "GET /owners/{ownerId}",
        sourceProvenance: "extracted",
        rootPath,
      } as any)
    );
    // The card's symbol names the parameter; the element doesn't. Only the route key matches them.
    await writeExtractionRecord(id, { cards: [{ file: "src/main/java/OwnerController.java", symbol: "GET /owners/{ownerId}", label: "Route", candidates: ["api.operation"] }] });
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "route-plan", against: { changeset: "route-as-built" }, rootPath }));
    expect(report.extraction.asBuilt.elements).toMatchObject({ fromExtraction: 1, agentAdded: 0 });
    expect(built.id).toBeTruthy();
    void GET_OWNER;
  });

  it("4: the codebase_extract description alone neither applies the rule nor confirms anything", async () => {
    await stagePlan();
    await ok(await changesetCreateHandler({ name: "marker-only", description: "As-built extraction. Staged by codebase_extract.", rootPath }));
    await add({ layer: "application", type: "applicationfunction", name: "compute-node-degrees", sourceFile: GRAPH_DEGREE, sourceSymbol: "computeNodeDegrees", sourceProvenance: "extracted" });
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "marker-only" }, rootPath }));
    expect(report.extraction.applied).toBe(false);
    expect(report.elements.unverifiable).toEqual([]);
    expect(report.extraction.asBuilt.record).toBe("not-found");
    expect(report.notes.join(" ")).toContain("its record is gone");
  });

  it("4: an element of an open card that extraction can't produce from its file is agent-added", async () => {
    await stagePlan();
    const id = await asBuiltChangeset("open-card");
    const TEST_FILE = "src/utils/graphDegree.test.ts";
    await writeExtractionRecord(id, { cards: [{ file: TEST_FILE, symbol: "degreeSuite", label: "Function", candidates: [] }] });
    // A testcasesketch in a TypeScript test file is observable (#2245), so its element of an open card is extraction's.
    await add({
      layer: "testing",
      type: "testcasesketch",
      name: "degree-suite",
      attributes: { status: "automated", implementationFormat: "automated" },
      sourceFile: TEST_FILE,
      sourceSymbol: "degreeSuite",
      sourceProvenance: "extracted",
    });
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "open-card" }, rootPath }));
    expect(report.extraction.asBuilt.agentAdded).toBeUndefined();
  });

  it("#1151: a test case extraction staged itself (Tier 0) counts as extraction's, in a TypeScript file too", async () => {
    await stagePlan();
    const id = await asBuiltChangeset("tier0-test-cases");
    const TEST_FILE = "src/utils/graphDegree.test.ts";
    const CASE = "testing.testcasesketch.graph-degree-counts-degrees";
    await writeExtractionRecord(id, {
      staged: [
        { id: CASE, file: TEST_FILE, symbol: "graphDegree > counts degrees", label: "TestCase", name: "graph-degree-counts-degrees", origin: { by: "tier0", rule: "js-test-case" } },
        // A card the agent staged and a later run carried over is still checked against its card.
        { id: "testing.testcasesketch.degree-suite", file: TEST_FILE, symbol: "degreeSuite", label: "Function", origin: { by: "agent" } },
      ] as any,
    });
    const testCase = { status: "automated", implementationFormat: "automated" };
    await add({ layer: "testing", type: "testcasesketch", name: "graph-degree-counts-degrees", attributes: testCase, sourceFile: TEST_FILE, sourceSymbol: "graphDegree > counts degrees", sourceProvenance: "extracted" });
    await add({ layer: "testing", type: "testcasesketch", name: "degree-suite", attributes: testCase, sourceFile: TEST_FILE, sourceSymbol: "degreeSuite", sourceProvenance: "extracted" });
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "add-graph-degree-utils", against: { changeset: "tier0-test-cases" }, rootPath }));
    expect(report.extraction.asBuilt.elements).toMatchObject({ total: 2, fromExtraction: 2, agentAdded: 0 });
    expect(report.extraction.asBuilt.agentAdded).toBeUndefined();
  });

  // Why it stays missing (#2390): the plan names no file or symbol, and the only thing the pair shares is that each is the one api.operation
  // there is. Counting that as a match would hide the one signal that the planned operation may not have been built, on no evidence about
  // the code. The reason already names the lone unplanned operation, so the agent sees the candidate and decides; no tier offers it as probable.
  it("5: an unsourced planned operation stays missing, with the hint, when the build has unplanned operations", async () => {
    await ok(await changesetCreateHandler({ name: "op-plan", rootPath }));
    await add({ layer: "api", type: "operation", name: "show-owner", attributes: { operationId: "showOwner", summary: "Show an owner", tags: "owners" } });
    await ok(await changesetDeactivateHandler({ rootPath }));
    const id = await asBuiltChangeset("ops-as-built");
    const opId = (
      await ok(
        await modelAddHandler({
          layer: "api",
          type: "operation",
          name: "GET /owners/{ownerId}",
          attributes: { operationId: "showOwner2", summary: "GET /owners/{ownerId}", tags: "owners", http_method: "GET", http_path: "/owners/{ownerId}" },
          sourceFile: "src/main/java/OwnerController.java",
          sourceSymbol: "GET /owners/{ownerId}",
          sourceProvenance: "extracted",
          rootPath,
        } as any)
      )
    ).id;
    await writeExtractionRecord(id, { staged: [{ id: opId, file: "src/main/java/OwnerController.java", symbol: "GET /owners/{ownerId}", label: "Route" }] });
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "op-plan", against: { changeset: "ops-as-built" }, rootPath }));
    expect(report.elements.unverifiable).toEqual([]);
    expect(report.elements.missing).toHaveLength(1);
    expect(report.elements.missing[0].reason).toContain(`unplanned api.operation element(s) (${opId})`);
    expect(report.elements.missing[0].reason).toContain("http_method");
  });

  it("#2398: a planned link between hand-staged ends is listed to read, not missing, when extraction never staged either end", async () => {
    await ok(await changesetCreateHandler({ name: "uses-plan", rootPath }));
    await add({ layer: "application", type: "applicationfunction", name: "caller-fn", sourceFile: "src/a.ts", sourceSymbol: "callerFn", sourceProvenance: "manual" });
    await add({ layer: "application", type: "dataobject", name: "returned-shape", sourceFile: "src/a.ts", sourceSymbol: "Shape", sourceProvenance: "manual" });
    await link("application.applicationfunction.caller-fn", "accesses", "application.dataobject.returned-shape");
    await ok(await changesetDeactivateHandler({ rootPath }));
    const id = await asBuiltChangeset("uses-as-built");
    // Staged by the agent, with no link between them: extraction's record stages neither.
    await add({ layer: "application", type: "applicationfunction", name: "caller-fn", sourceFile: "src/a.ts", sourceSymbol: "callerFn", sourceProvenance: "manual" });
    await add({ layer: "application", type: "dataobject", name: "returned-shape", sourceFile: "src/a.ts", sourceSymbol: "Shape", sourceProvenance: "manual" });
    await writeExtractionRecord(id, { staged: [] });
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "uses-plan", against: { changeset: "uses-as-built" }, rootPath }));
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable.map((u: any) => u.reason).join(" ")).toContain("both ends were staged by hand");
  });
});

describe("asBuiltWarning says whether extraction's blind spots were applied, and why not", () => {
  const share = (record: "found" | "pending" | "not-found") =>
    ({ elements: { total: 2, byProvenance: {}, fromExtraction: 0, agentAdded: 2 }, record }) as any;

  it("hand-staged updates: says why confidence is low and what raises it (#2075)", () => {
    const updates = {
      elements: { total: 2, byProvenance: { sourceUnchanged: 2 }, fromExtraction: 0, agentAdded: 2 },
      agentAdded: [
        { id: "a.b.c", declared: "sourceUnchanged", reason: "an update extraction did not stage" },
        { id: "a.b.d", declared: "sourceUnchanged", reason: "an update extraction did not stage" },
      ],
      record: "found",
    } as any;
    const warning = asBuiltWarning(updates, true)!;
    expect(warning).toContain("2 of them are updates extraction did not stage");
    expect(warning).toContain("suggested.updates");
    expect(asBuiltWarning(share("found"), true)).not.toContain("suggested.updates");
  });

  it("applied", () => {
    expect(asBuiltWarning(share("found"), true)).toContain("Extraction's blind spots were still applied.");
  });

  it("not applied because no record covers the changeset", () => {
    expect(asBuiltWarning(share("not-found"), false)).toContain("No extraction record covers this changeset");
  });

  it("not applied though a record exists (the analyzer's mapping couldn't be read)", () => {
    const warning = asBuiltWarning(share("found"), false);
    expect(warning).toContain("Extraction's blind spots were not applied.");
    expect(warning).not.toContain("No extraction record");
  });
});

describe("a thin as-built changeset is said to be the weak part (#1162)", () => {
  const PANEL = "src/ui/Panel.tsx";
  const component = (name: string, sourced = false) => ({
    layer: "application",
    type: "applicationcomponent",
    name,
    attributes: { type: "internal" },
    ...(sourced ? { sourceFile: PANEL, sourceSymbol: "Panel", sourceProvenance: "extracted" } : {}),
  });

  async function planAndThinBuild(parts: string[]): Promise<void> {
    await ok(await changesetCreateHandler({ name: "panel-plan", rootPath }));
    await add(component("panel"));
    for (const part of parts) {
      await add(component(part));
      await link("application.applicationcomponent.panel", "composes", `application.applicationcomponent.${part}`);
    }
    await ok(await changesetDeactivateHandler({ rootPath }));
    // Extraction staged one element for the file, and nothing for the parts.
    const created = await ok(await changesetCreateHandler({ name: "panel-as-built", description: "Staged by codebase_extract.", rootPath }));
    await writeExtractionRecord(created.id, {
      staged: [{ id: "application.applicationcomponent.panel", file: PANEL, symbol: "Panel", label: "Function", name: "panel", attributes: { type: "internal" }, origin: { by: "tier0" } }] as any,
    });
    await add(component("panel", true));
  }

  it("warns when most missing relationships have an end with no as-built element", async () => {
    await planAndThinBuild(["op-chip", "verdict-chip", "link-chain"]);
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "panel-plan", against: { changeset: "panel-as-built" }, rootPath }));
    expect(report.relationships.missing).toHaveLength(3);
    expect(report.warning).toContain("3 of the 3 planned relationships the build doesn't show have an end with no as-built element");
    expect(report.warning).toContain("plan's granularity");
    expect(report.warning).toContain("One file can back several elements");
    expect(report.warning).toContain("the as-built changeset is thin");
    expect(report.warning).not.toContain(" dr ");
  });

  it("says nothing for one or two", async () => {
    await planAndThinBuild(["op-chip", "verdict-chip"]);
    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "panel-plan", against: { changeset: "panel-as-built" }, rootPath }));
    expect(report.relationships.missing).toHaveLength(2);
    expect(report.warning).toBeUndefined();
  });
});

describe("asBuiltWarning on a hand-staged as-built side (#1722)", () => {
  it("names the elements as the agent's reading to confirm, and never advises discarding the changeset", () => {
    const share = {
      elements: { total: 7, byProvenance: {}, fromExtraction: 2, agentAdded: 5 },
      relationships: { total: 0 },
    } as unknown as Parameters<typeof asBuiltWarning>[0];
    const warning = asBuiltWarning(share, true)!;
    expect(warning).toContain("5 of the 7 as-built elements were not staged by extraction");
    expect(warning).toContain("confirm each in the code");
    expect(warning).toContain("changeset_adopt_source_references");
    expect(warning).not.toContain("discard");
  });
});

describe("an accesses link to a shape the function never names, through the handler (#2707)", () => {
  const BUILD = "application.applicationfunction.build-rejections";
  const SHAPE = "data-model.objectschema.rejection";

  it("is unverifiable, with the line and the files read from the project, not missing", async () => {
    await mkdir(join(rootPath, "src"), { recursive: true });
    await writeFile(join(rootPath, "src/shapes.ts"), "export interface Rejection { asked: string }\nexport type Aliased = Rejection;\n");
    await writeFile(join(rootPath, "src/code.ts"), 'import type { Aliased } from "./shapes.js";\nexport const buildRejections = (names: string[]): Aliased[] => names.map((asked) => ({ asked }));\n');
    for (const name of ["plan-rejections", "built-rejections"]) {
      await ok(await changesetCreateHandler({ name, rootPath }));
      await add({ layer: "application", type: "applicationfunction", name: "build-rejections", sourceFile: "src/code.ts", sourceSymbol: "buildRejections", sourceProvenance: "manual" });
      await add({ layer: "application", type: "applicationfunction", name: "other", sourceFile: "src/code.ts", sourceSymbol: "buildRejections", sourceProvenance: "manual" });
      await add({ layer: "data-model", type: "objectschema", name: "rejection", attributes: { type: "object" }, sourceFile: "src/shapes.ts", sourceSymbol: "Rejection", sourceProvenance: "manual" });
      // The built side holds a link, so the plan's links are compared with it.
      await link(BUILD, "depends-on", "application.applicationfunction.other");
      if (name === "plan-rejections") await link(BUILD, "accesses", SHAPE);
      await ok(await changesetDeactivateHandler({ rootPath }));
    }

    const report = await ok(await changesetVerifyHandler({ detail: "full", changeset: "plan-rejections", against: { changeset: "built-rejections" }, rootPath }));
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable.map((u: any) => u.reason)).toEqual([expect.stringContaining("buildRejections holds Rejection without naming it (src/code.ts:2,")]);
    expect(report.notes.filter((n: string) => n.includes("was not read"))).toEqual([]);
  });
});

describe("a new module's hand-added component does not lower confidence (#2822)", () => {
  const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: rootPath, stdout: "pipe", stderr: "pipe" });
  const code = "export function computeNodeDegrees() {}\n";

  /** A plan for a module and its function; the module's file is committed before the range, or written inside it. */
  async function build(options: { newFile: boolean }): Promise<void> {
    await mkdir(join(rootPath, "src", "utils"), { recursive: true });
    if (!options.newFile) await writeFile(join(rootPath, GRAPH_DEGREE), "// before\n");
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "base");
    await writeFile(join(rootPath, GRAPH_DEGREE), code);
    await ok(await changesetCreateHandler({ name: "module-plan", rootPath }));
    await add({ layer: "application", type: "applicationfunction", name: "compute-node-degrees", sourceFile: GRAPH_DEGREE, sourceSymbol: "computeNodeDegrees", sourceProvenance: "manual" });
    await add({ layer: "application", type: "applicationcomponent", name: "graph-degree", attributes: { type: "internal" }, sourceFile: GRAPH_DEGREE, sourceProvenance: "manual" });
    await ok(await changesetDeactivateHandler({ rootPath }));
  }

  /** The as-built side: the function staged by extraction when `extracted`, the component always by hand. */
  async function asBuilt(options: { extracted: boolean; also?: Array<Parameters<typeof add>[0]> }): Promise<any> {
    const created = await ok(await changesetCreateHandler({ name: "module-as-built", rootPath }));
    await writeExtractionRecord(created.id, { staged: options.extracted ? [STAGED[0]] : [] });
    await add({ layer: "application", type: "applicationfunction", name: "compute-node-degrees", sourceFile: GRAPH_DEGREE, sourceSymbol: "computeNodeDegrees", sourceProvenance: options.extracted ? "extracted" : "manual" });
    await add({ layer: "application", type: "applicationcomponent", name: "graph-degree", attributes: { type: "internal" }, sourceFile: GRAPH_DEGREE, sourceProvenance: "manual" });
    for (const element of options.also ?? []) await add(element);
    await ok(await changesetDeactivateHandler({ rootPath }));
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    await manager.declarePurpose("module-as-built", { purpose: "verification", verifies: (await manager.load("module-plan"))!.id!, scope: { since: "HEAD" } });
    clearModelCache();
    return ok(await changesetVerifyHandler({ changeset: "module-plan", against: { changeset: "module-as-built" }, detail: "full", rootPath }));
  }

  it("does not count the component of a file the range added, which holds an extracted symbol; its match stays the agent's", async () => {
    await build({ newFile: true });
    const report = await asBuilt({ extracted: true });
    expect(report.extraction.asBuilt.elements).toMatchObject({ total: 2, agentAdded: 1, notCounted: 1 });
    expect(report.extraction.asBuilt.agentAdded).toEqual([expect.objectContaining({ id: COMPONENT, notCounted: true })]);
    expect(report.elements.matched.find((m: any) => m.planned === COMPONENT).builtByAgent).toBe(true);
    expect(report.confidence).toEqual({ level: "high", because: [] });
    // It shares the plan's id: the note says a hand add is how it gets in, not to leave it out.
    expect(report.notes.join(" ")).toContain("a hand add is how it gets into the as-built side");
    expect(report.notes.join(" ")).not.toContain("leave them out");
  }, 30_000);

  it("counts it when the file was there before the range", async () => {
    await build({ newFile: false });
    const report = await asBuilt({ extracted: true });
    expect(report.extraction.asBuilt.elements.notCounted).toBeUndefined();
    expect(report.confidence.level).toBe("medium");
  }, 30_000);

  it("counts every other hand add naming the new file, whatever symbol it claims", async () => {
    await build({ newFile: true });
    const invented = { layer: "motivation", type: "requirement", name: "degrees-are-weighted", attributes: { priority: "medium", requirementType: "functional" }, sourceFile: GRAPH_DEGREE, sourceSymbol: "weighDegrees", sourceProvenance: "manual" };
    const report = await asBuilt({ extracted: true, also: [invented] });
    expect(report.extraction.asBuilt.elements).toMatchObject({ total: 3, agentAdded: 2, notCounted: 1 });
  }, 30_000);

  it("leaves the uncounted component out of both sides of the warning's count", async () => {
    await build({ newFile: true });
    const byHand = ["gone-one", "gone-two"].map((name) => ({ layer: "application", type: "applicationfunction", name, sourceProvenance: "manual" }));
    const report = await asBuilt({ extracted: true, also: byHand });
    expect(report.warning).toContain("2 of the 3 as-built elements were not staged by extraction");
  }, 30_000);

  it("keeps the warning for an as-built copied from the plan: nothing extracted holds the file", async () => {
    await build({ newFile: true });
    const report = await asBuilt({ extracted: false });
    expect(report.extraction.asBuilt.elements.notCounted).toBeUndefined();
    expect(report.warning).toContain("2 of the 2 as-built elements were not staged by extraction");
    expect(report.confidence.level).toBe("low");
  }, 30_000);
});
