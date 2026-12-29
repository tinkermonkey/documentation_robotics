/** Every test's git runs without the developer's global and system config, however a test starts it (#2778). */
import { describe, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";

const ARGS = ["config", "--list", "--show-scope"];
/** The settings git reads for a child process from outside the repository it runs in. */
const outside = (listed: string) => listed.split("\n").filter((line) => /^(global|system)\t/.test(line));

describe("the tests' git config (#2778)", () => {
  // None of these passes `env`: the variables have to be in the environment the process started with.
  it("has no global or system settings, through any way of starting git", () => {
    expect(outside(spawnSync("git", ARGS, { encoding: "utf-8" }).stdout)).toEqual([]);
    expect(outside(execFileSync("git", ARGS, { encoding: "utf-8" }))).toEqual([]);
    expect(outside(Bun.spawnSync(["git", ...ARGS]).stdout.toString())).toEqual([]);
    expect(Bun.spawnSync(["sh", "-c", 'printf %s "$GIT_CONFIG_GLOBAL $GIT_CONFIG_NOSYSTEM"']).stdout.toString()).toBe("/dev/null 1");
  });
});
