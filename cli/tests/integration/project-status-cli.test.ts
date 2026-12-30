/**
 * dr project status (#2121): the CLI face of the project_status MCP tool, so a session with only the
 * CLI can ask what to call next. It runs the tool's own handler, so what it prints is what the tool
 * returns, with the CLI command for each tool the nextStep names.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestWorkdir } from "../helpers/golden-copy.js";
import { Model } from "../../src/core/model.js";
import { StagingAreaManager } from "../../src/core/staging-area.js";
import { runDr } from "../helpers/cli-runner.js";
import { projectStatusHandler } from "../../src/mcp/tools/project-status.js";
import { clearModelCache } from "../../src/mcp/tools/shared.js";
import {
  CLI_COMMAND_OF_TOOL,
  answerInCliTerms,
  inCliTerms
} from "../../src/commands/mcp-command.js";

/** The JSON object a command printed (from its first brace). */
function jsonOf(stdout: string): any {
  return JSON.parse(stdout.slice(stdout.indexOf("{")));
}

function textOf(result: {
  content: Array<{ type: string; text?: string }>;
}): any {
  return JSON.parse(result.content[0].text!);
}

describe("dr project status", () => {
  let root: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const workdir = await createTestWorkdir();
    root = workdir.path;
    cleanup = workdir.cleanup;
    clearModelCache();
    const model = await Model.load(root, { lazyLoad: false });
    await new StagingAreaManager(root, model).create(
      "ship-exports",
      "Ship order exports."
    );
  });

  afterEach(async () => {
    clearModelCache();
    await cleanup().catch(() => undefined);
  });

  it("is listed under dr --help and has its own help", async () => {
    const top = await runDr(["--help"], { cwd: root });
    expect(top.stdout).toContain("project");
    const help = await runDr(["project", "status", "--help"], { cwd: root });
    expect(help.exitCode).toBe(0);
    for (const option of [
      "--model",
      "--task",
      "--list",
      "--limit",
      "--offset",
      "--json"
    ])
      expect(help.stdout).toContain(option);
  });

  it("prints what project_status returns, and the CLI command for each tool its nextStep names", async () => {
    const result = await runDr(["project", "status", "--task", "plan"], {
      cwd: root
    });
    expect(result.exitCode).toBe(0);
    const printed = jsonOf(result.stdout);
    // A test workdir has no code index, which is the step for every task, so the step names codebase_index.
    expect(printed.nextStep.tool).toBe("codebase_index");
    expect(printed.nextStep.cli.commands.codebase_index).toBe(
      "dr analyzer index"
    );
    expect(printed.nextStep.cli.options).toContain("--model");

    clearModelCache();
    const tool = textOf(
      await projectStatusHandler({ task: "plan", rootPath: realpathSync(root) })
    );
    const { cli, ...step } = printed.nextStep;
    // The prose is the tool's, in CLI terms (#2150); the structured parts are the tool's own.
    expect(step).toEqual({
      ...tool.nextStep,
      summary: inCliTerms(tool.nextStep.summary)
    });
    // model.layout.note is prose, so the CLI prints it in CLI terms too: the call it names as the command (#2902)
    const { layout, ...model } = printed.model;
    const { layout: toolLayout, ...toolModel } = tool.model;
    expect(model).toEqual(
      JSON.parse(answerInCliTerms(JSON.stringify(toolModel)))
    );
    expect(layout).toEqual({
      ...toolLayout,
      note: toolLayout.note.replace(
        "project_upgrade with relayout: true",
        "`dr upgrade --dry-run --relayout`"
      )
    });
    expect(printed.spec).toEqual(tool.spec);
    // its more line names a call for each list it only counts: here, the command for each (#2902)
    const { more, ...changesets } = printed.changesets;
    const { more: toolMore, ...toolChangesets } = tool.changesets;
    expect(changesets).toEqual(
      JSON.parse(answerInCliTerms(JSON.stringify(toolChangesets)))
    );
    expect(more).toBe(
      toolMore.replace(
        /Each is one call: .*$/,
        `Each is one call: \`dr project status --list stagedChangesets --model ${realpathSync(root)}\`.`
      )
    );
  });

  it("reads the project from --model, wherever it runs", async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), "dr-project-status-"));
    try {
      const result = await runDr(["project", "status", "--model", root], {
        cwd: elsewhere
      });
      expect(result.exitCode).toBe(0);
      const printed = jsonOf(result.stdout);
      expect(printed.project.projectRoot).toBe(root);
      expect(printed.model.status).toBe("present");
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it("says to run dr init when the folder has no model, and that the CLI has it", async () => {
    const empty = await mkdtemp(join(tmpdir(), "dr-project-status-empty-"));
    try {
      const result = await runDr(["project", "status", "--model", empty], {
        cwd: empty
      });
      expect(result.exitCode).toBe(0);
      const printed = jsonOf(result.stdout);
      expect(printed.model.status).toBe("absent");
      expect(printed.nextStep.tool).toBe("project_init");
      // `dr init` takes no --model, so the line goes to the folder the status was asked about.
      expect(printed.nextStep.cli.commands.project_init).toBe(
        `cd ${empty} && dr init`
      );
      // The prose is in CLI terms (#2150): no MCP argument or tool name in what a CLI user reads.
      for (const prose of [printed.model.fix, printed.nextStep.summary]) {
        expect(prose).not.toContain("rootPath");
        expect(prose).not.toContain("project_init");
      }
      expect(printed.model.fix).toContain("--model");
      expect(printed.nextStep.summary).toContain("dr init");
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it("--list pages one of the lists as the tool's list does", async () => {
    const result = await runDr(
      ["project", "status", "--list", "stagedChangesets", "--limit", "1"],
      { cwd: root }
    );
    expect(result.exitCode).toBe(0);
    const printed = jsonOf(result.stdout);
    expect(printed.list).toBe("stagedChangesets");
    expect(printed.items.length).toBe(1);
    expect(printed.items[0].name).toBe("ship-exports");

    clearModelCache();
    const tool = textOf(
      await projectStatusHandler({
        list: "stagedChangesets",
        limit: 1,
        rootPath: realpathSync(root)
      })
    );
    expect(printed).toEqual(tool);
  });

  it("names only commands the CLI has: every one answers --help", async () => {
    const commands = new Set(
      Object.values(CLI_COMMAND_OF_TOOL).filter((c): c is string => c !== null)
    );
    for (const command of commands) {
      const words = command.split(" ").slice(1);
      const end = words.findIndex((word) => word.startsWith("--"));
      const path = end === -1 ? words : words.slice(0, end);
      const help = await runDr([...path, "--help"], { cwd: root });
      expect({ command, exitCode: help.exitCode }).toEqual({
        command,
        exitCode: 0
      });
      // The flags the command string carries are options the command has, not only its path.
      for (const flag of new Set(
        words.filter((word) => word.startsWith("--"))
      )) {
        expect({ command, flag, listed: help.stdout.includes(flag) }).toEqual({
          command,
          flag,
          listed: true
        });
      }
    }
  });

  it("refuses a task or list the tool does not have, naming the ones it has", async () => {
    const task = await runDr(["project", "status", "--task", "bogus"], {
      cwd: root
    });
    expect(task.exitCode).not.toBe(0);
    expect(`${task.stdout}${task.stderr}`).toContain("plan, review, reconcile");

    const list = await runDr(["project", "status", "--list", "nope"], {
      cwd: root
    });
    expect(list.exitCode).not.toBe(0);
    expect(`${list.stdout}${list.stderr}`).toContain("stagedChangesets");
  });

  it("--limit or --offset without --list is refused in the CLI's own words: exit 1, as JSON with --json", async () => {
    const text = await runDr(["project", "status", "--limit", "3"], {
      cwd: root
    });
    expect(text.exitCode).toBe(1);
    expect(text.stderr).toContain(
      "--limit and --offset page one of the status's lists, so they need --list"
    );
    expect(text.stderr).not.toContain("[mcp]");

    const json = await runDr(["project", "status", "--offset", "2", "--json"], {
      cwd: root
    });
    expect(json.exitCode).toBe(1);
    const body = jsonOf(json.stdout);
    expect(body).toMatchObject({ status: "error", code: 1 });
    expect(body.suggestions[0]).toContain("--list");
  });

  it("--detail or --sections with --list is refused in the CLI's own words, and the compact answer names the CLI options (#2109)", async () => {
    const refused = await runDr(
      ["project", "status", "--list", "stagedChangesets", "--detail", "full"],
      { cwd: root }
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(
      "--detail and --sections shape the status itself, so they don't go with --list"
    );
    expect(refused.stderr).not.toContain("[mcp]");
    expect(refused.stderr).not.toContain('detail: "full"');

    const compact = jsonOf(
      (await runDr(["project", "status"], { cwd: root })).stdout
    );
    expect(compact.more).toContain("--detail full");
    expect(compact.more).toContain("--sections codeDrift");
    expect(compact.more).not.toContain('detail: "full"');
    // and the options work: one section in full, the rest named
    const one = jsonOf(
      (await runDr(["project", "status", "--sections", "spec"], { cwd: root }))
        .stdout
    );
    expect(one.spec.bundledSpec).toBeDefined();
    expect(one.sectionsLeftOut).toContain("changesets");
  });
});
