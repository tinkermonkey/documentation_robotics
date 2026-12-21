/**
 * Extraction observability — which planned elements, relationships and fields code extraction can
 * see.
 *
 * `changeset_verify` compares a plan with an as-built changeset. When the as-built side came from
 * `codebase_extract`, a planned element extraction can never produce (a requirement, a re-export,
 * a TypeScript test case) is not "missing": it is unverifiable, and stays out of the verdict.
 *
 * What extraction can produce is read from the analyzer's own mapping (spec/analyzers/<name>/):
 *
 * - the node mapping: each CBM label becomes one element type (and a promoted type), and fills some
 *   of its attributes;
 * - the Tier-0 rules: each decides or narrows to element types, some only for files matching a
 *   pattern;
 * - the edge mapping: each mapped CBM edge becomes a relationship between two element types,
 *   through the relationship catalog and the edge's from_types and to_types, the way
 *   `relationshipFor` decides it during extraction.
 *
 * Facts the mapping files don't state are kept here, each with its reason:
 *
 * - a Route is an HTTP route: an operation sourced to a barrel file (a package entry that
 *   re-exports) with no method and path is not one, and an operation with no method, no path and
 *   no source reference gives extraction nothing to find it by;
 * - some CBM edges link labels no node mapping or Tier-0 rule produces (what DEPLOYS deploys is
 *   a manifest file, a Kubernetes object, a chart or an image), so they make no relationship at all;
 * - DEFINES_METHOD links a class to its methods, not a module to its functions;
 * - a planned test case in a JavaScript or TypeScript file is not compared yet: extraction does make
 *   and stage them (one per `it()` / `test()` call, read from the test file's text, named after its
 *   title: cards/test-cases.ts), but whether a planned one should count as missing when no staged
 *   case matches it is still open, so it stays unverifiable. What extraction staged is extraction's
 *   whatever this says (changeset-verify.ts, asBuiltShare);
 * - extraction writes an operation's method and path (`http_method`, `http_path`) besides the
 *   node mapping's fields.
 *
 * Intent (motivation, business, product) is never read from code.
 */

import { MappingLoader } from "../analyzers/mapping-loader.js";
import { edgePreferences, relationshipFor } from "../analyzers/edge-relationships.js";
import { tier0RulesFrom, type Tier0Rule } from "../analyzers/tier0-rules.js";
import type { AnalyzerEdgeMapping, AnalyzerNodeMapping } from "../analyzers/types.js";
import { getValidRelationships, RELATIONSHIPS } from "../generated/relationship-index.js";
import { NODE_TYPES } from "../generated/node-types.js";
import type { SourceReference } from "../types/source-reference.js";

/** Layers that state intent; no code says why the system exists. */
const NEVER_OBSERVABLE_LAYERS = new Set(["motivation", "business", "product"]);

/** A Route's symbol: `GET /owners/{id}` or CBM's `__route__GET__/owners/{id}`. */
const ROUTE_SYMBOL = /^(?:__route__[A-Z]+__\/|[A-Z]+ \/)/;

/** Barrel files: a package entry that re-exports what other files define. */
const BARREL_FILE = /(^|\/)(index\.[cm]?[jt]sx?|__init__\.py|mod\.rs)$/;

/** Attributes extraction writes from the code beyond the node mapping (see deriveAttributes). */
const CODE_FACTS: Record<string, string[]> = {
  "api.operation": ["http_method", "http_path"],
};

/**
 * CBM edges whose ends are particular labels. An edge one of whose ends must be a label no node
 * mapping or Tier-0 rule produces makes no relationship: its ends never become elements.
 */
const EDGE_LABELS: Record<string, { oneEndOf: string[]; why: string }> = {
  // Deployer → deployed: what it deploys is always one of these (CBM 0.12.1).
  DEPLOYS: { oneEndOf: ["File", "Resource", "Chart", "Image"], why: "links what deploys to manifests, objects, charts and images" },
  INFRA_MAPS: { oneEndOf: ["Resource"], why: "links infrastructure resources" },
  DEPENDS_ON: { oneEndOf: ["Package", "Image", "Resource"], why: "links packages, images and resources" },
  SPAWNS: { oneEndOf: ["Process"], why: "links code to the processes it launches" },
};

