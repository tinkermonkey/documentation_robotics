/**
 * model_search and model_validate narrow to what the agent is checking (milestone CLI 0.20.0,
 * "Search and validate narrow to what you check"):
 *
 * - sourceFile names a file, a folder or a glob, as changeset_show and codebase_extract's files do (#2017);
 * - the query folds `_`, `-` and spaces, and an id or name that starts with it ranks above the test
 *   sketches that only mention it (#1988);
 * - model_validate takes `ids` and `changeset`, and keeps the errors, warnings and orphans about those
 *   elements (#2020).
 *
 * Each test makes its own project, so the file runs under `bun test --concurrent`.
 */

import { describe, it, expect } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelSearchHandler } from "../../../src/mcp/tools/model-search.js";
import { modelValidateHandler, keptWhenNarrowed } from "../../../src/mcp/tools/model-validate.js";
import { changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { searchCommand } from "../../../src/commands/search.js";

function parse(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

async function withProject(fn: (rootPath: string) => Promise<void>): Promise<void> {
  const rootPath = join(tmpdir(), `dr-narrow-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  try {
    await Model.init(rootPath, { name: "Narrow", version: "0.1.0" });
    await fn(rootPath);
  } finally {
    await rm(rootPath, { recursive: true, force: true });
  }
}

const TEST_ATTRIBUTES = { status: "automated", implementationFormat: "automated" };

const fn = (name: string, sourceFile?: string) => ({
  layer: "application",
  type: "applicationfunction",
  name,
  ...(sourceFile ? { sourceFile, sourceSymbol: name, sourceProvenance: "extracted" } : {}),
});

describe("model_search: sourceFile is a file, a folder or a glob (#2017)", () => {
  it("matches the file, everything under a folder, and a glob; not a name prefix", async () => {
    await withProject(async (rootPath) => {
      parse(
        await modelAddHandler({
          rootPath,
          elements: [
            fn("in-a", "cli/scripts/classify-eval/corpora.ts"),
            fn("in-lib", "cli/scripts/classify-eval/lib/corpora.ts"),
            fn("elsewhere", "cli/scripts/other/run.ts"),
            fn("unsourced"),
          ],
        } as any)
      );
      const names = async (sourceFile: string) =>
        parse(await modelSearchHandler({ sourceFile, rootPath })).results.map((r: any) => r.name).sort();

      expect(await names("cli/scripts/classify-eval/corpora.ts")).toEqual(["in-a"]);
      expect(await names("cli/scripts/classify-eval")).toEqual(["in-a", "in-lib"]);
      expect(await names("cli/scripts/classify-eval/")).toEqual(["in-a", "in-lib"]);
      expect(await names("./cli/scripts/classify-eval")).toEqual(["in-a", "in-lib"]);
      expect(await names("cli/scripts/**/corpora.ts")).toEqual(["in-a", "in-lib"]);
      expect(await names("cli/scripts/classify-eval/*.ts")).toEqual(["in-a"]);
      // A prefix of a name is not a folder.
      expect(await names("cli/scripts/classify")).toEqual([]);
      expect(parse(await modelSearchHandler({ sourceFile: "cli/scripts/classify-eval", rootPath })).count).toBe(2);
    });
  });

  it("dr search --source-file reads a folder the same way", async () => {
    await withProject(async (rootPath) => {
      parse(await modelAddHandler({ rootPath, elements: [fn("in-a", "src/a/one.ts"), fn("in-b", "src/b/two.ts")] } as any));
      const cwd = process.cwd();
      const lines: string[] = [];
      const log = console.log;
      process.chdir(rootPath);
      console.log = (...args: unknown[]) => void lines.push(args.join(" "));
      try {
        await searchCommand("", { sourceFile: "src/a", json: true } as any);
      } finally {
        console.log = log;
        process.chdir(cwd);
      }
      const out = lines.join("\n");
      expect(out).toContain("in-a");
      expect(out).not.toContain("in-b");
    });
  });
});

describe("model_search: separators fold and what the query starts is first (#1988)", () => {
  it("finds project-status elements with project_status, and ranks them above test sketches", async () => {
    await withProject(async (rootPath) => {
      parse(
        await modelAddHandler({
          rootPath,
          elements: [
            { layer: "product", type: "feature", name: "Project status", attributes: { priority: "high", status: "delivered" } },
            { layer: "application", type: "applicationservice", name: "project-status-handler", attributes: { serviceType: "synchronous" } },
            { layer: "application", type: "applicationfunction", name: "render project status line" },
            { layer: "testing", type: "testcasesketch", name: "project_status reports the viewer", attributes: TEST_ATTRIBUTES },
            { layer: "testing", type: "testcasesketch", name: "project_status says what to call next", attributes: TEST_ATTRIBUTES },
          ],
        } as any)
      );
      const ids = async (args: Record<string, unknown>) =>
        parse(await modelSearchHandler({ ...args, rootPath } as any)).results.map((r: any) => r.id);

      for (const query of ["project_status", "project-status", "project status", "Project_Status"]) {
        const found = await ids({ query });
        // The element named for the query first, the one that starts with it next, then what only contains it,
        // and the test sketches after the elements they test.
        expect(found.slice(0, 3)).toEqual([
          "product.feature.project-status",
          "application.applicationservice.project-status-handler",
          "application.applicationfunction.render-project-status-line",
        ]);
        expect(found.slice(3).every((id: string) => id.startsWith("testing."))).toBe(true);
        expect(found).toHaveLength(5);
      }
    });
  });

  it("ranks an id's name part that equals the query first, then the shorter of the ones that start with it", async () => {
    await withProject(async (rootPath) => {
      parse(await modelAddHandler({ rootPath, elements: [fn("project status list"), fn("projectStatus"), fn("project status collectors page of")] } as any));
      const found = parse(await modelSearchHandler({ query: "project_status", rootPath })).results.map((r: any) => r.id);
      expect(found).toEqual([
        "application.applicationfunction.project-status",
        "application.applicationfunction.project-status-list",
        "application.applicationfunction.project-status-collectors-page-of",
      ]);
    });
  });

  it("still ranks an exact name first and keeps the words of match: any apart", async () => {
    await withProject(async (rootPath) => {
      parse(
        await modelAddHandler({
          rootPath,
          elements: [
            { layer: "application", type: "applicationfunction", name: "export orders to csv" },
            { layer: "application", type: "applicationfunction", name: "orders" },
          ],
        } as any)
      );
      const exact = parse(await modelSearchHandler({ query: "orders", rootPath }));
      expect(exact.results[0].id).toBe("application.applicationfunction.orders");
      const any = parse(await modelSearchHandler({ query: "export_orders csv", match: "any", rootPath }));
      expect(any.results[0].id).toBe("application.applicationfunction.export-orders-to-csv");
    });
  });
});

/** A project with a clean element, a broken one (no source reference: a warning) and two orphans. */
async function validateProject(fnBody: (rootPath: string) => Promise<void>): Promise<void> {
  await withProject(async (rootPath) => {
    parse(
      await modelAddHandler({
        rootPath,
        elements: [
          fn("tidy", "src/tidy.ts"),
          fn("untidy"),
          { layer: "application", type: "applicationservice", name: "svc", attributes: { serviceType: "synchronous" }, sourceFile: "src/svc.ts", sourceProvenance: "manual" },
        ],
        relationships: [{ source: "application.applicationfunction.tidy", predicate: "realizes", target: "application.applicationservice.svc" }],
      } as any)
    );
    await fnBody(rootPath);
  });
}

const TIDY = "application.applicationfunction.tidy";
const UNTIDY = "application.applicationfunction.untidy";

describe("model_validate: ids and changeset narrow to the elements checked (#2020)", () => {
  it("ids keeps the issues about those elements and counts only them", async () => {
    await validateProject(async (rootPath) => {
      const whole = parse(await modelValidateHandler({ rootPath, warnings: ["all"] }));
      const wholeIds = whole.warnings.flatMap((w: any) => w.elements ?? []);
      expect(wholeIds).toContain(UNTIDY);

      const dirty = parse(await modelValidateHandler({ rootPath, ids: [UNTIDY], warnings: ["all"] }));
      expect(dirty.narrowedTo).toMatchObject({ elements: 1, ids: 1 });
      const dirtyIds = dirty.warnings.flatMap((w: any) => w.elements ?? []);
      expect(dirtyIds.length).toBeGreaterThan(0);
      expect(dirtyIds.every((id: string) => id === UNTIDY)).toBe(true);
      expect(dirty.summary.totalElements).toBe(1);
      expect(dirty.summary.warningCount).toBe(dirtyIds.length);

      const clean = parse(await modelValidateHandler({ rootPath, ids: [TIDY], warnings: ["all"] }));
      expect(clean.valid).toBe(true);
      expect(clean.summary).toMatchObject({ totalElements: 1, errorCount: 0, warningCount: 0, orphanedCount: 0 });
      expect(clean.warnings.flatMap((w: any) => w.elements ?? [])).toEqual([]);
    });
  });

  it("narrows the orphans and the default summary too", async () => {
    await validateProject(async (rootPath) => {
      const orphans = parse(await modelValidateHandler({ rootPath, orphans: true }));
      expect(orphans.orphanedElements).toContain(UNTIDY);

      const narrowed = parse(await modelValidateHandler({ rootPath, orphans: true, ids: [UNTIDY, TIDY] }));
      expect(narrowed.orphanedElements).toEqual([UNTIDY]);
      expect(narrowed.orphanCount).toBe(1);
      expect(narrowed.narrowedTo.elements).toBe(2);

      const summary = parse(await modelValidateHandler({ rootPath, ids: [TIDY] }));
      expect(summary.narrowedTo.note).toContain("whole view was checked");
      expect(summary.warningCounts).toEqual([]);
      expect(summary.summary.totalElements).toBe(1);
    });
  });

  it("refuses an id the model lacks, naming a close one, rather than answering clean", async () => {
    await validateProject(async (rootPath) => {
      const refused = await modelValidateHandler({ rootPath, ids: ["application.applicationfunction.tidyy"] });
      expect(refused.isError).toBe(true);
      const text = refused.content[0].text;
      expect(text).toContain("tidyy");
      expect(text).toContain(TIDY);
    });
  });

  it("changeset keeps the elements it adds or updates, whether or not it is active, and leaves the rest out", async () => {
    await validateProject(async (rootPath) => {
      parse(await changesetCreateHandler({ name: "plan", rootPath }));
      parse(await modelAddHandler({ rootPath, ...fn("planned") } as any));
      parse(await modelAddHandler({ rootPath, ...fn("planned-too", "src/planned-too.ts") } as any));
      const active = parse(await modelValidateHandler({ rootPath, changeset: "plan", warnings: ["all"] }));
      expect(active.view.changeset.name).toBe("plan");
      expect(active.narrowedTo.changeset).toMatchObject({ name: "plan", added: 2, updated: 0 });
      expect(active.narrowedTo.elements).toBe(2);
      const ids = active.warnings.flatMap((w: any) => w.elements ?? []);
      expect(ids.length).toBeGreaterThan(0);
      expect(ids.every((id: string) => id.endsWith(".planned") || id.endsWith(".planned-too"))).toBe(true);
      expect(ids).not.toContain(UNTIDY);

      // Not the active changeset: the model is read as that changeset leaves it.
      parse(await changesetDeactivateHandler({ rootPath } as any));
      const inactive = parse(await modelValidateHandler({ rootPath, changeset: "plan", warnings: ["all"] }));
      expect(inactive.view.model).toBe("changeset");
      expect(inactive.narrowedTo.elements).toBe(2);
      expect(inactive.warnings.flatMap((w: any) => w.elements ?? [])).toEqual(ids);
      // With no changeset named and none active, the base model: the planned elements are not in it.
      const base = parse(await modelValidateHandler({ rootPath }));
      expect(base.view.model).toBe("base");
      expect(base.narrowedTo).toBeUndefined();

      const unknown = await modelValidateHandler({ rootPath, changeset: "no-such-plan" });
      expect(unknown.isError).toBe(true);
    });
  });

  it("combines ids and a changeset, and says so when the changeset changes nothing", async () => {
    await validateProject(async (rootPath) => {
      parse(await changesetCreateHandler({ name: "empty", rootPath }));
      const none = parse(await modelValidateHandler({ rootPath, changeset: "empty", warnings: ["all"] }));
      expect(none.valid).toBe(true);
      expect(none.narrowedTo.elements).toBe(0);
      expect(none.narrowedTo.changeset).toMatchObject({ added: 0, updated: 0 });

      parse(await modelAddHandler({ rootPath, ...fn("fresh", "src/fresh.ts") } as any));
      parse(await relationshipAddHandler({ rootPath, source: "application.applicationfunction.fresh", predicate: "realizes", target: "application.applicationservice.svc" } as any));
      const both = parse(await modelValidateHandler({ rootPath, changeset: "empty", ids: [UNTIDY], warnings: ["all"] }));
      expect(both.narrowedTo.elements).toBe(2);
      const bothIds = both.warnings.flatMap((w: any) => w.elements ?? []);
      expect(bothIds).toContain(UNTIDY);
      expect(bothIds).not.toContain(TIDY);
    });
  });

  it("keeps an issue about the run itself when narrowing, so a stage that could not run never reads as valid", () => {
    const ids = new Set(["business.service.a"]);
    expect(keptWhenNarrowed({ layer: "system" }, ids)).toBe(true);
    expect(keptWhenNarrowed({ layer: "business", elementId: "business.service.a" }, ids)).toBe(true);
    expect(keptWhenNarrowed({ layer: "business", elementId: "business.service.b" }, ids)).toBe(false);
    expect(keptWhenNarrowed({ layer: "business" }, ids)).toBe(false);
  });
});
