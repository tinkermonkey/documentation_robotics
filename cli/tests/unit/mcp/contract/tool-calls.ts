/**
 * One call (or a few) per registered dr MCP tool against the large fixture, in an order that keeps
 * the fixture meaningful: reads first, then writes into the active plan, then the code tools, the
 * verification of the plan against what they staged, and the landing last.
 *
 * Shared by the contract tests (#2461 size budgets, #2460 names, lists and hints). Each call's
 * arguments are parsed with the schema the registry registers the tool with (registeredInputSchema),
 * so a call the server would refuse fails here first, and only canonical argument names are sent.
 */
import { EventEmitter } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  registeredInputSchema,
  registeredTools
} from "../../../../src/mcp/tool-registry.js";
import { vocabularyArgumentOf } from "../../../../src/mcp/argument-vocabulary.js";
import type { McpToolDefinition } from "../../../../src/mcp/tools/shared.js";
import type { CodebaseToolDeps } from "../../../../src/mcp/tools/codebase-shared.js";
import type { AnalyzerBackend } from "../../../../src/analyzers/base-analyzer.js";
import type { SpawnFn } from "../../../../src/analyzers/index-job.js";
import {
  VerifyEngine,
  type DiscoveredRoute
} from "../../../../src/analyzers/verify-engine.js";
import { collectExtraction } from "../../../../src/analyzers/cards/extract.js";
import { createCodebaseExtractHandler } from "../../../../src/mcp/tools/codebase-extract.js";
import { createCodebaseIndexHandler } from "../../../../src/mcp/tools/codebase-index.js";
import { createCodebaseQueryHandler } from "../../../../src/mcp/tools/codebase-query.js";
import { createCodebaseVerifyHandler } from "../../../../src/mcp/tools/codebase-verify.js";
import { createChangesetVerifyHandler } from "../../../../src/mcp/tools/changeset-verify.js";
import { createReviewOpenHandler } from "../../../../src/mcp/tools/review-open.js";
import { createViewerLinkHandler } from "../../../../src/mcp/tools/viewer-link.js";
import { createProjectListHandler } from "../../../../src/mcp/tools/project-list.js";
import { createTier1StatusHandler } from "../../../../src/mcp/tools/tier1-status.js";
import {
  CONFIG,
  P,
  fakeGraph,
  springProject,
  type FakeNode,
  type FakeProject
} from "../../../helpers/fake-cbm-graph.js";
import { fakeEnsure, fakeFind, serverRecord } from "../central-farm-fixture.js";
import {
  FIXTURE_SIZE,
  HEAD,
  IDS,
  INDEX_META,
  sinceFiles,
  sourceFileOf,
  type LargeFixture
} from "./large-fixture.js";

/** What a call needs from the calls before it (an annotation's id, the as-built changeset). */
export interface CallState {
  annotationId?: string;
  asBuilt?: string;
  /** An empty folder for project_init. */
  initRoot?: string;
}

export interface ContractCall {
  tool: string;
  /** Says which call of the tool this is when it has several (`hub`, `list`): part of the call's name. */
  label?: string;
  args: (fixture: LargeFixture, state: CallState) => Record<string, unknown>;
  /** Reads what a later call needs from the answer. */
  after?: (answer: any, state: CallState) => void;
  /**
   * A call that writes and whose answer says what it wrote: no compact call is made beside it
   * (the default call already changed the fixture).
   */
  writes?: true;
  /** No compact call beside it: the arguments name a mode the detail level doesn't shape (a `list`). */
  noCompact?: true;
  /**
   * The call's answer is a page, sized to the compact budget whatever its detail (a `list` that
   * pages by bytes): held to it, not to the default budget.
   */
  pagedToCompact?: true;
}

/** A call's name, as the allowlist and failures give it. */
export const callName = (call: ContractCall) =>
  call.label ? `${call.tool} ${call.label}` : call.tool;

/**
 * Tools not called, each with why. Every registered tool is called or here (the test checks it).
 */
export const NOT_CALLED: Record<string, string> = {
  chat_launch:
    "Starts a coding agent's chat session in a terminal: no fixture answer to measure."
};

