/**
 * How the central process stops (#2350): a broken stderr is not an error loop, a stop has a deadline,
 * a second signal exits at once, and an isolated process whose state directory or launcher is gone
 * stops. Also the handover's drain (#2369).
 */

import { describe, expect, it } from "bun:test";
import { createProcessShutdown, isBrokenPipe } from "../../../src/server/serve-process-exit.js";
import { handOverCentralProcess, watchStateDir } from "../../../src/server/central-lifetime.js";
import type { CentralActivity, HandoverState } from "../../../src/server/central-server-contract.js";

function harness(stop: () => Promise<void>) {
  const exits: number[] = [];
  const logs: string[] = [];
  const timers: Array<{ run: () => void; ms: number }> = [];
  const shutdown = createProcessShutdown({
    stop,
    exit: (code) => exits.push(code),
    log: (line) => logs.push(line),
    deadlineMs: 5000,
    setTimer: (run, ms) => {
      timers.push({ run, ms });
      return {};
    },
  });
  return { shutdown, exits, logs, timers };
}

describe("the central process's stop (#2350)", () => {
  it("knows a broken pipe", () => {
    expect(isBrokenPipe(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))).toBe(true);
    expect(isBrokenPipe(Object.assign(new Error("destroyed"), { code: "ERR_STREAM_DESTROYED" }))).toBe(true);
    expect(isBrokenPipe(new Error("other"))).toBe(false);
    expect(isBrokenPipe(null)).toBe(false);
  });

  it("ignores a broken pipe: no log, no stop", () => {
    const h = harness(async () => {});
    h.shutdown.onUncaught("Uncaught exception", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    expect(h.logs).toEqual([]);
    expect(h.shutdown.stopping).toBe(false);
    expect(h.exits).toEqual([]);
  });

  it("logs an uncaught error once and stops; later ones are not logged", async () => {
    const h = harness(() => new Promise<void>(() => {})); // a stop that never finishes
    h.shutdown.onUncaught("Uncaught exception", new Error("boom"));
    h.shutdown.onUncaught("Uncaught exception", new Error("again"));
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toContain("boom");
    expect(h.shutdown.stopping).toBe(true);
    // The stop hangs: the deadline ends the process.
    expect(h.timers).toHaveLength(1);
    expect(h.exits).toEqual([]);
    h.timers[0]!.run();
    expect(h.exits).toEqual([1]);
  });

  it("survives a log that throws (stderr gone)", () => {
    const shutdown = createProcessShutdown({
      stop: async () => {},
      exit: () => {},
      log: () => {
        throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      },
      setTimer: () => ({}),
    });
    expect(() => shutdown.onUncaught("Uncaught exception", new Error("boom"))).not.toThrow();
  });

  it("exits once the stop finishes, and a second request while stopping exits at once", async () => {
    let finish!: () => void;
    const h = harness(() => new Promise<void>((resolve) => (finish = resolve)));
    const first = h.shutdown.shutdown(0);
    await h.shutdown.shutdown(130);
    expect(h.exits).toEqual([130]);
    finish();
    await first;
    expect(h.exits).toEqual([130]); // exits once
  });

  it("exits with the code after a stop that throws", async () => {
    const h = harness(async () => {
      throw new Error("cannot remove record");
    });
    await h.shutdown.shutdown(0);
    expect(h.exits).toEqual([0]);
    expect(h.logs[0]).toContain("cannot remove record");
  });
});

describe("watchStateDir (#2350)", () => {
  it("names a removed state directory", () => {
    const watch = watchStateDir({ stateDir: "/tmp/e2e/state", exists: () => false, onGone: () => {}, intervalMs: 60_000 });
    expect(watch.check()).toContain("state directory /tmp/e2e/state was removed");
    watch.stop();
  });

  it("names a gone launcher", () => {
    const watch = watchStateDir({ launcherPid: 42, isAlive: () => false, onGone: () => {}, intervalMs: 60_000 });
    expect(watch.check()).toContain("pid 42");
    watch.stop();
  });

  it("is quiet while both are there, and watches nothing without them", () => {
    const watch = watchStateDir({ stateDir: "/s", launcherPid: 42, exists: () => true, isAlive: () => true, onGone: () => {}, intervalMs: 60_000 });
    expect(watch.check()).toBeNull();
    watch.stop();
    expect(watchStateDir({ onGone: () => {} }).check()).toBeNull();
  });

  it("calls onGone from its timer", async () => {
    const reasons: string[] = [];
    let present = true;
    const watch = watchStateDir({ stateDir: "/s", exists: () => present, onGone: (reason) => reasons.push(reason), intervalMs: 5 });
    present = false;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(reasons).toHaveLength(1);
    watch.stop();
  });
});

describe("handOverCentralProcess (#2369)", () => {
  function server(sequence: Array<Partial<CentralActivity>>) {
    const states: HandoverState[] = [];
    let i = 0;
    return {
      states,
      server: {
        activity: (): CentralActivity => {
          const next = sequence[Math.min(i++, sequence.length - 1)]!;
          return { clients: 2, mcpSessions: 3, drBotTurns: 0, lastActivityAt: 0, requestsInFlight: 0, ...next };
        },
        setHandoverState: (state: HandoverState) => void states.push(state),
      },
    };
  }

  it("drains, then closes and gives up the record together", async () => {
    const s = server([{ requestsInFlight: 1, drBotTurns: 1 }, { requestsInFlight: 1 }, {}]);
    let clock = 0;
    let removedWhen: HandoverState | undefined;
    const result = await handOverCentralProcess({
      server: s.server,
      waitMs: 10_000,
      pid: 1,
      port: 8080,
      cliVersion: "0.22.0",
      removeRecord: () => ((removedWhen = s.states.at(-1)), true),
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
    });
    expect(result).toMatchObject({ handedOver: true, waitedFor: { requests: 1, drBotTurns: 1 }, reconnecting: { tabs: 2, mcpSessions: 3 } });
    expect(s.states).toEqual(["draining", "closed"]);
    expect(removedWhen).toBe("closed");
  });

  it("reopens and keeps the record when the wait runs out", async () => {
    const s = server([{ drBotTurns: 1 }]);
    let clock = 0;
    let removed = false;
    const result = await handOverCentralProcess({
      server: s.server,
      waitMs: 1000,
      pid: 1,
      port: 8080,
      cliVersion: "0.22.0",
      removeRecord: () => ((removed = true), true),
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
    });
    expect(result).toMatchObject({ handedOver: false, busy: { requests: 0, drBotTurns: 1 } });
    expect(s.states).toEqual(["draining", "open"]);
    expect(removed).toBe(false);
  });

  it("serves on when another process took the record meanwhile", async () => {
    const s = server([{}]);
    const result = await handOverCentralProcess({
      server: s.server,
      waitMs: 1000,
      pid: 1,
      port: 8080,
      cliVersion: "0.22.0",
      removeRecord: () => false,
    });
    expect(result.handedOver).toBe(false);
    expect(result.refused).toContain("another process took this farm's record");
    expect(s.states).toEqual(["draining", "closed", "open"]);
  });
});
