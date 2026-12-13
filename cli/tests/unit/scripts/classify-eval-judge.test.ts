/**
 * The completeness judge's pure parts (scripts/classify-eval/lib/judge.ts, #2002): the prompt, reading the
 * verdict lines, the key and the refusal, scoring, cost and the model's hash. Offline: no session is run.
 */
import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SUITE_FORMAT, type CompletenessSuite } from "../../../scripts/classify-eval/lib/completeness.js";
import {
  buildJudgePrompt,
  capProblems,
  costOf,
  counted,
  countVerdicts,
  judgeClaudeArgs,
  judgeRefusal,
  judgmentKey,
  JUDGE_CBM_TOOLS,
  JUDGE_DR_TOOLS,
  modelFingerprint,
  modelSource,
  parseVerdictLines,
  questionsToAsk,
  scoreJudgments,
  subscriptionEnv,
  applyJudgment,
  judgeInitProblem,
  nextJudgmentRun,
  stagedActiveChangeset,
  type Judgment,
  totalCost,
  verdictsFile,
  verdictsOf,
  verdictsPath,
  type JudgeSession,
  type JudgeVerdict,
  type VerdictsFile,
} from "../../../scripts/classify-eval/lib/judge.js";

function suite(): CompletenessSuite {
  return {
    format: SUITE_FORMAT,
    corpus: "demo",
    source_repository: "acme/demo",
    source_commit: "a".repeat(40),
    version: 2,
    held_out: true,
    note: "Held out.",
    questions: [
      {
        id: "api-01",
        area: "api",
        question: "Which endpoints does the API expose?",
        yes_when: "The model names the 3 routes registered in api.go and who calls them.",
        detail: "GET /a, GET /b, POST /c.",
        evidence: [{ kind: "file", ref: "api.go", note: "routes" }],
        bank: "Q5",
        layers: ["api"],
      },
      {
        id: "data-01",
        area: "data",
        question: "Which tables are there?",
        yes_when: "The model accounts for the 2 tables and how they relate.",
        evidence: [{ kind: "table", ref: "users" }],
      },
      {
        id: "data-02",
        area: "data",
        question: "Where is data cached?",
        yes_when: "The model names the cache and what it holds for how long.",
        evidence: [{ kind: "dir", ref: "cache" }],
      },
    ],
  };
}

const parts = { experiment: "exp-1", corpus: "demo", suiteVersion: 2, suiteFingerprint: "f00d", agentModel: "opus" };
const line = (o: Record<string, unknown>) => JSON.stringify({ basis: "b", elements: [], code: [], missing: [], ...o });
const yes = (q: string, confidence = "high"): JudgeVerdict => ({ question: q, answer: "yes", confidence: confidence as JudgeVerdict["confidence"], basis: "b", elements: ["x.y.z"], code: [], missing: [] });
const no = (q: string): JudgeVerdict => ({ question: q, answer: "no", confidence: "high", basis: "b", elements: [], code: [], missing: ["m"] });