/** The calls, in the order they run. */
export const CONTRACT_CALLS: ContractCall[] = [
  // Where the repo stands.
  { tool: "project_status", args: ({ root }) => ({ rootPath: root }) },
  {
    tool: "project_status",
    label: "plan",
    args: ({ root }) => ({ rootPath: root, task: "plan" })
  },
  {
    tool: "project_status",
    label: "plan full",
    noCompact: true,
    args: ({ root }) => ({ rootPath: root, task: "plan", detail: "full" })
  },
  // The status's lists, each a page sized to the compact budget.
  ...(
    [
      "stagedChangesets",
      "changedSourceFiles",
      "uncommittedSourceFiles",
      "unreferencedFiles",
      "landedSince",
      "changedSinceIndex",
      "uncommittedEdits",
      "otherCheckouts",
      "siblingPlans"
    ] as const
  ).map(
    (list): ContractCall => ({
      tool: "project_status",
      label: list,
      noCompact: true,
      pagedToCompact: true,
      args: ({ root }) => ({ rootPath: root, list })
    })
  ),
  { tool: "project_list", args: ({ root }) => ({ rootPath: root }) },
  { tool: "model_info", args: ({ root }) => ({ rootPath: root }) },
  { tool: "model_stats", args: ({ root }) => ({ rootPath: root }) },
  // Model reads, on the hubs and the long lists.
  {
    tool: "model_list",
    args: ({ root }) => ({ rootPath: root, layer: "testing" })
  },
  {
    tool: "model_show",
    label: "hub",
    args: ({ root }) => ({ rootPath: root, id: IDS.hubFunction })
  },
  {
    tool: "model_show",
    label: "ids",
    args: ({ root }) => ({
      rootPath: root,
      ids: [IDS.hubFunction, IDS.hubComponent, IDS.hubRequirement, IDS.service]
    })
  },
  {
    tool: "model_search",
    args: ({ root }) => ({ rootPath: root, query: "sketch" })
  },
  {
    tool: "model_trace",
    args: ({ root }) => ({ rootPath: root, id: IDS.hubFunction })
  },
  { tool: "model_validate", args: ({ root }) => ({ rootPath: root }) },
  {
    tool: "model_export",
    args: ({ root }) => ({ rootPath: root, format: "markdown" })
  },
  {
    tool: "spec_type",
    args: ({ root }) => ({
      rootPath: root,
      layer: "application",
      relationships: true
    })
  },
  // Changesets: the active plan of 110 changes and the plans beside it.
  { tool: "changeset_list", args: ({ root }) => ({ rootPath: root }) },
  { tool: "changeset_show", args: ({ root }) => ({ rootPath: root }) },
  { tool: "changeset_brief", args: ({ root }) => ({ rootPath: root }) },
  {
    tool: "changeset_brief",
    label: "changes",
    args: ({ root }) => ({ rootPath: root, sections: ["changes"] })
  },
  { tool: "changeset_impact", args: ({ root }) => ({ rootPath: root }) },
  { tool: "changeset_overlaps", args: ({ root }) => ({ rootPath: root }) },
  {
    tool: "changeset_commit_preview",
    args: ({ root }) => ({ rootPath: root })
  },
  { tool: "review_open", args: ({ root }) => ({ rootPath: root }) },
  {
    tool: "viewer_link",
    args: ({ root }) => ({ rootPath: root, element: IDS.hubFunction })
  },
  // Annotations.
  {
    tool: "annotation_create",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      elementId: IDS.hubFunction,
      content: "Is the hub split before the release?"
    }),
    after: (answer, state) => {
      state.annotationId = answer.id ?? answer.annotation?.id;
    }
  },
  { tool: "annotation_list", args: ({ root }) => ({ rootPath: root }) },
  {
    tool: "annotation_get",
    args: ({ root }, s) => ({ rootPath: root, annotationId: s.annotationId })
  },
  {
    tool: "annotation_reply",
    writes: true,
    args: ({ root }, s) => ({
      rootPath: root,
      annotationId: s.annotationId,
      content: "Yes, in the plan."
    })
  },
  {
    tool: "annotation_update",
    writes: true,
    args: ({ root }, s) => ({
      rootPath: root,
      annotationId: s.annotationId,
      resolved: true
    })
  },
  {
    tool: "annotation_delete",
    writes: true,
    args: ({ root }, s) => ({ rootPath: root, annotationId: s.annotationId })
  },
  // Writes into the active plan.
  {
    tool: "model_add",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      elements: Array.from({ length: 40 }, (_, i) => ({
        layer: "application",
        type: "applicationfunction",
        name: `contract-added-${i}`
      })),
      relationships: Array.from({ length: 40 }, (_, i) => ({
        source: `application.applicationfunction.contract-added-${i}`,
        predicate: "depends-on",
        target: IDS.hubFunction
      }))
    })
  },
  {
    tool: "model_update",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      id: IDS.hubFunction,
      description: "The hub, described by the contract test."
    })
  },
  {
    tool: "relationship_add",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      source: IDS.service,
      predicate: "satisfies",
      target: "motivation.requirement.requirement-1"
    })
  },
  {
    tool: "relationship_delete",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      source: IDS.service,
      predicate: "satisfies",
      target: "motivation.requirement.requirement-1"
    })
  },
  {
    tool: "model_delete",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      id: "application.applicationfunction.contract-added-39"
    })
  },
  {
    tool: "changeset_unstage",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      elementId: "application.applicationfunction.contract-added-38"
    })
  },
  {
    tool: "changeset_update",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      intent: "The large fixture's plan, as the contract test leaves it."
    })
  },
  {
    tool: "gap_accept",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      element: IDS.hubFunction,
      direction: "outgoing",
      predicate: "triggers",
      otherType: "application.applicationevent",
      reason: "The hub raises no events."
    })
  },
  {
    tool: "gap_reopen",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      element: IDS.hubFunction,
      direction: "outgoing",
      predicate: "triggers",
      otherType: "application.applicationevent"
    })
  },
  // Changeset lifecycle beside the plan.
  {
    tool: "changeset_create",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      name: "contract-throwaway",
      activate: false
    })
  },
  {
    tool: "changeset_activate",
    writes: true,
    args: ({ root }) => ({ rootPath: root, changeset: "contract-throwaway" })
  },
  {
    tool: "changeset_deactivate",
    writes: true,
    args: ({ root }) => ({ rootPath: root })
  },
  {
    tool: "changeset_discard",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      changeset: "contract-throwaway",
      confirm: true
    })
  },
  {
    tool: "changeset_activate",
    label: "plan",
    writes: true,
    args: ({ root }) => ({ rootPath: root, changeset: IDS.plan })
  },
  {
    tool: "changeset_merge",
    writes: true,
    args: ({ root }) => ({ rootPath: root, from: "branch-checkout-1" })
  },
  // Project and lifecycle tools that read the fixture or start nothing.
  { tool: "project_upgrade", args: ({ root }) => ({ rootPath: root }) },
  { tool: "model_reload", args: ({ root }) => ({ rootPath: root }) },
  {
    tool: "model_reports",
    writes: true,
    args: ({ root }) => ({ rootPath: root })
  },
  { tool: "chat_status", args: () => ({}) },
  { tool: "tier1_status", args: ({ root }) => ({ rootPath: root }) },
  // The code tools, over the fake code graph.
  {
    tool: "codebase_index",
    args: ({ root }) => ({ rootPath: root, status: true })
  },
  {
    tool: "codebase_query",
    args: ({ root }) => ({
      rootPath: root,
      cypher: "MATCH (f:Function) RETURN f.name AS name, f.file_path AS file"
    })
  },
  { tool: "codebase_verify", args: ({ root }) => ({ rootPath: root }) },
  { tool: "codebase_tests", args: ({ root }) => ({ rootPath: root }) },
  {
    tool: "codebase_extract",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      since: "main",
      changeset: "contract-as-built",
      intent: "What the since range built."
    })
  },
  {
    tool: "codebase_extract",
    label: "view",
    args: ({ root }) => ({
      rootPath: root,
      since: "main",
      changeset: "contract-as-built",
      view: {}
    })
  },
  // A bulk decide over the since run's cards (#2612): its answer is held to the same budget.
  {
    tool: "codebase_extract",
    label: "decide",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      since: "main",
      changeset: "contract-as-built",
      confirm: true,
      decide: [
        {
          where: { files: "src/functions/" },
          as: "none",
          reason: "The contract fixture's helpers are not modelled."
        },
        // One element, so the as-built changeset the calls below name exists: a since run that stages
        // nothing makes none (#2284). From a file with no uncommitted edits, whose decisions wait.
        {
          card: "src/functions/module-010.ts#newHelper0Inmodule010",
          as: "application.applicationfunction",
          reason: "The one helper the contract fixture models."
        }
      ]
    })
  },
  {
    tool: "changeset_verify",
    args: ({ root }) => ({
      rootPath: root,
      changeset: IDS.plan,
      against: "contract-as-built"
    })
  },
  {
    tool: "changeset_adopt_source_references",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      changeset: IDS.plan,
      against: "contract-as-built"
    })
  },
  {
    tool: "changeset_adopt_unplanned",
    writes: true,
    args: ({ root }) => ({
      rootPath: root,
      changeset: IDS.plan,
      against: "contract-as-built"
    })
  },
  // A new model beside the fixture: its answer is the same size on any model.
  {
    tool: "project_init",
    writes: true,
    args: (_, s) => ({ rootPath: s.initRoot, name: "Contract Init" })
  },
  // Landing the plan last.
  {
    tool: "changeset_activate",
    label: "plan again",
    writes: true,
    args: ({ root }) => ({ rootPath: root, changeset: IDS.plan })
  },
  {
    tool: "changeset_commit",
    writes: true,
    args: ({ root }) => ({ rootPath: root, changeset: IDS.plan })
  }
];

