import { describe, expect, test } from "bun:test";
import {
  bandOf,
  CURRENT_QSET_ID,
  DEFAULT_THRESHOLDS,
  HELD_OUT_MIN_CARDS,
  HELD_OUT_POOLING,
  HELD_OUT_RULE,
  heldOutBandsOf,
  criteriaDigest,
  loadSpecCriteria,
  heldOutVerdict,
  meetsTarget,
  modeOf,
  RANKING_FLOOR_MIN_CARDS,
  RANKING_MIN_CARDS,
  RANKING_TARGETS,
  rankingMeets,
  resolveModel,
  separatesFromRest,
  thresholdsFor,
  TIER1_TARGETS,
  topOf,
  verdictOf,
  wilson,
  type HeldOutRecord,
  type ThresholdRecord,
} from "../../../../src/analyzers/classifier/index.js";

const T = { layer: 0.6, type: 0.4, none: 0.6 };

describe("bandOf", () => {
  test("accept: a real layer at or above T_layer and a type at or above T_type", () => {
    expect(bandOf({ layer: "application", layerP: 0.71, type: "applicationfunction", typeP: 0.46 }, T)).toBe("accept");
    expect(bandOf({ layer: "application", layerP: 0.6, type: "applicationfunction", typeP: 0.4 }, T)).toBe("accept");
  });

  test("not-element: top layer none at or above T_none", () => {
    expect(bandOf({ layer: "none", layerP: 0.72, type: null, typeP: null }, T)).toBe("not-element");
  });

  test("escalate: an accept-level layer with a low type p, no type, or type none", () => {
    expect(bandOf({ layer: "application", layerP: 0.9, type: "dataobject", typeP: 0.39 }, T)).toBe("escalate");
    expect(bandOf({ layer: "application", layerP: 0.9, type: null, typeP: null }, T)).toBe("escalate");
    expect(bandOf({ layer: "application", layerP: 0.9, type: "none", typeP: 0.9 }, T)).toBe("escalate");
  });

  test("a low-confidence card escalates; nothing is dropped", () => {
    expect(bandOf({ layer: "application", layerP: 0.3, type: "dataobject", typeP: 0.9 }, T)).toBe("escalate");
    expect(bandOf({ layer: "none", layerP: 0.3, type: null, typeP: null }, T)).toBe("escalate");
    expect(bandOf({ layer: "none", layerP: 0.05, type: null, typeP: null }, T)).toBe("escalate");
  });

  test("a card Tier 1 couldn't answer escalates", () => {
    expect(bandOf(null, T)).toBe("escalate");
    expect(bandOf({ layer: "application", layerP: NaN, type: "x", typeP: 1 }, T)).toBe("escalate");
  });

  test("no thresholds, no bands: every card escalates", () => {
    expect(bandOf({ layer: "application", layerP: 0.99, type: "dataobject", typeP: 0.99 }, null)).toBe("escalate");
    expect(bandOf({ layer: "none", layerP: 0.99, type: null, typeP: null }, null)).toBe("escalate");
  });
});

