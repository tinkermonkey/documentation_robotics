/**
 * The README and layer reports are written on request only (#1748): no write path generates them,
 * and landing does not list them in filesToCommit.
 *
 * Each test makes its own project, so the file runs under `bun test --concurrent`.
 */

import { describe, it, expect } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Changeset } from "../../../src/core/changeset.js";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { initProject } from "../../../src/core/project-init.js";
import { addRelationshipHandler, deleteRelationshipHandler } from "../../../src/commands/relationship.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { relationshipAddHandler, relationshipDeleteHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { filesToCommit } from "../../../src/mcp/tools/changeset-landed.js";

function parse(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

const generated = (root: string) => ({
  readme: existsSync(join(root, "documentation-robotics", "README.md")),
  reports: existsSync(join(root, "documentation-robotics", "reports")),
});

async function withProject(fn: (rootPath: string) => Promise<void>): Promise<void> {
  clearModelCache();
  const rootPath = join(tmpdir(), `dr-no-reports-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  try {
    await Model.init(rootPath, { name: "No Reports", version: "0.1.0" });
    parse(await modelAddHandler({ layer: "motivation", type: "goal", name: "faster-checkout", attributes: { priority: "high" }, rootPath }));
    parse(await modelAddHandler({ layer: "motivation", type: "goal", name: "fewer-refunds", attributes: { priority: "low" }, rootPath }));
    parse(
      await modelAddHandler({
        layer: "application",
        type: "applicationservice",
        name: "checkout",
        attributes: { serviceType: "synchronous" },
        rootPath,
      })
    );
    clearModelCache();
    await fn(rootPath);
  } finally {
    clearModelCache();
    await rm(rootPath, { recursive: true, force: true });
  }
}

describe("no write path generates the README or layer reports (#1748)", () => {
  it("writes none for model_add, model_update, relationship_add and relationship_delete", async () => {
    await withProject(async (rootPath) => {
      expect(generated(rootPath)).toEqual({ readme: false, reports: false });
      parse(await modelUpdateHandler({ id: "motivation.goal.faster-checkout", description: "Checkout in one step", rootPath }));
      parse(
        await relationshipAddHandler({
          source: "application.applicationservice.checkout",
          predicate: "realizes",
          target: "motivation.goal.faster-checkout",
          rootPath,
        })
      );
      parse(
        await relationshipDeleteHandler({
          source: "application.applicationservice.checkout",
          predicate: "realizes",
          target: "motivation.goal.faster-checkout",
          rootPath,
        })
      );
      expect(generated(rootPath)).toEqual({ readme: false, reports: false });
    });
  });

  it("writes none for the relationship commands", async () => {
    await withProject(async (rootPath) => {
      const model = await Model.load(rootPath, { lazyLoad: false });
      await addRelationshipHandler(model, "application.applicationservice.checkout", "motivation.goal.fewer-refunds", "realizes");
      await deleteRelationshipHandler(model, "application.applicationservice.checkout", "motivation.goal.fewer-refunds");
      expect(generated(rootPath)).toEqual({ readme: false, reports: false });
    });
  });

  it("writes none when a changeset lands", async () => {
    await withProject(async (rootPath) => {
      parse(await changesetCreateHandler({ name: "add-function", rootPath }));
      parse(await modelAddHandler({ layer: "application", type: "applicationfunction", name: "export-orders", rootPath }));
      parse(
        await relationshipAddHandler({
          source: "application.applicationservice.checkout",
          predicate: "realizes",
          target: "motivation.goal.fewer-refunds",
          rootPath,
        })
      );
      clearModelCache();
      const model = await Model.load(rootPath, { lazyLoad: false });
      const manager = new StagingAreaManager(rootPath, model);
      const changeset = (await manager.list()).find((c) => c.name === "add-function")!;
      await manager.commit(model, changeset.id!, { validate: false });
      expect(generated(rootPath)).toEqual({ readme: false, reports: false });
    });
  });

  it("writes none when a project is initialised", async () => {
    const rootPath = join(tmpdir(), `dr-no-reports-init-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(rootPath, { recursive: true });
    try {
      await initProject(rootPath, { name: "Fresh" });
      expect(generated(rootPath)).toEqual({ readme: false, reports: false });
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });
});

describe("filesToCommit (#1748)", () => {
  it("names no README or report file, even when they are on disk", async () => {
    const dir = join(tmpdir(), `dr-files-to-commit-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(dir, "documentation-robotics", "reports"), { recursive: true });
    await writeFile(join(dir, "documentation-robotics", "README.md"), "# model\n");
    await writeFile(join(dir, "documentation-robotics", "reports", "05-application-layer-report.md"), "# report\n");
    try {
      const plan = new Changeset({ id: "changeset-1", name: "plan", description: "", created: "2026-12-01T00:00:00Z", modified: "2026-12-01T00:00:00Z", status: "staged", baseSnapshot: "x", changes: [] } as any);
      const files = await filesToCommit(dir, plan);
      expect(files.some((file) => file.endsWith("README.md") || file.includes("reports"))).toBe(false);
      expect(files).toContain(join("documentation-robotics", "model", "manifest.yaml"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