describe("judge: key, refusal and caps", () => {
  it("keys a judgment by experiment, corpus, suite version and fingerprint and agent model", () => {
    expect(judgmentKey(parts)).toBe("exp-1/demo@v2:f00d:opus");
    expect(judgmentKey({ ...parts, agentModel: "sonnet" })).not.toBe(judgmentKey(parts));
    expect(judgmentKey({ ...parts, suiteFingerprint: "beef" })).not.toBe(judgmentKey(parts));
  });
  const held = (status: "complete" | "incomplete", sha = "m1") => [{ key: "k", run: 1, status, model: { path: "p", sha256: sha } }];
  it("goes ahead with nothing held, and refuses a resume of nothing", () => {
    expect(judgeRefusal([], { force: false, resume: false, modelSha: "m1" })).toBeNull();
    expect(judgeRefusal([], { force: false, resume: true, modelSha: "m1" })).toMatch(/nothing to resume/);
  });
  it("never judges a complete judgment again unless forced", () => {
    expect(judgeRefusal(held("complete"), { force: false, resume: false, modelSha: "m1" })).toMatch(/already judged: --force/);
    expect(judgeRefusal(held("complete"), { force: false, resume: true, modelSha: "m1" })).toMatch(/nothing to resume/);
    expect(judgeRefusal(held("complete"), { force: true, resume: false, modelSha: "m1" })).toBeNull();
    expect(judgeRefusal(held("complete", "m0"), { force: false, resume: false, modelSha: "m1" })).toMatch(/model that has changed/);
  });
  it("continues an incomplete judgment only with --resume, and only on the same model", () => {
    expect(judgeRefusal(held("incomplete"), { force: false, resume: false, modelSha: "m1" })).toMatch(/--resume continues it/);
    expect(judgeRefusal(held("incomplete"), { force: false, resume: true, modelSha: "m1" })).toBeNull();
    expect(judgeRefusal(held("incomplete", "m0"), { force: false, resume: true, modelSha: "m1" })).toMatch(/model changed/);
    expect(judgeRefusal(held("incomplete"), { force: true, resume: true, modelSha: "m1" })).toMatch(/pass one/);
  });
  it("needs positive caps", () => {
    expect(capProblems({ maxTurns: 10, timeoutMin: 5 })).toEqual([]);
    expect(capProblems({ maxTurns: 0, timeoutMin: NaN })).toHaveLength(2);
    expect(capProblems({ maxTurns: 10, timeoutMin: 40_000 })).toEqual([expect.stringMatching(/at most 35791 minutes/)]);
  });
  it("asks every question, or only those not yet answered, narrowed by --only", () => {
    expect(questionsToAsk(suite(), new Set()).map((q) => q.id)).toEqual(["api-01", "data-01", "data-02"]);
    expect(questionsToAsk(suite(), new Set(["api-01"])).map((q) => q.id)).toEqual(["data-01", "data-02"]);
    expect(questionsToAsk(suite(), new Set(["api-01"]), ["data-02"]).map((q) => q.id)).toEqual(["data-02"]);
    expect(() => questionsToAsk(suite(), new Set(), ["nope-01"])).toThrow(/not in the demo suite/);
  });
});

describe("judge: the sealed session", () => {
  it("leaves the API key and token out of the environment, so the session runs on the subscription", () => {
    const env = subscriptionEnv({
      PATH: "/bin",
      ANTHROPIC_API_KEY: "k",
      ANTHROPIC_AUTH_TOKEN: "t",
      ANTHROPIC_BASE_URL: "https://proxy",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "1",
      HOME: "/h",
      X: undefined,
    });
    expect(env).toEqual({ PATH: "/bin", HOME: "/h" });
  });
  it("ends a session at its start on paid auth or an MCP server that didn't connect", () => {
    const ok = [{ name: "dr", status: "connected" }, { name: "cbm", status: "connected" }];
    expect(judgeInitProblem({ authSource: "none", mcpServers: ok }, ["dr", "cbm"])).toBeNull();
    expect(judgeInitProblem({ authSource: "ANTHROPIC_API_KEY", mcpServers: ok }, ["dr"])).toMatch(/ANTHROPIC_API_KEY, not the subscription/);
    expect(judgeInitProblem({ mcpServers: ok }, ["dr"])).toMatch(/unreported source/);
    expect(judgeInitProblem({ authSource: "none", mcpServers: [{ name: "dr", status: "failed" }] }, ["dr", "cbm"])).toBe(
      "MCP servers not connected: dr (failed), cbm (missing)",
    );
  });
  it("loads no settings, adds the model folder and refuses what isn't allowed", () => {
    expect(judgeClaudeArgs("/m")).toEqual(["--setting-sources", "", "--add-dir", "/m", "--permission-mode", "dontAsk"]);
  });
  it("allows only tools that read", () => {
    for (const t of [...JUDGE_DR_TOOLS, ...JUDGE_CBM_TOOLS]) expect(t).not.toMatch(/add|update|delete|commit|changeset|relationship|annotation|manage|ingest|detect/);
    expect(JUDGE_DR_TOOLS).toContain("mcp__dr__model_show");
  });
});

