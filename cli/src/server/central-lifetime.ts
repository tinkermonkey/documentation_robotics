/**
 * The central DR process's lifetime (issue 1279, `docs/design/USER_LEVEL_DR.md` section 7,
 * "Lifecycle and the registry"): how it starts, records itself, sweeps the per-project viewers it
 * replaces, ends when idle and removes its record.
 *
 * `dr serve` (commands/serve.ts) launches `serve-entry.ts`, which calls `runCentralProcess` with
 * the real server (`startCentralServer`). Everything the process touches is injected here, so the
 * tests run it against a fake server, a fake sweep and a fake clock.
 *
 * - **One process per farm.** It refuses to start while the farm's record names another live
 *   process, and checks again once it listens, so two starts racing each other leave one running.
 *   The exception is `supersedes`: after a CLI upgrade, `ensureCentralServer` starts a process on the
 *   installed CLI beside an older one that is in use. The new one takes the record, so every new
 *   caller finds it; the older one keeps serving its open tabs and stops once nothing is connected.
 * - **Port:** 8080, or the next free one (`--port` changes where the search starts). Recorded, so
 *   a stray process on 8080 can't block DR.
 * - **Record:** `servers/<farm-hash>.json` with its 0600 token file (server-record.ts), written
 *   once the server listens and removed when it stops. A crash leaves a record that
 *   `sweepServerRecords` clears on the next read.
 * - **Idle exit:** after `DR_VIEWER_IDLE_HOURS` (24; 0 means never) with no browser tab, no MCP
 *   session, no DrBot turn and no request other than `/health`. The per-project viewer's other
 *   exit, its project folder going away, does not apply: the central process serves every
 *   checkout of the farm, and a removed checkout closes its context instead (slice 2A).
 */

import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isPortFree } from "../commands/visualize.js";
import { loadFarm, ProjectRegistry, type FarmLocation } from "../core/project-registry.js";
import type { ServerRecord, ServerStartedWith } from "../core/checkout-types.js";
import { isProcessAlive } from "../utils/process-liveness.js";
import type {
  CentralActivity,
  CentralServer,
  CentralServerOptions,
  HandoverResult,
  StartCentralServer,
} from "./central-server-contract.js";
import { sweepPerProjectViewers, type PerProjectViewerSweep, type SweepPerProjectViewersOptions } from "./legacy-viewer-sweep.js";
import {
  findRunningServer,
  removeServerRecord,
  removeServerRecordSync,
  sweepServerRecords,
  writeServerRecord,
} from "./server-record.js";
import { viewerSetting } from "./viewer-settings.js";
import { canonicalProjectRoot } from "./viewer-registry.js";
import { describeRunningCodeDrift, type RunningCodeDrift } from "../utils/running-code.js";

/** For tests only: a module path whose `startCentralServer` serve-entry runs instead of the real server. */
export const SERVE_TEST_STARTER_ENV = "DR_SERVE_TEST_STARTER";

/** serve-entry's exit code when another process already serves the farm. */
export const EXIT_ALREADY_RUNNING = 3;

/** The port the central process tries first. */
export const DEFAULT_SERVE_PORT = 8080;

// ---------------------------------------------------------------------------------------------
// Idle exit
// ---------------------------------------------------------------------------------------------

/** A duration in words ("24 hours", "90 seconds"), as the exit reason says it. */
export function describeDuration(ms: number): string {
  const hours = ms / 3_600_000;
  if (hours >= 1) return `${Number(hours.toFixed(1))} hour${hours === 1 ? "" : "s"}`;
  const minutes = ms / 60_000;
  if (minutes >= 1) return `${Number(minutes.toFixed(1))} minute${minutes === 1 ? "" : "s"}`;
  return `${Number((ms / 1000).toFixed(1))} seconds`;
}

/** The idle limit in effect: `DR_VIEWER_IDLE_HOURS` (default 24) in ms; 0 means never. */
export function centralIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  return viewerSetting("idleHours", env) * 3_600_000;
}

/**
 * Why the process should end for idleness, or null. Idle means nothing is connected (no tab, no
 * MCP session, no DrBot turn) and nothing but `/health` came in for `idleMs`. A connection holds
 * the process however long it lasts; the limit runs from when the last one went.
 */
