/**
 * An extraction experiment against its baseline (#1901): the pure parts of `compare-experiment.ts`. No files,
 * no model calls. The rule for what "improved" means is docs/analyzers/EXTRACTION_EVALUATION.md's "Judging a
 * difference against the baseline":
 *
 * - **Per card**: layer and end-to-end type accuracy against gold, paired, with the exact McNemar test, as
 *   `compare.ts`. Split, through lib/arms.ts (one definition of "a rule decided it"), into the cards the model
 *   answered in both runs and the cards a Tier 0 rule decided in either. Calibration of each run on the cards
 *   the model answered in both. The held-out corpora, pooled, decide; seen and in-sample corpora are reported
 *   apart.
 * - **End to end**: the judge's verdicts paired by question, per held-out corpus and pooled; completeness with
 *   Wilson intervals (`scoreJudgments`). Only when both were judged on the same suite version and fingerprint
 *   and agent model, from builds that both used Tier 1 or both did not, neither a test build; otherwise the
 *   corpus is refused, and the reason recorded.
 * - **Too few to tell**: fewer than six discordant items can't reach p < 0.05 two-sided, so they never decide.
 * - **Cost** is reported beside the verdict, never netted against it.
 *
 * In every pair A is the baseline and B the experiment, so `lost` counts what the experiment got wrong that the
 * baseline got right, and `gained` the reverse.
 */
import { accuracyOf, mcnemar, runCalibration, spendOf, splitOf, type Accuracy, type ArmCard, type Calibration, type Paired, type Spend } from "./arms.js";
import type { CorpusRole } from "./corpora.js";
import { armKey, baselineOf, cbmDiffers, coversCorpora, type ComparisonSummary, type CorpusBuild, type ExperimentEntry } from "./experiment-registry.js";
import { scoreJudgments, type CompletenessScore, type Judgment, type JudgeCost, type VerdictsFile } from "./judge.js";

export const COMPARISON_SCHEMA = 1;

/** Fewer discordant items than this can't reach p < 0.05 two-sided (six all one way gives 0.031): "too few to tell". */
export const MIN_DISCORDANT = 6;
export const ALPHA = 0.05;

// ---------------------------------------------------------------------------------------------------------
// The baseline

/** The arm in words, for a refusal: what `armKey` keys on. */
export function armText(e: Pick<ExperimentEntry, "configuration">): string {
  const c = e.configuration;
  return [c.backend, ...(c.effort ? [`effort ${c.effort}`] : []), c.qset ? `qset ${c.qset}` : "the default qset", `agent model ${c.agentModel}`, ...(c.limit ? [`limit ${c.limit}`] : [])].join(", ");
}

/** The corpora a comparison pairs (the experiment's, all of which its baseline covers) and the baseline's own left out. */
export function corporaCompared(experiment: Pick<ExperimentEntry, "configuration">, baseline: Pick<ExperimentEntry, "configuration">): { compared: string[]; baselineOnly: string[] } {
  const exp = new Set(experiment.configuration.corpora);
  return {
    compared: [...experiment.configuration.corpora].filter((c) => baseline.configuration.corpora.includes(c)).sort(),
    baselineOnly: baseline.configuration.corpora.filter((c) => !exp.has(c)).sort(),
  };
}

/** Why a pair can't be judged on its corpora: none of the corpora it compares is held out, and the held-out corpora decide. */
export function overlapRefusal(compared: string[], roles: Map<string, string>): string | null {
  return compared.some((c) => roles.get(c) === "held-out")
    ? null
    : `the two share no held-out corpus (compared: ${compared.join(", ") || "none"}): the held-out corpora decide, so there is nothing to judge on`;
}

export type BaselineChoice = { baseline: ExperimentEntry; picked: "arm" | "named" } | { refusal: string };

/**
 * The baseline an experiment is compared with, or why it can't be compared. `named` is `--baseline`: it must be a
 * complete, non-test entry of the same arm. Without it, the baseline is the one `baselineOf` picks for the arm.
 */
