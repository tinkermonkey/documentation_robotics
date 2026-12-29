/**
 * codebase_tests — suggestions about the test case sketches the model already holds (#1312, #1448).
 *
 * Reads the test files the sketches' source references name, and suggests:
 *
 * - **clusters** (#1312): every sketch under a coverage target, so a codebase's tests reach the
 *   model and the reviewer as groups of a reviewable size, none dropped. A sketch's group is the
 *   production element its case exercises, else the one its outermost `describe` points at, else
 *   that suite or its file (analyzers/test-suggestions.ts);
 * - **links** (#1448): `sketch tests element` for the elements each case exercises, for sketches
 *   that exist already and elements added since, without running extraction again.
 *
 * Both are suggestions with their evidence. Nothing is staged until the agent accepts them
 * (`acceptClusters`, `acceptLinks`), as its own decision; what the tool can't read (a call on a
 * local variable, a file that isn't JavaScript or TypeScript, a sketch with no source file) is
 * counted for the agent to check, never taken as untested.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { limitArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { loadTypeScript, parseJsImports, parseJsTestCalls, JS_SOURCE } from "../../analyzers/cards/js-tests.js";
import { suggestTests, type TestClusterSuggestion, type TestLinkSuggestion, type TestFileRead } from "../../analyzers/test-suggestions.js";
import { Changeset } from "../../core/changeset.js";
import { ChangesetGraph } from "../../core/changeset-graph.js";
import { PagedLists } from "../../core/list-page.js";
import { nextPageCall } from "../../core/paging.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { getValidRelationships } from "../../generated/relationship-index.js";
import { strictItem } from "../strict-schema.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { canonicalRoots } from "./codebase-shared.js";
import { modelAddHandler, prepareElement } from "./model-add.js";
import { relationshipAddHandler, previewChangeset } from "./relationship-tools.js";
import { loadModelFor, writeChangesetSchema } from "./changeset-shared.js";
import { jsonResult, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";

/** Entries per list by default. A page size, never a cut-off: `page.totals` has the true lengths. */
export const TESTS_PAGE_SIZE = 25;
/** Members listed on a cluster in the overview; `cluster` opens one whole. */
const MEMBER_SAMPLE = 5;

const acceptLinkItem = strictItem("An acceptLinks[] item", {
  keys: z.array(z.string().min(1)).optional().describe("Specific suggestions, as sketch::tests::element."),
  target: z.string().min(1).optional().describe("Every suggestion whose element is this one."),
  files: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional().describe("A test file, or a folder (ending in /): every suggestion from a test in it."),
  all: z.literal(true).optional().describe("Every suggestion this call lists; beside keys, target or files it adds nothing to what they select. A decision to take all of them: read them first."),
});

const acceptClusterItem = strictItem("An acceptClusters[] item", {
  keys: z.array(z.string().min(1)).optional().describe("Specific clusters, by key (covers:<element id>, suite:<file>#<describe>, file:<file>)."),
  covers: z.literal(true).optional().describe("Every cluster whose tests exercise an element (key covers:...): the ones with a subject."),
  minMembers: z.number().int().positive().optional().describe("With covers or all: only clusters of at least this many sketches."),
  all: z.literal(true).optional().describe("Every cluster; beside keys or covers it adds nothing to what they select. A decision to take all of them: read them first."),
});

const inputSchema = {
  files: z.array(z.string().min(1)).optional().describe("Only the sketches of these test files (a file, or a folder ending in /)."),
  elements: z.array(z.string().min(1)).optional().describe("Only these production elements, by id: the links to them (the elements you added since extraction) and the clusters that exercise them."),
  cluster: z.string().min(1).optional().describe("Open one cluster by key: all its members (paged by limit and offset) and what accepting it stages."),
  acceptClusters: z
    .array(acceptClusterItem)
    .optional()
    .describe(
      "Accept clusters as your own decision: each is staged as a testing.testcoveragetarget (an existing one that covers the same element is reused) that composes its sketches and covers the element its tests exercise. " +
        "A sketch another coverage target already composes is left where it is. Needs the rest of the call's arguments (files, elements) as the overview had them."
    ),
  acceptLinks: z.array(acceptLinkItem).optional().describe("Accept suggested tests links (sketch tests element) as your own decision, by keys, target, files or all: true."),
  limit: limitArgument(`The most entries of each list to return (default ${TESTS_PAGE_SIZE}; any size is accepted). A page size, not a cut-off: page.totals are the true lengths.`),
  offset: z.number().int().min(0).optional().describe("Skip this many of each list: repeat the call with the same arguments and page.nextOffset."),
  changeset: writeChangesetSchema,
  rootPath: rootPathSchema,
};

