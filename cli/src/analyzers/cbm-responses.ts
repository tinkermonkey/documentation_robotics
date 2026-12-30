/**
 * codebase-memory-mcp (CBM) response contract
 *
 * Every CBM tool call made by the analyzer goes through {@link CbmTools}. It asks for JSON
 * (`format: "json"`; CBM 0.11+ answers in text otherwise), follows the result pages, turns
 * error payloads into errors, and normalises each tool's JSON into the shapes the analyzer
 * works with. Two response generations are accepted:
 *
 * - CBM 0.11 / 0.12 (grouped, paged):
 *   - search_graph: `{ cols, groups: [{ qn_prefix, file, rows }], has_more, next_offset }`
 *   - query_graph:  `{ columns, rows, has_more, next_cursor, next_offset }`
 *   - trace_path:   `{ callers|callees: { cols: [name, hop], groups: [{ qn_prefix, rows }] }, next_cursor }`
 *   - list_projects: `{ projects: [{ name, root_path }], has_more }`
 *   - detect_changes (0.12 only): `{ merge_base, changed_files, seeds, impacted }`, each list
 *     paged on its own cursor (see {@link normalizeDetectChanges})
 * - CBM 0.10 and earlier (flat): search_graph `{ results | nodes: [...] }`, trace_path
 *   `{ nodes, edges }`, query_graph `{ columns, rows }` (or `{ records }`), list_projects
 *   `{ projects }`. These pass through unchanged and are never paged.
 *
 * A grouped row's qualified name is `qn_prefix ? qn_prefix + "." + name : name` (the
 * response's own `qn_rule`); the row's `name` is that qualified-name suffix, which is the
 * symbol name for code nodes but only a fragment for Route nodes, whose path lives in the
 * qualified name (`__route__GET__/vets.html`).
 */

import * as path from "path";
import { parseRouteName } from "../core/code-matcher.js";
import { CLIError, ErrorCategory } from "../utils/errors.js";
import { ANALYZER_MIN_VERSION } from "./install-guide.js";
import { TEST_PATH } from "./cards/routes.js";
import type { ChangedSymbol, DetectedChanges, ImpactedSymbol } from "./types.js";

/**
 * A CBM file path relative to the codebase root. CBM stores repository-relative paths
 * (0.10 and 0.12 alike); absolute ones are relativised, relative ones kept as they are.
 * `path.relative` alone would resolve a relative path against the process cwd.
 */
export function relativeToRoot(codebaseRoot: string | undefined, filePath: string): string {
  if (!filePath || !codebaseRoot || !path.isAbsolute(filePath)) return filePath;
  return path.relative(codebaseRoot, filePath);
}

