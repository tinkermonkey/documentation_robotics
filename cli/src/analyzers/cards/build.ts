/**
 * Build symbol cards from a CBM project.
 *
 * The classify-eval harness (cli/scripts/classify-eval/) builds its labelled card sets with this
 * module, so its accuracy numbers measure the code `dr analyzer classify` runs.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { codeHashes, type CodeHashes } from "./code-hash.js";
import type { EdgeIndex } from "./edge-index.js";
import { TEST_PATH, isRoutePath } from "./routes.js";
import type { CardGraph, GraphNode, SymbolCard } from "./types.js";

/**
 * Version of the card's fields and how they are derived. Bump it when a change would make a card
 * built now differ from one built before for the same graph, so stored cards and their
 * classifications can be told apart.
 *
 * 2: callers, callees and imports sorted before they are capped.
 * 3: exported JS/TS Variables (consts holding handlers, forwardRef and memo components) are cards.
 * 4: a use counts only when the graph ties it to the definition; other uses of the name are kept apart.
 * 5: a JS or TS use is tied by the name it imports, not by the file alone.
 * 6: of two doc comments stacked above a declaration, the nearest is the docstring.
 */
export const CARD_VERSION = 6;

/** CBM labels that become cards in the harness's card sets (classify adds the rules' labels). */
export const CARD_LABELS: readonly string[] = Object.freeze(["Class", "Interface", "Function", "Method", "Route", "Variable", "Channel"]);

/** The label of a decision record's card (an ADR file): a card to read, never one a rule decides. */
export const DECISION_RECORD_LABEL = "ADR";

/**
 * Labels of the graph's file nodes. A file is where an element was found, recorded as its source
 * reference, and never a candidate element itself: no card is built for one, whatever a mapping,
 * a rule or a caller names (motivation.principle.a-file-is-a-source-link-not-an-element). CBM's
 * Module is one node per source file, in the languages it emits one for; it is still read as
 * data (a test file's calls, the file a declaration is in).
 */
export const FILE_LABELS: ReadonlySet<string> = new Set(["Module"]);

/** Extra search_graph fields each label's card reads. */
export const CARD_FIELDS: Readonly<Record<string, string[]>> = Object.freeze({
  Class: ["docstring", "base_classes", "is_exported", "is_entry_point", "complexity", "start_line", "end_line"],
  Interface: ["docstring", "base_classes", "is_exported", "start_line", "end_line"],
  Function: ["signature", "docstring", "is_exported", "is_entry_point", "complexity", "return_type", "start_line", "end_line"],
  Method: ["signature", "docstring", "parent_class", "is_exported", "is_entry_point", "complexity", "return_type", "start_line", "end_line"],
  Route: ["method", "source", "external"],
  Variable: ["signature", "is_exported", "start_line", "end_line"],
  Type: ["docstring", "is_exported", "start_line", "end_line"],
  Enum: ["docstring", "is_exported", "start_line", "end_line"],
  Trait: ["docstring", "is_exported", "start_line", "end_line"],
  Struct: ["docstring", "is_exported", "start_line", "end_line"],
  Table: ["start_line", "end_line"],
  Resource: ["kind", "group", "ecosystem", "start_line", "end_line"],
  Image: ["registry", "repository"],
  Chart: ["start_line", "end_line"],
  Process: ["program"],
  Channel: ["transport"],
  EnvVar: ["env_key", "scope", "container", "source"],
});

/**
 * Infrastructure labels: declared in SQL, YAML, Dockerfiles and manifests rather than in source
 * files, and, for images and processes, with no file at all. Each is one thing however many files
 * declare it (a table in one schema per SQL dialect, a compose service in every compose file that
 * names it), so extraction merges the symbols of these labels by name into one element.
 */
export const INFRA_LABELS: ReadonlySet<string> = new Set(["Table", "Resource", "Image", "Chart", "Process"]);

