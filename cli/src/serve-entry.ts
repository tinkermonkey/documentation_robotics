/**
 * The central DR process (`dr serve`, issue 1279): one per farm, serving every project and
 * checkout the farm lists. `dr serve` spawns this file (detached, or attached with --foreground)
 * with the runtime that runs the CLI. See server/central-lifetime.ts for what it does.
 *
 * Environment, set by `dr serve`:
 *   DR_SERVE_PORT          where the port search starts (default 8080)
 *   DR_SERVE_VIEWER_PATH   a custom viewer build to serve instead of the bundled one
 *   DR_SERVE_WITH_DANGER   "1": DrBot may also land and delete
 *   DR_SERVE_READ_ONLY     "1": DrBot reads only (the default is changeset staging)
 *   DR_SERVE_LAUNCHER_PID  the `dr serve` process that started this one
 *   DR_SERVE_EXACT_PORT    "1": listen on DR_SERVE_PORT itself or fail (an isolated process)
 *   DR_SERVE_TOKEN_FILE    a file whose first line is the token to use instead of a new one
 *   DR_SERVE_NO_SWEEP      "1": no start-up sweep of per-project viewers
 *   DR_SERVE_READY_JSON    "1": print one JSON line on stdout once it serves (pid, port, url, farmRoot,
 *                          projects with their checkout keys); everything else it logs goes to stderr
 *   DR_SERVE_FOREGROUND    "1": attached to a terminal, so it never restarts itself
 *   DR_SERVE_SUPERSEDES    the pid of an older process of the farm to take the record over from (it keeps
 *                          running, and serves what is open on it)
 *   DR_STATE_DIR           where its record, token and log go (an isolated process's own folder)
 *   DR_FARM_PATH, ...      the farm, as `resolveFarm` reads it (from this process's cwd)
 *
 * It turns on the running-code guard (utils/running-code.ts): once the CLI installed where it was
 * loaded from changes since it started, it refuses to write the model. Started detached with the
 * default options, it also stops for a restart as soon as nothing a restart would cut is using it;
 * otherwise it keeps running and says to restart it by hand (#1427).
 *
 * For tests only:
 *   DR_SERVE_TEST_STARTER  path of a module whose `startCentralServer` replaces the real one,
 *                          so the process can be run end to end against a fake server.
 */

import type { StartCentralServer } from "./server/central-server-contract.js";
import {
  CentralProcessRunningError,
  EXIT_ALREADY_RUNNING,
  runCentralProcess,
  SERVE_TEST_STARTER_ENV,
  type CentralProcess,
} from "./server/central-lifetime.js";
import { loadFarm, ProjectRegistry, resolveFarm } from "./core/project-registry.js";
import { entryRunOptionsFromEnv, readTokenFile, restartsItselfWhenStale, startOptionsFromEnv } from "./commands/serve.js";
import { resolveChatMode } from "./commands/visualize.js";
import { getErrorMessage } from "./utils/errors.js";
import { createProcessShutdown } from "./server/serve-process-exit.js";
import { getCliVersion } from "./utils/spec-version.js";
import { describeRunningCodeDrift, enableRunningCodeGuard, watchRunningCode } from "./utils/running-code.js";

declare const TELEMETRY_ENABLED: boolean | undefined;
const isTelemetryEnabled = typeof TELEMETRY_ENABLED !== "undefined" ? TELEMETRY_ENABLED : false;

/**
 * The server to run. The real one, `startCentralServer` in server/central-server.ts, is built in
 * parallel (slice 2A); it is loaded by path at run time so this file builds without it.
 */
async function loadStartCentralServer(): Promise<StartCentralServer> {
  const override = process.env[SERVE_TEST_STARTER_ENV];
  const specifier: string = override || "./server/central-server.js";
  const module = (await import(specifier)) as { startCentralServer?: StartCentralServer };
  if (typeof module.startCentralServer !== "function") {
    throw new Error(`${specifier} has no startCentralServer`);
  }
  return module.startCentralServer;
}

function positiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

let running: CentralProcess | null = null;

// Stops once, by a deadline, and a second signal exits at once (#2350).
const stopping = createProcessShutdown({
  stop: async () => {
    // process.exit follows: the file watchers are left to it (#1235).
    if (running) await running.stop({ processExiting: true });
    if (isTelemetryEnabled) {
      const { shutdownTelemetry } = await import("./telemetry/index.js");
      await shutdownTelemetry();
    }
  },
  exit: (code) => process.exit(code),
  log: (line) => console.error(line),
});

function shutdown(exitCode: number): Promise<void> {
  return stopping.shutdown(exitCode);
}

