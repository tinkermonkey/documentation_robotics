/**
 * What the extraction cascade reads from a CBM project: a card, its facts and its Tier-0 outcome
 * for every candidate symbol in scope, and the CBM edges the edge mapping turns into
 * relationships. No network, no model calls, no writes. `codebase_extract` plans and stages a
 * changeset from it (src/analyzers/extraction-plan.ts).
 *
 * A symbol Tier 0 narrows or leaves open is returned undecided. When the project opted in,
 * `codebase_extract` asks Tier 1 (a decision model) about those between the Tier-0 outcome and the
 * plan (docs/analyzers/TIER1_DESIGN.md section 1.1); the rest go to the calling agent.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { assignsBareName, bareCallee, isMember, type CallEvidence, type CallGate } from "../call-evidence.js";
import type { Tier0Outcome, Tier0Rule } from "../tier0-rules.js";
import type { AnalyzerEdgeMapping, AnalyzerNodeMapping } from "../types.js";
import { parseRouteName } from "../../core/code-matcher.js";
import { CARD_FIELDS, CardBuilder, INFRA_LABELS, VENDOR_EXCLUDE, cardId, isCandidate, withStoredNames } from "./build.js";
import {
  ArchitectureRequest,
  CLUSTER_NOTE,
  LOUVAIN_ASPECT,
  LOUVAIN_WAIT_MS,
  MIN_LOUVAIN_MS,
  PROPOSAL_NOTE,
  SYSTEM_STRUCTURE_ASPECT,
  clusterEvidence,
  componentProposals,
  louvainCommunities,
  parseSystemStructure,
  type ClusterEvidence,
  type ClusterReport,
  type LouvainCommunity,
} from "./clusters.js";
import { defaultLabels } from "./classify.js";
import { codeHashes, type CodeHashes } from "./code-hash.js";
import { CbmToolError, cellNumber, routeNotServedHere } from "../cbm-responses.js";
import { buildDocIndex, collectDecisionCandidates, collectDecisionRecords, docsFor, readMentions, type DecisionCandidate, type DecisionRecord, type DocEvidence, type DocIndex } from "./docs.js";
import { buildEdgeIndex } from "./edge-index.js";
import { buildFactsIndex, factsFor } from "./facts.js";
import { collectHandRoutes, definitionFor, readRouteDefinitions, type RouteDefinition } from "./hand-routes.js";
import { TEST_PATH, namedRoutePath, normRoutePath, routeReach, routesCalledIn, type RouteReach } from "./routes.js";
import { TEST_CASE_LABEL, collectJsTestCases, testCaseLinesIn, type TestCaseStats } from "./test-cases.js";
import { pythonTestCalls } from "./py-test-calls.js";
import { symbolLinesIn, type SymbolLines } from "../call-path.js";
import { isDeclaredVariable, declarationShapesOf } from "./shapes.js";
import { tier0ForCard } from "./tier0.js";
import type { CardFacts, CardGraph, GraphNode, SymbolCard } from "./types.js";
import { cardFacts, tier0Visibility, type TriageFacts } from "./visibility.js";

/** Files whose symbols one query lists. */
const CHECK_FILES_PER_QUERY = 200;

/**
 * CBM edges whose ends are files. A file has no element of its own, so planning joins an end to
 * the one element declared in that file (extraction-plan.ts), and drops the edge when the file
 * declares none or several.
 */
export const FILE_JOINED_EDGES: ReadonlySet<string> = new Set(["IMPORTS", "TESTS_FILE"]);

/** A layer and type a label maps to outright (the node mapping's high-confidence entries). */
export interface LabelDecision {
  layer: string;
  type: string;
}

export interface ExtractionConfig {
  rules: Tier0Rule[];
  /** Edge mappings that create relationships (`usage: "verification_and_mapping"`). */
  edgeMappings: AnalyzerEdgeMapping[];
  /**
   * Labels whose node mapping decides the type when no Tier-0 rule matches: a CBM Route is an
   * `api.operation` (docs/analyzers/CASCADE_DESIGN.md, "A route handler is an application
   * function, not an operation").
   */
  labelDecisions: Record<string, LabelDecision>;
  /** The node mapping's default type per label, offered to the agent as a hint for undecided cards. */
  labelDefaults: Record<string, string>;
  /**
   * The call-edge evidence gate (src/analyzers/call-evidence.ts): which edges carry CBM's
   * resolution evidence, and the confidence below which an edge needs corroboration. Absent: no
   * evidence is read and every mapped edge counts.
   */
  callGate?: CallGate | null;
}

/** The extraction settings an analyzer mapping gives: its Tier-0 rules, edge and node mappings. */
export function extractionConfigFrom(
  rules: Tier0Rule[],
  edgeMappings: AnalyzerEdgeMapping[],
  nodeMappings: AnalyzerNodeMapping[],
  callGate?: CallGate | null
): ExtractionConfig {
  const labelDecisions: Record<string, LabelDecision> = {};
  const labelDefaults: Record<string, string> = {};
  for (const m of nodeMappings) {
    if (!m.dr_layer || !m.dr_element_type) continue;
    labelDefaults[m.cbm_label] = `${m.dr_layer}.${m.dr_element_type}`;
    if (m.confidence === "high") labelDecisions[m.cbm_label] = { layer: m.dr_layer, type: m.dr_element_type };
  }
  return {
    rules,
    edgeMappings: edgeMappings.filter((m) => m.usage === "verification_and_mapping"),
    labelDecisions,
    labelDefaults,
    ...(callGate ? { callGate } : {}),
  };
}

export interface ExtractOptions {
  /** Absolute path of the indexed codebase, so source is read from disk. */
  sourceRoot?: string;
  /** Only symbols in these files (paths relative to the codebase root); every file when absent. */
  files?: ReadonlySet<string>;
  /**
   * With `files`: more files whose symbols an earlier read of the same graph's analyzer already found
   * ({@link ExtractionGraph.nodes}), unchanged since (#2670). They are not searched for again, and are
   * in scope like `files`: their cards, edges and facts are built from the graph as it is now, so the
   * result is what a read of all the files gives.
   */
  carried?: { files: ReadonlySet<string>; nodes: readonly GraphNode[] };
  /** Without `files`: the codebase's JS/TS test files, so the cases of one the graph holds no node for are read too (#2790). */
  alsoReadTestFiles?: readonly string[];
  /** CBM labels to extract (default: the card labels plus every label a rule names). */
  labels?: string[];
  /**
   * Files whose symbols the caller wants listed (in {@link ExtractionGraph.fileSymbols}), to check
   * that the symbols existing elements name are still there.
   */
  checkFiles?: string[];
  /**
   * The files a range changed: their symbols' lines ({@link ExtractionGraph.symbolLines}) and how many symbols call
   * what they call ({@link ExtractionGraph.callerCounts}) are read too.
   */
  changedFiles?: ReadonlySet<string>;
  /** Give up past this time (epoch ms), with an {@link ExtractionTimeoutError}. */
  deadline?: number;
  /**
   * Ask codebase-memory-mcp's `get_architecture` for its component candidates and Louvain
   * communities, and attach the cross-file cluster each card is in as evidence (./clusters.ts).
   * Off by default: on the eval corpora it did not improve component typing. `maxWaitMs` bounds
   * the wait for `system_structure`, which CBM computes in the background.
   */
  clusters?: boolean | { maxWaitMs?: number };
  onProgress?: (done: number, total: number) => void;
  /**
   * Also read the cross-repository edges (`CROSS_*`) a cross-repo-intelligence pass wrote, into
   * {@link ExtractionGraph.crossEdges}. Only for a project with cross-repo targets configured
   * (src/analyzers/cross-model.ts); off by default, so a single-repo run reads nothing more.
   */
  crossModel?: boolean;
}

