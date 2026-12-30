/**
 * `dr mcp` over stdio as a bridge to the central process (issue 1279, slice 3A;
 * `docs/design/USER_LEVEL_DR.md` section 7, "Getting MCP clients onto it").
 *
 * The MCP client (the Claude Code plugin, Copilot, DrBot's agent) starts `dr mcp` as before. The
 * bridge finds the central process for the farm in use, or starts it (`ensureCentralServer`), and
 * forwards every MCP message both ways between stdio and the process's `/mcp`, with the token
 * read from the process's 0600 token file. Nothing is written into the client's configuration.
 *
 * What the session needs to resolve its checkout travels with it:
 * - the client's roots: the central process asks for them, and the bridge forwards that request
 *   to the client like any other;
 * - DR_MCP_ROOT_PATH, when set, in the `X-DR-MCP-Root-Path` header: it pins the session;
 * - DR_CHAT_MODE, DR_CHAT_PROJECT_ROOT, DR_CHANGESET_ONLY and DR_CHANGESET_ORIGIN (DrBot's
 *   limits) in the `X-DR-MCP-Session-Env` header.
 *
 * When the central process goes away (stopped, replaced by a newer CLI) or forgets the session,
 * the bridge finds or starts the process again, replays the client's initialize, and resends
 * the message.
 *
 * When the CLI installed where the bridge was loaded from is newer than the process it talks to
 * (an upgrade in place), the bridge hands the session to a process on the installed CLI before it
 * forwards the next tool call: `ensureCentralServer` starts one beside the old process when
 * something is still connected to it, and the old process keeps serving that until it is not
 * (#2181). If no process on the installed CLI can be started, the session stays where it is and
 * the old process's refusals name the CLI command that finishes each write.
 * (`application.applicationcomponent.mcp-stdio-bridge`, `application.applicationfunction.hand-over-if-upgraded`)
 */

import type { Readable, Writable } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  isInitializeRequest,
  isJSONRPCRequest,
  type JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js";
import { pickSessionEnv } from "../core/session-env.js";
import type { EnsureCentralServer, EnsuredCentralServer } from "../server/central-mcp-contract.js";
import { MCP_ROOT_PATH_ENV } from "../server/central-mcp-contract.js";
import type { CentralHealth } from "../server/central-server-contract.js";
import { getErrorMessage } from "../utils/errors.js";
import { cachedInstalledVersion } from "../utils/running-code.js";
import {
  encodeSessionEnv,
  MCP_BRIDGE_CLI_HEADER,
  MCP_BRIDGE_HEADER,
  MCP_CWD_HEADER,
  MCP_ROOT_PATH_HEADER,
  MCP_SESSION_ENV_HEADER,
} from "./central-mcp.js";
import { getCliVersion } from "../utils/spec-version.js";

export interface McpStdioBridgeOptions {
  /** Finds or starts the central process. Default: `ensureCentralServer`. */
  ensure?: EnsureCentralServer;
  env?: NodeJS.ProcessEnv;
  /** The version of the CLI installed where the bridge was loaded from, or null when it can't be read (default: read from disk, reused for a few seconds). */
  installedVersion?: () => Promise<string | null>;
  /** Why this process bridges (`describeMcpServing`), said in the startup line. */
  servingNote?: string;
  now?: () => number;
  /** Reads a process's `/health` (null when it doesn't answer). Default: `fetchCentralHealth`. */
  fetchHealth?: (record: EnsuredCentralServer["record"], token: string | null) => Promise<CentralHealth | null>;
  /** How long a process a session moves to has to answer the replayed initialize (ms). Default 30 s. */
  replayTimeoutMs?: number;
  cwd?: string;
  stdin?: Readable;
  stdout?: Writable;
  log?: (message: string) => void;
}

