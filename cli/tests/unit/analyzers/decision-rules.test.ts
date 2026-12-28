/** Unit tests for the one set of rules that says which decision a card gets (#2660). */
import { describe, expect, it } from "bun:test";
import { resolveDecisions, type DecisionCard } from "../../../src/analyzers/decision-rules.js";
import { compileRule, type CompiledRule } from "../../../src/analyzers/project-rules.js";

const card = (id: string, over: Partial<DecisionCard> = {}): DecisionCard => ({
  id,
  subject: { file: `src/${id[0]}.ts`, label: "Function", name: id, symbol: id, visibility: "exported" } as DecisionCard["subject"],
  suggestion: null,
  inRange: true,
  byName: false,
  typable: true,
  ...over,
});
const rule = (name: string, names: string, as: string): CompiledRule => compileRule({ name, where: { name: `^(${names})$` }, as, reason: "x" });
const TYPE = "application.applicationfunction";
const resolve = (cards: DecisionCard[], rules: CompiledRule[], kept: string[] = [], held: string[] = []) =>
  resolveDecisions(cards, rules, { callRules: new Set(rules.map((r) => r.rule.name).filter((n) => !kept.includes(n))), held: new Set(held) });
const winners = (r: ReturnType<typeof resolve>) => Object.fromEntries([...r.decisions].map(([id, d]) => [id, d.openBetween ? "open" : d.wonBy]));

describe("resolveDecisions", () => {
  const cards = [card("a1"), card("a2"), card("a3")];

  it("gives a card to the narrower of two groups, whichever says none and whatever the order", () => {
    for (const [wide, narrow] of [["none", TYPE], [TYPE, "none"]]) {
      const rules = [rule("wide", "a1|a2|a3", wide), rule("narrow", "a2", narrow)];
      for (const order of [rules, [...rules].reverse()]) expect(winners(resolve(cards, order))).toEqual({ a1: "wide", a2: "narrow", a3: "wide" });
      // Kept or sent makes no difference to which is narrower.
      expect(winners(resolve(cards, rules, ["narrow"])).a2).toBe("narrow");
      expect(winners(resolve(cards, rules, ["wide"])).a2).toBe("narrow");
    }
  });

  it("leaves the cards two groups share in part open when they disagree, and names both", () => {
    const r = resolve(cards, [rule("left", "a1|a2", "none"), rule("right", "a2|a3", TYPE)]);
    expect(winners(r)).toEqual({ a1: "left", a2: "open", a3: "right" });
    expect(r.decisions.get("a2")!.openBetween).toEqual(["left", "right"]);
    expect(r.skips).toEqual([
      { rule: "left", card: "a2", reason: "shared", by: ["right"] },
      { rule: "right", card: "a2", reason: "shared", by: ["left"] },
    ]);
  });

  it("has no conflict between groups that say the same", () => {
    const r = resolve(cards, [rule("left", "a1|a2", "none"), rule("right", "a2|a3", "none")]);
    expect(winners(r)).toEqual({ a1: "left", a2: "left", a3: "right" });
    expect(r.skips).toEqual([{ rule: "right", card: "a2", reason: "same-decision", by: ["left"] }]);
  });

  it("needs a group narrower than every one that disagrees", () => {
    const r = resolve(cards, [rule("wide", "a1|a2|a3", "none"), rule("left", "a1|a2", TYPE), rule("right", "a2|a3", "data-model.objectschema")]);
    expect(winners(r)).toEqual({ a1: "left", a2: "open", a3: "right" });
  });

  it("takes the call's item over a kept rule that covers the same cards, and leaves two items of one call open", () => {
    const rules = [rule("one", "a1|a2", "none"), rule("two", "a1|a2", TYPE)];
    expect(winners(resolve(cards, rules, ["one"]))).toEqual({ a1: "two", a2: "two" });
    expect(winners(resolve(cards, rules))).toEqual({ a1: "open", a2: "open" });
  });

  it("leaves a card decided by name to that decision", () => {
    const r = resolve([card("a1", { byName: true }), card("a2")], [rule("wide", "a1|a2", "none")]);
    expect(winners(r)).toEqual({ a2: "wide" });
    expect(r.skips).toEqual([{ rule: "wide", card: "a1", reason: "decided-by-name" }]);
  });

  it("counts a held group in working out who wins, and leaves the cards it would win open", () => {
    const r = resolve(cards, [rule("wide", "a1|a2|a3", "none"), rule("narrow", "a2", TYPE)], [], ["narrow"]);
    expect(r.decisions.get("a2")).toMatchObject({ wonBy: "narrow", held: true });
    expect(r.decisions.get("a1")).toEqual({ card: "a1", wonBy: "wide" });
  });

  it("takes a label's default type only for a rule that asks for it", () => {
    const byLabel = card("a1", { suggestion: { as: TYPE, source: "label-default", confidence: "low" } as unknown as DecisionCard["suggestion"] });
    const sweep = compileRule({ name: "sweep", where: { suggestedBy: "." }, as: "suggestion", reason: "x" });
    const subject = { ...byLabel.subject, suggestedBy: "label-default:Function" } as DecisionCard["subject"];
    const r = resolveDecisions([{ ...byLabel, subject }], [sweep], { callRules: new Set(["sweep"]) });
    if (r.skips.length) expect(r.skips[0]).toMatchObject({ rule: "sweep", reason: "label-default" });
    expect(r.decisions.size).toBe(0);
  });

  it("covers only the cards of the range with an item of the call, and says which it left", () => {
    const r = resolve([card("a1"), card("a2", { inRange: false })], [rule("sent", "a1|a2", "none")]);
    expect(winners(r)).toEqual({ a1: "sent" });
    expect(r.skips).toEqual([{ rule: "sent", card: "a2", reason: "untouched" }]);
  });
});
