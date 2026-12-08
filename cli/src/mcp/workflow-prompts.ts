/**
 * The dr workflows as MCP prompts, so any MCP client gets the same entry points with no plugin and
 * no copied files: Claude Code lists them as /mcp__<server>__extract, VS Code and GitHub Copilot as
 * /mcp.<server>.extract.
 *
 * - `extract`: extract the codebase into the model, or reconcile the model with the code that
 *   changed (the dr_extract skill).
 * - `verify`: check the model against the code and the spec, read-only (the dr_verify skill).
 * - `plan`: plan a change as a staged changeset (the dr_change_planning skill).
 *
 * The prompt text is the skill itself, read from the integrations bundled with this dr, so the skill,
 * the command and the prompt cannot disagree. The agent still interprets every card: the prompt only
 * tells it how to start.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** The bundled integrations folder: dist/integrations in a build, integrations/ in the repository. */
function integrationsDir(): string {
  for (const candidate of [path.join(__dirname, "../integrations"), path.join(__dirname, "../../../integrations")]) {
    if (existsSync(path.join(candidate, "claude_code"))) return candidate;
  }
  throw new Error(`The bundled integrations folder was not found next to ${__dirname}. Run "npm run build" in cli/.`);
}

/** A skill's instructions: the file without its frontmatter and generated-file note. */
export function skillBody(source: string): string {
  return source
    .replace(/\r\n?/g, "\n")
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .replace(/^\s*<!--[\s\S]*?-->\n/, "")
    .trim();
}

function readSkill(relativePath: string): string {
  return skillBody(readFileSync(path.join(integrationsDir(), relativePath), "utf8"));
}

/** The prompts and the skill each one serves. */
export const WORKFLOW_PROMPTS = {
  extract: {
    title: "Extract the codebase into the model, or reconcile it",
    description:
      "Extract the code into the DR model (when it has no elements) or reconcile the model with the code that changed (when it does). DR suggests, you interpret every card.",
    skill: "shared/skills/dr_extract/SKILL.md",
    ask: (args: Record<string, string | undefined>) =>
      `Extract or reconcile the DR model from the code${args.path ? ` in ${args.path}` : " in this project"}${
        args.since ? `, since ${args.since}` : ""
      }${args.layers ? `, for the layers ${args.layers}` : ""}. Follow the workflow below, starting with project_status.`,
  },
  verify: {
    title: "Verify the model against the code (read-only)",
    description:
      "Check the DR model against the code and the spec and report what matches, what the code has that the model lacks, and what the model has that the code doesn't. Writes nothing; extract fixes what it finds.",
    skill: "shared/skills/dr_verify/SKILL.md",
    ask: (args: Record<string, string | undefined>) =>
      `Verify the DR model against the code${args.layers ? ` for the layers ${args.layers}` : ""}. This is read-only and it is your investigation: the tools list differences as source material, you read the code to establish which are real, and you change nothing. Follow the workflow below, starting with project_status.`,
  },
  plan: {
    title: "Plan a change as a staged DR changeset",
    description:
      "Plan a change as a staged changeset instead of a prose plan, pressure-test it against the model, build from its brief, and verify the build.",
    skill: "github_copilot/skills/dr_change_planning/SKILL.md",
    ask: (args: Record<string, string | undefined>) =>
      `Plan this change as a staged DR changeset: ${args.change ?? "(ask the user what the change is)"}. Follow the workflow below, starting with project_status.`,
  },
} as const;

/** Registers the prompts on an MCP server. */
export function registerWorkflowPrompts(server: McpServer): void {
  server.registerPrompt(
    "extract",
    {
      title: WORKFLOW_PROMPTS.extract.title,
      description: WORKFLOW_PROMPTS.extract.description,
      argsSchema: {
        path: z.string().optional().describe("A folder to extract, relative to the project (default: the project)"),
        layers: z.string().optional().describe("Layers to extract, comma-separated (default: all that apply)"),
        since: z.string().optional().describe("A git ref to reconcile from (default: the model's last reconciled commit)"),
      },
    },
    (args) => ({
      messages: [
        {
          role: "user" as const,
          content: { type: "text" as const, text: `${WORKFLOW_PROMPTS.extract.ask(args)}\n\n${readSkill(WORKFLOW_PROMPTS.extract.skill)}` },
        },
      ],
    })
  );
  server.registerPrompt(
    "verify",
    {
      title: WORKFLOW_PROMPTS.verify.title,
      description: WORKFLOW_PROMPTS.verify.description,
      argsSchema: { layers: z.string().optional().describe("Layers to check, comma-separated (default: all that apply)") },
    },
    (args) => ({
      messages: [
        {
          role: "user" as const,
          content: { type: "text" as const, text: `${WORKFLOW_PROMPTS.verify.ask(args)}\n\n${readSkill(WORKFLOW_PROMPTS.verify.skill)}` },
        },
      ],
    })
  );
  server.registerPrompt(
    "plan",
    {
      title: WORKFLOW_PROMPTS.plan.title,
      description: WORKFLOW_PROMPTS.plan.description,
      argsSchema: { change: z.string().optional().describe("The change to plan, in plain words") },
    },
    (args) => ({
      messages: [
        {
          role: "user" as const,
          content: { type: "text" as const, text: `${WORKFLOW_PROMPTS.plan.ask(args)}\n\n${readSkill(WORKFLOW_PROMPTS.plan.skill)}` },
        },
      ],
    })
  );
}