/** The headers a bridge session sends with every request to `/mcp`. */
export function bridgeHeaders(
  token: string,
  env: NodeJS.ProcessEnv,
  cwd: string = process.cwd(),
  installed: string | null = null
): Record<string, string> {
  // Marked as the bridge's: it replays the session after a restart, so the session doesn't hold the process.
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, [MCP_BRIDGE_HEADER]: "1" };
  // Its own CLI and the one installed where it was loaded from: project_status says when either is behind (#2227).
  headers[MCP_BRIDGE_CLI_HEADER] = JSON.stringify({ version: getCliVersion(), installed });
  // Where the agent session runs: the checkout a session serves when nothing pins it and its client names no roots.
  if (cwd) headers[MCP_CWD_HEADER] = encodeURIComponent(cwd);
  const pinned = env[MCP_ROOT_PATH_ENV]?.trim();
  if (pinned) headers[MCP_ROOT_PATH_HEADER] = encodeURIComponent(pinned);
  const sessionEnv = pickSessionEnv(env);
  if (Object.keys(sessionEnv).length > 0) headers[MCP_SESSION_ENV_HEADER] = encodeSessionEnv(sessionEnv);
  return headers;
}

/**
 * The central process forgot the session, rotated its token (a 401: it restarted and wrote a new
 * token file, #1616) or is not there: reconnect, which reads the token again, and replay.
 */
export function isReconnectable(error: unknown): boolean {
  if (error instanceof StreamableHTTPError) return error.code === 404 || error.code === 401;
  const text = getErrorMessage(error).toLowerCase();
  return /econnrefused|econnreset|fetch failed|unable to connect|socket|network|connection/.test(text);
}

/** What to do when the central process still refuses the bridge's token after a reconnect. */
export function unauthorizedHint(error: unknown): string {
  if (!(error instanceof StreamableHTTPError) || error.code !== 401) return "";
  return " (the central process rejected this session's token even after reconnecting: restart the dr MCP server from the client's /mcp menu, or stop the stale process so the next call starts a new one)";
}

/**
 * The longest message `dr mcp` reads on stdin. The MCP SDK's own default (10 MiB) closes the session with no answer to
 * the client; above the DR process's request limit, a call is better read and refused by name (#2824).
 */
export const STDIO_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/**
 * Runs the bridge until the client closes stdin. Resolves then; rejects only when the central
 * process can't be found or started at all.
 */
export async function runMcpStdioBridge(options: McpStdioBridgeOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((message: string) => process.stderr.write(`[mcp] ${message}\n`));
  const ensure = options.ensure ?? (await import("../server/ensure-central-server.js")).ensureCentralServer;
  const connect = async (cliVersion?: string): Promise<EnsuredCentralServer> => {
    const ensured = await ensure({ cwd: options.cwd, env, ...(cliVersion ? { cliVersion } : {}) });
    if (ensured.notice) log(ensured.notice);
    return ensured;
  };
  const installedVersion =
    options.installedVersion ??
    cachedInstalledVersion({
      onUnreadable: () =>
        log(
          "the installed CLI's package.json can't be read, so a session is not handed to a process on a newer CLI; " +
            "it is looked for again every few seconds, and this is said once"
        ),
    });

  const fetchHealth = options.fetchHealth ?? (async (record, token) => (await import("../commands/serve.js")).fetchCentralHealth(record, token));
  const bridge = new Bridge(await connect(), env, connect, log, options.cwd ?? process.cwd(), installedVersion, options.servingNote, options.now ?? Date.now, fetchHealth, options.replayTimeoutMs ?? REPLAY_TIMEOUT_MS);
  const stdin = options.stdin ?? process.stdin;
  const stdio = new StdioServerTransport(stdin, options.stdout, { maxBufferSize: STDIO_MAX_MESSAGE_BYTES });
  // The client ends the session by closing stdin, or (after a grace period) with a signal: either
  // way the bridge ends its session in the central process before it goes, so the process doesn't
  // count a client that is gone.
  const end = () => void stdio.close();
  stdin.once("end", end);
  stdin.once("close", end);
  const signals: NodeJS.Signals[] = options.stdin ? [] : ["SIGTERM", "SIGINT", "SIGHUP"];
  for (const signal of signals) process.once(signal, end);
  try {
    await bridge.run(stdio);
  } finally {
    stdin.off("end", end);
    stdin.off("close", end);
    for (const signal of signals) process.off(signal, end);
  }
}

/** How long a handover keeps the old process's session open for calls still running on it, and how often it looks. */
const RETIRE_MAX_MS = 10 * 60_000;
const RETIRE_POLL_MS = 500;
/** How long a failed handover is left alone before the next call tries again (#2234). */
export const HANDOVER_RETRY_MS = 60_000;
/** How long the process a session moves to has to answer the replayed initialize. */
const REPLAY_TIMEOUT_MS = 30_000;