/**
 * Files infrastructure nodes come from: SQL DDL, Dockerfiles, compose files, Helm charts, and YAML
 * under a Kubernetes or Helm folder (`k8s/`, `kubernetes/`, `helm/`, `charts/`, `manifests/`,
 * `deploy/`, `kustomize/`, a chart's `templates/`). A `since` extraction keeps changes to them in
 * scope beside source files. Not every YAML file: lockfiles (`pnpm-lock.yaml`, `*.lock.yaml`,
 * `yarn.lock`) and CI workflow configs never are; a manifest whose name only contains "lock"
 * (`block-storage.yaml`) is.
 */
export const INFRA_FILE =
  /^(?!.*(^|\/)\.(github|gitlab|circleci)\/)(?!(.*\/)?(pnpm-lock\.ya?ml|yarn\.lock|[^/]*\.lock\.ya?ml)$)(.*\.sql|(.*\/)?(Dockerfile|Containerfile)[^/]*|(.*\/)?(docker-)?compose[^/]*\.ya?ml|(.*\/)?Chart\.ya?ml|(.*\/)?(k8s|kubernetes|helm|charts|manifests|deploy|deployment|deployments|kustomize|templates)\/(.*\/)?[^/]+\.ya?ml)$/i;

/**
 * A label's nodes with their stored names. search_graph gives a node's name as the end of its
 * qualified name, which for an infrastructure node is not CBM's name: `yml::apps/Deployment/-/web`
 * for the Resource `Deployment/web`, `com/vscode/devcontainers/java` for the Image
 * `mcr.microsoft.com/vscode/devcontainers/java`. One query per infrastructure label puts the stored
 * name back, so Tier-0 rules and element names see `Deployment/web`. Other labels are unchanged.
 */
export async function withStoredNames(graph: CardGraph, label: string, nodes: GraphNode[]): Promise<GraphNode[]> {
  if (!INFRA_LABELS.has(label) || !nodes.length) return nodes;
  const names = new Map<string, string>();
  for (const [qn, name] of await graph.rows(`MATCH (n:${label}) RETURN n.qualified_name, n.name`)) {
    if (typeof qn === "string" && typeof name === "string" && name) names.set(qn, name);
  }
  return nodes.map((n) => (names.has(n.qualified_name) ? { ...n, name: names.get(n.qualified_name)! } : n));
}

/** Source file extensions: files whose symbols become cards. */
export const SOURCE_EXTENSIONS: readonly string[] = Object.freeze([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "java", "kt", "rs", "cs", "php", "rb", "swift", "scala", "vue", "svelte",
]);

export const SOURCE_EXT = new RegExp(`\\.(${SOURCE_EXTENSIONS.join("|")})$`, "i");

/** Build output and vendored dependencies: never cards. The default for `dr analyzer classify`. */
export const VENDOR_EXCLUDE = /(^|\/)(dist|build|node_modules|vendor|\.venv|venv|__pycache__)(\/|$)/;

/** Source files of the other languages codebase-memory-mcp indexes (spec/analyzers/cbm/analyzer.json), and header and module variants: indexed, never cards. */
export const INDEXED_EXT = /\.(mts|cts|kts|c|cc|cpp|cxx|h|hh|hpp|hxx|lua|dart|groovy)$/i;

/**
 * Whether extraction reads `file` (from the codebase root) for cards, by its path: a source or infrastructure file,
 * not vendored or built. A `since` run also reads a file an element of the model names.
 */
export function isExtractedFile(file: string): boolean {
  return (SOURCE_EXT.test(file) || INFRA_FILE.test(file)) && !VENDOR_EXCLUDE.test(file);
}

/**
 * The harness's sampling exclusion: vendor paths plus tests, fixtures, examples and scripts, so
 * labelled card sets are about application code. Tests are not excluded in production, where the
 * Tier-0 test rules file them in the testing layer.
 */
