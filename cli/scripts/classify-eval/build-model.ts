/**
 * Build a held-out corpus's model with an extraction experiment: the end-to-end run's first half (the judge
 * (#2002) is the second). Runs only on request, and never twice for the same experiment, corpus, agent model
 * and Tier-1 use unless forced.
 *
 *   bun build-model.ts <experiment-id> --corpus <corpus> [--clef-cap-usd <usd> | --tier0-only ["<why>"]]
 *       [--agent-model opus] [--max-turns 400] [--max-minutes 150] [--builds-dir <dir>] [--experiments-dir <dir>]
 *       [--dry-run] [--force]
 *   bun build-model.ts --test <path|branch|url> --corpus <corpus> [--ref <ref>] [--name <label>] [--backend ...]
 *       [... as above]                       # a test build of a source with no per-card run: a test entry, never a result
 *
 * A build (see "Building a corpus's model" in the README):
 * 0. before anything is made or spent, checks that the builder agent is signed in (`claude auth status`);
 * 1. copies the corpus's whole-repository clone (`bun corpora.ts --fetch`) to a scratch folder outside the
 *    repository (`--builds-dir`, `$DR_EVAL_BUILDS_DIR`, else `~/.dr-eval/builds`); the clone is never changed;
 *    A build that failed (its agent never ran, or it was interrupted) is run again in place when its scratch copy is
 *    still there, at the clone's commit: the Tier-1 cache it filled is reused, so the Clef is paid once;
 * 2. runs the experiment checkout's own `dr` there: init, index, Tier 0 classify (free: the estimate), and, when
 *    the configuration's backend is one the CLI's Tier 1 serves, opts in to it with a monthly cap of
 *    `--clef-cap-usd` and fills its cache, after refusing an estimate over the cap;
 * 3. runs a Claude Code agent headless (`claude -p`, the configuration's agent model) in the scratch copy with
 *    the checkout's dr MCP server and codebase-memory attached, capped on turns and time, to interpret the cards
 *    into a model (agents interpret everything: nothing is accepted as is);
 * 4. records the build in the experiment's registry entry (`endToEnd.builds`): the model folder (the judge's
 *    input), the agent model, its turns, tokens and time, the Clef dollars, and the model's size.
 */
import { detectCbmVersion } from "./lib/cbm-version.js";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, mkdtempSync, appendFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { decisionBackendOf } from "./backends/clef.js";
import { credentialEnv } from "../../src/analyzers/classifier/decision-model/registry.js";
import { cloneDir, cloneRoot, loadCorpora } from "./lib/corpora.js";
import { harnessDir, loadDotEnv } from "./lib/env.js";
import { run, CommandError } from "./lib/exec.js";
import { corpusDir, flagNum, flagStr, parseFlags, readJsonl } from "./lib/io.js";
import { backendSettings, DEFAULT_AGENT_MODEL, DEFAULT_BACKEND, experimentsDir } from "./lib/experiment-config.js";
import { configKey, experimentId, readEntry, registryDir, slugify, updateEntry, writeEntry, type CorpusBuild, type ExperimentConfiguration, type ExperimentEntry } from "./lib/experiment-registry.js";
import { resolveSource, repoToplevel } from "./lib/experiment-source.js";
import { setUpCheckout, type ExperimentCheckout } from "./lib/experiment-checkout.js";
import {
  BUILDER_ALLOWED_TOOLS,
  BUILDER_BUILTIN_TOOLS,
  buildPrompt,
  buildRefusal,
  buildsDir,
  buildsOf,
  recordBuild,
  buildStatusOf,
  buildStem,
  changesetStatus,
  clefEstimate,
  DEFAULT_MAX_MINUTES,
  DEFAULT_MAX_TURNS,
  FALLBACK_USD_PER_CARD,
  agentSignInProblem,
  ledgerCards,
  ledgerUsd,
  modelSizeOf,
  nextBuildId,
  pricePerAskedCard,
  rerunEstimate,
  reusableBuild,
  sameBuilds,
  scratchDirFor,
  tier1Cards,
  tier1For,
  type Tier0Summary,
  type Tier1Plan,
} from "./lib/corpus-build.js";
import { buildMcpServers } from "../assess-eval/step-a-runner.js";
import { claudeCodeInvoker, sessionEnv } from "../assess-eval/step-a-claude.js";
import { judgeInitProblem, subscriptionEnv } from "./lib/judge.js";

