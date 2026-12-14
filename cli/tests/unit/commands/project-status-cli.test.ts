/**
 * dr project status (#2121): the table of CLI commands for the MCP tools, and how the status's
 * nextStep gets them.
 */

import { describe, it, expect } from "bun:test";
import { CLI_COMMAND_NOTES, CLI_OPTIONS_NOTE, withCliCommands } from "../../../src/commands/project.js";
import { CLI_COMMAND_OF_TOOL, NO_CLI_COMMAND } from "../../../src/commands/mcp-command.js";
import { registeredToolNames } from "../../../src/mcp/tool-registry.js";

const answer = (nextStep: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
  JSON.stringify({ project: { root: "/p" }, ...rest, nextStep }, null, 2);

describe("CLI_COMMAND_OF_TOOL", () => {
  it("has an entry for every MCP tool the registry registers, and none for a tool that is not there", () => {
    const registered = registeredToolNames().sort();
    expect(Object.keys(CLI_COMMAND_OF_TOOL).sort()).toEqual(registered);
  });

  it("only has notes for tools that have a command", () => {
    for (const tool of Object.keys(CLI_COMMAND_NOTES)) expect(CLI_COMMAND_OF_TOOL[tool]).toBeTruthy();
  });

  it("names the commands the planning and review steps send an agent to", () => {
    expect(CLI_COMMAND_OF_TOOL.changeset_brief).toBe("dr changeset brief");
    expect(CLI_COMMAND_OF_TOOL.changeset_impact).toBe("dr changeset impact");
    expect(CLI_COMMAND_OF_TOOL.project_status).toBe("dr project status");
    expect(CLI_COMMAND_OF_TOOL.codebase_index).toBe("dr analyzer index");
    expect(CLI_COMMAND_OF_TOOL.changeset_commit).toBe("dr changeset commit");
    expect(CLI_COMMAND_OF_TOOL.codebase_extract).toBeNull();
    expect(CLI_COMMAND_OF_TOOL.project_upgrade).toBe("dr upgrade --dry-run");
    expect(CLI_COMMAND_OF_TOOL.codebase_verify).toContain("--layer testing");
  });
});

describe("withCliCommands", () => {
  it("says the command for the tool the step names", () => {
    const out = JSON.parse(withCliCommands(answer({ summary: "Read the plan.", tool: "changeset_brief" })));
    expect(out.nextStep.cli.commands).toEqual({ changeset_brief: "dr changeset brief" });
    expect(out.nextStep.cli.options).toBe(CLI_OPTIONS_NOTE);
  });

  it("covers then and also, and the tools its sentences name", () => {
    const out = JSON.parse(
      withCliCommands(
        answer({
          summary: "Index the code with codebase_index, then verify with changeset_verify.",
          tool: "codebase_index",
          then: { tool: "codebase_extract" },
          also: { summary: "Refresh it.", tool: "project_upgrade" },
          info: "Reconcile with project_status task: reconcile.",
        })
      )
    );
    expect(out.nextStep.cli.commands).toEqual({
      codebase_index: "dr analyzer index",
      changeset_verify: "dr changeset verify",
      codebase_extract: NO_CLI_COMMAND,
      project_upgrade: "dr upgrade --dry-run",
      project_status: "dr project status",
    });
  });

  it("says beside a command what differs from the tool's, for the tools the step names", () => {
    const out = JSON.parse(withCliCommands(answer({ summary: "Index it.", tool: "codebase_index", also: { summary: "Upgrade.", tool: "project_upgrade" } })));
    expect(out.nextStep.cli.notes.codebase_index).toContain("no --model");
    expect(out.nextStep.cli.notes.project_upgrade).toContain("--yes");
    expect(Object.keys(out.nextStep.cli.notes)).toEqual(["codebase_index", "project_upgrade"]);
    const plain = JSON.parse(withCliCommands(answer({ summary: "Brief.", tool: "changeset_brief" })));
    expect(plain.nextStep.cli.notes).toBeUndefined();
  });

  it("says when no CLI command does what the tool does", () => {
    const out = JSON.parse(withCliCommands(answer({ summary: "Extract.", tool: "codebase_extract" })));
    expect(out.nextStep.cli.commands.codebase_extract).toContain("dr MCP tools");
  });

  it("leaves a step with no tool, text that is not JSON, and an answer with no nextStep as they are", () => {
    const noTool = answer({ summary: "Nothing to do.", tool: null });
    expect(withCliCommands(noTool)).toBe(noTool);
    expect(withCliCommands("not json")).toBe("not json");
    const list = JSON.stringify({ list: "siblingPlans", items: [], page: { total: 0 } });
    expect(withCliCommands(list)).toBe(list);
  });

  it("does not take a word that is not a tool for one, and keeps the rest of the answer", () => {
    const out = JSON.parse(
      withCliCommands(answer({ summary: "See the some_other_thing and model_show.", tool: "model_show" }, { spec: { status: "current" } }))
    );
    expect(Object.keys(out.nextStep.cli.commands)).toEqual(["model_show"]);
    expect(out.spec).toEqual({ status: "current" });
    expect(out.project).toEqual({ root: "/p" });
  });
});
