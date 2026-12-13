/**
 * The headless step A runner (scripts/assess-eval/step-a*.ts), offline: a stub agent invoker
 * stands in for the model, so nothing here spends tokens.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadBank } from "../../../scripts/assess-eval/bank.js";
import { checkLog, parseLog } from "../../../scripts/assess-eval/log-check.js";
import {
  buildClaudeArgs,
  claudeCodeInvoker,
  mcpConfigJson,
  redactedEnv,
  resultFromStream,
  sessionEnv
} from "../../../scripts/assess-eval/step-a-claude.js";
import {
  buildMcpServers,
  buildPrompt,
  checkSpendGuard,
  describePlan,
  metaPathFor,
  parseAnswerLines,
  planRun,
  runStepA,
  witnessSection,
  type AgentInvoker,
  type AgentResult,
  type RunOptions
} from "../../../scripts/assess-eval/step-a-runner.js";
import { optionsFromFlags } from "../../../scripts/assess-eval/step-a.js";

const bank = loadBank();
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "step-a-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const opts = (over: Partial<RunOptions> = {}): RunOptions => ({
  model: "m",
  repo: "/repo",
  logPath: path.join(dir, "answers.jsonl"),
  only: ["Q1", "Q2"],
  maxTurns: 10,
  maxBudgetUsd: 1,
  dryRun: false,
  yesSpend: true,
  force: false,
  drCommand: { command: "dr", args: [] },
  cbmCommand: { command: "codebase-memory-mcp", args: [] },
  ...over
});

const WITNESS_MD =
  "# W\n\n## Q1. First\n\nApplies.\n\n- **a** (has): 1 element(s).\n\n## Q2. Second\n\nApplies.\n";

class Stub implements AgentInvoker {
  agent = "stub";
  calls: string[] = [];
  constructor(private reply: (id: string) => Partial<AgentResult> | Error) {}
  describe() {
    return "stub-command";
  }
  async version() {
    return "stub 1.0";
  }
  async invoke(inv: { questionId: string }): Promise<AgentResult> {
    this.calls.push(inv.questionId);
    const r = this.reply(inv.questionId);
    if (r instanceof Error) throw r;
    return { text: "", turns: 2, stop: "complete", ...r };
  }
}
const clock = () => {
  let n = 0;
  return () => new Date(Date.UTC(2026, 10, 28, 10, 0, n++)).toISOString();
};
const plan = (o = opts()) => planRun(o, bank, "{}", WITNESS_MD, "stub");

describe("spend guard", () => {
  it("refuses a live run without --yes-spend or caps", () => {
    expect(checkSpendGuard(opts({ yesSpend: false }))).toHaveLength(1);
    expect(
      checkSpendGuard(opts({ maxTurns: NaN, maxBudgetUsd: 0 }))
    ).toHaveLength(2);
    expect(
      checkSpendGuard(
        opts({ yesSpend: false, maxTurns: NaN, maxBudgetUsd: NaN })
      )
    ).toHaveLength(3);
  });
  it("passes a capped, confirmed run and any dry run", () => {
    expect(checkSpendGuard(opts())).toEqual([]);
    expect(
      checkSpendGuard(
        opts({
          dryRun: true,
          yesSpend: false,
          maxTurns: NaN,
          maxBudgetUsd: NaN
        })
      )
    ).toEqual([]);
  });
  it("reads the flags, no caps by default", () => {
    const o = optionsFromFlags({ model: "m", repo: "/r" });
    expect(checkSpendGuard(o).length).toBe(3);
  });
});

describe("plan and dry run", () => {
  it("records the bank version and a ceiling from the caps", () => {
    const p = plan();
    expect(p.bankVersion).toBe(bank.version);
    expect(p.ceilingUsd).toBe(2);
    expect(p.metaPath).toBe(path.join(dir, "answers.meta.json"));
    expect(metaPathFor("x/a.jsonl")).toBe("x/a.meta.json");
    expect(plan(opts({ maxTotalUsd: 1.5 })).ceilingUsd).toBe(1.5);
  });
  it("rejects a question the bank does not have", () => {
    expect(() => plan(opts({ only: ["Q99"] }))).toThrow("Q99");
  });
  it("prints prompt, servers, log path, bank version and cost, and writes nothing", () => {
    const out = describePlan(plan(), new Stub(() => ({})));
    for (const s of [
      bank.version,
      "answers.jsonl",
      "dr (dr mcp)",
      "codebase-memory-mcp",
      "$2.00",
      "stub-command",
      "Q1"
    ])
      expect(out).toContain(s);
    expect(existsSync(path.join(dir, "answers.jsonl"))).toBe(false);
  });
});

describe("prompt", () => {
  it("gives the suggestions to the agent and leaves every decision to it", () => {
    const q = bank.questions[0];
    const p = buildPrompt(
      bank.version,
      q,
      witnessSection(WITNESS_MD, "Q1"),
      "m"
    );
    expect(p).toContain("suggestions");
    expect(p).toContain("every verdict is yours");
    expect(p).toContain("- **a** (has): 1 element(s).");
    expect(p).not.toContain("Second");
    expect(witnessSection(WITNESS_MD, "Q9")).toBe("");
  });
});

describe("parseAnswerLines", () => {
  it("keeps lines with a verdict and reports the rest, judging none", () => {
    const text =
      'Done.\n```jsonl\n{"witness":"a","verdict":"bogus"}\n{"nope":1}\n{broken\n```';
    const r = parseAnswerLines(text);
    expect(r.kept).toEqual([{ witness: "a", verdict: "bogus" }]);
    expect(r.unusable).toHaveLength(2);
  });
});

describe("runStepA with a stub agent", () => {
  const reply = (id: string) => ({
    text:
      '```jsonl\n{"t":"1999-01-01T00:00:00Z","q":"X","event":"begin"}\n' +
      `{"witness":"a","item":"x.y.z","verdict":"wired","evidence":[],"note":""}\n` +
      '{"witness":"b","verdict":"not-fired","note":""}\n```' +
      id
  });
  it("writes a log that log-check accepts, and a record with the bank version", async () => {
    const stub = new Stub(reply);
    const rec = await runStepA(plan(), { invoker: stub, now: clock() });
    expect(stub.calls).toEqual(["Q1", "Q2"]);
    expect(rec.status).toBe("complete");
    const { lines, errors } = parseLog(
      readFileSync(path.join(dir, "answers.jsonl"), "utf8")
    );
    expect(errors).toEqual([]);
    expect(lines).toHaveLength(8);
    expect(
      lines.filter((l) => l.event).map((l) => `${l.q}:${l.event}`)
    ).toEqual(["Q1:begin", "Q1:end", "Q2:begin", "Q2:end"]);
    // the agent's own begin line and time are not carried over
    expect(lines.some((l) => l.t?.startsWith("1999"))).toBe(false);
    expect(checkLog(lines)).toEqual([]);
    const meta = JSON.parse(
      readFileSync(path.join(dir, "answers.meta.json"), "utf8")
    );
    expect(meta.bankVersion).toBe(bank.version);
    expect(meta.agent).toBe("stub");
    expect(meta.agentVersion).toBe("stub 1.0");
    expect(meta.questions.map((q: { lines: number }) => q.lines)).toEqual([
      2, 2
    ]);
  });
  it("refuses to overwrite a log unless forced", async () => {
    writeFileSync(path.join(dir, "answers.jsonl"), "old\n");
    await expect(
      runStepA(plan(), { invoker: new Stub(reply), now: clock() })
    ).rejects.toThrow("exists");
    await runStepA(plan(), { invoker: new Stub(reply), now: clock() }, true);
  });
  it("stops at a failed session and says why", async () => {
    const stub = new Stub((id) => (id === "Q1" ? new Error("boom") : {}));
    const rec = await runStepA(plan(), { invoker: stub, now: clock() });
    expect(stub.calls).toEqual(["Q1"]);
    expect(rec.status).toBe("stopped");
    expect(rec.stoppedBecause).toContain("boom");
  });
  it("stops after a session that hit its cap", async () => {
    const stub = new Stub(() => ({ stop: "max-turns" }));
    const rec = await runStepA(plan(), { invoker: stub, now: clock() });
    expect(stub.calls).toEqual(["Q1"]);
    expect(rec.stoppedBecause).toContain("max-turns");
  });
  it("stops before a question once the run's total cap is spent", async () => {
    const stub = new Stub(() => ({ costUsd: 1 }));
    const rec = await runStepA(plan(opts({ maxTotalUsd: 1 })), {
      invoker: stub,
      now: clock()
    });
    expect(stub.calls).toEqual(["Q1"]);
    expect(rec.status).toBe("stopped");
    expect(rec.totalCostUsd).toBe(1);
  });
});

describe("Claude Code invoker", () => {
  const inv = () => ({
    questionId: "Q1",
    prompt: "p",
    cwd: "/repo",
    mcpServers: buildMcpServers(opts()),
    maxTurns: 5,
    maxBudgetUsd: 2
  });
  it("attaches only the dr and CBM servers, with the budget cap", () => {
    const a = buildClaudeArgs(inv(), "/tmp/c.json");
    expect(a).toContain("--strict-mcp-config");
    expect(a[a.indexOf("--max-budget-usd") + 1]).toBe("2");
    const cfg = JSON.parse(mcpConfigJson(inv().mcpServers));
    expect(Object.keys(cfg.mcpServers)).toEqual(["dr", "codebase-memory-mcp"]);
    expect(cfg.mcpServers.dr.env.DR_MCP_ROOT_PATH).toBe("/repo");
  });
  it("reads a result message from the stream", () => {
    const r = resultFromStream(
      [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "hi" }] }
        }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: "final",
          num_turns: 3,
          total_cost_usd: 0.5,
          usage: { input_tokens: 10, output_tokens: 5 },
          session_id: "s"
        })
      ],
      5
    );
    expect(r).toMatchObject({
      text: "final",
      turns: 3,
      costUsd: 0.5,
      stop: "complete",
      inputTokens: 10
    });
  });
  it("serves the named dr in process, so its own code answers and not the user's central DR process", () => {
    const cfg = JSON.parse(mcpConfigJson(inv().mcpServers));
    expect(cfg.mcpServers.dr.env.DR_MCP_IN_PROCESS).toBe("1");
  });
  it("gives the session only the listed built-ins and denies what isn't allowed", () => {
    const a = buildClaudeArgs(
      {
        ...inv(),
        allowedTools: ["mcp__dr", "mcp__codebase-memory-mcp", "Read", "Grep"]
      },
      "/tmp/c.json"
    );
    expect(a[a.indexOf("--tools") + 1]).toBe("Read,Grep");
    expect(a[a.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    const d = buildClaudeArgs(inv(), "/tmp/c.json");
    expect(d[d.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
  });
  it("takes a caller's tools and setting sources, and passes no budget cap when none is given", () => {
    const a = buildClaudeArgs(
      {
        ...inv(),
        maxBudgetUsd: undefined,
        allowedTools: ["mcp__dr", "Read"],
        settingSources: "project,local"
      },
      "/tmp/c.json"
    );
    expect(a).not.toContain("--max-budget-usd");
    expect(
      a.slice(a.indexOf("--allowedTools") + 1, a.indexOf("--allowedTools") + 3)
    ).toEqual(["mcp__dr", "Read"]);
    expect(a[a.indexOf("--setting-sources") + 1]).toBe("project,local");
    expect(buildClaudeArgs(inv(), "/tmp/c.json")).not.toContain(
      "--setting-sources"
    );
    const none = buildClaudeArgs(
      { ...inv(), settingSources: "" },
      "/tmp/c.json"
    );
    expect(none[none.indexOf("--setting-sources") + 1]).toBe("");
  });
  it("ends a session that is aborted or runs past its time, and says which", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "fake-claude-"));
    const bin = path.join(dir, "claude");
    writeFileSync(bin, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(bin, 0o755);
    try {
      const invoker = claudeCodeInvoker(bin);
      const stop = new AbortController();
      const aborted = invoker.invoke({
        ...inv(),
        cwd: dir,
        signal: stop.signal
      });
      setTimeout(() => stop.abort(), 100);
      expect(await aborted).toMatchObject({
        stop: "error",
        error: "interrupted"
      });
      const timed = await invoker.invoke({
        ...inv(),
        cwd: dir,
        timeoutMs: 100
      });
      expect(timed.stop).toBe("timeout");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("hides environment values when printing a command, except dr's own settings", () => {
    const servers = inv().mcpServers.map((s) => ({
      ...s,
      env: { ...s.env, CLOUDFLARE_API_TOKEN: "secret" }
    }));
    const printed = mcpConfigJson(redactedEnv(servers));
    expect(printed).not.toContain("secret");
    expect(printed).toContain("/repo");
  });
  it("starts the session without Claude Code's nested-session marker", () => {
    const env = sessionEnv({ CLAUDECODE: "1", PATH: "/bin" });
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.PATH).toBe("/bin");
  });
  it("reads cache tokens and time from the result", () => {
    const r = resultFromStream(
      [
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: "x",
          num_turns: 2,
          duration_ms: 1234,
          usage: {
            input_tokens: 1,
            output_tokens: 2,
            cache_read_input_tokens: 3,
            cache_creation_input_tokens: 4
          }
        })
      ],
      5
    );
    expect(r).toMatchObject({
      cacheReadTokens: 3,
      cacheCreationTokens: 4,
      durationMs: 1234
    });
  });
  it("reads a budget stop, and a stream with no result", () => {
    expect(
      resultFromStream(
        [
          JSON.stringify({
            type: "result",
            subtype: "error_max_budget_usd",
            is_error: true
          })
        ],
        5
      ).stop
    ).toBe("budget");
    expect(resultFromStream([], 5).stop).toBe("error");
  });
});
