/**
 * The registry of extraction experiments: one committed JSON file per experiment under
 * `cli/scripts/classify-eval/experiments/<id>.json`, so two sessions registering experiments never touch
 * the same file. An experiment is identified by its commit and its per-card configuration; a second run of
 * the same pair is refused unless forced, so none is run twice.
 *
 * The entry has room for later results, so they are added, not reshaped: `outputs` is a list any step
 * appends to, `cost` takes further keys, and `endToEnd` and `comparison` are null until the steps that
 * produce them (the agent-built model and its judged completeness, the comparison with the baseline) fill
 * them in with `updateEntry`. Dependency-free, so the CLI's test suite can exercise it.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ExperimentSource } from "./experiment-source.js";

export const REGISTRY_SCHEMA = 1;

/** How an experiment is run per card. Everything that changes what the run measures is here, and in the key. */
export interface ExperimentConfiguration {
  /** classify.ts backend, e.g. `cloudflare:clef`. */
  backend: string;
  /** The question set; null is the checkout's own current one. */
  qset: string | null;
  kindNarrow: boolean;
  tier0: boolean;
  /** A Claude backend's effort (`--effort`); null for a decision-model backend, which has none. */
  effort: "low" | "medium" | "high" | null;
  /**
   * The model an agent run (the later builder and judge, test runs included) uses, recorded so results are
   * compared only on the same agent model. Per-card runs don't use it; it is part of the key all the same.
   */
  agentModel: string;
  /** Corpora run on, sorted. */
  corpora: string[];
  /** Cards asked per corpus at most (a smoke run); null is every gold card. */
  limit: number | null;
}

export type ExperimentStatus = "running" | "partial" | "complete" | "failed";

/** What one corpus's per-card run produced, counted from its prediction file. */
export interface CorpusRun {
  /** Prediction file, relative to the classify-eval directory (`data/<corpus>/pred-<backend>@<id>.jsonl`). */
  predictions: string;
  /** Gold cards the run was to ask (after `limit`). */
  expected: number;
  /** Predictions answered (rule-decided or model-asked, no error). */
  answered: number;
  /** Predictions that recorded an error. */
  failed: number;
  /** What the backend billed for this corpus's predictions. */
  costUsd: number;
  /** SHA-256 over the corpus's cards, facts and gold when the run finished: what it was scored against. */
  dataSha256: string;
  finishedAt: string | null;
}

/** A thing an experiment produced, for any step to append: `kind` says what (`predictions`, later `model`, `verdicts`, ...). */
export interface ExperimentOutput {
  kind: string;
  corpus: string | null;
  /** Relative to the classify-eval directory. */
  path: string;
}

/** A set-up experiment checkout (the seam a whole-corpus run uses): see lib/experiment-checkout.ts. */
export interface RecordedCheckout {
  dir: string;
  cliDir: string;
  harnessDir: string;
  /** The built `dr` entry point, run as `node <dr> ...`. */
  dr: string;
  cliVersion: string;
  builtAt: string;
}

export interface ExperimentEntry {
  schema: typeof REGISTRY_SCHEMA;
  id: string;
  /** The label the id was made from. */
  name: string;
  /** What the experiment changed: a sentence from whoever ran it. */
  changes: string;
  source: ExperimentSource;
  configuration: ExperimentConfiguration;
  /** Hash of the commit-independent configuration; with `source.commit` it is what makes a run a repeat. */
  configKey: string;
  /** The id this one re-ran, when it was forced. */
  rerunOf: string | null;
  created: string;
  updated: string;
  status: ExperimentStatus;
  /** The reason a run failed or stopped. */
  note: string | null;
  checkout: RecordedCheckout | null;
  perCard: {
    /** The `--tag` its predictions carry. */
    tag: string;
    /** The cap the run was given, in USD. */
    maxUsd: number | null;
    corpora: Record<string, CorpusRun>;
  };
  outputs: ExperimentOutput[];
  /** Spend. `perCardUsd` is the backend's; later steps add their own keys (an agent's turns, tokens and time). */
  cost: { perCardUsd: number } & Record<string, unknown>;
  /** The agent-built model of each corpus and the judge's verdicts; null until they run. */
  endToEnd: Record<string, unknown> | null;
  /** The comparison with the baseline; null until it is made. */
  comparison: Record<string, unknown> | null;
}

/** Lower-case kebab slug for ids and tags: letters, digits and single hyphens. */
export function slugify(text: string): string {
  const s = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return s.slice(0, 40).replace(/-+$/g, "") || "experiment";
}

/** A short stable hash of a configuration (corpora sorted, so their order is no difference). */
export function configKey(c: ExperimentConfiguration): string {
  const canonical = JSON.stringify({ backend: c.backend, qset: c.qset, kindNarrow: c.kindNarrow, tier0: c.tier0, effort: c.effort, agentModel: c.agentModel, corpora: [...c.corpora].sort(), limit: c.limit });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 8);
}

