/**
 * Landing a plan keeps the source references extraction found (issue #1096).
 *
 * The /dr-plan flow lands the plan and discards the as-built changeset. The plan's code-level
 * elements were planned before the code existed, so they carry no sourceFile or sourceSymbol; landed
 * as they are, the model can't tie them to the code, and the next codebase_extract offers their
 * symbols again. changeset_verify now lists them (sourceReferences), read-only, and
 * changeset_adopt_source_references copies the as-built references onto the plan: exact matches
 * by default, probable ones once confirmed by id.
 *
 * codebase-memory-mcp is not needed: the analyzer's graph is faked, as in the codebase_extract unit
 * tests; cards, Tier 0, the plan and the staging are the real code.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir as mkdirAsync, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Model } from "../../src/core/model.js";
import { StagingAreaManager } from "../../src/core/staging-area.js";
import { stagedSourceReference } from "../../src/core/staged-source-reference.js";
import { clearModelCache } from "../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../src/mcp/tools/model-update.js";
import { changesetActivateHandler, changesetCreateHandler, changesetDeactivateHandler } from "../../src/mcp/tools/changeset-lifecycle.js";
import { changesetVerifyHandler } from "../../src/mcp/tools/changeset-verify.js";
import { adoptSourceReferences } from "../../src/core/source-reference-adoption.js";
import { changesetAdoptSourceReferencesHandler } from "../../src/mcp/tools/changeset-adopt-source-references.js";
import { createCodebaseExtractHandler as createRealCodebaseExtractHandler } from "../../src/mcp/tools/codebase-extract.js";
import { acceptingAgent } from "../helpers/accept-suggestions.js";

/** The handler with an agent that accepts every suggestion: Tier 0 only suggests (#1492). */
const createCodebaseExtractHandler: typeof createRealCodebaseExtractHandler = (deps) => acceptingAgent(createRealCodebaseExtractHandler(deps));

import { changesetVerifyCommand, parseIdList, type ChangesetVerifyOptions } from "../../src/commands/changeset-verify.js";
import type { CodebaseToolDeps } from "../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../src/analyzers/session-state.js";
import type { SpawnFn } from "../../src/analyzers/index-job.js";
import type { AnalyzerBackend } from "../../src/analyzers/base-analyzer.js";
import { collectExtraction, extractionConfigFrom } from "../../src/analyzers/cards/extract.js";
import type { CardGraph, GraphNode } from "../../src/analyzers/cards/types.js";
import { tier0RulesFrom } from "../../src/analyzers/tier0-rules.js";
import type { AnalyzerHeuristic } from "../../src/analyzers/types.js";
import { BUILD_FILE_LIMIT } from "../../src/core/build-evidence.js";


const HEAD = "1111111111111111111111111111111111111111";
const META = { git_head: HEAD, timestamp: "2026-11-09T12:00:00.000Z", node_count: 4, edge_count: 0 };
const CBM = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../spec/dist/analyzers/cbm.json"), "utf-8"));
const CONFIG = extractionConfigFrom(
  tier0RulesFrom(CBM.heuristics.heuristics as AnalyzerHeuristic[]),
  Object.values(CBM.edges_by_type),
  Object.values(CBM.nodes_by_label)
);

const P = "proj";
const HELPERS_FILE = "src/util/Helpers.java";
/** The plan's element, and what the agent stages from the Helpers card. */
const HELPERS = "application.applicationcomponent.helpers";

/** A small project: one helper class, which no Tier-0 rule decides (an undecided card). */
function project(): GraphNode[] {
  return [
    {
      label: "Class",
      name: "Helpers",
      qualified_name: `${P}.src.util.Helpers.Helpers`,
      file_path: HELPERS_FILE,
      start_line: 1,
      end_line: 20,
    } as GraphNode,
  ];
}

function fakeGraph(nodes: GraphNode[]): CardGraph {
  return {
    project: P,
    async search(label, filePattern) {
      return nodes.filter((n) => n.label === label && (!filePattern || n.file_path === filePattern));
    },
    async rows(cypher) {
      const inFiles = /WHERE n\.file_path IN \[(.*)\]/.exec(cypher);
      if (inFiles) {
        const files = [...inFiles[1].matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]);
        return nodes.filter((n) => files.includes(n.file_path)).map((n) => [n.file_path, n.qualified_name, n.name, n.label]);
      }
      return [];
    },
    async snippet() {
      return { source: "public class Helpers {\n}" };
    },
  } as CardGraph;
}

function deps(): CodebaseToolDeps {
  const backend = {
    name: "cbm",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    extract: async (_projectRoot: string, options: any) => collectExtraction(fakeGraph(project()), CONFIG, "cbm", options),
  } as unknown as AnalyzerBackend;
  const spawn: SpawnFn = () => Object.assign(new EventEmitter(), { pid: 60000, unref() {} }) as any;
  return {
    getAnalyzer: async (name) => (name === "cbm" ? backend : undefined),
    discover: async () => ({ found: [], selected: "cbm" }),
    spawn,
    drCommand: { command: "/usr/bin/node", args: ["/opt/dr/dist/cli.js"] },
    isAlive: () => true,
    gitHead: () => HEAD,
    codeChanges: async () => {
      throw new Error("no since in these tests");
    },
  };
}

