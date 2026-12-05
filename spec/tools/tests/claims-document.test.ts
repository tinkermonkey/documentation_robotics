/** DR's enrichment claims as a Context Studio claims file (#1608). */
import { describe, expect, it } from "bun:test";
import { claimCategories, claimsFileText, claimsToFile, type DrClaim } from "../src/lib/claims-document.js";
import type { NodeRecord, RelationshipRecord } from "../src/lib/spec-reader.js";

const node = (specNodeId: string, attributes: string[] = []): NodeRecord => ({
  specNodeId,
  layerId: specNodeId.split(".")[0],
  title: specNodeId,
  description: null,
  attributes: attributes.map((name) => ({ name, datatype: "string", description: null, required: false, allowedValues: null })),
});
const rel = (s: string, p: string, d: string): RelationshipRecord => ({ sourceSpecNodeId: s, predicate: p, destinationSpecNodeId: d, title: "", description: "d", cardinality: null, strength: null, evidence: [] });
const nodes = [node("api.callback", ["expression", "operationId"]), node("api.server"), node("data-model.entity")];
const relationships = [rel("api.callback", "uses", "api.server"), rel("api.server", "serves", "data-model.entity")];
const claim = (extra: Partial<DrClaim> = {}): DrClaim => ({ id: "node:api.callback#1", note_id: "node:api.callback", subject: "api.callback", text: "t", ...extra });

describe("claimsToFile", () => {
  it("writes the header and names entities as the spec bundle does", () => {
    const file = claimsToFile(
      [claim({ affected_ids: ["api.callback", "api.callback.operationId", "api.callback.uses.api.server", "api.server.serves.data-model.entity"], category_hint: "relationship_direction", proposed_change: "drop it" })],
      nodes,
      relationships,
    );
    expect(file.lines[0]).toEqual({ format: "context-studio-claims", version: 1, taxonomy: "dr_spec", source: "documentation-robotics" });
    expect(file.lines[1]).toEqual({
      key: "node:api.callback#1",
      note_ref: "node:api.callback",
      note_source: "maintainer",
      text: "t",
      subject: "api_callback",
      affected: ["api_callback", "api_callback.operation_id", "callback_uses_server", "server_serves_entity"],
      category_hint: "relationship_direction",
      proposed_change: "drop it",
    });
    expect(file.unresolved).toEqual([]);
  });

  it("keeps and lists a name that matches nothing, and a kept identifier wins", () => {
    const file = claimsToFile([claim({ affected_ids: ["api.callback.gone", "api.callback.uses.api.server"] })], nodes, relationships, {
      kept: { relationships: { "api.callback.uses.api.server": "kept_id" } },
    });
    expect(file.lines[1].affected).toEqual(["api.callback.gone", "kept_id"]);
    expect(file.unresolved).toEqual(["node:api.callback#1: api.callback.gone"]);
  });

  it("carries a verdict on the claim it judges and lists one that judges none", () => {
    const file = claimsToFile([claim()], nodes, relationships, {
      gold: [
        { claim_id: "node:api.callback#1", validity: "real_defect", category: "other", severity: 2, fix_scope: 1, rationale: "r", adjudicated_by: "gold" },
        { claim_id: "node:missing#1", validity: "out_of_scope", adjudicated_by: "gold" },
      ],
    });
    expect(file.lines[1].verdict).toEqual({ validity: "real_defect", adjudicated_by: "gold", category: "other", severity: 2, fix_scope: 1, rationale: "r" });
    expect(file.orphanVerdicts).toEqual(["node:missing#1"]);
  });

  it("is JSONL, one object per line", () => {
    const text = claimsFileText(claimsToFile([claim()], nodes, relationships));
    expect(text.trim().split("\n").map((l) => JSON.parse(l).format ?? JSON.parse(l).key)).toEqual(["context-studio-claims", "node:api.callback#1"]);
  });
});

describe("claimCategories", () => {
  it("is DR's triage vocabulary with when each applies", () => {
    const categories = claimCategories();
    expect(Object.keys(categories)).toContain("missing_attribute");
    expect(Object.values(categories).every((v) => v.length > 10)).toBe(true);
  });
});
