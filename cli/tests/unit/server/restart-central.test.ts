/**
 * `dr serve --restart` (#2369) against a fake world: a process that hands over, one that is kept
 * because it stays busy, and older processes (no handover) replaced when idle or superseded when in use.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerRecord } from "../../../src/core/checkout-types.js";
import type { FarmLocation } from "../../../src/core/project-registry.js";
import { serveCommand, type ServeDeps, type SpawnEntryOptions } from "../../../src/commands/serve.js";
import type { CentralHealth, HandoverResult } from "../../../src/server/central-server-contract.js";
import { describeRestart, restartCentralProcess, type RestartCentralOptions } from "../../../src/server/restart-central.js";
import type { RunningServer } from "../../../src/server/server-record.js";
import { claimStartingMarker } from "../../../src/server/ensure-central-server.js";

const stateDir = mkdtempSync(join(tmpdir(), "dr-restart-central-"));
afterAll(() => rmSync(stateDir, { recursive: true, force: true }));

const farm: FarmLocation = { root: "/farms/a", file: "/farms/a/farm.yaml", source: "folder" };

function record(overrides: Partial<ServerRecord> = {}): ServerRecord {
  return {
    farmRoot: farm.root,
    pid: 5000,
    port: 8080,
    cliVersion: "0.22.0",
    startedAt: "2026-12-20T10:00:00.000Z",
    tokenPath: "/state/servers/abc.token",
    ...overrides,
  };
}

function world(initial: RunningServer, health: Partial<CentralHealth>) {
  let running: RunningServer | null = initial;
  let clock = 0;
  const alive = new Set<number>([initial.record.pid]);
  const spawned: SpawnEntryOptions[] = [];
  const signals: Array<[number, string]> = [];
  const handovers: number[] = [];
  let tokenFileSeen = false;
  let handover: HandoverResult = {
    handedOver: true,
    pid: initial.record.pid,
    port: initial.record.port,
    cliVersion: initial.record.cliVersion,
    waitedFor: { requests: 1, drBotTurns: 0 },
    waitedMs: 300,
    reconnecting: { tabs: 2, mcpSessions: 3 },
  };
  const deps: RestartCentralOptions["deps"] = {
    // Its own state dir: the tests run concurrently, and each restart holds the farm's starting marker.
    env: { DR_STATE_DIR: mkdtempSync(join(stateDir, "world-")) },
    cwd: "/farms/a/project",
    resolveFarm: async () => farm,
    findRunningServer: async () => running,
    removeServerRecord: async (_root, options) => {
      if (running?.record.pid === options.pid) running = null;
      return true;
    },
    fetchHealth: async () => ({ status: "ok", cliVersion: "0.22.0", ...health }),
    commandLine: () => null,
    isAlive: (pid) => alive.has(pid),
    kill: (pid, signal) => {
      signals.push([pid, signal]);
      alive.delete(pid);
    },
    spawnEntry: (options) => {
      spawned.push(options);
      tokenFileSeen = options.tokenFile !== undefined && existsSync(options.tokenFile);
      const pid = 6000 + spawned.length;
      alive.add(pid);
      running = { record: record({ pid, port: options.port ?? 8090, cliVersion: "0.23.0" }), token: "tok" };
      return { pid, exited: new Promise(() => {}) };
    },
    linkFor: async (r) => `http://127.0.0.1:${r.port}/`,
    sleep: async (ms) => void (clock += ms),
    now: () => clock,
    stopTimeoutMs: 1000,
    startTimeoutMs: 1000,
    pollMs: 100,
    out: () => {},
    postHandover: async (r, _token, waitMs) => {
      handovers.push(waitMs);
      if (handover.handedOver) {
        // The real process gives up its record and exits a moment after answering.
        running = null;
        alive.delete(r.pid);
      }
      return handover;
    },
  };
  return {
    deps,
    spawned,
    signals,
    handovers,
    tokenFileSeen: () => tokenFileSeen,
    setHandover: (value: Partial<HandoverResult>) => (handover = { ...handover, ...value }),
  };
}

const run = (w: ReturnType<typeof world>, waitMs = 60_000) =>
  restartCentralProcess({ farm, waitMs, isolated: false, deps: w.deps });

describe("dr serve --restart: a process that hands over", () => {
  it("starts the next one on the same port with the old token, once the old one has handed over", async () => {
    const w = world({ record: record({ startedWith: { readOnly: true } }), token: "old-token" }, { handover: true });
    const outcome = await run(w, 120_000);
    expect(w.handovers).toEqual([120_000]);
    expect(outcome).toMatchObject({
      outcome: "restarted",
      mode: "handover",
      from: { pid: 5000, port: 8080 },
      to: { pid: 6001, port: 8080, cliVersion: "0.23.0" },
      reconnecting: { tabs: 2, mcpSessions: 3 },
    });
    expect(w.spawned).toHaveLength(1);
    expect(w.spawned[0]).toMatchObject({ port: 8080, exactPort: true, handover: true, readOnly: true, foreground: false });
    // The token went to the next process in a file, removed once it started.
    expect(w.tokenFileSeen()).toBe(true);
    expect(existsSync(w.spawned[0]!.tokenFile!)).toBe(false);
    expect(w.signals).toEqual([]);
    expect(describeRestart(outcome).join("\n")).toContain("nothing was cut");
  });

  it("keeps a process that stays busy serving, and starts nothing", async () => {
    const w = world({ record: record(), token: "old-token" }, { handover: true });
    w.setHandover({ handedOver: false, busy: { requests: 1, drBotTurns: 1 }, waitedMs: 60_000 });
    const outcome = await run(w);
    expect(outcome).toMatchObject({ outcome: "kept", from: { pid: 5000 }, busy: { requests: 1, drBotTurns: 1 } });
    expect(w.spawned).toEqual([]);
    expect(w.signals).toEqual([]);
    const text = describeRestart(outcome).join("\n");
    expect(text).toContain("Not restarted");
    expect(text).toContain("1 request(s) and 1 DrBot turn(s)");
  });

  it("keeps a process that never restarts itself that way across the handover", async () => {
    const w = world({ record: record({ restartsWhenStale: false }), token: "old-token" }, { handover: true });
    await run(w);
    expect(w.spawned[0]).toMatchObject({ handover: true, keepWhenStale: true });
  });

  it("says so when the next process does not start after the old one handed over", async () => {
    const w = world({ record: record(), token: "old-token" }, { handover: true });
    w.deps.spawnEntry = () => ({ pid: 7000, exited: Promise.resolve(1) });
    await expect(run(w)).rejects.toThrow(/handed over and stopped, but the next one did not start/);
  });

  it("keeps the starting marker its own through a handover that waits past the stale window", async () => {
    const w = world({ record: record(), token: "old-token" }, { handover: true });
    let competitor: unknown = "not tried";
    const post = w.deps.postHandover!;
    w.deps.postHandover = async (r, token, waitMs) => {
      // The drain outlasts twice the start timeout, the window after which a marker reads as stale.
      w.deps.sleep(10 * w.deps.startTimeoutMs);
      await new Promise((resolve) => setTimeout(resolve, 700));
      competitor = await claimStartingMarker(farm.root, w.deps.env, { now: w.deps.now, isAlive: () => true, startTimeoutMs: w.deps.startTimeoutMs });
      return post(r, token, waitMs);
    };
    await run(w);
    expect(competitor).toBeNull();
  });

  it("refuses a process attached to a terminal", async () => {
    const w = world({ record: record({ startedWith: { foreground: true } }), token: "t" }, { handover: true });
    await expect(run(w)).rejects.toThrow(/attached to a terminal/);
    expect(w.handovers).toEqual([]);
  });
});

describe("dr serve --restart: an older process (no handover)", () => {
  it("stops an idle one and starts the next on its port", async () => {
    const w = world({ record: record(), token: "t" }, { clients: 0, mcpSessions: 0, drBotTurns: 0 });
    const outcome = await run(w);
    expect(outcome).toMatchObject({ outcome: "restarted", mode: "replaced-idle", to: { port: 8080 } });
    expect(w.signals).toEqual([[5000, "SIGTERM"]]);
    expect(w.spawned[0]).toMatchObject({ port: 8080 });
    expect(w.spawned[0]!.supersedes).toBeUndefined();
  });

  it("stops nothing when the port answers for another pid than the record names", async () => {
    const w = world({ record: record(), token: "t" }, { clients: 0, mcpSessions: 0, drBotTurns: 0, pid: 4242 });
    await expect(run(w)).rejects.toThrow(/answers for pid 4242/);
    expect(w.signals).toEqual([]);
  });

  it("starts a process beside one in use, leaving it serving", async () => {
    const w = world({ record: record(), token: "t" }, { clients: 2, mcpSessions: 1, drBotTurns: 1 });
    const outcome = await run(w);
    expect(outcome).toMatchObject({ outcome: "superseded", from: { pid: 5000 }, inUse: "2 browser tabs, 1 MCP session, 1 DrBot turn" });
    expect(w.signals).toEqual([]);
    expect(w.spawned[0]).toMatchObject({ supersedes: 5000 });
  });

  it("refuses one started with options its record does not keep", async () => {
    const w = world({ record: record({ restartsWhenStale: false }), token: "t" }, { clients: 1 });
    await expect(run(w)).rejects.toThrow(/can't hand over/);
    expect(w.spawned).toEqual([]);
  });
});

describe("dr serve --restart: arguments", () => {
  it("--wait goes with --restart", async () => {
    await expect(serveCommand({ wait: "10", json: false }, { resolveFarm: async () => farm })).rejects.toThrow(
      "--wait goes with --restart"
    );
  });

  it("refuses start-only options", async () => {
    await expect(serveCommand({ restart: true, port: "9000", json: false }, { resolveFarm: async () => farm })).rejects.toThrow(
      /--port/
    );
  });

  it("refuses a --wait that isn't seconds", async () => {
    const w = world({ record: record(), token: "t" }, { handover: true });
    await expect(serveCommand({ restart: true, wait: "soon", json: false }, w.deps)).rejects.toThrow("Invalid --wait");
  });
});