function parse(result: any): any {
  return JSON.parse(result.content[0].text);
}
function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return parse(result);
}

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  const dir = join(tmpdir(), `dr-verify-srcref-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdirAsync(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Source Reference Adoption", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  await writeIndexMeta(META, rootPath, "cbm");
  // The code the fake graph describes is on disk: adopt copies only references that resolve in the current code (#2275).
  await mkdirAsync(join(rootPath, "src", "util"), { recursive: true });
  await writeFile(join(rootPath, HELPERS_FILE), "public class Helpers {\n}\n");
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

const extract = (args: Record<string, unknown>) => createCodebaseExtractHandler(deps())({ rootPath, ...args } as any);

async function manager(): Promise<{ model: Model; manager: StagingAreaManager }> {
  clearModelCache();
  const model = await Model.load(rootPath, { lazyLoad: false });
  return { model, manager: new StagingAreaManager(model.rootPath, model) };
}

/**
 * The /dr-plan flow up to verify: a plan that adds the helpers component (no source reference: the
 * code doesn't exist yet), the build, and an as-built changeset from codebase_extract in which the
 * agent staged the Helpers card. Returns the plan's id.
 */
async function planAndExtract(planName = "helpers"): Promise<{ planId: string; asBuiltId: string }> {
  const plan = ok(await changesetCreateHandler({ name: "add-helpers", description: "Add the string helpers.", rootPath }));
  ok(
    await modelAddHandler({
      layer: "application",
      type: "applicationcomponent",
      name: planName,
      description: "String formatting helpers.",
      attributes: { type: "internal" },
      rootPath,
    })
  );
  ok(await changesetDeactivateHandler({ rootPath }));

  // Verify: extract the build into an as-built changeset; Helpers is a card the agent stages.
  const first = ok(await extract({ changeset: "add-helpers-as-built" }));
  const card = (first.undecided?.items ?? []).find((c: any) => c.symbol === "Helpers");
  expect(card).toBeDefined();
  if (!first.changeset?.id) ok(await changesetCreateHandler({ name: "add-helpers-as-built", rootPath }));
  ok(
    await modelAddHandler({
      layer: "application",
      type: "applicationcomponent",
      name: "Helpers",
      attributes: { type: "internal" },
      sourceFile: card.file,
      sourceSymbol: card.symbol,
      sourceProvenance: "extracted",
      rootPath,
    })
  );
  // The re-run records the card the agent staged, so verify counts it as extraction's.
  const second = ok(await extract({ changeset: "add-helpers-as-built" }));
  clearModelCache();
  return { planId: plan.id, asBuiltId: second.changeset.id };
}

/** Land the plan and discard the as-built changeset, as /dr-plan does. */
async function landPlan(planId: string, asBuiltId: string): Promise<void> {
  const { model, manager: m } = await manager();
  await m.commit(model, planId, { validate: true });
  await m.discard(asBuiltId);
  await m.clearActive();
  clearModelCache();
}

describe("changeset_verify and the source references extraction found (#1096)", () => {
  it("lists matched plan elements whose as-built match has a source reference the plan lacks", async () => {
    const { asBuiltId } = await planAndExtract();

    const report = ok(await changesetVerifyHandler({ detail: "full", changeset: "add-helpers", against: { changeset: asBuiltId }, rootPath }));

    expect(report.elements.matched.map((m: any) => m.planned)).toContain(HELPERS);
    expect(report.sourceReferences.missing).toEqual([
      {
        planned: HELPERS,
        built: HELPERS,
        op: "add",
        match: "exact",
        plannedReference: null,
        missing: [{ file: HELPERS_FILE, symbol: "Helpers" }],
        adopt: { provenance: "extracted", locations: [{ file: HELPERS_FILE, symbol: "Helpers" }] },
      },
    ]);
    expect(report.sourceReferences.next).toContain("changeset_adopt_source_references");

    // changeset_verify is read-only: the plan is unchanged.
    const { manager: m } = await manager();
    const plan = (await m.load("add-helpers"))!;
    expect(stagedSourceReference(plan.changes.find((c) => c.type === "add")!.after as any)).toBeUndefined();
  }, 120_000);

  it("lists planned adds with no source reference and no as-built match (#1159)", async () => {
    // Two intent elements extraction never sees: one planned with its code, one without.
    ok(await changesetCreateHandler({ name: "add-helpers", description: "Add the string helpers.", rootPath }));
    const feature = { layer: "product", type: "feature", attributes: { priority: "medium", status: "planned" }, rootPath };
    ok(await modelAddHandler({ ...feature, name: "format-strings" } as any));
    ok(await modelAddHandler({ ...feature, name: "trim-strings", sourceFile: HELPERS_FILE, sourceSymbol: "Helpers", sourceProvenance: "manual" } as any));
    ok(await changesetDeactivateHandler({ rootPath }));
    // Stages nothing of its own; the agent stages the Helpers card.
    const first = ok(await extract({ changeset: "add-helpers-as-built" }));
    if (!first.changeset?.id) ok(await changesetCreateHandler({ name: "add-helpers-as-built", rootPath }));
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name: "Helpers",
        attributes: { type: "internal" },
        sourceFile: HELPERS_FILE,
        sourceSymbol: "Helpers",
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    clearModelCache();

    const report = ok(await changesetVerifyHandler({ detail: "full", changeset: "add-helpers", against: { changeset: "add-helpers-as-built" }, rootPath }));
    expect(report.elements.unverifiable.map((u: any) => u.planned).sort()).toEqual(["product.feature.format-strings", "product.feature.trim-strings"]);
    expect(report.sourceReferences.missing).toEqual([]);
    expect(report.sourceReferences.unreferenced).toEqual([{ planned: "product.feature.format-strings", result: "unverifiable" }]);
    // No as-built match to copy from: the agent confirms the file and passes it in references.
    expect(report.sourceReferences.next).toContain("changeset_adopt_source_references in references ({id, sourceFile, sourceSymbol})");

    // The reference the agent confirmed in the code is staged onto the plan (#1159). A path that is
    // not a file, an element the plan doesn't stage, and a second reference for one element are not.
    await mkdirAsync(join(rootPath, "src", "util"), { recursive: true });
    await writeFile(join(rootPath, HELPERS_FILE), "public class Helpers {\n}\n");
    const adopted = ok(
      await changesetAdoptSourceReferencesHandler({
        changeset: "add-helpers",
        against: { changeset: "add-helpers-as-built" },
        references: [
          { id: "product.feature.format-strings", sourceFile: HELPERS_FILE, sourceSymbol: "Helpers.format" },
          { id: "product.feature.format-strings", sourceFile: HELPERS_FILE },
          { id: "product.feature.trim-strings", sourceFile: "src/util/Missing.java" },
          { id: "product.feature.nope", sourceFile: HELPERS_FILE },
        ],
        rootPath,
      })
    );
    // The second reference names the same file with no symbol: the element already has it (#1393, #1324).
    expect(adopted.confirmed).toEqual([
      { planned: "product.feature.format-strings", added: 1, reference: { provenance: "manual", locations: [{ file: HELPERS_FILE, symbol: "Helpers.format" }] } },
    ]);
    expect(adopted.alreadyPresent).toEqual([{ planned: "product.feature.format-strings", location: HELPERS_FILE }]);
    expect(adopted.skipped.map((k: any) => [k.planned, k.reason.split(":")[0]])).toEqual([
      ["product.feature.trim-strings", "src/util/Missing.java is not a file under the codebase root"],
      ["product.feature.nope", "the plan stages no add or update of this element to carry the reference"],
    ]);
    expect(adopted.next).toContain("Wrote 1 source reference(s)");
    expect(adopted.next).not.toContain("Nothing was");
    const { manager: m } = await manager();
    const plan = (await m.load("add-helpers"))!;
    const add = plan.changes.find((c) => c.type === "add" && String(c.elementId).includes("format-strings"))!;
    expect(stagedSourceReference(add.after as any)).toEqual({ provenance: "manual", locations: [{ file: HELPERS_FILE, symbol: "Helpers.format" }] });
    // Once it has a reference it is no longer listed as unreferenced. The class has no `format`, so the location the agent gave is named as stale (#2744).
    clearModelCache();
    const after = ok(await changesetVerifyHandler({ detail: "full", changeset: "add-helpers", against: { changeset: "add-helpers-as-built" }, rootPath }));
    expect(after.sourceReferences.unreferenced).toBeUndefined();
    expect(after.sourceReferences.stale.map((l: any) => [l.planned, l.location.symbol, l.why])).toEqual([["product.feature.format-strings", "Helpers.format", "the file does not hold the symbol"]]);
  }, 120_000);

  it("lists the build's files that may hold an unreferenced planned add, from the range the as-built changeset read (#1159)", async () => {
    // The build, in git: one commit on main, then the feature's file on a branch.
    const git = (...args: string[]) => spawnSync("git", args, { cwd: rootPath, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(join(rootPath, "README.md"), "# project\n");
    git("add", "README.md");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feature");
    await mkdirAsync(join(rootPath, "src", "core"), { recursive: true });
    await writeFile(join(rootPath, "src", "core", "commit-confirmation-token.ts"), "export function issueToken() {}\n");
    await writeFile(join(rootPath, "src", "core", "model.ts"), "export class Model {}\n");
    // More changed files than verify searches: the verdict must say not all were read.
    await mkdirAsync(join(rootPath, "src", "gen"), { recursive: true });
    for (let i = 0; i < BUILD_FILE_LIMIT; i++) await writeFile(join(rootPath, "src", "gen", `f${String(i).padStart(4, "0")}.ts`), `export const v${i} = ${i};\n`);
    git("add", "src");
    git("commit", "-q", "-m", "build");

    const plan = ok(await changesetCreateHandler({ name: "add-token", description: "Confirm a commit with a token.", rootPath }));
    ok(await modelAddHandler({ layer: "product", type: "feature", name: "Commit confirmation token", attributes: { priority: "medium", status: "planned" }, rootPath } as any));
    // A planned function the build never wrote: missing.
    ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name: "revokeToken", rootPath } as any));
    ok(await changesetDeactivateHandler({ rootPath }));
    const first = ok(await extract({ changeset: "add-token-as-built" }));
    if (!first.changeset?.id) ok(await changesetCreateHandler({ name: "add-token-as-built", rootPath }));
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name: "Helpers",
        attributes: { type: "internal" },
        sourceFile: HELPERS_FILE,
        sourceSymbol: "Helpers",
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    const asBuilt = ok(await extract({ changeset: "add-token-as-built" }));
    // The as-built changeset is the plan's verification record, read from the range since main.
    const { manager: m } = await manager();
    await m.declarePurpose(asBuilt.changeset.id, { purpose: "verification", verifies: plan.id, scope: { since: "main" } });
    clearModelCache();

    const report = ok(await changesetVerifyHandler({ detail: "full", changeset: "add-token", against: { changeset: "add-token-as-built" }, rootPath }));
    // Extraction never reads a feature, so nothing matches it; the file named after it is offered.
    // The planned function the build never wrote is unreferenced too, with no file to offer.
    expect(report.sourceReferences.unreferenced).toContainEqual({ planned: "application.applicationfunction.revoke-token", result: "missing" });
    expect(report.sourceReferences.unreferenced.filter((u: any) => u.planned.startsWith("product."))).toEqual([
      {
        planned: "product.feature.commit-confirmation-token",
        result: "unverifiable",
        candidates: [{ file: "src/core/commit-confirmation-token.ts", evidence: "file-name" }],
      },
    ]);
    expect(report.sourceReferences.next).toContain("each with the build's files that may hold its code as candidates");
    // Missing, and the files it was looked for in were not all read: the verdict says so.
    expect(report.elements.missing.map((m: any) => m.planned)).toEqual(["application.applicationfunction.revoke-token"]);
    expect(report.notes.join(" ")).toContain("Not every file of the build was searched for the missing elements");
    expect(report.notes.join(" ")).toContain(`the first ${BUILD_FILE_LIMIT}`);
    // The compact report carries it on the element's line.
    const compact = ok(await changesetVerifyHandler({ changeset: "add-token", against: { changeset: "add-token-as-built" }, rootPath }));
    expect(compact.sourceReferences.unreferenced).toContain(
      "product.feature.commit-confirmation-token (unverifiable): may be src/core/commit-confirmation-token.ts (file-name)"
    );
  }, 120_000);

  it("stores a confirmed reference as a file path relative to the root, with provenance manual (#1159 review)", async () => {
    ok(await changesetCreateHandler({ name: "add-helpers", description: "Add the string helpers.", rootPath }));
    const feature = { layer: "product", type: "feature", attributes: { priority: "medium", status: "planned" }, rootPath };
    ok(await modelAddHandler({ ...feature, name: "absolute" } as any));
    ok(await modelAddHandler({ ...feature, name: "dotted" } as any));
    ok(await modelAddHandler({ ...feature, name: "folder" } as any));
    ok(await modelAddHandler({ ...feature, name: "outside" } as any));
    // Already sourced, by inference: the confirmed location is added and the reference becomes manual.
    ok(await modelAddHandler({ ...feature, name: "inferred", sourceFile: "src/util", sourceProvenance: "inferred" } as any));
    ok(await modelAddHandler({ ...feature, name: "same", sourceFile: HELPERS_FILE, sourceSymbol: "Helpers", sourceProvenance: "manual" } as any));
    ok(await changesetDeactivateHandler({ rootPath }));
    ok(await changesetCreateHandler({ name: "add-helpers-as-built", rootPath }));
    ok(await changesetDeactivateHandler({ rootPath }));
    await mkdirAsync(join(rootPath, "src", "util"), { recursive: true });
    await writeFile(join(rootPath, HELPERS_FILE), "public class Helpers {\n}\n");
    clearModelCache();

    const result = ok(
      await changesetAdoptSourceReferencesHandler({
        changeset: "add-helpers",
        against: { changeset: "add-helpers-as-built" },
        references: [
          { id: "product.feature.absolute", sourceFile: join(rootPath, HELPERS_FILE), sourceSymbol: "Helpers" },
          { id: "product.feature.dotted", sourceFile: "src/../src/util/./Helpers.java" },
          { id: "product.feature.folder", sourceFile: "src/util" },
          { id: "product.feature.outside", sourceFile: "../elsewhere/Helpers.java" },
          { id: "product.feature.inferred", sourceFile: HELPERS_FILE, sourceSymbol: "Helpers" },
          { id: "product.feature.same", sourceFile: HELPERS_FILE, sourceSymbol: "Helpers" },
        ],
        rootPath,
      })
    );
    // An absolute path inside the root and a path with `..` are stored as the model keeps paths.
    expect(result.confirmed).toEqual([
      { planned: "product.feature.absolute", added: 1, reference: { provenance: "manual", locations: [{ file: HELPERS_FILE, symbol: "Helpers" }] } },
      { planned: "product.feature.dotted", added: 1, reference: { provenance: "manual", locations: [{ file: HELPERS_FILE }] } },
      {
        planned: "product.feature.inferred",
        added: 1,
        reference: { provenance: "manual", locations: [{ file: "src/util" }, { file: HELPERS_FILE, symbol: "Helpers" }] },
      },
    ]);
    expect(result.skipped.map((k: any) => [k.planned, k.reason.split(":")[0]])).toEqual([
      ["product.feature.folder", "src/util is a folder, not a file"],
      ["product.feature.outside", "../elsewhere/Helpers.java is not a file under the codebase root"],
    ]);
    expect(result.alreadyPresent).toEqual([{ planned: "product.feature.same", location: `${HELPERS_FILE}#Helpers` }]);
    expect(result.counts).toEqual({ adopted: 0, confirmed: 3, written: 3, alreadyPresent: 1, skipped: 2, unknownIds: 0, unreferenced: 2 });
    expect(result.total).toBe(6);

    // A second call with the same references adds nothing: no location is listed twice.
    const again = ok(
      await changesetAdoptSourceReferencesHandler({
        changeset: "add-helpers",
        against: { changeset: "add-helpers-as-built" },
        references: [
          { id: "product.feature.absolute", sourceFile: HELPERS_FILE, sourceSymbol: "Helpers" },
          { id: "product.feature.dotted", sourceFile: HELPERS_FILE },
          { id: "product.feature.inferred", sourceFile: HELPERS_FILE },
        ],
        rootPath,
      })
    );
    expect(again.counts).toMatchObject({ confirmed: 0, written: 0, alreadyPresent: 3, skipped: 0 });
    expect(again.next).toContain("Nothing was written");

    // A link inside the root that points outside it is refused like the file it points to.
    await symlink("/etc/hosts", join(rootPath, "src", "util", "link.java"));
    const linked = ok(
      await changesetAdoptSourceReferencesHandler({
        changeset: "add-helpers",
        against: { changeset: "add-helpers-as-built" },
        references: [{ id: "product.feature.folder", sourceFile: "src/util/link.java" }],
        rootPath,
      })
    );
    expect(linked.counts).toMatchObject({ confirmed: 0, skipped: 1 });
    expect(linked.skipped[0].reason).toContain("is not a file under the codebase root");
  }, 120_000);

  it("appends several references to one element in a call, as its locations (#1393)", async () => {
    ok(await changesetCreateHandler({ name: "multi-loc", rootPath }));
    ok(await modelAddHandler({ layer: "product", type: "feature", name: "cloud-link", attributes: { priority: "high", status: "planned" }, rootPath } as any));
    await mkdirAsync(join(rootPath, "src", "main"), { recursive: true });
    await mkdirAsync(join(rootPath, "src", "renderer"), { recursive: true });
    await writeFile(join(rootPath, "src", "main", "cloudlink.js"), "function open() {}\n");
    await writeFile(join(rootPath, "src", "renderer", "cloudlink.js"), "function send() {}\n");
    const id = "product.feature.cloud-link";
    const result = ok(
      await changesetAdoptSourceReferencesHandler({
        changeset: "multi-loc",
        against: { base: true },
        references: [
          { id, sourceFile: "src/main/cloudlink.js", sourceSymbol: "open" },
          { id, locations: [{ file: "src/renderer/cloudlink.js", symbol: "send" }] },
        ],
        rootPath,
      })
    );
    expect(result.counts).toMatchObject({ written: 2, confirmed: 1, skipped: 0 });
    expect(result.confirmed[0].added).toBe(2);
    expect(result.next).toContain("Wrote 2 source reference(s)");
    const { manager: m } = await manager();
    const plan = (await m.load("multi-loc"))!;
    const add = plan.changes.find((c) => c.type === "add" && String(c.elementId).includes("cloud-link"))!;
    expect(stagedSourceReference(add.after as any)?.locations).toEqual([
      { file: "src/main/cloudlink.js", symbol: "open" },
      { file: "src/renderer/cloudlink.js", symbol: "send" },
    ]);
  }, 120_000);

  it("reports a planned element the code registers by a name string as unverifiable, not missing (#1226)", async () => {
    // The build: an MCP server that registers its tools by name. No symbol is called diff_set.
    await mkdirAsync(join(rootPath, "src"), { recursive: true });
    await writeFile(
      join(rootPath, "src", "server.ts"),
      'export function registerTools(server: Server) {\n  server.registerTool("diff_set", diffSetHandler);\n  server.registerTool("grid_lookup", lookup);\n  track("AuditLog");\n}\n'
    );
    ok(await changesetCreateHandler({ name: "add-tools", description: "Add the diff_set and merge_set tools.", rootPath }));
    const service = { layer: "application", type: "applicationservice", attributes: { serviceType: "synchronous" }, rootPath };
    // Registered by name in the build.
    ok(await modelAddHandler({ ...service, name: "diff_set", sourceFile: "src/server.ts", sourceSymbol: "diff_set", sourceProvenance: "manual" } as any));
    // Planned and never built: the file doesn't name it.
    ok(await modelAddHandler({ ...service, name: "merge_set", sourceFile: "src/server.ts", sourceSymbol: "merge_set", sourceProvenance: "manual" } as any));
    // A planned class that was never written: the build only quotes its name. A component is
    // declared, not registered, so the quoted name is no evidence for it.
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name: "AuditLog",
        attributes: { type: "internal" },
        sourceFile: "src/server.ts",
        sourceSymbol: "AuditLog",
        sourceProvenance: "manual",
        rootPath,
      } as any)
    );
    ok(await changesetDeactivateHandler({ rootPath }));
    const first = ok(await extract({ changeset: "add-tools-as-built" }));
    if (!first.changeset?.id) ok(await changesetCreateHandler({ name: "add-tools-as-built", rootPath }));
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name: "Helpers",
        attributes: { type: "internal" },
        sourceFile: HELPERS_FILE,
        sourceSymbol: "Helpers",
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    ok(await extract({ changeset: "add-tools-as-built" }));
    clearModelCache();

    const report = ok(await changesetVerifyHandler({ detail: "full", changeset: "add-tools", against: { changeset: "add-tools-as-built" }, rootPath }));
    expect(report.elements.unverifiable.map((u: any) => u.planned)).toEqual(["application.applicationservice.diff-set"]);
    expect(report.elements.unverifiable[0].reason).toContain(
      'it may be registered by name: the build names it only as a string ("diff_set", an argument of a call at src/server.ts:2)'
    );
    expect(report.elements.unverifiable[0].registeredByName).toEqual({ file: "src/server.ts", string: "diff_set", line: 2, how: "call-argument" });
    // What the build really lacks is still missing, and still decides the verdict: the tool no file
    // names, and the class the build only quotes.
    expect(report.elements.missing.map((m: any) => m.planned).sort()).toEqual([
      "application.applicationcomponent.audit-log",
      "application.applicationservice.merge-set",
    ]);
    expect(report).not.toHaveProperty("verdict");
    expect(report.summary.elements).toMatchObject({ unverifiable: 1, missing: 2 });
    // The verdict names the element that rests on text alone, and counts it as missing unless registered.
    expect(report.notes.join(" ")).toContain('1 planned element is missing unless the code registers it by name (application.applicationservice.diff-set: "diff_set" at src/server.ts:2)');
    expect(report.summary.elements.missingUnlessRegisteredByName).toBe(1);
  }, 120_000);

  it("reports code that exists, file collections and shell files as unverifiable, not missing (#1371, #1351, #1319)", async () => {
    await mkdirAsync(join(rootPath, "src"), { recursive: true });
    await mkdirAsync(join(rootPath, "scripts"), { recursive: true });
    await writeFile(join(rootPath, "src", "existing.ts"), "export function spec_changes_for(id: string) {\n  return id;\n}\n");
    await writeFile(join(rootPath, "scripts", "start.sh"), "#!/bin/sh\nstart_server() {\n  echo hi\n}\n");
    // In git: the code is on main; the branch changes something else.
    const git = (...args: string[]) => spawnSync("git", args, { cwd: rootPath, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("add", "src", "scripts");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feature");
    await writeFile(join(rootPath, "README.md"), "# project\n");
    await mkdirAsync(join(rootPath, "jobs"), { recursive: true });
    await writeFile(join(rootPath, "jobs", "nightly.toml"), "[job]\nname = \"nightly\"\n");
    git("add", "README.md", "jobs");
    git("commit", "-q", "-m", "build");
    const plan = ok(await changesetCreateHandler({ name: "model-existing", description: "Model code that exists and a file.", rootPath }));
    const add = (extra: Record<string, unknown>) => modelAddHandler({ rootPath, sourceProvenance: "manual", ...extra } as any).then(ok);
    // The code is there; the range never touched it.
    await add({ layer: "application", type: "applicationfunction", name: "spec_changes_for", sourceFile: "src/existing.ts", sourceSymbol: "spec_changes_for" });
    // The symbol is not in the file: that one is missing.
    await add({ layer: "application", type: "applicationfunction", name: "not_written", sourceFile: "src/existing.ts", sourceSymbol: "not_written" });
    // A file the code reads and writes: no table, no schema.
    await add({ layer: "data-store", type: "collection", name: "farm manifest", attributes: { collectionType: "COLLECTION" } });
    // Built as a shell script, which the index doesn't read.
    await add({ layer: "application", type: "applicationfunction", name: "start_server", sourceFile: "scripts/start.sh", sourceSymbol: "start_server" });
    // Built in the range, as a file extraction reads no card from (#2819).
    await add({ layer: "technology", type: "artifact", name: "nightly job", attributes: { artifactType: "configuration" }, sourceFile: "jobs/nightly.toml" });
    ok(await changesetDeactivateHandler({ rootPath }));
    const first = ok(await extract({ changeset: "model-existing-as-built" }));
    if (!first.changeset?.id) ok(await changesetCreateHandler({ name: "model-existing-as-built", rootPath }));
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name: "Helpers",
        attributes: { type: "internal" },
        sourceFile: HELPERS_FILE,
        sourceSymbol: "Helpers",
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    const asBuilt = ok(await extract({ changeset: "model-existing-as-built" }));
    const { manager: m } = await manager();
    await m.declarePurpose(asBuilt.changeset.id, { purpose: "verification", verifies: plan.id, scope: { since: "main" } });
    clearModelCache();

    const report = ok(await changesetVerifyHandler({ detail: "full", changeset: "model-existing", against: { changeset: "model-existing-as-built" }, rootPath }));
    const unverifiable = new Map<string, string>(report.elements.unverifiable.map((u: any) => [u.planned, u.reason]));
    expect(unverifiable.get("application.applicationfunction.spec-changes-for")).toContain("exists, unchanged in the range");
    expect(unverifiable.get("data-store.collection.farm-manifest")).toContain("not a table");
    expect(unverifiable.get("application.applicationfunction.start-server")).toContain("extract, model and verify it by reading the code");
    expect(unverifiable.get("technology.artifact.nightly-job")).toContain("read jobs/nightly.toml");
    expect(report.elements.missing.map((m: any) => m.planned)).toEqual(["application.applicationfunction.not-written"]);
    expect(report.extraction.unindexedFiles).toEqual(["scripts/start.sh"]);
    expect(report.notes.join("\n")).toContain("in a language the code index doesn't read (scripts/start.sh)");
  }, 120_000);

  it("says a plan that changes only descriptions is not checked, and checks what the code can show (#1383)", async () => {
    await mkdirAsync(join(rootPath, "src"), { recursive: true });
    await writeFile(join(rootPath, "src", "kept.ts"), "export function keptFn() {\n  return 1;\n}\n");
    await writeFile(join(rootPath, "src", "stale.ts"), "export const other = 1;\n");
    // Two modelled functions land in the base first.
    ok(await changesetCreateHandler({ name: "base-functions", description: "The functions.", rootPath }));
    const add = (extra: Record<string, unknown>) => modelAddHandler({ rootPath, sourceProvenance: "manual", layer: "application", type: "applicationfunction", ...extra } as any).then(ok);
    await add({ name: "keptFn", description: "Old text.", sourceFile: "src/kept.ts", sourceSymbol: "keptFn" });
    await add({ name: "staleFn", description: "Old text.", sourceFile: "src/stale.ts", sourceSymbol: "staleFn" });
    const base = (await manager()).manager;
    const baseId = (await base.list()).find((c: any) => c.name === "base-functions")!.id;
    {
      const { model, manager: m } = await manager();
      await m.commit(model, baseId, { validate: true });
      await m.clearActive();
      clearModelCache();
    }
    const git = (...args: string[]) => spawnSync("git", args, { cwd: rootPath, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("add", "src");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feature");
    await writeFile(join(rootPath, "src", "kept.ts"), "export function keptFn() {\n  return 2;\n}\n");
    git("add", "src");
    git("commit", "-q", "-m", "build");

    const plan = ok(await changesetCreateHandler({ name: "reword", description: "Reword two descriptions.", rootPath }));
    ok(await modelUpdateHandler({ id: "application.applicationfunction.kept-fn", description: "New text.", rootPath }));
    ok(await modelUpdateHandler({ id: "application.applicationfunction.stale-fn", description: "New text.", rootPath }));
    ok(await changesetDeactivateHandler({ rootPath }));
    const asBuilt = ok(await extract({ changeset: "reword-as-built", intent: "As built." }));
    const { manager: m } = await manager();
    await m.declarePurpose(asBuilt.changeset.id, { purpose: "verification", verifies: plan.id, scope: { since: "main" } });
    clearModelCache();

    const report = ok(await changesetVerifyHandler({ changeset: "reword", against: { changeset: "reword-as-built" }, rootPath }));
    expect(report).not.toHaveProperty("verdict");
    expect(report.notes.join(" ")).toContain("Not checked: the plan changes only descriptions");
    expect(report.descriptionOnly.counts).toMatchObject({ filesChanged: 1, filesUnchanged: 1, symbolsFound: 1, symbolsNotFound: 1 });
    expect(report.descriptionOnly.attention.join("\n")).toContain("stale-fn");
    expect(report.notes.join(" ")).toContain("stale-fn");
  }, 120_000);

  it("says first that the as-built record was read at another commit or base than the branch has now (#2090)", async () => {
    await mkdirAsync(join(rootPath, "src"), { recursive: true });
    await writeFile(join(rootPath, "src", "kept.ts"), "export function keptFn() {\n  return 1;\n}\n");
    ok(await changesetCreateHandler({ name: "base-functions", description: "The functions.", rootPath }));
    await modelAddHandler({ rootPath, sourceProvenance: "manual", layer: "application", type: "applicationfunction", name: "keptFn", description: "Old text.", sourceFile: "src/kept.ts", sourceSymbol: "keptFn" } as any).then(ok);
    {
      const { model, manager: m } = await manager();
      await m.commit(model, (await m.list()).find((c: any) => c.name === "base-functions")!.id, { validate: true });
      await m.clearActive();
      clearModelCache();
    }
    const git = (...args: string[]) => spawnSync("git", args, { cwd: rootPath, stdio: "pipe", encoding: "utf-8" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("add", "src");
    git("commit", "-q", "-m", "base");
    const mainBase = git("rev-parse", "HEAD").stdout.trim();
    git("checkout", "-q", "-b", "feature");
    await writeFile(join(rootPath, "src", "kept.ts"), "export function keptFn() {\n  return 2;\n}\n");
    git("add", "src");
    git("commit", "-q", "-m", "build");
    const built = git("rev-parse", "HEAD").stdout.trim();

    const plan = ok(await changesetCreateHandler({ name: "reword", description: "Reword a description.", rootPath }));
    ok(await modelUpdateHandler({ id: "application.applicationfunction.kept-fn", description: "New text.", rootPath }));
    ok(await changesetDeactivateHandler({ rootPath }));
    const asBuilt = ok(await extract({ changeset: "reword-as-built", intent: "As built." }));
    const { manager: m } = await manager();
    await m.declarePurpose(asBuilt.changeset.id, { purpose: "verification", verifies: plan.id, scope: { since: "main" } });
    clearModelCache();
    // The harness's analyzer reads a fixed fake HEAD; the record is made to say what a run at the real head with `since: main` records.
    const recordFile = join(rootPath, ".dr", "analyzers", "extract", `${asBuilt.changeset.id}.json`);
    const record = JSON.parse(readFileSync(recordFile, "utf-8"));
    await writeFile(recordFile, JSON.stringify({ ...record, gitHead: built, since: "main", base: mainBase }));
    const verify = async () => ok(await changesetVerifyHandler({ changeset: "reword", against: { changeset: "reword-as-built" }, rootPath }));

    // The record was read at the branch's head: nothing to say.
    expect((await verify()).notes.join("\n")).not.toContain("was read at");

    // A review fix lands after the extraction: the first note names both commits and what to run, and verify goes on.
    await writeFile(join(rootPath, "src", "kept.ts"), "export function keptFn() {\n  return 3;\n}\n");
    git("commit", "-q", "-am", "review fix");
    const fixed = git("rev-parse", "HEAD").stdout.trim();
    const afterFix = await verify();
    expect(afterFix.notes[0]).toContain(`was read at ${built.slice(0, 7)} since main`);
    expect(afterFix.notes[0]).toContain(`the branch is now at ${fixed.slice(0, 7)}`);
    expect(afterFix.notes[0]).toContain('run codebase_extract again with changeset: "reword-as-built", since: "main", plan: "reword"');
    expect(afterFix.descriptionOnly).toBeDefined();

    // Rebased over a newer main: the base moved too, and the note names both.
    git("checkout", "-q", "main");
    await writeFile(join(rootPath, "other.txt"), "x\n");
    git("add", "other.txt");
    git("commit", "-q", "-m", "newer main");
    const newMain = git("rev-parse", "HEAD").stdout.trim();
    git("checkout", "-q", "feature");
    expect(git("rebase", "main").status).toBe(0);
    const afterRebase = await verify();
    expect(afterRebase.notes[0]).toContain(`(base ${mainBase.slice(0, 7)})`);
    expect(afterRebase.notes[0]).toContain(`(base ${newMain.slice(0, 7)})`);

    // Once the plan has landed, no run can be compared with it, so the call leaves it out.
    const landed = await manager();
    await landed.manager.commit(landed.model, plan.id, { validate: true });
    clearModelCache();
    const afterLanding = (await verify()).notes.join("\n");
    expect(afterLanding).toContain("run codebase_extract again");
    expect(afterLanding).not.toContain('plan: "reword"');
  }, 120_000);

  it("never gives a clean match that rests on a by-name element (#1226 review)", async () => {
    await mkdirAsync(join(rootPath, "src"), { recursive: true });
    await writeFile(join(rootPath, "src", "server.ts"), 'export function registerTools(server: Server) {\n  server.registerTool("diff_set", diffSetHandler);\n}\n');
    ok(await changesetCreateHandler({ name: "add-tool", description: "Add the diff_set tool and its helpers.", rootPath }));
    // Matched exactly by the as-built side.
    ok(await modelAddHandler({ layer: "application", type: "applicationcomponent", name: "helpers", attributes: { type: "internal" }, rootPath }));
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationservice",
        name: "diff_set",
        attributes: { serviceType: "synchronous" },
        sourceFile: "src/server.ts",
        sourceSymbol: "diff_set",
        sourceProvenance: "manual",
        rootPath,
      } as any)
    );
    ok(await changesetDeactivateHandler({ rootPath }));
    const first = ok(await extract({ changeset: "add-tool-as-built" }));
    if (!first.changeset?.id) ok(await changesetCreateHandler({ name: "add-tool-as-built", rootPath }));
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name: "Helpers",
        attributes: { type: "internal" },
        sourceFile: HELPERS_FILE,
        sourceSymbol: "Helpers",
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    ok(await extract({ changeset: "add-tool-as-built" }));
    clearModelCache();

    const report = ok(await changesetVerifyHandler({ changeset: "add-tool", against: { changeset: "add-tool-as-built" }, rootPath }));
    // Everything extraction can see was found, and nothing is missing: still not a clean match.
    expect(report.summary.elements).toMatchObject({ matched: 1, missing: 0, unverifiable: 1 });
    expect(report).not.toHaveProperty("verdict");
    // The headline is never "missing: 0" alone: it leads with what is missing unless registered by name.
    expect(report.summary.elements.missingUnlessRegisteredByName).toBe(1);
    expect(report.notes.join(" ")).toMatch(/1 planned element is missing unless the code registers it by name/);
  }, 120_000);

  it("reproduces the bug: a plan landed without them is offered again by the next extract", async () => {
    const { planId, asBuiltId } = await planAndExtract();
    await landPlan(planId, asBuiltId);

    const again = ok(await extract({ changeset: "after-landing" }));
    expect(again.unchanged.modelled).toBe(0);
    expect((again.undecided?.items ?? []).map((c: any) => c.symbol)).toContain("Helpers");
    // Staging the card again fails: the plan's element has its id.
    if (!again.changeset?.id) ok(await changesetCreateHandler({ name: "after-landing", rootPath }));
    const failed = await modelAddHandler({
      layer: "application",
      type: "applicationcomponent",
      name: "Helpers",
      attributes: { type: "internal" },
      sourceFile: HELPERS_FILE,
      sourceSymbol: "Helpers",
      sourceProvenance: "extracted",
      rootPath,
    });
    expect(failed.isError).toBe(true);
    expect((failed.content[0] as any).text).toContain("already exists");
  }, 120_000);

  it("changeset_adopt_source_references copies them onto the plan, and the next extract counts them as modelled", async () => {
    const { planId, asBuiltId } = await planAndExtract();

    const result = ok(
      await changesetAdoptSourceReferencesHandler({ changeset: "add-helpers", against: { changeset: asBuiltId }, rootPath })
    );
    expect(result.adopted.map((g: any) => g.planned)).toEqual([HELPERS]);
    expect(result.missing).toBeUndefined();
    expect(result.skipped).toBeUndefined();
    expect(result.next).toContain("Wrote 1 source reference(s)");

    // The plan's add carries the reference now, rewritten in place (no extra change).
    const { manager: m } = await manager();
    const plan = (await m.load("add-helpers"))!;
    const adds = plan.changes.filter((c) => c.type === "add");
    expect(adds).toHaveLength(1);
    expect(plan.changes.filter((c) => c.type === "update")).toHaveLength(0);
    expect(stagedSourceReference(adds[0].after as any)).toEqual({
      provenance: "extracted",
      locations: [{ file: HELPERS_FILE, symbol: "Helpers" }],
    });

    // Verify again: nothing left to copy, and the match stands.
    const after = ok(await changesetVerifyHandler({ detail: "full", changeset: "add-helpers", against: { changeset: asBuiltId }, rootPath }));
    expect(after.sourceReferences).toBeUndefined();
    expect(after.elements.matched.map((m: any) => m.planned)).toContain(HELPERS);

    // Land the plan; the next extract ties the landed element to the code.
    await landPlan(planId, asBuiltId);
    const { model } = await manager();
    const landed = model.getElementById?.(HELPERS) ?? model.layers.get("application")!.getElement(HELPERS);
    expect(landed?.getSourceReference()?.locations).toEqual([{ file: HELPERS_FILE, symbol: "Helpers" }]);

    const again = ok(await extract({ changeset: "after-landing" }));
    expect(again.unchanged.modelled).toBe(1);
    expect((again.undecided?.items ?? []).map((c: any) => c.symbol)).not.toContain("Helpers");
  }, 120_000);

  it("amends the plan's update in place when the plan updates an existing element", async () => {
    // The element exists in the base without a reference; the plan updates its description.
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name: "helpers",
        attributes: { type: "internal" },
        rootPath,
      })
    );
    clearModelCache();
    const plan = ok(await changesetCreateHandler({ name: "describe-helpers", rootPath }));
    const { modelUpdateHandler } = await import("../../src/mcp/tools/model-update.js");
    ok(await modelUpdateHandler({ id: HELPERS, description: "String formatting helpers.", rootPath } as any));
    ok(await changesetDeactivateHandler({ rootPath }));

    // The as-built changeset updates the element with the code's reference; extraction's record
    // lists the update (as codebase_extract writes it), so verify takes it as evidence.
    const asBuilt = ok(
      await changesetCreateHandler({
        name: "describe-helpers-as-built",
        description: "As-built extraction of the code at 1111111. Staged by codebase_extract.",
        rootPath,
      })
    );
    const extractDir = join(rootPath, ".dr", "analyzers", "extract");
    await mkdirAsync(extractDir, { recursive: true });
    await writeFile(
      join(extractDir, `${asBuilt.id.replace(/[^\w.-]/g, "_")}.json`),
      JSON.stringify({
        changesetId: asBuilt.id,
        changesetName: "describe-helpers-as-built",
        gitHead: HEAD,
        since: null,
        layers: null,
        createdAt: "",
        cards: [],
        staged: [],
        updated: [{ id: HELPERS, fields: ["source_reference"] }],
      })
    );
    ok(
      await modelUpdateHandler({
        id: HELPERS,
        description: "String formatting helpers.",
        sourceFile: HELPERS_FILE,
        sourceSymbol: "Helpers",
        sourceProvenance: "extracted",
        rootPath,
      } as any)
    );
    ok(await changesetDeactivateHandler({ rootPath }));
    clearModelCache();

    const report = ok(await changesetVerifyHandler({ detail: "full", changeset: plan.id, against: { changeset: asBuilt.id }, rootPath }));
    // The as-built element was extracted, then its description edited: its reference is still extraction's.
    expect(report.elements.matched[0].editedAfterExtraction.map((e: any) => e.field)).toEqual(["description"]);
    const result = ok(
      await changesetAdoptSourceReferencesHandler({ changeset: plan.id, against: { changeset: asBuilt.id }, rootPath })
    );
    expect(result.adopted.map((g: any) => [g.planned, g.op])).toEqual([[HELPERS, "update"]]);

    const { manager: m } = await manager();
    const staged = (await m.load(plan.id))!;
    const updates = staged.changes.filter((c) => c.type === "update");
    // Amended in place: no new change, no renumbering (#1382).
    expect(updates).toHaveLength(1);
    expect(stagedSourceReference(updates[0].after as any)?.locations).toEqual([{ file: HELPERS_FILE, symbol: "Helpers" }]);
    expect((updates[0].after as any).description).toBe("String formatting helpers.");
  }, 120_000);

  it("offers the reference of an as-built element the agent staged, and copies it only once it is confirmed by id (#1562)", async () => {
    const plan = ok(await changesetCreateHandler({ name: "add-helpers", rootPath }));
    ok(await modelAddHandler({ layer: "application", type: "applicationcomponent", name: "helpers", attributes: { type: "internal" }, rootPath }));
    ok(await changesetDeactivateHandler({ rootPath }));
    // Written by hand: no codebase_extract record, whatever provenance it declares.
    const asBuilt = ok(await changesetCreateHandler({ name: "hand-written", rootPath }));
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name: "helpers",
        attributes: { type: "internal" },
        sourceFile: HELPERS_FILE,
        sourceSymbol: "Helpers",
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    ok(await changesetDeactivateHandler({ rootPath }));
    clearModelCache();

    // Not confirmed: offered, not copied, and the reason says how to decide.
    const offered = ok(await changesetAdoptSourceReferencesHandler({ changeset: plan.id, against: { changeset: asBuilt.id }, rootPath }));
    expect(offered.total).toBe(1);
    expect(offered.counts).toEqual({ adopted: 0, confirmed: 0, written: 0, alreadyPresent: 0, skipped: 1, unknownIds: 0 });
    expect(offered.skipped[0].reason).toContain("not staged by extraction");
    expect(offered.skipped[0].reason).toContain("pass its planned id in ids");

    // Confirmed by id: copied, as the agent's own reading (provenance manual).
    const result = ok(
      await changesetAdoptSourceReferencesHandler({ changeset: plan.id, against: { changeset: asBuilt.id }, ids: [HELPERS], rootPath })
    );
    expect(result.counts).toEqual({ adopted: 1, confirmed: 0, written: 1, alreadyPresent: 0, skipped: 0, unknownIds: 0 });

    const { manager: m } = await manager();
    const staged = (await m.load(plan.id))!;
    expect(stagedSourceReference(staged.changes.find((c) => c.type === "add")!.after as any)).toMatchObject({
      provenance: "manual",
      locations: [{ file: HELPERS_FILE, symbol: "Helpers" }],
    });
  }, 120_000);

  it("sets the references the agent confirmed beside the copy of extraction's reference, in one call (#2335)", async () => {
    const { asBuiltId } = await planAndExtract();
    await writeFile(join(rootPath, "src", "util", "Extra.java"), "public class Extra {\n}\n");

    const adopted = ok(
      await changesetAdoptSourceReferencesHandler({
        changeset: "add-helpers",
        against: { changeset: asBuiltId },
        references: [{ id: HELPERS, sourceFile: "src/util/Extra.java", sourceSymbol: "Extra" }],
        rootPath,
      })
    );

    expect(adopted.skipped).toBeUndefined();
    const { manager: m } = await manager();
    const plan = (await m.load("add-helpers"))!;
    expect(stagedSourceReference(plan.changes.find((c) => c.type === "add")!.after as any)?.locations).toEqual([
      { file: HELPERS_FILE, symbol: "Helpers" },
      { file: "src/util/Extra.java", symbol: "Extra" },
    ]);
  }, 120_000);

  it("copies a probable match only once it is confirmed by id", async () => {
    // The plan names the component "help-ers": a different id from the as-built "helpers", so the
    // match is by name, probable, and may be another element.
    const PLANNED = "application.applicationcomponent.help-ers";
    const { asBuiltId } = await planAndExtract("help-ers");
    const against = { changeset: asBuiltId };

    const report = ok(await changesetVerifyHandler({ detail: "full", changeset: "add-helpers", against, rootPath }));
    expect(report.sourceReferences.missing.map((g: any) => [g.planned, g.match])).toEqual([[PLANNED, "probable"]]);
    expect(report.sourceReferences.next).toContain("ids");

    const unconfirmed = ok(
      await changesetAdoptSourceReferencesHandler({ changeset: "add-helpers", against, ids: ["application.applicationcomponent.nope"], rootPath })
    );
    expect(unconfirmed.adopted).toEqual([]);
    expect(unconfirmed.skipped).toHaveLength(1);
    expect(unconfirmed.skipped[0]).toMatchObject({ planned: PLANNED });
    expect(unconfirmed.skipped[0].reason).toContain("probable");
    expect(unconfirmed.unknownIds).toEqual(["application.applicationcomponent.nope"]);
    const { manager: m } = await manager();
    const before = (await m.load("add-helpers"))!;
    expect(stagedSourceReference(before.changes.find((c) => c.type === "add")!.after as any)).toBeUndefined();

    const confirmed = ok(await changesetAdoptSourceReferencesHandler({ changeset: "add-helpers", against, ids: [PLANNED], rootPath }));
    expect(confirmed.adopted.map((g: any) => g.planned)).toEqual([PLANNED]);
    expect(confirmed.skipped).toBeUndefined();
    const { manager: m2 } = await manager();
    const after = (await m2.load("add-helpers"))!;
    expect(stagedSourceReference(after.changes.find((c) => c.type === "add")!.after as any)?.locations).toEqual([
      { file: HELPERS_FILE, symbol: "Helpers" },
    ]);
  }, 120_000);
  it("review: with no plan named, the as-built changeset is not its own plan (#2174), and naming it twice is refused", async () => {
    const { asBuiltId } = await planAndExtract();
    // codebase_extract left the as-built changeset active: an omitted changeset resolves to the plan it verifies, never to itself.
    const sameByDefault = await changesetAdoptSourceReferencesHandler({ against: { changeset: asBuiltId }, rootPath });
    expect((sameByDefault.content[0] as any).text).not.toContain("name the same changeset");
    const sameByName = await changesetAdoptSourceReferencesHandler({ changeset: asBuiltId, against: { changeset: asBuiltId }, rootPath });
    expect(sameByName.isError).toBe(true);
  }, 120_000);
});

