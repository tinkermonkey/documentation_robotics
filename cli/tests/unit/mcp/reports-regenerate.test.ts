/**
 * Regenerating reports leaves a report alone when only its `Generated:` line differs (#1658),
 * from `dr reports regenerate` and from `model_validate` with `reports: true`. The reports are
 * written on request only (#1748): to the default location, or to the directory `--out` / the
 * `model_reports` tool name.
 *
 * Each test makes its own project, so the file runs under `bun test --concurrent`.
 */

import { describe, it, expect } from "bun:test";
import { mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { Command } from "commander";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelValidateHandler } from "../../../src/mcp/tools/model-validate.js";
import { regenerateLayerReports, reportsCommands } from "../../../src/commands/reports.js";
import { modelReportsHandler, modelReportsTool } from "../../../src/mcp/tools/model-reports.js";

function parse(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

async function withProject(fn: (rootPath: string) => Promise<void>): Promise<void> {
  const rootPath = join(tmpdir(), `dr-reports-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  try {
    await Model.init(rootPath, { name: "Reports", version: "0.1.0" });
    parse(
      await modelAddHandler({
        rootPath,
        elements: [
          { layer: "business", type: "businessservice", name: "orders", description: "Taking and tracking orders." },
        ],
      })
    );
    await fn(rootPath);
  } finally {
    await rm(rootPath, { recursive: true, force: true });
  }
}

const quiet = () => undefined;
const reportsDir = (root: string) => join(root, "documentation-robotics", "reports");

describe("report regeneration (#1658)", () => {
  it("writes every report the first time and none the second", async () => {
    await withProject(async (root) => {
      const first = await regenerateLayerReports(root, quiet);
      expect(first.written.length).toBe(14);
      const second = await regenerateLayerReports(root, quiet);
      expect(second.written).toEqual([]);
      expect(second.removed).toEqual([]);
    });
  });

  it("leaves a report that differs only in its Generated: line, and rewrites one that really changed", async () => {
    await withProject(async (root) => {
      await regenerateLayerReports(root, quiet);
      const file = join(reportsDir(root), (await readdir(reportsDir(root))).find((f) => f.includes("business"))!);
      const original = await readFile(file, "utf8");
      const stamped = original.replace(/Generated: \S+/, "Generated: 2001-01-01T00:00:00.000Z");
      expect(stamped).not.toBe(original);
      await writeFile(file, stamped);
      const past = new Date("2001-01-01T00:00:00Z");
      await utimes(file, past, past);

      const same = await regenerateLayerReports(root, quiet);
      expect(await readFile(file, "utf8")).toBe(stamped);
      expect(same.written).toEqual([]);

      await writeFile(file, stamped + "\nhand edit\n");
      const changed = await regenerateLayerReports(root, quiet);
      expect(changed.written.length).toBe(1);
      expect(await readFile(file, "utf8")).not.toContain("hand edit");
    });
  });

  it("removes a stale report and keeps the folder", async () => {
    await withProject(async (root) => {
      await regenerateLayerReports(root, quiet);
      await writeFile(join(reportsDir(root), "99-retired-layer-report.md"), "old");
      const result = await regenerateLayerReports(root, quiet);
      expect(result.removed).toEqual(["documentation-robotics/reports/99-retired-layer-report.md"]);
      expect(await readdir(reportsDir(root))).not.toContain("99-retired-layer-report.md");
    });
  });

  it("model_validate with reports: true regenerates them and says what it wrote", async () => {
    await withProject(async (root) => {
      const answer = parse(await modelValidateHandler({ rootPath: root, reports: true }));
      expect(answer.reports.written.length).toBe(14);
      const again = parse(await modelValidateHandler({ rootPath: root, reports: true }));
      expect(again.reports.written).toEqual([]);
      const plain = parse(await modelValidateHandler({ rootPath: root }));
      expect(plain.reports).toBeUndefined();
    });
  });
});

describe("reports on request, to a location (#1748)", () => {
  it("writes the README and reports to documentation-robotics/ by default", async () => {
    await withProject(async (root) => {
      expect(existsSync(join(root, "documentation-robotics", "README.md"))).toBe(false);
      const result = await regenerateLayerReports(root, quiet);
      expect(result.written).toContain("documentation-robotics/README.md");
      expect((await readdir(reportsDir(root))).length).toBe(13);
    });
  });

  it("writes to outDir, the README in it and the reports in its reports/ folder, and touches nothing else", async () => {
    await withProject(async (root) => {
      const out = join(root, "site");
      const result = await regenerateLayerReports(root, quiet, out);
      expect(result.written.length).toBe(14);
      expect(result.written).toContain("site/README.md");
      expect(existsSync(join(out, "README.md"))).toBe(true);
      expect((await readdir(join(out, "reports"))).length).toBe(13);
      expect(existsSync(join(root, "documentation-robotics", "README.md"))).toBe(false);
      expect(existsSync(reportsDir(root))).toBe(false);
      // A file already in the named directory is not ours to remove.
      await writeFile(join(out, "reports", "notes.md"), "mine");
      const again = await regenerateLayerReports(root, quiet, out);
      expect(again.removed).toEqual([]);
      expect(existsSync(join(out, "reports", "notes.md"))).toBe(true);
    });
  });

  it("model_reports writes to the default location, and to out (relative to the project root)", async () => {
    await withProject(async (root) => {
      expect(modelReportsTool.name).toBe("model_reports");
      const byDefault = parse(await modelReportsHandler({ rootPath: root }));
      expect(byDefault.status).toBe("written");
      expect(byDefault.written).toContain("documentation-robotics/README.md");
      expect(byDefault.written.length).toBe(14);
      expect(existsSync(join(reportsDir(root), "05-application-layer-report.md"))).toBe(true);

      const again = parse(await modelReportsHandler({ rootPath: root }));
      expect(again.written).toEqual([]);
      expect(again.unchanged).toBe(14);

      const elsewhere = parse(await modelReportsHandler({ rootPath: root, out: "exported" }));
      expect(elsewhere.written.length).toBe(14);
      expect(elsewhere.location).toBe(join(root, "exported"));
      expect(existsSync(join(root, "exported", "README.md"))).toBe(true);
      expect(existsSync(join(root, "exported", "reports", "05-application-layer-report.md"))).toBe(true);
    });
  });

  it.serial("dr reports regenerate --out writes to the directory", async () => {
    await withProject(async (root) => {
      const before = process.cwd();
      process.chdir(root);
      const program = new Command();
      reportsCommands(program);
      const log = console.log;
      console.log = () => undefined;
      try {
        await program.parseAsync(["regenerate", "--out", join(root, "out")], { from: "user" });
      } finally {
        console.log = log;
        process.chdir(before);
      }
      expect(existsSync(join(root, "out", "README.md"))).toBe(true);
      expect(existsSync(join(root, "documentation-robotics", "README.md"))).toBe(false);
    });
  });

  it.serial("dr reports regenerate with no --out writes the default location", async () => {
    await withProject(async (root) => {
      const before = process.cwd();
      process.chdir(root);
      const program = new Command();
      reportsCommands(program);
      const log = console.log;
      console.log = () => undefined;
      try {
        await program.parseAsync(["regenerate"], { from: "user" });
      } finally {
        console.log = log;
        process.chdir(before);
      }
      expect(existsSync(join(root, "documentation-robotics", "README.md"))).toBe(true);
      expect(existsSync(join(reportsDir(root), "01-motivation-layer-report.md"))).toBe(true);
    });
  });
});
