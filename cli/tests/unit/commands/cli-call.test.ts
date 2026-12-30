/**
 * A tool call an answer names, read and written as a command (#2902): the shapes the tools write a
 * call in, the command built from the command's own options, the quoting, and what stays a tool
 * call because no command takes it.
 */

import { describe, it, expect } from "bun:test";
import { spawnSync } from "bun";
import { Command } from "commander";
import { commandForCall, quotedName, shellWord, toolCallsIn } from "../../../src/commands/cli-call.js";
import { changesetCommands } from "../../../src/commands/changeset.js";
import { withCliCommands } from "../../../src/commands/project.js";
import { registerProjectCommands } from "../../../src/commands/project.js";
import { answerInCliTerms, CLI_COMMAND_OF_TOOL, inCliTerms, NO_CLI_ARGUMENTS, NO_CLI_COMMAND, toolCallBeside } from "../../../src/commands/mcp-command.js";
import { changesetBriefTool, changesetImpactTool } from "../../../src/mcp/tools/changeset-analysis-tools.js";
import { projectStatusTool } from "../../../src/mcp/tools/project-status.js";

const program = new Command("dr");
changesetCommands(program);
registerProjectCommands(program);

const isTool = (word: string) => Object.hasOwn(CLI_COMMAND_OF_TOOL, word);
const calls = (text: string) => toolCallsIn(text, isTool).map(({ tool, args, sameAs }) => ({ tool, args, sameAs }));
const line = (tool: string, args: Record<string, unknown>) => commandForCall(program, CLI_COMMAND_OF_TOOL[tool]!, args);

describe("toolCallsIn", () => {
  it("reads a call written as JSON, with the ids or from it leaves to the caller", () => {
    expect(calls('Next page: changeset_impact {"changeset":"a b","depth":3,"offset":2}.')).toEqual([
      { tool: "changeset_impact", args: { changeset: "a b", depth: 3, offset: 2 }, sameAs: undefined },
    ]);
    expect(calls('(changeset_brief {"sections":["changes"]} with the same ids), then')).toEqual([
      { tool: "changeset_brief", args: { sections: ["changes"] }, sameAs: "ids" },
    ]);
  });

  it("reads a call written as prose or in parentheses", () => {
    expect(calls('next: project_status with list: "x", offset: 10, rootPath: "/it\'s here".')).toEqual([
      { tool: "project_status", args: { list: "x", offset: 10, rootPath: "/it's here" }, sameAs: undefined },
    ]);
    expect(calls('changeset_brief with changeset: "p", sections: ["drift"], driftLimit: 5 and driftOffset: 5 lists')).toEqual([
      { tool: "changeset_brief", args: { changeset: "p", sections: ["drift"], driftLimit: 5, driftOffset: 5 }, sameAs: undefined },
    ]);
    expect(calls('changeset_verify (changeset: "p", against: {changeset: "q"}) reads it')).toEqual([
      { tool: "changeset_verify", args: { changeset: "p", against: { changeset: "q" } }, sameAs: undefined },
    ]);
  });

  it("finds a call with a placeholder or a shorthand, and reads no arguments from it", () => {
    for (const text of [
      "changeset_brief (changeset: <its name>)",
      "codebase_extract with since=<the PR's base>",
      'model_update {id, name, renameId: true} where',
    ]) {
      expect(toolCallsIn(text, isTool)).toHaveLength(1);
      expect(toolCallsIn(text, isTool)[0].args).toBeUndefined();
    }
  });

  it("takes a tool named alone, or with a hint about an argument, for no call", () => {
    expect(calls('Use "changeset_list" (status: "all" lists every one)')).toEqual([]);
    expect(calls('changeset_list (status: "all" lists every one)')).toEqual([]);
    expect(calls("changeset_commit_preview with its name says what landing does")).toEqual([]);
  });
});

