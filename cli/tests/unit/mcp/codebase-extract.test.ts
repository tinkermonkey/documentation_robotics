/**
 * Unit tests for codebase_extract: the extraction cascade staged into an as-built changeset.
 *
 * codebase-memory-mcp is not needed. The analyzer's graph is faked (a small Spring-style project);
 * cards, Tier 0, the edge mapping, the plan and the staging are the real code, with the real
 * rules and mappings from spec/dist/analyzers/cbm.json.
 */

import { readExtractionRecord } from "../../../src/core/changeset-verify.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { originLabel } from "../../../src/core/changeset.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { modelDeleteHandler } from "../../../src/mcp/tools/model-delete.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetCommitHandler } from "../../../src/mcp/tools/changeset-commit.js";
import { changesetVerifyHandler } from "../../../src/mcp/tools/changeset-verify.js";
import {
  codebaseExtractTool,
  createCodebaseExtractHandler as createRealCodebaseExtractHandler,
  extendsReconcileRun,
  isExtractionChangeset,
} from "../../../src/mcp/tools/codebase-extract.js";
import { acceptingAgent } from "../../helpers/accept-suggestions.js";

/** The handler with an agent that accepts every suggestion: Tier 0 only suggests (#1492). Use createRealCodebaseExtractHandler for the handler as it is. */
const createCodebaseExtractHandler: typeof createRealCodebaseExtractHandler = (deps) => acceptingAgent(createRealCodebaseExtractHandler(deps));

import { extractionOrigin } from "../../../src/core/reconciliation.js";
import { resetDetectJobs } from "../../../src/mcp/tools/codebase-extract-detect.js";
import { createCodebaseIndexHandler } from "../../../src/mcp/tools/codebase-index.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import type { SpawnFn } from "../../../src/analyzers/index-job.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction, extractionConfigFrom } from "../../../src/analyzers/cards/extract.js";
import type { CardGraph, GraphNode } from "../../../src/analyzers/cards/types.js";
import { tier0RulesFrom } from "../../../src/analyzers/tier0-rules.js";
import { callGateFrom } from "../../../src/analyzers/call-evidence.js";
import type { AnalyzerHeuristic, DetectedChanges } from "../../../src/analyzers/types.js";
import {
  changedInRange,
  codeChangesSince,
  parseHunks,
  parseNameStatus,
  sourceEditsSince,
  type CodeChangesResult,
} from "../../../src/analyzers/code-changes.js";
import { FileLock } from "../../../src/utils/file-lock.js";
import { rangeSize } from "../../../src/analyzers/range-size.js";
import { decisionKey, describeDocstring, extractedElementId, modelAddName, needsAttributesCard, sameFact } from "../../../src/analyzers/extraction-plan.js";
import { TEST_PATH, namedRoutePath, routesCalledIn } from "../../../src/analyzers/cards/routes.js";
import { changesetDiscardHandler, changesetUnstageHandler } from "../../../src/mcp/tools/changeset-editing.js";
import { generateElementId } from "../../../src/utils/id-generator.js";
import { registeredInputSchema, registeredToolNames } from "../../../src/mcp/tool-registry.js";
import { drMcpAllowedTools } from "../../../src/coding-agents/drbot-mcp.js";
import { changesetOnlyRefusal } from "../../../src/mcp/changeset-only.js";
import { loadModel } from "../../../src/mcp/tools/shared.js";
import {
  CBM,
  CONFIG,
  CONTROLLER_FILE,
  HELPERS_FILE,
  OWNER_FILE,
  P,
  SERVICE_FILE,
  TEST_FILE,
  fakeGraph,
  springProject,
  type FakeCallEvidence,
  type FakeNode,
  type FakeProject,
} from "../../helpers/fake-cbm-graph.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { cardsNamed } from "../../../src/mcp/tools/codebase-extract-decide.js";

const HEAD = "1111111111111111111111111111111111111111";
const NEW_HEAD = "2222222222222222222222222222222222222222";
const META = { git_head: HEAD, timestamp: "2026-11-09T12:00:00.000Z", node_count: 120, edge_count: 340 };

function parse(result: any): any {
  return JSON.parse(result.content[0].text);
}
function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return parse(result);
}
function fail(result: any): any {
  expect(result.isError).toBe(true);
  return parse(result);
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  deps: CodebaseToolDeps;
  project: FakeProject;
  head: { value: string | null };
  changes: { value: CodeChangesResult | null };
  sinceCalls: string[];
  /** The routes the analyzer reads in the code (codeRoutes), or why it can't. */
  routes: Array<{ file: string; symbol: string }> | Error;
}

function harness(): Harness {
  const h: Harness = {
    project: springProject(),
    head: { value: HEAD },
    changes: { value: null },
    sinceCalls: [],
    routes: [],
    deps: undefined as unknown as CodebaseToolDeps,
  };
  const backend = {
    name: "cbm",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    // The graph is faked; cards, Tier 0 and the edge reads are the real code.
    extract: async (_projectRoot: string, options: any) => collectExtraction(fakeGraph(h.project), CONFIG, "cbm", options),
    codeRoutes: async () => {
      if (h.routes instanceof Error) throw h.routes;
      return h.routes;
    },
  } as unknown as AnalyzerBackend;
  const spawn: SpawnFn = () => Object.assign(new EventEmitter(), { pid: 60000, unref() {} }) as any;
  h.deps = {
    getAnalyzer: async (name) => (name === "cbm" ? backend : undefined),
    discover: async () => ({ found: [], selected: "cbm" }),
    spawn,
    drCommand: { command: "/usr/bin/node", args: ["/opt/dr/dist/cli.js"] },
    isAlive: () => true,
    gitHead: () => h.head.value,
    codeChanges: async (_root, since) => {
      h.sinceCalls.push(since);
      if (!h.changes.value) throw new Error("no changes configured");
      return h.changes.value;
    },
  };
  return h;
}

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  rootPath = await realpath(
    await (async () => {
      const dir = join(tmpdir(), `dr-mcp-extract-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      await mkdir(dir, { recursive: true });
      return dir;
    })()
  );
  await Model.init(rootPath, { name: "Extract Test Model", version: "0.1.0" });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

async function indexed(): Promise<void> {
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  await writeIndexMeta(META, rootPath, "cbm");
}

/** The base model's files (everything under model/), with their content. */
async function baseModelFiles(): Promise<Record<string, string>> {
  const dir = join(rootPath, "documentation-robotics", "model");
  const files: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    files[file] = await readFile(file, "utf-8");
  }
  return files;
}

async function changesetOf(id: string) {
  clearModelCache();
  const model = await Model.load(rootPath);
  return (await new StagingAreaManager(rootPath, model).load(id))!;
}

/** Add an element to the base model (no changeset active). */
async function addToBase(args: Record<string, unknown>): Promise<void> {
  ok(await modelAddHandler({ rootPath, ...(args as any) }));
  clearModelCache();
}

/**
 * Changed lines for a since range in which every line of these files is new (as git reports a file
 * the range adds). A since run lists the cards the range changed, so a fixture says which lines
 * changed, as codeChangesSince always does.
 */
function allLines(...files: string[]): NonNullable<CodeChangesResult["hunks"]> {
  const hunks: NonNullable<CodeChangesResult["hunks"]> = new Map();
  for (const file of files) hunks.set(file, "all");
  return hunks;
}

const OPERATION = "api.operation.get-owners-owner-id";
const HANDLER = "application.applicationfunction.owner-controller-show-owner";
const INTERFACE = "application.applicationinterface.owner-controller";
const SCHEMA = "data-model.objectschema.owner";
const TEST_SKETCH = "testing.testcasesketch.owner-tests-test-show-owner";
/**
 * OwnerTests.java is named after Owner.java: a test case of it that no call links to anything
 * tests the element that owns Owner.java (#1181), inferred from the name.
 */
const INFERRED_TEST = `${TEST_SKETCH}::tests::data-model.objectschema.owner`;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("codebase_extract", () => {
  it("accepts every list a shortened list's hint names, and reads a run's contradicted gaps by it", async () => {
    // The hints of these four named a list the schema refused
    const schema = registeredInputSchema("codebase_extract", codebaseExtractTool.inputSchema);
    for (const list of ["contradictedGaps", "retiredDecisions", "rules"]) {
      expect({ list, accepted: schema.safeParse({ list }).success }).toEqual({ list, accepted: true });
    }

    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    // The handler, as extraction stages it, in the base model with an accepted gap for the
    // operation that realizes it: the code then contradicts the gap
    const first = ok(await handler({ rootPath }));
    const record = (await changesetOf(first.changeset.id)).changes.find((c) => c.elementId === HANDLER)!.after as Record<string, unknown>;
    ok(await changesetDiscardHandler({ changeset: first.changeset.id, confirm: true, rootPath }));
    const gap = {
      direction: "incoming",
      predicate: "realizes",
      other_spec_node_id: "api.operation",
      reason: "test",
      decided_by: "test",
      decided_at: "2026-11-25T00:00:00.000Z",
      changeset: "test",
    };
    await writeFile(
      join(rootPath, "documentation-robotics/model/05_application/application_function.yaml"),
      JSON.stringify({ [HANDLER]: { ...record, accepted_gaps: [gap] } })
    );
    clearModelCache();

    const run = ok(await handler({ rootPath }));
    expect(run.acceptedGaps.contradicted.total).toBe(1);
    const listed = ok(await handler({ rootPath, list: "contradictedGaps" }));
    expect(listed.items).toEqual(run.acceptedGaps.contradicted.items);
  });

  it("does not stage a relationship type the spec the model declares lacks, and says so (#1411)", async () => {
    await indexed();
    // A test case tests an object schema only from spec 0.12.0
    const manifestPath = join(rootPath, "documentation-robotics/model/manifest.yaml");
    await writeFile(manifestPath, (await readFile(manifestPath, "utf-8")).replace(/^spec_version:.*$/m, "spec_version: 0.11.0"));
    clearModelCache();
    const h = harness();

    const result = ok(await createCodebaseExtractHandler(h.deps)({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));

    expect(result.staged.relationships).toBe(2);
    expect(result.declaredSpec.modelVersion).toBe("0.11.0");
    expect(result.declaredSpec.notStaged).toMatchObject({
      total: 1,
      items: [
        {
          kind: "relationship",
          id: `${TEST_SKETCH} --[tests]--> ${SCHEMA}`,
          type: "testing.testcasesketch.tests.data-model.objectschema",
          since: "0.12.0",
        },
      ],
    });
    // The reason is given once, for the whole list
    expect(result.declaredSpec.note).toContain("spec 0.11.0, the model's version, has no such type or relationship type");
    expect(result.declaredSpec.note).toContain("project_upgrade");
    const changeset = await changesetOf(result.changeset.id);
    expect(changeset.changes.some((c) => c.elementId === INFERRED_TEST)).toBe(false);

    // The whole list pages through list: "declaredSpecNotStaged"
    const listed = ok(await createCodebaseExtractHandler(h.deps)({ rootPath, list: "declaredSpecNotStaged" }));
    expect(listed.items).toHaveLength(1);
  });

  it("does not stage an element whose type the declared spec lacks, nor its relationships (#1411)", async () => {
    await indexed();
    // A business capability exists only from spec 0.10.0
    const manifestPath = join(rootPath, "documentation-robotics/model/manifest.yaml");
    await writeFile(manifestPath, (await readFile(manifestPath, "utf-8")).replace(/^spec_version:.*$/m, "spec_version: 0.9.0"));
    clearModelCache();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath, pageSize: 10 }));
    const helpers = first.undecided.items.find((c: any) => c.symbol === "Helpers");
    expect(helpers).toBeDefined();

    const run = ok(
      await handler({ rootPath, confirm: true, decide: [{ card: helpers.cardId, as: "business.businesscapability", reason: "test" }] })
    );
    const item = run.declaredSpec.notStaged.items.find((i: any) => i.kind === "element");
    expect(item).toMatchObject({ kind: "element", type: "business.businesscapability", since: "0.10.0" });
    const changeset = await changesetOf(run.changeset.id);
    expect(changeset.changes.some((c) => c.elementId === item.id)).toBe(false);
    expect(changeset.changes.some((c) => c.elementId.includes(item.id))).toBe(false);
  });

  it("a decide item whose attribute value is invalid says which value and what is allowed, not needs-attributes (#1750)", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    const first = ok(await handler({ rootPath, pageSize: 10 }));
    const helpers = first.undecided.items.find((c: any) => c.symbol === "Helpers");
    const decideWith = async (attributes: Record<string, unknown>) =>
      ok(await handler({ rootPath, verbose: true, confirm: true, decide: [{ card: helpers.cardId, as: "application.applicationcomponent", attributes, reason: "test" }] })).decide.results[0];

    // An enum value outside the allowed ones
    const enumResult = await decideWith({ type: "component" });
    expect(enumResult.status).toBe("invalid-attributes");
    expect(enumResult.reason).toContain("attribute 'type' was sent as \"component\"");
    expect(enumResult.reason).toContain("value must be one of [generic, external, internal, service-component");
    expect(enumResult.requiredAttributes).toBeDefined();

    // A value of the wrong type
    const typeResult = await decideWith({ type: ["generic"] });
    expect(typeResult.status).toBe("invalid-attributes");
    expect(typeResult.reason).toContain("attribute 'type' was sent as [\"generic\"]");
    expect(typeResult.reason).toContain("expected string");

    // A valid value stages it
    expect((await decideWith({ type: "internal" })).status).toBe("applied");
  });

  it("bootstraps an empty model into a new changeset, never the base model", async () => {
    await indexed();
    const h = harness();
    const before = await baseModelFiles();

    const result = ok(await createCodebaseExtractHandler(h.deps)({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));

    expect(result.changeset.name).toBe(`extract-${HEAD.slice(0, 7)}`);
    expect(result.changeset.created).toBe(true);
    // The cards block gives the cards left to decide, and the analyzer's own pre-decision tally apart: one number is the open one (#2226).
    expect(result.cards).toMatchObject({ open: 3, needsAttributes: 0, tier0: { cards: 8, decided: 5, rejected: 0, narrowed: 1, undecided: 2 } });
    expect(result.cards.cards).toBeUndefined();
    expect(result.open.cards).toBe(result.cards.open);
    expect(result.undecided.total).toBe(result.cards.open);
    expect(result.budget.open).toBe(result.cards.open);
    expect(result.interpret.cards).toBe(result.cards.open);
    expect(result.staged.adds).toBe(5);
    expect(result.staged.byLayer).toEqual({
      api: { adds: 1, updates: 0, relationships: 1 },
      application: { adds: 2, updates: 0, relationships: 1 },
      "data-model": { adds: 1, updates: 0, relationships: 0 },
      testing: { adds: 1, updates: 0, relationships: 1 },
    });
    // The two from the code, and the test case's link inferred from its file's name.
    expect(result.staged.relationships).toBe(3);
    expect(result.testLinks).toMatchObject({ inferredFromFileName: 1 });
    expect(result.candidateDeletes.total).toBe(0);

    const changeset = await changesetOf(result.changeset.id);
    const adds = changeset.changes.filter((c) => c.type === "add");
    expect(adds.map((c) => c.elementId).sort()).toEqual([HANDLER, INTERFACE, OPERATION, SCHEMA, TEST_SKETCH].sort());
    const op = adds.find((c) => c.elementId === OPERATION)!.after as any;
    expect(op.attributes).toMatchObject({ http_method: "GET", http_path: "/owners/{ownerId}", operationId: "get-owners-owner-id", tags: "owners" });
    const schema = adds.find((c) => c.elementId === SCHEMA)!.after as any;
    expect(schema.description).toBe("An owner of pets.");
    expect(schema.attributes).toEqual({ type: "object" });
    expect(schema.source_reference).toEqual({ provenance: "extracted", locations: [{ file: OWNER_FILE, symbol: "Owner" }] });
    const handler = adds.find((c) => c.elementId === HANDLER)!.after as any;
    expect(handler.source_reference.locations).toEqual([{ file: CONTROLLER_FILE, symbol: "OwnerController.showOwner" }]);
    const rels = changeset.changes.filter((c) => c.type === "relationship-add").map((c) => c.elementId).sort();
    expect(rels).toEqual([`${OPERATION}::realizes::${HANDLER}`, `${HANDLER}::accesses::${SCHEMA}`, INFERRED_TEST].sort());

    // A constructor named after its class is not a card.
    expect(result.undecided.items.map((c: any) => c.symbol)).not.toContain("OwnerController.OwnerController");
    expect(await baseModelFiles()).toEqual(before);
  });

  it("stages nothing when re-run on unchanged code", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    const count = (await changesetOf(first.changeset.id)).changes.length;

    const again = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect(again.changeset).toMatchObject({ id: first.changeset.id, created: false });
    expect(again.staged).toMatchObject({ adds: 0, updates: 0, relationships: 0 });
    expect(again.unchanged).toMatchObject({ elements: 5, relationships: 2 });
    expect((await changesetOf(first.changeset.id)).changes.length).toBe(count);
  });

  it("stages a changed symbol of the base model as an update, and leaves matched ones alone", async () => {
    await indexed();
    await addToBase({
      layer: "data-model",
      type: "objectschema",
      name: "Owner",
      description: "An owner of pets.",
      attributes: { type: "object" },
      sourceFile: OWNER_FILE,
      sourceSymbol: "Owner",
      sourceProvenance: "extracted",
    });
    const h = harness();
    const unchanged = ok(await createCodebaseExtractHandler(h.deps)({ changeset: "as-built-1", rootPath }));
    expect(unchanged.staged.updates).toBe(0);
    expect(unchanged.staged.adds).toBe(4);
    expect(unchanged.unchanged.elements).toBe(1);

    // The docstring changes in the code. The description is the one extraction wrote, so it follows.
    await writeFile(join(rootPath, ".dr", "analyzers", "extract", "descriptions.json"), JSON.stringify({ [SCHEMA]: "An owner of pets." }));
    h.project.nodes.find((n) => n.name === "Owner")!.docstring = "A pet owner, with contact details.";
    const changed = ok(await createCodebaseExtractHandler(h.deps)({ changeset: "as-built-2", rootPath }));
    expect(changed.staged.updates).toBe(1);
    expect(changed.staged.updated.items).toEqual([{ id: SCHEMA, fields: ["description"] }]);
    const update = (await changesetOf(changed.changeset.id)).changes.find((c) => c.type === "update")!;
    expect(update.elementId).toBe(SCHEMA);
    expect((update.before as any).description).toBe("An owner of pets.");
    expect((update.after as any).description).toBe("A pet owner, with contact details.");
  });

  it("never overwrites a description someone wrote, and fills an empty one", async () => {
    await indexed();
    await addToBase({
      layer: "data-model",
      type: "objectschema",
      name: "Owner",
      description: "Written by the agent.",
      attributes: { type: "object" },
      sourceFile: OWNER_FILE,
      sourceSymbol: "Owner",
      sourceProvenance: "extracted",
    });
    await addToBase({
      layer: "application",
      type: "applicationinterface",
      name: "Owner Controller",
      attributes: { protocol: "HTTP" },
      sourceFile: CONTROLLER_FILE,
      sourceSymbol: "OwnerController",
      sourceProvenance: "extracted",
    });
    const h = harness();
    h.project.nodes.find((n) => n.name === "OwnerController")!.docstring = "Pages for owners.";
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    expect(result.staged.updated.items).toEqual([{ id: "application.applicationinterface.owner-controller", fields: ["description"] }]);
  });

  it("folds a change into an add the extraction changeset already stages", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    h.project.nodes.find((n) => n.name === "Owner")!.docstring = "Someone who owns pets.";
    const again = ok(await handler({ rootPath }));
    expect(again.staged.updates).toBe(1);
    const changeset = await changesetOf(first.changeset.id);
    expect(changeset.changes.filter((c) => c.type === "update")).toHaveLength(0);
    expect((changeset.changes.find((c) => c.elementId === SCHEMA)!.after as any).description).toBe("Someone who owns pets.");
  });

  it("limits the run to files changed since a ref", async () => {
    await indexed();
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set([OWNER_FILE]), deleted: new Map() };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(h.sinceCalls).toEqual(["main"]);
    expect(result.scope).toMatchObject({ since: "main", base: "abc123", changedFiles: 1 });
    expect(result.cards.tier0.cards).toBe(1);
    expect(result.staged.adds).toBe(1);
    const changeset = await changesetOf(result.changeset.id);
    expect(changeset.changes.map((c) => c.elementId)).toEqual([SCHEMA]);
  });

  it("records the merge base of a since run, so a later verify can say the record's base moved (#2090)", async () => {
    await indexed();
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set([OWNER_FILE]), deleted: new Map() };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    const record = JSON.parse(await readFile(join(rootPath, ".dr", "analyzers", "extract", `${result.changeset.id}.json`), "utf-8"));
    expect(record).toMatchObject({ since: "main", base: "abc123" });
    // The committed summary carries it to another checkout.
    const summary = JSON.parse(await readFile(join(rootPath, "documentation-robotics", "changesets", result.changeset.id, "extraction.json"), "utf-8"));
    expect(summary).toMatchObject({ since: "main", base: "abc123" });
    expect((await readExtractionRecord(rootPath, { id: result.changeset.id, name: result.changeset.name }))?.read).toMatchObject({ since: "main", base: "abc123" });
  });

  it("lists route registrations no Route card covers, for the agent to check, and stages nothing for them (#1722)", async () => {
    await indexed();
    const h = harness();
    const files: Record<string, string> = { "src/share.ts": 'shareRoutes.post("/share", handler);\nshareRoutes.get("/share/:id", handler);' };
    h.deps.codebaseFiles = () => ({ files: Object.keys(files), read: (f) => files[f] });
    h.changes.value = { base: "abc123", changed: new Set(["src/share.ts"]), deleted: new Map() };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(result.staged.adds).toBe(0);
    expect(result.routeCandidates.items.map((c: any) => `${c.method} ${c.path} ${c.file}:${c.line}`)).toEqual([
      "POST /share src/share.ts:1",
      "GET /share/:id src/share.ts:2",
    ]);
    expect(result.routeCandidates.items[0].check).toContain("mounted");
    expect(result.routeCandidates.note).toContain("never counted as missing");
  });

  it("lists only the route lines the range changed, counts the changed file's other registrations, and says when the changed lines were not read (#2521)", async () => {
    await indexed();
    const h = harness();
    const files: Record<string, string> = {
      "src/server.ts": ['this.app.all("/mcp", mcpHandler);', "", "", 'this.app.get("/central/health", centralHealth);'].join("\n"),
    };
    h.deps.codebaseFiles = () => ({ files: Object.keys(files), read: (f) => files[f] });
    h.changes.value = { base: "abc123", changed: new Set(["src/server.ts"]), deleted: new Map(), hunks: new Map([["src/server.ts", [[4, 4]]]]) };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(result.routeCandidates.items.map((c: any) => `${c.method} ${c.path} ${c.file}:${c.line}`)).toEqual(["GET /central/health src/server.ts:4"]);
    expect(result.routeCandidates.outsideChangedLines).toBe(1);
    expect(result.routeCandidates.changedLinesUnread).toBeUndefined();
    expect(result.routeCandidates.note).toContain("outsideChangedLines");

    // Only registrations outside the changed lines: no candidate, and the count says they were seen.
    h.changes.value = { base: "abc123", changed: new Set(["src/server.ts"]), deleted: new Map(), hunks: new Map([["src/server.ts", [[2, 3]]]]) };
    const outside = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(outside.routeCandidates).toMatchObject({ total: 0, outsideChangedLines: 2 });

    // The changed lines couldn't be read: the whole file is listed, and the answer says so.
    h.changes.value = { base: "abc123", changed: new Set(["src/server.ts"]), deleted: new Map(), hunks: new Map(), hunksError: "git diff failed" };
    const unread = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(unread.routeCandidates.items.map((c: any) => c.line)).toEqual([1, 4]);
    expect(unread.routeCandidates.changedLinesUnread).toContain("could not be read");
  });

  it("hides a registration only behind a served Route card or the graph's own edge from that file, and counts candidates by file (#2062)", async () => {
    await indexed();
    const h = harness();
    // The graph has POST /v1/users only as a client's call from src/client.ts: an unhandled card.
    h.project.nodes.push(
      { label: "Route", name: "__route__POST__/v1/users", qualified_name: "__route__POST__/v1/users", file_path: "", method: "POST" },
      { label: "Function", name: "createUser", qualified_name: qnOf("src/client.ts", "createUser"), file_path: "src/client.ts" }
    );
    h.project.edges.push({ type: "HTTP_CALLS", from: qnOf("src/client.ts", "createUser"), to: "__route__POST__/v1/users" });
    const files: Record<string, string> = {
      "src/client.ts": 'api.post("/v1/users", body);',
      "src/server.go": 'mux.HandleFunc("POST /v1/users", create)\n/** app.get("/doc", handler) in a doc comment */\nmux.HandleFunc("GET /v1/feeds", feeds)',
    };
    h.deps.codebaseFiles = () => ({ files: Object.keys(files), read: (f) => files[f] });
    h.changes.value = { base: "abc123", changed: new Set(Object.keys(files)), deleted: new Map() };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    // The client's line is on the card the graph already has; the server's registration of the same route is not.
    expect(result.routeCandidates.items.map((c: any) => `${c.method} ${c.path} ${c.file}:${c.line}`)).toEqual([
      "POST /v1/users src/server.go:1",
      "GET /v1/feeds src/server.go:3",
    ]);
    expect(result.routeCandidates.byFile).toEqual([{ file: "src/server.go", candidates: 2 }]);
    // The route's card is outside this run's range (no file in it), yet its reach still hides the client's line.
    expect(result.undecided.items.find((c: any) => c.symbol === "POST /v1/users")).toBeUndefined();
    // Without a range, the card is there with its reach.
    h.changes.value = null as any;
    const whole = ok(await createCodebaseExtractHandler(h.deps)({ rootPath, changeset: "whole", intent: "the whole codebase", pageSize: 100 }));
    const card = whole.undecided.items.find((c: any) => c.symbol === "POST /v1/users");
    expect(card).toMatchObject({ kind: "unhandled-route", reach: { edges: { HTTP_CALLS: 1 }, files: ["src/client.ts"] } });
  });

  it("lists changed non-source files and the folders code names, never as drift or staged (#1196)", async () => {
    await indexed();
    const h = harness();
    const files: Record<string, string> = {
      "integration/three-act/act1.layer.json": "{}",
      "integration/three-act/act2.layer.json": "{}",
      "tests/three-act.test.ts": 'readFileSync("integration/three-act/act1.layer.json")',
    };
    h.deps.codebaseFiles = () => ({ files: Object.keys(files), read: (f) => files[f] });
    h.changes.value = { base: "abc123", changed: new Set(["integration/three-act/act1.layer.json", "integration/three-act/act2.layer.json"]), deleted: new Map() };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(result.staged.adds).toBe(0);
    expect(result.contentChanges.items).toEqual([
      expect.objectContaining({ folder: "integration/three-act", changed: 2, deleted: 0, referencedBy: expect.objectContaining({ tests: 1 }) }),
    ]);
    expect(result.storeCandidates.items[0]).toMatchObject({
      kind: "content-folder",
      folder: "integration/three-act",
      changedInRange: { files: 2 },
      suggestion: { type: "database", attributes: { paradigm: "FILE_STORE" } },
    });
    expect(result.message).toContain("contentChanges");
    expect(result.message).toContain("not drift");
    // Read in full from the run's record.
    const listed = ok(await createCodebaseExtractHandler(h.deps)({ list: "contentChanges", rootPath }));
    expect(listed.total).toBe(1);
    expect(result.changeset).toBeNull();
  });

  it("lists only the folders and write calls the range touched, counting the rest with the list call that reads them (#2726)", async () => {
    await indexed();
    const h = harness();
    const files: Record<string, string> = {
      "a/one.json": "{}",
      "b/two.json": "{}",
      "src/a.ts": 'readFileSync("a/one.json");',
      "src/b.ts": 'readFileSync("b/two.json");',
      "src/log.ts": 'fs.writeFileSync(logFile, "x");',
    };
    h.deps.codebaseFiles = () => ({ files: Object.keys(files), read: (f) => files[f] });
    const handler = createCodebaseExtractHandler(h.deps);
    h.changes.value = { base: "abc123", changed: new Set(["b/two.json"]), deleted: new Map() };
    const result = ok(await handler({ since: "main", rootPath }));
    expect(result.storeCandidates).toMatchObject({ total: 1, outsideRange: { count: 1 }, unplacedWrites: { total: 0, outsideRange: { count: 1 } } });
    expect(result.storeCandidates.items.map((c: any) => c.folder)).toEqual(["b"]);
    expect(result.storeCandidates.outsideRange.more).toContain('list: "storeCandidates" and offset: 1');
    // Nothing of the range to list: one sentence names the call for both.
    expect(result.storeCandidates.unplacedWrites.more).toContain('list: "unplacedWrites" lists the 1 the range did not touch');
    // The record holds them all, the range's first.
    expect(ok(await handler({ list: "storeCandidates", offset: 1, rootPath })).items.map((c: any) => c.folder)).toEqual(["a"]);
    expect(ok(await handler({ list: "storeCandidates", rootPath })).items.map((c: any) => c.folder)).toEqual(["b", "a"]);
    // A run with no since lists every one, as before.
    const whole = ok(await handler({ changeset: "whole", rootPath }));
    expect(whole.storeCandidates.items.map((c: any) => c.folder)).toEqual(["a", "b"]);
    expect(whole.storeCandidates.outsideRange).toBeUndefined();
    expect(whole.storeCandidates.unplacedWrites.total).toBe(1);
  });

  it("counts what a run of some files leaves out as outside its files or the range (#2726)", async () => {
    await indexed();
    const h = harness();
    const files: Record<string, string> = { "a/one.json": "{}", "b/two.json": "{}", "src/a.ts": 'readFileSync("a/one.json");', "src/b.ts": 'readFileSync("b/two.json");' };
    h.deps.codebaseFiles = () => ({ files: Object.keys(files), read: (f) => files[f] });
    h.changes.value = { base: "abc123", changed: new Set(["a/one.json", "b/two.json"]), deleted: new Map() };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", files: ["b/two.json"], rootPath }));
    // The range changed a/ too: it is not said that it did not.
    expect(result.storeCandidates.outsideRange.more).toContain("1 not in this run's files or not touched by the range");
  });

  it("lists the unmodelled calls a changed symbol makes, by its lines when the analyzer names no changed symbols (#2726)", async () => {
    await indexed();
    const h = harness();
    const fn = (name: string, start: number) => ({ label: "Function", name, qualified_name: `${P}.src.scripts.${name}`, file_path: "src/scripts/run.ts", start_line: start, end_line: start + 8, source: `export function ${name}() {}` });
    const changed = fn("changedCaller", 1);
    const kept = fn("keptCaller", 11);
    const far = (name: string) => ({ ...fn(name, 1), qualified_name: `${P}.src.lib.${name}`, file_path: "src/lib.ts" });
    h.project.nodes.push(changed, kept, far("changedHelper"), far("keptHelper"));
    for (const [from, to] of [[changed, "changedHelper"], [kept, "keptHelper"]] as const) {
      h.project.edges.push({ type: "CALLS", from: from.qualified_name, to: `${P}.src.lib.${to}`, evidence: { strategy: "lsp_ts_import", confidence: 0.95, candidates: 1, callee: to, importance: 4 } });
    }
    h.changes.value = { base: "abc123", changed: new Set(["src/scripts/run.ts"]), deleted: new Map(), hunks: new Map([["src/scripts/run.ts", [[2, 2]]]]) };
    const handler = createCodebaseExtractHandler(h.deps);
    ok(
      await modelAddHandler({
        elements: [changed, kept].map((n) => ({ layer: "application", type: "applicationfunction", name: n.name, sourceFile: n.file_path, sourceSymbol: n.name, sourceProvenance: "extracted" as const })),
        rootPath,
      })
    );
    clearModelCache();
    const result = ok(await handler({ since: "main", changeset: "calls", intent: "calls", detail: "full", rootPath }));
    expect(result.unchanged.unmodelledCalls.items.map((c: any) => c.callee)).toEqual([expect.stringContaining("changedHelper")]);
    expect(result.unchanged.unmodelledCalls.outsideRange.count).toBe(1);
    expect(ok(await handler({ list: "unmodelledCalls", changeset: "calls", rootPath })).items.map((c: any) => c.callee)).toEqual([
      expect.stringContaining("changedHelper"),
      expect.stringContaining("keptHelper"),
    ]);
  });

  it("puts a directory the code writes, its writer and its hashed key on a card, staging nothing (#1205)", async () => {
    await indexed();
    const h = harness();
    const files: Record<string, string> = {
      "src/main/cache.ts": [
        "const dir = path.join(app.getPath('userData'), 'analysis-cache');",
        "export function put(file: string, data: Buffer) {",
        "  const st = fs.statSync(file);",
        '  const key = crypto.createHash("sha256").update(`${file}|${st.size}|${st.mtimeMs}`).digest("hex");',
        "  fs.writeFileSync(path.join(dir, `${key}.bin`), data);",
        "}",
      ].join("\n"),
    };
    h.deps.codebaseFiles = () => ({ files: Object.keys(files), read: (f) => files[f] });
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    // Evidence only: nothing in the data-store layer was staged for it.
    expect(JSON.stringify(result.staged.byLayer)).not.toContain("data-store");
    expect(result.storeCandidates.items).toEqual([
      expect.objectContaining({
        kind: "written-directory",
        directory: "app.getPath('userData') / 'analysis-cache'",
        writers: [expect.objectContaining({ file: "src/main/cache.ts", line: 5 })],
        suggestion: expect.objectContaining({ attributes: { engine: "filesystem", paradigm: "FILE_STORE" } }),
      }),
    ]);
    const keyText = result.storeCandidates.items[0].keyDerivation.map((k: any) => k.text).join("\n");
    expect(keyText).toContain("createHash");
    expect(keyText).toContain("st.size");
    expect(result.storeCandidates.items[0].check.length).toBeGreaterThan(0);
  });

  it("stages the delete of an element whose file was deleted in the range, marked with its origin, and keeps weaker evidence as a hint (#1375)", async () => {
    await indexed();
    await addToBase({
      layer: "application",
      type: "applicationcomponent",
      name: "Legacy Importer",
      attributes: { type: "internal" },
      sourceFile: "src/legacy/Importer.java",
      sourceSymbol: "Importer",
      sourceProvenance: "extracted",
    });
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set([OWNER_FILE]), deleted: new Map([["src/legacy/Importer.java", null]]) };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], since: "main", rootPath }));
    expect(result.staged.deleted.items).toEqual([
      expect.objectContaining({
        id: "application.applicationcomponent.legacy-importer",
        evidence: "file-deleted",
        file: "src/legacy/Importer.java",
      }),
    ]);
    expect(result.candidateDeletes.items).toEqual([]);
    const changeset = await changesetOf(result.changeset.id);
    const deletes = changeset.changes.filter((c) => c.type === "delete");
    expect(deletes.map((c) => c.elementId)).toEqual(["application.applicationcomponent.legacy-importer"]);
    expect(deletes[0].origin).toEqual({ by: "agent", suggestedBy: "candidate-delete:file-deleted" });

    // Without since, a missing file is the evidence.
    const all = ok(await createCodebaseExtractHandler(h.deps)({ changeset: "whole", rootPath }));
    expect(all.candidateDeletes.items.map((d: any) => [d.id, d.evidence])).toEqual([
      ["application.applicationcomponent.legacy-importer", "file-missing"],
    ]);
  });

  it("answers on an index stale in only some files: candidate deletes in them are held out as not checked, with the call that re-indexes (#2603)", async () => {
    await indexed();
    for (const [name, file] of [
      ["Legacy Importer", "src/legacy/Importer.java"],
      ["Other Importer", "src/other/Importer.java"],
    ] as const) {
      await addToBase({
        layer: "application",
        type: "applicationcomponent",
        name,
        attributes: { type: "internal" },
        sourceFile: file,
        sourceSymbol: "Importer",
        sourceProvenance: "extracted",
      });
    }
    const h = harness();
    h.head.value = NEW_HEAD;
    // A commit since the index changed one of the two files the elements name: the graph holds it as it was.
    h.deps.committedChanges = async () => ["src/legacy/Importer.java"];
    for (const args of [{ changeset: "whole", autoIndex: false }, { changeset: "whole", preview: true }]) {
      const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath, ...args }));
      expect(result.staleIndex).toMatchObject({
        refresh: `codebase_index ${JSON.stringify({ wait: 30, rootPath })}`,
        total: 1,
        first: ["src/legacy/Importer.java"],
        held: { kind: "staleIndex", candidateDeletes: { count: 1, first: [{ id: "application.applicationcomponent.legacy-importer", file: "src/legacy/Importer.java" }] } },
      });
      expect(result.staleIndex.note).toContain("src/legacy/Importer.java");
      expect(result.index.state).toBe("stale");
      // The element in a file the index is current for is still judged; the held one is neither a candidate delete nor missing.
      if (args.preview) expect(result.candidateDeletes).toBe(1);
      else expect(result.candidateDeletes.items.map((d: any) => d.id)).toEqual(["application.applicationcomponent.other-importer"]);
    }
  });

  it("lists every held delete: the first ten in staleIndex, the rest one list call away, in pages (#2609)", async () => {
    await indexed();
    const files = Array.from({ length: 12 }, (_, i) => `src/legacy/Importer${String(i).padStart(2, "0")}.java`);
    for (const [i, file] of files.entries()) {
      await addToBase({
        layer: "application",
        type: "applicationcomponent",
        name: `Legacy Importer ${String(i).padStart(2, "0")}`,
        attributes: { type: "internal" },
        sourceFile: file,
        sourceSymbol: "Importer",
        sourceProvenance: "extracted",
      });
    }
    const h = harness();
    h.head.value = NEW_HEAD;
    h.deps.committedChanges = async () => files;
    const handler = createCodebaseExtractHandler(h.deps);
    const result = ok(await handler({ rootPath, changeset: "whole", autoIndex: false }));
    const held = result.staleIndex.held.candidateDeletes;
    expect(held.count).toBe(12);
    expect(held.first).toHaveLength(10);
    expect(held.more).toContain('list: "heldDeletes"');
    expect(held.more).toContain("offset: 10");
    // None is a candidate delete, and the answer never counts them as missing.
    expect(result.candidateDeletes.items).toEqual([]);
    // The call in `more` reads the rest, and the list pages from the start through all twelve.
    const rest = ok(await handler({ rootPath, changeset: "whole", list: "heldDeletes", offset: 10 }));
    expect(rest).toMatchObject({ list: "heldDeletes", total: 12, returned: 2 });
    const everyId: string[] = [];
    for (let offset = 0; offset < 12; offset += 5) {
      const page = ok(await handler({ rootPath, changeset: "whole", list: "heldDeletes", limit: 5, offset }));
      expect(page.total).toBe(12);
      everyId.push(...page.items.map((d: any) => d.id));
    }
    expect(everyId).toEqual(Array.from({ length: 12 }, (_, i) => `application.applicationcomponent.legacy-importer-${String(i).padStart(2, "0")}`));
    expect(rest.items[0]).toMatchObject({ layer: "application", type: "applicationcomponent", file: files[10], symbol: "Importer" });
  });

  it("lists the sketches held for a stale file, once each with the locations held, and says the call that lists them (#2609)", async () => {
    await indexed();
    const stale = "src/test/quoted.test.ts";
    const current = "src/test/current.test.ts";
    await mkdir(join(rootPath, "src", "test"), { recursive: true });
    const text = ['scenario("a title only a custom function names", () => {});', ""].join("\n");
    await writeFile(join(rootPath, stale), text);
    await writeFile(join(rootPath, current), text);
    const symbol = "a title only a custom function names";
    // One sketch with a location in each file: the stale one is held, the current one stays listed, and the sketch is one entry in each.
    ok(
      await modelAddHandler({
        rootPath,
        layer: "testing",
        type: "testcasesketch",
        name: symbol,
        attributes: { status: "automated" },
        sourceFile: stale,
        sourceSymbol: symbol,
        sourceProvenance: "extracted",
      } as any)
    );
    clearModelCache();
    ok(await modelUpdateHandler({ rootPath, id: "testing.testcasesketch.a-title-only-a-custom-function-names", addSourceLocation: { file: current, symbol } } as any));
    clearModelCache();
    const h = harness();
    h.head.value = NEW_HEAD;
    h.deps.committedChanges = async () => [stale];
    h.project.modules = [
      { file: stale, qualified_name: `${P}.src.test.quoted`, is_test: true },
      { file: current, qualified_name: `${P}.src.test.current`, is_test: true },
    ];
    const fake = (await h.deps.getAnalyzer("cbm"))!;
    const reading = { ...fake, extract: async (root: string, options: any) => fake.extract!(root, { ...options, sourceRoot: rootPath }) } as unknown as AnalyzerBackend;
    const handler = createCodebaseExtractHandler({ ...h.deps, getAnalyzer: async () => reading });
    const result = ok(await handler({ rootPath, changeset: "whole", autoIndex: false }));
    expect(result.sketchesToCheck.items).toEqual([expect.objectContaining({ locations: [{ file: current, symbol }] })]);
    expect(result.staleIndex.held.sketchesToCheck).toMatchObject({ count: 1, first: [{ locations: [{ file: stale, symbol }] }] });
    const listed = ok(await handler({ rootPath, changeset: "whole", list: "heldSketches" }));
    expect(listed).toMatchObject({ list: "heldSketches", total: 1 });
    expect(listed.items[0]).toMatchObject({ id: "testing.testcasesketch.a-title-only-a-custom-function-names", why: "title-still-quoted", locations: [{ file: stale, symbol }] });
    expect(listed.items[0].detail).toContain(stale);
  });

  it("answers a since run and a verify-mode run on a partly stale index, holding the stale file's deletes out (#2609)", async () => {
    await indexed();
    for (const [name, file] of [
      ["Legacy Importer", "src/legacy/Importer.java"],
      ["Other Importer", "src/other/Importer.java"],
    ] as const) {
      await addToBase({
        layer: "application",
        type: "applicationcomponent",
        name,
        attributes: { type: "internal" },
        sourceFile: file,
        sourceSymbol: "Importer",
        sourceProvenance: "extracted",
      });
    }
    const h = harness();
    h.head.value = NEW_HEAD;
    h.deps.committedChanges = async () => ["src/legacy/Importer.java"];
    // The range deleted both files: without the stale index the run would offer both elements for deletion.
    h.changes.value = {
      base: "abc1234def",
      changed: new Set(["src/empty.ts"]),
      deleted: new Map([
        ["src/legacy/Importer.java", null],
        ["src/other/Importer.java", null],
      ]),
    };
    const handler = createCodebaseExtractHandler(h.deps);
    const since = ok(await handler({ rootPath, since: "main", autoIndex: false }));
    expect(since.staleIndex).toMatchObject({
      total: 1,
      first: ["src/legacy/Importer.java"],
      held: { kind: "staleIndex", candidateDeletes: { count: 1, first: [{ id: "application.applicationcomponent.legacy-importer", file: "src/legacy/Importer.java" }] } },
    });
    expect(since.candidateDeletes.items.map((d: any) => d.id)).toEqual(["application.applicationcomponent.other-importer"]);
    expect(ok(await handler({ rootPath, since: "main", list: "heldDeletes" })).items.map((d: any) => d.id)).toEqual(["application.applicationcomponent.legacy-importer"]);

    // Verify mode: with a plan active, a since run makes no as-built changeset; the stale block and the held list still come with it.
    const plan = ok(await changesetCreateHandler({ name: "importer-plan", rootPath }));
    const verify = ok(await handler({ rootPath, since: "main", autoIndex: false }));
    expect(verify.changeset).toBeNull();
    expect(verify.staleIndex.held.candidateDeletes).toMatchObject({ count: 1, first: [{ id: "application.applicationcomponent.legacy-importer" }] });
    expect(verify.candidateDeletes.items.map((d: any) => d.id)).toEqual(["application.applicationcomponent.other-importer"]);
    expect(verify.index.state).toBe("stale");
    // The plan stays the active changeset: holding deletes out stages and deletes nothing.
    clearModelCache();
    expect(await new StagingAreaManager(rootPath, await Model.load(rootPath)).getActiveId()).toBe(plan.id);
  });

  it("says an acceptDeletes item naming a delete held for a stale file is held, not that there was nothing to accept (#2603)", async () => {
    await indexed();
    for (const [name, file] of [
      ["Legacy Importer", "src/legacy/Importer.java"],
      ["Other Importer", "src/other/Importer.java"],
    ] as const) {
      await addToBase({
        layer: "application",
        type: "applicationcomponent",
        name,
        attributes: { type: "internal" },
        sourceFile: file,
        sourceSymbol: "Importer",
        sourceProvenance: "extracted",
      });
    }
    const h = harness();
    h.head.value = NEW_HEAD;
    h.deps.committedChanges = async () => ["src/legacy/Importer.java"];
    const result = ok(
      await createCodebaseExtractHandler(h.deps)({
        rootPath,
        changeset: "whole",
        autoIndex: false,
        acceptDeletes: [{ ids: ["application.applicationcomponent.legacy-importer"] }],
      })
    );
    const item = result.suggested.accepted.deletes.items[0];
    expect(item.matched).toBe(0);
    expect(item.message).toContain("held, not checked");
    expect(item.message).toContain("application.applicationcomponent.legacy-importer");
    expect(item.message).toContain("staleIndex.refresh");
    expect(item.message).not.toContain("nothing to accept");
  });

  it("refuses an index stale as a whole, or missing, naming the codebase_index call (#2603)", async () => {
    const h = harness();
    const missing = fail(await createCodebaseExtractHandler(h.deps)({ rootPath, preview: true }));
    expect(missing.error).toBe("The code is not indexed");
    await indexed();
    h.head.value = NEW_HEAD;
    h.deps.committedChanges = async () => null; // git can't compare the two commits: nothing says which files
    const stale = fail(await createCodebaseExtractHandler(h.deps)({ rootPath, preview: true }));
    expect(stale.error).toContain("The index is stale");
    expect(stale.suggestions[0]).toContain("codebase_index");
  });

  it("lists an element whose symbol the file no longer has, but not one whose name is still in the file", async () => {
    await indexed();
    await mkdir(join(rootPath, "src", "owner"), { recursive: true });
    await writeFile(join(rootPath, OWNER_FILE), "@Entity\npublic class Owner extends Person {\n  private String nickname;\n}\n");
    for (const [name, symbol] of [
      ["Owner Pets", "listPets"],
      ["Owner Nickname", "nickname"],
    ]) {
      await addToBase({
        layer: "application",
        type: "dataobject",
        name,
        sourceFile: OWNER_FILE,
        sourceSymbol: symbol,
        sourceProvenance: "extracted",
      });
    }
    const h = harness();
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    expect(result.candidateDeletes.items).toEqual([
      expect.objectContaining({ id: "application.dataobject.owner-pets", evidence: "symbol-missing", symbol: "listPets" }),
    ]);
  });

  it("lists a test sketch whose title the file still quotes but no read test has, instead of skipping it silently (#2600)", async () => {
    await indexed();
    const file = "src/test/quoted.test.ts";
    await mkdir(join(rootPath, "src", "test"), { recursive: true });
    // `scenario(...)` is a runner's own test function: the reader doesn't know it, so it reads no case for it.
    await writeFile(join(rootPath, file), ['it("read as a test", () => {});', 'scenario("a title only a custom function names", () => {});', ""].join("\n"));
    for (const symbol of ["read as a test", "a title only a custom function names", "a title nobody writes"]) {
      await addToBase({ layer: "testing", type: "testcasesketch", name: symbol, attributes: { status: "automated" }, sourceFile: file, sourceSymbol: symbol, sourceProvenance: "extracted" });
    }
    const h = harness();
    h.project.modules = [{ file, qualified_name: `${P}.src.test.quoted`, is_test: true }];
    // The cbm backend reads test files from the source root (the fake backend passes none).
    const fake = (await h.deps.getAnalyzer("cbm"))!;
    const reading = { ...fake, extract: async (root: string, options: any) => fake.extract!(root, { ...options, sourceRoot: rootPath }) } as unknown as AnalyzerBackend;
    const handler = createCodebaseExtractHandler({ ...h.deps, getAnalyzer: async () => reading });
    const result = ok(await handler({ rootPath }));
    // The quoted title is listed for the agent to check, with why; it is not a candidate delete, which keeps the one the file never writes.
    expect(result.candidateDeletes.items.filter((d: any) => d.layer === "testing").map((d: any) => d.symbol)).toEqual(["a title nobody writes"]);
    expect(result.sketchesToCheck.total).toBe(1);
    expect(result.sketchesToCheck.items).toEqual([
      expect.objectContaining({
        id: "testing.testcasesketch.a-title-only-a-custom-function-names",
        locations: [{ file, symbol: "a title only a custom function names" }],
        why: "title-still-quoted",
      }),
    ]);
    expect(result.sketchesToCheck.note).toContain("Not candidate deletes and not drift");
    expect(result.next.join(" ")).toContain("Check sketchesToCheck");
    // A later read reaches it by name.
    const listed = ok(await handler({ rootPath, list: "sketchesToCheck" }));
    expect(listed).toMatchObject({ list: "sketchesToCheck", total: 1 });
    expect(listed.items[0]).toMatchObject({ locations: [{ file, symbol: "a title only a custom function names" }] });
  });

  it("returns the undecided cards paged, and later pages from the last run", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ pageSize: 1, rootPath }));
    // Three cards are more than a page of one: the run groups them, and view reads the cards.
    expect(first.undecided).toMatchObject({ total: 3, pageSize: 1, pages: 3, groups: { total: 2, returned: 2 } });
    expect(first.undecided.items).toBeUndefined();
    expect(first.next.join(" ")).toContain("view: {} lists the cards a page at a time (3 pages)");
    // A grouped run lists no cards, so it points at the card pages for what each type requires.
    expect(first.undecided.requiredAttributes).toBeUndefined();
    expect(first.next.join(" ")).toContain("each page of cards, from view: {}, lists them under undecided.requiredAttributes");
    const listed = ok(await handler({ view: {}, pageSize: 1, rootPath }));
    expect(listed.undecided).toMatchObject({ total: 3, page: 1, pageSize: 1, pages: 3 });
    const [narrowed] = listed.undecided.items;
    expect(narrowed).toMatchObject({
      kind: "narrowed",
      symbol: "OwnerService",
      file: SERVICE_FILE,
      candidates: ["application.applicationservice", "application.applicationcomponent"],
      rule: "tier0_spring_service",
    });
    expect(narrowed.reason).toContain("choosing needs judgment");
    // What each candidate type requires, once per page, so the model_add below needs no refusal first (#1153).
    expect(listed.undecided.requiredAttributes).toEqual({
      "application.applicationcomponent": { type: "one of [generic, external, internal, service-component, runnable-unit]" },
      "application.applicationservice": { serviceType: "one of [synchronous, asynchronous, event-driven, batch]" },
    });
    expect(listed.next).toContain("page: 2");

    // The agent stages its decision for the first card; page 2 reads the stored cards.
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationservice",
        name: "Owner Service",
        attributes: { serviceType: "synchronous" },
        sourceFile: narrowed.file,
        sourceSymbol: narrowed.symbol,
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    const second = ok(await handler({ page: 2, pageSize: 1, rootPath }));
    expect(second.undecided.items).toHaveLength(1);
    expect(second.undecided.items[0]).toMatchObject({
      kind: "no-rule",
      label: "Class",
      symbol: "Helpers",
      suggestion: { as: "application.applicationcomponent", rule: "label-default:Class", confidence: "low", source: "label-default" },
    });
    // A no-rule card's label-default suggestion names a type too.
    expect(second.undecided.requiredAttributes).toEqual({
      "application.applicationcomponent": { type: "one of [generic, external, internal, service-component, runnable-unit]" },
    });
    const firstAgain = ok(await handler({ page: 1, pageSize: 1, rootPath }));
    // Page 1 again re-runs, and the decided card is gone: it is modelled now.
    expect(firstAgain.undecided.total).toBe(2);
    expect(firstAgain.unchanged.modelled).toBe(1);
  });

  it("leaves the active plan active, and names it (#2472)", async () => {
    await indexed();
    const plan = ok(await changesetCreateHandler({ name: "add-owner-page", rootPath }));
    const h = harness();
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    expect(result.plan).toEqual({ id: plan.id, name: "add-owner-page" });
    expect(result.stillActive).toEqual({ id: plan.id, name: "add-owner-page" });
    expect(result.changeset.active).toBe(false);
    // Without since it is a bootstrap (#1171), declared in its metadata.
    expect(result.changeset.purpose).toBe("bootstrap");
    expect((await changesetOf(result.changeset.id)).purpose).toBe("bootstrap");
    clearModelCache();
    const model = await Model.load(rootPath);
    expect(await new StagingAreaManager(rootPath, model).getActiveId()).toBe(plan.id);
    expect(result.next[0]).toContain(`pass changeset: "${result.changeset.id}" to model_add`);
    // The plan's own changes are not part of the as-built changeset.
    expect((await changesetOf(plan.id)).changes).toHaveLength(0);
  });

  it("feeds changeset_verify: the plan verifies against the extraction changeset", async () => {
    await indexed();
    ok(await changesetCreateHandler({ name: "owner-page", rootPath }));
    ok(
      await modelAddHandler({
        layer: "api",
        type: "operation",
        name: "GET /owners/{ownerId}",
        attributes: { operationId: "get-owners-owner-id", summary: "Show an owner", tags: "owners", http_method: "GET", http_path: "/owners/{ownerId}" },
        rootPath,
      })
    );
    ok(await modelAddHandler({ layer: "data-model", type: "objectschema", name: "Owner", attributes: { type: "object" }, rootPath }));
    const h = harness();
    const extraction = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    expect(extraction.plan.name).toBe("owner-page");

    clearModelCache();
    const report = ok(await changesetVerifyHandler({ detail: "full", changeset: "owner-page", against: { changeset: extraction.changeset.id }, rootPath }));
    expect(report.against.kind).toBe("changeset");
    expect(report.summary.elements).toMatchObject({ planned: 2, matched: 2, missing: 0 });
    expect(report.elements.matched.map((m: any) => m.built)).toEqual([OPERATION, SCHEMA]);
    // The operation matches by id: model_add and extraction derive the same one from the route's
    // name (#1225). Its summary differs, but extraction made its own up from the path (the code
    // states none), so it is not compared: unverifiable, never divergent (#1349).
    expect(report.elements.divergent).toEqual([]);
    expect(report.elements.matched[0].unverifiableFields).toEqual([{ field: "attributes.summary", planned: "Show an owner", built: "GET /owners/{ownerId}" }]);
    expect(report).not.toHaveProperty("verdict");
    // What the build has that the plan didn't: the handler, the interface and the test.
    expect(report.summary.elements.unplanned).toBe(3);
  });

  it("finds a hand-modelled element under the id an earlier rule gave its name, and adds no second copy", async () => {
    // "OwnerController" derives application.applicationinterface.owner-controller today. An element
    // of that name made under another rule keeps its id: extraction attaches the code to it.
    const EARLIER = "application.applicationinterface.ownercontroller";
    const { Model } = await import("../../../src/core/model.js");
    const { Layer } = await import("../../../src/core/layer.js");
    const { Element } = await import("../../../src/core/element.js");
    const model = await Model.load(rootPath);
    const layer = (await model.getLayer("application")) ?? new Layer("application");
    if (!(await model.getLayer("application"))) model.addLayer(layer);
    layer.addElement(
      new Element({
        id: "0b0f3c0e-5a55-4c58-9d8e-1a2b3c4d5e6f",
        path: EARLIER,
        spec_node_id: "application.applicationinterface",
        layer_id: "application",
        type: "applicationinterface",
        name: "OwnerController",
        attributes: {},
        layer: "application",
      })
    );
    await model.saveLayer("application");
    await model.saveManifest();
    clearModelCache();

    await indexed();
    const h = harness();
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    const changeset = await changesetOf(result.changeset.id);
    const ids = changeset.changes.filter((c) => c.type === "add" || c.type === "update").map((c) => [c.type, c.elementId]);
    expect(ids).toContainEqual(["update", EARLIER]);
    expect(ids.map(([, id]) => id)).not.toContain(INTERFACE);
    expect(result.staged.adds).toBe(4);
  });

  it("does not add a twin beside an element made under an earlier id rule that has code elsewhere", async () => {
    // "OwnerController" derives …owner-controller today. An element of that name at the earlier
    // id, tied to another file, is another declaration: the new one gets a qualified name and id,
    // as it did when both names gave one id, not the id the old element's name maps to now. The
    // other file still has the symbol (a file without it would mean the symbol moved, #2260).
    const EARLIER = "application.applicationinterface.ownercontroller";
    const { Model } = await import("../../../src/core/model.js");
    const { Layer } = await import("../../../src/core/layer.js");
    const { Element } = await import("../../../src/core/element.js");
    const model = await Model.load(rootPath);
    const layer = (await model.getLayer("application")) ?? new Layer("application");
    if (!(await model.getLayer("application"))) model.addLayer(layer);
    const element = new Element({
      id: "1b0f3c0e-5a55-4c58-9d8e-1a2b3c4d5e6f",
      path: EARLIER,
      spec_node_id: "application.applicationinterface",
      layer_id: "application",
      type: "applicationinterface",
      name: "OwnerController",
      attributes: {},
      layer: "application",
    });
    element.setSourceReference({ provenance: "extracted", locations: [{ file: "src/legacy/OwnerController.ts", symbol: "OwnerController" }] });
    await mkdir(join(rootPath, "src/legacy"), { recursive: true });
    await writeFile(join(rootPath, "src/legacy/OwnerController.ts"), "export class OwnerController {}\n");
    layer.addElement(element);
    await model.saveLayer("application");
    await model.saveManifest();
    clearModelCache();

    await indexed();
    const h = harness();
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    const changeset = await changesetOf(result.changeset.id);
    const added = changeset.changes.filter((c) => c.type === "add").map((c) => ({ id: c.elementId, name: (c.after as any).name }));
    expect(added.map((a) => a.id)).not.toContain(INTERFACE);
    const controller = added.filter((a) => a.id.startsWith("application.applicationinterface."));
    expect(controller).toHaveLength(1);
    expect(controller[0].name).not.toBe("OwnerController");
    expect(controller[0].name).toContain("OwnerController");
  });

  it("stages only the layers asked for", async () => {
    await indexed();
    const h = harness();
    const result = ok(await createCodebaseExtractHandler(h.deps)({ layers: ["api"], rootPath }));
    expect(Object.keys(result.staged.byLayer)).toEqual(["api"]);
    expect(result.staged.adds).toBe(1);
    const bad = fail(await createCodebaseExtractHandler(h.deps)({ layers: ["datastore"], rootPath }));
    expect(bad.error).toContain("Unknown layer");
  });

  it("with autoIndex: false, points at codebase_index when the index is missing, stale or still running", async () => {
    const h = harness();
    const missing = fail(await createCodebaseExtractHandler(h.deps)({ rootPath, autoIndex: false }));
    expect(missing.error).toBe("The code is not indexed");
    expect(missing.suggestions[0]).toContain("codebase_index");
    expect(missing.suggestions[0]).toContain("codebase_extract");

    await indexed();
    h.head.value = NEW_HEAD;
    const stale = fail(await createCodebaseExtractHandler(h.deps)({ rootPath, autoIndex: false }));
    expect(stale.error).toContain("stale");
    expect(stale.suggestions[0]).toContain("codebase_index");

    ok(await createCodebaseIndexHandler(h.deps)({ force: true, rootPath }));
    const running = fail(await createCodebaseExtractHandler(h.deps)({ rootPath, autoIndex: false }));
    expect(running.error).toContain("in progress");
    // Nothing was created.
    const model = await Model.load(rootPath);
    expect(await new StagingAreaManager(rootPath, model).list()).toHaveLength(0);
  });
});

describe("codebase_extract review fixes", () => {
  const OP_ATTRS = { operationId: "show-owner", summary: "Show an owner", tags: "owners" };

  it("B1: keeps an operation's named path parameters and trailing slash", async () => {
    await indexed();
    await addToBase({
      layer: "api",
      type: "operation",
      name: "Show Owner",
      attributes: { ...OP_ATTRS, http_method: "GET", http_path: "/owners/{ownerId}/" },
    });
    const h = harness();
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    expect(result.staged.adds).toBe(4);
    // Only the code location is new; method and path already say what the code says.
    expect(result.staged.updated.items).toEqual([{ id: "api.operation.show-owner", fields: ["source_reference"] }]);
    const update = (await changesetOf(result.changeset.id)).changes.find((c) => c.type === "update")!;
    expect((update.after as any).attributes).toMatchObject({ http_method: "GET", http_path: "/owners/{ownerId}/" });
  });

  it("B2: matches a route element by its symbol with a named parameter, without a duplicate", async () => {
    await indexed();
    await addToBase({
      layer: "api",
      type: "operation",
      name: "Show Owner",
      attributes: OP_ATTRS,
      sourceFile: CONTROLLER_FILE,
      sourceSymbol: "GET /owners/{ownerId}",
      sourceProvenance: "extracted",
    });
    const h = harness();
    const result = ok(await createCodebaseExtractHandler(h.deps)({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    const changes = (await changesetOf(result.changeset.id)).changes;
    expect(changes.some((c) => c.type === "add" && c.elementId.startsWith("api.operation."))).toBe(false);
    // It gains the method and path the code gives, and keeps its own location.
    expect(result.staged.updated.items).toEqual([
      { id: "api.operation.show-owner", fields: ["attributes.http_method", "attributes.http_path"] },
    ]);
    expect(changes.some((c) => c.type === "relationship-add" && c.elementId === `api.operation.show-owner::realizes::${HANDLER}`)).toBe(true);
  });

  it("#1559: a candidate delete for a retired route names the route that is it with scope segments added", async () => {
    await indexed();
    await mkdir(join(rootPath, "src", "owner"), { recursive: true });
    await writeFile(join(rootPath, CONTROLLER_FILE), "class OwnerController {}\n");
    await addToBase({
      layer: "api",
      type: "operation",
      name: "Show Pet",
      attributes: { ...OP_ATTRS, http_method: "GET", http_path: "/{ownerId}" },
      sourceFile: CONTROLLER_FILE,
      sourceSymbol: "GET /{ownerId}",
      sourceProvenance: "extracted",
    });
    const h = harness();
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    const gone = result.candidateDeletes.items.find((d: any) => d.id === "api.operation.show-pet");
    expect(gone).toMatchObject({ evidence: "symbol-missing", replacedByRoute: "GET /owners/{}" });
    expect(gone.detail).toContain("move this element's relationships");
    // Nothing is deleted or moved: the card only names it.
    expect((await changesetOf(result.changeset.id)).changes.some((c) => c.type === "delete")).toBe(false);
  });

  it("#1559: scopedReplacements names a route only for the segments an old one gained, and none when two tie", async () => {
    const { scopedReplacements } = await import("../../../src/analyzers/extraction-plan.js");
    const served = ["GET /api/projects/{}/proposals", "GET /api/projects/{}/checkouts/{}/proposals", "POST /api/projects/{}/proposals", "GET /api/other"];
    expect(scopedReplacements("GET /api/proposals", served)).toEqual(["GET /api/projects/{}/proposals"]);
    expect(scopedReplacements("GET /api/proposals", ["GET /api/a/{}/proposals", "GET /api/b/{}/proposals"])).toEqual(["GET /api/a/{}/proposals", "GET /api/b/{}/proposals"]);
    expect(scopedReplacements("GET /api/health", served)).toEqual([]);
    expect(scopedReplacements("GET /api/proposals", ["GET /api/proposals", "GET /api/proposals/{}"])).toEqual([]);
  });

  it("#1561: an operation the model names by its handler function is the route's, so no second operation is staged", async () => {
    await indexed();
    await addToBase({
      layer: "api",
      type: "operation",
      name: "Show Owner",
      attributes: { ...OP_ATTRS, http_method: "GET", http_path: "/owners/{ownerId}" },
      sourceFile: CONTROLLER_FILE,
      sourceSymbol: "OwnerController.showOwner",
      sourceProvenance: "extracted",
    });
    const h = harness();
    const result = ok(await createCodebaseExtractHandler(h.deps)({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    const adds = (await changesetOf(result.changeset.id)).changes.filter((c) => c.type === "add").map((c) => c.elementId);
    expect(adds.filter((id) => id.startsWith("api.operation."))).toEqual([]);
    expect(adds).not.toContain(OPERATION);
  });

  it("#1561: a route whose path differs from the operation its handler matched is still its own operation", async () => {
    await indexed();
    await addToBase({
      layer: "api",
      type: "operation",
      name: "Show Owner",
      attributes: { ...OP_ATTRS, http_method: "GET", http_path: "/projects/{projectId}/owners/{ownerId}" },
      sourceFile: CONTROLLER_FILE,
      sourceSymbol: "OwnerController.showOwner",
      sourceProvenance: "extracted",
    });
    const h = harness();
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    const adds = (await changesetOf(result.changeset.id)).changes.filter((c) => c.type === "add").map((c) => c.elementId);
    expect(adds).toContain(OPERATION);
  });

  it("B3: matches each element to one symbol, sends the second to the agent, and settles: runs 2 and 3 stage nothing", async () => {
    await indexed();
    const file = "src/test/owner/PetsTests.java";
    const qn = (cls: string) => `${P}.src.test.owner.PetsTests.${cls}.testShow`;
    await addToBase({
      layer: "testing",
      type: "testcasesketch",
      name: "Show test",
      attributes: { status: "automated" },
      sourceFile: file,
      sourceSymbol: "testShow",
      sourceProvenance: "extracted",
    });
    const h = harness();
    for (const cls of ["OwnerTests", "PetTests"]) {
      h.project.nodes.push({
        label: "Method",
        name: "testShow",
        qualified_name: qn(cls),
        file_path: file,
        parent_class: `${P}.src.test.owner.PetsTests.${cls}`,
        start_line: 1,
        end_line: 4,
        docstring: `${cls} shows.`,
        source: "@Test\nvoid testShow() {\n}",
        decorators: ["@Test"],
      });
    }
    // Two routes that differ only by a trailing slash.
    h.project.nodes.push(
      { label: "Route", name: "__route__GET__/health", qualified_name: "__route__GET__/health", file_path: CONTROLLER_FILE, method: "GET" },
      { label: "Route", name: "__route__GET__/health/", qualified_name: "__route__GET__/health/", file_path: CONTROLLER_FILE, method: "GET" }
    );
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    const ambiguous = first.undecided.items.filter((c: any) => c.kind === "ambiguous");
    expect(ambiguous.map((c: any) => c.symbol)).toEqual(["PetTests.testShow"]);
    expect(ambiguous[0].reason).toContain("testing.testcasesketch.show-test");
    expect(first.staged.adds).toBe(7);

    for (const run of [2, 3]) {
      const again = ok(await handler({ rootPath }));
      expect({ run, ...again.staged }).toEqual({ run, adds: 0, updates: 0, relationships: 0, byLayer: {} });
      expect(again.undecided.items.filter((c: any) => c.kind === "ambiguous").map((c: any) => c.symbol)).toEqual(["PetTests.testShow"]);
    }
  });

  it("#1877: a decide on an ambiguous card by its card id stages it as its own element", async () => {
    await indexed();
    const file = "src/test/owner/PetsTests.java";
    const qn = (cls: string) => `${P}.src.test.owner.PetsTests.${cls}.testShow`;
    await addToBase({
      layer: "testing",
      type: "testcasesketch",
      name: "Show test",
      attributes: { status: "automated" },
      sourceFile: file,
      sourceSymbol: "testShow",
      sourceProvenance: "extracted",
    });
    const h = harness();
    for (const cls of ["OwnerTests", "PetTests"]) {
      h.project.nodes.push({
        label: "Method",
        name: "testShow",
        qualified_name: qn(cls),
        file_path: file,
        parent_class: `${P}.src.test.owner.PetsTests.${cls}`,
        start_line: 1,
        end_line: 4,
        source: "@Test\nvoid testShow() {\n}",
        decorators: ["@Test"],
      });
    }
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    const card = first.undecided.items.find((c: any) => c.kind === "ambiguous");
    expect(card.symbol).toBe("PetTests.testShow");
    const decided = ok(await handler({ confirm: true, decide: [{ card: card.cardId, as: "testing.testcasesketch", attributes: { status: "automated" }, reason: "a separate test" }], verbose: true, rootPath }));
    expect(decided.decide.results[0]).toMatchObject({ status: "applied", staged: 1 });
    const again = ok(await handler({ rootPath }));
    expect(again.undecided.items.filter((c: any) => c.kind === "ambiguous")).toEqual([]);
  });

  it("B4: names the plan on later runs too, while it is staged", async () => {
    await indexed();
    const plan = ok(await changesetCreateHandler({ name: "owner-page", rootPath }));
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    expect(first.plan).toEqual({ id: plan.id, name: "owner-page" });
    const second = ok(await handler({ rootPath }));
    expect(second.plan).toEqual({ id: plan.id, name: "owner-page" });
    expect(second.next.join(" ")).toContain("changeset_verify");
    expect(second.next.join(" ")).not.toContain("changeset_commit");
  });

  it("keeps the plan the first run was compared with when a later run happens under another plan", async () => {
    await indexed();
    const plan = ok(await changesetCreateHandler({ name: "owner-page", rootPath }));
    const handler = createCodebaseExtractHandler(harness().deps);
    const first = ok(await handler({ rootPath }));
    const asBuiltId = first.changeset.id;
    // Another plan is opened, and extraction is re-run into the same as-built changeset.
    const other = ok(await changesetCreateHandler({ name: "unrelated-plan", rootPath }));
    const again = ok(await handler({ rootPath, changeset: asBuiltId }));
    // The run leaves the other plan active, and the record still names the plan this as-built side verifies.
    expect(again.stillActive).toEqual({ id: other.id, name: "unrelated-plan" });
    expect(again.plan).toEqual({ id: plan.id, name: "owner-page" });
    const record = JSON.parse(await readFile(join(rootPath, ".dr", "analyzers", "extract", `${asBuiltId}.json`), "utf-8"));
    expect(record.previousActive).toEqual({ id: plan.id, name: "owner-page" });
    // ...and the next steps verify against that plan, not the one that happened to be active.
    const verifyStep = again.next.find((step: string) => step.includes("changeset_verify"));
    expect(verifyStep).toContain(plan.id);
    expect(verifyStep).not.toContain(other.id);
  });

  it("B5: with nothing to stage, creates and activates nothing", async () => {
    await indexed();
    const plan = ok(await changesetCreateHandler({ name: "owner-page", rootPath }));
    const h = harness();
    h.project = { nodes: [], edges: [] };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    expect(result.changeset).toBeNull();
    expect(result.message).toContain("Nothing to stage");
    clearModelCache();
    const model = await Model.load(rootPath);
    const manager = new StagingAreaManager(rootPath, model);
    expect(await manager.getActiveId()).toBe(plan.id);
    expect((await manager.list()).map((c) => c.name)).toEqual(["owner-page"]);
  });

  it("B7: stops before staging when the call is cancelled or out of time, and runs one at a time", async () => {
    await indexed();
    const h = harness();
    const controller = new AbortController();
    controller.abort();
    const cancelled = fail(await createCodebaseExtractHandler(h.deps)({ rootPath }, { signal: controller.signal } as any));
    expect(cancelled.error).toContain("cancelled");

    const slow = fail(await createCodebaseExtractHandler({ ...h.deps, budgetMs: -1 })({ rootPath }));
    expect(slow.error).toContain("budget");
    expect(slow.suggestions[0]).toContain("layers");

    const lock = new FileLock(join(rootPath, ".dr", "analyzers", "extract", "run"));
    await lock.acquire();
    try {
      const busy = fail(await createCodebaseExtractHandler({ ...h.deps, waitMs: 50 })({ rootPath }));
      expect(busy.error).toContain("in progress");
    } finally {
      await lock.release();
    }
    clearModelCache();
    expect(await new StagingAreaManager(rootPath, await Model.load(rootPath)).list()).toHaveLength(0);
  });

  it("names a since run after its range, apart from a whole-codebase run at the same commit", async () => {
    await indexed();
    const h = harness();
    h.changes.value = { base: "abc1234def", changed: new Set([OWNER_FILE]), deleted: new Map() };
    const since = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(since.changeset.name).toBe(`extract-abc1234..${HEAD.slice(0, 7)}`);
    // A plain run (no decide: the accepting agent's would be refused while the since run's extraction is active, #2067).
    const whole = ok(await createRealCodebaseExtractHandler(h.deps)({ rootPath, intent: "the whole codebase" }));
    expect(whole.changeset.name).toBe(`extract-${HEAD.slice(0, 7)}`);
  });

  it("doesn't match a route to an operation by method and path when that operation names other code", async () => {
    await indexed();
    await addToBase({
      layer: "api",
      type: "operation",
      name: "Other Service Owner",
      attributes: { ...OP_ATTRS, http_method: "GET", http_path: "/owners/{id}" },
      sourceFile: "services/other/OwnerApi.java",
      sourceSymbol: "getOwner",
      sourceProvenance: "extracted",
    });
    const h = harness();
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    const adds = (await changesetOf(result.changeset.id)).changes.filter((c) => c.type === "add").map((c) => c.elementId);
    expect(adds).toContain(OPERATION);
  });

  it("refuses a later page asked with other arguments, and prunes cards of changesets no longer staged", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ layers: ["application"], pageSize: 1, rootPath }));
    const other = fail(await handler({ page: 2, pageSize: 1, layers: ["api"], rootPath }));
    // The error quotes both: what the call named and what the run had.
    expect(other.error).toContain("layers: api (its run had layers: application; a re-run may name some of those)");
    expect(ok(await handler({ page: 2, pageSize: 1, layers: ["application"], rootPath })).undecided.items).toHaveLength(1);

    const stale = join(rootPath, ".dr", "analyzers", "extract", "changeset-gone.json");
    await writeFile(stale, JSON.stringify({ changesetId: "changeset-gone", cards: [] }));
    ok(await handler({ layers: ["application"], rootPath }));
    expect(await readdir(join(rootPath, ".dr", "analyzers", "extract"))).not.toContain("changeset-gone.json");
  });

  it("warns about uncommitted source edits newer than the index", async () => {
    await indexed();
    const h = harness();
    const seen: number[] = [];
    h.deps.sourceEdits = async (_root, sinceMs) => {
      seen.push(sinceMs);
      return ["src/owner/Owner.java"];
    };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    expect(seen).toEqual([Date.parse(META.timestamp)]);
    expect(result.warning).toContain("Re-index with codebase_index");
    expect(result.warning).not.toContain("force");
    expect(result.warning).toContain("src/owner/Owner.java");
  });
});

/** A fake symbol's qualified name, as springProject builds them. */
function qnOf(file: string, ...names: string[]): string {
  return `${P}.${file.replace(/\.java$/, "").replace(/\//g, ".")}.${names.join(".")}`;
}

async function relationshipIds(changesetId: string): Promise<string[]> {
  return (await changesetOf(changesetId)).changes.filter((c) => c.type === "relationship-add").map((c) => c.elementId);
}

describe("codebase_extract validation fixes (2026-11-10)", () => {
  it("bug 4: an element it staged that the agent unstaged is recorded, and later runs leave it out", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    ok(await changesetUnstageHandler({ elementId: TEST_SKETCH, rootPath }));
    clearModelCache();

    const again = ok(await handler({ rootPath }));
    expect(again.staged.adds).toBe(0);
    expect(again.notElements).toMatchObject({ total: 1, skipped: 1 });
    expect(again.notElements.recorded.items).toEqual([{ symbol: "OwnerTests.testShowOwner", file: TEST_FILE, how: "unstaged" }]);

    const third = ok(await handler({ rootPath }));
    expect(third.staged.adds).toBe(0);
    expect(third.notElements).toMatchObject({ total: 1, skipped: 1 });
    expect(third.notElements.recorded).toBeUndefined();
    const stored = JSON.parse(await readFile(join(rootPath, ".dr", "analyzers", "extract", "decisions.json"), "utf-8"));
    expect(Object.values(stored.notElements)).toEqual([
      expect.objectContaining({ how: "unstaged", symbol: "OwnerTests.testShowOwner", changeset: first.changeset.name }),
    ]);
  });

  it("bug 4: rejected cards are kept per project, left out of later runs, and cleared on request", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    expect(first.undecided.items.map((c: any) => c.symbol).sort()).toEqual(["Helpers", "Helpers.format", "OwnerService"]);
    const helpers = first.undecided.items.find((c: any) => c.symbol === "Helpers");

    // A call that names only an unknown card records nothing.
    const bad = fail(await handler({ reject: [{ card: "nope", reason: "x" }], rootPath }));
    expect(bad.error).toContain("nope");
    expect(existsSync(join(rootPath, ".dr", "analyzers", "extract", "decisions.json"))).toBe(false);

    const rejected = ok(
      await handler({ reject: [{ card: helpers.cardId, reason: "a static utility" }, { card: "Helpers.format", reason: "a helper" }], rootPath })
    );
    // Decisions only: nothing is extracted or staged.
    expect(rejected.notElements).toMatchObject({ total: 2 });
    expect(rejected.notElements.recorded.total).toBe(2);
    expect(rejected.undecided).toBeUndefined();
    expect(rejected.message).toContain("nothing was extracted");
    const rerun = ok(await handler({ rootPath }));
    expect(rerun.undecided.items.map((c: any) => c.symbol)).toEqual(["OwnerService"]);
    expect(rerun.notElements).toMatchObject({ total: 2, skipped: 2 });

    // Kept for the project: a run into another changeset leaves them out too.
    const other = ok(await handler({ changeset: "as-built-2", rootPath }));
    expect(other.undecided.items.map((c: any) => c.symbol)).toEqual(["OwnerService"]);
    expect(other.notElements.skipped).toBe(2);

    ok(await handler({ changeset: "as-built-2", clearRejected: ["Helpers.format"], rootPath }));
    const one = ok(await handler({ changeset: "as-built-2", rootPath }));
    expect(one.notElements).toMatchObject({ total: 1, skipped: 1 });
    expect(one.undecided.items.map((c: any) => c.symbol).sort()).toEqual(["Helpers.format", "OwnerService"]);
    expect(ok(await handler({ changeset: "as-built-2", clearRejected: true, rootPath })).notElements).toMatchObject({ total: 0, cleared: 1 });
    expect(ok(await handler({ changeset: "as-built-2", rootPath })).undecided.total).toBe(3);
  });

  it("#2281: a reject with no run in this worktree records a card named file#symbol and says what to run for any other name", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const byName = fail(await handler({ reject: [{ card: "Helpers", reason: "a utility" }], rootPath }));
    expect(byName.error).toContain("codebase_extract with since");
    expect(byName.error).toContain("file#symbol");
    expect(existsSync(join(rootPath, ".dr", "analyzers", "extract", "decisions.json"))).toBe(false);

    // The file is there: a file#symbol of a file that isn't is refused (#2378).
    await mkdir(join(rootPath, "src/owner"), { recursive: true });
    await writeFile(join(rootPath, "src/owner/Helpers.java"), "public class Helpers {}\n");
    const named = ok(await handler({ reject: [{ card: "src/owner/Helpers.java#Helpers", reason: "a utility" }], rootPath }));
    expect(named.notElements.recorded.total).toBe(1);
    const decisions = JSON.parse(await readFile(join(rootPath, ".dr", "analyzers", "extract", "decisions.json"), "utf-8"));
    expect(Object.values(decisions.notElements as Record<string, any>).map((d) => d.symbol)).toEqual(["Helpers"]);
  });

  describe("#2930: a route named another way than the code spells it", () => {
    const app = "src/api/app.py";
    const served = [{ file: app, symbol: "GET /items/{id}" }, { file: app, symbol: "POST /items:batch" }];
    async function setup() {
      await mkdir(join(rootPath, "src/api"), { recursive: true });
      await writeFile(join(rootPath, app), 'router = APIRouter(prefix="/api")\n@router.get("/items/{id}")\ndef read(id): ...\n');
      await indexed();
      const h = harness();
      h.routes = served;
      return { h, handler: createRealCodebaseExtractHandler(h.deps) };
    }
    const rules = () => readFileSync(join(rootPath, "documentation-robotics", "extraction-rules.yaml"), "utf-8");
    const decisionKeys = async () => Object.keys(JSON.parse(await readFile(join(rootPath, ".dr", "analyzers", "extract", "decisions.json"), "utf-8")).notElements as Record<string, unknown>);

    it("keeps a rule in the code's spelling, also for a path named with the file's router prefix", async () => {
      for (const named of ["GET /items/{id}", "GET /items/:id", "GET /api/items/:id/"]) {
        const { handler } = await setup();
        const answer = ok(await handler({ reject: [{ card: `${app}#${named}`, reason: "internal", keep: true }], rootPath }));
        expect(answer.reject.counts).toEqual({ kept: 1 });
        expect(rules()).toContain("symbol: ^GET /items/\\{id\\}$");
        // The answer says what was recorded where that is not what was sent.
        expect(JSON.stringify(answer.reject).includes("Recorded as GET /items/{id}.")).toBe(named !== "GET /items/{id}");
        await rm(join(rootPath, "documentation-robotics", "extraction-rules.yaml"));
      }
    });

    it("settles a landed record's prefixed spelling with the code's, and neither where decide takes the card", async () => {
      const { h, handler } = await setup();
      const qn = "__route__GET__/items/{}";
      h.project.nodes.push({ label: "Route", name: qn, qualified_name: qn, file_path: app, method: "GET", cbm_name: "/items/{id}" });
      const storage = new StagedChangesetStorage(rootPath);
      await storage.create("landed", "landed", undefined, "snapshot");
      const source_reference = { provenance: "extracted", locations: [{ file: app, symbol: "GET /api/items/{id}" }] };
      await storage.addChanges("landed", [{ type: "add", elementId: "api.operation.read-item", layerName: "api", timestamp: META.timestamp, after: { source_reference } }]);
      const record = (await storage.load("landed"))!;
      record.status = "recorded";
      await storage.save(record);
      ok(await handler({ rootPath }));
      const named = `${app}#GET /api/items/{id}`;
      const decided = ok(await handler({ changeset: "extract-1111111", decide: [{ card: `${app}#GET /items/{id}`, as: "none", reason: "internal" }], reject: [{ card: named, reason: "internal", keep: true }], rootPath }));
      expect(JSON.stringify(decided.reject)).toContain("decide wins");
      expect(existsSync(join(rootPath, "documentation-robotics", "extraction-rules.yaml"))).toBe(false);
      expect(await decisionKeys()).not.toContain(`${app}#GET /api/items/{}`);
      const answer = ok(await handler({ reject: [{ card: named, reason: "internal", keep: true }], rootPath }));
      expect(answer.reject.counts).toEqual({ kept: 1 });
      expect(JSON.stringify(answer.reject)).toContain("Recorded as GET /items/{id} and GET /api/items/{id}.");
      for (const symbol of ["^GET /items/\\{id\\}$", "^GET /api/items/\\{id\\}$"]) expect(rules()).toContain(`symbol: ${symbol}`);
    });

    it("stores one decision where a record's spelling differs by a last slash alone", async () => {
      const { h, handler } = await setup();
      h.routes = [{ file: app, symbol: "GET /tags" }];
      const storage = new StagedChangesetStorage(rootPath);
      await storage.create("landed", "landed", undefined, "snapshot");
      const source_reference = { provenance: "extracted", locations: [{ file: app, symbol: "GET /tags/" }] };
      await storage.addChanges("landed", [{ type: "add", elementId: "api.operation.list-tags", layerName: "api", timestamp: META.timestamp, after: { source_reference } }]);
      const record = (await storage.load("landed"))!;
      record.status = "recorded";
      await storage.save(record);
      const answer = ok(await handler({ reject: [{ card: `${app}#GET /tags/`, reason: "internal" }], rootPath }));
      expect(await decisionKeys()).toEqual([`${app}#GET /tags`]);
      expect(answer.notElements.recorded.total).toBe(1);
      expect(JSON.stringify(answer.reject)).toContain("Recorded as GET /tags");
      expect(JSON.stringify(answer.reject)).not.toContain(" and GET");
    });

    it("holds the spelling sent where the analyzer names no parameter", async () => {
      const { h, handler } = await setup();
      h.routes = [{ file: app, symbol: "GET /items/{}" }];
      ok(await handler({ reject: [{ card: `${app}#GET /items/:id`, reason: "internal", keep: true }], rootPath }));
      expect(rules()).toContain("symbol: ^GET /items/:id$");
      // With the router's prefix left on, the sent spelling is not the code's route.
      await rm(join(rootPath, "documentation-robotics", "extraction-rules.yaml"));
      ok(await handler({ reject: [{ card: `${app}#GET /api/items/:key`, reason: "internal", keep: true }], rootPath }));
      expect(rules()).toContain("symbol: ^GET /items/\\{\\}$");
    });

    it("keeps the spelling named where the code has two, with and without the last slash", async () => {
      const { h, handler } = await setup();
      h.routes = ["GET /tags", "GET /tags/"].map((symbol) => ({ file: app, symbol }));
      ok(await handler({ reject: [{ card: `${app}#GET /tags/`, reason: "internal", keep: true }], rootPath }));
      expect(rules()).toContain("symbol: ^GET /tags/$");
    });

    it("says so, and keeps no rule, for a route the code has no such spelling of", async () => {
      const { h, handler } = await setup();
      // A custom method is another route, under the router's prefix too.
      for (const named of ["POST /items:copy", "POST /api/items:copy"]) {
        const answer = ok(await handler({ reject: [{ card: `${app}#${named}`, reason: "typo", keep: true }], rootPath }));
        expect(answer.reject.counts).toEqual({ recorded: 1 });
        expect(JSON.stringify(answer.reject)).toContain("reads no such route in that file");
        expect(JSON.stringify(answer.reject)).toContain("write the rule in documentation-robotics/extraction-rules.yaml");
        expect(existsSync(join(rootPath, "documentation-robotics", "extraction-rules.yaml"))).toBe(false);
      }
      h.routes = new Error("no graph");
      const unread = JSON.stringify(ok(await handler({ reject: [{ card: `${app}#DELETE /items`, reason: "typo", keep: true }], rootPath })).reject);
      expect(unread).toContain("could not be read (no graph)");
      expect(unread).toContain("the code's routes could not be read, so a rule on it may hold nothing");
      expect(unread).not.toContain("no such route was read");
      const gone = fail(await handler({ reject: [{ card: "src/api/gone.py#GET /items", reason: "x", keep: true }], rootPath }));
      expect(JSON.stringify(gone)).toContain("there is no file src/api/gone.py");
    });

    it("names the card spelled as given before one that differs in its parameters", () => {
      const cards = ["GET /u/{id}", "GET /u/:id"].map((symbol, i) => ({ cardId: `c${i}`, file: "a.py", symbol }));
      for (const named of ["GET /u/{id}", "a.py#GET /u/:id"]) expect(cardsNamed(cards, named).map((c) => c.symbol)).toEqual([named.slice(named.indexOf("GET"))]);
      expect(cardsNamed(cards, "a.py#GET /u/{userId}").map((c) => c.cardId)).toEqual(["c0", "c1"]);
      expect(cardsNamed(cards, "GET /u/{id}/")).toEqual([]);
    });

    it("clears a route's decision under any spelling of its parameters", async () => {
      for (const named of [`${app}#GET /items/{id}`, `${app}:GET /items/:itemId`, "GET /items/:id"]) {
        const { handler } = await setup();
        ok(await handler({ reject: [{ card: `${app}#GET /items/:id`, reason: "internal" }], rootPath }));
        expect(await decisionKeys()).toEqual([`${app}#GET /items/{}`]);
        ok(await handler({ clearRejected: [named], rootPath }));
        expect(await decisionKeys()).toEqual([]);
      }
    });

    it("keeps a run's card under its own spelling, and honours a rule already written another way", async () => {
      await indexed();
      const h = harness();
      const handler = createRealCodebaseExtractHandler(h.deps);
      const first = ok(await handler({ rootPath }));
      const card = first.undecided.items.find((c: any) => c.symbol.startsWith("GET /owners/"));
      h.routes = new Error("not read for a card");
      // A decide item naming the card that way finds it too.
      const decided = ok(await handler({ changeset: "extract-1111111", decide: [{ card: `${card.file}#GET /owners/:ownerId`, as: "none", reason: "internal" }], preview: true, rootPath }));
      expect(decided.decide.counts).toEqual({ "would-apply": 1 });
      const answer = ok(await handler({ reject: [{ card: `${card.file}#GET /owners/:ownerId`, reason: "internal", keep: true }], rootPath }));
      expect(answer.reject.counts).toEqual({ kept: 1 });
      expect(rules()).toContain(`symbol: ^${card.symbol.replace(/[{}]/g, "\\$&")}$`);
      // A rule written before with the other spelling: the next run leaves the route out.
      await writeFile(join(rootPath, "documentation-robotics", "extraction-rules.yaml"), rules().replace(/symbol: .*/, "symbol: ^GET /owners/:ownerId$"));
      const again = ok(await handler({ rootPath }));
      expect(JSON.stringify(again.undecided?.items ?? [])).not.toContain("GET /owners/");
      expect(again.interpret.keptRules).toMatchObject([{ as: "none", notElements: 1 }]);
    });
  });

  it("#2189: reject takes a route in the code only as file#METHOD /path, with or without a run, and records it as verify keys it", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const decisionsFile = join(rootPath, ".dr", "analyzers", "extract", "decisions.json");
    for (const file of ["apps/web/dev/stub-api.mjs", "tests/fixtures/app.py"]) {
      await mkdir(dirname(join(rootPath, file)), { recursive: true });
      await writeFile(join(rootPath, file), "// routes\n");
    }
    h.routes = [{ file: "tests/fixtures/app.py", symbol: "POST /todos" }];
    // No run: the route has no card, and the reference has a space in it.
    const first = ok(await handler({ reject: [{ card: "apps/web/dev/stub-api.mjs#POST /api/client-errors", reason: "a dev stub" }], rootPath }));
    expect(first.notElements.recorded.total).toBe(1);
    // After a run (whose cards don't include the route), and the `file:METHOD /path` spelling.
    ok(await handler({ rootPath }));
    const second = ok(await handler({ reject: [{ card: "tests/fixtures/app.py:GET /todos/{todo_id}", reason: "a test fixture" }], rootPath }));
    expect(second.notElements.recorded.total).toBe(1);
    const decisions = JSON.parse(await readFile(decisionsFile, "utf-8"));
    expect(Object.keys(decisions.notElements as Record<string, unknown>).sort()).toEqual(["apps/web/dev/stub-api.mjs#POST /api/client-errors", "tests/fixtures/app.py#GET /todos/{}"]);
    // keep: true writes the rule verify reads (a route is matched by its file and `METHOD /path`).
    ok(await handler({ reject: [{ card: "tests/fixtures/app.py:POST /todos", reason: "a test fixture", keep: true }], rootPath }));
    const rules = readFileSync(join(rootPath, "documentation-robotics", "extraction-rules.yaml"), "utf-8");
    expect(rules).toContain("file: tests/fixtures/app.py");
    expect(rules).toContain("symbol: ^POST /todos$");
    // A name that is not a route reference is still refused.
    expect(fail(await handler({ reject: [{ card: "NoSuchSymbol", reason: "x" }], rootPath })).error).toBeDefined();
  });

  it("bug 5: a route nothing handles is never decided as an operation; it is a last, unhandled-route card", async () => {
    await indexed();
    const h = harness();
    h.project.nodes.push(
      { label: "Route", name: "__route__GET__/owners/1", qualified_name: "__route__GET__/owners/1", file_path: "", method: "GET" },
      { label: "Route", name: "__route__GET__/owners?lastName=", qualified_name: "__route__GET__/owners?lastName=", file_path: "", method: "GET" }
    );
    const result = ok(await createCodebaseExtractHandler(h.deps)({ pageSize: 50, rootPath }));
    expect(result.staged.adds).toBe(5);
    const ops = (await changesetOf(result.changeset.id)).changes.filter((c) => c.type === "add" && c.elementId.startsWith("api."));
    expect(ops.map((c) => c.elementId)).toEqual([OPERATION]);
    const unhandled = result.undecided.items.filter((c: any) => c.kind === "unhandled-route");
    expect(unhandled.map((c: any) => c.symbol).sort()).toEqual(["GET /owners/1", "GET /owners?lastName="]);
    expect(result.undecided.items.slice(-2)).toEqual(unhandled);
  });

  it("bug 6: a re-run stages relationships for an element the agent added from a card, through its members", async () => {
    await indexed();
    const h = harness();
    h.project.edges.push({ type: "WRITES", from: qnOf(HELPERS_FILE, "Helpers", "format"), to: qnOf(OWNER_FILE, "Owner") });
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    const helpers = first.undecided.items.find((c: any) => c.symbol === "Helpers");
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name: "Helpers",
        attributes: { type: "internal" },
        sourceFile: helpers.file,
        sourceSymbol: helpers.symbol,
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    clearModelCache();
    const again = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect(again.staged.relationships).toBe(1);
    expect(await relationshipIds(first.changeset.id)).toContain(`application.applicationcomponent.helpers::accesses::${SCHEMA}`);
  });

  it("bug 6: maps INHERITS to specializes, and a test's calls and URLs to tests, where the catalog allows", async () => {
    await indexed();
    const h = harness();
    const personFile = "src/model/Person.java";
    const person = qnOf(personFile, "Person");
    const urlTest = qnOf(TEST_FILE, "OwnerTests", "testOwnerPage");
    h.project.nodes.push(
      { label: "Class", name: "Person", qualified_name: person, file_path: personFile, start_line: 1, end_line: 30, source: "@MappedSuperclass\npublic class Person {\n}", decorators: ["@MappedSuperclass"] },
      {
        label: "Method",
        name: "testOwnerPage",
        qualified_name: urlTest,
        file_path: TEST_FILE,
        parent_class: qnOf(TEST_FILE, "OwnerTests"),
        start_line: 22,
        end_line: 30,
        source: '@Test\nvoid testOwnerPage() {\n  mockMvc.perform(get("/owners/{ownerId}", 1)).andExpect(status().isOk());\n}',
        decorators: ["@Test"],
      }
    );
    h.project.edges.push(
      { type: "INHERITS", from: qnOf(OWNER_FILE, "Owner"), to: person },
      { type: "CALLS", from: qnOf(TEST_FILE, "OwnerTests", "testShowOwner"), to: `${qnOf(CONTROLLER_FILE, "OwnerController")}.showOwner` }
    );
    const result = ok(await createCodebaseExtractHandler(h.deps)({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    const rels = await relationshipIds(result.changeset.id);
    expect(rels).toContain(`${SCHEMA}::specializes::data-model.objectschema.person`);
    expect(rels).toContain(`${TEST_SKETCH}::tests::${HANDLER}`);
    expect(rels).toContain(`testing.testcasesketch.owner-tests-test-owner-page::tests::${OPERATION}`);
  });

  it("links a test to a class through a call to its member only when the test's file refers to the class", async () => {
    // The index resolves a call by the member's name: MockMvc's `view().name("welcome")` lands on
    // an entity's `name`. Round 3 found about 40 such false links on PetClinic.
    await indexed();
    const owner = qnOf(OWNER_FILE, "Owner");
    const callsName = { type: "CALLS", from: qnOf(TEST_FILE, "OwnerTests", "testShowOwner"), to: `${owner}.name` };

    const unrelated = harness();
    unrelated.project.edges.push(callsName);
    const withoutRun = ok(await createCodebaseExtractHandler(unrelated.deps)({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    // The member call does not make the link. The test file's name does (#1181), and says so in its origin.
    const testsSchema = async (changesetId: string) =>
      (await changesetOf(changesetId)).changes.find((c) => c.type === "relationship-add" && c.elementId === `${TEST_SKETCH}::tests::${SCHEMA}`);
    expect((await testsSchema(withoutRun.changeset.id))?.origin).toEqual({ by: "agent", suggestedBy: "edge:TEST_FILE_NAME" });

    await indexed();
    const related = harness();
    related.project.edges.push(callsName, { type: "USAGE", from: qnOf(TEST_FILE, "OwnerTests", "testShowOwner"), to: owner });
    const withUseRun = ok(await createCodebaseExtractHandler(related.deps)({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], changeset: "with-use", rootPath }));
    // Now the call makes it: not an inference from the name.
    expect((await testsSchema(withUseRun.changeset.id))?.origin?.suggestedBy).not.toBe("edge:TEST_FILE_NAME");

    // The index records `new Owner()` against the constructor, Owner.Owner: that refers to the class.
    await indexed();
    const constructs = harness();
    constructs.project.edges.push(callsName, { type: "CALLS", from: qnOf(TEST_FILE, "OwnerTests", "testShowOwner"), to: `${owner}.Owner` });
    const withNewRun = ok(await createCodebaseExtractHandler(constructs.deps)({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], changeset: "with-new", rootPath }));
    expect((await testsSchema(withNewRun.changeset.id))?.origin?.suggestedBy).not.toBe("edge:TEST_FILE_NAME");
  });

  it("bug 7: since leaves out DR's own files and files that are neither source nor named by the model", async () => {
    await indexed();
    // A file that is not source but that the model names stays in scope.
    await addToBase({
      layer: "application",
      type: "dataobject",
      name: "Owner Record",
      sourceFile: "docs/owner.schema.json",
      sourceSymbol: "Owner",
      sourceProvenance: "extracted",
    });
    const h = harness();
    h.changes.value = {
      base: "abc123",
      changed: new Set([
        OWNER_FILE,
        "README.md",
        "package.json",
        "docs/owner.schema.json",
        "documentation-robotics/changesets/x/changes.yaml",
        ".dr/analyzers/extract/decisions.json",
      ]),
      deleted: new Map([["documentation-robotics/changesets/y/changes.yaml", null]]),
    };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    // Every file of the range is counted but DR's own; the two that are neither source nor named by the model are not read (#2632).
    expect(result.scope).toMatchObject({ changedFiles: 4, deletedFiles: 0, files: { read: 1, noGraphNodes: 1, notCode: 2 } });
    expect(result.scope.notRead.notCode.files).toEqual(["package.json", "README.md"]);
  });

  it("bug 8: with since, a reference the file never had is reference-never-matched, not removed by the range", async () => {
    await indexed();
    await mkdir(join(rootPath, "src", "owner"), { recursive: true });
    await writeFile(join(rootPath, OWNER_FILE), "@Entity\npublic class Owner extends Person {\n}\n");
    for (const [name, symbol] of [
      ["Owner Pets", "listPets"],
      ["Owner Visits", "listVisits"],
    ]) {
      await addToBase({ layer: "application", type: "dataobject", name, sourceFile: OWNER_FILE, sourceSymbol: symbol, sourceProvenance: "extracted" });
    }
    const h = harness();
    h.changes.value = {
      base: "abc123",
      changed: new Set([OWNER_FILE]),
      deleted: new Map(),
      fileAtBase: (f) => (f === OWNER_FILE ? "class Owner {\n  List<Pet> listPets() {}\n}\n" : null),
    };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ acceptDeletes: [{ evidence: "symbol-missing" }], since: "main", rootPath }));
    // The symbol the range removed is accepted as a delete (#1375); the reference that never matched stays a suggestion.
    expect(result.staged.deleted.items.map((d: any) => [d.id, d.evidence])).toEqual([["application.dataobject.owner-pets", "symbol-missing"]]);
    expect(result.staged.deleted.items[0].detail).toContain("had listPets at the start of the range");
    const [never] = result.candidateDeletes.items;
    expect(result.candidateDeletes.items).toHaveLength(1);
    expect([never.id, never.evidence]).toEqual(["application.dataobject.owner-visits", "reference-never-matched"]);
    expect(never.detail).not.toContain("no longer");
    expect(result.next.join(" ")).toContain("reference-never-matched");

    // Without since there is no base to compare with: no claim about when it went.
    const all = ok(await createCodebaseExtractHandler(h.deps)({ changeset: "whole", rootPath }));
    expect(all.candidateDeletes.items.map((d: any) => d.detail)).toEqual([
      expect.stringContaining("has no listPets"),
      expect.stringContaining("has no listVisits"),
    ]);
  });

  it("bug 9: ids keep word breaks, new operations keep parameter names, and / is get-root", async () => {
    await indexed();
    const h = harness();
    const repoFile = "src/owner/PetTypeRepository.java";
    const repo = qnOf(repoFile, "PetTypeRepository");
    h.project.nodes.push(
      { label: "Route", name: "__route__GET__/", qualified_name: "__route__GET__/", file_path: CONTROLLER_FILE, method: "GET" },
      {
        label: "Route",
        name: "__route__POST__/owners/{}/pets/{}/edit",
        qualified_name: "__route__POST__/owners/{}/pets/{}/edit",
        file_path: CONTROLLER_FILE,
        method: "POST",
        cbm_name: "/owners/{ownerId}/pets/{petId}/edit",
      },
      {
        label: "Method",
        name: "findPetTypes",
        qualified_name: `${repo}.findPetTypes`,
        file_path: repoFile,
        parent_class: repo,
        start_line: 5,
        end_line: 7,
        source: '@Query("SELECT ptype FROM PetType ptype")\nList<PetType> findPetTypes();',
        decorators: ['@Query("SELECT ptype FROM PetType ptype")'],
      }
    );
    const result = ok(await createCodebaseExtractHandler(h.deps)({ pageSize: 50, rootPath }));
    const adds = (await changesetOf(result.changeset.id)).changes.filter((c) => c.type === "add");
    const root = adds.find((c) => c.elementId === "api.operation.get-root")!;
    expect((root.after as any).attributes).toMatchObject({ http_path: "/", operationId: "get-root" });
    const edit = adds.find((c) => c.elementId === "api.operation.post-owners-owner-id-pets-pet-id-edit")!;
    expect((edit.after as any).attributes).toMatchObject({ http_path: "/owners/{ownerId}/pets/{petId}/edit", operationId: "post-owners-owner-id-pets-pet-id-edit" });

    // model_add with the card's proposed name gives the id extraction would use.
    const card = result.undecided.items.find((c: any) => c.kind === "needs-attributes");
    expect(card.proposed).toMatchObject({ name: "PetTypeRepository findPetTypes", id: "data-store.accesspattern.pet-type-repository-find-pet-types" });
    expect(generateElementId(card.proposed.layer, card.proposed.type, card.proposed.name)).toBe(card.proposed.id);
    expect(result.undecided.items.find((c: any) => c.symbol === "Helpers.format").name).toBe("Helpers format");
  });

  it("bug 10: a page call without since pages the run's cards; naming another since is refused, quoting both", async () => {
    await indexed();
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set([OWNER_FILE, SERVICE_FILE, HELPERS_FILE]), deleted: new Map(), hunks: allLines(OWNER_FILE, SERVICE_FILE, HELPERS_FILE) };
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ since: "main", pageSize: 1, rootPath }));
    expect(first.undecided.pages).toBe(3);
    const second = ok(await handler({ changeset: first.changeset.name, page: 2, pageSize: 1, rootPath }));
    expect(second.scope.since).toBe("main");
    expect(second.undecided.items).toHaveLength(1);
    // Without the changeset either: the active extraction changeset's cards.
    expect(ok(await handler({ page: 3, pageSize: 1, rootPath })).changeset.name).toBe(first.changeset.name);
    // develop starts somewhere else than the run's main did (abc123): another run.
    h.changes.value = { ...h.changes.value!, base: "def456" };
    const other = fail(await handler({ changeset: first.changeset.name, page: 2, since: "develop", rootPath }));
    expect(other.error).toContain("since: develop (its run had since: main, which starts at abc123; develop starts at def456)");
    // A ref that starts at the same place is the same range under another name, and the run's since stays (#2191).
    h.changes.value = { ...h.changes.value!, base: "abc123" };
    const sameRange = ok(await handler({ changeset: first.changeset.name, page: 2, pageSize: 1, since: "origin/main", rootPath }));
    expect(sameRange.scope.since).toBe("main");
    // A ref that is no commit says so, not only that it is another run's.
    h.deps.codeChanges = async () => {
      throw new Error("since is not a commit in this repository: typo");
    };
    const typo = fail(await handler({ changeset: first.changeset.name, page: 2, since: "typo", rootPath }));
    expect(typo.error).toContain("since: typo (its run had since: main, which starts at abc123; since is not a commit in this repository: typo)");
  });

  it("with since, marks cards whose lines changed in the range and puts them first", async () => {
    await indexed();
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set([SERVICE_FILE, HELPERS_FILE]), deleted: new Map(), hunks: new Map([[HELPERS_FILE, [[5, 6]]]]) };
    const handler = createCodebaseExtractHandler(h.deps);
    const result = ok(await handler({ since: "main", rootPath }));
    // The change is inside Helpers.format, so that card is the run's pile; its class and the other
    // file's class are counted as untouched, not listed.
    expect(result.undecided).toMatchObject({ total: 1, untouched: { total: 2 } });
    expect(result.undecided.changedInRange).toBeUndefined();
    expect(result.undecided.items.map((c: any) => [c.symbol, c.changedInRange ?? false])).toEqual([["Helpers.format", true]]);
    expect(result.next.join(" ")).toContain("The cards are the symbols the range changed. 2 more symbol(s)");
    expect(result.next.join(" ")).toContain("view: {changed: false} lists them");
    // The untouched ones are a read away, and don't say changedInRange.
    const untouched = ok(await handler({ view: { changed: false }, rootPath }));
    expect(untouched.undecided.items.map((c: any) => [c.symbol, c.changedInRange ?? false])).toEqual([
      ["OwnerService", false],
      ["Helpers", false],
    ]);
  });
});

describe("codebase_extract review of PR 1061", () => {
  const sinceHarness = () => {
    const h = harness();
    h.changes.value = { base: "abc1234def", changed: new Set([OWNER_FILE, SERVICE_FILE, HELPERS_FILE]), deleted: new Map(), hunks: allLines(OWNER_FILE, SERVICE_FILE, HELPERS_FILE) };
    return h;
  };

  it("a reject call records decisions only, and a run into a since changeset keeps that run's since", async () => {
    await indexed();
    const h = sinceHarness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ since: "main", rootPath }));
    expect(first.next.join(" ")).toContain(`changeset: "${first.changeset.name}", since: "main"`);
    const before = (await changesetOf(first.changeset.id)).changes.length;
    const helpers = first.undecided.items.find((c: any) => c.symbol === "Helpers");

    // No changeset named: the active extraction changeset's cards; nothing is extracted.
    const rejected = ok(await handler({ reject: [{ card: helpers.cardId, reason: "a utility" }], rootPath }));
    expect(rejected.changeset.name).toBe(first.changeset.name);
    expect(rejected.notElements.recorded.total).toBe(1);
    expect((await changesetOf(first.changeset.id)).changes.length).toBe(before);

    // Re-running it by name keeps its since: no whole-codebase extraction lands in it.
    h.sinceCalls.length = 0;
    const again = ok(await handler({ changeset: first.changeset.name, rootPath }));
    expect(h.sinceCalls).toEqual(["main"]);
    expect(again.scope).toMatchObject({ since: "main", changedFiles: 3 });
    expect(again.staged.adds).toBe(0);
    expect(again.undecided.items.map((c: any) => c.symbol).sort()).toEqual(["Helpers.format", "OwnerService"]);
    const stored = JSON.parse(await readFile(join(rootPath, ".dr", "analyzers", "extract", `${first.changeset.id}.json`), "utf-8"));
    expect(stored.since).toBe("main");

    // develop starts elsewhere than the run's main: another run (a ref that starts where main does is the same run, #2191).
    h.changes.value = { ...h.changes.value!, base: "0000000fff" };
    const other = fail(await handler({ changeset: first.changeset.name, since: "develop", rootPath }));
    expect(other.error).toContain("since: develop (its run had since: main, which starts at abc1234; develop starts at 0000000)");
  });

  it("a page call with no changeset reads the run made last, though an earlier one is active", async () => {
    await indexed();
    const h = sinceHarness();
    const handler = createCodebaseExtractHandler(h.deps);
    const whole = ok(await handler({ pageSize: 1, rootPath }));
    const since = ok(await handler({ since: "main", pageSize: 1, rootPath }));
    expect(since.changeset.name).not.toBe(whole.changeset.name);
    const p2 = ok(await handler({ page: 2, pageSize: 1, rootPath }));
    expect(p2.changeset.name).toBe(since.changeset.name);
    expect(p2.scope.since).toBe("main");
  });

  it("checks a renamed file's old path at the base", async () => {
    await indexed();
    await mkdir(join(rootPath, "src", "owner"), { recursive: true });
    await writeFile(join(rootPath, OWNER_FILE), "@Entity\npublic class Owner {\n}\n");
    await addToBase({ layer: "application", type: "dataobject", name: "Owner Pets", sourceFile: OWNER_FILE, sourceSymbol: "listPets", sourceProvenance: "extracted" });
    const h = harness();
    h.changes.value = {
      base: "abc123",
      changed: new Set([OWNER_FILE]),
      deleted: new Map([["src/old/Owner.java", OWNER_FILE]]),
      fileAtBase: (f) => (f === "src/old/Owner.java" ? "class Owner {\n  List<Pet> listPets() {}\n}\n" : null),
    };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], since: "main", rootPath }));
    expect(result.staged.deleted.items.map((d: any) => [d.id, d.evidence])).toEqual([["application.dataobject.owner-pets", "symbol-missing"]]);
    expect(result.candidateDeletes.items).toEqual([]);
  });

  it("says so when the range's changed lines can't be read", async () => {
    await indexed();
    const h = sinceHarness();
    h.changes.value!.hunksError = "stdout maxBuffer length exceeded";
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(result.hunksWarning).toContain("maxBuffer");
  });

  it("drops an inferred decision when its changeset is discarded", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    ok(await changesetUnstageHandler({ elementId: TEST_SKETCH, rootPath }));
    clearModelCache();
    expect(ok(await handler({ rootPath })).notElements.total).toBe(1);
    ok(await changesetDiscardHandler({ changesetId: first.changeset.id, confirm: true, rootPath }));
    clearModelCache();
    const fresh = ok(await handler({ changeset: "as-built-2", rootPath }));
    expect(fresh.staged.adds).toBe(5);
    expect(fresh.notElements).toBeUndefined();
  });

  it("refuses to reject a bare symbol several cards share, and records nothing while another call holds the lock", async () => {
    await indexed();
    const h = harness();
    for (const file of ["src/a/tool.ts", "src/b/tool.ts"]) {
      h.project.nodes.push({ label: "Function", name: "main", qualified_name: `${P}.${file.replace(/\.ts$/, "").replace(/\//g, ".")}.main`, file_path: file, start_line: 1, end_line: 3, source: "function main() {}" });
    }
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ pageSize: 50, rootPath }));
    const mains = first.undecided.items.filter((c: any) => c.symbol === "main");
    expect(mains).toHaveLength(2);
    const bad = fail(await handler({ reject: [{ card: "main", reason: "x" }], rootPath }));
    expect(bad.error).toContain("names more than one card");
    for (const c of mains) expect(bad.error).toContain(c.cardId);

    const lock = new FileLock(join(rootPath, ".dr", "analyzers", "extract", "run"));
    await lock.acquire();
    try {
      const busy = fail(await createCodebaseExtractHandler({ ...h.deps, waitMs: 50 })({ reject: [{ card: mains[0].cardId, reason: "x" }], rootPath }));
      expect(busy.error).toContain("in progress");
    } finally {
      await lock.release();
    }
    expect(existsSync(join(rootPath, ".dr", "analyzers", "extract", "decisions.json"))).toBe(false);
  });

  it("treats any route with no file and no HANDLES edge as unhandled, whoever calls it", async () => {
    await indexed();
    const h = harness();
    h.project.nodes.push({ label: "Route", name: "__route__ANY__/users/{}", qualified_name: "__route__ANY__/users/{}", file_path: "", method: "ANY" });
    const result = ok(await createCodebaseExtractHandler(h.deps)({ pageSize: 50, rootPath }));
    expect(result.undecided.items.find((c: any) => c.symbol === "ANY /users/{}")?.kind).toBe("unhandled-route");
  });

  it("keys a route decision by its file, so a rejected client URL can't hide a served route", () => {
    expect(decisionKey("src/A.java", "GET /owners/{ownerId}")).toBe(decisionKey("src/A.java", "GET /owners/{}"));
    expect(decisionKey(null, "GET /owners/{}")).not.toBe(decisionKey("src/A.java", "GET /owners/{}"));
  });

  it("matches only HTTP or test client calls to routes with a literal segment, and only test files", () => {
    const served = [
      { name: "__route__GET__/owners/new", method: "GET", path: "/owners/new" },
      { name: "__route__GET__/{}", method: "GET", path: "/{}" },
    ];
    expect(routesCalledIn('cache.get("/owners/new"); map.get("/x"); get("/owners/new");', served)).toEqual([]);
    expect(routesCalledIn('client.get("/anything")', served)).toEqual([]);
    expect(routesCalledIn('mockMvc.perform(get("/owners/new"))', served)).toEqual(["__route__GET__/owners/new"]);
    expect(routesCalledIn('await fetch("/owners/new")', served)).toEqual(["__route__GET__/owners/new"]);
    expect(TEST_PATH.test("spec/schemas/nodes/api/operation.node.schema.json")).toBe(false);
    expect(TEST_PATH.test("src/utils/graph.spec.ts")).toBe(true);
    expect(TEST_PATH.test("src/test/java/OwnerTests.java")).toBe(true);
  });
});

/** The extraction's stored record for a changeset (the file changeset_verify reads). */
async function storedRecord(changesetId: string): Promise<any> {
  return JSON.parse(await readFile(join(rootPath, ".dr", "analyzers", "extract", `${changesetId}.json`), "utf-8"));
}

const PENDING = () => join(rootPath, ".dr", "analyzers", "extract", "pending.json");

describe("codebase_extract round-2 fixes (wave 3)", () => {
  it("bug 5: rejects symbols Tier 0 decided and staged, by symbol or element id, and unstages them", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    expect(first.staged.adds).toBe(5);

    const rejected = ok(
      await handler({
        reject: [
          { card: "Owner", reason: "a JPA detail" },
          { card: "GET /owners/{ownerId}", reason: "a demo endpoint" },
          { card: HANDLER, reason: "a demo handler" },
        ],
        rootPath,
      })
    );
    expect(rejected.notElements.recorded.total).toBe(3);
    expect(rejected.unstaged.items.map((u: any) => u.id).sort()).toEqual([HANDLER, OPERATION, SCHEMA].sort());
    expect(rejected.message).toContain("unstaged 3");

    // Gone from the changeset, with the relationships staged for them, and from the record of
    // what extraction staged.
    const changeset = await changesetOf(first.changeset.id);
    expect(changeset.changes.map((c) => c.elementId).sort()).toEqual([INTERFACE, TEST_SKETCH].sort());
    expect((await storedRecord(first.changeset.id)).staged.map((s: any) => s.id).sort()).toEqual([INTERFACE, TEST_SKETCH].sort());

    // Later runs leave them out: nothing comes back.
    clearModelCache();
    const again = ok(await handler({ rootPath }));
    expect(again.staged).toMatchObject({ adds: 0, relationships: 0 });
    expect(again.notElements).toMatchObject({ total: 3, skipped: 3 });
  });

  it("#1461: a files reject leaves an element just staged with model_add alone", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    const helpers = first.undecided.items.find((c: any) => c.symbol === "Helpers");
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name: "Helpers",
        attributes: { type: "internal" },
        sourceFile: helpers.file,
        sourceSymbol: helpers.symbol,
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    clearModelCache();
    // No re-run between the model_add and the reject: the reject reads the cards of the first run.
    const rejected = ok(await handler({ reject: [{ files: "src/**", reason: "the rest" }], verbose: true, rootPath }));
    // What extraction staged in those files is decided, not undecided: a files reject leaves it staged (#1861); so is the element the agent just made with model_add.
    expect(rejected.unstaged).toBeUndefined();
    expect((await changesetOf(first.changeset.id)).changes.map((c) => c.elementId)).toEqual(expect.arrayContaining([HANDLER, INTERFACE, OPERATION, SCHEMA, TEST_SKETCH]));
    expect(rejected.notElements.recorded.items.map((i: any) => i.symbol)).not.toContain("Helpers");
    // Still staged: the next run sees the symbol modelled, not a card.
    const rerun = ok(await handler({ rootPath }));
    expect(rerun.undecided.items.map((c: any) => c.symbol)).not.toContain("Helpers");
  });

  it("#1861: a files reject leaves what this extraction already staged in those files, and counts it", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    expect(first.staged.adds).toBe(5);
    const sketchFile = (await storedRecord(first.changeset.id)).staged.find((s: any) => s.id === TEST_SKETCH).file;

    const rejected = ok(await handler({ reject: [{ files: sketchFile, reason: "outside the model" }], verbose: true, rootPath }));
    expect(rejected.unstaged).toBeUndefined();
    expect(JSON.stringify(rejected.reject)).toContain('"staged":1');
    expect(rejected.reject.leftOut).toContain("staged");
    const changeset = await changesetOf(first.changeset.id);
    expect(changeset.changes.map((c) => c.elementId)).toContain(TEST_SKETCH);

    // Unstaging one is a reject of its element id.
    clearModelCache();
    const byId = ok(await handler({ reject: [{ card: TEST_SKETCH, reason: "outside the model" }], rootPath }));
    expect(byId.unstaged.items.map((u: any) => u.id)).toEqual([TEST_SKETCH]);
    expect((await changesetOf(first.changeset.id)).changes.map((c) => c.elementId)).not.toContain(TEST_SKETCH);
  });

  it("bug 5: rejects a card the agent modelled and then unstaged, and one it still has staged", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    const helpers = first.undecided.items.find((c: any) => c.symbol === "Helpers");
    const service = first.undecided.items.find((c: any) => c.symbol === "OwnerService");
    const add = (name: string, card: any) =>
      modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name,
        attributes: { type: "internal" },
        sourceFile: card.file,
        sourceSymbol: card.symbol,
        sourceProvenance: "extracted",
        rootPath,
      });
    ok(await add("Helpers", helpers));
    ok(await add("Owner Service", service));
    clearModelCache();
    // The re-run sees both modelled: neither is a card any more.
    const rerun = ok(await handler({ rootPath }));
    expect(rerun.undecided.items.map((c: any) => c.symbol)).toEqual(["Helpers.format"]);

    // Unstaged by the agent, then rejected by the cardId the first run gave it.
    ok(await changesetUnstageHandler({ elementId: "application.applicationcomponent.helpers", rootPath }));
    clearModelCache();
    const byCard = ok(await handler({ reject: [{ card: helpers.cardId, reason: "a static utility" }], verbose: true, rootPath }));
    expect(byCard.notElements.recorded).toMatchObject({ total: 1, rejected: 1, unstaged: 0 });
    expect(byCard.notElements.recorded.items).toEqual([{ symbol: "Helpers", file: HELPERS_FILE, how: "rejected" }]);
    expect(byCard.unstaged).toBeUndefined();

    // Still staged: rejecting its element id unstages it.
    const byElement = ok(await handler({ reject: [{ card: "application.applicationcomponent.owner-service", reason: "wiring only" }], rootPath }));
    expect(byElement.unstaged.items).toEqual([{ id: "application.applicationcomponent.owner-service", symbol: "OwnerService", changes: 1 }]);
    const ids = (await changesetOf(first.changeset.id)).changes.map((c) => c.elementId);
    expect(ids).not.toContain("application.applicationcomponent.owner-service");

    // Names nothing this extraction knows: refused, nothing recorded.
    const bad = fail(await handler({ reject: [{ card: "NoSuchThing", reason: "x" }], rootPath }));
    expect(bad.error).toContain("not among the cards or staged symbols");
  });

  it("rejecting a staged element by its id unstages it alone when another element names its symbol (#1255)", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    const staged = (await storedRecord(first.changeset.id)).staged.find((s: any) => s.id === SCHEMA);
    // A planned element the agent pointed at the same symbol: it is the build of that code, the staged one a duplicate.
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name: "Planned Owner",
        attributes: { type: "internal" },
        sourceFile: staged.file,
        sourceSymbol: staged.symbol,
        sourceProvenance: "manual",
        rootPath,
      })
    );
    clearModelCache();
    const rejected = ok(await handler({ reject: [{ card: SCHEMA, reason: "a duplicate of the planned element" }], rootPath }));
    expect(rejected.unstaged.items.map((u: any) => u.id)).toEqual([SCHEMA]);
    expect(JSON.stringify(rejected.reject)).toContain("application.applicationcomponent.planned-owner");
    // Nothing says the symbol is not an element: a run does not leave it out.
    expect(rejected.notElements?.recorded?.total ?? 0).toBe(0);
    const decisions = await readFile(join(rootPath, ".dr", "analyzers", "extract", "decisions.json"), "utf-8").catch(() => "{}");
    expect(decisions).not.toContain(staged.symbol);
  });

  it("rejecting by id still records the symbol when the only other owner is rejected in the same call (#1255)", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    const first = ok(await handler({ rootPath }));
    const staged = (await storedRecord(first.changeset.id)).staged.find((s: any) => s.id === SCHEMA);
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name: "Second Owner",
        attributes: { type: "internal" },
        sourceFile: staged.file,
        sourceSymbol: staged.symbol,
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    clearModelCache();
    const rejected = ok(
      await handler({
        reject: [
          { card: SCHEMA, reason: "both duplicates" },
          { card: "application.applicationcomponent.second-owner", reason: "both duplicates" },
        ],
        rootPath,
      })
    );
    expect(rejected.unstaged.items.map((u: any) => u.id).sort()).toEqual([SCHEMA, "application.applicationcomponent.second-owner"].sort());
    expect(rejected.notElements.recorded.total).toBeGreaterThan(0);
  });

  it("bug 6: the index says fresh-with-uncommitted-edits when the run warns about them", async () => {
    await indexed();
    const h = harness();
    h.deps.sourceEdits = async () => ["src/owner/Owner.java"];
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    expect(result.warning).toContain("uncommitted edits");
    expect(result.index).toMatchObject({ state: "fresh-with-uncommitted-edits", fresh: false, uncommittedEdits: ["src/owner/Owner.java"] });

    h.deps.sourceEdits = async () => [];
    const clean = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    expect(clean.warning).toBeUndefined();
    expect(clean.index).toMatchObject({ state: "fresh", fresh: true });
  });

  it("bug 8: a run that stages nothing but leaves cards creates and activates nothing; the cards still page and reject", async () => {
    await indexed();
    const plan = ok(await changesetCreateHandler({ name: "owner-page", rootPath }));
    const h = harness();
    // Only uncommitted edits: the range starts at HEAD. The files have no decided symbols.
    h.changes.value = { base: HEAD, changed: new Set([SERVICE_FILE, HELPERS_FILE]), deleted: new Map(), hunks: allLines(SERVICE_FILE, HELPERS_FILE) };
    const handler = createCodebaseExtractHandler(h.deps);
    const result = ok(await handler({ since: "HEAD", pageSize: 2, rootPath }));
    const name = `extract-${HEAD.slice(0, 7)}+worktree`;
    expect(result.changeset).toBeNull();
    expect(result.staged).toMatchObject({ adds: 0, updates: 0, relationships: 0 });
    // The range changed all three symbols: they are the run's cards, grouped as they pass a page of two.
    expect(result.undecided).toMatchObject({ total: 3, pages: 2, groups: { total: 2 } });
    expect(result.undecided.items).toBeUndefined();
    expect(result.undecided.changedInRange).toBeUndefined();
    expect(result.undecided.untouched).toBeUndefined();
    // One line says nothing was staged and what to call next (#2054); the other way to make the changeset is the first next step.
    expect(result.message).toContain("Nothing was staged, so no changeset was made.");
    // The cards are grouped (pageSize 2), so reading them comes first (#2757).
    expect(result.next[0]).toContain("view: {}, pageSize: 2");
    expect(result.next[1]).toContain(`changeset_create and name: "${name}"`);
    expect(result.next[1]).toContain(`'owner-page' is still active`);
    // The purpose note says how the verification purpose gets onto a changeset: changeset_create takes no purpose argument (#1731).
    expect(result.purposeNote).toContain("A verification record");
    expect(result.purposeNote).toContain(`changeset_create with name: "${name}" (it takes no purpose argument)`);
    clearModelCache();
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    expect(await manager.getActiveId()).toBe(plan.id);
    expect((await manager.list()).map((c) => c.name)).toEqual(["owner-page"]);
    expect(existsSync(PENDING())).toBe(true);

    // The pages and a reject work with no changeset.
    const p1 = ok(await handler({ view: {}, pageSize: 2, rootPath }));
    expect(p1.changeset).toBeNull();
    expect(p1.undecided.items).toHaveLength(2);
    const p2 = ok(await handler({ page: 2, pageSize: 2, rootPath }));
    expect(p2.changeset).toBeNull();
    expect(p2.undecided.items).toHaveLength(1);
    expect(p2.pending).toContain(name);
    const cards = [...p1.undecided.items, ...p2.undecided.items];
    const helpers = cards.find((c: any) => c.symbol === "Helpers");
    const rejected = ok(await handler({ reject: [{ card: helpers.cardId, reason: "a utility" }], rootPath }));
    expect(rejected.changeset).toBeNull();
    expect(rejected.notElements.recorded.total).toBe(1);

    // The agent creates the changeset to model a card; the re-run by name adopts the waiting
    // cards (their since and the changeset active before) and the waiting file goes. It is the
    // run's verification record of the plan from its creation (#1171).
    const waitingFor = ok(await changesetCreateHandler({ name, rootPath }));
    expect(waitingFor.purpose).toBe("verification");
    expect(await changesetOf(waitingFor.id)).toMatchObject({ purpose: "verification", verifies: plan.id, scope: { since: "HEAD", codeCommit: HEAD } });
    const format = cards.find((c: any) => c.symbol === "Helpers.format");
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationfunction",
        name: format.name ?? format.symbol,
        sourceFile: format.file,
        sourceSymbol: format.symbol,
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    clearModelCache();
    h.sinceCalls.length = 0;
    const adopted = ok(await handler({ changeset: name, rootPath }));
    expect(h.sinceCalls).toEqual(["HEAD"]);
    expect(adopted.changeset).toMatchObject({ name, created: false, active: true });
    expect(adopted.plan).toEqual({ id: plan.id, name: "owner-page" });
    expect(adopted.undecided.items.map((c: any) => c.symbol)).toEqual(["OwnerService"]);
    expect(existsSync(PENDING())).toBe(false);
  });

  it("bug 8: a page call reads a later run that made no changeset, not the older active extraction run", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const whole = ok(await handler({ rootPath }));
    expect(whole.changeset.active).toBe(true);
    h.changes.value = { base: HEAD, changed: new Set([SERVICE_FILE, HELPERS_FILE]), deleted: new Map() };
    const edits = ok(await handler({ since: "HEAD", pageSize: 1, rootPath }));
    expect(edits.changeset).toBeNull();
    const p2 = ok(await handler({ page: 2, pageSize: 1, rootPath }));
    expect(p2.changeset).toBeNull();
    expect(p2.scope.since).toBe("HEAD");
    expect(p2.pending).toContain(`extract-${HEAD.slice(0, 7)}+worktree`);
  });

  it("bug 8: a run with nothing to stage and nothing to decide leaves no waiting cards behind", async () => {
    await indexed();
    const h = harness();
    h.changes.value = { base: HEAD, changed: new Set([SERVICE_FILE]), deleted: new Map() };
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ since: "HEAD", rootPath }));
    expect(existsSync(PENDING())).toBe(true);
    const card = JSON.parse(await readFile(PENDING(), "utf-8")).cards[0];
    ok(await handler({ reject: [{ card: card.cardId, reason: "wiring" }], rootPath }));
    const empty = ok(await handler({ since: "HEAD", rootPath }));
    expect(empty.changeset).toBeNull();
    expect(empty.message).toContain("Nothing to stage");
    expect(empty.next).toEqual([]);
    expect(existsSync(PENDING())).toBe(false);
  });

  it("makes no card for a file's module node, and a route card's name gives the id extraction gives its symbol (bug 11)", async () => {
    await indexed();
    const h = harness();
    h.project.nodes.push(
      { label: "Module", name: "graphDegree", qualified_name: `${P}.src.utils.graphDegree`, file_path: "src/utils/graphDegree.ts", start_line: 1, end_line: 40, source: "export function degree() {}" },
      { label: "Route", name: "__route__GET__/owners/1", qualified_name: "__route__GET__/owners/1", file_path: "", method: "GET" }
    );
    const result = ok(await createCodebaseExtractHandler(h.deps)({ pageSize: 50, rootPath }));
    // A file is where an element was found, never a candidate element itself.
    expect(result.undecided.items.find((c: any) => c.label === "Module")).toBeUndefined();
    expect(result.undecided.items.find((c: any) => c.file === "src/utils/graphDegree.ts")).toBeUndefined();
    const route = result.undecided.items.find((c: any) => c.kind === "unhandled-route");
    expect(generateElementId("api", "operation", route.name)).toBe(extractedElementId("api", "operation", route.symbol));
  });

  it("bug 11: model_add with a card's name gives the id extraction gives the same symbol", () => {
    for (const name of ["PetTypeRepository.findPetTypes", "GET /owners/{ownerId}", "GET /", "src/utils/graphDegree", "Owner", "OwnerController.showOwner", "GET /owners/{ownerId}/pets/{param}"]) {
      expect(generateElementId("application", "applicationcomponent", modelAddName(name) ?? name)).toBe(extractedElementId("application", "applicationcomponent", name));
    }
    expect(modelAddName("Owner")).toBeUndefined();
    expect(modelAddName("GET /")).toBe("GET root");
  });

  it("caps a page's cards and shortens them to keep the response within the one 15 KB budget, and says so (#2589)", async () => {
    await indexed();
    const h = harness();
    const file = "src/big/Big.ts";
    for (let i = 0; i < 120; i++) {
      h.project.nodes.push({
        label: "Function",
        name: `helper${i}`,
        qualified_name: `${P}.src.big.Big.helper${i}`,
        file_path: file,
        start_line: i * 10 + 1,
        end_line: i * 10 + 9,
        signature: `(input: ${"VeryLongTypeName".repeat(12)}, options: Record<string, unknown>)`,
        docstring: `/** Helper ${i}: ${"does something rather involved with the input and explains it at length. ".repeat(6)} */`,
        source: `export function helper${i}() {}`,
      } as FakeNode);
    }
    const handler = createCodebaseExtractHandler(h.deps);
    const raw = await handler({ pageSize: 100, rootPath });
    const text = (raw.content[0] as any).text as string;
    // The test agent runs with detail: "full" (acceptingAgent), whose answer may weigh 40 KB; reads keep to 15 KB.
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(40 * 1024);
    // 123 cards are more than the page of 100: the run groups them. The page size is not capped.
    const first = parse(raw);
    expect(first.undecided).toMatchObject({ total: 123, pageSize: 100, pages: 2 });
    expect(first.undecided.pageSizeCapped).toBeUndefined();
    expect(first.undecided.items).toBeUndefined();
    expect(first.undecided.groups.total).toBeGreaterThan(0);

    // The page itself: 100 cards don't fit, so they are shortened and the page is cut, and it says so.
    const p1raw = await handler({ view: {}, pageSize: 100, rootPath });
    expect(Buffer.byteLength((p1raw.content[0] as any).text)).toBeLessThanOrEqual(15 * 1024);
    const p1 = parse(p1raw);
    expect(p1.undecided.pageSize).toBe(100);
    expect(p1.undecided.pageSizeCapped).toBeUndefined();
    const shown = p1.undecided.items.length;
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(100);
    expect(p1.undecided.cut).toContain(`cut to its first ${shown} of 100 cards`);
    expect(p1.undecided.detail).toBe("compact");
    expect(p1.undecided.detailNote).toContain("smaller pageSize");

    // A cut page has no number to go on by: page: 2 would pass over the cards it left out, so it names the offset (#2879).
    expect(p1.undecided.page).toBeUndefined();
    expect(p1.undecided.pages).toBeUndefined();
    expect(p1.undecided).toMatchObject({ offset: 0, nextOffset: shown });
    expect(p1.next).toContain(`offset: ${shown} and pageSize: 100`);

    const p2raw = await handler({ view: {}, offset: shown, pageSize: 100, rootPath });
    expect(Buffer.byteLength((p2raw.content[0] as any).text)).toBeLessThanOrEqual(15 * 1024);
    const p2 = parse(p2raw).undecided;
    expect(p2.offset).toBe(shown);
    expect(p2.page).toBeUndefined();
    expect(p2.nextOffset).toBe(shown + p2.items.length);
    // Read on to the end: every card is seen once, and the last read says no more.
    const seen = new Set<string>(p1.undecided.items.map((c: any) => c.cardId));
    let offset: number | undefined = shown;
    while (offset !== undefined) {
      const read = ok(await handler({ view: {}, offset, pageSize: 100, rootPath })).undecided;
      for (const c of read.items) {
        expect(seen.has(c.cardId)).toBe(false);
        seen.add(c.cardId);
      }
      offset = read.nextOffset;
    }
    expect(seen.size).toBe(123);

    // A small page is shown in full.
    const small = ok(await handler({ view: {}, pageSize: 5, rootPath }));
    expect(small.undecided.detail).toBeUndefined();
    expect(small.undecided.items.find((c: any) => c.symbol.startsWith("helper")).docstring).toContain("rather involved");
  });

  it("shortens the run's other lists before it cuts a page of cards (#2879)", async () => {
    await indexed();
    const h = harness();
    const file = "src/big/Big.ts";
    for (let i = 0; i < 18; i++) {
      h.project.nodes.push({
        label: "Function",
        name: `helper${i}`,
        qualified_name: `${P}.src.big.Big.helper${i}`,
        file_path: file,
        start_line: i * 10 + 1,
        end_line: i * 10 + 9,
        signature: `(input: ${"VeryLongTypeName".repeat(12)})`,
        source: `export function helper${i}() {}`,
      } as FakeNode);
    }
    // Forty folders, each named by several files: evidence lists far larger than the cards.
    const files: Record<string, string> = {};
    for (let i = 0; i < 40; i++) {
      files[`content/folder-${i}/data.json`] = "{}";
      for (let j = 0; j < 4; j++) files[`src/readers/reader-${i}-${j}.ts`] = `export const text${j} = readFileSync("content/folder-${i}/data.json", "utf-8");`;
    }
    h.deps.codebaseFiles = () => ({ files: Object.keys(files), read: (f) => files[f] });
    const changed = [file, ...Object.keys(files).filter((f) => f.endsWith(".json"))];
    h.changes.value = { base: "abc123", changed: new Set(changed), deleted: new Map(), hunks: allLines(...changed) };
    const raw = await createRealCodebaseExtractHandler(h.deps)({ since: "main", rootPath });
    expect(Buffer.byteLength((raw.content[0] as any).text)).toBeLessThanOrEqual(15 * 1024);
    const run = ok(raw);
    expect(run.undecided.total).toBe(18);
    expect(run.undecided.items).toHaveLength(18);
    expect(run.undecided.cut).toBeUndefined();
    expect(run.storeCandidates.total).toBe(40);
    expect(run.storeCandidates.items.length).toBeLessThan(20);
  });

  it("makes no card for a file's module node, whether the range edited the file or added it", async () => {
    await indexed();
    const h = harness();
    const moduleFile = "src/utils/graphDegree.ts";
    h.project.nodes.push(
      { label: "Module", name: "graphDegree", qualified_name: `${P}.src.utils.graphDegree`, file_path: moduleFile, start_line: 1, end_line: 40, source: "" },
      { label: "Function", name: "degree", qualified_name: `${P}.src.utils.graphDegree.degree`, file_path: moduleFile, start_line: 10, end_line: 20, source: "export function degree() {}" }
    );
    h.changes.value = { base: "abc123", changed: new Set([OWNER_FILE, moduleFile]), deleted: new Map(), hunks: new Map([[moduleFile, [[12, 13]]]]) };
    const edited = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    const flags = (r: any) => Object.fromEntries(r.undecided.items.map((c: any) => [c.symbol, c.changedInRange ?? false]));
    expect(flags(edited)).toEqual({ degree: true });

    h.changes.value = { ...h.changes.value, hunks: new Map([[moduleFile, "all"]]) };
    const added = ok(await createCodebaseExtractHandler(h.deps)({ changeset: "as-built-added", since: "main", rootPath }));
    expect(flags(added)).toEqual({ degree: true });
  });

  it("a layers filter that hides every symbol says the answer covers those layers only", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const filtered = ok(await handler({ layers: ["motivation"], rootPath }));
    expect(filtered.changeset).toBeNull();
    expect(filtered.undecided.total).toBe(0);
    expect(filtered.unchanged.outsideLayers).toBeGreaterThan(0);
    expect(filtered.message).toContain("Nothing to stage");
    expect(filtered.message).toContain("layer(s) asked for (motivation) only");
    expect(filtered.message).toContain(`${filtered.unchanged.outsideLayers} symbol(s) belong to other layers`);

    // Without the filter the same message is not qualified, once everything is staged.
    ok(await handler({ changeset: "all-layers", rootPath }));
    const whole = ok(await handler({ changeset: "all-layers", reject: [{ files: "src/**", reason: "decided" }], rootPath }));
    expect(whole.notApplied).toBeUndefined();
    const rerun = ok(await handler({ changeset: "all-layers", rootPath }));
    expect(rerun.message ?? "").not.toContain("only");
  });

  it("#1178: a modelled module's own module node makes no ambiguous card on a rerun", async () => {
    await indexed();
    const h = harness();
    // A module named after its main symbol, as the index reports a hook file.
    const moduleFile = "src/apps/embedded/data/useModel.ts";
    h.project.nodes.push(
      { label: "Module", name: "useModel", qualified_name: `${P}.src.apps.embedded.data.useModel`, file_path: moduleFile, start_line: 1, end_line: 60, source: "" },
      { label: "Function", name: "useModel", qualified_name: `${P}.src.apps.embedded.data.useModel.useModel`, file_path: moduleFile, start_line: 10, end_line: 50, source: "export function useModel() {}" }
    );
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ pageSize: 50, rootPath }));
    expect(first.undecided.items.filter((c: any) => c.file === moduleFile).map((c: any) => [c.label, c.symbol])).toEqual([["Function", "useModel"]]);

    // The agent stages one element for the module, named after its main symbol.
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationservice",
        name: "useModel",
        attributes: { serviceType: "synchronous" },
        sourceFile: moduleFile,
        sourceSymbol: "useModel",
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    clearModelCache();
    const rerun = ok(await handler({ pageSize: 50, rootPath }));
    // Neither the function nor the file's module node comes back, as a card of any kind.
    expect(rerun.undecided.items.filter((c: any) => c.file === moduleFile)).toEqual([]);
    expect(rerun.undecided.items.filter((c: any) => c.kind === "ambiguous")).toEqual([]);
    expect(rerun.undecided.items.find((c: any) => c.label === "Module")).toBeUndefined();
  });

  it("review: shortens the other lists when they alone would pass the budget, and says so", async () => {
    await indexed();
    // 120 base elements whose files are gone: 120 candidate deletes, no cards to shrink.
    ok(
      await modelAddHandler({
        elements: Array.from({ length: 120 }, (_, i) => ({
          layer: "application",
          type: "applicationcomponent",
          name: `Removed Service Number ${i} With A Fairly Long Descriptive Name`,
          attributes: { type: "internal" },
          sourceFile: `src/removed/package/deeply/nested/RemovedServiceNumber${i}.java`,
          sourceSymbol: `RemovedServiceNumber${i}`,
          sourceProvenance: "extracted" as const,
        })),
        rootPath,
      })
    );
    clearModelCache();
    const h = harness();
    const raw = await createCodebaseExtractHandler(h.deps)({ rootPath });
    // The test agent runs with detail: "full" (acceptingAgent), whose answer may weigh 40 KB; reads keep to 15 KB.
    expect(Buffer.byteLength((raw.content[0] as any).text)).toBeLessThanOrEqual(40 * 1024);
    const result = parse(raw);
    // Shortened to the largest list size that fits the run's budget (40 KB at detail: "full"; a compact run lists totals only), with the call that reads on from there.
    const shown = result.candidateDeletes.returned;
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(120);
    expect(result.candidateDeletes).toMatchObject({ total: 120, nextOffset: shown });
    expect(result.candidateDeletes.truncated).toBeUndefined();
    expect(result.candidateDeletes.more).toContain(`list: "candidateDeletes" and offset: ${shown}`);
    expect(result.candidateDeletes.items).toHaveLength(shown);
    expect(result.listsShortened).toContain(`at most ${result.candidateDeletes.items.length} item`);
    expect(result.overBudget).toBeUndefined();
  });

  it("review: a cut page's next steps and paging call continue right after the cut", async () => {
    await indexed();
    const h = harness();
    h.project = { nodes: [], edges: [] };
    const long = "VeryLongIdentifierSegment".repeat(40);
    for (let i = 0; i < 30; i++) {
      h.project.nodes.push({
        label: "Function",
        name: `fn${String(i).padStart(2, "0")}${long}`,
        qualified_name: `${P}.src.big.fn${String(i).padStart(2, "0")}${long}`,
        file_path: "src/big.ts",
        start_line: i * 10 + 1,
        end_line: i * 10 + 9,
        source: "function f() {}",
      } as FakeNode);
    }
    // One card the agent stages so the run makes a changeset.
    h.project.nodes.push(...springProject().nodes.filter((n) => n.name === "Owner"));
    const handler = createCodebaseExtractHandler(h.deps);
    const raw = await handler({ pageSize: 30, rootPath });
    // The test agent runs with detail: "full" (acceptingAgent), whose answer may weigh 40 KB; reads keep to 15 KB.
    expect(Buffer.byteLength((raw.content[0] as any).text)).toBeLessThanOrEqual(40 * 1024);
    const first = parse(raw);
    const shown = first.undecided.items.length;
    expect(shown).toBeLessThan(30);
    expect(first.undecided.cut).toContain(`view: {}, offset: ${shown} and pageSize: 30`);
    expect(first.next.join(" ")).toContain(`view: {}, offset: ${shown} and pageSize: 30`);
    expect(first.next.join(" ")).not.toContain("Read further pages with page: 2 and on");

    // Following it reads the card right after the cut.
    const rest = parse(await handler({ view: {}, offset: shown, pageSize: 30, rootPath }));
    expect(rest.undecided.items[0].symbol.slice(0, 4)).toBe(`fn${String(shown).padStart(2, "0")}`);
  });

  it("review: a response that can't fit says overBudget", async () => {
    await indexed();
    const h = harness();
    h.project = { nodes: [], edges: [] };
    const huge = "x".repeat(40 * 1024);
    h.project.nodes.push({ label: "Function", name: `f${huge}`, qualified_name: `${P}.src.f${huge}`, file_path: "src/f.ts", start_line: 1, end_line: 3, source: "" } as FakeNode);
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    expect(result.overBudget).toContain("over about 15 KB");
    expect(result.undecided.items).toHaveLength(1);
    expect(result.undecided.detail).toBe("compact");
  });

  it("review: waiting cards from another commit are not adopted, and are removed", async () => {
    await indexed();
    const h = harness();
    h.changes.value = { base: HEAD, changed: new Set([SERVICE_FILE, HELPERS_FILE]), deleted: new Map() };
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ since: "HEAD", rootPath }));
    expect(existsSync(PENDING())).toBe(true);
    const name = `extract-${HEAD.slice(0, 7)}+worktree`;

    // The code moves on and is re-indexed; a run into that name is a fresh whole-codebase run.
    h.head.value = NEW_HEAD;
    await writeIndexMeta({ ...META, git_head: NEW_HEAD }, rootPath, "cbm");
    h.sinceCalls.length = 0;
    const run = ok(await handler({ changeset: name, rootPath }));
    expect(h.sinceCalls).toEqual([]);
    expect(run.scope.since).toBeNull();
    expect(existsSync(PENDING())).toBe(false);
  });

  it("review: a reject through adopted waiting cards writes the changeset's own record", async () => {
    await indexed();
    const h = harness();
    h.changes.value = { base: HEAD, changed: new Set([SERVICE_FILE, HELPERS_FILE]), deleted: new Map(), hunks: allLines(SERVICE_FILE, HELPERS_FILE) };
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ since: "HEAD", rootPath }));
    const name = `extract-${HEAD.slice(0, 7)}+worktree`;
    const helpers = first.undecided.items.find((c: any) => c.symbol === "Helpers");
    const created = ok(await changesetCreateHandler({ name, rootPath }));
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name: "Helpers",
        attributes: { type: "internal" },
        sourceFile: helpers.file,
        sourceSymbol: helpers.symbol,
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    clearModelCache();
    const rejected = ok(await handler({ reject: [{ card: helpers.cardId, reason: "a utility" }], rootPath }));
    expect(rejected.changeset.name).toBe(name);
    expect(rejected.unstaged.items.map((u: any) => u.id)).toEqual(["application.applicationcomponent.helpers"]);
    const record = await storedRecord(created.id);
    expect(record).toMatchObject({ changesetId: created.id, changesetName: name, since: "HEAD" });
    expect(record.pending).toBeUndefined();
    expect(existsSync(PENDING())).toBe(false);
    // Still there after a run prunes the cards files of changesets no longer staged.
    clearModelCache();
    ok(await handler({ changeset: name, rootPath }));
    expect(existsSync(join(rootPath, ".dr", "analyzers", "extract", `${created.id}.json`))).toBe(true);
  });

  it("review: reject never unstages a hand-authored element, nor touches a changeset with no extraction", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    const helpers = first.undecided.items.find((c: any) => c.symbol === "Helpers");
    // The agent models Helpers by hand (a manual reference) in the extraction changeset.
    ok(await modelAddHandler({ layer: "application", type: "applicationcomponent", name: "Helpers", attributes: { type: "internal" }, sourceFile: helpers.file, sourceSymbol: helpers.symbol, rootPath }));
    clearModelCache();
    const rejected = ok(await handler({ reject: [{ card: helpers.cardId, reason: "a utility" }], rootPath }));
    expect(rejected.notElements.recorded.total).toBe(1);
    expect(rejected.unstaged).toBeUndefined();
    expect((await changesetOf(first.changeset.id)).changes.map((c) => c.elementId)).toContain("application.applicationcomponent.helpers");

    // A design changeset with no extraction cards: nothing to reject from, nothing unstaged.
    ok(await changesetCreateHandler({ name: "my-design", rootPath }));
    ok(await modelAddHandler({ layer: "application", type: "applicationcomponent", name: "Owner Service", attributes: { type: "internal" }, sourceFile: SERVICE_FILE, sourceSymbol: "OwnerService", sourceProvenance: "extracted", rootPath }));
    clearModelCache();
    const refused = fail(await handler({ changeset: "my-design", reject: [{ card: "OwnerService", reason: "x" }], rootPath }));
    // A plan is never extracted into or rejected from (#2050): the refusal names what to pass instead.
    expect(refused.error).toContain("'my-design' is a plan with 1 staged change(s)");
    const design = await new StagingAreaManager(rootPath, await Model.load(rootPath)).load("my-design");
    expect(design!.changes.map((c) => c.elementId)).toEqual(["application.applicationcomponent.owner-service"]);
  });

  it("review: rejecting an element with two source locations takes both; rejecting one symbol keeps it staged", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    const helpers = first.undecided.items.find((c: any) => c.symbol === "Helpers");
    ok(await modelAddHandler({ layer: "application", type: "applicationcomponent", name: "Toolkit", attributes: { type: "internal" }, sourceFile: HELPERS_FILE, sourceSymbol: "Helpers", sourceProvenance: "extracted", rootPath }));
    // Give it a second location, as an element that covers two classes.
    clearModelCache();
    const model = await Model.load(rootPath);
    const manager = new StagingAreaManager(rootPath, model);
    const cs = (await manager.load(first.changeset.id))!;
    const add = cs.changes.find((c) => c.elementId === "application.applicationcomponent.toolkit")!;
    const after = structuredClone(add.after) as any;
    after.source_reference.locations.push({ file: SERVICE_FILE, symbol: "OwnerService" });
    await manager.stageMany(cs.id!, [], [{ elementId: add.elementId, change: { type: "add", elementId: add.elementId, layerName: add.layerName, after } }]);
    clearModelCache();

    const one = ok(await handler({ reject: [{ card: helpers.cardId, reason: "a utility" }], rootPath }));
    expect(one.unstaged).toBeUndefined();
    expect(one.kept.items).toEqual([{ id: "application.applicationcomponent.toolkit", alsoNames: [decisionKey(SERVICE_FILE, "OwnerService")] }]);

    const both = ok(await handler({ reject: [{ card: "application.applicationcomponent.toolkit", reason: "not one thing" }], verbose: true, rootPath }));
    expect(both.notElements.recorded.items.map((r: any) => r.symbol).sort()).toEqual(["Helpers", "OwnerService"]);
    expect(both.unstaged.items.map((u: any) => u.id)).toEqual(["application.applicationcomponent.toolkit"]);
  });

  it("review: a reject finds the extraction changeset when the plan is active, and keys by file", async () => {
    await indexed();
    const h = harness();
    for (const file of ["src/a/tool.ts", "src/b/tool.ts"]) {
      h.project.nodes.push({ label: "Function", name: "main", qualified_name: `${P}.${file.replace(/\.ts$/, "").replace(/\//g, ".")}.main`, file_path: file, start_line: 1, end_line: 3, source: "function main() {}" });
    }
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ pageSize: 50, rootPath }));
    ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name: "Tool A Main", sourceFile: "src/a/tool.ts", sourceSymbol: "main", sourceProvenance: "extracted", rootPath }));
    const plan = ok(await changesetCreateHandler({ name: "owner-page", rootPath }));
    clearModelCache();

    // The plan is active; the reject still reaches the extraction run, and only b's main.
    const rejected = ok(await handler({ reject: [{ card: "src/b/tool.ts#main", reason: "a script" }, { card: "Owner", reason: "JPA" }], rootPath }));
    expect(rejected.changeset.name).toBe(first.changeset.name);
    expect(rejected.unstaged.items.map((u: any) => u.id)).toEqual([SCHEMA]);
    const ids = (await changesetOf(first.changeset.id)).changes.map((c) => c.elementId);
    expect(ids).toContain("application.applicationfunction.tool-a-main");
    expect(ids).not.toContain(SCHEMA);
    expect((await changesetOf(plan.id)).changes).toHaveLength(0);
  });

  it("review: a deletion inside a class stays with the class, not the member before it", async () => {
    await indexed();
    const h = harness();
    // Helpers is lines 1-20 and Helpers.format 4-8: code was removed after line 8.
    h.changes.value = { base: "abc123", changed: new Set([OWNER_FILE, HELPERS_FILE]), deleted: new Map(), hunks: new Map([[HELPERS_FILE, [[8, 8, true]]]]) };
    const handler = createCodebaseExtractHandler(h.deps);
    const result = ok(await handler({ since: "main", rootPath }));
    // The class is the run's card; the member and Owner (a suggestion no one decided) are untouched, so they are counted and read by view.
    expect(result.undecided.items.map((c: any) => [c.symbol, c.changedInRange ?? false])).toEqual([["Helpers", true]]);
    expect(result.undecided.untouched.total).toBe(2);
    const untouched = ok(await handler({ view: { changed: false }, rootPath }));
    expect(untouched.undecided.items.map((c: any) => [c.symbol, c.changedInRange ?? false])).toEqual([["Owner", false], ["Helpers.format", false]]);
  });

  it("review: a deletion inside a member is the member's change, not its class's", async () => {
    await indexed();
    const h = harness();
    // Helpers.format is lines 4-8: code removed after line 5 is inside it.
    h.changes.value = { base: "abc123", changed: new Set([OWNER_FILE, HELPERS_FILE]), deleted: new Map(), hunks: new Map([[HELPERS_FILE, [[5, 5, true]]]]) };
    const handler = createCodebaseExtractHandler(h.deps);
    const result = ok(await handler({ since: "main", rootPath }));
    // The member is the run's card; its class is untouched, so it is counted and read by view.
    expect(result.undecided.items.map((c: any) => [c.symbol, c.changedInRange ?? false])).toEqual([["Helpers.format", true]]);
    expect(result.undecided.untouched.total).toBe(2);
    const untouched = ok(await handler({ view: { changed: false }, rootPath }));
    expect(untouched.undecided.items.map((c: any) => [c.symbol, c.changedInRange ?? false])).toEqual([["Owner", false], ["Helpers", false]]);
  });

  it("review: with no changeset and several extraction runs at this commit, a reject is refused and names them", async () => {
    await indexed();
    const h = harness();
    h.changes.value = { base: "abc1234def", changed: new Set([OWNER_FILE, SERVICE_FILE]), deleted: new Map() };
    const handler = createCodebaseExtractHandler(h.deps);
    const whole = ok(await handler({ rootPath }));
    const since = ok(await handler({ since: "main", rootPath }));
    expect(since.changeset.name).not.toBe(whole.changeset.name);
    ok(await changesetCreateHandler({ name: "owner-page", rootPath }));
    clearModelCache();

    const refused = fail(await handler({ reject: [{ card: "Owner", reason: "JPA" }], rootPath }));
    expect(refused.error).toContain(`'${whole.changeset.name}'`);
    expect(refused.error).toContain(`'${since.changeset.name}'`);
    expect(refused.suggestions.join(" ")).toContain("changeset");
    expect(existsSync(join(rootPath, ".dr", "analyzers", "extract", "decisions.json"))).toBe(false);
    expect((await changesetOf(whole.changeset.id)).changes.map((c) => c.elementId)).toContain(SCHEMA);

    // Naming one works, and touches only that one.
    const named = ok(await handler({ changeset: since.changeset.name, reject: [{ card: "Owner", reason: "JPA" }], rootPath }));
    expect(named.unstaged.items.map((u: any) => u.id)).toEqual([SCHEMA]);
    expect((await changesetOf(whole.changeset.id)).changes.map((c) => c.elementId)).toContain(SCHEMA);
  });

  it("track C: a card the agent staged is recorded in staged with its element, once, and leaves it when rejected", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    const helpers = first.undecided.items.find((c: any) => c.symbol === "Helpers");
    ok(await modelAddHandler({ layer: "application", type: "applicationcomponent", name: "Helpers", attributes: { type: "internal" }, sourceFile: helpers.file, sourceSymbol: helpers.symbol, sourceProvenance: "extracted", rootPath }));
    clearModelCache();
    ok(await handler({ rootPath }));
    ok(await handler({ rootPath }));
    const entry = {
      id: "application.applicationcomponent.helpers",
      file: HELPERS_FILE,
      symbol: "Helpers",
      label: "Class",
      name: "Helpers",
      attributes: { type: "internal" },
      origin: { by: "agent" },
    };
    const staged = (await storedRecord(first.changeset.id)).staged;
    // With the hash of the code it was read from, so a later run can say whether it changed (#2454).
    expect(staged.filter((s: any) => s.id === entry.id)).toEqual([{ ...entry, code: { codeHash: expect.any(String), bodyHash: expect.any(String) } }]);
    expect(staged).toHaveLength(6);

    const rejected = ok(await handler({ reject: [{ card: helpers.cardId, reason: "a utility" }], rootPath }));
    expect(rejected.unstaged.items.map((u: any) => u.id)).toEqual([entry.id]);
    expect((await storedRecord(first.changeset.id)).staged.map((s: any) => s.id)).not.toContain(entry.id);
  });

  it("track C: the record lists the updates an update-only since run staged, and drops one that is unstaged", async () => {
    await indexed();
    await addToBase({ layer: "data-model", type: "objectschema", name: "Owner", description: "An owner of pets.", attributes: { type: "object" }, sourceFile: OWNER_FILE, sourceSymbol: "Owner", sourceProvenance: "extracted" });
    await mkdir(join(rootPath, ".dr", "analyzers", "extract"), { recursive: true });
    await writeFile(join(rootPath, ".dr", "analyzers", "extract", "descriptions.json"), JSON.stringify({ [SCHEMA]: "An owner of pets." }));
    const h = harness();
    h.project.nodes.find((n) => n.name === "Owner")!.docstring = "A pet owner, with contact details.";
    h.changes.value = { base: "abc123", changed: new Set([OWNER_FILE]), deleted: new Map() };
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ since: "main", rootPath }));
    expect(run.staged).toMatchObject({ adds: 0, updates: 1 });
    const record = await storedRecord(run.changeset.id);
    expect(record.updated).toEqual([{ id: SCHEMA, fields: ["description"], values: { description: "A pet owner, with contact details." } }]);
    expect(record.staged).toEqual([]);

    // A re-run keeps it once; unstaging the update drops it.
    clearModelCache();
    ok(await handler({ changeset: run.changeset.name, rootPath }));
    expect((await storedRecord(run.changeset.id)).updated).toEqual([{ id: SCHEMA, fields: ["description"], values: { description: "A pet owner, with contact details." } }]);
    ok(await changesetUnstageHandler({ changesetId: run.changeset.id, elementId: SCHEMA, rootPath }));
    clearModelCache();
    h.project.nodes.find((n) => n.name === "Owner")!.docstring = "An owner of pets.";
    ok(await handler({ changeset: run.changeset.name, rootPath }));
    expect((await storedRecord(run.changeset.id)).updated).toBeUndefined();
  });

  it("track C: updated entries carry the value extraction wrote per field, the latest run's winning", async () => {
    await indexed();
    await addToBase({ layer: "api", type: "operation", name: "Show Owner", attributes: { operationId: "show-owner", summary: "Show an owner", tags: "owners" }, sourceFile: CONTROLLER_FILE, sourceSymbol: "GET /owners/{ownerId}", sourceProvenance: "extracted" });
    await addToBase({ layer: "data-model", type: "objectschema", name: "Owner", description: "An owner of pets.", attributes: { type: "object" }, sourceFile: OWNER_FILE, sourceSymbol: "Owner", sourceProvenance: "extracted" });
    await mkdir(join(rootPath, ".dr", "analyzers", "extract"), { recursive: true });
    await writeFile(join(rootPath, ".dr", "analyzers", "extract", "descriptions.json"), JSON.stringify({ [SCHEMA]: "An owner of pets." }));
    const h = harness();
    h.project.nodes.find((n) => n.name === "Owner")!.docstring = "A pet owner.";
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ rootPath }));
    const byId = async () => Object.fromEntries((await storedRecord(run.changeset.id)).updated.map((u: any) => [u.id, u]));
    let updated = await byId();
    expect(updated["api.operation.show-owner"]).toEqual({
      id: "api.operation.show-owner",
      fields: ["attributes.http_method", "attributes.http_path"],
      values: { "attributes.http_method": "GET", "attributes.http_path": "/owners/{ownerId}" },
    });
    expect(updated[SCHEMA]).toEqual({ id: SCHEMA, fields: ["description"], values: { description: "A pet owner." } });

    // The docstring changes again: the re-run's value replaces the first one; the operation's stay.
    clearModelCache();
    h.project.nodes.find((n) => n.name === "Owner")!.docstring = "A pet owner, with contact details.";
    ok(await handler({ rootPath }));
    updated = await byId();
    expect(updated[SCHEMA].values).toEqual({ description: "A pet owner, with contact details." });
    expect(updated["api.operation.show-owner"].values).toEqual({ "attributes.http_method": "GET", "attributes.http_path": "/owners/{ownerId}" });
  });

  it("track C: a Tier-0 route add is recorded with its name and attributes", async () => {
    await indexed();
    const h = harness();
    const run = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    const op = (await storedRecord(run.changeset.id)).staged.find((s: any) => s.id === OPERATION);
    expect(op).toMatchObject({
      symbol: "GET /owners/{ownerId}",
      name: "GET /owners/{ownerId}",
      attributes: { http_method: "GET", http_path: "/owners/{ownerId}", operationId: "get-owners-owner-id", tags: "owners" },
    });
  });

  it("track C: candidate deletes are recorded and accumulate across runs, waiting cards included", async () => {
    await indexed();
    await addToBase({ layer: "application", type: "applicationcomponent", name: "Legacy Importer", attributes: { type: "internal" }, sourceFile: "src/legacy/Importer.java", sourceSymbol: "Importer", sourceProvenance: "extracted" });
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    // An edits-only range that stages nothing: the candidate delete waits with the cards. A renamed file is
    // weak evidence (file-renamed), so it is listed, not staged as a delete (#1375).
    h.changes.value = { base: HEAD, changed: new Set([SERVICE_FILE]), deleted: new Map([["src/legacy/Importer.java", "src/legacy/Importer2.java"]]) };
    const waiting = ok(await handler({ since: "HEAD", rootPath }));
    expect(waiting.changeset).toBeNull();
    expect(JSON.parse(await readFile(PENDING(), "utf-8")).candidateDeletes).toEqual(["application.applicationcomponent.legacy-importer"]);

    // The changeset adopts them; a later run that no longer lists it keeps it recorded.
    const created = ok(await changesetCreateHandler({ name: `extract-${HEAD.slice(0, 7)}+worktree`, rootPath }));
    clearModelCache();
    h.changes.value = { base: HEAD, changed: new Set([SERVICE_FILE, OWNER_FILE]), deleted: new Map() };
    ok(await handler({ changeset: created.name, rootPath }));
    expect((await storedRecord(created.id)).candidateDeletes).toEqual(["application.applicationcomponent.legacy-importer"]);
  });

  it("track C: earlierCards keep a card's candidates, name and proposed", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    const service = first.undecided.items.find((c: any) => c.symbol === "OwnerService");
    expect(service.candidates.length).toBeGreaterThan(0);
    ok(await modelAddHandler({ layer: "application", type: "applicationservice", name: "Owner Service", attributes: { serviceType: "synchronous" }, sourceFile: service.file, sourceSymbol: service.symbol, sourceProvenance: "extracted", rootPath }));
    clearModelCache();
    ok(await handler({ rootPath }));
    const record = await storedRecord(first.changeset.id);
    const earlier = record.earlierCards.find((c: any) => c.cardId === service.cardId);
    expect(earlier).toMatchObject({ kind: "narrowed", candidates: service.candidates, rule: "tier0_spring_service" });
    // And the element staged from it, as it was staged.
    expect(record.staged.find((s: any) => s.symbol === "OwnerService")).toMatchObject({
      id: "application.applicationservice.owner-service",
      name: "Owner Service",
      attributes: { serviceType: "synchronous" },
    });
  });

  it("reads the record kept after its plan landed, and names it when no changeset is named (#2904)", async () => {
    await indexed();
    ok(await changesetCreateHandler({ name: "owner-page", rootPath }));
    ok(await modelAddHandler({ layer: "application", type: "applicationcomponent", name: "Planned Service", attributes: { type: "internal" }, rootPath }));
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set([OWNER_FILE]), deleted: new Map(), hunks: allLines(OWNER_FILE) };
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ since: "main", changeset: "as-built", intent: "what was built", rootPath }));
    expect(run.changeset.name).toBe("as-built");
    clearModelCache();
    ok(await changesetCommitHandler({ changeset: "owner-page", rootPath }));
    clearModelCache();
    const refused = fail(await handler({ view: {}, rootPath }));
    expect(refused.error).toContain("belongs to changeset 'as-built', which is not active");
    const read = ok(await handler({ view: {}, changeset: "as-built", rootPath }));
    expect(read.changeset.name).toBe("as-built");
    expect(read.note).toContain("kept after its plan landed");
    expect(ok(await handler({ list: "rangeFiles", changeset: "as-built", rootPath })).total).toBe(1);
    // Read, never written into: a run there, and a reject beside a view, are still refused.
    expect(fail(await handler({ since: "main", changeset: "as-built", rootPath })).error).toContain("is recorded and can't take the extraction");
    const reject = { files: OWNER_FILE, reason: "no" };
    expect(fail(await handler({ since: "main", view: {}, changeset: "as-built", reject: [reject], rootPath })).error).toContain("is recorded");
    // After a commit, with the index behind it: the record is still read, without indexing.
    h.head.value = NEW_HEAD;
    clearModelCache();
    const later = ok(await handler({ view: {}, changeset: "as-built", rootPath }));
    expect(later.changeset.name).toBe("as-built");
    expect(later.warning).toBeUndefined();
    // And another run leaves its cards in place.
    await writeIndexMeta({ ...META, git_head: NEW_HEAD }, rootPath, "cbm");
    ok(await handler({ changeset: "another", rootPath }));
    clearModelCache();
    expect(ok(await handler({ list: "rangeFiles", changeset: "as-built", rootPath })).total).toBe(1);
    // The run it saved, which holds source text, is let go: nothing reads a landed record's.
    const records = join(rootPath, ".dr/analyzers/extract");
    const cardsFiles = await Promise.all((await readdir(records)).filter((f) => f.endsWith(".json")).map(async (f) => JSON.parse(await readFile(join(records, f), "utf-8"))));
    expect(cardsFiles.filter((r) => r.changesetName === "as-built").map((r) => r.run)).toEqual([undefined]);
    // With the index behind the code, a call that writes is refused as recorded, not sent to a view that would not index.
    h.head.value = "third-head";
    clearModelCache();
    expect(fail(await handler({ changeset: "as-built", reject: [reject], rootPath })).error).toContain("is recorded");
  });

  it("names the changeset that holds the last run when no changeset is active, not that no run was made (#2904)", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ changeset: "as-built", rootPath }));
    expect(first.changeset.name).toBe("as-built");
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    await manager.clearActive();
    // A commit later, indexed: no run at this commit, and none left waiting.
    h.head.value = NEW_HEAD;
    await writeIndexMeta({ ...META, git_head: NEW_HEAD }, rootPath, "cbm");
    clearModelCache();
    const refused = fail(await handler({ view: {}, rootPath }));
    expect(refused.error).toContain("belongs to changeset 'as-built', which is not active");
    expect(refused.error).not.toContain("No run has been made");
    expect(JSON.stringify(refused)).toContain('changeset: \\"as-built\\" and the same view or list');
    expect(ok(await handler({ view: {}, changeset: "as-built", rootPath })).undecided.total).toBeGreaterThan(0);
  });

  it("verify mode: a range that only deleted files says so and verifies the plan against the code (#2808)", async () => {
    await indexed();
    const plan = ok(await changesetCreateHandler({ name: "cleanup", rootPath }));
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set(), deleted: new Map([["src/gone.ts", null]]) };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(result.message).toContain("1 deleted file(s) and no changed one");
    expect(result.message).not.toContain("0 changed file(s)");
    const next = result.next.join(" ");
    expect(next).toContain("only deleted files");
    expect(next).toContain(`changeset_verify with changeset: "${plan.id}" and against: {code: true}`);
    expect(next).not.toContain("scope.notRead");
  });

  it("verify mode: a run of some files, all deleted, does not say the range only deleted files (#2808)", async () => {
    await indexed();
    ok(await changesetCreateHandler({ name: "cleanup", rootPath }));
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set([OWNER_FILE]), deleted: new Map([["src/gone.ts", null]]), hunks: allLines(OWNER_FILE) };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", files: ["src/gone.ts"], rootPath }));
    const next = result.next.join(" ");
    expect(next).toContain("This run's files of the range since main were all deleted");
    expect(next).not.toContain("only deleted files");
  });

  it("verify mode: a run with nothing to stage or decide says so and gives the verify that still works", async () => {
    await indexed();
    const plan = ok(await changesetCreateHandler({ name: "owner-page", rootPath }));
    const h = harness();
    // The range changed a file with no symbols extraction can see.
    h.changes.value = { base: "abc1234def", changed: new Set(["src/empty.ts"]), deleted: new Map() };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(result.changeset).toBeNull();
    expect(result.message).toContain("no symbol was read from the range's 1 changed file(s), so nothing was compared with the model");
    expect(result.message).toContain("'owner-page' is still active");
    const next = result.next.join(" ");
    expect(next).toContain("no as-built changeset was created");
    // Nothing was read, so no verify is offered: there is nothing for one to compare (#2808).
    expect(next).toContain("Verify by reading");
    expect(next).toContain(`changeset_brief with changeset: "${plan.id}", sections: ["changes"]`);
    expect(next).not.toContain("changeset_verify");
    expect(result.message).toContain("(by kind: 1 ts), so \"0 cards\" does not cover them");
    clearModelCache();
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    expect(await manager.getActiveId()).toBe(plan.id);
    expect((await manager.list()).map((c) => c.name)).toEqual(["owner-page"]);
  });

  it("verify mode: a run that only leaves cards gives the verify wording, and leaves the plan active", async () => {
    await indexed();
    const plan = ok(await changesetCreateHandler({ name: "owner-page", rootPath }));
    const h = harness();
    h.changes.value = { base: HEAD, changed: new Set([SERVICE_FILE, HELPERS_FILE]), deleted: new Map(), hunks: allLines(SERVICE_FILE, HELPERS_FILE) };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "HEAD", rootPath }));
    const name = `extract-${HEAD.slice(0, 7)}+worktree`;
    expect(result.changeset).toBeNull();
    const next = result.next.join(" ");
    expect(next).toContain(`changeset_create and name: "${name}"`);
    expect(next).toContain("never copied from the plan");
    expect(next).toContain("Ask the user about cards you can't place, in one short list");
    expect(next).toContain(`Call codebase_extract again with changeset: "${name}", since: "HEAD" for their relationships`);
    expect(next).toContain(`changeset_verify with changeset: "${plan.id}" and against: {changeset: "${name}"}`);
    expect(next).toContain("'owner-page' is still active");
    expect(next).toContain(`changeset_verify with changeset: "${plan.id}" and against: {code: true}`);
    expect(next).not.toContain("extracted: true");
    expect(next).not.toContain("nothing to land and nothing to clean up");
  });

  it("track D: a verify run's next steps keep the as-built side apart from the plan", async () => {
    await indexed();
    const plan = ok(await changesetCreateHandler({ name: "owner-page", rootPath }));
    const h = harness();
    h.changes.value = { base: "abc1234def", changed: new Set([OWNER_FILE, SERVICE_FILE, HELPERS_FILE]), deleted: new Map(), hunks: allLines(OWNER_FILE, SERVICE_FILE, HELPERS_FILE) };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    const next = result.next.join(" ");
    expect(next).toContain("never copied from the plan");
    expect(next).toContain("Ask the user about cards you can't place, in one short list");
    expect(next).toContain(`changeset_verify with changeset: "${plan.id}" and against: {changeset: "${result.changeset.id}"}`);
    expect(next).toContain("the plan 'owner-page' lands (changeset_commit when the user asks), not this changeset");
    expect(next).toContain("the plan's adds of the same elements would be skipped, so its descriptions would not apply to them");
    expect(next).not.toContain("force");
    expect(next).not.toContain("changeset_brief");
    // Verify mode declares a verification record of the plan, with its scope (#1171).
    expect(result.changeset.purpose).toBe("verification");
    const record = await changesetOf(result.changeset.id);
    expect(record).toMatchObject({ purpose: "verification", verifies: plan.id, scope: { since: "main", codeCommit: HEAD } });
    expect((await changesetOf(plan.id)).purpose).toBe("plan");
  });

  it("never changes a plan's purpose: changeset naming a plan is refused, with what to pass instead (#2050)", async () => {
    await indexed();
    const mine = ok(await changesetCreateHandler({ name: "my-plan", rootPath }));
    expect(mine.purpose).toBe("plan");
    ok(await modelAddHandler({ layer: "application", type: "applicationcomponent", name: "Owner Service", attributes: { type: "internal" }, sourceFile: SERVICE_FILE, sourceSymbol: "OwnerService", sourceProvenance: "extracted", rootPath }));
    clearModelCache();
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set([OWNER_FILE]), deleted: new Map() };
    const handler = createCodebaseExtractHandler(h.deps);
    // A run, a run with since, a preview, a page read: each refused, none converting the plan.
    for (const args of [{}, { since: "main" }, { since: "main", preview: true }, { since: "main", intent: "verify" }]) {
      const refused = fail(await handler({ changeset: "my-plan", ...args, rootPath }));
      expect(refused.error).toContain("'my-plan' is a plan with 1 staged change(s)");
      expect(refused.error).toContain("would change its purpose");
    }
    const withSince = fail(await handler({ changeset: "my-plan", since: "main", rootPath }));
    expect(withSince.suggestions.join(" ")).toContain('pass plan: "my-plan" with since, and changeset: <a new changeset name>');
    const bootstrap = fail(await handler({ changeset: "my-plan", rootPath }));
    expect(bootstrap.suggestions.join(" ")).toContain("pass changeset: <a changeset name that does not exist yet>");
    const after = await changesetOf(mine.id);
    expect(after).toMatchObject({ id: mine.id, purpose: "plan" });
    expect(after.verifies).toBeUndefined();
    expect(after.changes).toHaveLength(1);
    expect(existsSync(join(rootPath, ".dr", "analyzers", "extract", `${mine.id}.json`))).toBe(false);

    // What it says to pass works: the plan as plan, and a new name for the as-built record.
    const verified = ok(await handler({ plan: "my-plan", changeset: "my-plan-as-built", since: "main", intent: "verify my-plan", rootPath }));
    expect(verified.changeset).toMatchObject({ name: "my-plan-as-built", created: true, purpose: "verification" });
    // A verification record never lands: its base index stays out of git (the extraction summary travels) (#2298); a plan keeps them.
    const ignored = (id: string) => join(rootPath, "documentation-robotics", "changesets", id, ".gitignore");
    expect(await readFile(ignored(verified.changeset.id), "utf-8")).toBe("base-index.json\n");
    expect(existsSync(ignored(mine.id))).toBe(false);
    expect(await changesetOf(mine.id)).toMatchObject({ purpose: "plan", changes: expect.any(Array) });
    // An empty changeset that says as-built is still the as-built side.
    ok(await changesetDiscardHandler({ changeset: verified.changeset.id, confirm: true, rootPath }));
    ok(await changesetCreateHandler({ name: "as-built-owner", description: "as-built record", rootPath }));
    const asBuilt = ok(await handler({ changeset: "as-built-owner", rootPath }));
    expect(asBuilt.changeset).toMatchObject({ name: "as-built-owner", purpose: "bootstrap" });
  });

  it("plan: a landed plan is refused with the changeset_verify call that checks it, in the message itself (#2241)", async () => {
    await indexed();
    ok(await changesetCreateHandler({ name: "landed-plan", rootPath }));
    ok(await modelAddHandler({ layer: "application", type: "applicationcomponent", name: "Landed Service", attributes: { type: "internal" }, rootPath }));
    ok(await changesetCommitHandler({ changeset: "landed-plan", rootPath }));
    clearModelCache();
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set([OWNER_FILE]), deleted: new Map() };
    const refused = fail(await createCodebaseExtractHandler(h.deps)({ plan: "landed-plan", since: "main", rootPath }));
    expect(refused.error).toContain("plan 'landed-plan' is committed, not staged");
    expect(refused.error).toContain('changeset_verify with changeset: "landed-plan" and against: {code: true}');
    expect(refused.error).toContain("or leave plan out");
    expect(refused.suggestions.join(" ")).toContain("codebase_index, then changeset_verify");
  });

  it("a read that finds cards and no changeset says the next step: codebase_extract again with the name and intent, a plan goes in plan (#2050)", async () => {
    await indexed();
    const h = harness();
    const handler = createRealCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    expect(first.changeset).toBeNull();
    expect(first.message).toContain('call codebase_extract with changeset: "extract-1111111" and your decisions');
    expect(first.message).toContain("A plan you already have goes in plan, with since, never in changeset");
    const read = ok(await handler({ view: {}, rootPath }));
    expect(read.pending).toContain("No changeset yet");
    expect(read.pending).toContain('codebase_extract again with changeset: "extract-1111111" and your decisions');
    expect(read.pending).toContain("With intent:");
    // The advised path is not refused: changeset_create with the run's name makes the as-built changeset (the waiting cards give it the run's purpose),
    // and a call that names it stages into it.
    const made = ok(await changesetCreateHandler({ name: "extract-1111111", rootPath }));
    const staged = await handler({ changeset: "extract-1111111", intent: "extract the code", rootPath });
    expect(staged.isError, JSON.stringify(staged)).toBeFalsy();
    expect(ok(staged).changeset.id).toBe(made.id);
  });

  it("a paging read that names the changeset and gives an intent makes it, with the run's purpose and the cards kept (#2493)", async () => {
    await indexed();
    const h = harness();
    const handler = createRealCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    expect(first.changeset).toBeNull();
    // No intent: a read, and it says no changeset was made and what makes one.
    const plain = ok(await handler({ changeset: "extract-1111111", view: {}, rootPath }));
    expect(plain.changeset).toBeNull();
    expect(plain.pending).toContain("No changeset yet");
    // With the name and the intent the same read makes it.
    const read = ok(await handler({ changeset: "extract-1111111", intent: "extract the code", view: {}, rootPath }));
    expect(read.changeset).toMatchObject({ name: "extract-1111111" });
    expect(read.created).toContain("Made the as-built changeset 'extract-1111111'");
    expect(read.pending).toBeUndefined();
    expect(read.undecided.total).toBe(first.undecided.total);
    const made = await changesetOf(read.changeset.id);
    expect(made).toMatchObject({ name: "extract-1111111", description: "extract the code", purpose: "bootstrap" });
    // The next call finds it: it is made once, and a repeat of the read says nothing more of it.
    const again = ok(await handler({ changeset: "extract-1111111", intent: "extract the code", view: {}, rootPath }));
    expect(again.changeset.id).toBe(read.changeset.id);
    expect(again.created).toBeUndefined();
  });

  for (const read of [{ view: {} }, { view: { limit: 2 }, detail: "compact" as const }, { list: "unmodelledCalls" as const }, { view: {}, page: 2 }]) {
    it(`a read (${JSON.stringify(read)}) that names the waiting run's changeset and gives an intent makes it (#2509)`, async () => {
      await indexed();
      const h = harness();
      const handler = createRealCodebaseExtractHandler(h.deps);
      h.changes.value = { base: HEAD, changed: new Set([SERVICE_FILE, HELPERS_FILE]), deleted: new Map() };
      const first = ok(await handler({ since: "HEAD", purpose: "reconcile", rootPath }));
      const name = first.message.match(/changeset: "([^"]+)", since: "HEAD"/)![1];
      const made = await handler({ since: "HEAD", changeset: name, intent: "record the work", ...read, rootPath } as any);
      expect(made.isError, JSON.stringify(made)).toBeFalsy();
      const answer = ok(made);
      expect(answer.changeset).toMatchObject({ name });
      expect(answer.pending).toBeUndefined();
      expect(answer.created).toContain(`Made the as-built changeset '${name}'`);
    });
  }

  it("a view that gives an intent under another name says the call that makes it: the waiting run's name with the intent, or a run under its own (#2509)", async () => {
    await indexed();
    const h = harness();
    const handler = createRealCodebaseExtractHandler(h.deps);
    h.changes.value = { base: HEAD, changed: new Set([SERVICE_FILE, HELPERS_FILE]), deleted: new Map() };
    ok(await handler({ since: "HEAD", purpose: "reconcile", rootPath }));
    const refused = await handler({ since: "HEAD", changeset: "work-as-built", intent: "record the work", view: {}, rootPath });
    expect(refused.isError).toBe(true);
    const body = JSON.parse(refused.content[0].text);
    const hints: string[] = body.suggestions;
    // It names the waiting run and asks for the intent again: the call it was told to make is not the call it just made.
    expect(hints.join("\n")).toMatch(/changeset: "extract-1111111[^"]*", the intent and the same view or list/);
    expect(hints.join("\n")).toContain('to make \'work-as-built\' with this intent, call codebase_extract with changeset: "work-as-built", the intent and the run\'s arguments (since, layers), without page, view or list');
    // Both advised calls work.
    const waiting = hints.join("\n").match(/with changeset: "([^"]+)", the intent and the same view/)![1];
    const viaWaiting = ok(await handler({ since: "HEAD", changeset: waiting, intent: "record the work", view: {}, rootPath }));
    expect(viaWaiting.changeset).toMatchObject({ name: waiting });
    expect(viaWaiting.created).toContain("Made the as-built changeset");
    const viaRun = ok(await handler({ since: "HEAD", changeset: "work-as-built", purpose: "reconcile", intent: "record the work", rootPath }));
    expect(viaRun.changeset).toMatchObject({ name: "work-as-built" });
  });

  it("track D: isExtractionChangeset tells an extraction changeset from a plan, waiting cards included", async () => {
    await indexed();
    const plan = ok(await changesetCreateHandler({ name: "owner-page", rootPath }));
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ rootPath }));
    expect(await isExtractionChangeset(rootPath, run.changeset.id)).toBe(true);
    expect(await isExtractionChangeset(rootPath, plan.id, "owner-page")).toBe(false);

    h.changes.value = { base: HEAD, changed: new Set([SERVICE_FILE, HELPERS_FILE]), deleted: new Map() };
    ok(await handler({ since: "HEAD", rootPath }));
    const waiting = ok(await changesetCreateHandler({ name: `extract-${HEAD.slice(0, 7)}+worktree`, rootPath }));
    expect(await isExtractionChangeset(rootPath, waiting.id, waiting.name)).toBe(true);
    expect(await isExtractionChangeset(rootPath, waiting.id)).toBe(false);
  });

  it("makes no card for a file's module node at a renamed path", async () => {
    await indexed();
    const h = harness();
    const moduleFile = "src/utils/graphDegree.ts";
    h.project.nodes.push({ label: "Module", name: "graphDegree", qualified_name: `${P}.src.utils.graphDegree`, file_path: moduleFile, start_line: 1, end_line: 40, source: "" });
    h.changes.value = {
      base: "abc123",
      changed: new Set([OWNER_FILE, moduleFile]),
      deleted: new Map([["src/utils/oldDegree.ts", moduleFile]]),
      hunks: new Map([[moduleFile, [[12, 13]]]]),
    };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(result.undecided.items.find((c: any) => c.label === "Module")).toBeUndefined();
  });

  it("keeps a class changedInRange when lines of its own changed, not only a changed member's", async () => {
    await indexed();
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set([OWNER_FILE, HELPERS_FILE]), deleted: new Map(), hunks: new Map([[HELPERS_FILE, [[2, 2], [5, 6]]]]) };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(result.undecided.items.map((c: any) => [c.symbol, c.changedInRange ?? false])).toEqual([
      ["Helpers", true],
      ["Helpers.format", true],
    ]);
  });
});

describe("codebase_extract: rejecting relationships and files (#1095, #1097)", () => {
  /** Each test runs extraction several times. */
  const SLOW = 120_000;
  const WRONG = { source: HANDLER, predicate: "accesses", target: SCHEMA };
  const WRONG_KEY = `${HANDLER}::accesses::${SCHEMA}`;
  const decisionsFile = () => join(rootPath, ".dr", "analyzers", "extract", "decisions.json");

  async function stagedChangesets() {
    clearModelCache();
    const model = await Model.load(rootPath);
    return (await new StagingAreaManager(rootPath, model).list()).filter((c) => c.status === "staged");
  }

  async function land(id: string): Promise<void> {
    clearModelCache();
    const model = await Model.load(rootPath);
    await new StagingAreaManager(rootPath, model).commit(model, id, { validate: false, force: true });
    clearModelCache();
  }

  /** A docs site of plain classes: cards no rule decides, in a folder no element names. */
  function withDocsSite(h: Harness, pages = 25): void {
    for (let i = 0; i < pages; i++) {
      const file = `docs/site/Page${i}.java`;
      h.project.nodes.push({ label: "Class", name: `Page${i}`, qualified_name: qnOf(file, `Page${i}`), file_path: file, start_line: 1, end_line: 9, source: `public class Page${i} {\n}` });
    }
  }

  it("records a rejected relationship, unstages it, and later runs don't stage it", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect(await relationshipIds(first.changeset.id)).toContain(WRONG_KEY);

    // A relationship nothing staged, between ends the model doesn't have, records nothing.
    const missingEnd = "application.applicationfunction.not-in-the-model";
    const bad = fail(await handler({ reject: [{ relationship: { ...WRONG, predicate: "serves", target: missingEnd }, reason: "x" }], rootPath }));
    expect(bad.error).toContain(`${HANDLER}::serves::${missingEnd}`);
    expect(existsSync(decisionsFile())).toBe(false);
    // Between two elements the model has, it can be recorded as wrong even though no run staged it (verify lists inferred tests links, #2178).
    const between = ok(await handler({ reject: [{ relationship: { ...WRONG, predicate: "serves" }, reason: "x" }], preview: true, rootPath }));
    expect(JSON.stringify(between)).toContain("would-record");
    expect(existsSync(decisionsFile())).toBe(false);
    // An item names exactly one of card, files and relationship.
    expect(fail(await handler({ reject: [{ card: "Helpers", relationship: WRONG, reason: "x" }], rootPath })).error).toContain("names card and relationship");
    expect(existsSync(decisionsFile())).toBe(false);

    // A decision the caller sent is counted, not echoed; verbose lists it.
    const rejected = ok(await handler({ reject: [{ relationship: WRONG, reason: "the code never calls it" }], verbose: true, rootPath }));
    expect(rejected.message).toContain("unstaged 1 relationship(s)");
    expect(rejected.unstagedRelationships.items).toEqual([WRONG_KEY]);
    expect(rejected.notRelationships).toMatchObject({ total: 1, recorded: { total: 1, rejected: 1, unstaged: 0, items: [{ ...WRONG, how: "rejected" }] } });
    expect(await relationshipIds(first.changeset.id)).not.toContain(WRONG_KEY);
    const stored = JSON.parse(await readFile(decisionsFile(), "utf-8"));
    expect(stored.notRelationships[WRONG_KEY]).toMatchObject({ ...WRONG, how: "rejected", reason: "the code never calls it" });
    // The recorded rejections are a list, with their reasons, run or no run (#2160), and the count names the call that lists them.
    expect(rejected.notRelationships.note).toContain('list: "notRelationships"');
    expect(ok(await handler({ list: "notRelationships", rootPath }))).toMatchObject({
      list: "notRelationships",
      total: 1,
      items: [{ key: WRONG_KEY, ...WRONG, how: "rejected", reason: "the code never calls it" }],
    });

    clearModelCache();
    const again = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect(again.staged.relationships).toBe(0);
    expect(again.notRelationships).toMatchObject({ total: 1, skipped: 1 });
    expect(await relationshipIds(first.changeset.id)).not.toContain(WRONG_KEY);
    // Kept for the project: a run into another changeset leaves it out too.
    const other = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], changeset: "as-built-2", rootPath }));
    expect((await relationshipIds(other.changeset.id)).sort()).toEqual([`${OPERATION}::realizes::${HANDLER}`, INFERRED_TEST].sort());

    // clearRejected forgets it by source::predicate::target.
    expect(ok(await handler({ changeset: "as-built-2", clearRejected: [WRONG_KEY], rootPath })).notRelationships).toMatchObject({ total: 0, cleared: 1 });
    clearModelCache();
    expect(ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], changeset: "as-built-2", rootPath })).staged.relationships).toBe(1);
  }, SLOW);

  it("takes a relationship as the source::predicate::target key the tool hands out, as it takes the object (#2596)", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect(await relationshipIds(first.changeset.id)).toContain(WRONG_KEY);

    // The key as a suggested link carries it is read as the object is: preview records nothing, the real call records, unstages and keys it alike.
    const preview = ok(await handler({ reject: [{ relationship: WRONG_KEY, reason: "the code never calls it" }], preview: true, rootPath }));
    expect(JSON.stringify(preview)).toContain("would-record");
    expect(existsSync(decisionsFile())).toBe(false);
    const rejected = ok(await handler({ reject: [{ relationship: WRONG_KEY, reason: "the code never calls it" }], verbose: true, rootPath }));
    expect(rejected.unstagedRelationships.items).toEqual([WRONG_KEY]);
    expect(rejected.notRelationships.recorded.items).toEqual([{ ...WRONG, how: "rejected" }]);
    expect(await relationshipIds(first.changeset.id)).not.toContain(WRONG_KEY);
    // The key the record lists is the key clearRejected takes back, and the one reject takes.
    const listed = ok(await handler({ list: "notRelationships", rootPath })).items.map((i: any) => i.key);
    expect(listed).toEqual([WRONG_KEY]);
    expect(ok(await handler({ clearRejected: listed, rootPath })).notRelationships).toMatchObject({ total: 0, cleared: 1 });

    // A string that is no key is a problem of its item that names both forms; the other items still apply.
    for (const bad of ["accesses", `${HANDLER}::accesses`, `${HANDLER}::accesses::${SCHEMA}::more`, `${HANDLER}::::${SCHEMA}`]) {
      const refused = fail(await handler({ reject: [{ relationship: bad, reason: "x" }], rootPath }));
      expect(refused.error, bad).toContain("source::predicate::target");
      expect(refused.error, bad).toContain("{source, predicate, target}");
    }
    const mixed = ok(await handler({ reject: [{ relationship: "not-a-key", reason: "x" }, { relationship: WRONG_KEY, reason: "the code never calls it" }], rootPath }));
    expect(mixed.notRelationships).toMatchObject({ total: 1 });
    expect(JSON.stringify(mixed)).toContain("source::predicate::target");
  }, SLOW);

  it("rejects a test file's links as a group: files plus predicate (#1412)", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect(await relationshipIds(first.changeset.id)).toContain(INFERRED_TEST);

    // Nothing in that folder tests anything with another predicate; a typo records nothing.
    expect(fail(await handler({ reject: [{ files: "src/nowhere/**", predicate: "tests", reason: "x" }], rootPath })).error).toContain("predicate: tests");
    expect(fail(await handler({ reject: [{ files: TEST_FILE, predicate: "tests", card: "x", reason: "x" }], rootPath })).error).toContain("predicate");
    expect(existsSync(decisionsFile())).toBe(false);

    const rejected = ok(await handler({ reject: [{ files: TEST_FILE, predicate: "tests", reason: "named the same, a different thing" }], verbose: true, rootPath }));
    expect(rejected.unstagedRelationships.items).toEqual([INFERRED_TEST]);
    expect(await relationshipIds(first.changeset.id)).not.toContain(INFERRED_TEST);
    const stored = JSON.parse(await readFile(decisionsFile(), "utf-8"));
    expect(Object.keys(stored.notRelationships)).toEqual([INFERRED_TEST]);
  }, SLOW);

  it("review: a reject that names an end by UUID is keyed by the dotted id, unstaged, and skipped later", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    const handlerAdd = (await changesetOf(first.changeset.id)).changes.find((c) => c.type === "add" && c.elementId === HANDLER)!;
    const handlerUuid = (handlerAdd.after as { id?: string }).id!;
    expect(handlerUuid).toBeTruthy();
    expect(handlerUuid).not.toBe(HANDLER);

    const rejected = ok(await handler({ reject: [{ relationship: { ...WRONG, source: handlerUuid }, reason: "not in the code" }], verbose: true, rootPath }));
    expect(rejected.unstagedRelationships.items).toEqual([WRONG_KEY]);
    expect(rejected.notRelationships.recorded.items).toEqual([{ ...WRONG, how: "rejected" }]);
    expect(await relationshipIds(first.changeset.id)).not.toContain(WRONG_KEY);
    const stored = JSON.parse(await readFile(decisionsFile(), "utf-8"));
    expect(Object.keys(stored.notRelationships)).toEqual([WRONG_KEY]);

    clearModelCache();
    const again = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect(again.staged.relationships).toBe(0);
    expect(again.notRelationships).toMatchObject({ total: 1, skipped: 1 });
  }, SLOW);

  it("records a relationship it staged that the agent unstaged, and later runs leave it out", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect((await storedRecord(first.changeset.id)).stagedRelationships.sort()).toEqual([`${OPERATION}::realizes::${HANDLER}`, WRONG_KEY, INFERRED_TEST].sort());
    ok(await changesetUnstageHandler({ ...WRONG, rootPath }));
    clearModelCache();

    const again = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect(again.staged.relationships).toBe(0);
    expect(again.notRelationships).toMatchObject({ total: 1, skipped: 1, recorded: { items: [{ ...WRONG, how: "unstaged" }] } });
    expect((await relationshipIds(first.changeset.id)).sort()).toEqual([`${OPERATION}::realizes::${HANDLER}`, INFERRED_TEST].sort());
    expect((await storedRecord(first.changeset.id)).stagedRelationships.sort()).toEqual([`${OPERATION}::realizes::${HANDLER}`, INFERRED_TEST].sort());

    const third = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect(third.staged.relationships).toBe(0);
    expect(third.notRelationships).toMatchObject({ total: 1, skipped: 1 });
    expect(third.notRelationships.recorded).toBeUndefined();

    // Unstaging an element drops its relationships with it: that says nothing about them.
    ok(await changesetUnstageHandler({ elementId: OPERATION, rootPath }));
    clearModelCache();
    const fourth = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect(fourth.notRelationships.total).toBe(1);
  }, SLOW);

  it("drops an unstaged relationship's decision when its changeset is discarded", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    ok(await changesetUnstageHandler({ ...WRONG, rootPath }));
    clearModelCache();
    expect(ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath })).notRelationships.total).toBe(1);
    ok(await changesetDiscardHandler({ changesetId: first.changeset.id, confirm: true, rootPath }));
    clearModelCache();
    const fresh = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], changeset: "as-built-2", rootPath }));
    expect(fresh.staged.relationships).toBe(3);
    expect(fresh.notRelationships).toBeUndefined();
  }, SLOW);

  it("makes no changeset on unchanged code after landing without a relationship it had staged", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    // Unstaged and landed with no run in between: the next run still records it.
    ok(await changesetUnstageHandler({ ...WRONG, rootPath }));
    await land(first.changeset.id);
    expect(await stagedChangesets()).toEqual([]);

    const rerun = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect(rerun.changeset).toBeNull();
    expect(rerun.staged).toMatchObject({ adds: 0, updates: 0, relationships: 0 });
    expect(rerun.notRelationships).toMatchObject({ total: 1, skipped: 1, recorded: { items: [{ ...WRONG, how: "unstaged" }] } });
    expect(await stagedChangesets()).toEqual([]);
    // It stays decided once its changeset has landed, and the landed record doesn't record it again.
    const again = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect(again.changeset).toBeNull();
    expect(again.notRelationships).toMatchObject({ total: 1, skipped: 1 });
    expect(again.notRelationships.recorded).toBeUndefined();
  }, SLOW);

  it("makes no changeset on unchanged code after a rejected relationship's changeset lands", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    ok(await handler({ reject: [{ relationship: WRONG, reason: "not in the code" }], rootPath }));
    await land(first.changeset.id);

    const rerun = ok(await handler({ rootPath }));
    expect(rerun.changeset).toBeNull();
    expect(rerun.staged.relationships).toBe(0);
    expect(rerun.notRelationships).toMatchObject({ total: 1, skipped: 1 });
    expect(await stagedChangesets()).toEqual([]);
  }, SLOW);

  it("rejects every undecided card in the files a path or glob names", async () => {
    await indexed();
    const h = harness();
    withDocsSite(h);
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    expect(first.undecided.total).toBe(28);

    // A call in which no pattern matches a card is refused and records nothing.
    const bad = fail(await handler({ reject: [{ files: "nope/**", reason: "x" }, { files: "barcut.html", reason: "y" }], rootPath }));
    expect(bad.error).toContain("'nope/**'");
    expect(bad.error).toContain("'barcut.html'");
    expect(bad.error).toContain("Nothing was recorded");
    expect(existsSync(decisionsFile())).toBe(false);

    const rejected = ok(await handler({ reject: [{ files: "docs/**", reason: "the docs site" }, { files: "src/util/Helpers.java", reason: "a helper" }], rootPath }));
    expect(rejected.notElements).toMatchObject({ total: 27, recorded: { total: 27 } });
    const rerun = ok(await handler({ rootPath }));
    expect(rerun.undecided.items.map((c: any) => c.symbol)).toEqual(["OwnerService"]);
    expect(rerun.notElements).toMatchObject({ total: 27, skipped: 27 });

    // A bare folder works as well as a glob.
    ok(await handler({ clearRejected: true, rootPath }));
    expect(ok(await handler({ rootPath })).undecided.total).toBe(28);
    expect(ok(await handler({ reject: [{ files: "docs/site/", reason: "the docs site" }], rootPath })).notElements.total).toBe(25);
  }, SLOW);

  it("#1213: a reject item that names nothing is reported and the other items are recorded", async () => {
    await indexed();
    const h = harness();
    withDocsSite(h);
    const handler = createCodebaseExtractHandler(h.deps);
    expect(ok(await handler({ rootPath })).undecided.total).toBe(28);

    const mixed = ok(
      await handler({
        reject: [
          { files: "docs/**", reason: "the docs site" },
          { files: "barcut.html", reason: "a page" },
          { card: "Helpers", reason: "a static utility" },
          { files: "*.js", reason: "scripts" },
          { card: "NoSuchThing", reason: "x" },
          { relationship: { source: "a.b.c", predicate: "uses", target: "d.e.f" }, reason: "not there" },
        ],
        rootPath,
      })
    );
    // The two that apply are recorded: 25 docs cards and the Helpers card.
    expect(mixed.notElements).toMatchObject({ total: 26, recorded: { total: 26 } });
    expect(mixed.notRelationships).toBeUndefined();
    // The four that name nothing are listed by their place in the call, with why.
    expect(mixed.notApplied).toBeUndefined();
    expect(mixed.reject).toMatchObject({ total: 6, counts: { recorded: 2, "no-match": 2, unknown: 2 }, attentionTotal: 4 });
    expect(mixed.reject.attention.map((p: any) => [p.index, p.status, p.item])).toEqual([
      [1, "no-match", "files: barcut.html"],
      [3, "no-match", "files: *.js"],
      [4, "unknown", "card: NoSuchThing"],
      [5, "unknown", "relationship: a.b.c::uses::d.e.f"],
    ]);
    for (const p of mixed.reject.attention) expect(p.reason).toBeTruthy();
    expect(mixed.message).toContain("Recorded 2 of 6 reject item(s); 4 named nothing");
    const recorded = JSON.parse(await readFile(decisionsFile(), "utf-8"));
    expect(Object.keys(recorded.notElements)).toHaveLength(26);

    // The rerun leaves out what was recorded.
    const rerun = ok(await handler({ rootPath }));
    expect(rerun.notElements).toMatchObject({ total: 26, skipped: 26 });
    expect(rerun.notApplied).toBeUndefined();
    expect(rerun.reject).toBeUndefined();

    // Items that did nothing are never dropped: each of 150 is accounted for by its index, the
    // first 50 in full (limit) and the rest by position under their reason.
    const many = ok(
      await handler({
        reject: [{ card: "OwnerService", reason: "wiring" }, ...Array.from({ length: 150 }, (_, i) => ({ files: `missing-${i}/**`, reason: "x" }))],
        rootPath,
      })
    );
    const everyIndex = Array.from({ length: 150 }, (_, i) => i + 1);
    expect(many.reject).toMatchObject({ total: 151, counts: { recorded: 1, "no-match": 150 }, attentionTotal: 150 });
    expect(many.reject.attention).toHaveLength(50);
    expect(many.reject.attentionNotListed.count).toBe(100);
    expect(
      [...many.reject.attention.map((p: any) => p.index), ...many.reject.attentionNotListed.groups.flatMap((g: any) => g.items.map((i: any) => i.index))].sort((a: number, b: number) => a - b)
    ).toEqual(everyIndex);
    expect(many.reject.attentionNotListed.groups.every((g: any) => g.status === "no-match")).toBe(true);
    expect(many.notElements.recorded.total).toBe(1);

    // limit gives every one in full.
    const full = ok(await handler({ reject: [{ card: "Helpers.format", reason: "a helper" }, ...Array.from({ length: 150 }, (_, i) => ({ files: `missing-${i}/**`, reason: "x" }))], limit: 150, rootPath }));
    expect(full.reject.attention.map((p: any) => p.index)).toEqual(everyIndex);
    expect(full.reject.attentionNotListed).toBeUndefined();
  }, SLOW);

  it("suggests .cbmignore for the few folders most undecided cards come from", async () => {
    await indexed();
    const h = harness();
    withDocsSite(h);
    // A page that holds the 28 cards: grouped cards (more than a page) get the group step in its place.
    const result = ok(await createCodebaseExtractHandler(h.deps)({ pageSize: 50, rootPath }));
    expect(result.ignoreCandidates).toEqual({ folders: [{ folder: "docs/", cards: 25 }], cards: 25, of: 28 });
    const hint = result.next.find((s: string) => s.includes(".cbmignore"));
    expect(hint).toContain("docs/ (25)");
    expect(hint).toContain('reject: [{files: "docs/**", reason}]');
    // The developer's lines are committed, so every checkout indexes the same files (#1300 review).
    expect(hint).toContain("git add -f .cbmignore");
    // Right after the step that says which changeset is active, before the cards are decided.
    expect(result.next.indexOf(hint)).toBe(1);

    // A handful of cards gets no suggestion.
    const few = harness();
    withDocsSite(few, 3);
    const small = ok(await createCodebaseExtractHandler(few.deps)({ changeset: "as-built-2", rootPath }));
    expect(small.ignoreCandidates).toBeUndefined();
    expect(small.next.some((s: string) => s.includes(".cbmignore"))).toBe(false);
  }, SLOW);

  it("previews a long range without staging or recording, and says how far a run reaches with narrower options", async () => {
    await indexed();
    const h = harness();
    const changedFiles = [CONTROLLER_FILE, OWNER_FILE, SERVICE_FILE, HELPERS_FILE, TEST_FILE];
    h.changes.value = { base: "abc123", changed: new Set(changedFiles), deleted: new Map(), hunks: allLines(...changedFiles) };
    h.deps.rangeSize = (_root, base) => {
      expect(base).toBe("abc123");
      return {
        commits: 127,
        steps: [
          { ref: "a".repeat(40), commitsBack: 10, files: new Set([OWNER_FILE]) },
          { ref: "b".repeat(40), commitsBack: 25, files: new Set([OWNER_FILE, SERVICE_FILE]) },
        ],
      };
    };
    const handler = createCodebaseExtractHandler(h.deps);

    // A preview may carry reject (#1322): checked like any reject, and nothing is recorded.
    expect(fail(await handler({ since: "main", preview: true, reject: [{ card: "x", reason: "y" }], rootPath })).error).toContain("Nothing was recorded");

    // A preview counts what the agent's decisions would stage: with none, nothing (Tier 0 only suggests, #1492).
    const bare = ok(await createRealCodebaseExtractHandler(h.deps)({ since: "main", preview: true, rootPath }));
    expect(bare.wouldStage).toMatchObject({ adds: 0, relationships: 0 });
    const preview = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], since: "main", preview: true, confirm: true, decide: [{ where: { suggestedBy: "." }, as: "suggestion", reason: "accept" }], rootPath }));
    expect(preview.preview).toBe(true);
    expect(preview.message).toContain("nothing was staged or recorded");
    expect(preview.wouldStage).toMatchObject({ adds: 5, relationships: 3 });
    expect(preview.undecided.total).toBe(3);
    expect(preview.range).toEqual({
      commits: 127,
      changedFiles: 5,
      cards: 3,
      long: true,
      narrower: [
        { since: "a".repeat(12), commitsBack: 10, estimatedCards: 0 },
        { since: "b".repeat(12), commitsBack: 25, estimatedCards: 1 },
      ],
    });
    expect(preview.next.join(" ")).toContain(`"${"b".repeat(12)}" (the last 25 commits, about 1 cards)`);
    expect(await stagedChangesets()).toEqual([]);
    expect(existsSync(PENDING())).toBe(false);
    expect(existsSync(decisionsFile())).toBe(false);

    // The run itself goes ahead, and says how far it reached.
    const run = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], since: "main", rootPath }));
    expect(run.staged.adds).toBe(5);
    expect(run.range).toMatchObject({ commits: 127, long: true });
    expect(run.next[1]).toContain("reaches back 127 commit(s)");
    expect(run.next[1]).toContain("preview: true");

    // A short range says nothing about its length, and its narrower ranges aren't worked out.
    let wanted: boolean | undefined;
    h.deps.rangeSize = (_root, _base, wantSteps) => {
      wanted = wantSteps?.(3);
      return { commits: 3, steps: [] };
    };
    const short = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], since: "main", changeset: "short", rootPath }));
    expect(short.range).toBeUndefined();
    expect(wanted).toBe(false);
    // A preview of the same range does want them.
    ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], since: "main", changeset: "short-2", preview: true, rootPath }));
    expect(wanted).toBe(true);
  }, SLOW);

  it("measures a range with git: its commits, and narrower ranges with the files they change", async () => {
    const repo = join(rootPath, "repo");
    await mkdir(join(repo, "src"), { recursive: true });
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };
    const git = (...args: string[]) => {
      const r = spawnSync("git", args, { cwd: repo, env, encoding: "utf-8" });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    git("init", "-q", "-b", "main");
    await writeFile(join(repo, "src", "base.ts"), "export const base = 0;\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    for (let i = 1; i <= 12; i++) {
      await writeFile(join(repo, "src", `f${i}.ts`), `export const f${i} = ${i};\n`);
      git("add", ".");
      git("commit", "-q", "-m", `c${i}`);
    }
    await writeFile(join(repo, "src", "wip.ts"), "export const wip = 1;\n");

    const size = rangeSize(await realpath(repo), base)!;
    expect(size.commits).toBe(12);
    expect(size.steps.map((s) => s.commitsBack)).toEqual([10]);
    // The last 10 commits added f3..f12; the uncommitted file is in every range.
    expect([...size.steps[0].files].sort()).toEqual([...Array.from({ length: 10 }, (_, i) => `src/f${i + 3}.ts`), "src/wip.ts"].sort());
    expect(rangeSize(await realpath(repo), "no-such-ref")).toBeNull();
    // The commits are counted first; the narrower ranges only when the caller wants them.
    const asked: number[] = [];
    expect(rangeSize(await realpath(repo), base, (commits) => (asked.push(commits), false))).toEqual({ commits: 12, steps: [] });
    expect(asked).toEqual([12]);
  }, SLOW);
});

/**
 * Infrastructure as CBM 0.12.1 indexes it (#1081): SQL tables, compose services and Kubernetes
 * objects (Resource, named `Kind/name`), images and launched programs (no file). search_graph gives
 * an infrastructure node's name as the end of its qualified name, so `name` here is that and
 * `cbm_name` the stored name.
 */
function infraProject(): FakeProject {
  const node = (label: string, qn: string, searchName: string, stored: string, file = "", lines?: [number, number]): FakeNode => ({
    label,
    name: searchName,
    cbm_name: stored,
    qualified_name: qn,
    file_path: file,
    ...(lines ? { start_line: lines[0], end_line: lines[1] } : {}),
  });
  return {
    nodes: [
      node("Table", `${P}.db.h2.schema.owners`, "owners", "owners", "db/h2/schema.sql", [1, 5]),
      node("Table", `${P}.db.mysql.schema.owners`, "owners", "owners", "db/mysql/schema.sql", [1, 5]),
      node("Resource", `${P}.compose::compose/Service/-/db`, "compose::compose/Service/-/db", "Service/db", "compose.yml", [3, 9]),
      node("Resource", `${P}.compose.override::compose/Service/-/db`, "override::compose/Service/-/db", "Service/db", "compose.override.yml", [3, 6]),
      node("Resource", `${P}.compose::compose/Service/-/backend`, "compose::compose/Service/-/backend", "Service/backend", "compose.yml", [10, 20]),
      node("Resource", `${P}.k8s.web.yml::apps/Deployment/-/web`, "yml::apps/Deployment/-/web", "Deployment/web", "k8s/web.yml", [12, 40]),
      node("Resource", `${P}.k8s.web.yml::core/Service/-/web`, "yml::core/Service/-/web", "Service/web", "k8s/web.yml", [1, 10]),
      node("Resource", `${P}.k8s.web.yml::core/Secret/-/creds`, "yml::core/Secret/-/creds", "Secret/creds", "k8s/web.yml", [42, 50]),
      node("Image", "__image__postgres", "__image__postgres", "postgres"),
      node("Image", "__image__mcr.microsoft.com/devcontainers/java", "com/devcontainers/java", "mcr.microsoft.com/devcontainers/java"),
      node("Process", "__process__git", "__process__git", "git"),
      node("Process", "__process__<dynamic>", "__process__<dynamic>", "<dynamic>"),
    ],
    edges: [
      { type: "DEPENDS_ON", from: `${P}.compose::compose/Service/-/backend`, to: `${P}.compose::compose/Service/-/db` },
      { type: "INFRA_MAPS", from: `${P}.k8s.web.yml::core/Service/-/web`, to: `${P}.k8s.web.yml::apps/Deployment/-/web` },
    ],
  };
}

describe("codebase_extract: decisions after landing, orphans, and waiting cards", () => {
  const SLOW = 120_000;
  const WRONG = { source: HANDLER, predicate: "accesses", target: SCHEMA };
  const WRONG_KEY = `${HANDLER}::accesses::${SCHEMA}`;
  const SKETCH_KEY = decisionKey(TEST_FILE, "OwnerTests.testShowOwner");
  const decisions = async () => JSON.parse(await readFile(join(rootPath, ".dr", "analyzers", "extract", "decisions.json"), "utf-8"));

  async function land(id: string) {
    clearModelCache();
    const model = await Model.load(rootPath);
    const result = await new StagingAreaManager(rootPath, model).commit(model, id, { validate: false, force: true });
    clearModelCache();
    return result;
  }

  it("an element it staged, unstaged and landed without, is recorded by the next run and stays decided", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    const first = ok(await handler({ rootPath }));
    // Unstaged and landed with no run in between.
    ok(await changesetUnstageHandler({ elementId: TEST_SKETCH, rootPath }));
    await land(first.changeset.id);

    const rerun = ok(await handler({ rootPath }));
    expect(rerun.staged.adds).toBe(0);
    expect(rerun.notElements).toMatchObject({ total: 1, skipped: 1 });
    expect(rerun.notElements.recorded.items).toEqual([{ symbol: "OwnerTests.testShowOwner", file: TEST_FILE, how: "unstaged" }]);
    expect((await decisions()).notElements[SKETCH_KEY]).toMatchObject({ how: "unstaged", changesetId: first.changeset.id });
    expect((await decisions()).notElements[SKETCH_KEY].reason).toContain("landed without it");

    // Still decided on the run after, and the landed record doesn't record it again.
    const again = ok(await handler({ rootPath }));
    expect(again.staged.adds).toBe(0);
    expect(again.notElements).toMatchObject({ total: 1, skipped: 1 });
    expect(again.notElements.recorded).toBeUndefined();
  }, SLOW);

  it("an element unstaged and recorded while staged stays decided once its changeset lands", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    const first = ok(await handler({ rootPath }));
    ok(await changesetUnstageHandler({ elementId: TEST_SKETCH, rootPath }));
    clearModelCache();
    expect(ok(await handler({ rootPath })).notElements.recorded.items).toHaveLength(1);
    await land(first.changeset.id);

    // Before landings kept it, this run dropped the decision and staged the element again.
    const rerun = ok(await handler({ rootPath }));
    expect(rerun.staged.adds).toBe(0);
    expect(rerun.notElements).toMatchObject({ total: 1, skipped: 1 });
    expect(rerun.notElements.recorded).toBeUndefined();
  }, SLOW);

  it("drops an unstaged element's decision when its changeset is discarded", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    const first = ok(await handler({ rootPath }));
    ok(await changesetUnstageHandler({ elementId: TEST_SKETCH, rootPath }));
    clearModelCache();
    expect(ok(await handler({ rootPath })).notElements.total).toBe(1);
    ok(await changesetDiscardHandler({ changesetId: first.changeset.id, confirm: true, rootPath }));
    clearModelCache();
    const fresh = ok(await handler({ changeset: "as-built-2", rootPath }));
    expect(fresh.notElements).toBeUndefined();
    expect((await changesetOf(fresh.changeset.id)).changes.some((c) => c.type === "add" && c.elementId === TEST_SKETCH)).toBe(true);
  }, SLOW);

  it("keeps a rejected relationship when its changeset is discarded, and the next run doesn't stage it again", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    const first = ok(await handler({ rootPath }));
    ok(await handler({ reject: [{ relationship: WRONG, reason: "not in the code" }], rootPath }));
    // Both ends now live nowhere: not in the base, and their changeset is gone.
    ok(await changesetDiscardHandler({ changesetId: first.changeset.id, confirm: true, rootPath }));
    clearModelCache();

    const fresh = ok(await handler({ changeset: "as-built-2", rootPath }));
    expect(fresh.notRelationships).toMatchObject({ total: 1, skipped: 1 });
    expect(await relationshipIds(fresh.changeset.id)).not.toContain(WRONG_KEY);
    expect((await decisions()).notRelationships[WRONG_KEY]).toMatchObject({ how: "rejected" });
  }, SLOW);

  it("keeps a rejected relationship when one of its ends is unstaged", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    ok(await handler({ reject: [{ relationship: WRONG, reason: "not in the code" }], rootPath }));
    ok(await changesetUnstageHandler({ elementId: SCHEMA, rootPath }));
    clearModelCache();

    const rerun = ok(await handler({ rootPath }));
    expect(rerun.notRelationships).toMatchObject({ total: 1 });
    expect((await decisions()).notRelationships[WRONG_KEY]).toMatchObject({ how: "rejected" });
  }, SLOW);

  it("keeps an unstaged relationship whose changeset landed outside this process (a stale cached model)", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    const first = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    ok(await changesetUnstageHandler({ ...WRONG, rootPath }));
    clearModelCache();
    expect(ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath })).notRelationships.recorded.items).toEqual([{ ...WRONG, how: "unstaged" }]);
    // The viewer or the CLI lands it: the MCP model cache still holds the model from before.
    const elsewhere = await Model.load(rootPath, { lazyLoad: false });
    await new StagingAreaManager(rootPath, elsewhere).commit(elsewhere, first.changeset.id, { validate: false, force: true });

    ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect((await decisions()).notRelationships[WRONG_KEY]).toMatchObject({ how: "unstaged", changesetId: first.changeset.id });
  }, SLOW);

  it("records an unstaged relationship whose changeset landed outside this process with no run between", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    const first = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    ok(await changesetUnstageHandler({ ...WRONG, rootPath }));
    // The viewer or the CLI lands it before any run records the unstage. The MCP server's cached
    // model is the one from before the landing: its ends live only in the landed changeset.
    const elsewhere = await Model.load(rootPath, { lazyLoad: false });
    await new StagingAreaManager(rootPath, elsewhere).commit(elsewhere, first.changeset.id, { validate: false, force: true });

    const rerun = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect((await decisions()).notRelationships?.[WRONG_KEY]).toMatchObject({ how: "unstaged", changesetId: first.changeset.id });
    if (rerun.changeset) expect(await relationshipIds(rerun.changeset.id)).not.toContain(WRONG_KEY);
  }, SLOW);

  it("drops an unstaged relationship once its changeset has landed and an end is deleted from the model", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    const first = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    ok(await changesetUnstageHandler({ ...WRONG, rootPath }));
    await land(first.changeset.id);
    expect(ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath })).notRelationships.total).toBe(1);

    // A later change deletes its target from the model.
    clearModelCache();
    const drop = ok(await changesetCreateHandler({ name: "drop-owner-schema", rootPath }));
    ok(await modelDeleteHandler({ id: SCHEMA, force: true, rootPath }));
    await land(drop.id);

    ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect((await decisions()).notRelationships?.[WRONG_KEY]).toBeUndefined();
  }, SLOW);

  it("keeps a relationship decision whose ends are in the base model", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    const first = ok(await handler({ rootPath }));
    ok(await handler({ reject: [{ relationship: WRONG, reason: "not in the code" }], rootPath }));
    await land(first.changeset.id);
    const rerun = ok(await handler({ rootPath }));
    expect(rerun.notRelationships).toMatchObject({ total: 1 });
    expect((await decisions()).notRelationships[WRONG_KEY]).toMatchObject({ how: "rejected" });
  }, SLOW);

  /** A run that stages nothing (a since run over the service file), and the changeset the agent makes for its cards. */
  async function waitingCardsInAChangeset(handler: ReturnType<typeof createCodebaseExtractHandler>, h: Harness) {
    h.changes.value = { base: HEAD, changed: new Set([SERVICE_FILE]), deleted: new Map(), hunks: allLines(SERVICE_FILE) };
    // purpose: reconcile says what a since run at an unstamped model is (by the rule it is a verification record, #1370).
    const run = ok(await handler({ since: "HEAD", purpose: "reconcile", rootPath }));
    expect(run.changeset).toBeNull();
    const name = `extract-${HEAD.slice(0, 7)}+worktree`;
    const created = ok(await changesetCreateHandler({ name, description: "The agent's own words", rootPath }));
    // A since run with no plan active: the changeset the agent makes for its cards is a reconcile (#1171).
    expect(created.purpose).toBe("reconcile");
    const card = run.undecided.items[0];
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationfunction",
        name: card.name ?? card.symbol,
        sourceFile: card.file,
        sourceSymbol: card.symbol,
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    clearModelCache();
    return { name, id: created.id as string };
  }

  it("keeps a created changeset extraction's when its waiting cards go stale, so landing it stamps the manifest", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const { name, id } = await waitingCardsInAChangeset(handler, h);
    expect(await isExtractionChangeset(rootPath, id, name)).toBe(true);

    // The waiting cards were read at another commit: the next run removes them.
    const waiting = JSON.parse(await readFile(PENDING(), "utf-8"));
    await writeFile(PENDING(), JSON.stringify({ ...waiting, gitHead: "2".repeat(40) }));
    h.changes.value = null;
    ok(await handler({ changeset: "elsewhere", rootPath }));
    expect(existsSync(PENDING())).toBe(false);

    expect(await storedRecord(id)).toMatchObject({ changesetId: id, changesetName: name, cards: [], staged: [] });
    expect(await isExtractionChangeset(rootPath, id, name)).toBe(true);
    expect(await extractionOrigin(rootPath, { id, name, description: "The agent's own words" })).toMatchObject({ asBuilt: true });
    const landed = await land(id);
    expect(landed.reconciled).toMatchObject({ changeset: name, changeset_id: id });
  }, SLOW);

  it("keeps a created changeset extraction's when another run's waiting cards replace its own", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const { name, id } = await waitingCardsInAChangeset(handler, h);

    // A run under another name that stages nothing writes its own waiting cards.
    h.changes.value = { base: HEAD, changed: new Set([HELPERS_FILE]), deleted: new Map() };
    const other = ok(await handler({ since: "HEAD", changeset: "another-run", rootPath }));
    expect(other.changeset).toBeNull();
    expect(JSON.parse(await readFile(PENDING(), "utf-8")).changesetName).toBe("another-run");

    expect(await isExtractionChangeset(rootPath, id, name)).toBe(true);
    expect((await land(id)).reconciled).toMatchObject({ changeset_id: id });
  }, SLOW);
});

describe("codebase_extract infrastructure (#1081)", () => {
  const TABLE = "data-store.collection.owners";
  const DB = "technology.node.service-db";
  const BACKEND = "technology.node.service-backend";
  const WORKLOAD = "technology.node.deployment-web";
  const K8S_SERVICE = "technology.technologyservice.service-web";

  it("maps tables, services, workloads and images by kind, one element per name", async () => {
    await indexed();
    const h = harness();
    h.project = infraProject();
    const result = ok(await createCodebaseExtractHandler(h.deps)({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));

    const changeset = await changesetOf(result.changeset.id);
    const adds = new Map(changeset.changes.filter((c) => c.type === "add").map((c) => [c.elementId, c.after as any]));
    expect([...adds.keys()].sort()).toEqual(
      [TABLE, DB, BACKEND, WORKLOAD, "technology.artifact.postgres", "technology.artifact.mcr-microsoft-com-devcontainers-java", "technology.artifact.secret-creds"].sort()
    );
    // Declared in two files, staged once with both locations.
    expect(adds.get(TABLE).attributes).toEqual({ collectionType: "TABLE" });
    expect(adds.get(TABLE).source_reference.locations).toEqual([
      { file: "db/h2/schema.sql", symbol: "owners" },
      { file: "db/mysql/schema.sql", symbol: "owners" },
    ]);
    expect(adds.get(DB).name).toBe("Service/db");
    expect(adds.get(DB).attributes).toEqual({ nodeType: "container" });
    expect(adds.get(DB).source_reference.locations.map((l: any) => l.file)).toEqual(["compose.override.yml", "compose.yml"]);
    expect(adds.get("technology.artifact.postgres").attributes).toEqual({ artifactType: "container-image" });
    expect(adds.get("technology.artifact.postgres").source_reference).toBeUndefined();
    // A Kubernetes Secret is configuration deployed with the workloads.
    expect(adds.get("technology.artifact.secret-creds").attributes).toEqual({ artifactType: "configuration" });
    expect(adds.get("technology.artifact.secret-creds").source_reference.locations).toEqual([{ file: "k8s/web.yml", symbol: "Secret/creds" }]);

    // A Kubernetes Service and a program need an attribute the graph doesn't give.
    const needs = result.undecided.items.filter((c: any) => c.kind === "needs-attributes");
    expect(needs.map((c: any) => c.proposed.id).sort()).toEqual([K8S_SERVICE, "technology.systemsoftware.git"].sort());
    // A program named at run time is not an element.
    expect(result.undecided.items.map((c: any) => c.symbol)).not.toContain("<dynamic>");

    // compose depends_on between two staged nodes; INFRA_MAPS waits for the technology service.
    const rels = changeset.changes.filter((c) => c.type === "relationship-add").map((c) => c.elementId);
    expect(rels).toEqual([`${BACKEND}::depends-on::${DB}`]);
  });

  it("matches merged elements on a re-run and links a workload to the service it realizes once that is staged", async () => {
    await indexed();
    const h = harness();
    h.project = infraProject();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));

    // The agent stages the Kubernetes Service card with its serviceType.
    ok(
      await modelAddHandler({
        rootPath,
        layer: "technology",
        type: "technologyservice",
        name: "Service web",
        attributes: { serviceType: "compute" },
        sourceFile: "k8s/web.yml",
        sourceSymbol: "Service/web",
        sourceProvenance: "extracted",
      } as any)
    );
    clearModelCache();

    const again = ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], rootPath }));
    expect(again.changeset.id).toBe(first.changeset.id);
    expect(again.staged).toMatchObject({ adds: 0, updates: 0, relationships: 1 });
    const rels = (await changesetOf(first.changeset.id)).changes.filter((c) => c.type === "relationship-add").map((c) => c.elementId);
    expect(rels).toContain(`${WORKLOAD}::realizes::${K8S_SERVICE}`);
  });

  it("adds a file that declares an existing infrastructure element as one more location", async () => {
    await indexed();
    await addToBase({
      layer: "data-store",
      type: "collection",
      name: "owners",
      attributes: { collectionType: "TABLE" },
      sourceFile: "db/h2/schema.sql",
      sourceSymbol: "owners",
      sourceProvenance: "extracted",
    });
    const h = harness();
    h.project = { nodes: infraProject().nodes.filter((n) => n.label === "Table"), edges: [] };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    expect(result.staged).toMatchObject({ adds: 0, updates: 1 });
    const update = (await changesetOf(result.changeset.id)).changes.find((c) => c.type === "update")!;
    expect(update.elementId).toBe(TABLE);
    expect((update.after as any).source_reference.locations).toEqual([
      { file: "db/h2/schema.sql", symbol: "owners" },
      { file: "db/mysql/schema.sql", symbol: "owners" },
    ]);
  });

  it("keeps a compose service and a Kubernetes Service of one name apart (the merge key includes the decided type)", async () => {
    await indexed();
    await addToBase({
      layer: "technology",
      type: "node",
      name: "Service db",
      attributes: { nodeType: "container" },
      sourceFile: "compose.yml",
      sourceSymbol: "Service/db",
      sourceProvenance: "extracted",
    });
    const h = harness();
    const compose = infraProject().nodes.find((n) => n.file_path === "compose.yml" && n.cbm_name === "Service/db")!;
    h.project = {
      nodes: [
        compose,
        { label: "Resource", name: "yml::core/Service/-/db", cbm_name: "Service/db", qualified_name: `${P}.k8s.db.yml::core/Service/-/db`, file_path: "k8s/db.yml", start_line: 1, end_line: 10 },
      ],
      edges: [],
    };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    // The compose service is the modelled node; the Kubernetes Service is not that node retyped.
    expect(result.retyped).toBeUndefined();
    const needs = result.undecided.items.filter((c: any) => c.kind === "needs-attributes");
    expect(needs.map((c: any) => c.proposed.id)).toEqual(["technology.technologyservice.service-db"]);
    expect(needs[0].file).toBe("k8s/db.yml");
  });

  it("review: an undecided kind declared in a kustomize base and overlay shares the element the agent staged", async () => {
    await indexed();
    await addToBase({
      layer: "technology",
      type: "artifact",
      name: "ConfigMap app-config",
      attributes: { artifactType: "configuration" },
      sourceFile: "k8s/base/config.yml",
      sourceSymbol: "ConfigMap/app-config",
      sourceProvenance: "extracted",
    });
    const h = harness();
    const configMap = (file: string, scope: string): FakeNode => ({
      label: "Resource",
      name: "yml::core/ConfigMap/-/app-config",
      cbm_name: "ConfigMap/app-config",
      qualified_name: `${P}.${scope}::core/ConfigMap/-/app-config`,
      file_path: file,
      start_line: 1,
      end_line: 8,
    });
    h.project = {
      nodes: [configMap("k8s/base/config.yml", "k8s.base.config.yml"), configMap("k8s/overlays/prod/config.yml", "k8s.overlays.prod.config.yml")],
      edges: [],
    };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    // No rule decides a ConfigMap, but the overlay's is the same element: one more location, no card.
    expect((result.undecided?.items ?? []).map((c: any) => c.file)).not.toContain("k8s/overlays/prod/config.yml");
    expect(result.staged).toMatchObject({ adds: 0, updates: 1 });
    const update = (await changesetOf(result.changeset.id)).changes.find((c) => c.type === "update")!;
    expect(update.elementId).toBe("technology.artifact.config-map-app-config");
    expect((update.after as any).source_reference.locations.map((l: any) => l.file)).toEqual([
      "k8s/base/config.yml",
      "k8s/overlays/prod/config.yml",
    ]);
  });

  it("an update to an element the model already has is a suggestion until the agent decides (#1492)", async () => {
    await indexed();
    await addToBase({
      layer: "technology",
      type: "artifact",
      name: "ConfigMap app-config",
      attributes: { artifactType: "configuration" },
      sourceFile: "k8s/base/config.yml",
      sourceSymbol: "ConfigMap/app-config",
      sourceProvenance: "extracted",
    });
    const h = harness();
    const configMap = (file: string, scope: string): FakeNode => ({
      label: "Resource",
      name: "yml::core/ConfigMap/-/app-config",
      cbm_name: "ConfigMap/app-config",
      qualified_name: `${P}.${scope}::core/ConfigMap/-/app-config`,
      file_path: file,
      start_line: 1,
      end_line: 8,
    });
    h.project = {
      nodes: [configMap("k8s/base/config.yml", "k8s.base.config.yml"), configMap("k8s/overlays/prod/config.yml", "k8s.overlays.prod.config.yml")],
      edges: [],
    };
    const handler = createRealCodebaseExtractHandler(h.deps);
    const bare = ok(await handler({ rootPath }));
    expect(bare.staged).toMatchObject({ adds: 0, updates: 0 });
    expect(bare.suggested.updates.items).toEqual([
      expect.objectContaining({ id: "technology.artifact.config-map-app-config", file: "k8s/overlays/prod/config.yml", fields: ["source_reference"] }),
    ]);
    expect(bare.suggested.updates.note).toContain("Not staged");
    expect(bare.interpret.suggestions.updates).toBe(1);
    expect(bare.changeset).toBeNull();
    // The agent accepts what the code says, as its decision, and it is staged.
    // The list stays readable with no changeset and no cards (true total, paged).
    expect(ok(await handler({ rootPath, list: "suggestedUpdates" }))).toMatchObject({ total: 1 });
    const previewed = ok(await handler({ rootPath, preview: true }));
    expect(previewed.suggested?.updates).toMatchObject({ total: 1 });
    const decide = [{ name: "overlay-config", where: { files: "k8s/overlays/" }, as: "suggestion", reason: "the overlay declares the same ConfigMap", keep: false }];
    const run = ok(await handler({ rootPath, decide, verbose: true, detail: "full" }));
    expect(run.staged).toMatchObject({ adds: 0, updates: 1 });
    // Taken: nothing is left to suggest, said as an empty list (#1992).
    expect(run.suggested?.updates).toMatchObject({ total: 0, items: [] });
    // The decide item says what it did: it updated an element, it did not match nothing.
    expect(run.decide.results[0]).toMatchObject({ status: "applied", updated: 1, matched: 1 });
    expect(run.rules.decided.items.find((r: any) => r.rule === "overlay-config")).toMatchObject({ updated: 1 });
  });
});

const SLOW_IMPACT = 120_000;
describe("codebase_extract since: detect_changes (#1084)", () => {
  const CONTROLLER_QN = `${P}.src.owner.OwnerController.OwnerController`;
  const FORMAT_QN = `${P}.src.util.Helpers.Helpers.format`;
  /** A range whose only changed line (2) is in the class Helpers, outside its method format (4-8). */
  const range = (): CodeChangesResult => ({ base: "abc123", changed: new Set([HELPERS_FILE]), deleted: new Map(), hunks: new Map([[HELPERS_FILE, [[2, 2]]]]) });
  const detected = (over: Partial<DetectedChanges> = {}): DetectedChanges => ({
    mergeBase: "abc123",
    changedFiles: [HELPERS_FILE, "README.md"],
    seeds: [{ qualifiedName: FORMAT_QN, label: "Method", file: HELPERS_FILE, startLine: 4, endLine: 8, reason: "hunk" }],
    impacted: [
      { qualifiedName: `${CONTROLLER_QN}.showOwner`, label: "Method", file: CONTROLLER_FILE, hop: 1, viaQualifiedName: FORMAT_QN, viaEdge: "CALLS" },
      // initBinder has no element of its own: the hint goes on its class's element.
      { qualifiedName: `${CONTROLLER_QN}.initBinder`, label: "Method", file: CONTROLLER_FILE, hop: 2, viaQualifiedName: `${CONTROLLER_QN}.showOwner`, viaEdge: "CALLS" },
      // A caller no element names: no hint.
      { qualifiedName: `${P}.scripts.tool.main`, label: "Function", file: "scripts/tool.ts", hop: 1, viaQualifiedName: FORMAT_QN, viaEdge: "CALLS" },
    ],
    ...over,
  });
  /**
   * Every card of the changed files as [symbol, changedInRange]: the run's own cards (what the
   * range changed), then the ones it counts as untouched, read with view: {changed: false}.
   */
  const changedCards = async (h: Harness, result: any): Promise<Array<[string, boolean]>> => {
    const flags = (r: any): Array<[string, boolean]> => r.undecided.items.map((c: any) => [c.symbol, c.changedInRange ?? false]);
    const listed = flags(result);
    if (!result.undecided.untouched) return listed;
    // Known changed lines: the pile holds only what the range changed, and counts the rest.
    expect(listed.every(([, changed]) => changed)).toBe(true);
    const untouched = flags(ok(await createCodebaseExtractHandler(h.deps)({ view: { changed: false }, rootPath })));
    expect(untouched).toHaveLength(result.undecided.untouched.total);
    expect(untouched.every(([, changed]) => !changed)).toBe(true);
    return [...listed, ...untouched];
  };

  async function withCallers(): Promise<void> {
    await addToBase({
      layer: "application",
      type: "applicationfunction",
      name: "OwnerController showOwner",
      sourceFile: CONTROLLER_FILE,
      sourceSymbol: "OwnerController.showOwner",
      sourceProvenance: "extracted",
    });
    await addToBase({
      layer: "application",
      type: "applicationinterface",
      name: "Owner Controller",
      attributes: { protocol: "HTTP" },
      sourceFile: CONTROLLER_FILE,
      sourceSymbol: "OwnerController",
      sourceProvenance: "extracted",
    });
  }

  async function setup(detect?: AnalyzerBackend["detectChanges"]): Promise<Harness & { detectCalls: Array<{ since: string; codebaseRoot?: string }> }> {
    await indexed();
    await withCallers();
    const h = harness();
    h.changes.value = range();
    const detectCalls: Array<{ since: string; codebaseRoot?: string }> = [];
    if (detect) {
      const backend = (await h.deps.getAnalyzer("cbm"))!;
      backend.detectChanges = async (projectRoot, options) => {
        detectCalls.push({ since: options.since, codebaseRoot: options.codebaseRoot });
        return detect(projectRoot, options);
      };
    }
    return Object.assign(h, { detectCalls });
  }

  it("marks the cards detect_changes seeds, and flags the existing elements that call the changed code without staging them", async () => {
    const h = await setup(async () => detected());
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    // The commit git resolved in the checkout the call names (#1890), not the ref: the analyzer's own git may not see it.
    expect(h.detectCalls).toEqual([{ since: "abc123", codebaseRoot: rootPath }]);
    expect(result.scope.changedSymbols).toEqual({ method: "detect_changes", seeds: 1, impactedCallers: 3 });
    // The seed is the method; the hunk alone would have marked the class.
    expect(await changedCards(h, result)).toEqual([
      ["Helpers.format", true],
      ["Helpers", false],
    ]);
    expect(result.impacted.items).toEqual([
      { id: HANDLER, symbol: "src.owner.OwnerController.OwnerController.showOwner", hop: 1, via: "src.util.Helpers.Helpers.format", viaEdge: "CALLS" },
      {
        id: INTERFACE,
        symbol: "src.owner.OwnerController.OwnerController.initBinder",
        hop: 2,
        via: "src.owner.OwnerController.OwnerController.showOwner",
        viaEdge: "CALLS",
        rolledUp: true,
      },
    ]);
    expect(result.impacted.note).toContain("Not staged");
    expect(result.next.join(" ")).toContain(`2 existing element(s) call code this range changed (impacted: ${HANDLER}, ${INTERFACE})`);
    // Review hints only: nothing is staged for the callers.
    expect(result.changeset).toBeNull();
    expect(result.staged).toMatchObject({ adds: 0, updates: 0, relationships: 0 });
    // The same list on the next run comes as its count, and list: "impacted" reads it (#1350).
    const again = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(again.impacted.items).toBeUndefined();
    expect(again.impacted).toMatchObject({ total: 2 });
    expect(again.impacted.unchanged).toContain('list: "impacted"');
    expect(again.next.join(" ")).not.toContain("call code this range changed");
    expect(ok(await createCodebaseExtractHandler(h.deps)({ list: "impacted", rootPath })).total).toBe(2);
  });

  it("a run that staged nothing keeps the lists it held, so list answers them rather than an empty total (#2054)", async () => {
    const h = await setup(async () => detected());
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ since: "main", rootPath }));
    const cards = (await changedCards(h, first)).map(([symbol]) => symbol);
    expect(cards.length).toBeGreaterThan(0);
    const pending = JSON.parse(await readFile(join(rootPath, ".dr", "analyzers", "extract", "pending.json"), "utf-8"));
    ok(await handler({ reject: pending.cards.map((c: any) => ({ card: c.cardId, reason: "not an element" })), rootPath }));
    const again = ok(await handler({ since: "main", rootPath }));
    expect(again.undecided.total).toBe(0);
    expect(existsSync(join(rootPath, ".dr", "analyzers", "extract", "last-run.json"))).toBe(true);
    const impacted = ok(await handler({ list: "impacted", rootPath }));
    expect(impacted.total).toBeGreaterThan(0);
    expect(impacted.items.length).toBeGreaterThan(0);
  });

  it("keeps the line rule for a file detect_changes seeded whole though git places its lines", async () => {
    const whole = (name: string, startLine: number, endLine: number) => ({ qualifiedName: `${P}.src.util.Helpers.${name}`, label: "Method", file: HELPERS_FILE, startLine, endLine, reason: "whole_file" });
    const h = await setup(async () => detected({ seeds: [whole("Helpers", 1, 20), whole("Helpers.format", 4, 8)], impacted: [] }));
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(result.scope.changedSymbols).toEqual({ method: "detect_changes", seeds: 2, impactedCallers: 0, lineRuleFiles: 1 });
    expect(await changedCards(h, result)).toEqual([
      ["Helpers", true],
      ["Helpers.format", false],
    ]);
  });

  it("trusts whole-file seeds only for a file git says changed whole, not one whose lines it couldn't place", async () => {
    const whole = (name: string, startLine: number, endLine: number) => ({ qualifiedName: `${P}.src.util.Helpers.${name}`, label: "Method", file: HELPERS_FILE, startLine, endLine, reason: "whole_file" });
    const seeded = () => detected({ seeds: [whole("Helpers", 1, 20), whole("Helpers.format", 4, 8)], impacted: [] });

    // No hunks for the file: the line rule, which marks nothing.
    const h = await setup(async () => seeded());
    h.changes.value = { ...range(), hunks: new Map() };
    const unplaced = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(unplaced.scope.changedSymbols).toMatchObject({ lineRuleFiles: 1 });
    expect(await changedCards(h, unplaced)).toEqual([
      ["Helpers", false],
      ["Helpers.format", false],
    ]);

    // A file new in the range: every seed stands.
    h.changes.value = { ...range(), hunks: new Map([[HELPERS_FILE, "all"]]) };
    const added = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath, changeset: "extract-new-file" }));
    expect(added.scope.changedSymbols).toEqual({ method: "detect_changes", seeds: 2, impactedCallers: 0, cached: true });
    expect((await changedCards(h, added)).every(([, changed]: [string, boolean]) => changed)).toBe(true);
  });

  it("review: trusts whole-file seeds when git's diff failed, since no lines are left to check them by", async () => {
    const whole = (name: string, startLine: number, endLine: number) => ({ qualifiedName: `${P}.src.util.Helpers.${name}`, label: "Method", file: HELPERS_FILE, startLine, endLine, reason: "whole_file" });
    const h = await setup(async () => detected({ seeds: [whole("Helpers", 1, 20), whole("Helpers.format", 4, 8)], impacted: [] }));
    h.changes.value = { ...range(), hunks: new Map(), hunksError: "stdout maxBuffer length exceeded" };
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(result.scope.changedSymbols).toEqual({ method: "detect_changes", seeds: 2, impactedCallers: 0 });
    expect((await changedCards(h, result)).every(([, changed]: [string, boolean]) => changed)).toBe(true);
    expect(result.hunksWarning).toContain("maxBuffer");
    expect(result.hunksWarning).toContain("whole_file");
  });

  it("reports how changed symbols were found, and the impacted count, in a preview", async () => {
    const h = await setup(async () => detected());
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath, preview: true }));
    expect(result.preview).toBe(true);
    expect(result.scope.changedSymbols).toEqual({ method: "detect_changes", seeds: 1, impactedCallers: 3 });
    // The count comes with the call that lists what it counts (#2073): a preview's list is read with preview: true.
    expect(result.impacted).toMatchObject({
      total: 2,
      more: expect.stringContaining('preview: true, list: "impacted"'),
    });
  });

  it("leaves out an impacted element whose own code the range changed", async () => {
    const h = await setup(async () =>
      detected({ impacted: [{ qualifiedName: FORMAT_QN, label: "Method", file: HELPERS_FILE, hop: 1, viaQualifiedName: FORMAT_QN, viaEdge: "CALLS" }] })
    );
    await addToBase({ layer: "application", type: "applicationfunction", name: "Helpers format", sourceFile: HELPERS_FILE, sourceSymbol: "Helpers.format", sourceProvenance: "extracted" });
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(result.scope.changedSymbols.method).toBe("detect_changes");
    expect(result.impacted.total).toBe(0);
    expect(result.next.join(" ")).not.toContain("call code this range changed");
  });

  it("leaves out a caller the index reached across languages, and one reached by a name alone (#1642)", async () => {
    // The changed symbol is in a Python file; its "caller" is Java code that only shares the name.
    const cross = await setup(async () => detected({ seeds: [{ qualifiedName: FORMAT_QN, label: "Method", file: "src/util/helpers.py", startLine: 4, endLine: 8, reason: "hunk" }] }));
    const crossRun = ok(await createCodebaseExtractHandler(cross.deps)({ since: "main", rootPath }));
    expect(crossRun.impacted.total).toBe(0);
  }, SLOW_IMPACT);

  it("leaves out a caller whose call to the changed code the index resolved by name alone, and what is reached through it (#1642)", async () => {
    const h = await setup(async () => detected());
    // showOwner -> format was matched by the callee's name (a different `format`): low confidence, nothing corroborating.
    h.project.edges.push({
      type: "CALLS",
      from: `${CONTROLLER_QN}.showOwner`,
      to: FORMAT_QN,
      evidence: { strategy: "unique_name", confidence: 0.38, candidates: 1, callee: "format", importance: 4 },
    });
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    // initBinder reaches the change only through showOwner, so it goes too.
    expect(result.impacted.total).toBe(0);
  }, SLOW_IMPACT);

  it("falls back to the hunk mapping when the analyzer has no detect_changes", async () => {
    const h = await setup();
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(result.scope.changedSymbols).toEqual({ method: "git-hunks", fallback: "the analyzer has no detect_changes" });
    expect(await changedCards(h, result)).toEqual([
      ["Helpers", true],
      ["Helpers.format", false],
    ]);
    expect(result.impacted).toBeUndefined();
  });

  const fallbacks: Array<[string, NonNullable<AnalyzerBackend["detectChanges"]>, string]> = [
    [
      "detect_changes fails",
      async () => {
        throw new Error("codebase-memory-mcp detect_changes failed: project not found or not indexed");
      },
      "detect_changes failed: codebase-memory-mcp detect_changes failed: project not found or not indexed",
    ],
    ["it diffs from another base", async () => detected({ mergeBase: "def4567890" }), "detect_changes diffed from def4567, not the range's merge base abc123"],
    [
      "it misses a changed file (the index predates it)",
      async () => detected({ changedFiles: ["README.md"] }),
      `detect_changes didn't see 1 changed file(s) (${HELPERS_FILE}), so the index may predate them`,
    ],
  ];
  it("refuses a decide that names no since and no changeset while a since run's extraction is active, naming what to pass (#2067)", async () => {
    const h = await setup();
    const handler = createCodebaseExtractHandler(h.deps);
    ok(await handler({ since: "main", intent: "verify the build", rootPath }));
    const run = `extract-abc123..${HEAD.slice(0, 7)}`;
    const refused = await handler({ decide: [{ where: { files: HELPERS_FILE }, as: "none", reason: "helpers" }], view: {}, rootPath });
    expect(refused.isError).toBe(true);
    const text = JSON.parse(refused.content[0].text);
    expect(text.error).toContain("read a range (since: main");
    expect(text.suggestions[0]).toContain(`changeset: "${run}"`);
    // Naming the changeset (or the same since) is the call it asks for.
    const again = await handler({ decide: [{ where: { files: HELPERS_FILE }, as: "none", reason: "helpers" }], view: {}, changeset: run, rootPath });
    expect(again.isError).toBeFalsy();
  });

  for (const [when, detect, fallback] of fallbacks) {
    it(`falls back to the hunk mapping, and says why, when ${when}`, async () => {
      const h = await setup(detect);
      const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
      expect(result.scope.changedSymbols).toEqual({ method: "git-hunks", fallback });
      // Said first too, with what it costs and what to do (#1991).
      expect(result.detectChangesFallback).toMatchObject({ method: "git-hunks", why: `detect_changes did not answer: ${fallback}`, next: expect.any(String) });
      expect(Object.keys(result)[0]).toBe("detectChangesFallback");
      expect(await changedCards(h, result)).toEqual([
        ["Helpers", true],
        ["Helpers.format", false],
      ]);
      expect(result.impacted).toBeUndefined();
    });
  }

  const NOT_A_COMMIT = 'detect_changes failed: base_branch "main" or HEAD is not a commit';

  it("asks detect_changes once more when it answers that the ref is not a commit (#1695)", async () => {
    let asks = 0;
    const h = await setup(async () => {
      if (++asks === 1) throw new Error(NOT_A_COMMIT);
      return detected();
    });
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(h.detectCalls).toHaveLength(2);
    expect(result.scope.changedSymbols).toMatchObject({ method: "detect_changes", seeds: 1 });
  });

  it("falls back to the hunk mapping when the retry says not a commit too, after asking only twice (#1695)", async () => {
    const h = await setup(async () => {
      throw new Error(NOT_A_COMMIT);
    });
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(h.detectCalls).toHaveLength(2);
    expect(result.scope.changedSymbols).toEqual({ method: "git-hunks", fallback: `detect_changes failed: ${NOT_A_COMMIT}` });
    // What a report can be read against, since the cause isn't known (#2689).
    expect(result.detectChangesFallback.why).toContain("Asked twice, failed at ");
  });

  it("does not retry another failure (#1695)", async () => {
    const h = await setup(async () => {
      throw new Error("project not found or not indexed");
    });
    ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(h.detectCalls).toHaveLength(1);
  });

  it("falls back without asking when the index hasn't seen uncommitted edits", async () => {
    let asked = false;
    const h = await setup(async () => {
      asked = true;
      return detected();
    });
    h.deps.sourceEdits = async () => [HELPERS_FILE];
    const result = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
    expect(asked).toBe(false);
    expect(result.scope.changedSymbols.method).toBe("git-hunks");
    expect(result.scope.changedSymbols.fallback).toContain("uncommitted edits the index hasn't seen");
  });

  it("isn't asked without since", async () => {
    let asked = false;
    const h = await setup(async () => {
      asked = true;
      return detected();
    });
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    expect(asked).toBe(false);
    expect(result.scope.changedSymbols).toBeUndefined();
    expect(result.impacted).toBeUndefined();
  });

  describe("resumable: a long detect_changes runs in the background and is cached (#1976)", () => {
    const gate = () => {
      let release!: () => void;
      const opened = new Promise<void>((resolve) => (release = resolve));
      return { release, opened };
    };

    it("a run past its share of the budget returns a resumable job, stages nothing, and says the next call; the resume equals a full run", async () => {
      resetDetectJobs();
      const { release, opened } = gate();
      const h = await setup(async () => {
        await opened;
        return detected();
      });
      const slow = createCodebaseExtractHandler({ ...h.deps, budgetMs: 4_000 });
      const first = ok(await slow({ since: "main", rootPath }));
      expect(first.resumable).toBe(true);
      expect(first.nothingStaged).toBe(true);
      expect(first.detect.job.state).toBe("running");
      expect(first.interpret).toContain("status: true and wait: 30");
      expect(first.interpret).toContain('"since":"main"');
      expect(first.changeset).toBeUndefined();

      // Still running: status says so, with the call that continues it.
      const running = ok(await slow({ status: true, rootPath }));
      expect(running.job).toMatchObject({ state: "running", id: first.detect.job.id });
      expect(running.interpret).toContain("still running");

      release();
      const done = ok(await slow({ status: true, wait: 10, rootPath }));
      expect(done.job.state).toBe("done");
      expect(done.cached).toBe(true);

      // The resume reads the cache and gives what a single full run gives.
      const resumed = ok(await slow({ since: "main", rootPath }));
      expect(resumed.resumable).toBeUndefined();
      expect(h.detectCalls).toHaveLength(1);
      expect(resumed.scope.changedSymbols).toEqual({ method: "detect_changes", seeds: 1, impactedCallers: 3, cached: true });
      expect(await changedCards(h, resumed)).toEqual([
        ["Helpers.format", true],
        ["Helpers", false],
      ]);
      expect(resumed.impacted.items.map((i: any) => i.id)).toEqual([HANDLER, INTERFACE]);
    });

    it("a second call over the range, and a narrowed one, read the cached detect_changes", async () => {
      resetDetectJobs();
      const h = await setup(async () => detected());
      const handler = createCodebaseExtractHandler(h.deps);
      const first = ok(await handler({ since: "main", rootPath }));
      expect(first.scope.changedSymbols.cached).toBeUndefined();
      const second = ok(await handler({ since: "main", rootPath }));
      expect(second.scope.changedSymbols.cached).toBe(true);
      const narrowed = ok(await handler({ since: "main", layers: ["application"], rootPath }));
      expect(narrowed.scope.changedSymbols.cached).toBe(true);
      expect(h.detectCalls).toHaveLength(1);
    });

    it("a run that outlasts its budget after detect_changes says the result is kept, and the same call reads it from the cache (#2397)", async () => {
      resetDetectJobs();
      const h = await setup(async () => detected());
      // Read once: detect_changes finishes and is cached for the range.
      ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
      expect(h.detectCalls).toHaveLength(1);
      // A call with no budget left reads the cached result, then runs past its deadline.
      const over = fail(await createCodebaseExtractHandler({ ...h.deps, budgetMs: -1 })({ since: "main", rootPath }));
      expect(over.error).toContain("ran past its");
      expect(over.error).toContain("Its detect_changes read (1 changed symbol(s)) finished and is kept for this range, HEAD and index");
      expect(over.error).toContain("the same call reads it from the cache");
      // Asked again with a budget, it reads that cache and asks the analyzer nothing.
      const again = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", rootPath }));
      expect(again.scope.changedSymbols.cached).toBe(true);
      expect(h.detectCalls).toHaveLength(1);
    });

    it("a failed job surfaces its error in status and in the run, and the next run asks again", async () => {
      resetDetectJobs();
      let calls = 0;
      const h = await setup(async () => {
        calls++;
        if (calls === 1) throw new Error("boom: analyzer exited");
        return detected();
      });
      const handler = createCodebaseExtractHandler(h.deps);
      const first = ok(await handler({ since: "main", rootPath }));
      expect(first.scope.changedSymbols.method).toBe("git-hunks");
      expect(first.scope.changedSymbols.fallback).toContain("detect_changes failed: boom: analyzer exited");
      const status = ok(await handler({ status: true, rootPath }));
      expect(status.job).toMatchObject({ state: "failed", error: "boom: analyzer exited" });
      expect(status.cached).toBe(false);
      expect(status.interpret).toContain("boom: analyzer exited");
      const retry = ok(await handler({ since: "main", rootPath }));
      expect(retry.scope.changedSymbols.method).toBe("detect_changes");
      expect(calls).toBe(2);
    });

    it("status with no job says so", async () => {
      resetDetectJobs();
      const h = await setup(async () => detected());
      const status = ok(await createCodebaseExtractHandler(h.deps)({ status: true, rootPath }));
      expect(status.job).toBeNull();
      expect(status.interpret).toContain("No detect_changes job");
    });
  });
});

describe("extraction helpers (2026-11-10)", () => {
  it("names a route's parameters from CBM's name, a path literal, path-marked parameters, or plain ones", () => {
    expect(namedRoutePath("/owners/{}/pets/{}", "/owners/{ownerId}/pets/{petId}", null)).toBe("/owners/{ownerId}/pets/{petId}");
    expect(namedRoutePath("/owners/{}", "/owners/{}", '@GetMapping("/owners/{ownerId}")\npublic String show(int id) {')).toBe("/owners/{ownerId}");
    expect(namedRoutePath("/owners/{}/pets/new", null, '@GetMapping("/pets/new")\npublic String init(@PathVariable("ownerId") int id, ModelMap model) {')).toBe(
      "/owners/{ownerId}/pets/new"
    );
    expect(namedRoutePath("/users/{}", null, "async def get_user(user_id: int, db: Session = Depends(get_db)):")).toBe("/users/{user_id}");
    // An entity parameter is not a path segment: the parameter stays unnamed.
    expect(namedRoutePath("/owners/{}/pets/new", null, "public String init(Owner owner, ModelMap model) {")).toBe("/owners/{}/pets/new");
    expect(extractedElementId("api", "operation", "GET /")).toBe("api.operation.get-root");
  });

  it("finds the served routes a test calls by URL", () => {
    const served = [
      { name: "__route__GET__/owners/{}", method: "GET", path: "/owners/{}" },
      { name: "__route__GET__/owners/new", method: "GET", path: "/owners/new" },
      { name: "__route__POST__/owners/new", method: "POST", path: "/owners/new" },
    ];
    const source = 'mockMvc.perform(get("/owners/new")); mockMvc.perform(post("/owners/new").param("x", "y")); restTemplate.getForEntity("/owners/1?x=2", String.class);';
    expect(routesCalledIn(source, served).sort()).toEqual(["__route__GET__/owners/new", "__route__GET__/owners/{}", "__route__POST__/owners/new"]);
    expect(routesCalledIn('get("/vets")', served)).toEqual([]);
  });

  it("reads the changed lines of a diff, and whether a symbol's lines touch them", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -3 +3,2 @@ x",
      "@@ -10,2 +11,0 @@ y",
      "diff --git a/src/new.ts b/src/new.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/new.ts",
      "@@ -0,0 +1,4 @@",
    ].join("\n");
    const hunks = parseHunks(diff);
    // A pure deletion is the line before it, marked.
    expect(hunks.get("src/a.ts")).toEqual([
      [3, 4],
      [11, 11, true],
    ]);
    expect(hunks.get("src/new.ts")).toBe("all");
    expect(changedInRange(hunks.get("src/a.ts"), 1, 3)).toBe(true);
    expect(changedInRange(hunks.get("src/a.ts"), 5, 10)).toBe(false);
    // Code removed after line 11 is inside a symbol that goes on past it, not one that ends there.
    expect(changedInRange(hunks.get("src/a.ts"), 8, 20)).toBe(true);
    expect(changedInRange(hunks.get("src/a.ts"), 6, 11)).toBe(false);
    expect(changedInRange(hunks.get("src/new.ts"), null, null)).toBe(true);
    expect(changedInRange(undefined, 1, 100)).toBe(false);
  });

  it("builds a needs-attributes card whose proposed name gives its id through model_add", () => {
    const symbol = {
      qualifiedName: "p.Repo.findAll",
      card: { id: "c1", label: "Method", name: "findAll", qualified_name: "Repo.findAll", file_path: "Repo.java", start_line: 1, end_line: 2, parent_class: "Repo", docstring: null, signature: null },
      facts: { decorators: [], decorator_names: [], file_importers: 0, methods: 0, usage_files: 0 },
      tier0: null,
    } as any;
    const card = needsAttributesCard(
      { id: "data-store.accesspattern.repo-find-all", layer: "data-store", type: "accesspattern", name: "Repo.findAll", attributes: {}, symbol, rule: "r" },
      ["needs targetCollection"]
    );
    expect(card.proposed).toMatchObject({ name: "Repo findAll", id: "data-store.accesspattern.repo-find-all" });
    expect(generateElementId("data-store", "accesspattern", card.proposed!.name)).toBe(card.proposed!.id);
  });
});

describe("registration", () => {
  it("is registered", () => {
    expect(registeredToolNames()).toContain("codebase_extract");
  });

  it("is kept off DrBot's allowlists", () => {
    for (const mode of ["read-safe", "changesets"] as const) {
      expect(drMcpAllowedTools(mode)).not.toContain("mcp__dr__codebase_extract");
    }
  });

  it("is allowed in changeset-only mode, since it only writes a changeset", async () => {
    expect(await changesetOnlyRefusal("codebase_extract", rootPath, loadModel, { DR_CHANGESET_ONLY: "true" })).toBeNull();
  });
});

describe("helpers", () => {
  it("parses git name-status output, renames included", () => {
    const into = { changed: new Set<string>(), deleted: new Map<string, string | null>() };
    parseNameStatus(["M", "a.ts", "D", "b.ts", "R087", "old.ts", "new.ts", "A", "c.ts", ""].join("\0"), into);
    expect([...into.changed].sort()).toEqual(["a.ts", "c.ts", "new.ts"]);
    expect([...into.deleted]).toEqual([
      ["b.ts", null],
      ["old.ts", "new.ts"],
    ]);
  });

  it("reads a branch's changes since its merge base with a ref, relative to the codebase root", async () => {
    const repo = join(rootPath, "repo");
    const code = join(repo, "app");
    await mkdir(join(code, "src"), { recursive: true });
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };
    const git = (...args: string[]) => {
      const r = spawnSync("git", args, { cwd: repo, env, encoding: "utf-8" });
      if (r.status !== 0) throw new Error(r.stderr);
    };
    git("init", "-q", "-b", "main");
    for (const f of ["keep.ts", "edit.ts", "gone.ts", "move.ts"]) await writeFile(join(code, "src", f), `export const ${f.replace(".ts", "")} = "${f}";\n`);
    await writeFile(join(repo, "README.md"), "outside the codebase root\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feature");
    await writeFile(join(code, "src", "edit.ts"), "export const edit = 2;\n");
    await rm(join(code, "src", "gone.ts"));
    git("mv", "app/src/move.ts", "app/src/moved.ts");
    await writeFile(join(repo, "README.md"), "changed\n");
    git("add", "-A");
    git("commit", "-q", "-m", "feature work");
    await writeFile(join(code, "src", "new.ts"), "export const fresh = 1;\n");

    const changes = await codeChangesSince(await realpath(code), "main");
    expect([...changes.changed].sort()).toEqual(["src/edit.ts", "src/moved.ts", "src/new.ts"]);
    expect([...changes.deleted].sort()).toEqual([
      ["src/gone.ts", null],
      ["src/move.ts", "src/moved.ts"],
    ]);
    await expect(codeChangesSince(await realpath(code), "no-such-branch")).rejects.toThrow("not a commit");

    // A deleted file recreated and left untracked is there again, not deleted.
    await writeFile(join(code, "src", "gone.ts"), "export const back = 1;\n");
    const again = await codeChangesSince(await realpath(code), "main");
    expect([...again.changed].sort()).toEqual(["src/edit.ts", "src/gone.ts", "src/moved.ts", "src/new.ts"]);
    expect([...again.deleted]).toEqual([["src/move.ts", "src/moved.ts"]]);

    // Edits newer than the index, uncommitted: the new and recreated files, not the committed ones.
    const edited = await sourceEditsSince(await realpath(code), Date.now() - 60_000, (f) => f.endsWith(".ts"));
    expect(edited).toEqual(["src/gone.ts", "src/new.ts"]);
  });

  it("names a since branch that is behind its upstream, and the range the upstream's merge base gives (#2191)", async () => {
    const repo = join(rootPath, "repo-behind");
    await mkdir(join(repo, "src"), { recursive: true });
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };
    const git = (...args: string[]) => {
      const r = spawnSync("git", args, { cwd: repo, env, encoding: "utf-8" });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    git("init", "-q", "-b", "main");
    await writeFile(join(repo, "src", "a.ts"), "export const a = 1;\n");
    git("add", ".");
    git("commit", "-q", "-m", "A");
    const stale = git("rev-parse", "HEAD");
    // Two PRs merged to main since the local main was last pulled.
    await writeFile(join(repo, "src", "earlier-1.ts"), "export const e1 = 1;\n");
    // DR's own folder is no part of a range, so no part of the counts the warning gives.
    await mkdir(join(repo, "documentation-robotics", "model"), { recursive: true });
    await writeFile(join(repo, "documentation-robotics", "model", "x.yaml"), "a: 1\n");
    git("add", ".");
    git("commit", "-q", "-m", "earlier PR 1");
    await writeFile(join(repo, "src", "earlier-2.ts"), "export const e2 = 1;\n");
    git("add", ".");
    git("commit", "-q", "-m", "earlier PR 2");
    const upstreamTip = git("rev-parse", "HEAD");
    git("checkout", "-q", "-b", "feature");
    await writeFile(join(repo, "src", "mine.ts"), "export const mine = 1;\n");
    git("add", ".");
    git("commit", "-q", "-m", "my work");
    // The local main was never pulled: it is at A, and origin/main (no remote needed) is two PRs ahead.
    git("branch", "-f", "main", stale);
    git("update-ref", "refs/remotes/origin/main", upstreamTip);
    const dir = await realpath(repo);

    const stalerange = await codeChangesSince(dir, "main");
    expect([...stalerange.changed].sort()).toEqual(["src/earlier-1.ts", "src/earlier-2.ts", "src/mine.ts"]);
    expect(stalerange.behindUpstream).toEqual({ branch: "main", upstream: "origin/main", upstreamBase: upstreamTip, behind: 2, files: 3, upstreamFiles: 1 });
    // The upstream's own range is the one the work made, and says nothing.
    const right = await codeChangesSince(dir, "origin/main");
    expect([...right.changed]).toEqual(["src/mine.ts"]);
    expect(right.behindUpstream).toBeUndefined();

    // A tracking branch names its upstream (here under another name).
    git("update-ref", "refs/remotes/upstream/trunk", upstreamTip);
    git("config", "remote.upstream.url", "https://example.test/repo.git");
    git("config", "remote.upstream.fetch", "+refs/heads/*:refs/remotes/upstream/*");
    git("config", "branch.main.remote", "upstream");
    git("config", "branch.main.merge", "refs/heads/trunk");
    expect((await codeChangesSince(dir, "main")).behindUpstream).toMatchObject({ upstream: "upstream/trunk", behind: 2 });

    // A branch that has diverged from its upstream (it has commits of its own) says nothing: it is not merely behind.
    git("branch", "-f", "main", stale);
    git("checkout", "-q", "main");
    await writeFile(join(repo, "src", "main-only.ts"), "export const mo = 1;\n");
    git("add", ".");
    git("commit", "-q", "-m", "a commit only the local main has");
    git("checkout", "-q", "feature");
    expect((await codeChangesSince(dir, "main")).behindUpstream).toBeUndefined();

    // A branch level with its upstream, or ahead of it, says nothing; nor does a tag or a commit.
    git("branch", "-f", "main", upstreamTip);
    expect((await codeChangesSince(dir, "main")).behindUpstream).toBeUndefined();
    git("tag", "start", stale);
    expect((await codeChangesSince(dir, "start")).behindUpstream).toBeUndefined();
    expect((await codeChangesSince(dir, stale)).behindUpstream).toBeUndefined();
  });

  it("a since run says when the branch is behind its upstream, keeps the range asked for, and a corrected re-run is its own run (#2191)", async () => {
    await indexed();
    const h = harness();
    const behindUpstream = { branch: "main", upstream: "origin/main", upstreamBase: "def4567890abcdef", behind: 4, files: 40, upstreamFiles: 9 };
    h.changes.value = { base: "abc1234567890abc", changed: new Set([OWNER_FILE]), deleted: new Map(), behindUpstream };
    const handler = createRealCodebaseExtractHandler(h.deps);
    const decided = { confirm: true, decide: [{ card: "Owner", as: "data-model.objectschema", reason: "the entity" }] };
    const stale = ok(await handler({ ...decided, since: "main", rootPath }));
    expect(stale.scope.base).toBe("abc1234567890abc");
    expect(stale.sinceWarning).toContain("since: main is a local branch 4 commit(s) behind origin/main");
    expect(stale.sinceWarning).toContain("and reads 40 file(s), earlier work included");
    expect(stale.sinceWarning).toContain("merge base def4567) it reads 9");
    expect(stale.sinceWarning).toContain('call again with since: "origin/main"');
    expect(stale.changeset.name).toBe("extract-abc1234..1111111");

    // The corrected re-run, with no changeset named, is a run of its own: its default name is made from the new base, not refused.
    h.changes.value = { base: "def4567890abcdef", changed: new Set([OWNER_FILE]), deleted: new Map() };
    const corrected = ok(await handler({ ...decided, since: "origin/main", rootPath }));
    expect(corrected.sinceWarning).toBeUndefined();
    expect(corrected.changeset).toMatchObject({ name: "extract-def4567..1111111", created: true });
    // Another ref that gives the same base is the same range, so the same default name: not another run's since.
    h.changes.value = { base: "def4567890abcdef", changed: new Set([OWNER_FILE]), deleted: new Map() };
    const spelledOtherwise = await handler({ since: "refs/remotes/origin/main", intent: "extract my work", rootPath });
    expect(spelledOtherwise.isError, JSON.stringify(spelledOtherwise)).toBeFalsy();
    expect(ok(spelledOtherwise).changeset.name).toBe("extract-def4567..1111111");
  });

  it("bug 7: leaves DR's own folders out of a range, and gives each file's changed lines and its text at the base", async () => {
    const repo = join(rootPath, "repo-dr");
    await mkdir(join(repo, "src"), { recursive: true });
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };
    const git = (...args: string[]) => {
      const r = spawnSync("git", args, { cwd: repo, env, encoding: "utf-8" });
      if (r.status !== 0) throw new Error(r.stderr);
    };
    git("init", "-q", "-b", "main");
    await writeFile(join(repo, "src", "a.ts"), "export const one = 1;\nexport const two = 2;\nexport const three = 3;\n");
    await mkdir(join(repo, "documentation-robotics", "changesets", "c1"), { recursive: true });
    await writeFile(join(repo, "documentation-robotics", "changesets", "c1", "changes.yaml"), "[]\n");
    // A file bigger than spawnSync's default 1 MB buffer, and a doc.
    const big = Array.from({ length: 40_000 }, (_, i) => `export const value${i} = "${"x".repeat(20)}";`);
    await writeFile(join(repo, "src", "big.ts"), big.join("\n") + "\n");
    await writeFile(join(repo, "README.md"), "readme\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    big[20_000] = "export const changed = 1;";
    await writeFile(join(repo, "src", "big.ts"), big.join("\n") + "\n");
    await writeFile(join(repo, "README.md"), "readme, edited\n");
    // The work: one line of code, plus what DR itself writes (a changeset, .dr state).
    await writeFile(join(repo, "src", "a.ts"), "export const one = 1;\nexport const two = 22;\nexport const three = 3;\n");
    await writeFile(join(repo, "src", "new.ts"), "export const fresh = 1;\n");
    await writeFile(join(repo, "documentation-robotics", "changesets", "c1", "changes.yaml"), "- {}\n");
    await mkdir(join(repo, "documentation-robotics", "changesets", "c2"), { recursive: true });
    await writeFile(join(repo, "documentation-robotics", "changesets", "c2", "metadata.yaml"), "id: c2\n");
    await mkdir(join(repo, ".dr", "analyzers", "extract"), { recursive: true });
    await writeFile(join(repo, ".dr", "analyzers", "extract", "decisions.json"), "{}\n");

    const changes = await codeChangesSince(await realpath(repo), "main");
    expect([...changes.changed].sort()).toEqual(["README.md", "src/a.ts", "src/big.ts", "src/new.ts"]);
    // Changed lines only for source files, even past 1 MB of diff and file text.
    expect([...changes.hunks!].sort()).toEqual([
      ["src/a.ts", [[2, 2]]],
      ["src/big.ts", [[20_001, 20_001]]],
      ["src/new.ts", "all"],
    ]);
    expect(changes.hunksError).toBeUndefined();
    expect(changes.fileAtBase!("src/a.ts")).toContain("two = 2;");
    expect(changes.fileAtBase!("src/big.ts")!.length).toBeGreaterThan(1024 * 1024);
    expect(changes.fileAtBase!("src/new.ts")).toBeNull();
  });

  it("compares an operation's method and path the way the code can give them", () => {
    expect(sameFact("http_path", "/owners/{ownerId}/", "/owners/{}")).toBe(true);
    expect(sameFact("http_path", "/owners/:id", "/owners/{}")).toBe(true);
    expect(sameFact("http_path", "/owners/{id}/pets", "/owners/{}")).toBe(false);
    expect(sameFact("http_method", "get", "GET")).toBe(true);
    expect(sameFact("http_method", "POST", "GET")).toBe(false);
  });

  it("describes a docstring by its first paragraph, without comment markers", () => {
    expect(describeDocstring("/**\n * Lists owners.\n * Paged.\n *\n * @param x\n */")).toBe("Lists owners. Paged.");
    expect(describeDocstring('"""Create a user.\n\nLong text."""')).toBe("Create a user.");
    expect(describeDocstring(null)).toBeUndefined();
    // #2330: a long docstring ends at a sentence boundary, never mid-sentence.
    const long = `${"Alpha beta gamma. ".repeat(10)}${"Delta epsilon zeta eta. ".repeat(10)}`;
    const cut = describeDocstring(`/** ${long} */`)!;
    expect(cut.length).toBeLessThanOrEqual(280);
    expect(cut.endsWith(".")).toBe(true);
    const oneSentence = `${"word ".repeat(80)}end.`;
    expect(describeDocstring(oneSentence)).toBe(oneSentence);
    // No sentence end below 600 characters: kept whole, not cut. An abbreviation ends no sentence.
    const noStop = `${"word ".repeat(70)}last`;
    expect(describeDocstring(noStop)).toBe(noStop);
    expect(describeDocstring(`Reads the config, e.g. ${"word ".repeat(60)}ends here. ${"More text. ".repeat(10)}`)!.startsWith("Reads the config, e.g. word")).toBe(true);
    const endless = "word ".repeat(300);
    const marked = describeDocstring(endless)!;
    expect(marked.endsWith("...")).toBe(true);
    expect(marked.length).toBeLessThanOrEqual(600);
  });
});

describe("codebase_extract call-edge evidence and OTEL exporters (#1086)", () => {
  const caller = () => qnOf(TEST_FILE, "OwnerTests", "testShowOwner");
  const handlerQn = () => `${qnOf(CONTROLLER_FILE, "OwnerController")}.showOwner`;
  const TESTS_HANDLER = `${TEST_SKETCH}::tests::${HANDLER}`;

  async function runWith(evidence: FakeCallEvidence | undefined, imports?: FakeProject["imports"]) {
    // A fresh model per run: a relationship an earlier run staged would otherwise still be there.
    clearModelCache();
    await rm(rootPath, { recursive: true, force: true });
    await mkdir(rootPath, { recursive: true });
    await Model.init(rootPath, { name: "Extract Test Model", version: "0.1.0" });
    await indexed();
    const h = harness();
    h.project.edges.push({ type: "CALLS", from: caller(), to: handlerQn(), ...(evidence ? { evidence } : {}) });
    if (imports) h.project.imports = imports;
    const result = ok(await createCodebaseExtractHandler(h.deps)({ acceptLinks: [{ all: true }], rootPath }));
    return { result, rels: await relationshipIds(result.changeset.id) };
  }

  it("a rendered child is composed, a called one is used, and what a service calls realizes it", async () => {
    await indexed();
    const h = harness();
    const fn = (file: string, name: string, line = 1) => ({
      label: "Function",
      name,
      qualified_name: `${P}.${file.replace(/\.tsx?$/, "").replace(/\//g, ".")}.${name}`,
      file_path: file,
      start_line: line,
      end_line: line + 8,
      source: `export function ${name}() {}`,
    });
    const panel = fn("src/ui/Panel.tsx", "Panel");
    const chip = fn("src/ui/Chip.tsx", "Chip");
    const toolbar = fn("src/ui/Toolbar.tsx", "Toolbar");
    const run = fn("src/commands/run.ts", "runCommand");
    const helper = fn("src/core/plan.ts", "buildPlan");
    h.project.nodes.push(panel, chip, toolbar, run, helper);
    const lsp = (strategy: string, callee: string) => ({ strategy, confidence: 0.95, candidates: 1, callee, importance: 4 });
    h.project.edges.push(
      { type: "CALLS", from: panel.qualified_name, to: chip.qualified_name, evidence: lsp("lsp_ts_jsx_import", "Chip") },
      { type: "CALLS", from: panel.qualified_name, to: toolbar.qualified_name, evidence: lsp("lsp_ts_import", "Toolbar") },
      { type: "CALLS", from: run.qualified_name, to: helper.qualified_name, evidence: lsp("lsp_ts_import", "buildPlan") }
    );
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ pageSize: 50, rootPath }));
    const component = (name: string, file: string) => ({ layer: "application", type: "applicationcomponent", name, attributes: { type: "internal" }, sourceFile: file, sourceSymbol: name, sourceProvenance: "extracted" as const });
    ok(
      await modelAddHandler({
        elements: [
          component("Panel", panel.file_path),
          component("Chip", chip.file_path),
          component("Toolbar", toolbar.file_path),
          { layer: "application", type: "applicationservice", name: "runCommand", attributes: { serviceType: "synchronous" }, sourceFile: run.file_path, sourceSymbol: "runCommand", sourceProvenance: "extracted" },
          { layer: "application", type: "applicationfunction", name: "buildPlan", sourceFile: helper.file_path, sourceSymbol: "buildPlan", sourceProvenance: "extracted" },
        ],
        rootPath,
      })
    );
    clearModelCache();
    ok(await handler({ acceptLinks: [{ all: true }], acceptDeletes: [{ all: true }], changeset: first.changeset.name, rootPath }));
    const rels = await relationshipIds(first.changeset.id);
    const C = "application.applicationcomponent";
    // Rendered as a JSX element: composition. Called as a function: use.
    expect(rels).toContain(`${C}.panel::composes::${C}.chip`);
    expect(rels).not.toContain(`${C}.panel::uses::${C}.chip`);
    expect(rels).toContain(`${C}.panel::uses::${C}.toolbar`);
    expect(rels).not.toContain(`${C}.panel::composes::${C}.toolbar`);
    // The service calls the function, so the function realizes the service.
    expect(rels).toContain("application.applicationfunction.build-plan::realizes::application.applicationservice.run-command");
  });

  it("a call to a function no element names is listed as unmodelled, not linked to another function in its file (#2019)", async () => {
    await indexed();
    const h = harness();
    const fn = (file: string, name: string) => ({
      label: "Function",
      name,
      qualified_name: `${P}.${file.replace(/\.tsx?$/, "").replace(/\//g, ".")}.${name}`,
      file_path: file,
      start_line: 1,
      end_line: 9,
      source: `export function ${name}() {}`,
    });
    const check = fn("src/scripts/completeness.ts", "main");
    const fetch = fn("src/scripts/corpora.ts", "fetchCorpora");
    const inspect = fn("src/scripts/corpora.ts", "inspectClone");
    h.project.nodes.push(check, fetch, inspect);
    h.project.edges.push({ type: "CALLS", from: check.qualified_name, to: inspect.qualified_name, evidence: { strategy: "lsp_ts_import", confidence: 0.95, candidates: 1, callee: "inspectClone", importance: 4 } });
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ pageSize: 50, rootPath }));
    const fnElement = (name: string, file: string) => ({ layer: "application", type: "applicationfunction", name, sourceFile: file, sourceSymbol: name, sourceProvenance: "extracted" as const });
    ok(await modelAddHandler({ elements: [fnElement("main", check.file_path), fnElement("fetchCorpora", fetch.file_path)], rootPath }));
    clearModelCache();
    const second = ok(await handler({ acceptLinks: [{ all: true }], changeset: first.changeset.name, rootPath }));
    expect((await relationshipIds(first.changeset.id)).filter((r) => r.includes("completeness") || r.includes("corpora") || r.includes("main") || r.includes("fetch-corpora"))).toEqual([]);
    // The agent is told which call it is and what to do, instead of a link to fetchCorpora.
    expect(second.unchanged.unmodelledCalls.items).toEqual([expect.objectContaining({ callee: "src.scripts.corpora.inspectClone", file: "src/scripts/corpora.ts", calls: 1, callerCount: 1 })]);
    expect(second.unchanged.unmodelledCalls.note).toContain("no element names");
  });

  it("keeps a call CBM resolved confidently, or without evidence", async () => {
    expect((await runWith({ strategy: "lsp_type_dispatch", confidence: 0.95, candidates: 1, callee: "controller.showOwner", importance: 4 })).rels).toContain(TESTS_HANDLER);
    expect((await runWith(undefined)).rels).toContain(TESTS_HANDLER);
  });

  it("leaves out a low-confidence name match nothing corroborates, and counts it", async () => {
    // packClusters -> galaxyLayout.radiusOf on heimdall (#1095): a callback parameter named like a
    // function in another file, suffix_match at 0.28 among 3 candidates.
    const { result, rels } = await runWith({ strategy: "suffix_match", confidence: 0.28, candidates: 3, callee: "showOwner", importance: 4 });
    expect(rels).not.toContain(TESTS_HANDLER);
    expect(result.unchanged.weakCalls).toBe(1);
    // Listed as a hint for the agent to check, with the count the list is of.
    expect(result.unchanged.weakCallPairs.items).toEqual([expect.objectContaining({ predicate: "tests", edge: "CALLS", reason: "name-matched" })]);
    expect(result.unchanged.weakCallsNote).toContain("hints, not drift");
  });

  it("keeps a low-confidence call its file imports from the callee's file, or from an index above it", async () => {
    const evidence = { strategy: "unique_name", confidence: 0.38, candidates: 1, callee: "showOwner", importance: 4 };
    const direct = await runWith(evidence, [{ file: TEST_FILE, name: "showOwner", to: CONTROLLER_FILE }]);
    expect(direct.rels).toContain(TESTS_HANDLER);
    expect(direct.result.unchanged.weakCalls).toBeUndefined();
    expect((await runWith(evidence, [{ file: TEST_FILE, name: "showOwner", to: "src/index.ts" }])).rels).toContain(TESTS_HANDLER);
    // Imported from somewhere else (a library namesake, like fs/promises' writeFile): left out.
    expect((await runWith(evidence, [{ file: TEST_FILE, name: "showOwner", to: "src/util/other.ts" }])).rels).not.toContain(TESTS_HANDLER);
  });

  it("keeps a low-confidence call on a receiver when the name is unique, but never one to a field", async () => {
    const member = { strategy: "unique_name", confidence: 0.38, candidates: 1, callee: "controller.showOwner" };
    expect((await runWith({ ...member, importance: 4 })).rels).toContain(TESTS_HANDLER);
    // No importance: CBM landed the call on a field or a variable (`view().name` on an entity's name).
    expect((await runWith(member)).rels).not.toContain(TESTS_HANDLER);
    // A suffix match among several candidates is not unique.
    expect((await runWith({ ...member, strategy: "suffix_match", confidence: 0.11, candidates: 15, importance: 4 })).rels).not.toContain(TESTS_HANDLER);
  });

  it("decides an OTEL exporter endpoint a deployment file sets as an apm.exporterconfig, and no other variable", async () => {
    await indexed();
    const h = harness();
    const env = (container: string, key: string, line: number, source: string): FakeNode => ({
      label: "EnvVar",
      name: key,
      qualified_name: `${P}.compose::compose/Service/-/${container}#env/${container}/${key}`,
      file_path: "compose.yml",
      start_line: line,
      end_line: line,
      env_key: key,
      source,
    });
    h.project.nodes.push(
      env("backend", "OTEL_EXPORTER_OTLP_ENDPOINT", 12, "      - OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318"),
      env("backend", "OTEL_EXPORTER_OTLP_PROTOCOL", 13, "      - OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf"),
      env("backend", "OTEL_EXPORTER_OTLP_COMPRESSION", 14, "      - OTEL_EXPORTER_OTLP_COMPRESSION=gzip"),
      // Another container's protocol says nothing about backend's exporter.
      env("worker", "OTEL_EXPORTER_OTLP_PROTOCOL", 40, "      - OTEL_EXPORTER_OTLP_PROTOCOL=grpc"),
      env("db", "POSTGRES_PASSWORD", 30, "      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD?Variable not set}"),
      // Read by the code only: no file, so no card.
      { label: "EnvVar", name: "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", qualified_name: "__env__OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", file_path: "", env_key: "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT" }
    );
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    const adds = (await changesetOf(result.changeset.id)).changes.filter((c) => c.type === "add" && c.elementId.startsWith("apm."));
    expect(adds.map((c) => c.elementId)).toEqual(["apm.exporterconfig.backend-otel-exporter-otlp-endpoint"]);
    // The same container's protocol and compression keys fill the exporter's attributes.
    expect((adds[0].after as any).attributes).toEqual({ type: "otlp", endpoint: "http://otel-collector:4318", protocol: "http/protobuf", compression: "gzip" });
    expect((adds[0].after as any).source_reference.locations[0]).toMatchObject({ file: "compose.yml", symbol: "OTEL_EXPORTER_OTLP_ENDPOINT" });
    // The protocol key and the database password are rejected, not handed to the agent.
    expect(result.undecided.items.some((c: any) => c.label === "EnvVar")).toBe(false);
    expect(result.cards.tier0.rejected).toBeGreaterThanOrEqual(2);
  });

  it("review: a signal's own protocol and compression keys win over the exporter's", async () => {
    await indexed();
    const h = harness();
    const env = (key: string, line: number, value: string): FakeNode => ({
      label: "EnvVar",
      name: key,
      qualified_name: `${P}.compose::compose/Service/-/backend#env/backend/${key}`,
      file_path: "compose.yml",
      start_line: line,
      end_line: line,
      env_key: key,
      source: `      - ${key}=${value}`,
    });
    h.project.nodes.push(
      env("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", 12, "http://otel-collector:4318/v1/traces"),
      env("OTEL_EXPORTER_OTLP_PROTOCOL", 13, "grpc"),
      env("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL", 14, "http/protobuf"),
      env("OTEL_EXPORTER_OTLP_COMPRESSION", 15, "gzip"),
      env("OTEL_EXPORTER_OTLP_TRACES_COMPRESSION", 16, "none")
    );
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    const adds = (await changesetOf(result.changeset.id)).changes.filter((c) => c.type === "add" && c.elementId.startsWith("apm."));
    expect(adds).toHaveLength(1);
    expect((adds[0].after as any).attributes).toMatchObject({ type: "otlp", protocol: "http/protobuf", compression: "none" });
  });

  it("hands an exporter endpoint whose value the declaring line doesn't hold to the agent", async () => {
    await indexed();
    const h = harness();
    h.project.nodes.push({
      label: "EnvVar",
      name: "OTEL_EXPORTER_OTLP_ENDPOINT",
      qualified_name: `${P}.k8s.app.yml::apps/Deployment/-/app#env/app/OTEL_EXPORTER_OTLP_ENDPOINT`,
      file_path: "k8s/app.yml",
      start_line: 20,
      end_line: 20,
      env_key: "OTEL_EXPORTER_OTLP_ENDPOINT",
      source: "        - name: OTEL_EXPORTER_OTLP_ENDPOINT",
    });
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath }));
    const card = result.undecided.items.find((c: any) => c.kind === "needs-attributes");
    expect(card).toMatchObject({ candidates: ["apm.exporterconfig"], proposed: { id: "apm.exporterconfig.app-otel-exporter-otlp-endpoint", attributes: { type: "otlp" } } });
  });
});

describe("codebase_extract clusters", () => {
  const SERVICE = `${P}.src.owner.OwnerService.OwnerService`;
  const HELPERS = `${P}.src.util.Helpers.Helpers`;
  /** get_architecture: system_structure pending `pendings` times, then a community over the service's and the helpers' files. */
  function architecture(pendings: number): NonNullable<FakeProject["architecture"]> {
    let n = 0;
    const node = (qualified_name: string, file_path: string) => ({ qualified_name, file_path, component_id: "component-7" });
    return async (args) => {
      if ((args.aspects as string[])[0] === "clusters") return { clusters: { cols: ["id", "label", "members", "cohesion", "top_nodes"], rows: [] } };
      if (n++ < pendings) return { status: "pending", generation: "g1", retry_after_ms: 100 };
      return {
        status: "ready",
        result: {
          components: [
            { id: "component-7", label: "OwnerService", basis: "interaction_community", member_count: 9, file_count: 2, role: "non_test", representatives: [node(SERVICE, SERVICE_FILE)] },
          ],
          dependencies: [{ witnesses: [{ source: node(SERVICE, SERVICE_FILE), target: node(HELPERS, HELPERS_FILE) }] }],
          totals: { components: 12 },
        },
      };
    };
  }

  it("puts each undecided card's cluster on it and proposes the cluster, staging what a run without clusters stages", async () => {
    await indexed();
    const plain = harness();
    const without = ok(await createCodebaseExtractHandler(plain.deps)({ rootPath, changeset: "plain" }));

    const h = harness();
    h.project.architecture = architecture(1);
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath, changeset: "clustered", clusters: true }));

    expect(result.staged).toEqual(without.staged);
    expect(result.cards).toEqual(without.cards);
    expect(without.clusters).toBeUndefined();
    expect(result.clusters).toMatchObject({ status: "ready", components: 12, cardsWithCluster: 3 });
    expect(result.clusters.proposals.items).toEqual([
      expect.objectContaining({ cluster: "component-7", label: "OwnerService", members: 9, files: 2, cards: 3 }),
    ]);
    const clusterOf = Object.fromEntries(result.undecided.items.map((c: any) => [c.symbol, c.cluster?.id ?? null]));
    expect(clusterOf).toMatchObject({ OwnerService: "component-7", Helpers: "component-7", "Helpers.format": "component-7" });
  });

  it("goes on without clusters when the analyzer is still computing them", async () => {
    await indexed();
    const h = harness();
    h.project.architecture = async () => ({ status: "pending", generation: "g1", retry_after_ms: 2_000 });
    // A tight budget: the cluster wait stops at the deadline's margin, and the run still stages.
    h.deps.budgetMs = 16_000;
    const result = ok(await createCodebaseExtractHandler(h.deps)({ rootPath, clusters: true }));
    expect(result.clusters.status).toBe("pending");
    expect(result.staged.adds).toBe(5);
    expect(result.undecided.items.some((c: any) => c.cluster)).toBe(false);
  });

  it("doesn't ask for clusters in a preview, which stages nothing they could inform", async () => {
    await indexed();
    const h = harness();
    const calls: unknown[] = [];
    const answer = architecture(0);
    h.project.architecture = async (args) => {
      calls.push(args);
      return answer(args);
    };
    const preview = ok(await createCodebaseExtractHandler(h.deps)({ rootPath, preview: true, clusters: true }));
    expect(preview.preview).toBe(true);
    expect(calls).toEqual([]);
    expect(preview.clusters).toBeUndefined();
  });
});

describe("codebase_extract: the purpose of a since run by rule (#1370)", () => {
  const SLOW = 120_000;
  const RECONCILED = "2".repeat(40);

  /** A since run over one file; intent makes the changeset even though the rules stage nothing. */
  /** A decision, so a verification run stages something: an empty one makes no changeset (#2284). */
  const DECIDED = { confirm: true, decide: [{ card: "OwnerService", as: "application.applicationservice", name: "Owner Service", reason: "the service" }] };

  function sinceRun(h: Harness, extra: Record<string, unknown> = {}) {
    h.changes.value = { base: HEAD, changed: new Set([SERVICE_FILE]), deleted: new Map(), hunks: allLines(SERVICE_FILE) };
    return createCodebaseExtractHandler(h.deps)({ since: "release-base", intent: "What was built", rootPath, ...extra });
  }

  /** Stamps the manifest as a reconciling landing would, and makes `ref` resolve to commits. */
  async function reconciledAt(h: Harness, commit: string, resolves: Record<string, string>) {
    const manifestPath = join(rootPath, "documentation-robotics/model/manifest.yaml");
    const manifest = parseYaml(await readFile(manifestPath, "utf-8"));
    manifest.reconciled = { changeset: "earlier", changeset_id: "cs-earlier", landed_at: "2026-01-01T00:00:00.000Z", code_commit: commit };
    await writeFile(manifestPath, stringifyYaml(manifest));
    clearModelCache();
    h.deps.resolveCommit = (_root, ref) => resolves[ref];
  }

  it("makes a since equal to the reconciled commit a reconcile", async () => {
    await indexed();
    const h = harness();
    await reconciledAt(h, RECONCILED, { "release-base": RECONCILED });
    const result = ok(await sinceRun(h));
    expect(result.changeset.purpose).toBe("reconcile");
    expect(result.purposeNote).toContain("reconcile");
    expect(await changesetOf(result.changeset.id)).toMatchObject({ purpose: "reconcile" });
  }, SLOW);

  it("makes any other since a verification record, and says there is no plan to verify", async () => {
    await indexed();
    const h = harness();
    await reconciledAt(h, RECONCILED, { "release-base": "3".repeat(40) });
    const result = ok(await sinceRun(h, DECIDED));
    expect(result.changeset.purpose).toBe("verification");
    expect(result.purposeNote).toContain("found no staged plan");
    const made = await changesetOf(result.changeset.id);
    expect(made.verifies).toBeUndefined();
    expect(made.scope).toMatchObject({ since: "release-base", codeCommit: HEAD });
  }, SLOW);

  it("names the one staged plan a since record verifies, though none is active", async () => {
    await indexed();
    const h = harness();
    await reconciledAt(h, RECONCILED, { "release-base": "3".repeat(40) });
    const plan = ok(await changesetCreateHandler({ name: "the-plan", rootPath }));
    clearModelCache();
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
    await manager.clearActive();
    const result = ok(await sinceRun(h, DECIDED));
    expect(result.changeset.purpose).toBe("verification");
    expect(result.purposeNote).toContain("verifies the plan 'the-plan'");
    expect((await changesetOf(result.changeset.id)).verifies).toBe(plan.id);
  }, SLOW);

  it("lets an explicit purpose override the rule, either way", async () => {
    await indexed();
    const h = harness();
    await reconciledAt(h, RECONCILED, { "release-base": RECONCILED });
    const verification = ok(await sinceRun(h, { ...DECIDED, purpose: "verification", changeset: "as-verification" }));
    expect(verification.changeset.purpose).toBe("verification");

    await reconciledAt(h, "4".repeat(40), { "release-base": "3".repeat(40) });
    const reconcile = ok(await sinceRun(h, { purpose: "reconcile", changeset: "as-reconcile" }));
    expect(reconcile.changeset.purpose).toBe("reconcile");
  }, SLOW);

  it("moves a verification record's codeCommit to the head a re-run read (#2551)", async () => {
    await indexed();
    const h = harness();
    await reconciledAt(h, RECONCILED, { "release-base": RECONCILED });
    const first = ok(await sinceRun(h, { ...DECIDED, purpose: "verification", changeset: "as-verification" }));
    expect((await changesetOf(first.changeset.id)).scope).toMatchObject({ codeCommit: HEAD });

    h.head.value = NEW_HEAD;
    await writeIndexMeta({ ...META, git_head: NEW_HEAD }, rootPath, "cbm");
    ok(await sinceRun(h, { changeset: first.changeset.name }));
    expect(await storedRecord(first.changeset.id)).toMatchObject({ gitHead: NEW_HEAD });
    expect(await changesetOf(first.changeset.id)).toMatchObject({ purpose: "verification", scope: { codeCommit: NEW_HEAD } });
  }, SLOW);

  it("extends a reconcile to the current head when a since run starts inside its range, and lists the decided cards the new commits changed (#2525)", async () => {
    await indexed();
    const h = harness();
    await reconciledAt(h, RECONCILED, { "release-base": RECONCILED });
    const first = ok(await sinceRun(h));
    expect(first.changeset.purpose).toBe("reconcile");
    const card = first.undecided.items[0];
    ok(await createCodebaseExtractHandler(h.deps)({ reject: [{ card: card.cardId, reason: "not an element" }], changeset: first.changeset.name, rootPath }));

    // Commits land while it is decided: a since inside the run's range (its old head) extends it.
    h.head.value = NEW_HEAD;
    await writeIndexMeta({ ...META, git_head: NEW_HEAD }, rootPath, "cbm");
    const asked: string[] = [];
    h.deps.extendsRun = (_root, run, since) => {
      asked.push(`${run.purpose}:${since}`);
      return since === HEAD ? HEAD : undefined;
    };
    h.deps.filesChanged = (_root, from, to) => (from === HEAD && to === NEW_HEAD ? [card.file] : undefined);
    // The old head starts later than the run did (git's merge base of it and the new head is the old head itself).
    const read = h.deps.codeChanges!;
    const starts: Record<string, string> = { [HEAD]: "5".repeat(40), elsewhere: "6".repeat(40) };
    h.deps.codeChanges = async (root, since) => (starts[since] ? { ...(await read(root, since)), base: starts[since] } : read(root, since));
    const extended = ok(await sinceRun(h, { since: HEAD, changeset: first.changeset.name }));
    expect(asked).toEqual([`reconcile:${HEAD}`]);
    expect(extended.extended).toMatchObject({ since: HEAD, from: HEAD.slice(0, 7), to: NEW_HEAD.slice(0, 7) });
    expect(extended.scope.since).toBe("release-base");
    // The run's record moved to the newest head it read, which its landing stamps.
    expect(await storedRecord(first.changeset.id)).toMatchObject({ since: "release-base", gitHead: NEW_HEAD });
    expect(await changesetOf(first.changeset.id)).toMatchObject({ purpose: "reconcile" });

    // A re-run with the run's own since at a newer head extends it the same way.
    h.head.value = "7".repeat(40);
    await writeIndexMeta({ ...META, git_head: "7".repeat(40) }, rootPath, "cbm");
    h.deps.filesChanged = () => [];
    const again = ok(await sinceRun(h, { changeset: first.changeset.name }));
    expect(again.extended).toMatchObject({ since: "release-base", from: NEW_HEAD.slice(0, 7), to: "7777777" });

    // A since outside the range is another run, refused as before, and the refusal says how to extend.
    const outside = fail(await sinceRun(h, { since: "elsewhere", changeset: first.changeset.name }));
    expect(outside.error).toContain("holds another run's extraction");
    expect(JSON.stringify(outside)).toContain("extends it to the current head");
  }, SLOW);

  it("does not take an active reconcile for the plan a since run verifies (#2525)", async () => {
    await indexed();
    const h = harness();
    await reconciledAt(h, RECONCILED, { "release-base": RECONCILED });
    const reconcile = ok(await sinceRun(h));
    expect(reconcile.changeset.purpose).toBe("reconcile");
    // Another since run under a new name while the reconcile is active: not a verification record of it.
    await reconciledAt(h, RECONCILED, { "release-base": RECONCILED, "other-base": "3".repeat(40) });
    const other = ok(await sinceRun(h, { ...DECIDED, since: "other-base", changeset: "other-run" }));
    expect(other.changeset.purpose).toBe("verification");
    expect(other.purposeNote).not.toContain(reconcile.changeset.name);
    expect((await changesetOf(other.changeset.id)).verifies).toBeUndefined();
    expect(other.planCoverage).toBeUndefined();
  }, SLOW);

  it("refuses a later purpose for an existing changeset and says what to do instead (#1685)", async () => {
    await indexed();
    const h = harness();
    await reconciledAt(h, "4".repeat(40), { "release-base": "3".repeat(40) });
    const verification = ok(await sinceRun(h, { ...DECIDED, changeset: "as-built-record" }));
    expect(verification.changeset.purpose).toBe("verification");

    const again = fail(await sinceRun(h, { purpose: "reconcile", changeset: "as-built-record" }));
    expect(again.error).toContain("holds another run's extraction");
    expect(again.error).toContain("purpose: reconcile (its run was a verification)");
    expect(JSON.stringify(again)).toContain("A changeset's purpose is fixed when it is made");
    expect(JSON.stringify(again)).toContain("another changeset name");
    // The changeset is as it was.
    expect(await changesetOf(verification.changeset.id)).toMatchObject({ purpose: "verification" });

    // The way forward it names works.
    const reconcile = ok(await sinceRun(h, { purpose: "reconcile", changeset: "as-reconcile" }));
    expect(reconcile.changeset.purpose).toBe("reconcile");
  }, SLOW);

  it("keeps the decision for a changeset the agent creates for waiting cards", async () => {
    await indexed();
    const h = harness();
    await reconciledAt(h, RECONCILED, { "release-base": RECONCILED });
    h.changes.value = { base: HEAD, changed: new Set([SERVICE_FILE]), deleted: new Map(), hunks: allLines(SERVICE_FILE) };
    // No intent, and nothing the rules stage: cards wait for the changeset the agent creates.
    const run = ok(await createCodebaseExtractHandler(h.deps)({ since: "release-base", purpose: "verification", rootPath }));
    expect(run.changeset).toBeNull();
    expect(run.purposeNote).toContain("verification record");
    const created = ok(await changesetCreateHandler({ name: `extract-${HEAD.slice(0, 7)}+worktree`, rootPath }));
    // The rule alone would say reconcile; the run was asked for a verification record.
    expect(created.purpose).toBe("verification");
  }, SLOW);

  it("makes an empty reconcile for an intent or a named changeset, though nothing stages (#1331)", async () => {
    await indexed();
    const h = harness();
    await reconciledAt(h, RECONCILED, { "release-base": RECONCILED });
    h.changes.value = { base: HEAD, changed: new Set([SERVICE_FILE]), deleted: new Map(), hunks: allLines(SERVICE_FILE) };
    const handler = createCodebaseExtractHandler(h.deps);
    // The first run's card is rejected, so the next run has nothing to stage or decide.
    const first = ok(await handler({ since: "release-base", rootPath }));
    expect(first.changeset).toBeNull();
    const card = JSON.parse(await readFile(PENDING(), "utf-8")).cards[0];
    ok(await handler({ reject: [{ card: card.cardId, reason: "wiring" }], rootPath }));

    const empty = ok(await handler({ since: "release-base", intent: "Reconcile after the release", rootPath }));
    expect(empty.changeset).toMatchObject({ created: true, active: true, purpose: "reconcile" });
    expect(empty.message).toContain("landing it as it is records that the model matches the code");
    expect(await changesetOf(empty.changeset.id)).toMatchObject({ purpose: "reconcile" });

    // A verification record of nothing is not made: there is nothing to record.
    const verification = ok(await handler({ since: "release-base", purpose: "verification", intent: "x", changeset: "none-to-record", rootPath }));
    expect(verification.changeset).toBeNull();
  }, SLOW);

  it("refuses a purpose with no since", async () => {
    await indexed();
    const result = fail(await createCodebaseExtractHandler(harness().deps)({ purpose: "reconcile", rootPath }));
    expect(result.error).toContain("no since");
  }, SLOW);
});

describe("codebase_extract: links and deletes are suggestions the agent accepts (#1492)", () => {
  const SLOW = 120_000;
  it("stages no relationship without the agent: each is suggested with its evidence", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);

    const first = ok(await handler({ rootPath }));
    expect(first.staged.relationships).toBe(0);
    expect((await changesetOf(first.changeset.id)).changes.filter((c) => c.type === "relationship-add")).toEqual([]);
    // Three links, each a suggestion with the edge it rests on, how many call it, and the call sites.
    expect(first.suggested.links.total).toBe(3);
    expect(first.suggested.links.byEdge.map((e: any) => e.value)).toContain("TEST_FILE_NAME");
    expect(first.suggested.links.byEdge.reduce((n: number, e: any) => n + e.count, 0)).toBe(3);
    const inferred = first.suggested.links.items.find((l: any) => l.key === INFERRED_TEST);
    expect(inferred).toMatchObject({ suggested: true, by: "edge:TEST_FILE_NAME", evidence: { kind: "edge:TEST_FILE_NAME", edges: 1 } });
    expect(inferred.evidence.inferredFrom).toContain("is named after");
    const called = first.suggested.links.items.find((l: any) => l.key === `${HANDLER}::accesses::${SCHEMA}`);
    expect(called.evidence.sites.length).toBeGreaterThan(0);
    expect(called.evidence.sites[0]).toMatchObject({ fromFile: expect.any(String), toFile: expect.any(String) });
    expect(first.next.join(" ")).toContain("acceptLinks");

    // A run that only looks at them changes nothing.
    clearModelCache();
    const again = ok(await handler({ changeset: first.changeset.name, rootPath }));
    expect(again.suggested.links.total).toBe(3);
    expect((await changesetOf(first.changeset.id)).changes.filter((c) => c.type === "relationship-add")).toEqual([]);
  }, SLOW);

  it("acceptLinks with view and pageSize accepts the links and answers with a bounded page (#1739)", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));

    clearModelCache();
    const run = ok(await handler({ changeset: first.changeset.name, acceptLinks: [{ edge: "TEST_FILE_NAME" }], view: {}, pageSize: 1, rootPath }));
    expect(run.staged.relationships).toBe(1);
    expect(await relationshipIds(first.changeset.id)).toEqual([INFERRED_TEST]);
    expect(run.undecided.items.length).toBeLessThanOrEqual(1);
    expect(run.undecided.pageSize).toBe(1);

    // A page without view is still a read of the last run: refused, naming what to add.
    const paged = await handler({ changeset: first.changeset.name, acceptLinks: [{ all: true }], page: 2, rootPath });
    expect(JSON.stringify(paged)).toContain("page without view");
    // A list rides on the run (#2564): the answer carries it.
    clearModelCache();
    const listed = ok(await handler({ changeset: first.changeset.name, acceptDeletes: [{ all: true }], list: "groups", rootPath }));
    expect(listed.listRead).toMatchObject({ list: "groups" });
  }, SLOW);

  it("accepts suggested links in bulk, by evidence, as the agent's own decision", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));

    clearModelCache();
    const one = ok(await handler({ changeset: first.changeset.name, acceptLinks: [{ edge: "TEST_FILE_NAME" }], detail: "full", rootPath }));
    expect(one.staged.relationships).toBe(1);
    expect(one.suggested.accepted.links.items).toEqual([{ index: 0, matched: 1 }]);
    expect(await relationshipIds(first.changeset.id)).toEqual([INFERRED_TEST]);
    const staged = (await changesetOf(first.changeset.id)).changes.find((c) => c.type === "relationship-add")!;
    expect(staged.origin).toEqual({ by: "agent", suggestedBy: "edge:TEST_FILE_NAME" });
    expect(one.suggested.links.items.map((l: any) => l.key)).not.toContain(INFERRED_TEST);

    // An item that names nothing, or matches nothing, is said, not guessed at.
    clearModelCache();
    const bad = ok(await handler({ changeset: first.changeset.name, acceptLinks: [{}, { predicate: "serves" }], rootPath }));
    expect(bad.staged.relationships).toBe(0);
    expect(bad.suggested.accepted.links.problems).toEqual([expect.objectContaining({ index: 0 })]);
    expect(bad.suggested.accepted.links.matchedNothing).toEqual([1]);

    // The rest in one call.
    clearModelCache();
    const rest = ok(await handler({ changeset: first.changeset.name, acceptLinks: [{ all: true }], rootPath }));
    expect(rest.staged.relationships).toBe(2);
    expect(await relationshipIds(first.changeset.id)).toHaveLength(3);
  }, SLOW);

  it("a call that accepts links answers with counts: the links left show their total, and detail: full lists them (#1650)", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));

    clearModelCache();
    const one = ok(await handler({ changeset: first.changeset.name, acceptLinks: [{ edge: "TEST_FILE_NAME" }], rootPath, acceptSuggestions: false }));
    expect(one.staged.relationships).toBe(1);
    expect(one.suggested.accepted.links.items).toEqual([{ index: 0, matched: 1 }]);
    expect(one.suggested.links.total).toBe(2);
    expect(one.suggested.links.items).toEqual([]);
    expect(one.suggested.links.more).toContain("suggestedLinks");
    expect(one.undecided.items).toBeUndefined();
    expect(one.detailNote).toContain('detail: "full"');
    // What needs attention still comes back in full.
    clearModelCache();
    const bad = ok(await handler({ changeset: first.changeset.name, acceptLinks: [{}, { predicate: "serves" }], rootPath, acceptSuggestions: false }));
    expect(bad.suggested.accepted.links.problems).toEqual([expect.objectContaining({ index: 0 })]);
    expect(bad.suggested.accepted.links.matchedNothing).toEqual([1]);
    // The same call with detail: full lists the links left.
    clearModelCache();
    const full = ok(await handler({ changeset: first.changeset.name, acceptLinks: [{ predicate: "serves" }], detail: "full", rootPath, acceptSuggestions: false }));
    expect(full.suggested.links.items.length).toBe(2);
    expect(full.undecided.items.length).toBeGreaterThan(0);
  }, SLOW);

  it("rejecting a suggested link records it, and later runs don't suggest it", async () => {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    expect(first.suggested.links.items.map((l: any) => l.key)).toContain(`${HANDLER}::accesses::${SCHEMA}`);

    clearModelCache();
    const rejected = ok(await handler({ reject: [{ relationship: { source: HANDLER, predicate: "accesses", target: SCHEMA }, reason: "the code only reads a DTO" }], rootPath }));
    expect(rejected.notRelationships).toMatchObject({ total: 1 });

    clearModelCache();
    const again = ok(await handler({ changeset: first.changeset.name, acceptLinks: [{ all: true }], rootPath }));
    expect(again.staged.relationships).toBe(2);
    expect(await relationshipIds(first.changeset.id)).not.toContain(`${HANDLER}::accesses::${SCHEMA}`);
  }, SLOW);

  it("a rejected suggestion is decided for changeset_verify at once, not left to check until the next run", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    const first = ok(await handler({ rootPath }));
    const read = async () => (await readExtractionRecord(rootPath, { id: first.changeset.id, name: first.changeset.name }))!.suggestedLinks;
    expect(await read()).toContain(`${HANDLER}::accesses::${SCHEMA}`);

    clearModelCache();
    ok(await handler({ reject: [{ relationship: { source: HANDLER, predicate: "accesses", target: SCHEMA }, reason: "not in the code" }], rootPath }));
    const after = await read();
    expect(after).not.toContain(`${HANDLER}::accesses::${SCHEMA}`);
    expect(after).toContain(INFERRED_TEST);
  }, SLOW);

  it("deletes nothing without the agent: the element whose file is gone is a suggested delete", async () => {
    await indexed();
    await addToBase({
      layer: "application",
      type: "applicationcomponent",
      name: "Legacy Importer",
      attributes: { type: "internal" },
      sourceFile: "src/legacy/Importer.java",
      sourceSymbol: "Importer",
      sourceProvenance: "extracted",
    });
    const h = harness();
    h.changes.value = { base: "abc123", changed: new Set([OWNER_FILE]), deleted: new Map([["src/legacy/Importer.java", null]]) };
    const handler = createCodebaseExtractHandler(h.deps);

    const first = ok(await handler({ since: "main", rootPath }));
    expect(first.staged.deleted).toBeUndefined();
    expect(first.candidateDeletes.items).toEqual([expect.objectContaining({ id: "application.applicationcomponent.legacy-importer", evidence: "file-deleted" })]);
    expect((await changesetOf(first.changeset.id)).changes.filter((c) => c.type === "delete")).toEqual([]);
    expect(first.next.join(" ")).toContain("acceptDeletes");

    clearModelCache();
    const accepted = ok(await handler({ since: "main", changeset: first.changeset.name, acceptDeletes: [{ evidence: "file-deleted" }], rootPath }));
    expect(accepted.staged.deleted.items).toEqual([expect.objectContaining({ id: "application.applicationcomponent.legacy-importer" })]);
    const del = (await changesetOf(first.changeset.id)).changes.find((c) => c.type === "delete")!;
    expect(del.origin).toEqual({ by: "agent", suggestedBy: "candidate-delete:file-deleted" });
  }, SLOW);
});

describe("codebase_extract: a re-run into a large changeset narrows inside its range, and a timeout says how to go on (#1423)", () => {
  const SLOW = 120_000;

  async function firstRun(layers?: string[]) {
    await indexed();
    const h = harness();
    const handler = createCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath, ...(layers ? { layers } : {}) }));
    clearModelCache();
    return { h, handler, first };
  }

  it("takes fewer layers than the run had, keeps the run's own layers and cards, and counts what it did not read", async () => {
    const { handler, first } = await firstRun();
    const before = await storedRecord(first.changeset.id);
    expect(first.suggested.links.total).toBe(3);

    const narrower = ok(await handler({ changeset: first.changeset.name, layers: ["testing"], rootPath }));
    expect(narrower.scope.narrowed).toMatchObject({ runLayers: "all" });
    expect(narrower.scope.layers).toEqual(["testing"]);
    // The links this pass read plus the run's others it did not read are the run's suggestions: none is lost.
    expect(narrower.suggested.links.total + narrower.scope.narrowed.suggestedLinksElsewhere).toBe(3);
    const after = await storedRecord(first.changeset.id);
    expect(after.layers).toBeNull();
    expect(after.cards.map((c: any) => c.cardId).sort()).toEqual(before.cards.map((c: any) => c.cardId).sort());
    expect(after.suggestedLinks.map((l: any) => l.key).sort()).toEqual(before.suggestedLinks.map((l: any) => l.key).sort());
  }, SLOW);

  it("still refuses layers the run did not have", async () => {
    const { handler, first } = await firstRun(["testing"]);
    const r = fail(await handler({ changeset: first.changeset.name, layers: ["api"], rootPath }));
    expect(r.error).toContain("holds another run's extraction");
    expect(r.error).toContain("layers: api");
  }, SLOW);

  it("narrows to files, and leaves the cards outside them in the record", async () => {
    const { handler, first } = await firstRun();
    const before = await storedRecord(first.changeset.id);
    const narrower = ok(await handler({ changeset: first.changeset.name, files: [TEST_FILE], rootPath }));
    expect(narrower.scope.narrowed).toMatchObject({ by: ["files"], files: 1 });
    const after = await storedRecord(first.changeset.id);
    expect(after.cards.length).toBe(before.cards.length);
    expect(after.suggestedLinks.length).toBe(before.suggestedLinks.length);
  }, SLOW);

  it("forAdded reads only the files of elements the agent added, and says so when there are none", async () => {
    const { h, handler, first } = await firstRun();
    const none = ok(await handler({ changeset: first.changeset.name, forAdded: true, rootPath }));
    expect(none.nothingToRun).toBe(true);

    await new StagingAreaManager(rootPath, await Model.load(rootPath)).setActive(first.changeset.id);
    clearModelCache();
    ok(await modelAddHandler({ rootPath, layer: "data-model", type: "objectschema", name: "Pet Record", attributes: { type: "object" }, sourceFile: OWNER_FILE, sourceSymbol: "PetRecord", sourceProvenance: "extracted" } as any));
    clearModelCache();
    const run = ok(await handler({ changeset: first.changeset.name, forAdded: true, rootPath }));
    expect(run.scope.narrowed).toMatchObject({ by: ["forAdded"], files: 1 });
    expect(run.suggested.links.total + run.scope.narrowed.suggestedLinksElsewhere).toBeGreaterThanOrEqual(first.suggested.links.total - 1);
    expect(h.project.nodes.length).toBeGreaterThan(0);
  }, SLOW);

  it("forAdded with acceptLinks reads the files of the elements the run just staged (#1664)", async () => {
    const { handler, first } = await firstRun();
    // Without acceptLinks the elements the run staged are not read again.
    expect(ok(await handler({ changeset: first.changeset.name, forAdded: true, rootPath })).nothingToRun).toBe(true);
    const pass = ok(await handler({ changeset: first.changeset.name, forAdded: true, acceptLinks: [{ all: true }], rootPath }));
    expect(pass.nothingToRun).toBeUndefined();
    expect(pass.scope.narrowed).toMatchObject({ by: ["forAdded"] });
  }, SLOW);

  it("without a since, files takes exact paths: a folder or glob is refused, not matched against nothing", async () => {
    const { handler, first } = await firstRun();
    const r = fail(await handler({ changeset: first.changeset.name, files: ["src/owner/"], rootPath }));
    expect(r.error).toContain("exact file paths");
  }, SLOW);

  it("files and forAdded are refused when there is no run to narrow", async () => {
    await indexed();
    const r = fail(await createCodebaseExtractHandler(harness().deps)({ files: [TEST_FILE], rootPath }));
    expect(r.error).toContain("narrow a re-run");
  }, SLOW);

  it("a run past its budget says how far it got, with true totals, the exact calls, and that nothing was staged", async () => {
    const { h, handler, first } = await firstRun();
    const slow = createCodebaseExtractHandler({ ...h.deps, budgetMs: -1 });
    const rerun = fail(await slow({ changeset: first.changeset.name, rootPath }));
    expect(rerun.error).toContain("no card or change was staged");
    expect(rerun.error).toContain("the whole codebase");
    const calls = rerun.suggestions.join(" ");
    expect(calls).toContain(`codebase_extract with changeset: "${first.changeset.name}", forAdded: true`);
    expect(calls).toContain('files: ["<exact file>"]');
    clearModelCache();
    h.changes.value = { base: "abc123", changed: new Set([OWNER_FILE]), deleted: new Map() };
    const firstSlow = fail(await slow({ since: "main", changeset: "fresh-one", rootPath }));
    expect(firstSlow.suggestions.join(" ")).toContain('layers: ["<layer>"]');
    expect(handler).toBeDefined();
  }, SLOW);
});

describe("codebase_extract acceptLinks: one parent per target (#2047) and the items it takes (#2252)", () => {
  const SLOW = 120_000;
  const VIEW = (name: string) => `ux.view.${name}`;
  const CHIP = "ux.actioncomponent.chip";

  /** Two views and a subview that each render a Chip, and the elements of them in the model: a suggested composes link from each. */
  async function renderedBy() {
    await indexed();
    const h = harness();
    const fn = (file: string, name: string) => ({
      label: "Function",
      name,
      qualified_name: `${P}.${file.replace(/\.tsx?$/, "").replace(/\//g, ".")}.${name}`,
      file_path: file,
      start_line: 1,
      end_line: 9,
      source: `export function ${name}() {}`,
    });
    const panel = fn("src/ui/Panel.tsx", "Panel");
    const sheet = fn("src/ui/Sheet.tsx", "Sheet");
    const chip = fn("src/ui/Chip.tsx", "Chip");
    h.project.nodes.push(panel, sheet, chip);
    const jsx = { strategy: "lsp_ts_jsx_import", confidence: 0.95, candidates: 1, callee: "Chip", importance: 4 };
    h.project.edges.push(
      { type: "CALLS", from: panel.qualified_name, to: chip.qualified_name, evidence: jsx },
      { type: "CALLS", from: sheet.qualified_name, to: chip.qualified_name, evidence: jsx }
    );
    const handler = createRealCodebaseExtractHandler(h.deps);
    // The as-built side is made by codebase_extract with intent (a plan made by changeset_create is never extracted into, #2050).
    const created = ok(await handler({ changeset: "render-links", intent: "the views that render a chip", rootPath }));
    const first = { changeset: { id: created.changeset.id as string, name: "render-links" } };
    const element = (type: string, name: string, file: string, attributes?: Record<string, unknown>) => ({
      layer: "ux",
      type,
      name,
      ...(attributes ? { attributes } : {}),
      sourceFile: file,
      sourceSymbol: name,
      sourceProvenance: "extracted" as const,
    });
    ok(
      await modelAddHandler({
        elements: [
          element("view", "Panel", panel.file_path, { type: "page" }),
          element("view", "Sheet", sheet.file_path, { type: "page" }),
          element("actioncomponent", "Chip", chip.file_path, { type: "button" }),
        ],
        rootPath,
      })
    );
    clearModelCache();
    return { handler, first };
  }

  it("does not stage a second composes parent: it stays a suggestion with the parent it has on its card", async () => {
    const { handler, first } = await renderedBy();
    const run = ok(await handler({ changeset: first.changeset.name, acceptLinks: [{ predicate: "composes" }], detail: "full", rootPath }));
    // One of the two views is staged; the other would be a second parent of the chip.
    expect(run.staged.relationships).toBe(1);
    const staged = (await relationshipIds(first.changeset.id))[0];
    const conflicting = staged.startsWith(VIEW("panel")) ? VIEW("sheet") : VIEW("panel");
    const held = staged.split("::")[0];
    const link = run.suggested.links.items.find((l: any) => l.key === `${conflicting}::composes::${CHIP}`);
    expect(link.conflict.holder).toBe(`${held} --[composes]--> ${CHIP}`);
    expect(link.conflict.message).toContain(`${CHIP} already has a "composes" parent, ${held} (accepted earlier in this call)`);
    expect(link.conflict.message).toContain("Not staged");
    expect(link.conflict.message).toContain("reject this suggestion");
    expect(run.suggested.accepted.links.notStaged.count).toBe(1);
    expect(run.suggested.accepted.links.notStaged.message).toContain("Nothing was rejected");
    // Nothing is recorded as rejected: the suggestion is still offered on the next run.
    clearModelCache();
    const again = ok(await handler({ changeset: first.changeset.name, detail: "full", rootPath }));
    expect(again.suggested.links.items.map((l: any) => l.key)).toContain(`${conflicting}::composes::${CHIP}`);
  }, SLOW);

  it("names a parent the model or the changeset already has, whatever type it is, before anything is accepted", async () => {
    const { handler, first } = await renderedBy();
    // A subview composes the chip: its own entry is many-to-many, but the chip has its parent.
    ok(await modelAddHandler({ elements: [{ layer: "ux", type: "subview", name: "inspector" }], rootPath }));
    const added = parse(await relationshipAddHandler({ relationships: [{ source: "ux.subview.inspector", predicate: "composes", target: CHIP }], detail: "full", rootPath } as any));
    expect(added.results[0].status).toBe("staged");
    clearModelCache();
    const looked = ok(await handler({ changeset: first.changeset.name, detail: "full", rootPath }));
    for (const view of ["panel", "sheet"]) {
      const link = looked.suggested.links.items.find((l: any) => l.key === `${VIEW(view)}::composes::${CHIP}`);
      expect(link.conflict.holder).toBe(`ux.subview.inspector --[composes]--> ${CHIP}`);
      expect(link.conflict.message).toContain('"composes" is one-to-many, so a target takes one');
    }
    clearModelCache();
    const run = ok(await handler({ changeset: first.changeset.name, acceptLinks: [{ all: true }], rootPath }));
    expect(run.staged.relationships).toBe(0);
    expect(run.suggested.accepted.links.notStaged.count).toBe(2);
    expect(await relationshipIds(first.changeset.id)).toEqual(["ux.subview.inspector::composes::" + CHIP]);
  }, SLOW);

  it("a parent this call deletes still holds the slot: the card says to accept the link again once the delete is staged", async () => {
    const { handler, first } = await renderedBy();
    // A view whose code is gone composes the chip; the code moved to Panel and Sheet.
    ok(await modelAddHandler({ elements: [{ layer: "ux", type: "view", name: "Gone", attributes: { type: "page" }, sourceFile: "src/ui/Gone.tsx", sourceSymbol: "Gone", sourceProvenance: "extracted" }], rootPath }));
    ok(await relationshipAddHandler({ relationships: [{ source: VIEW("gone"), predicate: "composes", target: CHIP }], rootPath } as any));
    clearModelCache();
    const run = ok(await handler({ changeset: first.changeset.name, acceptLinks: [{ predicate: "composes" }], acceptDeletes: { ids: [VIEW("gone")] }, detail: "full", rootPath }));
    const link = run.suggested.links.items.find((l: any) => l.key === `${VIEW("panel")}::composes::${CHIP}`);
    expect(link.conflict.holder).toBe(`${VIEW("gone")} --[composes]--> ${CHIP}`);
    expect(link.conflict.message).toContain("names an element this call's acceptDeletes deletes");
    expect(link.conflict.message).toContain("Accept this link again once the delete is staged");
    expect(link.conflict.message).not.toContain("relationship_delete");
  }, SLOW);

  it("an acceptLinks item takes a reason and keeps it on the staged link's origin (#2252)", async () => {
    const { handler, first } = await renderedBy();
    const run = ok(await handler({ changeset: first.changeset.name, acceptLinks: [{ edge: "CALLS", predicate: "composes", reason: "the views render the chip" }], rootPath }));
    expect(run.staged.relationships).toBe(1);
    const change = (await changesetOf(first.changeset.id)).changes.find((c) => c.type === "relationship-add")!;
    expect(change.origin).toMatchObject({ by: "agent", reason: "the views render the chip" });
    // changeset_show and the brief say it in the origin's line.
    expect(originLabel(change.origin!)).toBe("agent accepted edge:CALLS: the views render the chip");
  }, SLOW);

  it("an item with an unknown key names it and the keys an item takes, sent as an object or as JSON text (#2252)", async () => {
    const { handler, first } = await renderedBy();
    const schema = registeredInputSchema("codebase_extract", codebaseExtractTool.inputSchema);
    const refused = schema.safeParse({ acceptLinks: [{ predicate: "composes", why: "x" }] });
    expect(refused.success).toBe(false);
    expect(JSON.stringify(refused.error?.issues)).toContain("An acceptLinks[] item doesn't take 'why'");
    expect(schema.safeParse({ acceptLinks: [{ predicate: "composes", reason: "the views render it" }] }).success).toBe(true);
    const asText = fail(await handler({ changeset: first.changeset.name, acceptLinks: JSON.stringify([{ predicate: "composes", why: "x" }]), rootPath }));
    expect(asText.error).toContain("An acceptLinks[] item doesn't take 'why'");
    expect(asText.error).toContain("It takes: edge, predicate, files, source, target, minConfidence, keys, all, reason");
    expect(asText.suggestions.join(" ")).toContain("reason");
    // JSON text that is a valid item is read as the item.
    clearModelCache();
    const run = ok(await handler({ changeset: first.changeset.name, acceptLinks: JSON.stringify([{ edge: "CALLS", predicate: "composes", reason: "rendered" }]), rootPath }));
    expect(run.staged.relationships).toBe(1);
    // A string that is neither says what an item takes, reason included.
    const bad = fail(await handler({ changeset: first.changeset.name, acceptLinks: "composes", rootPath }));
    expect(bad.error).toContain("'composes' is not an item");
    expect(bad.suggestions.join(" ")).toContain("minConfidence, keys, all, reason");
  }, SLOW);
});

describe("codebase_extract lists answer: after a run that staged nothing, after HEAD moved, and from a preview (#2054, #2073, #2433)", () => {
  /** A since run of one file, its one card rejected, and a run again: nothing is staged and nothing is left. */
  async function emptyRun() {
    await indexed();
    const h = harness();
    h.changes.value = {
      base: HEAD,
      changed: new Set([SERVICE_FILE]),
      deleted: new Map(),
    };
    const handler = createRealCodebaseExtractHandler(h.deps);
    ok(await handler({ since: "HEAD", rootPath }));
    const card = JSON.parse(await readFile(PENDING(), "utf-8")).cards[0];
    ok(
      await handler({
        reject: [{ card: card.cardId, reason: "wiring" }],
        rootPath,
      }),
    );
    const empty = ok(await handler({ since: "HEAD", rootPath }));
    expect(empty.changeset).toBeNull();
    expect(existsSync(PENDING())).toBe(false);
    return { h, handler };
  }

  /** The code moves on to a commit that touched no source file: the index is taken there again. */
  async function moveHead(h: Harness) {
    h.head.value = NEW_HEAD;
    await writeIndexMeta({ ...META, git_head: NEW_HEAD }, rootPath, "cbm");
  }

  it("view and list after a run that staged nothing and left nothing answer that run's empty lists, in one line saying no changeset was made (#2054)", async () => {
    const { handler } = await emptyRun();
    const read = ok(await handler({ view: {}, rootPath }));
    expect(read.changeset).toBeNull();
    expect(read.pending).toContain("staged nothing");
    expect(read.pending).toContain("no changeset was made");
    expect(read.undecided).toMatchObject({ total: 0 });
    for (const list of ["suggestedLinks", "impacted", "suggestedUpdates", "candidateDeletes"]) {
      expect(ok(await handler({ list: list as any, rootPath }))).toMatchObject({
        list,
        total: 0,
        items: [],
      });
    }
    // The record of the run names the run's own range, not the default name of another.
    expect(read.scope.since).toBe("HEAD");
    // A run that leaves something replaces it.
    ok(await handler({ rootPath }));
    expect(existsSync(join(rootPath, ".dr", "analyzers", "extract", "last-run.json"))).toBe(false);
  });

  it("view and list after HEAD moved read the run's record, saying the code moved, and offer none of its cards to decide (#2054)", async () => {
    await indexed();
    const h = harness();
    const handler = createRealCodebaseExtractHandler(h.deps);
    const first = ok(await handler({ rootPath }));
    expect(first.changeset).toBeNull();
    // A run that staged nothing says so in one line, and what to call next, without the changeset_create alternative (it is in next).
    expect(first.message).toContain("Nothing was staged, so no changeset was made.");
    expect(first.message).not.toContain("changeset_create");
    expect(first.message.length).toBeLessThan(450);
    const total = first.undecided.total;
    expect(total).toBeGreaterThan(0);
    await moveHead(h);
    const read = ok(await handler({ view: {}, rootPath }));
    expect(read.undecided.total).toBe(total);
    expect(read.stale).toMatchObject({
      readAt: HEAD.slice(0, 7),
      now: NEW_HEAD.slice(0, 7),
    });
    // The exact run call that reads the code as it is now (#2538).
    expect(read.stale.note).toContain('call codebase_extract with changeset: "extract-1111111" to read the code as it is now');
    const listed = ok(await handler({ list: "suggestedLinks", rootPath }));
    expect(listed).toMatchObject({ list: "suggestedLinks" });
    expect(listed.stale).toBeDefined();
    // The record is still there to read again: a read removes nothing.
    expect(existsSync(PENDING())).toBe(true);
    // A run at the new commit replaces it, as before.
    ok(await handler({ rootPath }));
    expect(JSON.parse(await readFile(PENDING(), "utf-8")).gitHead).toBe(NEW_HEAD);
    expect(ok(await handler({ view: {}, rootPath })).stale).toBeUndefined();
  });

  it("view and list after HEAD moved on a run that left nothing read its empty record (#2054)", async () => {
    const { h, handler } = await emptyRun();
    await moveHead(h);
    const read = ok(await handler({ view: {}, rootPath }));
    expect(read.undecided).toMatchObject({ total: 0 });
    expect(read.stale).toMatchObject({
      readAt: HEAD.slice(0, 7),
      now: NEW_HEAD.slice(0, 7),
    });
    expect(ok(await handler({ list: "suggestedLinks", rootPath }))).toMatchObject({
      total: 0,
      items: [],
    });
  });

  it("a read with no record says nothing was read or created under that name, and the calls that read what there is (#2054, #2073)", async () => {
    await indexed();
    const h = harness();
    const handler = createRealCodebaseExtractHandler(h.deps);
    const none = fail(await handler({ view: {}, changeset: "never-run", rootPath }));
    expect(none.error).toContain("nothing has been read or created under that name");
    expect(none.suggestions.join(" ")).toContain('codebase_extract with changeset: "never-run", without page, view or list');
    // Another run's waiting cards are named, with the call that reads them.
    ok(await handler({ rootPath }));
    const other = fail(await handler({ view: {}, changeset: "never-run", rootPath }));
    expect(other.suggestions.join(" ")).toContain('changeset: "extract-1111111"');
  });

  it("a read naming a plan is refused with nothing read, staged or created, not pointed at a run into it (#2054)", async () => {
    await indexed();
    const h = harness();
    const handler = createRealCodebaseExtractHandler(h.deps);
    ok(await changesetCreateHandler({ name: "a-plan", rootPath }));
    const none = fail(await handler({ list: "impacted", changeset: "a-plan", rootPath }));
    expect(none.error).toContain("Nothing was read, staged or created");
  });

  it("a refusal for a taken changeset name says nothing was created (#2054)", async () => {
    await indexed();
    const h = harness();
    const handler = createRealCodebaseExtractHandler(h.deps);
    ok(
      await changesetCreateHandler({
        name: "my-plan",
        description: "a plan",
        rootPath,
      }),
    );
    const refused = fail(await handler({ changeset: "my-plan", intent: "extract", rootPath }));
    expect(refused.error).toContain("Nothing was read, staged or created");
  });

  it("a preview's pointer names the list that lists what it counts, and a read without preview says a preview's lists need it (#2073)", async () => {
    await indexed();
    await addToBase({
      layer: "technology",
      type: "artifact",
      name: "ConfigMap app-config",
      attributes: { artifactType: "configuration" },
      sourceFile: "k8s/base/config.yml",
      sourceSymbol: "ConfigMap/app-config",
      sourceProvenance: "extracted",
    });
    const h = harness();
    const configMap = (file: string, scope: string): FakeNode => ({
      label: "Resource",
      name: "yml::core/ConfigMap/-/app-config",
      cbm_name: "ConfigMap/app-config",
      qualified_name: `${P}.${scope}::core/ConfigMap/-/app-config`,
      file_path: file,
      start_line: 1,
      end_line: 8,
    });
    h.project = {
      nodes: [
        configMap("k8s/base/config.yml", "k8s.base.config.yml"),
        configMap("k8s/overlays/prod/config.yml", "k8s.overlays.prod.config.yml"),
      ],
      edges: [],
    };
    const handler = createRealCodebaseExtractHandler(h.deps);
    const previewed = ok(await handler({ rootPath, preview: true }));
    expect(previewed.suggested.updates).toMatchObject({ total: 1 });
    expect(previewed.suggested.updates.more).toContain(
      'Call codebase_extract with preview: true, list: "suggestedUpdates"',
    );
    // The call it names lists them.
    expect(ok(await handler({ rootPath, preview: true, list: "suggestedUpdates" }))).toMatchObject({
      preview: true,
      total: 1,
      items: [
        expect.objectContaining({
          id: "technology.artifact.config-map-app-config",
        }),
      ],
    });
    // Without preview there is no run to read: the refusal says a preview's lists are read with preview: true.
    const refused = fail(await handler({ rootPath, list: "suggestedUpdates" }));
    expect(refused.suggestions.join(" ")).toContain("preview: true");
  });

  it("a compact answer lists the content changes it counts, and a list shown with no items names the call that lists it (#2433)", async () => {
    await indexed();
    const h = harness();
    const files: Record<string, string> = {
      "integration/three-act/act1.layer.json": "{}",
      "integration/three-act/act2.layer.json": "{}",
    };
    h.deps.codebaseFiles = () => ({
      files: Object.keys(files),
      read: (f) => files[f],
    });
    h.changes.value = {
      base: "abc123",
      changed: new Set(Object.keys(files)),
      deleted: new Map(),
    };
    const handler = createRealCodebaseExtractHandler(h.deps);
    const compact = ok(await handler({ since: "main", detail: "compact", rootPath }));
    expect(compact.contentChanges.total).toBeGreaterThan(0);
    expect(compact.contentChanges.items).toHaveLength(compact.contentChanges.total);
    expect(compact.message).toContain('list: "contentChanges"');
    // A bulk list a compact answer shows only as a count says the call that lists it, not "the rest from offset 0".
    const whole = ok(
      await createCodebaseExtractHandler(harness().deps)({
        changeset: "whole-run",
        detail: "compact",
        rootPath,
      }),
    );
    const links = whole.suggested.links;
    expect(links, JSON.stringify(Object.keys(whole.suggested))).toBeDefined();
    expect(links.total).toBeGreaterThan(0);
    expect(links.items).toEqual([]);
    expect(links.more).toContain('list: "suggestedLinks"');
    expect(links.more).toContain(`None of the ${links.total}`);
  });
});

describe("codebase_extract: suggestedLinks is read by the conditions acceptLinks takes (#2476)", () => {
  const SLOW = 120_000;

  it("lists the links a filter covers, with how many were suggested in all and the groups of the ones listed", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    const first = ok(await handler({ rootPath }));
    expect(first.suggested.links.total).toBe(3);
    const all = ok(await handler({ list: "suggestedLinks", rootPath }));
    expect(all.total).toBe(3);
    expect(all.linkFilter).toBeUndefined();
    expect(all.byEdge.reduce((n: number, e: any) => n + e.count, 0)).toBe(3);

    const byEdge = ok(await handler({ list: "suggestedLinks", linkFilter: { edge: "TEST_FILE_NAME" }, rootPath }));
    expect(byEdge).toMatchObject({ list: "suggestedLinks", total: 1, suggestedInAll: 3, linkFilter: { edge: "TEST_FILE_NAME" } });
    expect(byEdge.items.map((l: any) => l.key)).toEqual([INFERRED_TEST]);
    expect(byEdge.byEdge).toEqual([{ value: "TEST_FILE_NAME", count: 1 }]);
    expect(byEdge.byPredicate).toEqual([{ value: "tests", count: 1 }]);

    const byPredicate = ok(await handler({ list: "suggestedLinks", linkFilter: { predicate: "accesses" }, rootPath }));
    expect(byPredicate.items.length).toBeGreaterThan(0);
    expect(byPredicate.items.every((l: any) => l.predicate === "accesses")).toBe(true);
    expect(byPredicate.total).toBe(byPredicate.items.length);

    const bySource = ok(await handler({ list: "suggestedLinks", linkFilter: { source: HANDLER, target: SCHEMA }, rootPath }));
    expect(bySource.items.map((l: any) => l.key)).toEqual([`${HANDLER}::accesses::${SCHEMA}`]);
    expect(ok(await handler({ list: "suggestedLinks", linkFilter: { keys: [INFERRED_TEST] }, rootPath })).total).toBe(1);
    // An item of the call sites' files: the test's file for a tests link.
    expect(ok(await handler({ list: "suggestedLinks", linkFilter: { files: TEST_FILE }, rootPath })).items.map((l: any) => l.key)).toContain(INFERRED_TEST);
  }, SLOW);

  it("acceptLinks and decide with list answer with that list read from their run, the links left (#2564)", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ changeset: "links-left", rootPath }));
    clearModelCache();
    const accepted = ok(await handler({ changeset: "links-left", acceptLinks: [{ edge: "TEST_FILE_NAME" }], list: "suggestedLinks", rootPath }));
    expect(accepted.suggested.accepted.links.items[0].matched).toBe(1);
    // The same call as the second one it used to take: the list read from the record the run left.
    expect(accepted.listRead).toMatchObject({ list: "suggestedLinks" });
    expect(accepted.listRead.items).toHaveLength(accepted.listRead.total);
    expect(accepted.listRead.items.map((l: any) => l.key)).not.toContain(INFERRED_TEST);
    clearModelCache();
    expect(ok(await handler({ list: "suggestedLinks", changeset: "links-left", rootPath })).total).toBe(accepted.listRead.total);

    // decide takes list the same way, with the list's own paging and filter.
    clearModelCache();
    const decided = ok(
      await handler({ changeset: "links-left", decide: [{ where: { files: "src/**" }, as: "none", reason: "nothing here is an element" }], list: "suggestedLinks", limit: 1, rootPath })
    );
    expect(decided.listRead).toMatchObject({ list: "suggestedLinks" });
    expect(decided.listRead.items.length).toBeLessThanOrEqual(1);
    expect(decided.listRead.total).toBeGreaterThanOrEqual(decided.listRead.items.length);
    // A call that reads without deciding is unchanged, and one that decides without list has no listRead.
    expect(ok(await handler({ changeset: "links-left", acceptLinks: [{ edge: "CALLS" }], rootPath })).listRead).toBeUndefined();
  }, SLOW);

  it("a list read before any run is an error naming the exact calls that make a run (#2581)", async () => {
    await indexed();
    const handler = createRealCodebaseExtractHandler(harness().deps);
    for (const list of ["suggestedLinks", "impacted", "planCoverage"] as const) {
      const none = fail(await handler({ list, rootPath }));
      expect(none.error).toContain("No run has been made in this checkout yet");
      const calls = none.suggestions.join("\n");
      expect(calls).toContain("codebase_extract with no page, view or list");
      expect(calls).toContain('codebase_extract with since: "main"');
    }
    // A run is the call it names: after it, the same list answers.
    ok(await handler({ rootPath }));
    expect(ok(await handler({ list: "suggestedLinks", rootPath }))).toMatchObject({ list: "suggestedLinks" });
  }, SLOW);

  it("lists exactly the links an acceptLinks item with the same conditions stages (one rule)", async () => {
    await indexed();
    const filters: Array<Record<string, unknown>> = [{ edge: "TEST_FILE_NAME" }, { predicate: "accesses" }, { files: TEST_FILE }, { minConfidence: 0.5 }, { predicate: ["tests", "accesses"], edge: ["CALLS", "TEST_FILE_NAME"] }];
    for (const [i, filter] of filters.entries()) {
      const handler = createCodebaseExtractHandler(harness().deps);
      const changeset = `links-${i}`;
      ok(await handler({ changeset, rootPath }));
      clearModelCache();
      const read = ok(await handler({ list: "suggestedLinks", linkFilter: filter, changeset, rootPath }));
      clearModelCache();
      const accepted = ok(await handler({ changeset, acceptLinks: [filter], rootPath }));
      expect(accepted.suggested.accepted.links.items[0].matched, JSON.stringify(filter)).toBe(read.total);
    }
  }, SLOW);

  it("says so when nothing meets the filter, and when minConfidence misses links that record none", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    const none = ok(await handler({ list: "suggestedLinks", linkFilter: { predicate: "no-such-predicate" }, rootPath }));
    expect(none).toMatchObject({ total: 0, items: [], suggestedInAll: 3 });
    expect(none.matchedNothing).toContain("3 are suggested in all");
    // The inferred tests link has no resolution confidence: a minConfidence cannot match it, and the answer says why.
    const confidence = ok(await handler({ list: "suggestedLinks", linkFilter: { edge: "TEST_FILE_NAME", minConfidence: 0.1 }, rootPath }));
    expect(confidence.total).toBe(0);
    expect(confidence.noRecordedConfidence).toContain("record no resolution confidence");
  }, SLOW);

  it("pages a filtered list with the filter in the call that reads the rest, and refuses a filter that reads nothing", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    const page = ok(await handler({ list: "suggestedLinks", linkFilter: { minConfidence: 0 }, limit: 1, rootPath }));
    if (page.total > 1) expect(page.more).toContain('linkFilter: {"minConfidence":0}');
    const wide = ok(await handler({ list: "suggestedLinks", linkFilter: { predicate: ["tests", "accesses", "realizes"] }, limit: 1, rootPath }));
    expect(wide.total).toBe(3);
    expect(wide.more).toContain('linkFilter: {"predicate":["tests","accesses","realizes"]}');
    expect(wide.more).toContain("offset: 1");

    expect(fail(await handler({ list: "suggestedLinks", linkFilter: {}, rootPath })).error).toContain("names no condition");
    expect(fail(await handler({ linkFilter: { edge: "CALLS" }, rootPath })).error).toContain('reads list: "suggestedLinks"');
    expect(fail(await handler({ list: "impacted", linkFilter: { edge: "CALLS" }, rootPath })).error).toContain('this call has list: "impacted"');
    // all and reason decide, so they are no condition of a read.
    expect(fail(await handler({ list: "suggestedLinks", linkFilter: { all: true } as any, rootPath })).error).toContain("names no condition");
  }, SLOW);
});

describe("codebase_extract: a list read moves on, and takes back the keys it hands out (#2595, #2596)", () => {
  const SLOW = 120_000;
  const LISTS = ["suggestedLinks", "candidateDeletes", "groups", "notElements", "notRelationships", "planCoverage", "impacted", "storeCandidates"] as const;

  async function stagedChangesets() {
    clearModelCache();
    const model = await Model.load(rootPath);
    return (await new StagingAreaManager(rootPath, model).list()).filter((c) => c.status === "staged");
  }

  it("refuses limit: 0 on a list read, naming the range, and applies nothing it was sent with", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ changeset: "zero-limit", rootPath }));
    clearModelCache();
    for (const list of LISTS) {
      const refused = fail(await handler({ list, limit: 0, rootPath }));
      expect(refused.error, list).toContain("limit takes a whole number of 1 or more");
      expect(refused.suggestions.join("\n"), list).toContain(`codebase_extract with list: "${list}"`);
    }
    // A decision sent with the list is not applied when the list can't be read: refused first, nothing staged.
    const before = await stagedChangesets();
    const refused = fail(await handler({ changeset: "zero-limit", acceptLinks: [{ all: true }], list: "suggestedLinks", limit: 0, rootPath }));
    expect(refused.error).toContain("limit takes a whole number of 1 or more");
    clearModelCache();
    expect(await stagedChangesets()).toEqual(before);
    expect(ok(await handler({ list: "suggestedLinks", changeset: "zero-limit", rootPath })).total).toBe(3);
    // limit: 0 stays a batch report's: the counts without the items.
    const report = ok(await handler({ changeset: "zero-limit", acceptLinks: [{ edge: "TEST_FILE_NAME" }], limit: 0, rootPath }));
    expect(report.suggested.accepted.links.items[0].matched).toBe(1);
  }, SLOW);

  it("reads every list to its end: each next-page call moves the offset on and the pages are the whole list", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ rootPath }));
    for (const list of LISTS) {
      for (const limit of [1, 2, undefined]) {
        clearModelCache();
        let offset = 0;
        let seen = 0;
        let total = -1;
        for (let pages = 0; ; pages++) {
          expect(pages, `${list} limit ${limit}: no end in sight`).toBeLessThan(500);
          const read = ok(await handler({ list, ...(limit === undefined ? {} : { limit }), offset, rootPath }));
          total = read.total;
          const returned = (read.items ?? []).length;
          seen += returned;
          if (read.nextOffset === undefined) break;
          // Something was listed, and the call that reads on names an offset past this page's.
          expect(returned, `${list} limit ${limit} offset ${offset} lists nothing yet says there is more`).toBeGreaterThan(0);
          expect(read.nextOffset, `${list} limit ${limit}`).toBe(offset + returned);
          expect(read.more, list).toContain(`offset: ${read.nextOffset}`);
          offset = read.nextOffset;
        }
        expect(seen, `${list} limit ${limit}`).toBe(total);
      }
    }
  }, SLOW);

  it("hands out keys the calls that take them accept: a suggested link's key reads, accepts, rejects and clears", async () => {
    await indexed();
    const handler = createCodebaseExtractHandler(harness().deps);
    ok(await handler({ changeset: "keys", rootPath }));
    clearModelCache();
    const keys: string[] = ok(await handler({ list: "suggestedLinks", changeset: "keys", rootPath })).items.map((l: any) => l.key);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      clearModelCache();
      // list's own linkFilter, and the acceptLinks item that stages it, read the key as the same link.
      expect(ok(await handler({ list: "suggestedLinks", linkFilter: { keys: [key] }, changeset: "keys", rootPath })).total, key).toBe(1);
      // reject takes it, whichever form it is sent in, as a decision about that one link.
      const rejected = ok(await handler({ reject: [{ relationship: key, reason: "checked in the code" }], changeset: "keys", preview: true, rootPath }));
      expect(JSON.stringify(rejected), key).toContain("would-record");
    }
    clearModelCache();
    const accepted = ok(await handler({ acceptLinks: [{ keys }], changeset: "keys", rootPath }));
    expect(accepted.suggested.accepted.links.items[0].matched).toBe(keys.length);
  }, SLOW);
});

describe("codebase_extract: a read with no changeset names the other records (#2483), and counts say one number and one unit (#2160, #2226)", () => {
  const SLOW = 120_000;

  it("names a newer preview and an older run's waiting cards, each with the call that reads it", async () => {
    await indexed();
    const h = harness();
    const handler = createRealCodebaseExtractHandler(h.deps);
    const run = ok(await handler({ rootPath }));
    expect(run.changeset).toBeNull();
    // Nothing else is there to name.
    const alone = ok(await handler({ view: {}, rootPath }));
    expect(alone.otherRecords).toBeUndefined();

    // A preview made after the run: read only with preview: true.
    ok(await handler({ preview: true, rootPath }));
    const read = ok(await handler({ view: {}, rootPath }));
    expect(read.otherRecords).toContain("a newer preview");
    expect(read.otherRecords).toContain("call codebase_extract with preview: true and the same view or list");
    expect(ok(await handler({ list: "suggestedLinks", rootPath })).otherRecords).toContain("a newer preview");
    // Naming the changeset asks for that record: no line about the others. And a read of the preview itself names none.
    expect(ok(await handler({ view: {}, changeset: run.changeset?.name ?? `extract-${HEAD.slice(0, 7)}`, rootPath })).otherRecords).toBeUndefined();
    expect(ok(await handler({ view: {}, preview: true, rootPath })).otherRecords).toBeUndefined();
  }, SLOW);

  it("names the waiting cards of an older run beside the last run that left nothing", async () => {
    await indexed();
    const h = harness();
    const handler = createRealCodebaseExtractHandler(h.deps);
    // An older run leaves its cards waiting under its own name.
    const older = ok(await handler({ rootPath }));
    expect(older.changeset).toBeNull();
    const waiting = JSON.parse(await readFile(join(rootPath, ".dr", "analyzers", "extract", "pending.json"), "utf-8"));
    // A newer run of another range leaves no card and no changeset: its record is the last run's.
    h.changes.value = { base: HEAD, changed: new Set(), deleted: new Map() };
    const newer = ok(await handler({ since: "HEAD", rootPath }));
    expect(newer.changeset).toBeNull();
    const lastRun = join(rootPath, ".dr", "analyzers", "extract", "last-run.json");
    expect(existsSync(lastRun)).toBe(true);
    expect(existsSync(join(rootPath, ".dr", "analyzers", "extract", "pending.json"))).toBe(true);
    // The read takes the newer record (the last run's) and names the older run's waiting cards, with the call that reads them.
    const read = ok(await handler({ view: {}, rootPath }));
    expect(read.scope.since).toBe("HEAD");
    expect(read.otherRecords).toContain(`the waiting cards of '${waiting.changesetName}'`);
    expect(read.otherRecords).toContain("an older run");
    expect(read.otherRecords).toContain(`changeset: "${waiting.changesetName}"`);
    // That call reads them.
    const them = ok(await handler({ view: {}, changeset: waiting.changesetName, rootPath }));
    expect(them.scope.since).toBeNull();
    expect(them.undecided.total).toBeGreaterThan(0);
  }, SLOW);

  it("a compact answer leads with the open count, and every count of the open cards is that number (#2160, #2226)", async () => {
    await indexed();
    const h = harness();
    const first = ok(await createCodebaseExtractHandler(h.deps)({ detail: "compact", rootPath }));
    expect(Object.keys(first)[0]).toBe("open");
    expect(first.open).toMatchObject({ cards: first.undecided.total, list: "view: {}" });
    expect(first.cards.open).toBe(first.open.cards);
    expect(first.budget.open).toBe(first.open.cards);
    expect(first.interpret.cards).toBe(first.open.cards);
    // The analyzer's own tally is named for what it is, apart, and its decided and rejected are not decisions.
    expect(first.cards.tier0.cards).toBeGreaterThanOrEqual(first.open.cards);
    // A compact answer leaves the reading notes out (#2235); the full report names the tally.
    expect(first.cards.note).toBeUndefined();
    const full = ok(await createCodebaseExtractHandler(harness().deps)({ detail: "full", rootPath }));
    expect(full.cards.note).toContain("tier0");
  }, SLOW);

  it("contentChanges.total and the message count the same thing, folders, and say so; the files in them are counted beside (#2226, #2618)", async () => {
    await indexed();
    const h = harness();
    const files: Record<string, string> = {
      "integration/three-act/act1.layer.json": "{}",
      "integration/three-act/act2.layer.json": "{}",
      "integration/other/act3.layer.json": "{}",
    };
    h.deps.codebaseFiles = () => ({ files: Object.keys(files), read: (f) => files[f] });
    h.changes.value = { base: "abc123", changed: new Set(Object.keys(files)), deleted: new Map() };
    const run = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", detail: "compact", acceptSuggestions: false, rootPath }));
    expect(run.contentChanges.total).toBe(run.contentChanges.items.length);
    expect(run.contentChanges.total).toBe(2);
    // A compact answer to a call that decides counts them, and names the list call (#2720).
    const decided = ok(await createCodebaseExtractHandler(h.deps)({ since: "main", detail: "compact", rootPath }));
    expect(decided.contentChanges).toMatchObject({ total: 2, files: 3, unit: "folders", items: [] });
    expect(JSON.stringify(decided.contentChanges)).toContain("contentChanges");
    expect(run.contentChanges.unit).toBe("folders");
    expect(run.contentChanges.files).toBe(3);
    // The message leads with the same count as the total, then the files.
    expect(run.message).toContain("in 2 folder(s) (3 file(s) in all)");
    expect(run.message).toContain("contentChanges.total counts the folders (unit: \"folders\"), its files the files");
    // The list read says the same: its total is folders, files beside it.
    const listed = ok(await createCodebaseExtractHandler(h.deps)({ list: "contentChanges", rootPath }));
    expect(listed.total).toBe(2);
    expect(listed.unit).toBe("folders");
    expect(listed.files).toBe(3);
    // A page of the list keeps both counts of the whole: the total is not the page's length.
    const paged = ok(await createCodebaseExtractHandler(h.deps)({ list: "contentChanges", limit: 1, offset: 1, rootPath }));
    expect(paged.items).toHaveLength(1);
    expect(paged.total).toBe(2);
    expect(paged.unit).toBe("folders");
    expect(paged.files).toBe(3);
  }, SLOW);
});

describe("codebase_extract: a base edit after the changeset first updated the element (#2732)", () => {
  it("stages the code's value over the base's once, and finds nothing left to update on the next run", async () => {
    await indexed();
    await addToBase({
      layer: "api",
      type: "operation",
      name: "Show Owner",
      attributes: { operationId: "show-owner", summary: "Show an owner", tags: "owners", http_path: "/owners/{ownerId}" },
      sourceFile: CONTROLLER_FILE,
      sourceSymbol: "GET /owners/{ownerId}",
      sourceProvenance: "extracted",
    });
    const handler = createCodebaseExtractHandler(harness().deps);
    const run = async () => {
      clearModelCache();
      return ok(await handler({ changeset: "as-built", rootPath }));
    };
    await run();

    for (const [file, text] of Object.entries(await baseModelFiles())) {
      if (text.includes("http_path: ")) writeFileSync(file, text.replace(/http_path: .*/, "http_path: /wrong"));
    }
    const second = (await run()).staged;
    expect(second.updated.items).toEqual([{ id: "api.operation.show-owner", fields: ["attributes.http_path"] }]);
    expect(second.resolvedConflicts).toEqual([{ id: "api.operation.show-owner", field: "attributes.http_path", base: "/wrong" }]);
    clearModelCache();
    const shown = (await (await Model.load(rootPath)).getLayer("api"))!.getElement("api.operation.show-owner")!;
    expect(shown.attributes.http_path).toBe("/owners/{ownerId}");
    expect((await run()).staged.updated).toBeUndefined();
  }, 120_000);
});

describe("extendsReconcileRun: a since inside a reconcile's range extends it (#2525)", () => {
  it("takes a commit from where the run started up to the head it read, and nothing else", () => {
    const dir = join(tmpdir(), `dr-extends-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf-8" }).stdout.trim();
    const commit = (n: string) => {
      writeFileSync(join(dir, "f.txt"), n);
      git("add", "-A");
      git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", n);
      return git("rev-parse", "HEAD");
    };
    git("init", "-q", "-b", "main");
    const before = commit("before");
    const base = commit("base");
    const middle = commit("middle");
    const read = commit("read");
    const later = commit("later");
    const run = { purpose: "reconcile", base, gitHead: read };
    expect(extendsReconcileRun(dir, run, base)).toBe(base);
    expect(extendsReconcileRun(dir, run, middle)).toBe(middle);
    expect(extendsReconcileRun(dir, run, read)).toBe(read);
    expect(extendsReconcileRun(dir, run, before)).toBeUndefined();
    expect(extendsReconcileRun(dir, run, later)).toBeUndefined();
    expect(extendsReconcileRun(dir, run, "no-such-ref")).toBeUndefined();
    expect(extendsReconcileRun(dir, { ...run, purpose: "verification" }, middle)).toBeUndefined();
  });
});
