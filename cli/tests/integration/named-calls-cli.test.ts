/**
 * A next call a `dr` answer names runs as it is printed (#2902). Each command that can name one is
 * run on a made-up project, the line it names is handed to a shell from another folder, and the
 * next page is what comes back. The project's folder needs quoting.
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "bun";
import { createTestWorkdir } from "../helpers/golden-copy.js";
import { runDr } from "../helpers/cli-runner.js";
import { Model } from "../../src/core/model.js";
import { StagingAreaManager } from "../../src/core/staging-area.js";
import { NO_CLI_ARGUMENTS, NO_CLI_COMMAND } from "../../src/commands/mcp-command.js";

const GOAL = "motivation.goal.ship-exports";
const REQUIREMENTS = 40;
const CLI = new URL("../../dist/cli.js", import.meta.url).pathname;

/** The JSON object a command printed (the last top-level object in its output). */
const jsonOf = (stdout: string): any => JSON.parse(stdout.slice(stdout.indexOf("{")));

/** Every command line a text names, as printed between backticks. */
const linesIn = (text: string): string[] => [...text.matchAll(/`((?:cd [^`]*?&& )?dr [^`]+)`/g)].map((match) => match[1]);

describe("a next call a dr answer names runs as printed", () => {
  let root: string;
  let elsewhere: string;

  beforeAll(async () => {
    const workdir = await createTestWorkdir();
    root = `${workdir.path} it's (a) project`;
    await rename(workdir.path, root);
    elsewhere = await mkdtemp(join(tmpdir(), "dr-elsewhere-"));
    const manager = new StagingAreaManager(root, await Model.load(root, { lazyLoad: false }));

    const stageElement = (changeset: string, type: string, name: string) =>
      manager.stage(changeset, {
        type: "add",
        elementId: `motivation.${type}.${name}`,
        layerName: "motivation",
        timestamp: new Date().toISOString(),
        after: { id: randomUUID(), spec_node_id: `motivation.${type}`, type, layer_id: "motivation", name, attributes: { priority: "high" } },
      });

    const plan = await manager.create("ship-exports", "Ship order exports.");
    await stageElement(plan.id!, "goal", "ship-exports");
    for (let i = 0; i < REQUIREMENTS; i++) {
      await stageElement(plan.id!, "requirement", `export-${i}`);
      const source = `motivation.requirement.export-${i}`;
      await manager.stage(plan.id!, {
        type: "relationship-add",
        elementId: `${source}::realizes::${GOAL}`,
        layerName: "motivation",
        timestamp: new Date().toISOString(),
        after: { source, predicate: "realizes", target: GOAL, layer: "motivation", category: "structural" },
      } as never);
    }
    const second = await manager.create("second-plan", "Another plan.");
    await stageElement(second.id!, "goal", "second");
    await manager.create("empty-record", "A record that changes nothing.");
  }, 120_000);

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  });

  /** Runs a printed line in a POSIX shell, away from the project, with `dr` the built CLI. */
  const runLine = (line: string): { stdout: string; answer: any } => {
    const result = spawnSync(["sh", "-c", `dr() { node "$DR_CLI" "$@"; }\n${line}`], {
      cwd: elsewhere,
      env: { ...process.env, DR_CLI: CLI },
    });
    const stdout = result.stdout.toString();
    expect(`${result.exitCode} ${result.stderr.toString()}`).toBe("0 ");
    return { stdout, answer: jsonOf(stdout) };
  };

  const run = async (args: string[]): Promise<any> => {
    const result = await runDr([...args, "--model", root], { cwd: elsewhere });
    expect(`${result.exitCode} ${result.stderr}`).toBe("0 ");
    return jsonOf(result.stdout);
  };

  it("dr changeset brief: the next page of its lists", async () => {
    const first = await run(["changeset", "brief", "ship-exports", "--sections", "changes", "--limit", "5"]);
    const [next] = linesIn(first.more);
    const second = runLine(next).answer;
    expect(second.page.offset).toBe(first.page.nextOffset);
    expect(second.changes.map((c: any) => c.id)).not.toEqual(first.changes.map((c: any) => c.id));
    // And the page after, from the line the second page prints.
    expect(runLine(linesIn(second.more)[0]).answer.page.offset).toBe(second.page.nextOffset);
  }, 60_000);

  it("dr changeset brief: the next connections of an element (--connection-offset)", async () => {
    const first = await run(["changeset", "brief", "ship-exports", "--sections", "changes", "--ids", GOAL, "--target-bytes", "2000"]);
    const { nextOffset } = first.changes[0].connectionPage;
    const next = linesIn(first.more).find((line) => line.includes("--connection-offset"))!;
    const second = runLine(next).answer;
    expect(second.changes[0].connectionPage.offset).toBe(nextOffset);
  }, 60_000);

  it("dr changeset brief: the calls that read the lists a small answer cuts", async () => {
    const first = await run(["changeset", "brief", "ship-exports", "--target-bytes", "2000"]);
    const lines = linesIn(first.more);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(runLine(line).answer.sections).toBeArray();
  }, 60_000);

  it("dr changeset brief: a call that keeps the caller's long list of ids names them all", async () => {
    const ids = [GOAL, ...Array.from({ length: 24 }, (_, i) => `motivation.requirement.export-${i}`)];
    const first = await run(["changeset", "brief", "ship-exports", "--sections", "changes", "--ids", ids.join(","), "--limit", "5"]);
    const [next] = linesIn(first.more);
    expect(next).toContain(ids.join(","));
    const second = runLine(next).answer;
    expect(second.page.totals.changes).toBe(ids.length);
    expect(second.page.offset).toBe(first.page.nextOffset);
  }, 60_000);

  it("dr changeset impact: the next page of the walk, of the hubs (--list) and of the unknown ids", async () => {
    for (const args of [
      ["--from", GOAL, "--limit", "3"],
      ["--from", GOAL, "--hub-threshold", "0", "--list", "hubs", "--limit", "3"],
      ["--from", "motivation.goal.no-such,motivation.goal.nor-this", "--list", "unknownFrom", "--limit", "1"],
    ]) {
      const first = await run(["changeset", "impact", "ship-exports", ...args]);
      const next = linesIn(first.more).find((line) => line.includes("--offset"))!;
      expect(runLine(next).answer.page.offset).toBe(first.page.nextOffset);
    }
  }, 60_000);

  it("dr project status --list: the next page of a list", async () => {
    const first = await run(["project", "status", "--list", "stagedChangesets", "--limit", "1"]);
    const second = runLine(linesIn(first.more)[0]).answer;
    expect(second.page.offset).toBe(first.page.nextOffset);
    expect(second.items[0].name).not.toBe(first.items[0].name);
  }, 60_000);

  it("dr project status: each list it only counts, and each it cuts, has its call", async () => {
    const compact = await run(["project", "status"]);
    const lines = [compact, compact.changesets].flatMap((part) => (part?.changesets?.more ? linesIn(part.changesets.more) : linesIn(part?.more ?? "")));
    const lists = lines.filter((line) => line.includes("--list stagedChangesets"));
    expect(lists.length).toBeGreaterThan(0);
    expect(runLine(lists[0]).answer.items.length).toBe(3);
    // Every command the next step names with arguments, or bare, is one that exists.
    for (const command of Object.values<string>(compact.nextStep.cli.commands)) {
      if (command === NO_CLI_COMMAND || command.startsWith("a dr MCP tool call")) continue;
      const words = command.slice(command.lastIndexOf("dr ")).split(" --")[0].split(" ").slice(1);
      expect((await runDr([...words, "--help"], { cwd: root })).exitCode).toBe(0);
    }
  }, 60_000);

  it("dr project status: a drifted plan's next call has its command, as cli", async () => {
    // The base takes an element the plan also adds, so the plan's base has drifted.
    const added = await runDr(["add", "motivation", "goal", "second", "--attributes", '{"priority":"low"}', "--model", root], { cwd: elsewhere });
    expect(added.exitCode).toBe(0);
    const list = await run(["project", "status", "--list", "stagedChangesets"]);
    const drifted = list.items.find((item: any) => item.drift?.next);
    expect(drifted.drift.next).toMatchObject({ tool: "changeset_brief", args: { sections: ["drift"] } });
    expect(runLine(drifted.drift.next.cli).answer.sections).toEqual(["drift"]);
  }, 60_000);

  it("dr changeset commit: a refusal's commands name the project it was pointed at", async () => {
    const model = await Model.load(root, { lazyLoad: false });
    const manager = new StagingAreaManager(root, model);
    const verifies = (await manager.resolve("ship-exports"))!.id;
    await manager.create("built", "Verification record", undefined, { purpose: "verification", verifies });
    const result = await runDr(["changeset", "commit", "built", "--model", root], { cwd: elsewhere });
    expect(result.exitCode).toBe(1);
    const at = `--model '${root.replaceAll("'", `'\\''`)}'`;
    expect(result.stderr).toContain(`Land the plan instead: dr changeset commit "ship-exports" ${at}`);
    expect(result.stderr).toContain(`discard it: dr changeset delete "built" ${at}`);
  }, 60_000);

  it("dr changeset commit: a warning's call that no command takes stays the tool call, whole", async () => {
    const result = await runDr(["changeset", "commit", "ship-exports", "--model", root, "--force", "--no-validate"], { cwd: elsewhere });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`changeset_verify {"rootPath":${JSON.stringify(root)},"changeset":"ship-exports"} (${NO_CLI_ARGUMENTS})`);
    expect(result.stdout).toContain(`codebase_extract {"rootPath":${JSON.stringify(root)},"since":"<the base branch>","plan":"ship-exports"} (${NO_CLI_COMMAND})`);
  }, 60_000);

  // Runs after the landing above: the landed plan, compared with a record that changes nothing.
  it("dr changeset verify: a call in the reasons for its confidence reads in CLI terms", async () => {
    const report = await run(["changeset", "verify", "ship-exports", "--against", "empty-record", "--json"]);
    const reason = report.confidence.because.find((line: string) => line.includes("record changes nothing"));
    expect(reason).toContain(`changeset_verify with against: {code: true}, rootPath: ${JSON.stringify(root)} (${NO_CLI_ARGUMENTS})`);
    const text = await runDr(["changeset", "verify", "ship-exports", "--against", "empty-record", "--model", root], { cwd: elsewhere });
    expect(text.stdout).toContain(`(${NO_CLI_ARGUMENTS})`);
  }, 60_000);
});
