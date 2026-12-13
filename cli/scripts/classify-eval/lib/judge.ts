/**
 * The completeness judge (#2002): an agent answers a held-out corpus's completeness questions against the
 * DR model an extraction experiment ended with, and completeness is the share answered "yes" with
 * confidence. This file is the judge's pure part: the prompt (its mission), reading the verdict lines it
 * writes, the judgment's key and what refuses a run, scoring, and the cost. `judge.ts` runs the session
 * (through assess-eval's shared Claude Code invoker) and writes the files; nothing here spends tokens.
 *
 * The founding rule holds: the judge interprets. This code decides no verdict, lowers no bar and turns no
 * answer into another. It keeps the judge to the output contract (a verdict names a suite question, says
 * yes or no with a confidence, and a yes cites the model elements it rests on) and reports a line that
 * breaks it, so that question is asked again rather than guessed.
 *
 * Dependency-free apart from the CLI's Wilson interval, so the CLI's test suite can exercise it.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { wilson } from "../../../src/analyzers/classifier/bands.js";
import type { CompletenessQuestion, CompletenessSuite } from "./completeness.js";

/** The verdicts file's format. */
export const VERDICTS_FORMAT = "dr-completeness-verdicts/1";

export const ANSWERS = ["yes", "no"] as const;
export type Answer = (typeof ANSWERS)[number];

/**
 * How sure the judge is of its verdict: `high` when it found the model's answer (or its absence) and checked
 * it against the code; `medium` when it checked most of it; `low` when it could not settle it.
 */
export const CONFIDENCES = ["high", "medium", "low"] as const;
export type Confidence = (typeof CONFIDENCES)[number];

/** The confidences at which a "yes" counts toward completeness: "yes with confidence". A low-confidence yes is unsure. */
export const CONFIDENT: ReadonlySet<Confidence> = new Set(["high", "medium"]);

/** The agent model judge runs use unless the experiment or `--agent-model` says otherwise (the maintainer's decision, 2026-12-13). */
export const DEFAULT_AGENT_MODEL = "opus";

/** A session's caps when the flags don't give them: Claude Code assistant messages (a turn can be several) and minutes. */
export const DEFAULT_MAX_TURNS = 400;
export const DEFAULT_TIMEOUT_MIN = 90;

/** One question's verdict, as the judge wrote it. */
export interface JudgeVerdict {
  question: string;
  answer: Answer;
  confidence: Confidence;
  /** What the verdict rests on, in a sentence or two. */
  basis: string;
  /** The model elements the answer rests on (for a no, the nearest the model comes; may be empty). */
  elements: string[];
  /** The code checked: `path` or `path:line`. */
  code: string[];
  /** For a no: what of yes_when the model lacks or gets wrong. Empty for a yes. */
  missing: string[];
  /** Something wrong with the question itself (a count the code doesn't bear out, a stale pointer), for the suite's next version. */
  suite_note?: string;
}

/** Whether a verdict counts toward completeness: "yes" with confidence. */
export const counted = (v: Pick<JudgeVerdict, "answer" | "confidence">): boolean => v.answer === "yes" && CONFIDENT.has(v.confidence);

/** What identifies a judgment: the same key is never judged twice unless forced. */
export interface JudgmentKeyParts {
  experiment: string;
  corpus: string;
  suiteVersion: number;
  suiteFingerprint: string;
  agentModel: string;
}

export function judgmentKey(k: JudgmentKeyParts): string {
  return `${k.experiment}/${k.corpus}@v${k.suiteVersion}:${k.suiteFingerprint}:${k.agentModel}`;
}

