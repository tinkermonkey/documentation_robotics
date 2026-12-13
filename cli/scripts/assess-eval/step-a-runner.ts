/**
 * The headless step A runner (core): drives RUNBOOK.md's step A by script, one agent session per
 * question, and writes the answer log `score.ts` and `log-check.ts` read. Pure apart from the
 * files it is given, and it never talks to a model itself: an `AgentInvoker` does (step-a-claude.ts
 * is Claude Code's; Copilot's goes beside it). Tests drive it with a stub invoker.
 *
 * The founding rule holds here. The runner hands the agent the question, the witnesses'
 * suggestions and the ledger rows, and asks it to interpret them. It decides nothing: it does not
 * choose a verdict, skip a question as not applicable, or drop a line for being wrong. It stamps
 * the begin and end lines around each session (the times the work happened) and appends the
 * agent's own verdict lines, and records what it could not use, for `log-check.ts` and the
 * maintainer.
 */
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import type { Bank, Question } from "./bank.js";
import { VERDICTS } from "./log-check.js";

export interface McpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** One session: one question, asked of one agent. */
export interface AgentInvocation {
  questionId: string;
  prompt: string;
  /** The repository the model describes; the agent's working directory. */
  cwd: string;
  mcpServers: McpServerSpec[];
  maxTurns: number;
  /** The most one session may spend, in USD. Not a positive number: no budget cap is passed. */
  maxBudgetUsd: number;
  model?: string;
  /** The MCP tools and built-in tools the session may use unattended; default ALLOWED_TOOLS (step-a-claude.ts). */
  allowedTools?: string[];
  /** The built-in tools the session has at all (`--tools`); default Claude Code's own set. */
  tools?: string[];
  /** More `claude` arguments, such as `--setting-sources` or `--add-dir`. */
  extraArgs?: string[];
  /** The session's whole environment; default this process's. */
  env?: Record<string, string>;
  /** End the session after this many milliseconds (a wall-clock cap); none when absent. */
  timeoutMs?: number;
  /**
   * Read the session's start (its model, auth source and MCP servers) before it does anything: a reason
   * returned ends the session at once, recorded as an error with that reason.
   */
  onInit?: (init: SessionInit) => string | null;
  /** Where to append the session's stream-json lines as they arrive (its transcript). */
  transcriptPath?: string;
  /** Ends the session early when aborted (stop `error`, "interrupted"); the invoker still cleans up after it. */
  signal?: AbortSignal;
}

export type Stop = "complete" | "max-turns" | "budget" | "timeout" | "error";

/** What Claude Code reports when a session starts. */
export interface SessionInit {
  model?: string;
  authSource?: string;
  mcpServers?: { name: string; status: string }[];
  sessionId?: string;
}

export interface AgentResult {
  /** The agent's final message: where its verdict lines are read from. */
  text: string;
  turns: number;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** Input read from and written to the prompt cache: most of a long session's input. */
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** The session's own duration, as Claude Code reports it. */
  durationMs?: number;
  /** The model the session ran on, as Claude Code reports it at start. */
  agentModel?: string;
  /** How Claude Code authenticated, as it reports it at start (`none`: the subscription's login, not an API key). */
  authSource?: string;
  /** Every assistant text of the session, in order: a capped session's earlier answers are here. */
  texts?: string[];
  /** The MCP servers and their status at start (`connected`, `failed`, ...), as Claude Code reported them. */
  mcpServers?: { name: string; status: string }[];
  sessionId?: string;
  stop: Stop;
  error?: string;
}

export interface AgentInvoker {
  /** "claude-code", "copilot". Recorded with each run. */
  readonly agent: string;
  /** What `invoke` would run, for the dry run: the command line, secrets left out. */
  describe(inv: AgentInvocation): string;
  /** The agent's version, recorded with the run (best effort). */
  version(): Promise<string | undefined>;
  invoke(inv: AgentInvocation): Promise<AgentResult>;
}

