/**
 * Sibling plans read as they are: a plan that landed is listed as landed, not warned about (#2024);
 * the warning matches on the issues a plan closes or is for, and says which text matched (#2366);
 * changeset_overlaps reads the plans changeset_create lists, other worktrees included (#2409).
 */

import { afterEach, beforeEach, describe, expect, it as bunIt } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetOverlapsHandler } from "../../../src/mcp/tools/changeset-analysis-tools.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { projectStatusList } from "../../../src/mcp/tools/project-status.js";
import { projectStatus } from "./project-status-full.js";
import {
  matchSiblingPlans,
  planIssues,
  landedByRecord
} from "../../../src/core/sibling-plans.js";
import {
  landingSlug,
  landedFromFileNames,
  readLandedNames
} from "../../../src/core/landings.js";
import {
  centralFarm,
  fakeFind,
  git,
  type CentralFarm, FARM_TEST_TIMEOUT_MS } from "./central-farm-fixture.js";

/** Each test sets up a farm, worktrees or hundreds of checkouts: its timeout fits that setup, not bun's 5 s default (#2562). */
const it = (name: string, run: () => unknown) => bunIt(name, run as () => Promise<unknown>, FARM_TEST_TIMEOUT_MS);

let farm: CentralFarm;

beforeEach(async () => {
  clearModelCache();
  farm = await centralFarm("Sibling Plans As They Are");
}, FARM_TEST_TIMEOUT_MS);

afterEach(async () => {
  clearModelCache();
  await farm.cleanup();
}, FARM_TEST_TIMEOUT_MS);

const parsed = (result: any) => JSON.parse(result.content[0].text);
const plan = (name: string, extra: Record<string, unknown> = {}) => ({
  checkout: "x",
  branch: null,
  path: "/x",
  id: name,
  name,
  active: false,
  ...extra
});
/** The plans project_status lists as staged in the other checkouts (#2435: changeset_create only counts them), one per plan. */
async function siblingList(rootPath: string): Promise<any[]> {
  const central = { openRegistry: farm.openRegistry, findRunningServer: fakeFind(null), cliVersion: "999.0.0" };
  const page: any = await projectStatusList({ rootPath, list: "siblingPlans", limit: 200 }, { central });
  return page.items;
}
const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

/** A landing file for `name` in the model of the checkout at `root`, as changeset_commit writes one. */
async function writeLanding(
  root: string,
  name: string,
  committedAt: string
): Promise<void> {
  const dir = path.join(root, "documentation-robotics", "model", "landings");
  await mkdir(dir, { recursive: true });
  const stamp = committedAt.replace(/[^0-9A-Za-z]/g, "");
  await writeFile(
    path.join(dir, `${stamp}-committed-${landingSlug(name)}.yaml`),
    `name: ${name}\ncommitted_at: ${committedAt}\naction: committed\n`
  );
}

