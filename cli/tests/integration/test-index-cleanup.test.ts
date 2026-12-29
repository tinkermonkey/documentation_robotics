/**
 * A test's temporary project leaves no code index behind (#2513). Needs codebase-memory-mcp, so it is skipped
 * where the analyzer isn't installed.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createTempWorkdir, indexesOf, runDr } from "../helpers/cli-runner.js";

const installed = spawnSync("codebase-memory-mcp", ["--version"], { stdio: "pipe" }).error === undefined;

describe.skipIf(!installed)("a test's code index goes with its folder (needs codebase-memory-mcp)", () => {
  it("deletes the index of a temporary project when the project is cleaned up", async () => {
    const dir = await createTempWorkdir();
    const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { cwd: dir.path, encoding: "utf-8" });
    try {
      await mkdir(join(dir.path, "src"), { recursive: true });
      await writeFile(join(dir.path, "src/a.ts"), "export const a = () => 1;\n");
      run("git", ["init", "-q"]);
      run("git", ["add", "-A"]);
      run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "code"]);
      await runDr(["init", "--name", "indexed"], { cwd: dir.path, throwOnError: true });
      await runDr(["analyzer", "discover"], { cwd: dir.path, throwOnError: true });
      await runDr(["analyzer", "index"], { cwd: dir.path, throwOnError: true });
      expect(indexesOf(basename(dir.path))).toHaveLength(1);
    } finally {
      await dir.cleanup();
    }
    expect(indexesOf(basename(dir.path))).toEqual([]);
  }, 120_000);
});