/** One Claude Code session of a judgment. */
export interface JudgeSession {
  sessionId?: string;
  startedAt: string;
  finishedAt: string;
  /** How it ended: `complete`, or the cap or error that ended it. */
  stop: string;
  error?: string;
  /** The questions it was asked. */
  asked: string[];
  /** Verdicts it gave that were kept. */
  answered: number;
  /** Verdict lines it wrote that broke the contract, with why. */
  unusable: { line: string; reason: string }[];
  /** The model the session ran on and how it was authenticated, as Claude Code reported them (`none` is the subscription). */
  agentModelId?: string;
  authSource?: string;
  /** Its MCP servers and their status at start. */
  mcpServers?: { name: string; status: string }[];
  turns: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** Claude Code's own duration, and the wall-clock time the invoker saw. */
  durationMs?: number;
  wallMs: number;
  /** What the session would cost at list price, as Claude Code reports it. On the subscription nothing is billed. */
  notionalUsd?: number;
}

export interface JudgeCost {
  sessions: number;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  durationMs: number;
  wallMs: number;
  notionalUsd: number;
}

export type JudgmentStatus = "complete" | "incomplete";

/** A judgment's record on the experiment's registry entry (`endToEnd.judgments`). */
export interface Judgment extends JudgmentKeyParts {
  key: string;
  /** 1 for the first judgment of a key; a forced re-judgment is the next number. */
  run: number;
  status: JudgmentStatus;
  /** The model folder judged and a hash of its files, so a changed model is never read as the judged one. */
  model: { path: string; sha256: string };
  /** The builder's build of the model (`endToEnd.builds[].id`), when the model came from one. */
  buildId?: string;
  /** The corpus clone the code was read from, and its commit. */
  code: { path: string; commit: string };
  /** The verdicts file, relative to the classify-eval directory (absolute when the registry is elsewhere). */
  verdicts: string;
  counts: { questions: number; answered: number; yes: number; counted: number; unanswered: number };
  /** counted / questions. */
  completeness: number;
  sessions: JudgeSession[];
  cost: JudgeCost;
  started: string;
  updated: string;
}

/** The verdicts file: every question's verdict, keyed by question id, for the comparison to pair. */
export interface VerdictsFile {
  format: typeof VERDICTS_FORMAT;
  key: string;
  experiment: string;
  corpus: string;
  suite: { version: number; fingerprint: string; questions: number };
  agentModel: string;
  run: number;
  model: { path: string; sha256: string };
  status: JudgmentStatus;
  /** Every suite question, in suite order: its area, and its verdict or null when not yet answered. */
  questions: { id: string; area: string; counted: boolean; verdict: JudgeVerdict | null }[];
}

/**
 * What stops a judge run, or null when it may go ahead. `existing` are the judgments already held for this
 * key, oldest first. A complete one is never judged again unless forced; an incomplete one continues with
 * `resume`, on the same model only.
 */
export function judgeRefusal(existing: Pick<Judgment, "key" | "run" | "status" | "model">[], o: { force: boolean; resume: boolean; modelSha: string }): string | null {
  if (o.force && o.resume) return "--force judges anew and --resume continues: pass one";
  const last = existing[existing.length - 1];
  if (!last) return o.resume ? "nothing to resume: no judgment is held for this experiment, corpus, suite version and fingerprint and agent model" : null;
  if (o.force) return null;
  const changed = last.model.sha256 !== o.modelSha;
  if (o.resume) {
    if (last.status === "complete") return `${last.key} (run ${last.run}) is complete: there is nothing to resume (--force judges it anew)`;
    if (changed) return `the model changed since ${last.key} (run ${last.run}) was started: --force judges the new model anew`;
    return null;
  }
  if (last.status === "complete")
    return `${last.key} (run ${last.run}) is already judged${changed ? ", on a model that has changed since" : ""}: --force judges it anew`;
  return `${last.key} (run ${last.run}) was started and is incomplete: --resume continues it${changed ? " (but the model changed since, so --force judges anew)" : ""}, --force judges anew`;
}

/** The longest timer JavaScript keeps (2^31 - 1 ms): a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Problems with a live run's caps (empty when they hold). Zero, negative and NaN are no cap. */
export function capProblems(o: { maxTurns: number; timeoutMin: number }): string[] {
  const p: string[] = [];
  if (!Number.isFinite(o.maxTurns) || o.maxTurns <= 0) p.push("--max-turns must be a positive number");
  if (!Number.isFinite(o.timeoutMin) || o.timeoutMin <= 0) p.push("--timeout-min must be a positive number of minutes");
  else if (o.timeoutMin * 60_000 > MAX_TIMER_MS) p.push(`--timeout-min must be at most ${Math.floor(MAX_TIMER_MS / 60_000)} minutes (a longer timer fires at once)`);
  return p;
}