/**
 * CBM edges that link only some symbols of their element types, by what each end (in CBM's
 * direction) must be. DEFINES_METHOD runs from a class to its methods: a module-level function,
 * whose symbol names no owner (`computeNodeDegrees`, not `OwnerController.initCreationForm`), has
 * none. HANDLES ends at a Route, which is always an api.operation, and INFRA_MAPS links the
 * technology elements of a Kubernetes Service and the workloads it selects: neither can make a
 * link between two application elements, whatever the catalog holds between their types (#2076).
 */
const EDGE_ENDPOINTS: Record<
  string,
  { from?: (element: ObservedElement) => boolean; to?: (element: ObservedElement) => boolean; pair?: (from: ObservedElement, to: ObservedElement) => boolean; why: string }
> = {
  // A frontend file reaches a route over HTTP (HTTP_CALLS), which maps `serves` and `tests`: it can't
  // CALL the handler that serves it, so no call makes a ux element act on an api.operation (#2068).
  CALLS: {
    pair: (from, to) => !(from.layer === "ux" && to.layer === "api" && to.type === "operation"),
    why: "links code that calls code, and a ux element reaches an api.operation over HTTP, never by a call",
  },
  CALL_REFERENCE: {
    pair: (from, to) => !(from.layer === "ux" && to.layer === "api" && to.type === "operation"),
    why: "links code that calls code, and a ux element reaches an api.operation over HTTP, never by a call",
  },
  DEFINES_METHOD: {
    to: (element) => {
      const symbols = sourceLocations(element)
        .map((l) => l.symbol)
        .filter((s): s is string => !!s);
      return symbols.length === 0 || symbols.some((s) => s.includes("."));
    },
    why: "links a class to its methods only, and this function is not a method",
  },
  HANDLES: {
    to: (element) => element.layer === "api" && element.type === "operation",
    why: "links a handler to the HTTP route it serves (an api.operation), and no end of this link is one",
  },
  INFRA_MAPS: {
    from: (element) => element.layer === "technology",
    to: (element) => element.layer === "technology",
    why: "links the technology elements of a Kubernetes Service and the workloads it selects, and this link is not between two of them",
  },
};

/** The CBM edges that are calls: what a call only suggests is read from their mapping (#2076, #2068). */
const CALL_EDGES = ["CALLS", "CALL_REFERENCE"];

/**
 * The predicates a call only suggests, read from the edge mapping: the call edge's inverted
 * preferences. A call literally says the caller depends on, uses or triggers the callee, so a link
 * of that kind with no call behind it is missing; it says nothing of what the callee is *for*. The
 * mapping reads a call out of a service as the callee realizing the service, or serving its caller,
 * by inverting the edge: a judgement, so a link of that kind no call backs is for the agent to check.
 */
function callInferredPredicates(edgeMappings: AnalyzerEdgeMapping[]): Set<string> {
  const inferred = new Set<string>();
  for (const m of edgeMappings) {
    if (!CALL_EDGES.includes(m.cbm_edge)) continue;
    for (const p of edgePreferences(m)) if (p.invert) inferred.add(p.predicate);
  }
  return inferred;
}

/** What an element looks like to the observability check. */
export interface ObservedElement {
  layer: string;
  type: string;
  /** A planned change's operation: an update's name and type are never written by extraction (#2112). */
  op?: string;
  attributes?: Record<string, unknown>;
  sourceReference?: SourceReference;
}

export interface ObservabilityVerdict {
  observable: boolean;
  /** Why not, when it is not. */
  reason?: string;
  /**
   * Not observable only for want of a method, path or source reference to find it by (an operation
   * planned with no source fields): the build may still have it under another name.
   */
  unlocated?: true;
  /**
   * A relationship only a call suggests (what the callee is for): no code edge is missing from the
   * mapping, the build just has no such call. A call path in the code graph is still evidence for it.
   */
  inferredFromCall?: true;
}

/**
 * One row of the table of what extraction can see (#2353). The table has a row for every spec element
 * type, every relationship predicate and every field of every type; a test fails when one is missing.
 * The verdicts `element`, `relationship` and `field` give are the same rows read for one element.
 */
