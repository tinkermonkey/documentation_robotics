/** A reflection plan as a Context Studio proposal document, and its reviewed document as decisions (#1606). */
import { describe, expect, it } from "bun:test";
import { documentToDecisions, planToProposalDocument, type ReflectionPlan } from "../src/lib/reflection-document.js";
import type { NodeRecord, RelationshipRecord } from "../src/lib/spec-reader.js";

const node = (specNodeId: string): NodeRecord => ({ specNodeId, layerId: specNodeId.split(".")[0], title: specNodeId, description: null, attributes: [] });
const rel = (s: string, p: string, d: string): RelationshipRecord => ({ sourceSpecNodeId: s, predicate: p, destinationSpecNodeId: d, title: "", description: "d", cardinality: null, strength: null, evidence: [] });
const nodes = ["api.mediatype", "api.encoding", "api.info", "api.license"].map(node);
const catalog = [rel("api.mediatype", "aggregates", "api.encoding"), rel("api.mediatype", "composes", "api.encoding"), rel("api.info", "aggregates", "api.license")];

const plan = (operations: any[], extra: object = {}): ReflectionPlan => ({ format: "dr-reflection-plan/1", title: "T", rationale: "R", operations, ...extra });
const op = (o: object) => ({ fields: {}, replacement: null, rationale: "why", evidence: [{ quote: "q", claim_id: "c1" }], probability: 0.8, target_id: null, ...o }) as any;

describe("planToProposalDocument", () => {
  it("names relationship types by identifier and end types by class", () => {
    const { document, skipped, planSeqs } = planToProposalDocument(
      plan([
        op({ seq: 1, op: "delete", target_id: "api.mediatype.aggregates.api.encoding", replacement: "api.mediatype.composes.api.encoding" }),
        op({ seq: 2, op: "update", target_id: "api.info.aggregates.api.license", fields: { predicate: "composes", title: "api.info composes api.license", description: "x" } }),
        op({ seq: 3, op: "create", fields: { relationship_id: "api.license.serves.api.info", predicate: "serves", source_spec_node_id: "api.license", destination_spec_node_id: "api.info", title: "api.license serves api.info" } }),
      ]),
      catalog,
      nodes,
    );
    expect(skipped).toEqual([]);
    expect(planSeqs).toEqual([1, 2, 3]);
    expect(document.format).toBe("context-studio-proposal");
    expect(document.taxonomy).toBe("dr_spec");
    const [del, upd, create] = document.operations;
    expect(del).toMatchObject({ seq: 1, op: "delete", kind: "property", target: "mediatype_aggregates_encoding", replacement: "mediatype_composes_encoding", probability: 0.8 });
    expect(upd).toMatchObject({ op: "update", target: "info_aggregates_license", fields: { predicate: "composes", title: "api.info composes api.license" } });
    expect(create.fields).toMatchObject({ identifier: "license_serves_info", predicate: "serves", domain: "api_license", range: "api_info", external_references: [{ source: "documentation_robotics", identifier: "api.license.serves.api.info" }] });
  });

  it("lets a delete name the replacement an earlier create makes", () => {
    const { document } = planToProposalDocument(
      plan([
        op({ seq: 1, op: "create", fields: { relationship_id: "api.license.serves.api.info", predicate: "serves", source_spec_node_id: "api.license", destination_spec_node_id: "api.info", title: "t" } }),
        op({ seq: 2, op: "delete", target_id: "api.info.aggregates.api.license", replacement: "api.license.serves.api.info" }),
      ]),
      catalog,
      nodes,
    );
    expect(document.operations[1].replacement).toBe("license_serves_info");
  });

  it("lists what it leaves out, and keeps predicate retirements", () => {
    const { document, skipped } = planToProposalDocument(
      plan([op({ seq: 1, op: "delete", target_id: "api.gone.uses.api.info" }), op({ seq: 2, op: "update", target_id: "api.info.aggregates.api.license", fields: { source_spec_node_id: "api.nope" } })], { predicate_retirements: [{ from: "old", to: "new", note: "n" }] }),
      catalog,
      nodes,
    );
    expect(skipped).toHaveLength(2);
    expect(document.operations).toHaveLength(1);
    expect(document.operations[0]).toMatchObject({ kind: "predicate", op: "delete", target: "old", replacement: "new" });
  });

  it("refuses another format", () => {
    expect(() => planToProposalDocument({ ...plan([]), format: "x" }, catalog, nodes)).toThrow("Not a reflection plan");
  });
});

describe("documentToDecisions", () => {
  it("reads status, reason and edits back in DR's vocabulary, by the plan's seq", () => {
    const doc = {
      operations: [
        { seq: 1, decision: { status: "applied", edits: { predicate: "composes", domain: "api_info", range: "api_license" }, reason: "ok" } },
        { seq: 2, decision: { status: "rejected", reason: "no" } },
        { seq: 3, decision: { status: "pending" } },
      ],
    };
    expect(documentToDecisions(doc, nodes, [4, 7, 9])).toEqual([
      { seq: 4, status: "applied", fields: { predicate: "composes", source_spec_node_id: "api.info", destination_spec_node_id: "api.license" }, reason: "ok" },
      { seq: 7, status: "rejected", fields: null, reason: "no" },
      { seq: 9, status: "pending", fields: null, reason: null },
    ]);
  });
});
