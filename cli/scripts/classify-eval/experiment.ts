/**
 * Extraction experiments: set up a CLI worktree or fork, run its own extraction per card on the held-out
 * corpora against this repository's cards and gold, and record the experiment so none runs twice.
 *
 *   bun experiment.ts run <path|branch|url> --changes "what it changes" [--ref <ref>] [--name <label>]
 *       [--corpora jaeger-ui,miniflux,umami] [--seen] [--backend cloudflare:clef] [--qset <id>]
 *       [--no-kind-narrow] [--no-tier0] [--limit n] [--max-usd n] [--concurrency n]
 *       [--experiments-dir <dir>] [--dry-run] [--force | --resume]
 *   bun experiment.ts setup <path|branch|url> [--ref <ref>] [--experiments-dir <dir>]   # the checkout only; prints it as JSON
 *   bun experiment.ts show <id>                                                           # a registry entry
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
import { spawnSync } from "node:child_process";
import { withoutFileCards } from "./lib/bands.js";
import { harnessDir, loadDotEnv } from "./lib/env.js";
import { corpusDir, flagNum, flagStr, parseFlags, readJsonl } from "./lib/io.js";
import { corporaFor, DEFAULT_BACKEND, DEFAULT_MAX_USD, experimentsDir } from "./lib/experiment-config.js";
import { classifyArgsFor, countPredictions, expectedCards, findPredictionFile, remainingUsd, runNameOf } from "./lib/experiment-run.js";
import {
  configKey,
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
import { setUpCheckout, type ExperimentCheckout } from "./lib/experiment-checkout.js";
import type { Gold, Prediction } from "./lib/types.js";

const say = (line: string) => console.error(line);

/** The files an experiment is scored against: they must be the same after its run as before. */
function datasetFiles(corpus: string): string[] {
  const dir = corpusDir(corpus);
  return ["cards.jsonl", "facts.jsonl", "gold.jsonl", "meta.json"].map((f) => path.join(dir, f));
}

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
  return {
    backend: flagStr(flags, "backend", DEFAULT_BACKEND)!,
    qset: flagStr(flags, "qset") ?? null,
    kindNarrow: !flags["no-kind-narrow"],
    tier0: !flags["no-tier0"],
    corpora: [...corporaFor(flagStr(flags, "corpora"), !!flags.seen)].sort(),
    limit: Number.isFinite(limit) && limit > 0 ? limit : null,
  };
}

/** One corpus's counts, from its prediction file. */
function corpusRun(corpus: string, tag: string, expected: number, fingerprint: string): CorpusRun {
  const file = findPredictionFile(corpusDir(corpus), tag);
  const counts = file ? countPredictions(readJsonl<Prediction>(file)) : { answered: 0, failed: 0, costUsd: 0 };
  return {
    predictions: file ? path.relative(harnessDir(), file) : `data/${corpus}/pred-*@${tag}.jsonl`,
    expected,
    ...counts,
    dataSha256: fingerprint,
    finishedAt: new Date().toISOString(),
  };
}

