/**
 * Extraction experiments: set up a CLI worktree or fork, run its own extraction per card on the held-out
 * corpora against this repository's cards and gold, and record the experiment so none runs twice.
 *
 *   bun experiment.ts run <path|branch|url> --changes "what it changes" [--ref <ref>] [--name <label>]
 *       [--corpora jaeger-ui,miniflux,umami] [--seen] [--backend cloudflare:clef|claude-haiku|...]
 *       [--qset <id>] [--effort low|medium|high] [--agent-model opus] [--no-kind-narrow] [--no-tier0] [--limit n] [--max-usd n] [--concurrency n]
 *       [--experiments-dir <dir>] [--dry-run] [--force | --resume] [--record-baseline]
 *   bun experiment.ts setup <path|branch|url> [--ref <ref>] [--experiments-dir <dir>]   # the checkout only; prints it as JSON
 *   bun experiment.ts show <id>                                                           # a registry entry
 *   bun experiment.ts list                                                                # regenerate the list of every experiment
 *
 * An experiment is a commit of the CLI: a worktree (a path, at its HEAD or at --ref), a branch of this
 * repository, or a fork (a git URL at --ref, default its HEAD). It is checked out under the experiments
 * folder (`--experiments-dir`, `$DR_EVAL_EXPERIMENTS_DIR`, else `~/.dr-eval/experiments`), installed and
 * built there, and its own classify-eval runs `classify.ts` over this repository's committed cards and
 * gold (`data/`): predictions are written here as `pred-<backend>@<id>.jsonl`, the registry entry as
 * `experiments/<id>.json`. See "Running an extraction experiment" in the README.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { withoutFileCards } from "./lib/bands.js";
import { corporaWithRole } from "./lib/corpora.js";
import { harnessDir, loadDotEnv } from "./lib/env.js";
import { corpusDir, flagNum, flagStr, parseFlags, readJsonl } from "./lib/io.js";
import { backendSettings, corporaFor, DEFAULT_AGENT_MODEL, DEFAULT_BACKEND, DEFAULT_MAX_USD, experimentsDir } from "./lib/experiment-config.js";
import { applyRunnerFields, classifyArgsFor, countPredictions, expectedCards, findPredictionFile, qsetsAsked, remainingUsd, runNameOf } from "./lib/experiment-run.js";
import {
  configKey,
  datasetFiles,
  experimentId,
  fingerprintFiles,
  nextRun,
  readEntries,
  readEntry,
  refusal,
  registryDir,
  sameExperiment,
  slugify,
  spentUsd,
  updateEntry,
  writeEntry,
  type CorpusRun,
  type ExperimentConfiguration,
  type ExperimentEntry,
} from "./lib/experiment-registry.js";
import { resolveSource, repoToplevel, type ExperimentSource } from "./lib/experiment-source.js";
import { setUpCheckout, unsupportedFlags, type ExperimentCheckout } from "./lib/experiment-checkout.js";
import { writeExperimentList } from "./lib/experiment-list.js";
import { detectCbmVersion } from "./lib/cbm-version.js";
import type { Gold, Prediction } from "./lib/types.js";

const say = (line: string) => console.error(line);

function goldCards(corpus: string): number {
  const dir = corpusDir(corpus);
  for (const f of ["cards.jsonl", "gold.jsonl"]) if (!existsSync(path.join(dir, f))) throw new Error(`no data/${corpus}/${f}: ${corpus} has no cards or gold to run on`);
  return withoutFileCards(corpus, readJsonl<Gold>(path.join(dir, "gold.jsonl"))).length;
}

function sourceFrom(flags: Record<string, string | boolean>, spec: string): ExperimentSource {
  return resolveSource(spec, { ref: flagStr(flags, "ref"), repo: repoToplevel(harnessDir()) });
}

/** A label for the id: --name, else the branch or ref, else the folder or repository the source is. */
function nameOf(flags: Record<string, string | boolean>, source: ExperimentSource): string {
  const given = flagStr(flags, "name");
  if (given) return given;
  if (source.ref && source.ref !== "HEAD") return source.ref;
  return path.basename(source.location).replace(/\.git$/, "");
}