describe("judge: the prompt", () => {
  const p = buildJudgePrompt({ suite: suite(), questions: suite().questions.slice(0, 2), modelDir: "/m/documentation-robotics", codeDir: "/c/demo", maxTurns: 300, timeoutMin: 45 });
  it("asks the questions given, with their bar, detail and evidence, and not the bank id", () => {
    expect(p).toContain("### api-01 (api)");
    expect(p).toContain("**yes_when:** The model names the 3 routes");
    expect(p).toContain("**detail:** GET /a");
    expect(p).toContain("- file `api.go` (routes)");
    expect(p).toContain("### data-01 (data)");
    expect(p).not.toContain("data-02");
    expect(p).not.toContain("Q5");
  });
  it("states the reading rules: model first, counts as populations, detail never a no, confidence", () => {
    expect(p).toContain("An answer that is only in the code is not in the model");
    expect(p).toContain("is the whole population at this commit, not a number the model must state");
    expect(p).toContain("a missing detail never turns a yes into a no");
    expect(p).toContain("A yes counts toward completeness only at high or medium confidence");
  });
  it("names the model, the code, the commit and the caps, and asks for a line per question as it decides", () => {
    expect(p).toContain("/m/documentation-robotics");
    expect(p).toContain("/c/demo");
    expect(p).toContain("a".repeat(40));
    expect(p).toContain("300 assistant messages and 45 minutes");
    expect(p).toContain('As soon as you decide a question, write its verdict line');
  });
});

describe("judge: reading the verdict lines", () => {
  const asked = new Set(["api-01", "data-01"]);
  it("keeps well-formed lines from every text, inside fences, as list items or bare; the last for a question wins", () => {
    const { verdicts, unusable } = parseVerdictLines(
      [
        `Looking at the API.\n${line({ question: "api-01", answer: "no", confidence: "low" })}`,
        "```jsonl\n" + line({ question: "data-01", answer: "YES", confidence: "High", elements: ["data-store.table.users"], suite_note: " count is 3 " }) + "\n```",
        `- ${line({ question: "api-01", answer: "yes", confidence: "medium", elements: ["api.operation.get-a"] })}`,
      ],
      asked,
    );
    expect(unusable).toEqual([]);
    expect(verdicts.get("api-01")).toMatchObject({ answer: "yes", confidence: "medium" });
    expect(verdicts.get("data-01")).toMatchObject({ answer: "yes", confidence: "high", suite_note: "count is 3" });
  });
  it("reports lines that break the contract and keeps none of them", () => {
    const { verdicts, unusable } = parseVerdictLines(
      [
        [
          line({ question: "data-02", answer: "no", confidence: "high" }),
          line({ question: "api-01", answer: "partial", confidence: "high" }),
          line({ question: "api-01", answer: "no", confidence: "sure" }),
          line({ question: "api-01", answer: "no", confidence: "high", basis: "" }),
          line({ question: "api-01", answer: "no", confidence: "high", code: "x.go" }),
          line({ question: "api-01", answer: "yes", confidence: "high" }),
          '{"question": "api-01", "answer": "no",',
          '{"note": "not a verdict line"}',
        ].join("\n"),
      ],
      asked,
    );
    expect(verdicts.size).toBe(0);
    expect(unusable.map((u) => u.reason)).toEqual([
      'question "data-02" was not asked',
      "answer must be yes or no",
      "confidence must be high, medium or low",
      "basis is required",
      "elements, code and missing must be lists of text",
      "a yes must cite the model elements it rests on",
      "not valid JSON on one line",
    ]);
  });
  it("drops placeholders such as none from the lists, so a yes cannot cite one", () => {
    const { verdicts, unusable } = parseVerdictLines(
      [
        [
          line({ question: "api-01", answer: "no", confidence: "high", elements: ["none"], code: [" a.go ", "n/a"] }),
          line({ question: "data-01", answer: "yes", confidence: "high", elements: ["None", "-"] }),
        ].join("\n"),
      ],
      asked,
    );
    expect(verdicts.get("api-01")).toMatchObject({ elements: [], code: ["a.go"] });
    expect(verdicts.has("data-01")).toBe(false);
    expect(unusable.map((u) => u.reason)).toEqual(["a yes must cite the model elements it rests on"]);
  });
  it("reads a verdict whatever wraps it on its line, and reports one it can't read rather than dropping it", () => {
    const { verdicts, unusable } = parseVerdictLines(
      [
        [
          `1. ${line({ question: "api-01", answer: "no", confidence: "high" })}`,
          "`" + line({ question: "data-01", answer: "no", confidence: "low" }) + "`",
          `data-01: {"question": "data-01", "answer": "no"`,
        ].join("\n"),
      ],
      asked,
    );
    expect([...verdicts.keys()]).toEqual(["api-01", "data-01"]);
    expect(unusable.map((u) => u.reason)).toEqual(["not valid JSON on one line"]);
  });
});