describe("thresholds and mode", () => {
  test("Clef's dr-qset-1 defaults are T_layer 0.6, T_type 0.4, T_none 0.6 (spec 0.10.0), in-sample, in suggest mode", () => {
    expect(thresholdsFor("dr-qset-1", "clef")).toEqual(T);
    expect(DEFAULT_THRESHOLDS["dr-qset-1"].clef.fit).toBe("in-sample");
    expect(DEFAULT_THRESHOLDS["dr-qset-1"].clef.record?.specVersion).toBe("0.10.0");
    expect(modeOf("dr-qset-1", "clef")).toBe("suggest");
  });

  test("Clef's dr-qset-2 defaults are fitted on the bundled spec with the layer criteria rule: T_layer 0.6, T_type 0.4, T_none 0.6, in-sample, the not-element band held out (hide mode)", () => {
    expect(thresholdsFor("dr-qset-2", "clef")).toEqual({ layer: 0.6, type: 0.4, none: 0.6 });
    expect(DEFAULT_THRESHOLDS["dr-qset-2"].clef.record).toMatchObject({ run: "clef@cbm012-kind-tier0-qset2-spec013-domain", specVersion: "0.13.0", gold: "2026-11-17" });
    expect(DEFAULT_THRESHOLDS["dr-qset-2"].clef.fit).toBe("in-sample");
    expect(heldOutBandsOf(DEFAULT_THRESHOLDS["dr-qset-2"].clef)).toEqual(["not-element"]);
    expect(modeOf("dr-qset-2", "clef")).toBe("hide");
  });

  test("the current question set has Clef defaults", () => {
    expect(thresholdsFor(CURRENT_QSET_ID, "clef")).not.toBeNull();
  });

  test("Clef on Workers AI gets them through its canonical model", () => {
    const clef = resolveModel("cloudflare-workers-ai", "clef");
    expect(clef?.canonicalModel).toBe("clef");
    expect(thresholdsFor("dr-qset-1", clef!.canonicalModel)).toEqual(T);
    const flash = resolveModel("cloudflare-workers-ai", "clef-flash");
    expect(thresholdsFor("dr-qset-1", flash!.canonicalModel)).toBeNull();
  });

  test("every default carries its fit record; a band is marked held-out only when its held-out record passes, and the mode follows the marked bands", () => {
    for (const [qset, models] of Object.entries(DEFAULT_THRESHOLDS)) {
      for (const [model, d] of Object.entries(models)) {
        const marked = heldOutBandsOf(d);
        // Changing TIER1_TARGETS, HELD_OUT_RULE or HELD_OUT_POOLING so that a marked band no longer passes fails here.
        if (marked.length) {
          expect(d.heldOut).toBeDefined();
          const v = verdictOf(d.heldOut!);
          if (marked.includes("accept")) expect(v.accept).toBe(true);
          if (marked.includes("not-element")) expect(v.notElement).toBe(true);
        }
        if (d.fit === "held-out") {
          expect(verdictOf(d.heldOut!).pass).toBe(true);
          expect(d.heldOutBands).toBeUndefined();
          expect(modeOf(qset, model)).toBe("stage");
        } else {
          expect(d.fit).toBe("in-sample");
          expect(modeOf(qset, model)).toBe(marked.includes("not-element") ? "hide" : "suggest");
        }
        if (d.heldOut) {
          const h = d.heldOut;
          expect(h.corpora.length).toBeGreaterThan(0);
          for (const c of h.corpora) {
            expect(c.sourceCommit).toMatch(/^[0-9a-f]{40}$/);
            expect(c.accept.correct).toBeLessThanOrEqual(c.accept.cards);
            expect(c.notElement.correct).toBeLessThanOrEqual(c.notElement.cards);
          }
          // The pooled counts are the corpora's sums.
          const sum = (f: (c: (typeof h.corpora)[number]) => number) => h.corpora.reduce((a, c) => a + f(c), 0);
          expect(h.cards).toBe(sum((c) => c.cards));
          expect(h.accept).toEqual({ cards: sum((c) => c.accept.cards), correct: sum((c) => c.accept.correct) });
          expect(h.notElement).toEqual({ cards: sum((c) => c.notElement.cards), correct: sum((c) => c.notElement.correct) });
        }
        const r = d.record!;
        expect(r).toBeDefined();
        expect(r.cards).toBe(Object.values(r.corpora).reduce((a, b) => a + b, 0));
        expect(r.specVersion).toMatch(/^\d+\.\d+\.\d+$/);
        expect(r.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(r.accept.cards).toBeGreaterThan(0);
        expect(r.accept.typePrecision).toBeGreaterThanOrEqual(r.targets.typePrecision);
        expect(r.notElement.precision).toBeGreaterThanOrEqual(r.targets.nonePrecision);
      }
    }
  });

  test("defaults key on canonical model, so every provider serving Clef gets the same", () => {
    const defaults: Record<string, Record<string, ThresholdRecord>> = { "dr-qset-1": { clef: { ...T, fit: "in-sample" } } };
    expect(thresholdsFor("dr-qset-1", "clef", undefined, defaults)).toEqual(T);
    expect(thresholdsFor("dr-qset-1", "clef-flash", undefined, defaults)).toBeNull();
    expect(thresholdsFor("dr-qset-2", "clef", undefined, defaults)).toBeNull();
    expect(modeOf("dr-qset-1", "clef", defaults)).toBe("suggest");
    expect(modeOf("dr-qset-1", "clef", { "dr-qset-1": { clef: { ...T, fit: "held-out" } } })).toBe("stage");
  });

  test("overrides: a full override needs no default; a partial one adjusts a default", () => {
    expect(thresholdsFor("dr-qset-1", "jev-1.14", { layer: 0.7, type: 0.5, none: 0.8 })).toEqual({ layer: 0.7, type: 0.5, none: 0.8 });
    expect(thresholdsFor("dr-qset-1", "jev-1.14", { layer: 0.7 })).toBeNull();
    expect(thresholdsFor("dr-qset-1", "clef", { layer: 0.7 })).toEqual({ layer: 0.7, type: 0.4, none: 0.6 });
    const defaults: Record<string, Record<string, ThresholdRecord>> = { "dr-qset-1": { clef: { ...T, fit: "in-sample" } } };
    expect(thresholdsFor("dr-qset-1", "clef", { layer: 0.7 }, defaults)).toEqual({ layer: 0.7, type: 0.4, none: 0.6 });
  });

  /**
   * Shipped defaults whose held-out record was scored with criteria the bundled spec no longer
   * sends, by `<qset>/<model>`: a spec change landed after the held-out runs and they were not
   * repeated yet, so a run falls back to suggest mode. List a default here when that happens and
   * remove it when the record carries the new digest; a default that goes stale without being
   * listed fails the test below. dr-qset-2/clef was listed between the landing of the 2026-11-17
   * and 2026-11-18 definitions and the repeated runs that followed each, and is listed again
   * since the 2026-11-22 definitions (Context Studio f8336df1 and the other heimdall pilot
   * decisions) until the held-out runs are repeated on them.
   */
  const STALE_VERDICTS = new Set<string>(["dr-qset-2/clef"]);

  test("dr-qset-2 x clef carries its result on five held-out corpora: the not-element band passes, the accept band doesn't", async () => {
    const h = DEFAULT_THRESHOLDS["dr-qset-2"].clef.heldOut!;
    expect(h.corpora.map((c) => c.corpus)).toEqual(["viewer", "jaeger-ui", "miniflux", "eshop", "umami"]);
    expect(h).toMatchObject({
      run: "clef@cbm012-kind-tier0-qset2-spec013-domain",
      cards: 1038,
      specVersion: "0.13.0",
      serving: { provider: "cloudflare-workers-ai", upstream: null },
      accept: { cards: 165, correct: 148 },
      notElement: { cards: 207, correct: 203 },
    });
    expect(h.corpora[0]).toMatchObject({ corpus: "viewer", accept: { cards: 62, correct: 58 }, notElement: { cards: 45, correct: 42 } });
    // The record's criteria are the ones this CLI sends, unless the default is listed in
    // STALE_VERDICTS: then they must differ, and a run falls back to suggest mode (session.ts).
    const current = criteriaDigest(await loadSpecCriteria());
    if (STALE_VERDICTS.has("dr-qset-2/clef")) expect(h.criteriaDigest).not.toBe(current);
    else expect(h.criteriaDigest).toBe(current);
    expect(HELD_OUT_POOLING).toBe("pooled-with-floor");
    expect(verdictOf(h)).toEqual({ pass: false, accept: false, notElement: true });
    // Each corpus alone under the lower bound: the viewer (82.1%) and miniflux (89.1%) miss 0.90, and umami has 24 cards.
    expect(h.corpora[4]).toMatchObject({ corpus: "umami", accept: { cards: 42, correct: 42 }, notElement: { cards: 24, correct: 24 } });
    expect(verdictOf(h, TIER1_TARGETS, HELD_OUT_RULE, HELD_OUT_MIN_CARDS, "each-corpus").notElement).toBe(false);
    // The viewer alone: neither band (accept 58 of 62, lower bound 84.6%; not-element 42 of 45, 82.1%).
    const viewer = { ...h, corpora: [h.corpora[0]], cards: 205, accept: h.corpora[0].accept, notElement: h.corpora[0].notElement };
    expect(verdictOf(viewer)).toEqual({ pass: false, accept: false, notElement: false });
  });

  test("pooled-with-floor: a corpus whose point estimate is under the target fails a pooled pass; one with no cards in the band doesn't count", () => {
    const corpus = (name: string, ne: [number, number]) => ({ corpus: name, sourceCommit: "0".repeat(40), cards: 300, accept: { cards: 0, correct: 0 }, notElement: { cards: ne[0], correct: ne[1] } });
    const recordOf = (corpora: ReturnType<typeof corpus>[]): HeldOutRecord => ({
      corpora,
      run: "clef@x",
      cards: corpora.reduce((a, c) => a + c.cards, 0),
      specVersion: "0.12.0",
      date: "2026-11-16",
      serving: { provider: "cloudflare-workers-ai", upstream: null },
      criteriaDigest: "d".repeat(64),
      accept: { cards: 0, correct: 0 },
      notElement: { cards: corpora.reduce((a, c) => a + c.notElement.cards, 0), correct: corpora.reduce((a, c) => a + c.notElement.correct, 0) },
    });
    const good = recordOf([corpus("a", [200, 198]), corpus("b", [40, 37])]); // b at 92.5%
    expect(verdictOf(good).notElement).toBe(true);
    const sinking = recordOf([corpus("a", [200, 200]), corpus("b", [40, 34])]); // b at 85%: pooled 97.1%, lower bound over 0.90
    expect(verdictOf(sinking, TIER1_TARGETS, HELD_OUT_RULE, HELD_OUT_MIN_CARDS, "pooled").notElement).toBe(true);
    expect(verdictOf(sinking).notElement).toBe(false);
    expect(verdictOf(recordOf([corpus("a", [200, 198]), corpus("b", [0, 0])])).notElement).toBe(true);
  });

  test("topOf: the most probable option, the first on a tie", () => {
    expect(topOf({ a: 0.2, b: 0.5, c: 0.5 })).toEqual({ option: "b", p: 0.5 });
    expect(topOf({})).toBeNull();
  });
});

describe("the held-out test (section 6)", () => {
  test("wilson: the 95% score interval, null with no trials", () => {
    expect(wilson(0, 0)).toBeNull();
    const w = wilson(4, 4)!;
    expect(w.hi).toBe(1);
    expect(w.lo).toBeCloseTo(0.51, 2);
    const x = wilson(22, 23)!;
    expect(x.lo).toBeCloseTo(0.79, 2);
    expect(x.hi).toBeCloseTo(0.992, 3);
  });

  test("TIER1_TARGETS are 0.88 / 0.90; the rule is lower-bound with at least 30 cards a band", () => {
    expect(TIER1_TARGETS).toEqual({ typePrecision: 0.88, nonePrecision: 0.9 });
    expect(HELD_OUT_RULE).toBe("lower-bound");
    expect(HELD_OUT_MIN_CARDS).toBe(30);
    // 29 all right is the smallest band whose lower bound clears 0.88, so the minimum is no stricter than the rule for a perfect band.
    expect(wilson(29, 29)!.lo).toBeGreaterThanOrEqual(0.88);
    expect(wilson(28, 28)!.lo).toBeLessThan(0.88);
  });

  test("minimum band size: a band under HELD_OUT_MIN_CARDS fails under either rule, however precise", () => {
    expect(meetsTarget({ cards: 4, correct: 4 }, 0.5, "within-interval")).toBe(false);
    expect(meetsTarget({ cards: 29, correct: 29 }, 0.5, "lower-bound")).toBe(false);
    expect(meetsTarget({ cards: 30, correct: 30 }, 0.88, "lower-bound")).toBe(true);
    // An explicit minimum overrides it.
    expect(meetsTarget({ cards: 29, correct: 29 }, 0.88, "lower-bound", 20)).toBe(true);
    expect(meetsTarget({ cards: 0, correct: 0 }, 0.5, "within-interval", 0)).toBe(false);
  });

  test("lower bound: the whole interval must clear the target", () => {
    // 55 cards, 46 right (83.6%, Wilson 71.7-91.1): within reach of 0.88, but not clear of it.
    expect(meetsTarget({ cards: 55, correct: 46 }, 0.88)).toBe(false);
    expect(meetsTarget({ cards: 55, correct: 46 }, 0.88, "within-interval")).toBe(true);
    expect(meetsTarget({ cards: 200, correct: 198 }, 0.9)).toBe(true);
    expect(meetsTarget({ cards: 40, correct: 39 }, 0.88)).toBe(false); // lower bound 87.1%
    expect(meetsTarget({ cards: 40, correct: 40 }, 0.88)).toBe(true); // 91.2%
  });

  test("within-interval, the alternative: the interval reaches the target", () => {
    // 34 of 40 = 85%, Wilson 70.9-92.9: reaches 0.88 and 0.90, not 0.95.
    expect(meetsTarget({ cards: 40, correct: 34 }, 0.88, "within-interval")).toBe(true);
    expect(meetsTarget({ cards: 40, correct: 34 }, 0.95, "within-interval")).toBe(false);
    expect(meetsTarget({ cards: 100, correct: 60 }, 0.88, "within-interval")).toBe(false);
  });

  test("heldOutVerdict needs both bands, and moves with the targets, the rule and the minimum", () => {
    const bands = { accept: { cards: 150, correct: 147 }, notElement: { cards: 60, correct: 60 } };
    expect(heldOutVerdict(bands)).toEqual({ pass: true, accept: true, notElement: true });
    expect(heldOutVerdict(bands, { typePrecision: 0.9, nonePrecision: 0.95 })).toEqual({ pass: false, accept: true, notElement: false });
    expect(heldOutVerdict(bands, TIER1_TARGETS, "lower-bound", 100)).toEqual({ pass: false, accept: true, notElement: false });
    expect(heldOutVerdict({ accept: { cards: 0, correct: 0 }, notElement: { cards: 50, correct: 50 } }).pass).toBe(false);
  });

  test("verdictOf reads a record's counts, so the targets can change without rescoring", () => {
    const record: HeldOutRecord = {
      corpora: [{ corpus: "viewer", sourceCommit: "0".repeat(40), cards: 290, accept: { cards: 4, correct: 4 }, notElement: { cards: 23, correct: 22 } }],
      run: "clef@x",
      cards: 290,
      specVersion: "0.12.0",
      date: "2026-11-16",
      serving: { provider: "cloudflare-workers-ai", upstream: null },
      criteriaDigest: "d".repeat(64),
      accept: { cards: 4, correct: 4 },
      notElement: { cards: 23, correct: 22 },
    };
    // The B5 counts of the earlier (spec-0.12.0, modelling-rules) defaults: too small to pass now.
    expect(verdictOf(record).pass).toBe(false);
    expect(verdictOf(record, TIER1_TARGETS, "within-interval").pass).toBe(false);
    expect(verdictOf(record, TIER1_TARGETS, "within-interval", 0).pass).toBe(true);
  });

  test("RANKING_TARGETS: a band's lower bound must be 10 points above the escalate band's precision (#1602)", () => {
    expect(RANKING_TARGETS).toEqual({ lift: 0.1 });
    expect(RANKING_MIN_CARDS).toBe(30);
    expect(RANKING_FLOOR_MIN_CARDS).toBe(10);
    // The five held-out corpora under spec 0.17.0: accept 158 of 174 against escalate 430 of 620 (69.4%), lower bound 85.6%.
    expect(separatesFromRest({ cards: 174, correct: 158, restCards: 620, restCorrect: 430 })).toBe(true);
    // Not-element 229 of 244 (lower bound 90.1%) against the same escalate band.
    expect(separatesFromRest({ cards: 244, correct: 229, restCards: 620, restCorrect: 430 })).toBe(true);
    // The same band against an escalate band that is itself right 85% of the time does not separate.
    expect(separatesFromRest({ cards: 174, correct: 158, restCards: 620, restCorrect: 527 })).toBe(false);
    // A band under the minimum, or with nothing to compare to, never does, however right.
    expect(separatesFromRest({ cards: 29, correct: 29, restCards: 100, restCorrect: 10 })).toBe(false);
    expect(separatesFromRest({ cards: 100, correct: 100, restCards: 0, restCorrect: 0 })).toBe(false);
    // A looser lift moves the verdict without rescoring.
    expect(separatesFromRest({ cards: 174, correct: 158, restCards: 620, restCorrect: 527 }, 0)).toBe(true);
  });

  test("rankingMeets: a corpus with a real band that ranks under its escalate band breaks the pooled pass", () => {
    const pooled = { cards: 174, correct: 158, restCards: 620, restCorrect: 430 };
    const fine = { cards: 63, correct: 59, restCards: 94, restCorrect: 64 };
    // jaeger-ui's accept band (11 cards) is only just above its escalate band; miniflux's 2 cards say nothing.
    const small = { cards: 2, correct: 1, restCards: 159, restCorrect: 109 };
    expect(rankingMeets(pooled, [fine, small])).toBe(true);
    const inverted = { cards: 40, correct: 24, restCards: 80, restCorrect: 60 };
    expect(rankingMeets(pooled, [fine, inverted])).toBe(false);
    expect(rankingMeets({ ...pooled, correct: 120 }, [fine])).toBe(false);
  });

  test("modeOf stages a held-out default, hides for a not-element band verified alone, and suggests otherwise", () => {
    const t = { layer: 0.7, type: 0.5, none: 0.7 };
    expect(modeOf("q", "m", { q: { m: { ...t, fit: "in-sample" } } })).toBe("suggest");
    expect(modeOf("q", "m", { q: { m: { ...t, fit: "held-out" } } })).toBe("stage");
    expect(modeOf("q", "other", { q: { m: { ...t, fit: "held-out" } } })).toBe("suggest");
    expect(modeOf("q", "m", { q: { m: { ...t, fit: "in-sample", heldOutBands: ["not-element"] } } })).toBe("hide");
    expect(modeOf("q", "m", { q: { m: { ...t, fit: "in-sample", heldOutBands: ["accept"] } } })).toBe("suggest");
    expect(modeOf("q", "m", { q: { m: { ...t, fit: "in-sample", heldOutBands: ["accept", "not-element"] } } })).toBe("stage");
    expect(heldOutBandsOf({ fit: "held-out" })).toEqual(["accept", "not-element"]);
    expect(heldOutBandsOf(undefined)).toEqual([]);
  });
});