class Bridge {
  private upstream!: StreamableHTTPClientTransport;
  /** The client's initialize request, replayed to a new session after a reconnect. */
  private initialize?: JSONRPCMessage & { id: string | number };
  /** Ids of replayed initializes, whose responses the client must not see. */
  private readonly replayed = new Map<string | number, (protocolVersion?: string) => void>();
  private queue: Promise<void> = Promise.resolve();
  private stdio?: StdioServerTransport;
  private replaySeq = 0;
  /** The installed version a handover could not reach, and when: no call tries again for it until HANDOVER_RETRY_MS has passed. */
  private handOverFailed?: { version: string; at: number };
  /** The installed version a handover was made for (or found nothing to move for): never tried again, whatever process came up. */
  private handedOverFor?: string;
  /** The transports whose errors are logged: the current one, and one being opened for a handover. */
  private readonly live = new Set<StreamableHTTPClientTransport>();
  /** The client's requests sent and not yet answered, with the transport each went to. */
  private readonly inFlight = new Map<string | number, StreamableHTTPClientTransport>();
  /** Old transports kept open until the calls they carry are answered (a handover never cuts one off). */
  private readonly retiring = new Set<StreamableHTTPClientTransport>();

  constructor(
    private ensured: EnsuredCentralServer,
    private readonly env: NodeJS.ProcessEnv,
    private readonly reconnect: (cliVersion?: string) => Promise<EnsuredCentralServer>,
    private readonly log: (message: string) => void,
    private readonly cwd: string,
    private readonly installedVersion: () => Promise<string | null>,
    private readonly servingNote?: string,
    private readonly now: () => number = Date.now,
    private readonly fetchHealth: (record: EnsuredCentralServer["record"], token: string | null) => Promise<CentralHealth | null> = async () => null,
    private readonly replayTimeoutMs: number = REPLAY_TIMEOUT_MS
  ) {}

  async run(stdio: StdioServerTransport): Promise<void> {
    this.stdio = stdio;
    await this.openUpstream();
    const closed = new Promise<void>((resolve) => {
      stdio.onclose = () => resolve();
    });
    stdio.onerror = (error) => this.log(`stdio: ${getErrorMessage(error)}`);
    stdio.onmessage = (message) => {
      // In order: the initialize must have its session before anything else is sent.
      this.queue = this.queue.then(() => this.forward(message));
    };
    await stdio.start();
    this.log(
      `bridging to the shared DR process on port ${this.ensured.record.port} (pid ${this.ensured.record.pid}), ` +
        `which serves CLI ${this.ensured.record.cliVersion}` +
        (this.servingNote ? `; ${this.servingNote}` : "")
    );
    await closed;
    await this.queue.catch(() => {});
    await this.closeUpstream(this.upstream, true);
    for (const old of [...this.retiring]) await this.closeUpstream(old, true);
  }

