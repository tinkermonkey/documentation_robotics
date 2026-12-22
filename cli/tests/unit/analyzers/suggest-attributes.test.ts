/**
 * Tier 0 suggests a softwareType on the needs-attributes card for system software (#1179). It is a
 * suggestion on the card, never set on the element: the agent decides.
 */
import { describe, it, expect } from "bun:test";
import { suggestAttributes, needsAttributesCard, type PlannedElement } from "@/analyzers/extraction-plan";
import type { ExtractedSymbol } from "@/analyzers/cards/extract";

function symbol(label: string, name: string, file: string | null = null): ExtractedSymbol {
  return {
    qualifiedName: name,
    card: { id: `${file ?? ""}#${name}`, name, label, file_path: file, qualified_name: name, start_line: null, end_line: null },
    facts: { decorators: [], decorator_names: [], file_importers: 0, methods: 0, usage_files: 0 },
    tier0: null,
  } as unknown as ExtractedSymbol;
}

describe("suggestAttributes for technology.systemsoftware", () => {
  it("suggests language-runtime for node and bun", () => {
    for (const p of ["node", "bun"]) {
      expect(suggestAttributes("technology", "systemsoftware", symbol("Process", p))[0]).toMatchObject({ attribute: "softwareType", value: "language-runtime" });
    }
  });

  it("suggests container-runtime for docker", () => {
    expect(suggestAttributes("technology", "systemsoftware", symbol("Process", "docker"))[0]?.value).toBe("container-runtime");
  });

  it("suggests developer-tool, with low confidence, for any other launched program", () => {
    expect(suggestAttributes("technology", "systemsoftware", symbol("Process", "lsof"))[0]).toMatchObject({ value: "developer-tool", confidence: "low" });
  });

  it("suggests library for a dependency a manifest lists", () => {
    expect(suggestAttributes("technology", "systemsoftware", symbol("Variable", "react", "package.json"))[0]?.value).toBe("library");
  });

  it("suggests nothing for other types", () => {
    expect(suggestAttributes("technology", "node", symbol("Process", "node"))).toEqual([]);
  });

  it("puts the suggestion on the card and leaves the add's attributes alone", () => {
    const add = { layer: "technology", type: "systemsoftware", name: "node", id: "technology.systemsoftware.node", attributes: {}, symbol: symbol("Process", "node"), rule: "tier0_process" } as unknown as PlannedElement;
    const card = needsAttributesCard(add, ["softwareType is required"]);
    expect(card.proposed?.attributes).toEqual({});
    expect(card.proposed?.suggestedAttributes?.[0]).toMatchObject({ attribute: "softwareType", value: "language-runtime" });
    expect(card.reason).toContain("a suggestion");
  });

  it("cites the visibility table's reason for an open attribute extraction can't see (#2415)", () => {
    const add = { layer: "technology", type: "systemsoftware", name: "node", id: "technology.systemsoftware.node", attributes: {}, symbol: symbol("Process", "node"), rule: "tier0_process" } as unknown as PlannedElement;
    const coverage = { reasonFor: (key: string) => (key === "technology.systemsoftware#attributes.softwareType" ? "the cbm mapping fills no softwareType" : undefined) };
    const card = needsAttributesCard(add, ["softwareType is required"], undefined, undefined, coverage);
    expect(card.proposed?.cantSee).toEqual([{ field: "softwareType", reason: "the cbm mapping fills no softwareType" }]);
    expect(card.reason).toContain("the cbm mapping fills no softwareType");
    expect(card.reason).toContain("not missing");
  });
});
