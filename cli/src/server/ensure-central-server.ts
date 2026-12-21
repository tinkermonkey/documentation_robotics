/**
 * `ensureCentralServer` (issue 1279, slice 3A; `docs/design/USER_LEVEL_DR.md` section 7): the
 * central DR process for the farm in use, started when there is none.
 *
 * - It finds the farm's live process from its server record (`findRunningServer`).
 * - Otherwise it starts `dr serve` detached, under the starting marker
 *   (`servers/<farm-hash>.starting`, created exclusively): concurrent callers find the marker and
 *   wait for that one start instead of starting their own.
 * - A process older than this CLI is replaced when no browser tab, MCP session or DrBot turn uses
 *   it. When one does, a process on this CLI is started beside it and returned (`supersedeOlderProcess`):
 *   it takes the farm's record, so every new caller finds it, and the older one keeps serving what is
 *   open on it until that goes away (#2181). Only when that start fails is the older one returned as it
 *   is, with a notice saying why. One started attached or with its own options (`restartsWhenStale: false`
 *   on its record) is never superseded or stopped, in use or idle: it would be hidden from `dr serve --status` and `--stop`, so it is
 *   returned as it is, with a notice that says so (#2234).
 * - A running process is returned once it answers `/health`. One that doesn't is returned with a
 *   notice naming its log, never reported as still starting (#1282).
 *
 * (`application.applicationfunction.ensure-central-server`, `data-store.collection.server-starting-marker`)
 */

import { open, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ServerRecord } from "../core/checkout-types.js";
import { resolveFarm, type FarmLocation } from "../core/project-registry.js";
import { SESSION_ENV_KEYS } from "../core/session-env.js";
import { describeEntryExit, fetchCentralHealth, serveLogPath, spawnServeEntry, type SpawnEntryOptions, type SpawnedEntry } from "../commands/serve.js";
import { getCliVersion } from "../utils/spec-version.js";
import { isProcessAlive } from "../utils/process-liveness.js";
import { EXIT_ALREADY_RUNNING } from "./central-lifetime.js";
import type {
  CentralStartOptions,
  EnsureCentralServer,
  EnsureCentralServerOptions,
  EnsuredCentralServer,
} from "./central-mcp-contract.js";
import { MCP_ROOT_PATH_ENV } from "./central-mcp-contract.js";
import type { CentralHealth } from "./central-server-contract.js";
import {
  ensureServerRecordDir,
  farmHash,
  findRunningServer,
  removeServerRecord,
  serverRecordDir,
  type RunningServer,
} from "./server-record.js";

/** Everything ensureCentralServer touches outside itself, injected for tests. */
export interface EnsureCentralServerDeps {
  resolveFarm: (options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<FarmLocation>;
  findRunningServer: (farmRoot: string, options: { env: NodeJS.ProcessEnv }) => Promise<RunningServer | null>;
  removeServerRecord: (farmRoot: string, options: { env: NodeJS.ProcessEnv; pid: number }) => Promise<boolean>;
  fetchHealth: (record: ServerRecord, token: string | null) => Promise<CentralHealth | null>;
  /** Starts `dr serve`'s process detached (serve-entry). */
  spawnEntry: (options: SpawnEntryOptions) => SpawnedEntry;
  logPath: (farmRoot: string, env: NodeJS.ProcessEnv) => Promise<string>;
  isAlive: (pid: number) => boolean;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** This CLI's version: a process recording an older one is replaced when idle. */
  cliVersion: string;
  startTimeoutMs: number;
  stopTimeoutMs: number;
  pollMs: number;
}

function defaultDeps(): EnsureCentralServerDeps {
  return {
    resolveFarm: (options) => resolveFarm(options),
    findRunningServer: (farmRoot, options) => findRunningServer(farmRoot, options),
    removeServerRecord: (farmRoot, options) => removeServerRecord(farmRoot, options),
    fetchHealth: fetchCentralHealth,
    spawnEntry: spawnServeEntry,
    logPath: serveLogPath,
    isAlive: isProcessAlive,
    kill: (pid, signal) => process.kill(pid, signal),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
    cliVersion: getCliVersion(),
    startTimeoutMs: 30_000,
    stopTimeoutMs: 10_000,
    pollMs: 100,
  };
}

/** Path of the farm's starting marker, beside its server record. */
export function serverStartingPath(farmRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(serverRecordDir(env), `${farmHash(farmRoot)}.starting`);
}

/** What the starting marker holds: who is starting the process, and since when. */
export interface ServerStarting {
  pid: number;
  startedAt: number;
}

/**
 * -1, 0 or 1 as version `a` is older than, the same as or newer than `b` (numeric dot parts; a
 * pre-release is older than its release; anything unparsable compares equal, so it is never
 * replaced on a guess).
 */
export function compareCliVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const match = /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?/.exec(v.trim());
    return match ? { parts: match[1].split(".").map(Number), pre: match[2] } : null;
  };
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return 0;
  for (let i = 0; i < Math.max(x.parts.length, y.parts.length); i++) {
    const d = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (x.pre && !y.pre) return -1;
  if (!x.pre && y.pre) return 1;
  if (x.pre && y.pre && x.pre !== y.pre) return x.pre < y.pre ? -1 : 1;
  return 0;
}