describe("judge: counting, the verdicts file and scoring", () => {
  it("counts a yes only with high or medium confidence, and an unanswered question as not yes", () => {
    expect(counted(yes("a"))).toBe(true);
    expect(counted(yes("a", "medium"))).toBe(true);
    expect(counted(yes("a", "low"))).toBe(false);
    expect(counted(no("a"))).toBe(false);
    const c = countVerdicts(suite(), new Map([["api-01", yes("api-01")], ["data-01", yes("data-01", "low")]]));
    expect(c).toEqual({ questions: 3, answered: 2, yes: 2, counted: 1, unanswered: 1, completeness: 1 / 3 });
  });
  const file = (corpus: string, run: number, status: "complete" | "incomplete", v: Map<string, JudgeVerdict>, agentModel = "opus"): VerdictsFile =>
    verdictsFile({ ...parts, corpus, agentModel, key: judgmentKey({ ...parts, corpus, agentModel }), run, status, model: { path: "m", sha256: "s" } }, { ...suite(), corpus }, v);
  it("writes every suite question in order with its area, so a comparison can pair them, and reads them back", () => {
    const v = new Map([["data-01", no("data-01")]]);
    const f = file("demo", 1, "incomplete", v);
    expect(f.questions.map((q) => [q.id, q.area, q.counted, q.verdict?.answer ?? null])).toEqual([
      ["api-01", "api", false, null],
      ["data-01", "data", false, "no"],
      ["data-02", "data", false, null],
    ]);
    expect(f.suite).toEqual({ version: 2, fingerprint: "f00d", questions: 3 });
    expect(verdictsOf(f)).toEqual(v);
    expect(verdictsPath(parts, 1)).toBe(path.join("judgments", "exp-1", "demo.v2.f00d.opus.json"));
    expect(verdictsPath(parts, 2)).toBe(path.join("judgments", "exp-1", "demo.v2.f00d.opus.r2.json"));
  });
  it("scores the latest run per corpus, pools only complete judgments, and keeps to one agent model", () => {
    const all = new Map(["api-01", "data-01", "data-02"].map((q) => [q, yes(q)]));
    const files = [
      file("demo", 1, "complete", new Map([["api-01", no("api-01")], ["data-01", no("data-01")], ["data-02", no("data-02")]])),
      file("demo", 2, "complete", new Map([["api-01", yes("api-01")], ["data-01", yes("data-01")], ["data-02", no("data-02")]])),
      file("other", 1, "incomplete", new Map([["api-01", yes("api-01")]])),
      file("third", 1, "complete", all, "sonnet"),
    ];
    const s = scoreJudgments(files, "opus");
    expect(s.corpora.map((c) => [c.corpus, c.run, c.counted, c.questions, c.status])).toEqual([
      ["demo", 2, 2, 3, "complete"],
      ["other", 1, 1, 3, "incomplete"],
    ]);
    expect(s.corpora[0].byArea).toEqual({ api: { questions: 1, counted: 1 }, data: { questions: 2, counted: 1 } });
    expect(s.corpora[1].unanswered).toBe(2);
    expect(s.pooled).toMatchObject({ corpora: ["demo"], counted: 2, questions: 3 });
    expect(s.pooled.interval?.lo).toBeGreaterThan(0);
    expect(scoreJudgments(files, "sonnet").pooled).toMatchObject({ corpora: ["third"], counted: 3 });
  });
  it("pools a corpus once: its latest suite version, and neither of two fingerprints of one version", () => {
    const on = (version: number, fp: string, v: Map<string, JudgeVerdict>, corpus = "demo") => {
      const k = { ...parts, corpus, suiteVersion: version, suiteFingerprint: fp };
      return verdictsFile({ ...k, key: judgmentKey(k), run: 1, status: "complete", model: { path: "m", sha256: "s" } }, { ...suite(), corpus, version }, v);
    };
    const all = new Map(["api-01", "data-01", "data-02"].map((q) => [q, yes(q)]));
    const s = scoreJudgments([on(1, "aaaa", all), on(2, "bbbb", new Map()), on(3, "c1", all, "x"), on(3, "c2", all, "x")], "opus");
    expect(s.corpora.map((c) => [c.corpus, c.suiteVersion, c.pooled, c.note ?? null])).toEqual([
      ["demo", 1, false, "suite v1; v2 is pooled"],
      ["demo", 2, true, null],
      ["x", 3, false, "two fingerprints of suite v3 are judged: re-judge one so x is pooled once"],
      ["x", 3, false, "two fingerprints of suite v3 are judged: re-judge one so x is pooled once"],
    ]);
    expect(s.pooled).toMatchObject({ corpora: ["demo"], counted: 0, questions: 3 });
  });
});

