/**
 * `dr changeset verify` and changeset_verify give one answer for one plan, record and index (#2735): the call paths between the
 * ends of a missing link and the symbol lines that place a changed file's leads. Both surfaces run here, on the same project.
 *
 * codebase-memory-mcp is not needed: the analyzer is faked where both surfaces reach it (the default codebase tool deps); the
 * plan, the record, git, the freshness rule and the reports are the real code.
 */

import { analyzerProcesses } from "../../../src/analyzers/start-failure.js";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetCommitHandler } from "../../../src/mcp/tools/changeset-commit.js";
import { changesetVerifyHandler } from "../../../src/mcp/tools/changeset-verify.js";
import { defaultCodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { changesetVerifyCommand } from "../../../src/commands/changeset-verify.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";

const LAYOUT = "src/layout.ts";
const CODE = "src/code.ts";
const CALLER = "application.applicationfunction.render";
const CALLEE = "application.applicationfunction.measure";
const PATH = ["render", "helper", "measure"];

let rootPath: string;
const patched: Array<{ mockRestore(): void }> = [];

const ok = (result: any): any => {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
};
const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: rootPath, stdout: "pipe", stderr: "pipe" });
const add = async (name: string, file: string, symbol: string, sourceProvenance = "manual") =>
  ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name, description: `${name}.`, sourceFile: file, sourceSymbol: symbol, sourceProvenance, rootPath } as any));

