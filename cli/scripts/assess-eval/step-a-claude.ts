/**
 * Claude Code's headless invoker: one `claude -p` session, with only the MCP servers it is given
 * attached (`--strict-mcp-config`). Step A runs one per question with the dr and codebase-memory
 * servers; classify-eval's completeness judge (judge.ts) shares it for its sessions. The command
 * line and the stream parser are pure and tested offline; `invoke` is the only part that spends
 * tokens, and its callers reach it only past their spend guards.
 *
 * The turn cap is enforced here, by counting assistant messages in the stream and ending the
 * process at the cap, so it does not depend on a `claude` flag; so is the wall-clock cap
 * (`timeoutMs`). The budget cap is `claude`'s own `--max-budget-usd`.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AgentInvocation,
  AgentInvoker,
  AgentResult,
  McpServerSpec
} from "./step-a-runner.js";

/** What a step A session may use unattended: the two servers and read-only code tools. */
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
  if (Number.isFinite(inv.maxBudgetUsd) && inv.maxBudgetUsd > 0)
    args.push("--max-budget-usd", String(inv.maxBudgetUsd));
  if (inv.tools) args.push("--tools", inv.tools.join(","));
  args.push("--allowedTools", ...(inv.allowedTools ?? ALLOWED_TOOLS));
  if (inv.model) args.push("--model", inv.model);
  if (inv.extraArgs) args.push(...inv.extraArgs);
  return args;
}

interface StreamState {
  turns: number;
  result?: Record<string, unknown>;
  lastText: string;
  texts: string[];
  model?: string;
  authSource?: string;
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
      if (text) {
        state.lastText = text;
        state.texts.push(text);
      }
    }
  } else if (o.type === "system" && o.subtype === "init") {
    if (typeof o.model === "string") state.model = o.model;
    if (typeof o.apiKeySource === "string") state.authSource = o.apiKeySource;
  } else if (o.type === "result") state.result = o;
  return state;
}

export function resultFromStream(
  lines: string[],
  maxTurns: number
): AgentResult {
  const state = lines.reduce<StreamState>(foldStreamLine, {
    turns: 0,
    lastText: "",
    texts: []
  });
  const r = state.result;
  if (!r)
    return {
      text: state.lastText,
      texts: state.texts,
      agentModel: state.model,
      authSource: state.authSource,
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
    texts: state.texts,
    agentModel: state.model,
    authSource: state.authSource,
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

/** The stop a session ended on, once the invoker's own caps are taken into account. */
export function stopOf(
  r: AgentResult,
  ended: "turns" | "time" | null
): AgentResult {
  if (ended === "time" && r.stop !== "complete")
    return { ...r, stop: "timeout", error: undefined };
  if (ended === "turns" && r.stop === "error")
    return { ...r, stop: "max-turns", error: undefined };
  return r;
}

export const claudeCodeInvoker = (bin = "claude"): AgentInvoker => ({
  agent: "claude-code",
  describe: (inv) =>
    [bin, ...buildClaudeArgs(inv, "<mcp-config.json>")]
      .map((a) => (/\s/.test(a) ? JSON.stringify(a.slice(0, 60) + "...") : a))
      .join(" ") +
    `\n  (cwd ${inv.cwd}; the session is ended at ${inv.maxTurns} assistant turns${inv.timeoutMs ? ` or after ${Math.round(inv.timeoutMs / 60000)} minutes` : ""})\n  mcp-config:\n` +
    mcpConfigJson(inv.mcpServers)
      .split("\n")
      .map((l) => "    " + l)
      .join("\n"),
  version: async () => {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : undefined;
  },
  invoke: (inv) =>
    new Promise<AgentResult>((resolve, reject) => {
      const dir = mkdtempSync(path.join(tmpdir(), "claude-session-"));
      const cfg = path.join(dir, "mcp.json");
      writeFileSync(cfg, mcpConfigJson(inv.mcpServers), { mode: 0o600 });
      const child = spawn(bin, buildClaudeArgs(inv, cfg), {
        cwd: inv.cwd,
        env: inv.env ?? process.env,
        stdio: ["ignore", "pipe", "inherit"]
      });
      const lines: string[] = [];
      let buf = "";
      let turns = 0;
      let ended: "turns" | "time" | null = null;
      const timer = inv.timeoutMs
        ? setTimeout(() => {
            ended ??= "time";
            child.kill("SIGTERM");
          }, inv.timeoutMs)
        : null;
      const done = (fn: () => void) => {
        if (timer) clearTimeout(timer);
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
          if (
            /"type"\s*:\s*"assistant"/.test(line) &&
            ++turns >= inv.maxTurns
          ) {
            ended ??= "turns";
            child.kill("SIGTERM");
          }
        }
      });
      child.on("error", (e) => done(() => reject(e)));
      child.on("close", () =>
        done(() => {
          if (buf.trim()) lines.push(buf);
          resolve(stopOf(resultFromStream(lines, inv.maxTurns), ended));
        })
      );
    })
});