export interface ExtractionVisibilityRow {
  kind: "type" | "predicate" | "field";
  /** `layer.type`, a predicate, or `layer.type#field` (`name`, `type`, `description`, `attributes.<name>`). */
  key: string;
  /** Whether extraction can produce it, at least for some element or link of the kind. */
  observable: boolean;
  /** What makes it visible: producers for a type, code edges for a predicate. */
  via: string[];
  /** Why not, when it is not. Always present when `observable` is false. */
  reason?: string;
  /** A predicate seen only as a guess from a call: listed for the agent to check, never missing. */
  inferredFromCall?: true;
}

/** One way extraction produces an element type. */
interface Producer {
  /** `node mapping <Label>` or `Tier-0 rule <name>`. */
  via: string;
  /** For a node mapping: the CBM label. */
  label?: string;
  /** For a Tier-0 rule with a file condition: the files it applies to. */
  file?: RegExp;
}

export interface ExtractionCoverageInput {
  analyzer: string;
  nodeMappings: AnalyzerNodeMapping[];
  edgeMappings: AnalyzerEdgeMapping[];
  rules: Tier0Rule[];
  /** Catalog check by triple id (`layer.type.predicate.layer.type`); defaults to the generated index. */
  hasTriple?: (id: string) => boolean;
}

/** A catalog check by triple id (`layer.type.predicate.layer.type`), from the generated index. */
export function catalogHasTriple(id: string): boolean {
  const parts = id.split(".");
  if (parts.length !== 5) return false;
  return getValidRelationships(`${parts[0]}.${parts[1]}`, parts[2], `${parts[3]}.${parts[4]}`).length > 0;
}