/** The questions a run asks: every one, or (resuming) those with no verdict yet; `only` narrows either. */
export function questionsToAsk(suite: CompletenessSuite, answered: ReadonlySet<string>, only: string[] = []): CompletenessQuestion[] {
  const unknown = only.filter((id) => !suite.questions.some((q) => q.id === id));
  if (unknown.length) throw new Error(`not in the ${suite.corpus} suite: ${unknown.join(", ")}`);
  return suite.questions.filter((q) => !answered.has(q.id) && (!only.length || only.includes(q.id)));
}

/** The dr tools the judge may call: reading the model only. */
export const JUDGE_DR_TOOLS = ["model_list", "model_show", "model_search", "model_stats", "model_info", "model_trace", "spec_type"].map((t) => `mcp__dr__${t}`);

/** The codebase-memory tools the judge may call: reading the code graph (index_repository builds its index, outside the repository). */
export const JUDGE_CBM_TOOLS = [
  "list_projects",
  "index_status",
  "index_repository",
  "search_graph",
  "query_graph",
  "trace_path",
  "get_code_snippet",
  "get_file_outline",
  "get_graph_schema",
  "get_architecture",
  "search_code",
].map((t) => `mcp__codebase-memory-mcp__${t}`);

/** The built-in tools the session has at all: reading files, nothing that writes or runs. */
export const JUDGE_BUILTIN_TOOLS = ["Read", "Grep", "Glob"];

/** Environment variables that send Claude Code to paid API access instead of the subscription. */
export const PAID_AUTH_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

/**
 * The session's environment: this process's, without what sends Claude Code to paid API access (the API key
 * or token, another base URL, a cloud provider), so it runs on the subscription (the maintainer's decision:
 * judge runs never use the API key). `judgeInitProblem` then ends any session that starts on another source.
 */
export function subscriptionEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !PAID_AUTH_ENV.includes(k)) out[k] = v;
  return out;
}

/**
 * Why a judge session must end at its start, or null: it authenticated with anything but the subscription's
 * login (`none`), or one of its MCP servers isn't connected (a judge without the dr server reads no model,
 * and its "no" verdicts would be recorded as a judgment).
 */
export function judgeInitProblem(init: { authSource?: string; mcpServers?: { name: string; status: string }[] }, servers: string[]): string | null {
  if (init.authSource !== "none") return `Claude Code authenticated with ${init.authSource ?? "an unreported source"}, not the subscription`;
  const down = servers.filter((name) => init.mcpServers?.find((m) => m.name === name)?.status !== "connected");
  if (down.length)
    return `MCP server${down.length > 1 ? "s" : ""} not connected: ${down.map((n) => `${n} (${init.mcpServers?.find((m) => m.name === n)?.status ?? "missing"})`).join(", ")}`;
  return null;
}

/**
 * The extra `claude` arguments that seal the session: no user, project or local settings (so none of the
 * maintainer's plugins, hooks or memory files), the model folder readable beside the working directory, and
 * any tool not allowed refused rather than asked about.
 */
export function judgeClaudeArgs(modelRoot: string): string[] {
  return ["--setting-sources", "", "--add-dir", modelRoot, "--permission-mode", "dontAsk"];
}

function questionBlock(q: CompletenessQuestion): string {
  const lines = [`### ${q.id} (${q.area})`, "", q.question, "", `**yes_when:** ${q.yes_when}`];
  if (q.detail) lines.push("", `**detail:** ${q.detail}`);
  lines.push("", "**evidence:**", ...q.evidence.map((e) => `- ${e.kind} \`${e.ref}\`${e.note ? ` (${e.note})` : ""}`));
  if (q.layers?.length) lines.push("", `Where a reader would look first: ${q.layers.join(", ")}.`);
  return lines.join("\n");
}

