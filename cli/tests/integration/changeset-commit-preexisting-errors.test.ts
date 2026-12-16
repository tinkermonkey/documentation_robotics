/**
 * Regression tests: commit judges the change, not the base model.
 *
 * Dogfooding on heimdall (67 base validation errors from relationships the catalog
 * has since retired), `dr changeset commit --force` failed on a changeset that only
 * updated an element's description, because that element carried a retired
 * relationship already in the base. `--no-validate` was rejected as an unknown
 * option although the help advertised `--validate`.
 *
 * Commit now validates the base and the projected model and blocks only on errors
 * the changeset introduces; it reports how many pre-existing errors it ignored.
 * `--no-validate` skips validation.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../src/core/model.js";
import { StagingAreaManager } from "../../src/core/staging-area.js";
import { ChangesetValidator } from "../../src/core/changeset-validator.js";
import { Validator } from "../../src/validators/validator.js";
import { clearModelCache } from "../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../src/mcp/tools/model-add.js";
import { runDr } from "../helpers/cli-runner.js";
import { startTestFarmServer } from "../helpers/test-farm-server.js";

const SERVICE = "application.applicationservice.checkout";
const GOAL = "motivation.goal.faster-checkout";

let rootPath: string;

function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

/** A service carrying a relationship the catalog does not allow: a pre-existing error. */
async function setUpModelWithPreExistingError(): Promise<number> {
  await Model.init(rootPath, { name: "Pre-existing Errors Test Model", version: "0.1.0" });
  ok(
    await modelAddHandler({
      layer: "application",
      type: "applicationservice",
      name: "checkout",
      attributes: { serviceType: "synchronous" },
      rootPath,
    })
  );
  ok(await modelAddHandler({ layer: "motivation", type: "goal", name: "faster-checkout", attributes: { priority: "high" }, rootPath }));
  clearModelCache();

  const model = await Model.load(rootPath, { lazyLoad: false });
  model.relationships.add({ source: SERVICE, target: GOAL, predicate: "aggregates", layer: "application", category: "structural" });
  await model.saveRelationships();

  const reloaded = await Model.load(rootPath, { lazyLoad: false });
  const baseErrors = (await new Validator().validateModel(reloaded)).errors;
  // The fixture is only meaningful if the base model really is invalid at the service.
  expect(baseErrors.some((e) => e.message.includes("aggregates"))).toBe(true);
  return baseErrors.length;
}

