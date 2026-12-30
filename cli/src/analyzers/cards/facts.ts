/**
 * Tier-0 structural facts: decorators and a few reuse counts, from one graph query per fact.
 */
import { fileReach, resolvedToDefinition, type FileReach, type ImportEdge } from "../call-evidence.js";
import { MAX_USED_BY, type CardFacts, type CardGraph } from "./types.js";

/** `@field_validator("X", mode="before")` -> `field_validator`; `@router.get('/')` -> `router.get`. */
export function decoratorName(text: string): string {
  return text.trim().replace(/^@/, "").replace(/\s*#.*$/, "").replace(/\(.*$/s, "").trim();
}

/** CBM stores decorators as a JSON-encoded list (or, in some builds, a real one). */
function parseList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v !== "string" || !v.trim()) return [];
  try {
    const p = JSON.parse(v);
    return Array.isArray(p) ? p.map(String) : [];
  } catch {
    return [];
  }
}

export interface FactsIndex {
  /** full qualified name -> decorator texts */
  decorators: Map<string, string[]>;
  /** file path -> other files importing it */
  importers: Map<string, Set<string>>;
  /** full qualified name -> DEFINES_METHOD count */
  methods: Map<string, number>;
  /** full qualified name -> other files that use it: a USAGE edge (or a JSX call) the graph ties to this definition (#2430) */
  usage: Map<string, Set<string>>;
  /** full qualified name -> the first symbol of each of those files (#2362) */
  usedBy: Map<string, Array<{ file: string; symbol: string }>>;
  /** full qualified name -> other files that use the name with nothing tying them to this definition (#2430) */
  namesakes: Map<string, Set<string>>;
  /** full qualified name -> the first symbol of each of those files */
  namedBy: Map<string, Array<{ file: string; symbol: string }>>;
  /** Whether the graph's imports tie a use in one file to a symbol of another. */
  reaches: FileReach;
}