// ------------------------------------------------------------------------------------------------
// Handlers: the registered handler, or for a tool that reaches outside the checkout (the code
// analyzer, the central process), the same handler over fakes.

/** The fake code graph: the fixture's function files, 20 of them in the since range, and functions no element names yet. */
export function fixtureCodeGraph(): FakeProject {
  const project = springProject();
  const fn = (file: string, name: string): FakeNode => ({
    label: "Function",
    name,
    qualified_name: `${P}.${file.replace(/\.ts$/, "").replace(/\//g, ".")}.${name}`,
    file_path: file,
    start_line: 1,
    end_line: 9,
    source: `export function ${name}() {}`
  });
  const nodes: FakeNode[] = [];
  for (let i = 0; i < FIXTURE_SIZE.functions; i++)
    nodes.push(fn(sourceFileOf("functions", i), `function${i}`));
  // Five new functions in each changed file.
  for (const file of sinceFiles())
    for (let k = 0; k < 5; k++)
      nodes.push(
        fn(
          file,
          `newHelper${k}In${path.basename(file, ".ts").replace(/-/g, "")}`
        )
      );
  project.nodes.push(...nodes);
  for (let i = 1; i < nodes.length; i++) {
    project.edges.push({
      type: "CALLS",
      from: nodes[0].qualified_name,
      to: nodes[i].qualified_name,
      evidence: {
        strategy: "lsp_ts_import",
        confidence: 0.95,
        candidates: 1,
        callee: nodes[i].name,
        importance: 4
      }
    });
  }
  return project;
}