export function centralIdleReason(activity: CentralActivity, idleMs: number, now: number): string | null {
  if (!(idleMs > 0)) return null;
  if (activity.clients > 0 || activity.mcpSessions > 0 || activity.drBotTurns > 0) return null;
  if (now - activity.lastActivityAt < idleMs) return null;
  return (
    `no browser tab, MCP session or DrBot turn was connected and no request came in for ` +
    describeDuration(idleMs)
  );
}

/**
 * Why the central process should stop so it can be restarted on the installed CLI, or null (#1427).
 * Only when the CLI changed under it (`drift`) and nothing that a restart would cut is using it: no
 * browser tab (its token would change), no DrBot turn, no API request or MCP tool call being
 * answered (`requestsInFlight`), and no MCP client connected straight to `/mcp` (`dr mcp --http`,
 * `directMcpSessions`). Sessions of the `dr mcp` bridge don't hold it: it replays them on the new process.
 */
export function centralStaleReason(activity: CentralActivity, drift: RunningCodeDrift | null): string | null {
  if (!drift) return null;
  if (activity.clients > 0 || activity.drBotTurns > 0) return null;
  if ((activity.requestsInFlight ?? 0) > 0 || (activity.directMcpSessions ?? 0) > 0) return null;
  return (
    `${describeRunningCodeDrift(drift)}. No browser tab, DrBot turn or direct MCP client is connected and nothing ` +
    "is being answered, so it stops for a restart: the dr MCP server reconnects its sessions to a process running " +
    "the installed CLI"
  );
}

/** What a process that may not restart itself says, once, when the installed CLI changed under it. */
export function staleKeptNotice(drift: RunningCodeDrift): string {
  return (
    `${describeRunningCodeDrift(drift)}. It was started attached or with its own options, so it does not restart ` +
    "itself, and it refuses to write the model until it is restarted: dr serve --restart moves it onto the installed " +
    "CLI with the same options once nothing is in flight (attached to a terminal: Ctrl-C there, and start it again)"
  );
}

export interface CentralIdleOptions {
  activity: () => CentralActivity;
  /** Idle limit in ms. Absent or 0: never exit for idleness. */
  idleMs?: number;
  /**
   * How the CLI installed under the process changed since it started (a `RunningCodeWatch`'s check).
   * When given, each check also asks it, and the process ends for a restart once
   * `centralStaleReason` says so, whatever the idle limit.
   */
  staleCheck?: () => Promise<RunningCodeDrift | null>;
  /**
   * False: a process that must not restart itself (attached, isolated or started with options a
   * restart would lose). It keeps running and calls `onStaleKept` once instead.
   */
  restartWhenStale?: boolean;
  /** Called once, when the CLI changed and the process may not restart itself. */
  onStaleKept?: (drift: RunningCodeDrift) => void;
  /** Called once, with the reason in words, when the process should end. */
  onExit: (reason: string) => void;
  /** How often to check (default: DR_VIEWER_LIFETIME_CHECK_MS, 30s). */
  intervalMs?: number;
  now?: () => number;
}

export interface CentralIdleWatch {
  /** Runs one idle check now; returns the reason to exit, or null. */
  check(): string | null;
  /** Runs one stale check now; returns the reason to restart, or null (null too without `staleCheck`). */
  checkStale(): Promise<string | null>;
  stop(): void;
}

/**
 * Watches the central process's activity and says when it has been idle for its limit, or when the
 * installed CLI changed under it and a restart cuts nothing.
 */