/** Run `dr changeset verify` in-process: what it printed, and the exit code when it exited. */
async function cliVerify(
  planned: string | undefined,
  options: ChangesetVerifyOptions
): Promise<{ out: string; exitCode?: number }> {
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
  const err = spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
  class Exit extends Error {
    constructor(readonly code: number | undefined) {
      super(`exit ${code}`);
    }
  }
  const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Exit(code);
  }) as any);
  let exitCode: number | undefined;
  try {
    await changesetVerifyCommand(planned, { model: rootPath, ...options });
  } catch (error) {
    if (!(error instanceof Exit)) throw error;
    exitCode = error.code;
  } finally {
    log.mockRestore();
    err.mockRestore();
    exit.mockRestore();
    clearModelCache();
  }
  return { out: lines.join("\n"), ...(exitCode !== undefined ? { exitCode } : {}) };
}

async function plannedReference(planName: string) {
  const { manager: m } = await manager();
  const plan = (await m.load(planName))!;
  return stagedSourceReference(plan.changes.find((c) => c.type === "add")!.after as any);
}

describe("adopt and an as-built older than the code (#2275)", () => {
  it("lists an as-built reference that no longer resolves instead of copying it beside the plan's own, and ids copies it", async () => {
    const { asBuiltId } = await planAndExtract();
    // The agent's plan already names where the code is now; the as-built record was read before the move.
    await writeFile(join(rootPath, "src/util/Strings.java"), "public class Helpers {\n}\n");
    await writeFile(join(rootPath, HELPERS_FILE), "public class Renamed {\n}\n");
    ok(await changesetActivateHandler({ changeset: "add-helpers", rootPath }));
    ok(await modelUpdateHandler({ id: HELPERS, sourceFile: "src/util/Strings.java", sourceSymbol: "Helpers", sourceProvenance: "manual", rootPath } as any));
    ok(await changesetDeactivateHandler({ rootPath }));

    const result = ok(await changesetAdoptSourceReferencesHandler({ changeset: "add-helpers", against: { changeset: asBuiltId }, rootPath }));
    expect(result.adopted).toEqual([]);
    expect(result.counts).toMatchObject({ adopted: 0, written: 0, skipped: 1 });
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].planned).toBe(HELPERS);
    expect(result.skipped[0].reason).toContain(`${HELPERS_FILE}#Helpers no longer resolves in the current code`);
    expect(result.skipped[0].reason).toContain("the plan's own reference src/util/Strings.java#Helpers does resolve");
    expect(result.skipped[0].reason).toContain("ids");
    // Nothing was written: the plan keeps the one that resolves.
    {
      const { manager: m } = await manager();
      const add = (await m.load("add-helpers"))!.changes.find((c) => c.type === "add")!;
      expect(stagedSourceReference(add.after as any)?.locations).toEqual([{ file: "src/util/Strings.java", symbol: "Helpers" }]);
    }

    // The agent checked and wants the as-built's reference too: ids copies it.
    const confirmed = ok(await changesetAdoptSourceReferencesHandler({ changeset: "add-helpers", against: { changeset: asBuiltId }, ids: [HELPERS], rootPath }));
    expect(confirmed.adopted.map((g: any) => g.planned)).toEqual([HELPERS]);
  }, 120_000);

  it("lists a reference whose file is gone, and copies one that resolves", async () => {
    const { asBuiltId } = await planAndExtract();
    await rm(join(rootPath, HELPERS_FILE));
    const gone = ok(await changesetAdoptSourceReferencesHandler({ changeset: "add-helpers", against: { changeset: asBuiltId }, rootPath }));
    expect(gone.adopted).toEqual([]);
    expect(gone.skipped[0].reason).toContain("no longer resolves in the current code");

    await writeFile(join(rootPath, HELPERS_FILE), "public class Helpers {\n}\n");
    const back = ok(await changesetAdoptSourceReferencesHandler({ changeset: "add-helpers", against: { changeset: asBuiltId }, rootPath }));
    expect(back.adopted.map((g: any) => g.planned)).toEqual([HELPERS]);
  }, 120_000);

  it("lists an as-built reference whose file changed since the record read it when the plan's own reference resolves", async () => {
    const { asBuiltId } = await planAndExtract();
    await writeFile(join(rootPath, "src/util/Strings.java"), "public class Helpers {\n}\n");
    ok(await changesetActivateHandler({ changeset: "add-helpers", rootPath }));
    ok(await modelUpdateHandler({ id: HELPERS, sourceFile: "src/util/Strings.java", sourceSymbol: "Helpers", sourceProvenance: "manual", rootPath } as any));
    ok(await changesetDeactivateHandler({ rootPath }));
    const report = ok(await changesetVerifyHandler({ detail: "full", changeset: "add-helpers", against: { changeset: asBuiltId }, rootPath }));
    const gaps = report.sourceReferences.missing;
    expect(gaps).toHaveLength(1);

    const { model, manager: m } = await manager();
    const plan = (await m.load("add-helpers"))!;
    const changedSinceRead = { commit: "a".repeat(40), files: (files: string[]) => new Set(files.filter((f) => f === HELPERS_FILE)) };
    const held = await adoptSourceReferences(model, m, plan, gaps, { changedSinceRead });
    expect(held.adopted).toEqual([]);
    expect(held.skipped[0].reason).toContain(`${HELPERS_FILE} changed since the as-built record read it (at aaaaaaa)`);
    expect(held.skipped[0].reason).toContain("src/util/Strings.java#Helpers resolves");

    // No file changed since: it is copied as before. Nor is a reference held that the plan has no own, resolving reference to compare with.
    const copied = await adoptSourceReferences(model, m, plan, gaps, { changedSinceRead: { commit: "a".repeat(40), files: () => new Set() } });
    expect(copied.adopted.map((g) => g.planned)).toEqual([HELPERS]);
  }, 120_000);

  it("codebase_extract into a landed plan says to read the code into a new as-built, with plan", async () => {
    const { planId, asBuiltId } = await planAndExtract();
    await landPlan(planId, asBuiltId);
    const refused = await extract({ changeset: "add-helpers" });
    expect(refused.isError).toBe(true);
    const text = refused.content[0].text;
    expect(text).toContain("can't take the extraction");
    expect(text).toContain('changeset: \\"add-helpers-as-built\\"');
    // #2418: a landed plan is not one to name as plan (it would be refused); the step that checks it is against the code.
    expect(text).not.toContain('plan: \\"add-helpers\\"');
    expect(text).toContain("codebase_index");
    expect(text).toContain("against: {code: true}");
    expect(text).not.toContain("stays as the record of what was read");
    expect(text).toContain("changeset_adopt_source_references");
  }, 120_000);

  it("holds an as-built reference whose file changed since the extraction read it, from real git history", async () => {
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: rootPath, encoding: "utf-8" });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    await writeFile(join(rootPath, ".gitignore"), "documentation-robotics/\n.dr/\n");
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-qm", "code at extraction");
    const readAt = git("rev-parse", "HEAD");
    const { asBuiltId } = await planAndExtract();
    // The harness's analyzer reads a fixed fake HEAD; the record is made to say what a run at the real head records.
    const recordFile = join(rootPath, ".dr", "analyzers", "extract", `${asBuiltId}.json`);
    await writeFile(recordFile, JSON.stringify({ ...JSON.parse(readFileSync(recordFile, "utf-8")), gitHead: readAt }));
    // The code moves on after the record was read: the plan names where it is now.
    await writeFile(join(rootPath, "src/util/Strings.java"), "public class Helpers {\n}\n");
    ok(await changesetActivateHandler({ changeset: "add-helpers", rootPath }));
    ok(await modelUpdateHandler({ id: HELPERS, sourceFile: "src/util/Strings.java", sourceSymbol: "Helpers", sourceProvenance: "manual", rootPath } as any));
    ok(await changesetDeactivateHandler({ rootPath }));
    await writeFile(join(rootPath, HELPERS_FILE), "public class Helpers {\n  int added;\n}\n");
    git("add", "-A");
    git("commit", "-qm", "the code moved");

    const held = ok(await changesetAdoptSourceReferencesHandler({ changeset: "add-helpers", against: { changeset: asBuiltId }, rootPath }));
    expect(held.adopted).toEqual([]);
    expect(held.skipped[0].reason).toContain(`${HELPERS_FILE} changed since the as-built record read it`);
    expect(held.skipped[0].reason).toContain("src/util/Strings.java#Helpers resolves");
  }, 120_000);
});