function sourceLocations(element: ObservedElement): Array<{ file: string; symbol?: string }> {
  return (element.sourceReference?.locations ?? [])
    .filter((l) => typeof l?.file === "string" && l.file.length > 0)
    .map((l) => ({ file: l.file.replace(/\\/g, "/").replace(/^\.\//, ""), ...(l.symbol ? { symbol: l.symbol } : {}) }));
}

/** What an analyzer's extraction can produce, by element type, relationship triple and field. */
export class ExtractionCoverage {
  readonly analyzer: string;
  private readonly producers = new Map<string, Producer[]>();
  /** Layers a Tier-0 rule narrows to with `layer.*`. */
  private readonly wildcardLayers = new Map<string, Producer[]>();
  /** Attributes the node mapping fills, by element type. */
  private readonly filled = new Map<string, Set<string>>();
  private readonly edgeMappings: AnalyzerEdgeMapping[];
  private readonly hasTriple: (id: string) => boolean;
  private readonly callInferred: Set<string>;
  private readonly tripleCache = new Map<string, Array<{ edge: string; inverted: boolean }>>();

  constructor(input: ExtractionCoverageInput) {
    this.analyzer = input.analyzer;
    this.hasTriple = input.hasTriple ?? catalogHasTriple;
    const add = (type: string, producer: Producer) => {
      const list = this.producers.get(type) ?? [];
      list.push(producer);
      this.producers.set(type, list);
    };
    const fill = (type: string, attributes: string[]) => {
      const set = this.filled.get(type) ?? new Set<string>();
      for (const a of attributes) set.add(a);
      this.filled.set(type, set);
    };
    // Labels whose symbols can become elements, by the node mapping or a Tier-0 rule.
    const labels = new Set<string>();
    for (const m of input.nodeMappings) {
      if (!m.dr_layer || !m.dr_element_type) continue;
      labels.add(m.cbm_label);
      const producer = { via: `node mapping ${m.cbm_label}`, label: m.cbm_label };
      const mapped = m as AnalyzerNodeMapping & {
        dr_element_type_promoted?: string;
        attribute_mappings?: Array<{ dr_attribute?: string }>;
      };
      const attributes = [
        ...(mapped.attribute_mappings ?? []).map((a) => a.dr_attribute).filter((a): a is string => !!a),
        ...Object.keys(m.dr_element_fields ?? {}),
      ];
      for (const type of [m.dr_element_type, mapped.dr_element_type_promoted].filter((t): t is string => !!t)) {
        add(`${m.dr_layer}.${type}`, producer);
        fill(`${m.dr_layer}.${type}`, attributes);
      }
    }
    for (const rule of input.rules) {
      if (rule.action.kind === "reject") continue;
      for (const label of rule.labels) labels.add(label);
      const producer: Producer = { via: `Tier-0 rule ${rule.name}`, ...(rule.when.file ? { file: rule.when.file } : {}) };
      if (rule.action.kind === "decide") add(`${rule.action.layer}.${rule.action.type}`, producer);
      else {
        for (const c of rule.action.candidates) {
          if (c.type) add(`${c.layer}.${c.type}`, producer);
          else this.wildcardLayers.set(c.layer, [...(this.wildcardLayers.get(c.layer) ?? []), producer]);
        }
      }
    }
    for (const [type, facts] of Object.entries(CODE_FACTS)) fill(type, facts);
    this.callInferred = callInferredPredicates(input.edgeMappings);
    this.edgeMappings = input.edgeMappings.filter(
      (m) => m.usage === "verification_and_mapping" && (!EDGE_LABELS[m.cbm_edge] || EDGE_LABELS[m.cbm_edge].oneEndOf.some((l) => labels.has(l)))
    );
  }

  /**
   * The table of what extraction can see: a row for every spec element type, every relationship
   * predicate in the catalog and every field of every type. Built from the analyzer's mapping and the
   * spec, so a new type, predicate or attribute gets a row (and a reason when it has no way in) without
   * anyone listing it by hand.
   */
  visibilityTable(): ExtractionVisibilityRow[] {
    const rows: ExtractionVisibilityRow[] = [];
    for (const [id, info] of NODE_TYPES) {
      const [layer, type] = [info.layer, info.type];
      const verdict = this.element({ layer, type, attributes: { http_method: "GET" } });
      const producers = [...(this.producers.get(id) ?? []), ...(this.wildcardLayers.get(layer) ?? [])];
      rows.push({
        kind: "type",
        key: id,
        observable: producers.length > 0 && !NEVER_OBSERVABLE_LAYERS.has(layer),
        via: NEVER_OBSERVABLE_LAYERS.has(layer) ? [] : producers.map((p) => p.via),
        ...(verdict.observable ? {} : { reason: verdict.reason ?? "extraction produces none" }),
      });
      for (const field of ["name", "type", "description", ...[...info.requiredAttributes, ...info.optionalAttributes].map((a) => `attributes.${a}`)]) {
        const seen = this.field({ layer, type }, field);
        rows.push({
          kind: "field",
          key: `${id}#${field}`,
          observable: seen,
          via: seen ? [`${this.analyzer} mapping`] : [],
          ...(seen
            ? {}
            : {
                reason:
                  field === "description"
                    ? "extraction never writes a description: it is the author's reading"
                    : `the ${this.analyzer} mapping fills no ${field} for ${id}`,
              }),
        });
      }
    }
    const byPredicate = new Map<string, Array<{ source: string; destination: string }>>();
    for (const r of RELATIONSHIPS) {
      const list = byPredicate.get(r.predicate) ?? [];
      list.push({ source: r.sourceSpecNodeId, destination: r.destinationSpecNodeId });
      byPredicate.set(r.predicate, list);
    }
    const parts = (id: string): ObservedElement => {
      const [layer, type] = id.split(".");
      return { layer, type };
    };
    for (const [predicate, triples] of [...byPredicate].sort(([a], [b]) => a.localeCompare(b))) {
      const via = new Set<string>();
      let inferred = 0;
      let seen = 0;
      for (const t of triples) {
        const [source, target] = [parts(t.source), parts(t.destination)];
        const verdict = this.relationship(source, predicate, target);
        if (verdict.observable) seen++;
        else if (verdict.inferredFromCall) inferred++;
        const key = `${t.source}|${predicate}|${t.destination}`;
        for (const { edge } of this.tripleCache.get(key) ?? []) via.add(edge);
      }
      rows.push({
        kind: "predicate",
        key: predicate,
        observable: seen > 0,
        via: [...via].sort(),
        ...(seen > 0
          ? {}
          : inferred > 0
            ? {
                inferredFromCall: true as const,
                reason: `a call only suggests ${predicate} (what the callee is for): listed for the agent to check in the code`,
              }
            : { reason: `the ${this.analyzer} edge mapping turns no code edge into ${predicate}` }),
      });
    }
    return rows;
  }

  private tableCache?: Map<string, ExtractionVisibilityRow>;

  /**
   * The visibility-table row for a key (`layer.type`, `layer.type#field`, or a predicate), or undefined.
   * Cards and verify notes cite its reason, so the words for what extraction can't see are the table's own (#2415).
   */
  row(key: string): ExtractionVisibilityRow | undefined {
    this.tableCache ??= new Map(this.visibilityTable().map((r) => [r.key, r]));
    return this.tableCache.get(key);
  }

  /** The table's reason a row says "no", or undefined when the row says yes or there is none. */
  reasonFor(key: string): string | undefined {
    const row = this.row(key);
    return row && !row.observable ? row.reason : undefined;
  }

  /** Element types extraction can produce at all (`layer.type`), sorted. */
  observableTypes(): string[] {
    return [...this.producers.keys()].sort();
  }

  /**
   * Whether extraction could produce this element. The second argument (the build's files) is
   * kept for callers and no longer read: a test case in any file is observable.
   */
  element(element: ObservedElement, _codeFiles: string[] = []): ObservabilityVerdict {
    const type = `${element.layer}.${element.type}`;
    if (NEVER_OBSERVABLE_LAYERS.has(element.layer)) {
      return { observable: false, reason: `extraction does not read intent (${element.layer}) from code` };
    }
    const producers = [...(this.producers.get(type) ?? []), ...(this.wildcardLayers.get(element.layer) ?? [])];
    if (producers.length === 0) {
      return { observable: false, reason: `the ${this.analyzer} mapping produces no ${type} elements` };
    }

    const locations = sourceLocations(element);
    const unlocated = isUnlocatedOperation(element, locations);
    const possible = producers.filter((p) => {
      if (p.file && locations.length > 0 && !locations.some((l) => p.file!.test(l.file))) return false;
      if (p.label === "Route" && (unlocated || isReExport(element, locations))) return false;
      return true;
    });
    if (possible.length === 0) {
      const routeOnly = producers.every((p) => p.label === "Route");
      return {
        observable: false,
        ...(routeOnly && unlocated ? { unlocated: true as const } : {}),
        reason: !routeOnly
          ? `no ${this.analyzer} rule producing ${type} applies to ${locations.map((l) => l.file).join(", ")}`
          : unlocated
            ? `extraction produces ${type} only from HTTP routes, and this one has no method, path or source reference to find ` +
              "it by. To make it verifiable, give it http_method and http_path (for a route), or sourceFile and sourceSymbol " +
              "(the handler that serves it)"
            : `extraction produces ${type} only from HTTP routes, and this one is a re-export from ${locations.map((l) => l.file).join(", ")} with no method and path`,
      };
    }
    return { observable: true };
  }

  /**
   * Whether extraction writes this field of an element of this type: the name and type, the
   * attributes the node mapping fills, and the code facts it reads (an operation's method and
   * path). Never the description, which comes from a docstring at most, or other attributes. For
   * an update of an element the model already has, never the name or type either: extraction names
   * what it adds and leaves an existing element's name alone (#2112).
   */
  field(element: ObservedElement, field: string): boolean {
    if (field === "name" || field === "type") return element.op !== "update";
    if (!field.startsWith("attributes.")) return false;
    return this.filled.get(`${element.layer}.${element.type}`)?.has(field.slice("attributes.".length)) ?? false;
  }

  /**
   * Whether some mapped code edge between these two elements becomes this relationship: by their
   * types, as extraction decides it, and by what the edge links (see EDGE_LABELS, EDGE_ENDPOINTS).
   */
  relationship(source: ObservedElement, predicate: string, target: ObservedElement): ObservabilityVerdict {
    const sourceType = `${source.layer}.${source.type}`;
    const targetType = `${target.layer}.${target.type}`;
    const key = `${sourceType}|${predicate}|${targetType}`;
    let edges = this.tripleCache.get(key);
    if (edges === undefined) {
      // Each producing edge, with the CBM edge's own ends: `inverted` when it runs target → source.
      edges = [];
      for (const m of this.edgeMappings) {
        for (const inverted of [false, true]) {
          const [from, to] = inverted ? [targetType, sourceType] : [sourceType, targetType];
          const r = relationshipFor(m, from, to, this.hasTriple);
          if (r && r.source === sourceType && r.destination === targetType && r.predicate === predicate) {
            edges.push({ edge: m.cbm_edge, inverted });
          }
        }
      }
      this.tripleCache.set(key, edges);
    }
    if (edges.length === 0) {
      return { observable: false, reason: `the ${this.analyzer} edge mapping turns no code edge into ${sourceType} ${predicate} ${targetType}` };
    }
    const possible = edges.filter(({ edge, inverted }) => {
      const ends = EDGE_ENDPOINTS[edge];
      const [cbmFrom, cbmTo] = inverted ? [target, source] : [source, target];
      return (!ends?.from || ends.from(cbmFrom)) && (!ends?.to || ends.to(cbmTo)) && (!ends?.pair || ends.pair(cbmFrom, cbmTo));
    });
    if (possible.length === 0) {
      return {
        observable: false,
        reason: edges.map(({ edge }) => `${edge} ${EDGE_ENDPOINTS[edge]?.why ?? "does not apply"}`).join("; "),
      };
    }
    // What a call only suggests (a call out of a service is read as the callee realizing it) is a
    // judgement about what the code is for: a link between two built elements that no such call
    // backs was never something extraction could have seen, so it is for the agent to check (#2076).
    if (possible.every(({ edge }) => CALL_EDGES.includes(edge) && this.callInferred.has(predicate))) {
      return {
        observable: false,
        inferredFromCall: true,
        reason:
          `extraction reads ${sourceType} ${predicate} ${targetType} only as a guess from a call (what the callee is for), and the build has ` +
          `no such call between the two: this link is a judgement of what the code is for, not something it could see. Read the code to confirm it, or unstage it`,
      };
    }
    return { observable: true };
  }
}

/**
 * A re-export, not a route: no method and path, sourced to a barrel file (a package entry), under a
 * name that isn't route-shaped. Without that evidence an operation may be a route (a handler symbol
 * such as `OwnerController.showVisits` names the code that serves it).
 */
function isReExport(element: ObservedElement, locations: Array<{ file: string; symbol?: string }>): boolean {
  const attrs = element.attributes ?? {};
  if (attrs.http_method || attrs.http_path || attrs.method || attrs.path) return false;
  if (locations.length === 0) return false;
  return locations.every((l) => BARREL_FILE.test(l.file) && !(l.symbol && ROUTE_SYMBOL.test(l.symbol)));
}

/**
 * An operation planned with nothing extraction could find it by: no method or path, and no source
 * reference (so no handler or route symbol either). Extraction finds operations only as routes, by
 * method and path or by the handler's file and symbol, so it can't show such a one either way.
 */
function isUnlocatedOperation(element: ObservedElement, locations: Array<{ file: string; symbol?: string }>): boolean {
  const attrs = element.attributes ?? {};
  if (attrs.http_method || attrs.http_path || attrs.method || attrs.path) return false;
  return locations.length === 0;
}

/** The coverage of an analyzer's bundled mapping, or null when it can't be read. */
export async function loadExtractionCoverage(analyzer: string): Promise<ExtractionCoverage | null> {
  try {
    const mapper = await MappingLoader.load(analyzer);
    const nodeMappings = mapper
      .getNodeLabels()
      .map((label) => mapper.getNodeMapping(label))
      .filter((m): m is AnalyzerNodeMapping => !!m);
    const edgeMappings = mapper
      .getEdgeTypes()
      .map((type) => mapper.getEdgeMapping(type))
      .filter((m): m is AnalyzerEdgeMapping => !!m);
    return new ExtractionCoverage({ analyzer, nodeMappings, edgeMappings, rules: tier0RulesFrom(mapper.getHeuristics()) });
  } catch {
    return null;
  }
}
