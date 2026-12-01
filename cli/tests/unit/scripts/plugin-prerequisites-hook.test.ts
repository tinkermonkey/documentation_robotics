/**
 * The dr plugin's SessionStart hook (integrations/claude_code/hooks): when `dr` or
 * `codebase-memory-mcp` is not on PATH the agent is told which, and how to install it; when both
 * are there the hook says nothing.
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const PLUGIN_DIR = resolve(import.meta.dir, "../../../../integrations/claude_code");
const SCRIPT = join(PLUGIN_DIR, "hooks/check-prerequisites.sh");

let scratch: string;

function binDir(...names: string[]): string {
  const dir = mkdtempSync(join(scratch, "bin-"));
  for (const name of names) {
    const file = join(dir, name);
    writeFileSync(file, "#!/bin/sh\nexit 0\n");
    chmodSync(file, 0o755);
  }
  return dir;
}

function run(path: string) {
  return spawnSync("/bin/sh", [SCRIPT], { env: { PATH: path }, encoding: "utf-8" });
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "dr-plugin-hook-"));
  mkdirSync(scratch, { recursive: true });
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("plugin SessionStart prerequisites hook", () => {
  it("is registered by the plugin's hooks.json", () => {
    const hooks = JSON.parse(readFileSync(join(PLUGIN_DIR, "hooks/hooks.json"), "utf-8"));
    const command = hooks.hooks.SessionStart[0].hooks[0].command;
    expect(command).toContain("${CLAUDE_PLUGIN_ROOT}/hooks/check-prerequisites.sh");
  });

  it("says nothing when both programs are on PATH", () => {
    const result = run(binDir("dr", "codebase-memory-mcp"));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });

  it("names both programs and the install command when neither is on PATH", () => {
    const result = run(binDir());
    expect(result.status).toBe(0);
    const context: string = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    expect(JSON.parse(result.stdout).hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(context).toContain("dr (");
    expect(context).toContain("codebase-memory-mcp (");
    expect(context).toContain("npm install -g @documentation-robotics/cli codebase-memory-mcp");
  });

  it("names only the missing program", () => {
    const result = run(binDir("dr"));
    const context: string = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    expect(context).toContain("codebase-memory-mcp (");
    expect(context).not.toContain("dr (the dr MCP server");
  });
});
