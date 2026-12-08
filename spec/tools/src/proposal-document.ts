/**
 * Read a decided Context Studio proposal document (`context-studio-proposal`, version 1, context-studio#1894)
 * as the changes cs-decisions-to-spec.ts lands, so the spec is landed from Context Studio's standard
 * proposal format and nothing DR-specific stays in Context Studio (#1605).
 *
 * The document names things in the taxonomy bundle's vocabulary. DR's side of that vocabulary:
 *
 *   scheme              a layer: `data_model` is the layer `data-model`
 *   class               a node type: `<scheme>_<type>`, so `api_asyncapidocument` is `api.asyncapidocument`
 *                       (a create carries the DR id in its `external_references` when it differs)
 *   property            a relationship type. Its identifier is shortened, so it is resolved by what it
 *                       links: the spec's relationship `<source>.<predicate>.<destination>` whose source
 *                       type, predicate and destination type make the identifier, or the one a bundle
 *                       names (`--bundle`). A create names its own ends, `predicate`, `domain` and `range`
 *   attribute           `<class>.<attribute>`; the identifier is snake_case and the spec's attribute name is
 *                       camelCase, so an existing attribute is found by its snake_case form and a new one is
 *                       named by converting the identifier (or by its DR reference, when it gives one)
 *   predicate           the predicate id
 *
 * Only operations a person decided count: `decision.status` "applied", read with the reviewer's `edits`
 * in place of the proposed `fields`. Anything else, and anything this tool does not land (a mapping or a
 * mapping rule: those have their own lifecycle, see mapping-context-studio.ts), is listed in `skipped`,
 * never dropped quietly.
 */
import { SpecState, type Json } from "./lib/spec-state.js";
import type { LayerChange } from "./lib/cs-layer-changes.js";
import type { AttributeChange, NodeChange } from "./lib/cs-node-changes.js";
import type { PredicateChange } from "./lib/cs-predicate-changes.js";
import type { SpecChange, SpecChanges } from "./cs-decisions-to-spec.js";

export const PROPOSAL_FORMAT = "context-studio-proposal";

export interface ProposalDocument {
  format: string;
  version?: number;
  proposal_id?: string;
  taxonomy?: string;
  title?: string;
  base_revision?: { repo?: string | null; commit?: string | null; spec_version?: string | null } | null;
  landed?: { revision?: { repo?: string | null; commit?: string | null; spec_version?: string | null } | null; landed_at?: string | null } | null;
  operations?: ProposalOperation[];
}

interface ProposalOperation {
  seq: number;
  op: "create" | "update" | "move" | "delete";
  kind: string;
  target?: string;
  fields?: Json;
  replacement?: string;
  rationale?: string;
  decision?: { status?: string; edits?: Json | null; result?: string; reason?: string; decided_at?: string | null; decided_by?: string | null; resolution?: { strategy?: string; replacement?: string } };
}

/** An optional bundle (the taxonomy's export): its DR references say which relationship type is which. */
export interface BundleLike {
  classes?: Array<{ identifier: string; external_references?: Array<{ source: string; identifier: string }> }>;
  properties?: Array<{ identifier: string; external_references?: Array<{ source: string; identifier: string }> }>;
}

export const isProposalDocument = (doc: unknown): doc is ProposalDocument => typeof doc === "object" && doc !== null && (doc as { format?: unknown }).format === PROPOSAL_FORMAT;

const snake = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
const camel = (identifier: string) => identifier.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
const layerOfScheme = (scheme: string) => scheme.replace(/_/g, "-");
const drRef = (fields: Json | undefined) => (fields?.external_references as Array<{ source: string; identifier: string }> | undefined)?.find((r) => r.source === "documentation_robotics")?.identifier;

function cardinalityWord(c: { max_per_source?: number | null; max_per_target?: number | null } | undefined): string | undefined {
  if (!c) return undefined;
  const sourceOne = c.max_per_source === 1;
  const targetOne = c.max_per_target === 1;
  return sourceOne ? (targetOne ? "one-to-one" : "one-to-many") : targetOne ? "many-to-one" : "many-to-many";
}

