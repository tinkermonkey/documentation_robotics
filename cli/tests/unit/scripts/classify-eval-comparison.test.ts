/**
 * An experiment against its baseline, and the list of every experiment (scripts/classify-eval/lib/comparison.ts,
 * lib/experiment-list.ts, the registry's baselineOf, #1901): picking the baseline and refusing what can't be
 * compared, the per-card split, pairing the judge's verdicts, the plain verdict, the report, and the list kept
 * in step with the registry. Pure functions and temporary folders; no model calls.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { predictionsOf } from "../../../scripts/classify-eval/compare-experiment.js";
import type { ArmCard } from "../../../scripts/classify-eval/lib/arms.js";
import {
  callOf,
  comparisonRefusal,
  comparisonReport,
  comparisonVerdict,
  corporaCompared,
  costComparison,
  endToEndComparison,
  overlapRefusal,
  pairJudgments,
  perCardComparison,
  perCardScope,
  unansweredNotes,
  type EndToEndComparison,
  type EndToEndSide,
  type ExperimentComparison,
} from "../../../scripts/classify-eval/lib/comparison.js";
import { experimentList, LIST_FILE, readForList, resultOf, roleOf, sourceText, staleness } from "../../../scripts/classify-eval/lib/experiment-list.js";
import {
  baselineOf,
  cbmCompatible,
  configKey,
  entryDigest,
  registryDir,
  updateEntry,
  writeEntry,
  type CorpusBuild,
  type ExperimentConfiguration,
  type ExperimentEntry,
} from "../../../scripts/classify-eval/lib/experiment-registry.js";
import { parseCbmVersion, detectCbmVersion } from "../../../scripts/classify-eval/lib/cbm-version.js";
import type { Judgment, VerdictsFile } from "../../../scripts/classify-eval/lib/judge.js";
import type { Gold, Prediction } from "../../../scripts/classify-eval/lib/types.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "classify-eval-comparison-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = () => {
  const d = path.join(tmp, `r${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
};

const cfg = (over: Partial<ExperimentConfiguration> = {}): ExperimentConfiguration => ({
  backend: "cloudflare:clef",
  qset: null,
  kindNarrow: true,
  tier0: true,
  effort: null,
  agentModel: "opus",
  corpora: ["jaeger-ui", "miniflux", "umami"],
  limit: null,
  ...over,
});

function entry(id: string, over: Partial<ExperimentEntry> = {}, config: Partial<ExperimentConfiguration> = {}): ExperimentEntry {
  const configuration = cfg(config);
  return {
    schema: 1,
    id,
    name: id,
    changes: `what ${id} changes`,
    source: { kind: "branch", location: "/r", ref: "origin/main", commit: "a".repeat(40) },
    configuration,
    configKey: configKey(configuration),
    rerunOf: null,
    created: "2026-12-13T10:00:00.000Z",
    updated: "2026-12-13T10:00:00.000Z",
    status: "complete",
    note: null,
    checkout: null,
    perCard: { tag: id, maxUsd: 1, corpora: {} },
    outputs: [],
    cost: { perCardUsd: 0 },
    endToEnd: null,
    comparison: null,
    ...over,
  };
}

const at = (minute: number) => `2026-12-13T10:${String(minute).padStart(2, "0")}:00.000Z`;

describe("the baseline of an arm", () => {
  const base = entry("base", { created: at(1) });
  const exp = entry("exp", { created: at(2) }, { tier0: false, kindNarrow: false });
  const later = entry("later-rule", { created: at(3) });
  const test = entry("test", { created: at(0), testRun: true });
  const running = entry("running", { created: at(0), status: "running" });
  const haiku = entry("haiku", { created: at(0) }, { backend: "claude-haiku", effort: "medium" });

  it("is the earliest complete run of the arm with the suggestions on, never a test run or another arm", () => {
    expect(baselineOf([later, exp, base, test, running, haiku], exp.configuration)?.id).toBe("base");
    expect(baselineOf([exp, test], exp.configuration)).toBeNull();
    expect(baselineOf([haiku, base], haiku.configuration)?.id).toBe("haiku");
  });

  it("refuses a test run, a run still going or failed, and an arm with no baseline; compares a partial run", () => {
    expect(comparisonRefusal([base, test], test)).toEqual({ refusal: expect.stringContaining("test is a test run") });
    expect(comparisonRefusal([base, running], running)).toEqual({ refusal: expect.stringContaining("running") });
    expect(comparisonRefusal([base, { ...exp, status: "failed", note: "data changed" }], { ...exp, status: "failed", note: "data changed" })).toEqual({ refusal: expect.stringContaining("data changed") });
    expect(comparisonRefusal([exp], exp)).toEqual({ refusal: expect.stringContaining("no baseline is registered") });
    expect(comparisonRefusal([base, exp], { ...exp, status: "partial" })).toEqual({ baseline: base, picked: "arm" });
  });

  it("is found on a run that covers the experiment's corpora, never one that covers fewer, and keeps the qset strict", () => {
    const eight = ["dr-cli", "eshop", "fastapi", "jaeger-ui", "miniflux", "petclinic", "umami", "viewer"];
    const wide = entry("wide", { created: at(1) }, { corpora: eight });
    const narrow = entry("narrow", { created: at(2) }, { tier0: false, kindNarrow: false });
    expect(baselineOf([narrow, wide], narrow.configuration)?.id).toBe("wide");
    expect(baselineOf([narrow, wide], wide.configuration)?.id).toBe("wide");
    expect(baselineOf([narrow], { ...narrow.configuration, corpora: eight })).toBeNull();
    expect(baselineOf([wide], { ...narrow.configuration, qset: "dr-qset-2" })).toBeNull();
    expect(comparisonRefusal([narrow, wide], narrow)).toEqual({ baseline: wide, picked: "arm" });
    const wideExp = entry("wide-exp", { created: at(3) }, { corpora: eight, tier0: false });
    expect(comparisonRefusal([narrow, wideExp, base], wideExp, "base")).toEqual({ refusal: expect.stringContaining("base was not run on dr-cli, eshop, fastapi, petclinic, viewer") });
  });

  it("compares on the experiment's corpora, names the baseline's others, and refuses a pair with no held-out corpus in common", () => {
    const wide = entry("wide", {}, { corpora: ["miniflux", "umami", "viewer"] });
    const narrow = entry("narrow", {}, { corpora: ["umami", "miniflux"] });
    expect(corporaCompared(narrow, wide)).toEqual({ compared: ["miniflux", "umami"], baselineOnly: ["viewer"] });
    const roles = new Map([["miniflux", "held-out"], ["viewer", "seen"]]);
    expect(overlapRefusal(["miniflux", "viewer"], roles)).toBeNull();
    expect(overlapRefusal(["viewer"], roles)).toContain("share no held-out corpus (compared: viewer)");
  });

  it("refuses to compare the baseline with itself", () => {
    expect(comparisonRefusal([base, exp], base)).toEqual({ refusal: expect.stringContaining("is its arm's baseline") });
  });

  it("takes a named baseline only from the same arm, complete, not a test run and not the experiment", () => {
    const all = [base, exp, later, test, haiku, running];
    expect(comparisonRefusal(all, exp, "later-rule")).toEqual({ baseline: later, picked: "named" });
    expect(comparisonRefusal(all, exp, "nope")).toEqual({ refusal: "no experiment nope is registered" });
    expect(comparisonRefusal(all, exp, "exp")).toEqual({ refusal: "exp can't be its own baseline" });
    expect(comparisonRefusal(all, exp, "test")).toEqual({ refusal: expect.stringContaining("never a baseline") });
    expect(comparisonRefusal(all, exp, "haiku")).toEqual({ refusal: expect.stringContaining("another arm") });
    expect(comparisonRefusal(all, exp, "running")).toEqual({ refusal: expect.stringContaining("only a complete run") });
  });

  it("digests an entry without its comparison and update time", () => {
    const d = entryDigest(base);
    expect(entryDigest({ ...base, updated: at(9), comparison: { x: 1 } as unknown as ExperimentEntry["comparison"] })).toBe(d);
    expect(entryDigest({ ...base, status: "partial" })).not.toBe(d);
  });
});

const gold = (id: string, layer: string, type: string | null): Gold => ({ card_id: id, layer, element_type: type, rationale: "" }) as unknown as Gold;
const pred = (id: string, layer: string, type: string | null, over: Partial<Prediction> = {}): Prediction =>
  ({
    card_id: id,
    backend: "b",
    layer: { choice: layer, probabilities: {}, confidence: 0.8 },
    element_type: { choice: type, probabilities: {}, confidence: 0.8 },
    significance: { score: 1, probabilities: null },
    concerns: {},
    latency_ms: 100,
    usage: null,
    cost_usd: 0.001,
    error: null,
    ...over,
  }) as Prediction;
const rule = { rule: "r", kind: "decide" as const };

describe("per card", () => {
  // A = baseline, B = experiment. Card 1: the baseline's rule decided it right, the experiment's model wrong.
  // Card 2: the experiment's rule decided it right, the baseline's model wrong. Card 3 and 4: both models, the experiment right on 3.
  const cards: ArmCard[] = [
    { corpus: "c", gold: gold("1", "api", "endpoint"), a: pred("1", "api", "endpoint", { tier0: rule }), b: pred("1", "ux", "view") },
    { corpus: "c", gold: gold("2", "api", "endpoint"), a: pred("2", "ux", "view"), b: pred("2", "api", "endpoint", { tier0: rule }) },
    { corpus: "c", gold: gold("3", "api", "endpoint"), a: pred("3", "ux", "view"), b: pred("3", "api", "endpoint") },
    { corpus: "c", gold: gold("4", "api", "endpoint"), a: pred("4", "api", "endpoint"), b: undefined },
  ];

  it("splits the cards by whose rule decided them, and counts lost and gained from the experiment's side", () => {
    const s = perCardScope("held-out", ["c"], cards);
    expect(s.pools.all.cards).toBe(4);
    expect(s.pools.all.type).toMatchObject({ a: 2, b: 2, lost: 2, gained: 2 });
    expect(s.pools.modelAnswered.cards).toBe(2);
    expect(s.pools.modelAnswered.type).toMatchObject({ lost: 1, gained: 1 });
    expect(s.pools.ruleDecidedBaseline).toMatchObject({ cards: 1, type: { a: 1, b: 0, lost: 1 } });
    expect(s.pools.ruleDecidedExperiment).toMatchObject({ cards: 1, type: { a: 0, b: 1, gained: 1 } });
    // Calibration is on the cards the model answered in both; a missing row has no confidence.
    expect(s.calibration.baseline.layer.n).toBe(2);
    expect(s.calibration.experiment.layer.n).toBe(1);
    expect(s.spend.experiment.rows).toBe(3);
  });

  it("pools the held-out, seen and in-sample corpora apart and keeps each corpus", () => {
    const byCorpus = new Map([
      ["jaeger-ui", cards.map((c) => ({ ...c, corpus: "jaeger-ui" }))],
      ["viewer", cards.map((c) => ({ ...c, corpus: "viewer" }))],
      ["dr-cli", cards.map((c) => ({ ...c, corpus: "dr-cli" }))],
    ]);
    const roles = new Map([
      ["jaeger-ui", "held-out" as const],
      ["viewer", "seen" as const],
      ["dr-cli", "in-sample" as const],
    ]);
    const p = perCardComparison(byCorpus, roles, [], { baseline: { none: "x" }, experiment: { none: "x" } });
    expect(p.scopes.map((s) => [s.scope, s.corpora])).toEqual([
      ["held-out", ["jaeger-ui"]],
      ["seen", ["viewer"]],
      ["in-sample", ["dr-cli"]],
    ]);
    expect(p.corpora.map((s) => s.corpora[0])).toEqual(["jaeger-ui", "viewer", "dr-cli"]);
  });

  it("notes the cards a run has no answer for", () => {
    expect(unansweredNotes(cards, { baseline: "complete", experiment: "partial" })).toEqual(["The experiment (partial) has no answer for 1 of 4 gold cards (a failed call or a card not asked); they count as wrong."]);
  });
});

describe("a paired test's call", () => {
  it("never decides on fewer than six discordant items, and decides at p < 0.05", () => {
    expect(callOf(0, 5)).toBe("too few to tell");
    expect(callOf(0, 6)).toBe("better");
    expect(callOf(6, 0)).toBe("worse");
    expect(callOf(5, 7)).toBe("no difference shown");
  });
});

// End to end: a suite of `ids`, each side counting the questions in `yes`.
const suiteIds = Array.from({ length: 10 }, (_, i) => `q${i}`);
function verdicts(experiment: string, corpus: string, yes: string[], over: Partial<VerdictsFile> = {}): VerdictsFile {
  return {
    format: "dr-completeness-verdicts/1",
    key: `${experiment}/${corpus}@v1:fp:opus`,
    experiment,
    corpus,
    suite: { version: 1, fingerprint: "fp", questions: suiteIds.length },
    agentModel: "opus",
    run: 1,
    model: { path: "/m", sha256: "s" },
    status: "complete",
    questions: suiteIds.map((id, i) => ({ id, area: i < 5 ? "api" : "data", counted: yes.includes(id), verdict: null })),
    ...over,
  };
}
function judgment(experiment: string, corpus: string, over: Partial<Judgment> = {}): Judgment {
  return {
    experiment,
    corpus,
    suiteVersion: 1,
    suiteFingerprint: "fp",
    agentModel: "opus",
    key: `${experiment}/${corpus}@v1:fp:opus`,
    run: 1,
    status: "complete",
    model: { path: "/m", sha256: "s" },
    buildId: `${corpus}-opus`,
    code: { path: "/c", commit: "c" },
    verdicts: `judgments/${experiment}/${corpus}.json`,
    counts: { questions: 10, answered: 10, yes: 0, counted: 0, unanswered: 0 },
    completeness: 0,
    sessions: [],
    cost: { sessions: 1, turns: 5, inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 4, durationMs: 60000, wallMs: 60000, notionalUsd: 1 },
    started: at(0),
    updated: at(0),
    ...over,
  };
}
const build = (corpus: string, over: Partial<CorpusBuild> = {}): CorpusBuild =>
  ({
    id: `${corpus}-opus`,
    corpus,
    test: false,
    status: "complete",
    extraction: { tier1: "cloudflare-workers-ai:clef", tier1Off: null, cards: null, clefEstimateUsd: 2 },
    cost: { turns: 100, inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 4, durationMs: 600000, notionalUsd: 9, clefUsd: 2 },
    model: { elements: 500, relationships: 900, byLayer: {}, unlanded: 0 },
    ...over,
  }) as CorpusBuild;
const side = (id: string, corpora: string[], over: { judgments?: Judgment[]; builds?: CorpusBuild[] } = {}): EndToEndSide => ({
  entry: entry(id),
  judgments: over.judgments ?? corpora.map((c) => judgment(id, c)),
  builds: over.builds ?? corpora.map((c) => build(c)),
});

describe("end to end", () => {
  it("pairs the highest suite version both judged on the same fingerprint and agent model", () => {
    const b = side("base", ["miniflux"], { judgments: [judgment("base", "miniflux"), judgment("base", "miniflux", { suiteVersion: 2, key: "k2" })] });
    const e = side("exp", ["miniflux"], { judgments: [judgment("exp", "miniflux"), judgment("exp", "miniflux", { suiteVersion: 2, key: "k2e" })] });
    const p = pairJudgments("miniflux", b, e);
    expect("reason" in p ? p.reason : p.experiment.suiteVersion).toBe(2);
  });

  it("refuses a corpus not judged by both, judged on another suite, from a test build, from no build, or a Tier-0 build against a Tier-1 one", () => {
    const reason = (b: EndToEndSide, e: EndToEndSide) => {
      const p = pairJudgments("miniflux", b, e);
      return "reason" in p ? p.reason : "paired";
    };
    expect(reason(side("base", []), side("exp", []))).toContain("no complete judgment of either");
    expect(reason(side("base", ["miniflux"]), side("exp", []))).toContain("of the experiment (exp)");
    expect(reason(side("base", ["miniflux"]), side("exp", ["miniflux"], { judgments: [judgment("exp", "miniflux", { status: "incomplete" })] }))).toContain("no complete judgment");
    expect(reason(side("base", ["miniflux"]), side("exp", ["miniflux"], { judgments: [judgment("exp", "miniflux", { suiteFingerprint: "other" })] }))).toContain("different suites");
    expect(reason(side("base", ["miniflux"]), side("exp", ["miniflux"], { judgments: [judgment("exp", "miniflux", { agentModel: "sonnet" })] }))).toContain("no complete judgment");
    expect(reason(side("base", ["miniflux"]), side("exp", ["miniflux"], { builds: [build("miniflux", { test: true })] }))).toContain("test build");
    expect(reason(side("base", ["miniflux"]), side("exp", ["miniflux"], { builds: [] }))).toContain("no recorded build");
    expect(reason(side("base", ["miniflux"]), side("exp", ["miniflux"], { builds: [build("miniflux", { extraction: { tier1: null, tier1Off: "--tier0-only", cards: null, clefEstimateUsd: null } })] }))).toContain("never compared with a Tier-1 one");
    expect(reason(side("base", ["miniflux"]), side("exp", ["miniflux"]))).toBe("paired");
  });

  it("pairs the verdicts by question, per corpus and pooled, with completeness and its interval", () => {
    const files: Record<string, VerdictsFile> = {
      "base/miniflux": verdicts("base", "miniflux", ["q0", "q1"]),
      "exp/miniflux": verdicts("exp", "miniflux", ["q0", "q2", "q3", "q4", "q5"]),
      "base/umami": verdicts("base", "umami", ["q0"]),
      "exp/umami": verdicts("exp", "umami", ["q0", "q1", "q2", "q3", "q4", "q5", "q6"]),
    };
    const read = (j: Judgment) => files[`${j.experiment}/${j.corpus}`] ?? null;
    const e2e = endToEndComparison(["jaeger-ui", "miniflux", "umami"], side("base", ["miniflux", "umami"]), side("exp", ["miniflux", "umami"]), read);
    expect(e2e.corpora[0]).toMatchObject({ corpus: "jaeger-ui", paired: false });
    const mini = e2e.corpora[1];
    expect(mini).toMatchObject({ corpus: "miniflux", paired: true, lost: 1, gained: 4, questions: 10, call: "too few to tell", tier1: true });
    if (mini.paired) {
      expect(mini.baseline.completeness).toBeCloseTo(0.2);
      expect(mini.experiment.completeness).toBeCloseTo(0.5);
      expect(mini.baseline.interval).not.toBeNull();
      expect(mini.byArea).toEqual({ api: { questions: 5, lost: 1, gained: 3 }, data: { questions: 5, lost: 0, gained: 1 } });
    }
    expect(e2e.corpora[2]).toMatchObject({ corpus: "umami", lost: 0, gained: 6, call: "better" });
    expect(e2e.pooled).toMatchObject({ corpora: ["miniflux", "umami"], questions: 20, lost: 1, gained: 10, call: "better" });
    expect(e2e.pooled!.experiment.completeness).toBeCloseTo(12 / 20);
  });

  it("refuses a pair whose verdicts file is missing", () => {
    const e2e = endToEndComparison(["miniflux"], side("base", ["miniflux"]), side("exp", ["miniflux"]), () => null);
    expect(e2e.corpora[0]).toMatchObject({ paired: false, reason: expect.stringContaining("verdicts file is missing") });
    expect(e2e.pooled).toBeNull();
  });
});

describe("the plain verdict", () => {
  const paired = (lost: number, gained: number) => ({ cards: 100, a: 50, b: 50 + gained - lost, lost, gained, p: 0 });
  const heldOut = (lost: number, gained: number) => {
    const s = perCardScope("held-out", ["miniflux"], []);
    s.pools.all = { cards: 100, layer: paired(0, 0), type: paired(lost, gained) };
    return s;
  };
  const e2e = (lost: number, gained: number): EndToEndComparison => ({
    corpora: [],
    pooled: { corpora: ["miniflux"], questions: 30, baseline: { questions: 30, counted: 10, completeness: 1 / 3, interval: null }, experiment: { questions: 30, counted: 10 + gained - lost, completeness: (10 + gained - lost) / 30, interval: null }, lost, gained, p: 0, call: callOf(lost, gained) },
  });
  const none: EndToEndComparison = { corpora: [{ corpus: "miniflux", paired: false, reason: "not judged" }], pooled: null };

  it("is improved only when more complete end to end by a test that can tell, with no loss per card", () => {
    expect(comparisonVerdict(heldOut(0, 0), e2e(0, 8))).toMatchObject({ result: "improved", decidedBy: "end-to-end" });
    expect(comparisonVerdict(heldOut(20, 2), e2e(0, 8))).toMatchObject({ result: "cant-tell", decidedBy: null, reasons: expect.arrayContaining([expect.stringContaining("the maintainer weighs the trade")]) });
  });

  it("is worse when end to end or per card is worse by a test that can tell", () => {
    expect(comparisonVerdict(heldOut(0, 20), e2e(8, 0))).toMatchObject({ result: "worse", decidedBy: "end-to-end" });
    expect(comparisonVerdict(heldOut(20, 2), none)).toMatchObject({ result: "worse", decidedBy: "per-card" });
  });

  it("can't tell from per card alone, or from too few discordant questions, and says why", () => {
    const v = comparisonVerdict(heldOut(2, 20), none);
    expect(v.result).toBe("cant-tell");
    expect(v.reasons.join(" ")).toContain("miniflux: not judged");
    expect(v.reasons.join(" ")).toContain("judged end to end");
    expect(comparisonVerdict(heldOut(0, 0), e2e(0, 5)).result).toBe("cant-tell");
    expect(comparisonVerdict(null, none).reasons).toContain("Per card: no held-out corpus has predictions in both runs.");
  });

  it("can't tell from an end-to-end gain on only some of the held-out corpora", () => {
    const some: EndToEndComparison = { ...e2e(0, 8), corpora: [{ corpus: "umami", paired: false, reason: "no judgment of the experiment" }] };
    const v = comparisonVerdict(heldOut(0, 0), some);
    expect(v).toMatchObject({ result: "cant-tell", decidedBy: null });
    expect(v.reasons.join(" ")).toContain("judge both arms on umami to tell");
    expect(comparisonVerdict(heldOut(0, 0), { ...e2e(8, 0), corpora: some.corpora })).toMatchObject({ result: "worse", decidedBy: "end-to-end" });
  });

  it("leads with the notes it is given", () => {
    expect(comparisonVerdict(heldOut(0, 0), none, ["a note"]).reasons[0]).toBe("a note");
  });
});

describe("a run's predictions on a corpus", () => {
  const run = (predictions: string, answered: number) => ({ predictions, expected: 3, answered, failed: 0, costUsd: 0, dataSha256: "d", finishedAt: null });

  it("are none for a corpus a spend cap stopped the run before, and its cards then count as unanswered", () => {
    expect(predictionsOf(run("data/viewer/pred-*@x.jsonl", 0), fresh()).size).toBe(0);
  });

  it("must exist when the run answered cards, and a resumed run's later row wins", () => {
    const dir = fresh();
    expect(() => predictionsOf(run("pred-x.jsonl", 2), dir)).toThrow("answered 2 cards");
    writeFileSync(path.join(dir, "pred-x.jsonl"), [{ card_id: "c1", layer: "a" }, { card_id: "c1", layer: "b" }].map((r) => JSON.stringify(r)).join("\n") + "\n");
    expect((predictionsOf(run("pred-x.jsonl", 1), dir).get("c1") as unknown as { layer: string }).layer).toBe("b");
  });
});

describe("the report and its cost", () => {
  it("renders the verdict, both measures and the cost, and keeps test builds out of the cost", () => {
    const base = entry("base", { endToEnd: { builds: [build("miniflux"), build("umami", { test: true })] }, cost: { perCardUsd: 1, judge: { sessions: 1, turns: 5, inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 4, durationMs: 1, wallMs: 60000, notionalUsd: 1 } } });
    const exp = entry("exp", {}, { tier0: false, kindNarrow: false });
    const spend = { rows: 4, modelCalls: 3, failed: 0, costUsd: 0.004, meanMs: 100, medianMs: 100 };
    const cost = costComparison(base, exp, { baseline: spend, experiment: spend });
    expect(cost.baseline.builds.map((b) => b.id)).toEqual(["miniflux-opus"]);
    expect(cost.baseline.perCard.usdPerCard).toBeCloseTo(0.001);
    expect(cost.experiment.judge).toBeNull();
    const scope = perCardScope("held-out", ["miniflux"], []);
    const c: ExperimentComparison = {
      schema: 1,
      experiment: "exp",
      baseline: "base",
      baselinePicked: "arm",
      corpora: { compared: ["miniflux"], baselineOnly: ["viewer"] },
      made: at(5),
      inputs: { experiment: entryDigest(exp), baseline: entryDigest(base) },
      report: "comparisons/exp.md",
      verdict: { result: "cant-tell", decidedBy: null, reasons: ["End to end: not compared."] },
      perCard: { scopes: [scope], corpora: [], skipped: [{ corpus: "viewer", reason: "only the baseline has predictions on it" }], ranking: { baseline: { none: "no thresholds" }, experiment: { accept: true, notElement: false, acceptCards: 40, notElementCards: 12 } } },
      endToEnd: { corpora: [{ corpus: "miniflux", paired: false, reason: "not judged" }], pooled: null },
      cost,
    };
    const md = comparisonReport(c, exp, base);
    expect(md).toContain("# exp against base");
    expect(md).toContain("## Verdict: Can't tell");
    expect(md).toContain("- miniflux: not judged");
    expect(md).toContain("Left out: viewer: only the baseline has predictions on it");
    expect(md).toContain("Baseline: none: no thresholds");
    expect(md).toContain("the accept band (40 cards) ranks above the escalate band");
    expect(md).toContain("baseline `miniflux-opus`");
    expect(md).not.toContain("umami-opus");
    expect(md.endsWith("\n")).toBe(true);
  });
});

describe("the list of every experiment", () => {
  const base = entry("base", { created: at(1) });
  const exp = entry("exp", { created: at(2), source: { kind: "branch", location: "/r", ref: "my-rule", commit: "b".repeat(40) } }, { tier0: false, kindNarrow: false });
  const test = entry("test", { created: at(3), testRun: true });
  const lone = entry("lone", { created: at(4) }, { backend: "claude-haiku", effort: "medium", tier0: false, kindNarrow: false });

  it("says each entry's part and its baseline", () => {
    const all = [base, exp, test, lone];
    expect(all.map((e) => roleOf(all, e))).toEqual([
      { role: "baseline", baseline: null },
      { role: "experiment", baseline: "base" },
      { role: "test run", baseline: null },
      { role: "no baseline yet", baseline: null },
    ]);
    expect(resultOf(all, exp)).toBe("not compared yet");
    expect(resultOf(all, base)).toBe("the baseline of its arm");
    expect(resultOf(all, test)).toBe("never compared (a test run)");
  });

  it("names the ref only when it isn't the commit", () => {
    expect(sourceText(exp)).toBe("branch `my-rule` at `bbbbbbb`");
    expect(sourceText(entry("x", { source: { kind: "path", location: "/w", ref: "c".repeat(40), commit: "c".repeat(40) } }))).toBe("path at `ccccccc`");
  });

  it("shows a comparison's result, and marks it stale when either entry changed or the arm's baseline moved", () => {
    const compared: ExperimentEntry = {
      ...exp,
      comparison: { schema: 1, baseline: "base", baselinePicked: "arm", made: at(5), inputs: { experiment: entryDigest(exp), baseline: entryDigest(base) }, report: "comparisons/exp.md", verdict: { result: "worse", decidedBy: "per-card", reasons: ["r"] } },
    };
    expect(staleness([base, compared], compared)).toBeNull();
    expect(resultOf([base, compared], compared)).toBe("**worse** against `base`, by per-card ([report](comparisons/exp.md))");
    expect(staleness([{ ...base, status: "partial" as const, created: at(0) }, entry("base2", { created: at(0) }), compared], compared)).toContain("the arm's baseline is now base2");
    expect(staleness([{ ...base, note: "rerun" }, compared], compared)).toBe("the baseline changed since it was made");
    expect(staleness([compared], compared)).toContain("no longer registered");
    expect(resultOf([{ ...base, note: "x" }, compared], compared)).toContain("**stale**");
  });

  it("lists every entry with its details, and a registry file it can't read as a row of its own", () => {
    const md = experimentList([base, exp], [{ file: "broken.json", error: "Unexpected token" }]);
    expect(md).toContain("| `exp` | experiment against `base` | complete | branch `my-rule` at `bbbbbbb` | cloudflare:clef; suggestions off; agent opus; jaeger-ui, miniflux, umami | not compared yet |");
    expect(md).toContain("| `broken.json` | unreadable |");
    expect(md).toContain("## exp\n\n- **Changes:** what exp changes");
    expect(md.endsWith("\n")).toBe(true);
    expect(md).not.toMatch(/[ \t]$/m);
    expect(experimentList([])).toContain("| (none yet) |");
  });

  it("is regenerated whenever the registry is written", () => {
    const dir = fresh();
    writeEntry(dir, base);
    expect(readFileSync(path.join(dir, LIST_FILE), "utf8")).toContain("| `base` | baseline |");
    writeEntry(dir, exp);
    updateEntry(dir, "exp", (e) => {
      e.note = "a note";
    });
    const list = readFileSync(path.join(dir, LIST_FILE), "utf8");
    expect(list).toContain("| `exp` | experiment against `base` |");
    expect(list).toContain("Note: a note");
    writeFileSync(path.join(dir, "broken.json"), "{");
    writeEntry(dir, test);
    expect(readFileSync(path.join(dir, LIST_FILE), "utf8")).toContain("| `broken.json` | unreadable |");
    expect(existsSync(path.join(dir, `${LIST_FILE}.${process.pid}.tmp`))).toBe(false);
  });

  it("never loses an entry to a list that fails to regenerate", () => {
    const dir = fresh();
    writeFileSync(path.join(dir, "odd.json"), JSON.stringify({ id: "odd", created: "2026-01-01T00:00:00Z" }));
    expect(() => writeEntry(dir, base)).not.toThrow();
    expect(existsSync(path.join(dir, "base.json"))).toBe(true);
  });

  it("is current with the committed registry (regenerate it with bun experiment.ts list)", () => {
    const dir = registryDir(path.resolve(import.meta.dir, "../../../scripts/classify-eval"));
    const { entries, unreadable } = readForList(dir);
    expect(readFileSync(path.join(dir, LIST_FILE), "utf8")).toBe(experimentList(entries, unreadable));
  });
});

describe("the codebase-memory version of an experiment (#2410)", () => {
  const on = (version: string | null) => ({ cbmVersion: version });
  it("reads the version from `codebase-memory-mcp --version`", () => {
    expect(parseCbmVersion("codebase-memory-mcp 0.13.0\n")).toBe("0.13.0");
    expect(parseCbmVersion("nothing")).toBeNull();
    expect(detectCbmVersion("cbm", () => "codebase-memory-mcp 0.12.1")).toBe("0.12.1");
    expect(
      detectCbmVersion("cbm", () => {
        throw new Error("not found");
      })
    ).toBeNull();
  });

  it("is compatible when the versions match or one is unknown", () => {
    expect(cbmCompatible("0.13.0", "0.13.0")).toBe(true);
    expect(cbmCompatible("0.13.0", null)).toBe(true);
    expect(cbmCompatible(undefined, "0.12.1")).toBe(true);
    expect(cbmCompatible("0.12.1", "0.13.0")).toBe(false);
  });

  it("picks the earliest complete baseline on the experiment's version, never one on another version", () => {
    const old = entry("old", { created: "2026-12-01T00:00:00Z", status: "complete", ...on("0.12.1") });
    const next = entry("next", { created: "2026-12-10T00:00:00Z", status: "complete", ...on("0.13.0") });
    const unknown = entry("unknown", { created: "2026-11-01T00:00:00Z", status: "complete", ...on(null) });
    const exp = entry("exp", { created: "2026-12-20T00:00:00Z", status: "complete", ...on("0.13.0") });
    expect(baselineOf([old, next, exp], exp.configuration, "0.13.0")?.id).toBe("next");
    expect(baselineOf([old, next, exp], exp.configuration, "0.12.1")?.id).toBe("old");
    // a version nobody ran on: only baselines of unknown version can serve it
    expect(baselineOf([old, next], exp.configuration, "0.14.0")).toBeNull();
    expect(baselineOf([old, next, unknown], exp.configuration, "0.14.0")?.id).toBe("unknown");
    // an experiment of unknown version keeps the earliest complete baseline
    expect(baselineOf([old, next], exp.configuration)?.id).toBe("old");
  });

  it("picks a baseline recorded later on the experiment's version, before an unmarked run made earlier", () => {
    const exp = entry("exp", { created: "2026-12-10T00:00:00Z", status: "complete", ...on("0.13.0") });
    const rerecorded = entry("rerecorded", { created: "2026-12-21T00:00:00Z", status: "complete", ...on("0.13.0"), recordedBaseline: true });
    expect(baselineOf([exp, rerecorded], exp.configuration, "0.13.0")?.id).toBe("rerecorded");
  });

  it("compares with the arm's baseline on the same version; a named one on another version is allowed", () => {
    const old = entry("old", { created: "2026-12-01T00:00:00Z", status: "complete", ...on("0.12.1") });
    const next = entry("next", { created: "2026-12-10T00:00:00Z", status: "complete", ...on("0.13.0") });
    const exp = entry("exp", { created: "2026-12-20T00:00:00Z", status: "complete", ...on("0.13.0") });
    const picked = comparisonRefusal([old, next, exp], exp);
    expect("baseline" in picked && picked.baseline.id).toBe("next");
    const named = comparisonRefusal([old, next, exp], exp, "old");
    expect("baseline" in named && named.picked).toBe("named");
  });

  it("lists the version and drops a ref that only abbreviates the commit", () => {
    const e = entry("e", { ...on("0.13.0"), source: { kind: "branch", location: "/r", ref: "6fab409", commit: "6fab409735cf12747977ac85cc73789a1e49b0a6" } });
    expect(sourceText(e)).toBe("branch at `6fab409`");
    expect(experimentList([e])).toContain("codebase-memory 0.13.0");
  });
});
