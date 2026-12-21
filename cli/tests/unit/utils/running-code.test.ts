/**
 * Whether a process runs the dr CLI that is installed (#1427): runningCodeDrift, and the write guard
 * the central process turns on, which refuses a base-model write once the CLI changed under it.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import {
  RESTART_DR_PROCESS,
  RESTART_IN_PROCESS,
  RunningCodeChangedError,
  assertRunningCodeInstalled,
  cachedInstalledVersion,
  cliFallbackFor,
  describeRunningCodeDrift,
  enableRunningCodeGuard,
  installedChangedSince,
  restartAdvice,
  runningCodeDrift,
  watchRunningCode,
  withRunningCodeChecked,
  withRunningCodeGuardSuspended,
  withWritingTool,
  type InstalledCli,
  type RunningCodeDrift,
} from "../../../src/utils/running-code.js";
import { resetServing, setServingInProcess } from "../../../src/utils/serving-mode.js";
import { getCliVersion } from "../../../src/utils/spec-version.js";

const STARTED = Date.parse("2026-11-25T10:00:00Z");

describe("runningCodeDrift", () => {
  it("is null when the installed CLI is the running one and was written before it started", async () => {
    const installed = { version: "0.9.0", spec: "0.15.0", modifiedAt: STARTED - 60_000 };
    expect(await runningCodeDrift({ installed, running: "0.9.0", startedAt: STARTED })).toBeNull();
    // Files written during start-up (within the margin) are its own start, not a new install.
    expect(await runningCodeDrift({ installed: { ...installed, modifiedAt: STARTED + 1000 }, running: "0.9.0", startedAt: STARTED })).toBeNull();
    // A package that can't be read is not drift.
    expect(await runningCodeDrift({ installed: null, running: "0.9.0", startedAt: STARTED })).toBeNull();
  });

  it("says another version is installed", async () => {
    const drift = await runningCodeDrift({ installed: { version: "0.9.0", spec: "0.15.0" }, running: "0.8.0", startedAt: STARTED });
    expect(drift).toMatchObject({ reason: "version", running: "0.8.0", installed: { version: "0.9.0" } });
    expect(describeRunningCodeDrift(drift!)).toContain("runs CLI 0.8.0, and CLI 0.9.0 is installed now");
  });

  it("says the same version was installed or built again after the process started", async () => {
    const modifiedAt = STARTED + 3_600_000;
    const drift = await runningCodeDrift({ installed: { version: "0.9.0", spec: null, modifiedAt }, running: "0.9.0", startedAt: STARTED });
    expect(drift).toEqual({
      reason: "rewritten",
      running: "0.9.0",
      installed: { version: "0.9.0", spec: null, modifiedAt },
      changedAt: new Date(modifiedAt).toISOString(),
    });
  });

  it("reads this checkout's own package by default: the test process is not stale", async () => {
    expect(await runningCodeDrift({ running: getCliVersion(), startedAt: Date.now() })).toBeNull();
  });
});

describe("installedChangedSince and watchRunningCode: only a change since the start counts", () => {
  const at = (version: string, modifiedAt?: number): InstalledCli => ({ version, spec: null, ...(modifiedAt ? { modifiedAt } : {}) });

  it("sees another version, or the same files written again, since the baseline", () => {
    expect(installedChangedSince(at("0.9.0", 100), at("0.9.0", 100), "0.9.0")).toBeNull();
    expect(installedChangedSince(at("0.9.0", 100), at("0.10.0", 100), "0.9.0")).toMatchObject({
      reason: "version",
      running: "0.9.0",
      installed: { version: "0.10.0" },
    });
    expect(installedChangedSince(at("0.9.0", 100), at("0.9.0", 200), "0.9.0")).toMatchObject({ reason: "rewritten" });
    // Older files (a reinstall of an older copy) or unreadable ones are not a change it acts on.
    expect(installedChangedSince(at("0.9.0", 200), at("0.9.0", 100), "0.9.0")).toBeNull();
    expect(installedChangedSince(null, at("0.10.0"), "0.9.0")).toBeNull();
    expect(installedChangedSince(at("0.9.0"), null, "0.9.0")).toBeNull();
  });

  it("reports drift already there at start (a bump without a rebuild) but never acts on it", async () => {
    let installed = at("0.9.1", STARTED - 60_000);
    const watch = await watchRunningCode({ running: "0.9.0", read: async () => installed });
    expect(watch.driftAtStart).toMatchObject({ reason: "version", running: "0.9.0", installed: { version: "0.9.1" } });
    expect(await watch.check()).toBeNull();
    // A later install is a change.
    installed = at("0.10.0", STARTED + 60_000);
    expect(await watch.check()).toMatchObject({ reason: "version", installed: { version: "0.10.0" } });
  });

  it("is clean at start for the installed code, and finds a rebuild after it", async () => {
    let installed = at("0.9.0", Date.now() - 60_000);
    // The start is pinned: from process.uptime() it moved back with the test process, and a run over a minute long saw the minute-old install as newer.
    const watch = await watchRunningCode({ running: "0.9.0", read: async () => installed, startedAt: Date.now() });
    expect(watch.driftAtStart).toBeNull();
    installed = at("0.9.0", Date.now() + 60_000);
    expect(await watch.check()).toMatchObject({ reason: "rewritten" });
  });
});

describe("restartAdvice", () => {
  it("names dr serve --restart for the central process, and a reconnect for an in-process dr MCP server", () => {
    expect(restartAdvice({})).toBe(RESTART_DR_PROCESS);
    expect(restartAdvice({ DR_MCP_IN_PROCESS: "1" })).toBe(RESTART_IN_PROCESS);
    expect(RESTART_IN_PROCESS).toContain("dr serve --restart does not reach it");
  });

  it("names the in-process restart when this dr mcp serves in process because it is not the installed dr (#2042)", () => {
    try {
      setServingInProcess({ inProcess: true, reason: "not-installed-dr", packageRoot: "/checkout/cli", installed: [] });
      expect(restartAdvice({})).toBe(RESTART_IN_PROCESS);
    } finally {
      resetServing();
    }
    expect(restartAdvice({})).toBe(RESTART_DR_PROCESS);
  });
});

describe("cachedInstalledVersion (#2234)", () => {
  const cli = (version: string): InstalledCli => ({ version, spec: "0.21.0" });

  it("reads the installed CLI once for a few seconds, then again", async () => {
    let reads = 0;
    let clock = 1_000;
    let current: InstalledCli | null = cli("0.20.0");
    const version = cachedInstalledVersion({ read: async () => (reads++, current), ttlMs: 5_000, now: () => clock });
    expect(await version()).toBe("0.20.0");
    current = cli("0.21.0");
    clock += 4_999;
    expect(await version()).toBe("0.20.0"); // reused
    expect(reads).toBe(1);
    clock += 2;
    expect(await version()).toBe("0.21.0"); // read again
    expect(reads).toBe(2);
  });

  it("says once when the package can't be read, and again only after a read worked", async () => {
    let clock = 0;
    let current: InstalledCli | null = null;
    let said = 0;
    const version = cachedInstalledVersion({ read: async () => current, ttlMs: 10, now: () => clock, onUnreadable: () => said++ });
    expect(await version()).toBeNull();
    for (let i = 0; i < 5; i++) {
      clock += 20;
      expect(await version()).toBeNull();
    }
    expect(said).toBe(1);
    current = cli("0.20.0");
    clock += 20;
    expect(await version()).toBe("0.20.0");
    current = null;
    clock += 20;
    expect(await version()).toBeNull();
    expect(said).toBe(2);
  });

  it("answers null when the read throws", async () => {
    const version = cachedInstalledVersion({ read: async () => Promise.reject(new Error("gone")) });
    expect(await version()).toBeNull();
  });
});

// The guard is process-wide: each of these runs alone (it.serial), and turns it off after itself.
describe("the write guard", () => {
  const drift: RunningCodeDrift = { reason: "version", running: "0.8.0", installed: { version: "0.9.0", spec: "0.15.0" } };
  const scratch: string[] = [];

  afterEach(async () => {
    enableRunningCodeGuard(false);
    await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it.serial("is off until a process turns it on, with the check it reads drift with", async () => {
    await expect(assertRunningCodeInstalled()).resolves.toBeUndefined();
    expect(() => enableRunningCodeGuard(true)).toThrow("needs the check");
  });

  it.serial("checks a commit once, at its start: refused then, or never during it", async () => {
    let next: RunningCodeDrift | null = null;
    enableRunningCodeGuard(true, async () => next);
    let ran = false;
    await withRunningCodeChecked(async () => {
      next = drift;
      // Past the recheck interval: outside the commit this would be refused.
      await assertRunningCodeInstalled(Date.now() + 10_000);
      ran = true;
    });
    expect(ran).toBe(true);
    await expect(assertRunningCodeInstalled(Date.now() + 20_000)).rejects.toBeInstanceOf(RunningCodeChangedError);

    let called = false;
    await expect(
      withRunningCodeChecked(async () => {
        called = true;
      })
    ).rejects.toBeInstanceOf(RunningCodeChangedError);
    expect(called).toBe(false);
  });

  it.serial("finishes a check with the guard it started with, even if it is turned off meanwhile", async () => {
    let release!: (value: RunningCodeDrift | null) => void;
    enableRunningCodeGuard(true, () => new Promise((resolve) => (release = resolve)));
    const pending = assertRunningCodeInstalled(1_000);
    enableRunningCodeGuard(false);
    release(drift);
    await expect(pending).rejects.toBeInstanceOf(RunningCodeChangedError);
    await expect(assertRunningCodeInstalled(2_000_000)).resolves.toBeUndefined();
  });

  it.serial("refuses with both versions and the restart once drift is found, and keeps refusing", async () => {
    let checks = 0;
    enableRunningCodeGuard(true, async () => {
      checks++;
      return drift;
    });
    const refusal = await assertRunningCodeInstalled(1_000).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(RunningCodeChangedError);
    const message = (refusal as Error).message;
    expect(message).toContain("runs CLI 0.8.0, and CLI 0.9.0 is installed now");
    expect(message).toContain("Nothing was written: the old code would stamp cli_version 0.8.0");
    // The CLI command that finishes the write comes first; the restart is named too, and says what it stops.
    const { suggestions, restart } = refusal as RunningCodeChangedError;
    expect(suggestions?.[0]).toContain("dr changeset apply <name>");
    expect(suggestions?.[1]).toContain("dr serve --restart");
    expect(restart).toBe(RESTART_DR_PROCESS);
    await expect(assertRunningCodeInstalled(10_000_000)).rejects.toBeInstanceOf(RunningCodeChangedError);
    expect(checks).toBe(1);
  });

  it.serial("reuses a clean check for two seconds, then checks again", async () => {
    let next: RunningCodeDrift | null = null;
    let checks = 0;
    enableRunningCodeGuard(true, async () => {
      checks++;
      return next;
    });
    await assertRunningCodeInstalled(10_000);
    next = drift;
    await assertRunningCodeInstalled(11_000);
    expect(checks).toBe(1);
    await expect(assertRunningCodeInstalled(12_000)).rejects.toBeInstanceOf(RunningCodeChangedError);
    expect(checks).toBe(2);
  });

  it.serial("stops a model save before it writes anything", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dr-running-code-"));
    scratch.push(root);
    const model = await Model.init(root, { name: "guarded", version: "1.0.0", specVersion: "0.15.0" });
    enableRunningCodeGuard(true, async () => drift);
    await expect(model.saveManifest()).rejects.toBeInstanceOf(RunningCodeChangedError);
    enableRunningCodeGuard(false);
    await expect(model.saveManifest()).resolves.toBeUndefined();
  });

  it.serial("refuses to create a changeset, so a plan isn't staged on old code (#1849)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dr-running-code-"));
    scratch.push(root);
    const model = await Model.init(root, { name: "guarded", version: "1.0.0", specVersion: "0.15.0" });
    const manager = new StagingAreaManager(root, model);
    enableRunningCodeGuard(true, async () => drift);
    try {
      const refusal = await manager.create("stale-plan").catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(RunningCodeChangedError);
      expect((refusal as RunningCodeChangedError).suggestions?.join(" ")).toContain("dr changeset apply");
    } finally {
      enableRunningCodeGuard(false);
    }
    await expect(manager.create("fresh-plan")).resolves.toBeDefined();
  });

  it.serial("names the installed CLI's command for the write the tool was making (#2181)", async () => {
    enableRunningCodeGuard(true, async () => drift);
    try {
      const refusalOf = async (tool?: string) => {
        const run = () => assertRunningCodeInstalled(1_000_000).catch((error: unknown) => error as RunningCodeChangedError);
        return tool ? withWritingTool(tool, run) : run();
      };
      const add = await refusalOf("model_add");
      expect(add.suggestions?.[0]).toContain("`dr add <layer> <type> <name>");
      expect((await refusalOf("relationship_add")).suggestions?.[0]).toContain("`dr relationship add <source> <target> --predicate");
      expect((await refusalOf("changeset_create")).suggestions?.[0]).toContain("`dr changeset create <name> --intent");
      expect((await refusalOf("changeset_commit")).suggestions?.[0]).toContain("`dr changeset apply <name>`");
      // A tool no dr command does the work of, and a write outside a tool: the commands that stage and land.
      for (const general of [await refusalOf("changeset_merge"), await refusalOf()]) {
        expect(general.suggestions?.[0]).toContain("`dr add`");
        expect(general.suggestions?.[0]).toContain("`dr relationship add`");
        expect(general.suggestions?.[0]).toContain("`dr changeset apply <name>`");
      }
      // Every refusal still says how to get onto the installed CLI.
      expect(add.suggestions?.[1]).toContain(RESTART_DR_PROCESS);
    } finally {
      enableRunningCodeGuard(false);
    }
  });

  it("names dr serve --restart for the same version installed or built again, which no version compare moves a session off", () => {
    expect(restartAdvice({}, { reason: "rewritten" })).toContain("a process on the rebuilt CLI");
    expect(restartAdvice({}, { reason: "version" })).toBe(RESTART_DR_PROCESS);
    expect(restartAdvice({}, null)).toBe(RESTART_DR_PROCESS);
  });

  it("has a command for each tool that stages, updates, deletes or lands, and none for one that has no CLI twin", () => {
    for (const tool of ["model_add", "model_update", "model_delete", "relationship_add", "relationship_delete", "changeset_create", "changeset_unstage", "changeset_commit"]) {
      expect(cliFallbackFor(tool)).toContain("`dr ");
    }
    expect(cliFallbackFor("changeset_commit_part")).toContain("cannot choose a part");
    expect(cliFallbackFor("changeset_merge")).toBeNull();
    expect(cliFallbackFor(undefined)).toBeNull();
  });

  it.serial("lets work through that writes nothing that lasts, and only that work (#2181)", async () => {
    enableRunningCodeGuard(true, async () => drift);
    try {
      await expect(withRunningCodeGuardSuspended(() => assertRunningCodeInstalled(1_000_000))).resolves.toBeUndefined();
      await expect(assertRunningCodeInstalled(1_000_001)).rejects.toBeInstanceOf(RunningCodeChangedError);
    } finally {
      enableRunningCodeGuard(false);
    }
  });
});