function configurationOf(flags: Record<string, string | boolean>): ExperimentConfiguration {
  const limit = flagNum(flags, "limit", NaN);
  const backend = flagStr(flags, "backend", DEFAULT_BACKEND)!;
  return {
    backend,
    ...backendSettings(backend, { qset: flagStr(flags, "qset"), effort: flagStr(flags, "effort") }),
    agentModel: flagStr(flags, "agent-model", DEFAULT_AGENT_MODEL)!,
    kindNarrow: !flags["no-kind-narrow"],
    tier0: !flags["no-tier0"],
    corpora: [...corporaFor(flagStr(flags, "corpora"), !!flags.seen, { heldOut: corporaWithRole("held-out"), seen: corporaWithRole("seen") })].sort(),
    limit: Number.isFinite(limit) && limit > 0 ? limit : null,
  };
}

/** One corpus's counts, from its prediction file. */
function corpusRun(corpus: string, tag: string, expected: number, fingerprint: string): CorpusRun {
  const file = findPredictionFile(corpusDir(corpus), tag);
  const rows = file ? readJsonl<Prediction>(file) : [];
  const counts = countPredictions(rows);
  return {
    predictions: file ? path.relative(harnessDir(), file) : `data/${corpus}/pred-*@${tag}.jsonl`,
    expected,
    ...counts,
    dataSha256: fingerprint,
    qsetAsked: qsetsAsked(rows),
    finishedAt: new Date().toISOString(),
  };
}

function concurrencyOf(flags: Record<string, string | boolean>): number | null {
  const n = flagNum(flags, "concurrency", NaN);
  return n !== null && Number.isFinite(n) && n > 0 ? n : null;
}

/** The flags a run passes to the checkout's `classify.ts`. */
function classifyFlagsUsed(cfg: ExperimentConfiguration, concurrency: boolean): string[] {
  return ["corpus", "backend", "tag", "limit", "max-usd", ...(cfg.kindNarrow ? ["kind-narrow"] : []), ...(cfg.tier0 ? ["tier0"] : []), ...(cfg.qset ? ["qset"] : []), ...(cfg.effort ? ["effort"] : []), ...(concurrency ? ["concurrency"] : [])];
}

/** Why `classify.ts` stopped, from what `spawnSync` reports (a program that couldn't start has an error and no status). */
function stoppedMessage(r: SpawnSyncReturns<Buffer>, corpus: string): string {
  if (r.status === 3) return `classify.ts stopped on a failure asking again can't fix (routing, api, auth or payment) at ${corpus}; see its output`;
  if (r.error) return `bun could not run classify.ts on ${corpus}: ${r.error.message}`;
  return `classify.ts ${r.signal ? `was stopped by ${r.signal}` : `exited ${r.status}`} on ${corpus}`;
}

