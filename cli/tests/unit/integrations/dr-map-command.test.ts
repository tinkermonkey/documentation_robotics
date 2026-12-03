/**
 * /dr-map drives the extraction cascade, and says what every other agent-readable surface says
 * (CLAUDE.md, "Founding rule"): the cascade suggests, the agent interprets, what a tool can't
 * confirm is listed for the agent to check. #1600.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..", "..", "..", "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("/dr-map command", () => {
  const text = read("integrations/claude_code/commands/dr-map.md");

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