/** One line a script reads on stdout once the process serves (`--foreground --json`), as JSON. */
function printReady(ready: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(ready)}\n`);
}

/** The farm's projects and their present checkouts' keys, for the ready line. */
async function readyProjects(farm: Awaited<ReturnType<typeof resolveFarm>>): Promise<Array<{ project: string; checkouts: string[] }>> {
  try {
    const registry = ProjectRegistry.fromManifest(farm, await loadFarm(farm, { create: false }));
    return (await registry.listProjects()).map((entry) => ({
      project: entry.name,
      checkouts: entry.checkouts.filter((checkout) => checkout.state === "present").map((checkout) => checkout.key),
    }));
  } catch {
    return [];
  }
}

async function main(): Promise<void> {
  const run = entryRunOptionsFromEnv(process.env);
  // With --json, stdout carries the ready line alone: everything else this process logs goes to stderr.
  if (run.readyJson) {
    console.log = console.error;
    console.info = console.error;
  }

  process.on("SIGINT", () => {
    console.log("[serve] SIGINT: stopping");
    void shutdown(0);
  });
  process.on("SIGTERM", () => {
    console.log("[serve] SIGTERM: stopping");
    void shutdown(0);
  });
  // A closed stdout or stderr (the terminal or the pipe that read them went away) is not a reason to
  // stop, and must never feed the uncaught-exception handler a new EPIPE for each line it logs (#2350).
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  process.on("uncaughtException", (error) => stopping.onUncaught("Uncaught exception", error));
  process.on("unhandledRejection", (reason) => stopping.onUncaught("Unhandled rejection", reason));

  if (isTelemetryEnabled) {
    try {
      const { initTelemetry } = await import("./telemetry/index.js");
      await initTelemetry();
    } catch (error) {
      console.error(`[serve] Telemetry did not start; continuing without it: ${getErrorMessage(error)}`);
    }
  }

  try {
    const farm = await resolveFarm();
    const start = startOptionsFromEnv(process.env);
    // What is installed now is this process's baseline: only a change since then is refused or
    // restarted on. Drift already there (a checkout bumped without a rebuild) is said, once (#1427).
    const code = await watchRunningCode();
    if (code.driftAtStart) {
      console.log(`[serve] Note: ${describeRunningCodeDrift(code.driftAtStart)}. That was so when this process started, so it is not refused or restarted on.`);
    }
    enableRunningCodeGuard(true, code.check);
    running = await runCentralProcess({
      farm,
      startServer: await loadStartCentralServer(),
      port: start.port,
      exactPort: run.exactPort,
      sweep: run.sweep,
      ...(run.tokenFile ? { token: readTokenFile(run.tokenFile) } : {}),
      serverOptions: {
        ...(start.viewerPath ? { viewerPath: start.viewerPath } : {}),
        ...resolveChatMode(start),
      },
      launcherPid: positiveInt(process.env.DR_SERVE_LAUNCHER_PID),
      ...(run.supersedes !== undefined ? { supersedes: run.supersedes } : {}),
      cliVersion: getCliVersion(),
      staleCheck: code.check,
      restartWhenStale: restartsItselfWhenStale(start, run),
      // An isolated process stops once its state directory is gone, an attached one once its terminal's
      // dr serve is: nothing could find or stop it after that (#2350).
      lifeline: {
        ...(process.env.DR_STATE_DIR ? { stateDir: process.env.DR_STATE_DIR } : {}),
        ...(run.foreground && positiveInt(process.env.DR_SERVE_LAUNCHER_PID) !== undefined
          ? { launcherPid: positiveInt(process.env.DR_SERVE_LAUNCHER_PID) }
          : {}),
      },
      startedWith: {
        ...(run.foreground ? { foreground: true as const } : {}),
        ...(start.viewerPath ? { viewerPath: start.viewerPath } : {}),
        ...(start.withDanger ? { withDanger: true as const } : {}),
        ...(start.readOnly ? { readOnly: true as const } : {}),
      },
      onIdleExit: () => void shutdown(0),
    });
    if (run.readyJson) {
      const { record } = running;
      printReady({
        ready: true,
        pid: record.pid,
        port: record.port,
        url: `http://127.0.0.1:${record.port}/`,
        farmRoot: record.farmRoot,
        cliVersion: record.cliVersion,
        projects: await readyProjects(farm),
      });
    }
  } catch (error) {
    if (error instanceof CentralProcessRunningError) {
      console.error(`[serve] ${error.message}`);
      process.exit(EXIT_ALREADY_RUNNING);
    }
    console.error(`[serve] Could not start: ${getErrorMessage(error)}`);
    await shutdown(1);
  }
}

void main();
