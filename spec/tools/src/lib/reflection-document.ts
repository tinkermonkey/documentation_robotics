/**
 * A reflection plan (`dr-reflection-plan/1`, written by cli/scripts/spec-enrich/proposal-export.ts) as a
 * Context Studio proposal document (`context-studio-proposal`, version 1), and a decided document read
 * back as the decisions proposal-import.ts takes (#1606). Context Studio holds nothing DR-specific, so
 * the translation is here: relationship types are named by their bundle identifier, element types by
 * their class identifier, and a decision by the document's `decision` block.
 */
import { DR_SOURCE, DR_TAXONOMY_IDENTIFIER, fullIdentifier, relationshipIdentifiers, slugifySpecNodeId, type Json, type NodeRecord, type RelationshipRecord } from "./spec-reader.js";
import type { KeptIdentifiers } from "./spec-bundle.js";

export const REFLECTION_PLAN_FORMAT = "dr-reflection-plan/1";

interface PlanOperation {
  seq: number;
  op: "create" | "update" | "delete";
  target_id: string | null;
  fields: Json;
  replacement: string | null;
  rationale: string;
  evidence: Json[];
  probability: number | null;
}

export interface ReflectionPlan {
  format: string;
  title: string;
  rationale: string;
  source_detail?: string;
  source_revision?: { repo?: string | null; commit?: string | null; spec_version?: string | null };
  predicate_retirements?: Array<{ from: string; to: string; note: string }>;
  operations: PlanOperation[];
}

export interface Translation {
  document: Json;
  /** Operations that name a relationship type or element type the spec does not have, with why. They are left out of the document. */
  skipped: string[];
  /** The plan's seq of each document operation, in document order: the join key for decisions coming back. */
  planSeqs: number[];
}

const triple = (id: string) => {
  const p = id.split(".");
  return { source: `${p[0]}.${p[1]}`, predicate: p[2], destination: `${p[3]}.${p[4]}` };
};

/**
 * Identifiers of the catalog's relationship types, and of the ones the plan creates, so a delete can
 * name a replacement an earlier create makes. Existing identifiers are the ones the bundle gives them.
 */
function identifierOf(catalog: RelationshipRecord[], creates: string[], kept: KeptIdentifiers): (id: string) => string | undefined {
  const synthetic: RelationshipRecord[] = creates
    .filter((id) => !catalog.some((r) => fullIdentifier(r) === id))
    .map((id) => {
      const t = triple(id);
      return { sourceSpecNodeId: t.source, destinationSpecNodeId: t.destination, predicate: t.predicate, title: "", description: null, cardinality: null, strength: null, evidence: [] };
    });
  const computed = relationshipIdentifiers([...catalog, ...synthetic]);
  return (id) => kept.relationships?.[id] ?? computed.get(id);
}

