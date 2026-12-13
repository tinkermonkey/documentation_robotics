/**
 * The completeness judge (#2002): for one experiment and one held-out corpus, an agent answers the corpus's
 * completeness questions against the DR model the experiment ended with, checking it against the corpus's
 * code, and the verdicts are recorded with the experiment.
 *
 *   bun judge.ts run --experiment <id> --corpus <corpus> [--model <dir>] [--agent-model opus]
 *       [--max-turns 400] [--timeout-min 90] [--only a-01,b-02] [--force | --resume] [--dry-run]
 *       [--registry <dir>] [--dir <clones>] [--dr <command>] [--cbm <command>]
 *   bun judge.ts score --experiment <id> [--agent-model opus] [--registry <dir>]
 *
 * The model is `--model` (a `documentation-robotics/` folder, or the project folder holding one), else the
 * experiment's latest `model` output for the corpus (what the builder records, #2010). When the builder's
 * `endToEnd.builds` records the build that made it, the judgment names it (`buildId`), the build must be of
 * the suite's commit, and the dr server reads the model with that build's dr unless `--dr` says otherwise. The code is the corpus clone
 * (`--dir`, else DR_EVAL_CORPUS_DIR, else ~/workspace/eval-corpus), which must be at the suite's commit.
 * The agent model is `--agent-model`, else the experiment's configured one, else opus.
 *
 * One Claude Code session (`claude -p`) judges the questions, sealed: on the subscription (the API key is
 * left out of its environment), with no user, project or local settings (none of the maintainer's plugins
 * or hooks), the dr server (the model, read only) and the codebase-memory server (the code graph) as its
 * only MCP servers, Read, Grep and Glob as its only built-in tools, and caps on its turns and time. It runs
 * only on request, and never again for a judgment already held for the experiment, corpus, suite version
 * and fingerprint and agent model: `--force` judges anew, and a judgment a session left incomplete (cut off
 * by a cap) continues with `--resume`, which asks only the unanswered questions. The verdicts file goes
 * under `experiments/judgments/<experiment>/`, and the judgment and its cost onto the experiment's registry
 * entry (`endToEnd.judgments`, `outputs`, `cost.judge`). See "Judging completeness" in the README.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { claudeCodeInvoker } from "../assess-eval/step-a-claude.js";
import type { AgentInvocation, McpServerSpec } from "../assess-eval/step-a-runner.js";
import { inspectClone } from "./corpora.js";
import { loadSuite, suiteFingerprint, type CompletenessSuite } from "./lib/completeness.js";
import { cloneDir, cloneRoot, corporaWithRole } from "./lib/corpora.js";
import { harnessDir } from "./lib/env.js";
import { flagNum, flagStr, parseFlags, writeJson } from "./lib/io.js";
import { readEntry, registryDir, updateEntry, type ExperimentEntry } from "./lib/experiment-registry.js";
import {
  buildJudgePrompt,
  capProblems,
  costOf,
  countVerdicts,
  DEFAULT_AGENT_MODEL,
  DEFAULT_MAX_TURNS,
  DEFAULT_TIMEOUT_MIN,
  judgeClaudeArgs,
  judgeRefusal,
  judgmentKey,
  JUDGE_BUILTIN_TOOLS,
  JUDGE_CBM_TOOLS,
  JUDGE_DR_TOOLS,
  modelFingerprint,
  nextJudgmentRun,
  applyJudgment,
  judgeInitProblem,
  stagedActiveChangeset,
  modelSource,
  parseVerdictLines,
  questionsToAsk,
  scoreJudgments,
  subscriptionEnv,
  verdictsFile,
  verdictsOf,
  verdictsPath,
  type JudgeSession,
  type JudgeVerdict,
  type ModelBuild,
  type Judgment,
  type VerdictsFile,
} from "./lib/judge.js";

const say = (line: string) => console.error(line);
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;

type Flags = Record<string, string | boolean>;

function judgmentsOf(entry: ExperimentEntry): Judgment[] {
  return ((entry.endToEnd?.judgments as Judgment[] | undefined) ?? []).slice();
}

/** The registry entry, or a refusal naming where it looked. */
function entryFor(flags: Flags): { dir: string; entry: ExperimentEntry } {
  const id = flagStr(flags, "experiment");
  if (!id) throw new Error("--experiment <id> is required (bun experiment.ts show <id> shows one)");
  const dir = path.resolve(flagStr(flags, "registry") ?? registryDir(harnessDir()));
  const entry = readEntry(dir, id);
  if (!entry) throw new Error(`no experiment ${id} in ${dir}`);
  return { dir, entry };
}

