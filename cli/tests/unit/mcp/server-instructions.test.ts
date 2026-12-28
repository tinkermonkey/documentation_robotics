/**
 * The server instructions are the agent's map of the tools: they must fit Claude Code's cap and
 * name only tools the server registers.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { SERVER_INSTRUCTIONS, SERVER_INSTRUCTIONS_CAP } from "../../../src/mcp/server-instructions.js";
import { registeredTools, registeredToolNames } from "../../../src/mcp/tool-registry.js";
import { reviewOpenTool } from "../../../src/mcp/tools/review-open.js";

const TOOL_GROUPS = /\b(?:model|changeset|relationship|spec|annotation|chat|project|codebase|review)_[a-z_]+\b/g;

const ROOT = path.resolve(import.meta.dir, "..", "..", "..", "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

/** How many of the longest sections a size report names. */
const LONGEST_SECTIONS = 3;

/**
 * The instructions' size against the cap, and where the characters are: each non-empty line is a
 * section (a paragraph, or one numbered step of the plan), labelled by its first words. Said by
 * the length test, so the next person to edit the text sees the headroom, and when it is over,
 * which sections to look at first.
 */
function sizeReport(text: string, cap: number) {
  const sections = text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => ({
      label: line.slice(0, 48).trimEnd(),
      length: line.length,
    }))
    .sort((a, b) => b.length - a.length);
  const headroom = cap - text.length;
  const longest = sections
    .slice(0, LONGEST_SECTIONS)
    .map((section) => `"${section.label}" (${section.length})`)
    .join(", ");
  const summary =
    headroom >= 0 ? `${text.length} of ${cap} characters, ${headroom} of headroom.` : `${text.length} characters, ${-headroom} over the ${cap} cap.`;
  const advice =
    headroom >= 0
      ? ""
      : " Move detail the skills (integrations/claude_code), a tool's answer (interpret, nextStep) or its description already carry out of the instructions; never drop a rule only they state.";
  return {
    headroom,
    message: `${summary} Longest sections: ${longest}.${advice}`,
  };
}