describe("shellWord", () => {
  it("writes a word a POSIX shell reads back as it was", () => {
    for (const word of ["plain", "--flag", "/a b/c", "it's", '"q"', "$HOME", "a;b|c&d", "=x", "~", "", "*", "[\"a\"]", "é"]) {
      const written = shellWord(word)!;
      expect(spawnSync(["sh", "-c", `printf %s ${written}`]).stdout.toString()).toBe(word);
    }
    expect(shellWord("two\nlines")).toBeUndefined();
  });
});

describe("quotedName", () => {
  it("keeps the double quotes a suggestion shows, unless a shell would read the name as more than a name", () => {
    expect(quotedName("v1.1 migration")).toBe('"v1.1 migration"');
    for (const name of ["$(id)", 'say "x"', "a`b`", "c:\\d"]) {
      expect(spawnSync(["sh", "-c", `printf %s ${quotedName(name)}`]).stdout.toString()).toBe(name);
    }
  });
});

describe("commandForCall", () => {
  it("gives the command its argument and options, with rootPath as --model", () => {
    expect(line("changeset_brief", { changeset: "p", rootPath: "/a b", sections: ["changes", "gaps"], connectionOffset: 4, traced: true })).toBe(
      "dr changeset brief p --sections changes,gaps --connection-offset 4 --traced --model '/a b'"
    );
    expect(line("changeset_impact", { changesetId: "p", list: "hubs", expandHubs: false, from: ["a.b.c"] })).toBe(
      "dr changeset impact p --list hubs --from a.b.c"
    );
    expect(line("changeset_verify", { changeset: "p", against: { changeset: "q" }, matchBySource: false })).toBe(
      "dr changeset verify p --no-match-by-source --against q"
    );
    expect(line("changeset_adopt_source_references", { changeset: "p", against: { base: true, extracted: true } })).toBe(
      "dr changeset verify p --adopt-source-references --base --extracted"
    );
  });

  it("gives no command where one would fail or do something else", () => {
    // An argument with no option, a value the option doesn't read, and a verify with nothing to compare with.
    expect(line("changeset_brief", { nope: 1 })).toBeUndefined();
    expect(line("changeset_brief", { sections: ["nope"] })).toBeUndefined();
    expect(line("changeset_impact", { depth: 9 })).toBeUndefined();
    expect(line("changeset_verify", { changeset: "p" })).toBeUndefined();
    expect(line("changeset_verify", { changeset: "p", against: { code: true } })).toBeUndefined();
    expect(line("changeset_show", { changeset: "p", limit: 5 })).toBeUndefined();
    // A positional argument the command requires, and one a shell would read as a flag.
    expect(line("changeset_discard", {})).toBeUndefined();
    expect(line("changeset_brief", { changeset: "-rf" })).toBeUndefined();
  });

  it("has an option or an argument for every argument the analysis tools and project_status take", () => {
    // Older names, accepted by the tools and never written in a call.
    const older = new Set(["changesetId", "maxElements"]);
    for (const [tool, shape] of [
      ["changeset_brief", changesetBriefTool.inputSchema],
      ["changeset_impact", changesetImpactTool.inputSchema],
      ["project_status", projectStatusTool.inputSchema],
    ] as const) {
      const [, group, name] = CLI_COMMAND_OF_TOOL[tool]!.split(" ");
      const command = program.commands.find((c) => c.name() === group)!.commands.find((c) => c.name() === name)!;
      const takes = new Set([...command.options.map((o) => o.attributeName()), ...command.registeredArguments.map((a) => a.name())]);
      const missing = Object.keys(shape).filter((key) => !older.has(key) && !takes.has(key === "rootPath" ? "model" : key));
      expect({ tool, missing }).toEqual({ tool, missing: [] });
    }
  });
});

