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
 * (`application.applicationcomponent.mcp-stdio-bridge`, `application.applicationfunction.hand-over-to-installed-process`)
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
import { getErrorMessage } from "../utils/errors.js";
import { readInstalledCli } from "../utils/running-code.js";
import { encodeSessionEnv, MCP_BRIDGE_HEADER, MCP_CWD_HEADER, MCP_ROOT_PATH_HEADER, MCP_SESSION_ENV_HEADER } from "./central-mcp.js";

export interface McpStdioBridgeOptions {
  /** Finds or starts the central process. Default: `ensureCentralServer`. */
  ensure?: EnsureCentralServer;
  env?: NodeJS.ProcessEnv;
  /** The version of the CLI installed where the bridge was loaded from, or null when it can't be read (default: read from disk each call). */
  installedVersion?: () => Promise<string | null>;
  cwd?: string;
  stdin?: Readable;
  stdout?: Writable;
  log?: (message: string) => void;
}

/** The headers a bridge session sends with every request to `/mcp`. */
export function bridgeHeaders(token: string, env: NodeJS.ProcessEnv, cwd: string = process.cwd()): Record<string, string> {
  // Marked as the bridge's: it replays the session after a restart, so the session doesn't hold the process.
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, [MCP_BRIDGE_HEADER]: "1" };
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
  const installedVersion = options.installedVersion ?? (async () => (await readInstalledCli())?.version ?? null);

  const bridge = new Bridge(await connect(), env, connect, log, options.cwd ?? process.cwd(), installedVersion);
  const stdin = options.stdin ?? process.stdin;
  const stdio = new StdioServerTransport(stdin, options.stdout);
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

class Bridge {
  private upstream!: StreamableHTTPClientTransport;
  /** The client's initialize request, replayed to a new session after a reconnect. */
  private initialize?: JSONRPCMessage & { id: string | number };
  /** Ids of replayed initializes, whose responses the client must not see. */
  private readonly replayed = new Map<string | number, (protocolVersion?: string) => void>();
  private queue: Promise<void> = Promise.resolve();
  private stdio?: StdioServerTransport;
  private replaySeq = 0;
  /** The installed version a handover could not reach, so a call does not try again for it. */
  private handOverFailedFor?: string;

  constructor(
    private ensured: EnsuredCentralServer,
    private readonly env: NodeJS.ProcessEnv,
    private readonly reconnect: (cliVersion?: string) => Promise<EnsuredCentralServer>,
    private readonly log: (message: string) => void,
    private readonly cwd: string,
    private readonly installedVersion: () => Promise<string | null>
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
    this.log(`bridging to the DR process on port ${this.ensured.record.port} (pid ${this.ensured.record.pid})`);
    await closed;
    await this.queue.catch(() => {});
    await this.closeUpstream(true);
  }

  private async openUpstream(): Promise<void> {
    const url = new URL(`http://127.0.0.1:${this.ensured.record.port}/mcp`);
    const upstream = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: bridgeHeaders(this.ensured.token, this.env, this.cwd) },
    });
    upstream.onmessage = (message) => this.fromUpstream(message);
    upstream.onerror = (error) => {
      if (this.upstream === upstream) this.log(`DR process: ${getErrorMessage(error)}`);
    };
    await upstream.start();
    this.upstream = upstream;
  }

  private async closeUpstream(terminate: boolean): Promise<void> {
    const upstream = this.upstream;
    if (terminate) await upstream.terminateSession().catch(() => {});
    await upstream.close().catch(() => {});
  }

  private fromUpstream(message: JSONRPCMessage): void {
    if ("id" in message && message.id !== undefined && !("method" in message)) {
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
      await this.upstream.send(message);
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
      await this.upstream.send(message);
    } catch (error) {
      this.fail(message, error);
    }
  }

  /**
   * After an upgrade in place the CLI installed where this bridge was loaded from is newer than the
   * process it talks to: moves the session to a process on the installed CLI, so the next call is
   * answered by it rather than refused by the old one (#2181). The old process is left to serve what
   * else is connected to it. A handover that can't happen leaves the session as it is, and is not
   * tried again for the same installed version.
   */
  private async handOverIfUpgraded(): Promise<void> {
    if (!this.initialize) return;
    const installed = await this.installedVersion().catch(() => null);
    if (!installed || installed === this.handOverFailedFor) return;
    const { compareCliVersions } = await import("../server/ensure-central-server.js");
    const running = this.ensured.record;
    if (compareCliVersions(running.cliVersion, installed) >= 0) return;
    this.log(`CLI ${installed} is installed and the DR process runs ${running.cliVersion}: handing this session to a process on ${installed}`);
    try {
      await this.reopen({ cliVersion: installed, endOldSession: true });
      if (this.ensured.record.pid === running.pid) this.handOverFailedFor = installed;
    } catch (error) {
      this.handOverFailedFor = installed;
      this.log(`could not hand this session to a process on CLI ${installed}; it stays on ${running.cliVersion}: ${getErrorMessage(error)}`);
    }
  }

  /**
   * A new upstream session: find or start the process again (when given, one on `cliVersion`), then
   * replay the client's initialize. With `endOldSession` the old process is told this session is over.
   * The process is found before the old session is closed, so a failure to find one leaves it open.
   */
  private async reopen(options: { cliVersion?: string; endOldSession?: boolean } = {}): Promise<void> {
    const next = await this.reconnect(options.cliVersion);
    if (options.cliVersion && next.record.pid === this.ensured.record.pid) {
      // It stayed on the same process (its notice is logged): nothing to move.
      return;
    }
    await this.closeUpstream(options.endOldSession === true);
    this.ensured = next;
    await this.openUpstream();
    const id = `dr-bridge-replay-${++this.replaySeq}`;
    const answered = new Promise<string | undefined>((resolve) => this.replayed.set(id, resolve));
    await this.upstream.send({ ...this.initialize!, id });
    this.setProtocolVersion(await answered);
    await this.upstream.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  /** Tells the client a request failed (a notification or response that can't be sent is only logged). */
  private fail(message: JSONRPCMessage, error: unknown): void {
    this.log(`forwarding to the DR process failed: ${getErrorMessage(error)}`);
    if (!isJSONRPCRequest(message)) return;
    void this.stdio
      ?.send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32603, message: `The DR process could not be reached: ${getErrorMessage(error)}${unauthorizedHint(error)}` },
      })
      .catch(() => {});
  }
}