/** The environment the central process starts with: the caller's, without what describes one session. */
export function centralProcessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env };
  // A bridge DrBot started carries its chat's limits and checkout: those are its session's, sent
  // with it, never the shared process's.
  delete clean[MCP_ROOT_PATH_ENV];
  for (const key of SESSION_ENV_KEYS) delete clean[key];
  return clean;
}

function describeUse(health: CentralHealth): string {
  const parts: string[] = [];
  const count = (n: number | undefined, one: string, many: string) => {
    if (n && n > 0) parts.push(`${n} ${n === 1 ? one : many}`);
  };
  count(health.clients, "browser tab", "browser tabs");
  count(health.mcpSessions, "MCP session", "MCP sessions");
  count(health.drBotTurns, "DrBot turn", "DrBot turns");
  return parts.join(", ");
}

/** An ensureCentralServer with its dependencies replaced (tests). */
export function createEnsureCentralServer(overrides: Partial<EnsureCentralServerDeps> = {}): EnsureCentralServer {
  return (options = {}) => ensureWith(options, { ...defaultDeps(), ...overrides });
}

/** Finds or starts the central process for the farm in use. (`EnsureCentralServer` in central-mcp-contract.ts) */
export const ensureCentralServer: EnsureCentralServer = (options) => ensureWith(options ?? {}, defaultDeps());

async function ensureWith(options: EnsureCentralServerOptions, deps: EnsureCentralServerDeps): Promise<EnsuredCentralServer> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const startTimeoutMs = options.startTimeoutMs ?? deps.startTimeoutMs;
  const farm = await deps.resolveFarm({ cwd, env });
  const deadline = deps.now() + startTimeoutMs * 2;
  // The CLI a running process is held to: the caller's own, unless it names the one installed now.
  const cliVersion = options.cliVersion ?? deps.cliVersion;

  let replaced = false;
  for (;;) {
    const running = await deps.findRunningServer(farm.root, { env });
    if (running) {
      if (!running.token) {
        throw new Error(
          `The DR process for ${farm.root} (pid ${running.record.pid}) has no readable token file (${running.record.tokenPath}). Stop it with "dr serve --stop".`
        );
      }
      if (compareCliVersions(running.record.cliVersion, cliVersion) >= 0) {
        const silent = await notAnsweringNotice(farm, running.record, running.token, env, deps);
        return { record: running.record, token: running.token, started: replaced, ...(silent ? { notice: silent } : {}) };
      }
      // One missed answer is not an idle process: ask as often as notAnsweringNotice does before stopping it.
      let health = null;
      for (let attempt = 0; attempt < HEALTH_ATTEMPTS && !health; attempt++) {
        if (attempt > 0) await deps.sleep(deps.pollMs);
        health = await deps.fetchHealth(running.record, running.token);
      }
      const inUse = health ? describeUse(health) : "";
      // Started attached or with its own options, it never stops itself, and a newer process taking the
      // record would hide it from `dr serve --status` and `--stop`: leave it alone, in use or idle (#2234).
      if (running.record.restartsWhenStale === false) {
        return {
          record: running.record,
          token: running.token,
          started: false,
          notice:
            `The DR process for ${farm.root} (pid ${running.record.pid}) runs CLI ${running.record.cliVersion}, ` +
            `older than this CLI (${cliVersion}), and is ${inUse ? `in use (${inUse})` : "idle"}. ` +
            "It was started attached (dr serve --foreground) or with its own options, so it never stops itself and no process " +
            "on this CLI was started beside it: that one would hide it from `dr serve --status` and `dr serve --stop`. " +
            (running.record.startedWith?.foreground
              ? "Once it is not needed, Ctrl-C it in its terminal, and the next dr MCP session starts a process on this CLI."
              : health?.handover
                ? "dr serve --restart moves it onto this CLI with the same options, without cutting what uses it."
                : "It can't hand over (CLI 0.22.0 or earlier): once it is not needed, stop it (dr serve --stop, or Ctrl-C in its " +
                  "terminal), and the next dr MCP session starts a process on this CLI."),
        };
      }
      if (inUse) {
        const kept =
          `The DR process for ${farm.root} (pid ${running.record.pid}) runs CLI ${running.record.cliVersion}, ` +
          `older than this CLI (${cliVersion}), and is in use (${inUse}). `;
        const marker = await claimStartingMarker(farm.root, env, deps);
        if (!marker) {
          // Someone else is starting its replacement: wait for its record, and keep this one when it doesn't come.
          if (deps.now() > deadline) {
            return {
              record: running.record,
              token: running.token,
              started: false,
              notice: kept + "A process on this CLI was still being started by another caller, so it was kept for now.",
            };
          }
          await deps.sleep(deps.pollMs);
          continue;
        }
        try {
          // The record may have changed hands between the lookup and the claim.
          const current = await deps.findRunningServer(farm.root, { env });
          if (!current || current.record.pid !== running.record.pid) continue;
          try {
            const next = await supersedeOlderProcess(farm, cwd, env, startTimeoutMs, deps, options.start ?? {}, running.record);
            return {
              record: next.found.record,
              token: next.found.token!,
              started: next.ours,
              notice:
                kept +
                `A process on CLI ${cliVersion} (pid ${next.found.record.pid}) answers new calls; the older one keeps serving ` +
                "what is open on it and stops once nothing is.",
            };
          } catch (error) {
            return {
              record: running.record,
              token: running.token,
              started: false,
              notice:
                kept +
                `It was kept, because a process on this CLI did not start beside it (${error instanceof Error ? error.message : String(error)}). ` +
                `"dr serve --restart" moves it onto this CLI once nothing is in flight, without cutting what uses it.`,
            };
          }
        } finally {
          await marker.release();
        }
      }
      await stopProcess(farm, running.record, env, deps);
      replaced = true;
      continue;
    }

    const marker = await claimStartingMarker(farm.root, env, deps);
    if (!marker) {
      // Someone else is starting it: wait for its record (or for its marker to go away).
      if (deps.now() > deadline) throw await startTimeout(farm, env, deps);
      await deps.sleep(deps.pollMs);
      continue;
    }
    try {
      // A process may have recorded itself between the lookup and the claim.
      const raced = await deps.findRunningServer(farm.root, { env });
      if (raced) continue;
      const started = await startProcess(farm, cwd, env, startTimeoutMs, deps, options.start ?? {});
      // Another start can win the race (its process answered): then this call's options were not applied.
      return { record: started.found.record, token: started.found.token!, started: started.ours };
    } finally {
      await marker.release();
    }
  }
}

