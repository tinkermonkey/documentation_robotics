/**
 * The upgrade's reports action removes the README and layer reports an earlier dr generated, and
 * nothing a person wrote (#1748). Each test makes its own project, so the file runs under
 * `bun test --concurrent`.
 */
import { describe, it, expect } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { regenerateLayerReports } from "../../../src/commands/reports.js";
import { findGeneratedReports, removeGeneratedReports } from "../../../src/core/generated-reports.js";
import { scanUpgrades } from "../../../src/core/upgrade-plan.js";
import { projectUpgradeHandler } from "../../../src/mcp/tools/project-tools.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";

async function withProject(fn: (root: string) => Promise<void>): Promise<void> {
  clearModelCache();
  const root = join(tmpdir(), `dr-generated-reports-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(root, { recursive: true });
  try {
    await Model.init(root, { name: "Generated Reports", version: "0.1.0" });
    await fn(root);
  } finally {
    clearModelCache();
    await rm(root, { recursive: true, force: true });
  }
}

const readme = (root: string) => join(root, "documentation-robotics", "README.md");
const reportsDir = (root: string) => join(root, "documentation-robotics", "reports");
const reportsAction = async (root: string) =>
  (await scanUpgrades(root, { targetBundledSpec: true })).actions.find((a) => a.type === "reports");

describe("the reports upgrade action (#1748)", () => {
  it("has no action when nothing was generated", async () => {
    await withProject(async (root) => {
      expect(await findGeneratedReports(root)).toEqual([]);
      expect(await reportsAction(root)).toBeUndefined();
    });
  });

  it("scans the generated README and reports, and previews the files and the way back", async () => {
    await withProject(async (root) => {
      await regenerateLayerReports(root, () => undefined);
      const action = await reportsAction(root);
      expect(action).toBeDefined();
      expect(action!.description).toContain("14 generated report file(s)");
      expect(action!.details).toContain("documentation-robotics/README.md");
      expect(action!.details!.join("\n")).toContain("documentation-robotics/reports/05-application-layer-report.md");
      expect(action!.details!.join("\n")).toContain("dr reports regenerate");
      expect(action!.details!.join("\n")).toContain("model_reports");
      // The scan removes nothing.
      expect(existsSync(readme(root))).toBe(true);
      expect(existsSync(reportsDir(root))).toBe(true);
    });
  });

  it("previews and applies through project_upgrade, removing the files and the empty folder", async () => {
    await withProject(async (root) => {
      await regenerateLayerReports(root, () => undefined);
      const preview = JSON.parse((await projectUpgradeHandler({ rootPath: root })).content[0]!.text as string);
      expect(preview.actions.some((a: any) => a.type === "reports")).toBe(true);
      expect(existsSync(readme(root))).toBe(true);

      const applied = await projectUpgradeHandler({ rootPath: root, apply: true });
      expect(applied.isError).toBeFalsy();
      expect(existsSync(readme(root))).toBe(false);
      expect(existsSync(reportsDir(root))).toBe(false);
      expect(await reportsAction(root)).toBeUndefined();
    });
  });

  it("keeps a hand-written README and a hand-written report", async () => {
    await withProject(async (root) => {
      await mkdir(reportsDir(root), { recursive: true });
      await writeFile(readme(root), "# Our model\n\nWritten by hand.\n");
      await writeFile(join(reportsDir(root), "notes.md"), "# Notes\n");
      expect(await findGeneratedReports(root)).toEqual([]);
      expect(await reportsAction(root)).toBeUndefined();
      expect(await removeGeneratedReports(root)).toEqual([]);
      expect(await readFile(readme(root), "utf-8")).toContain("Written by hand.");
      expect(existsSync(join(reportsDir(root), "notes.md"))).toBe(true);
    });
  });

  it("removes the generated files beside a hand-written one, and keeps the folder that still holds it", async () => {
    await withProject(async (root) => {
      await regenerateLayerReports(root, () => undefined);
      await writeFile(join(reportsDir(root), "notes.md"), "# Notes\n");
      const removed = await removeGeneratedReports(root);
      expect(removed).toHaveLength(14);
      expect(existsSync(readme(root))).toBe(false);
      expect(existsSync(join(reportsDir(root), "notes.md"))).toBe(true);
    });
  });
});