/** The Tier-1 spend a scratch copy's ledger holds. */
const ledgerUsdOf = (scratch: string): number => {
  const file = path.join(scratch, ".dr", "analyzers", "cbm", "tier1-spend.jsonl");
  return existsSync(file) ? ledgerUsd(readFileSync(file, "utf8")) : 0;
};
const say = (line: string) => console.error(line);
type Flags = Record<string, string | boolean>;

/** The registered entry a build is for, or a test entry made (or found) for a source. */
function entryFor(arg: string | undefined, flags: Flags, corpus: string): ExperimentEntry {
  const registry = registryDir(harnessDir());
  const test = flagStr(flags, "test");
  if (!test) {
    if (!arg) throw new Error("name the experiment: bun build-model.ts <experiment-id> --corpus <corpus> (or --test <source> for a test build)");
    const entry = readEntry(registry, arg);
    if (!entry) throw new Error(`no experiment ${arg} in ${registry}: run it with experiment.ts first, or try the path with --test <source>`);
    if (!entry.configuration.corpora.includes(corpus) && !entry.testRun) say(`note: ${arg} was run per card on ${entry.configuration.corpora.join(", ")}, not ${corpus}`);
    return entry;
  }
  // a test entry: the source at the default configuration (or --backend), on this corpus, never a result
  const source = resolveSource(test, { ref: flagStr(flags, "ref"), repo: repoToplevel(harnessDir()) });
  const backend = flagStr(flags, "backend", DEFAULT_BACKEND)!;
  const configuration: ExperimentConfiguration = {
    backend,
    ...backendSettings(backend, { qset: flagStr(flags, "qset"), effort: flagStr(flags, "effort") }),
    agentModel: flagStr(flags, "agent-model", DEFAULT_AGENT_MODEL)!,
    kindNarrow: true,
    tier0: true,
    corpora: [corpus],
    limit: null,
  };
  const key = configKey(configuration);
  const label = flagStr(flags, "name") ?? (source.ref && source.ref !== "HEAD" ? source.ref : path.basename(source.location));
  const id = experimentId(`test-${label}`, source.commit, key);
  const found = readEntry(registry, id);
  if (found) return found;
  const now = new Date().toISOString();
  const entry: ExperimentEntry = {
    schema: 1,
    id,
    name: slugify(`test-${label}`),
    changes: `test entry for a test build of ${corpus}: no per-card run, never a result or a baseline`,
    source,
    configuration,
    configKey: key,
    cbmVersion: detectCbmVersion(),
    rerunOf: null,
    created: now,
    updated: now,
    status: "complete",
    note: "a test entry (testRun): made by build-model.ts --test, with no per-card run",
    checkout: null,
    perCard: { tag: id, maxUsd: null, corpora: {} },
    outputs: [],
    cost: { perCardUsd: 0 },
    endToEnd: null,
    comparison: null,
    testRun: true,
  };
  writeEntry(registry, entry);
  return entry;
}

/** The corpus's clone, checked: present and at the commit its meta.json names. */
function corpusClone(corpus: string, flags: Flags): { dir: string; commit: string; sourceRepository: string | null } {
  const record = loadCorpora().find((c) => c.corpus === corpus);
  if (!record) throw new Error(`no corpus ${corpus} in data/`);
  if (record.role === "in-sample") throw new Error(`${corpus} is in-sample: the end-to-end measure is for the held-out corpora (and the seen ones, reported apart)`);
  if (!record.sourceCommit) throw new Error(`data/${corpus}/meta.json names no source_commit: there is no whole repository to build from`);
  const dir = cloneDir(cloneRoot(flagStr(flags, "corpus-dir")), corpus);
  if (!existsSync(dir)) throw new Error(`no clone of ${corpus} at ${dir}: bun corpora.ts --fetch makes it`);
  const head = run("git", ["rev-parse", "HEAD"], { cwd: dir });
  if (head !== record.sourceCommit) throw new Error(`the clone at ${dir} is at ${head.slice(0, 12)}, not ${corpus}'s source_commit ${record.sourceCommit.slice(0, 12)}: it is not changed here; fix it or point --corpus-dir at a right one`);
  return { dir, commit: record.sourceCommit, sourceRepository: record.sourceRepository ?? null };
}