async function runCommand(spec: string, flags: Record<string, string | boolean>): Promise<number> {
  const dry = !!flags["dry-run"];
  const changes = flagStr(flags, "changes")?.trim();
  const capGiven = flags["max-usd"] !== undefined;
  const flagUsd = flagNum(flags, "max-usd", DEFAULT_MAX_USD);
  if (!(flagUsd > 0)) throw new Error("--max-usd must be a positive number of dollars");
  const force = !!flags.force;
  const resume = !!flags.resume;
  if (force && resume) throw new Error("--force and --resume are alternatives");

  const source = sourceFrom(flags, spec);
  const configuration = configurationOf(flags);
  const key = configKey(configuration);
  const name = nameOf(flags, source);
  const registry = registryDir(harnessDir());
  const existing = sameExperiment(readEntries(registry), source.commit, key);
  const blocked = refusal(existing, { force, resume });
  if (blocked) {
    say(`Not run: ${blocked}`);
    return 1;
  }
  const resuming = resume;
  if (!resuming && !changes && !dry) throw new Error('--changes "<what this experiment changes>" is required: a sentence from whoever runs it, kept in the registry');
  const last = existing[existing.length - 1];
  const id = resuming ? last.id : experimentId(name, source.commit, key, force ? nextRun(existing) : 1);
  const rerunOf = force && last ? last.id : null;
  // a resumed run keeps the cap it started with unless --max-usd says otherwise
  const maxUsd = resuming && !capGiven ? (last.perCard.maxUsd ?? flagUsd) : flagUsd;

  // what will be asked
  const gold = new Map(configuration.corpora.map((c) => [c, goldCards(c)] as const));
  const expected = new Map(configuration.corpora.map((c) => [c, expectedCards(gold.get(c)!, configuration.limit)] as const));
  say(`Experiment ${id}${resuming ? " (resuming)" : rerunOf ? ` (a re-run of ${rerunOf})` : ""}`);
  say(`  source   ${source.kind} ${source.location}${source.ref ? ` @ ${source.ref}` : ""} -> ${source.commit}`);
  say(`  per card ${configuration.backend}${configuration.qset ? `, ${configuration.qset}` : ""}${configuration.effort ? `, effort ${configuration.effort}` : ""}, kind-narrow ${configuration.kindNarrow}, tier0 ${configuration.tier0}; cap $${maxUsd}`);
  say(`  agent model ${configuration.agentModel} (for the agent steps; the per-card run doesn't use it)`);
  for (const c of configuration.corpora) say(`  ${c.padEnd(10)} ${expected.get(c)} of ${gold.get(c)} gold cards`);
  if (!resuming) {
    // predictions left under this id by an experiment whose entry is gone would be counted as this run's progress
    const stale = configuration.corpora.filter((c) => findPredictionFile(corpusDir(c), id));
    if (stale.length) throw new Error(`${id} has no registry entry but data/${stale.join(", data/")} already hold predictions under that tag: remove them, or name the experiment differently with --name`);
  }
  if (dry) {
    say("Dry run: nothing set up, run or recorded.");
    return 0;
  }

  loadDotEnv();
  const experimentsRoot = experimentsDir(flagStr(flags, "experiments-dir"));
  const before = new Map(configuration.corpora.map((c) => [c, fingerprintFiles(datasetFiles(c))] as const));
  const now = new Date().toISOString();
  // the entry is written first, so a second start of the same commit and configuration meets it (and refuses) while this one sets up
  const entry: ExperimentEntry = resuming
    ? readEntry(registry, id)!
    : {
        schema: 1,
        id,
        name: slugify(name),
        changes: changes!,
        source,
        configuration,
        configKey: key,
        cbmVersion: detectCbmVersion(),
        ...(flags["record-baseline"] ? { recordedBaseline: true } : {}),
        rerunOf,
        created: now,
        updated: now,
        status: "running",
        note: null,
        checkout: null,
        perCard: { tag: id, maxUsd, corpora: {} },
        outputs: [],
        cost: { perCardUsd: 0 },
        endToEnd: null,
        comparison: null,
      };
  entry.status = "running";
  entry.note = null;
  entry.perCard.maxUsd = maxUsd;
  // a new entry is created whole; a resumed one already exists and may have builds recorded on it, so only the runner's fields are written
  if (resuming) recordRunner(registry, entry);
  else writeEntry(registry, entry);

  try {
    return await runCorpora({ entry, id, configuration, expected, before, registry, experimentsRoot, source, maxUsd, concurrency: concurrencyOf(flags) });
  } catch (e) {
    // whatever stopped the run, the entry says so: a `running` entry nobody is running would hide the experiment
    const note = e instanceof Error ? e.message : String(e);
    updateEntry(registry, id, (x) => {
      x.status = "failed";
      x.note = note;
    });
    throw e;
  }
}

