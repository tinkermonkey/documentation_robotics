/**
 * The call-edge evidence gate: whether a CBM `CALLS` edge is trustworthy enough to become a DR
 * relationship, from the evidence codebase-memory-mcp records on the edge.
 *
 * CBM resolves a call expression to a definition by one of several strategies and stores the
 * strategy, a confidence and the number of candidate definitions on every `CALLS` edge
 * (`{"callee":"radiusOf","strategy":"suffix_match","confidence":0.28,"candidates":3}`); functions
 * and methods carry an `importance` (weighted degree). `trace_path` with `include_evidence` shows
 * the same confidence with the strategy coarsened to `lsp` / `heuristic`, one call per function, so
 * extraction reads the edge properties in its existing bulk edge query instead: no extra calls.
 *
 * Measured on four indexes (docs/analyzers/CBM_MAPPING_INVENTORY.md, "Call-edge evidence"), edges
 * at confidence 0.5 or more (LSP, import-map, same-module, unique-name 0.75 and suffix 0.55
 * resolutions) are almost always right; below it (unique-name 0.38, suffix matches at 0.41 and
 * under) about half are a name matched to the wrong definition: a callback parameter (`fn`,
 * `radiusOf`, `onSelect`), a library function with a project namesake (`writeFile`, `useState`,
 * yaml's `parse`), a field (`view().name` on an entity's `name`). A low-confidence edge is kept
 * only when something corroborates it:
 *
 *   unique-member  the callee is called on a receiver (`owner.getPet`, `crud.authenticate`) and its
 *                  name is unique in the project (strategy unique_name, one candidate);
 *   own-member     `this.m()` (or Python's `self.m()`) resolved to a method in the caller's own file;
 *   imported       a bare call (`initX()`) whose name the caller's file imports statically from
 *                  the callee's file, or from an index module (`index.ts`, `__init__.py`) of a
 *                  directory the callee's file is in.
 *
 * A low-confidence edge whose callee has no `importance` is never kept: CBM sets importance on
 * functions, methods and classes, so its absence means the call landed on a field or a variable.
 * An edge with no evidence (route registrations, older indexes) is kept as before.
 */
import type { AnalyzerHeuristic } from "./types.js";

/** The heuristic in extraction-heuristics.json that configures the gate. */
export const CALL_GATE_HEURISTIC = "call_edge_evidence";

export interface CallGate {
  /** Edges of these CBM types are gated (default `["CALLS"]`). */
  edges: string[];
  /** At or above this confidence an edge is kept without corroboration. */
  minConfidence: number;
}

/** What CBM records about one call edge, and what the caller's file imports. */
export interface CallEvidence {
  /** Resolution strategy (`lsp_type_dispatch`, `import_map`, `unique_name`, `suffix_match`, ...). */
  strategy?: string;
  /** Resolution confidence, 0 to 1. */
  confidence?: number;
  /** How many definitions the callee's name matched. */
  candidates?: number;
  /** The call expression's callee as written (`owner.getPet`, `this.load`, `writeFile`). */
  callee?: string;
  /** The callee's `importance`; undefined when CBM sets none (a field or a variable). */
  calleeImportance?: number;
  /** The files of the caller and of the callee definition. */
  callerFile?: string | null;
  calleeFile?: string | null;
  /** Files the caller's file statically imports the bare callee name from. */
  importedFrom?: string[];
}

export type CallVerdictReason = "no-evidence" | "confident" | "unique-member" | "own-member" | "imported" | "not-callable" | "uncorroborated";

export interface CallVerdict {
  keep: boolean;
  reason: CallVerdictReason;
}

export const DEFAULT_CALL_GATE: CallGate = Object.freeze({ edges: ["CALLS"], minConfidence: 0.5 }) as CallGate;

