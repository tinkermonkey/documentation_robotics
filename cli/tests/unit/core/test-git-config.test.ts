/** Every test's git runs without the developer's global and system config, however a test starts it (#2778). */
import { describe, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";

const ARGS = ["config", "--list", "--show-scope"];
/** The settings git reads for a child process from outside the repository it runs in. */
const outside = (listed: string) => listed.split("\n").filter((line) => /^(global|system)\t/.test(line));

describe("the tests' git config (#2778)", () => {
  // None of these passes `env`: the variables have to be in the environment the process started with.
  it("has no global or system settings, through any way of starting git", () => {
    const listed = [
      spawnSync("git", ARGS, { encoding: "utf-8" }).stdout,
      execFileSync("git", ARGS, { encoding: "utf-8" }),
      Bun.spawnSync(["git", ...ARGS]).stdout.toString(),
    ];
    // A GIT_CONFIG_GLOBAL the developer exported is their choice for the run: it wins over cli/.env.test.
    const global = process.env.GIT_CONFIG_GLOBAL;
    expect(Bun.spawnSync(["sh", "-c", 'printf %s "$GIT_CONFIG_GLOBAL"']).stdout.toString()).toBe(global!);
    // Where git looks for its default ignore and attributes files: set before the tests started, not the home folder's.
    expect(Bun.spawnSync(["sh", "-c", 'printf %s "$XDG_CONFIG_HOME"']).stdout.toString()).not.toBe("");
    for (const output of listed) {
      expect(outside(output).filter((line) => global === "/dev/null" || line.startsWith("system\t"))).toEqual([]);
    }
  });
});
