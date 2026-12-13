/**
 * Claude Code's headless invoker: one `claude -p` session, with only the MCP servers it is given
 * attached (`--strict-mcp-config`). Step A runs one per question with the dr and codebase-memory
 * servers; classify-eval's completeness judge (judge.ts) shares it for its sessions. The command
 * line and the stream parser are pure and tested offline; `invoke` is the only part that spends
 * tokens, and its callers reach it only past their spend guards.
 *
 * The turn cap is enforced here, by counting assistant messages in the stream and ending the
 * process at the cap, so it does not depend on a `claude` flag; so is the wall-clock cap
 * (`timeoutMs`). The budget cap is `claude`'s own `--max-budget-usd`. A session ended by a cap writes no
 * result line, so its tokens are summed from the assistant messages it did write. An `onInit` check can
 * end a session at its start (on the wrong auth source, or an MCP server that failed to start), and an
 * aborted `signal` ends it at once.
 *
 * classify-eval's corpus model builder (build-model.ts) uses it too, with its own tools and no budget
 * cap: a build runs on the subscription and is capped by turns and time.
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AgentInvocation,
  AgentInvoker,
  AgentResult,
  McpServerSpec,
  SessionInit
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
  init?: SessionInit;
  /** Each assistant message's usage, by message id: Claude Code writes one event per content block, each with the message's usage. */
  usage: Map<string, Record<string, number>>;
}

/** The start of a session, from its `system`/`init` line. */
export function sessionInit(o: Record<string, unknown>): SessionInit {
  const servers = Array.isArray(o.mcp_servers)
    ? (o.mcp_servers as { name?: unknown; status?: unknown }[])
        .filter((m) => m && typeof m.name === "string")
        .map((m) => ({
          name: String(m.name),
          status: String(m.status ?? "unknown")
        }))
    : undefined;
  return {
    model: typeof o.model === "string" ? o.model : undefined,
    authSource: typeof o.apiKeySource === "string" ? o.apiKeySource : undefined,
    mcpServers: servers,
    sessionId: typeof o.session_id === "string" ? o.session_id : undefined
  };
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
    const msg = o.message as
      { id?: unknown; usage?: unknown; content?: unknown } | undefined;
    if (msg && typeof msg.usage === "object" && msg.usage)
      state.usage.set(
        typeof msg.id === "string" ? msg.id : `#${state.turns}`,
        msg.usage as Record<string, number>
      );
    const content = msg?.content;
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
    state.init = sessionInit(o);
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
    texts: [],
    usage: new Map()
  });
  const init = state.init ?? {};
  const started = {
    texts: state.texts,
    agentModel: init.model,
    authSource: init.authSource,
    mcpServers: init.mcpServers
  };
  const r = state.result;
  if (!r) {
    // No result line (the session was ended by a cap, or died): sum what its messages used.
    const sum = (k: string) => {
      let n = 0;
      let any = false;
      for (const u of state.usage.values())
        if (typeof u[k] === "number") {
          n += u[k];
          any = true;
        }
      return any ? n : undefined;
    };
    return {
      text: state.lastText,
      ...started,
      sessionId: init.sessionId,
      inputTokens: sum("input_tokens"),
      outputTokens: sum("output_tokens"),
      cacheReadTokens: sum("cache_read_input_tokens"),
      cacheCreationTokens: sum("cache_creation_input_tokens"),
      turns: state.turns,
      stop: state.turns >= maxTurns ? "max-turns" : "error",
      error:
        state.turns >= maxTurns ? undefined : "no result message in the stream"
    };
  }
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
    ...started,
    turns: typeof r.num_turns === "number" ? r.num_turns : state.turns,
    costUsd:
      typeof r.total_cost_usd === "number" ? r.total_cost_usd : undefined,
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens,
    cacheCreationTokens: usage.cache_creation_input_tokens,
    durationMs: typeof r.duration_ms === "number" ? r.duration_ms : undefined,
    sessionId: typeof r.session_id === "string" ? r.session_id : init.sessionId,
    stop,
    error: stop === "error" ? subtype || "error" : undefined
  };
}

/** Why the invoker ended a session: a cap, its caller's abort, or the reason an `onInit` check gave. */
export type Ended =
  "turns" | "time" | "interrupted" | { refused: string } | null;

/** The stop a session ended on, once the invoker's own caps and checks are taken into account. */
export function stopOf(r: AgentResult, ended: Ended): AgentResult {
  if (ended && typeof ended === "object")
    return { ...r, stop: "error", error: `refused at start: ${ended.refused}` };
  if (ended === "interrupted")
    return { ...r, stop: "error", error: "interrupted" };
  if (ended === "time" && r.stop !== "complete")
    return { ...r, stop: "timeout", error: undefined };
  if (ended === "turns" && r.stop === "error")
    return { ...r, stop: "max-turns", error: undefined };
  return r;
}

/** How long a session has to close after SIGTERM before it is killed. */
const KILL_GRACE_MS = 10_000;

export const claudeCodeInvoker = (bin = "claude"): AgentInvoker => ({
  agent: "claude-code",
  describe: (inv) =>
    [bin, ...buildClaudeArgs(inv, "<mcp-config.json>")]
      .map((a) => (/\s/.test(a) ? JSON.stringify(a.slice(0, 60) + "...") : a))
      .join(" ") +
    `\n  (cwd ${inv.cwd}; the session is ended at ${inv.maxTurns} assistant turns${inv.timeoutMs ? ` or after ${Math.round(inv.timeoutMs / 60000)} minutes` : ""})\n  mcp-config:\n` +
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
      const dir = mkdtempSync(path.join(tmpdir(), "claude-session-"));
      const cfg = path.join(dir, "mcp.json");
      writeFileSync(cfg, mcpConfigJson(inv.mcpServers), { mode: 0o600 });
      const child = spawn(bin, buildClaudeArgs(inv, cfg), {
        cwd: inv.cwd,
        env: sessionEnv(inv.env ?? process.env),
        stdio: ["ignore", "pipe", "inherit"]
      });
      const lines: string[] = [];
      let buf = "";
      let turns = 0;
      let ended: Ended = null;
      // SIGTERM, then SIGKILL if the process hasn't closed after a grace period.
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      const end = (why: NonNullable<Ended>) => {
        ended ??= why;
        child.kill("SIGTERM");
        killTimer ??= setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
      };
      const timer = inv.timeoutMs
        ? setTimeout(() => end("time"), inv.timeoutMs)
        : null;
      const abort = () => end("interrupted");
      if (inv.signal?.aborted) abort();
      else inv.signal?.addEventListener("abort", abort, { once: true });
      const done = (fn: () => void) => {
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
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
          if (inv.onInit && /"subtype"\s*:\s*"init"/.test(line)) {
            let o: Record<string, unknown> | null = null;
            try {
              o = JSON.parse(line) as Record<string, unknown>;
            } catch {
              /* not the init line */
            }
            if (o?.type === "system" && o.subtype === "init") {
              const reason = inv.onInit(sessionInit(o));
              if (reason) end({ refused: reason });
            }
          }
          if (/"type"\s*:\s*"assistant"/.test(line) && ++turns >= inv.maxTurns)
            end("turns");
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
          resolve(stopOf(resultFromStream(lines, inv.maxTurns), ended));
        })
      );
    })
});
