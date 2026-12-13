/**
 * Two runs of the same cards against gold, split by whether a Tier 0 rule decided the card in run A:
 * accuracy paired (exact McNemar), calibration of each run's self-reported confidence, cost and time.
 * Pure functions over predictions and gold: no files, no model calls (`arms-report.ts` reads and writes).
 *
 * A is the run with the suggestions on, B the run without them (#1593). A card is "rule-decided" when
 * A's Tier 0 rule answered it (kind `decide` or `reject`, no model call); every other card went to the
 * model in A, with or without a narrowing note. In B nothing is rule-decided, so on the rule-decided
 * cards the pair is a rule against a model, and on the model-asked cards it is a model with the
 * suggestions against the same model without them.
 */
import { NONE_OPTION } from "./spec.js";
import type { Gold, Prediction } from "./types.js";

/** One card of one corpus with both runs' predictions (missing when the run has no row). */
export interface ArmCard {
  corpus: string;
  gold: Gold;
  a: Prediction | undefined;
  b: Prediction | undefined;
}

/** Whether a Tier 0 rule answered the card without the model (it decided or rejected it). */
export function ruleDecided(p: Prediction | undefined): boolean {
  return !!p?.tier0 && p.tier0.kind !== "narrow";
}

/** An answer's correctness against gold; a missing row or a failed call is wrong. */
export function scoreOf(
  p: Prediction | undefined,
  g: Gold
): { layer: boolean; type: boolean } {
  if (!p || p.error) return { layer: false, type: false };
  const layer = p.layer.choice === g.layer;
  const goldType = g.layer === NONE_OPTION ? null : (g.element_type ?? null);
  const type =
    layer &&
    goldType ===
      (p.layer.choice === NONE_OPTION ? null : (p.element_type.choice ?? null));
  return { layer, type };
}

/** Exact two-sided sign-test p-value for `lost` vs `gained` discordant pairs (as `compare.ts`). */
export function mcnemar(lost: number, gained: number): number {
  const n = lost + gained;
  if (n === 0) return 1;
  const k = Math.min(lost, gained);
  let tail = 0;
  let c = 1;
  for (let i = 0; i <= k; i++) {
    tail += c;
    c = (c * (n - i)) / (i + 1);
  }
  return Math.min(1, (2 * tail) / 2 ** n);
}

export interface Paired {
  cards: number;
  a: number;
  b: number;
  /** Cards A got right and B got wrong. */
  lost: number;
  /** Cards A got wrong and B got right. */
  gained: number;
  p: number;
}

function pairOf(
  cards: ArmCard[],
  right: (p: Prediction | undefined, g: Gold) => boolean
): Paired {
  const out: Paired = {
    cards: cards.length,
    a: 0,
    b: 0,
    lost: 0,
    gained: 0,
    p: 1
  };
  for (const c of cards) {
    const x = right(c.a, c.gold);
    const y = right(c.b, c.gold);
    if (x) out.a++;
    if (y) out.b++;
    if (x && !y) out.lost++;
    if (!x && y) out.gained++;
  }
  out.p = mcnemar(out.lost, out.gained);
  return out;
}

export interface Accuracy {
  layer: Paired;
  type: Paired;
}

export function accuracyOf(cards: ArmCard[]): Accuracy {
  return {
    layer: pairOf(cards, (p, g) => scoreOf(p, g).layer),
    type: pairOf(cards, (p, g) => scoreOf(p, g).type)
  };
}

export interface Split {
  all: ArmCard[];
  /** Cards the model answered in A (no deciding rule): the suggestions are a note, not an answer. */
  modelAsked: ArmCard[];
  /** Cards A's Tier 0 rule decided with no model call. */
  ruleDecided: ArmCard[];
  /** Of the model-asked cards, those where a narrowing Tier 0 rule sent its candidates as a note. */
  narrowed: ArmCard[];
  /** Of the model-asked cards, those with no narrowing rule: at most the kind rule's note. */
  unnarrowed: ArmCard[];
}

export function splitOf(cards: ArmCard[]): Split {
  const modelAsked = cards.filter((c) => !ruleDecided(c.a));
  return {
    all: cards,
    modelAsked,
    ruleDecided: cards.filter((c) => ruleDecided(c.a)),
    narrowed: modelAsked.filter((c) => c.a?.tier0?.kind === "narrow"),
    unnarrowed: modelAsked.filter((c) => c.a?.tier0?.kind !== "narrow")
  };
}

export interface ReliabilityBin {
  lo: number;
  hi: number;
  n: number;
  meanConfidence: number;
  accuracy: number;
}

export interface Calibration {
  n: number;
  /** Mean squared error of confidence against the 0/1 outcome (lower is better). */
  brier: number | null;
  /** Expected calibration error over `bins`: the count-weighted gap between confidence and accuracy. */
  ece: number | null;
  bins: ReliabilityBin[];
}

