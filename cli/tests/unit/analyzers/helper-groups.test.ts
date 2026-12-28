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

describe("a function nested in another, and an element that only also cites the file (#2233)", () => {
  const routes: HeldElement = { id: "application.applicationfunction.route-checks", locations: [{ file: "scripts/metrics.mjs", symbol: "checkRoutes" }] };
  const layout: HeldElement = { id: "application.applicationfunction.port-layout", locations: [{ file: "scripts/metrics.mjs", symbol: "portLayout" }] };
  const nested = (cardId: string, symbol: string, ...nestedIn: string[]) =>
    card({ cardId, symbol, file: "scripts/metrics.mjs", visibility: "local", nested: true, nestedIn });
  const ids = (cards: UndecidedCard[], elements: HeldElement[]) => foldHelperCards(cards, elements).cards.map((c) => c.cardId);

  it("never groups a nested function under the element of another symbol that shares the file", () => {
    const cards = [nested("n", "note", "portLayout"), nested("s", "sameBus", "portLayout")];
    expect(ids(cards, [routes])).toEqual(["n", "s"]);
  });

  it("groups it under the element of the function that encloses it, the innermost one that has an element", () => {
    const cards = [nested("n", "note", "portLayout"), nested("s", "sameBus", "pick", "portLayout")];
    expect(ids(cards, [routes, layout])).toEqual([`group:${layout.id}`]);
  });

  it("goes by the element the enclosing card names, and by a whole-file element when the file has no other", () => {
    const outer = Object.assign(card({ cardId: "o", symbol: "portLayout", file: "scripts/metrics.mjs", visibility: "exported" }), { planned: "application.applicationfunction.planned-layout" });
    expect(ids([outer, nested("n", "note", "portLayout"), nested("s", "sameBus", "portLayout")], [routes])).toEqual(["o", "group:application.applicationfunction.planned-layout"]);
    const whole: HeldElement = { id: "application.applicationcomponent.metrics", locations: [{ file: "scripts/metrics.mjs" }] };
    expect(ids([nested("n", "note", "portLayout"), nested("s", "sameBus", "portLayout")], [whole])).toEqual([`group:${whole.id}`]);
  });

  it("never groups a function held by a variable under another symbol's element", () => {
    const held = card({ cardId: "n", symbol: "note", file: "scripts/metrics.mjs", visibility: "local", nestedIn: ["Board"] });
    expect(ids([held, { ...held, cardId: "s", symbol: "sameBus" }], [routes])).toEqual(["n", "s"]);
    const board: HeldElement = { id: "ux.librarycomponent.board", locations: [{ file: "scripts/metrics.mjs", symbol: "Board" }] };
    expect(ids([held, { ...held, cardId: "s", symbol: "sameBus" }], [routes, board])).toEqual([`group:${board.id}`]);
  });

  it("holds no helper or test under an element that cites the file only through a secondary location", () => {
    const state: HeldElement = { id: "ux.dataconfig.url-state", locations: [{ file: "web/urlState.ts", symbol: "urlState" }, { file: "web/viewerLogic.ts", symbol: "writeItem" }] };
    const cards = [
      card({ cardId: "a", symbol: "storedSize", file: "web/viewerLogic.ts", visibility: "local" }),
      card({ cardId: "b", symbol: "storedZoom", file: "web/viewerLogic.ts", visibility: "local" }),
      card({ cardId: "t", symbol: "viewer > reads", label: "TestCase", file: "web/viewerLogic.test.ts" }),
    ];
    expect(ids(cards, [state])).toEqual(["a", "b", "t"]);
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
