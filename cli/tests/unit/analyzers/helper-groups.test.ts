/**
 * #1910: in a since run the cards for private helpers and tests of an element the model already
 * holds are folded into one card under that element. Grouping only collapses reading: every
 * symbol stays in the group with its own card.
 */
import { describe, expect, it } from "bun:test";
import { foldHelperCards, type HeldElement } from "../../../src/analyzers/helper-groups.js";
import type { UndecidedCard } from "../../../src/analyzers/extraction-plan.js";
import { foldedForReading } from "../../../src/mcp/tools/codebase-extract.js";

function card(over: Partial<UndecidedCard> & { cardId: string; symbol: string; file: string }): UndecidedCard {
  return { kind: "no-rule", label: "Function", lines: "1-5", qualifiedName: over.symbol, candidates: [], reason: "", changedInRange: true, ...over };
}

const registry: HeldElement = { id: "application.service.registry", locations: [{ file: "src/registry.ts", symbol: "Registry" }] };
const loader: HeldElement = { id: "application.service.loader", locations: [{ file: "src/loader.ts" }] };

describe("foldHelperCards (#1910)", () => {
  it("folds private members of a modelled class and the tests named after its file into one card, members whole", () => {
    const cards = [
      card({ cardId: "a", symbol: "Registry.parse", label: "Method", file: "src/registry.ts", visibility: "private", signature: "parse(x)" }),
      card({ cardId: "b", symbol: "Registry.load", label: "Method", file: "src/registry.ts", visibility: "private" }),
      card({ cardId: "t", symbol: "Registry > finds", label: "TestCase", file: "tests/registry.test.ts" }),
      card({ cardId: "e", symbol: "Other", file: "src/other.ts", visibility: "exported" }),
    ];
    const { cards: out, groups, folded } = foldHelperCards(cards, [registry, loader]);
    expect(groups).toBe(1);
    expect(folded).toBe(3);
    expect(out.map((c) => c.cardId)).toEqual(["group:application.service.registry", "e"]);
    const group = out[0];
    expect(group.kind).toBe("group");
    expect(group.summary).toContain("3 helpers/tests of application.service.registry changed");
    expect(group.members?.map((m) => m.cardId)).toEqual(["a", "b", "t"]);
    // Evidence is kept on the member, not summarised away.
    expect(group.members?.[0].signature).toBe("parse(x)");
  });

  it("leaves one card, a public symbol, a modelled card and anything ambiguous as it is", () => {
    const two: HeldElement = { id: "application.service.two", locations: [{ file: "src/loader.ts" }] };
    const cards = [
      card({ cardId: "only", symbol: "Registry.parse", label: "Method", file: "src/registry.ts", visibility: "private" }),
      card({ cardId: "pub", symbol: "Registry.get", label: "Method", file: "src/registry.ts", visibility: "public" }),
      // loader.ts is sourced to two elements: which one it belongs under is not clear, so it is not grouped.
      card({ cardId: "h1", symbol: "help1", file: "src/loader.ts", visibility: "local" }),
      card({ cardId: "h2", symbol: "help2", file: "src/loader.ts", visibility: "local" }),
      Object.assign(card({ cardId: "m", symbol: "Registry.x", label: "Method", file: "src/registry.ts", visibility: "private" }), { modelled: "x" }),
    ];
    const { cards: out, groups } = foldHelperCards(cards, [registry, loader, two]);
    expect(groups).toBe(0);
    expect(out.map((c) => c.cardId)).toEqual(["only", "pub", "h1", "h2", "m"]);
  });

  it("uses the owner the plan named for a member, and the only element of the file for a local function", () => {
    const cards = [
      card({ cardId: "o1", symbol: "X.a", label: "Method", file: "src/x.ts", visibility: "private", owner: "application.component.x" }),
      card({ cardId: "o2", symbol: "X.b", label: "Method", file: "src/x.ts", visibility: "private", owner: "application.component.x" }),
      card({ cardId: "l1", symbol: "local1", file: "src/loader.ts", visibility: "local" }),
      card({ cardId: "l2", symbol: "local2", file: "src/loader.ts", visibility: "local" }),
    ];
    const { cards: out } = foldHelperCards(cards, [loader]);
    expect(out.map((c) => c.cardId)).toEqual(["group:application.component.x", "group:application.service.loader"]);
  });
});

describe("foldedForReading", () => {
  const elements = [{ id: registry.id, status: "unchanged", sourceReference: { locations: registry.locations } }];
  const cards = [
    card({ cardId: "a", symbol: "Registry.parse", label: "Method", file: "src/registry.ts", visibility: "private" }),
    card({ cardId: "b", symbol: "Registry.load", label: "Method", file: "src/registry.ts", visibility: "private" }),
  ];

  it("folds in a since run and says so", () => {
    const { cards: out, extra } = foldedForReading(cards, "main", elements);
    expect(out).toHaveLength(1);
    expect(extra).toMatchObject({ helperGroups: { groups: 1, cards: 2 } });
    expect(JSON.stringify(extra)).toContain("Every symbol is in the group's members");
  });

  it("leaves a run without since as it is", () => {
    expect(foldedForReading(cards, undefined, elements)).toEqual({ cards, extra: {} });
  });

  it("ignores deleted elements", () => {
    const gone = [{ ...elements[0], status: "deleted" }];
    expect(foldedForReading(cards, "main", gone).cards).toEqual(cards);
  });
});