export function watchCentralIdle(options: CentralIdleOptions): CentralIdleWatch {
  const now = options.now ?? Date.now;
  const idleMs = options.idleMs ?? 0;
  const check = () => centralIdleReason(options.activity(), idleMs, now());
  const checkStale = async (): Promise<string | null> => {
    if (!options.staleCheck) return null;
    const drift = await options.staleCheck().catch(() => null);
    // Asked after the drift is read: what is connected now is what a restart would cut.
    return centralStaleReason(options.activity(), drift);
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  let checkingStale = false;
  let staleKept = false;
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  const exit = (reason: string) => {
    if (!timer) return;
    stop();
    options.onExit(reason);
  };
  const staleCheck = options.staleCheck;
  if (idleMs > 0 || staleCheck) {
    timer = setInterval(() => {
      const reason = check();
      if (reason !== null) return exit(reason);
      if (!staleCheck || checkingStale || staleKept) return;
      checkingStale = true;
      void staleCheck()
        .catch(() => null)
        .then((drift) => {
          checkingStale = false;
          if (!drift || !timer) return;
          if (options.restartWhenStale === false) {
            staleKept = true;
            options.onStaleKept?.(drift);
            return;
          }
          // What is connected is read here, in the same turn as the exit: a request that came in
          // while the drift was read holds the process, and is never cut and replayed.
          const stale = centralStaleReason(options.activity(), drift);
          if (stale !== null) exit(stale);
        });
    }, options.intervalMs ?? viewerSetting("lifetimeCheckMs"));
    timer.unref?.();
  }
  return { check, checkStale, stop };
}

// ---------------------------------------------------------------------------------------------
// What the process lives by
// ---------------------------------------------------------------------------------------------

export interface StateDirWatchOptions {
  /** The state directory the process keeps its record and token in: once it is gone, the process stops. */
  stateDir?: string;
  /** The `dr serve --foreground` process an attached process runs under: once it is gone, the process stops. */
  launcherPid?: number;
  /** Called once, with the reason in words. */
  onGone: (reason: string) => void;
  isAlive?: (pid: number) => boolean;
  exists?: (path: string) => boolean;
  /** How often to look (default: DR_VIEWER_LIFETIME_CHECK_MS, 30s). */
  intervalMs?: number;
}

export interface StateDirWatch {
  /** Why the process should stop now, or null. */
  check(): string | null;
  stop(): void;
}

/**
 * Stops a process whose reason to run is gone (#2350): its state directory was removed (an e2e run
 * deleted its temporary one, so no caller can find its record or token again), or the terminal
 * process it runs attached under died without passing a signal on. Neither given: watches nothing.
 */
export function watchStateDir(options: StateDirWatchOptions): StateDirWatch {
  const isAlive = options.isAlive ?? isProcessAlive;
  const exists = options.exists ?? existsSync;
  const check = (): string | null => {
    if (options.stateDir && !exists(options.stateDir)) {
      return `its state directory ${options.stateDir} was removed, so no caller can find its record or token`;
    }
    if (options.launcherPid !== undefined && !isAlive(options.launcherPid)) {
      return `the dr serve --foreground process it ran under (pid ${options.launcherPid}) is gone`;
    }
    return null;
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  if (options.stateDir || options.launcherPid !== undefined) {
    timer = setInterval(() => {
      const reason = check();
      if (reason === null) return;
      stop();
      options.onGone(reason);
    }, options.intervalMs ?? viewerSetting("lifetimeCheckMs"));
    timer.unref?.();
  }
  return { check, stop };
}

// ---------------------------------------------------------------------------------------------
// Port and token
// ---------------------------------------------------------------------------------------------

/** The first free port from `start` (default 8080). */
export async function chooseServePort(
  start: number = DEFAULT_SERVE_PORT,
  isFree: (port: number) => Promise<boolean> = isPortFree
): Promise<number> {
  if (!Number.isInteger(start) || start < 1 || start > 65535) {
    throw new Error(`Invalid port number: ${start}. Port must be between 1 and 65535.`);
  }
  for (let port = start; port <= 65535; port++) {
    if (await isFree(port)) return port;
  }
  throw new Error(`No free port from ${start} up.`);
}

/** `port` itself when it is free; otherwise an error saying it is taken (no search). */
export async function exactServePort(
  port: number,
  isFree: (port: number) => Promise<boolean> = isPortFree
): Promise<number> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port number: ${port}. Port must be between 1 and 65535.`);
  }
  if (!(await isFree(port))) throw new Error(`Port ${port} is in use; an isolated DR process listens on the port it is given.`);
  return port;
}

/**
 * The real paths of the farm's projects and their checkouts: a per-project viewer is this farm's
 * when its project root is in one of them. A project whose checkouts can't be listed counts its
 * repository folder alone.
 */
export async function farmFolders(registry: ProjectRegistry): Promise<string[]> {
  const folders = new Set<string>();
  for (const project of registry.farmManifest.getAllProjects()) {
    folders.add(canonicalProjectRoot(registry.repositoryPath(project)));
    try {
      for (const checkout of await registry.checkouts(project.name)) folders.add(checkout.path);
    } catch {
      // Not a git repository any more, or gone: its repository folder stands for it.
    }
  }
  return [...folders];
}

/** A new token for the process: 32 random bytes, URL-safe. */
export function createServerToken(): string {
  return randomBytes(32).toString("base64url");
}

// ---------------------------------------------------------------------------------------------
// Handover to a new process (dr serve --restart)
// ---------------------------------------------------------------------------------------------

/** How long `dr serve --restart` lets a process wait for a quiet moment by default. */
export const DEFAULT_HANDOVER_WAIT_MS = 5 * 60_000;

export interface HandOverOptions {
  server: Pick<CentralServer, "activity" | "setHandoverState">;
  /** The longest to wait for a quiet moment, ms. */
  waitMs: number;
  pid: number;
  port: number;
  cliVersion: string;
  /**
   * Gives up the farm's record (and token file), so callers wait for the next process instead of finding
   * this one. Called in the same turn as the process closes to new work: it must not await. False when
   * the record names another process (one superseded this one meanwhile): then nothing is handed over.
   */
  removeRecord: () => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How often to look for a quiet moment (default 100 ms). */
  pollMs?: number;
}

/**
 * The central process's side of `dr serve --restart` (#2369). It stops taking new DrBot turns, then
 * waits for a quiet moment: no API request, MCP tool call or DrBot turn in flight. In the same turn
 * as it sees one it closes to new work (MCP requests get 404, so the dr mcp bridge reconnects and
 * replays its session on the next process; API requests 503), then gives up its record. Nothing in
 * flight is ever cut: a quiet moment is one with nothing to cut. When none comes within `waitMs`
 * it opens again and serves on, and says what was still running.
 */
export async function handOverCentralProcess(options: HandOverOptions): Promise<HandoverResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollMs = options.pollMs ?? 100;
  const { server } = options;
  const started = now();
  const first = server.activity();
  const inFlight = (activity: CentralActivity) => ({ requests: activity.requestsInFlight ?? 0, drBotTurns: activity.drBotTurns });
  const base = { pid: options.pid, port: options.port, cliVersion: options.cliVersion, waitedFor: inFlight(first) };
  server.setHandoverState("draining");
  for (;;) {
    const activity = server.activity();
    const busy = inFlight(activity);
    if (busy.requests === 0 && busy.drBotTurns === 0) {
      // Closed, and the record given up, in the same turn as the check: nothing can start between them,
      // and no caller finds the record of a process that refuses it.
      server.setHandoverState("closed");
      if (!options.removeRecord()) {
        // Another process took the farm's record meanwhile: what is open here still needs this one.
        server.setHandoverState("open");
        return {
          ...base,
          handedOver: false,
          waitedMs: now() - started,
          reconnecting: { tabs: activity.clients, mcpSessions: activity.mcpSessions },
          refused: "another process took this farm's record while this one waited, so this one serves on what is open on it",
        };
      }
      break;
    }
    if (now() - started >= options.waitMs) {
      server.setHandoverState("open");
      return {
        ...base,
        handedOver: false,
        waitedMs: now() - started,
        reconnecting: { tabs: activity.clients, mcpSessions: activity.mcpSessions },
        busy,
      };
    }
    await sleep(pollMs);
  }
  const after = server.activity();
  return {
    ...base,
    handedOver: true,
    waitedMs: now() - started,
    reconnecting: { tabs: after.clients, mcpSessions: after.mcpSessions },
  };
}

// ---------------------------------------------------------------------------------------------
// The process
// ---------------------------------------------------------------------------------------------

/** Another live process already serves the farm. */
export class CentralProcessRunningError extends Error {
  constructor(readonly record: ServerRecord) {
    super(
      `A DR process already serves this farm (${record.farmRoot}): pid ${record.pid}, ` +
        `http://127.0.0.1:${record.port}/. Use it; dr serve --restart moves it onto this CLI without dropping what other sessions are doing`
    );
    this.name = "CentralProcessRunningError";
  }
}