/** Bin edges of the reliability tables. The last bin includes 1. */
export const CONFIDENCE_BINS = [0, 0.5, 0.7, 0.9, 1.0000001];

/** Calibration of `(confidence, outcome)` pairs; pairs with no confidence are left out. */
export function calibrationOf(
  pairs: Array<{ confidence: number | null; right: boolean }>
): Calibration {
  const used = pairs.filter(
    (p): p is { confidence: number; right: boolean } =>
      p.confidence !== null && Number.isFinite(p.confidence)
  );
  const bins: ReliabilityBin[] = [];
  for (let i = 0; i + 1 < CONFIDENCE_BINS.length; i++) {
    const lo = CONFIDENCE_BINS[i]!;
    const hi = CONFIDENCE_BINS[i + 1]!;
    const inBin = used.filter((p) => p.confidence >= lo && p.confidence < hi);
    bins.push({
      lo,
      hi: Math.min(hi, 1),
      n: inBin.length,
      meanConfidence: inBin.length
        ? inBin.reduce((s, p) => s + p.confidence, 0) / inBin.length
        : 0,
      accuracy: inBin.length
        ? inBin.filter((p) => p.right).length / inBin.length
        : 0
    });
  }
  const n = used.length;
  if (!n) return { n: 0, brier: null, ece: null, bins };
  const brier =
    used.reduce((s, p) => s + (p.confidence - (p.right ? 1 : 0)) ** 2, 0) / n;
  const ece = bins.reduce(
    (s, b) => s + (b.n / n) * Math.abs(b.meanConfidence - b.accuracy),
    0
  );
  return { n, brier, ece, bins };
}

export interface CalibrationOf {
  /** The layer answer's confidence against whether the layer is right. */
  layer: Calibration;
  /** The type answer's confidence against whether the type is right end to end, on cards answered as an element. */
  type: Calibration;
}

/** Calibration of one run over the cards it answered with the model (a failed call has no confidence). */
export function runCalibration(
  rows: Array<{ p: Prediction | undefined; gold: Gold }>
): CalibrationOf {
  const answered = rows.filter(
    (r): r is { p: Prediction; gold: Gold } =>
      !!r.p && !r.p.error && !ruleDecided(r.p)
  );
  return {
    layer: calibrationOf(
      answered.map((r) => ({
        confidence: r.p.layer.confidence,
        right: scoreOf(r.p, r.gold).layer
      }))
    ),
    type: calibrationOf(
      answered
        .filter((r) => r.p.layer.choice !== NONE_OPTION)
        .map((r) => ({
          confidence: r.p.element_type.confidence,
          right: scoreOf(r.p, r.gold).type
        }))
    )
  };
}

export interface Spend {
  /** Cards whose prediction row exists. */
  rows: number;
  /** Cards that reached the model (a rule-decided card costs nothing and takes no model time). */
  modelCalls: number;
  failed: number;
  costUsd: number;
  /** Mean and median latency over the model calls, in ms. */
  meanMs: number | null;
  medianMs: number | null;
}

export function spendOf(preds: Array<Prediction | undefined>): Spend {
  const rows = preds.filter((p): p is Prediction => !!p);
  const calls = rows.filter((p) => !ruleDecided(p));
  const ms = calls.map((p) => p.latency_ms).sort((x, y) => x - y);
  const mid = Math.floor(ms.length / 2);
  return {
    rows: rows.length,
    modelCalls: calls.length,
    failed: rows.filter((p) => p.error).length,
    costUsd: rows.reduce((s, p) => s + (p.cost_usd ?? 0), 0),
    meanMs: ms.length ? ms.reduce((s, x) => s + x, 0) / ms.length : null,
    medianMs: ms.length
      ? ms.length % 2
        ? ms[mid]!
        : (ms[mid - 1]! + ms[mid]!) / 2
      : null
  };
}

/**
 * How each run uses `none` on a pool: the cards it answers `none` and how many of those gold says `none`,
 * and the gold-`none` cards it places as an element. The over-labelling of elements is where earlier
 * Claude runs lost most of their accuracy (TIER1_CALIBRATION.md section 11).
 */
export function noneUse(
  cards: ArmCard[],
  pick: (c: ArmCard) => Prediction | undefined
): {
  goldNone: number;
  placedAsElement: number;
  saidNone: number;
  saidNoneRight: number;
} {
  const out = {
    goldNone: 0,
    placedAsElement: 0,
    saidNone: 0,
    saidNoneRight: 0
  };
  for (const c of cards) {
    const p = pick(c);
    const ok = !!p && !p.error;
    if (c.gold.layer === NONE_OPTION) {
      out.goldNone++;
      if (ok && p.layer.choice !== NONE_OPTION) out.placedAsElement++;
    }
    if (ok && p.layer.choice === NONE_OPTION) {
      out.saidNone++;
      if (c.gold.layer === NONE_OPTION) out.saidNoneRight++;
    }
  }
  return out;
}
