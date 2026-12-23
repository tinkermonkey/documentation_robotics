/**
 * The contract between the central server and the process that runs it (issue 1279, slice 2).
 *
 * `docs/design/USER_LEVEL_DR.md` section 7. One central process per farm serves every project
 * and checkout the farm lists. Slice 2 builds it in two parts that meet here:
 *
 * - the server (`cli/src/server/central-server.ts`, `startCentralServer`): routes, per-checkout
 *   contexts through the project registry, the websocket feed and `/health`;
 * - the process (`dr serve`): the server record and token file, port choice, idle exit and the
 *   start-up sweep of per-project viewers.
 *
 * Change these shapes only together with both parts.
 */

import type { ContextPoolSettings } from "../core/checkout-types.js";
import type { FarmLocation, ProjectRegistry } from "../core/project-registry.js";

export interface CentralServerOptions {
  /** The farm this process serves. */
  farm: FarmLocation;
  /** The farm's registry: the only way the server resolves a project or checkout. */
  registry: ProjectRegistry;
  /** Context pool limits. Default: `contextPoolSettingsFromEnv()`. */
  pool?: ContextPoolSettings;
  /** Port to listen on, on 127.0.0.1 only. The process picks it (8080 or the next free port). */
  port: number;
  /** The one token every route except `/health` requires. */
  token: string;
  /** This process's id, reported by `/health`, so a reader can tell it from whatever else holds the port. */
  serverId: string;
  /** Pid of the launcher that started this process detached, reported by `/health`. */
  launcherPid?: number;
  /** A custom viewer build to serve instead of the bundled one. */
  viewerPath?: string;
  /** DrBot may stage changes in a changeset (the default for `dr visualize` since 0.7.0). */
  withChangesets?: boolean;
  /** DrBot may also land and delete. */
  withDanger?: boolean;
  /**
   * Answers `POST /server/handover` (`dr serve --restart`, #2369): the process drains and gives up its
   * record. Absent: the route answers 501, and `/health` does not offer `handover`.
   */
  onHandover?: (request: HandoverRequest) => Promise<HandoverResult>;
}

/** What `dr serve --restart` asks of the process it restarts. */
export interface HandoverRequest {
  /** The longest it waits for a quiet moment (no request or DrBot turn in flight), in ms. */
  waitMs: number;
}

/**
 * What `POST /server/handover` answers (#2369). With `handedOver` the process removed its record,
 * closed to new work and exits right after answering; the caller starts the next process on the
 * same port with the same token. Without it the process serves on as before, and `busy` says what
 * kept it.
 */
export interface HandoverResult {
  handedOver: boolean;
  pid: number;
  port: number;
  cliVersion: string;
  /** What was in flight when it was asked: what the drain waited for. */
  waitedFor: { requests: number; drBotTurns: number };
  /** How long it waited for a quiet moment, ms. */
  waitedMs: number;
  /** What is connected and reconnects to the next process: browser tabs and MCP sessions. */
  reconnecting: { tabs: number; mcpSessions: number };
  /** Without `handedOver`: what was still in flight when the wait ran out. */
  busy?: { requests: number; drBotTurns: number };
  /** Without `handedOver`, when another handover is already under way, or the process is stopping. */
  refused?: string;
}

/** Where the central process is in a handover: open, draining (no new DrBot turns), or closed to new work. */
export type HandoverState = "open" | "draining" | "closed";

/** What the process needs to decide whether it is idle (design section 7, "Idle exit"). */
export interface CentralActivity {
  /** Browser tabs connected now (websocket clients), across every checkout. */
  clients: number;
  /** MCP sessions open now on `/mcp`. */
  mcpSessions: number;
  /** DrBot turns running now, across every checkout. */
  drBotTurns: number;
  /** When it was last used: a request other than `/health`, or a websocket opening or closing. Epoch ms. */
  lastActivityAt: number;
  /** API requests and MCP tool calls being answered now (absent: not counted). */
  requestsInFlight?: number;
  /** MCP sessions of clients connected straight to `/mcp`, not through the `dr mcp` bridge (absent: not counted). */
  directMcpSessions?: number;
}

/** `GET /health` on the central process. Unauthenticated: status and version only, unless the token is sent. */
export interface CentralHealth {
  status: "ok";
  cliVersion: string;
  /** With the token only: */
  serverId?: string;
  pid?: number;
  launcherPid?: number;
  /** Real path of the farm root it serves. */
  farmRoot?: string;
  clients?: number;
  /** MCP sessions open now (slice 3). A process that doesn't report it serves no MCP. */
  mcpSessions?: number;
  /** DrBot turns running now (slice 3). */
  drBotTurns?: number;
  /** Checkout contexts loaded now. */
  loadedCheckouts?: number;
  /** The MCP tool calls running now, longest first: what a process that is slow to answer is busy with (#2397). */
  toolCalls?: Array<{ tool: string; seconds: number }>;
  /** True when the process can hand over to a new one (`POST /server/handover`, CLI 0.23.0 on). */
  handover?: boolean;
}

export interface CentralServer {
  /** The port it listens on. */
  readonly port: number;
  activity(): CentralActivity;
  /**
   * Draining refuses new DrBot turns; closed also answers new MCP requests with 404 (the dr mcp bridge
   * reconnects and replays its session) and API requests with 503; open undoes both (#2369).
   */
  setHandoverState(state: HandoverState): void;
  /**
   * Closes every checkout context (ending its DrBot turns and telling its subscribers), then the
   * listener. With `processExiting` the file watchers are left to the exit: closing one while its
   * tree is being deleted deadlocks Bun (#1235). Safe to call more than once.
   */
  stop(options?: { processExiting?: boolean }): Promise<void>;
}

export type StartCentralServer = (options: CentralServerOptions) => Promise<CentralServer>;