/** codebase-memory-mcp's cross-repository edges, written by `index_repository` mode `cross-repo-intelligence`. */
export const CROSS_EDGE_TYPES = [
  "CROSS_HTTP_CALLS",
  "CROSS_GRPC_CALLS",
  "CROSS_GRAPHQL_CALLS",
  "CROSS_TRPC_CALLS",
  "CROSS_ASYNC_CALLS",
  "CROSS_CHANNEL",
] as const;

/**
 * A `CROSS_*` edge as CBM 0.12.1 writes it in this project (observed shape, see
 * docs/analyzers/CBM_MAPPING_INVENTORY.md, "Cross-repository edges"): from this project's caller to
 * this project's own Route (or, for CROSS_CHANNEL, from the file that emits or listens to its own
 * Channel), with the other side named in the edge's properties.
 */
export interface CrossEdge {
  type: string;
  from: EdgeEnd & { label: string | null };
  /** This project's Route or Channel node the edge points at (`__route__GET__http://orders/api/orders/{}`). */
  to: { qualifiedName: string; name: string };
  /** The CBM project on the other side, and the function and file there. */
  targetProject: string;
  targetFunction: string | null;
  targetFile: string | null;
  urlPath: string | null;
  /** The HTTP method when the calling code names it; CBM leaves it empty otherwise. */
  transport: string | null;
  /**
   * The edge's source handles the route: it is the copy CBM writes into the serving project,
   * pointing back at one caller (one per handler and route: a later run overwrites it).
   */
  served: boolean;
  /** The route the target function handles in the target project, when the analyzer could read it there. */
  targetRoute?: { method: string; path: string };
}

/** The function a HANDLES edge says handles a route node, when it has one. */
function routeHandlerOf(node: GraphNode, edgeIndex: { routeHandlers: Map<string, string[]> }): string | undefined {
  const named = (node as { properties?: { handler_name?: unknown } }).properties?.handler_name;
  const handler = typeof named === "string" && named ? named : edgeIndex.routeHandlers.get(node.qualified_name)?.[0];
  return handler || undefined;
}

/**
 * The source symbol an extracted element records, as cards show it: `METHOD /path` for a route (its
 * parameters named where the code names them), `Parent.method` for a method, else the name.
 */
export function extractedSymbolOf(s: Pick<ExtractedSymbol, "card" | "routePath">): string {
  const { card } = s;
  const route = parseRouteName(card.name);
  if (route) return `${route.method} ${s.routePath ?? route.path}`;
  if (card.label === "Method" && card.parent_class) {
    const parent = card.parent_class.split(".").pop();
    if (parent) return `${parent}.${card.name}`;
  }
  return card.name;
}

/** The extraction ran past its deadline. */
export class ExtractionTimeoutError extends Error {
  constructor(readonly stage: string) {
    super(`Extraction ran out of time while ${stage}`);
    this.name = "ExtractionTimeoutError";
  }
}

export interface ExtractedSymbol {
  /** Full qualified name (with the CBM project prefix; none for routes). */
  qualifiedName: string;
  card: SymbolCard;
  facts: CardFacts;
  /** What its own code hashes to (cards/code-hash.ts): a decision keeps it, to say later whether the code changed. Absent when no source was read. */
  code?: CodeHashes;
  /** The Tier-0 outcome, or a node-mapping decision (`rule: "node-mapping:<label>"`), or null. */
  tier0: Tier0Outcome | null;
  /**
   * `layer.type`: the node mapping's default type for the symbol's label, set whatever else covers it. With no
   * Tier-0 rule or node-mapping decision it is the card's low-confidence suggestion (`label-default:<Label>`); never a decision.
   */
  labelDefault?: string;
  /** For a route: its path with the parameters named where the code names them (`/owners/{ownerId}`). */
  routePath?: string;
  /**
   * For a route: no HANDLES edge reaches it, and it has no file of its own in product code (or the
   * only edges into it are HTTP_CALLS). Code calls it, registers it without a linked handler, or
   * only names it: {@link ExtractedSymbol.reach} says which edges reach it, for the agent to read.
   * It carries no suggestion.
   */
  unhandled?: true;
  /**
   * For a route the graph's own properties say this code does not serve: another host's URL it calls (`external`), or a
   * route only an OpenAPI file declares (`openapi`) (#2116). Evidence only: it is why the card carries no suggestion.
   */
  declaredAs?: "external" | "openapi";
  /** For a route from the graph: the edges that reach it, by type and from where (#2062). Evidence only. */
  reach?: RouteReach;
  /**
   * For a route: the qualified name (with the project prefix, as {@link ExtractedSymbol.qualifiedName}) of the
   * function a HANDLES edge says handles it. Evidence only: the plan uses it to see that an operation the model
   * already names by its handler is this route's, not a new one.
   */
  handlerQualifiedName?: string;
  /**
   * For a route: what its route definition states (a Hono `createRoute`, an OpenAPI route object):
   * only the fields the code gives. Absent when no definition was found; a field it doesn't state is
   * unset, never made up from the path.
   */
  definition?: Pick<RouteDefinition, "operationId" | "summary" | "tags">;
  /** For a route no framework registration names: it was read from a server's own method and path comparisons, or a route table (cards/hand-routes.ts). */
  handRouted?: true;
  /** Doc sections that mention the symbol or name its file: description evidence (cards/docs.ts). */
  docs?: DocEvidence[];
  /** With `clusters`: the cross-file component candidate CBM put the symbol in. Evidence only. */
  cluster?: ClusterEvidence;
  /**
   * The rule that took this symbol's suggestion (`as: "suggestion"`) when it had no type to take: the agent's
   * decision to accept what the code says about the element the symbol already has (a suggested update).
   */
  acceptedUpdate?: string;
  /** The Tier-0 or node-mapping rule whose suggestion the agent took (`as: "suggestion"`): the staged change's origin says so (\`suggestedBy\`). */
  acceptedFrom?: string;
  /** Its visibility and nesting, read from the declaration (cards/visibility.ts): what project rules and triage groups go by. */
  triage?: TriageFacts;
}

export interface EdgeEnd {
  qualifiedName: string;
  name: string;
  file: string | null;
}

export interface ExtractedEdge {
  type: string;
  from: EdgeEnd;
  to: EdgeEnd;
  /** For an edge type the call gate covers: what CBM recorded about how it resolved the call. */
  evidence?: CallEvidence;
  /** The graph's imports tie the caller's file to the callee ({@link fileReach}): it imports it (by its name, in JS and TS), or they are one package. */
  imported?: true;
  /** For a WRITES edge: the code assigns the bare name and never names a member so ({@link assignsBareName}): the write is to its own variable. */
  bareName?: true;
  /** The line of the caller's file the call is on, for an edge type the call gate covers (one of them, when it makes several). */
  line?: number;
}