/** The error for a wait on another caller's start that took too long, naming the process's log. */
async function startTimeout(farm: FarmLocation, env: NodeJS.ProcessEnv, deps: EnsureCentralServerDeps): Promise<Error> {
  const log = await deps.logPath(farm.root, env).catch(() => null);
  return new Error(`Timed out waiting for another caller to start the DR process for ${farm.root}.` + (log ? ` Its log: ${log}.` : ""));
}

/** How many times a recorded process is asked for /health before it is reported as not answering. */
const HEALTH_ATTEMPTS = 3;

/**
 * Null when the recorded process answers `/health`; otherwise a notice naming it and its log (#1282).
 * Its record is written only once it listens, so one that doesn't answer is busy or hung, not
 * starting: the link it gets may not load until it answers.
 */
async function notAnsweringNotice(
  farm: FarmLocation,
  record: ServerRecord,
  token: string,
  env: NodeJS.ProcessEnv,
  deps: EnsureCentralServerDeps
): Promise<string | null> {
  for (let attempt = 0; attempt < HEALTH_ATTEMPTS; attempt++) {
    if (attempt > 0) await deps.sleep(deps.pollMs * 5);
    if (await deps.fetchHealth(record, token)) return null;
  }
  const log = await deps.logPath(farm.root, env).catch(() => null);
  return (
    `The DR process for ${farm.root} (pid ${record.pid}, port ${record.port}) is running but did not answer ` +
    `/health: it is busy or hung, so its link may not load until it answers.` +
    (log ? ` Its log: ${log}.` : "") +
    ` dr serve --status checks it again; dr serve --stop stops it.`
  );
}

/**
 * Takes the starting marker, or returns null while a live caller holds it. A dead or stale holder's
 * marker is removed. `dr serve --restart` holds it across a handover, so a bridge that reconnects
 * meanwhile waits for the next process instead of starting one of its own (#2369).
 */
/** The starting marker, held: released when done, refreshed by a holder that holds it long (#2369). */
export interface StartingMarker {
  release: () => Promise<void>;
  /** Stamps the marker again; false when it is no longer this holder's. */
  refresh: () => Promise<boolean>;
}