export interface PromptInput {
  suite: CompletenessSuite;
  questions: CompletenessQuestion[];
  /** The `documentation-robotics/` folder. */
  modelDir: string;
  /** The corpus clone: the session's working directory. */
  codeDir: string;
  maxTurns: number;
  timeoutMin: number;
}

/** The judge's mission for one session. */
export function buildJudgePrompt(p: PromptInput): string {
  const { suite } = p;
  const n = p.questions.length;
  const example: JudgeVerdict = {
    question: "example-01",
    answer: "no",
    confidence: "high",
    basis: "The model has the API component and 12 of the routes, but not the authentication middleware yes_when names.",
    elements: ["api.operation.get-feeds", "application.applicationcomponent.api"],
    code: ["internal/api/api.go:40"],
    missing: ["the authentication middleware in front of the routes"],
  };
  return [
    `You are the judge of a completeness measurement. An agent built a Documentation Robotics (DR) architecture model of the repository ${suite.source_repository} at commit ${suite.source_commit} (the corpus "${suite.corpus}"). For each of the ${n} question${n === 1 ? "" : "s"} below, decide whether the model answers it: "yes" when the model accounts for everything the question's yes_when names, "no" otherwise. Say how sure you are and what your verdict rests on.`,
    "",
    "## What you have",
    "",
    `- **The model.** The dr MCP server serves it, read only (model_stats, model_list, model_search, model_show, model_trace, model_info, spec_type). Its files are in ${p.modelDir} (YAML, one file per layer and type) if you would rather read them directly. Start with an overview (model_stats, then model_list or model_search per layer) so you know what is there.`,
    `- **The code.** Your working directory, ${p.codeDir}, is the repository at that commit. Read, Grep and Glob read it. The codebase-memory MCP server answers questions about its code graph (list_projects shows whether it is indexed; index_repository on the working directory builds the index, outside the repository).`,
    "- You can't change anything: no tool writes, and nothing you do changes the model or the code.",
    "",
    "## How to judge",
    "",
    "1. **Answer from the model.** Find the elements that answer the question: their names, descriptions, attributes and relationships all count. An answer that is only in the code is not in the model: that question's verdict is no.",
    "2. **Check the model's answer against the code**, starting from the evidence pointers. Where the model says something the code contradicts, the model does not answer the question on that point.",
    "3. **yes_when is the bar.** The verdict is yes only when the model accounts for everything yes_when names, at the grain of an architecture model: the parts, how they connect, what each is for. It needs no code-level particulars, exact names or wording, and how an element is classified (its type) is not the question: whether the model holds the fact is.",
    "4. **A count in yes_when** (\"the 14 tables\") is the whole population at this commit, not a number the model must state. The model accounts for it when every member is in the model by name, or in a group the model names that plainly covers them (one element for \"the integration clients\" that says which they are, or that it covers all of them). If the code shows a different population than yes_when says, judge by the code and say so in suite_note.",
    "5. **detail** lists finer points the code shows. Use it to check that a yes is right: a model the detail contradicts is wrong on that point. A model that leaves a detail out can still be yes. Only yes_when decides, and a missing detail never turns a yes into a no.",
    "6. **Be even-handed.** No yes for a model that nearly answers; no withheld yes for a gap yes_when does not name. A demanding yes_when stays the bar: don't lower it, and don't raise it.",
    "7. **Confidence** is how sure you are of your verdict: `high` when you found the model's answer (or its absence) and checked it against the code; `medium` when you checked most of it; `low` when you could not settle it. A yes counts toward completeness only at high or medium confidence.",
    "",
    "## How to report",
    "",
    `Work through the questions in order. **As soon as you decide a question, write its verdict line in your reply text** (not in a tool call): one JSON object on one line, with the fields below. The record is read from those lines, so a question you decided but did not write is lost if the session is cut off. You have at most ${p.maxTurns} assistant messages and ${p.timeoutMin} minutes for the whole suite, so pace yourself and keep each search focused. If you revise a verdict, write the whole line again: the last line for a question counts.`,
    "",
    "Fields: `question` (the id), `answer` (`yes` or `no`), `confidence` (`high`, `medium` or `low`), `basis` (a sentence or two), `elements` (the model element ids the answer rests on: at least one for a yes; for a no, the nearest the model comes, or `[]` when it has nothing; never a placeholder such as \"none\"), `code` (the files or file:line you checked), `missing` (for a no: what of yes_when the model lacks or gets wrong; empty for a yes), and optionally `suite_note` (something wrong with the question itself). The shape, for a made-up question:",
    "",
    JSON.stringify(example),
    "",
    "When every question has its line, end with one line: `Done: <n> verdicts.`",
    "",
    `## The questions (${suite.corpus} suite version ${suite.version})`,
    "",
    p.questions.map(questionBlock).join("\n\n"),
  ].join("\n");
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Entries an agent writes for "nothing here" in place of an empty list: dropped, so they never count as a citation. */
const PLACEHOLDER = /^(none|n\/a|na|nil|null|-+|—)?$/i;
const strList = (v: unknown): string[] | null =>
  v === undefined
    ? []
    : Array.isArray(v) && v.every((x) => typeof x === "string")
      ? (v as string[]).map((x) => x.trim()).filter((x) => !PLACEHOLDER.test(x))
      : null;

/**
 * The verdict lines in a session's assistant texts, in order: JSON objects on one line with a `question`
 * key, in any key order (inside a fence or not). A later line for a question replaces an earlier one. A line that
 * breaks the contract is reported with why and not kept: a question not among those asked, an answer other
 * than yes or no, a confidence other than high, medium or low, no basis, lists that aren't lists of text,
 * or a yes that cites no model element (an answer only in the code is not a yes).
 */
export function parseVerdictLines(texts: string[], asked: ReadonlySet<string>): { verdicts: Map<string, JudgeVerdict>; unusable: { line: string; reason: string }[] } {
  const verdicts = new Map<string, JudgeVerdict>();
  const unusable: { line: string; reason: string }[] = [];
  for (const text of texts)
    for (const raw of text.split("\n")) {
      // A verdict line is a JSON object with a "question" key; whatever wraps it on the line (a list marker,
      // a number, backticks, a label) is left out.
      const trimmed = raw.trim();
      if (!/"question"\s*:/.test(trimmed) || !trimmed.includes("{")) continue;
      const line = trimmed.slice(trimmed.indexOf("{"), trimmed.lastIndexOf("}") + 1) || trimmed.slice(trimmed.indexOf("{"));
      const bad = (reason: string) => unusable.push({ line: line.slice(0, 300), reason });
      let o: unknown;
      try {
        o = JSON.parse(line);
      } catch {
        bad("not valid JSON on one line");
        continue;
      }
      if (!isObj(o)) {
        bad("not a JSON object");
        continue;
      }
      const id = o.question;
      if (typeof id !== "string" || !asked.has(id)) {
        bad(`question ${JSON.stringify(id)} was not asked`);
        continue;
      }
      const answer = typeof o.answer === "string" ? o.answer.toLowerCase() : o.answer;
      const confidence = typeof o.confidence === "string" ? o.confidence.toLowerCase() : o.confidence;
      if (!(ANSWERS as readonly unknown[]).includes(answer)) {
        bad("answer must be yes or no");
        continue;
      }
      if (!(CONFIDENCES as readonly unknown[]).includes(confidence)) {
        bad("confidence must be high, medium or low");
        continue;
      }
      if (typeof o.basis !== "string" || !o.basis.trim()) {
        bad("basis is required");
        continue;
      }
      const elements = strList(o.elements);
      const code = strList(o.code);
      const missing = strList(o.missing);
      if (!elements || !code || !missing) {
        bad("elements, code and missing must be lists of text");
        continue;
      }
      if (answer === "yes" && !elements.length) {
        bad("a yes must cite the model elements it rests on");
        continue;
      }
      const v: JudgeVerdict = { question: id, answer: answer as Answer, confidence: confidence as Confidence, basis: o.basis.trim(), elements, code, missing };
      if (typeof o.suite_note === "string" && o.suite_note.trim()) v.suite_note = o.suite_note.trim();
      verdicts.set(id, v);
    }
  return { verdicts, unusable };
}

/** The counts and completeness of a set of verdicts over a suite. Unanswered questions count as not yes. */
export function countVerdicts(suite: Pick<CompletenessSuite, "questions">, verdicts: ReadonlyMap<string, JudgeVerdict>): Judgment["counts"] & { completeness: number } {
  const ids = suite.questions.map((q) => q.id);
  const got = ids.map((id) => verdicts.get(id)).filter((v): v is JudgeVerdict => !!v);
  const c = got.filter(counted).length;
  return {
    questions: ids.length,
    answered: got.length,
    yes: got.filter((v) => v.answer === "yes").length,
    counted: c,
    unanswered: ids.length - got.length,
    completeness: ids.length ? c / ids.length : 0,
  };
}

/** The verdicts file for a judgment. */
export function verdictsFile(j: Pick<Judgment, "key" | "experiment" | "corpus" | "suiteVersion" | "suiteFingerprint" | "agentModel" | "run" | "model" | "status">, suite: CompletenessSuite, verdicts: ReadonlyMap<string, JudgeVerdict>): VerdictsFile {
  return {
    format: VERDICTS_FORMAT,
    key: j.key,
    experiment: j.experiment,
    corpus: j.corpus,
    suite: { version: j.suiteVersion, fingerprint: j.suiteFingerprint, questions: suite.questions.length },
    agentModel: j.agentModel,
    run: j.run,
    model: j.model,
    status: j.status,
    questions: suite.questions.map((q) => {
      const v = verdicts.get(q.id) ?? null;
      return { id: q.id, area: q.area, counted: v ? counted(v) : false, verdict: v };
    }),
  };
}

/** The verdicts a verdicts file holds, by question id. */
export function verdictsOf(file: Pick<VerdictsFile, "questions">): Map<string, JudgeVerdict> {
  return new Map(file.questions.filter((q) => q.verdict).map((q) => [q.id, q.verdict as JudgeVerdict]));
}

/** Where a judgment's verdicts file goes, relative to the registry folder (`experiments/`). */
export function verdictsPath(k: JudgmentKeyParts, run: number): string {
  return path.join("judgments", k.experiment, `${k.corpus}.v${k.suiteVersion}.${k.suiteFingerprint}.${k.agentModel}${run > 1 ? `.r${run}` : ""}.json`);
}

/** A judgment's cost: its sessions summed. */
export function costOf(sessions: JudgeSession[]): JudgeCost {
  const sum = (f: (s: JudgeSession) => number | undefined) => sessions.reduce((n, s) => n + (f(s) ?? 0), 0);
  return {
    sessions: sessions.length,
    turns: sum((s) => s.turns),
    inputTokens: sum((s) => s.inputTokens),
    outputTokens: sum((s) => s.outputTokens),
    cacheReadTokens: sum((s) => s.cacheReadTokens),
    cacheCreationTokens: sum((s) => s.cacheCreationTokens),
    durationMs: sum((s) => s.durationMs),
    wallMs: sum((s) => s.wallMs),
    notionalUsd: Math.round(sum((s) => s.notionalUsd) * 1e4) / 1e4,
  };
}

/** Several judgments' costs summed: the experiment's `cost.judge`. */
export function totalCost(costs: JudgeCost[]): JudgeCost {
  const keys = ["sessions", "turns", "inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "durationMs", "wallMs", "notionalUsd"] as const;
  const out = Object.fromEntries(keys.map((k) => [k, costs.reduce((n, c) => n + c[k], 0)])) as unknown as JudgeCost;
  out.notionalUsd = Math.round(out.notionalUsd * 1e4) / 1e4;
  return out;
}

export interface CompletenessScore {
  questions: number;
  counted: number;
  completeness: number;
  /** Wilson 95% interval on completeness; null with no questions. */
  interval: { lo: number; hi: number } | null;
}

const scoreOf = (counted: number, questions: number): CompletenessScore => ({
  questions,
  counted,
  completeness: questions ? counted / questions : 0,
  interval: wilson(counted, questions),
});

export interface CorpusCompleteness extends CompletenessScore {
  corpus: string;
  key: string;
  run: number;
  status: JudgmentStatus;
  suiteVersion: number;
  suiteFingerprint: string;
  agentModel: string;
  unanswered: number;
  byArea: Record<string, { questions: number; counted: number }>;
  /** Whether it is in the pooled score: one complete judgment per corpus, on its latest suite version. */
  pooled: boolean;
  /** Why a complete judgment is left out of the pool. */
  note?: string;
}

/**
 * Completeness from judgments' verdicts files: per corpus (the latest run of each key) and pooled over the
 * complete ones, for one agent model at a time (results are only compared on the same agent model).
 * Incomplete judgments are reported but never pooled. A corpus is pooled once: its complete judgment on the
 * latest suite version; two complete judgments on different fingerprints of that version pool neither.
 */
export function scoreJudgments(files: VerdictsFile[], agentModel: string): { corpora: CorpusCompleteness[]; pooled: CompletenessScore & { corpora: string[] } } {
  const latest = new Map<string, VerdictsFile>();
  for (const f of files.filter((f) => f.agentModel === agentModel)) {
    const prev = latest.get(f.key);
    if (!prev || f.run > prev.run) latest.set(f.key, f);
  }
  const corpora = [...latest.values()]
    .sort((a, b) => a.corpus.localeCompare(b.corpus) || a.suite.version - b.suite.version)
    .map((f): CorpusCompleteness => {
      const byArea: Record<string, { questions: number; counted: number }> = {};
      for (const q of f.questions) {
        byArea[q.area] ??= { questions: 0, counted: 0 };
        byArea[q.area].questions++;
        if (q.counted) byArea[q.area].counted++;
      }
      const c = f.questions.filter((q) => q.counted).length;
      return {
        corpus: f.corpus,
        key: f.key,
        run: f.run,
        status: f.status,
        suiteVersion: f.suite.version,
        suiteFingerprint: f.suite.fingerprint,
        agentModel: f.agentModel,
        unanswered: f.questions.filter((q) => !q.verdict).length,
        byArea,
        pooled: false,
        ...scoreOf(c, f.questions.length),
      };
    });
  for (const corpus of new Set(corpora.map((c) => c.corpus))) {
    const complete = corpora.filter((c) => c.corpus === corpus && c.status === "complete");
    if (!complete.length) continue;
    const top = Math.max(...complete.map((c) => c.suiteVersion));
    const latest = complete.filter((c) => c.suiteVersion === top);
    for (const c of complete) if (c.suiteVersion < top) c.note = `suite v${c.suiteVersion}; v${top} is pooled`;
    if (latest.length === 1) latest[0].pooled = true;
    else for (const c of latest) c.note = `two fingerprints of suite v${top} are judged: re-judge one so ${corpus} is pooled once`;
  }
  const pool = corpora.filter((c) => c.pooled);
  return {
    corpora,
    pooled: {
      corpora: pool.map((c) => c.corpus),
      ...scoreOf(
        pool.reduce((n, c) => n + c.counted, 0),
        pool.reduce((n, c) => n + c.questions, 0),
      ),
    },
  };
}

/**
 * A hash of a DR model folder: every file's path and bytes, in path order, leaving out `changesets/` (plans
 * staged on the model are not the model) and dot-folders. A model rebuilt or edited after it was judged has
 * a new hash.
 */
export function modelFingerprint(modelDir: string): string {
  if (!existsSync(modelDir) || !statSync(modelDir).isDirectory()) throw new Error(`no model folder at ${modelDir}`);
  const files: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith(".")) continue;
      const abs = path.join(dir, name);
      const r = rel ? `${rel}/${name}` : name;
      if (statSync(abs).isDirectory()) {
        if (r === "changesets") continue;
        walk(abs, r);
      } else files.push(r);
    }
  };
  walk(modelDir, "");
  const h = createHash("sha256");
  for (const f of files) {
    h.update(f);
    h.update("\0");
    h.update(readFileSync(path.join(modelDir, f)));
    h.update("\0");
  }
  return h.digest("hex").slice(0, 16);
}

