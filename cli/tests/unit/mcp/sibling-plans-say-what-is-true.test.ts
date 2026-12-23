/**
 * Sibling-plan listing says what is true now: a checkout that is gone or empty is one note with how to
 * clear it, not a line per folder (#2026); changeset_create counts the other checkouts' plans and lists
 * only the ones that match (#2435); project_status marks a staged changeset left behind as stale, with
 * who staged it and the moves (#2452).
 */

import { afterEach, beforeEach, describe, expect, it as bunIt } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { projectStatusList } from "../../../src/mcp/tools/project-status.js";
import { projectStatus } from "./project-status-full.js";
import { staleCheckoutNotes } from "../../../src/core/sibling-plans.js";
import { staleStagedChangeset, STALE_AFTER_DAYS, type GitReader } from "../../../src/core/stale-changesets.js";
import { centralFarm, fakeFind, git, type CentralFarm, FARM_TEST_TIMEOUT_MS } from "./central-farm-fixture.js";

/** Each test sets up a farm, worktrees or hundreds of checkouts: its timeout fits that setup, not bun's 5 s default (#2562). */
const it = (name: string, run: () => unknown) => bunIt(name, run as () => Promise<unknown>, FARM_TEST_TIMEOUT_MS);

let farm: CentralFarm;

beforeEach(async () => {
  clearModelCache();
  farm = await centralFarm("Sibling Plans Say What Is True");
}, FARM_TEST_TIMEOUT_MS);

afterEach(async () => {
  clearModelCache();
  await farm.cleanup();
}, FARM_TEST_TIMEOUT_MS);

const parsed = (result: any) => JSON.parse(result.content[0].text);
const options = () => ({ central: { openRegistry: farm.openRegistry, findRunningServer: fakeFind(null), cliVersion: "999.0.0" } });
const DAY = 86_400_000;

