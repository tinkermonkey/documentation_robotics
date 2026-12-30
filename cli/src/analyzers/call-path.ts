/**
 * Call-path evidence (#1464): is there a path of calls in the code graph between two code symbols,
 * through symbols no model element names (an inner closure, a private helper, a dynamic import, a
 * method on an instance)? Breadth-first over CALLS edges, read one hop at a time with Cypher, a few
 * hops deep. A path is evidence for the agent to read, never a verdict: an incidental call is a path
 * too.
 */

import type { CardGraph } from "./cards/types.js";
import { routeAnswers, routeKey } from "../core/code-matcher.js";

/** A code location: the file and the symbol (the function, method or class name) in it. */
export interface CodeSymbol {
  file: string;
  symbol: string;
}

/** How far a search goes unless told otherwise: past it, no path found is not no path. */
export const CALL_PATH_LIMITS = { hops: 5, nodes: 300 } as const;

export interface CallPathOptions {
  /** The most calls a path may have (default 5). */
  maxHops?: number;
  /** The most graph nodes read before giving up (default 300). */
  maxNodes?: number;
  /**
   * The path may end at any symbol in `to`'s file, not only the symbol `to` names (#2479): an element
   * sourced to one symbol of a module stands for the module, and a caller reaches it through another of
   * its exports. The path's last step says which.
   */
  toAnyInFile?: boolean;
  /** Answer an empty path, not null, when `maxNodes` ran out: the search gave up, and doesn't say there is no path. */
  sayGaveUp?: boolean;
}

/** A pair of code symbols to look a call path up between; the rest is as in {@link CallPathOptions}. */
export interface CallPathPair extends Pick<CallPathOptions, "toAnyInFile" | "sayGaveUp"> {
  from: CodeSymbol;
  to: CodeSymbol;
}

interface NodeRef {
  qualifiedName: string;
  file: string;
  name: string;
  start: number | null;
  end: number | null;
}

/** A Cypher string literal. CBM's parser escapes a quote with a backslash; a doubled quote ends the string (#1597). */
const quote = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
/** A number from the graph: CBM returns a line as a string (`"458"`) as often as a number (#2138). */
const asNumber = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

function toRef(row: unknown[]): NodeRef | null {
  const [qualifiedName, file, name, start, end] = row;
  if (typeof qualifiedName !== "string" || !qualifiedName) return null;
  return { qualifiedName, file: typeof file === "string" ? file : "", name: typeof name === "string" ? name : "", start: asNumber(start), end: asNumber(end) };
}