export interface RunOptions {
  model: string;
  repo: string;
  logPath: string;
  /** Question ids to run; every question when empty. */
  only: string[];
  agentModel?: string;
  maxTurns: number;
  maxBudgetUsd: number;
  /** Stop before a question once the sessions so far have spent this much (optional). */
  maxTotalUsd?: number;
  dryRun: boolean;
  yesSpend: boolean;
  /** Replace an existing log instead of refusing. */
  force: boolean;
  /** `dr` and `codebase-memory-mcp` commands. */
  drCommand: { command: string; args: string[] };
  cbmCommand: { command: string; args: string[] };
}

export interface PlannedQuestion {
  id: string;
  prompt: string;
  promptTokensEstimate: number;
}

export interface Plan {
  model: string;
  repo: string;
  agent: string;
  agentModel?: string;
  bankVersion: string;
  bankSha256: string;
  logPath: string;
  metaPath: string;
  mcpServers: McpServerSpec[];
  maxTurns: number;
  maxBudgetUsd: number;
  maxTotalUsd?: number;
  questions: PlannedQuestion[];
  /** The most the run can spend: the per-session cap times the sessions, or the total cap. */
  ceilingUsd: number;
}

/** The meta file beside a log: `answers.jsonl` -> `answers.meta.json`. */
export const metaPathFor = (logPath: string): string =>
  logPath.replace(/\.jsonl$/, "") + ".meta.json";

/**
 * Refuses a live run without an explicit spend flag and both caps. The caps are checked as values,
 * not as presence: zero, negative and NaN are no cap.
 */
export function checkSpendGuard(
  o: Pick<RunOptions, "dryRun" | "yesSpend" | "maxTurns" | "maxBudgetUsd">
): string[] {
  if (o.dryRun) return [];
  const problems: string[] = [];
  if (!o.yesSpend)
    problems.push(
      "a live run spends model tokens: pass --yes-spend (or --dry-run to see what would run)"
    );
  if (!Number.isFinite(o.maxTurns) || o.maxTurns <= 0)
    problems.push("a live run needs --max-turns <n> (a positive turn cap)");
  if (!Number.isFinite(o.maxBudgetUsd) || o.maxBudgetUsd <= 0)
    problems.push(
      "a live run needs --max-budget-usd <n> (a positive per-question cap)"
    );
  return problems;
}

export function dataFor(model: string, harnessDir: string): string {
  return path.join(harnessDir, "data", model);
}