/** Graph node in the shape the analyzer consumes (same as CBM 0.10's flat search results). */
export interface CbmGraphNode {
  id?: string;
  name?: string;
  qualified_name?: string;
  label: string;
  file_path?: string;
  properties?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface CbmProject {
  name: string;
  root_path: string;
  [key: string]: unknown;
}

export interface QueryGraphResult {
  columns: string[];
  rows: unknown[][];
}

/** Call-graph node from trace_path; `depth` is the hop count from the traced symbol. */
export interface TraceNode {
  id?: string;
  qualified_name?: string;
  name?: string;
  file_path?: string;
  source_symbol?: string;
  depth?: number;
  [key: string]: unknown;
}

export interface TraceEdge {
  from_node: string;
  to_node: string;
  type?: string;
  [key: string]: unknown;
}

export interface TraceResult {
  nodes: TraceNode[];
  edges: TraceEdge[];
  /** "grouped" for CBM 0.11+ (no per-edge types, no file paths), "flat" for 0.10. */
  shape: "grouped" | "flat";
}

/** Handler of a Route, from a `(f)-[:HANDLES]->(r:Route)` query. */
export interface RouteHandler {
  route_qualified_name: string;
  qualified_name: string;
  name: string;
  file_path?: string;
  start_line?: number;
  end_line?: number;
}

/** Minimal client surface; StdioClient satisfies it. */
export interface CbmToolInvoker {
  invokeTool(name: string, args?: unknown, options?: { timeout?: number }): Promise<unknown>;
}

/** CBM answered a tool call with an error (bad Cypher, unknown symbol, failed index, ...). */
export class CbmToolError extends CLIError {
  constructor(
    public readonly tool: string,
    public readonly detail: string,
    public readonly hint?: string
  ) {
    super(
      `codebase-memory-mcp ${tool} failed: ${detail}`,
      ErrorCategory.SYSTEM,
      hint ? [hint] : undefined
    );
    this.name = "CbmToolError";
  }
}

/** Why the analyzer can hold no index of code DR has a record of indexing (#2812). */
export const NO_INDEX_CAUSES = "it was never indexed here, or the index was deleted or damaged, its cache cleared, or written with another CBM_CACHE_DIR";

/** CBM answered that it has no index of the project a call names (#2812): the answer says what to do, not what CBM's hint does. */
export class CbmNoIndexError extends CbmToolError {
  constructor(tool: string, detail: string) {
    super(tool, detail);
    this.name = "CbmNoIndexError";
    this.message = `The code is not indexed: codebase-memory-mcp holds no index of this project (${NO_INDEX_CAUSES})`;
    this.exitCode = ErrorCategory.USER;
    this.suggestions = [
      "Call codebase_index with wait: 30 (then with status: true and wait: 30 until job.state is done), or run `dr analyzer index`, then try again",
    ];
  }
}

/**
 * A paged read that CBM answered `stale_cursor` on every restart: the project was reindexed
 * under it again and again (#2111). A system condition, not a mistake in the call: it says to
 * repeat the call, and is never restarted again or reworded as a user error.
 */
export class CbmIndexChangedError extends CbmToolError {
  constructor(tool: string, restarts: number) {
    super(
      tool,
      `the project was reindexed while this read was paging through its results, ${restarts + 1} times in a row (stale_cursor). Repeat the call`,
      "codebase-memory-mcp reindexes by itself after a commit or an edit, and a paged read that one lands in the middle of has to start over. It succeeds once the code stops changing."
    );
    this.name = "CbmIndexChangedError";
  }
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Page sizes: the largest each tool accepts, so most results arrive in one page. */
const SEARCH_PAGE = 500;
/** query_graph's `max_rows` maximum: a page is then cut by the output budget, about 4 MB, long before by rows (#2893). */
const QUERY_PAGE = 99_998;
const TRACE_PAGE = 5000;
const PROJECTS_PAGE = 500;
/** detect_changes' largest page for each of its lists. */
const DETECT_PAGE = 1000;
/** Lifts CBM's default 3,200-token output budget, which otherwise truncates a page early. */
const MAX_OUTPUT_TOKENS = 1_000_000;
/** Guard against a server that keeps reporting has_more without advancing. */
const MAX_PAGES = 1000;
/**
 * How many times one paged read starts over from its first page when CBM answers `stale_cursor`
 * (the project was reindexed between its pages) before it gives up and says to repeat the call.
 */
export const MAX_STALE_RESTARTS = 3;

/** CBM refused a cursor because the project was reindexed after it was issued (#2111). */
function isStaleCursor(error: unknown): error is CbmToolError {
  return error instanceof CbmToolError && !(error instanceof CbmIndexChangedError) && /stale_cursor/i.test(error.detail);
}

/**
 * Throw if a tool result is an error payload. Since we always ask for JSON, a bare string is
 * an error message (CBM 0.12 sends Cypher errors as text); objects carry `error` or
 * `status: "error"` with an optional `hint`.
 */
export function assertToolResult(tool: string, raw: unknown): void {
  if (typeof raw === "string") {
    throw new CbmToolError(tool, raw.trim() || "empty response");
  }
  if (!isObj(raw)) return;
  const hint = typeof raw.hint === "string" ? raw.hint : undefined;
  if (typeof raw.error === "string") {
    if (/project not found or not indexed/i.test(raw.error)) throw new CbmNoIndexError(tool, raw.error);
    throw new CbmToolError(tool, raw.error, hint);
  }
  if (raw.status === "error") {
    throw new CbmToolError(tool, typeof raw.message === "string" ? raw.message : "status: error", hint);
  }
}

/** Qualified name from a grouped row (the response's qn_rule). */
export function groupedQualifiedName(prefix: unknown, name: string): string {
  return typeof prefix === "string" && prefix !== "" ? `${prefix}.${name}` : name;
}

/** Parse "12-30" into start/end lines. */
function parseLines(lines: unknown): { start_line?: number; end_line?: number } {
  if (typeof lines !== "string") return {};
  const m = lines.match(/^(\d+)-(\d+)$/);
  return m ? { start_line: Number(m[1]), end_line: Number(m[2]) } : {};
}

/** Paging cursor fields shared by the grouped tools. */
interface PageInfo {
  hasMore: boolean;
  nextOffset?: number;
  nextCursor?: string;
}

function pageInfo(raw: Obj): PageInfo {
  return {
    hasMore: raw.has_more === true,
    nextOffset: typeof raw.next_offset === "number" ? raw.next_offset : undefined,
    nextCursor:
      typeof raw.next_cursor === "string"
        ? raw.next_cursor
        : typeof raw.next === "string"
          ? raw.next
          : undefined,
  };
}

/**
 * Normalise one search_graph page into analyzer nodes.
 *
 * Grouped rows become `{ name, qualified_name, label, file_path, properties }` where
 * properties carry `name`, `start_line`/`end_line` (from `lines`), `fan_in`/`fan_out`
 * (from `in`/`out`) and any extra `fields` columns. Route nodes get the path from their
 * qualified name as `name` and the method as `properties.method` when absent, matching
 * how CBM stores them (name `/vets`, qualified name `__route__GET__/vets`).
 */
export function normalizeSearchGraph(raw: unknown): { nodes: CbmGraphNode[] } & PageInfo {
  if (!isObj(raw)) {
    throw new CLIError("Invalid response from search_graph", ErrorCategory.SYSTEM, [
      "Ensure codebase-memory-mcp is properly installed and functional",
    ]);
  }

  // CBM 0.10 and earlier: flat node arrays.
  const flat = raw.results ?? raw.nodes;
  if (Array.isArray(flat)) {
    return { nodes: flat as CbmGraphNode[], hasMore: false };
  }

  if (!Array.isArray(raw.groups) || !Array.isArray(raw.cols)) {
    throw new CLIError("Invalid response from search_graph: no results", ErrorCategory.SYSTEM, [
      `Expected 'groups' (CBM 0.11+) or 'results'/'nodes' (CBM 0.10), got keys: ${Object.keys(raw).join(", ") || "(none)"}`,
      "Ensure codebase-memory-mcp is properly installed and returning valid results",
    ]);
  }

  const cols = raw.cols as string[];
  const nodes: CbmGraphNode[] = [];
  for (const group of raw.groups as Obj[]) {
    const file = typeof group.file === "string" && group.file !== "" ? group.file : undefined;
    for (const row of (group.rows ?? []) as unknown[][]) {
      const cell: Obj = {};
      cols.forEach((c, i) => (cell[c] = row[i]));
      const rowName = String(cell.name ?? "");
      const qualifiedName = groupedQualifiedName(group.qn_prefix, rowName);
      const label = String(cell.label ?? "");

      const properties: Obj = {};
      for (const [k, v] of Object.entries(cell)) {
        if (k === "name" || k === "label" || k === "lines" || k === "in" || k === "out") continue;
        if (v !== null && v !== undefined) properties[k] = v;
      }
      Object.assign(properties, parseLines(cell.lines));
      if (typeof cell.in === "number") properties.fan_in = cell.in;
      if (typeof cell.out === "number") properties.fan_out = cell.out;

      let name = rowName;
      const route = label === "Route" ? parseRouteName(qualifiedName) : null;
      // The method stays in the qualified name, where the analyzer reads it
      if (route) name = route.path;
      properties.name = name;

      nodes.push({ name, qualified_name: qualifiedName, label, file_path: file, properties });
    }
  }
  return { nodes, ...pageInfo(raw) };
}

/** Normalise one query_graph page. Accepts `{ columns, rows }` and the legacy `{ records }`. */
export function normalizeQueryGraph(raw: unknown): QueryGraphResult & PageInfo & { truncated?: true; truncationReason?: string } {
  if (!isObj(raw)) {
    throw new CLIError("Invalid response from query_graph", ErrorCategory.SYSTEM, [
      "Ensure codebase-memory-mcp is properly installed and functional",
    ]);
  }
  if (Array.isArray(raw.columns) && Array.isArray(raw.rows)) {
    return {
      columns: raw.columns as string[],
      rows: raw.rows as unknown[][],
      ...pageInfo(raw),
      ...(raw.truncated === true ? { truncated: true as const } : {}),
      ...(typeof raw.truncation_reason === "string" ? { truncationReason: raw.truncation_reason } : {}),
    };
  }
  if (Array.isArray(raw.records)) {
    const records = raw.records as Obj[];
    const columns = Array.from(new Set(records.flatMap((r) => Object.keys(r))));
    return { columns, rows: records.map((r) => columns.map((c) => r[c])), hasMore: false };
  }
  throw new CLIError("Invalid response from query_graph: no columns/rows", ErrorCategory.SYSTEM, [
    `Got keys: ${Object.keys(raw).join(", ") || "(none)"}`,
  ]);
}

/** query_graph rows as objects keyed by column name (use `AS` aliases for clean keys). */
export function queryRecords(result: QueryGraphResult): Array<Record<string, unknown>> {
  return result.rows.map((row) => {
    const rec: Record<string, unknown> = {};
    result.columns.forEach((c, i) => (rec[c] = row[i]));
    return rec;
  });
}

/** Number from a query_graph cell (CBM 0.12 returns integers as strings). */
export function cellNumber(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/** String from a query_graph cell; empty strings and nulls become undefined. */
export function cellString(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

/** First label from a `labels(n)` cell (CBM 0.12 returns it as a JSON string `["Route"]`). */
export function cellLabel(v: unknown): string | undefined {
  if (Array.isArray(v)) return typeof v[0] === "string" ? v[0] : undefined;
  if (typeof v !== "string" || v === "") return undefined;
  if (v.startsWith("[")) {
    try {
      const parsed = JSON.parse(v) as unknown;
      return Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : undefined;
    } catch {
      return undefined;
    }
  }
  return v;
}

/**
 * RETURN clause yielding the columns {@link nodesFromQuery} reads, for node variable `v`.
 * CBM 0.12 returns only the name for a bare `RETURN n`, so node queries spell the columns out.
 */
export function nodeColumns(v: string): string {
  return (
    `${v}.name AS name, ${v}.qualified_name AS qualified_name, ${v}.file_path AS file_path, ` +
    `${v}.start_line AS start_line, ${v}.end_line AS end_line, labels(${v}) AS label`
  );
}

/**
 * Graph nodes from a query_graph result whose columns come from {@link nodeColumns}.
 * A legacy `{ records: [{ n: {...node} }] }` result (one node object per record) is
 * passed through.
 */
export function nodesFromQuery(result: QueryGraphResult): CbmGraphNode[] {
  return queryRecords(result).flatMap((r) => {
    if (result.columns.length === 1 && isObj(r[result.columns[0]])) {
      return [r[result.columns[0]] as CbmGraphNode];
    }
    const name = cellString(r.name);
    if (!name) return [];
    const properties: Obj = { name };
    const start = cellNumber(r.start_line);
    const end = cellNumber(r.end_line);
    if (start !== undefined) properties.start_line = start;
    if (end !== undefined) properties.end_line = end;
    return [
      {
        name,
        qualified_name: cellString(r.qualified_name),
        label: cellLabel(r.label) ?? "",
        file_path: cellString(r.file_path),
        properties,
      },
    ];
  });
}

/**
 * Normalise one trace_path page into call-graph nodes.
 *
 * Returns null when the response holds no call graph in either shape, which is how a
 * backend without trace_path support answers; callers fall back to a Cypher CALLS query.
 */
export function normalizeTracePath(
  raw: unknown,
  direction: "inbound" | "outbound"
): (TraceResult & PageInfo) | null {
  if (!isObj(raw)) {
    throw new CLIError("Invalid response from trace_path", ErrorCategory.SYSTEM, [
      "Ensure codebase-memory-mcp is properly installed and functional",
    ]);
  }
  if (Array.isArray(raw.nodes)) {
    return {
      nodes: raw.nodes as TraceNode[],
      edges: Array.isArray(raw.edges) ? (raw.edges as TraceEdge[]) : [],
      shape: "flat",
      hasMore: false,
    };
  }

  const section = raw[direction === "inbound" ? "callers" : "callees"];
  if (!isObj(section) || !Array.isArray(section.groups)) return null;
  const cols = Array.isArray(section.cols) ? (section.cols as string[]) : ["name", "hop"];
  const nameIdx = cols.indexOf("name");
  const hopIdx = cols.indexOf("hop");
  const nodes: TraceNode[] = [];
  for (const group of section.groups as Obj[]) {
    for (const row of (group.rows ?? []) as unknown[][]) {
      const name = String(row[nameIdx >= 0 ? nameIdx : 0] ?? "");
      const hop = hopIdx >= 0 ? cellNumber(row[hopIdx]) : undefined;
      const qualifiedName = groupedQualifiedName(group.qn_prefix, name);
      nodes.push({
        id: qualifiedName,
        qualified_name: qualifiedName,
        name,
        source_symbol: name,
        depth: hop ?? 1,
      });
    }
  }
  const sectionPage = pageInfo(section);
  const topPage = pageInfo(raw);
  return {
    nodes,
    edges: [],
    shape: "grouped",
    hasMore: topPage.hasMore || sectionPage.hasMore,
    nextCursor: topPage.nextCursor ?? sectionPage.nextCursor,
  };
}

/** Normalise one list_projects page. */
export function normalizeListProjects(raw: unknown): { projects: CbmProject[] } & PageInfo {
  if (!isObj(raw)) {
    throw new CLIError("Invalid response from list_projects", ErrorCategory.SYSTEM, [
      "Ensure codebase-memory-mcp is properly installed and functional",
    ]);
  }
  // No projects array means nothing is indexed yet.
  const projects = Array.isArray(raw.projects) ? (raw.projects as CbmProject[]) : [];
  return { projects, ...pageInfo(raw) };
}

/**
 * Attach HANDLES-edge handlers to Route nodes.
 *
 * CBM Route nodes carry only `{ method, source }`; the handler, its symbol, its lines and
 * often the file come from the function that HANDLES the route. CBM keys a Route by method
 * and path, so routers mounted under different prefixes can share one Route node with
 * several handlers (fastapi's `GET /{}` is handled by both `users.read_user_by_id` and
 * `items.read_item`): such a route becomes one node per handler, each with the handler's
 * file. A route with a single handler keeps its own values where it has them.
 */
export function attachRouteHandlers(nodes: CbmGraphNode[], handlers: RouteHandler[]): CbmGraphNode[] {
  const byRoute = new Map<string, RouteHandler[]>();
  for (const h of handlers) {
    const list = byRoute.get(h.route_qualified_name) ?? [];
    if (!list.some((x) => x.qualified_name === h.qualified_name)) list.push(h);
    byRoute.set(h.route_qualified_name, list);
  }
  return nodes.flatMap((node) => {
    const list = byRoute.get(String(node.qualified_name ?? "")) ?? [];
    if (list.length === 0) return [node];
    const shared = list.length > 1;
    return list.map((h) => {
      const properties: Obj = { ...(node.properties ?? {}) };
      properties.handler_name ??= h.qualified_name;
      properties.symbol ??= h.name;
      if (h.start_line !== undefined) properties.start_line ??= h.start_line;
      if (h.end_line !== undefined) properties.end_line ??= h.end_line;
      const file = shared ? h.file_path || node.file_path : node.file_path || h.file_path;
      return { ...node, file_path: file, properties };
    });
  });
}

/** The Route properties route discovery reads besides the method: where the route came from. */
export const ROUTE_FIELDS: readonly string[] = Object.freeze(["method", "source", "external"]);

/**
 * What a Route node's own properties say about where the route lives, when it is not this code's to serve (#2116):
 * `external` (another host's URL the code calls) or `openapi` (declared only in an OpenAPI file, a Route node since
 * CBM 0.12.0). Verify (isServedRoute) and extraction's served test read it the same way. Null when neither is set.
 */
export function routeNotServedHere(node: { properties?: Record<string, unknown>; [field: string]: unknown }): "external" | "openapi" | null {
  const props = node.properties ?? {};
  const prop = (key: string): unknown => props[key] ?? node[key];
  const external = prop("external");
  if (external === true || external === "true") return "external";
  return prop("source") === "openapi" ? "openapi" : null;
}

/**
 * Whether a Route node is a route this codebase serves, for verify and endpoint discovery.
 *
 * - It has a file of its own or a handler (a HANDLES edge, attached by attachRouteHandlers), as
 *   extraction requires (cards/extract.ts). CBM also makes Route nodes for URLs the code calls.
 * - It is not `external: "true"`: a route on another host (a release download, another
 *   service's health check), which the code calls but does not serve.
 * - It is not `source: "openapi"`: since CBM 0.12.0 every route an OpenAPI file declares is a
 *   Route node, so a route that exists only in the spec would look implemented.
 * - It is not reached only by `HTTP_CALLS` edges with no handler (`reached_by`, attached by
 *   attachRouteEdgeTypes): a URL the code calls on another API, even with a file of its own,
 *   as extraction reads it (#2062, #2110).
 */
export function isServedRoute(node: CbmGraphNode): boolean {
  const props = node.properties ?? {};
  const prop = (key: string): unknown => props[key] ?? node[key];
  if (routeNotServedHere(node)) return false;
  // A URL string in a test file, or a route of unknown method (`ANY`, which CBM gives a URL it only
  // saw as text) with no handler, is a call or text, not a route this code serves (#1303, #1321).
  const method = String(prop("method") ?? /^__route__([A-Z]+)__/.exec(String(node.qualified_name ?? ""))?.[1] ?? "");
  if (!props.handler_name && (method.toUpperCase() === "ANY" || (!!node.file_path && TEST_PATH.test(node.file_path)))) return false;
  const reachedBy = props.reached_by;
  if (!props.handler_name && Array.isArray(reachedBy) && reachedBy.length > 0 && reachedBy.every((t) => t === "HTTP_CALLS")) {
    return false;
  }
  return !!node.file_path || !!props.handler_name;
}

/** Cypher returning the type of every edge into a Route node, one row per edge. */
export const ROUTE_EDGE_TYPES_QUERY =
  "MATCH (a)-[r]->(x:Route) RETURN x.qualified_name AS route_qualified_name, type(r) AS edge_type";

/** The distinct types of the edges into each Route node, sorted, by the route's qualified name. */
export function routeEdgeTypesFromQuery(result: QueryGraphResult): Map<string, string[]> {
  const byRoute = new Map<string, Set<string>>();
  for (const r of queryRecords(result)) {
    const route = cellString(r.route_qualified_name);
    const type = cellString(r.edge_type);
    if (!route || !type) continue;
    (byRoute.get(route) ?? byRoute.set(route, new Set()).get(route)!).add(type);
  }
  return new Map([...byRoute].map(([route, types]) => [route, [...types].sort()]));
}

/**
 * Attach to each Route node the types of the edges that reach it (`reached_by`), for
 * isServedRoute. A route no edge reaches gets none: nothing says it is only called.
 */
export function attachRouteEdgeTypes(nodes: CbmGraphNode[], types: Map<string, string[]>): CbmGraphNode[] {
  return nodes.map((node) => {
    const reachedBy = types.get(String(node.qualified_name ?? ""));
    return reachedBy ? { ...node, properties: { ...(node.properties ?? {}), reached_by: reachedBy } } : node;
  });
}

/** Cypher returning every Route handler as {@link RouteHandler} columns. */
export const ROUTE_HANDLERS_QUERY =
  "MATCH (f)-[:HANDLES]->(r:Route) RETURN r.qualified_name AS route_qualified_name, " +
  "f.qualified_name AS qualified_name, f.name AS name, f.file_path AS file_path, " +
  "f.start_line AS start_line, f.end_line AS end_line";

export function routeHandlersFromQuery(result: QueryGraphResult): RouteHandler[] {
  return queryRecords(result).flatMap((r) => {
    const route = cellString(r.route_qualified_name);
    const qn = cellString(r.qualified_name);
    if (!route || !qn) return [];
    return [
      {
        route_qualified_name: route,
        qualified_name: qn,
        name: cellString(r.name) ?? qn.slice(qn.lastIndexOf(".") + 1),
        file_path: cellString(r.file_path),
        start_line: cellNumber(r.start_line),
        end_line: cellNumber(r.end_line),
      },
    ];
  });
}

/** Paths one check_index_coverage call accepts (CBM 0.12.1's limit). */
const COVERAGE_PATHS = 128;

/**
 * Why each of a check_index_coverage reply's paths is not (fully) in the graph; paths it reports
 * no issue for, and paths gone from disk (freshness `missing`), are absent. A path is not indexed
 * when CBM excluded it (an ignored directory or suffix), parsed it only in part, or has no record
 * of it (freshness `not_tracked`: new since the index) or a stale one.
 */
export function normalizeIndexCoverage(raw: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!isObj(raw) || !Array.isArray(raw.paths)) return out;
  for (const p of raw.paths) {
    if (!isObj(p)) continue;
    const file = cellString(p.requested_path) ?? cellString(p.path);
    if (!file) continue;
    const status = cellString(p.status);
    const freshness = cellString(p.freshness);
    const coverage = Array.isArray(p.coverage) ? p.coverage.filter(isObj) : [];
    const detail = coverage.map((c) => cellString(c.detail) ?? cellString(c.kind)).filter(Boolean)[0];
    if (freshness === "missing") continue;
    if (status === "excluded") out.set(file, `the analyzer does not index it${detail ? ` (${detail})` : ""}`);
    else if (status === "partial") out.set(file, "the analyzer parsed it only in part");
    else if (freshness === "not_tracked") out.set(file, "the index has no record of it");
    else if (freshness && freshness !== "metadata_match") out.set(file, `the index is out of date for it (${freshness})`);
  }
  return out;
}

/** One detect_changes page: its lists, and where the seed and impacted lists continue. */
export interface DetectChangesPage extends DetectedChanges {
  seedsNext?: string;
  impactedNext?: string;
  changedNext?: string;
  /** A list says it has more but gives no cursor to continue it. */
  incomplete?: true;
}

/**
 * Normalise one detect_changes page (CBM 0.12, `seeds: "list"`, `via: true`):
 * `{ merge_base, changed_files, seeds: [{ qn, label, file, start, end, seed_reason }],
 * seed_has_more, seed_next_cursor, impacted: [{ qn, label, file, hop, via_qn, via_edge }],
 * impacted_has_more, impacted_next_cursor, changed_has_more, changed_next_cursor }`. Each list
 * pages on its own cursor. Rows without a qualified name are dropped.
 */
export function normalizeDetectChanges(raw: unknown): DetectChangesPage {
  if (!isObj(raw) || typeof raw.merge_base !== "string" || !Array.isArray(raw.seeds)) {
    throw new CLIError("Invalid response from detect_changes", ErrorCategory.SYSTEM, [
      `Ensure codebase-memory-mcp ${ANALYZER_MIN_VERSION} or later is installed`,
    ]);
  }
  const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const seeds: ChangedSymbol[] = raw.seeds.flatMap((s) => {
    if (!isObj(s) || !str(s.qn)) return [];
    const startLine = num(s.start);
    const endLine = num(s.end);
    return [
      {
        qualifiedName: s.qn as string,
        label: str(s.label) ?? "",
        file: str(s.file) ?? "",
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        reason: str(s.seed_reason) ?? "",
      },
    ];
  });
  const impacted: ImpactedSymbol[] = (Array.isArray(raw.impacted) ? raw.impacted : []).flatMap((s) => {
    if (!isObj(s) || !str(s.qn)) return [];
    const via = str(s.via_qn);
    const edge = str(s.via_edge);
    return [
      {
        qualifiedName: s.qn as string,
        label: str(s.label) ?? "",
        file: str(s.file) ?? "",
        hop: num(s.hop) ?? 1,
        ...(via ? { viaQualifiedName: via } : {}),
        ...(edge ? { viaEdge: edge } : {}),
      },
    ];
  });
  const next = (more: unknown, cursor: unknown) => (more === true ? str(cursor) : undefined);
  const seedsNext = next(raw.seed_has_more, raw.seed_next_cursor);
  const impactedNext = next(raw.impacted_has_more, raw.impacted_next_cursor);
  const changedNext = next(raw.changed_has_more, raw.changed_next_cursor);
  const incomplete =
    (raw.seed_has_more === true && !seedsNext) ||
    (raw.impacted_has_more === true && !impactedNext) ||
    (raw.changed_has_more === true && !changedNext);
  return {
    mergeBase: raw.merge_base,
    changedFiles: Array.isArray(raw.changed_files) ? raw.changed_files.filter((f): f is string => typeof f === "string") : [],
    seeds,
    impacted,
    ...(seedsNext ? { seedsNext } : {}),
    ...(impactedNext ? { impactedNext } : {}),
    ...(changedNext ? { changedNext } : {}),
    ...(incomplete ? { incomplete: true as const } : {}),
  };
}

/**
 * Paged, normalised access to the CBM tools.
 *
 * All calls add `format: "json"`; CBM 0.10 ignores the argument.
 */
export class CbmTools {
  /**
   * @param defaults.timeout Milliseconds each call waits when the call names none (the client's
   *   default is 30s): long reads over a large graph pass more.
   */
  constructor(
    private readonly client: CbmToolInvoker,
    private readonly defaults: { timeout?: number } = {}
  ) {}

  /** One JSON tool call, with error payloads raised as {@link CbmToolError}. */
  async call(
    tool: string,
    args: Record<string, unknown> = {},
    options?: { timeout?: number }
  ): Promise<unknown> {
    const timeout = options?.timeout ?? this.defaults.timeout;
    const raw = await this.client.invokeTool(tool, { ...args, format: "json" }, timeout !== undefined ? { ...options, timeout } : options);
    assertToolResult(tool, raw);
    return raw;
  }

  async listProjects(): Promise<CbmProject[]> {
    const projects: CbmProject[] = [];
    let offset = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = normalizeListProjects(
        await this.call("list_projects", { limit: PROJECTS_PAGE, offset })
      );
      projects.push(...res.projects);
      const next = res.nextOffset ?? offset + res.projects.length;
      if (!res.hasMore || next <= offset) break;
      offset = next;
    }
    return projects;
  }

  /** search_graph across every page. */
  async searchGraph(args: Record<string, unknown>, onCut?: () => void): Promise<CbmGraphNode[]> {
    const nodes: CbmGraphNode[] = [];
    let offset = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = normalizeSearchGraph(
        await this.call("search_graph", {
          ...args,
          limit: SEARCH_PAGE,
          offset,
          max_output_tokens: MAX_OUTPUT_TOKENS,
        })
      );
      nodes.push(...res.nodes);
      if (!res.hasMore) return nodes;
      if (res.nextOffset === undefined || res.nextOffset <= offset) break;
      offset = res.nextOffset;
    }
    // There are more than these, and no page to read them from: the caller must not take them as all.
    onCut?.();
    return nodes;
  }