/** The gate an analyzer's heuristics configure, or null when it has no `call_edge_evidence` heuristic. */
export function callGateFrom(heuristics: AnalyzerHeuristic[]): CallGate | null {
  const h = heuristics.find((x) => x.name === CALL_GATE_HEURISTIC);
  if (!h) return null;
  const p = (h.parameters ?? {}) as Record<string, unknown>;
  const min = p.min_confidence ?? DEFAULT_CALL_GATE.minConfidence;
  if (typeof min !== "number" || min < 0 || min > 1) throw new Error(`${CALL_GATE_HEURISTIC}: min_confidence must be a number from 0 to 1`);
  const edges = p.edges ?? DEFAULT_CALL_GATE.edges;
  if (!Array.isArray(edges) || !edges.length || !edges.every((e) => typeof e === "string")) {
    throw new Error(`${CALL_GATE_HEURISTIC}: edges must be a non-empty list of CBM edge types`);
  }
  return { edges: edges as string[], minConfidence: min };
}

/** Whether `imported` (a file a name is imported from) is `calleeFile` or an index module of a directory holding it. */
function importReaches(imported: string, calleeFile: string): boolean {
  if (imported === calleeFile) return true;
  const slash = imported.lastIndexOf("/");
  const dir = slash >= 0 ? imported.slice(0, slash) : "";
  const stem = imported.slice(slash + 1).split(".")[0];
  if (stem !== "index" && stem !== "__init__") return false;
  return dir === "" || calleeFile.startsWith(`${dir}/`);
}

/** Resolved through types or imports: the analyzer says which definition, not only that a name matched. */
export const SCOPE_RESOLVED = /^(lsp|import_map|same_module)/;

/** Whether a call was resolved to its definition: {@link SCOPE_RESOLVED}, or C#'s typed resolutions (`cs_static_typed`). */
export function resolvedToDefinition(strategy: string): boolean {
  return SCOPE_RESOLVED.test(strategy) || /^cs_\w*typed(?!_unindexed)/.test(strategy);
}

/**
 * Whether the code graph ties a use in `userFile` to a definition in `definerFile`: to the one with the qualified name
 * `symbol` when it is given, else to anything the file defines. With `namedOnly`, only an import of the symbol's own name counts,
 * not one that may bring any name of the file.
 */
export type FileReach = (userFile: string, definerFile: string, symbol?: string, namedOnly?: boolean) => boolean;

/** An IMPORTS edge: the importing file, the file or folder imported, and the name the edge carries. */
export type ImportEdge = readonly [from: string, to: string, name?: string | null];

/**
 * Symbols the graph names, each with its file: what tells a name a file defines from one it only passes on. The more, the closer
 * the tie: a name missing here is not known to be defined, so an import of it ties the whole file.
 */
export interface NamedSymbols {
  project: string;
  symbols: Iterable<readonly [file: string, qualifiedName: string]>;
}

/** Files that stand for their directory, and pass on what they import. */
const INDEX_FILE = /(^|\/)(index\.[cm]?[jt]sx?|__init__\.py|mod\.rs)$/;
/** Languages whose files of one package or namespace folder name each other with no import. */
const PACKAGE_FILE: ReadonlyArray<RegExp> = [/\.go$/, /\.(java|kt|kts|scala)$/, /\.cs$/];
/** Languages whose imports name a package or namespace, which the analyzer resolves to one of its files, not always the definer. */
const IMPORTS_A_PACKAGE = /\.(java|kt|kts|scala|cs)$/;

/** JS and TS files, whose folder imports go through the folder's index file when it has one. */
const JS_FILE = /\.[cm]?[jt]sx?$/i;
/**
 * The analyzer names a module by its path without the extension, so `Button.tsx` and `Button.css` are one to it and an
 * import of the component can end at the stylesheet: such an import also reaches the code file of the same name.
 */
const ASSET_FILE = /\.(css|scss|sass|less|json|svg|md|html|ya?ml)$/i;
const CODE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs"];

function modulesAt(path: string): string[] {
  return ASSET_FILE.test(path) ? [path, ...CODE_EXTENSIONS.map((x) => path.replace(ASSET_FILE, x))] : [path];
}

function directoryOf(file: string): string {
  return file.slice(0, Math.max(0, file.lastIndexOf("/")));
}

/** A file's package folder. A JVM source set is left out: `src/test/java/a` and `src/main/java/a` are one package. */
function packageOf(file: string): string {
  return directoryOf(file).replace(/(^|\/)src\/[^/]+\/(java|kotlin|scala)(?=\/|$)/, "$1src");
}

