/**
 * project_status on a repo with a model answers compact by default (#2109): every list is counted
 * under `pages`, not listed, and each section's `more` names the call that lists it. The byte
 * budget is asserted here, on a farm with many worktrees holding the same plans (the case that made
 * the answer 14 to 20 KB) and on synthetic sections with long lists. `detail: "full"` and
 * `sections` are the ways to read more; `list` pages one list. The deprecated `spec.cli` alias is
 * gone (#2256).
 */

import { afterEach, beforeEach, describe, expect, it as bunIt } from "bun:test";
import { z } from "zod";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import {
  projectStatus,
  projectStatusHandler,
  projectStatusList,
  projectStatusTool,
  STATUS_SECTIONS
} from "../../../src/mcp/tools/project-status.js";
import {
  LIST_DEFAULTS,
  shortenSections,
  STATUS_LISTS,
  type ListSections
} from "../../../src/mcp/tools/project-status-collectors.js";
import { centralFarm, type CentralFarm, FARM_TEST_TIMEOUT_MS } from "./central-farm-fixture.js";

/** Each test sets up a farm, worktrees or hundreds of checkouts: its timeout fits that setup, not bun's 5 s default (#2562). */
const it = (name: string, run: () => unknown) => bunIt(name, run as () => Promise<unknown>, FARM_TEST_TIMEOUT_MS);

/** What the compact answer may weigh on a farm with 12 worktrees and 3 plans each, with the caller's own plan staged. */
const COMPACT_FARM_BYTES = 5_000;
/** What one section of the compact answer may weigh when its lists are long: counts and a call, not names. */
const COMPACT_SECTION_BYTES = 2_500;

let farm: CentralFarm;

beforeEach(async () => {
  clearModelCache();
  farm = await centralFarm("Status Compact Model");
}, FARM_TEST_TIMEOUT_MS);

afterEach(async () => {
  clearModelCache();
  await farm.cleanup();
}, FARM_TEST_TIMEOUT_MS);

const over = () => ({
  central: {
    openRegistry: farm.openRegistry,
    findRunningServer: async () => null,
    cliVersion: "999.0.0"
  }
});
const bytes = (value: unknown) => JSON.stringify(value).length;

/** The project with `worktrees` linked worktrees, each staging the same `plans` plans (a plan staged in many worktrees is one plan). */
async function manyWorktreesSamePlans(
  worktrees: number,
  plans: number
): Promise<void> {
  await farm.register();
  for (let i = 0; i < worktrees; i++) {
    const dir = await farm.addWorktree(`wt-${String(i).padStart(2, "0")}`);
    for (let p = 0; p < plans; p++)
      await changesetCreateHandler({ name: `shared-plan-${p}`, rootPath: dir });
  }
}