describe("judge: cost and the model's hash", () => {
  const session = (o: Partial<JudgeSession>): JudgeSession => ({ startedAt: "t", finishedAt: "t", stop: "complete", asked: [], answered: 0, unusable: [], turns: 0, wallMs: 0, ...o });
  it("sums a judgment's sessions, and judgments into the experiment's judge cost", () => {
    const a = costOf([session({ turns: 10, inputTokens: 5, cacheReadTokens: 100, outputTokens: 7, wallMs: 1000, notionalUsd: 1.23456 }), session({ turns: 2, wallMs: 500 })]);
    expect(a).toEqual({ sessions: 2, turns: 12, inputTokens: 5, outputTokens: 7, cacheReadTokens: 100, cacheCreationTokens: 0, durationMs: 0, wallMs: 1500, notionalUsd: 1.2346 });
    expect(totalCost([a, a])).toMatchObject({ sessions: 4, turns: 24, wallMs: 3000, notionalUsd: 2.4692 });
  });
  it("hashes the model's files, not its staged changesets or dot-folders", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "judge-model-"));
    mkdirSync(path.join(dir, "model", "05_application"), { recursive: true });
    writeFileSync(path.join(dir, "model", "05_application", "a.yaml"), "a: 1\n");
    const before = modelFingerprint(dir);
    mkdirSync(path.join(dir, "changesets", "c1"), { recursive: true });
    writeFileSync(path.join(dir, "changesets", "c1", "changes.yaml"), "x\n");
    mkdirSync(path.join(dir, ".cache"));
    writeFileSync(path.join(dir, ".cache", "x"), "y");
    expect(modelFingerprint(dir)).toBe(before);
    writeFileSync(path.join(dir, "model", "05_application", "a.yaml"), "a: 2\n");
    expect(modelFingerprint(dir)).not.toBe(before);
    expect(() => modelFingerprint(path.join(dir, "missing"))).toThrow(/no model folder/);
  });
});

