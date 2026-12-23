/**
 * A plan that stages no model change says so, and names the check (#2516): codebase_extract with
 * since=<the PR's base>, where 0 cards means the change adds nothing to the model. changeset_create,
 * changeset_brief (every form) and changeset_impact say it in one wording, and the call they name is
 * one the registered tool takes (the milestone's rule: every hint is a call that works).
 */

import { describe, it, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetBriefHandler, changesetImpactHandler } from "../../../src/mcp/tools/changeset-analysis-tools.js";
import { registeredInputSchema, registeredTools } from "../../../src/mcp/tool-registry.js";
import { BASE_PLACEHOLDER, emptyPlanFields, emptyPlanNote, type EmptyPlanCall } from "../../../src/core/empty-plan.js";

const parse = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0].text!);

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", args, { cwd, stdio: "pipe", encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

/** A model in a folder that is (or is not) a git checkout with a `main` to be the PR's base. */
async function withProject(options: { git: boolean }, test: (rootPath: string) => Promise<void>): Promise<void> {
  clearModelCache();
  const rootPath = join(tmpdir(), `dr-empty-plan-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  try {
    await Model.init(rootPath, { name: "Empty plan", version: "0.1.0" });
    if (options.git) {
      git(rootPath, "init", "-q", "-b", "main");
      git(rootPath, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "base");
    }
    await test(rootPath);
  } finally {
    clearModelCache();
    await rm(rootPath, { recursive: true, force: true });
  }
}

/** The call an answer names is one the registered tool takes: its name is registered, its arguments parse. */
function expectCallWorks(call: EmptyPlanCall, rootPath: string): void {
  const tool = registeredTools().find((t) => t.name === call.tool);
  expect(tool).toBeDefined();
  const parsed = registeredInputSchema(tool!.name, tool!.inputSchema).safeParse(call.arguments);
  expect(parsed.success).toBe(true);
  expect(call.arguments.since).toBe("main");
  expect(call.arguments.rootPath).toBe(rootPath);
}

const EMPTY_PLAN_WORDS = "stages no model change";

describe("an empty plan names the extract check (#2516)", () => {
  it("changeset_create says a plan that stays empty is checked by the extract, with the call", async () => {
    await withProject({ git: true }, async (rootPath) => {
      const created = parse(await changesetCreateHandler({ name: "fix-only", rootPath }));
      expect(created.emptyPlan.message).toContain("If the plan stays empty");
      expect(created.emptyPlan.message).toContain(EMPTY_PLAN_WORDS);
      expect(created.emptyPlan.message).toContain("`codebase_extract` with `since=main`");
      expect(created.emptyPlan.message).toContain("0 cards means the change adds nothing to the model");
      expectCallWorks(created.emptyPlan.next, rootPath);
    });
  });

  it("changeset_brief says the plan stages no model change, in the compact, sections and full forms", async () => {
    await withProject({ git: true }, async (rootPath) => {
      await changesetCreateHandler({ name: "fix-only", rootPath });
      for (const args of [{}, { sections: ["summary" as const] }, { detail: "full" as const }]) {
        const brief = parse(await changesetBriefHandler({ ...args, rootPath }));
        expect(brief.emptyPlan.message).toContain("This plan stages no model change");
        expect(brief.emptyPlan.message).toContain("`codebase_extract` with `since=main`");
        expectCallWorks(brief.emptyPlan.next, rootPath);
      }
    });
  });

  it("changeset_impact says it too, and a walk from chosen elements is about those elements", async () => {
    await withProject({ git: true }, async (rootPath) => {
      await changesetCreateHandler({ name: "fix-only", rootPath });
      for (const detail of ["compact" as const, "full" as const]) {
        const impact = parse(await changesetImpactHandler({ detail, rootPath }));
        expect(impact.changed).toBe(0);
        expect(impact.emptyPlan.message).toContain("This plan stages no model change");
        expectCallWorks(impact.emptyPlan.next, rootPath);
      }
    });
  });

  it("changeset_impact from chosen elements is about those elements, not the empty plan", async () => {
    await withProject({ git: true }, async (rootPath) => {
      await changesetCreateHandler({ name: "fix-only", rootPath });
      const impact = parse(await changesetImpactHandler({ from: ["motivation.goal.anything"], rootPath }));
      expect(impact.emptyPlan).toBeUndefined();
    });
  });

  it("changeset_create does not call a changeset DrBot made a plan that stays empty", async () => {
    await withProject({ git: true }, async (rootPath) => {
      const before = process.env.DR_CHANGESET_ORIGIN;
      process.env.DR_CHANGESET_ORIGIN = "chat";
      try {
        const created = parse(await changesetCreateHandler({ name: "chat-made", rootPath }));
        expect(created.purpose).toBe("chat");
        expect(created.emptyPlan).toBeUndefined();
      } finally {
        if (before === undefined) delete process.env.DR_CHANGESET_ORIGIN;
        else process.env.DR_CHANGESET_ORIGIN = before;
      }
    });
  });

  it("says nothing of the kind once the plan stages a change", async () => {
    await withProject({ git: true }, async (rootPath) => {
      await changesetCreateHandler({ name: "real-change", rootPath });
      await modelAddHandler({ layer: "motivation", type: "goal", name: "Clear wording", attributes: { priority: "high" }, rootPath });
      for (const result of [await changesetBriefHandler({ rootPath }), await changesetImpactHandler({ rootPath })]) {
        expect(parse(result).emptyPlan).toBeUndefined();
      }
    });
  });

  it("without a base branch names the check and what to pass, with no call it can't make", async () => {
    await withProject({ git: false }, async (rootPath) => {
      await changesetCreateHandler({ name: "fix-only", rootPath });
      const brief = parse(await changesetBriefHandler({ rootPath }));
      expect(brief.emptyPlan.message).toContain(`\`codebase_extract\` with \`since=${BASE_PLACEHOLDER}\``);
      expect(brief.emptyPlan.next).toBeUndefined();
    });
  });

  it("is never said of a changeset that is not a plan (an as-built record, a reconcile)", async () => {
    await withProject({ git: true }, async (rootPath) => {
      const base = { name: "record", changes: [], status: "staged" };
      expect(await emptyPlanFields(rootPath, { ...base, purpose: "verification" })).toEqual({});
      expect(await emptyPlanFields(rootPath, { ...base, purpose: "reconcile" })).toEqual({});
      expect(await emptyPlanFields(rootPath, { ...base, status: "committed", purpose: "plan" })).toEqual({});
      expect((await emptyPlanFields(rootPath, { ...base, purpose: "plan" })).emptyPlan?.message).toContain(EMPTY_PLAN_WORDS);
    });
  });

  it("repeats rootPath in the call only when the caller sent one", async () => {
    await withProject({ git: true }, async (rootPath) => {
      expect(emptyPlanNote(rootPath, { staged: true }).next).toEqual({ tool: "codebase_extract", arguments: { since: "main" } });
      expect(emptyPlanNote(rootPath, { staged: true, rootPath }).next).toEqual({ tool: "codebase_extract", arguments: { since: "main", rootPath } });
    });
  });
});
