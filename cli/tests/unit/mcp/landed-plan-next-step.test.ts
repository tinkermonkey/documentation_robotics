/**
 * Every refusal on a landed plan says the same next step (#2327): the plan stays a fixed record, and
 * fixes made after it landed go into a new plan, verified and landed as the PR's last commit.
 */

import { describe, it, expect } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { changesetActivateHandler, changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetUnstageHandler, changesetUpdateHandler } from "../../../src/mcp/tools/changeset-editing.js";
import { changesetCommitHandler } from "../../../src/mcp/tools/changeset-commit.js";
import { adoptConfirmedReferences } from "../../../src/core/source-reference-adoption.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { ChangesetClosedToWritesError, changesetNotStagedError, LANDED_PLAN_NEXT_STEP } from "../../../src/core/changeset-write-refusal.js";

const text = (result: { content: Array<{ text?: string }> }) => result.content[0].text!;
/** A refusal: the tool's error answer, with the suggestions it gives. */
const refusal = (result: { content: Array<{ text?: string }> }) => {
  const body = JSON.parse(text(result));
  expect(body.error).toBeDefined();
  return body as { error: string; suggestions: string[] };
};
const parse = (result: { content: Array<{ text?: string }> }) => JSON.parse(text(result));

async function withLandedPlan(test: (rootPath: string) => Promise<void>): Promise<void> {
  clearModelCache();
  const rootPath = join(tmpdir(), `dr-landed-next-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  try {
    await Model.init(rootPath, { name: "Landed next step", version: "0.1.0" });
    await changesetCreateHandler({ name: "first-plan", rootPath });
    await modelAddHandler({ layer: "motivation", type: "goal", name: "Clear wording", attributes: { priority: "high" }, rootPath });
    expect(parse(await changesetCommitHandler({ changeset: "first-plan", rootPath })).status).toBe("committed");
    clearModelCache();
    await test(rootPath);
  } finally {
    clearModelCache();
    await rm(rootPath, { recursive: true, force: true });
  }
}

describe("a landed plan's refusals say to start a new plan (#2327)", () => {
  it("changeset_activate", async () => {
    await withLandedPlan(async (rootPath) => {
      const result = await changesetActivateHandler({ changeset: "first-plan", rootPath });
      expect(refusal(result).suggestions).toContain(LANDED_PLAN_NEXT_STEP);
    });
  });

  it("changeset_update", async () => {
    await withLandedPlan(async (rootPath) => {
      const result = await changesetUpdateHandler({ changeset: "first-plan", intent: "more", rootPath });
      expect(refusal(result).suggestions).toContain(LANDED_PLAN_NEXT_STEP);
    });
  });

  it("changeset_update refuses a rename and an intent edit, and leaves the landed plan as it was", async () => {
    await withLandedPlan(async (rootPath) => {
      const result = await changesetUpdateHandler({ changeset: "first-plan", name: "renamed", rootPath });
      expect(refusal(result).suggestions).toContain(LANDED_PLAN_NEXT_STEP);
      clearModelCache();
      const model = await Model.load(rootPath);
      const manager = new StagingAreaManager(rootPath, model);
      expect((await manager.load("first-plan"))?.name).toBe("first-plan");
    });
  });

  it("StagingAreaManager.setActive (dr changeset activate) on a landed plan", async () => {
    await withLandedPlan(async (rootPath) => {
      const manager = new StagingAreaManager(rootPath, await Model.load(rootPath));
      const landed = await manager.load("first-plan");
      const error = await manager.setActive(landed!.id!).catch((e) => e);
      expect(error.suggestions).toContain(LANDED_PLAN_NEXT_STEP);
    });
  });

  it("a write naming a landed plan that is not the active one (changesetNotStagedError)", () => {
    const error = changesetNotStagedError({ name: "first-plan", status: "committed" });
    expect(error).toBeInstanceOf(ChangesetClosedToWritesError);
    expect(error.suggestions).toContain(LANDED_PLAN_NEXT_STEP);
  });

  it("a discarded changeset's refusal does not claim it landed", () => {
    const error = changesetNotStagedError({ name: "gone", status: "discarded" });
    expect(error.suggestions).not.toContain(LANDED_PLAN_NEXT_STEP);
  });

  it("changeset_adopt_source_references skips a landed plan with the step", async () => {
    await withLandedPlan(async (rootPath) => {
      const model = await Model.load(rootPath);
      const manager = new StagingAreaManager(rootPath, model);
      const landed = (await manager.load("first-plan"))!;
      const result = await adoptConfirmedReferences(model, manager, landed, [{ id: "motivation.goal.clear-wording", sourceFile: "a.ts", sourceSymbol: "a" }] as never);
      expect(result.skipped[0].reason).toContain(LANDED_PLAN_NEXT_STEP);
    });
  });

  it("changeset_unstage", async () => {
    await withLandedPlan(async (rootPath) => {
      const result = await changesetUnstageHandler({ changeset: "first-plan", elementId: "motivation.goal.clear-wording", rootPath });
      expect(refusal(result).suggestions).toContain(LANDED_PLAN_NEXT_STEP);
    });
  });

  it("model_add and relationship_add staging into the landed active plan", async () => {
    await withLandedPlan(async (rootPath) => {
      const add = await modelAddHandler({ layer: "motivation", type: "goal", name: "Another goal", attributes: { priority: "high" }, rootPath });
      expect(refusal(add).suggestions).toContain(LANDED_PLAN_NEXT_STEP);
      const link = await relationshipAddHandler({ source: "motivation.goal.clear-wording", target: "motivation.goal.clear-wording", predicate: "influences", rootPath });
      expect(refusal(link).suggestions).toContain(LANDED_PLAN_NEXT_STEP);
    });
  });

  it("changeset_commit says it again, and says what to do for a fix, not a lost landing", async () => {
    await withLandedPlan(async (rootPath) => {
      const answer = parse(await changesetCommitHandler({ changeset: "first-plan", rootPath }));
      expect(answer.status).toBe("already-landed");
      expect(answer.next).toBe(LANDED_PLAN_NEXT_STEP);
      expect(answer.relandRefused).toBeUndefined();
    });
  });

  it("changeset_commit with reland: true, refused because the landing is present", async () => {
    await withLandedPlan(async (rootPath) => {
      const answer = parse(await changesetCommitHandler({ changeset: "first-plan", reland: true, rootPath }));
      expect(answer.status).toBe("already-landed");
      expect(answer.relandRefused).toContain("reland: true was not applied");
      expect(answer.relandRefused).toContain(LANDED_PLAN_NEXT_STEP);
    });
  });

  it("changeset_commit's landed-not-in-base answer separates a lost landing from a fix", async () => {
    await withLandedPlan(async (rootPath) => {
      await writeFile(join(rootPath, "documentation-robotics", "model", "01_motivation", "goal.yaml"), "{}\n");
      clearModelCache();
      const answer = parse(await changesetCommitHandler({ changeset: "first-plan", rootPath }));
      expect(answer.status).toBe("landed-not-in-base");
      expect(answer.next).toContain("reland: true");
      expect(answer.next).toContain(LANDED_PLAN_NEXT_STEP);
    });
  });
});