/**
 * The `documentation-robotics/` folder to judge: --model, else the experiment's latest `model` output for the
 * corpus; and the builder's build that made it, when `endToEnd.builds` records one.
 */
function modelFor(flags: Flags, entry: ExperimentEntry, corpus: string): { dir: string; build?: ModelBuild } {
  const src = modelSource(entry.outputs, entry.endToEnd?.builds, corpus, harnessDir(), flagStr(flags, "model"));
  if (!src) throw new Error(`no model for ${corpus}: pass --model <documentation-robotics folder>, or record the builder's model as a "model" output of ${entry.id}`);
  const inner = path.join(src.path, "documentation-robotics");
  const dir = existsSync(inner) ? inner : src.path;
  if (!existsSync(path.join(dir, "model"))) throw new Error(`${dir} is not a DR model folder (it has no model/)`);
  return { dir, build: src.build };
}

/** A path as the registry records it: relative to the classify-eval directory when it is inside it. */
function recorded(abs: string): string {
  const rel = path.relative(harnessDir(), abs);
  return rel.startsWith("..") || path.isAbsolute(rel) ? abs : rel;
}

/** The dr server reads the model with --dr, else the dr the build was made with, else the installed dr. */
function mcpServers(modelRoot: string, flags: Flags, build?: ModelBuild): McpServerSpec[] {
  const split = (cmd: string) => cmd.split(" ").filter(Boolean);
  const given = flagStr(flags, "dr");
  const [drCmd, ...drArgs] = given ? split(given) : build?.dr ? ["node", build.dr] : ["dr"];
  const [cbmCmd, ...cbmArgs] = split(flagStr(flags, "cbm", "codebase-memory-mcp")!);
  return [
    { name: "dr", command: drCmd, args: [...drArgs, "mcp"], env: { DR_MCP_ROOT_PATH: modelRoot } },
    { name: "codebase-memory-mcp", command: cbmCmd, args: cbmArgs, env: {} },
  ];
}

