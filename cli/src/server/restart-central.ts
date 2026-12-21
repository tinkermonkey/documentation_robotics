/**
 * `dr serve --restart`: moves the farm's central DR process onto this CLI without dropping what other
 * sessions are doing (#2369). The command an install (the homelab playbook) runs after it installs a
 * new dr CLI. `dr serve --stop` is never the way: it ends every session's viewer tabs and DrBot turns.
 *
 * - **A process that can hand over** (`/health` says `handover`, CLI 0.23.0 on): this holds the
 *   farm's starting marker, so a dr mcp bridge that reconnects meanwhile waits for the next process
 *   instead of starting one of its own, and asks the process to hand over (`POST /server/handover`).
 *   It stops taking DrBot turns, waits for a moment with nothing in flight (`--wait`, default 5
 *   minutes), closes to new work and gives up its record, then exits. This starts the next process on
 *   the same port with the same token, so open tabs' links still work and the bridges' sessions are
 *   replayed on it. With no quiet moment in the wait, the old process serves on, nothing was cut, and
 *   the outcome says what kept it (exit code 1, so a script can try again later).
 * - **An older process** (no handover): idle, it is stopped and the next one started on its port; in
 *   use, a process on this CLI is started beside it and takes the record (#2181), and the old one serves
 *   what is open on it until that closes. Bridges of CLI 0.21.0 on move to the new process on their next call.
 * - A process attached to a terminal (`dr serve --foreground`) is refused: restart it there.
 *
 * (`application.applicationfunction.restart-central-process`)
 */

import { writeFile, unlink, chmod } from "node:fs/promises";
import { join } from "node:path";
import type { ServerRecord } from "../core/checkout-types.js";
import type { FarmLocation } from "../core/project-registry.js";
import { CLIError } from "../utils/errors.js";
import { getCliVersion } from "../utils/spec-version.js";
import { describeEntryExit, serveLogPath, tail, waitUntil, type ServeDeps } from "../commands/serve.js";
import { describeDuration, EXIT_ALREADY_RUNNING } from "./central-lifetime.js";
import type { CentralHealth, HandoverResult } from "./central-server-contract.js";
import { claimStartingMarker, type StartingMarker } from "./ensure-central-server.js";
import { ensureServerRecordDir, farmHash, type RunningServer } from "./server-record.js";

type ProcessInfo = { pid: number; port: number; cliVersion: string };

/** What `dr serve --restart` did. */
export type RestartOutcome =
  | { outcome: "not-running"; farmRoot: string; cliVersion: string }
  | {
      /** The old process handed over; the next one serves on its port with its token. */
      outcome: "restarted";
      mode: "handover";
      farmRoot: string;
      from: ProcessInfo;
      to: ProcessInfo;
      waitedFor: HandoverResult["waitedFor"];
      waitedMs: number;
      reconnecting: HandoverResult["reconnecting"];
    }
  | {
      /** An older process (no handover) that nothing used: stopped, and the next one started. */
      outcome: "restarted";
      mode: "replaced-idle";
      farmRoot: string;
      from: ProcessInfo;
      to: ProcessInfo;
    }
  | {
      /** An older process (no handover) in use: a process on this CLI took the record beside it. */
      outcome: "superseded";
      farmRoot: string;
      from: ProcessInfo;
      to: ProcessInfo;
      inUse: string;
    }
  | {
      /** No quiet moment in the wait, or another handover under way: the old process serves on. */
      outcome: "kept";
      farmRoot: string;
      from: ProcessInfo;
      waitedMs: number;
      busy?: HandoverResult["busy"];
      refused?: string;
    };

export interface RestartCentralOptions {
  farm: FarmLocation;
  /** The longest the running process waits for nothing to be in flight, ms. */
  waitMs: number;
  /** An isolated process (`--state-dir`): no sweep, as it was started. */
  isolated: boolean;
  deps: ServeDeps & {
    /** `POST /server/handover` (default: fetch). */
    postHandover?: (record: ServerRecord, token: string, waitMs: number) => Promise<HandoverResult>;
  };
}

