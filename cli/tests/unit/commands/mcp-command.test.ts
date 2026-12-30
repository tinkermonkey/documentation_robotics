/**
 * (The tests that spy on console and process are it.serial: the unit block runs a file's tests concurrently.)
 *
 * The helpers every CLI face of an MCP tool runs through (#2123, #2134): `inCliTerms` turns a tool's
 * text into CLI terms from the one tool-to-command table, `runAsCli` makes a handler's refusal the
 * CLI's (no `[mcp]` line, the CLI's own suggestions), and `runChangesetAnalysis` prints it. An MCP
 * client's answer, and the operator's stderr log, are what they were.
 */

import { describe, it, expect, afterEach, spyOn } from "bun:test";
import { Command } from "commander";
import { registerProjectCommands } from "../../../src/commands/project.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLI_COMMAND_OF_TOOL,
  NO_CLI_COMMAND,
  answerInCliTerms,
  inCliTerms,
  parseInteger,
  rootPathOf,
  runChangesetAnalysis,
  runChecked,
  withoutUndefined
} from "../../../src/commands/mcp-command.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  changesetBriefHandler,
  changesetBriefTool,
  changesetImpactHandler,
  changesetImpactTool
} from "../../../src/mcp/tools/changeset-analysis-tools.js";
import { projectStatusHandler } from "../../../src/mcp/tools/project-status.js";
import {
  clearModelCache,
  runAsCli,
  runTool
} from "../../../src/mcp/tools/shared.js";
import {
  CLIError,
  ErrorCategory,
  ModelNotFoundError
} from "../../../src/utils/errors.js";

const program = new Command("dr");
registerProjectCommands(program);

describe("inCliTerms", () => {
  it("names the command for each MCP tool in the text, from the one table", () => {
    expect(
      inCliTerms('Use "changeset_list" to see the staged changesets')
    ).toBe('Use "dr changeset list" to see the staged changesets');
    expect(
      inCliTerms("Call project_init to create a model, then project_status")
    ).toBe("Call dr init to create a model, then dr project status");
    for (const [tool, command] of Object.entries(CLI_COMMAND_OF_TOOL)) {
      if (command) expect(inCliTerms(tool)).toBe(command);
    }
  });

  it("says so, as nextStep.cli does, where no CLI command does what the tool does", () => {
    expect(inCliTerms("Compare with changeset_overlaps")).toBe(
      `Compare with changeset_overlaps (${NO_CLI_COMMAND})`
    );
    expect(CLI_COMMAND_OF_TOOL.changeset_overlaps).toBeNull();
  });

  it("drops an argument hint that describes the tool's argument, a command having no such option", () => {
    expect(
      inCliTerms(
        'Use "changeset_list" to see the staged changesets (status: "all" lists every one)'
      )
    ).toBe('Use "dr changeset list" to see the staged changesets');
    expect(inCliTerms("Something else (status: fine)")).toBe(
      "Something else (status: fine)"
    );
  });

  it("reads the rootPath argument as --model, and leaves other words alone", () => {
    expect(
      inCliTerms("Pass rootPath with the checkout you are working in")
    ).toBe("Pass --model with the checkout you are working in");
    expect(inCliTerms("spec_node_id and some_other_thing, rootPaths")).toBe(
      "spec_node_id and some_other_thing, rootPaths"
    );
  });
});

/**
 * The `[mcp]` lines a spy on console.error saw. Test files share a process, so work another file
 * left running can write to the same console (#2888).
 */
const mcpLines = (spy: ReturnType<typeof spyOn>): string[] =>
  spy.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("[mcp]"));