/** `witnesses.md`'s section for one question (`## Q7. ...` up to the next `## `). */
export function witnessSection(md: string | undefined, id: string): string {
  if (!md) return "";
  const parts = md.split(/^(?=## )/m);
  return parts.find((p) => p.startsWith(`## ${id}.`))?.trimEnd() ?? "";
}

export const SYSTEM_RULE =
  "You interpret everything yourself. The witness and ledger lines below are suggestions from deterministic checks: a starting point, never a rule. Nothing is wrong, missing or to be modelled until you have read the code and decided. What a check cannot see or confirm is for you to check, not a finding. The runner decides nothing: every verdict is yours.";

/** The prompt for one question: RUNBOOK.md step A, narrowed to this question. */
export function buildPrompt(
  bankVersion: string,
  q: Question,
  section: string,
  model: string
): string {
  return [
    `You are doing step A of the model review protocol, question ${q.id} of review question bank ${bankVersion}, for the model "${model}". You have the dr MCP server (the model, the spec, changesets) and the codebase-memory MCP server (the code graph) attached, and the repository is your working directory.`,
    "",
    SYSTEM_RULE,
    "",
    `## ${q.id}. ${q.question}`,
    "",
    `View: ${q.view}. Layers: ${q.layers.join(", ")}.`,
    q.answer ? `What an answer looks like: ${q.answer}` : "",
    q.evidence.length ? `Where evidence lives: ${q.evidence.join("; ")}` : "",
    "",
    "### The checks' suggestions for this question",
    "",
    section ||
      "(no witnesses.md section was found for this question: work from the question itself)",
    "",
    "### What to do",
    "",
    '1. Use the changeset `review-questions` (create it with the intent "Answers to review question bank ' +
      bankVersion +
      '" if it does not exist, and activate it). Stage what the evidence supports with `model_add` and `relationship_add`, checking each type with `spec_type`, with a source reference on every element (`sourceProvenance` "extracted" when it points at the code that is the element, "inferred" when you concluded it, and say why in the note).',
    "2. Check that the question applies to this repository (the section above says what the checks think). If it does not, the verdict is `not-applicable`.",
    "3. For every fired witness item, every code-witness difference and every ledger row above, read the code and decide. Do not fix what no question or ledger row asks about: note it as `outside`.",
    "4. End with your answer log lines, one JSON object per line in a ```jsonl fence, as your last message. Do not write begin or end lines and do not write times: the runner adds them.",
    "",
    `Verdicts: ${VERDICTS.join(", ")}. Each line has \`verdict\` and exactly one of \`witness\`, \`ledger\`, \`p0\` or \`outside\` (a \`not-applicable\` line is question level and takes none), and usually \`item\`, \`staged\`, \`provenance\`, \`evidence\` (file:line) and \`note\`. Log every witness: a line for each fired item (or group) and one \`not-fired\` line for each witness that did not fire. Example:`,
    '```jsonl\n{"witness":"collection-accessed","item":"data-store.collection.users","verdict":"wired","staged":["application.applicationfunction.save-user accesses data-store.collection.users"],"provenance":"extracted","evidence":["src/db/users.ts:42"],"note":""}\n{"witness":"collection-in-database","verdict":"not-fired","note":""}\n```'
  ]
    .filter((l, i, a) => !(l === "" && a[i - 1] === ""))
    .join("\n");
}

export function buildMcpServers(
  o: Pick<RunOptions, "repo" | "drCommand" | "cbmCommand">
): McpServerSpec[] {
  return [
    {
      name: "dr",
      command: o.drCommand.command,
      args: [...o.drCommand.args, "mcp"],
      // In process: the named dr serves the tools itself. Without it `dr mcp` bridges to the user's
      // central DR process, whatever dr that runs, and a --dr-command (or an experiment's dr) is not
      // what answers.
      env: { DR_MCP_ROOT_PATH: o.repo, DR_MCP_IN_PROCESS: "1" }
    },
    {
      name: "codebase-memory-mcp",
      command: o.cbmCommand.command,
      args: o.cbmCommand.args,
      env: {}
    }
  ];
}

export function planRun(
  o: RunOptions,
  bank: Bank,
  bankText: string,
  witnessMd: string | undefined,
  agent: string
): Plan {
  const unknown = o.only.filter(
    (id) => !bank.questions.some((q) => q.id === id)
  );
  if (unknown.length)
    throw new Error(`Not in bank ${bank.version}: ${unknown.join(", ")}`);
  const chosen = bank.questions.filter(
    (q) => !o.only.length || o.only.includes(q.id)
  );
  const questions = chosen.map((q) => {
    const prompt = buildPrompt(
      bank.version,
      q,
      witnessSection(witnessMd, q.id),
      o.model
    );
    return {
      id: q.id,
      prompt,
      promptTokensEstimate: Math.ceil(prompt.length / 4)
    };
  });
  const perSession = Number.isFinite(o.maxBudgetUsd) ? o.maxBudgetUsd : 0;
  const all = perSession * questions.length;
  return {
    model: o.model,
    repo: o.repo,
    agent,
    agentModel: o.agentModel,
    bankVersion: bank.version,
    bankSha256: createHash("sha256")
      .update(bankText)
      .digest("hex")
      .slice(0, 12),
    logPath: o.logPath,
    metaPath: metaPathFor(o.logPath),
    mcpServers: buildMcpServers(o),
    maxTurns: o.maxTurns,
    maxBudgetUsd: o.maxBudgetUsd,
    maxTotalUsd: o.maxTotalUsd,
    questions,
    ceilingUsd: o.maxTotalUsd !== undefined ? Math.min(all, o.maxTotalUsd) : all
  };
}

/** What `--dry-run` prints: nothing here runs, and nothing is written. */
export function describePlan(plan: Plan, invoker: AgentInvoker): string {
  const lines = [
    `Dry run: nothing is run and nothing is written.`,
    `Agent: ${plan.agent}${plan.agentModel ? ` (model ${plan.agentModel})` : ""}`,
    `Model: ${plan.model}, repository ${plan.repo}`,
    `Bank version: ${plan.bankVersion} (questions.json sha256 ${plan.bankSha256})`,
    `Answer log: ${plan.logPath}`,
    `Run record: ${plan.metaPath}`,
    `MCP servers: ${plan.mcpServers.map((s) => `${s.name} (${[s.command, ...s.args].join(" ")})`).join(", ")}`,
    `Caps per question: ${Number.isFinite(plan.maxTurns) ? `${plan.maxTurns} turns` : "no turn cap set"}, ${Number.isFinite(plan.maxBudgetUsd) ? `$${plan.maxBudgetUsd}` : "no budget cap set"}${plan.maxTotalUsd !== undefined ? `; $${plan.maxTotalUsd} for the run` : ""}`,
    `Sessions: ${plan.questions.length} (${plan.questions.map((q) => q.id).join(", ")})`,
    `Cost: ${plan.ceilingUsd > 0 ? `a ceiling of $${plan.ceilingUsd.toFixed(2)} (${plan.questions.length} sessions at the per-question cap)` : "no ceiling, since no budget cap is set"}. The prompts alone are about ${plan.questions.reduce((n, q) => n + q.promptTokensEstimate, 0)} tokens in; what the agent reads and writes beyond them is what the cap bounds, and no typical figure is claimed here (the heimdall pilot's per-question token use is in score.ts's report).`,
    `Live run: add --yes-spend (with --max-turns and --max-budget-usd).`,
    ""
  ];
  const first = plan.questions[0];
  if (first) {
    lines.push(
      `Command for ${first.id}:`,
      invoker.describe(toInvocation(plan, first)),
      "",
      `Prompt for ${first.id}:`,
      first.prompt
    );
  }
  return lines.join("\n");
}

export function toInvocation(plan: Plan, q: PlannedQuestion): AgentInvocation {
  return {
    questionId: q.id,
    prompt: q.prompt,
    cwd: plan.repo,
    mcpServers: plan.mcpServers,
    maxTurns: plan.maxTurns,
    maxBudgetUsd: plan.maxBudgetUsd,
    model: plan.agentModel
  };
}

/**
 * The verdict lines in an agent's final message: JSON objects, one per line, anywhere in it (a
 * fenced block is the ask, bare lines are accepted). A line is kept when it is an object with a
 * string `verdict`; the runner does not judge the verdict, `log-check.ts` does. Anything else
 * that looked like a JSON line is reported.
 */
export function parseAnswerLines(text: string): {
  kept: Array<Record<string, unknown>>;
  unusable: string[];
} {
  const kept: Array<Record<string, unknown>> = [];
  const unusable: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    try {
      const o = JSON.parse(line) as Record<string, unknown>;
      if (typeof o.verdict === "string") kept.push(o);
      else unusable.push(line.slice(0, 200));
    } catch {
      unusable.push(line.slice(0, 200));
    }
  }
  return { kept, unusable };
}

export interface QuestionRecord {
  id: string;
  stop: Stop;
  turns: number;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  sessionId?: string;
  lines: number;
  /** Lines of the agent's message that looked like JSON and had no verdict, or were not JSON. */
  unusable: string[];
  /** begin and end timestamps written to the log. */
  begin: string;
  end?: string;
  error?: string;
}

export interface RunRecord {
  agent: string;
  agentVersion?: string;
  agentModel?: string;
  model: string;
  repo: string;
  bankVersion: string;
  bankSha256: string;
  log: string;
  maxTurns: number;
  maxBudgetUsd: number;
  startedAt: string;
  finishedAt: string;
  status: "complete" | "stopped";
  stoppedBecause?: string;
  totalCostUsd?: number;
  questions: QuestionRecord[];
}

export interface Deps {
  invoker: AgentInvoker;
  /** The time, as ISO-8601; injected so tests can tell begin from end. */
  now: () => string;
}

const append = (file: string, obj: object) =>
  appendFileSync(file, JSON.stringify(obj) + "\n");

/**
 * Runs the plan: per question, a begin line, the agent's session, the agent's own lines, an end
 * line. Stops at the first session that errors, or when the run's total cap is reached; what was
 * written stays, and the record says why it stopped.
 */
export async function runStepA(
  plan: Plan,
  deps: Deps,
  force = false
): Promise<RunRecord> {
  if (existsSync(plan.logPath) && !force)
    throw new Error(
      `${plan.logPath} exists: a log is one run's. Pass --log <other file> for another run (repeats keep their logs side by side), or --force to replace it.`
    );
  mkdirSync(path.dirname(plan.logPath), { recursive: true });
  writeFileSync(plan.logPath, "");
  const startedAt = deps.now();
  const record: RunRecord = {
    agent: plan.agent,
    agentVersion: await deps.invoker.version().catch(() => undefined),
    agentModel: plan.agentModel,
    model: plan.model,
    repo: plan.repo,
    bankVersion: plan.bankVersion,
    bankSha256: plan.bankSha256,
    log: plan.logPath,
    maxTurns: plan.maxTurns,
    maxBudgetUsd: plan.maxBudgetUsd,
    startedAt,
    finishedAt: startedAt,
    status: "complete",
    questions: []
  };
  let spent = 0;
  const save = () => {
    record.finishedAt = deps.now();
    if (spent) record.totalCostUsd = spent;
    writeFileSync(plan.metaPath, JSON.stringify(record, null, 2) + "\n");
  };
  save();
  for (const q of plan.questions) {
    if (plan.maxTotalUsd !== undefined && spent >= plan.maxTotalUsd) {
      record.status = "stopped";
      record.stoppedBecause = `the run's $${plan.maxTotalUsd} cap was reached before ${q.id}`;
      break;
    }
    const begin = deps.now();
    append(plan.logPath, { t: begin, q: q.id, event: "begin" });
    const qr: QuestionRecord = {
      id: q.id,
      stop: "error",
      turns: 0,
      lines: 0,
      unusable: [],
      begin
    };
    record.questions.push(qr);
    let result: AgentResult;
    try {
      result = await deps.invoker.invoke(toInvocation(plan, q));
    } catch (e) {
      qr.error = e instanceof Error ? e.message : String(e);
      record.status = "stopped";
      record.stoppedBecause = `${q.id}: the agent failed (${qr.error})`;
      save();
      break;
    }
    Object.assign(qr, {
      stop: result.stop,
      turns: result.turns,
      costUsd: result.costUsd,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      sessionId: result.sessionId,
      error: result.error
    });
    spent += result.costUsd ?? 0;
    const { kept, unusable } = parseAnswerLines(result.text);
    qr.unusable = unusable;
    for (const l of kept) {
      // The agent's line, as written; only `t` and `q` are the runner's.
      const { t: _t, q: _q, event: _e, ...rest } = l;
      append(plan.logPath, { t: deps.now(), q: q.id, ...rest });
    }
    qr.lines = kept.length;
    qr.end = deps.now();
    append(plan.logPath, { t: qr.end, q: q.id, event: "end" });
    if (result.stop !== "complete") {
      record.status = "stopped";
      record.stoppedBecause = `${q.id}: session stopped on ${result.stop}${result.error ? ` (${result.error})` : ""}`;
      save();
      break;
    }
    save();
  }
  save();
  return record;
}

export function readBank(harnessDir: string): { text: string } {
  return {
    text: readFileSync(path.join(harnessDir, "questions.json"), "utf8")
  };
}