/**
 * Translate a decided proposal document into the changes cs-decisions-to-spec.ts plans, resolving names
 * against the spec on disk (and `bundle`, when given). Operations that can't be resolved or aren't landed
 * go in `skipped` with the reason; nothing is guessed.
 */
export function proposalToSpecChanges(doc: ProposalDocument, spec: string, bundle?: BundleLike): SpecChanges {
  if (!isProposalDocument(doc)) throw new Error(`not a ${PROPOSAL_FORMAT} document (format ${JSON.stringify((doc as { format?: unknown }).format)})`);
  const state = new SpecState(spec);
  const nodeIds = [...state.nodeFiles.keys()];
  const layers = [...new Set(nodeIds.map((n) => n.split(".")[0]))].sort((a, b) => b.length - a.length);
  const out: SpecChanges = {
    format: "cs-dr-spec-changes/1",
    proposal_id: doc.proposal_id ?? "unknown",
    title: doc.title,
    source_revision: doc.base_revision ?? null,
    landed: doc.landed?.revision ? { ...doc.landed.revision, landed_at: doc.landed.landed_at ?? null } : null,
    changes: [],
    node_changes: [],
    attribute_changes: [],
    predicate_changes: [],
    layer_changes: [],
    skipped: [],
  };
  const skip = (op: ProposalOperation, why: string) => out.skipped!.push({ seq: op.seq, kind: op.kind, op: op.op, target: op.target ?? op.fields?.identifier ?? null, why });

  const bundleNode = new Map<string, string>();
  for (const c of bundle?.classes ?? []) {
    const ref = c.external_references?.find((r) => r.source === "documentation_robotics")?.identifier;
    if (ref) bundleNode.set(c.identifier, ref);
  }
  const bundleRel = new Map<string, string>();
  for (const p of bundle?.properties ?? []) {
    const ref = p.external_references?.find((r) => r.source === "documentation_robotics")?.identifier;
    if (ref) bundleRel.set(p.identifier, ref);
  }

  /** A class identifier as a spec node id: the bundle's reference, else `<layer>.<type>` by the layer it starts with. */
  const nodeOf = (identifier: string, fields?: Json): string | null => {
    const named = drRef(fields) ?? bundleNode.get(identifier);
    if (named) return named;
    for (const layer of layers) {
      const prefix = `${layer.replace(/-/g, "_")}_`;
      if (identifier.startsWith(prefix) && identifier.length > prefix.length) return `${layer}.${identifier.slice(prefix.length)}`;
    }
    return null;
  };
  const nodeOfScheme = (scheme: string | undefined, identifier: string, fields?: Json): string | null => {
    const named = drRef(fields);
    if (named) return named;
    if (scheme && identifier.startsWith(`${scheme}_`)) return `${layerOfScheme(scheme)}.${identifier.slice(scheme.length + 1)}`;
    return nodeOf(identifier);
  };
  /** The spec relationship id whose ends and predicate make `identifier`: `<source type>_<predicate>_<destination type>`. */
  const relOf = (identifier: string): string | { problem: string } => {
    const viaBundle = bundleRel.get(identifier);
    if (viaBundle) return viaBundle;
    // ids are `<layer>.<type>.<predicate>.<layer>.<type>`
    const by = [...state.relFiles.keys()].filter((id) => {
      const x = id.split(".");
      return x.length === 5 && `${x[1]}_${x[2]}_${x[4]}`.replace(/-/g, "_") === identifier;
    });
    if (by.length === 1) return by[0];
    return { problem: by.length ? `${by.length} relationships in the spec make the identifier ${identifier} (${by.join(", ")}); pass --bundle` : `no relationship in the spec makes the identifier ${identifier}; pass --bundle, or check the spec is current` };
  };
  /** The spec's attribute name for a snake_case identifier on a node, when it has one. */
  const attributeOf = (node: string, identifier: string, fields?: Json): string => {
    const named = drRef(fields);
    if (named) return named;
    const file = state.nodeFiles.get(node);
    const names = file ? Object.keys(state.read(file).properties?.attributes?.properties ?? {}) : [];
    return names.find((n) => snake(n) === identifier) ?? camel(identifier);
  };

  for (const op of [...(doc.operations ?? [])].sort((a, b) => a.seq - b.seq)) {
    const status = op.decision?.status;
    if (status !== "applied") {
      skip(op, status ? `not applied (${status}${op.decision?.reason ? `: ${op.decision.reason}` : ""})` : "no decision: the proposal is not decided");
      continue;
    }
    const f: Json = { ...(op.fields ?? {}), ...(op.decision?.edits ?? {}) };
    const common = { seq: op.seq, op_id: `${doc.proposal_id ?? "p"}:${op.seq}`, decided_at: op.decision?.decided_at ?? null, decided_by: op.decision?.decided_by ?? null };

    if (op.kind === "class") {
      const target = op.target;
      if (op.op === "create") {
        const id = nodeOfScheme(f.scheme, f.identifier, f);
        if (!id) {
          skip(op, `cannot tell the node id of class ${f.identifier}: give it a documentation_robotics reference`);
          continue;
        }
        const set: Json = { title: f.title, description: f.description };
        if (f.standard_reference !== undefined) set.standard = f.standard_reference;
        if (f.evidence_signals !== undefined) set.evidence = f.evidence_signals;
        if (f.distinguish_from !== undefined) set.distinguish = distinguish(f.distinguish_from, nodeOf);
        out.node_changes!.push({ ...common, op: "create", spec_node_id: id, layer_id: id.split(".")[0], identifier: f.identifier, set } as NodeChange);
        continue;
      }
      const id = target ? nodeOf(target) : null;
      if (!id || !nodeIds.includes(id)) {
        if (!(op.op === "update" && id && out.node_changes!.some((c) => c.spec_node_id === id))) {
          skip(op, `class ${target} is not a node type in the spec`);
          continue;
        }
      }
      if (op.op === "delete") {
        const rep = op.decision?.resolution?.replacement ?? op.replacement;
        out.node_changes!.push({ ...common, op: "delete", spec_node_id: id!, layer_id: id!.split(".")[0], identifier: target, replacement_spec_node_id: rep ? nodeOf(rep) : null } as NodeChange);
      } else if (op.op === "move") {
        const to = f.scheme ? `${layerOfScheme(f.scheme)}.${id!.split(".")[1]}` : id!;
        if (f.parent) {
          skip(op, "a change of parent class has no place in the spec");
          continue;
        }
        out.node_changes!.push({ ...common, op: "move", spec_node_id: to, previous_spec_node_id: id!, layer_id: to.split(".")[0], identifier: target } as NodeChange);
      } else {
        const set: Json = {};
        for (const k of ["title", "description"]) if (f[k] !== undefined) set[k] = f[k];
        if (f.standard_reference !== undefined) set.standard = f.standard_reference;
        if (f.evidence_signals !== undefined) set.evidence = f.evidence_signals;
        if (f.distinguish_from !== undefined) set.distinguish = distinguish(f.distinguish_from, nodeOf);
        out.node_changes!.push({ ...common, op: "update", spec_node_id: id!, layer_id: id!.split(".")[0], identifier: target, set } as NodeChange);
      }
    } else if (op.kind === "attribute") {
      const owner = (op.op === "create" ? f.class ?? op.target?.split(".")[0] : op.target?.split(".")[0]) as string | undefined;
      const attr = (op.op === "create" ? f.identifier : op.target?.split(".").slice(1).join(".")) as string | undefined;
      if (!owner || !attr) {
        skip(op, "the attribute's owner or name is missing");
        continue;
      }
      if (f.property && op.op === "create") {
        skip(op, "an attribute of a relationship type has no place in the spec");
        continue;
      }
      const node = nodeOf(owner);
      if (!node || (!nodeIds.includes(node) && !out.node_changes!.some((c) => c.spec_node_id === node))) {
        skip(op, `${owner} is not a node type in the spec (an attribute of a relationship type has no place there)`);
        continue;
      }
      const set: Json = {};
      if (f.datatype !== undefined) set.datatype = f.datatype;
      if (f.required !== undefined) set.is_required = f.required;
      if (f.allowed_values !== undefined) set.allowed_values = f.allowed_values;
      if (f.description !== undefined) set.description = f.description;
      if (f.default !== undefined) set.default = f.default;
      out.attribute_changes!.push({ ...common, op: op.op as "create" | "update" | "delete", spec_node_id: node, attribute: attributeOf(node, attr, f), identifier: attr, set } as AttributeChange);
    } else if (op.kind === "property") {
      if (op.op === "create") {
        const source = nodeOf(f.domain);
        const destination = nodeOf(f.range);
        if (!source || !destination || !f.predicate) {
          skip(op, `cannot tell the ends of relationship type ${f.identifier}`);
          continue;
        }
        const id = `${source}.${f.predicate}.${destination}`;
        const set: Json = { description: f.description };
        const card = cardinalityWord(f.cardinality);
        if (card) set.cardinality = card;
        out.changes.push({ ...common, op: "create", relationship_id: id, identifier: f.identifier, predicate: f.predicate, source_spec_node_id: source, destination_spec_node_id: destination, set } as SpecChange);
        continue;
      }
      const resolved = relOf(op.target!);
      if (typeof resolved !== "string") {
        skip(op, resolved.problem);
        continue;
      }
      const x = resolved.split(".");
      const source = `${x[0]}.${x[1]}`;
      const destination = `${x[3]}.${x[4]}`;
      const set: Json = {};
      if (f.description !== undefined) set.description = f.description;
      const card = f.cardinality ? cardinalityWord({ max_per_source: f.cardinality.max_per_source, max_per_target: f.cardinality.max_per_target }) : undefined;
      if (card) set.cardinality = card;
      if (op.op === "delete") {
        const rep = op.decision?.resolution?.replacement ?? op.replacement;
        const repId = rep ? relOf(rep) : undefined;
        out.changes.push({ ...common, op: "delete", relationship_id: resolved, identifier: op.target, predicate: x[2], source_spec_node_id: source, destination_spec_node_id: destination, set: {}, ...(typeof repId === "string" ? { replacement_relationship_id: repId } : {}) } as SpecChange);
      } else if (op.op === "update") {
        out.changes.push({ ...common, op: "update", relationship_id: resolved, identifier: op.target, predicate: x[2], source_spec_node_id: source, destination_spec_node_id: destination, set } as SpecChange);
      } else skip(op, "moving a relationship type has no meaning in the spec");
    } else if (op.kind === "predicate") {
      const target = op.op === "create" ? f.identifier : op.target;
      const set: Json = {};
      for (const k of ["description", "inverse", "category", "archimate_alignment", "semantics"]) if (f[k] !== undefined) set[k] = f[k];
      const meta = (f.external_references as Array<{ source: string; metadata?: Json }> | undefined)?.find((r) => r.source === "documentation_robotics")?.metadata;
      for (const k of ["inverse", "category", "archimate_alignment", "semantics"]) if (meta?.[k] !== undefined && set[k] === undefined) set[k] = meta[k];
      if (op.op === "delete" || op.op === "move") {
        skip(op, "the predicate catalog has no way to remove or move a predicate here");
        continue;
      }
      out.predicate_changes!.push({ ...common, op: op.op as "create" | "update", predicate: target, set } as PredicateChange);
    } else if (op.kind === "scheme") {
      if (op.op !== "update" || !op.target) {
        skip(op, `a scheme ${op.op} is not landed: layers are added by a spec release`);
        continue;
      }
      if (f.description === undefined) {
        skip(op, "only a scheme's description is landed");
        continue;
      }
      out.layer_changes!.push({ ...common, op: "update", layer_id: layerOfScheme(op.target), set: { description: f.description } } as LayerChange);
    } else if (op.kind === "mapping" || op.kind === "mapping_rule") {
      skip(op, "mappings have their own lifecycle: land them with mapping-context-studio.ts from-bundle");
    } else skip(op, `a ${op.kind} is not part of the spec`);
  }
  return out;
}

/** `[{class, when}]` (a document's own key; `class_id` too) as the spec's node id -> when map. */
function distinguish(list: Array<{ class?: string; class_id?: string; when: string }> | null, nodeOf: (identifier: string) => string | null): Record<string, string> | null {
  if (!list) return null;
  const out: Record<string, string> = {};
  for (const entry of list) {
    const id = entry.class ?? entry.class_id;
    if (!id) throw new Error(`a distinguish_from entry names no class: ${JSON.stringify(entry)}`);
    out[nodeOf(id) ?? id] = entry.when;
  }
  return out;
}