/** The parts of a symbol's qualified name after its module's: `["load"]`, or `["Store", "put"]` for a member. Null when they can't be read. */
function namePath(project: string, file: string, qualifiedName: string): string[] | null {
  const module = file.replace(/\.[^./]+$/, "").replace(/\//g, ".");
  // The analyzer names an index file's symbols by its folder.
  for (const m of [module, module.replace(/(^|\.)index$/, "")]) {
    const prefix = m ? `${project}.${m}.` : `${project}.`;
    if (qualifiedName.startsWith(prefix)) return qualifiedName.slice(prefix.length).split(".");
  }
  return null;
}

/** Whether a symbol is a member of a class or type of its file, by its qualified name. */
export function isMember(project: string, file: string, qualifiedName: string): boolean {
  return (namePath(project, file, qualifiedName)?.length ?? 0) > 1;
}

/** What the analyzer puts on an import that names nothing (`export * from "./x.js"`, `require("./x.js")`): the end of the path. */
const PATH_ENDING = /^([cm]?[jt]sx?|css|scss|sass|less|json|vue|svelte)$/i;

/** Whether `name` is also the end of the path of `target`, as an import of it with no extension carries: it may name nothing. */
function isPathEnd(name: string, target: string): boolean {
  const parts = target.split("/");
  const last = parts.pop()!.replace(/\.[^./]+$/, "");
  const stem = last === "index" ? (parts.pop() ?? last) : last;
  return name === stem || name === stem.slice(stem.lastIndexOf(".") + 1);
}

/**
 * The tie of a JS or TS use by the name it uses (#2714): the user's file imports `name`, and following it from file to file
 * through whatever passes it on ends at the definer. The graph gives an import's local name only, so an import whose name no file
 * on its way defines (a default, namespace or renamed one), that carries none (`require`, `export *`, a bare import) or that is also
 * the end of the path (`import storage from "./storage"` reads as `import { storage }` does) may bring any name, and is followed
 * for `name` too.
 */
function nameReach(edges: Iterable<ImportEdge>, named: NamedSymbols, indexOf: ReadonlyMap<string, ReadonlySet<string>>) {
  const defined = new Map<string, Set<string>>();
  for (const [file, qualifiedName] of named.symbols) {
    const path = JS_FILE.test(file) ? namePath(named.project, file, qualifiedName) : null;
    if (path?.length === 1) (defined.get(file) ?? defined.set(file, new Set()).get(file)!).add(path[0]);
  }
  /** `nameless`: the import carries no name of its own, as far as the graph says. */
  type Edge = { name: string | null; nameless: boolean; to: string; files: string[] };
  const byFile = new Map<string, { byName: Map<string, Edge[]>; edges: Edge[]; loose?: Edge[] }>();
  for (const [from, to, local] of edges) {
    if (!JS_FILE.test(from)) continue;
    const name = local && !PATH_ENDING.test(local) ? local : null;
    const edge: Edge = { name, nameless: name === null || isPathEnd(name, to), to, files: [...modulesAt(to), ...(indexOf.get(to) ?? [])] };
    const of = byFile.get(from) ?? byFile.set(from, { byName: new Map(), edges: [] }).get(from)!;
    of.edges.push(edge);
    if (name) (of.byName.get(name) ?? of.byName.set(name, []).get(name)!).push(edge);
  }
  /** Whether a file that is no index file, with this import, may export from it unnamed. One whose name the imported file defines is taken to be for the file's own use. */
  const passesUnnamed = (e: Edge): boolean => e.nameless && !(e.name !== null && e.files.some((f) => defined.get(f)?.has(e.name!)));
  /** Whether importing `name` from one of these files gives a name some file defines, as far as the graph says. An index file passes on every nameless import. */
  const provided = (files: readonly string[], name: string, seen: Set<string>): boolean =>
    files.some((file) => {
      if (seen.has(file)) return false;
      seen.add(file);
      const of = byFile.get(file);
      return !!defined.get(file)?.has(name) || !!of?.edges.some((e) => (e.name === name || (INDEX_FILE.test(file) ? e.nameless : passesUnnamed(e))) && provided(e.files, name, seen));
    });
  const placed = new Map<Edge, boolean>();
  /** Whether some file defines the name an import carries, as far as the graph says. */
  const isPlaced = (e: Edge): boolean => {
    let is = placed.get(e);
    if (is === undefined) placed.set(e, (is = e.name !== null && provided(e.files, e.name, new Set())));
    return is;
  };
  /** The imports of a file that may bring any name. */
  const looseOf = (file: string): Edge[] => {
    const of = byFile.get(file);
    if (!of) return [];
    return (of.loose ??= of.edges.filter((e) => e.nameless || !isPlaced(e)));
  };
  /**
   * Whether an import leads to the definer. `asked`: the user's file imports `name` itself, so a file on the way that doesn't define
   * it passes it on. Else (the whole module, or a name the graph can't place) a file passes on only what it exports from another file
   * (an import whose name some file defines is taken to be for its own use, though `export * from "./Button"` can read the same),
   * what it imports by the name asked of it (`via`: `import * as z` exported again) or, for an index file, all it imports: a name any
   * other file imports is for its own use.
   */
  const leadsTo = (edge: Edge, name: string, definer: string, asked: boolean, via: string | null, seen: Set<string>): boolean => {
    if (edge.files.includes(definer)) return true;
    // A folder with no index file stands for the files directly in it.
    const folder = directoryOf(definer);
    if (edge.to === folder && !indexOf.has(folder)) return true;
    return edge.files.some((file) => {
      if (seen.has(file)) return false;
      seen.add(file);
      const passesAll = asked || INDEX_FILE.test(file);
      const explicit = passesAll ? byFile.get(file)?.byName.get(name) : undefined;
      // One that is only the end of its path, and that no file defines, is no import of the name: it may be a sibling's export.
      if (explicit?.some((e) => !e.nameless || isPlaced(e))) return explicit.some((e) => leadsTo(e, name, definer, asked, via, seen));
      if (defined.get(file)?.has(name)) return false;
      const onward = looseOf(file).filter((e) => passesAll || (e.nameless && !isPlaced(e)) || e.name === via);
      return onward.some((e) => leadsTo(e, name, definer, asked, via, seen));
    });
  };
  const known = new Map<string, boolean>();
  return (userFile: string, definerFile: string, name: string, namedOnly = false): boolean => {
    const key = `${userFile}\n${definerFile}\n${name}\n${namedOnly}`;
    let tied = known.get(key);
    if (tied === undefined) {
      const from = (edges: Edge[], asked: boolean): boolean => edges.some((e) => leadsTo(e, name, definerFile, asked, e.name, new Set([userFile])));
      tied = from(byFile.get(userFile)?.byName.get(name) ?? [], true) || (!namedOnly && from(looseOf(userFile), false));
      known.set(key, tied);
    }
    return tied;
  };
}

/**
 * The files each file's names can come from, read from the IMPORTS edges (`[importing file, imported
 * path]`, a path being a file or a folder): the file it imports, a file directly in a folder it
 * imports (in JS and TS, one with no index file), what an index file or a folder's index passes on,
 * and, in Go, C# and the JVM languages, a file of its own package or of a package it imports a file of.
 * A name another file uses without any of these may be another symbol's (#2430). Evidence only: an
 * import the analyzer did not resolve reads as no reach. `files` are the graph's files: an index file
 * that imports nothing still stands for its folder. It is asked once per edge, so what each imported
 * path brings in is walked once and kept.
 *
 * Asked about a symbol, with `named` given, a JS or TS use of a top-level name is tied by that name instead ({@link nameReach});
 * a member is tied by its file, or by its class's name.
 */
export function fileReach(imports: Iterable<ImportEdge>, files: Iterable<string> = [], named?: NamedSymbols): FileReach {
  const imported = new Map<string, Set<string>>();
  const edges = [...imports];
  for (const [from, to] of edges) {
    const targets = imported.get(from) ?? imported.set(from, new Set()).get(from)!;
    for (const target of modulesAt(to)) targets.add(target);
  }
  const indexOf = new Map<string, Set<string>>();
  for (const list of [files, imported.keys()]) {
    for (const file of list) {
      if (!INDEX_FILE.test(file)) continue;
      const dir = directoryOf(file);
      (indexOf.get(dir) ?? indexOf.set(dir, new Set()).get(dir)!).add(file);
    }
  }
  /** What importing one path brings in: the path, and what it passes on if it is an index file or a folder with one. */
  const brought = new Map<string, { paths: Set<string>; packages: Set<string> }>();
  const bringsIn = (target: string) => {
    let found = brought.get(target);
    if (found) return found;
    const paths = new Set([target]);
    // A set visits what is added while it is walked, and takes each path once: that ends index files that import each other.
    for (const path of paths) {
      if (INDEX_FILE.test(path)) for (const next of imported.get(path) ?? []) paths.add(next);
      for (const next of indexOf.get(path) ?? []) paths.add(next);
    }
    found = { paths, packages: new Set([...paths].filter((p) => IMPORTS_A_PACKAGE.test(p)).map(packageOf)) };
    brought.set(target, found);
    return found;
  };
  const byFile = (userFile: string, definerFile: string): boolean => {
    if (PACKAGE_FILE.some((l) => l.test(userFile) && l.test(definerFile)) && packageOf(userFile) === packageOf(definerFile)) return true;
    const definerDir = directoryOf(definerFile);
    const throughFolder = !(JS_FILE.test(definerFile) && indexOf.has(definerDir));
    const definerPackage = IMPORTS_A_PACKAGE.test(definerFile) ? packageOf(definerFile) : null;
    for (const to of imported.get(userFile) ?? []) {
      const { paths, packages } = bringsIn(to);
      if (paths.has(definerFile) || (throughFolder && paths.has(definerDir)) || (definerPackage !== null && packages.has(definerPackage))) return true;
    }
    return false;
  };
  const byName = named && nameReach(edges, named, indexOf);
  return (userFile, definerFile, symbol, namedOnly = false) => {
    if (userFile === definerFile) return true;
    const path = byName && symbol && JS_FILE.test(userFile) && JS_FILE.test(definerFile) ? namePath(named.project, definerFile, symbol) : null;
    if (!byName || !path) return !namedOnly && byFile(userFile, definerFile);
    return (path.length > 1 && !namedOnly && byFile(userFile, definerFile)) || byName(userFile, definerFile, path[0], namedOnly);
  };
}

/** The bare name a callee expression imports by: `writeFile` for `writeFile`, none for `a.b`. */
export function bareCallee(callee: string | undefined): string | null {
  return callee && /^[\w$]+$/.test(callee) ? callee : null;
}

/** Languages where a member is always written with its owner (`this.runs`, `self.runs`), never by its bare name. */
const MEMBERS_NEED_OWNER = /\.([cm]?[jt]sx?|py)$/i;

/**
 * Whether an assignment the index matched to a member, or to another file's symbol, is one to a bare name (#2823): the code that
 * makes it (`text`, of `file`) never writes `.name` or `["name"]`, so it sets a variable of its own. False where the language lets
 * a bare name reach a member.
 */
export function assignsBareName(file: string, text: string, name: string): boolean {
  if (!MEMBERS_NEED_OWNER.test(file)) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return !new RegExp(`\\.\\s*#?${escaped}(?![\\w$])|["'\`]${escaped}["'\`]`).test(text);
}

/** Keep or drop one call edge, and why. */
export function callEdgeVerdict(e: CallEvidence, gate: CallGate = DEFAULT_CALL_GATE): CallVerdict {
  if (e.confidence === undefined || !Number.isFinite(e.confidence)) return { keep: true, reason: "no-evidence" };
  if (e.confidence >= gate.minConfidence) return { keep: true, reason: "confident" };
  if (e.calleeImportance === undefined) return { keep: false, reason: "not-callable" };
  const callee = e.callee ?? "";
  if (callee.includes(".") && e.strategy === "unique_name" && e.candidates === 1) return { keep: true, reason: "unique-member" };
  if (/^(this|self)\.[\w$]+$/.test(callee) && e.callerFile && e.callerFile === e.calleeFile) return { keep: true, reason: "own-member" };
  if (bareCallee(callee) && e.calleeFile && (e.importedFrom ?? []).some((f) => importReaches(f, e.calleeFile!))) {
    return { keep: true, reason: "imported" };
  }
  return { keep: false, reason: "uncorroborated" };
}