export function planToProposalDocument(plan: ReflectionPlan, catalog: RelationshipRecord[], nodes: NodeRecord[], kept: KeptIdentifiers = {}): Translation {
  if (plan.format !== REFLECTION_PLAN_FORMAT) throw new Error(`Not a reflection plan: format is '${plan.format}', expected '${REFLECTION_PLAN_FORMAT}'`);
  const nodeIds = new Set(nodes.map((n) => n.specNodeId));
  const have = new Set(catalog.map(fullIdentifier));
  const creates = plan.operations.filter((o) => o.op === "create").map((o) => String(o.fields.relationship_id));
  const identifier = identifierOf(catalog, creates, kept);
  const skipped: string[] = [];
  const operations: Json[] = [];
  const made = new Set<string>();
  const planSeqs: number[] = [];
  const add = (op: Json, seq: number | null) => {
    operations.push(op);
    if (seq !== null) planSeqs.push(seq);
  };

  // Where the plan moves a type to, in class identifiers (a document names classes, not node ids)
  const ends = (fields: Json) => ({
    ...(fields.predicate !== undefined ? { predicate: fields.predicate } : {}),
    ...(fields.source_spec_node_id !== undefined ? { domain: slugifySpecNodeId(fields.source_spec_node_id) } : {}),
    ...(fields.destination_spec_node_id !== undefined ? { range: slugifySpecNodeId(fields.destination_spec_node_id) } : {}),
  });
  const unknownNode = (fields: Json) => [fields.source_spec_node_id, fields.destination_spec_node_id].find((id) => id !== undefined && !nodeIds.has(id));

  for (const o of plan.operations) {
    const base = { rationale: o.rationale, ...(o.evidence?.length ? { evidence: o.evidence } : {}), ...(o.probability !== null && o.probability !== undefined ? { probability: o.probability } : {}) };
    const label = `seq ${o.seq} ${o.op} ${o.target_id ?? o.fields.relationship_id}`;
    const bad = unknownNode(o.fields);
    if (bad) {
      skipped.push(`${label}: node type '${bad}' is not in the spec`);
      continue;
    }
    if (o.op === "create") {
      const id = String(o.fields.relationship_id);
      if (have.has(id)) {
        skipped.push(`${label}: the spec already has it`);
        continue;
      }
      made.add(id);
      add({
        op: "create",
        kind: "property",
        fields: {
          identifier: identifier(id),
          title: o.fields.title,
          ...(o.fields.description ? { description: o.fields.description } : {}),
          ...ends(o.fields),
          cardinality: { min_per_source: 0, max_per_source: null, max_per_target: null },
          external_references: [{ source: DR_SOURCE, identifier: id }],
        },
        ...base,
      }, o.seq);
      continue;
    }
    if (!have.has(o.target_id!)) {
      skipped.push(`${label}: the spec has no such relationship type`);
      continue;
    }
    if (o.op === "update") {
      const { title, description } = o.fields;
      add({ op: "update", kind: "property", target: identifier(o.target_id!), fields: { ...ends(o.fields), ...(title ? { title } : {}), ...(description !== undefined ? { description } : {}) }, ...base }, o.seq);
      continue;
    }
    const replacement = o.replacement && (have.has(o.replacement) || made.has(o.replacement)) ? identifier(o.replacement) : undefined;
    if (o.replacement && !replacement) skipped.push(`${label}: its replacement ${o.replacement} is neither in the spec nor made earlier in the plan, so the delete names none`);
    add({ op: "delete", kind: "property", target: identifier(o.target_id!), ...(replacement ? { replacement } : {}), ...base }, o.seq);
  }
  for (const r of plan.predicate_retirements ?? []) {
    add({ op: "delete", kind: "predicate", target: r.from, replacement: r.to, rationale: r.note }, null);
  }
  operations.forEach((o, i) => (o.seq = i + 1));
  const rev = plan.source_revision;
  return {
    document: {
      format: "context-studio-proposal",
      version: 1,
      taxonomy: DR_TAXONOMY_IDENTIFIER,
      title: plan.title,
      rationale: plan.rationale,
      source_detail: plan.source_detail ?? "documentation_robotics spec/tools reflection plan",
      base_revision: rev ? { repo: rev.repo ?? null, commit: rev.commit ?? null, spec_version: rev.spec_version ?? null } : null,
      operations,
    },
    skipped,
    planSeqs,
  };
}

export interface Decision {
  seq: number;
  status: "applied" | "rejected" | "failed" | "pending";
  fields?: { predicate?: string; source_spec_node_id?: string; destination_spec_node_id?: string } | null;
  reason?: string | null;
}

/**
 * A decided document as the decisions proposal-import.ts reads: seq, status, the reviewer's edits in DR's
 * vocabulary (class identifiers back to node type ids) and the reason. `seqMap` gives each document
 * operation's seq in the plan the document was made from, as `Translation.planSeqs` lists them; a
 * document operation past that list (a predicate retirement) keeps its own seq.
 */
export function documentToDecisions(document: Json, nodes: NodeRecord[], planSeqs: number[]): Decision[] {
  const bySlug = new Map(nodes.map((n) => [slugifySpecNodeId(n.specNodeId), n.specNodeId]));
  const status = (s: unknown): Decision["status"] => (s === "applied" || s === "rejected" || s === "failed" ? s : "pending");
  return (document.operations ?? []).map((o: Json, i: number) => {
    const edits: Json | null = o.decision?.edits ?? null;
    const fields: NonNullable<Decision["fields"]> = {};
    if (edits?.predicate !== undefined) fields.predicate = edits.predicate;
    if (edits?.domain !== undefined) fields.source_spec_node_id = bySlug.get(edits.domain) ?? edits.domain;
    if (edits?.range !== undefined) fields.destination_spec_node_id = bySlug.get(edits.range) ?? edits.range;
    return { seq: planSeqs[i] ?? o.seq, status: status(o.decision?.status), fields: Object.keys(fields).length ? fields : null, reason: o.decision?.reason ?? null };
  });
}