beforeEach(async () => {
  clearModelCache();
  const dir = join(tmpdir(), `dr-verify-parity-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(dir, "src"), { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Parity", version: "0.1.0" });
  await writeFile(join(rootPath, LAYOUT), "export function layout() {\n  return 1;\n}\n\nexport function other() {\n  return 2;\n}\n");
  await writeFile(join(rootPath, CODE), "export function render() {}\nexport function measure() {}\n");

  // A modelled element the plan never touches, sourced to the file the build then changes.
  ok(await changesetCreateHandler({ name: "base-element", rootPath }));
  await add("layout", LAYOUT, "layout");
  ok(await changesetCommitHandler({ changeset: "base-element", rootPath }));

  ok(await changesetCreateHandler({ name: "plan", description: "Render measures.", rootPath }));
  await add("render", CODE, "render");
  await add("measure", CODE, "measure");
  ok(await relationshipAddHandler({ source: CALLER, predicate: "depends-on", target: CALLEE, rootPath }));
  ok(await changesetDeactivateHandler({ rootPath }));

  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  // The build changes `other` only: placed by the graph's lines, `layout` is unchanged; without them it is unplaced.
  await writeFile(join(rootPath, LAYOUT), "export function layout() {\n  return 1;\n}\n\nexport function other() {\n  return 3;\n}\n");

  // The as-built record: both functions, staged by extraction, and no link between them.
  const record = ok(await changesetCreateHandler({ name: "as-built", rootPath }));
  const recordDir = join(rootPath, ".dr", "analyzers", "extract");
  await mkdir(recordDir, { recursive: true });
  const staged = ["render", "measure"].map((symbol) => ({ id: `application.applicationfunction.${symbol}`, file: CODE, symbol, label: "Function" }));
  await writeFile(
    join(recordDir, `${record.id.replace(/[^\w.-]/g, "_")}.json`),
    JSON.stringify({ changesetId: record.id, changesetName: "as-built", since: "HEAD", layers: null, createdAt: "", cards: [], staged })
  );
  await add("render", CODE, "render", "extracted");
  await add("measure", CODE, "measure", "extracted");
  ok(await changesetDeactivateHandler({ rootPath }));
  const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
  await manager.declarePurpose("as-built", { purpose: "verification", verifies: (await manager.load("plan"))!.id!, scope: { since: "HEAD" } });

  const head = git("rev-parse", "HEAD").stdout.toString().trim();
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  await writeIndexMeta({ git_head: head, timestamp: new Date(Date.now() + 60_000).toISOString(), node_count: 10, edge_count: 1 }, rootPath, "cbm");

  const backend = {
    name: "cbm",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    callPaths: async (_root: string, pairs: unknown[]) => pairs.map(() => PATH),
    symbolLines: async () =>
      new Map([
        [
          LAYOUT,
          [
            { qualifiedName: "p.src.layout.layout", name: "layout", start: 1, end: 3 },
            { qualifiedName: "p.src.layout.other", name: "other", start: 5, end: 7 },
          ],
        ],
      ]),
  } as unknown as AnalyzerBackend;
  patched.push(
    spyOn(defaultCodebaseToolDeps, "getAnalyzer").mockImplementation(async () => backend),
    spyOn(defaultCodebaseToolDeps, "discover").mockImplementation(async () => ({ found: [], selected: "cbm" })),
    spyOn(defaultCodebaseToolDeps, "analyzerBinary").mockImplementation(async () => null)
  );
  clearModelCache();
});

afterEach(async () => {
  while (patched.length) patched.pop()!.mockRestore();
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

/** What `dr changeset verify` prints. */
async function command(options: { json?: boolean }): Promise<string> {
  const printed: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => void printed.push(args.join(" ")));
  // A refused run exits: that would end the test process.
  const exit = spyOn(process, "exit").mockImplementation(((code: number) => {
    throw new Error(`exit ${code}: ${printed.join("\n")}`);
  }) as never);
  try {
    await changesetVerifyCommand("plan", { model: rootPath, against: "as-built", ...options });
  } finally {
    log.mockRestore();
    exit.mockRestore();
  }
  return printed.join("\n");
}

describe("changeset_verify with an analyzer that will not start (#2807)", () => {
  it("says the installed analyzer could not be started, with its error, not that none is installed", async () => {
    const read = analyzerProcesses.read;
    analyzerProcesses.read = () => [];
    patched.push(
      spyOn(defaultCodebaseToolDeps, "discover").mockImplementation(async () => ({
        found: [{ name: "cbm", display_name: "CBM", description: "", homepage: "", installed: false, error: "codebase-memory-mcp was found at /bin/cbm but failed to initialize: boom" }],
      }))
    );
    try {
      const report = ok(await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, detail: "full", rootPath } as any));
      const notes = report.notes.join("\n");
      expect(notes).toContain("the installed code analyzer cbm could not be started: codebase-memory-mcp was found at /bin/cbm but failed to initialize: boom");
      expect(notes).toContain("codebase-memory-mcp --version");
      expect(notes).not.toContain("is installed");
    } finally {
      analyzerProcesses.read = read;
    }
  });
});

describe("dr changeset verify and changeset_verify on one plan (#2735)", () => {
  it("both list the call path between a missing link's ends, and place the leads by the graph's symbol lines", async () => {
    const tool = ok(await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, detail: "full", rootPath } as any));
    const cli = JSON.parse(await command({ json: true }));

    expect(tool.relationships.callPathsToCheck).toMatchObject([{ path: PATH, planned: { source: CALLER, target: CALLEE } }]);
    expect(tool.relationships.missing).toEqual([]);
    expect(tool.onChangedFiles).toMatchObject([{ id: "application.applicationfunction.layout", reading: "unchanged" }]);
    expect(cli.relationships).toEqual(tool.relationships);
    expect(cli.onChangedFiles).toEqual(tool.onChangedFiles);
    expect(cli.summary).toEqual(tool.summary);
  }, 120_000);

  it("prints the call paths in the command's text report", async () => {
    const text = await command({});
    expect(text).toContain("1 call paths to check");
    expect(text).toContain("Planned links with a call path between their ends (to check)");
    expect(text).toContain("render -> helper -> measure");
  }, 120_000);

  it("both say what was not read when no analyzer can be", async () => {
    patched.push(spyOn(defaultCodebaseToolDeps, "getAnalyzer").mockImplementation(async () => undefined));
    const tool = ok(await changesetVerifyHandler({ changeset: "plan", against: { changeset: "as-built" }, detail: "full", rootPath } as any));
    const cli = JSON.parse(await command({ json: true }));
    for (const report of [tool, cli]) {
      expect(report.relationships.callPathsToCheck).toBeUndefined();
      expect(report.notes.join(" ")).toContain("Call paths between the ends of links the build doesn't show were not looked for: no code analyzer that reads call paths is installed");
    }
  }, 120_000);
});