/** The checkout the entry records, else set it up (idempotent: a checkout already set up is reused). */
function checkoutFor(entry: ExperimentEntry, flags: Flags): ExperimentCheckout {
  if (entry.checkout && existsSync(entry.checkout.dr)) return { ...entry.checkout, commit: entry.source.commit };
  return setUpCheckout(entry.source, { experimentsRoot: experimentsDir(flagStr(flags, "experiments-dir")), mainData: path.join(harnessDir(), "data"), env: process.env, log: say });
}

/** Clef's price per asked card on this corpus, from its committed predictions of the backend's model. */
function usdPerCard(corpus: string, decisionName: string): { usd: number; from: string } {
  const dir = corpusDir(corpus);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith(`pred-${decisionName}@`) && f.endsWith(".jsonl")) : [];
  const price = pricePerAskedCard(files.flatMap((f) => readJsonl<{ cost_usd?: number | null }>(path.join(dir, f))));
  return price === null ? { usd: FALLBACK_USD_PER_CARD, from: `no data/${corpus}/pred-${decisionName}@*.jsonl: the fallback price` } : { usd: price, from: `${files.length} committed prediction file(s) of ${corpus}` };
}

/** Runs the checkout's `dr` in the scratch copy, its output appended to the build log. */
function drRunner(dr: string, cwd: string, log: string) {
  return (what: string, args: string[]): string => {
    say(`${what} ...`);
    appendFileSync(log, `\n$ dr ${args.join(" ")}\n`);
    try {
      const out = run("node", [dr, ...args], { cwd, env: process.env });
      appendFileSync(log, out + "\n");
      return out;
    } catch (e) {
      appendFileSync(log, (e instanceof Error ? e.message : String(e)) + "\n");
      throw new Error(`${what} failed: ${e instanceof CommandError ? e.message.slice(0, 400) : String(e)}; see ${log}`);
    }
  };
}

/**
 * Runs the checkout's `dr` in the scratch copy asynchronously, its output appended to the build log as it comes: the
 * long, spending step (Tier 1's fill), which an interrupt has to reach. `onChild` hands the caller the running child
 * (null again once it ends), to pass a signal to. Fails as the synchronous runner does.
 */
