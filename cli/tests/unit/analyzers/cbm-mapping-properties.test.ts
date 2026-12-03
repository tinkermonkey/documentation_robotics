/**
 * The cbm node mapping's `evidence_fields` must name only properties codebase-memory-mcp (CBM)
 * actually sets on that label. Before #1598 they named `fan_in`, `visibility`, `interfaces` and
 * others CBM never writes, so the fields were always empty. The vocabulary is recorded from
 * `get_graph_schema` with diagnostics: "full" in tests/fixtures/cbm-0.12.1/graph-schema.properties.json.
 */
import { describe, it, expect } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import { CARD_LABELS } from "@/analyzers/cards/build";

const vocabulary = JSON.parse(readFileSync(resolve(import.meta.dir, "../../fixtures/cbm-0.12.1/graph-schema.properties.json"), "utf-8")) as {
  nodes: Record<string, string[]>;
};
const nodeMapping = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../../spec/analyzers/cbm/node-mapping.json"), "utf-8")) as {
  mappings: Array<{ cbm_label: string; evidence_fields?: Record<string, { from: string }> }>;
};

describe("a label the node mapping hints at gets cards", () => {
  it("builds Channel cards, so EMITS has an event to point at", () => {
    expect(CARD_LABELS).toContain("Channel");
    expect(nodeMapping.mappings.some((m) => m.cbm_label === "Channel")).toBe(true);
  });
});

describe("cbm node mapping evidence_fields", () => {
  for (const m of nodeMapping.mappings.filter((x) => x.evidence_fields)) {
    it(`${m.cbm_label} names only properties CBM sets`, () => {
      const set = new Set(vocabulary.nodes[m.cbm_label] ?? []);
      expect(set.size).toBeGreaterThan(0);
      for (const [field, { from }] of Object.entries(m.evidence_fields!)) {
        expect(from).toBe(field);
        expect(set.has(from)).toBe(true);
      }
    });
  }
});
