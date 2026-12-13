/**
 * An extraction experiment against its baseline, in one report (#1901). No model calls, no paid runs: it reads
 * what the registry, the prediction files and the judge's verdicts files record.
 *
 *   bun compare-experiment.ts <id> [--baseline <id>] [--registry <dir>] [--dry-run]
 *
 * The baseline is the one its arm has (`baselineOf`: the earliest complete run of the same backend, effort,
 * agent model and corpora with the suggestions on), or `--baseline <id>` of the same arm. A test run is never
 * compared, nor a baseline. The report covers per card (paired accuracy split by rule-decided and
 * model-answered cards, calibration, the held-out ranking verdicts), end to end (completeness from the judge's
 * verdicts, paired by question, only on the same suite version, fingerprint and agent model) and cost, and
 * ends in a plain verdict by docs/analyzers/EXTRACTION_EVALUATION.md's rule. It is written into the
 * experiment's registry entry (`comparison`) and as `experiments/comparisons/<id>.md`, and the list of every
 * experiment is regenerated with it. `--dry-run` prints the report and writes nothing.
 *
 * Exit codes: 0 compared, 1 refused (the reason is printed), 2 usage.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { rankingMeets, thresholdsFor } from "../../src/analyzers/classifier/bands.js";
import { spendOf, type ArmCard } from "./lib/arms.js";
import { goldOf, rankingPoints, resolveRun } from "./lib/bands.js";
import {
  COMPARISON_SCHEMA,
  comparisonRefusal,
  comparisonReport,
  comparisonVerdict,
  costComparison,
  endToEndComparison,
  perCardComparison,
  unansweredNotes,
  type ExperimentComparison,
  type PerCardComparison,
  type RankingVerdict,
} from "./lib/comparison.js";
import { loadCorpora } from "./lib/corpora.js";
import { harnessDir } from "./lib/env.js";
import { entryDigest, readEntries, registryDir, updateEntry, type CorpusBuild, type ExperimentEntry } from "./lib/experiment-registry.js";
import { flagStr, parseFlags, readJsonl } from "./lib/io.js";
import type { Judgment, VerdictsFile } from "./lib/judge.js";
import type { Prediction } from "./lib/types.js";

const say = (line: string) => console.error(line);

/** A run's prediction file stem (`claude-haiku@<tag>`), from the path the registry records (`data/<corpus>/pred-<stem>.jsonl`). */
export function runOf(predictions: string): string {
  return path.basename(predictions).replace(/^pred-/, "").replace(/\.jsonl$/, "");
}

/** Each corpus both runs predicted on, paired card by card against gold (A the baseline, B the experiment). */
function pairedCards(baseline: ExperimentEntry, experiment: ExperimentEntry): { byCorpus: Map<string, ArmCard[]>; skipped: PerCardComparison["skipped"] } {
  const byCorpus = new Map<string, ArmCard[]>();
  const skipped: PerCardComparison["skipped"] = [];
  const corpora = [...new Set([...Object.keys(baseline.perCard.corpora), ...Object.keys(experiment.perCard.corpora)])].sort();
  for (const corpus of corpora) {
    const rb = baseline.perCard.corpora[corpus];
    const re = experiment.perCard.corpora[corpus];
    if (!rb || !re) {
      skipped.push({ corpus, reason: `only the ${rb ? "baseline" : "experiment"} has predictions on it` });
      continue;
    }
    if (rb.dataSha256 !== re.dataSha256) {
      skipped.push({ corpus, reason: `the two runs were scored against different cards, facts or gold (data ${rb.dataSha256.slice(0, 8)} against ${re.dataSha256.slice(0, 8)}): not a pair` });
      continue;
    }
    const read = (file: string) => {
      const abs = path.resolve(harnessDir(), file);
      if (!existsSync(abs)) throw new Error(`${abs} is missing: the registry names it as a run's predictions`);
      // A resumed run's later row for a card replaces the earlier one.
      return new Map(readJsonl<Prediction>(abs).map((p) => [p.card_id, p]));
    };
    const pb = read(rb.predictions);
    const pe = read(re.predictions);
    byCorpus.set(
      corpus,
      [...goldOf(corpus).values()].map((gold) => ({ corpus, gold, a: pb.get(gold.card_id), b: pe.get(gold.card_id) })),
    );
  }
  return { byCorpus, skipped };
}