export function comparisonRefusal(entries: ExperimentEntry[], experiment: ExperimentEntry, named?: string): BaselineChoice {
  if (experiment.testRun) return { refusal: `${experiment.id} is a test run (testRun): a test entry is never compared with a baseline, nor is it one` };
  // A partial run (a cap reached, some calls failed) is compared: its unanswered cards count as wrong, and the verdict says how many.
  if (experiment.status === "running" || experiment.status === "failed")
    return { refusal: `${experiment.id} is ${experiment.status}: ${experiment.status === "running" ? "wait for its per-card run to end" : `its run failed (${experiment.note ?? "no reason recorded"}); run it again`} before comparing it` };
  if (named) {
    const b = entries.find((e) => e.id === named);
    if (!b) return { refusal: `no experiment ${named} is registered` };
    if (b.id === experiment.id) return { refusal: `${named} can't be its own baseline` };
    if (b.testRun) return { refusal: `${named} is a test run (testRun): a test entry is never a baseline` };
    if (armKey(b.configuration) !== armKey(experiment.configuration))
      return { refusal: `${named} is of another arm (${armText(b)}) than ${experiment.id} (${armText(experiment)}): baselines are keyed by configuration, so a result is compared only with its own arm's` };
    if (!coversCorpora(b.configuration, experiment.configuration))
      return { refusal: `${named} was not run on ${experiment.configuration.corpora.filter((c) => !b.configuration.corpora.includes(c)).join(", ")}: a baseline covers every corpus of the experiment it is compared with` };
    if (b.status !== "complete") return { refusal: `${named} is ${b.status}: only a complete run is a baseline` };
    // Named across codebase-memory versions is allowed (it is how a CBM upgrade is measured): the report and the verdict say so.
    return { baseline: b, picked: "named" };
  }
  const b = baselineOf(entries, experiment.configuration, experiment.cbmVersion);
  if (!b) return { refusal: `no baseline is registered for ${experiment.id}'s arm (${armText(experiment)}${experiment.cbmVersion ? `, codebase-memory ${experiment.cbmVersion}` : ""}): a baseline is a complete run of the arm with the suggestions on` };
  if (b.id === experiment.id) return { refusal: `${experiment.id} is its arm's baseline (the earliest complete run of ${armText(experiment)} with the suggestions on): compare an experiment of the arm against it` };
  return { baseline: b, picked: "arm" };
}

// ---------------------------------------------------------------------------------------------------------
// Per card

export type ScopeName = "held-out" | "seen" | "in-sample";

/** The cards of one pool, paired: accuracy with its McNemar tests. */
export interface PoolResult extends Accuracy {
  cards: number;
}

export interface CalibrationSummary {
  n: number;
  brier: number | null;
  ece: number | null;
}

const calSummary = (c: Calibration): CalibrationSummary => ({ n: c.n, brier: c.brier, ece: c.ece });

/** A scope (the held-out corpora pooled, the seen, the in-sample, or one corpus) of the per-card comparison. */
export interface PerCardScope {
  scope: ScopeName | "corpus";
  corpora: string[];
  pools: {
    /** Every gold card (a missing row or a failed call is wrong). */
    all: PoolResult;
    /** Cards neither run's Tier 0 rule decided: the model answered them in both. */
    modelAnswered: PoolResult;
    /** Cards the baseline's Tier 0 rule decided with no model call. */
    ruleDecidedBaseline: PoolResult;
    /** Cards the experiment's Tier 0 rule decided with no model call. */
    ruleDecidedExperiment: PoolResult;
  };
  /** Each run's self-reported confidence on the cards the model answered in both (lib/arms.ts `runCalibration`). */
  calibration: { baseline: { layer: CalibrationSummary; type: CalibrationSummary }; experiment: { layer: CalibrationSummary; type: CalibrationSummary } };
  spend: { baseline: Spend; experiment: Spend };
}

const pool = (cards: ArmCard[]): PoolResult => ({ cards: cards.length, ...accuracyOf(cards) });
const swap = (c: ArmCard): ArmCard => ({ ...c, a: c.b, b: c.a });

/** One scope's comparison over cards paired with A the baseline and B the experiment. */
export function perCardScope(scope: PerCardScope["scope"], corpora: string[], cards: ArmCard[]): PerCardScope {
  const byBaseline = splitOf(cards);
  // The experiment's own rules, through the same split: swap the runs, split, swap back.
  const byExperiment = splitOf(cards.map(swap));
  const experimentDecided = new Set(byExperiment.ruleDecided.map((c) => `${c.corpus}:${c.gold.card_id}`));
  const modelAnswered = byBaseline.modelAsked.filter((c) => !experimentDecided.has(`${c.corpus}:${c.gold.card_id}`));
  const cal = (pick: (c: ArmCard) => ArmCard["a"]) => {
    const r = runCalibration(modelAnswered.map((c) => ({ p: pick(c), gold: c.gold })));
    return { layer: calSummary(r.layer), type: calSummary(r.type) };
  };
  return {
    scope,
    corpora,
    pools: {
      all: pool(cards),
      modelAnswered: pool(modelAnswered),
      ruleDecidedBaseline: pool(byBaseline.ruleDecided),
      ruleDecidedExperiment: pool(byExperiment.ruleDecided.map(swap)),
    },
    calibration: { baseline: cal((c) => c.a), experiment: cal((c) => c.b) },
    spend: { baseline: spendOf(cards.map((c) => c.a)), experiment: spendOf(cards.map((c) => c.b)) },
  };
}

/** The ranking verdict of one run on the held-out corpora (`rankingMeets`), or why there is none. */
export type RankingVerdict = { accept: boolean; notElement: boolean; acceptCards: number; notElementCards: number } | { none: string };

export interface PerCardComparison {
  /** The held-out corpora pooled (decides), the seen ones pooled, the in-sample ones pooled: each only when it has cards. */
  scopes: PerCardScope[];
  /** Each corpus alone. */
  corpora: PerCardScope[];
  /** Corpora left out, and why (no predictions in one run, scored against different data). */
  skipped: { corpus: string; reason: string }[];
  /** The held-out ranking verdict of each run (Tier 1's bands; a backend with no thresholds has none). */
  ranking: { baseline: RankingVerdict; experiment: RankingVerdict };
}

