/**
 * /dr-extract and the shared dr_extract skill drive the extraction cascade, and says what every other agent-readable surface says
 * (CLAUDE.md, "Founding rule"): the cascade suggests, the agent interprets, what a tool can't
 * confirm is listed for the agent to check. #1600.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";

const ROOT = path.resolve(import.meta.dir, "..", "..", "..", "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

const SKILL = "integrations/shared/skills/dr_extract/SKILL.md";

describe("/dr-extract command", () => {
  const command = read("integrations/claude_code/commands/dr-extract.md");
  const text = read(SKILL);

  it("is a thin entry point to the dr_extract skill, carried by the plugin", () => {
    expect(command).toContain("`dr_extract` skill");
    for (const tool of ["codebase_index", "codebase_extract", "model_validate"]) expect(command).toContain(tool);
    const manifest = JSON.parse(read("integrations/claude_code/.claude-plugin/plugin.json"));
    expect(manifest.commands).toContain("./commands/dr-extract.md");
  });

  it("is shipped to both Claude Code and Copilot from one source", () => {
    for (const target of ["claude_code", "github_copilot"]) {
      const copy = read(`integrations/${target}/skills/dr_extract/SKILL.md`);
      expect(copy).toContain("Generated from integrations/shared/skills/dr_extract/SKILL.md");
      expect(copy).toContain("## 4. Decide every card");
    }
  });

  it("names only tools the dr MCP server registers", () => {
    const registered: string[] = [];
    new McpToolRegistry().registerAll({ registerTool: (name: string) => registered.push(name) } as any);
    const named = [...text.matchAll(/`((?:changeset|model|relationship|spec|review|gap|project|codebase)_[a-z_]+)`/g)].map((m) => m[1]);
    for (const tool of new Set(named)) expect(registered, tool).toContain(tool);
  });

  it("does both jobs: extract when empty, reconcile with since when not", () => {
    expect(text).toContain("**No elements, or the user asked for a rebuild: Extract.**");
    expect(text).toContain("Reconcile");
    expect(text).toContain("`since`");
    expect(text).not.toMatch(/\bdr add\b[^`]*--/);
  });

  it("runs the cascade through the MCP tools, in order", () => {
    const order = ["codebase_index", "codebase_extract", "acceptLinks", "codebase_verify"].map((t) => text.indexOf(t));
    for (const i of order) expect(i).toBeGreaterThan(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("makes the agent the interpreter of every card", () => {
    expect(text).toContain("it decides nothing");
    expect(text).toContain("Decide every card");
    expect(text).toContain("never accepted away");
    expect(text).toContain('as: "suggestion"');
  });

  it("has no escalation band, Tier 2 or analyzer pre-briefs left", () => {
    expect(text).not.toMatch(/tier 2|pre-brief|escalat|recipe mode|--tech/i);
  });

  it("is not described as consuming pre-briefs anywhere in the shipped guides", () => {
    for (const rel of [
      "integrations/claude_code/commands/dr-analyzer.md",
      "integrations/claude_code/docs/README.md",
      "integrations/claude_code/docs/QUICK_START.md",
      "integrations/claude_code/docs/END_TO_END_WALKTHROUGH.md",
    ]) {
      expect(read(rel)).not.toMatch(/consumes? (analyzer )?pre-briefs|Recipe Mode/i);
    }
  });
});

describe("/dr-verify command and the dr_verify skill", () => {
  const command = read("integrations/claude_code/commands/dr-verify.md");
  const skill = read("integrations/shared/skills/dr_verify/SKILL.md");

  it("is carried by the plugin and is read-only", () => {
    const manifest = JSON.parse(read("integrations/claude_code/.claude-plugin/plugin.json"));
    expect(manifest.commands).toContain("./commands/dr-verify.md");
    expect(command).toContain("read-only");
    expect(skill).toContain("reports; it changes nothing");
    for (const writer of ["changeset_create", "decide", "model_add", "acceptLinks"]) {
      expect(skill.replace(/`dr_extract`[^\n]*/g, "")).not.toContain(`\`${writer}\``);
    }
  });

  it("hands fixing to /dr-extract and is named where an agent starts", () => {
    expect(command).toContain("/dr-extract");
    expect(skill).toContain("dr_extract");
    expect(read("cli/src/mcp/server-instructions.ts")).toContain("/dr-verify");
    expect(read("integrations/shared/skills/dr_extract/SKILL.md")).toContain("dr_verify");
  });

  it("has a copy in both integrations", () => {
    for (const target of ["claude_code", "github_copilot"]) {
      expect(read(`integrations/${target}/skills/dr_verify/SKILL.md`)).toContain("Generated from integrations/shared/skills/dr_verify/SKILL.md");
    }
  });
});