/** A run's ranking verdict over the held-out corpora, as held-out.ts gives it, or why it has none. */
function rankingOf(entry: ExperimentEntry, heldOut: string[]): RankingVerdict {
  const runs = [...new Set(heldOut.map((c) => entry.perCard.corpora[c]?.predictions).filter((p): p is string => !!p).map(runOf))];
  if (!heldOut.length || !runs.length) return { none: "no predictions on a held-out corpus" };
  if (runs.length > 1) return { none: `its held-out prediction files are of more than one run (${runs.join(", ")})` };
  try {
    const run = resolveRun({ run: runs[0], corpora: heldOut.join(",") });
    const t = run.qset && run.canonicalModel ? thresholdsFor(run.qset, run.canonicalModel) : null;
    if (!t) return { none: `no Tier 1 thresholds for ${run.qset ?? "no question set"} x ${run.canonicalModel ?? run.run.split("@")[0]}: bands are a decision model's` };
    const per = run.corpora.map((c) => rankingPoints(c.cards, t));
    const pooled = rankingPoints(run.corpora.flatMap((c) => c.cards), t);
    return {
      accept: rankingMeets(pooled.accept, per.map((p) => p.accept)),
      notElement: rankingMeets(pooled.notElement, per.map((p) => p.notElement)),
      acceptCards: pooled.accept.cards,
      notElementCards: pooled.notElement.cards,
    };
  } catch (e) {
    return { none: e instanceof Error ? e.message : String(e) };
  }
}

/** A judgment's verdicts file (the judge records it relative to classify-eval, or absolute), or null when missing. */
function verdictsReader(j: Judgment): VerdictsFile | null {
  const abs = path.resolve(harnessDir(), j.verdicts);
  return existsSync(abs) ? (JSON.parse(readFileSync(abs, "utf8")) as VerdictsFile) : null;
}

export function compare(entries: ExperimentEntry[], experiment: ExperimentEntry, baseline: ExperimentEntry, picked: "arm" | "named", reportPath: string): ExperimentComparison {
  const roles = new Map(loadCorpora().map((c) => [c.corpus, c.role] as const));
  const { byCorpus, skipped } = pairedCards(baseline, experiment);
  const heldOut = [...byCorpus.keys()].filter((c) => roles.get(c) === "held-out");
  const perCard = perCardComparison(byCorpus, roles, skipped, { baseline: rankingOf(baseline, heldOut), experiment: rankingOf(experiment, heldOut) });
  const side = (e: ExperimentEntry) => ({ entry: e, judgments: (e.endToEnd?.judgments ?? []) as Judgment[], builds: (e.endToEnd?.builds ?? []) as CorpusBuild[] });
  const e2eCorpora = experiment.configuration.corpora.filter((c) => roles.get(c) === "held-out");
  const endToEnd = endToEndComparison(e2eCorpora, side(baseline), side(experiment), verdictsReader);
  const heldScope = perCard.scopes.find((s) => s.scope === "held-out") ?? null;
  const all = [...byCorpus.values()].flat();
  const cost = costComparison(baseline, experiment, { baseline: spendOf(all.map((c) => c.a)), experiment: spendOf(all.map((c) => c.b)) });
  return {
    schema: COMPARISON_SCHEMA,
    experiment: experiment.id,
    baseline: baseline.id,
    baselinePicked: picked,
    made: new Date().toISOString(),
    inputs: { experiment: entryDigest(experiment), baseline: entryDigest(baseline) },
    report: reportPath,
    verdict: comparisonVerdict(heldScope, endToEnd, unansweredNotes(all, { baseline: baseline.status, experiment: experiment.status })),
    perCard,
    endToEnd,
    cost,
  };
}

function main(): number {
  const [id, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  if (!id || id.startsWith("--")) {
    say("usage: bun compare-experiment.ts <id> [--baseline <id>] [--registry <dir>] [--dry-run]");
    return 2;
  }
  const dir = path.resolve(flagStr(flags, "registry") ?? registryDir(harnessDir()));
  const entries = readEntries(dir);
  const experiment = entries.find((e) => e.id === id);
  if (!experiment) {
    say(`no experiment ${id} in ${dir}`);
    return 1;
  }
  const choice = comparisonRefusal(entries, experiment, flagStr(flags, "baseline"));
  if ("refusal" in choice) {
    say(`Refused: ${choice.refusal}.`);
    return 1;
  }
  const report = path.join("comparisons", `${experiment.id}.md`);
  const c = compare(entries, experiment, choice.baseline, choice.picked, report);
  const text = comparisonReport(c, experiment, choice.baseline);
  console.log(text);
  if (flags["dry-run"]) {
    say("--dry-run: nothing written.");
    return 0;
  }
  mkdirSync(path.join(dir, "comparisons"), { recursive: true });
  writeFileSync(path.join(dir, report), text);
  updateEntry(dir, experiment.id, (e) => {
    e.comparison = c as unknown as ExperimentEntry["comparison"];
  });
  say(`Wrote ${path.join(dir, report)}, the comparison on ${experiment.id}'s entry, and the list of experiments.`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(main());
  } catch (e) {
    say(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