describe("runAsCli", () => {
  let logged: ReturnType<typeof spyOn> | undefined;
  afterEach(() => {
    logged?.mockRestore();
    clearModelCache();
  });

  const refuse = () =>
    runTool(async () => {
      throw new CLIError("Changeset x not found", ErrorCategory.NOT_FOUND, [
        'Use "changeset_list" to see them'
      ]);
    });

  it.serial(
    "logs no [mcp] line for a refusal, and an MCP call still does, with the same answer",
    async () => {
      logged = spyOn(console, "error").mockImplementation(() => undefined);
      const cli = await runAsCli(refuse);
      expect(mcpLines(logged)).toEqual([]);
      const mcp = await refuse();
      expect(mcpLines(logged)).toEqual([expect.stringContaining("[mcp] tool error: Changeset x not found")]);
      expect(cli).toEqual(mcp);
      expect(
        JSON.parse((mcp.content[0] as { text: string }).text).suggestions
      ).toEqual(['Use "changeset_list" to see them']);
    }
  );

  it.serial(
    "answers a missing model with the CLI's suggestions over the CLI, and the MCP ones over MCP",
    async () => {
      const missing = () =>
        runTool(async () => {
          throw new ModelNotFoundError("/p", {
            message: "No DR model at /p",
            suggestions: ["Call project_init to create a model in this folder"]
          });
        });
      logged = spyOn(console, "error").mockImplementation(() => undefined);
      const mcp = JSON.parse(
        ((await missing()).content[0] as { text: string }).text
      );
      expect(mcp.suggestions[0]).toContain("project_init");
      const cli = JSON.parse(
        ((await runAsCli(missing)).content[0] as { text: string }).text
      );
      expect(cli.suggestions).toEqual([
        'Run "dr init" to initialize a new model',
        "Check that you are in the correct directory"
      ]);
    }
  );

  it.serial(
    "is the CLI only for the handler it runs: a call started outside it, meanwhile, is an MCP call",
    async () => {
      logged = spyOn(console, "error").mockImplementation(() => undefined);
      const inside = runAsCli(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return refuse();
      });
      await refuse();
      expect(mcpLines(logged)).toHaveLength(1);
      await inside;
      expect(mcpLines(logged)).toHaveLength(1);
    }
  );
});

/** What `runChangesetAnalysis` prints for a refusal: its stdout, stderr, and the exit code it asked for. */
async function refusal(run: () => Promise<CallToolResult>, json: boolean) {
  const out: string[] = [];
  const err: string[] = [];
  const log = spyOn(console, "log").mockImplementation(
    (...args: unknown[]) => void out.push(args.join(" "))
  );
  const error = spyOn(console, "error").mockImplementation(
    (...args: unknown[]) => void err.push(args.join(" "))
  );
  const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
  try {
    await runChangesetAnalysis(run, json).catch((e: Error) => {
      if (!e.message.startsWith("exit ")) throw e;
      out.push(e.message);
    });
  } finally {
    log.mockRestore();
    error.mockRestore();
    exit.mockRestore();
  }
  // The refusal's own output, with the [mcp] log lines a handler wrote before it told apart.
  return { out, err, stderr: err.join("\n") };
}