/**
 * The key a baseline is looked up by: everything in the configuration but the suggestions (`kindNarrow`, `tier0`).
 * The "with suggestions" arm and the "without" arm of one backend, effort, agent model and corpora share it, so
 * each is compared only with the other, and a Claude Haiku baseline is never read as the Clef one.
 */
export function armKey(c: ExperimentConfiguration): string {
  const canonical = JSON.stringify({ backend: c.backend, qset: c.qset, effort: c.effort, agentModel: c.agentModel, corpora: [...c.corpora].sort(), limit: c.limit });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 8);
}

/** The registered experiments an experiment with this configuration is compared with: same arm key, any suggestions setting. */
export function comparableTo(entries: ExperimentEntry[], c: ExperimentConfiguration): ExperimentEntry[] {
  const key = armKey(c);
  return entries.filter((e) => armKey(e.configuration) === key);
}

/** `<name>-<commit7>-<key6>`, the registry file name and the prediction tag. A rerun adds `-r<n>`. */
export function experimentId(name: string, commit: string, key: string, run = 1): string {
  return `${slugify(name)}-${commit.slice(0, 7)}-${key.slice(0, 6)}${run > 1 ? `-r${run}` : ""}`;
}

/** The registry directory: `experiments/` beside the harness. */
export function registryDir(harnessRoot: string): string {
  return path.join(harnessRoot, "experiments");
}

export function entryPath(dir: string, id: string): string {
  return path.join(dir, `${id}.json`);
}

/** Parse a registry file, naming it when it isn't JSON: one corrupt entry would otherwise stop every run with no hint of which. */
function parseEntry(file: string): ExperimentEntry {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as ExperimentEntry;
  } catch (e) {
    throw new Error(`the registry entry ${file} is not valid JSON (${e instanceof Error ? e.message : String(e)}): repair it from git or remove it`);
  }
}

export function readEntry(dir: string, id: string): ExperimentEntry | null {
  const file = entryPath(dir, id);
  return existsSync(file) ? parseEntry(file) : null;
}

/** Every entry, oldest first. */
export function readEntries(dir: string): ExperimentEntry[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => parseEntry(path.join(dir, f)))
    .sort((a, b) => a.created.localeCompare(b.created));
}

/** Write an entry (atomically: a half-written file would hide an experiment from the duplicate check). */
export function writeEntry(dir: string, entry: ExperimentEntry): void {
  mkdirSync(dir, { recursive: true });
  const file = entryPath(dir, entry.id);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(entry, null, 2) + "\n");
  renameSync(tmp, file);
}

/** Change an entry in place, as a later step does to add its results; throws when the id isn't registered. */
export function updateEntry(dir: string, id: string, change: (entry: ExperimentEntry) => void): ExperimentEntry {
  const entry = readEntry(dir, id);
  if (!entry) throw new Error(`no experiment ${id} in ${dir}`);
  change(entry);
  entry.updated = new Date().toISOString();
  writeEntry(dir, entry);
  return entry;
}

/** The entries of the same commit and configuration, oldest first. */
export function sameExperiment(entries: ExperimentEntry[], commit: string, key: string): ExperimentEntry[] {
  return entries.filter((e) => e.source.commit === commit && e.configKey === key);
}

/** What stops a run from starting: the same commit and configuration already registered. null when it may go ahead. */
export function refusal(existing: ExperimentEntry[], options: { force: boolean; resume: boolean }): string | null {
  if (!existing.length) return options.resume ? "nothing to resume for this commit and configuration (a different --limit, --corpora, --seen, --backend or --qset is a different configuration); drop --resume to start it" : null;
  const last = existing[existing.length - 1];
  if (options.force) return null;
  if (options.resume) {
    return last.status === "complete" ? `${last.id} is complete: there is nothing to resume (--force runs it again as a new experiment)` : null;
  }
  const said = last.status === "complete" ? "already run" : `already started (${last.status})`;
  return `${last.id} is ${said}: this commit and configuration are registered${last.status === "complete" ? "" : "; --resume continues it"}. --force runs it again as a new experiment.`;
}

/** The next run number for an id's key: 1 for the first, one more than the highest `-r<n>` registered after that (an entry removed from the middle never makes a number come round again). */
export function nextRun(existing: ExperimentEntry[]): number {
  const highest = existing.reduce((n, e) => Math.max(n, Number(/-r(\d+)$/.exec(e.id)?.[1] ?? 1)), existing.length ? 1 : 0);
  return highest + 1;
}

/** An experiment's per-card spend so far, over every corpus. */
export function spentUsd(entry: Pick<ExperimentEntry, "perCard">): number {
  return Object.values(entry.perCard.corpora).reduce((sum, c) => sum + c.costUsd, 0);
}

/** SHA-256 over the named files' bytes (missing files hash as empty), the fingerprint of what a run is scored against. */
export function fingerprintFiles(files: string[]): string {
  const h = createHash("sha256");
  for (const f of files) {
    h.update(path.basename(f));
    h.update("\0");
    if (existsSync(f)) h.update(readFileSync(f));
    h.update("\0");
  }
  return h.digest("hex");
}