export type CodebaseTestsArgs = z.infer<z.ZodObject<typeof inputSchema>>;

const EVIDENCE =
  "These are suggestions read from the tests' text and imports, not verdicts: which element a test exercises, and which coverage target it belongs under, is your call. " +
  "What the tool could not read is counted in stats (calls on local variables or `this`, files that are not JavaScript or TypeScript, sketches with no source file): check those in the code, they are not untested.";

const kebabId = (s: string) => s.toLowerCase();

/** `application-component` where nothing is more exact: the attribute a coverage target requires. */
function targetTypeFor(layer: string, type: string): string {
  const key = `${layer}.${type}`;
  if (layer === "api") return "api-endpoint";
  if (key === "business.businessprocess" || key === "product.userworkflow") return "business-workflow";
  if (layer === "ux") return type === "librarycomponent" ? "library" : "ui-component";
  if (key === "data-model.objectschema" || key === "data-model.schemadefinition" || key === "data-store.collection" || key === "data-store.view") return "data-entity";
  if (key === "technology.systemsoftware" || key === "technology.technologyservice") return "integration-flow";
  return "application-component";
}

const canRelate = (source: string, predicate: string, layer: string, type: string) => getValidRelationships(source, predicate, `${layer}.${type}`).length > 0;

const inFiles = (file: string | undefined, wanted: readonly string[] | undefined) =>
  !wanted?.length || (!!file && wanted.some((w) => (w.endsWith("/") ? file.startsWith(w) : file === w)));

interface Plan {
  graph: ChangesetGraph;
  links: TestLinkSuggestion[];
  clusters: Array<TestClusterSuggestion & ClusterTarget>;
  stats: ReturnType<typeof suggestTests>["stats"];
  notRead: { sketches: number; files: number; unreadable: number };
  coverageModel?: string;
  /** The changeset the call named, for the answer to say. */
  named: { changeset?: string };
}

interface ClusterTarget {
  target: { id: string; exists: boolean; targetType: string; covers?: string };
  /** Members the target would compose that nothing composes yet. */
  toCompose: number;
  /** Members another target already composes: left as they are. */
  composedElsewhere: number;
}