export async function claimStartingMarker(
  farmRoot: string,
  env: NodeJS.ProcessEnv,
  deps: Pick<EnsureCentralServerDeps, "now" | "isAlive" | "startTimeoutMs">
): Promise<StartingMarker | null> {
  await ensureServerRecordDir(env);
  const path = serverStartingPath(farmRoot, env);
  let mine: ServerStarting = { pid: process.pid, startedAt: deps.now() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(path, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify(mine) + "\n");
      } finally {
        await handle.close();
      }
      const ours = (held: ServerStarting | null) => held !== null && held.pid === mine.pid && held.startedAt === mine.startedAt;
      return {
        release: async () => {
          const held = await readStarting(path);
          if (!held || ours(held)) await unlink(path).catch(() => {});
        },
        refresh: async () => {
          // Still ours: stamped again, so a holder that waits longer than the stale window keeps it.
          if (!ours(await readStarting(path))) return false;
          const next: ServerStarting = { pid: mine.pid, startedAt: deps.now() };
          await writeFile(path, JSON.stringify(next) + "\n", { mode: 0o600 });
          mine = next;
          return true;
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const held = await readStarting(path);
    const stale =
      held === null
        ? attempt > 0 // unreadable twice in a row: a writer that died mid-write
        : !deps.isAlive(held.pid) || deps.now() - held.startedAt > deps.startTimeoutMs * 2;
    if (!stale) return null;
    await unlink(path).catch(() => {});
  }
  return null;
}

async function readStarting(path: string): Promise<ServerStarting | null> {
  try {
    const data = JSON.parse(await readFile(path, "utf8")) as Partial<ServerStarting>;
    if (Number.isInteger(data.pid) && typeof data.startedAt === "number") return data as ServerStarting;
  } catch {
    // Missing, or half written.
  }
  return null;
}

async function startProcess(
  farm: FarmLocation,
  cwd: string,
  env: NodeJS.ProcessEnv,
  startTimeoutMs: number,
  deps: EnsureCentralServerDeps,
  start: CentralStartOptions,
  supersedes?: number
): Promise<{ found: RunningServer; ours: boolean }> {
  const logPath = await deps.logPath(farm.root, env);
  const entry = deps.spawnEntry({
    farm,
    ...start,
    foreground: false,
    env: centralProcessEnv(env),
    cwd,
    logPath,
    ...(supersedes !== undefined ? { supersedes } : {}),
  });
  let exitCode: number | null | undefined;
  void entry.exited.then((code) => (exitCode = code));
  const deadline = deps.now() + startTimeoutMs;
  for (;;) {
    const found = await deps.findRunningServer(farm.root, { env });
    if (found && found.token && (found.record.pid === entry.pid || exitCode === EXIT_ALREADY_RUNNING)) {
      return { found, ours: found.record.pid === entry.pid };
    }
    if (exitCode !== undefined && exitCode !== EXIT_ALREADY_RUNNING) {
      throw new Error(`The DR process did not start: it ${describeEntryExit(entry, exitCode)}. Its log: ${logPath}`);
    }
    if (deps.now() >= deadline) {
      throw new Error(
        `The DR process did not record itself within ${Math.round(startTimeoutMs / 1000)}s. Its log: ${logPath}`
      );
    }
    await deps.sleep(deps.pollMs);
  }
}

/**
 * Starts the process on this CLI beside `older`, which a tab, an MCP session or a DrBot turn still
 * uses, and returns it once it has recorded itself (#2181). It takes the farm's record and token, so
 * every new caller finds it; `older` is left running and serves what is open on it until nothing is.
 * Throws when the new process doesn't start or the record still names `older`. The caller holds the
 * starting marker.
 */
export async function supersedeOlderProcess(
  farm: FarmLocation,
  cwd: string,
  env: NodeJS.ProcessEnv,
  startTimeoutMs: number,
  deps: EnsureCentralServerDeps,
  start: CentralStartOptions,
  older: ServerRecord
): Promise<{ found: RunningServer; ours: boolean }> {
  const started = await startProcess(farm, cwd, env, startTimeoutMs, deps, start, older.pid);
  if (started.found.record.pid === older.pid) {
    throw new Error(`the new process did not take over the record from pid ${older.pid}`);
  }
  return started;
}

async function stopProcess(
  farm: FarmLocation,
  record: ServerRecord,
  env: NodeJS.ProcessEnv,
  deps: EnsureCentralServerDeps
): Promise<void> {
  try {
    deps.kill(record.pid, "SIGTERM");
  } catch {
    // Gone already.
  }
  const deadline = deps.now() + deps.stopTimeoutMs;
  while (deps.isAlive(record.pid) && deps.now() < deadline) await deps.sleep(deps.pollMs);
  if (deps.isAlive(record.pid)) {
    try {
      deps.kill(record.pid, "SIGKILL");
    } catch {
      // Gone between the check and the signal.
    }
    const killDeadline = deps.now() + 2000;
    while (deps.isAlive(record.pid) && deps.now() < killDeadline) await deps.sleep(deps.pollMs);
    if (deps.isAlive(record.pid)) {
      throw new Error(`The older DR process (pid ${record.pid}) did not stop.`);
    }
  }
  await deps.removeServerRecord(farm.root, { env, pid: record.pid });
}