async function run(flags: Flags): Promise<number> {
  const { dir: registry, entry } = entryFor(flags);
  const corpus = flagStr(flags, "corpus");
  if (!corpus) throw new Error("--corpus <corpus> is required");
  const dataDir = path.join(harnessDir(), "data");
  if (!corporaWithRole("held-out", dataDir).includes(corpus)) say(`Note: ${corpus} is not a held-out corpus; its completeness decides no verdict.`);
  const suite: CompletenessSuite = loadSuite(dataDir, corpus);
  const fingerprint = suiteFingerprint(suite);
  // Entries made before the agent model was configured (#1593) have none.
  const configured: string | undefined = entry.configuration.agentModel;
  const agentModel = flagStr(flags, "agent-model") ?? configured ?? DEFAULT_AGENT_MODEL;
  if (configured && agentModel !== configured) say(`Note: ${entry.id} is configured for agent model ${configured}; judging on ${agentModel} gives a result compared only with others on ${agentModel}.`);

  const { dir: modelDir, build } = modelFor(flags, entry, corpus);
  if (build && build.corpusCommit !== suite.source_commit)
    throw new Error(`build ${build.id} is of ${corpus} at ${build.corpusCommit}, not the suite's ${suite.source_commit}: its model can't be judged against these questions`);
  const modelRoot = path.dirname(modelDir);
  const active = stagedActiveChangeset(modelRoot);
  if (active)
    throw new Error(`changeset ${active} is active on ${modelRoot}: dr reads would show the model with it applied, which isn't the model judged. Land or deactivate it first`);
  if (build?.dr && !flagStr(flags, "dr") && !existsSync(build.dr))
    throw new Error(`build ${build.id}'s dr (${build.dr}) is gone: pass --dr <command> to read the model with another dr`);
  const modelSha = modelFingerprint(modelDir);
  const codeDir = cloneDir(cloneRoot(flagStr(flags, "dir")), corpus);
  const clone = inspectClone(codeDir);
  if (!clone.exists) throw new Error(`no clone of ${corpus} at ${codeDir}: bun corpora.ts --fetch makes it`);
  if (clone.head !== suite.source_commit) throw new Error(`${codeDir} is at ${clone.head ?? "no commit"}, not the suite's ${suite.source_commit}: the judge reads the code the questions were written on`);

  const maxTurns = flagNum(flags, "max-turns", DEFAULT_MAX_TURNS);
  const timeoutMin = flagNum(flags, "timeout-min", DEFAULT_TIMEOUT_MIN);
  const caps = capProblems({ maxTurns, timeoutMin });
  if (caps.length) throw new Error(caps.join("; "));

  const parts = { experiment: entry.id, corpus, suiteVersion: suite.version, suiteFingerprint: fingerprint, agentModel };
  const key = judgmentKey(parts);
  const held = judgmentsOf(entry).filter((j) => j.key === key);
  const force = flags.force === true;
  const resume = flags.resume === true;
  const refused = judgeRefusal(held, { force, resume, modelSha });
  if (refused) {
    say(`Refused: ${refused}.`);
    return 1;
  }
  const last = held[held.length - 1];
  const runNo = nextJudgmentRun(held, resume);
  const verdictsAbs = path.join(registry, verdictsPath(parts, runNo));
  const prior: Map<string, JudgeVerdict> =
    resume && existsSync(verdictsAbs) ? verdictsOf(JSON.parse(readFileSync(verdictsAbs, "utf8")) as VerdictsFile) : new Map();
  const only = (flagStr(flags, "only") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const questions = questionsToAsk(suite, new Set(prior.keys()), only);
  if (!questions.length) {
    say("Nothing to ask: every question named already has a verdict.");
    return 0;
  }

  const servers = mcpServers(modelRoot, flags, build);
  const prompt = buildJudgePrompt({ suite, questions, modelDir, codeDir, maxTurns, timeoutMin });
  const invocation: AgentInvocation = {
    questionId: `${corpus}:${questions.length}`,
    prompt,
    cwd: codeDir,
    mcpServers: servers,
    maxTurns,
    maxBudgetUsd: NaN,
    model: agentModel,
    tools: JUDGE_BUILTIN_TOOLS,
    allowedTools: [...JUDGE_DR_TOOLS, ...JUDGE_CBM_TOOLS, ...JUDGE_BUILTIN_TOOLS],
    extraArgs: judgeClaudeArgs(modelRoot),
    env: subscriptionEnv(process.env),
    timeoutMs: timeoutMin * 60_000,
    // Ended at its start on paid auth or a server that didn't connect, before it spends anything.
    onInit: (init) => judgeInitProblem(init, servers.map((m) => m.name)),
  };
  const invoker = claudeCodeInvoker(flagStr(flags, "claude", "claude"));
  say(`Judgment ${key} (run ${runNo}${resume ? ", resumed" : ""})`);
  say(`  model ${modelDir} (sha ${modelSha}); code ${codeDir} at ${suite.source_commit.slice(0, 12)}`);
  say(`  ${questions.length} of ${suite.questions.length} questions; caps ${maxTurns} assistant messages, ${timeoutMin} minutes; agent model ${agentModel}`);
  if (flags["dry-run"]) {
    console.log(`Dry run: nothing is run and nothing is written.\n\n${invoker.describe(invocation)}\n\nPrompt:\n${prompt}`);
    return 0;
  }

  const now = () => new Date().toISOString();
  const verdicts = new Map(prior);
  const judgment: Judgment =
    resume && last
      ? { ...last }
      : {
          ...parts,
          key,
          run: runNo,
          status: "incomplete",
          model: { path: recorded(modelDir), sha256: modelSha },
          ...(build ? { buildId: build.id } : {}),
          code: { path: codeDir, commit: suite.source_commit },
          verdicts: recorded(verdictsAbs),
          counts: { questions: suite.questions.length, answered: 0, yes: 0, counted: 0, unanswered: suite.questions.length },
          completeness: 0,
          sessions: [],
          cost: costOf([]),
          started: now(),
          updated: now(),
        };
  const save = () => {
    const c = countVerdicts(suite, verdicts);
    const { completeness, ...counts } = c;
    judgment.counts = counts;
    judgment.completeness = completeness;
    judgment.status = counts.unanswered === 0 ? "complete" : "incomplete";
    judgment.cost = costOf(judgment.sessions);
    judgment.updated = now();
    mkdirSync(path.dirname(verdictsAbs), { recursive: true });
    writeJson(verdictsAbs, verdictsFile(judgment, suite, verdicts));
    updateEntry(registry, entry.id, (e) => applyJudgment(e, judgment));
  };
  // Recorded before the session starts, so a run that dies still leaves a judgment --resume continues.
  save();

  const startedAt = now();
  const t0 = Date.now();
  const result = await invoker.invoke(invocation);
  const asked = new Set(questions.map((q) => q.id));
  const { verdicts: got, unusable } = parseVerdictLines(result.texts ?? [result.text], asked);
  for (const [id, v] of got) verdicts.set(id, v);
  const session: JudgeSession = {
    sessionId: result.sessionId,
    startedAt,
    finishedAt: now(),
    stop: result.stop,
    error: result.error,
    asked: [...asked],
    answered: got.size,
    unusable,
    agentModelId: result.agentModel,
    authSource: result.authSource,
    mcpServers: result.mcpServers,
    turns: result.turns,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    cacheReadTokens: result.cacheReadTokens,
    cacheCreationTokens: result.cacheCreationTokens,
    durationMs: result.durationMs,
    wallMs: Date.now() - t0,
    notionalUsd: result.costUsd,
  };
  judgment.sessions.push(session);
  save();

  const c = judgment.counts;
  say(`Session ${session.sessionId ?? "(no id)"} ended: ${session.stop}${session.error ? ` (${session.error})` : ""}; ${session.answered} of ${asked.size} questions answered.`);
  if (session.authSource && session.authSource !== "none") say(`Warning: Claude Code authenticated with ${session.authSource}, not the subscription.`);
  for (const u of unusable) say(`  unusable line (${u.reason}): ${u.line}`);
  say(
    `Cost: ${session.turns} turns, ${session.inputTokens ?? 0} in + ${session.cacheReadTokens ?? 0} cache read + ${session.cacheCreationTokens ?? 0} cache written, ${session.outputTokens ?? 0} out, ${Math.round(session.wallMs / 1000)} s (${session.notionalUsd === undefined ? "no list price: the session wrote no result line, so its tokens were summed from its messages" : `list price $${session.notionalUsd.toFixed(2)}, not billed on the subscription`}).`,
  );
  say(`${judgment.status === "complete" ? "Complete" : "Incomplete"}: ${c.counted} of ${c.questions} yes with confidence (${pct(judgment.completeness)}); ${c.yes} yes, ${c.answered - c.yes} no, ${c.unanswered} unanswered.`);
  if (judgment.status !== "complete") say(`Unanswered questions stay unanswered until --resume asks them.`);
  say(`Verdicts: ${verdictsAbs}`);
  return judgment.status === "complete" ? 0 : 1;
}

function score(flags: Flags): number {
  const { entry } = entryFor(flags);
  // Entries made before the agent model was configured (#1593) have none.
  const configured: string | undefined = entry.configuration.agentModel;
  const agentModel = flagStr(flags, "agent-model") ?? configured ?? DEFAULT_AGENT_MODEL;
  const files = judgmentsOf(entry)
    .map((j) => path.resolve(harnessDir(), j.verdicts))
    .filter((f) => existsSync(f))
    .map((f) => JSON.parse(readFileSync(f, "utf8")) as VerdictsFile);
  const s = scoreJudgments(files, agentModel);
  if (!s.corpora.length) {
    say(`No judgments of ${entry.id} on agent model ${agentModel}.`);
    return 1;
  }
  const iv = (x: { interval: { lo: number; hi: number } | null }) => (x.interval ? ` [${pct(x.interval.lo)}, ${pct(x.interval.hi)}]` : "");
  console.log(`Completeness of ${entry.id}, agent model ${agentModel} (yes with confidence / questions, Wilson 95%):`);
  for (const c of s.corpora)
    console.log(`  ${c.corpus} v${c.suiteVersion} ${c.suiteFingerprint} run ${c.run}: ${c.counted}/${c.questions} = ${pct(c.completeness)}${iv(c)}${c.status === "complete" ? (c.note ? ` (not pooled: ${c.note})` : "") : ` (incomplete: ${c.unanswered} unanswered, not pooled)`}`);
  console.log(`  pooled over ${s.pooled.corpora.join(", ") || "no complete judgment"}: ${s.pooled.counted}/${s.pooled.questions} = ${pct(s.pooled.completeness)}${iv(s.pooled)}`);
  return 0;
}

async function main(): Promise<number> {
  const [cmd] = process.argv.slice(2);
  const flags = parseFlags(process.argv.slice(3));
  if (cmd === "run") return run(flags);
  if (cmd === "score") return score(flags);
  say("usage: bun judge.ts run --experiment <id> --corpus <corpus> [--model <dir>] [--dry-run] [--force | --resume] ...\n       bun judge.ts score --experiment <id> [--agent-model opus]");
  return 2;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    say((err as Error).message);
    process.exit(1);
  },
);