describe("runChangesetAnalysis: a refusal from each CLI face", () => {
  let root: string;
  afterEach(async () => {
    clearModelCache();
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function emptyRoot(): Promise<string> {
    root = await mkdtemp(join(tmpdir(), "dr-mcp-command-"));
    return root;
  }

  it.serial(
    "brief and impact with no model: no [mcp] line, --model for rootPath, the CLI's own suggestions",
    async () => {
      const dir = await emptyRoot();
      const faces = [
        { tool: changesetBriefTool, handler: changesetBriefHandler },
        { tool: changesetImpactTool, handler: changesetImpactHandler }
      ];
      for (const { tool, handler } of faces) {
        const { stderr, out } = await refusal(
          () =>
            runChecked(
              tool.inputSchema,
              { rootPath: dir, changeset: "no-such-plan" } as never,
              handler as never
            ),
          false
        );
        expect(stderr).not.toContain("[mcp]");
        expect(stderr).toContain("Error: ");
        expect(stderr).not.toContain("rootPath");
        expect(stderr).not.toContain("project_init");
        expect(stderr).toContain('Run "dr init" to initialize a new model');
        expect(out).toContain("exit 1");
      }
    }
  );

  it.serial(
    "the changeset a brief does not find is named as the CLI command that lists them",
    async () => {
      // A model is needed to get as far as the lookup; the shipped test workdir has one.
      const { createTestWorkdir } =
        await import("../../helpers/golden-copy.js");
      const workdir = await createTestWorkdir();
      try {
        clearModelCache();
        for (const handler of [changesetBriefHandler, changesetImpactHandler]) {
          const { stderr } = await refusal(
            () =>
              handler({
                rootPath: workdir.path,
                changeset: "no-such-plan"
              } as never),
            false
          );
          expect(stderr).not.toContain("[mcp]");
          expect(stderr).toContain("Error: Changeset no-such-plan not found");
          expect(stderr).toContain(
            'Use "dr changeset list" to see the staged changesets'
          );
          expect(stderr).not.toContain("changeset_list");
          const json = await refusal(
            () =>
              handler({
                rootPath: workdir.path,
                changeset: "no-such-plan"
              } as never),
            true
          );
          expect(json.err.join("")).not.toContain("[mcp]");
          const body = JSON.parse(json.out[0]);
          expect(body.suggestions).toContain(
            'Use "dr changeset list" to see the staged changesets'
          );
        }
      } finally {
        clearModelCache();
        await workdir.cleanup();
      }
    }
  );

  it.serial(
    "project status: the tool's own refusal reads in CLI terms, with no [mcp] line",
    async () => {
      const { stderr } = await refusal(
        () =>
          projectStatusHandler({ rootPath: "/nonexistent", limit: 3 } as never),
        false
      );
      expect(stderr).not.toContain("[mcp]");
      expect(stderr).toContain(
        "Error: limit and offset page one of the status's lists"
      );
      expect(stderr).toContain(
        "Or call dr project status without them for the status itself"
      );
      expect(stderr).not.toContain("project_status");
    }
  );
});

describe("a successful answer reads in CLI terms (#2150)", () => {
  const status = {
    project: { resolvedBy: "rootPath", projectRoot: null },
    model: { status: "absent", fix: "Pass rootPath with the checkout you are working in." },
    nextStep: {
      summary: "Only if it should hold a model, create one with project_init.",
      tool: "project_init",
      args: { rootPath: "/work" },
      then: { summary: "Then run project_status again." },
      cli: { commands: { project_init: "dr init" } }
    },
    more: "project_status with list: \"stagedChangesets\", offset: 10, rootPath: \"/work\" returns the rest.",
    note: "Call changeset_brief for the plan."
  };

  it("maps model.fix, nextStep.summary, more and note, and leaves tool, args and data alone", () => {
    for (const text of [JSON.stringify(status), JSON.stringify(status, null, 2)]) {
      const out = JSON.parse(answerInCliTerms(text, { program }));
      expect(out.model.fix).toBe("Pass --model with the checkout you are working in.");
      expect(out.nextStep.summary).toBe("Only if it should hold a model, create one with dr init.");
      expect(out.nextStep.then.summary).toBe("Then run dr project status again.");
      expect(out.more).toBe("`dr project status --list stagedChangesets --offset 10 --model /work` returns the rest.");
      expect(out.note).toBe("Call dr changeset brief for the plan.");
      expect(out.nextStep.tool).toBe("project_init");
      expect(out.nextStep.args).toEqual({ rootPath: "/work" });
      expect(out.project).toEqual(status.project);
      expect(out.nextStep.cli).toEqual(status.nextStep.cli);
    }
  });

  it("keeps the answer's layout, and returns text that is not JSON as it is", () => {
    const pretty = JSON.stringify(status, null, 2);
    const out = answerInCliTerms(pretty);
    expect(out.split("\n").length).toBe(pretty.split("\n").length);
    expect(answerInCliTerms("not json: pass rootPath")).toBe("not json: pass rootPath");
    expect(answerInCliTerms('{"description":"uses project_init"}')).toBe('{"description":"uses project_init"}');
  });

  it.serial("runChangesetAnalysis prints it so, while the handler's own answer is unchanged", async () => {
    const log = spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const text = JSON.stringify(status);
      await runChangesetAnalysis(async () => ({ content: [{ type: "text", text }] }), false);
      const printed = JSON.parse(String(log.mock.calls[0][0]));
      expect(printed.model.fix).toContain("--model");
      expect(printed.model.fix).not.toContain("rootPath");
      expect(JSON.parse(text).model.fix).toContain("rootPath");
    } finally {
      log.mockRestore();
    }
  });
});

describe("MCP answers are unchanged", () => {
  it.serial(
    "the handlers still answer in MCP terms and log the [mcp] line",
    async () => {
      const log = spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const result = await projectStatusHandler({
          rootPath: "/nonexistent",
          limit: 3
        } as never);
        expect(result.isError).toBe(true);
        const body = JSON.parse((result.content[0] as { text: string }).text);
        expect(body.error).toBe(
          "limit and offset page one of the status's lists, so they need list"
        );
        expect(body.suggestions).toContain(
          "Or call project_status without them for the status itself"
        );
        expect(mcpLines(log)).toEqual([expect.stringContaining("[mcp] tool error: limit and offset")]);
      } finally {
        log.mockRestore();
      }
    }
  );
});

describe("the shared option helpers", () => {
  it("rootPathOf, parseInteger and withoutUndefined behave as they did in changeset-analysis", () => {
    expect(rootPathOf("/a/b")).toBe("/a/b");
    expect(rootPathOf(undefined)).toBe(process.cwd());
    expect(parseInteger(1)("3")).toBe(3);
    expect(() => parseInteger(1)("0")).toThrow(
      "must be an integer of at least 1"
    );
    expect(withoutUndefined({ a: 1, b: undefined })).toEqual({ a: 1 });
  });
});