describe("#2026: a checkout that is gone or empty is one note with how to clear it", () => {
  it("words the notes: gone checkouts once, naming a few and the git call; empty ones once, naming the worktree call", () => {
    const gone = (key: string, state: "missing" | "prunable" = "prunable") => ({ key, path: `/tmp/${key}`, state });
    expect(staleCheckoutNotes("/repo", [], [])).toEqual([]);
    const one = staleCheckoutNotes("/repo", [gone("base")], []);
    expect(one).toHaveLength(1);
    expect(one[0]).toContain("1 checkout is gone");
    expect(one[0]).toContain("git -C /repo worktree prune");
    expect(one[0]).not.toContain("unlock");

    const many = staleCheckoutNotes("/repo", Array.from({ length: 7 }, (_, i) => gone(`scratch-${i}`)).concat(gone("locked-one", "missing")), []);
    expect(many).toHaveLength(1);
    expect(many[0]).toContain("8 checkouts are gone");
    expect(many[0]).toContain("scratch-0, scratch-1, scratch-2, scratch-3, scratch-4 and 3 more");
    expect(many[0]).toContain("locked-one");
    expect(many[0]).toContain("worktree unlock <path>");

    const empty = staleCheckoutNotes("/repo", [], [{ key: "base", path: "/tmp/base", folders: 62 }]);
    expect(empty).toHaveLength(1);
    expect(empty[0]).toContain("base: 62 folders");
    expect(empty[0]).toContain("no metadata.yaml");
    expect(empty[0]).toContain("git -C /repo worktree remove --force <path>");
    expect(staleCheckoutNotes("/repo", [gone("a")], [{ key: "b", path: "/b", folders: 1 }])).toHaveLength(2);
  });

  it("reports worktrees whose folders are gone once, not unreadable plans, and clears nothing", async () => {
    await farm.register();
    const mine = await farm.addWorktree("mine");
    const goneA = await farm.addWorktree("gone-a");
    const goneB = await farm.addWorktree("gone-b");
    await rm(goneA, { recursive: true, force: true });
    await rm(goneB, { recursive: true, force: true });

    const result = parsed(await changesetCreateHandler({ name: "viewer-dark-mode", rootPath: mine }));
    expect(result.siblingPlansNotRead).toHaveLength(1);
    expect(result.siblingPlansNotRead[0]).toContain("2 checkouts are gone");
    expect(result.siblingPlansNotRead[0]).toContain("gone-a");
    expect(result.siblingPlansNotRead[0]).toContain("gone-b");
    expect(result.siblingPlansNotRead[0]).toContain("worktree prune");
    expect(result.siblingPlansNotRead[0]).not.toContain("could not be read");

    const status: any = await projectStatus({ rootPath: mine }, options());
    expect(status.checkout.siblingPlansNotRead).toEqual(result.siblingPlansNotRead);
    // Nothing was pruned: the checkouts are still the farm's.
    expect(git(farm.project, "worktree", "list")).toContain("gone-a");
  });

  it("reports a scratch checkout whose changeset folders hold no metadata.yaml once, not one ENOENT per folder", async () => {
    await farm.register();
    const mine = await farm.addWorktree("mine");
    const scratch = await farm.addWorktree("scratch");
    for (let i = 0; i < 62; i++) {
      const folder = path.join(scratch, "documentation-robotics", "changesets", `changeset-${1790000000000 + i}-abc${i}`);
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, "base-index.json"), "{}");
    }
    const result = parsed(await changesetCreateHandler({ name: "viewer-dark-mode", rootPath: mine }));
    expect(result.siblingPlansNotRead).toHaveLength(1);
    expect(result.siblingPlansNotRead[0]).toContain("scratch: 62 folders");
    expect(result.siblingPlansNotRead[0]).toContain("worktree remove --force");
    expect(result.siblingPlansNotRead[0]).toContain("Look in it before clearing");
    expect(JSON.stringify(result)).not.toContain("ENOENT");
    expect(result).not.toHaveProperty("siblingPlans");
  });

  it("does not call a checkout empty when it also holds a changeset that is no longer staged", async () => {
    await farm.register();
    const mine = await farm.addWorktree("mine");
    const inUse = await farm.addWorktree("in-use");
    const changesets = path.join(inUse, "documentation-robotics", "changesets");
    await mkdir(path.join(changesets, "changeset-1790000000000-landed"), { recursive: true });
    await writeFile(
      path.join(changesets, "changeset-1790000000000-landed", "metadata.yaml"),
      "id: changeset-1790000000000-landed\nname: landed-work\nstatus: committed\ncreated: 2026-01-01T00:00:00.000Z\n"
    );
    await mkdir(path.join(changesets, "changeset-1790000000001-stray"), { recursive: true });
    const result = parsed(await changesetCreateHandler({ name: "viewer-dark-mode", rootPath: mine }));
    const notes = (result.siblingPlansNotRead ?? []).join("\n");
    expect(notes).not.toContain("hold no plans to read");
    expect(notes).not.toContain("worktree remove");
    expect(notes).toContain("have no metadata.yaml, so they are not plans");
  });

  it("keeps the plans of a checkout that also holds a folder with no metadata.yaml, and counts that folder apart from the unreadable ones", async () => {
    await farm.register();
    const mine = await farm.addWorktree("mine");
    const other = await farm.addWorktree("other");
    await changesetCreateHandler({ name: "audit-export", rootPath: other });
    await mkdir(path.join(other, "documentation-robotics", "changesets", "changeset-1790000000000-empty"), { recursive: true });
    const result = parsed(await changesetCreateHandler({ name: "viewer-dark-mode", rootPath: mine }));
    expect(result.siblingPlans).toMatchObject({ total: 1, others: 1 });
    expect(result.siblingPlansNotRead).toHaveLength(1);
    expect(result.siblingPlansNotRead[0]).toContain("have no metadata.yaml, so they are not plans");
    expect(result.siblingPlansNotRead[0]).not.toContain("could not be read");
  });
});