export async function buildFactsIndex(graph: CardGraph): Promise<FactsIndex> {
  const decorators = new Map<string, string[]>();
  for (const [qn, decs] of await graph.rows("MATCH (b) WHERE b.decorators IS NOT NULL RETURN b.qualified_name, b.decorators")) {
    if (typeof qn === "string") decorators.set(qn, parseList(decs));
  }
  const importers = new Map<string, Set<string>>();
  const imports: ImportEdge[] = [];
  for (const [afile, name, bfile] of await graph.rows("MATCH (a)-[r:IMPORTS]->(b) RETURN a.file_path, r.local_name, b.file_path")) {
    if (typeof afile !== "string" || typeof bfile !== "string" || !afile || !bfile || afile === bfile) continue;
    imports.push([afile, bfile, typeof name === "string" ? name : null]);
    if (!importers.has(bfile)) importers.set(bfile, new Set());
    importers.get(bfile)!.add(afile);
  }
  const methods = new Map<string, number>();
  for (const [a] of await graph.rows("MATCH (a)-[r:DEFINES_METHOD]->(m) RETURN a.qualified_name, m.qualified_name")) {
    if (typeof a === "string") methods.set(a, (methods.get(a) ?? 0) + 1);
  }
  // Who uses each symbol. A USAGE edge is the graph matching a name, so a use counts only when something ties it to that
  // definition (#2430): the file imports it (by its name, in JS and TS: #2714) or shares its package, or a call from the file
  // into it was resolved through types or imports. The rest is kept apart, as uses the graph can't tell from a namesake's.
  const files = (await graph.rows("MATCH (f:File) RETURN f.file_path")).map((r) => r[0]).filter((f): f is string => typeof f === "string");
  // A JSX element (`<ImageTile/>`) is a CALLS edge in the graph, not a USAGE edge (#2425): a call from a JSX file into a symbol a JSX file defines is a use too.
  const JSX_FILE = /\.[jt]sx$/;
  type Use = { afile: string; b: string; bfile: string; a: string | null };
  const uses: Use[] = [];
  const use = (afile: unknown, b: unknown, bfile: unknown, a: unknown): Use | null =>
    typeof afile !== "string" || typeof b !== "string" || typeof bfile !== "string" || afile === bfile ? null : { afile, b, bfile, a: typeof a === "string" ? a : null };
  const useKey = (file: string, symbol: string) => `${file}\n${symbol}`;
  for (const [afile, b, bfile, a] of await graph.rows("MATCH (a)-[r:USAGE]->(b) RETURN a.file_path, b.qualified_name, b.file_path, a.qualified_name")) {
    const u = use(afile, b, bfile, a);
    if (u) uses.push(u);
  }
  /** `file, symbol` pairs a call resolved through types or imports ties. */
  const resolved = new Set<string>();
  const symbols: Array<[file: string, qualifiedName: string]> = uses.map((u) => [u.bfile, u.b]);
  try {
    for (const [afile, b, bfile, a, strategy] of await graph.rows("MATCH (a)-[r:CALLS]->(b) RETURN a.file_path, b.qualified_name, b.file_path, a.qualified_name, r.strategy")) {
      const u = use(afile, b, bfile, a);
      if (!u) continue;
      symbols.push([u.bfile, u.b]);
      if (typeof strategy === "string" && resolvedToDefinition(strategy)) resolved.add(useKey(u.afile, u.b));
      if (JSX_FILE.test(u.afile) && JSX_FILE.test(u.bfile)) uses.push(u);
    }
  } catch {
    // Best effort: a graph that can't answer leaves the USAGE uses, tied by imports alone.
  }
  const reaches = fileReach(imports, files, { project: graph.project, symbols });
  const usage = new Map<string, Set<string>>();
  const namesakes = new Map<string, Set<string>>();
  const usedBy = new Map<string, Array<{ file: string; symbol: string }>>();
  const namedBy = new Map<string, Array<{ file: string; symbol: string }>>();
  for (const { afile, b, bfile, a } of uses) {
    const tied = resolved.has(useKey(afile, b)) || reaches(afile, bfile, b);
    const files = tied ? usage : namesakes;
    (files.get(b) ?? files.set(b, new Set()).get(b)!).add(afile);
    if (a === null) continue;
    const by = tied ? usedBy : namedBy;
    const list = by.get(b) ?? by.set(b, []).get(b)!;
    if (list.length < MAX_USED_BY && !list.some((u) => u.file === afile)) list.push({ file: afile, symbol: a });
  }
  // A file with one tied use of a symbol uses it: its other edges onto it are the same use.
  for (const [b, files] of namesakes) {
    for (const file of usage.get(b) ?? []) files.delete(file);
    const list = namedBy.get(b)?.filter((u) => files.has(u.file));
    if (list) namedBy.set(b, list);
  }
  // Who is listed only matters for a symbol several files may use (#2362): the others keep their counts.
  for (const [b] of usedBy) if (usage.get(b)!.size < 2) usedBy.delete(b);
  for (const [b] of namedBy) if ((usage.get(b)?.size ?? 0) + namesakes.get(b)!.size < 2) namedBy.delete(b);
  return { decorators, importers, methods, usage, usedBy, namesakes, namedBy, reaches };
}

/** Facts for one symbol, by its full (project-prefixed) qualified name and file. */
export function factsFor(idx: FactsIndex, fullQualifiedName: string, filePath: string | null): CardFacts {
  const decorators = idx.decorators.get(fullQualifiedName) ?? [];
  return {
    decorators,
    decorator_names: decorators.map(decoratorName),
    file_importers: filePath ? (idx.importers.get(filePath)?.size ?? 0) : 0,
    methods: idx.methods.get(fullQualifiedName) ?? 0,
    usage_files: idx.usage.get(fullQualifiedName)?.size ?? 0,
    ...(idx.usedBy.get(fullQualifiedName)?.length ? { used_by: idx.usedBy.get(fullQualifiedName)! } : {}),
    ...(idx.namesakes.get(fullQualifiedName)?.size
      ? { name_only_files: idx.namesakes.get(fullQualifiedName)!.size, name_only_by: idx.namedBy.get(fullQualifiedName) ?? [] }
      : {}),
  };
}
