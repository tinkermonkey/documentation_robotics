/**
 * `dr changeset verify` argument checks for the extraction rule (--extracted goes with --base).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { randomUUID } from "node:crypto";
import { createTestWorkdir } from "../helpers/golden-copy.js";
import { runDr } from "../helpers/cli-runner.js";
import { Model } from "../../src/core/model.js";
import { StagingAreaManager } from "../../src/core/staging-area.js";

describe("dr changeset verify --extracted", () => {
  let workdir: Awaited<ReturnType<typeof createTestWorkdir>>;

  beforeEach(async () => {
    workdir = await createTestWorkdir();
  });

  afterEach(async () => {
    await workdir.cleanup();
  });

  it("refuses --extracted without --base", async () => {
    const result = await runDr(["changeset", "verify", "some-plan", "--against", "as-built", "--extracted"], {
      cwd: workdir.path,
    });
    expect(result.exitCode).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain("--extracted goes with --base");
  });

  it("lists --extracted in the help", async () => {
    const result = await runDr(["changeset", "verify", "--help"], { cwd: workdir.path });
    expect(result.stdout).toContain("--extracted");
  });

  it("says first that a landed plan compared with the base is compared with itself (#2016)", async () => {
    const model = await Model.load(workdir.path, { lazyLoad: false });
    const manager = new StagingAreaManager(workdir.path, model);
    const plan = await manager.create("landed-plan", "Ship exports.");
    await manager.stage(plan.id!, {
      type: "add",
      elementId: "motivation.goal.ship-exports",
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

    // Staged: nothing to warn about.
    const staged = await runDr(["changeset", "verify", "landed-plan", "--base"], { cwd: workdir.path });
    expect(staged.exitCode).toBe(0);
    expect(staged.stdout).not.toContain("has already landed");

    const landed = await runDr(["changeset", "commit", "landed-plan"], { cwd: workdir.path });
    expect(landed.exitCode).toBe(0);

    const text = await runDr(["changeset", "verify", "landed-plan", "--base"], { cwd: workdir.path });
    expect(text.exitCode).toBe(0);
    // The warning comes before the report, and names the check that does compare with the build.
    const warning = text.stdout.indexOf("Warning: Changeset 'landed-plan' has already landed");
    expect(warning).toBeGreaterThanOrEqual(0);
    expect(warning).toBeLessThan(text.stdout.indexOf("Verify: landed-plan"));
    expect(text.stdout).toContain("compares the plan with itself");
    expect(text.stdout).toContain("--against <as-built>");

    const json = await runDr(["changeset", "verify", "landed-plan", "--base", "--json"], { cwd: workdir.path });
    expect(json.exitCode).toBe(0);
    const body = JSON.parse(json.stdout.slice(json.stdout.indexOf("{")));
    expect(body.landed).toContain("has already landed");
    expect(body.alreadyInBase.planCommitted).toBe(true);
  });
});

describe("dr changeset verify and commit: what a landing was checked against (#2432)", () => {
  let workdir: Awaited<ReturnType<typeof createTestWorkdir>>;

  beforeEach(async () => {
    workdir = await createTestWorkdir();
  });

  afterEach(async () => {
    await workdir.cleanup();
  });

  async function stageGoalPlan(): Promise<void> {
    const manager = new StagingAreaManager(workdir.path, await Model.load(workdir.path, { lazyLoad: false }));
    const plan = await manager.create("plan", "Ship exports.");
    await manager.stage(plan.id!, {
      type: "add",
      elementId: "motivation.goal.ship-exports",
      layerName: "motivation",
      timestamp: new Date().toISOString(),
      after: { id: randomUUID(), spec_node_id: "motivation.goal", type: "goal", layer_id: "motivation", name: "ship-exports", attributes: { priority: "high" } },
    });
  }

  it("commit says a plan has no verify on record, and lands it", async () => {
    await stageGoalPlan();
    const landed = await runDr(["changeset", "commit", "plan"], { cwd: workdir.path });
    expect(landed.exitCode).toBe(0);
    expect(landed.stdout).toContain('"plan" has no verify on record');
  });

  it("a verify of a build is on record, so commit says nothing", async () => {
    await stageGoalPlan();
    const manager = new StagingAreaManager(workdir.path, await Model.load(workdir.path, { lazyLoad: false }));
    // An as-built record holding the same goal: the plan's build.
    const record = await manager.create("as-built", "What was built.", undefined, { purpose: "verification" });
    await manager.stage(record.id!, (await manager.load("plan"))!.changes[0]);

    expect((await runDr(["changeset", "verify", "plan", "--against", "as-built"], { cwd: workdir.path })).exitCode).toBe(0);
    const landed = await runDr(["changeset", "commit", "plan"], { cwd: workdir.path });
    expect(landed.exitCode).toBe(0);
    expect(landed.stdout).not.toContain("verify on record");
  });
});