async function runCorpora(r: {
  entry: ExperimentEntry;
  id: string;
  configuration: ExperimentConfiguration;
  expected: Map<string, number>;
  before: Map<string, string>;
  registry: string;
  experimentsRoot: string;
  source: ExperimentSource;
  maxUsd: number;
  concurrency: number | null;
}): Promise<number> {
  const { entry, id, configuration, expected, registry, maxUsd } = r;
  const checkout = setUpCheckout(r.source, { experimentsRoot: r.experimentsRoot, mainData: path.join(harnessDir(), "data"), env: process.env, log: say });
  entry.checkout = recorded(checkout);
  recordRunner(registry, entry);

  // what an earlier part of this experiment was scored against stays its baseline: a resume that finds the data changed stops
  const baseline = new Map(configuration.corpora.map((c) => [c, entry.perCard.corpora[c]?.dataSha256 ?? r.before.get(c)!] as const));
  let stoppedBy: string | null = null;
  let status: ExperimentEntry["status"] = "complete";
  const changed = configuration.corpora.filter((c) => baseline.get(c) !== r.before.get(c));
  if (changed.length) {
    stoppedBy = `the cards, facts, gold or meta of ${changed.join(", ")} changed since this experiment's earlier predictions were scored: its results would mix two datasets, so it is not resumed (run it again with --force)`;
    status = "failed";
  }
  const missing = unsupportedFlags(checkout.harnessDir, classifyFlagsUsed(configuration, r.concurrency !== null));
  if (!stoppedBy && missing.length) {
    stoppedBy = `the checkout's classify.ts (${r.source.commit.slice(0, 7)}) does not read ${missing.map((f) => `--${f}`).join(", ")}: it would ignore the spend cap or the tag, so it is not run`;
    status = "failed";
  }
  for (const corpus of stoppedBy ? [] : configuration.corpora) {
    const total = expected.get(corpus)!;
    const file = findPredictionFile(corpusDir(corpus), id);
    const answered = file ? countPredictions(readJsonl<Prediction>(file)).answered : 0;
    const spent = configuration.corpora.reduce((sum, c) => {
      const f = findPredictionFile(corpusDir(c), id);
      return sum + (f ? countPredictions(readJsonl<Prediction>(f)).costUsd : 0);
    }, 0);
    const left = remainingUsd(maxUsd, spent);
    if (total - answered > 0 && left > 0) {
      say(`\n== ${corpus}: ${total - answered} cards to ask, $${left.toFixed(4)} of the $${maxUsd} cap left`);
      const args = classifyArgsFor(configuration, corpus, id, { remaining: total - answered, maxUsd: left, concurrency: r.concurrency });
      const child = spawnSync("bun", args, { cwd: checkout.harnessDir, env: process.env, stdio: ["ignore", "inherit", "inherit"] });
      if (child.status !== 0) {
        stoppedBy = stoppedMessage(child, corpus);
        status = "failed";
      } else if (!findPredictionFile(corpusDir(corpus), id)) {
        stoppedBy = `classify.ts wrote no predictions under the tag ${id} for ${corpus}: its spend is not recorded, so the experiment is not trusted (check the checkout's classify.ts)`;
        status = "failed";
      }
    }
    const fingerprint = fingerprintFiles(datasetFiles(corpus));
    if (fingerprint !== baseline.get(corpus)) {
      stoppedBy = `the cards, facts, gold or meta of ${corpus} changed during the run: an experiment must not change what it is scored against`;
      status = "failed";
    }
    entry.perCard.corpora[corpus] = corpusRun(corpus, id, total, baseline.get(corpus)!);
    const done = entry.perCard.corpora[corpus];
    if (status !== "failed" && done.answered < total) status = "partial";
    entry.outputs = entry.outputs.filter((o) => !(o.kind === "predictions" && o.corpus === corpus));
    if (findPredictionFile(corpusDir(corpus), id)) entry.outputs.push({ kind: "predictions", corpus, path: done.predictions });
    entry.cost.perCardUsd = Math.round(spentUsd(entry) * 1e6) / 1e6;
    entry.status = "running";
    recordRunner(registry, entry);
    if (stoppedBy) break;
  }

  // a later corpus's run shares `data/` with the earlier ones: check every corpus once more at the end
  const moved = configuration.corpora.filter((c) => fingerprintFiles(datasetFiles(c)) !== baseline.get(c));
  if (!stoppedBy && moved.length) {
    stoppedBy = `the cards, facts, gold or meta of ${moved.join(", ")} changed during the run: an experiment must not change what it is scored against`;
    status = "failed";
  }

  const note =
    stoppedBy ??
    (status === "partial"
      ? Object.values(entry.perCard.corpora).some((c) => c.failed > 0)
        ? "some cards failed or the spend cap was reached; --resume asks the rest"
        : `the $${maxUsd} spend cap was reached; --resume with a higher --max-usd asks the rest`
      : null);
  entry.status = status;
  entry.note = note;
  recordRunner(registry, entry);

  say(`\nExperiment ${id}: ${status}${note ? ` (${note})` : ""}`);
  for (const [c, run] of Object.entries(entry.perCard.corpora)) say(`  ${c.padEnd(10)} ${run.answered}/${run.expected} answered, ${run.failed} failed, $${run.costUsd.toFixed(4)}  ${run.predictions}`);
  say(`  per-card spend $${entry.cost.perCardUsd.toFixed(4)}; entry experiments/${id}.json`);
  const runs = Object.values(entry.perCard.corpora).map((c) => runNameOf(c.predictions));
  if (runs.length && status === "complete") say(`  compare it with another run: bun compare.ts --corpus ${configuration.corpora.join(",")} --a <backend@tag> --b ${runs[0]}`);
  return status === "failed" ? 3 : status === "partial" ? 4 : 0;
}