describe("project_status is compact by default (#2109)", () => {
  it("counts the other checkouts and their plans, lists none, and says the call for each", async () => {
    await manyWorktreesSamePlans(12, 3);
    const compact: any = await projectStatus(
      { rootPath: farm.project },
      over()
    );

    expect(compact.checkout.otherCheckouts).toEqual([]);
    expect(compact.checkout.pages.otherCheckouts).toMatchObject({
      total: 12,
      returned: 0
    });
    expect(compact.checkout.pages.siblingPlans).toMatchObject({ returned: 0 });
    expect(compact.checkout.more).toContain('list: "otherCheckouts" (12)');
    expect(compact.checkout.more).toContain('list: "siblingPlans"');
    expect(compact.detail).toBeUndefined();
    expect(compact.more).toContain('detail: "full"');
    expect(compact.more).toContain("sections:");
    expect(bytes(compact)).toBeLessThan(COMPACT_FARM_BYTES);

    // The same status in full is the one the earlier answers were, and much longer.
    const full: any = await projectStatus(
      { rootPath: farm.project, detail: "full" },
      over()
    );
    expect(full.checkout.otherCheckouts).toHaveLength(
      LIST_DEFAULTS.otherCheckouts
    );
    expect(full.more).toBeUndefined();
    expect(bytes(full)).toBeGreaterThan(2 * bytes(compact));
    // The list calls the compact answer names return what it counted.
    const checkouts = await projectStatusList(
      { rootPath: farm.project, list: "otherCheckouts", limit: 100 },
      over()
    );
    expect(checkouts.page.total).toBe(
      compact.checkout.pages.otherCheckouts.total
    );
    const siblingPlans = await projectStatusList(
      { rootPath: farm.project, list: "siblingPlans", limit: 100 },
      over()
    );
    expect(siblingPlans.page.total).toBe(
      compact.checkout.pages.siblingPlans.total
    );
  });

  it("keeps the verdicts, the counts and nextStep the same in every detail", async () => {
    await manyWorktreesSamePlans(11, 2);
    const compact: any = await projectStatus(
      { rootPath: farm.project },
      over()
    );
    const full: any = await projectStatus(
      { rootPath: farm.project, detail: "full" },
      over()
    );

    expect(compact.nextStep).toEqual(full.nextStep);
    expect(compact.nextStep.tool).toBeTruthy();
    for (const section of [
      "model",
      "spec",
      "changesets",
      "codeIndex",
      "codeDrift"
    ] as const) {
      expect(compact[section].status).toBe(full[section].status);
    }
    expect(compact.changesets.stagedTotal).toBe(full.changesets.stagedTotal);
  });

  it("doesn't read an empty list as none: a list with entries is counted, one with none stays empty", async () => {
    await farm.register();
    const none: any = await projectStatus({ rootPath: farm.project }, over());
    expect(none.checkout.otherCheckouts).toEqual([]);
    expect(none.checkout.pages).toBeUndefined();
    expect(none.checkout.more).toBeUndefined();

    await farm.addWorktree("one");
    const some: any = await projectStatus({ rootPath: farm.project }, over());
    expect(some.checkout.pages.otherCheckouts).toMatchObject({
      total: 1,
      returned: 0
    });
  });

  it("has no spec.cli: spec.bundledSpec is the one name for the bundled spec version (#2256)", async () => {
    await farm.register();
    for (const detail of ["compact", "full"] as const) {
      const s: any = await projectStatus(
        { rootPath: farm.project, detail },
        over()
      );
      expect(s.spec).not.toHaveProperty("cli");
      expect(typeof s.spec.bundledSpec).toBe("string");
    }
  });
});

describe("project_status sections", () => {
  it("names the sections it has, one per collector", async () => {
    await farm.register();
    const s: any = await projectStatus(
      { rootPath: farm.project, detail: "full" },
      over()
    );
    const meta = new Set(["project", "nextStep", "more", "sectionsLeftOut"]);
    expect(
      Object.keys(s)
        .filter((key) => !meta.has(key))
        .sort()
    ).toEqual([...STATUS_SECTIONS].sort());
  });

  it("returns only the sections named, in full, and says which it left out", async () => {
    await manyWorktreesSamePlans(11, 1);
    const s: any = await projectStatus(
      { rootPath: farm.project, sections: ["checkout"] },
      over()
    );
    expect(Object.keys(s).sort()).toEqual([
      "checkout",
      "nextStep",
      "project",
      "sectionsLeftOut"
    ]);
    expect(s.checkout.otherCheckouts).toHaveLength(
      LIST_DEFAULTS.otherCheckouts
    );
    expect(s.sectionsLeftOut).toEqual(
      STATUS_SECTIONS.filter((name) => name !== "checkout")
    );
    expect(s.more).toBeUndefined();

    const counted: any = await projectStatus(
      { rootPath: farm.project, sections: ["checkout"], detail: "compact" },
      over()
    );
    expect(counted.checkout.otherCheckouts).toEqual([]);
    expect(counted.checkout.pages.otherCheckouts.total).toBe(11);
  });

  it("refuses an unknown section naming the ones there are, and detail or sections with list", async () => {
    await farm.register();
    // The schema refuses it, as the registry does before the handler runs.
    const unknown = z
      .object(projectStatusTool.inputSchema)
      .safeParse({ rootPath: farm.project, sections: ["drift"] });
    expect(unknown.success).toBe(false);
    expect(JSON.stringify(unknown.error?.issues)).toContain(
      "sections takes checkout, model, spec, server, changesets, codeIndex, codeDrift"
    );

    for (const extra of [{ detail: "full" }, { sections: ["checkout"] }]) {
      const refused = await projectStatusHandler({
        rootPath: farm.project,
        list: "otherCheckouts",
        ...extra
      } as any);
      expect(refused.isError).toBe(true);
      expect((refused.content[0] as { text: string }).text).toContain(
        "don't go with list"
      );
    }
  });
});