async function runCommand(spec: string, flags: Record<string, string | boolean>): Promise<number> {
  const dry = !!flags["dry-run"];
  const changes = flagStr(flags, "changes")?.trim();
  if (!changes && !dry && !flags.resume) throw new Error('--changes "<what this experiment changes>" is required: a sentence from whoever runs it, kept in the registry');
  const maxUsd = flagNum(flags, "max-usd", DEFAULT_MAX_USD);
  if (!(maxUsd > 0)) throw new Error("--max-usd must be a positive number of dollars");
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
  const resuming = resume && existing.length > 0;
  const id = resuming ? existing[existing.length - 1].id : experimentId(name, source.commit, key, force ? nextRun(existing) : 1);
  const rerunOf = force && existing.length ? existing[existing.length - 1].id : null;

  // what will be asked
  const gold = new Map(configuration.corpora.map((c) => [c, goldCards(c)] as const));
  const expected = new Map(configuration.corpora.map((c) => [c, expectedCards(gold.get(c)!, configuration.limit)] as const));
  say(`Experiment ${id}${resuming ? " (resuming)" : rerunOf ? ` (a re-run of ${rerunOf})` : ""}`);
  say(`  source   ${source.kind} ${source.location}${source.ref ? ` @ ${source.ref}` : ""} -> ${source.commit}`);
  say(`  per card ${configuration.backend}${configuration.qset ? `, ${configuration.qset}` : ""}, kind-narrow ${configuration.kindNarrow}, tier0 ${configuration.tier0}; cap $${maxUsd}`);
  for (const c of configuration.corpora) say(`  ${c.padEnd(10)} ${expected.get(c)} of ${gold.get(c)} gold cards`);
  if (dry) {
    say("Dry run: nothing set up, run or recorded.");
    return 0;
  }

  loadDotEnv();
  const experimentsRoot = experimentsDir(flagStr(flags, "experiments-dir"));
  const checkout = setUpCheckout(source, { experimentsRoot, mainData: path.join(harnessDir(), "data"), env: process.env, log: say });

  const before = new Map(configuration.corpora.map((c) => [c, fingerprintFiles(datasetFiles(c))] as const));
  const now = new Date().toISOString();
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
  entry.checkout = recorded(checkout);
  entry.perCard.maxUsd = maxUsd;
  writeEntry(registry, entry);

  const concurrency = flagNum(flags, "concurrency", NaN);
  let stoppedBy: string | null = null;
  let status: ExperimentEntry["status"] = "complete";
  for (const corpus of configuration.corpora) {
    const total = expected.get(corpus)!;
    const file = findPredictionFile(corpusDir(corpus), id);
    const answered = file ? countPredictions(readJsonl<Prediction>(file)).answered : 0;
    const spent = configuration.corpora.reduce((sum, c) => {
      const f = findPredictionFile(corpusDir(c), id);
      return sum + (f ? countPredictions(readJsonl<Prediction>(f)).costUsd : 0);
    }, 0);
    const left = remainingUsd(maxUsd, spent);
    if (total - answered > 0 && left > 0 && !stoppedBy) {
      say(`\n== ${corpus}: ${total - answered} cards to ask, $${left.toFixed(4)} of the $${maxUsd} cap left`);
      const args = classifyArgsFor(configuration, corpus, id, { remaining: total - answered, maxUsd: left, concurrency: Number.isFinite(concurrency) ? concurrency : null });
      const r = spawnSync("bun", args, { cwd: checkout.harnessDir, env: process.env, stdio: ["ignore", "inherit", "inherit"] });
      if (r.status !== 0) {
        stoppedBy = r.status === 3 ? `classify.ts stopped on a failure asking again can't fix (routing, api, auth or payment) at ${corpus}; see its output` : `classify.ts exited ${r.status ?? r.signal} on ${corpus}`;
        status = "failed";
      }
    }
    const fingerprint = fingerprintFiles(datasetFiles(corpus));
    if (fingerprint !== before.get(corpus)) {
      stoppedBy = `the cards, facts, gold or meta of ${corpus} changed during the run: an experiment must not change what it is scored against`;
      status = "failed";
    }
    entry.perCard.corpora[corpus] = corpusRun(corpus, id, total, fingerprint);
    const done = entry.perCard.corpora[corpus];
    if (status !== "failed" && done.answered < total) status = "partial";
    entry.outputs = entry.outputs.filter((o) => !(o.kind === "predictions" && o.corpus === corpus));
    if (findPredictionFile(corpusDir(corpus), id)) entry.outputs.push({ kind: "predictions", corpus, path: done.predictions });
    entry.cost.perCardUsd = Math.round(spentUsd(entry) * 1e6) / 1e6;
    entry.status = "running";
    writeEntry(registry, entry);
    if (stoppedBy) break;
  }

  const note =
    stoppedBy ??
    (status === "partial"
      ? Object.values(entry.perCard.corpora).some((c) => c.failed > 0)
        ? "some cards failed or the spend cap was reached; --resume asks the rest"
        : `the $${maxUsd} spend cap was reached; --resume with a higher --max-usd asks the rest`
      : null);
  updateEntry(registry, id, (e) => {
    e.status = status;
    e.note = note;
    e.perCard = entry.perCard;
    e.outputs = entry.outputs;
    e.cost = entry.cost;
  });

  say(`\nExperiment ${id}: ${status}${note ? ` (${note})` : ""}`);
  for (const [c, r] of Object.entries(entry.perCard.corpora)) say(`  ${c.padEnd(10)} ${r.answered}/${r.expected} answered, ${r.failed} failed, $${r.costUsd.toFixed(4)}  ${r.predictions}`);
  say(`  per-card spend $${entry.cost.perCardUsd.toFixed(4)}; entry experiments/${id}.json`);
  const runs = Object.values(entry.perCard.corpora).map((c) => runNameOf(c.predictions));
  if (runs.length && status === "complete") say(`  compare it with another run: bun compare.ts --corpus ${configuration.corpora.join(",")} --a <backend@tag> --b ${runs[0]}`);
  return status === "failed" ? 3 : 0;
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

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const [command, arg] = argv;
  const flags = parseFlags(argv.slice(2));
  if (command === "run" && arg) return runCommand(arg, flags);
  if (command === "setup" && arg) return setupCommand(arg, flags);
  if (command === "show" && arg) return showCommand(arg);
  say('Usage: bun experiment.ts run <path|branch|url> --changes "..." [--ref r] [--corpora a,b] [--seen] [--limit n] [--max-usd n] [--dry-run] [--force|--resume]');
  say("       bun experiment.ts setup <path|branch|url> [--ref r]");
  say("       bun experiment.ts show <id>");
  return 2;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
);
