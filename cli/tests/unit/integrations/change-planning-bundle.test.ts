/**
 * The change-planning integration (/dr-plan and the dr_change_planning skill) walks the loop in
 * docs/CHANGE_MODELING.md through the dr MCP server. These tests keep it honest: every MCP tool it
 * names must be one the server registers, it never tells the agent to apply, and it commits only
 * when the human asks and confirms.
 */
import { describe, it, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";

const integrations = join(import.meta.dir, "../../../../integrations");
const FILES = {
  command: join(integrations, "claude_code/commands/dr-plan.md"),
  claudeSkill: join(
    integrations,
    "claude_code/skills/dr_change_planning/SKILL.md"
  ),
  copilotSkill: join(
    integrations,
    "github_copilot/skills/dr_change_planning/SKILL.md"
  )
};

function registeredToolNames(): Set<string> {
  const names: string[] = [];
  new McpToolRegistry().registerAll({
    registerTool: (name: string) => names.push(name)
  } as any);
  return new Set(names);
}

/** Backticked names that look like dr MCP tools, e.g. `changeset_brief`. */
function namedTools(text: string): string[] {
  const pattern =
    /`((?:changeset|model|relationship|annotation|spec|chat|review|gap)_[a-z_]+)`/g;
  return [...new Set([...text.matchAll(pattern)].map((m) => m[1]))];
}

describe("change-planning integration", () => {
  const registered = registeredToolNames();

  for (const [label, path] of Object.entries(FILES)) {
    describe(label, () => {
      it("exists", () => {
        expect(existsSync(path)).toBe(true);
      });

      const text = existsSync(path)
        ? readFileSync(path, "utf-8").replace(/\r\n/g, "\n")
        : "";

      it("names only tools the dr MCP server registers", () => {
        const tools = namedTools(text);
        expect(tools.length).toBeGreaterThan(5);
        const unknown = tools.filter((t) => !registered.has(t));
        expect(unknown).toEqual([]);
      });

      it("walks the whole loop", () => {
        for (const tool of [
          "changeset_create",
          "spec_type",
          "changeset_brief",
          "changeset_impact",
          "changeset_verify",
          "annotation_list",
          "review_open"
        ]) {
          expect(text, `${label} should mention ${tool}`).toContain(
            `\`${tool}\``
          );
        }
        // The viewer is reached through review_open; the user never needs `dr visualize`.
        expect(text).toContain("in the viewer");
        expect(text).not.toContain("dr visualize");
      });

      it("creates the changeset without asking, from what was asked (D4, #1449)", () => {
        expect(text).toMatch(/without asking/);
        expect(text).toMatch(/communication tool, not a gate/);
        expect(text).not.toMatch(/confirm both\s+with the (?:human|user)/);
        // The intent is markdown, in a shape the skill shows (#1210), and is passed as intent (#1433)
        expect(text).toContain("**Done when**");
        expect(text).toMatch(/`intent`/);
        expect(text).toContain("`project_init`");
        expect(text).toMatch(
          /bootstrap\s+(?:the model\s+)?(?:it\s+)?from the code/
        );
      });

      it("waits on the index instead of polling, and stages in batches", () => {
        expect(text).toContain("`wait: 30`");
        expect(text).not.toContain("polling with `status: true`");
        expect(text).toContain("`elements: [...]`");
        expect(text).toMatch(
          /`relationships: \[(?:\.\.\.|\{source, predicate, target, properties\?\})\]`/
        );
        // Cards are placed with decide, whose decisions stand in later runs (#2454); model_add is for what no card shows.
        expect(text).toMatch(/with\s+`decide`\s+too\s+\(`as`,\s+`name`,\s+`attributes`\)/);
        expect(text).toContain('`sourceProvenance: "manual"`');
        expect(text).toMatch(/no code\s+yet[^.]*no source fields/);
        expect(text).toContain('`detail: "full"`');
      });

      it("asks the compact brief for what it needs, and reads verify's unverifiable items right", () => {
        expect(text).toMatch(/`sections: \["unwired"\], unwiredLayers: \[/);
        // Only expected links count; optional and preexisting ones are counted apart (#1293, #1442).
        expect(text).toMatch(/optional/);
        expect(text).toMatch(/preexisting/);
        expect(text).toContain('`sections: ["changes"]`');
        expect(text).toContain("`byLayer`");
        expect(text).not.toContain('sections: ["layers"]');
        expect(text).not.toContain('unwired: "summary"');
        expect(text).toContain("`unverifiable`");
        expect(text).toMatch(
          /never\s+edit\s+the\s+plan\s+to\s+match\s+extracted\s+placeholder\s+text/i
        );
        expect(text).toContain("`annotation_reply`");
      });

      it("never sends the human to the CLI to land a refused commit (round 3)", () => {
        expect(text).not.toContain("dr changeset commit");
        expect(text).not.toContain("dr changeset activate");
        // DrBot can't land; the viewer's Apply is the route, never the CLI (#1419).
        expect(text).toMatch(/viewer[^.]*`review_open`|`review_open`[^.]*Apply/);
      });

      it("commits only the plan's own changeset directory", () => {
        expect(text).toContain("`documentation-robotics/changesets/<id>/`");
        expect(text).not.toContain("(`documentation-robotics/changesets/`)");
        // Which changeset is active is local state in .dr/ (#1218), so there is no marker to keep out
        expect(text).not.toContain("`.active`");
        expect(text).toContain("as-built");
        // #1197: the build step no longer reads as "keep the verification record out of git"
        expect(text).toMatch(
          /as-built verification record is created in Verify,\s+after this build commit/
        );
        expect(text).not.toMatch(/as-built changeset\s+stays? out of the commit/);
        expect(text).not.toMatch(/keep the\s+as-built changeset out of the commit/);
      });

      it("lands only when the human asks; git and the PR are the gate, with no dialog or token (#1419)", () => {
        expect(text).not.toMatch(/`changeset_apply`/);
        expect(text).toMatch(/human commits|person approves/i);
        expect(text).toContain("`changeset_commit`");
        expect(text).not.toMatch(/confirm it in a dialog|confirmToken/);
        expect(text).toContain("filesToCommit");
      });

      // Round-2 wording: verify ran inside the build turn, the as-built side copied the plan, the
      // as-built changeset landed first, and triage asked the developer nothing.
      it("verifies after the build is committed, the agent decides every suggestion and reads the code, and lands the plan", () => {
        expect(text).toMatch(/Don't verify\s+during the build/);
        expect(text).toMatch(/as its own step,? after the build[^.]*committed/);
        // The founding rule (#1492): extraction suggests, the agent reads the diff and the code and
        // decides; the as-built record is its own reading, never a copy of the plan.
        expect(text).toMatch(/accept\s+the\s+suggestions\s+you\s+agree\s+with\s+in\s+bulk/i);
        expect(text).toMatch(/Read\s+the\s+diff/i);
        expect(text).toMatch(/reading\s+the\s+code/i);
        expect(text).toMatch(
          /never\s+cop(?:y\s+plan\s+elements\s+into\s+it|ied\s+from\s+the\s+plan)/i
        );
        expect(text).toMatch(
          /discard\s+(?:the\s+as-built\s+changeset|it)[^.]*or\s+keep\s+it\s+as\s+a\s+record/
        );
        // #1171/#1172: the as-built side is the plan's verification record; landing refuses it.
        expect(text).toMatch(
          /`changeset_commit` refuses to land it,\s+`force` or not/
        );
        expect(text).toMatch(/`changeset_discard`\s+with\s+`confirm: true`/);
        expect(text).toMatch(
          /commit its directory with\s+the plan's directory on\s+the same branch and in the same PR/
        );
      });

      it("asks the developer about cards it can't place, in one short list", () => {
        expect(text).toMatch(/cards you can't place[^.]*one short\s+list/);
      });

      // #1300: DR's own .cbmignore is hidden from git; only a developer's file missing lines needs them.
      it("asks the developer for .cbmignore lines only when their own file lacks them", () => {
        expect(text).toMatch(/`ignoreFile\.missing`[\s\S]{0,120}add/);
        expect(text).not.toMatch(/`ignoreFile`[\s\S]{0,120}commit that file/);
      });

      it("names the list form of changeset_unstage", () => {
        expect(text).toContain("`changes: [...]`");
      });
    });
  }

  it("the skills give a fallback where DrBot lacks a tool they name", async () => {
    const { DR_MCP_READ_TOOLS, DR_MCP_CHANGESET_TOOLS } =
      await import("../../../src/coding-agents/drbot-mcp.js");
    const drbot = new Set([...DR_MCP_READ_TOOLS, ...DR_MCP_CHANGESET_TOOLS]);
    for (const path of [FILES.claudeSkill, FILES.copilotSkill]) {
      const text = readFileSync(path, "utf-8").replace(/\r\n/g, "\n");
      const missing = namedTools(text).filter(
        (t) => !drbot.has(t) && t !== "changeset_discard"
      );
      expect(missing.length).toBeGreaterThan(0);
      const tolerance = text.slice(text.indexOf("## Tolerance"));
      for (const tool of missing) {
        expect(
          tolerance,
          `${path} Tolerance should cover ${tool} in DrBot`
        ).toContain(`\`${tool}\``);
      }
    }
  });

  it("the skills carry name and description frontmatter", () => {
    for (const path of [FILES.claudeSkill, FILES.copilotSkill]) {
      const text = readFileSync(path, "utf-8").replace(/\r\n/g, "\n");
      expect(text).toMatch(/^---\nname: dr_change_planning\ndescription: .+/);
    }
  });
});