/** Routes the code serves: 400, none of them in the model. */
function fixtureRoutes(): DiscoveredRoute[] {
  return Array.from({ length: 400 }, (_, i) => ({
    id: `route-${i}`,
    http_method: "GET",
    http_path: `/unmodelled/${i}/${"segment/".repeat(4)}`,
    handler: `handler${i}`,
    source_file: sourceFileOf("routes", i),
    source_symbol: `handler${i}`
  }));
}

/**
 * What the fake code tools read: by default the large fixture's code graph, its 400 routes and its
 * 20-file since range; a fixture with no code (#2460's empty model) passes an empty graph, no routes
 * and no changed files.
 */
export interface CodeFixture {
  graph?: FakeProject;
  routes?: DiscoveredRoute[];
  changed?: string[];
  /** The commit the code is at (default HEAD, the large fixture's index): the empty fixture's real one. */
  head?: string;
}

/**
 * What a real range carries beside the code (#2612): documents and data folders, each folder with
 * several long-named files. The 20 code files alone read in budget; these are what pushed a real
 * since answer past 15 KB.
 */
function sinceDocsAndData(): string[] {
  const docs = Array.from(
    { length: 120 },
    (_, i) => `docs/notes/guide-${String(i).padStart(3, "0")}.md`
  );
  const data = Array.from({ length: 40 }, (_, i) =>
    Array.from(
      { length: 6 },
      (_, f) =>
        `fixtures/recorded-responses/analyzer-collection-${i}/response-for-case-${f}.layer.json`
    )
  ).flat();
  return [...docs, ...data];
}

