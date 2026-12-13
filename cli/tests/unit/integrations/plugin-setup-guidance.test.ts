/**
 * What an agent reads when a session has no dr tools (#2016), and the stale commit text (#1936):
 * the commands and skills that need the dr MCP server say, up front, how to find the tools and what
 * to install when there are none; nothing in the integrations or docs mentions a commit token.
 */

import { describe, it, expect } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

/** Every file under a folder, as paths relative to the repo root. */
function files(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = `${dir}/${name}`;
    return statSync(join(ROOT, path)).isDirectory() ? files(path) : [path];
  });
}

const NEEDS_TOOLS = [
  "integrations/claude_code/commands/dr-plan.md",
  "integrations/claude_code/commands/dr-extract.md",
  "integrations/claude_code/commands/dr-verify.md",
  "integrations/claude_code/skills/dr_change_planning/SKILL.md",
  "integrations/shared/skills/dr_extract/SKILL.md",
  "integrations/shared/skills/dr_verify/SKILL.md",
  "integrations/shared/skills/dr_changeset_reviewer/SKILL.md",
];

describe("what a session without the dr tools is told", () => {
  for (const path of NEEDS_TOOLS) {
    it(`${path} names the plugin's tools, ToolSearch, the install and a new session`, () => {
      const text = read(path).replace(/\s+/g, " ");
      expect(text).toContain("mcp__plugin_dr_dr__");
      expect(text).toContain("ToolSearch");
      expect(text).toContain("claude plugin install dr@documentation-robotics --scope user");
      expect(text).toMatch(/new session/);
    });
  }

  it("MCP_SERVER.md says the same in one place, and that the server runs the installed CLI", () => {
    const text = read("integrations/claude_code/docs/MCP_SERVER.md");
    expect(text).toContain("### No dr tools in the session?");
    expect(text).toContain("ToolSearch");
    expect(text).toContain("`claude plugin list`");
    expect(text).toMatch(/runs the installed CLI/);
  });

  it("the plugin registers the dr server as `dr mcp`, which is what the tool names come from", () => {
    const manifest = JSON.parse(read("integrations/claude_code/.claude-plugin/plugin.json"));
    expect(manifest.mcpServers.dr).toEqual({ command: "dr", args: ["mcp"] });
    expect(manifest.name).toBe("dr");
  });
});

describe("no commit token (#1936)", () => {
  it("is mentioned in no skill, command, agent or integration doc", () => {
    const paths = [...files("integrations"), ...files("docs")].filter((path) => /\.(md|json|ts|sh)$/.test(path));
    const offenders = paths.filter((path) => existsSync(join(ROOT, path)) && /confirm.?token/i.test(read(path)));
    expect(offenders).toEqual([]);
  });

  it("MCP_SERVER.md says changeset_commit is a tool", () => {
    const text = read("integrations/claude_code/docs/MCP_SERVER.md");
    expect(text).not.toMatch(/is not a tool/);
    expect(text).toContain("`changeset_commit`");
  });
});