/** What the judge reads of a builder's record (`endToEnd.builds[]`, #2010): the rest is the builder's. */
export interface ModelBuild {
  id: string;
  corpus: string;
  corpusCommit: string;
  modelDir: string;
  /** The experiment checkout's dr entry script, to read the model with the dr that built it. */
  dr?: string;
}

/**
 * The model to judge for a corpus and the build that made it: the corpus's latest `model` output, and the
 * build whose `modelDir` is that folder (latest first), if the builder recorded one. `given` (--model) wins.
 * Relative paths are read from `base` (the classify-eval directory); the path returned is absolute.
 */
export function modelSource(
  outputs: { kind: string; corpus?: string | null; path: string }[],
  builds: unknown,
  corpus: string,
  base: string,
  given?: string,
): { path: string; build?: ModelBuild } | null {
  const named = given ?? [...outputs].reverse().find((o) => o.kind === "model" && o.corpus === corpus)?.path;
  if (!named) return null;
  const chosen = path.resolve(base, named);
  const list = (Array.isArray(builds) ? builds : []) as ModelBuild[];
  const same = (dir: string, p: string) => path.resolve(base, dir) === p || path.resolve(base, dir) === path.join(p, "documentation-robotics");
  const build = [...list].reverse().find((b) => b && b.corpus === corpus && typeof b.modelDir === "string" && same(b.modelDir, chosen));
  return build ? { path: chosen, build } : { path: chosen };
}

