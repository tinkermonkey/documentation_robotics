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
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExperimentSource } from "./experiment-source.js";
import { corpusDir } from "./io.js";
// The list of every experiment is regenerated on every registry write. experiment-list.ts reads this module's
// helpers in its functions only, so the two modules' circular import is safe.
import { writeExperimentList } from "./experiment-list.js";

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
  /**
   * The question set ids its predictions record (decision-model runs; none for Claude backends), so a run whose
   * configuration left the qset to the checkout's default (`qset: null`) still says which one it asked. Absent on
   * entries registered before it was recorded.
   */
  qsetAsked?: string[];
  finishedAt: string | null;
}

/** A thing an experiment produced, for any step to append: `kind` says what (`predictions`, `model`, later `verdicts`, ...). */
export interface ExperimentOutput {
  kind: string;
  corpus: string | null;
  /** Relative to the classify-eval directory, or absolute for what lives outside the repository (a built model). */
  path: string;
}

export type BuildStatus = "running" | "complete" | "max-turns" | "timeout" | "error" | "failed";

/**
 * One build of a corpus's model for an experiment (build-model.ts), appended to `endToEnd.builds`. The agent
 * interprets the experiment's extraction of the corpus's whole repository into a model; `modelDir` is that
 * model, the judge's input. A build stopped by a cap (`max-turns`, `timeout`) still ends with a model: it is
 * what the agent built in the time it had. `failed` means no model was built (set-up or extraction failed).
 */
export interface CorpusBuild {
  /** `<corpus>-<agentModel>`, with `-r<n>` on a forced rebuild: unique within the entry. */
  id: string;
  corpus: string;
  /** The commit of the corpus's repository the build read (its clone's `source_commit`). */
  corpusCommit: string;
  agent: "claude-code";
  agentModel: string;
  agentVersion: string | null;
  /** The codebase-memory version the build's index was made with (`codebase-memory-mcp --version`); null when unknown. */
  cbmVersion?: string | null;
  /** A test run: kept and listed, never a result. */
  test: boolean;
  status: BuildStatus;
  note: string | null;
  /** The built `documentation-robotics/` folder, absolute (in the scratch copy, outside the repository). */
  modelDir: string;
  /** The scratch copy of the corpus's repository the agent worked in: the code the model describes. */
  scratchDir: string;
  /** The experiment checkout's `dr` entry point the extraction and the agent's dr MCP server ran (`node <dr> mcp`). */
  dr: string;
  /** The agent session's stream-json transcript. */
  transcript: string;
  startedAt: string;
  finishedAt: string | null;
  caps: { maxTurns: number; maxMinutes: number; clefCapUsd: number };
  extraction: {
    /** The CLI Tier-1 opt-in used (`cloudflare-workers-ai:clef`), or null when the build ran Tier 0 only. */
    tier1: string | null;
    /** Why Tier 1 was off, when it was. */
    tier1Off: string | null;
    /** What Tier 0 left: every card, those it decided, rejected or narrowed, and those it left undecided. */
    cards: { total: number; decided: number; rejected: number; narrowed: number; undecided: number } | null;
    /** The estimate the cap was checked against, in USD. */
    clefEstimateUsd: number | null;
  };
  cost: {
    turns: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheCreationTokens: number | null;
    /** Wall-clock time of the agent session. */
    durationMs: number | null;
    /** Claude Code's own dollar figure: notional on the subscription, recorded but never compared. */
    notionalUsd: number | null;
    /** What Tier 1 billed for this build (its spend ledger), in USD. */
    clefUsd: number;
  };
  /** The model the build ended with. */
  model: { elements: number; relationships: number; byLayer: Record<string, number>; unlanded: number } | null;
}

/** The plain verdict of a comparison, by the measures doc's rule (docs/analyzers/EXTRACTION_EVALUATION.md). */
export type ComparisonResult = "improved" | "worse" | "cant-tell";

/**
 * What every comparison records, and what the list of experiments reads. The full record (per card, end to end,
 * cost) is `ExperimentComparison` in lib/comparison.ts.
 */