  /**
   * query_graph across every page (cursor continuation, offset as fallback). A reindex between
   * pages starts the whole read over (see {@link readFromFirstPage}).
   */
  async queryGraph(query: string, project: string): Promise<QueryGraphResult> {
    return this.readFromFirstPage("query_graph", async () => {
      const base = { query, project, max_rows: QUERY_PAGE, max_output_tokens: MAX_OUTPUT_TOKENS };
      let res = normalizeQueryGraph(await this.call("query_graph", base));
      const columns = res.columns;
      const rows = [...res.rows];
      let offset = 0;
      for (let page = 1; page < MAX_PAGES && res.hasMore; page++) {
        if (res.nextCursor) {
          res = normalizeQueryGraph(await this.call("query_graph", { ...base, cursor: res.nextCursor }));
        } else if (res.nextOffset !== undefined && res.nextOffset > offset) {
          offset = res.nextOffset;
          res = normalizeQueryGraph(await this.call("query_graph", { ...base, offset }));
        } else {
          break;
        }
        rows.push(...res.rows);
      }
      // A page the analyzer cut with nowhere to go on from: part of an answer is never given as the whole of it (#2893).
      if (res.hasMore || res.truncated) {
        throw new CbmToolError(
          "query_graph",
          `the result was cut after ${rows.length} rows${res.truncationReason ? ` (${res.truncationReason})` : ""} with no page to continue from`,
          "Narrow the query, or add a LIMIT."
        );
      }
      return { columns, rows };
    });
  }