export const SAMPLE_EXCLUDE =
  /(^|\/)(tests?|__tests__|fixtures?|__fixtures__|test-[^/]*|examples?|scripts|dist|node_modules|\.venv|venv)(\/|$)|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|(^|\/)conftest\.py$/;

/** The comment nearest the declaration, of two doc comments stacked above it: the analyzer gives both as one text. */
export function ownDocComment(docstring: string | null): string | null {
  return docstring && /^\s*\/\*\*/.test(docstring) ? docstring.replace(/^[\s\S]*\*\/\s*(?=\/\*\*)/, "") : docstring;
}

/** Stable card id for a symbol (full, project-prefixed qualified name) within a scope. */
export function cardId(scope: string, qualifiedName: string): string {
  return createHash("sha1").update(`${scope}:${qualifiedName}`).digest("hex").slice(0, 12);
}

/**
 * Whether a node of this label becomes a card: a route with a path, an infrastructure node
 * ({@link INFRA_LABELS}) outside `exclude`, or a symbol in a source file outside `exclude`, leaving
 * out constructors, dunder methods and anonymous functions.
 */
export function isCandidate(node: GraphNode, label: string, exclude: RegExp = VENDOR_EXCLUDE): boolean {
  if (label === "Route") {
    if (!/^__route__[A-Z]+__\//.test(node.name) || /\.(ts|js|py|json)$/.test(node.name)) return false;
    // A URL string in a test (or text that only looks like a path) is a call or nothing, not a route served here.
    if (!isRoutePath(node.name.replace(/^__route__[A-Z]+__/, ""))) return false;
    if (node.file_path && TEST_PATH.test(node.file_path)) return false;
    return !(node.file_path && exclude.test(node.file_path));
  }
  // Infrastructure is declared outside source files, and images and processes have no file.
  if (INFRA_LABELS.has(label)) return !!node.name && !(node.file_path && exclude.test(node.file_path));
  // An environment variable declared in a deployment file (compose, Kubernetes, Dockerfile).
  // One the code only reads has no file: the code reading it is the candidate.
  if (label === "EnvVar") return !!node.file_path && !node.file_path.startsWith("<") && !exclude.test(node.file_path);
  if (!node.file_path) return false;
  if (!SOURCE_EXT.test(node.file_path) || node.file_path.startsWith("<")) return false;
  if (exclude.test(node.file_path)) return false;
  // A Variable is a module-level const: only JS/TS ones, and only exported non-primitive ones (shapes.ts) become cards.
  if (label === "Variable" && !/\.[cm]?[jt]sx?$/i.test(node.file_path)) return false;
  if (label === "Method" && /^(constructor|__init__|__str__|__repr__)$/.test(node.name)) return false;
  if (label === "Function" && /^(anonymous|arrow|lambda|<anonymous>)$/i.test(node.name)) return false;
  return true;
}

function lineRange(node: GraphNode): { start: number | null; end: number | null } {
  const s = node.start_line != null ? Number(node.start_line) : null;
  const e = node.end_line != null ? Number(node.end_line) : null;
  if (s != null && !Number.isNaN(s)) return { start: s, end: e != null && !Number.isNaN(e) ? e : null };
  const m = /^(\d+)-(\d+)$/.exec(String(node.lines ?? ""));
  return m ? { start: Number(m[1]), end: Number(m[2]) } : { start: null, end: null };
}

/** A copy sorted by code unit: locale-free, so every machine orders the same. */
function sorted(list: readonly string[]): string[] {
  return [...list].sort();
}

function strOrNull(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}
function boolOrNull(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}
function numOrNull(v: unknown): number | null {
  return typeof v === "number" ? v : null;
}
function strArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  if (typeof v === "string" && v.trim()) return v.split(",").map((s) => s.trim()).filter(Boolean);
  return [];
}