describe("the compact form of long lists (#2109)", () => {
  const files = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      file: `cli/src/area-${i % 7}/file-${i}.ts`,
      elements: [
        `application.applicationfunction.f-${i}-a`,
        `application.applicationfunction.f-${i}-b`,
        `application.applicationfunction.f-${i}-c`,
        `application.applicationfunction.f-${i}-d`
      ],
      elementCount: 4
    }));
  const unreferenced = Array.from({ length: 150 }, (_, i) => ({
    file: `snapshots/shot-${i}.png`,
    source: i < 11,
    added: i < 6
  }));
  const sections = (): Partial<ListSections> => ({
    changesets: {
      status: "ok",
      active: null,
      stagedTotal: 40,
      staged: Array.from({ length: 40 }, (_, i) => ({
        id: `changeset-${i}`,
        name: `plan-${i}`,
        changes: { total: 3 },
        baseDrifted: i % 4 === 0,
        drift: i % 4 === 0 ? { state: "drifted" } : undefined,
        actions: ["commit", "discard"]
      })) as any,
      staleTotal: 12,
      staleNext: "Twelve of the staged changesets are stale. ".repeat(10),
      committed: 90,
      discarded: 2,
      recorded: 11
    } as any,
    codeIndex: {
      status: "stale",
      changedSinceIndex: Array.from(
        { length: 80 },
        (_, i) => `cli/src/changed-${i}.ts`
      ),
      uncommittedEdits: Array.from(
        { length: 30 },
        (_, i) => `cli/src/edited-${i}.ts`
      )
    } as any,
    codeDrift: {
      status: "drift",
      modelCommit: { sha: "a", date: "d", subject: "s" },
      countedFrom: { sha: "a", date: "d", subject: "s" },
      basis: "last-reconciling-commit",
      rule: "Counted from the code the last as-built landing read. ".repeat(10),
      commitsSince: 60,
      filesChangedSince: 400,
      referencedFilesChanged: 120,
      changedSourceFiles: files(120),
      unreferenced: {
        files: 150,
        sourceFiles: 11,
        newSourceFiles: 6,
        all: unreferenced,
        excludedByRule: {
          files: 3,
          rules: [{ rule: "r", reason: "x", files: ["a", "b", "c", "d"] }]
        }
      },
      landedSince: {
        count: 40,
        changesets: Array.from({ length: 40 }, (_, i) => `landed-${i}`)
      },
      coveredByVerifiedPlans: {
        files: 30,
        first: Array.from({ length: 10 }, (_, i) => ({
          file: `f-${i}`,
          plan: "p"
        }))
      },
      referencedFilesUncommitted: 0,
      uncommittedSourceFiles: []
    } as any,
    checkout: {
      status: "ok",
      project: "p",
      checkout: "c",
      label: "l",
      path: "/p",
      branch: "b",
      head: "h",
      farm: { root: "/f", source: "user" },
      otherCheckouts: Array.from({ length: 30 }, (_, i) => ({
        key: `wt-${i}`,
        path: `/p/wt-${i}`,
        branch: `b-${i}`,
        head: "h",
        state: "present",
        activeChangeset: null,
        stagedChangesets: 3
      })) as any,
      siblingPlans: Array.from({ length: 25 }, (_, i) => ({
        id: `plan-${i}`,
        name: `n-${i}`,
        checkouts: ["a", "b", "c"]
      })) as any,
      siblingPlansNotRead: [
        "119 changeset folders under /p/scratch could not be read. ".repeat(4)
      ]
    } as any
  });

  it("keeps each long section to counts and a call, whatever the list lengths", () => {
    const compact = shortenSections(sections(), "/work", "compact") as any;
    for (const section of [
      "changesets",
      "codeIndex",
      "codeDrift",
      "checkout"
    ] as const) {
      expect(bytes(compact[section])).toBeLessThan(COMPACT_SECTION_BYTES);
      // Each says the call for what it counted.
      expect(compact[section].more).toContain(
        "Each is one call: project_status with that list"
      );
      expect(compact[section].more).toContain('rootPath: "/work"');
    }
    expect(compact.codeDrift.pages.changedSourceFiles).toMatchObject({
      total: 120,
      returned: 0
    });
    expect(compact.codeDrift.pages.unreferencedFiles.total).toBe(150);
    expect(compact.codeDrift.pages.landedSince.total).toBe(40);
    expect(
      compact.changesets.pages.stagedTotal ??
        compact.changesets.pages.stagedChangesets.total
    ).toBe(40);
    expect(compact.checkout.pages.siblingPlansNotRead.total).toBe(1);
    // The counts that stay are the true ones.
    expect(compact.codeDrift).toMatchObject({
      referencedFilesChanged: 120,
      commitsSince: 60,
      coveredByVerifiedPlans: { files: 30 },
      unreferenced: { files: 150, sourceFiles: 11, newSourceFiles: 6 }
    });
    // The prose a count makes redundant is left out.
    expect(compact.codeDrift.rule).toBeUndefined();
    expect(compact.codeDrift.coveredByVerifiedPlans.first).toBeUndefined();
    // The one sentence naming the moves for a stale changeset is not prose a count replaces: it stays.
    expect(compact.changesets.staleNext).toContain("stale");
    // A rule's files are counted, never left as an empty list that reads as none decided.
    expect(compact.codeDrift.unreferenced.excludedByRule).toEqual({
      files: 3,
      rules: [{ rule: "r", reason: "x", fileCount: 4 }]
    });
    // Drifted changesets the list leaves out are still said.
    expect(compact.changesets.more).toContain(
      "10 of those not shown have a drifted base"
    );
  });

  it("names a list call for every list it counts: each is one project_status accepts", () => {
    const compact = shortenSections(sections(), undefined, "compact") as any;
    const counted = new Set<string>();
    for (const section of [
      "changesets",
      "codeIndex",
      "codeDrift",
      "checkout"
    ] as const) {
      for (const list of Object.keys(compact[section].pages ?? {})) {
        counted.add(list);
        expect(compact[section].more).toContain(`list: "${list}"`);
      }
    }
    expect(
      [...counted].every((list) =>
        (STATUS_LISTS as readonly string[]).includes(list)
      )
    ).toBe(true);
    expect(counted.size).toBeGreaterThanOrEqual(8);
  });

  it("keeps the full answer as it was: the first entries of each list, the prose, a more line per list", () => {
    const full = shortenSections(sections(), "/work", "full") as any;
    expect(full.codeDrift.changedSourceFiles).toHaveLength(
      LIST_DEFAULTS.changedSourceFiles
    );
    expect(full.codeDrift.rule).toContain("Counted from");
    expect(full.changesets.staleNext).toContain("stale");
    expect(full.changesets.staged).toHaveLength(LIST_DEFAULTS.stagedChangesets);
    expect(full.checkout.siblingPlansNotRead).toHaveLength(1);
    expect(full.checkout.more).toContain(
      `otherCheckouts shows ${LIST_DEFAULTS.otherCheckouts} of 30`
    );
  });
});