  /** A transport to `ensured`'s process, started and not yet the bridge's current one. */
  private async startUpstream(ensured: EnsuredCentralServer): Promise<StreamableHTTPClientTransport> {
    const url = new URL(`http://127.0.0.1:${ensured.record.port}/mcp`);
    const upstream = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: bridgeHeaders(ensured.token, this.env, this.cwd, await this.installedVersion().catch(() => null)) },
    });
    upstream.onmessage = (message) => this.fromUpstream(message);
    upstream.onerror = (error) => {
      if (this.live.has(upstream)) this.log(`DR process: ${getErrorMessage(error)}`);
    };
    this.live.add(upstream);
    await upstream.start();
    return upstream;
  }

  private async openUpstream(): Promise<void> {
    this.upstream = await this.startUpstream(this.ensured);
  }

  private async closeUpstream(upstream: StreamableHTTPClientTransport, terminate: boolean): Promise<void> {
    this.live.delete(upstream);
    this.retiring.delete(upstream);
    if (terminate) {
      await upstream
        .terminateSession()
        .catch((error) => this.log(`could not end the session on the DR process it left (it ends when that process drops it): ${getErrorMessage(error)}`));
    }
    await upstream.close().catch(() => {});
  }

  /**
   * Ends `old` once the calls sent through it are answered, so moving the session never cuts off a
   * long call that is still running there (a handover is the first call after an upgrade, and the
   * client may have others in flight). Gives up after `RETIRE_MAX_MS`.
   */
  private retire(old: StreamableHTTPClientTransport, terminate: boolean): void {
    const busy = () => [...this.inFlight.values()].some((transport) => transport === old);
    if (!busy()) {
      void this.closeUpstream(old, terminate);
      return;
    }
    this.retiring.add(old);
    const since = Date.now();
    const timer = setInterval(() => {
      if (busy() && Date.now() - since < RETIRE_MAX_MS) return;
      clearInterval(timer);
      if (this.retiring.has(old)) void this.closeUpstream(old, terminate);
    }, RETIRE_POLL_MS);
    timer.unref();
  }

  private fromUpstream(message: JSONRPCMessage): void {
    if ("id" in message && message.id !== undefined && !("method" in message)) {
      this.inFlight.delete(message.id);
      const replay = this.replayed.get(message.id);
      if (replay) {
        this.replayed.delete(message.id);
        replay("result" in message ? (message.result as { protocolVersion?: string }).protocolVersion : undefined);
        return;
      }
      if (this.initialize && message.id === this.initialize.id && "result" in message) {
        this.setProtocolVersion((message.result as { protocolVersion?: string }).protocolVersion);
      }
    }
    this.stdio?.send(message).catch((error) => this.log(`to the client: ${getErrorMessage(error)}`));
  }

  private setProtocolVersion(version: string | undefined): void {
    if (version) this.upstream.setProtocolVersion(version);
  }

  private async forward(message: JSONRPCMessage): Promise<void> {
    if (isInitializeRequest(message)) this.initialize = message as JSONRPCMessage & { id: string | number };
    if (isJSONRPCRequest(message) && message.method === "tools/call") await this.handOverIfUpgraded();
    try {
      await this.send(message);
      return;
    } catch (error) {
      if (!this.initialize || isInitializeRequest(message) || !isReconnectable(error)) {
        this.fail(message, error);
        return;
      }
      this.log(`the DR process went away (${getErrorMessage(error)}); reconnecting`);
    }
    try {
      await this.reopen();
      await this.send(message);
    } catch (error) {
      this.fail(message, error);
    }
  }

  /** Sends to the current process, noting which one a request went to until it is answered. */
  private async send(message: JSONRPCMessage): Promise<void> {
    const request = isJSONRPCRequest(message) ? message : undefined;
    if (request) this.inFlight.set(request.id, this.upstream);
    try {
      await this.upstream.send(message);
    } catch (error) {
      if (request) this.inFlight.delete(request.id);
      throw error;
    }
  }

  /**
   * After an upgrade in place the CLI installed where this bridge was loaded from is newer than the
   * process it talks to: moves the session to a process on the installed CLI, so the next call is
   * answered by it rather than refused by the old one (#2181). The old process is left to serve what
   * else is connected to it. A handover that can't happen leaves the session as it is, and is not
   * tried again for the same installed version for about a minute (`HANDOVER_RETRY_MS`).
   */
  private async handOverIfUpgraded(): Promise<void> {
    if (!this.initialize) return;
    let installed: string | null = null;
    try {
      installed = await this.installedVersion().catch(() => null);
      if (!installed || installed === this.handedOverFor) return;
      if (this.handOverFailed?.version === installed && this.now() - this.handOverFailed.at < HANDOVER_RETRY_MS) return;
      const { compareCliVersions } = await import("../server/ensure-central-server.js");
      const running = this.ensured.record;
      if (compareCliVersions(running.cliVersion, installed) >= 0) return;
      this.log(`CLI ${installed} is installed and the DR process runs ${running.cliVersion}: handing this session to a process on ${installed}`);
      // A handover that completes is not repeated for this installed version, whatever process came up:
      // one older than the installed CLI (a build behind its package.json) must not be superseded
      // again on every call. One that fails (marker contention, a slow start) is tried again after
      // HANDOVER_RETRY_MS, not on every call and not never (#2234).
      this.handOverFailed = { version: installed, at: this.now() };
      // Staying on the same process (ensureCentralServer kept it, and logged why) is a failure too.
      if (await this.reopen({ cliVersion: installed, endOldSession: true })) {
        this.handedOverFor = installed;
        this.handOverFailed = undefined;
      }
    } catch (error) {
      this.log(`could not hand this session to a process on CLI ${installed}; it stays where it was, and is tried again in about a minute: ${getErrorMessage(error)}`);
    }
  }

  /**
   * A new upstream session: find or start the process again (when given, one on `cliVersion`), then
   * replay the client's initialize. The old session is ended only once the new one is up, and after
   * the calls still running on it are answered (`retire`): a process that can't be found or won't
   * initialize leaves the session where it was. Answers whether the session moved. With `endOldSession` the old process is told this
   * session is over.
   */
  private async reopen(options: { cliVersion?: string; endOldSession?: boolean } = {}): Promise<boolean> {
    const next = await this.reconnect(options.cliVersion);
    if (options.cliVersion && next.record.pid === this.ensured.record.pid) {
      // It stayed on the same process (its notice is logged): nothing to move.
      return false;
    }
    const old = this.upstream;
    const upstream = await this.startUpstream(next);
    try {
      const id = `dr-bridge-replay-${++this.replaySeq}`;
      const answered = new Promise<string | undefined>((resolve) => this.replayed.set(id, resolve));
      const timeout = new Promise<never>((_, reject) => {
        const timer = setTimeout(
          () =>
            void this.describeBusy(next).then((busy) =>
              reject(new Error(`the DR process did not answer initialize within ${this.replayTimeoutMs / 1000}s: ${busy}`))
            ),
          this.replayTimeoutMs
        );
        timer.unref();
        void answered.then(() => clearTimeout(timer));
      });
      timeout.catch(() => {});
      // The POST is raced with the timeout too: a process busy with an earlier call doesn't even answer the request (#2397).
      await Promise.race([upstream.send({ ...this.initialize!, id }), timeout]);
      const version = await Promise.race([answered, timeout]);
      if (version) upstream.setProtocolVersion(version);
      await upstream.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    } catch (error) {
      this.replayed.delete(`dr-bridge-replay-${this.replaySeq}`);
      await this.closeUpstream(upstream, false);
      throw error;
    }
    this.ensured = next;
    this.upstream = upstream;
    this.retire(old, options.endOldSession === true);
    return true;
  }

  /**
   * Whether a process that did not answer initialize is busy, from its `/health` (#2397): running tool calls (the longest named)
   * mean it is busy with an earlier call, and a process that answers `/health` with none running is not; one that doesn't
   * answer `/health` either is busy or hung. Says what to do next.
   */
  private async describeBusy(ensured: EnsuredCentralServer): Promise<string> {
    const who = `the process (pid ${ensured.record.pid})`;
    const health = await this.fetchHealth(ensured.record, ensured.token).catch(() => null);
    if (!health) {
      return `${who} does not answer /health either: it is busy or hung. A tool call that is still running holds it (a codebase_extract over a long range does); wait and call again, and if it stays silent, stop that process so the next call starts a new one.`;
    }
    const calls = health.toolCalls ?? [];
    if (calls.length) {
      const longest = calls[0];
      return (
        `${who} is busy with ${calls.length} tool call(s) still running, the longest ${longest.tool} for ${longest.seconds} s. ` +
        "It answers once they finish: call again then (a codebase_extract since run keeps its detect_changes result, so the same call is faster)."
      );
    }
    return `${who} answers /health and runs no tool call, so it is not busy with an earlier call. Restart the dr MCP server from the client's /mcp menu.`;
  }

  /** Tells the client a request failed (a notification or response that can't be sent is only logged). */
  private fail(message: JSONRPCMessage, error: unknown): void {
    this.log(`forwarding to the DR process failed: ${getErrorMessage(error)}`);
    if (!isJSONRPCRequest(message)) return;
    // A 413 is an answer from the process, not a failure to reach it: sending the same call again would fail again.
    const said =
      error instanceof StreamableHTTPError && error.code === 413
        ? "This call is too large: the DR process takes at most 4 MiB in one request. Send it as several smaller calls."
        : `The DR process could not be reached: ${getErrorMessage(error)}${unauthorizedHint(error)}`;
    void this.stdio?.send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: said } }).catch(() => {});
  }
}