async function stageDescriptionUpdate(): Promise<{ model: Model; manager: StagingAreaManager; id: string }> {
  const model = await Model.load(rootPath, { lazyLoad: false });
  const manager = new StagingAreaManager(rootPath, model);
  const changeset = await manager.create("describe-checkout", "Description only");
  await manager.setActive(changeset.id!);
  const service = model.getElementById(SERVICE)!;
  const before = service.toJSON() as unknown as Record<string, unknown>;
  await manager.stage(changeset.id!, {
    type: "update",
    elementId: SERVICE,
    layerName: "application",
    before,
    after: { ...before, description: "Checkout, rewritten" },
    timestamp: new Date().toISOString(),
  });
  return { model, manager, id: changeset.id! };
}

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-commit-preexisting-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("changeset commit with pre-existing validation errors", () => {
  it("commits a description-only update to an element that already carries an invalid relationship", async () => {
    const baseErrorCount = await setUpModelWithPreExistingError();
    const { model, manager, id } = await stageDescriptionUpdate();

    const result = await manager.commit(model, id, { force: true });
    expect(result.committed).toBe(1);
    expect(result.validation.passed).toBe(true);
    expect(result.validation.preExistingErrors).toBe(baseErrorCount);
    expect(result.validation.preExistingSample?.some((m) => m.includes("aggregates"))).toBe(true);

    const reloaded = await Model.load(rootPath, { lazyLoad: false });
    expect(reloaded.getElementById(SERVICE)?.description).toBe("Checkout, rewritten");
  });

  it("still blocks an error the changeset introduces, and says how many pre-existing ones it ignored", async () => {
    const baseErrorCount = await setUpModelWithPreExistingError();
    const { model, manager, id } = await stageDescriptionUpdate();
    // A second disallowed relationship, staged by the changeset: a new error.
    await manager.stage(id, {
      type: "relationship-add",
      elementId: `${GOAL}::aggregates::${SERVICE}`,
      layerName: "motivation",
      after: { source: GOAL, target: SERVICE, predicate: "aggregates", layer: "motivation" },
      timestamp: new Date().toISOString(),
    });

    const report = await new ChangesetValidator(rootPath).validateChangesetReport(model, id);
    expect(report.preExistingErrors.length).toBe(baseErrorCount);
    expect(report.result.errors.length).toBeGreaterThan(0);
    expect(report.result.errors.every((e) => !e.message.startsWith("(pre-existing)"))).toBe(true);

    let message = "";
    try {
      await manager.commit(model, id, { force: true });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("introduced by this changeset");
    expect(message).toContain(`${baseErrorCount} pre-existing error(s)`);
    expect(message).toContain("--no-validate");
    const reloaded = await Model.load(rootPath, { lazyLoad: false });
    expect(reloaded.getElementById(SERVICE)?.description).toBeFalsy();
  });

  it("the viewer's commit endpoint applies the same rule and returns the ignored count", async () => {
    const baseErrorCount = await setUpModelWithPreExistingError();
    const { id } = await stageDescriptionUpdate();

    // The server loads the model on disk itself.
    const server = await startTestFarmServer(rootPath);
    try {
      const res: Response = await server.request(`/changesets/${id}/commit`, { method: "POST" });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id, status: "committed", committed: 1, preExistingErrors: baseErrorCount });
    } finally {
      await server.stop();
    }
  });

  it("dr changeset commit reports the ignored count, and accepts --no-validate and the old --validate", async () => {
    const baseErrorCount = await setUpModelWithPreExistingError();
    await stageDescriptionUpdate();

    const committed = await runDr(["changeset", "commit", "--force"], { cwd: rootPath });
    expect(committed.exitCode).toBe(0);
    expect(committed.stdout).toContain(`${baseErrorCount} validation error(s) already in the base model were ignored`);

    clearModelCache();
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(rootPath, model);
    const changeset = await manager.create("second", "Skip validation");
    await manager.setActive(changeset.id!);
    const service = model.getElementById(SERVICE)!;
    const before = service.toJSON() as unknown as Record<string, unknown>;
    await manager.stage(changeset.id!, {
      type: "update",
      elementId: SERVICE,
      layerName: "application",
      before,
      after: { ...before, description: "Checkout, again" },
      timestamp: new Date().toISOString(),
    });

    const skipped = await runDr(["changeset", "commit", "--no-validate", "--force"], { cwd: rootPath });
    expect(skipped.stderr).not.toContain("unknown option");
    expect(skipped.exitCode).toBe(0);
    expect(skipped.stdout).toContain("Validation skipped");
    // Nothing was validated, so the output must not also claim validation passed.
    expect(skipped.stdout).not.toMatch(/validation\s*passed/i);

    // The old --validate flag is still accepted (validation runs, as it does by default).
    clearModelCache();
    const model3 = await Model.load(rootPath, { lazyLoad: false });
    const manager3 = new StagingAreaManager(rootPath, model3);
    const third = await manager3.create("third", "Legacy --validate flag");
    await manager3.setActive(third.id!);
    const service3 = model3.getElementById(SERVICE)!;
    const before3 = service3.toJSON() as unknown as Record<string, unknown>;
    await manager3.stage(third.id!, {
      type: "update",
      elementId: SERVICE,
      layerName: "application",
      before: before3,
      after: { ...before3, description: "Checkout, once more" },
      timestamp: new Date().toISOString(),
    });
    const legacy = await runDr(["changeset", "commit", "--validate", "--force"], { cwd: rootPath });
    expect(legacy.stderr).not.toContain("unknown option");
    expect(legacy.exitCode).toBe(0);
    expect(legacy.stdout).not.toContain("Validation skipped");
    expect(legacy.stdout).toContain(`${baseErrorCount} validation error(s) already in the base model were ignored`);

    const help = await runDr(["changeset", "commit", "--help"], { cwd: rootPath });
    expect(help.stdout).toContain("--no-validate");
  });
  it("dr changeset commit with an unknown name commits nothing, rather than the active changeset", async () => {
    await setUpModelWithPreExistingError();
    const { id } = await stageDescriptionUpdate();
    const result = await runDr(["changeset", "commit", "some-other-changeset", "--force"], { cwd: rootPath });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Changeset 'some-other-changeset' not found");
    clearModelCache();
    const reloaded = await Model.load(rootPath, { lazyLoad: false });
    expect(reloaded.getElementById(SERVICE)?.description).toBeFalsy();
    const manager = new StagingAreaManager(rootPath, reloaded);
    expect((await manager.load(id))?.status).toBe("staged");
    expect(await manager.getActiveId()).toBe(id);
  });

  it("dr changeset commit <name> commits that changeset, and leaves the one active before active again (D6)", async () => {
    await setUpModelWithPreExistingError();
    const { id: named } = await stageDescriptionUpdate();

    // Another changeset is active when the named one is committed.
    clearModelCache();
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(rootPath, model);
    const other = await manager.create("other-plan", "Stays staged");
    await manager.setActive(other.id!);

    const result = await runDr(["changeset", "commit", "describe-checkout", "--force"], { cwd: rootPath });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Committed 1 change(s)");

    clearModelCache();
    const reloaded = await Model.load(rootPath, { lazyLoad: false });
    expect(reloaded.getElementById(SERVICE)?.description).toBe("Checkout, rewritten");
    const after = new StagingAreaManager(rootPath, reloaded);
    expect((await after.load(named))?.status).toBe("committed");
    expect(await after.getActiveId()).toBe(other.id);

    // Committing a changeset that is not staged is refused, and the active one stays.
    const again = await runDr(["changeset", "commit", named, "--force"], { cwd: rootPath });
    expect(again.exitCode).not.toBe(0);
    expect(again.stderr).toContain("is landed (committed); only a staged changeset can be committed");
    expect(await after.getActiveId()).toBe(other.id);

    const help = await runDr(["changeset", "commit", "--help"], { cwd: rootPath });
    expect(help.stdout).toContain("commit [options] [changeset]");
  });

  it("dr changeset commit <name> puts the previous active changeset back when the commit fails", async () => {
    await setUpModelWithPreExistingError();
    // A second disallowed relationship, staged: a new error, so the commit is refused.
    const { manager, id: named } = await stageDescriptionUpdate();
    await manager.stage(named, {
      type: "relationship-add",
      elementId: `${GOAL}::aggregates::${SERVICE}`,
      layerName: "motivation",
      after: { source: GOAL, target: SERVICE, predicate: "aggregates", layer: "motivation", targetLayer: "application" },
      timestamp: new Date().toISOString(),
    });
    const other = await manager.create("other-plan", "Stays staged");
    await manager.setActive(other.id!);

    const result = await runDr(["changeset", "commit", "describe-checkout", "--force"], { cwd: rootPath });
    expect(result.exitCode).not.toBe(0);

    clearModelCache();
    const reloaded = await Model.load(rootPath, { lazyLoad: false });
    const after = new StagingAreaManager(rootPath, reloaded);
    expect((await after.load(named))?.status).toBe("staged");
    expect(await after.getActiveId()).toBe(other.id);
  });
});