  /**
   * Run one read that pages through a tool (every page after the first carries a cursor) and,
   * when CBM answers `stale_cursor` because its auto-watch reindexed the project between two
   * pages, run the whole read again from its first page, without a cursor (#2111). `read` builds
   * its rows, nodes and cursors itself on every run, so a restart keeps nothing of the pass it
   * drops: the result comes from one index and no row is counted twice. After
   * {@link MAX_STALE_RESTARTS} restarts the read fails with an error that says to repeat the call;
   * any other error passes through as it came.
   */
  private async readFromFirstPage<T>(tool: string, read: () => Promise<T>): Promise<T> {
    for (let restarts = 0; ; restarts++) {
      try {
        return await read();
      } catch (error) {
        if (!isStaleCursor(error)) throw error;
        if (restarts >= MAX_STALE_RESTARTS) {
          throw new CbmIndexChangedError(tool, restarts);
        }
      }
    }
  }

  /**
   * trace_path across every page. Depth is raised to CBM's minimum of 1. Returns null when
   * the backend's response holds no call graph (see {@link normalizeTracePath}).
   */
  async tracePath(args: {
    function_name: string;
    direction: "inbound" | "outbound";
    depth: number;
    project: string;
  }): Promise<TraceResult | null> {
    return this.readFromFirstPage("trace_path", async () => {
      const base = {
        ...args,
        depth: Math.max(1, args.depth),
        limit: TRACE_PAGE,
        max_output_tokens: MAX_OUTPUT_TOKENS,
      };
      let res = normalizeTracePath(await this.call("trace_path", base), args.direction);
      if (!res) return null;
      const { shape } = res;
      const nodes = [...res.nodes];
      const edges = [...res.edges];
      for (let page = 1; page < MAX_PAGES && res.hasMore && res.nextCursor; page++) {
        res = normalizeTracePath(
          await this.call("trace_path", { ...base, cursor: res.nextCursor }),
          args.direction
        );
        if (!res) break;
        nodes.push(...res.nodes);
        edges.push(...res.edges);
      }
      return { nodes, edges, shape };
    });
  }