/** The last part of a symbol written `Class.method` or `Class#method`: CBM names a method by it. */
function simpleName(symbol: string): string {
  // A title (`describe > it`, prose) is not a qualified name: splitting it on a dot would search for its last word.
  if (/\s/.test(symbol)) return symbol;
  return symbol.split(/[.#:/]/).filter(Boolean).pop() ?? symbol;
}

type NodeCache = WeakMap<CardGraph, Map<string, Promise<NodeRef[]>>>;
/** What a graph answered, kept for as long as the graph is open: the pairs of one call start from the same symbols and walk the same calls. */
const nodesOfCache: NodeCache = new WeakMap();
const reachCache: NodeCache = new WeakMap();
const fileCache: NodeCache = new WeakMap();

function readOnce(cache: NodeCache, graph: CardGraph, key: string, read: () => Promise<NodeRef[]>): Promise<NodeRef[]> {
  let byKey = cache.get(graph);
  if (!byKey) cache.set(graph, (byKey = new Map()));
  let nodes = byKey.get(key);
  if (!nodes) byKey.set(key, (nodes = read()));
  return nodes;
}

const COLUMNS = "n.qualified_name, n.file_path, n.name, n.start_line, n.end_line";
const FILES_PER_QUERY = 200;

/**
 * The symbol's graph nodes: those in its file with its name. A class symbol also stands for what is
 * declared in it (its methods are found through the line range below).
 */
function nodesOf(graph: CardGraph, at: CodeSymbol): Promise<NodeRef[]> {
  return readOnce(nodesOfCache, graph, `${at.file}#${simpleName(at.symbol)}`, () => readNodesOf(graph, at));
}

async function readNodesOf(graph: CardGraph, at: CodeSymbol): Promise<NodeRef[]> {
  const rows = await graph.rows(`MATCH (n) WHERE n.file_path = ${quote(at.file)} AND n.name = ${quote(simpleName(at.symbol))} RETURN ${COLUMNS}`);
  return rows.map(toRef).filter((r): r is NodeRef => !!r);
}

/** What `node` calls, plus what is declared inside it (closures and local functions, whose calls the graph gives to them). */
function reachFrom(graph: CardGraph, node: NodeRef): Promise<NodeRef[]> {
  return readOnce(reachCache, graph, node.qualifiedName, () => readReachFrom(graph, node));
}

async function readReachFrom(graph: CardGraph, node: NodeRef): Promise<NodeRef[]> {
  const out: NodeRef[] = [];
  const calls = await graph.rows(
    `MATCH (a)-[:CALLS]->(n) WHERE a.qualified_name = ${quote(node.qualifiedName)} RETURN ${COLUMNS}`
  );
  for (const row of calls) {
    const ref = toRef(row);
    if (ref) out.push(ref);
  }
  if (node.file && node.start !== null && node.end !== null) {
    // Compared here, not in the query: the graph's Cypher is a subset.
    for (const ref of await nodesInFile(graph, node.file)) {
      if (ref.qualifiedName === node.qualifiedName || ref.start === null || ref.end === null) continue;
      if (ref.start >= node.start && ref.end <= node.end) out.push(ref);
    }
  }
  return out;
}

/** Every node of a file, read once per graph. */
function nodesInFile(graph: CardGraph, file: string): Promise<NodeRef[]> {
  return readOnce(fileCache, graph, file, async () => {
    const rows = await graph.rows(`MATCH (n) WHERE n.file_path = ${quote(file)} RETURN ${COLUMNS}`);
    return rows.map(toRef).filter((r): r is NodeRef => !!r);
  });
}

const label = (n: NodeRef) => (n.file ? `${n.file}#${n.name}` : n.name);

/**
 * The shortest call path from `from` to `to`, as `file#symbol` per step, or null when none is found
 * within the hops and node budget. A path of one step means the symbol reaches itself.
 */
export async function findCallPath(graph: CardGraph, from: CodeSymbol, to: CodeSymbol, options: CallPathOptions = {}): Promise<string[] | null> {
  const maxHops = options.maxHops ?? CALL_PATH_LIMITS.hops;
  const maxNodes = options.maxNodes ?? CALL_PATH_LIMITS.nodes;
  const targets = new Set((await (options.toAnyInFile ? nodesInFile(graph, to.file) : nodesOf(graph, to))).map((n) => n.qualifiedName));
  const starts = await nodesOf(graph, from);
  // A walk from a file's own symbols to its other symbols says nothing of the file being reached.
  if (options.toAnyInFile && from.file === to.file) return null;
  if (targets.size === 0 || starts.length === 0) return null;

  const seen = new Set(starts.map((n) => n.qualifiedName));
  const parent = new Map<string, NodeRef | null>(starts.map((n) => [n.qualifiedName, null]));
  const byName = new Map<string, NodeRef>(starts.map((n) => [n.qualifiedName, n]));
  let frontier = starts;
  let read = 0;
  for (let hop = 1; hop <= maxHops && frontier.length > 0; hop++) {
    const next: NodeRef[] = [];
    for (const node of frontier) {
      if (read++ >= maxNodes) return options.sayGaveUp ? [] : null;
      for (const ref of await reachFrom(graph, node)) {
        if (seen.has(ref.qualifiedName)) continue;
        seen.add(ref.qualifiedName);
        parent.set(ref.qualifiedName, node);
        byName.set(ref.qualifiedName, ref);
        if (targets.has(ref.qualifiedName)) {
          const path: NodeRef[] = [];
          for (let cur: NodeRef | null | undefined = ref; cur; cur = parent.get(cur.qualifiedName)) path.unshift(cur);
          return path.map(label);
        }
        next.push(ref);
      }
    }
    frontier = next;
  }
  return null;
}

/** Where the code graph holds a symbol (#1465). */
export interface SymbolHit {
  /** The node in the symbol's own file with its name, when the graph has one. */
  exact: { file: string; symbol: string; line: number | null } | null;
  /** The same name in other files (`file#symbol`), for a symbol that may have moved. */
  elsewhere: string[];
  /**
   * Set when the symbol is not in its file and the file holds no node of code (only the file and its
   * module, and top-level keys, as a workflow or other configuration file does): the graph has nothing
   * to look this symbol up in, so the lookup is not an answer, and the file is for the agent to read.
   */
  fileHoldsNoCode?: boolean;
}

const MAX_ELSEWHERE = 5;

/** The labels CBM gives a file's own nodes and the top-level keys of a configuration file; anything else is code. */
const NON_CODE_LABELS = new Set(["File", "Module", "Variable", "Folder", "Section"]);

/** True when the graph holds nodes for the file and none is code (a configuration file's top-level keys). */
async function fileHoldsNoCode(graph: CardGraph, file: string): Promise<boolean> {
  const rows = await graph.rows(`MATCH (n) WHERE n.file_path = ${quote(file)} RETURN labels(n)`);
  const labels = rows.flatMap((r) => {
    const cell = r[0];
    if (Array.isArray(cell)) return cell.map(String);
    if (typeof cell === "string") {
      try {
        const parsed = JSON.parse(cell);
        return Array.isArray(parsed) ? parsed.map(String) : [cell];
      } catch {
        return [cell];
      }
    }
    return [];
  });
  return labels.length > 0 && labels.every((l) => NON_CODE_LABELS.has(l));
}

export interface FindSymbolOptions {
  /** The router prefixes a file declares (core/code-matcher.ts routerPrefixes), for a route the graph reads without its prefix. */
  prefixesOf?: (file: string) => readonly string[];
}

const routeCache = new WeakMap<CardGraph, Promise<Array<NodeRef & { handlerFiles: string[] }>>>();

/** Every Route node of the graph, with the files of the handlers that serve it, read once per graph. */
function routeNodes(graph: CardGraph): Promise<Array<NodeRef & { handlerFiles: string[] }>> {
  let cached = routeCache.get(graph);
  if (!cached) {
    cached = (async () => {
      const routes = (await graph.rows(`MATCH (n:Route) RETURN ${COLUMNS}`)).map(toRef).filter((r): r is NodeRef => !!r);
      const handlers = new Map<string, string[]>();
      for (const [qn, file] of await graph.rows("MATCH (f)-[:HANDLES]->(n:Route) RETURN n.qualified_name, f.file_path")) {
        if (typeof qn === "string" && typeof file === "string" && file) handlers.set(qn, [...(handlers.get(qn) ?? []), file]);
      }
      return routes.map((r) => ({ ...r, handlerFiles: handlers.get(r.qualifiedName) ?? [] }));
    })();
    routeCache.set(graph, cached);
  }
  return cached;
}

/**
 * A route symbol (`POST /api/boards/{boardId}/generate`) looked up among the graph's Route nodes by
 * the one matcher's route key (#2274): parameters unnamed, and the router prefix the route's file, or
 * its handler's, declares. Found when the route or a handler of it is in the symbol's file; elsewhere
 * when only other files serve it; null when no Route node is it (the name lookup then answers).
 */
async function findRoute(graph: CardGraph, at: CodeSymbol, key: string, options: FindSymbolOptions): Promise<SymbolHit | null> {
  const found = (await routeNodes(graph)).filter((r) => {
    const name = routeKey(r.name) ? r.name : r.qualifiedName.slice(r.qualifiedName.indexOf("__route__"));
    const prefixes = [r.file, ...r.handlerFiles].filter(Boolean).flatMap((f) => options.prefixesOf?.(f) ?? []);
    return routeAnswers(name, key, [...new Set(prefixes)]);
  });
  if (!found.length) return null;
  const here = found.find((r) => r.file === at.file || r.handlerFiles.includes(at.file));
  if (here) return { exact: { file: at.file, symbol: at.symbol, line: here.file === at.file ? here.start : null }, elsewhere: [] };
  const elsewhere = found.flatMap((r) => [r.file, ...r.handlerFiles].filter(Boolean).map((f) => `${f}#${at.symbol}`));
  return { exact: null, elsewhere: [...new Set(elsewhere)].slice(0, MAX_ELSEWHERE) };
}

/** Looks a symbol up in the code graph: in its own file, else by name elsewhere (it may have moved). A route is looked up by its route key. */
export async function findSymbol(graph: CardGraph, at: CodeSymbol, options: FindSymbolOptions = {}): Promise<SymbolHit> {
  const key = routeKey(at.symbol);
  if (key) {
    const route = await findRoute(graph, at, key, options);
    if (route) return route;
  }
  const own = await nodesOf(graph, at);
  if (own.length > 0) return { exact: { file: at.file, symbol: at.symbol, line: own[0].start }, elsewhere: [] };
  const rows = await graph.rows(`MATCH (n) WHERE n.name = ${quote(simpleName(at.symbol))} RETURN ${COLUMNS}`);
  const elsewhere = rows
    .map(toRef)
    .filter((r): r is NodeRef => !!r && !!r.file && r.file !== at.file)
    .map(label);
  const hit: SymbolHit = { exact: null, elsewhere: [...new Set(elsewhere)].slice(0, MAX_ELSEWHERE) };
  if (await fileHoldsNoCode(graph, at.file)) hit.fileHoldsNoCode = true;
  return hit;
}

/** A symbol the code graph holds in a file, with its lines (null when the graph has none). */
export interface SymbolLines {
  qualifiedName: string;
  name: string;
  start: number | null;
  end: number | null;
}

/**
 * The symbols of each file with their lines, from the code graph (#2605): how an element's source symbol
 * is placed against the lines a range changed. A file the graph has no node for maps to an empty list.
 * Read-only; each file is read once per graph.
 */
export async function symbolLinesIn(graph: CardGraph, files: readonly string[]): Promise<Map<string, SymbolLines[]>> {
  const wanted = [...new Set(files)];
  // The files not read yet are read together: one query per file made a release's range cost seconds (#2835).
  const unread = wanted.filter((file) => !fileCache.get(graph)?.has(file));
  for (let i = 0; i < unread.length; i += FILES_PER_QUERY) {
    const batch = unread.slice(i, i + FILES_PER_QUERY);
    const rows = await graph.rows(`MATCH (n) WHERE n.file_path IN [${batch.map(quote).join(", ")}] RETURN ${COLUMNS}`);
    const byFile = new Map<string, NodeRef[]>(batch.map((file) => [file, []]));
    for (const row of rows) {
      const ref = toRef(row);
      if (ref) byFile.get(ref.file)?.push(ref);
    }
    for (const [file, nodes] of byFile) void readOnce(fileCache, graph, file, async () => nodes);
  }
  const out = new Map<string, SymbolLines[]>();
  for (const file of wanted) {
    out.set(
      file,
      (await nodesInFile(graph, file)).map((n) => ({ qualifiedName: n.qualifiedName, name: n.name, start: n.start, end: n.end }))
    );
  }
  return out;
}

/**
 * The graph symbols a model element's source symbol (`name`, `Class.method`, `Class#method`) stands for: those
 * with its last word as their name, narrowed to the ones whose qualified name ends with the whole symbol when
 * that leaves some. Empty when the file holds none of that name.
 */
export function symbolsNamed(symbols: readonly SymbolLines[], symbol: string): SymbolLines[] {
  // A symbol with that whole name (a test case's title path, which may hold a dot or a slash) is the one named (#2607).
  // A helper and a test sharing a name both match: the reading leans to `changed`, never hides a change.
  const byName = symbols.filter((s) => s.name === symbol);
  if (byName.length > 0) return byName;
  const named = symbols.filter((s) => s.name === simpleName(symbol));
  if (named.length < 2 || /\s/.test(symbol)) return named;
  const whole = symbol.split(/[.#:/]/).filter(Boolean).join(".");
  const exact = named.filter((s) => s.qualifiedName === whole || s.qualifiedName.endsWith(`.${whole}`));
  return exact.length > 0 ? exact : named;
}
