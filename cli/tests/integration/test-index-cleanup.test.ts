/**
 * A test's temporary project leaves no code index behind (#2513). Needs codebase-memory-mcp, so it is skipped
 * where the analyzer isn't installed.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { createTempWorkdir, runDr } from "../helpers/cli-runner.js";

const installed = spawnSync("codebase-memory-mcp", ["--version"], { stdio: "pipe" }).error === undefined;

describe.skipIf(!installed)("a test's code index goes with its folder (needs codebase-memory-mcp)", () => {
  it("deletes the index of a temporary project when the project is cleaned up", async () => {
    const dir = await createTempWorkdir();
    const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { cwd: dir.path, encoding: "utf-8" });
    let index = "";
    try {
      await mkdir(join(dir.path, "src"), { recursive: true });
      await writeFile(join(dir.path, "src/a.ts"), "export const a = () => 1;\n");
      run("git", ["init", "-q"]);
      run("git", ["add", "-A"]);
      run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "code"]);
      await runDr(["init", "--name", "indexed"], { cwd: dir.path, throwOnError: true });
      await runDr(["analyzer", "discover"], { cwd: dir.path, throwOnError: true });
      await runDr(["analyzer", "index"], { cwd: dir.path, throwOnError: true });
      const project = realpathSync(dir.path).slice(1).replaceAll(sep, "-");
      index = join(process.env.CBM_CACHE_DIR || join(homedir(), ".cache", "codebase-memory-mcp"), `${project}.db`);
      expect(existsSync(index)).toBe(true);
    } finally {
      await dir.cleanup();
    }
    expect(existsSync(index)).toBe(false);
  }, 120_000);
});