export interface RunCentralProcessOptions {
  farm: FarmLocation;
  /** The server to run: `startCentralServer` in production, a fake in tests. */
  startServer: StartCentralServer;
  /** Where the port search starts (default 8080). */
  port?: number;
  /** Listen on `port` itself, or fail: no search (an isolated process for a test suite, #1376). */
  exactPort?: boolean;
  /**
   * The pid of an older process of this farm that this one takes the record over from, leaving it
   * running: `ensureCentralServer` starts one beside an older process that is in use after an
   * upgrade (#2181). Any other live process of the farm still refuses the start.
   */
  supersedes?: number;
  /** Sweep the per-project viewers this farm's projects left running (default true; false: `--no-sweep`). */
  sweep?: boolean;
  /** The process that started this one (`dr serve`), recorded and left alone by the sweep. */
  launcherPid?: number;
  cliVersion: string;
  /** Passed through to the server. */
  serverOptions?: Pick<CentralServerOptions, "pool" | "viewerPath" | "withChangesets" | "withDanger">;
  /** Called once when the process has been idle for its limit, or should restart on the installed CLI. */
  onIdleExit?: (reason: string) => void;
  /** How the installed CLI changed since the start (`watchRunningCode`); serve-entry passes it, tests a fake. */
  staleCheck?: () => Promise<RunningCodeDrift | null>;
  /** False: never restart itself for a CLI change (see CentralIdleOptions.restartWhenStale); it says so in its log. */
  restartWhenStale?: boolean;
  /** Lines to log (default: console.log). */
  log?: (line: string) => void;
  /**
   * What the process lives by beyond idleness (#2350): its state directory (an isolated process) and
   * the `dr serve --foreground` process it runs attached under. Once either is gone it stops (onIdleExit).
   */
  lifeline?: { stateDir?: string; launcherPid?: number };
  /** How it was started, recorded so `dr serve --restart` can repeat it (#2369); absent or empty: by default. */
  startedWith?: ServerStartedWith;
  /** How long after answering a handover the process stops (default 250 ms: the answer is sent first). */
  handoverExitDelayMs?: number;