describe("judge: the model and the build it came from", () => {
  const b1 = { id: "miniflux-opus", corpus: "miniflux", corpusCommit: "c1", modelDir: "/b/1/repo/documentation-robotics", dr: "/x/dr.js" };
  const b2 = { ...b1, id: "miniflux-opus-r2", modelDir: "/b/2/repo/documentation-robotics" };
  const outputs = [
    { kind: "model", corpus: "miniflux", path: "/b/1/repo/documentation-robotics" },
    { kind: "model", corpus: "umami", path: "/u/repo" },
    { kind: "model", corpus: "miniflux", path: "/b/2/repo" },
  ];
  it("takes the corpus's latest model output and the build whose folder it is", () => {
    expect(modelSource(outputs, [b1, b2], "miniflux", "/h")).toEqual({ path: "/b/2/repo", build: b2 });
    expect(modelSource(outputs.slice(0, 2), [b1, b2], "miniflux", "/h")).toEqual({ path: "/b/1/repo/documentation-robotics", build: b1 });
  });
  it("reads --model from the harness directory and finds no build for a folder no build made", () => {
    expect(modelSource(outputs, [b1, b2], "miniflux", "/h", "scratch/m")).toEqual({ path: "/h/scratch/m" });
    expect(modelSource(outputs, undefined, "umami", "/h")).toEqual({ path: "/u/repo" });
    expect(modelSource([], [b1], "miniflux", "/h")).toBeNull();
  });
});

describe("judge: the run's record on the registry entry", () => {
  const judgment = (run: number, o: Partial<Judgment> = {}): Judgment => ({
    ...parts,
    key: judgmentKey(parts),
    run,
    status: "complete",
    model: { path: "m", sha256: "s" },
    code: { path: "c", commit: "a" },
    verdicts: `v${run}.json`,
    counts: { questions: 3, answered: 3, yes: 0, counted: 0, unanswered: 0 },
    completeness: 0,
    sessions: [],
    cost: { sessions: 1, turns: run, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, durationMs: 0, wallMs: 0, notionalUsd: 1 },
    started: "t",
    updated: "t",
    ...o,
  });
  it("numbers a run: the first is 1, a forced one the next, a resumed one its own", () => {
    expect(nextJudgmentRun([], false)).toBe(1);
    expect(nextJudgmentRun([judgment(1), judgment(2)], false)).toBe(3);
    expect(nextJudgmentRun([judgment(1), judgment(2)], true)).toBe(2);
  });
  it("replaces its own key and run, keeps the builder's keys, adds its verdicts output once and sums the judge cost", () => {
    const entry = { endToEnd: { builds: [{ id: "b" }] } as Record<string, unknown> | null, outputs: [{ kind: "model", corpus: "demo", path: "/m" }], cost: { perCardUsd: 2 } as Record<string, unknown> };
    applyJudgment(entry, judgment(1, { status: "incomplete" }));
    applyJudgment(entry, judgment(1));
    applyJudgment(entry, judgment(2));
    expect(entry.endToEnd?.builds).toEqual([{ id: "b" }]);
    expect((entry.endToEnd?.judgments as Judgment[]).map((j) => [j.run, j.status])).toEqual([
      [1, "complete"],
      [2, "complete"],
    ]);
    expect(entry.outputs).toEqual([
      { kind: "model", corpus: "demo", path: "/m" },
      { kind: "verdicts", corpus: "demo", path: "v1.json" },
      { kind: "verdicts", corpus: "demo", path: "v2.json" },
    ]);
    expect(entry.cost).toMatchObject({ perCardUsd: 2, judge: { sessions: 2, turns: 3, notionalUsd: 2 } });
  });
  it("finds a changeset active on the model only while it is staged", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "judge-active-"));
    const cs = (id: string, status: string) => {
      mkdirSync(path.join(root, "documentation-robotics", "changesets", id), { recursive: true });
      writeFileSync(path.join(root, "documentation-robotics", "changesets", id, "metadata.yaml"), `id: ${id}\nstatus: ${status}\n`);
    };
    try {
      expect(stagedActiveChangeset(root)).toBeNull();
      cs("cs-1", "staged");
      cs("cs-2", "committed");
      mkdirSync(path.join(root, ".dr"));
      writeFileSync(path.join(root, ".dr", "active-changeset"), "cs-1\n");
      expect(stagedActiveChangeset(root)).toBe("cs-1");
      writeFileSync(path.join(root, ".dr", "active-changeset"), "cs-2\n");
      expect(stagedActiveChangeset(root)).toBeNull();
      writeFileSync(path.join(root, ".dr", "active-changeset"), "");
      writeFileSync(path.join(root, "documentation-robotics", "changesets", ".active"), "cs-1");
      expect(stagedActiveChangeset(root)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