describe("SERVER_INSTRUCTIONS", () => {
  it("fits within Claude Code's 4096-character cap on server instructions", () => {
    const report = sizeReport(SERVER_INSTRUCTIONS, SERVER_INSTRUCTIONS_CAP);
    console.log(`SERVER_INSTRUCTIONS: ${report.message}`);
    if (report.headroom < 0) throw new Error(`SERVER_INSTRUCTIONS is over its cap: ${report.message}`);
    expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(SERVER_INSTRUCTIONS_CAP);
  });

  it("reports its headroom, and names the longest sections when over the cap (#2559)", () => {
    expect(SERVER_INSTRUCTIONS_CAP).toBe(4096);
    const text = ["short one", "x".repeat(50), "y".repeat(200), "z".repeat(120), "w".repeat(10)].join("\n\n");
    const under = sizeReport(text, 1000);
    expect(under.headroom).toBe(1000 - text.length);
    expect(under.message).toContain(`${text.length} of 1000 characters, ${1000 - text.length} of headroom`);
    const over = sizeReport(text, 300);
    expect(over.headroom).toBeLessThan(0);
    expect(over.message).toContain(`${text.length} characters, ${text.length - 300} over the 300 cap`);
    // The longest first, three of them, by length.
    expect(over.message).toContain(`"${"y".repeat(48)}" (200), "${"z".repeat(48)}" (120), "${"x".repeat(48)}" (50)`);
    expect(over.message).not.toContain("short one");
    expect(over.message).toContain("never drop a rule only they state");
  });

  it("names only registered tools", () => {
    const registered = new Set(registeredToolNames());
    const named = [...new Set(SERVER_INSTRUCTIONS.match(TOOL_GROUPS) ?? [])];
    expect(named.length).toBeGreaterThan(10);
    expect(named.filter((name) => !registered.has(name))).toEqual([]);
  });

  it("names only arguments its tools take, so every call it spells out works (#2559)", () => {
    // The arguments the text spells out, by tool: each must be in the text and in the tool's input schema.
    const named: Record<string, string[]> = {
      project_status: ["task"],
      project_upgrade: ["apply"],
      changeset_brief: ["sections", "unwiredLayers", "layers"],
      changeset_unstage: ["changes"],
      changeset_verify: ["against"],
      changeset_commit: ["changesets"],
      codebase_index: ["wait", "status"],
      codebase_extract: ["since", "decide"],
      codebase_query: ["view", "cypher"],
      model_add: ["elements", "relationships"],
      relationship_add: ["relationships"],
    };
    const tools = new Map(registeredTools().map((tool) => [tool.name, Object.keys(tool.inputSchema ?? {})]));
    for (const [tool, args] of Object.entries(named)) {
      expect(tools.has(tool), `${tool} is registered`).toBe(true);
      for (const arg of args) {
        expect(SERVER_INSTRUCTIONS, `the text names ${tool}'s ${arg}`).toContain(arg);
        expect(tools.get(tool), `${tool} takes ${arg}`).toContain(arg);
      }
    }
  });

  it("lands a change with the code that builds it, with git and the PR as the gate (#1419, #1449)", () => {
    expect(SERVER_INSTRUCTIONS).toContain("changeset_commit, with the code that builds it");
    expect(SERVER_INSTRUCTIONS).toContain("git and the PR are the gate");
    expect(SERVER_INSTRUCTIONS).toContain("changesets: [...] lands several in order");
    // The result's filesToCommit is the landing's own answer, and the plan skill and command say to commit it (#2559).
    expect(SERVER_INSTRUCTIONS).not.toContain("filesToCommit");
    expect(read("integrations/claude_code/skills/dr_change_planning/SKILL.md")).toContain("`filesToCommit`");
    expect(read("integrations/claude_code/commands/dr-plan.md")).toContain("`filesToCommit`");
    expect(SERVER_INSTRUCTIONS).not.toContain("Never land on your own initiative");
    expect(SERVER_INSTRUCTIONS).not.toContain("confirmToken");
    expect(SERVER_INSTRUCTIONS).not.toContain("in a dialog");
  });

  it("starts the session with project_status", () => {
    expect(SERVER_INSTRUCTIONS).toContain("Start with project_status");
  });

  it("has the agent confirm the model's name and bootstrap or grow, but create changesets without asking (#1449)", () => {
    expect(SERVER_INSTRUCTIONS).toContain("Confirm with the user");
    expect(SERVER_INSTRUCTIONS).toContain("the model's name (project_init)");
    expect(SERVER_INSTRUCTIONS).toContain("bootstrap the model from the code now or grow it with each change");
    expect(SERVER_INSTRUCTIONS).toContain("A changeset is a communication tool, not a gate");
    expect(SERVER_INSTRUCTIONS).toContain("without asking for any change planned or discussed");
    expect(SERVER_INSTRUCTIONS).not.toContain("a changeset's name and intent (changeset_create)");
  });

  it("waits on the index with wait: 30 rather than polling in a loop", () => {
    expect(SERVER_INSTRUCTIONS).toContain("codebase_index runs in the background: wait: 30");
    expect(SERVER_INSTRUCTIONS).toContain("status: true and wait: 30");
    expect(SERVER_INSTRUCTIONS).not.toContain("about every 30 seconds");
  });

  it("stages many changes in one call", () => {
    expect(SERVER_INSTRUCTIONS).toContain("model_add with elements: [...]");
    expect(SERVER_INSTRUCTIONS).toContain('sourceProvenance: "extracted"');
    expect(SERVER_INSTRUCTIONS).toContain("relationship_add with relationships: [...]");
  });

  it("reads the compact brief, asking for detail only when needed", () => {
    // The build reads only the changes section, in 15 KB pages or one layer at a time for a large plan (track C, #2541).
    expect(SERVER_INSTRUCTIONS).not.toContain('detail: "full"');
    expect(SERVER_INSTRUCTIONS).toContain("15 KB pages");
    expect(SERVER_INSTRUCTIONS).toContain("one at a time");
  });

  it("builds from the brief's layers, verifies against an extracted as-built, and answers comments", () => {
    // Track C's brief (PR 1066): the build reads sections: ["changes"], and sections returns only
    // what it names, so unwired is listed with a filter.
    expect(SERVER_INSTRUCTIONS).toContain('sections: ["changes"]');
    expect(SERVER_INSTRUCTIONS).toContain('layers: ["<layer>"]');
    expect(SERVER_INSTRUCTIONS).toContain('sections: ["unwired"], unwiredLayers: [...]');
    expect(SERVER_INSTRUCTIONS).not.toContain('sections: ["layers"]');
    expect(SERVER_INSTRUCTIONS).not.toContain('unwired: "summary"');
    expect(SERVER_INSTRUCTIONS).toContain("never written by hand");
    expect(SERVER_INSTRUCTIONS).toContain("Unverifiable items need no plan edit");
    expect(SERVER_INSTRUCTIONS).toContain("answer with annotation_reply");
  });

  it("verifies only after the build is committed, and lands the plan, not the as-built (round 2)", () => {
    expect(SERVER_INSTRUCTIONS).toContain("Don't extract or verify during the build");
    expect(SERVER_INSTRUCTIONS).toContain("Verify as its own step, once the build's code is committed to git");
    expect(SERVER_INSTRUCTIONS).toContain("The plan stays active: changeset_activate the as-built to model_add into it, then the plan again");
    expect(SERVER_INSTRUCTIONS).toContain("never written by hand or copied from the plan");
    expect(SERVER_INSTRUCTIONS).toContain("the as-built changeset is a record, never landed");
    expect(SERVER_INSTRUCTIONS).toContain("Ask the user about cards you can't place, in one short list");
    expect(SERVER_INSTRUCTIONS).toContain("changeset_unstage (changes: [...] for several)");
  });

  it("follows nextStep.also, and asks for missing .cbmignore lines only on a file the developer owns (track A, #1300)", () => {
    expect(SERVER_INSTRUCTIONS).toContain("nextStep.also");
    expect(SERVER_INSTRUCTIONS).toContain("ignoreFile.missing: lines for the user to add.");
  });

  it("leaves an extract's intent, acceptLinks and acceptDeletes to the extract skill and tool, which say them (track B, #1154, #2559)", () => {
    expect(SERVER_INSTRUCTIONS).not.toContain("with intent it makes a changeset");
    const skill = read("integrations/claude_code/skills/dr_extract/SKILL.md");
    expect(skill).toContain("`intent` of one or two sentences");
    expect(skill).toContain("`acceptLinks`");
    expect(skill).toContain("`acceptDeletes`");
    const extract = registeredTools().find((tool) => tool.name === "codebase_extract")!;
    expect(extract.description).toContain("is also created by intent");
  });

  it("says extraction only suggests and the agent interprets, for model the code and for verify (#1463, #1492)", () => {
    expect(SERVER_INSTRUCTIONS).toContain("codebase_extract is a head start, and you interpret");
    expect(SERVER_INSTRUCTIONS).toContain("Rules only suggest");
    expect(SERVER_INSTRUCTIONS).toContain("nothing is staged until you decide");
    expect(SERVER_INSTRUCTIONS).toContain('accept the suggestions you agree with in bulk (decide, as: "suggestion"');
    expect(SERVER_INSTRUCTIONS).toContain("accounts for every change in the diff, checked by reading the code");
    // What a suggestion changes with the code and the rules behind it, so it is never kept as a rule: keep is the tool's to say.
    expect(SERVER_INSTRUCTIONS).not.toContain("keep: true records a rule");
    expect(SERVER_INSTRUCTIONS).not.toContain("what the rules decide");
    expect(SERVER_INSTRUCTIONS).not.toContain("decide them by rule");
  });

  it("sends the agent to the interpret block first, for extract and both verifies (#1580)", () => {
    expect(SERVER_INSTRUCTIONS).toContain("Every codebase_extract, codebase_verify and changeset_verify answer carries interpret: read it first.");
  });

  it("review_open's description never sends the human to the CLI", () => {
    expect(reviewOpenTool.description).not.toContain("dr visualize");
    expect(reviewOpenTool.description).not.toContain("dr serve");
    expect(reviewOpenTool.description).toContain("never send them to the CLI");
  });

  it("says which layers codebase_verify checks, and that a layer it could not check whole is not in step", () => {
    expect(SERVER_INSTRUCTIONS).toContain("codebase_verify checks api, data-store, technology and testing");
    expect(SERVER_INSTRUCTIONS).toContain("(partial or not_checked is not in step)");
    expect(SERVER_INSTRUCTIONS).not.toContain("checks only the API layer");
  });

  it("names no dr command, not even as the fallback for a refused commit (round 3)", () => {
    // A dr subcommand is one of the CLI's command words; "dr command" and "run dr for" are prose.
    const commands = SERVER_INSTRUCTIONS.match(/\bdr (?:changeset|visualize|upgrade|init|analyzer|validate|add|update|claude)\b[^.,;]*/g) ?? [];
    expect(commands).toEqual([]);
    const fallback = SERVER_INSTRUCTIONS.indexOf("can't land");
    expect(SERVER_INSTRUCTIONS.indexOf("Apply in the viewer (review_open)", fallback)).toBeGreaterThan(fallback);
    expect(SERVER_INSTRUCTIONS).toContain("never the dr CLI");
  });
});