  // Injected for tests.
  env?: NodeJS.ProcessEnv;
  pid?: number;
  isAlive?: (pid: number) => boolean;
  isPortFree?: (port: number) => Promise<boolean>;
  openRegistry?: (farm: FarmLocation) => Promise<ProjectRegistry>;
  sweepViewers?: (options: SweepPerProjectViewersOptions) => Promise<PerProjectViewerSweep>;
  /** Idle limit in ms (default: `centralIdleMs(env)`). */
  idleMs?: number;
  idleCheckMs?: number;
  now?: () => number;
  token?: string;
  serverId?: string;
}

export interface CentralProcess {
  record: ServerRecord;
  server: CentralServer;
  serverId: string;
  /** What the start-up sweep stopped and kept; null when it failed (the failure is logged). */
  sweep: PerProjectViewerSweep | null;
  idle: CentralIdleWatch;
  /**
   * Stops the server and removes this process's record. Safe to call more than once. Pass
   * `processExiting` when process.exit follows: the file watchers are left to the exit (#1235).
   */
  stop(options?: { processExiting?: boolean }): Promise<void>;
}

async function defaultOpenRegistry(farm: FarmLocation): Promise<ProjectRegistry> {
  return ProjectRegistry.fromManifest(farm, await loadFarm(farm, { create: false }));
}

/** Lines describing a start-up sweep, for the process's log. */
export function describeViewerSweep(sweep: PerProjectViewerSweep): string[] {
  const lines: string[] = [];
  const where = (root: string | null, port: number | null) => `${root ?? "(unknown project)"}${port ? ` on port ${port}` : ""}`;
  lines.push(
    `Per-project viewers: stopped ${sweep.stopped.length}, kept ${sweep.kept.length}.`
  );
  for (const { viewer, outcome } of sweep.stopped) {
    lines.push(`  stopped (${outcome}): ${where(viewer.projectRoot, viewer.port)}, pid ${viewer.serverPid ?? viewer.pid}`);
  }
  for (const { viewer, reason } of sweep.kept) {
    const pids = [viewer.pid, viewer.serverPid].filter((pid): pid is number => pid !== null).join(", ");
    lines.push(`  kept (${reason}): ${where(viewer.projectRoot, viewer.port)}, pids ${pids || "unknown"}`);
  }
  for (const caveat of sweep.caveats) lines.push(`  note: ${caveat}`);
  return lines;
}