  /**
   * File path of each qualified name, for trace_path results (which carry none since 0.11).
   * Names containing quotes or backslashes are skipped rather than escaped.
   */
  async filePathsOf(qualifiedNames: string[], project: string): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    const safe = Array.from(new Set(qualifiedNames)).filter((q) => q && !/["'\\]/.test(q));
    for (let i = 0; i < safe.length; i += 200) {
      const list = safe.slice(i, i + 200).map((q) => `"${q}"`).join(", ");
      const result = await this.queryGraph(
        `MATCH (n) WHERE n.qualified_name IN [${list}] RETURN n.qualified_name AS qualified_name, n.file_path AS file_path`,
        project
      );
      for (const r of queryRecords(result)) {
        const qn = cellString(r.qualified_name);
        const file = cellString(r.file_path);
        if (qn && file && !files.has(qn)) files.set(qn, file);
      }
    }
    return files;
  }

  /**
   * The files among `paths` (relative to the indexed root) the graph doesn't fully cover, with
   * why (see {@link normalizeIndexCoverage}), from check_index_coverage in batches.
   */
  async indexCoverage(project: string, paths: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const unique = [...new Set(paths.filter(Boolean))];
    for (let i = 0; i < unique.length; i += COVERAGE_PATHS) {
      const raw = await this.call("check_index_coverage", { project, paths: unique.slice(i, i + COVERAGE_PATHS), path_limit: COVERAGE_PATHS });
      for (const [file, why] of normalizeIndexCoverage(raw)) out.set(file, why);
    }
    return out;
  }

  /**
   * detect_changes for a git range: the symbols it changed (`seeds: "list"`, every seed, tests
   * included) and the callers they reach (`via: true`, CBM's default inbound CALLS walk, two hops),
   * every page of each list. `scope: "tests"` is never asked for: CBM narrows tests only for C/C++.
   *
   * A reindex between pages starts the whole read over (see {@link readFromFirstPage}).
   *
   * @throws CbmToolError when CBM answers with an error (a ref git can't resolve, a project not
   *   indexed), or a list is cut short with no cursor to continue it, or the project is reindexed
   *   again and again while the pages are read
   */
  async detectChanges(args: { project: string; since: string }): Promise<DetectedChanges> {
    return this.readFromFirstPage("detect_changes", async () => {
      const base = {
        project: args.project,
        since: args.since,
        seeds: "list",
        via: true,
        seed_limit: DETECT_PAGE,
        limit: DETECT_PAGE,
        changed_limit: DETECT_PAGE,
        max_output_tokens: MAX_OUTPUT_TOKENS,
      };
      let res = normalizeDetectChanges(await this.call("detect_changes", base));
      const out: DetectedChanges = {
        mergeBase: res.mergeBase,
        changedFiles: [...res.changedFiles],
        seeds: [...res.seeds],
        impacted: [...res.impacted],
      };
      let incomplete = !!res.incomplete;
      // Each list continues on its own cursor; a list already complete starts over on a later page
      // and is ignored there.
      let seedsNext = res.seedsNext;
      let impactedNext = res.impactedNext;
      let changedNext = res.changedNext;
      for (let page = 1; page < MAX_PAGES && !incomplete && (seedsNext || impactedNext || changedNext); page++) {
        res = normalizeDetectChanges(
          await this.call("detect_changes", {
            ...base,
            ...(seedsNext ? { seed_cursor: seedsNext } : {}),
            ...(impactedNext ? { impact_cursor: impactedNext } : {}),
            ...(changedNext ? { changed_cursor: changedNext } : {}),
          })
        );
        incomplete = !!res.incomplete;
        if (seedsNext) {
          out.seeds.push(...res.seeds);
          seedsNext = res.seedsNext;
        }
        if (impactedNext) {
          out.impacted.push(...res.impacted);
          impactedNext = res.impactedNext;
        }
        if (changedNext) {
          out.changedFiles.push(...res.changedFiles);
          changedNext = res.changedNext;
        }
      }
      if (incomplete || seedsNext || impactedNext || changedNext) {
        throw new CbmToolError("detect_changes", "the result was cut short and can't be continued");
      }
      return out;
    });
  }

  /** index_repository; returns the node/edge counts when CBM reports them. */
  /** @param options.timeout Milliseconds to wait for the index (the client's default is 30s). */
  async indexRepository(
    repoPath: string,
    options?: { timeout?: number }
  ): Promise<{ nodes?: number; edges?: number; [k: string]: unknown }> {
    const raw = await this.call("index_repository", { repo_path: repoPath }, options);
    if (!isObj(raw)) {
      throw new CLIError("Invalid response from index_repository", ErrorCategory.SYSTEM, [
        "Ensure codebase-memory-mcp is properly installed and functional",
      ]);
    }
    return raw;
  }

  /**
   * index_repository with `mode: "cross-repo-intelligence"`: link an indexed repository to other
   * indexed projects (CBM project names), writing `CROSS_*` edges into both sides. It re-reads
   * nothing from disk and replaces the repository's earlier cross-repo edges. `name` is the source's CBM
   * project name (CBM otherwise derives it from the path, which misses a project indexed under another
   * name). CBM 0.12.1 answers
   * `{ status, mode, project, projects_scanned, cross_http_calls, cross_async_calls, cross_channel,
   * cross_grpc_calls, cross_graphql_calls, cross_trpc_calls, total_cross_edges, elapsed_ms }`.
   */
  async crossRepoIntelligence(
    repoPath: string,
    targetProjects: string[],
    options?: { timeout?: number; name?: string }
  ): Promise<{ [k: string]: unknown }> {
    // CBM names the source project from repo_path unless told: pass the name it is listed under.
    const { name, ...callOptions } = options ?? {};
    const raw = await this.call(
      "index_repository",
      { repo_path: repoPath, mode: "cross-repo-intelligence", target_projects: targetProjects, ...(name ? { name } : {}) },
      callOptions
    );
    if (!isObj(raw)) {
      throw new CLIError("Invalid response from index_repository (cross-repo-intelligence)", ErrorCategory.SYSTEM);
    }
    return raw;
  }

  /**
   * index_status for a project. CBM 0.12.1 answers `{ project, nodes, edges, status, root_path,
   * indexed_at, ... }`; `indexed_at` is when the index was taken (it records no commit).
   */
  async indexStatus(project: string): Promise<{ [k: string]: unknown }> {
    const raw = await this.call("index_status", { project });
    if (!isObj(raw)) {
      throw new CLIError("Invalid response from index_status", ErrorCategory.SYSTEM);
    }
    return raw;
  }
}
