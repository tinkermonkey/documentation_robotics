/**
 * Claude Code's invoker for the step A runner: one `claude -p` session per question, with only the
 * dr and codebase-memory MCP servers attached (`--strict-mcp-config`). The command line and the
 * stream parser are pure and tested offline; `invoke` is the only part that spends tokens, and
 * step-a.ts reaches it only past the spend guard.
 *
 * The turn cap is enforced here, by counting assistant messages in the stream and ending the
 * process at the cap, so it does not depend on a `claude` flag. So is the time cap, when the
 * invocation sets one. The budget cap is `claude`'s own `--max-budget-usd`.
 *
 * classify-eval's corpus model builder (build-model.ts) uses the same invoker with its own tool
 * list and no budget cap: a build runs on the subscription and is capped by turns and time.
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AgentInvocation,
  AgentInvoker,
  AgentResult,
  McpServerSpec
} from "./step-a-runner.js";

/** What the session may use unattended: the two servers and read-only code tools. */
export const ALLOWED_TOOLS = [
  "mcp__dr",
  "mcp__codebase-memory-mcp",
  "Read",
  "Grep",
  "Glob"
];

export function mcpConfigJson(servers: McpServerSpec[]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const s of servers)
    mcpServers[s.name] = {
      type: "stdio",
      command: s.command,
      args: s.args,
      env: s.env
    };
  return JSON.stringify({ mcpServers }, null, 2);
}

/** The servers with their environment values hidden, for printing: an env may carry a key. */
export function redactedEnv(servers: McpServerSpec[]): McpServerSpec[] {
  return servers.map((s) => ({
    ...s,
    env: Object.fromEntries(
      Object.entries(s.env).map(([k, v]) => [
        k,
        k.startsWith("DR_MCP_") ? v : "<set>"
      ])
    )
  }));
}

export function buildClaudeArgs(
  inv: AgentInvocation,
  mcpConfigPath: string
): string[] {
  const args = [
    "-p",
    inv.prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--mcp-config",
    mcpConfigPath,
    "--strict-mcp-config"
  ];
  if (inv.maxBudgetUsd !== undefined)
    args.push("--max-budget-usd", String(inv.maxBudgetUsd));
  // --allowedTools only pre-approves; the built-ins the session has at all are --tools, and dontAsk denies anything
  // else instead of falling back to the session's permission mode (which let Bash and Agent through).
  const allowed = inv.allowedTools ?? ALLOWED_TOOLS;
  args.push("--allowedTools", ...allowed);
  args.push("--tools", allowed.filter((t) => !t.startsWith("mcp__")).join(","));
  args.push("--permission-mode", "dontAsk");
  if (inv.settingSources !== undefined)
    args.push("--setting-sources", inv.settingSources);
  if (inv.model) args.push("--model", inv.model);
  return args;
}

/**
 * The session's environment: the caller's, without `CLAUDECODE`. Claude Code sets it in the
 * processes it starts and refuses to run nested under it, so a runner started from a Claude Code
 * session would otherwise fail at once (the CLI's own client strips it the same way).
 */
export function sessionEnv(
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const out = { ...env };
  delete out.CLAUDECODE;
  return out;
}

interface StreamState {
  turns: number;
  result?: Record<string, unknown>;
  lastText: string;
}

/** Folds one stream-json line into the state. Unknown lines are ignored. */
export function foldStreamLine(state: StreamState, raw: string): StreamState {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return state;
  }
  if (o.type === "assistant") {
    state.turns += 1;
    const content = (o.message as { content?: unknown } | undefined)?.content;
    if (Array.isArray(content)) {
      const text = content
        .filter((c: { type?: string }) => c?.type === "text")
        .map((c: { text?: string }) => c.text ?? "")
        .join("\n");
      if (text) state.lastText = text;
    }
  } else if (o.type === "result") state.result = o;
  return state;
}