describe("#2024: a plan that landed is listed as landed, not warned about", () => {
  it("lists a plan whose landing is on the base branch as landed, with the landing named, and raises no warning", async () => {
    await farm.register();
    const other = await farm.addWorktree("other");
    const mine = await farm.addWorktree("mine");
    await changesetCreateHandler({
      name: "dynamic-diagram-659",
      intent: "Dynamic diagram.",
      rootPath: other
    });
    // The plan landed and merged on main; the worktree is a leftover.
    await writeLanding(farm.project, "dynamic-diagram-659", at(60_000));
    git(farm.project, "add", "-A");
    git(farm.project, "commit", "-q", "-m", "land dynamic-diagram-659");

    const result = parsed(
      await changesetCreateHandler({
        name: "dynamic-diagram-659-again",
        intent: "Again.",
        rootPath: mine
      })
    );
    // Counted as landed, not listed (#2435); project_status's list says why.
    expect(result.siblingPlans).toMatchObject({ total: 1, landed: 1, matching: [] });
    expect((await siblingList(mine))[0].landed).toContain(
      "its name is in the landings of main"
    );
    expect(result).not.toHaveProperty("siblingWarning");
  });

  it("reads the landing records of the checkout that holds the plan and of the one asking", async () => {
    await farm.register();
    const other = await farm.addWorktree("other");
    const mine = await farm.addWorktree("mine");
    await changesetCreateHandler({ name: "held-plan-701", rootPath: other });
    await changesetCreateHandler({ name: "asked-plan-702", rootPath: mine });
    await writeLanding(other, "held-plan-701", at(60_000));
    const result = parsed(
      await changesetCreateHandler({
        name: "held-plan-701-fix",
        rootPath: mine
      })
    );
    expect(result.siblingPlans).toMatchObject({ total: 1, landed: 1 });
    const held = (await siblingList(mine)).find(
      (p: any) => p.name === "held-plan-701"
    );
    expect(held.landed).toContain("landings of checkout other");
    expect(result).not.toHaveProperty("siblingWarning");

    // And the asking checkout's own: a plan landed in this checkout's history is not open work elsewhere.
    await writeLanding(mine, "asked-plan-702", at(60_000));
    const other2 = await farm.addWorktree("other2");
    await changesetCreateHandler({ name: "asked-plan-702", rootPath: other2 });
    const second = parsed(
      await changesetCreateHandler({
        name: "asked-plan-702-redo",
        rootPath: mine
      })
    );
    expect(second.siblingPlans.landed).toBeGreaterThanOrEqual(1);
    expect(
      (await siblingList(mine)).find((p: any) => p.checkout === "other2").landed
    ).toContain("landings of checkout mine");
  });

  it("lists a plan whose branch is merged into the base as landed, and not one whose branch only trails the base", async () => {
    await farm.register();
    const merged = await farm.addWorktree("merged");
    const trailing = await farm.addWorktree("trailing");
    const mine = await farm.addWorktree("mine");
    await changesetCreateHandler({ name: "merged-work-811", rootPath: merged });
    await changesetCreateHandler({
      name: "trailing-work-812",
      rootPath: trailing
    });
    // The merged branch committed after its plan was staged, and main took it (a fast-forward).
    await writeFile(path.join(merged, "feature.txt"), "built\n");
    git(merged, "add", "feature.txt");
    git(merged, "commit", "-q", "-m", "build");
    git(farm.project, "merge", "-q", "--ff-only", "branch-merged");
    // main moves on: the trailing branch is now an ancestor of main too, but it has done nothing since its plan.
    await writeFile(path.join(farm.project, "later.txt"), "later\n");
    git(farm.project, "add", "later.txt");
    git(farm.project, "commit", "-q", "-m", "later");

    const result = parsed(
      await changesetCreateHandler({ name: "unrelated-thing", rootPath: mine })
    );
    expect(result.siblingPlans).toMatchObject({ total: 2, landed: 1, others: 1 });
    const listed = await siblingList(mine);
    const byName = (n: string) => listed.find((p: any) => p.name === n);
    expect(byName("merged-work-811").landed).toContain(
      'its branch "branch-merged" is merged into main'
    );
    expect(byName("trailing-work-812").landed).toBeUndefined();
  });

  it("does not call a plan landed because a branch holding it merged, when the plan is staged in the base itself", async () => {
    await farm.register();
    await changesetCreateHandler({
      name: "kept-in-main-901",
      rootPath: farm.project
    });
    git(farm.project, "add", "-A");
    git(farm.project, "commit", "-q", "-m", "stage a plan on main");
    const worker = await farm.addWorktree("worker");
    const mine = await farm.addWorktree("mine");
    await writeFile(path.join(worker, "work.txt"), "work\n");
    git(worker, "add", "work.txt");
    git(worker, "commit", "-q", "-m", "unrelated work");
    git(farm.project, "merge", "-q", "--ff-only", "branch-worker");
    const result = parsed(
      await changesetCreateHandler({ name: "unrelated-thing", rootPath: mine })
    );
    // The worktree inherited main's plan; its merge says nothing about that plan.
    expect(result.siblingPlans.landed).toBe(0);
    expect(
      (await siblingList(mine)).find((p: any) => p.name === "kept-in-main-901").landed
    ).toBeUndefined();
  });

  it("does not raise the warning for a landed plan that matches by name, and still does for one that did not land", async () => {
    await farm.register();
    const landed = await farm.addWorktree("landed");
    const open = await farm.addWorktree("open");
    const mine = await farm.addWorktree("mine");
    await changesetCreateHandler({
      name: "export-orders-901",
      rootPath: landed
    });
    await changesetCreateHandler({ name: "export-orders-902", rootPath: open });
    await writeLanding(landed, "export-orders-901", at(60_000));
    const result = parsed(
      await changesetCreateHandler({
        name: "export-orders-csv",
        rootPath: mine
      })
    );
    expect(result.siblingWarning).toContain("export-orders-902");
    expect(result.siblingWarning).not.toContain("export-orders-901");
  });

  it("shows landed on project_status's siblingPlans too", async () => {
    await farm.register();
    const other = await farm.addWorktree("other");
    await changesetCreateHandler({ name: "shipped-plan-555", rootPath: other });
    await writeLanding(other, "shipped-plan-555", at(60_000));
    const options = {
      central: {
        openRegistry: farm.openRegistry,
        findRunningServer: fakeFind(null),
        cliVersion: "999.0.0"
      }
    };
    const status: any = await projectStatus(
      { rootPath: farm.project },
      options
    );
    expect(status.checkout.siblingPlans[0].landed).toContain(
      "landings of checkout other"
    );
  });

  it("counts a landing only when it is not older than the plan, and never a discard", async () => {
    const reused = plan("old-name", {
      created: "2026-12-10T00:00:00Z",
      id: "changeset-1-x"
    });
    const landedBefore = new Map([
      [landingSlug("old-name"), "2026-11-01T00:00:00Z"]
    ]);
    expect(
      landedByRecord(reused, [{ where: "main", landed: landedBefore }])
    ).toBeUndefined();
    const landedAfter = new Map([
      [landingSlug("old-name"), "2026-12-11T00:00:00Z"]
    ]);
    expect(
      landedByRecord(reused, [{ where: "main", landed: landedAfter }])
    ).toBe("its name is in the landings of main (landed 2026-12-11)");

    const root = await mkdtemp(path.join(tmpdir(), "dr-landed-"));
    try {
      await writeLanding(root, "shipped", "2026-12-01T00:00:00Z");
      const dir = path.join(root, "documentation-robotics", "model");
      await writeFile(
        path.join(dir, "landings", "20261202T000000Z-discarded-dropped.yaml"),
        "name: dropped\ncommitted_at: 2026-12-02T00:00:00Z\naction: discarded\n"
      );
      await writeFile(
        path.join(dir, "manifest.yaml"),
        "name: m\nversion: 0.1.0\nchangeset_history:\n  - name: legacy-plan\n    committed_at: 2026-10-01T00:00:00Z\n    action: committed\n"
      );
      const names = await readLandedNames(root);
      expect([...names.keys()].sort()).toEqual(["legacy-plan", "shipped"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    expect([
      ...landedFromFileNames([
        "a/20261109T220053800Z-committed-x-y.yaml",
        "a/20261109T220053800Z-discarded-z.yaml"
      ]).entries()
    ]).toEqual([["x-y", "2026-11-09T22:00:53.800Z"]]);
  });

  it("skips a landed plan in matchSiblingPlans even when its name is the same", () => {
    expect(
      matchSiblingPlans({ name: "same-name" }, [
        plan("same-name", { landed: "its name is in the landings of main" })
      ])
    ).toEqual([]);
    expect(
      matchSiblingPlans({ name: "same-name" }, [plan("same-name")])
    ).toHaveLength(1);
  });
});

describe("#2366: the warning matches on the issues a plan closes or is for, and says which text matched", () => {
  it("reads an issue from a plan's name, branch, title and closing line, not from any #n in its intent", () => {
    const issues = planIssues({
      name: "confirm-dialog-focus-718",
      branch: "claude/713-shell-layout-aa11bb",
      description:
        "# Shell layout (#715)\n\nCloses #611 and #692.\n\n#573 will clean self-loops before every engine. See also issue 690."
    });
    expect([...issues.keys()].sort()).toEqual([
      "611",
      "692",
      "713",
      "715",
      "718"
    ]);
    expect(issues.get("718")).toEqual(['name "confirm-dialog-focus-718"']);
    expect(issues.get("713")).toEqual([
      'branch "claude/713-shell-layout-aa11bb"'
    ]);
    expect(issues.get("715")).toEqual(['title "Shell layout (#715)"']);
    expect(issues.get("611")?.[0]).toContain("closing line");
  });

  it("does not match two plans that only both mention an out-of-scope issue", () => {
    const mine = {
      name: "pin-dialog-labels-568",
      description:
        "Normalise the pin settings dialog labels. #573 will clean self-loops before every engine."
    };
    const theirs = plan("force-hubs-pins-567", {
      description:
        "Pin the hubs of the force graph at their first positions so drags stay put. #573 will clean self-loops before every engine."
    });
    expect(matchSiblingPlans(mine, [theirs])).toEqual([]);
    // Heimdall's second report: a plan for #611/#692/#690 that only mentions #684.
    const forMany = plan("shell-layout-713", {
      description: "Closes #611, #692 and #690. Builds on #684."
    });
    expect(
      matchSiblingPlans(
        {
          name: "confirm-dialog-initial-focus-718",
          description: "Closes #684. Related: #696."
        },
        [forMany]
      )
    ).toEqual([]);
  });

  it("matches the same issue named in the plans' names, branches or closing lines, and says where each names it", () => {
    const [byName] = matchSiblingPlans({ name: "dialog-focus-718" }, [
      plan("other-718")
    ]);
    expect(byName.reasons).toEqual([
      'the same issue #718 (this plan: name "dialog-focus-718"; that plan: name "other-718")'
    ]);

    const [byBranch] = matchSiblingPlans(
      { name: "wizard", branch: "claude/2024-sibling" },
      [plan("sibling-fix", { description: "Closes #2024." })]
    );
    expect(byBranch.reasons[0]).toContain(
      'this plan: branch "claude/2024-sibling"'
    );
    expect(byBranch.reasons[0]).toContain(
      'that plan: closing line "Closes #2024"'
    );
  });

  it("says which words a similar name or intent shares", () => {
    const [byName] = matchSiblingPlans({ name: "order-export-csv" }, [
      plan("export-order-add-csv")
    ]);
    expect(byName.reasons[0]).toBe(
      'a similar name ("export-order-add-csv", sharing order, export, csv)'
    );
    const text =
      "Dark theme for the viewer panes and the toolbar and the menus";
    const [byIntent] = matchSiblingPlans(
      { name: "themes", description: `${text} too` },
      [plan("viewer-dark-mode", { description: text })]
    );
    expect(byIntent.reasons[0]).toStartWith(
      "a similar intent (sharing dark, theme, viewer"
    );
  });

  it("changeset_create warns on the issue in the names and says so in the warning, and not on a shared mention", async () => {
    await farm.register();
    const other = await farm.addWorktree("other");
    const mine = await farm.addWorktree("mine");
    await changesetCreateHandler({
      name: "force-hubs-pins-567",
      intent:
        "Pin the hubs of the force graph at their first positions so drags stay put. #573 will clean self-loops before every engine.",
      rootPath: other
    });
    const quiet = parsed(
      await changesetCreateHandler({
        name: "pin-dialog-labels-568",
        intent:
          "Normalise the pin settings dialog labels. #573 will clean self-loops before every engine.",
        rootPath: mine
      })
    );
    expect(quiet).not.toHaveProperty("siblingWarning");

    const noisy = parsed(
      await changesetCreateHandler({
        name: "pins-for-567",
        intent: "Again.",
        rootPath: mine
      })
    );
    expect(noisy.siblingWarning).toContain(
      'the same issue #567 (this plan: name "pins-for-567"; that plan: name "force-hubs-pins-567")'
    );
    expect(noisy.siblingWarning).toContain("changeset_overlaps");
  });
});

describe("#2409: changeset_overlaps reads the plans changeset_create lists", () => {
  const goal = (rootPath: string) =>
    modelAddHandler({
      layer: "motivation",
      type: "goal",
      name: "shared-goal",
      attributes: { priority: "high" },
      rootPath
    });

  it("compares a plan named from another worktree with this checkout's plan, and says where it lives", async () => {
    await farm.register();
    const other = await farm.addWorktree("other");
    const mine = await farm.addWorktree("mine");
    await changesetCreateHandler({
      name: "confirm-dialog-718",
      rootPath: other
    });
    await goal(other);
    await changesetCreateHandler({ name: "shell-layout-713", rootPath: mine });
    const listed = (await siblingList(mine)).map((p: any) => p.name);
    expect(listed).toContain("confirm-dialog-718");

    const result = parsed(
      await changesetOverlapsHandler({
        changesets: ["shell-layout-713", "confirm-dialog-718"],
        rootPath: mine
      })
    );
    expect(result.changesets.map((c: any) => c.name)).toEqual([
      "shell-layout-713",
      "confirm-dialog-718"
    ]);
    expect(result.inOtherCheckouts).toEqual([
      expect.objectContaining({
        name: "confirm-dialog-718",
        checkout: "other",
        branch: "branch-other"
      })
    ]);
  });

  it("finds the overlap between two staged plans in different worktrees, by default, without naming them", async () => {
    await farm.register();
    const other = await farm.addWorktree("other");
    const mine = await farm.addWorktree("mine");
    await changesetCreateHandler({ name: "plan-in-other-71", rootPath: other });
    await goal(other);
    await changesetCreateHandler({ name: "plan-in-mine-72", rootPath: mine });
    await goal(mine);
    clearModelCache();

    const result = parsed(await changesetOverlapsHandler({ rootPath: mine }));
    expect(result.changesets.map((c: any) => c.name).sort()).toEqual([
      "plan-in-mine-72",
      "plan-in-other-71"
    ]);
    expect(result.counts.total).toBeGreaterThan(0);
    expect(result.overlaps[0].id).toBe("motivation.goal.shared-goal");
    expect(result.inOtherCheckouts[0]).toMatchObject({
      name: "plan-in-other-71",
      checkout: "other"
    });
  });

  it("leaves a landed plan out of the default set and says so, and leaves records out", async () => {
    await farm.register();
    const other = await farm.addWorktree("other");
    const mine = await farm.addWorktree("mine");
    await changesetCreateHandler({ name: "shipped-81", rootPath: other });
    await goal(other);
    await writeLanding(other, "shipped-81", at(60_000));
    await changesetCreateHandler({ name: "mine-82", rootPath: mine });
    const result = parsed(await changesetOverlapsHandler({ rootPath: mine }));
    expect(result.message).toContain("nothing to compare");
    expect(result.leftOut).toEqual([
      expect.objectContaining({ name: "shipped-81", checkout: "other" })
    ]);
    expect(result.leftOut[0].why).toContain("already landed");
  });

  it("says the other checkouts were searched when a name is in none", async () => {
    await farm.register();
    const mine = await farm.addWorktree("mine");
    const missing = await changesetOverlapsHandler({
      changesets: ["no-such-plan", "also-none"],
      rootPath: mine
    });
    expect((missing as any).isError).toBe(true);
    expect((missing as any).content[0].text).toContain(
      "no-such-plan not found, here or in the project's other checkouts"
    );
  });

  it("refuses a name that two other checkouts hold for different plans, asking for the id", async () => {
    await farm.register();
    const a = await farm.addWorktree("a");
    const b = await farm.addWorktree("b");
    const mine = await farm.addWorktree("mine");
    await changesetCreateHandler({ name: "twin", rootPath: a });
    await new Promise((r) => setTimeout(r, 5));
    await changesetCreateHandler({ name: "twin", rootPath: b });
    await changesetCreateHandler({ name: "mine-1", rootPath: mine });
    const result: any = await changesetOverlapsHandler({
      changesets: ["mine-1", "twin"],
      rootPath: mine
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      "names more than one plan in the other checkouts"
    );
  });

  it("says plans in other checkouts were not compared when the farm can't tell", async () => {
    await changesetCreateHandler({ name: "plain-1", rootPath: farm.project });
    await changesetCreateHandler({ name: "plain-2", rootPath: farm.project });
    const result = parsed(
      await changesetOverlapsHandler({ rootPath: farm.project })
    );
    expect(result.siblingPlansNotRead[0]).toContain(
      "were not compared: No project in the farm owns"
    );
  });
});

describe("review of #2482: a live plan is never read as landed or lost", () => {
  it("does not call a plan landed when its branch was reset onto the base after a commit", async () => {
    await farm.register();
    const reset = await farm.addWorktree("reset");
    const mine = await farm.addWorktree("mine");
    await changesetCreateHandler({ name: "reset-work-911", rootPath: reset });
    await writeFile(path.join(reset, "wip.txt"), "wip\n");
    git(reset, "add", "wip.txt");
    git(reset, "commit", "-q", "-m", "wip");
    // The commit is discarded: the branch sits on main again, with a reflog entry for a commit main does not hold.
    git(reset, "reset", "-q", "--hard", "main");
    const result = parsed(
      await changesetCreateHandler({ name: "unrelated-thing", rootPath: mine })
    );
    expect(result.siblingPlans.landed).toBe(0);
    const found = (await siblingList(mine)).find(
      (p: any) => p.name === "reset-work-911"
    );
    expect(found).toBeDefined();
    expect(found.landed).toBeUndefined();
  });

  it("does not read a date in a name or branch as an issue number", () => {
    expect(
      [
        ...planIssues({
          name: "reconcile-model-2026-12-22",
          branch: "dr-sync-2026-12-22"
        }).keys()
      ]
    ).toEqual([]);
    expect([...planIssues({ name: "fix-2024-sibling-plans" }).keys()]).toEqual([
      "2024"
    ]);
    expect(
      matchSiblingPlans(
        { name: "sync-milestones-2026-12-22", branch: "sync-2026-12-22" },
        [plan("reconcile-2026-12-22", { branch: "dr-2026-12-22" }) as any]
      )
    ).toEqual([]);
  });

  it("does not count a landing with no readable time, and keeps the latest of a repeated name", () => {
    const staged = at(-60_000);
    const stagedPlan = plan("repeat-name", { created: staged }) as any;
    expect(
      landedByRecord(stagedPlan, [
        { where: "main", landed: new Map([[landingSlug("repeat-name"), undefined]]) }
      ])
    ).toBeUndefined();
    const listed = landedFromFileNames([
      `${"20301201T000000000Z"}-committed-repeat-name.yaml`,
      `${"20200101T000000000Z"}-committed-repeat-name.yaml`
    ]);
    expect(listed.get("repeat-name")).toBe("2030-12-01T00:00:00.000Z");
    const backwards = landedFromFileNames([
      `${"20200101T000000000Z"}-committed-repeat-name.yaml`,
      `${"20301201T000000000Z"}-committed-repeat-name.yaml`
    ]);
    expect(backwards.get("repeat-name")).toBe("2030-12-01T00:00:00.000Z");
  });

  it("changeset_overlaps compares the rest and says so when one plan in another worktree can't be read", async () => {
    await farm.register();
    const other = await farm.addWorktree("other");
    const broken = await farm.addWorktree("broken");
    const mine = await farm.addWorktree("mine");
    const made = parsed(
      await changesetCreateHandler({ name: "broken-plan-5", rootPath: broken })
    );
    await changesetCreateHandler({ name: "other-plan-6", rootPath: other });
    await changesetCreateHandler({ name: "mine-plan-7", rootPath: mine });
    await rm(
      path.join(
        broken,
        "documentation-robotics",
        "changesets",
        made.id,
        "changes.yaml"
      ),
      { force: true }
    );
    // Plans that overlap nothing are counted in the default answer; detail full lists them (#2540).
    const result = parsed(await changesetOverlapsHandler({ rootPath: mine, detail: "full" }));
    expect(result.siblingPlansNotRead.join("\n")).toContain("broken-plan-5");
    expect(result.inOtherCheckouts.map((p: any) => p.name)).toContain(
      "other-plan-6"
    );
  });
});

describe("#2520: changeset_create's answer stays small however many plans the other checkouts hold", () => {
  it("counts the plans of five other checkouts, lists none that does not match, and weighs under 2 KB", async () => {
    await farm.register();
    const mine = await farm.addWorktree("mine");
    for (let i = 0; i < 5; i++) {
      const other = await farm.addWorktree(`other-${i}`);
      await changesetCreateHandler({
        name: `unrelated-work-${i}`,
        intent: `Something else entirely, number ${i}, which covers ${"a long description of the work ".repeat(8)}`,
        rootPath: other
      });
    }
    const result = await changesetCreateHandler({
      name: "extract-answers-and-route-lines",
      intent: "Size the compact answers.",
      rootPath: mine
    });
    const answer = parsed(result);
    expect(Buffer.byteLength(result.content[0].text, "utf-8")).toBeLessThan(2048);
    expect(answer.siblingPlans).toMatchObject({ total: 5, matching: [] });
    expect(answer.siblingPlans.more).toContain('project_status with list: "siblingPlans"');
    expect(answer).not.toHaveProperty("siblingWarning");
  }, 30_000);
});