/**
 * In a scoped run, the files outside the scope that call into it: their symbols, as far as the graph and the source say them, and
 * the calls their code makes. Read only to say whose a call is; no card or link is made for them.
 */
export interface CallerFiles {
  symbols: ExtractedSymbol[];
  calls: ExtractedEdge[];
}

export interface ExtractionGraph {
  analyzer: string;
  project: string;
  config: ExtractionConfig;
  symbols: ExtractedSymbol[];
  /** Mapped CBM edges with at least one end in scope. */
  edges: ExtractedEdge[];
  callerFiles?: CallerFiles;
  /**
   * For each requested file the graph has nodes in: every spelling of their symbols (name,
   * `Parent.name`, qualified name without the project). A file the graph has no nodes in is absent.
   */
  fileSymbols: Record<string, string[]>;
  /**
   * With `changedFiles`: each of those files' symbols with their lines (a test file's cases too), and how many symbols
   * outside test files call each symbol the changed files call, by qualified name.
   */
  symbolLines?: Map<string, SymbolLines[]>;
  callerCounts?: Map<string, number>;
  /** Every route the graph has, as `METHOD /path` and as `__route__METHOD__/path`. */
  routes: string[];
  /** The project's architecture decision records (CBM `ADR` nodes), whatever the file scope. */
  decisions?: DecisionRecord[];
  /** Markdown files that read like decision records but have no `ADR` node (#1303 C2): evidence to check, never a record. */
  decisionCandidates?: DecisionCandidate[];
  /** Why the documentation evidence (decision records, doc sections) couldn't be read, when it couldn't. */
  docsError?: string;
  /**
   * Files that route by hand (a server comparing method and path itself, a route table) whose routes
   * could not all be read: a path built at run time, a regex that is more than literal segments. The
   * routes read from them are in `symbols`; there may be more, for the agent to read from the file.
   */
  handRoutesPartial?: string[];
  /** Why the project's files couldn't be listed to look for hand-routed routes, when they couldn't. */
  handRoutesError?: string;
  /**
   * Every Route node in the graph, whatever the run's scope: whether the code serves it (as cards are
   * decided: a HANDLES edge, or a file of its own that HTTP_CALLS alone don't reach) and every file an
   * edge into it comes from. A `since` run's cards cover only routes in its range; route candidates are
   * read against all of them (#2062).
   */
  graphRoutes?: Array<{ qualifiedName: string; served: boolean; files: string[] }>;
  summary: { cards: number; decided: number; rejected: number; narrowed: number; undecided: number; no_source: number };
  /**
   * With a file scope: the graph's own rows for the symbols found by searching the scope's files, for a later
   * read of the same range to carry ({@link ExtractOptions.carried}). Not the labels every read searches whole.
   */
  nodes?: GraphNode[];
  /**
   * JavaScript and TypeScript test files whose suites and cases were read from their text
   * (cards/test-cases.ts): a test-case symbol a file in this list doesn't have is gone.
   */
  testFiles?: string[];
  /** Test files that are there and could not be read: none of their cases is extracted. */
  testFilesNotRead?: string[];
  /** Why git couldn't list the project's files, so a full run looked for no test file the graph holds no node for. */
  testFilesUnlisted?: string;
  /** For each of those files: the titles of its cases alone, so a title that is only a suite's is not a test (#1589). */
  testCaseTitles?: Record<string, string[]>;
  /** And the titles of their suites alone (a `describe`). */
  testSuiteTitles?: Record<string, string[]>;
  /** What reading the JS/TS test files found, when there were any. */
  testCases?: TestCaseStats;
  /** For each method a test case calls on an instance: how many of the project's test files call it so (#2774). */
  methodTestFiles?: Map<string, number>;
  /** With `clusters`: whether the evidence came, and the component proposals. */
  clusters?: ClusterReport;
  /** With {@link ExtractOptions.crossModel}: the `CROSS_*` edges whose source is in scope. */
  crossEdges?: CrossEdge[];
  /** With crossEdges: every CBM project's root path, by project name, to tell which repository a target is. */
  crossProjects?: Record<string, string>;
}


/** A qualified name without the project prefix. */
export function shortQualifiedName(qn: string, project: string): string {
  return qn.startsWith(project + ".") ? qn.slice(project.length + 1) : qn;
}

/**
 * The ways an element's source reference may name a symbol: its name, `Parent.name` and its
 * qualified name without the project; for a route, `METHOD /path` and CBM's route name.
 */
export function symbolSpellings(qualifiedName: string, name: string, project: string): string[] {
  const route = parseRouteName(name) ?? parseRouteName(qualifiedName);
  if (route) return [`${route.method} ${route.path}`, `__route__${route.method}__${route.path}`];
  const short = shortQualifiedName(qualifiedName, project);
  const parts = short.split(".");
  const out = new Set<string>([name]);
  if (parts.length >= 2 && parts[parts.length - 1] === name) out.add(`${parts[parts.length - 2]}.${name}`);
  out.add(short);
  return [...out].filter(Boolean);
}

