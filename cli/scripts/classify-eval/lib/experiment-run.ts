/**
 * The pure parts of running an experiment per card: the `classify.ts` arguments for one corpus, the
 * spend left, and counting what a prediction file holds. Dependency-free, so the CLI's test suite can
 * exercise it.
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { ExperimentConfiguration, ExperimentEntry } from "./experiment-registry.js";

export interface ClassifyRun {
  /** Cards still to ask on this corpus (the expected count less the answered): becomes `--limit`. */
  remaining: number;
  /** What the experiment may still spend, in USD: becomes `--max-usd`. */
  maxUsd: number;
  /** `--concurrency`, or null for classify.ts's default. */
  concurrency: number | null;
}

/**
 * The arguments to the checkout's `classify.ts` for one corpus: the configuration's backend and flags, the
 * experiment's id as the tag (predictions land in `pred-<backend>@<tag>.jsonl`), and the spend guard. The
 * run is resumable (classify.ts skips cards already answered), so `--limit` is what is left, not the total.
 */
export function classifyArgsFor(cfg: ExperimentConfiguration, corpus: string, tag: string, run: ClassifyRun): string[] {
  return [
    "classify.ts",
    "--corpus", corpus,
    "--backend", cfg.backend,
    "--tag", tag,
    ...(cfg.kindNarrow ? ["--kind-narrow"] : []),
    ...(cfg.tier0 ? ["--tier0"] : []),
    ...(cfg.qset ? ["--qset", cfg.qset] : []),
    ...(cfg.effort ? ["--effort", cfg.effort] : []),
    "--limit", String(run.remaining),
    "--max-usd", run.maxUsd.toFixed(4),
    ...(run.concurrency ? ["--concurrency", String(run.concurrency)] : []),
  ];
}

/** What the experiment may still spend: the cap less what its predictions have cost, never negative. Null cap: unlimited. */
export function remainingUsd(maxUsd: number | null, spent: number): number {
  return maxUsd === null ? Infinity : Math.max(0, Math.round((maxUsd - spent) * 1e6) / 1e6);
}

/** Cards a corpus's run asks in total: every gold card, or `limit` of them. */
export function expectedCards(goldCards: number, limit: number | null): number {
  return limit === null ? goldCards : Math.min(goldCards, limit);
}

/** The experiment's prediction file in a corpus directory: the one tagged `@<tag>.jsonl`, whatever the backend names it. */
export function findPredictionFile(corpusDir: string, tag: string): string | null {
  if (!existsSync(corpusDir)) return null;
  const hits = readdirSync(corpusDir).filter((f) => f.startsWith("pred-") && f.endsWith(`@${tag}.jsonl`));
  if (hits.length > 1) throw new Error(`more than one prediction file for tag ${tag} in ${corpusDir}: ${hits.join(", ")}`);
  return hits.length ? path.join(corpusDir, hits[0]) : null;
}

/** The run name `held-out.ts --run` and `compare.ts` take: a prediction file's stem, `<backend>@<tag>`. */
export function runNameOf(predictionFile: string): string {
  return path.basename(predictionFile).replace(/^pred-/, "").replace(/\.jsonl$/, "");
}

/**
 * Counts from a prediction file's rows, by card: answered when any row for it has no error (classify.ts
 * counts a card done on the same rule), failed when every row for it errored; cost is every row's, since a
 * failed call may have been billed.
 */
/**
 * The question set ids a run's predictions record, sorted: what a decision-model run asked, the checkout's
 * default included when its configuration named none. Empty for Claude backends, which record no qset.
 */
export function qsetsAsked(preds: { qset?: string }[]): string[] {
  return [...new Set(preds.map((p) => p.qset).filter((q): q is string => !!q))].sort();
}

export function countPredictions(preds: { card_id: string; error?: string | null; cost_usd?: number | null }[]): { answered: number; failed: number; costUsd: number } {
  const ok = new Set<string>();
  const bad = new Set<string>();
  let costUsd = 0;
  for (const p of preds) {
    (p.error ? bad : ok).add(p.card_id);
    costUsd += p.cost_usd ?? 0;
  }
  for (const id of ok) bad.delete(id);
  return { answered: ok.size, failed: bad.size, costUsd: Math.round(costUsd * 1e6) / 1e6 };
}

/**
 * Copy onto `target` (an entry read just now, under the registry lock) only what the per-card runner owns: the
 * run's `status` and `note`, `perCard`, `checkout`, its prediction outputs and `cost.perCardUsd`. Everything else
 * stays as the last writer left it, so a build's or judge's `endToEnd`, `{kind: "model"}` outputs and other
 * `cost` keys, recorded while the runner was between two corpora, are kept. The runner keeps its own copy of the
 * entry in memory and applies that to the file with `updateEntry`; it never writes the copy whole.
 */
export function applyRunnerFields(target: ExperimentEntry, mine: ExperimentEntry): void {
  target.status = mine.status;
  target.note = mine.note;
  target.perCard = mine.perCard;
  target.checkout = mine.checkout;
  target.outputs = [...target.outputs.filter((o) => o.kind !== "predictions"), ...mine.outputs.filter((o) => o.kind === "predictions")];
  target.cost = { ...target.cost, perCardUsd: mine.cost.perCardUsd };
}