/**
 * The changeset active on a project, or null: the one its marker names (`.dr/active-changeset`, else the old
 * `documentation-robotics/changesets/.active` when `.dr/` has no marker) while that changeset is still staged.
 * dr reads show the model with an active changeset applied, which the model's hash doesn't cover, so the
 * judge refuses to judge a model with one active.
 */
export function stagedActiveChangeset(projectRoot: string): string | null {
  const marker = path.join(projectRoot, ".dr", "active-changeset");
  const legacy = path.join(projectRoot, "documentation-robotics", "changesets", ".active");
  const file = existsSync(marker) ? marker : legacy;
  const id = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  if (!id) return null;
  const meta = path.join(projectRoot, "documentation-robotics", "changesets", id, "metadata.yaml");
  return existsSync(meta) && /^status:\s*staged\s*$/m.test(readFileSync(meta, "utf8")) ? id : null;
}

/** The run number a judge run writes: the held judgment's own when resuming, else one past the last. */
export function nextJudgmentRun(held: Pick<Judgment, "run">[], resume: boolean): number {
  const last = held[held.length - 1];
  return resume && last ? last.run : (last?.run ?? 0) + 1;
}

/**
 * Records a judgment on an experiment's registry entry, in place: it replaces the same key and run in
 * `endToEnd.judgments` (keeping every other `endToEnd` key, the builder's included), adds its `verdicts` output
 * once, and sets `cost.judge` to every judgment's cost summed.
 */
export function applyJudgment(
  entry: { endToEnd: Record<string, unknown> | null; outputs: { kind: string; corpus: string | null; path: string }[]; cost: Record<string, unknown> },
  judgment: Judgment,
): void {
  const held = ((entry.endToEnd?.judgments as Judgment[] | undefined) ?? []).filter((j) => !(j.key === judgment.key && j.run === judgment.run));
  held.push(judgment);
  entry.endToEnd = { ...(entry.endToEnd ?? {}), judgments: held };
  if (!entry.outputs.some((o) => o.kind === "verdicts" && o.path === judgment.verdicts)) entry.outputs.push({ kind: "verdicts", corpus: judgment.corpus, path: judgment.verdicts });
  entry.cost.judge = totalCost(held.map((j) => j.cost));
}
