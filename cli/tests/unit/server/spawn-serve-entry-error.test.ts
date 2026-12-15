/**
 * spawnServeEntry keeps the child's `error` event (#2234): a process that never spawned is reported
 * with its cause, in the log and to the caller, not as "exited with code 1" with nothing to read.
 * (`application.applicationfunction.spawn-serve-entry`)
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeEntryExit, spawnServeEntry } from "../../../src/commands/serve.js";

const scratches: string[] = [];
afterAll(async () => {
  for (const dir of scratches.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("spawnServeEntry when the process can't be spawned", () => {
  it("keeps the error for the caller and writes it to the log", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "dr-spawn-error-"));
    scratches.push(scratch);
    const logPath = join(scratch, "serve.log");
    // A working directory that does not exist: spawn emits `error` (ENOENT) instead of starting a child.
    const entry = spawnServeEntry({
      farm: { root: scratch, file: join(scratch, "farm.yaml"), source: "env" },
      foreground: false,
      env: {},
      cwd: join(scratch, "no-such-folder"),
      logPath,
    });
    expect(await entry.exited).toBe(1);
    expect(entry.startError?.()?.message).toContain("ENOENT");
    expect(describeEntryExit(entry, 1)).toContain("could not be started");
    expect(describeEntryExit(entry, 1)).toContain("ENOENT");
    const log = await readFile(logPath, "utf8");
    expect(log).toContain("could not start");
    expect(log).toContain("ENOENT");
  });

  it("reports an ordinary exit with its code", () => {
    expect(describeEntryExit({ startError: () => undefined }, 3)).toBe("exited with code 3");
    expect(describeEntryExit({}, 1)).toBe("exited with code 1");
  });
});
