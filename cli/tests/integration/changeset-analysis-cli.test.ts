/**
 * dr changeset brief and dr changeset impact (#2016): the CLI faces of the changeset_brief and
 * changeset_impact MCP tools, so a session without the dr MCP tools can do /dr-plan's review step.
 * They run the tools' own handlers, so what they print is what the tools return.
 */

import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createTestWorkdir } from "../helpers/golden-copy.js";
import { Model } from "../../src/core/model.js";
import { StagingAreaManager } from "../../src/core/staging-area.js";
import { runDr } from "../helpers/cli-runner.js";
import { changesetBriefHandler, changesetImpactHandler } from "../../src/mcp/tools/changeset-analysis-tools.js";
import { clearModelCache } from "../../src/mcp/tools/shared.js";

const GOAL = "motivation.goal.ship-exports";

/** The JSON object a command printed (the last top-level object in its output). */
function jsonOf(stdout: string): any {
  const start = stdout.indexOf("{");
  return JSON.parse(stdout.slice(start));
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): any {
  return JSON.parse(result.content[0].text!);
}

describe("dr changeset brief and dr changeset impact", () => {
  let root: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const workdir = await createTestWorkdir();
    root = workdir.path;
    cleanup = workdir.cleanup;
    clearModelCache();
    const model = await Model.load(root, { lazyLoad: false });
    const manager = new StagingAreaManager(root, model);
    const changeset = await manager.create("ship-exports", "Ship order exports.");
    await manager.stage(changeset.id!, {
      type: "add",
      elementId: GOAL,
      layerName: "motivation",
      timestamp: new Date().toISOString(),
      after: {
        id: randomUUID(),
        spec_node_id: "motivation.goal",
        type: "goal",
        layer_id: "motivation",
        name: "ship-exports",
        attributes: { priority: "high" },
      },
    });
  });

  afterEach(async () => {
    clearModelCache();
    await cleanup().catch(() => undefined);
  });

  it("lists both under dr changeset --help", async () => {
    const help = await runDr(["changeset", "--help"], { cwd: root });
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("brief [options] [changeset]");
    expect(help.stdout).toContain("impact [options] [changeset]");
  });

  it("brief prints what changeset_brief returns, for a changeset named", async () => {
    const result = await runDr(["changeset", "brief", "ship-exports"], { cwd: root });
    expect(result.exitCode).toBe(0);
    const printed = jsonOf(result.stdout);
    expect(printed.changeset).toMatchObject({ name: "ship-exports", status: "staged" });
    expect(printed.summary).toMatchObject({ elementsAdded: 1 });

    clearModelCache();
    const tool = textOf(await changesetBriefHandler({ changeset: "ship-exports", rootPath: root }));
    expect(printed).toEqual(tool);
  });

  it("brief --sections, --layers and --ids narrow it as the tool's arguments do", async () => {
    const result = await runDr(
      ["changeset", "brief", "ship-exports", "--sections", "changes,gaps", "--layers", "motivation", "--ids", GOAL],
      { cwd: root }
    );
    expect(result.exitCode).toBe(0);
    const printed = jsonOf(result.stdout);
    expect(printed.sections).toEqual(["changes", "gaps"]);
    expect(printed.changes.map((c: any) => c.id)).toEqual([GOAL]);

    clearModelCache();
    const tool = textOf(
      await changesetBriefHandler({ changeset: "ship-exports", sections: ["changes", "gaps"], layers: ["motivation"], ids: [GOAL], rootPath: root })
    );
    expect(printed).toEqual(tool);
  });

  it("brief says which sections exist when one is not", async () => {
    const result = await runDr(["changeset", "brief", "ship-exports", "--sections", "gaps,nope"], { cwd: root });
    expect(result.exitCode).not.toBe(0);
    const out = `${result.stdout}\n${result.stderr}`;
    expect(out).toContain("unknown section nope");
    expect(out).toContain("acceptedGaps");
  });

  it("brief and impact refuse a changeset that does not exist: exit 1, as JSON with --json", async () => {
    for (const command of ["brief", "impact"]) {
      const text = await runDr(["changeset", command, "no-such-plan"], { cwd: root });
      expect(text.exitCode).toBe(1);
      expect(text.stderr).toContain("Error: Changeset no-such-plan not found");

      const json = await runDr(["changeset", command, "no-such-plan", "--json"], { cwd: root });
      expect(json.exitCode).toBe(1);
      const body = jsonOf(json.stdout);
      expect(body).toMatchObject({ status: "error", code: 1 });
      expect(body.message).toContain("no-such-plan");
    }
  });

  it("brief and impact refuse in CLI terms: no [mcp] line, and the suggestions name the CLI command (#2123)", async () => {
    for (const command of ["brief", "impact"]) {
      const text = await runDr(["changeset", command, "no-such-plan"], { cwd: root });
      expect(text.exitCode).toBe(1);
      expect(text.stderr).not.toContain("[mcp]");
      expect(text.stderr).toContain('Use "dr changeset list" to see the staged changesets');
      expect(text.stderr).not.toContain("changeset_list");
      expect(text.stderr).not.toContain("status:");

      const json = await runDr(["changeset", command, "no-such-plan", "--json"], { cwd: root });
      expect(json.stderr).not.toContain("[mcp]");
      expect(jsonOf(json.stdout).suggestions).toEqual(['Use "dr changeset list" to see the staged changesets']);
    }
  });

  it("with no model there, they say --model and dr init, not rootPath and project_init", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dr-no-model-"));
    try {
      for (const command of ["brief", "impact"]) {
        const result = await runDr(["changeset", command, "--model", dir], { cwd: root });
        expect(result.exitCode).toBe(1);
        expect(result.stderr).not.toContain("[mcp]");
        expect(result.stderr).not.toContain("rootPath");
        expect(result.stderr).not.toContain("project_init");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("the MCP tools still answer a missing changeset in MCP terms, and log it", async () => {
    clearModelCache();
    const log = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const handler of [changesetBriefHandler, changesetImpactHandler]) {
        const result = await handler({ rootPath: root, changeset: "no-such-plan" });
        expect(result.isError).toBe(true);
        expect(textOf(result).suggestions).toEqual(['Use "changeset_list" to see the staged changesets (status: "all" lists every one)']);
      }
      // Only this test's kind of line: another file's work in the same process writes to the console too (#2888).
      expect(log.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("[mcp]"))).toEqual([
        expect.stringContaining("[mcp] tool error: Changeset no-such-plan not found"),
        expect.stringContaining("[mcp] tool error: Changeset no-such-plan not found"),
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it("brief and impact read the active changeset when none is named, and say so when there is none", async () => {
    const none = await runDr(["changeset", "brief", "--json"], { cwd: root });
    expect(none.exitCode).toBe(1);
    expect(jsonOf(none.stdout).message).toContain("changeset");

    const activated = await runDr(["changeset", "activate", "ship-exports"], { cwd: root });
    expect(activated.exitCode).toBe(0);
    for (const command of ["brief", "impact"]) {
      const result = await runDr(["changeset", command], { cwd: root });
      expect(result.exitCode).toBe(0);
      expect(jsonOf(result.stdout).changeset.name).toBe("ship-exports");
    }
  });

  it("impact prints what changeset_impact returns, and pages and walks as its arguments do", async () => {
    const result = await runDr(["changeset", "impact", "ship-exports", "--depth", "1", "--detail", "full", "--limit", "5"], { cwd: root });
    expect(result.exitCode).toBe(0);
    const printed = jsonOf(result.stdout);
    expect(printed).toMatchObject({ depth: 1, changed: 1 });
    expect(printed.detail).toBeUndefined(); // detail "full" answers without the compact marker
    expect(printed.page.returned).toBeLessThanOrEqual(5);

    clearModelCache();
    const tool = textOf(await changesetImpactHandler({ changeset: "ship-exports", depth: 1, detail: "full", limit: 5, rootPath: root }));
    // The next-page hint names the call with the root it was given: compare what the walk found.
    const { more: _printedMore, ...printedRest } = printed;
    const { more: _toolMore, ...toolRest } = tool;
    expect(printedRest).toEqual(toolRest);
  });

  it("impact --from walks from the elements named", async () => {
    const result = await runDr(["changeset", "impact", "ship-exports", "--from", GOAL, "--depth", "1"], { cwd: root });
    expect(result.exitCode).toBe(0);
    const printed = jsonOf(result.stdout);
    expect(printed.reached).toBeGreaterThanOrEqual(0);
    expect(printed.unknownFrom ?? []).toEqual([]);

    const unknown = await runDr(["changeset", "impact", "ship-exports", "--from", "motivation.goal.no-such"], { cwd: root });
    expect(unknown.exitCode).toBe(0);
    expect(jsonOf(unknown.stdout).unknownFrom).toEqual(["motivation.goal.no-such"]);
  });

  it("rejects an option value the tool would refuse before it runs", async () => {
    const depth = await runDr(["changeset", "impact", "ship-exports", "--depth", "9"], { cwd: root });
    expect(depth.exitCode).not.toBe(0);
    expect(`${depth.stdout}\n${depth.stderr}`).toContain("at most 6");

    const limit = await runDr(["changeset", "brief", "ship-exports", "--limit", "0"], { cwd: root });
    expect(limit.exitCode).not.toBe(0);
    expect(`${limit.stdout}\n${limit.stderr}`).toContain("at least 1");
  });

  it("checks the options against the tool's own input schema, naming the option", async () => {
    const hops = await runDr(["changeset", "brief", "ship-exports", "--max-hops", "50"], { cwd: root });
    expect(hops.exitCode).toBe(1);
    expect(`${hops.stdout}\n${hops.stderr}`).toContain("--max-hops");

    const hopsJson = await runDr(["changeset", "brief", "ship-exports", "--max-hops", "50", "--json"], { cwd: root });
    expect(hopsJson.exitCode).toBe(1);
    expect(JSON.parse(hopsJson.stdout).message).toContain("--max-hops");

    const since = await runDr(["changeset", "brief", "ship-exports", "--since", "-5"], { cwd: root });
    expect(since.exitCode).toBe(1);
    expect(`${since.stdout}\n${since.stderr}`).toContain("--since");
  });

  it("takes the revisionToken of a changeset with nothing staged as --since", async () => {
    const empty = await runDr(["changeset", "brief", "ship-exports", "--since", "-1:e3b0c44298fc"], { cwd: root });
    expect(`${empty.stdout}\n${empty.stderr}`).not.toContain("a revision number, or the revisionToken");
  });
});