/**
 * Starts the central process for `farm`: refuses when another live process serves it, picks the
 * port, creates the token, starts the server, writes the record and its token file, sweeps the
 * per-project viewers it replaces and starts the idle watch.
 */
export async function runCentralProcess(options: RunCentralProcessOptions): Promise<CentralProcess> {
  const env = options.env ?? process.env;
  const pid = options.pid ?? process.pid;
  const isAlive = options.isAlive ?? isProcessAlive;
  const log = options.log ?? ((line: string) => console.log(line));
  const farmRoot = options.farm.root;

  const otherProcess = async (): Promise<ServerRecord | null> => {
    const running = await findRunningServer(farmRoot, { env, isAlive });
    return running && running.record.pid !== pid && running.record.pid !== options.supersedes ? running.record : null;
  };

  // Clear what gone processes left, then refuse if one is still serving this farm.
  await sweepServerRecords({ env, isAlive });
  const before = await otherProcess();
  if (before) throw new CentralProcessRunningError(before);

  const port = options.exactPort
    ? await exactServePort(options.port ?? DEFAULT_SERVE_PORT, options.isPortFree)
    : await chooseServePort(options.port ?? DEFAULT_SERVE_PORT, options.isPortFree);
  const token = options.token ?? createServerToken();
  const serverId = options.serverId ?? randomUUID();
  const registry = await (options.openRegistry ?? defaultOpenRegistry)(options.farm);

  // The handover answers once the server and its record exist (#2369): before that, there is nothing to hand over.
  let handover: ((request: { waitMs: number }) => Promise<HandoverResult>) | undefined;
  const server = await options.startServer({
    ...options.serverOptions,
    farm: options.farm,
    registry,
    port,
    token,
    serverId,
    ...(options.launcherPid !== undefined ? { launcherPid: options.launcherPid } : {}),
    onHandover: (request) => {
      if (!handover) return Promise.reject(new Error("The DR process is still starting: try again in a moment"));
      return handover(request);
    },
  });

  // Another start may have won the race while this one was starting: the first record stands.
  const raced = await otherProcess();
  if (raced) {
    await server.stop();
    throw new CentralProcessRunningError(raced);
  }

  const record = await writeServerRecord(
    {
      farmRoot,
      pid,
      port: server.port,
      cliVersion: options.cliVersion,
      startedAt: new Date((options.now ?? Date.now)()).toISOString(),
      ...(options.launcherPid !== undefined ? { launcherPid: options.launcherPid } : {}),
      ...(options.restartWhenStale === false ? { restartsWhenStale: false as const } : {}),
      ...(options.startedWith && Object.keys(options.startedWith).length > 0 ? { startedWith: options.startedWith } : {}),
    },
    token,
    env
  );
  log(`[serve] Serving ${record.farmRoot} on http://127.0.0.1:${record.port}/ (pid ${pid})`);
  if (options.supersedes !== undefined) {
    log(`[serve] Took the farm over from pid ${options.supersedes}, which keeps serving what is open on it and stops once nothing is.`);
  }

  let stopping: Promise<void> | null = null;
  const stop = (stopOptions: { processExiting?: boolean } = {}): Promise<void> => {
    // A later call that says the process is exiting reaches the server even when a stop is under way.
    if (stopping && stopOptions.processExiting) void server.stop(stopOptions);
    stopping ??= (async () => {
      idle.stop();
      lifeline.stop();
      try {
        await server.stop(stopOptions);
      } finally {
        await removeServerRecord(farmRoot, { env, pid });
      }
    })();
    return stopping;
  };

  let handing: Promise<HandoverResult> | null = null;
  const idle = watchCentralIdle({
    activity: () => server.activity(),
    idleMs: options.idleMs ?? centralIdleMs(env),
    ...(options.staleCheck ? { staleCheck: options.staleCheck } : {}),
    restartWhenStale: options.restartWhenStale ?? true,
    onStaleKept: (drift) => log(`[serve] ${staleKeptNotice(drift)}.`),
    intervalMs: options.idleCheckMs,
    now: options.now,
    onExit: (reason) => {
      if (handing) {
        // A handover is draining: it ends the process itself, and one that serves on stops now.
        void handing.then((result) => {
          if (result.handedOver) return;
          log(`[serve] Stopping: ${reason}`);
          options.onIdleExit?.(reason);
        });
        return;
      }
      log(`[serve] Stopping: ${reason}`);
      options.onIdleExit?.(reason);
    },
  });

  const lifeline = watchStateDir({
    ...(options.lifeline ?? {}),
    ...(options.isAlive ? { isAlive: options.isAlive } : {}),
    intervalMs: options.idleCheckMs,
    onGone: (reason) => {
      log(`[serve] Stopping: ${reason}`);
      options.onIdleExit?.(reason);
    },
  });

  handover = async (request) => {
    const refuse = (refused: string): HandoverResult => {
      const activity = server.activity();
      return {
        handedOver: false,
        pid,
        port: server.port,
        cliVersion: options.cliVersion,
        waitedFor: { requests: activity.requestsInFlight ?? 0, drBotTurns: activity.drBotTurns },
        waitedMs: 0,
        reconnecting: { tabs: activity.clients, mcpSessions: activity.mcpSessions },
        refused,
      };
    };
    if (stopping) return refuse("the process is stopping");
    if (handing) return refuse("another handover is under way");
    log(`[serve] Handing over to a new process: waiting up to ${describeDuration(request.waitMs)} for nothing to be in flight.`);
    handing = handOverCentralProcess({
      server,
      waitMs: request.waitMs,
      pid,
      port: server.port,
      cliVersion: options.cliVersion,
      removeRecord: () => removeServerRecordSync(farmRoot, { env, pid }),
      ...(options.now ? { now: options.now } : {}),
    });
    try {
      const result = await handing;
      if (!result.handedOver) {
        log(
          `[serve] Not handed over: after ${describeDuration(result.waitedMs)}, ${result.busy?.requests ?? 0} request(s) and ` +
            `${result.busy?.drBotTurns ?? 0} DrBot turn(s) were still running. Serving on.`
        );
        return result;
      }
      idle.stop();
      lifeline.stop();
      const reason =
        `handed over to a new process (dr serve --restart): waited ${describeDuration(result.waitedMs)} for ` +
        `${result.waitedFor.requests} request(s) and ${result.waitedFor.drBotTurns} DrBot turn(s); ` +
        `${result.reconnecting.tabs} tab(s) and ${result.reconnecting.mcpSessions} MCP session(s) reconnect to it`;
      // The answer goes out first; then the process stops, and the port is free for the next one.
      setTimeout(() => {
        log(`[serve] Stopping: ${reason}`);
        options.onIdleExit?.(reason);
      }, options.handoverExitDelayMs ?? 250).unref?.();
      return result;
    } finally {
      handing = null;
    }
  };

  // The per-project viewers this process replaces: only its own farm's (#1369). Never this process
  // or its launcher.
  let sweep: PerProjectViewerSweep | null = null;
  if (options.sweep === false) {
    log("[serve] Per-project viewers: not swept (--no-sweep, or an isolated process).");
  } else {
    try {
      const excludePids = [pid, options.launcherPid].filter((p): p is number => typeof p === "number");
      // Folders it can't list leave nothing in the farm to sweep: a viewer is stopped only when known to be this farm's.
      const farmRoots = await farmFolders(registry).catch(() => [] as string[]);
      sweep = await (options.sweepViewers ?? sweepPerProjectViewers)({ excludePids, farmRoots });
      for (const line of describeViewerSweep(sweep)) log(`[serve] ${line}`);
    } catch (error) {
      log(`[serve] The sweep of per-project viewers failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { record, server, serverId, sweep, idle, stop };
}
