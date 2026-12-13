/**
 * The with/without-suggestions measures (scripts/classify-eval/lib/arms.ts): scoring, the split by
 * Tier 0 decisions, the paired test, calibration, spend and none use. Pure functions; no files, no
 * model calls.
 */
import { describe, expect, it } from "bun:test";
import {
  accuracyOf,
  calibrationOf,
  mcnemar,
  noneUse,
  ruleDecided,
  runCalibration,
  scoreOf,
  spendOf,
  splitOf,
  type ArmCard
} from "../../../scripts/classify-eval/lib/arms.js";
import type {
  Gold,
  Prediction
} from "../../../scripts/classify-eval/lib/types.js";

const gold = (id: string, layer: string, type: string | null): Gold =>
  ({
    card_id: id,
    layer,
    element_type: type,
    rationale: ""
  }) as unknown as Gold;

function pred(
  id: string,
  layer: string,
  type: string | null,
  over: Partial<Prediction> = {}
): Prediction {
  return {
    card_id: id,
    backend: "claude-haiku",
    layer: { choice: layer, probabilities: {}, confidence: 0.8 },
    element_type: { choice: type, probabilities: {}, confidence: 0.8 },
    significance: { score: 1, probabilities: null },
    concerns: {},
    latency_ms: 1000,
    usage: null,
    cost_usd: 0.001,
    error: null,
    ...over
  } as Prediction;
}

const decided = { rule: "r", kind: "decide" as const };

describe("scoreOf", () => {
  it("scores layer and type end to end, and none as no type", () => {
    expect(
      scoreOf(pred("1", "api", "endpoint"), gold("1", "api", "endpoint"))
    ).toEqual({ layer: true, type: true });
    expect(
      scoreOf(pred("1", "api", "operation"), gold("1", "api", "endpoint"))
    ).toEqual({ layer: true, type: false });
    expect(
      scoreOf(pred("1", "data-model", "x"), gold("1", "api", "endpoint"))
    ).toEqual({ layer: false, type: false });
    expect(scoreOf(pred("1", "none", null), gold("1", "none", null))).toEqual({
      layer: true,
      type: true
    });
  });
  it("counts a missing row or a failed call as wrong", () => {
    expect(scoreOf(undefined, gold("1", "api", "endpoint"))).toEqual({
      layer: false,
      type: false
    });
    expect(
      scoreOf(
        pred("1", "api", "endpoint", { error: "boom" }),
        gold("1", "api", "endpoint")
      )
    ).toEqual({ layer: false, type: false });
  });
});

describe("mcnemar", () => {
  it("is exact and two-sided", () => {
    expect(mcnemar(0, 0)).toBe(1);
    expect(mcnemar(5, 5)).toBe(1);
    expect(mcnemar(0, 10)).toBeCloseTo(2 / 1024, 6);
    expect(mcnemar(3, 1)).toBeCloseTo(0.625, 6);
  });
});

describe("splitOf and accuracyOf", () => {
  const cards: ArmCard[] = [
    {
      corpus: "c",
      gold: gold("1", "api", "endpoint"),
      a: pred("1", "api", "endpoint"),
      b: pred("1", "api", "operation")
    },
    {
      corpus: "c",
      gold: gold("2", "none", null),
      a: pred("2", "none", null, {
        tier0: decided,
        cost_usd: 0,
        latency_ms: 0
      }),
      b: pred("2", "api", "endpoint")
    },
    {
      corpus: "c",
      gold: gold("3", "api", "endpoint"),
      a: pred("3", "api", "operation", {
        tier0: { rule: "n", kind: "narrow" }
      }),
      b: pred("3", "api", "endpoint")
    }
  ];
  it("treats a deciding rule as no model call and a narrowing rule as a model answer", () => {
    expect(ruleDecided(cards[1]!.a)).toBe(true);
    expect(ruleDecided(cards[2]!.a)).toBe(false);
    const s = splitOf(cards);
    expect(s.all.length).toBe(3);
    expect(s.modelAsked.map((c) => c.gold.card_id)).toEqual(["1", "3"]);
    expect(s.ruleDecided.map((c) => c.gold.card_id)).toEqual(["2"]);
    expect(s.narrowed.map((c) => c.gold.card_id)).toEqual(["3"]);
    expect(s.unnarrowed.map((c) => c.gold.card_id)).toEqual(["1"]);
  });
  it("pairs the runs and counts the discordant cards from B's side", () => {
    const acc = accuracyOf(cards);
    expect(acc.layer).toMatchObject({
      cards: 3,
      a: 3,
      b: 2,
      lost: 1,
      gained: 0
    });
    expect(acc.type).toMatchObject({
      cards: 3,
      a: 2,
      b: 1,
      lost: 2,
      gained: 1
    });
  });
});

describe("calibrationOf", () => {
  it("is perfect when confidence matches the outcome and bins by confidence", () => {
    const c = calibrationOf([
      { confidence: 1, right: true },
      { confidence: 0, right: false }
    ]);
    expect(c.brier).toBe(0);
    expect(c.ece).toBe(0);
    expect(c.bins.reduce((s, b) => s + b.n, 0)).toBe(2);
  });
  it("measures overconfidence, and leaves out pairs with no confidence", () => {
    const c = calibrationOf([
      { confidence: 0.9, right: false },
      { confidence: 0.9, right: true },
      { confidence: null, right: true }
    ]);
    expect(c.n).toBe(2);
    expect(c.ece).toBeCloseTo(0.4, 6);
    expect(c.brier).toBeCloseTo((0.81 + 0.01) / 2, 6);
    expect(calibrationOf([]).brier).toBeNull();
  });
  it("calibrates the layer on every model answer and the type on element answers only", () => {
    const rows = [
      { p: pred("1", "api", "endpoint"), gold: gold("1", "api", "endpoint") },
      { p: pred("2", "none", null), gold: gold("2", "none", null) },
      {
        p: pred("3", "api", "endpoint", { tier0: decided }),
        gold: gold("3", "api", "endpoint")
      },
      {
        p: pred("4", "api", "endpoint", { error: "x" }),
        gold: gold("4", "api", "endpoint")
      }
    ];
    const c = runCalibration(rows);
    expect(c.layer.n).toBe(2);
    expect(c.type.n).toBe(1);
  });
});

describe("spendOf and noneUse", () => {
  it("sums cost and takes latency over model calls only", () => {
    const s = spendOf([
      pred("1", "api", "e", { latency_ms: 1000 }),
      pred("2", "api", "e", { latency_ms: 3000 }),
      pred("3", "none", null, { tier0: decided, cost_usd: 0, latency_ms: 0 }),
      undefined,
      pred("4", "api", "e", { error: "x" })
    ]);
    expect(s).toMatchObject({ rows: 4, modelCalls: 3, failed: 1 });
    expect(s.costUsd).toBeCloseTo(0.003, 6);
    expect(s.medianMs).toBe(1000);
  });
  it("counts how a run uses none", () => {
    const cards: ArmCard[] = [
      {
        corpus: "c",
        gold: gold("1", "none", null),
        a: pred("1", "api", "e"),
        b: pred("1", "none", null)
      },
      {
        corpus: "c",
        gold: gold("2", "api", "e"),
        a: pred("2", "none", null),
        b: undefined
      }
    ];
    expect(noneUse(cards, (c) => c.a)).toEqual({
      goldNone: 1,
      placedAsElement: 1,
      saidNone: 1,
      saidNoneRight: 0
    });
    expect(noneUse(cards, (c) => c.b)).toEqual({
      goldNone: 1,
      placedAsElement: 0,
      saidNone: 1,
      saidNoneRight: 1
    });
  });
});
