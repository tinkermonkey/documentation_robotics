/**
 * The card builder's view of a CBM project, over the analyzer's {@link CbmTools}.
 */
import { CbmToolError, type CbmGraphNode, type CbmTools } from "../cbm-responses.js";
import type { CardGraph, GraphNode } from "./types.js";

/**
 * Flatten a normalised search_graph node: its properties become top-level fields. A Route keeps
 * its full qualified name (`__route__GET__/owners`) as its name, since CBM's own name for it is
 * only the path, or a fragment of it.
 */
export function graphNodeOf(node: CbmGraphNode): GraphNode {
  const qualifiedName = String(node.qualified_name ?? node.name ?? "");
  const props = node.properties ?? {};
  return {
    ...props,
    label: node.label,
    // search_graph's row name is a qualified-name fragment; an EnvVar's own name is its key.
    name: node.label === "Route" ? qualifiedName : node.label === "EnvVar" && typeof props.env_key === "string" && props.env_key ? props.env_key : String(node.name ?? ""),
    qualified_name: qualifiedName,
    file_path: typeof node.file_path === "string" ? node.file_path : "",
  };
}

/** The columns every whole-graph reader of an edge type asks for (#2565). */
const EDGE_COLUMNS = ["a.qualified_name", "a.file_path", "a.name", "b.qualified_name", "b.file_path", "b.name"];
/**
 * The edge types several readers of one extraction read whole (edge index, file facts, mapped edges,
 * the call gate), each for its own columns: read once with all of them (#2565). The extra columns
 * are those some reader asks of that type alone.
 */
const SHARED_EDGE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  CALLS: [...EDGE_COLUMNS, "r.strategy", "r.confidence", "r.candidates", "r.callee", "b.importance"],
  USAGE: EDGE_COLUMNS,
  IMPORTS: [...EDGE_COLUMNS, "r.local_name"],
};
/** A whole-graph edge read: `MATCH (a)-[r:TYPE]->(b) RETURN <columns>`, no WHERE. */
const WHOLE_EDGE_READ = /^MATCH \(a\)-\[r:([A-Z_]+)\]->\(b\) RETURN (.+)$/;

/**
 * The columns a whole-graph edge read asks for, when one shared read of its type answers it: the
 * type is read whole by several readers, and every column asked for is one that read takes. Null
 * otherwise (the query runs as it is).
 */
export function sharedEdgeRead(cypher: string): { type: string; columns: string[]; picks: number[] } | null {
  const m = WHOLE_EDGE_READ.exec(cypher.trim());
  if (!m) return null;
  const all = SHARED_EDGE_COLUMNS[m[1]];
  if (!all) return null;
  const columns = m[2].split(",").map((c) => c.trim());
  const picks = columns.map((c) => all.indexOf(c));
  return picks.every((i) => i >= 0) ? { type: m[1], columns: [...all], picks } : null;
}

export function cbmCardGraph(tools: CbmTools, project: string): CardGraph {
  // One read of each shared edge type per card graph (one extraction or verify): later readers take their columns from it.
  const edgeReads = new Map<string, Promise<unknown[][]>>();
  const rows = async (cypher: string): Promise<unknown[][]> => (await tools.queryGraph(cypher, project)).rows;
  return {
    project,
    async search(label, filePattern, fields) {
      const nodes = await tools.searchGraph({
        project,
        label,
        ...(filePattern ? { file_pattern: filePattern } : {}),
        ...(fields.length ? { fields } : {}),
      });
      return nodes.map(graphNodeOf);
    },
    async rows(cypher) {
      const shared = sharedEdgeRead(cypher);
      if (!shared) return rows(cypher);
      let read = edgeReads.get(shared.type);
      if (!read) {
        read = rows(`MATCH (a)-[r:${shared.type}]->(b) RETURN ${shared.columns.join(", ")}`);
        // A failed read is not kept: the next reader asks again.
        read.catch(() => edgeReads.delete(shared.type));
        edgeReads.set(shared.type, read);
      }
      return (await read).map((row) => shared.picks.map((i) => row[i]));
    },
    async snippet(qualifiedName) {
      try {
        // CBM 0.12's default ("auto") outlines containers of 200+ lines and caps output at about
        // 2,500 tokens; "full" returns the source (up to 500 lines, uncapped).
        const raw = (await tools.call("get_code_snippet", { project, qualified_name: qualifiedName, source_mode: "full" })) as { source?: unknown };
        return raw && typeof raw.source === "string" ? { source: raw.source } : null;
      } catch (error) {
        // An unknown or source-less symbol comes back as an error payload: no source.
        if (error instanceof CbmToolError) return null;
        throw error;
      }
    },
    async architecture(args) {
      return tools.call("get_architecture", { project, ...args });
    },
  };
}