describe("#2435: changeset_create counts the other checkouts' plans and lists only the matches", () => {
  it("keeps the answer small when many worktrees hold the same plans, and project_status lists each plan once", async () => {
    await farm.register();
    // Two plans staged on main and committed: every worktree made after inherits both.
    await changesetCreateHandler({ name: "inherited-plan-one", activate: false, rootPath: farm.project });
    await changesetCreateHandler({ name: "inherited-plan-two", activate: false, rootPath: farm.project });
    git(farm.project, "add", "-A");
    git(farm.project, "commit", "-q", "-m", "stage two plans");
    for (let i = 0; i < 8; i++) await farm.addWorktree(`agent-${i}`);
    const mine = await farm.addWorktree("mine");

    const result = parsed(await changesetCreateHandler({ name: "viewer-dark-mode", rootPath: mine }));
    expect(result.siblingPlans).toMatchObject({ status: "ok", total: 2, landed: 0, records: 0, others: 2, matching: [] });
    expect(JSON.stringify(result)).not.toContain("agent-3");
    expect(JSON.stringify(result).length).toBeLessThan(2000);

    const page: any = await projectStatusList({ rootPath: mine, list: "siblingPlans" }, options());
    expect(page.page.total).toBe(2);
    expect(page.items).toHaveLength(2);
    const first = page.items[0];
    expect(first.checkouts).toHaveLength(5);
    expect(first.checkoutCount).toBe(9);

    const status: any = await projectStatus({ rootPath: mine }, options());
    expect(status.checkout.siblingPlans).toHaveLength(2);
  });

  it("lists the matching plan and names it once in the warning, whatever the number of checkouts holding it", async () => {
    await farm.register();
    await changesetCreateHandler({ name: "export-orders-777", activate: false, rootPath: farm.project });
    git(farm.project, "add", "-A");
    git(farm.project, "commit", "-q", "-m", "stage a plan");
    await farm.addWorktree("a");
    await farm.addWorktree("b");
    const mine = await farm.addWorktree("mine");
    const result = parsed(await changesetCreateHandler({ name: "export-orders-777-csv", rootPath: mine }));
    expect(result.siblingPlans.total).toBe(1);
    expect(result.siblingPlans.matching).toHaveLength(1);
    expect(result.siblingPlans.matching[0]).toMatchObject({ name: "export-orders-777", checkouts: ["main", "a", "b"] });
    expect(result.siblingWarning.match(/ in checkouts? /g)).toHaveLength(1);
    expect(result.siblingWarning).toContain("checkouts main, a, b");
  });
});