function cypherString(s: string): string {
  return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

/** Time left for planning and staging after the cluster wait, out of the extraction's deadline. */
const CLUSTER_DEADLINE_MARGIN_MS = 15_000;

/**
 * A function declared inside an exported React hook or component is its implementation (a handler,
 * a callback, a render helper), not an element: the hook or the component is. Unless a rule
 * decided it, it is rejected as nested, so a range that adds a component leaves one card, not the
 * dozen callbacks inside it. A project rule or a `decide` item still overrides this.
 */
function rejectReactInternals(symbols: ExtractedSymbol[], summary: { undecided: number; rejected: number }): void {
  const units = new Map<string, Array<{ start: number; end: number }>>();
  for (const s of symbols) {
    const { file_path: file, start_line: start, end_line: end } = s.card;
    if (!file || start === null || !declarationShapesOf(s.card).some((x) => x === "react-hook" || x === "react-component")) continue;
    (units.get(file) ?? units.set(file, []).get(file)!).push({ start, end: end ?? start });
  }
  if (!units.size) return;
  for (const s of symbols) {
    const { file_path: file, start_line: start, end_line: end } = s.card;
    if (s.tier0 || s.card.label !== "Function" || !file || start === null) continue;
    const end2 = end ?? start;
    if (!(units.get(file) ?? []).some((u) => u.start <= start && u.end >= end2 && (u.start < start || u.end > end2))) continue;
    s.tier0 = { kind: "reject", rule: "nested-in-react-unit", confidence: "high" };
    summary.undecided--;
    summary.rejected++;
  }
}

/**
 * Attach cluster evidence to the symbols and report it. Never throws: when CBM can't answer, or
 * is still computing when the wait runs out, the run goes on without evidence and says why.
 */
async function attachClusters(
  graph: CardGraph,
  structureRequest: ArchitectureRequest,
  symbols: ExtractedSymbol[],
  deadline: number | undefined
): Promise<ClusterReport> {
  const outcome = await structureRequest.result();
  if (outcome.status !== "ready") {
    return { status: outcome.status, reason: outcome.reason, waitedMs: outcome.waitedMs, note: CLUSTER_NOTE };
  }
  const structure = parseSystemStructure(outcome.result);
  const cardsByCluster = new Map<string, string[]>();
  let withCluster = 0;
  for (const s of symbols) {
    const evidence = clusterEvidence(structure, s.qualifiedName, s.card.file_path);
    if (!evidence) continue;
    s.cluster = evidence;
    withCluster++;
    if (s.tier0?.kind === "reject") continue;
    const members = cardsByCluster.get(evidence.id) ?? [];
    members.push(shortQualifiedName(s.qualifiedName, graph.project));
    cardsByCluster.set(evidence.id, members);
  }
  const proposals = componentProposals(structure, cardsByCluster);
  // The Louvain communities: one call, bounded by its own wait and the deadline, and not made when
  // too little time is left; a failure or a timeout only leaves them out, and says why.
  let communities: LouvainCommunity[] = [];
  let communitiesMissing: ClusterReport["communitiesMissing"];
  const left = deadline === undefined ? Infinity : deadline - Date.now();
  if (left < MIN_LOUVAIN_MS) {
    communitiesMissing = {
      status: "unavailable",
      reason: `get_architecture ${LOUVAIN_ASPECT} was not asked: ${Math.max(0, Math.round(left / 1000))} s of the run's budget was left`,
    };
  } else {
    const louvain = await new ArchitectureRequest((args) => graph.architecture!(args), LOUVAIN_ASPECT, {
      maxWaitMs: LOUVAIN_WAIT_MS,
      ...(deadline !== undefined ? { deadline } : {}),
    }).result();
    if (louvain.status === "ready") communities = louvainCommunities(louvain.result);
    else communitiesMissing = { status: louvain.status, reason: louvain.reason };
  }
  return {
    status: "ready",
    waitedMs: outcome.waitedMs,
    components: structure.totalComponents,
    cardsWithCluster: withCluster,
    proposals: { ...proposals, note: PROPOSAL_NOTE },
    ...(communities.length ? { communities } : {}),
    ...(communitiesMissing ? { communitiesMissing } : {}),
    note: CLUSTER_NOTE,
  };
}

/** A file's text, read from under the root only; null when it is outside it or unreadable. */
function readUnder(root: string, file: string): string | null {
  const abs = path.resolve(root, file);
  if (!abs.startsWith(root + path.sep)) return null;
  try {
    return readFileSync(abs, "utf-8");
  } catch {
    return null;
  }
}

/**
 * Read a project for extraction. Cards and Tier 0 are those of `dr analyzer classify
 * --tier0-only`; a label the node mapping decides outright (Route) is decided when no rule matches.
 */
/** At most this many files are searched file by file (#2565); a larger scope searches the project once. */
export const FILE_BY_FILE_SEARCH = 25;

/** A label whose symbols may have no file of their own: every read searches the project for it, whatever its files. */
function searchedWhole(label: string): boolean {
  return label === "Route" || label === "EnvVar" || INFRA_LABELS.has(label);
}

/** The order of a scoped read's symbols: by file and place in it, so it does not depend on how they were searched for. */
function byPlace(a: GraphNode, b: GraphNode): number {
  const line = (n: GraphNode) => (typeof n.start_line === "number" ? n.start_line : 0);
  const text = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  return text(a.file_path ?? "", b.file_path ?? "") || line(a) - line(b) || text(a.qualified_name, b.qualified_name);
}

/**
 * Every node of a label an extraction reads (#2565). With a small file scope (a narrowed or incremental re-run),
 * a label whose cards need a file of their own is searched file by file, which is much faster on a large project
 * than reading every symbol of the label: the search matches a path as a substring, so only exact paths are kept.
 * A Route (which may take its handler's file), an infrastructure or EnvVar node (which may have none), or a path
 * with glob characters is read across the project, as without a scope.
 */
export async function searchLabel(graph: CardGraph, label: string, files: ReadonlySet<string> | undefined): Promise<GraphNode[]> {
  const fields = CARD_FIELDS[label] ?? [];
  if (!files || searchedWhole(label) || files.size > FILE_BY_FILE_SEARCH || [...files].some((f) => !f || /[*?[\]{}]/.test(f))) {
    return graph.search(label, undefined, fields);
  }
  const nodes: GraphNode[] = [];
  for (const file of [...files].sort()) {
    for (const node of await graph.search(label, file, fields)) if (node.file_path === file) nodes.push(node);
  }
  return nodes;
}

/** What a caller file's symbol has of a card: only its place and declaration are read. */
const UNREAD_CARD = {
  signature: null, docstring: null, is_exported: null, is_entry_point: null, complexity: null, base_classes: [], return_type: null,
  callers: [], callees: [], callers_total: 0, callees_total: 0, imports: [], env_vars: [], routes_handled: [], http_calls: [], inherits: [], implements: [],
  route_method: null, source_lines_total: null, source_truncated: true,
} satisfies Partial<SymbolCard>;
const UNREAD_FACTS: CardFacts = { decorators: [], decorator_names: [], file_importers: 0, methods: 0, usage_files: 0 };

/** {@link CallerFiles}: the files outside the scope whose symbols call into it. */
async function readCallerFiles(
  graph: CardGraph,
  edges: readonly ExtractedEdge[],
  outOfScope: readonly ExtractedEdge[],
  scope: ReadonlySet<string>,
  textOf: ((file: string) => string | null) | undefined
): Promise<CallerFiles> {
  const files = [...new Set(edges.flatMap((e) => (e.type === "CALLS" && e.from.file && !scope.has(e.from.file) ? [e.from.file] : [])))];
  const cards = new Map<string, SymbolCard>();
  for (let i = 0; i < files.length; i += CHECK_FILES_PER_QUERY) {
    const batch = files.slice(i, i + CHECK_FILES_PER_QUERY);
    const rows = await graph.rows(
      `MATCH (n) WHERE n.file_path IN [${batch.map(cypherString).join(", ")}] RETURN n.file_path, n.qualified_name, n.name, n.label, n.start_line, n.end_line`
    );
    for (const [file, qn, name, label, first, last] of rows) {
      if (typeof file !== "string" || typeof qn !== "string" || (label !== "Function" && label !== "Method")) continue;
      const start = cellNumber(first) ?? null;
      const parent = qn.slice(0, qn.lastIndexOf("."));
      cards.set(qn, {
        ...UNREAD_CARD,
        id: cardId(graph.project, qn),
        label,
        name: str(name) ?? qn,
        qualified_name: qn,
        file_path: file,
        start_line: start,
        end_line: cellNumber(last) ?? null,
        parent_class: label === "Method" ? (parent.startsWith(`${graph.project}.`) ? parent.slice(graph.project.length + 1) : parent) : null,
        // Enough of it to read the declaration's visibility.
        source: start ? ((textOf?.(file) ?? "").split("\n").slice(start - 1, start + 2).join("\n") || null) : null,
      });
    }
  }
  const facts = cardFacts([...cards.values()], textOf);
  const within = new Set(files);
  return {
    symbols: [...cards].map(([qualifiedName, card]) => ({ qualifiedName, card, facts: UNREAD_FACTS, tier0: null, ...(facts.get(card) ? { triage: facts.get(card)! } : {}) })),
    calls: outOfScope.filter((e) => within.has(e.from.file!)),
  };
}

export async function collectExtraction(
  graph: CardGraph,
  config: ExtractionConfig,
  analyzer: string,
  options: ExtractOptions = {}
): Promise<ExtractionGraph> {
  const checkDeadline = (stage: string) => {
    if (options.deadline !== undefined && Date.now() > options.deadline) throw new ExtractionTimeoutError(stage);
  };
  // The files in scope: the ones to search, and the ones whose symbols an earlier read found (#2670).
  const scope: ReadonlySet<string> | undefined =
    options.files && options.carried ? new Set([...options.files, ...options.carried.files]) : options.files;
  const labels = options.labels?.length
    ? options.labels
    : [...new Set([...defaultLabels(config.rules), ...Object.keys(config.labelDecisions)])];

  // Clusters: the first call starts CBM's background job, which runs while the cards are built.
  const clusterWait = typeof options.clusters === "object" ? options.clusters.maxWaitMs : undefined;
  const clusterDeadline = options.deadline !== undefined ? options.deadline - CLUSTER_DEADLINE_MARGIN_MS : undefined;
  const structureRequest =
    options.clusters && graph.architecture
      ? new ArchitectureRequest((args) => graph.architecture!(args), SYSTEM_STRUCTURE_ASPECT, {
          ...(clusterWait !== undefined ? { maxWaitMs: clusterWait } : {}),
          ...(clusterDeadline !== undefined ? { deadline: clusterDeadline } : {}),
        }).start()
      : null;

  // Candidates for cards, and every route.
  const routes = new Set<string>();
  const routeNodes: GraphNode[] = [];
  const nodes: GraphNode[] = [];
  const scopeNodes: GraphNode[] = [];
  const seen = new Set<string>();
  for (const label of labels) {
    checkDeadline(`reading the ${label} symbols`);
    const carried = searchedWhole(label) ? [] : (options.carried?.nodes ?? []).filter((n) => n.label === label);
    const found = [...(await withStoredNames(graph, label, await searchLabel(graph, label, options.files))), ...carried];
    if (scope && !searchedWhole(label)) found.sort(byPlace);
    for (const node of found) {
      if (label === "Route") {
        for (const s of symbolSpellings(node.qualified_name, node.name, graph.project)) routes.add(s);
        routeNodes.push(node);
      }
      if (!isCandidate(node, label, VENDOR_EXCLUDE) || seen.has(node.qualified_name)) continue;
      // A Java or C# constructor is named after its class: like `constructor`, not an element.
      if (label === "Method" && node.qualified_name.split(".").slice(-2, -1)[0] === node.name) continue;
      // A route often has no file of its own (it takes its handler's); keep it until its card says.
      if (scope && node.file_path && !scope.has(node.file_path)) continue;
      seen.add(node.qualified_name);
      nodes.push(node);
      if (scope && !searchedWhole(label)) scopeNodes.push(node);
    }
  }

  checkDeadline("reading the symbols");
  const edgeIndex = await buildEdgeIndex(graph);
  checkDeadline("reading the edges");
  const factsIndex = await buildFactsIndex(graph);
  checkDeadline("reading the file facts");
  // Documentation evidence is optional: an analyzer that can't answer these queries leaves it out
  // and says why, rather than failing the extraction.
  let docIndex: DocIndex | null = null;
  let decisions: DecisionRecord[] = [];
  let decisionCandidates: DecisionCandidate[] = [];
  let docsError: string | undefined;
  try {
    // One MENTIONS query for both.
    const mentions = await readMentions(graph);
    docIndex = await buildDocIndex(graph, mentions);
    decisions = await collectDecisionRecords(graph, mentions);
    // Optional evidence on top of the records: an analyzer that can't answer it leaves it out.
    try {
      decisionCandidates = await collectDecisionCandidates(graph, decisions);
    } catch (error) {
      if (!(error instanceof CbmToolError)) throw error;
    }
  } catch (error) {
    if (!(error instanceof CbmToolError)) throw error;
    docIndex = null;
    decisions = [];
    docsError = error.message;
  }
  checkDeadline("reading the graph");
  // With a file scope, a route with no file of its own is built (its handler resolved, its source
  // read) only when its handler, or something that reaches it, is in a scoped file.
  if (scope) {
    const files = scope;
    const inFiles = (qns: string[] | undefined) => (qns ?? []).some((qn) => files.has(edgeIndex.qnFile.get(qn) ?? ""));
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      if (n.label === "Route" && !n.file_path && !inFiles(edgeIndex.routeHandlers.get(n.qualified_name)) && !inFiles(edgeIndex.routeCallers.get(n.qualified_name))) {
        nodes.splice(i, 1);
      }
    }
  }
  const builder = new CardBuilder(graph, edgeIndex, { scope: graph.project, sourceRoot: options.sourceRoot });

  // A route is served here when it has a HANDLES edge, or a file of its own in product code.
  // A file of its own in test code, an `ANY` method (CBM's name for a URL it saw only as text), or
  // only HTTP_CALLS edges into it is not enough: a URL string a test or client holds is a call, not
  // a route (#1303, #1321, #2062). Only a served route carries the node mapping's suggestion; the
  // others are cards with their reach, for the agent to read.
  const handled = (n: GraphNode) => {
    // Another host's URL, or a route only an OpenAPI file declares: not served here, whatever else reaches it (#2116, as verify reads it).
    if (routeNotServedHere(n)) return false;
    const handlers = (edgeIndex.routeHandlers.get(n.qualified_name) ?? []).length > 0;
    if (handlers) return true;
    if (!n.file_path || TEST_PATH.test(n.file_path)) return false;
    const into = edgeIndex.routeEdges.get(n.qualified_name) ?? [];
    if (into.length && into.every((e) => e.edge === "HTTP_CALLS")) return false;
    return !/^__route__ANY__/.test(n.qualified_name);
  };
  const served = routeNodes
    .filter(handled)
    .map((n) => ({ name: n.qualified_name, ...parseRouteName(n.qualified_name)! }))
    .filter((r) => r.method);
  // CBM's stored route names keep the code's parameter names (`/owners/{ownerId}`); search_graph
  // returns them as `{}`, a query returns them as stored.
  const routeNames = new Map<string, string>();
  if (routeNodes.length) {
    for (const [qn, name] of await graph.rows("MATCH (r:Route) RETURN r.qualified_name, r.name")) {
      if (typeof qn === "string" && typeof name === "string") routeNames.set(qn, name);
    }
  }

  const symbols: ExtractedSymbol[] = [];
  const summary = { cards: 0, decided: 0, rejected: 0, narrowed: 0, undecided: 0, no_source: 0 };
  let done = 0;
  // Cards first, then their visibility (a rule can go by who can reach a symbol), then Tier 0.
  const built: Array<{ node: GraphNode; card: SymbolCard; facts: CardFacts }> = [];
  for (const node of nodes) {
    if (done % 50 === 0) checkDeadline("building cards");
    const card = await builder.build(node);
    options.onProgress?.(++done, nodes.length);
    if (!isDeclaredVariable(card)) continue;
    if (scope && !(card.file_path && scope.has(card.file_path))) continue;
    built.push({ node, card, facts: factsFor(factsIndex, node.qualified_name, card.file_path) });
  }
  const earlySourceRoot = options.sourceRoot ? path.resolve(options.sourceRoot) : null;
  const sourceTexts = new Map<string, string | null>();
  const sourceText = earlySourceRoot
    ? (file: string): string | null => {
        if (!sourceTexts.has(file)) sourceTexts.set(file, readUnder(earlySourceRoot, file));
        return sourceTexts.get(file) ?? null;
      }
    : undefined;
  const visibilityOf = cardFacts(built.map((b) => b.card), sourceText);
  for (const { node, card, facts } of built) {
    const route = card.label === "Route" ? parseRouteName(card.name) : null;
    // A route the code does not serve as far as the graph shows (see handled): code calls it,
    // registers it without a linked handler, or only names it. Its card's reach says which.
    const unhandled = !!route && !handled(node);
    let tier0 = unhandled ? null : tier0ForCard(card, facts, config.rules, tier0Visibility(card, visibilityOf.get(card)?.visibility, sourceText));
    const byLabel = config.labelDecisions[card.label];
    if (!tier0 && byLabel && !unhandled) {
      tier0 = { kind: "decide", layer: byLabel.layer, type: byLabel.type, rule: `node-mapping:${card.label}`, confidence: "high" };
    }
    const docs = docIndex ? docsFor(docIndex, node.qualified_name, card.file_path, card.label) : [];
    summary.cards++;
    if (card.source === null && card.label !== "Route") summary.no_source++;
    if (!tier0) summary.undecided++;
    else if (tier0.kind === "decide") summary.decided++;
    else if (tier0.kind === "reject") summary.rejected++;
    else summary.narrowed++;
    symbols.push({
      qualifiedName: node.qualified_name,
      card,
      facts,
      ...(builder.hashes.has(card.id) ? { code: builder.hashes.get(card.id)! } : {}),
      tier0,
      ...(route ? { routePath: namedRoutePath(route.path, routeNames.get(node.qualified_name), card.source) } : {}),
      ...(unhandled ? { unhandled: true as const } : {}),
      ...(route && routeNotServedHere(node) ? { declaredAs: routeNotServedHere(node)! } : {}),
      ...(route ? { reach: routeReach(edgeIndex.routeEdges.get(node.qualified_name) ?? [], (qn) => builder.shortQn(qn)) } : {}),
      ...(route && !unhandled && routeHandlerOf(node, edgeIndex) ? { handlerQualifiedName: routeHandlerOf(node, edgeIndex)! } : {}),
      ...(!unhandled && config.labelDefaults[card.label] ? { labelDefault: config.labelDefaults[card.label] } : {}),
      ...(docs.length ? { docs } : {}),
    });
  }

  // What the routes' definitions say, and the routes a server routes by hand (the graph has none).
  const handPartial: string[] = [];
  let handRoutesError: string | undefined;
  if (options.sourceRoot) {
    const root = path.resolve(options.sourceRoot);
    const texts = new Map<string, string | null>();
    const textOf = (file: string): string | null => {
      if (!texts.has(file)) {
        const abs = path.resolve(root, file);
        let text: string | null = null;
        if (abs.startsWith(root + path.sep)) {
          try {
            text = readFileSync(abs, "utf-8");
          } catch {
            text = null;
          }
        }
        texts.set(file, text);
      }
      return texts.get(file) ?? null;
    };
    const definitions = new Map<string, RouteDefinition[]>();
    const definitionsIn = (file: string) => {
      if (!definitions.has(file)) definitions.set(file, readRouteDefinitions(textOf(file) ?? ""));
      return definitions.get(file)!;
    };
    for (const s of symbols) {
      const route = parseRouteName(s.card.name);
      if (!route || s.unhandled || !s.card.file_path) continue;
      const def = definitionFor(definitionsIn(s.card.file_path), route.method, s.routePath ?? route.path);
      if (def && (def.operationId || def.summary || def.tags)) {
        s.definition = { ...(def.operationId ? { operationId: def.operationId } : {}), ...(def.summary ? { summary: def.summary } : {}), ...(def.tags ? { tags: def.tags } : {}) };
      }
    }
    const routeDecision = config.labelDecisions.Route;
    let files: string[] = [];
    try {
      files = [...new Set((await graph.rows("MATCH (f:File) RETURN f.file_path")).map(([f]) => f).filter((f): f is string => typeof f === "string"))];
    } catch (error) {
      // An analyzer that can't list its files gives no hand-routed routes: said, not swallowed.
      handRoutesError = error instanceof Error ? error.message : String(error);
    }
    const hand = collectHandRoutes(scope ? files.filter((f) => scope!.has(f)) : files, textOf);
    handPartial.push(...hand.partialFiles);
    const have = new Set(served.map((r) => `${r.method} ${normRoutePath(r.path)}`));
    for (const r of hand.routes) {
      if (have.has(`${r.method} ${normRoutePath(r.path)}`)) continue;
      have.add(`${r.method} ${normRoutePath(r.path)}`);
      const qn = `__route__${r.method}__${r.path}`;
      const card: SymbolCard = {
        id: cardId(graph.project, `${qn}@${r.file}`),
        label: "Route",
        name: qn,
        qualified_name: qn,
        file_path: r.file,
        start_line: r.line,
        end_line: r.line,
        signature: null,
        docstring: null,
        is_exported: null,
        is_entry_point: null,
        complexity: null,
        parent_class: null,
        base_classes: [],
        return_type: null,
        callers: r.handler ? [r.handler] : [],
        callees: [],
        callers_total: r.handler ? 1 : 0,
        callees_total: 0,
        imports: [],
        env_vars: [],
        routes_handled: [r.path],
        http_calls: [],
        inherits: [],
        implements: [],
        route_method: r.method,
        source: (textOf(r.file) ?? "").split("\n").slice(Math.max(0, r.line - 3), r.line + 12).join("\n") || null,
        source_lines_total: null,
        source_truncated: false,
      };
      const facts = factsFor(factsIndex, qn, r.file);
      const tier0: Tier0Outcome | null = routeDecision
        ? { kind: "decide", layer: routeDecision.layer, type: routeDecision.type, rule: "node-mapping:Route", confidence: "high" }
        : null;
      summary.cards++;
      if (tier0) summary.decided++;
      else summary.undecided++;
      for (const spelling of [`${r.method} ${r.path}`, qn]) routes.add(spelling);
      const def = definitionFor(definitionsIn(r.file), r.method, r.path);
      // Its registration line alone: the lines around it on the card are other routes' and other code's.
      const code = codeHashes((textOf(r.file) ?? "").split("\n")[r.line - 1], r.path);
      symbols.push({
        qualifiedName: qn,
        card,
        facts,
        ...(code ? { code } : {}),
        tier0,
        routePath: r.path,
        handRouted: true,
        ...(def && (def.operationId || def.summary || def.tags)
          ? { definition: { ...(def.operationId ? { operationId: def.operationId } : {}), ...(def.summary ? { summary: def.summary } : {}), ...(def.tags ? { tags: def.tags } : {}) } }
          : {}),
      });
    }
  }

  // Visibility and nesting, read from the declarations (a file's text only when a JS/TS
  // declaration has no export on its own line).
  const triage = cardFacts(
    symbols.map((s) => s.card),
    sourceText
  );
  for (const s of symbols) {
    const facts = triage.get(s.card);
    if (facts) s.triage = facts;
  }
  rejectReactInternals(symbols, summary);

  // Mapped edges with an end in scope (all of them when the whole project is in scope).
  const inScope = new Set(symbols.map((s) => s.qualifiedName));
  const scopeFiles = new Set(symbols.map((s) => s.card.file_path).filter((f): f is string => !!f));
  const edges: ExtractedEdge[] = [];
  const edgeSeen = new Set<string>();
  // Calls no scoped symbol makes or takes: a scoped run's caller files may need them.
  const outOfScope: ExtractedEdge[] = [];
  const gated = new Set(config.callGate?.edges ?? []);
  // For the call gate: the files each file imports each name from (one query for the project).
  const importsOf = new Map<string, string[]>();
  const importKey = (file: string, name: string) => `${file}\u0000${name}`;
  checkDeadline("reading imports");
  for (const [af, name, bf] of await graph.rows("MATCH (a)-[r:IMPORTS]->(b) RETURN a.file_path, r.local_name, b.file_path")) {
    if (typeof af !== "string" || typeof bf !== "string" || !af || !bf) continue;
    if (typeof name !== "string" || !name) continue;
    const list = importsOf.get(importKey(af, name));
    if (!list) importsOf.set(importKey(af, name), [bf]);
    else if (!list.includes(bf)) list.push(bf);
  }
  /** Whether an assignment the index matched to a member, or to a symbol of another file, sets a variable of the caller's own (#2823). */
  const writesBareName = (file: string, toFile: string, qualifiedName: string, name: string, start?: number, end?: number): boolean => {
    if (file === toFile && !isMember(graph.project, toFile, qualifiedName)) return false;
    const text = sourceText?.(file);
    return typeof text === "string" && assignsBareName(file, start ? text.split("\n").slice(start - 1, end ?? start).join("\n") : text, name);
  };
  // Who calls what the changed files call: a helper called from everywhere is a weaker lead (#2721).
  const callersOf = new Map<string, Set<string>>();
  const calledByChanged = new Set<string>();
  for (const type of [...new Set(config.edgeMappings.map((m) => m.cbm_edge))]) {
    checkDeadline("reading edges");
    // A gated edge type also reads CBM's resolution evidence and the callee's importance.
    const withEvidence = gated.has(type);
    const rows = await graph.rows(
      `MATCH (a)-[r:${type}]->(b) RETURN a.qualified_name, a.file_path, a.name, b.qualified_name, b.file_path, b.name` +
        (withEvidence ? ", r.strategy, r.confidence, r.candidates, r.callee, b.importance, r.line" : type === "WRITES" ? ", a.start_line, a.end_line" : "")
    );
    const fileJoined = FILE_JOINED_EDGES.has(type);
    for (const row of rows) {
      const [aq, af, an, bq, bf, bn, strategy, confidence, candidates, callee, importance, at] = row;
      if (typeof aq !== "string" || typeof bq !== "string" || aq === bq) continue;
      const from = { qualifiedName: aq, name: str(an) ?? aq, file: str(af) };
      const to = { qualifiedName: bq, name: str(bn) ?? bq, file: str(bf) };
      if (options.changedFiles && type === "CALLS" && from.file) {
        if (options.changedFiles.has(from.file)) calledByChanged.add(bq);
        if (!TEST_PATH.test(from.file)) (callersOf.get(bq) ?? callersOf.set(bq, new Set()).get(bq)!).add(aq);
      }
      const touches =
        !scope ||
        inScope.has(aq) ||
        inScope.has(bq) ||
        // A call the index leaves on the file, or on a variable: its line says whose it is (link-ends.ts).
        (type === "CALLS" && from.file !== null && scopeFiles.has(from.file)) ||
        (fileJoined && ((from.file !== null && scopeFiles.has(from.file)) || (to.file !== null && scopeFiles.has(to.file))));
      const line = withEvidence ? { line: cellNumber(at) } : {};
      if (!touches) {
        if (type === "CALLS" && from.file) outOfScope.push({ type, from, to, imported: true, ...(line.line ? { line: line.line } : {}) });
        continue;
      }
      const key = `${type}|${aq}|${bq}`;
      if (edgeSeen.has(key)) continue;
      edgeSeen.add(key);
      const tie = from.file && to.file && factsIndex.reaches(from.file, to.file, bq) ? { imported: true as const } : {};
      const conf = withEvidence ? cellNumber(confidence) : undefined;
      if (conf === undefined) {
        const bareName = type === "WRITES" && from.file !== null && to.file !== null && writesBareName(from.file, to.file, bq, to.name, cellNumber(row[6]), cellNumber(row[7]));
        edges.push({ type, from, to, ...tie, ...(bareName ? { bareName: true as const } : {}), ...(line.line ? { line: line.line } : {}) });
        continue;
      }
      const name = bareCallee(str(callee) ?? undefined);
      const importedFrom = name && from.file ? importsOf.get(importKey(from.file, name)) ?? [] : [];
      // A name imported through a file that passes it on comes from the callee's file as well (#2714).
      const passedOn =
        !!from.file && !!to.file && importedFrom.length > 0 && name === to.name && !isMember(graph.project, to.file, bq) && factsIndex.reaches(from.file, to.file, bq, true);
      const evidence: CallEvidence = {
        confidence: conf,
        ...(str(strategy) ? { strategy: str(strategy)! } : {}),
        ...(cellNumber(candidates) !== undefined ? { candidates: cellNumber(candidates) } : {}),
        ...(str(callee) ? { callee: str(callee)! } : {}),
        ...(cellNumber(importance) !== undefined ? { calleeImportance: cellNumber(importance) } : {}),
        callerFile: from.file,
        calleeFile: to.file,
        importedFrom: passedOn && !importedFrom.includes(to.file!) ? [...importedFrom, to.file!] : importedFrom,
      };
      edges.push({ type, from, to, evidence, ...tie, ...(line.line ? { line: line.line } : {}) });
    }
  }

  const callerFiles = scope ? await readCallerFiles(graph, edges, outOfScope, scope, sourceText) : undefined;

  // JavaScript and TypeScript test cases: anonymous it() / test() callbacks have no node, so they
  // are read from the test files' text, with the calls each one makes (cards/test-cases.ts).
  const mappedEdges = new Set(config.edgeMappings.map((m) => m.cbm_edge));
  let testCases: Awaited<ReturnType<typeof collectJsTestCases>> | null = null;
  if (options.sourceRoot && (!options.labels?.length || options.labels.includes(TEST_CASE_LABEL))) {
    checkDeadline("reading test files");
    testCases = await collectJsTestCases(graph, (qn) => cardId(graph.project, qn), {
      sourceRoot: options.sourceRoot,
      files: scope,
      ...(options.alsoReadTestFiles ? { alsoRead: options.alsoReadTestFiles } : {}),
      edgeTypes: mappedEdges,
    });
    for (const s of testCases.symbols) {
      symbols.push(s);
      summary.cards++;
      if (s.tier0?.kind === "decide") summary.decided++;
      else summary.rejected++;
    }
    for (const e of testCases.edges) {
      const key = `${e.type}|${e.from.qualifiedName}|${e.to.qualifiedName}`;
      if (edgeSeen.has(key)) continue;
      edgeSeen.add(key);
      edges.push(e);
    }
  }

  // The calls a pytest test makes through an import of its own, which the graph holds no edge for (#2790). Not for a read of
  // some labels alone (codebase_verify), which asks nothing of the tests' calls.
  if (sourceText && !options.labels?.length && mappedEdges.has("CALLS")) {
    for (const e of await pythonTestCalls(graph, symbols, sourceText)) {
      const key = `${e.type}|${e.from.qualifiedName}|${e.to.qualifiedName}`;
      if (edgeSeen.has(key)) continue;
      edgeSeen.add(key);
      edges.push(e);
    }
  }

  // A test that calls a served route by its URL (MockMvc, RestTemplate, supertest) makes the HTTP
  // call CBM has no edge for: one HTTP_CALLS edge from the test to the route.
  if (config.edgeMappings.some((m) => m.cbm_edge === "HTTP_CALLS")) {
    for (const s of symbols) {
      const testing = s.tier0?.kind === "decide" && s.tier0.layer === "testing";
      if (!testing && !(s.card.file_path && TEST_PATH.test(s.card.file_path))) continue;
      for (const name of routesCalledIn(s.card.source, served)) {
        const key = `HTTP_CALLS|${s.qualifiedName}|${name}`;
        if (edgeSeen.has(key)) continue;
        edgeSeen.add(key);
        edges.push({
          type: "HTTP_CALLS",
          from: { qualifiedName: s.qualifiedName, name: s.card.name, file: s.card.file_path },
          to: { qualifiedName: name, name, file: null },
        });
      }
    }
  }

  // Cross-repository edges, only when asked for: a source in scope (a file of the range).
  let crossEdges: CrossEdge[] | undefined;
  if (options.crossModel) {
    crossEdges = [];
    for (const type of CROSS_EDGE_TYPES) {
      checkDeadline("reading cross-repository edges");
      const rows = await graph.rows(
        `MATCH (a)-[r:${type}]->(b) RETURN a.qualified_name, a.file_path, a.name, a.label, b.qualified_name, b.name, ` +
          "r.target_project, r.target_function, r.target_file, r.url_path, r.transport"
      );
      for (const [aq, af, an, al, bq, bn, tp, tf, tfile, url, transport] of rows) {
        if (typeof aq !== "string" || typeof bq !== "string" || !str(tp)) continue;
        const file = str(af);
        if (scope && !(file && scope.has(file))) continue;
        crossEdges.push({
          type,
          from: { qualifiedName: aq, name: str(an) ?? aq, file, label: str(al) },
          to: { qualifiedName: bq, name: str(bn) ?? bq },
          targetProject: str(tp)!,
          targetFunction: str(tf),
          targetFile: str(tfile),
          urlPath: str(url),
          transport: str(transport),
          served: (edgeIndex.routeHandlers.get(bq) ?? []).includes(aq),
        });
      }
    }
  }

  // The symbols in each file the caller asked about, of every label (a React component declared
  // as `const X = () => ...` is a Variable), a batch of files per query.
  const fileSymbols: Record<string, string[]> = {};
  const checkFiles = [...new Set(options.checkFiles ?? [])];
  for (let i = 0; i < checkFiles.length; i += CHECK_FILES_PER_QUERY) {
    const batch = checkFiles.slice(i, i + CHECK_FILES_PER_QUERY);
    const rows = await graph.rows(
      `MATCH (n) WHERE n.file_path IN [${batch.map(cypherString).join(", ")}] RETURN n.file_path, n.qualified_name, n.name, n.label`
    );
    for (const [file, qn, name, label] of rows) {
      // A file the graph holds only as a File node (a document, a config) has no symbols to check.
      if (typeof file !== "string" || typeof qn !== "string" || label === "File" || label === "Folder") continue;
      const found = (fileSymbols[file] ??= []);
      for (const sp of symbolSpellings(qn, str(name) ?? qn, graph.project)) if (!found.includes(sp)) found.push(sp);
    }
  }
  // A test file's suites and cases are its symbols too.
  for (const file of checkFiles) {
    for (const name of testCases?.fileSymbols[file] ?? []) {
      const found = (fileSymbols[file] ??= []);
      if (!found.includes(name)) found.push(name);
    }
  }

  const clusters: ClusterReport | undefined = structureRequest
    ? await attachClusters(graph, structureRequest, symbols, clusterDeadline)
    : options.clusters
      ? { status: "unavailable", reason: "this analyzer's graph has no get_architecture", waitedMs: 0, note: CLUSTER_NOTE }
      : undefined;

  let symbolLines: Map<string, SymbolLines[]> | undefined;
  if (options.changedFiles?.size) {
    checkDeadline("reading the changed files' symbol lines");
    symbolLines = await symbolLinesIn(graph, [...options.changedFiles]);
    // A test case has no node: its lines are the ones the test reader gave it.
    for (const { qualifiedName, card } of testCases?.symbols ?? []) {
      if (card.label !== TEST_CASE_LABEL || !card.file_path) continue;
      symbolLines.get(card.file_path)?.push({ qualifiedName, name: card.name, start: card.start_line, end: card.end_line });
    }
    // A run over some of the files places the cases of the changed test files it leaves out too (#2721).
    const leftOut = [...options.changedFiles].filter((f) => scope && !scope.has(f));
    if (testCases && leftOut.length) for (const [file, cases] of await testCaseLinesIn(graph, leftOut, options.sourceRoot!)) symbolLines.get(file)?.push(...cases);
  }
  const callerCounts = new Map([...calledByChanged].map((qn) => [qn, callersOf.get(qn)?.size ?? 0]));

  return {
    analyzer,
    project: graph.project,
    config,
    symbols,
    edges,
    ...(callerFiles?.symbols.length ? { callerFiles } : {}),
    fileSymbols,
    ...(symbolLines ? { symbolLines, callerCounts } : {}),
    routes: [...routes],
    ...(decisions.length ? { decisions } : {}),
    ...(decisionCandidates.length ? { decisionCandidates } : {}),
    ...(docsError ? { docsError } : {}),
    summary,
    ...(scope ? { nodes: scopeNodes } : {}),
    ...(handPartial.length ? { handRoutesPartial: handPartial } : {}),
    ...(handRoutesError ? { handRoutesError } : {}),
    ...(routeNodes.length
      ? {
          graphRoutes: routeNodes.map((n) => ({
            qualifiedName: n.qualified_name,
            served: handled(n),
            files: [...new Set((edgeIndex.routeEdges.get(n.qualified_name) ?? []).map((e) => e.file).filter((f): f is string => !!f))].sort(),
          })),
        }
      : {}),
    ...(testCases?.unread.length ? { testFilesNotRead: testCases.unread } : {}),
    ...(testCases ? { testFiles: testCases.filesRead, testCaseTitles: testCases.fileCases, testSuiteTitles: testCases.fileSuites } : {}),
    ...(testCases?.stats.files ? { testCases: testCases.stats } : {}),
    ...(testCases?.methodTestFiles.size ? { methodTestFiles: testCases.methodTestFiles } : {}),
    ...(clusters ? { clusters } : {}),
    ...(crossEdges ? { crossEdges } : {}),
  };
}