async function plan(args: CodebaseTestsArgs): Promise<Plan & { codebaseRoot: string; rootPath: string | undefined }> {
  const model = await loadModelFor(args);
  const { codebaseRoot } = await canonicalRoots(model);
  const manager = new StagingAreaManager(model.rootPath, model);
  const active = args.changeset === undefined ? await manager.getActive() : await manager.getWriteTarget();
  const graph = await ChangesetGraph.build(model, active ?? (previewChangeset() as Changeset));
  const live = [...graph.elements.values()].filter((e) => e.status !== "deleted");

  const sketches = live
    .filter((e) => e.layer === "testing" && e.type === "testcasesketch")
    .map((e) => {
      const location = e.sourceReference?.locations?.find((l) => l.file);
      return { id: e.id, name: e.name, file: location?.file?.replace(/\\/g, "/").replace(/^\.\//, ""), symbol: location?.symbol };
    })
    .filter((s) => inFiles(s.file, args.files) || (!s.file && !args.files?.length));
  const wanted = args.elements?.length ? new Set(args.elements) : null;
  const subjects = live
    .filter((e) => e.layer !== "testing")
    .flatMap((e) =>
      (e.sourceReference?.locations ?? [])
        .filter((l) => l.file && l.symbol)
        .map((l) => ({ id: e.id, layer: e.layer, type: e.type, name: e.name, file: l.file.replace(/\\/g, "/").replace(/^\.\//, ""), symbol: l.symbol! }))
    );

  const ts = await loadTypeScript();
  const files = new Map<string, TestFileRead>();
  let unreadable = 0;
  let notScript = 0;
  for (const file of [...new Set(sketches.map((s) => s.file).filter((f): f is string => !!f))].sort()) {
    if (!JS_SOURCE.test(file)) {
      notScript++;
      continue;
    }
    const abs = path.resolve(codebaseRoot, file);
    if (!abs.startsWith(path.resolve(codebaseRoot) + path.sep)) {
      unreadable++;
      continue;
    }
    try {
      const text = await readFile(abs, "utf-8");
      files.set(file, { file, calls: parseJsTestCalls(ts, file, text), imports: parseJsImports(ts, file, text) });
    } catch {
      unreadable++;
    }
  }

  const linked = new Set<string>();
  const removed = new Set<string>();
  const composed = new Map<string, string>();
  const coveredBy = new Map<string, string>();
  const targets = new Map(live.filter((e) => e.layer === "testing" && e.type === "testcoveragetarget").map((e) => [e.id, e]));
  const models = live.filter((e) => e.layer === "testing" && e.type === "testcoveragemodel").map((e) => e.id);
  for (const r of graph.relationships()) {
    if (r.predicate === "tests") (r.status === "deleted" ? removed : linked).add(`${r.source}::tests::${r.target}`);
    if (r.status === "deleted") continue;
    if (r.predicate === "composes" && targets.has(r.source) && r.target.startsWith("testing.testcasesketch.")) composed.set(r.target, r.source);
    if (r.predicate === "covers" && targets.has(r.source) && !coveredBy.has(r.target)) coveredBy.set(r.target, r.source);
  }

  const result = suggestTests({
    sketches,
    subjects,
    files,
    canTest: (layer, type) => canRelate("testing.testcasesketch", "tests", layer, type),
    linked,
    removed,
  });

  const clusters: Plan["clusters"] = [];
  const taken = new Set<string>();
  for (const c of result.clusters) {
    if (wanted && !(c.subject && wanted.has(c.subject.id))) continue;
    const existing = c.subject ? coveredBy.get(c.subject.id) : undefined;
    const targetType = c.subject ? targetTypeFor(c.subject.layer, c.subject.type) : "application-component";
    let id = existing;
    let name = c.name;
    if (!id) {
      for (let tries = 0; tries < 3; tries++) {
        const prepared = await prepareElement({ layer: "testing", type: "testcoveragetarget", name, attributes: { targetType } });
        // Free: nothing in the model has it and no cluster of this call took it.
        if (!graph.getElement(prepared.id) && !taken.has(prepared.id)) {
          id = prepared.id;
          break;
        }
        // The id is held by something that doesn't cover this subject: a plain suffix, then the key's own.
        name = tries === 0 ? `${c.name} tests` : `${c.name} ${kebabId(c.key.replace(/^[a-z]+:/, "").replace(/[^a-z\d]+/gi, " "))}`;
      }
      if (!id) throw new CLIError(`No free coverage target id for cluster ${c.key}`, ErrorCategory.SYSTEM);
      taken.add(id);
    }
    const members = c.members;
    const toCompose = members.filter((m) => !composed.has(m.sketch)).length;
    const composedElsewhere = members.filter((m) => composed.has(m.sketch) && composed.get(m.sketch) !== id).length;
    clusters.push({
      ...c,
      name,
      target: { id, exists: !!graph.getElement(id), targetType, ...(c.subject && canRelate("testing.testcoveragetarget", "covers", c.subject.layer, c.subject.type) ? { covers: c.subject.id } : {}) },
      toCompose,
      composedElsewhere,
    });
  }
  const links = wanted ? result.links.filter((l) => wanted.has(l.target)) : result.links;
  return {
    graph,
    links,
    clusters,
    stats: result.stats,
    notRead: { sketches: result.stats.fileOnly, files: notScript, unreadable },
    ...(models.length === 1 ? { coverageModel: models[0] } : {}),
    codebaseRoot,
    rootPath: args.rootPath,
    named: args.changeset !== undefined && active ? { changeset: active.name } : {},
  };
}

/** The clusters the items accept: `all` holds alone, never widening the item's other conditions (#2768). */
export function selectClusters(items: NonNullable<CodebaseTestsArgs["acceptClusters"]>, all: Plan["clusters"]): Plan["clusters"] {
  const picked = new Map<string, Plan["clusters"][number]>();
  for (const item of items) {
    const conditions = [item.keys, item.covers, item.all].filter((v) => v !== undefined).length;
    if (!conditions) throw new CLIError("An acceptClusters item names no cluster", ErrorCategory.USER, ["Give keys, covers: true or all: true"]);
    for (const c of all) {
      const hit = (item.all === true && !item.covers && !item.keys) || (item.covers === true && c.key.startsWith("covers:")) || (item.keys?.includes(c.key) ?? false);
      if (hit && (item.keys && !item.covers ? true : c.members.length >= (item.minMembers ?? 1))) picked.set(c.key, c);
    }
  }
  return [...picked.values()];
}

/** The links the items accept: `all` holds alone, never widening the item's other conditions (#2768). */
export function selectLinks(items: NonNullable<CodebaseTestsArgs["acceptLinks"]>, all: TestLinkSuggestion[]): TestLinkSuggestion[] {
  const picked = new Map<string, TestLinkSuggestion>();
  for (const item of items) {
    if (!item.keys && !item.target && !item.files && !item.all) throw new CLIError("An acceptLinks item names no link", ErrorCategory.USER, ["Give keys, target, files or all: true"]);
    const files = typeof item.files === "string" ? [item.files] : item.files;
    for (const l of all) {
      const hit = (item.all === true && !item.keys && !item.target && !files) || (item.keys?.includes(l.key) ?? false) || (!!item.target && l.target === item.target) || (!!files && inFiles(l.evidence.testFile, files));
      if (hit) picked.set(l.key, l);
    }
  }
  return [...picked.values()];
}

const parsed = (r: CallToolResult): unknown => {
  const text = r.content.find((c) => c.type === "text");
  if (!text || text.type !== "text") return undefined;
  try {
    return JSON.parse(text.text);
  } catch {
    return text.text;
  }
};

/** The call for the next page when a list is cut (#2461): `more`, beside the page it continues. */
function moreLine(paged: PagedLists, args: CodebaseTestsArgs): { more?: string } {
  const next = paged.page().nextOffset;
  if (next === undefined) return {};
  // Only the lists that go on: a list already read to its end is not "cut" on this page.
  const cut = Object.entries(paged.pages)
    .filter(([, page]) => page.nextOffset !== undefined)
    .sort((a, b) => b[1].total - a[1].total)
    .map(([name, page]) => `${name} ${page.returned} of ${page.total}`);
  return { more: `Lists are pages (${cut.join(", ")}): ${nextPageCall("codebase_tests", { ...args }, next)} lists the next.` };
}

function clusterView(c: Plan["clusters"][number], members: "sample" | "all" | Array<unknown>) {
  const { members: all, ...rest } = c;
  return {
    ...rest,
    members: members === "sample" ? { total: all.length, sample: all.slice(0, MEMBER_SAMPLE) } : { total: all.length, listed: members === "all" ? all : members },
  };
}

export async function codebaseTestsHandler(args: CodebaseTestsArgs): Promise<CallToolResult> {
  return runTool(async () => {
    if ((args.acceptClusters?.length || args.acceptLinks?.length) && args.cluster) {
      throw new CLIError("acceptClusters and acceptLinks accept suggestions of a call; they can't be combined with cluster", ErrorCategory.USER, [
        "Call codebase_tests with acceptClusters or acceptLinks and the arguments the overview had (files, elements)",
      ]);
    }
    const p = await plan(args);

    if (args.acceptClusters?.length || args.acceptLinks?.length) {
      const staged: Record<string, unknown> = {};
      const clusters = args.acceptClusters?.length ? selectClusters(args.acceptClusters, p.clusters) : [];
      if (args.acceptClusters?.length) {
        const elements = new Map<string, { layer: string; type: string; name: string; description: string; attributes: Record<string, unknown> }>();
        const relationships = new Map<string, { source: string; predicate: string; target: string }>();
        const add = (source: string, predicate: string, target: string) => {
          if (!p.graph.hasLiveRelationship(source, predicate, target)) relationships.set(`${source}::${predicate}::${target}`, { source, predicate, target });
        };
        let skipped = 0;
        for (const c of clusters) {
          if (!c.target.exists) {
            elements.set(c.target.id, {
              layer: "testing",
              type: "testcoveragetarget",
              name: c.name,
              description: c.subject ? `Covers ${c.subject.id}.` : `Tests grouped from ${c.key.replace(/^[a-z]+:/, "")}.`,
              attributes: { targetType: c.target.targetType },
            });
            if (p.coverageModel) add(p.coverageModel, "composes", c.target.id);
          }
          if (c.target.covers) add(c.target.id, "covers", c.target.covers);
          for (const m of c.members) {
            const element = p.graph.getElement(m.sketch);
            if (!element) continue;
            const other = [...p.graph.relationships()].find((r) => r.predicate === "composes" && r.target === m.sketch && r.status !== "deleted" && r.source.startsWith("testing.testcoveragetarget.") && r.source !== c.target.id);
            if (other) {
              skipped++;
              continue;
            }
            add(c.target.id, "composes", m.sketch);
          }
        }
        if (!clusters.length) staged.clusters = { matched: 0, note: "No cluster matched the items." };
        else {
          const result = await modelAddHandler({ elements: [...elements.values()], relationships: [...relationships.values()], changeset: args.changeset, rootPath: args.rootPath });
          staged.clusters = { accepted: clusters.length, coverageTargetsAdded: elements.size, relationshipsStaged: relationships.size, sketchesLeftWhereTheyAre: skipped, result: parsed(result) };
          if (result.isError) return jsonResult({ isError: true, ...p.named, ...staged }, { compact: true });
        }
      }
      if (args.acceptLinks?.length) {
        const links = selectLinks(args.acceptLinks, p.links);
        if (!links.length) staged.links = { matched: 0, note: "No suggested link matched the items." };
        else {
          const result = await relationshipAddHandler({ relationships: links.map((l) => ({ source: l.sketch, predicate: "tests", target: l.target })), changeset: args.changeset, rootPath: args.rootPath });
          staged.links = { accepted: links.length, result: parsed(result) };
          if (result.isError) return jsonResult({ isError: true, ...p.named, ...staged }, { compact: true });
        }
      }
      return jsonResult(
        { ...p.named, ...staged, next: "Call codebase_tests again for what is left; changeset_brief shows the testing layer as the plan now leaves it. Nothing else was staged.", evidence: EVIDENCE },
        { compact: true }
      );
    }

    if (args.cluster) {
      const c = p.clusters.find((x) => x.key === args.cluster);
      if (!c) {
        throw new CLIError(`No cluster ${args.cluster}`, ErrorCategory.USER, [`Keys: ${p.clusters.slice(0, 8).map((x) => x.key).join(", ")}${p.clusters.length > 8 ? ", ..." : ""} (call without cluster for every one)`]);
      }
      const paged = new PagedLists(args, TESTS_PAGE_SIZE);
      const members = paged.list("members", c.members);
      return jsonResult(
        {
          ...p.named,
          cluster: clusterView(c, members),
          accepts: {
            elementAdded: c.target.exists ? undefined : { id: c.target.id, type: "testing.testcoveragetarget", targetType: c.target.targetType },
            relationships: [
              ...(c.target.covers ? [`${c.target.id} covers ${c.target.covers}`] : []),
              `${c.target.id} composes ${c.toCompose} sketch(es)${c.composedElsewhere ? ` (${c.composedElsewhere} already under another coverage target are left)` : ""}`,
            ],
          },
          page: paged.page(),
          ...moreLine(paged, args),
          evidence: EVIDENCE,
        },
        { compact: true }
      );
    }

    const paged = new PagedLists(args, TESTS_PAGE_SIZE);
    const clusters = paged.list("clusters", p.clusters).map((c) => clusterView(c, "sample"));
    const links = paged.list("links", p.links);
    const sketchesInClusters = p.clusters.reduce((n, c) => n + c.members.length, 0);
    return jsonResult(
      {
        ...p.named,
        sketches: p.stats.sketches,
        summary: {
          clusters: p.clusters.length,
          sketchesInClusters,
          coveredElements: p.clusters.filter((c) => c.subject).length,
          suggestedLinks: p.links.length,
          ...(p.coverageModel ? { coverageModel: p.coverageModel } : {}),
        },
        clusters,
        links,
        page: paged.page(),
        ...moreLine(paged, args),
        stats: p.stats,
        notRead: p.notRead,
        interpret:
          "Clusters group the sketches by what their tests exercise (covers:<element>), else by describe or file. Read a cluster (cluster: key) and the code, then accept the ones you agree with (acceptClusters) and the links (acceptLinks). " +
          "A cluster with no subject covers nothing yet: after accepting it, link its coverage target to what it covers with relationship_add (covers). Every sketch stays: none is dropped or hidden.",
        evidence: EVIDENCE,
      },
      { compact: true }
    );
  });
}

export const codebaseTestsTool: McpToolDefinition<typeof inputSchema> = {
  name: "codebase_tests",
  description:
    "Suggest how the test case sketches already in the model fit the rest of it, from the test files they come from (no extraction run is repeated, nothing is staged until you accept). " +
    "clusters: every sketch under a coverage target (testing.testcoveragetarget), grouped by the element its test exercises (calls its imports lead to), else by its describe or file: tests reach the model as reviewable groups and none is dropped. " +
    "links: sketch tests element, for sketches that exist and elements added since (elements: [ids] narrows to those). " +
    "cluster: key opens one cluster's members. acceptClusters / acceptLinks stage what you accept, as your own decision (a coverage target composing its sketches and covering the element; tests links). " +
    "Lists are pages with true totals (page.totals), never cut off. Suggestions with their evidence, not verdicts; JavaScript and TypeScript test files only (others are counted in notRead).",
  inputSchema,
  writes: (args) => !!args.acceptClusters?.length || !!args.acceptLinks?.length,
  handler: codebaseTestsHandler,
};
