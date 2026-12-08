import { describe, expect, it } from "bun:test";
import * as path from "path";
import { planSpecChanges } from "../src/cs-decisions-to-spec.js";
import { isProposalDocument, proposalToSpecChanges, type ProposalDocument } from "../src/proposal-document.js";

const spec = path.resolve(import.meta.dir, "..", "..");
const applied = (extra: object = {}) => ({ status: "applied", decided_at: "2026-12-04T10:00:00Z", decided_by: "austin", ...extra });
const doc = (operations: ProposalDocument["operations"]): ProposalDocument => ({ format: "context-studio-proposal", version: 1, proposal_id: "p-1", taxonomy: "dr_spec", title: "t", base_revision: null, operations });

describe("proposalToSpecChanges", () => {
  it("recognises the format", () => {
    expect(isProposalDocument(doc([]))).toBe(true);
    expect(isProposalDocument({ format: "cs-dr-spec-changes/1" })).toBe(false);
  });

  it("reads a class, an attribute, a relationship type and a layer description against the spec on disk", () => {
    const changes = proposalToSpecChanges(
      doc([
        { seq: 1, op: "update", kind: "class", target: "api_asyncapidocument", fields: { description: "A message-based API surface." }, decision: applied() },
        { seq: 2, op: "update", kind: "attribute", target: "api_asyncapidocument.protocol", fields: { description: "The named protocol." }, decision: applied() },
        { seq: 3, op: "create", kind: "attribute", fields: { class: "api_channel", identifier: "message_ordering", datatype: "string", description: "Ordering." }, decision: applied() },
        { seq: 4, op: "update", kind: "property", target: "accesscondition_constrains_permission", fields: { description: "Applies only while the condition holds." }, decision: applied() },
        { seq: 5, op: "update", kind: "scheme", target: "api", fields: { description: "New layer text." }, decision: applied() },
      ]),
      spec,
    );
    expect(changes.skipped).toEqual([]);
    expect(changes.node_changes?.[0]).toMatchObject({ op: "update", spec_node_id: "api.asyncapidocument", set: { description: "A message-based API surface." } });
    expect(changes.attribute_changes?.[0]).toMatchObject({ spec_node_id: "api.asyncapidocument", attribute: "protocol" });
    // a new attribute is named from its identifier: no DR reference is asked for (#1702)
    expect(changes.attribute_changes?.[1]).toMatchObject({ op: "create", spec_node_id: "api.channel", attribute: "messageOrdering", set: { datatype: "string" } });
    expect(changes.changes[0]).toMatchObject({ op: "update", relationship_id: "security.accesscondition.constrains.security.permission", source_spec_node_id: "security.accesscondition", destination_spec_node_id: "security.permission" });
    expect(changes.layer_changes?.[0]).toMatchObject({ layer_id: "api", set: { description: "New layer text." } });
  });

  it("reads distinguish_from as the document names it, by class", () => {
    const changes = proposalToSpecChanges(
      doc([{ seq: 1, op: "update", kind: "class", target: "api_channel", fields: { distinguish_from: [{ class: "api_operation", when: "the element is an HTTP method" }] }, decision: applied() }]),
      spec,
    );
    expect(changes.node_changes?.[0].set?.distinguish).toEqual({ "api.operation": "the element is an HTTP method" });
  });

  it("plans the translated changes with the landing planner", () => {
    const changes = proposalToSpecChanges(doc([{ seq: 1, op: "update", kind: "attribute", target: "api_asyncapidocument.protocol", fields: { description: "The named protocol." }, decision: applied() }]), spec);
    const plan = planSpecChanges(changes, spec);
    expect(plan.writes.length).toBe(1);
  });

  it("uses the reviewer's edits in place of the proposed fields", () => {
    const changes = proposalToSpecChanges(doc([{ seq: 1, op: "update", kind: "class", target: "api_channel", fields: { description: "proposed" }, decision: applied({ edits: { description: "edited" } }) }]), spec);
    expect(changes.node_changes?.[0].set?.description).toBe("edited");
  });

  it("lists what was not decided, not landed, or cannot be placed, instead of dropping it", () => {
    const changes = proposalToSpecChanges(
      doc([
        { seq: 1, op: "update", kind: "class", target: "api_channel", fields: { description: "x" }, decision: { status: "rejected", reason: "no" } },
        { seq: 2, op: "update", kind: "class", target: "api_channel", fields: { description: "x" } },
        { seq: 3, op: "update", kind: "mapping_rule", target: "c4/element.product-persona", fields: {}, decision: applied() },
        { seq: 4, op: "update", kind: "class", target: "nonsense_thing", fields: { description: "x" }, decision: applied() },
        { seq: 5, op: "update", kind: "property", target: "nothing_links_nothing", fields: { description: "x" }, decision: applied() },
      ]),
      spec,
    );
    expect(changes.node_changes).toEqual([]);
    expect(changes.skipped?.map((s) => s.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(String(changes.skipped?.[2].why)).toContain("mapping-context-studio");
  });

  it("converts a relationship type's cardinality and ends when one is created", () => {
    const changes = proposalToSpecChanges(
      doc([{ seq: 1, op: "create", kind: "property", fields: { identifier: "persona_serves_feature", predicate: "serves", domain: "product_persona", range: "product_feature", description: "d", cardinality: { min_per_source: 0, max_per_source: 1, max_per_target: null } }, decision: applied() }]),
      spec,
    );
    expect(changes.changes[0]).toMatchObject({ op: "create", relationship_id: "product.persona.serves.product.feature", set: { cardinality: "one-to-many" } });
  });
});

describe("rollback", () => {
  it("returns tracked files to HEAD and deletes new ones", async () => {
    const { rollback } = await import("../src/cs-decisions-to-spec.js");
    const { mkdtempSync, writeFileSync, readFileSync, existsSync } = await import("fs");
    const { spawnSync } = await import("child_process");
    const repo = mkdtempSync("/tmp/spec-tools-rollback-");
    const run = (...a: string[]) => spawnSync("git", a, { cwd: repo });
    run("init", "-q");
    run("config", "user.email", "t@example.com");
    run("config", "user.name", "t");
    writeFileSync(path.join(repo, "old.json"), "before");
    run("add", ".");
    run("commit", "-q", "-m", "init");
    writeFileSync(path.join(repo, "old.json"), "after");
    writeFileSync(path.join(repo, "new.json"), "new");
    rollback(repo, ["old.json", "new.json"]);
    expect(readFileSync(path.join(repo, "old.json"), "utf8")).toBe("before");
    expect(existsSync(path.join(repo, "new.json"))).toBe(false);
  });
});
