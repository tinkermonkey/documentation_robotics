/**
 * Every verify output tells the agent how to interpret it (#1565, the founding rule in CLAUDE.md):
 * changeset_verify in each form it takes, its code-graph form, `dr changeset verify --json`,
 * and the analyzer verify report that codebase_verify and `dr analyzer verify` share. A form with no
 * `interpret` block fails here. codebase_verify's tool answers are checked in codebase-tools.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetVerifyHandler } from "../../../src/mcp/tools/changeset-verify.js";
import { verifyAgainstCode } from "../../../src/core/code-evidence.js";
import { codebaseVerifyInterpret, changesetVerifyInterpret } from "../../../src/core/verify-interpret.js";
import { formatVerifyJSON, formatVerifyMarkdown, formatVerifyText } from "../../../src/export/verify-formatters.js";
import { formatVerifyReport } from "../../../src/commands/changeset-verify.js";
import { verifyChangesetInModel } from "../../../src/core/changeset-verify.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import type { VerifyReport } from "../../../src/analyzers/types.js";
import { expectInterpretBlock } from "../../helpers/interpret.js";

/** A fake graph's files say nothing of a symbol it lacks. */
const lacks = () => ({ state: "lacks" as const });

const parse = (result: any) => JSON.parse(result.content[0].text);
async function ok(result: any): Promise<any> {
  if (result.isError) throw new Error(result.content[0].text);
  return parse(result);
}

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-verify-interpret-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Interpret Test Model", version: "0.1.0" });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

async function stage(name: string, goal: string): Promise<void> {
  await ok(await changesetCreateHandler({ name, rootPath }));
  await ok(await modelAddHandler({ layer: "motivation", type: "goal", name: goal, attributes: { priority: "high" }, rootPath }));
  await ok(await changesetDeactivateHandler({ rootPath }));
}

describe("changeset_verify carries interpret in every form", () => {
  it("compact, sections, full, and a filtered report", async () => {
    await stage("plan", "faster-checkout");
    await stage("as-built", "faster-checkout");
    const args = { changeset: "plan", against: { changeset: "as-built" }, rootPath };

    const compact = await ok(await changesetVerifyHandler(args));
    expectInterpretBlock(compact, "compact");
    // The block names the pairing, and there is no one-word verdict to rule.
    expect(compact.interpret.rule).toContain("no one-word verdict");
    expect(compact).not.toHaveProperty("verdict");
    expect(compact.interpret.evidence.map((e: any) => e.what).join(" ")).toContain("matched");

    expectInterpretBlock(await ok(await changesetVerifyHandler({ ...args, sections: ["matched"] })), "sections");
    expectInterpretBlock(await ok(await changesetVerifyHandler({ ...args, detail: "full" })), "full");
    expectInterpretBlock(await ok(await changesetVerifyHandler({ ...args, layers: ["motivation"] })), "filtered");
  });

  it("names the moved candidates and the to-check lists only when the report has them", async () => {
    const empty = changesetVerifyInterpret({
      summary: {
        elements: { missing: 0, divergent: 0, unverifiable: 0, unplanned: 0, probable: 0, matched: 1 },
        relationships: { missing: 0, divergent: 0, unverifiable: 0, unplanned: 0, probable: 0, matched: 0 },
      },
      elements: { missing: [] },
      relationships: {},
    });
    expect(empty.evidence.map((e) => e.what)).toEqual(["matched / probable", "missing and divergent"]);

    const moved = changesetVerifyInterpret({
      summary: {
        elements: { missing: 1, divergent: 0, unverifiable: 2, unplanned: 0, probable: 0, matched: 0 },
        relationships: { missing: 0, divergent: 0, unverifiable: 0, unplanned: 0, probable: 0, matched: 0 },
      },
      elements: { missing: [{ movedCandidates: [{}] as never }] },
      relationships: { suggestedToCheck: [{}] as never },
    });
    const whats = moved.evidence.map((e) => e.what);
    expect(whats).toContain("missing items with movedCandidates");
    expect(whats).toContain("unverifiable");
    expect(whats.some((w) => w.includes("suggestedToCheck"))).toBe(true);
  });

  it("names links not found in the build apart from what extraction can't see, and first to read (#2803)", () => {
    const none = { missing: 0, divergent: 0, unverifiable: 0, unplanned: 0, probable: 0, matched: 1 };
    const interpret = changesetVerifyInterpret({
      summary: { elements: none, relationships: { ...none, unverifiable: 3, notFoundInBuild: 2 } },
      elements: { missing: [] },
      relationships: {},
    });
    const counts = Object.fromEntries(interpret.evidence.map((e) => [e.what, (e as { count?: number }).count]));
    expect(counts["unverifiable links marked notFoundInBuild"]).toBe(2);
    expect(counts["the other unverifiable items"]).toBe(1);
    expect(interpret.start.join("\n")).toContain("Read the 2 link(s) marked notFoundInBuild first");
  });

  it("the report the CLI prints says how to read it, in text and in JSON", async () => {
    await stage("plan", "faster-checkout");
    await stage("as-built", "faster-checkout");
    const model = await Model.load(rootPath);
    const manager = new StagingAreaManager(model.rootPath, model);
    const planned = (await manager.load("plan"))!;
    const asBuilt = (await manager.load("as-built"))!;
    const report = await verifyChangesetInModel(model, { planned, against: { changeset: asBuilt } });
    const text = formatVerifyReport(report);
    expect(text).toContain("How to read this");
    expect(text).toContain("You judge whether the build matches the plan");
    expectInterpretBlock({ interpret: changesetVerifyInterpret(report) }, "cli json");
  });
});