function drFiller(dr: string, cwd: string, log: string, onChild: (child: ChildProcess | null) => void) {
  return (what: string, args: string[]): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      say(`${what} ...`);
      appendFileSync(log, `\n$ dr ${args.join(" ")}\n`);
      let stderr = "";
      const child = spawn("node", [dr, ...args], { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
      onChild(child);
      child.stdout.on("data", (d: Buffer) => appendFileSync(log, d));
      child.stderr.on("data", (d: Buffer) => {
        stderr += d.toString();
        appendFileSync(log, d);
      });
      const fail = (message: string) => {
        onChild(null);
        appendFileSync(log, message + "\n");
        reject(new Error(`${what} failed: ${message.slice(0, 400)}; see ${log}`));
      };
      child.on("error", (e) => fail(`node ${dr} ${args.join(" ")}: ${e.message}`));
      child.on("close", (code, signal) => {
        if (code === 0) {
          onChild(null);
          resolve();
        } else fail(`node ${dr} ${args.join(" ")} ${signal ? `was stopped by ${signal}` : `exited ${code}`}${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
      });
    });
}

/**
 * Why the builder agent can't start (checked before a build creates or spends anything), or null: `claude auth status
 * --json` in the environment the agent will get. It exits non-zero when signed out yet still prints the status, so
 * that is read rather than the exit code; a `claude` that can't run is its own reason.
 */
function agentSignIn(): string | null {
  const r = spawnSync("claude", ["auth", "status", "--json"], { env: sessionEnv(subscriptionEnv(process.env)), encoding: "utf8", timeout: 30_000 });
  if (r.error) return `\`claude\` could not run (${r.error.message}): install Claude Code, then sign in with \`claude auth login\``;
  return agentSignInProblem(r.stdout ?? "");
}

/** Copy the clone to `scratch` at `commit`: a clone of the clone, so nothing reaches the original. */
function scratchCopy(clone: string, scratch: string, commit: string): void {
  mkdirSync(path.dirname(scratch), { recursive: true });
  run("git", ["clone", "--quiet", "--no-hardlinks", "--no-checkout", clone, scratch]);
  run("git", ["checkout", "--quiet", "--detach", commit], { cwd: scratch });
}

/** Init, index and Tier 0 classify: what the estimate needs, and nothing that spends. */
function extractTier0(dr: ReturnType<typeof drRunner>, scratch: string, corpus: string): { summary: Tier0Summary; cbmProject: string | null } {
  // a rerun's scratch copy holds its model already, and `dr init` refuses one
  if (existsSync(path.join(scratch, "documentation-robotics", "model", "manifest.yaml"))) say("initialising the model: already initialised (a rerun)");
  else dr("initialising the model", ["init", "--name", corpus]);
  dr("selecting the analyzer", ["analyzer", "discover", "--json"]);
  dr("indexing", ["analyzer", "index", "--name", "cbm"]);
  const out = path.join(scratch, ".dr", "tier0.json");
  dr("classifying with Tier 0 (no model calls)", ["analyzer", "classify", "--tier0-only", "--json", "--output", out]);
  const report = JSON.parse(readFileSync(out, "utf8")) as { project?: string; summary: Tier0Summary };
  return { summary: report.summary, cbmProject: report.project ?? null };
}

/** Staged changesets in the model (an agent left them), oldest first by folder name. */
function stagedChangesets(modelRoot: string): string[] {
  const dir = path.join(modelRoot, "documentation-robotics", "changesets");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((d) => existsSync(path.join(dir, d, "metadata.yaml")))
    .filter((d) => changesetStatus(readFileSync(path.join(dir, d, "metadata.yaml"), "utf8")) === "staged")
    .sort();
}

/** The provider's credential variables from this environment (the repository's .env), for the dr MCP server. */
function providerEnv(provider: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.values(credentialEnv(provider))) {
    const v = process.env[name];
    if (v) out[name] = v;
  }
  return out;
}

function writeBuild(registry: string, id: string, build: CorpusBuild): void {
  updateEntry(registry, id, (e) => recordBuild(e, build));
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const positional = argv[0] && !argv[0].startsWith("--") ? argv[0] : undefined;
  const flags = parseFlags(positional ? argv.slice(1) : argv);
  const corpus = flagStr(flags, "corpus");
  if (!corpus || (!positional && !flagStr(flags, "test"))) {
    say('Usage: bun build-model.ts <experiment-id> --corpus <corpus> [--clef-cap-usd <usd> | --tier0-only ["<why>"]] [--max-turns n] [--max-minutes n] [--dry-run] [--force]');
    say("       bun build-model.ts --test <path|branch|url> --corpus <corpus> [--ref r] [--name label] [... as above]");
    return 2;
  }
  const dry = !!flags["dry-run"];
  const force = !!flags.force;
  const tier0Only = !!flags["tier0-only"];
  const capGiven = flags["clef-cap-usd"] !== undefined;
  const clefCap = flagNum(flags, "clef-cap-usd", 0);
  if (capGiven && !(clefCap >= 0)) throw new Error("--clef-cap-usd must be a number of dollars, 0 or more");
  if (capGiven && tier0Only) throw new Error("--clef-cap-usd and --tier0-only are alternatives");
  const maxTurns = flagNum(flags, "max-turns", DEFAULT_MAX_TURNS);
  const maxMinutes = flagNum(flags, "max-minutes", DEFAULT_MAX_MINUTES);
  if (!(maxTurns > 0) || !(maxMinutes > 0)) throw new Error("--max-turns and --max-minutes must be positive");

  const clone = corpusClone(corpus, flags);
  const entry = dry && flagStr(flags, "test") ? null : entryFor(positional, flags, corpus);
  const configuration = entry?.configuration ?? { backend: flagStr(flags, "backend", DEFAULT_BACKEND)!, qset: null, kindNarrow: true, tier0: true, agentModel: flagStr(flags, "agent-model", DEFAULT_AGENT_MODEL)! };
  const agentModel = flagStr(flags, "agent-model", configuration.agentModel)!;
  if (agentModel !== configuration.agentModel) say(`note: the configuration's agent model is ${configuration.agentModel}; this build uses ${agentModel}, and is compared only with builds on it`);
  const decision = decisionBackendOf(configuration.backend);
  const tier0Why = flags["tier0-only"];
  const plan: Tier1Plan = tier0Only ? { ok: false, reason: typeof tier0Why === "string" ? `--tier0-only (${tier0Why})` : "--tier0-only" } : tier1For(configuration, decision);
  if (!plan.ok && !tier0Only) {
    say(`Not built: ${plan.reason}. --tier0-only builds it with Tier 0 alone, recorded as such.`);
    return 1;
  }
  const tier1 = plan.ok;
  const registry = registryDir(harnessDir());
  const existing = entry ? buildsOf(entry) : [];
  const same = sameBuilds(existing, corpus, agentModel, tier1);
  const blocked = buildRefusal(same, force);
  if (blocked) {
    say(`Not built: ${blocked}`);
    return 1;
  }
  // a failed build whose scratch copy is still there is run again in place, with the Tier-1 cache it filled
  const failed = force ? null : reusableBuild(same);
  let reuse: CorpusBuild | null = null;
  if (failed && existsSync(failed.scratchDir)) {
    let at = "";
    try {
      at = run("git", ["rev-parse", "HEAD"], { cwd: failed.scratchDir });
    } catch {
      // not a git checkout: refused below
    }
    if (at !== clone.commit) {
      say(`Not built: ${failed.id} failed, and its scratch copy ${failed.scratchDir} is ${at ? `at ${at.slice(0, 12)}, not the clone's ${clone.commit.slice(0, 12)}` : "not a git checkout"}, so its work isn't reused. Remove ${path.dirname(failed.scratchDir)} to build it from scratch (what its Tier-1 cache cost is lost), or --force builds it again as a new build.`);
      return 1;
    }
    reuse = failed;
  }
  const buildId = reuse?.id ?? nextBuildId(existing, buildStem(corpus, agentModel, tier1));
  const price = decision ? usdPerCard(corpus, decision.name) : null;

  say(`Build ${buildId}${reuse ? " (a rerun of the failed build)" : ""} of ${corpus} for ${entry?.id ?? "(dry run of a test source)"}${entry?.testRun ? " (test entry)" : ""}`);
  say(`  corpus   ${clone.sourceRepository ?? corpus} @ ${clone.commit.slice(0, 12)} (clone ${clone.dir}, never changed)`);
  say(`  tier 1   ${plan.ok ? `${plan.label}, Clef cap ${capGiven ? `$${clefCap}` : "not given"}` : `off (${plan.reason})`}`);
  say(`  agent    claude-code, ${agentModel}, at most ${maxTurns} turns and ${maxMinutes} minutes`);

  loadDotEnv();
  const root = buildsDir(flagStr(flags, "builds-dir"));
  if (dry) {
    // the free part only, in a temporary folder: the scratch copy, the CLI's Tier 0 and the estimate
    const tmp = mkdtempSync(path.join(os.tmpdir(), "dr-build-dry-"));
    try {
      const checkout = entry ? checkoutFor(entry, flags) : setUpCheckout(resolveSource(flagStr(flags, "test")!, { ref: flagStr(flags, "ref"), repo: repoToplevel(harnessDir()) }), { experimentsRoot: experimentsDir(flagStr(flags, "experiments-dir")), mainData: path.join(harnessDir(), "data"), env: process.env, log: say });
      const scratch = path.join(tmp, "repo");
      scratchCopy(clone.dir, scratch, clone.commit);
      const { summary } = extractTier0(drRunner(checkout.dr, scratch, path.join(tmp, "build.log")), scratch, corpus);
      say(`  tier 0   ${summary.cards} cards: ${summary.decided} decided, ${summary.rejected} rejected, ${summary.narrowed} narrowed, ${summary.undecided} undecided`);
      if (price) say(`  estimate ${tier1Cards(summary)} cards to Tier 1 x $${price.usd.toFixed(5)} (${price.from}) = $${clefEstimate(summary, price.usd).toFixed(2)} of Clef${plan.ok ? "" : " (not spent: Tier 1 is off)"}`);
      if (reuse) say(`  reusable ${reuse.scratchDir}: the failed build ${reuse.id}'s scratch copy, with $${ledgerUsdOf(reuse.scratchDir).toFixed(4)} of Tier-1 spend; a real build runs it again in place`);
      say("Dry run: no agent run, no Tier 1, nothing recorded.");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    return 0;
  }
  if (!entry) throw new Error("unreachable: no entry outside a dry run");
  if (tier1 && !capGiven) {
    say("Not built: a Tier-1 build spends Clef; give --clef-cap-usd <usd> (the build is refused when its estimate is over it; --dry-run prints the estimate), or --tier0-only.");
    return 1;
  }

  // before the folder is made or anything is spent: a session that can't sign in ends at its first turn, after the Tier-1 fill is paid
  const signIn = agentSignIn();
  if (signIn) {
    say(`Not built: ${signIn}. Nothing was made, spent or recorded.`);
    return 1;
  }

  const buildDir = reuse ? path.dirname(reuse.scratchDir) : scratchDirFor(root, entry.id, buildId);
  if (!reuse) {
    // made without `recursive`, so two starts of the same build can't both claim it: the second fails here
    mkdirSync(path.dirname(buildDir), { recursive: true });
    try {
      mkdirSync(buildDir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${buildDir} already exists, from another start of this build or one that was never recorded: remove it, then build again`);
      throw e;
    }
  }
  const scratch = reuse ? reuse.scratchDir : path.join(buildDir, "repo");
  const log = path.join(buildDir, "build.log");
  const transcript = path.join(buildDir, "transcript.jsonl");
  const ledger = path.join(scratch, ".dr", "analyzers", "cbm", "tier1-spend.jsonl");
  const clefSpent = () => (existsSync(ledger) ? ledgerUsd(readFileSync(ledger, "utf8")) : 0);
  const cardsAsked = () => (existsSync(ledger) ? ledgerCards(readFileSync(ledger, "utf8")) : 0);
  const spentBefore = reuse ? clefSpent() : 0;
  if (reuse) {
    appendFileSync(log, `\n# rerun of the failed build ${buildId} (${reuse.note ?? "no note"}), at ${new Date().toISOString()}: its scratch copy and Tier-1 cache are reused\n`);
    say(`  reusing  ${scratch} (failed build, $${spentBefore.toFixed(4)} of Clef already spent on ${cardsAsked()} cards)`);
  } else writeFileSync(log, `# build ${buildId} of ${corpus} for ${entry.id}\n`);
  const invoker = claudeCodeInvoker();
  const build: CorpusBuild = {
    id: buildId,
    corpus,
    corpusCommit: clone.commit,
    agent: "claude-code",
    agentModel,
    agentVersion: (await invoker.version()) ?? null,
    cbmVersion: detectCbmVersion(),
    test: !!entry.testRun || !!flags.test,
    status: "running",
    note: null,
    modelDir: path.join(scratch, "documentation-robotics"),
    scratchDir: scratch,
    dr: "",
    transcript,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    caps: { maxTurns, maxMinutes, clefCapUsd: tier1 ? clefCap : 0 },
    extraction: { tier1: plan.ok ? plan.label : null, tier1Off: plan.ok ? null : plan.reason, cards: null, clefEstimateUsd: null },
    cost: { turns: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheCreationTokens: null, durationMs: null, notionalUsd: null, clefUsd: spentBefore },
    model: null,
  };
  // recorded first, so a second start of the same build meets it (and refuses) while this one runs
  writeBuild(registry, entry.id, build);

  const fail = (note: string): number => {
    build.status = "failed";
    build.note = note;
    build.finishedAt = new Date().toISOString();
    writeBuild(registry, entry.id, build);
    say(`Build ${buildId}: failed (${note})`);
    return 3;
  };
  // an interrupted build is recorded as failed (it can be run again), not left "running", which refuses the next
  // start. The agent's session is ended too (a SIGTERM reaches this process only, not its children), and the
  // builder waits for it to close, so the invoker removes its MCP config, which may hold credentials.
  const stop = new AbortController();
  let agentRun: Promise<unknown> | null = null;
  // the Tier-1 fill is the long step that spends: an interrupt is passed to its child, and waited for
  let fillChild: ChildProcess | null = null;
  let fillRun: Promise<unknown> | null = null;
  let interruptCode: number | null = null;
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    process.once(signal, () => {
      build.cost.clefUsd = clefSpent();
      fail(`interrupted (${signal}); its partial work is in ${scratch}`);
      interruptCode = code;
      stop.abort();
      fillChild?.kill(signal);
      const closed = Promise.all([agentRun, fillRun].map((p) => (p ? p.catch(() => undefined) : undefined)));
      void Promise.race([closed, new Promise((r) => setTimeout(r, 15_000))]).then(() => {
        // a fill that hasn't ended by now is killed, so nothing goes on spending after this process; its spend is read again
        if (fillChild && fillChild.exitCode === null) fillChild.kill("SIGKILL");
        build.cost.clefUsd = clefSpent();
        writeBuild(registry, entry.id, build);
        process.exit(code);
      });
    });
  }

  try {
    const checkout = checkoutFor(entry, flags);
    if (!entry.checkout) {
      updateEntry(registry, entry.id, (e) => {
        const { dir, cliDir, harnessDir: h, dr: drPath, cliVersion, builtAt } = checkout;
        e.checkout ??= { dir, cliDir, harnessDir: h, dr: drPath, cliVersion, builtAt };
      });
    }
    build.dr = checkout.dr;
    say(`  scratch  ${scratch}`);
    if (!reuse) scratchCopy(clone.dir, scratch, clone.commit);
    const dr = drRunner(checkout.dr, scratch, log);
    const { summary, cbmProject } = extractTier0(dr, scratch, corpus);
    build.extraction.cards = { total: summary.cards, decided: summary.decided, rejected: summary.rejected, narrowed: summary.narrowed, undecided: summary.undecided };
    // a rerun's estimate is what its earlier attempt spent plus what the cards not yet asked will cost
    const asked = reuse ? cardsAsked() : 0;
    const remaining = Math.max(0, tier1Cards(summary) - asked);
    if (price) build.extraction.clefEstimateUsd = rerunEstimate(spentBefore, asked, tier1Cards(summary), price.usd);
    say(`  tier 0   ${summary.cards} cards, ${tier1Cards(summary)} for Tier 1${price ? `: estimate $${(build.extraction.clefEstimateUsd ?? 0).toFixed(2)} of Clef (${price.from})${reuse ? `, $${spentBefore.toFixed(2)} spent plus ${remaining} cards still to ask` : ""}` : ""}`);
    if (plan.ok) {
      const estimate = build.extraction.clefEstimateUsd ?? 0;
      if (estimate > clefCap) return fail(`the Clef estimate $${estimate.toFixed(2)} (${tier1Cards(summary)} cards${reuse ? `, with $${spentBefore.toFixed(2)} already spent` : ""}) is over --clef-cap-usd $${clefCap}${reuse ? " (the build's total across its attempts)" : ""}: nothing more was sent; raise the cap or build with --tier0-only`);
      const enable = ["analyzer", "tier1", "enable", "--provider", plan.provider, "--model", plan.model, "--use-env", "--monthly-cap", String(clefCap), "--no-test"];
      if (plan.upstreams) enable.push("--upstreams", plan.upstreams);
      dr("opting in to Tier 1", enable);
      try {
        fillRun = drFiller(checkout.dr, scratch, log, (c) => (fillChild = c))(`filling Tier 1's cache (at most $${clefCap}${reuse ? ", counting the earlier attempt's spend" : ""})`, ["analyzer", "classify", "--json", "--output", path.join(scratch, ".dr", "tier1-classify.json")]);
        await fillRun;
      } finally {
        build.cost.clefUsd = clefSpent();
        writeBuild(registry, entry.id, build);
      }
      say(`  tier 1   $${build.cost.clefUsd.toFixed(4)} of Clef spent`);
    }
    writeBuild(registry, entry.id, build);

    // the agent: the checkout's dr MCP server on the scratch copy (in process, so the experiment's own code
    // answers), and the code graph. Claude Code starts an MCP server without its own environment, so a Tier-1
    // build hands the dr server the provider's credentials (the config is a private temporary file, removed when
    // the session ends), or its cards would carry no hints.
    const mcpServers = buildMcpServers({ repo: scratch, drCommand: { command: "node", args: [checkout.dr] }, cbmCommand: { command: "codebase-memory-mcp", args: [] } });
    if (plan.ok) mcpServers[0].env = { ...mcpServers[0].env, ...providerEnv(plan.provider) };
    say(`  agent    running (transcript ${transcript})`);
    const run = invoker.invoke({
      questionId: buildId,
      prompt: buildPrompt({ corpus, sourceRepository: clone.sourceRepository, commit: clone.commit, cbmProject, maxTurns, maxMinutes, tier1 }),
      cwd: scratch,
      mcpServers,
      maxTurns,
      model: agentModel,
      maxBudgetUsd: NaN, // none: a build runs on the subscription, capped by turns and time
      allowedTools: BUILDER_ALLOWED_TOOLS,
      tools: BUILDER_BUILTIN_TOOLS,
      // No settings at all: not the user's (plugins, hooks), and not the corpus's own `.claude/` settings, whose
      // hooks would run as shell commands with no trust prompt. The build depends on the prompt and the tools, and
      // anything not allowed is refused rather than asked about.
      extraArgs: ["--setting-sources", "", "--permission-mode", "dontAsk"],
      // On the subscription, never the API key this process loaded from the repository's .env: a session that starts
      // on another auth source, or without both servers connected, is ended at once (the judge's own guard).
      env: subscriptionEnv(process.env),
      onInit: (init) => judgeInitProblem(init, mcpServers.map((s) => s.name)),
      timeoutMs: maxMinutes * 60_000,
      transcriptPath: transcript,
      signal: stop.signal,
    });
    agentRun = run;
    const result = await run;
    if (stop.signal.aborted) return (interruptCode as number | null) ?? 3; // recorded as interrupted by the signal handler
    build.note = result.error ?? null;
    build.cost = {
      ...build.cost,
      turns: result.turns,
      inputTokens: result.inputTokens ?? null,
      outputTokens: result.outputTokens ?? null,
      cacheReadTokens: result.cacheReadTokens ?? null,
      cacheCreationTokens: result.cacheCreationTokens ?? null,
      durationMs: result.durationMs ?? Date.now() - Date.parse(build.startedAt),
      notionalUsd: result.costUsd ?? null,
      clefUsd: clefSpent(),
    };
    writeFileSync(path.join(buildDir, "summary.md"), result.text + "\n");

    // what the agent left staged is its own work: land it, so the model folder holds the whole model
    const staged = stagedChangesets(scratch);
    const landFailures: string[] = [];
    for (const id of staged) {
      try {
        dr(`landing changeset ${id} the agent left staged`, ["changeset", "commit", id, "--force"]);
      } catch (e) {
        landFailures.push(`${id}: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`);
      }
    }
    const stats = JSON.parse(dr("measuring the model", ["stats", "--format", "json"])) as Parameters<typeof modelSizeOf>[0];
    build.model = modelSizeOf(stats, staged.length);
    build.status = buildStatusOf(result.stop, build.model);
    if (landFailures.length) build.note = [build.note, `not landed: ${landFailures.join("; ")}`].filter(Boolean).join("; ");
  } catch (e) {
    build.cost.clefUsd = clefSpent();
    if ((interruptCode as number | null) !== null) return interruptCode as unknown as number; // the signal handler recorded it as interrupted
    return fail(e instanceof Error ? e.message : String(e));
  }
  build.finishedAt = new Date().toISOString();
  writeBuild(registry, entry.id, build);

  const c = build.cost;
  say(`\nBuild ${buildId}: ${build.status}${build.note ? ` (${build.note})` : ""}`);
  say(`  model    ${build.modelDir}: ${build.model?.elements ?? 0} elements, ${build.model?.relationships ?? 0} relationships${build.model?.unlanded ? `, ${build.model.unlanded} changeset(s) the agent left staged, landed after it` : ""}`);
  say(`  cost     ${c.turns} turns, ${c.inputTokens} in / ${c.outputTokens} out tokens (${c.cacheReadTokens} cache read), ${Math.round((c.durationMs ?? 0) / 60000)} min; Clef $${c.clefUsd.toFixed(4)}; notional $${c.notionalUsd?.toFixed(2) ?? "?"}`);
  say(`  entry    experiments/${entry.id}.json (endToEnd.builds)`);
  return build.status === "complete" ? 0 : 4;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
);