export function resultFromStream(
  lines: string[],
  maxTurns: number
): AgentResult {
  const state = lines.reduce<StreamState>(foldStreamLine, {
    turns: 0,
    lastText: ""
  });
  const r = state.result;
  if (!r)
    return {
      text: state.lastText,
      turns: state.turns,
      stop: state.turns >= maxTurns ? "max-turns" : "error",
      error:
        state.turns >= maxTurns ? undefined : "no result message in the stream"
    };
  const usage = (r.usage ?? {}) as Record<string, number>;
  const subtype = String(r.subtype ?? "");
  const stop: AgentResult["stop"] = subtype.includes("max_turns")
    ? "max-turns"
    : subtype.includes("budget")
      ? "budget"
      : r.is_error
        ? "error"
        : "complete";
  return {
    text: typeof r.result === "string" ? r.result : state.lastText,
    turns: typeof r.num_turns === "number" ? r.num_turns : state.turns,
    costUsd:
      typeof r.total_cost_usd === "number" ? r.total_cost_usd : undefined,
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens,
    cacheCreationTokens: usage.cache_creation_input_tokens,
    durationMs: typeof r.duration_ms === "number" ? r.duration_ms : undefined,
    sessionId: typeof r.session_id === "string" ? r.session_id : undefined,
    stop,
    error: stop === "error" ? subtype || "error" : undefined
  };
}

export const claudeCodeInvoker = (bin = "claude"): AgentInvoker => ({
  agent: "claude-code",
  describe: (inv) =>
    [bin, ...buildClaudeArgs(inv, "<mcp-config.json>")]
      .map((a) => (/\s/.test(a) ? JSON.stringify(a.slice(0, 60) + "...") : a))
      .join(" ") +
    `\n  (cwd ${inv.cwd}; the session is ended at ${inv.maxTurns} assistant turns)\n  mcp-config:\n` +
    mcpConfigJson(redactedEnv(inv.mcpServers))
      .split("\n")
      .map((l) => "    " + l)
      .join("\n"),
  version: async () => {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : undefined;
  },
  invoke: (inv) =>
    new Promise<AgentResult>((resolve, reject) => {
      const dir = mkdtempSync(path.join(tmpdir(), "step-a-"));
      const cfg = path.join(dir, "mcp.json");
      writeFileSync(cfg, mcpConfigJson(inv.mcpServers), { mode: 0o600 });
      const child = spawn(bin, buildClaudeArgs(inv, cfg), {
        cwd: inv.cwd,
        env: sessionEnv(),
        stdio: ["ignore", "pipe", "inherit"]
      });
      const lines: string[] = [];
      let buf = "";
      let turns = 0;
      let capped = false;
      let timedOut = false;
      const timer =
        inv.timeoutMs !== undefined
          ? setTimeout(() => {
              timedOut = true;
              child.kill("SIGTERM");
            }, inv.timeoutMs)
          : undefined;
      let aborted = false;
      const abort = () => {
        aborted = true;
        child.kill("SIGTERM");
      };
      if (inv.signal?.aborted) abort();
      else inv.signal?.addEventListener("abort", abort, { once: true });
      const done = (fn: () => void) => {
        if (timer) clearTimeout(timer);
        inv.signal?.removeEventListener("abort", abort);
        rmSync(dir, { recursive: true, force: true });
        fn();
      };
      child.stdout.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          lines.push(line);
          if (inv.transcriptPath)
            appendFileSync(inv.transcriptPath, line + "\n");
          if (
            /"type"\s*:\s*"assistant"/.test(line) &&
            ++turns >= inv.maxTurns
          ) {
            capped = true;
            child.kill("SIGTERM");
          }
        }
      });
      child.on("error", (e) => done(() => reject(e)));
      child.on("close", () =>
        done(() => {
          if (buf.trim()) {
            lines.push(buf);
            if (inv.transcriptPath)
              appendFileSync(inv.transcriptPath, buf + "\n");
          }
          const r = resultFromStream(lines, inv.maxTurns);
          // a session ended by the runner has no result message: say which cap ended it
          if (aborted) resolve({ ...r, stop: "error", error: "interrupted" });
          else if (r.stop === "error" && timedOut)
            resolve({ ...r, stop: "timeout", error: undefined });
          else
            resolve(
              capped && r.stop === "error"
                ? { ...r, stop: "max-turns", error: undefined }
                : r
            );
        })
      );
    })
});