/**
 * Write the runner's part of its in-memory entry to the registry. The file is read, changed and written under the
 * registry lock (`updateEntry`), so a build or judgment recorded on the same entry meanwhile is kept.
 */
function recordRunner(registry: string, entry: ExperimentEntry): void {
  updateEntry(registry, entry.id, (e) => applyRunnerFields(e, entry));
}

function recorded(c: ExperimentCheckout): NonNullable<ExperimentEntry["checkout"]> {
  const { dir, cliDir, harnessDir: h, dr, cliVersion, builtAt } = c;
  return { dir, cliDir, harnessDir: h, dr, cliVersion, builtAt };
}

function setupCommand(spec: string, flags: Record<string, string | boolean>): number {
  const source = sourceFrom(flags, spec);
  loadDotEnv();
  const checkout = setUpCheckout(source, { experimentsRoot: experimentsDir(flagStr(flags, "experiments-dir")), mainData: path.join(harnessDir(), "data"), env: process.env, log: say });
  console.log(JSON.stringify({ source, checkout }, null, 2));
  return 0;
}

function showCommand(id: string): number {
  const file = path.join(registryDir(harnessDir()), `${id}.json`);
  if (!existsSync(file)) {
    say(`no experiment ${id} in ${registryDir(harnessDir())}`);
    return 1;
  }
  console.log(readFileSync(file, "utf8"));
  return 0;
}

/** Regenerate the list of every experiment (`experiments/experiments.md`); every registry write does it too. */
function listCommand(flags: Record<string, string | boolean>): number {
  const file = writeExperimentList(path.resolve(flagStr(flags, "registry") ?? registryDir(harnessDir())));
  say(`wrote ${file}`);
  return 0;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const [command, arg] = argv;
  const flags = parseFlags(argv.slice(2));
  if (command === "run" && arg) return runCommand(arg, flags);
  if (command === "setup" && arg) return setupCommand(arg, flags);
  if (command === "show" && arg) return showCommand(arg);
  if (command === "list") return listCommand(parseFlags(argv.slice(1)));
  say('Usage: bun experiment.ts run <path|branch|url> --changes "..." [--ref r] [--corpora a,b] [--seen] [--limit n] [--max-usd n] [--dry-run] [--force|--resume]');
  say("       bun experiment.ts setup <path|branch|url> [--ref r]");
  say("       bun experiment.ts show <id>");
  say("       bun experiment.ts list [--registry <dir>]   # regenerate experiments/experiments.md");
  return 2;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
);
