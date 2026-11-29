/**
 * Why a code edge between two modelled elements becomes no relationship, as evidence for the
 * reviewing agent. A group is (CBM edge kind, source element type, destination element type).
 * For each group the catalog may hold triples between the two types that the edge mapping does
 * not produce ("withheld"): this names each one and says what the mapping lacks. Nothing here
 * changes a mapping or stages anything: the mapping stays the mapping, and what to do about a
 * group (a mapping preference, a new catalog triple, a model fix) is the reviewer's decision.
 */
import {
  edgePreferences,
  isScopedPair,
  mappingAllows,
  prefAllows,
  relationshipFor,
  type EdgePreference
} from "../../src/analyzers/edge-relationships.js";
import type { AnalyzerEdgeMapping } from "../../src/analyzers/types.js";
import { triplesBetween, type Catalog, type Triple } from "./catalog.js";
import type { Claims, CodeGraph } from "./code-graph.js";
import type { El } from "./model.js";

export type WithheldReason =
  /** No preference of the mapping names this predicate. */
  | "predicate-not-listed"
  /** The predicate is listed, but only for the opposite direction. */
  | "listed-other-direction"
  /** The preference is scoped to other element types. */
  | "preference-types"
  /** The preference applies only to an edge the analyzer resolved a given way (a strategy). */
  | "needs-resolution-strategy"
  /** The mapping's own from_types / to_types exclude this pair of element types. */
  | "mapping-types";

export interface WithheldTriple {
  triple: Triple;
  /** Whether the edge's direction and the triple's agree (`false`: the mapping would need `invert`). */
  inverted: boolean;
  reason: WithheldReason;
  /** A preference that would produce it, narrowed to this pair of types. A suggestion, nothing more. */
  suggestedPreference: EdgePreference;
}

/** The catalog triples between two element types that this mapping does not produce, each with why. */
export function explainWithheld(
  mapping: AnalyzerEdgeMapping,
  fromType: string,
  toType: string,
  catalog: Catalog
): WithheldTriple[] {
  const prefs = edgePreferences(mapping);
  const out: WithheldTriple[] = [];
  for (const triple of triplesBetween(catalog, fromType, toType)) {
    const inverted = !(
      triple.source === fromType && triple.destination === toType
    );
    const named = prefs.filter((p) => p.predicate === triple.predicate);
    const sameWay = named.filter((p) => p.invert === inverted);
    let reason: WithheldReason;
    if (!named.length) reason = "predicate-not-listed";
    else if (!sameWay.length) reason = "listed-other-direction";
    else if (
      sameWay.every(
        (p) => p.strategy && prefAllows({ ...p, strategy: undefined }, fromType, toType)
      )
    )
      reason = "needs-resolution-strategy";
    else if (!sameWay.some((p) => prefAllows(p, fromType, toType)))
      reason = "preference-types";
    else if (
      !mappingAllows(mapping, fromType, toType) &&
      !sameWay.some((p) => isScopedPair(p) && prefAllows(p, fromType, toType))
    )
      reason = "mapping-types";
    else continue; // the mapping does produce it
    out.push({
      triple,
      inverted,
      reason,
      suggestedPreference: {
        predicate: triple.predicate,
        invert: inverted,
        from_types: [fromType],
        to_types: [toType]
      }
    });
  }
  return out;
}

export interface GroupExample {
  edge: string;
  from: { element: string; file: string; symbol: string };
  to: { element: string; file: string; symbol: string };
}

export interface UnmatchedGroup {
  edgeType: string;
  fromType: string;
  toType: string;
  /** Code edges (CBM edge instances) in the group. */
  edges: number;
  /** Distinct (source element, destination element) pairs: the decisions the group really holds. */
  pairs: number;
  /** Edges whose two ends are in one file. */
  inOneFile: number;
  /** Catalog triples between the two types, whether or not the mapping produces any. */
  catalogTriples: Triple[];
  withheld: WithheldTriple[];
  examples: GroupExample[];
}

export const EXAMPLES_PER_GROUP = 3;

/** The groups of code edges between two modelled elements that become no relationship. */
export function unmatchedGroups(
  graph: CodeGraph,
  claims: Claims,
  catalog: Catalog,
  elements: Map<string, El>
): UnmatchedGroup[] {
  const mappings = new Map(
    catalog.edgeMappings
      .filter((m) => m.usage === "verification_and_mapping")
      .map((m) => [m.cbm_edge, m])
  );
  const hasTriple = (id: string) => catalog.byId.has(id);
  const groups = new Map<
    string,
    UnmatchedGroup & { pairSet: Set<string>; exampleKeys: Set<string> }
  >();
  for (const e of graph.edges) {
    const mapping = mappings.get(e.type);
    if (!mapping) continue;
    const from = graph.nodes.get(e.from);
    const to = graph.nodes.get(e.to);
    for (const a of claims.byNode.get(e.from) ?? []) {
      for (const b of claims.byNode.get(e.to) ?? []) {
        if (a === b || !elements.has(a.id) || !elements.has(b.id)) continue;
        if (relationshipFor(mapping, a.type, b.type, hasTriple)) continue;
        const key = `${e.type}|${a.type}|${b.type}`;
        let g = groups.get(key);
        if (!g) {
          g = {
            edgeType: e.type,
            fromType: a.type,
            toType: b.type,
            edges: 0,
            pairs: 0,
            inOneFile: 0,
            catalogTriples: triplesBetween(catalog, a.type, b.type),
            withheld: explainWithheld(mapping, a.type, b.type, catalog),
            examples: [],
            pairSet: new Set(),
            exampleKeys: new Set()
          };
          groups.set(key, g);
        }
        g.edges++;
        if (from && to && from.file === to.file) g.inOneFile++;
        const pair = `${a.id}|${b.id}`;
        g.pairSet.add(pair);
        if (g.examples.length < EXAMPLES_PER_GROUP && !g.exampleKeys.has(pair)) {
          g.exampleKeys.add(pair);
          g.examples.push({
            edge: e.type,
            from: {
              element: a.id,
              file: from?.file ?? "",
              symbol: from?.name ?? ""
            },
            to: { element: b.id, file: to?.file ?? "", symbol: to?.name ?? "" }
          });
        }
      }
    }
  }
  return [...groups.values()]
    .map(({ pairSet, exampleKeys: _k, ...g }) => ({
      ...g,
      pairs: pairSet.size
    }))
    .sort((x, y) => y.edges - x.edges);
}

export const REASON_TEXT: Record<WithheldReason, string> = {
  "predicate-not-listed": "no preference of the mapping names this predicate",
  "listed-other-direction":
    "the predicate is listed, but only in the opposite direction",
  "preference-types": "the preference is scoped to other element types",
  "needs-resolution-strategy":
    "the preference applies only to an edge resolved a particular way (a strategy)",
  "mapping-types":
    "the mapping's own from_types / to_types exclude this pair of types"
};