/** `POST /server/handover` on the process, waiting as long as the handover may. */
export async function postHandover(record: ServerRecord, token: string, waitMs: number): Promise<HandoverResult> {
  const response = await fetch(`http://127.0.0.1:${record.port}/server/handover`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ waitMs }),
    signal: AbortSignal.timeout(waitMs + 30_000),
  });
  const body = (await response.json().catch(() => ({}))) as HandoverResult & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `the DR process answered ${response.status}`);
  return body;
}

function info(record: ServerRecord): ProcessInfo {
  return { pid: record.pid, port: record.port, cliVersion: record.cliVersion };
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

/** Moves the farm's central process onto this CLI (see the module comment). */
export async function restartCentralProcess(options: RestartCentralOptions): Promise<RestartOutcome> {
  const { farm, deps } = options;
  const env = deps.env;
  const farmRoot = farm.root;
  const running = await deps.findRunningServer(farmRoot, { env });
  if (!running) return { outcome: "not-running", farmRoot, cliVersion: getCliVersion() };
  const record = running.record;
  if (record.startedWith?.foreground) {
    throw new CLIError(
      `The DR process for ${farmRoot} (pid ${record.pid}) runs attached to a terminal (dr serve --foreground), so it is not restarted from here.`,
      1,
      ["Restart it in its terminal: Ctrl-C, then start it again the same way."]
    );
  }
  if (!running.token) {
    throw new CLIError(`The DR process for ${farmRoot} (pid ${record.pid}) has no readable token file (${record.tokenPath}), so it can't be asked to hand over.`);
  }
  const health = await deps.fetchHealth(record, running.token);
  if (!health) {
    const log = await serveLogPath(farmRoot, env).catch(() => null);
    throw new CLIError(
      `The DR process for ${farmRoot} (pid ${record.pid}, port ${record.port}) did not answer /health, so it was not restarted: it is busy or hung.`,
      1,
      [`dr serve --status checks it again.${log ? ` Its log: ${log}` : ""}`]
    );
  }

  // Held for the whole restart: a bridge that reconnects meanwhile waits for the next process.
  const marker = await waitForMarker(farmRoot, deps);
  // A handover can wait minutes for a quiet moment: the marker is stamped again meanwhile, so a bridge
  // never reads it as stale and starts a process of its own beside the one handing over.
  const refresh = setInterval(() => void marker.refresh().catch(() => false), Math.max(100, deps.startTimeoutMs / 2));
  refresh.unref?.();
  try {
    if (health.handover) return await handOver(options, running);
    return await replaceOlder(options, running, health);
  } finally {
    clearInterval(refresh);
    await marker.release();
  }
}

async function waitForMarker(farmRoot: string, deps: ServeDeps): Promise<StartingMarker> {
  const markerDeps = { now: deps.now, isAlive: deps.isAlive, startTimeoutMs: deps.startTimeoutMs };
  const deadline = deps.now() + deps.startTimeoutMs;
  for (;;) {
    const marker = await claimStartingMarker(farmRoot, deps.env, markerDeps);
    if (marker) return marker;
    if (deps.now() >= deadline) {
      throw new CLIError(`Another caller has been starting the DR process for ${farmRoot} for ${describeDuration(deps.startTimeoutMs)}: try again once it is up.`);
    }
    await deps.sleep(deps.pollMs);
  }
}

async function handOver(
  options: RestartCentralOptions,
  running: RunningServer
): Promise<RestartOutcome> {
  const { farm, deps } = options;
  const record = running.record;
  const token = running.token!;
  // The next process reads the old token from a 0600 file of its own, removed once it has started.
  const tokenFile = join(await ensureServerRecordDir(deps.env), `${farmHash(farm.root)}.handover-token`);
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  await chmod(tokenFile, 0o600);
  try {
    const result = await (options.deps.postHandover ?? postHandover)(record, token, options.waitMs);
    if (!result.handedOver) {
      return {
        outcome: "kept",
        farmRoot: farm.root,
        from: info(record),
        waitedMs: result.waitedMs,
        ...(result.busy ? { busy: result.busy } : {}),
        ...(result.refused ? { refused: result.refused } : {}),
      };
    }
    // It answered, and exits a moment later: wait for the port to be free. It has nothing left in flight,
    // so one that lingers is stopped.
    await waitForExit(record.pid, deps);
    const next = await startNext(options, record, {
      port: record.port,
      exactPort: true,
      tokenFile,
      handover: true,
      ...(record.restartsWhenStale === false ? { keepWhenStale: true } : {}),
    });
    return {
      outcome: "restarted",
      mode: "handover",
      farmRoot: farm.root,
      from: info(record),
      to: info(next.record),
      waitedFor: result.waitedFor,
      waitedMs: result.waitedMs,
      reconnecting: result.reconnecting,
    };
  } finally {
    await unlink(tokenFile).catch(() => {});
  }
}

async function replaceOlder(options: RestartCentralOptions, running: RunningServer, health: CentralHealth): Promise<RestartOutcome> {
  const { farm, deps } = options;
  const record = running.record;
  const inUse = describeUse(health);
  if (record.restartsWhenStale === false) {
    // Started with options its record does not keep (CLI 0.22.0 and before): a restart can't repeat them,
    // and a process beside it would hide it from dr serve --status (#2234).
    throw new CLIError(
      `The DR process for ${farm.root} (pid ${record.pid}) runs CLI ${record.cliVersion}, which can't hand over, and it was ` +
        "started attached or with its own options, which its record does not keep, so it is not restarted from here.",
      1,
      [`${inUse ? `It is in use (${inUse}). ` : ""}Restart it the way it was started, once what uses it is done.`]
    );
  }
  if (!inUse) {
    if (health.pid !== undefined && health.pid !== record.pid) {
      // The port answers for another process than the record names (a reused pid, a stale record): stop nothing.
      throw new CLIError(
        `The DR process record for ${farm.root} names pid ${record.pid}, but its port ${record.port} answers for pid ${health.pid}, so nothing was stopped.`,
        1,
        ["dr serve --status shows what serves the farm."]
      );
    }
    await stopIdle(record, deps);
    await deps.removeServerRecord(farm.root, { env: deps.env, pid: record.pid });
    const next = await startNext(options, record, { port: record.port });
    return { outcome: "restarted", mode: "replaced-idle", farmRoot: farm.root, from: info(record), to: info(next.record) };
  }
  const next = await startNext(options, record, { supersedes: record.pid });
  return { outcome: "superseded", farmRoot: farm.root, from: info(record), to: info(next.record), inUse };
}

/** Waits for a process that handed over to exit; one that lingers past the stop timeout is stopped (it is drained). */
async function waitForExit(pid: number, deps: ServeDeps): Promise<void> {
  if (await waitUntil(() => !deps.isAlive(pid), deps.stopTimeoutMs, deps)) return;
  await stopIdle({ pid } as ServerRecord, deps);
}

async function stopIdle(record: Pick<ServerRecord, "pid">, deps: ServeDeps): Promise<void> {
  try {
    deps.kill(record.pid, "SIGTERM");
  } catch {
    return; // Gone already.
  }
  if (await waitUntil(() => !deps.isAlive(record.pid), deps.stopTimeoutMs, deps)) return;
  try {
    deps.kill(record.pid, "SIGKILL");
  } catch {
    return;
  }
  if (!(await waitUntil(() => !deps.isAlive(record.pid), 2000, deps))) {
    throw new CLIError(`The DR process (pid ${record.pid}) did not stop.`, 1);
  }
}

/** Starts the next process detached, with the old one's start options, and waits for its record. */
async function startNext(
  options: RestartCentralOptions,
  previous: ServerRecord,
  how: { port?: number; exactPort?: boolean; tokenFile?: string; handover?: boolean; supersedes?: number; keepWhenStale?: boolean }
): Promise<RunningServer> {
  const { farm, deps } = options;
  const logPath = await serveLogPath(farm.root, deps.env);
  const startedWith = previous.startedWith ?? {};
  const entry = deps.spawnEntry({
    farm,
    ...how,
    ...(startedWith.viewerPath ? { viewerPath: startedWith.viewerPath } : {}),
    ...(startedWith.withDanger ? { withDanger: true } : {}),
    ...(startedWith.readOnly ? { readOnly: true } : {}),
    ...(options.isolated ? { sweep: false } : {}),
    foreground: false,
    env: deps.env,
    cwd: deps.cwd,
    logPath,
  });
  let exitCode: number | null | undefined;
  void entry.exited.then((code) => (exitCode = code));
  let started: RunningServer | null = null;
  await waitUntil(
    async () => {
      if (exitCode !== undefined) return true;
      const found = await deps.findRunningServer(farm.root, { env: deps.env });
      if (found && found.record.pid === entry.pid) started = found;
      return started !== null;
    },
    deps.startTimeoutMs,
    deps
  );
  const ready = started as RunningServer | null;
  if (ready) return ready;
  const log = tail(logPath);
  const why =
    exitCode === EXIT_ALREADY_RUNNING
      ? "another DR process started for this farm first"
      : exitCode !== undefined
        ? `it ${describeEntryExit(entry, exitCode)}`
        : `it did not record itself within ${Math.round(deps.startTimeoutMs / 1000)}s`;
  throw new CLIError(
    `The old DR process (pid ${previous.pid}) ${how.handover ? "handed over and stopped" : "was replaced"}, but the next one did not start: ${why}.` +
      (log ? `\n${log}` : ""),
    1,
    [`Its log: ${logPath}`, "The next dr MCP call or `dr serve` starts one."]
  );
}

/** The outcome in lines, for a terminal. */
export function describeRestart(outcome: RestartOutcome): string[] {
  switch (outcome.outcome) {
    case "not-running":
      return [
        `No DR process is running for ${outcome.farmRoot}: nothing to restart. The next dr MCP call or dr serve starts one on CLI ${outcome.cliVersion}.`,
      ];
    case "restarted":
      if (outcome.mode === "handover") {
        const waited = outcome.waitedFor.requests + outcome.waitedFor.drBotTurns > 0
          ? `waited ${describeDuration(outcome.waitedMs)} for ${outcome.waitedFor.requests} request(s) and ${outcome.waitedFor.drBotTurns} DrBot turn(s) to finish`
          : "nothing was in flight";
        return [
          `Restarted the DR process for ${outcome.farmRoot} on CLI ${outcome.to.cliVersion} (was ${outcome.from.cliVersion}): pid ${outcome.from.pid} → ${outcome.to.pid}, port ${outcome.to.port}, same token.`,
          `  The old process ${waited}; nothing was cut.`,
          `  ${outcome.reconnecting.tabs} browser tab(s) and ${outcome.reconnecting.mcpSessions} MCP session(s) reconnect to it by themselves.`,
        ];
      }
      return [
        `Restarted the DR process for ${outcome.farmRoot} on CLI ${outcome.to.cliVersion} (was ${outcome.from.cliVersion}): pid ${outcome.from.pid} → ${outcome.to.pid}, port ${outcome.to.port}. Nothing was using the old one.`,
      ];
    case "superseded":
      return [
        `The DR process for ${outcome.farmRoot} (pid ${outcome.from.pid}) runs CLI ${outcome.from.cliVersion}, which can't hand over, and is in use (${outcome.inUse}).`,
        `  A process on CLI ${outcome.to.cliVersion} (pid ${outcome.to.pid}, port ${outcome.to.port}) answers new calls; dr mcp sessions of CLI 0.21.0 on move to it on their next call.`,
        "  The old one keeps serving what is open on it, and stops once nothing is.",
      ];
    case "kept": {
      const busy = outcome.busy
        ? `${outcome.busy.requests} request(s) and ${outcome.busy.drBotTurns} DrBot turn(s) were still running after ${describeDuration(outcome.waitedMs)}`
        : (outcome.refused ?? "it did not hand over");
      return [
        `Not restarted: the DR process for ${outcome.farmRoot} (pid ${outcome.from.pid}, CLI ${outcome.from.cliVersion}) serves on, as it was: ${busy}.`,
        "  Nothing was cut. Run dr serve --restart again later, or with a longer --wait <seconds>.",
      ];
    }
  }
}