describe("against the code graph", () => {
  it("carries interpret, found or not", async () => {
    const report = await verifyAgainstCode(
      {
        label: "plan",
        elements: [
          { id: "api.operation.a", op: "add", layer: "api", type: "operation", name: "a", sourceReference: { locations: [{ file: "a.ts", symbol: "a" }] } },
          { id: "api.operation.b", op: "add", layer: "api", type: "operation", name: "b" },
        ],
        relationships: [],
      } as never,
      { inFile: lacks, symbols: async (sites) => sites.map(() => ({ exact: null, elsewhere: ["b.ts"] })), paths: async () => [] }
    );
    expectInterpretBlock(report, "against code");
    expect(report.interpret.rule).toContain("not verdicts");
  });
});

describe("the analyzer verify report (codebase_verify, dr analyzer verify)", () => {
  const report: VerifyReport = {
    generated_at: "2026-12-01T00:00:00.000Z",
    project_root: "/p",
    analyzer: "cbm",
    analyzer_indexed_at: "2026-12-01T00:00:00.000Z",
    changeset_context: { active: false } as never,
    layers_verified: ["api"],
    buckets: { matched: [], in_graph_only: [], in_model_only: [], ignored: [] },
    summary: { matched_count: 0, gap_count: 0, drift_count: 0 } as never,
  };

  it("JSON, markdown and text each say how to read it", () => {
    expectInterpretBlock(JSON.parse(formatVerifyJSON(report)), "analyzer json");
    expect(formatVerifyMarkdown(report)).toContain("How to read this report");
    expect(formatVerifyText(report)).toContain("How to read this report");
  });

  it("the block says a type on an in-code entry is a suggestion", () => {
    const block = codebaseVerifyInterpret({
      layers: [
        {
          layer: "testing",
          status: "drifted",
          buckets: { matched: [], in_graph_only: [{}, {}], in_model_only: [{}] },
        },
      ] as never,
    });
    expect(block.rule).toContain("suggest");
    expect(block.evidence.find((e) => e.what === "in_graph_only")?.count).toBe(2);
    expect(block.evidence.find((e) => e.what === "in_model_only")?.count).toBe(1);
  });
});