export interface CardBuilderOptions {
  /** Scope for card ids: a corpus name in the harness, the CBM project in production. */
  scope: string;
  /** Source lines kept per card (default 120). */
  sourceLines?: number;
  /**
   * Absolute path of the indexed codebase. When set, a symbol's source is read from its file by
   * the node's line range, one read per file; CBM's `get_code_snippet` (full source, at most 500
   * lines) is the fallback. Without it every card costs a snippet call, about 15 ms each.
   */
  sourceRoot?: string;
}

/**
 * Builds cards for one project. Holds the per-file handler cache that route-handler resolution
 * fills, so build every card of a run with the same builder.
 */
export class CardBuilder {
  private readonly sourceLines: number;
  private readonly handlerCache = new Map<string, Array<{ qn: string; source: string }>>();
  private readonly fileLines = new Map<string, Promise<string[] | null>>();
  private readonly root: string | null;
  /** What each built card's whole source hashes to, by card id: beside the card, which keeps only its first lines. */
  readonly hashes = new Map<string, CodeHashes>();

  constructor(
    private readonly graph: CardGraph,
    private readonly edges: EdgeIndex,
    private readonly options: CardBuilderOptions
  ) {
    this.sourceLines = options.sourceLines ?? 120;
    this.root = options.sourceRoot ? path.resolve(options.sourceRoot) : null;
  }

  /** A file's lines, read once; null when it is outside the root or unreadable. */
  private lines(file: string): Promise<string[] | null> {
    let cached = this.fileLines.get(file);
    if (!cached) {
      const abs = path.resolve(this.root!, file);
      cached =
        abs === this.root || !abs.startsWith(this.root! + path.sep)
          ? Promise.resolve(null)
          : readFile(abs, "utf-8").then((text) => text.split("\n"), () => null);
      this.fileLines.set(file, cached);
    }
    return cached;
  }

  /**
   * A symbol's source: its line range read from disk when the builder has a root and the node
   * has lines in a readable file, else CBM's snippet.
   */
  private async sourceOf(qn: string, node: { file_path?: unknown; start_line?: unknown; end_line?: unknown; lines?: unknown } | null): Promise<string | null> {
    if (this.root && node && typeof node.file_path === "string" && node.file_path) {
      const { start, end } = lineRange(node as GraphNode);
      if (start !== null && end !== null && start >= 1 && end >= start) {
        const lines = await this.lines(node.file_path);
        if (lines && end <= lines.length) return lines.slice(start - 1, end).join("\n");
      }
    }
    return (await this.graph.snippet(qn))?.source ?? null;
  }

  /** Strip the project prefix from a qualified name. */
  shortQn(qn: string): string {
    const p = this.graph.project;
    return qn.startsWith(p + ".") ? qn.slice(p.length + 1) : qn;
  }

  /**
   * A route's handler when no HANDLES edge names one: the function, in a file with an edge into
   * the route, whose source quotes the route's path (or calls the route's method with it).
   */
  private async resolveRouteHandler(routeName: string): Promise<string | null> {
    const pathPart = routeName.replace(/^__route__[A-Z]+__/, "").replace(/\{\}.*$/, "");
    const method = (/^__route__([A-Z]+)__/.exec(routeName)?.[1] ?? "").toLowerCase();
    const files = new Set<string>();
    for (const qn of this.edges.routeCallers.get(routeName) ?? []) {
      const f = this.edges.qnFile.get(qn);
      if (f) files.add(f);
    }
    for (const file of files) {
      let fns = this.handlerCache.get(file);
      if (!fns) {
        fns = [];
        for (const n of await this.graph.search("Function", file, ["start_line"])) {
          const source = await this.sourceOf(n.qualified_name, n);
          if (source) fns.push({ qn: n.qualified_name, source });
        }
        this.handlerCache.set(file, fns);
      }
      const hit =
        fns.find((f) => f.source.includes(`"${pathPart}`) || f.source.includes(`'${pathPart}`)) ??
        fns.find((f) => method && f.source.includes(`.${method}(`) && f.source.includes(pathPart));
      if (hit) return hit.qn;
    }
    return null;
  }