describe("dr changeset verify --adopt-source-references (the CLI's changeset_adopt_source_references)", () => {
  it("plain verify stays read-only and points at the flag", async () => {
    const { asBuiltId } = await planAndExtract();

    const text = await cliVerify("add-helpers", { against: asBuiltId });
    expect(text.exitCode).toBeUndefined();
    expect(text.out).toContain("Source references the plan lacks");
    expect(text.out).toContain(`${HELPERS}: ${HELPERS_FILE}#Helpers`);
    expect(text.out).toContain("--adopt-source-references");

    const json = await cliVerify("add-helpers", { against: asBuiltId, json: true });
    expect(JSON.parse(json.out).sourceReferences.missing.map((g: any) => g.planned)).toEqual([HELPERS]);

    expect(await plannedReference("add-helpers")).toBeUndefined();
  }, 120_000);

  it("copies exact matches onto the plan, as the MCP tool does", async () => {
    const { asBuiltId } = await planAndExtract();

    const result = await cliVerify("add-helpers", { against: asBuiltId, adoptSourceReferences: true, json: true });
    expect(result.exitCode).toBeUndefined();
    const adopted = JSON.parse(result.out);
    expect(adopted.plannedChangeset.name).toBe("add-helpers");
    expect(adopted.adopted.map((g: any) => g.planned)).toEqual([HELPERS]);
    expect(adopted.missing).toBeUndefined();
    expect(adopted.next).toContain("Wrote 1 source reference(s)");
    expect(await plannedReference("add-helpers")).toEqual({
      provenance: "extracted",
      locations: [{ file: HELPERS_FILE, symbol: "Helpers" }],
    });

    // Nothing left: verify lists no source references, and adopting again copies nothing.
    const after = await cliVerify("add-helpers", { against: asBuiltId, json: true });
    expect(JSON.parse(after.out).sourceReferences).toBeUndefined();
    const again = await cliVerify("add-helpers", { against: asBuiltId, adoptSourceReferences: true });
    expect(again.out).toContain("nothing to copy");
  }, 120_000);

  it("copies a probable match only once --ids confirms it", async () => {
    const PLANNED = "application.applicationcomponent.help-ers";
    const { asBuiltId } = await planAndExtract("help-ers");

    const unconfirmed = await cliVerify("add-helpers", { against: asBuiltId, adoptSourceReferences: true });
    expect(unconfirmed.exitCode).toBeUndefined();
    expect(unconfirmed.out).toContain("Not copied");
    expect(unconfirmed.out).toContain("probable");
    expect(unconfirmed.out).toContain("--ids");
    expect(await plannedReference("add-helpers")).toBeUndefined();

    const confirmed = await cliVerify("add-helpers", {
      against: asBuiltId,
      adoptSourceReferences: true,
      ids: ` ${PLANNED} ,application.applicationcomponent.nope`,
      json: true,
    });
    const result = JSON.parse(confirmed.out);
    expect(result.adopted.map((g: any) => g.planned)).toEqual([PLANNED]);
    expect(result.unknownIds).toEqual(["application.applicationcomponent.nope"]);
    expect((await plannedReference("add-helpers"))?.locations).toEqual([{ file: HELPERS_FILE, symbol: "Helpers" }]);
  }, 120_000);

  it("copies from an as-built element extraction didn't stage only with --ids (#1562)", async () => {
    const plan = ok(await changesetCreateHandler({ name: "add-helpers", rootPath }));
    ok(await modelAddHandler({ layer: "application", type: "applicationcomponent", name: "helpers", attributes: { type: "internal" }, rootPath }));
    ok(await changesetDeactivateHandler({ rootPath }));
    const asBuilt = ok(await changesetCreateHandler({ name: "hand-written", rootPath }));
    ok(
      await modelAddHandler({
        layer: "application",
        type: "applicationcomponent",
        name: "helpers",
        attributes: { type: "internal" },
        sourceFile: HELPERS_FILE,
        sourceSymbol: "Helpers",
        sourceProvenance: "extracted",
        rootPath,
      })
    );
    ok(await changesetDeactivateHandler({ rootPath }));
    clearModelCache();

    const unconfirmed = JSON.parse((await cliVerify(plan.id, { against: asBuilt.id, adoptSourceReferences: true, json: true })).out);
    expect(unconfirmed.adopted).toEqual([]);
    expect(unconfirmed.skipped[0].reason).toContain("not staged by extraction");
    expect(await plannedReference("add-helpers")).toBeUndefined();

    const adopted = JSON.parse((await cliVerify(plan.id, { against: asBuilt.id, adoptSourceReferences: true, ids: HELPERS, json: true })).out);
    expect(adopted.adopted.map((g: any) => g.planned)).toEqual([HELPERS]);
    expect(await plannedReference("add-helpers")).toMatchObject({ provenance: "manual" });
  }, 120_000);

  it("refuses when the plan and the as-built changeset are the same, and --ids without the flag", async () => {
    const { asBuiltId } = await planAndExtract();

    // codebase_extract left the as-built changeset active: an omitted plan resolves to it.
    const byDefault = await cliVerify(undefined, { against: asBuiltId, adoptSourceReferences: true });
    expect(byDefault.exitCode).toBe(1);
    expect(byDefault.out).toContain("name the same changeset");
    expect(byDefault.out).toContain("the active changeset is the as-built one");

    const byName = await cliVerify(asBuiltId, { against: asBuiltId, adoptSourceReferences: true, json: true });
    expect(byName.exitCode).toBe(1);
    expect(JSON.parse(byName.out.split("\n")[0]).message).toContain("name the same changeset");

    const idsAlone = await cliVerify("add-helpers", { against: asBuiltId, ids: HELPERS });
    expect(idsAlone.exitCode).toBe(1);
    expect(idsAlone.out).toContain("--ids goes with --adopt-source-references");
    expect(await plannedReference("add-helpers")).toBeUndefined();
  }, 120_000);

  it("parses --ids as a comma-separated list", () => {
    expect(parseIdList(undefined)).toEqual([]);
    expect(parseIdList(" a.b.c, ,d.e.f ")).toEqual(["a.b.c", "d.e.f"]);
  });
});
