/**
 * A project whose .git is there and git can't read it (#2745): what git tracks under .dr/ is
 * unknown, so `dr upgrade` and `project_upgrade` stop before they write anything.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempWorkdir, runDr, stripAnsi } from "../../helpers/cli-runner.js";
import { resetProjectRoot } from "../../../src/mcp/project-root.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { projectUpgradeHandler } from "../../../src/mcp/tools/project-tools.js";

let dir: { path: string; cleanup: () => Promise<void> };

function git(...args: string[]): void {
  const result = spawnSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=test", ...args], {
    cwd: dir.path,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
}

const BROKEN: Array<[string, () => Promise<unknown>]> = [
  ["HEAD is missing", () => rm(join(dir.path, ".git/HEAD"))],
  ["HEAD is empty", () => writeFile(join(dir.path, ".git/HEAD"), "")],
  // Root reads through any mode, so there is nothing to see there
  ...(process.getuid?.() === 0
    ? []
    : [[".git can't be opened", () => chmod(join(dir.path, ".git"), 0o000)] as [string, () => Promise<unknown>]]),
];

beforeEach(async () => {
  dir = await createTempWorkdir();
  expect((await runDr(["init", "--name", "Unreadable"], { cwd: dir.path })).exitCode).toBe(0);
  await rm(join(dir.path, ".gitignore"), { force: true });
  await writeFile(join(dir.path, ".dr/manifest.json"), JSON.stringify({ specVersion: "0.8.4" }));
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "base");
  clearModelCache();
  resetProjectRoot();
});

afterEach(async () => {
  await chmod(join(dir.path, ".git"), 0o755).catch(() => {});
  resetProjectRoot();
  clearModelCache();
  await dir.cleanup();
});

async function untouched(): Promise<void> {
  expect(existsSync(join(dir.path, ".gitignore"))).toBe(false);
  expect(await readFile(join(dir.path, ".dr/manifest.json"), "utf-8")).toContain("0.8.4");
}

describe("an upgrade where git can't read the repository (#2745)", () => {
  for (const [name, breakIt] of BROKEN) {
    it(`dr upgrade stops and says what to do when ${name}`, async () => {
      await breakIt();
      for (const flags of [["--dry-run"], ["--yes"], ["--yes", "--model-only"]]) {
        const run = await runDr(["upgrade", ...flags], { cwd: dir.path });
        const output = stripAnsi(run.stdout + run.stderr);
        expect(run.exitCode).not.toBe(0);
        expect(output).toContain("git could not read the repository");
        expect(output).toContain("then run this again");
        expect(output).not.toContain("not committed");
        await untouched();
      }
    }, 30_000);

    it(`project_upgrade stops and says what to do when ${name}`, async () => {
      await breakIt();
      for (const args of [{}, { apply: true }, { apply: true, modelOnly: true }]) {
        const result = await projectUpgradeHandler({ rootPath: dir.path, ...args } as any);
        const text = result.content[0]!.text as string;
        expect(result.isError).toBe(true);
        expect(text).toContain("git could not read the repository");
        expect(text).toContain("then run this again");
        expect(text).not.toContain("not committed");
        await untouched();
      }
    }, 30_000);
  }
});