describe("#2452: project_status marks a staged changeset left behind as stale", () => {
  /** Rewrites a staged changeset's `created` so it reads as staged `days` days ago. */
  async function backdate(root: string, name: string, days: number): Promise<string> {
    const stagedDir = path.join(root, "documentation-robotics", "changesets");
    for (const id of (await import("node:fs")).readdirSync(stagedDir)) {
      const file = path.join(stagedDir, id, "metadata.yaml");
      // The folder also holds files of its own (.gitattributes): only a changeset folder has a metadata.yaml.
      const text = await readFile(file, "utf-8").catch(() => "");
      if (!new RegExp(`^name: ${name}$`, "m").test(text)) continue;
      await writeFile(file, text.replace(/^created: .*$/m, `created: ${new Date(Date.now() - days * DAY).toISOString()}`));
      return id;
    }
    throw new Error(`no changeset ${name}`);
  }

  it("flags an old plan the base holds and never landed, with who staged it and the moves; leaves young, uncommitted and live-branch ones alone", async () => {
    await farm.register();
    // Old, committed on main, never landed.
    await changesetCreateHandler({ name: "left-behind", activate: false, rootPath: farm.project });
    await backdate(farm.project, "left-behind", 30);
    // Old, committed on main as a verification record: never landed, still stale to look at.
    // Young, committed on main.
    await changesetCreateHandler({ name: "fresh-plan", activate: false, rootPath: farm.project });
    git(farm.project, "add", "-A");
    git(farm.project, "commit", "-q", "-m", "stage plans");
    // Old but only staged here, not committed: this checkout's own work in progress.
    await changesetCreateHandler({ name: "mine-uncommitted", activate: false, rootPath: farm.project });
    await backdate(farm.project, "mine-uncommitted", 40);

    const status: any = await projectStatus({ rootPath: farm.project }, options());
    const byName = (n: string) => status.changesets.staged.find((c: any) => c.name === n);
    expect(byName("left-behind").stale).toMatchObject({ held: "merged", by: "Test", ageDays: 30 });
    expect(byName("left-behind").stale.why).toContain("which main holds, and still not landed");
    expect(byName("left-behind").stale.commit).toMatch(/^[0-9a-f]{7}$/);
    expect(byName("fresh-plan").stale).toBeUndefined();
    expect(byName("mine-uncommitted").stale).toBeUndefined();
    expect(status.changesets.staleTotal).toBe(1);
    // The moves are said once, as options, and nothing was decided.
    expect(status.changesets.staleNext).toContain("1 of the staged changesets is stale");
    expect(status.changesets.staleNext).toContain("on the user's word");
    expect(status.changesets.staleNext).toContain("Or leave it");
    expect(status.changesets.stagedTotal).toBe(3);
  });

  it("does not flag an old plan that only a live branch holds, and does not flag the active changeset", async () => {
    await farm.register();
    const feature = await farm.addWorktree("feature");
    await changesetCreateHandler({ name: "branch-work", activate: false, rootPath: feature });
    await changesetCreateHandler({ name: "active-old", rootPath: feature });
    await backdate(feature, "branch-work", 30);
    await backdate(feature, "active-old", 30);
    git(feature, "add", "-A");
    git(feature, "commit", "-q", "-m", "stage on the branch");
    const status: any = await projectStatus({ rootPath: feature }, options());
    expect(status.changesets.staged.map((c: any) => c.stale)).toEqual([undefined, undefined]);
    expect(status.changesets).not.toHaveProperty("staleTotal");
  });

  it("reads a commit no branch holds as gone, and says nothing when git can't tell or there is no base", async () => {
    await farm.register();
    await changesetCreateHandler({ name: "orphaned", activate: false, rootPath: farm.project });
    const id = await backdate(farm.project, "orphaned", 30);
    const metadata = path.join(farm.project, "documentation-robotics", "changesets", id, "metadata.yaml");
    git(farm.project, "checkout", "-q", "-b", "temp");
    git(farm.project, "add", "-A");
    git(farm.project, "commit", "-q", "-m", "stage on temp");
    git(farm.project, "checkout", "-q", "--detach");
    git(farm.project, "checkout", "-q", "main");
    // The commit is on the detached history only once temp is deleted and HEAD sits on it.
    git(farm.project, "checkout", "-q", "--detach", "temp");
    git(farm.project, "branch", "-q", "-D", "temp");
    const read: GitReader = async (args) => {
      try {
        return execFileSync("git", args, { cwd: farm.project, encoding: "utf-8", stdio: "pipe" }).trim() || null;
      } catch {
        return null;
      }
    };
    const created = new Date(Date.now() - 30 * DAY).toISOString();
    const gone = await staleStagedChangeset(farm.project, read, metadata, created, "main");
    expect(gone).toMatchObject({ held: "no-branch", by: "Test" });
    expect(gone?.why).toContain("which no branch holds any more");
    // No base to compare with, an unreadable date, a young plan, a file git never saw: nothing to say.
    expect(await staleStagedChangeset(farm.project, read, metadata, created, null)).toBeUndefined();
    expect(await staleStagedChangeset(farm.project, read, metadata, "not a date", "main")).toBeUndefined();
    expect(await staleStagedChangeset(farm.project, read, metadata, new Date(Date.now() - (STALE_AFTER_DAYS - 1) * DAY).toISOString(), "main")).toBeUndefined();
    expect(await staleStagedChangeset(farm.project, read, path.join(farm.project, "nothing.yaml"), created, "main")).toBeUndefined();
  });
});