describe("inCliTerms on a named call", () => {
  const context = { program, args: { changeset: "p", rootPath: "/r", ids: ["a.b.c"] } };

  it("writes the command, with the changeset and root the call left out", () => {
    expect(inCliTerms('See changeset_brief with sections: ["intent"] for every id (traced: true adds them).', context)).toBe(
      "See `dr changeset brief p --sections intent --model /r` for every id."
    );
    expect(inCliTerms('changeset_brief {"sections":["changes"],"offset":5} with the same ids.', context)).toBe(
      "`dr changeset brief p --sections changes --offset 5 --ids a.b.c --model /r`."
    );
  });

  it("leaves a call no command takes whole, rootPath and all, and says why", () => {
    const verify = 'changeset_verify {"changeset":"p","rootPath":"/r"}';
    expect(inCliTerms(`Run ${verify}.`, context)).toBe(`Run ${verify} (${NO_CLI_ARGUMENTS}).`);
    expect(inCliTerms('codebase_extract {"since":"x","rootPath":"/r"}', context)).toBe(
      `codebase_extract {"since":"x","rootPath":"/r"} (${NO_CLI_COMMAND})`
    );
  });

  it("names the command to fill in for a placeholder, and for a landing that names no plan", () => {
    const brief = "changeset_brief (changeset: <its name>)";
    expect(inCliTerms(`Read it with ${brief}.`, context)).toBe(`Read it with ${brief} (${toolCallBeside("dr changeset brief --model /r")}).`);
    const commit = 'changeset_commit with onConflict: "keep-base"';
    expect(inCliTerms(`${commit} keeps the base's.`, context)).toBe(
      `${commit}, rootPath: "/r" (${toolCallBeside("dr changeset commit --model /r")}) keeps the base's.`
    );
    expect(inCliTerms(`changeset_commit with changeset: "p" and onConflict: "keep-base"`, context)).toBe("`dr changeset commit p --on-conflict keep-base --model /r`");
  });

  it("keeps a call whole, with what follows, when it can't read every argument", () => {
    for (const written of [
      'changeset_commit with changeset: "p" and the same ids',
      'changeset_show with changeset: "p", detail: ids, offset: 50',
    ]) {
      const said = inCliTerms(`Run ${written}.`, { program });
      expect(said).toStartWith(`Run ${written} (a dr MCP tool call`);
      expect(said).not.toContain("`");
    }
  });

  it("keeps a call whole when a name with a quote in it hides where its value ends", () => {
    for (const name of ['Support 7" tablets', 'Rename "Über" screen', 'Add "(beta)" tag', 'the "x"']) {
      const written = `changeset_commit with changeset: "${name}" and reland: true`;
      const said = inCliTerms(written, { program });
      expect(said).toStartWith(`${written} (a dr MCP tool call`);
      expect(said).not.toContain("`");
    }
  });

  it("keeps a call in parentheses that a quoted name hides the end of, rather than dropping it", () => {
    for (const name of ['Support 7" tablets', 'Fix 5" (beta)', 'Screens 7", 10" and 12"']) {
      const written = `compare them with changeset_verify (changeset: "${name}", against: {changeset: "b"}).`;
      const said = inCliTerms(written, { program });
      expect(said).toStartWith(written.replace("compare them with ", "compare them with "));
      expect(said).toContain("a dr MCP tool call");
    }
    const hint = 'changeset_list (status: "all" lists every one)';
    expect(inCliTerms(hint, { program })).not.toContain("(status:");
  });

  it("leaves the project's path as it is, though a folder of it is named as a tool is", () => {
    const here = { program, args: { rootPath: "/w/model_list" } };
    expect(inCliTerms('discard it: dr changeset delete "built" --model /w/model_list', here)).toBe(
      'discard it: dr changeset delete "built" --model /w/model_list'
    );
    const sibling = { program, args: { rootPath: "/w/my" } };
    expect(inCliTerms("another checkout at /w/my_model_list holds it", sibling)).toBe("another checkout at /w/my_model_list holds it");
  });

  it("runs a relayout a sentence writes out bare from the project's folder", () => {
    const upgraded = new Command("dr");
    upgraded.command("upgrade").option("--relayout");
    const here = { program: upgraded, args: { rootPath: "/w" } };
    expect(inCliTerms("preview it, or dr upgrade --relayout).", here)).toBe("preview it, or `cd /w && dr upgrade --relayout`).");
    expect(inCliTerms("or dr upgrade --relayout).", { program: upgraded })).toBe("or dr upgrade --relayout).");
  });

  it("quotes the folder of the farm's register call for a shell", () => {
    const answer = (call: string) => JSON.stringify({ checkout: { register: { call } } });
    const said = withCliCommands(answer("dr farm add shop --codebase /a b/shop"));
    expect(JSON.parse(said).checkout.register.call).toBe("dr farm add shop --codebase '/a b/shop'");
    const plain = answer("dr farm add shop --codebase /a/shop");
    expect(withCliCommands(plain)).toBe(plain);
  });

  it("names the project beside a call it can't read", () => {
    const here = { program, args: { rootPath: "/r" } };
    expect(inCliTerms("codebase_extract with since=<the base>", here)).toBe(
      `codebase_extract with since=<the base> (${NO_CLI_COMMAND}, with rootPath: "/r")`
    );
  });

  it("runs a command with no --model from the project's folder", () => {
    const upgraded = new Command("dr");
    upgraded.command("upgrade").option("--dry-run").option("--relayout");
    const here = { program: upgraded, args: { rootPath: "/a b" } };
    expect(inCliTerms("project_upgrade with relayout: true", here)).toBe("`cd '/a b' && dr upgrade --dry-run --relayout`");
  });

  it("names the project in a call that stays a tool call", () => {
    const here = { program, args: { rootPath: "/a b" } };
    expect(inCliTerms('codebase_extract {"since":"x"}', here)).toBe(`codebase_extract {"rootPath":"/a b","since":"x"} (${NO_CLI_COMMAND})`);
    expect(inCliTerms('changeset_verify with changeset: "p"', here)).toBe(
      `changeset_verify with changeset: "p", rootPath: "/a b" (${NO_CLI_ARGUMENTS})`
    );
  });

  it("leaves what is quoted as someone wrote it: a name is not the answer's words", () => {
    const name = '"v1.1 (x: y) model_info rootPath"';
    expect(inCliTerms(`${name} has no record: model_add it, or changeset_brief with changeset: ${name}`, { program })).toBe(
      `${name} has no record: dr add it, or \`dr changeset brief 'v1.1 (x: y) model_info rootPath'\``
    );
  });

  it("reads a project path with a quote in it, and prints no command where a value's end can't be told", () => {
    const rootPath = '/w "q" x';
    const written = `project_status with list: "stagedChangesets", rootPath: "${rootPath}".`;
    expect(inCliTerms(written, { program, args: { rootPath } })).toBe(`\`dr project status --list stagedChangesets --model '${rootPath}'\`.`);
    expect(inCliTerms(written, { program })).not.toContain("`");
  });

  it("leaves the model's own data in a brief as it is", () => {
    const hint = 'changeset_brief {"sections":["gaps"]}';
    const written = 'changeset_brief {"sections":["changes"]}';
    const element = { name: hint, attributes: { note: written }, before: { summary: written } };
    const answer = JSON.stringify({ note: hint, elements: [element] });
    expect(JSON.parse(answerInCliTerms(answer, { program, args: { changeset: "p" } }))).toEqual({
      note: "`dr changeset brief p --sections gaps`",
      elements: [element],
    });
  });

  it("writes out the calls a sentence leaves in shorthand", () => {
    expect(
      inCliTerms(
        'Counted under pages, not listed: list: "stagedChangesets" (2), list: "siblingPlans" (1). Each is one call: project_status with that list and rootPath: "/r".',
        { program }
      )
    ).toEndWith(
      "Each is one call: `dr project status --list stagedChangesets --model /r`, `dr project status --list siblingPlans --model /r`."
    );
    expect(inCliTerms('project_status with list: "changedSourceFiles", rootPath: "/r" or list: "uncommittedSourceFiles" returns it', { program })).toBe(
      "`dr project status --list changedSourceFiles --model /r` or `dr project status --list uncommittedSourceFiles --model /r` returns it"
    );
  });
});