export function codebaseDeps(code: CodeFixture = {}): CodebaseToolDeps {
  const graph = code.graph ?? fixtureCodeGraph();
  const routes = code.routes ?? fixtureRoutes();
  const changed = code.changed ?? [...sinceFiles(), ...sinceDocsAndData()];
  const backend = {
    name: "cbm",
    displayName: "codebase-memory-mcp",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    extract: async (_root: string, options: any) =>
      collectExtraction(fakeGraph(graph), CONFIG, "cbm", options),
    withCodeGraph: async (_root: string, read: (g: ReturnType<typeof fakeGraph>) => Promise<unknown>) => read(fakeGraph(graph)),
    verify: async (projectRoot: string, options: any) =>
      new VerifyEngine().computeReport(
        projectRoot,
        routes,
        options,
        "cbm",
        INDEX_META
      ),
    query: async () => ({
      columns: ["name", "file"],
      rows: graph.nodes
        .filter((n) => n.label === "Function")
        .map((n) => [n.name, n.file_path])
    })
  } as unknown as AnalyzerBackend;
  const spawn: SpawnFn = () =>
    Object.assign(new EventEmitter(), { pid: 60000, unref() {} }) as any;
  return {
    getAnalyzer: async (name) => (name === "cbm" ? backend : undefined),
    discover: async () => ({ found: [], selected: "cbm" }),
    spawn,
    drCommand: { command: "/usr/bin/node", args: ["/opt/dr/dist/cli.js"] },
    isAlive: () => false,
    gitHead: () => code.head ?? HEAD,
    codeChanges: async () => ({
      base: "abc123",
      changed: new Set(changed),
      deleted: new Map()
    }),
    codebaseFiles: () => ({ files: [], read: () => undefined })
  };
}

type Handler = (args: any) => Promise<CallToolResult>;

/** The handler each tool is called through: the registered one, or the same over fakes. */
export function contractHandlers(
  fixture: Pick<LargeFixture, "farm">,
  code: CodeFixture = {}
): Map<string, Handler> {
  const deps = codebaseDeps(code);
  const central = () => ({
    openRegistry: fixture.farm.openRegistry,
    findRunningServer: fakeFind(null),
    ensureCentralServer: fakeEnsure({
      record: serverRecord(fixture.farm.farmRoot),
      token: "tok-contract",
      started: false
    }),
    stopCentralServer: async () => {},
    cliVersion: "999.0.0"
  });
  const handlers = new Map<string, Handler>(
    registeredTools().map((tool) => [tool.name, (args) => tool.handler(args)])
  );
  handlers.set("codebase_extract", createCodebaseExtractHandler(deps));
  handlers.set("codebase_index", createCodebaseIndexHandler(deps));
  handlers.set("codebase_query", createCodebaseQueryHandler(deps));
  handlers.set("codebase_verify", createCodebaseVerifyHandler(deps));
  handlers.set("changeset_verify", createChangesetVerifyHandler(deps));
  handlers.set("review_open", createReviewOpenHandler(central() as any));
  handlers.set("viewer_link", createViewerLinkHandler(central() as any));
  handlers.set(
    "project_list",
    createProjectListHandler({ openRegistry: fixture.farm.openRegistry })
  );
  handlers.set(
    "tier1_status",
    createTier1StatusHandler({ isAlive: () => false })
  );
  return handlers;
}

/** The tool's `detail` argument (built with the shared fragment) and whether it takes "compact". */
export function takesCompact(tool: McpToolDefinition): string | undefined {
  for (const [name, schema] of Object.entries(tool.inputSchema)) {
    if (vocabularyArgumentOf(schema as any) !== "detail") continue;
    let inner: any = schema;
    for (let depth = 0; inner && depth < 5; depth++) {
      const def = inner._zod.def;
      if (def.type === "enum")
        return Object.keys(def.entries).includes("compact") ? name : undefined;
      inner = def.innerType;
    }
  }
  return undefined;
}

/** A call's arguments, as the registered schema reads them: a call the server would refuse throws here. */
export function parsedArguments(
  tool: McpToolDefinition,
  args: Record<string, unknown>
): Record<string, unknown> {
  return registeredInputSchema(tool.name, tool.inputSchema).parse(
    args
  ) as Record<string, unknown>;
}

/** A scratch folder for project_init. */
export async function initFolder(): Promise<{
  dir: string;
  cleanup: () => Promise<void>;
}> {
  const dir = await realpath(
    await mkdtemp(path.join(tmpdir(), "dr-contract-init-"))
  );
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
