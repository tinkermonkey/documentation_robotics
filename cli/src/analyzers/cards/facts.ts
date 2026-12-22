/**
 * Tier-0 structural facts: decorators and a few reuse counts, from one graph query per fact.
 */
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
  /** full qualified name -> other files with USAGE edges into it */
  usage: Map<string, Set<string>>;
  /** full qualified name -> the first symbol of each other file that uses it (#2362) */
  usedBy: Map<string, Array<{ file: string; symbol: string }>>;
}

export async function buildFactsIndex(graph: CardGraph): Promise<FactsIndex> {
  const decorators = new Map<string, string[]>();
  for (const [qn, decs] of await graph.rows("MATCH (b) WHERE b.decorators IS NOT NULL RETURN b.qualified_name, b.decorators")) {
    if (typeof qn === "string") decorators.set(qn, parseList(decs));
  }
  const importers = new Map<string, Set<string>>();
  for (const [afile, bfile] of await graph.rows("MATCH (a)-[r:IMPORTS]->(b) RETURN a.file_path, b.file_path")) {
    if (typeof afile !== "string" || typeof bfile !== "string" || !bfile || afile === bfile) continue;
    if (!importers.has(bfile)) importers.set(bfile, new Set());
    importers.get(bfile)!.add(afile);
  }
  const methods = new Map<string, number>();
  for (const [a] of await graph.rows("MATCH (a)-[r:DEFINES_METHOD]->(m) RETURN a.qualified_name, m.qualified_name")) {
    if (typeof a === "string") methods.set(a, (methods.get(a) ?? 0) + 1);
  }
  const usage = new Map<string, Set<string>>();
  // A JSX element (`<ImageTile/>`) is a CALLS edge in the graph, not a USAGE edge (#2425): a call from a JSX file into a symbol a JSX file defines is a use too.
  const JSX_FILE = /\.[jt]sx$/;
  const uses: Array<[afile: string, b: string, bfile: string, a?: string]> = [];
  for (const [afile, b, bfile] of await graph.rows("MATCH (a)-[r:USAGE]->(b) RETURN a.file_path, b.qualified_name, b.file_path")) {
    if (typeof afile !== "string" || typeof b !== "string" || afile === bfile) continue;
    uses.push([afile, b, bfile as string]);
  }
  try {
    for (const [afile, b, bfile] of await graph.rows("MATCH (a)-[r:CALLS]->(b) WHERE a.file_path ENDS WITH 'sx' AND b.file_path ENDS WITH 'sx' RETURN a.file_path, b.qualified_name, b.file_path")) {
      if (typeof afile !== "string" || typeof b !== "string" || typeof bfile !== "string" || afile === bfile || !JSX_FILE.test(afile) || !JSX_FILE.test(bfile)) continue;
      uses.push([afile, b, bfile]);
    }
  } catch {
    // Best effort: a graph that can't answer leaves the USAGE count.
  }
  for (const [afile, b] of uses) {
    if (!usage.has(b)) usage.set(b, new Set());
    usage.get(b)!.add(afile);
  }
  // Who uses a symbol several files use (#2362): only for symbols that are shared. Best effort: a graph that can't answer leaves the card with its count.
  const usedBy = new Map<string, Array<{ file: string; symbol: string }>>();
  if ([...usage.values()].some((files) => files.size >= 2)) {
    try {
      for (const [afile, b, bfile, a] of await graph.rows("MATCH (a)-[r:USAGE]->(b) RETURN a.file_path, b.qualified_name, b.file_path, a.qualified_name")) {
        if (typeof afile !== "string" || typeof b !== "string" || typeof a !== "string" || afile === bfile || (usage.get(b)?.size ?? 0) < 2) continue;
        const list = usedBy.get(b) ?? usedBy.set(b, []).get(b)!;
        if (list.length < MAX_USED_BY && !list.some((u) => u.file === afile)) list.push({ file: afile, symbol: a });
      }
      for (const [afile, b, bfile, a] of await graph.rows("MATCH (a)-[r:CALLS]->(b) WHERE a.file_path ENDS WITH 'sx' AND b.file_path ENDS WITH 'sx' RETURN a.file_path, b.qualified_name, b.file_path, a.qualified_name")) {
        if (typeof afile !== "string" || typeof b !== "string" || typeof a !== "string" || typeof bfile !== "string" || afile === bfile || !JSX_FILE.test(afile) || !JSX_FILE.test(bfile) || (usage.get(b)?.size ?? 0) < 2) continue;
        const list = usedBy.get(b) ?? usedBy.set(b, []).get(b)!;
        if (list.length < MAX_USED_BY && !list.some((u) => u.file === afile)) list.push({ file: afile, symbol: a });
      }
    } catch {
      usedBy.clear();
    }
  }
  return { decorators, importers, methods, usage, usedBy };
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
  };
}