  private cut(source: string): { source: string; total: number; truncated: boolean } {
    const all = source.split("\n");
    return all.length > this.sourceLines
      ? { source: all.slice(0, this.sourceLines).join("\n"), total: all.length, truncated: true }
      : { source, total: all.length, truncated: false };
  }

  async build(node: GraphNode): Promise<SymbolCard> {
    const { edges } = this;
    const qn = node.qualified_name;
    const read = (text: string) => {
      const own = codeHashes(text, node.label === "Route" ? node.name.replace(/^__route__[A-Z]+__/, "") : node.name);
      if (own) this.hashes.set(cardId(this.options.scope, qn), own);
      return this.cut(text);
    };
    const short = (s: string) => this.shortQn(s);
    const { start, end } = lineRange(node);
    let source: string | null = null;
    let totalLines: number | null = null;
    let truncated = false;
    let routeHandlerQn: string | null = null;
    if (node.label !== "Route") {
      const text = await this.sourceOf(qn, node);
      if (text) ({ source, total: totalLines, truncated } = read(text));
    } else {
      // A Route borrows its handler's source: by HANDLES edge, else by resolveRouteHandler.
      const direct = (edges.routeHandlers.get(qn) ?? []).filter((h) => edges.qnFile.has(h));
      routeHandlerQn = direct[0] ?? (await this.resolveRouteHandler(qn));
      if (routeHandlerQn) {
        const text = await this.sourceOf(routeHandlerQn, null);
        if (text) ({ source, total: totalLines, truncated } = read(text));
      }
    }
    // Neighbour lists are sorted before they are capped (card version 2), so the first 12 callers
    // and callees and 15 imports don't depend on the order CBM returned its rows in: an index
    // rebuilt from the same code gives the same card (TIER1_DESIGN.md section 3.3).
    const callers = sorted((edges.callers.get(qn) ?? []).map(short));
    const callees = sorted((edges.callees.get(qn) ?? []).map(short));
    return {
      // Hashed on the full qualified name, as the labelled card sets were.
      id: cardId(this.options.scope, qn),
      label: node.label,
      name: node.name,
      qualified_name: short(qn),
      file_path: node.file_path || (routeHandlerQn ? edges.qnFile.get(routeHandlerQn) ?? null : null),
      start_line: start,
      end_line: end,
      signature: strOrNull(node.signature),
      docstring: ownDocComment(strOrNull(node.docstring)),
      is_exported: boolOrNull(node.is_exported),
      is_entry_point: boolOrNull(node.is_entry_point),
      complexity: numOrNull(node.complexity),
      parent_class: node.parent_class ? short(String(node.parent_class)) : null,
      base_classes: strArray(node.base_classes),
      return_type: strOrNull(node.return_type),
      callers: (node.label === "Route" && routeHandlerQn ? [short(routeHandlerQn), ...callers] : callers).slice(0, 12),
      callees: callees.slice(0, 12),
      callers_total: callers.length,
      callees_total: callees.length,
      imports: sorted(node.file_path ? edges.importsByFile.get(node.file_path) ?? [] : []).slice(0, 15),
      env_vars: edges.envVars.get(qn) ?? [],
      routes_handled: node.label === "Route" ? [node.name.replace(/^__route__[A-Z]+__/, "")] : edges.handles.get(qn) ?? [],
      http_calls: (edges.httpCalls.get(qn) ?? []).slice(0, 8),
      inherits: (edges.inherits.get(qn) ?? []).map(short),
      implements: (edges.implements.get(qn) ?? []).map(short),
      route_method: node.label === "Route" ? strOrNull(node.method) : null,
      source,
      source_lines_total: totalLines,
      source_truncated: truncated,
    };
  }
}