export interface ComparisonSummary {
  schema: 1;
  /** The baseline's id. */
  baseline: string;
  /** `arm`: the baseline `baselineOf` picks for the experiment's arm; `named`: the one `--baseline` named. */
  baselinePicked: "arm" | "named";
  /** The codebase-memory versions the two were indexed with (null when unknown). */
  cbm?: { baseline: string | null; experiment: string | null };
  made: string;
  /** `entryDigest` of the experiment and of the baseline when the comparison was made. */
  inputs: { experiment: string; baseline: string };
  /** The markdown report, relative to the registry folder. */
  report: string;
  verdict: {
    result: ComparisonResult;
    /** Which measure decided it; null when neither could tell. */
    decidedBy: "end-to-end" | "per-card" | null;
    /** The numbers behind it, a sentence each. */
    reasons: string[];
  };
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
  /**
   * The codebase-memory version the run's corpora were indexed with (`codebase-memory-mcp --version`); null or
   * absent when unknown (entries registered before it was recorded). A baseline is picked on the same version
   * (`baselineOf`), and a comparison across versions says so.
   */
  cbmVersion?: string | null;
  /**
   * Recorded as its arm's baseline (`experiment.ts run --record-baseline`): `baselineOf` picks a recorded baseline
   * before an unmarked run on the same codebase-memory version, however early that run was made. A baseline
   * re-recorded on a newer CBM is made after the experiments of that version it serves.
   */
  recordedBaseline?: boolean;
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
  /**
   * The agent-built model of each corpus and the judge's verdicts; null until they run. The builder appends to
   * `builds` and touches no other key; the judge adds its own beside it.
   */
  endToEnd: ({ builds?: CorpusBuild[] } & Record<string, unknown>) | null;
  /**
   * A test entry: made by a test build (build-model.ts --test) for a source with no per-card run, to try the
   * end-to-end path. It is never the same experiment as a real run of that commit and configuration, nor a
   * baseline or a comparison.
   */
  testRun?: boolean;
  /** The comparison with the baseline (compare-experiment.ts, lib/comparison.ts); null until it is made. */
  comparison: (ComparisonSummary & Record<string, unknown>) | null;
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
 * The key a baseline is looked up by: the backend and its flags (qset, effort), the agent model and the card
 * limit, without the suggestions (`kindNarrow`, `tier0`) or the corpora. The "with suggestions" arm and the
 * "without" arm of one backend share it, so each is compared only with the other, and a Claude Haiku baseline is
 * never read as the Clef one. The corpora decide which cards are compared, not which baseline applies
 * (`coversCorpora`): a baseline recorded on all eight corpora serves an experiment run on the three held out.
 * The qset is strict: a null qset (the checkout's default) is not the same arm as a named one.
 */
export function armKey(c: ExperimentConfiguration): string {
  const canonical = JSON.stringify({ backend: c.backend, qset: c.qset, effort: c.effort, agentModel: c.agentModel, limit: c.limit });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 8);
}

/** Whether a run on `of`'s corpora has every corpus of `c`: a baseline must cover the experiment's corpora. */
export function coversCorpora(of: Pick<ExperimentConfiguration, "corpora">, c: Pick<ExperimentConfiguration, "corpora">): boolean {
  const have = new Set(of.corpora);
  return c.corpora.every((corpus) => have.has(corpus));
}

/**
 * The registered experiments an experiment with this configuration is compared with: the same arm key, any
 * suggestions setting, run on every corpus it was run on (more is fine: the comparison pairs the overlap), never
 * a test entry.
 */
export function comparableTo(entries: ExperimentEntry[], c: ExperimentConfiguration): ExperimentEntry[] {
  const key = armKey(c);
  return entries.filter((e) => !e.testRun && armKey(e.configuration) === key && coversCorpora(e.configuration, c));
}

/** Whether an entry runs the cascade as shipped: the suggestions on (Tier 0 rules and the kind rule's narrowing). */
export function withSuggestions(c: Pick<ExperimentConfiguration, "tier0" | "kindNarrow">): boolean {
  return c.tier0 && c.kindNarrow;
}

/** Whether two runs may be compared as one measurement as far as the CBM version goes: the same version, or one of them unknown. */
export function cbmCompatible(a: string | null | undefined, b: string | null | undefined): boolean {
  return !a || !b || a === b;
}

/** Both versions known and different: a comparison of such a pair measures the CBM upgrade too. */
export function cbmDiffers(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a !== b;
}

/**
 * The baseline of a configuration's arm: of the entries `comparableTo` lists (same arm key, its corpora covered,
 * never a test entry), the earliest complete one with the suggestions on, on the experiment's codebase-memory
 * version: a baseline run on the same version comes first (one recorded as a baseline, `recordedBaseline`, before
 * an unmarked run), then one whose version is unknown (registered before versions were recorded); a baseline known
 * to be on another version is never picked (#2410). Baselines are recorded first, so a later experiment of the same
 * arm with the suggestions on (a new Tier-0 rule, say) never becomes the baseline by being newer. null when the arm
 * has none yet. The comparison report takes `--baseline <id>` for another.
 */
export function baselineOf(entries: ExperimentEntry[], c: ExperimentConfiguration, cbmVersion?: string | null): ExperimentEntry | null {
  const candidates = comparableTo(entries, c)
    .filter((e) => e.status === "complete" && withSuggestions(e.configuration) && cbmCompatible(e.cbmVersion, cbmVersion))
    .sort(
      (a, b) =>
        Number(!!cbmVersion && b.cbmVersion === cbmVersion) - Number(!!cbmVersion && a.cbmVersion === cbmVersion) ||
        Number(!!b.recordedBaseline) - Number(!!a.recordedBaseline) ||
        a.created.localeCompare(b.created)
    );
  return candidates[0] ?? null;
}

/**
 * A digest of what a comparison reads from an entry: everything but its own `comparison` and `updated`. A
 * comparison records both entries' digests, so the list can say when either changed since (a new judgment,
 * a resumed run) and the comparison is stale.
 */
export function entryDigest(entry: ExperimentEntry): string {
  const { comparison: _c, updated: _u, ...rest } = entry;
  return createHash("sha256").update(JSON.stringify(rest)).digest("hex").slice(0, 12);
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

/** The registry's lock file. One lock for the folder, not one per entry: a write also regenerates the shared list. */
export const LOCK_NAME = ".registry.lock";

export interface LockOptions {
  /** How long to wait for a lock a live process holds before giving up. */
  waitMs: number;
  /** A lock older than this is broken even when its holder looks alive: no registry write takes anything like it. */
  staleMs: number;
}

export const DEFAULT_LOCK: LockOptions = { waitMs: 30_000, staleMs: 120_000 };

/** What a lock file records, so a waiting writer can tell a crashed holder from a busy one. */
interface LockHolder {
  pid: number;
  host: string;
  since: string;
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readLockText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readHolder(file: string): LockHolder | null {
  try {
    const h = JSON.parse(readFileSync(file, "utf8")) as Partial<LockHolder>;
    return typeof h.pid === "number" && typeof h.host === "string" && typeof h.since === "string" ? (h as LockHolder) : null;
  } catch {
    return null;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists, owned by someone else
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Why a lock can be broken, or null when its holder may still be writing: the holder is a process on this
 * machine that is gone, or the lock is older than `staleMs` (by its record, or by its file's age when it was
 * never fully written: a crash between creating it and recording the holder).
 */
function staleReason(file: string, opts: LockOptions): string | null {
  const holder = readHolder(file);
  let age: number;
  if (holder) {
    if (holder.host === os.hostname() && !processAlive(holder.pid)) return `process ${holder.pid}, which held it, is gone`;
    age = Date.now() - Date.parse(holder.since);
  } else {
    try {
      age = Date.now() - statSync(file).mtimeMs;
    } catch {
      return null; // released while we looked
    }
  }
  return age > opts.staleMs ? `it is ${Math.round(age / 1000)}s old, past the ${Math.round(opts.staleMs / 1000)}s no write takes` : null;
}

/**
 * Run a registry write holding the registry's lock, so two writers (the per-card runner, the model builder, the
 * judge) take turns and none loses another's change. The lock is a file created exclusively in the registry folder.
 * A lock whose holder died is broken and the write goes ahead; one a live process holds past `waitMs` throws, naming
 * the file, who holds it and how to clear it. Not re-entrant: `fn` must not call back into a locking function.
 */
export function withRegistryLock<T>(dir: string, fn: () => T, opts: LockOptions = DEFAULT_LOCK): T {
  mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, LOCK_NAME);
  const mine: LockHolder = { pid: process.pid, host: os.hostname(), since: new Date().toISOString() };
  const started = Date.now();
  for (let pause = 5; ; pause = Math.min(pause * 2, 100)) {
    try {
      writeFileSync(lock, JSON.stringify(mine), { flag: "wx" });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const seen = readLockText(lock);
    const stale = staleReason(lock, opts);
    if (stale) {
      // two waiters can both judge one lock stale: only remove what was judged, never the fresh lock the first took
      if (readLockText(lock) === seen) {
        console.error(`warning: breaking the registry lock ${lock}: ${stale}`);
        rmSync(lock, { force: true });
      }
      continue;
    }
    if (Date.now() - started > opts.waitMs) {
      const h = readHolder(lock);
      throw new Error(
        `the registry is locked: ${lock} has been held ${Math.round((Date.now() - started) / 1000)}s by ` +
          `${h ? `process ${h.pid} on ${h.host} since ${h.since}` : "a process that did not record itself"}. ` +
          `If no run or build of this registry is still going, a crash left it behind: delete that file and run again.`
      );
    }
    sleepMs(pause);
  }
  try {
    return fn();
  } finally {
    // only our own lock: a lock another writer broke and re-took while we ran is theirs
    const h = readHolder(lock);
    if (h?.pid === mine.pid && h.since === mine.since) rmSync(lock, { force: true });
  }
}

/**
 * Write an entry (atomically: a half-written file would hide an experiment from the duplicate check), then
 * regenerate the registry's list of every experiment (`experiments.md`, lib/experiment-list.ts), so the list
 * changes whenever the registry does. A list that fails to regenerate is a warning, never a lost entry.
 * Takes the registry lock; to change an entry that exists, use `updateEntry`, which holds it across the read.
 */
export function writeEntry(dir: string, entry: ExperimentEntry): void {
  withRegistryLock(dir, () => writeEntryLocked(dir, entry));
}

function writeEntryLocked(dir: string, entry: ExperimentEntry): void {
  mkdirSync(dir, { recursive: true });
  const file = entryPath(dir, entry.id);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(entry, null, 2) + "\n");
  renameSync(tmp, file);
  try {
    writeExperimentList(dir);
  } catch (e) {
    // The list is derived from the entries and a unit test catches a stale one: the entry, just written, must
    // not be lost to it at the end of a long run.
    console.error(`warning: ${entry.id} is registered, but experiments.md was not regenerated (${e instanceof Error ? e.message : String(e)}): run \`bun experiment.ts list\``);
  }
}

/**
 * Change an entry in place, as a later step does to add its results; throws when the id isn't registered. The
 * read, the change and the write happen under the registry lock, so a change another process records at the same
 * time is neither missed nor overwritten: `change` sees the entry as the last writer left it, and should alter
 * only what its caller owns.
 */
export function updateEntry(dir: string, id: string, change: (entry: ExperimentEntry) => void): ExperimentEntry {
  return withRegistryLock(dir, () => {
    const entry = readEntry(dir, id);
    if (!entry) throw new Error(`no experiment ${id} in ${dir}`);
    change(entry);
    entry.updated = new Date().toISOString();
    writeEntryLocked(dir, entry);
    return entry;
  });
}

/** The entries of the same commit and configuration, oldest first. A test entry is none: it never blocks a real run. */
export function sameExperiment(entries: ExperimentEntry[], commit: string, key: string): ExperimentEntry[] {
  return entries.filter((e) => !e.testRun && e.source.commit === commit && e.configKey === key);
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

/** The files an experiment is scored against: they must be the same after its run as before. */
export function datasetFiles(corpus: string): string[] {
  const dir = corpusDir(corpus);
  return ["cards.jsonl", "facts.jsonl", "gold.jsonl", "meta.json"].map((f) => path.join(dir, f));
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