/** Per card, by scope and by corpus, from each corpus's paired cards and the corpora's roles. */
export function perCardComparison(
  byCorpus: Map<string, ArmCard[]>,
  roles: Map<string, CorpusRole>,
  skipped: PerCardComparison["skipped"],
  ranking: PerCardComparison["ranking"],
): PerCardComparison {
  const names = [...byCorpus.keys()];
  const scopes: PerCardScope[] = [];
  for (const s of ["held-out", "seen", "in-sample"] as const) {
    const corpora = names.filter((c) => (roles.get(c) ?? "in-sample") === s);
    if (corpora.length) scopes.push(perCardScope(s, corpora, corpora.flatMap((c) => byCorpus.get(c)!)));
  }
  return { scopes, corpora: names.map((c) => perCardScope("corpus", [c], byCorpus.get(c)!)), skipped, ranking };
}

/** Cards a run has no answer for (no row, or a failed call): they count as wrong. A note for the verdict when any run has some. */
export function unansweredNotes(cards: ArmCard[], status: { baseline: string; experiment: string }): string[] {
  const missing = (pick: (c: ArmCard) => ArmCard["a"]) => cards.filter((c) => !pick(c) || pick(c)!.error).length;
  const out: string[] = [];
  for (const [name, n, st] of [
    ["baseline", missing((c) => c.a), status.baseline],
    ["experiment", missing((c) => c.b), status.experiment],
  ] as const)
    if (n) out.push(`The ${name}${st === "complete" ? "" : ` (${st})`} has no answer for ${n} of ${cards.length} gold cards (a failed call or a card not asked); they count as wrong.`);
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// End to end

/** What one side of an end-to-end pair has for a corpus: its judgments and builds, and a way to read verdicts files. */
export interface EndToEndSide {
  entry: ExperimentEntry;
  judgments: Judgment[];
  builds: CorpusBuild[];
}

export type PairCall = "better" | "worse" | "no difference shown" | "too few to tell";

export interface PairedCorpus {
  corpus: string;
  paired: true;
  suiteVersion: number;
  suiteFingerprint: string;
  agentModel: string;
  /** The judgments paired, by key and run. */
  baselineJudgment: { key: string; run: number; buildId: string | null };
  experimentJudgment: { key: string; run: number; buildId: string | null };
  /** Whether the judged builds used Tier 1 (both the same, or they would not be paired). */
  tier1: boolean;
  questions: number;
  baseline: CompletenessScore;
  experiment: CompletenessScore;
  /** Questions the baseline's model answered and the experiment's didn't. */
  lost: number;
  /** Questions the experiment's model answered and the baseline's didn't. */
  gained: number;
  p: number;
  call: PairCall;
  /** Discordant questions by area. */
  byArea: Record<string, { questions: number; lost: number; gained: number }>;
}

export interface RefusedCorpus {
  corpus: string;
  paired: false;
  reason: string;
}

export interface EndToEndComparison {
  corpora: (PairedCorpus | RefusedCorpus)[];
  /** The held-out corpora that paired, pooled; null when none did. */
  pooled: { corpora: string[]; questions: number; baseline: CompletenessScore; experiment: CompletenessScore; lost: number; gained: number; p: number; call: PairCall } | null;
}

/** The call a paired test makes: too few discordant items never decide; otherwise p < ALPHA decides which way. */
export function callOf(lost: number, gained: number): PairCall {
  if (lost + gained < MIN_DISCORDANT) return "too few to tell";
  if (mcnemar(lost, gained) >= ALPHA) return "no difference shown";
  return gained > lost ? "better" : "worse";
}

/** The complete judgments of a corpus on the entry's agent model, latest run per key. */
function completeJudgments(side: EndToEndSide, corpus: string): Judgment[] {
  const latest = new Map<string, Judgment>();
  for (const j of side.judgments) {
    if (j.corpus !== corpus || j.status !== "complete" || j.agentModel !== side.entry.configuration.agentModel) continue;
    const prev = latest.get(j.key);
    if (!prev || j.run > prev.run) latest.set(j.key, j);
  }
  return [...latest.values()];
}

const describe = (js: Judgment[]) => (js.length ? js.map((j) => `suite v${j.suiteVersion} ${j.suiteFingerprint} on ${j.agentModel}`).join("; ") : "none");

/**
 * The judgments to pair for a corpus: the highest suite version both judged on the same fingerprint and agent
 * model, completely; then the judged builds must both use Tier 1 or both not, and neither be a test build.
 */
export function pairJudgments(corpus: string, baseline: EndToEndSide, experiment: EndToEndSide): { baseline: Judgment; experiment: Judgment; tier1: boolean } | { reason: string } {
  const jb = completeJudgments(baseline, corpus);
  const je = completeJudgments(experiment, corpus);
  if (!jb.length || !je.length) {
    const missing = !jb.length && !je.length ? "either" : !jb.length ? `the baseline (${baseline.entry.id})` : `the experiment (${experiment.entry.id})`;
    return { reason: `no complete judgment of ${missing} on ${corpus} on the arm's agent model (${experiment.entry.configuration.agentModel}): build and judge it first (build-model.ts, judge.ts)` };
  }
  if (baseline.entry.configuration.agentModel !== experiment.entry.configuration.agentModel)
    return { reason: `agent models differ (${baseline.entry.configuration.agentModel} against ${experiment.entry.configuration.agentModel}): a different agent model is a different experiment` };
  const matches = je
    .map((e) => ({ e, b: jb.find((b) => b.suiteVersion === e.suiteVersion && b.suiteFingerprint === e.suiteFingerprint && b.agentModel === e.agentModel) }))
    .filter((m): m is { e: Judgment; b: Judgment } => !!m.b)
    .sort((x, y) => y.e.suiteVersion - x.e.suiteVersion);
  if (!matches.length) return { reason: `judged on different suites or agent models: the baseline on ${describe(jb)}, the experiment on ${describe(je)}; judge both on the same suite version and fingerprint` };
  const { b, e } = matches[0];
  const buildOf = (side: EndToEndSide, j: Judgment) => (j.buildId ? side.builds.find((x) => x.id === j.buildId) : undefined);
  const bb = buildOf(baseline, b);
  const be = buildOf(experiment, e);
  for (const [side, j, build] of [
    ["baseline", b, bb],
    ["experiment", e, be],
  ] as const) {
    if (!build) return { reason: `the ${side}'s judged model of ${corpus} (${j.model.path}) came from no recorded build: whether it used Tier 1 can't be told, so it is not paired` };
    if (build.test) return { reason: `the ${side}'s judged model of ${corpus} is a test build (${build.id}): a test build is never compared` };
  }
  const t1b = bb!.extraction.tier1 !== null;
  const t1e = be!.extraction.tier1 !== null;
  if (t1b !== t1e) return { reason: `one judged build used Tier 1 and the other didn't (baseline ${bb!.id}: ${t1b ? bb!.extraction.tier1 : `Tier 0 only, ${bb!.extraction.tier1Off ?? "no reason recorded"}`}; experiment ${be!.id}: ${t1e ? be!.extraction.tier1 : `Tier 0 only, ${be!.extraction.tier1Off ?? "no reason recorded"}`}): a Tier-0 build is never compared with a Tier-1 one` };
  return { baseline: b, experiment: e, tier1: t1b };
}

/** Pair two verdicts files of one suite by question id. */
export function pairVerdicts(baseline: VerdictsFile, experiment: VerdictsFile): { lost: number; gained: number; questions: number; byArea: PairedCorpus["byArea"] } | { reason: string } {
  const b = new Map(baseline.questions.map((q) => [q.id, q]));
  const ids = experiment.questions.map((q) => q.id);
  if (ids.length !== b.size || ids.some((id) => !b.has(id))) return { reason: `the verdicts files hold different questions (${b.size} against ${ids.length}) though their fingerprints match: re-judge one` };
  let lost = 0;
  let gained = 0;
  const byArea: PairedCorpus["byArea"] = {};
  for (const q of experiment.questions) {
    const x = b.get(q.id)!.counted;
    const y = q.counted;
    const area = (byArea[q.area] ??= { questions: 0, lost: 0, gained: 0 });
    area.questions++;
    if (x && !y) {
      lost++;
      area.lost++;
    }
    if (!x && y) {
      gained++;
      area.gained++;
    }
  }
  return { lost, gained, questions: ids.length, byArea };
}

/**
 * End to end over the held-out corpora: per corpus the pair, or why there is none, and the pooled pair. `read`
 * reads a judgment's verdicts file (null when it is missing).
 */
export function endToEndComparison(corpora: string[], baseline: EndToEndSide, experiment: EndToEndSide, read: (j: Judgment) => VerdictsFile | null): EndToEndComparison {
  const out: EndToEndComparison["corpora"] = [];
  const filesB: VerdictsFile[] = [];
  const filesE: VerdictsFile[] = [];
  for (const corpus of corpora) {
    const pair = pairJudgments(corpus, baseline, experiment);
    if ("reason" in pair) {
      out.push({ corpus, paired: false, reason: pair.reason });
      continue;
    }
    const fb = read(pair.baseline);
    const fe = read(pair.experiment);
    if (!fb || !fe) {
      out.push({ corpus, paired: false, reason: `a verdicts file is missing (${[...(fb ? [] : [pair.baseline.verdicts]), ...(fe ? [] : [pair.experiment.verdicts])].join(", ")})` });
      continue;
    }
    const v = pairVerdicts(fb, fe);
    if ("reason" in v) {
      out.push({ corpus, paired: false, reason: v.reason });
      continue;
    }
    const agentModel = pair.experiment.agentModel;
    const sb = scoreJudgments([fb], agentModel).pooled;
    const se = scoreJudgments([fe], agentModel).pooled;
    filesB.push(fb);
    filesE.push(fe);
    out.push({
      corpus,
      paired: true,
      suiteVersion: pair.experiment.suiteVersion,
      suiteFingerprint: pair.experiment.suiteFingerprint,
      agentModel,
      baselineJudgment: { key: pair.baseline.key, run: pair.baseline.run, buildId: pair.baseline.buildId ?? null },
      experimentJudgment: { key: pair.experiment.key, run: pair.experiment.run, buildId: pair.experiment.buildId ?? null },
      tier1: pair.tier1,
      questions: v.questions,
      baseline: strip(sb),
      experiment: strip(se),
      lost: v.lost,
      gained: v.gained,
      p: mcnemar(v.lost, v.gained),
      call: callOf(v.lost, v.gained),
      byArea: v.byArea,
    });
  }
  const paired = out.filter((c): c is PairedCorpus => c.paired);
  if (!paired.length) return { corpora: out, pooled: null };
  const agentModel = paired[0].agentModel;
  const lost = paired.reduce((n, c) => n + c.lost, 0);
  const gained = paired.reduce((n, c) => n + c.gained, 0);
  return {
    corpora: out,
    pooled: {
      corpora: paired.map((c) => c.corpus),
      questions: paired.reduce((n, c) => n + c.questions, 0),
      baseline: strip(scoreJudgments(filesB, agentModel).pooled),
      experiment: strip(scoreJudgments(filesE, agentModel).pooled),
      lost,
      gained,
      p: mcnemar(lost, gained),
      call: callOf(lost, gained),
    },
  };
}

const strip = (s: CompletenessScore & { corpora?: string[] }): CompletenessScore => ({ questions: s.questions, counted: s.counted, completeness: s.completeness, interval: s.interval });

// ---------------------------------------------------------------------------------------------------------
// Cost

export interface BuildCost {
  id: string;
  corpus: string;
  status: string;
  tier1: string | null;
  turns: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  durationMs: number | null;
  notionalUsd: number | null;
  clefUsd: number;
  elements: number | null;
}

export interface SideCost {
  /** What the backend billed for the per-card run, and per card over the rows it wrote. */
  perCard: { usd: number; rows: number; usdPerCard: number | null; modelCalls: number; meanMs: number | null; medianMs: number | null };
  /** Each build that isn't a test build. */
  builds: BuildCost[];
  /** The judge's sessions over every judgment of the entry. */
  judge: JudgeCost | null;
}

export interface CostComparison {
  baseline: SideCost;
  experiment: SideCost;
}

function buildCost(b: CorpusBuild): BuildCost {
  return {
    id: b.id,
    corpus: b.corpus,
    status: b.status,
    tier1: b.extraction?.tier1 ?? null,
    turns: b.cost?.turns ?? null,
    inputTokens: b.cost?.inputTokens ?? null,
    outputTokens: b.cost?.outputTokens ?? null,
    cacheReadTokens: b.cost?.cacheReadTokens ?? null,
    cacheCreationTokens: b.cost?.cacheCreationTokens ?? null,
    durationMs: b.cost?.durationMs ?? null,
    notionalUsd: b.cost?.notionalUsd ?? null,
    clefUsd: b.cost?.clefUsd ?? 0,
    elements: b.model?.elements ?? null,
  };
}

/** One side's cost: the per-card run's spend (from its predictions: `spendOf`), its builds, its judge. */
export function sideCost(entry: ExperimentEntry, spend: Spend): SideCost {
  const builds = ((entry.endToEnd?.builds ?? []) as CorpusBuild[]).filter((b) => !b.test).map(buildCost);
  return {
    perCard: { usd: spend.costUsd, rows: spend.rows, usdPerCard: spend.rows ? spend.costUsd / spend.rows : null, modelCalls: spend.modelCalls, meanMs: spend.meanMs, medianMs: spend.medianMs },
    builds,
    judge: (entry.cost?.judge as JudgeCost | undefined) ?? null,
  };
}

export function costComparison(baseline: ExperimentEntry, experiment: ExperimentEntry, spend: { baseline: Spend; experiment: Spend }): CostComparison {
  return { baseline: sideCost(baseline, spend.baseline), experiment: sideCost(experiment, spend.experiment) };
}

// ---------------------------------------------------------------------------------------------------------
// The verdict

const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
const pText = (p: number) => (p < 0.001 ? "< 0.001" : p.toFixed(3));

/** A paired accuracy measure in words: baseline -> experiment, lost / gained, p, and the call. */
export function pairedText(name: string, p: Paired): string {
  const call = callOf(p.lost, p.gained);
  return `${name}: ${pct(p.cards ? p.a / p.cards : 0)} -> ${pct(p.cards ? p.b / p.cards : 0)} over ${p.cards} cards; the experiment lost ${p.lost} and gained ${p.gained} (p ${pText(p.p)}): ${call}`;
}

/**
 * The plain verdict by the measures doc's rule. An experiment improves extraction when, on the held-out corpora
 * pooled (every one of them judged for both), its models are more complete than the baseline's by a paired test
 * that can tell, and per card shows no loss. It is worse when end to end is worse by a test that can tell (on
 * the corpora paired), or when per card (held out, every card, layer or type) is worse and end to end is not
 * better. More complete end to end but worse per card is a trade the maintainer weighs: can't tell. Anything
 * else can't be told: per card alone never makes an improvement, since completeness is the measure the decision
 * put first. Cost is reported, never netted. `notes` lead the reasons (data changed since the runs, a partial
 * run's unanswered cards).
 */
export function comparisonVerdict(heldOut: PerCardScope | null, endToEnd: EndToEndComparison, notes: string[] = []): ComparisonSummary["verdict"] {
  const reasons: string[] = [...notes];
  const e2e = endToEnd.pooled;
  if (e2e) {
    reasons.push(
      `End to end, held out (${e2e.corpora.join(", ")}): completeness ${pct(e2e.baseline.completeness)} -> ${pct(e2e.experiment.completeness)} over ${e2e.questions} questions; the experiment lost ${e2e.lost} and gained ${e2e.gained} (p ${pText(e2e.p)}): ${e2e.call}.`,
    );
  } else {
    reasons.push(`End to end: not compared. ${endToEnd.corpora.map((c) => (c.paired ? "" : `${c.corpus}: ${c.reason}`)).filter(Boolean).join("; ") || "no held-out corpus to judge on"}.`);
  }
  for (const c of endToEnd.corpora) if (e2e && !c.paired) reasons.push(`End to end, ${c.corpus} not paired: ${c.reason}.`);
  let cardLoss = false;
  if (heldOut) {
    const { layer, type } = heldOut.pools.all;
    reasons.push(`Per card, held out (${heldOut.corpora.join(", ")}), ${pairedText("type accuracy end to end", type)}; ${pairedText("layer accuracy", layer)}.`);
    cardLoss = callOf(type.lost, type.gained) === "worse" || callOf(layer.lost, layer.gained) === "worse";
  } else {
    reasons.push("Per card: no held-out corpus has predictions in both runs.");
  }
  if (e2e?.call === "worse") return { result: "worse", decidedBy: "end-to-end", reasons };
  if (e2e?.call === "better") {
    const unpaired = endToEnd.corpora.filter((c) => !c.paired).map((c) => c.corpus);
    if (unpaired.length) {
      reasons.push(
        `More complete end to end on ${e2e.corpora.length} of ${endToEnd.corpora.length} held-out corpora: an improvement is judged on all of them pooled; judge both arms on ${unpaired.join(", ")} to tell.`,
      );
      return { result: "cant-tell", decidedBy: null, reasons };
    }
    if (cardLoss) {
      reasons.push("More complete end to end but worse per card: the maintainer weighs the trade.");
      return { result: "cant-tell", decidedBy: null, reasons };
    }
    return { result: "improved", decidedBy: "end-to-end", reasons };
  }
  if (cardLoss) return { result: "worse", decidedBy: "per-card", reasons };
  if (heldOut && callOf(heldOut.pools.all.type.lost, heldOut.pools.all.type.gained) === "better")
    reasons.push("Per card it is better, but an improvement is judged end to end (docs/analyzers/EXTRACTION_EVALUATION.md): judge both arms' models to tell.");
  return { result: "cant-tell", decidedBy: null, reasons };
}

// ---------------------------------------------------------------------------------------------------------
// The record

export interface ExperimentComparison extends ComparisonSummary {
  experiment: string;
  /** The corpora paired (the experiment's) and the baseline's own that were left out. */
  corpora: { compared: string[]; baselineOnly: string[] };
  perCard: PerCardComparison;
  endToEnd: EndToEndComparison;
  cost: CostComparison;
}

// ---------------------------------------------------------------------------------------------------------
// The report

const ci = (s: CompletenessScore) => `${pct(s.completeness)} (${s.counted}/${s.questions}${s.interval ? `; ${pct(s.interval.lo)}-${pct(s.interval.hi)}` : ""})`;
const acc = (k: number, n: number) => (n ? pct(k / n) : "n/a");
const num = (x: number | null, d = 3) => (x === null ? "n/a" : x.toFixed(d));
const usd = (x: number | null, d = 4) => (x === null ? "n/a" : `$${x.toFixed(d)}`);
const sec = (ms: number | null) => (ms === null ? "n/a" : `${(ms / 1000).toFixed(2)} s`);
const mins = (ms: number | null) => (ms === null ? "n/a" : `${(ms / 60000).toFixed(1)} min`);
const tokens = (x: number | null) => (x === null ? "n/a" : x >= 1e6 ? `${(x / 1e6).toFixed(2)}M` : x >= 1e3 ? `${(x / 1e3).toFixed(1)}k` : String(x));

const POOL_ROWS: [keyof PerCardScope["pools"], string][] = [
  ["all", "every gold card"],
  ["modelAnswered", "answered by the model in both runs"],
  ["ruleDecidedBaseline", "decided by a Tier 0 rule in the baseline"],
  ["ruleDecidedExperiment", "decided by a Tier 0 rule in the experiment"],
];

function scopeTable(s: PerCardScope): string[] {
  const md = [
    "| Cards | Count | Layer, baseline | Layer, experiment | Lost / gained | p | Type, baseline | Type, experiment | Lost / gained | p |",
    "|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const [key, label] of POOL_ROWS) {
    const r = s.pools[key];
    md.push(
      `| ${label} | ${r.cards} | ${acc(r.layer.a, r.cards)} | ${acc(r.layer.b, r.cards)} | ${r.layer.lost} / ${r.layer.gained} | ${pText(r.layer.p)} | ${acc(r.type.a, r.cards)} | ${acc(r.type.b, r.cards)} | ${r.type.lost} / ${r.type.gained} | ${pText(r.type.p)} |`,
    );
  }
  return md;
}

function rankingText(r: RankingVerdict): string {
  if ("none" in r) return `none: ${r.none}`;
  const says = (ok: boolean) => (ok ? "ranks above the escalate band" : "does not rank above the escalate band by the target");
  return `the accept band (${r.acceptCards} cards) ${says(r.accept)}; the not-element band (${r.notElementCards} cards) ${says(r.notElement)}`;
}

/** The comparison as a markdown report. */
export function comparisonReport(c: ExperimentComparison, experiment: ExperimentEntry, baseline: ExperimentEntry): string {
  const RESULT = { improved: "Improved", worse: "Worse", "cant-tell": "Can't tell" } as const;
  const md: string[] = [
    `# ${experiment.id} against ${baseline.id}`,
    "",
    `Generated ${c.made} by \`compare-experiment.ts\` from the registry, the prediction files and the judge's verdicts files; no model was called. ` +
      `In every pair the baseline is A and the experiment B: "lost" counts what the experiment got wrong that the baseline got right, "gained" the reverse, and p is the exact two-sided McNemar test on those. ` +
      `Fewer than ${MIN_DISCORDANT} discordant items are too few to tell. The held-out corpora decide; seen and in-sample corpora are shown apart. How a result is judged: docs/analyzers/EXTRACTION_EVALUATION.md.`,
    "",
    `- **Experiment:** \`${experiment.id}\`: ${experiment.changes}`,
    `- **Baseline:** \`${baseline.id}\` (${c.baselinePicked === "arm" ? "the arm's baseline: its earliest complete run with the suggestions on" : "named with --baseline"}): ${baseline.changes}`,
    `- **Codebase-memory:** baseline ${baseline.cbmVersion ?? "unknown"}, experiment ${experiment.cbmVersion ?? "unknown"}${cbmDiffers(baseline.cbmVersion, experiment.cbmVersion) ? ": **different versions**, so the difference includes the analyzer itself" : ""}.`,
    `- **Arm:** ${armText(experiment)}. Suggestions: baseline Tier 0 ${baseline.configuration.tier0 ? "on" : "off"}, kind rule ${baseline.configuration.kindNarrow ? "on" : "off"}; experiment Tier 0 ${experiment.configuration.tier0 ? "on" : "off"}, kind rule ${experiment.configuration.kindNarrow ? "on" : "off"}.`,
    `- **Corpora compared:** ${c.corpora.compared.join(", ")}${c.corpora.baselineOnly.length ? `; the baseline's ${c.corpora.baselineOnly.join(", ")} left out (the experiment was not run on them)` : ""}.`,
    `- **Sources:** baseline at \`${baseline.source.commit.slice(0, 7)}\`, experiment at \`${experiment.source.commit.slice(0, 7)}\`.`,
    "",
    `## Verdict: ${RESULT[c.verdict.result]}${c.verdict.decidedBy ? ` (by ${c.verdict.decidedBy})` : ""}`,
    "",
    ...c.verdict.reasons.map((r) => `- ${r}`),
    "",
    "Cost is reported below, never netted against the verdict.",
    "",
    "## End to end",
    "",
  ];
  const e2e = c.endToEnd;
  if (e2e.corpora.some((x) => x.paired)) {
    md.push("| Corpus | Suite | Tier 1 | Questions | Baseline completeness | Experiment completeness | Lost / gained | p | Call |", "|---|---|---|---|---|---|---|---|---|");
    for (const x of e2e.corpora)
      md.push(
        x.paired
          ? `| ${x.corpus} | v${x.suiteVersion} ${x.suiteFingerprint} on ${x.agentModel} | ${x.tier1 ? "yes" : "no"} | ${x.questions} | ${ci(x.baseline)} | ${ci(x.experiment)} | ${x.lost} / ${x.gained} | ${pText(x.p)} | ${x.call} |`
          : `| ${x.corpus} | not paired: ${x.reason} | | | | | | | |`,
      );
    if (e2e.pooled) md.push(`| **pooled** (${e2e.pooled.corpora.join(", ")}) | | | ${e2e.pooled.questions} | ${ci(e2e.pooled.baseline)} | ${ci(e2e.pooled.experiment)} | ${e2e.pooled.lost} / ${e2e.pooled.gained} | ${pText(e2e.pooled.p)} | ${e2e.pooled.call} |`);
    md.push("", "Completeness is the share of questions answered yes with confidence, with its Wilson 95% interval. Discordant questions by area:", "");
    for (const x of e2e.corpora) {
      if (!x.paired) continue;
      const areas = Object.entries(x.byArea).filter(([, a]) => a.lost || a.gained);
      md.push(`- ${x.corpus}: ${areas.length ? areas.map(([k, a]) => `${k} lost ${a.lost}, gained ${a.gained} of ${a.questions}`).join("; ") : "none"}`);
    }
  } else {
    md.push("Not compared: no held-out corpus has judgments of both that can be paired.", "", ...e2e.corpora.map((x) => `- ${x.corpus}: ${x.paired ? "paired" : x.reason}`));
  }
  md.push("", "## Per card", "");
  if (c.perCard.skipped.length) md.push(...c.perCard.skipped.map((s) => `- Left out: ${s.corpus}: ${s.reason}`), "");
  const SCOPE_TITLE = { "held-out": "Held out, pooled (decides)", seen: "Seen, pooled (reported apart)", "in-sample": "In-sample, pooled (context)", corpus: "" } as const;
  for (const s of c.perCard.scopes) {
    md.push(`### ${SCOPE_TITLE[s.scope]}: ${s.corpora.join(", ")}`, "", ...scopeTable(s), "");
    const cal = s.calibration;
    md.push(
      "| Calibration, on the cards the model answered in both | Cards | Brier (lower is better) | Expected calibration error |",
      "|---|---|---|---|",
      `| layer, baseline | ${cal.baseline.layer.n} | ${num(cal.baseline.layer.brier)} | ${num(cal.baseline.layer.ece)} |`,
      `| layer, experiment | ${cal.experiment.layer.n} | ${num(cal.experiment.layer.brier)} | ${num(cal.experiment.layer.ece)} |`,
      `| type, baseline | ${cal.baseline.type.n} | ${num(cal.baseline.type.brier)} | ${num(cal.baseline.type.ece)} |`,
      `| type, experiment | ${cal.experiment.type.n} | ${num(cal.experiment.type.brier)} | ${num(cal.experiment.type.ece)} |`,
      "",
    );
  }
  md.push(`Held-out ranking verdicts (Tier 1's bands at the default thresholds, \`rankingMeets\`):`, "", `- Baseline: ${rankingText(c.perCard.ranking.baseline)}`, `- Experiment: ${rankingText(c.perCard.ranking.experiment)}`, "");
  md.push("### Each corpus", "", "| Corpus | Cards | Layer, baseline | Layer, experiment | Lost / gained | p | Type, baseline | Type, experiment | Lost / gained | p |", "|---|---|---|---|---|---|---|---|---|---|");
  for (const s of c.perCard.corpora) {
    const r = s.pools.all;
    md.push(`| ${s.corpora[0]} | ${r.cards} | ${acc(r.layer.a, r.cards)} | ${acc(r.layer.b, r.cards)} | ${r.layer.lost} / ${r.layer.gained} | ${pText(r.layer.p)} | ${acc(r.type.a, r.cards)} | ${acc(r.type.b, r.cards)} | ${r.type.lost} / ${r.type.gained} | ${pText(r.type.p)} |`);
  }
  md.push("", "## Cost", "", "| Per card | Spend | Rows | Per card | Model calls | Mean latency | Median latency |", "|---|---|---|---|---|---|---|");
  for (const [name, side] of [
    ["baseline", c.cost.baseline],
    ["experiment", c.cost.experiment],
  ] as const) {
    const p = side.perCard;
    md.push(`| ${name} | ${usd(p.usd, 2)} | ${p.rows} | ${usd(p.usdPerCard)} | ${p.modelCalls} | ${sec(p.meanMs)} | ${sec(p.medianMs)} |`);
  }
  const builds = [...c.cost.baseline.builds.map((b) => ["baseline", b] as const), ...c.cost.experiment.builds.map((b) => ["experiment", b] as const)];
  md.push("");
  if (builds.length) {
    md.push("| Build | Status | Tier 1 | Turns | Input / output tokens | Cache read / written | Time | Notional (not billed) | Clef | Elements |", "|---|---|---|---|---|---|---|---|---|---|");
    for (const [name, b] of builds)
      md.push(`| ${name} \`${b.id}\` | ${b.status} | ${b.tier1 ?? "no"} | ${b.turns ?? "n/a"} | ${tokens(b.inputTokens)} / ${tokens(b.outputTokens)} | ${tokens(b.cacheReadTokens)} / ${tokens(b.cacheCreationTokens)} | ${mins(b.durationMs)} | ${usd(b.notionalUsd, 2)} | ${usd(b.clefUsd, 2)} | ${b.elements ?? "n/a"} |`);
  } else md.push("No builds of either.");
  md.push("");
  const judges = [
    ["baseline", c.cost.baseline.judge],
    ["experiment", c.cost.experiment.judge],
  ] as const;
  if (judges.some(([, j]) => j)) {
    md.push("| Judge | Sessions | Turns | Input / output tokens | Cache read / written | Time | Notional (not billed) |", "|---|---|---|---|---|---|---|");
    for (const [name, j] of judges)
      if (j) md.push(`| ${name} | ${j.sessions} | ${j.turns} | ${tokens(j.inputTokens)} / ${tokens(j.outputTokens)} | ${tokens(j.cacheReadTokens)} / ${tokens(j.cacheCreationTokens)} | ${mins(j.wallMs)} | ${usd(j.notionalUsd, 2)} |`);
  } else md.push("No judgments of either.");
  md.push("");
  return md.join("\n");
}
