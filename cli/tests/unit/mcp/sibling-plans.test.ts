/**
 * Plans staged in a project's other checkouts (#1368) and the branch beside every checkout (#1422):
 * changeset_create warns when a sibling's plan looks like the same work, project_status lists the
 * siblings' plans, both say so when the farm can't tell, and a landing names its branch.
 */

import { afterEach, beforeEach, describe, expect, it as bunIt } from "bun:test";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { landsOnSentence } from "../../../src/mcp/tools/central-viewer.js";
import { projectStatusList } from "../../../src/mcp/tools/project-status.js";
import { projectStatus } from "./project-status-full.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCommitPreviewHandler } from "../../../src/mcp/tools/changeset-commit.js";
import { siblingPlansWarning } from "../../../src/mcp/tools/sibling-plans.js";
import { matchSiblingPlans } from "../../../src/core/sibling-plans.js";
import { siblingPlanFields } from "../../../src/mcp/tools/sibling-plans.js";
import { withResultCheckout } from "../../../src/mcp/tool-registry.js";
import { jsonResult } from "../../../src/mcp/tools/shared.js";
import path from "node:path";
import { centralFarm, fakeFind, git, type CentralFarm, FARM_TEST_TIMEOUT_MS } from "./central-farm-fixture.js";

/** Each test sets up a farm, worktrees or hundreds of checkouts: its timeout fits that setup, not bun's 5 s default (#2562). */
const it = (name: string, run: () => unknown) => bunIt(name, run as () => Promise<unknown>, FARM_TEST_TIMEOUT_MS);

let farm: CentralFarm;

beforeEach(async () => {
  clearModelCache();
  farm = await centralFarm("Sibling Plans Model");
}, FARM_TEST_TIMEOUT_MS);

afterEach(async () => {
  clearModelCache();
  await farm.cleanup();
}, FARM_TEST_TIMEOUT_MS);

const created = (result: any) => JSON.parse(result.content[0].text);
const deps = () => ({ openRegistry: farm.openRegistry });

describe("changeset_create and sibling plans", () => {
  it("warns, without refusing, when another checkout has a plan for the same issue or a similar name", async () => {
    await farm.register();
    const other = await farm.addWorktree("other");
    const mine = await farm.addWorktree("mine");
    await changesetCreateHandler({
      name: "scoped-checkout-routes-623",
      intent: "Scope the routes by checkout.",
      rootPath: other
    });

    const result = created(
      await changesetCreateHandler({
        name: "checkout-scoped-viewer-623",
        intent: "The viewer picks a checkout.",
        rootPath: mine
      })
    );
    expect(result.name).toBe("checkout-scoped-viewer-623");
    expect(result.active).toBe(true);
    expect(result.siblingPlans).toMatchObject({ status: "ok", total: 1, landed: 0, records: 0, others: 0 });
    expect(result.siblingPlans.matching).toHaveLength(1);
    expect(result.siblingPlans.matching[0]).toMatchObject({
      checkout: "other",
      branch: "branch-other",
      name: "scoped-checkout-routes-623"
    });
    expect(result.siblingWarning).toContain("scoped-checkout-routes-623");
    expect(result.siblingWarning).toContain(
      'the same issue #623 (this plan: name "checkout-scoped-viewer-623"; that plan: name "scoped-checkout-routes-623")'
    );
    expect(result.siblingWarning).toContain("nothing was refused");
  });

  it("counts a sibling's plan without listing it or warning when nothing matches (#2435)", async () => {
    await farm.register();
    const other = await farm.addWorktree("other");
    const mine = await farm.addWorktree("mine");
    await changesetCreateHandler({ name: "audit-export", intent: "Export the audit log.", rootPath: other });
    const result = created(await changesetCreateHandler({ name: "viewer-dark-mode", intent: "Dark theme.", rootPath: mine }));
    expect(result.siblingPlans).toMatchObject({ status: "ok", total: 1, matching: [], others: 1 });
    expect(result.siblingPlans.more).toContain('list: "siblingPlans"');
    expect(JSON.stringify(result.siblingPlans)).not.toContain("audit-export");
    expect(result).not.toHaveProperty("siblingWarning");
  });

  it("says so when the farm can't tell, instead of showing none", async () => {
    // Not registered: no project in the farm owns the folder.
    const result = created(await changesetCreateHandler({ name: "plain", rootPath: farm.project }));
    expect(result.siblingPlans).toMatchObject({ status: "unavailable" });
    expect(result.siblingPlans.reason).toContain("No project in the farm owns");
  });
});

describe("project_status sibling plans", () => {
  it("lists the staged plans in the other checkouts, paged, and leaves this checkout's own out", async () => {
    await farm.register();
    const a = await farm.addWorktree("feature-a");
    await changesetCreateHandler({ name: "plan-in-a", intent: "Plan A.", rootPath: a });
    await changesetCreateHandler({ name: "plan-in-main", rootPath: farm.project });
    const options = { central: { ...deps(), findRunningServer: fakeFind(null), cliVersion: "999.0.0" } };

    const s: any = await projectStatus({ rootPath: farm.project }, options);
    expect(s.checkout.siblingPlans).toHaveLength(1);
    expect(s.checkout.siblingPlans[0]).toMatchObject({ checkout: "feature-a", branch: "branch-feature-a", name: "plan-in-a", active: true });

    const page: any = await projectStatusList({ rootPath: farm.project, list: "siblingPlans" }, options);
    expect(JSON.stringify(page)).toContain("plan-in-a");
  });
});

describe("what the farm could not read", () => {
  it("says so when a sibling's plan can't be read, instead of listing none", async () => {
    await farm.register();
    const other = await farm.addWorktree("other");
    const mine = await farm.addWorktree("mine");
    const made = created(await changesetCreateHandler({ name: "broken-plan", rootPath: other }));
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(other, "documentation-robotics", "changesets", made.id, "metadata.yaml"), "- not\n- a mapping\n");
    const result = created(await changesetCreateHandler({ name: "viewer-dark-mode", rootPath: mine }));
    expect(result.siblingPlansNotRead[0]).toContain("could not be read");
    expect(result.siblingPlansNotRead[0]).toContain("other");
    const options = { central: { ...deps(), findRunningServer: fakeFind(null), cliVersion: "999.0.0" } };
    const s: any = await projectStatus({ rootPath: mine }, options);
    expect(s.checkout.siblingPlansNotRead[0]).toContain("could not be read");
  });
});

describe("the branch beside the checkout (#1422)", () => {
  it("names the branch in a landing sentence, even for the main checkout on a feature branch", async () => {
    await farm.register();
    git(farm.project, "checkout", "-q", "-b", "dr/feature-branch");
    clearModelCache();
    expect(await landsOnSentence(farm.project, deps())).toBe("Lands on branch dr/feature-branch in checkout main (project project).");
    git(farm.project, "checkout", "-q", "--detach");
    expect(await landsOnSentence(farm.project, deps())).toContain("detached HEAD");
  });

  it("names the branch in changeset_commit_preview's summary and result", async () => {
    await farm.register();
    git(farm.project, "checkout", "-q", "-b", "dr/landing-branch");
    await changesetCreateHandler({ name: "land-me", rootPath: farm.project });
    await modelAddHandler({ layer: "motivation", type: "goal", name: "faster-checkout", attributes: { priority: "high" }, rootPath: farm.project });
    const preview = JSON.parse(((await changesetCommitPreviewHandler({ changeset: "land-me", rootPath: farm.project })) as any).content[0].text);
    expect(preview.status).toBe("ready-to-commit");
    expect(preview.landsOn).toBe("Lands on branch dr/landing-branch in checkout main (project project).");
    expect(preview.summary).toContain("Lands on branch dr/landing-branch in checkout main");
  });

  it("keeps a branch name with $ patterns intact in the confirmation summary", async () => {
    await farm.register();
    git(farm.project, "checkout", "-q", "-b", "x$&y");
    await changesetCreateHandler({ name: "land-dollar", rootPath: farm.project });
    await modelAddHandler({ layer: "motivation", type: "goal", name: "cheaper-checkout", attributes: { priority: "high" }, rootPath: farm.project });
    const preview = JSON.parse(((await changesetCommitPreviewHandler({ changeset: "land-dollar", rootPath: farm.project })) as any).content[0].text);
    expect(preview.summary).toContain("Lands on branch x$&y in checkout main");
  });

  it("returns null for a folder the farm doesn't know", async () => {
    expect(await landsOnSentence(farm.project, deps())).toBeNull();
  });

  it("puts branch beside checkout in a result, unless the tool has its own branch field", () => {
    const named = withResultCheckout(jsonResult({ ok: true }), { project: "p", checkout: "main", branch: "feat" });
    expect(JSON.parse((named.content[0] as any).text)).toMatchObject({ project: "p", checkout: "main", branch: "feat", ok: true });
    expect((named._meta as any)["dr/checkout"]).toEqual({ project: "p", checkout: "main", branch: "feat" });

    const own = withResultCheckout(jsonResult({ branch: "tools-own" }), { project: "p", checkout: "main", branch: "feat" });
    expect(JSON.parse((own.content[0] as any).text).branch).toBe("tools-own");

    const detached = withResultCheckout(jsonResult({}), { project: "p", checkout: "main", branch: null });
    expect(JSON.parse((detached.content[0] as any).text)).toEqual({ project: "p", checkout: "main", branch: null });
  });
});

describe("matchSiblingPlans", () => {
  const plan = (name: string, description?: string) => ({ checkout: "x", branch: null, path: "/x", id: name, name, description, active: false });
  it("matches the same name, a similar name, a shared issue and a similar intent, and not unrelated plans", () => {
    const plans = [
      plan("add-order-export"),
      plan("export-order-add-csv"),
      plan("other", "Fixes #771 properly"),
      plan(
        "viewer-dark-mode",
        "Dark theme for the viewer panes and the toolbar and the menus"
      )
    ];
    const hit = (name: string, description?: string) => matchSiblingPlans({ name, description }, plans).map((m) => m.plan.name);
    expect(hit("add-order-export")).toContain("add-order-export");
    expect(hit("order-export-csv")).toContain("export-order-add-csv");
    // An issue the intent only mentions is no sign of the same work (#2366); a closing line is.
    expect(hit("something", "see issue #771")).toEqual([]);
    expect(hit("something", "Closes #771.")).toEqual(["other"]);
    expect(
      hit(
        "themes",
        "Dark theme for the viewer panes and the toolbar and the menus too"
      )
    ).toEqual(["viewer-dark-mode"]);
    expect(hit("billing-reports", "Quarterly billing")).toEqual([]);
    // One shared word is not the same work, even against a one-word name; a colour or a step number is not an issue.
    expect(matchSiblingPlans({ name: "viewer-dark" }, [plan("viewer-routes-checkout-scope")])).toEqual([]);
    expect(matchSiblingPlans({ name: "export-csv-rows" }, [plan("export")])).toEqual([]);
    expect(matchSiblingPlans({ name: "paint", description: "colour #123456 and step #10" }, [plan("x", "uses #123456, step #10")])).toEqual([]);
  });
});

describe("siblingPlanFields: a count and the plans that match (#1617, #2435)", () => {
  const plan = (checkout: string, id: string, purpose = "plan", extra: Record<string, unknown> = {}) => ({
    checkout,
    branch: null,
    path: `/farm/${checkout}`,
    id,
    name: `name-${id}`,
    purpose,
    active: false,
    ...extra,
  });

  it("counts each plan once however many checkouts hold it, counts landed ones and records apart, and lists only the matches", () => {
    const held = Array.from({ length: 20 }, (_, i) => plan(`wt-${i}`, "changeset-advocates"));
    const plans = [
      ...held,
      plan("wt-1", "changeset-extract-1", "verification"),
      plan("wt-1", "changeset-done", "plan", { landed: "its name is in the landings of main" }),
      ...Array.from({ length: 12 }, (_, i) => plan("wt-0", `changeset-other-${i}`)),
    ];
    const fields: any = siblingPlanFields({ status: "ok", plans, notes: [] }, held.map((copy) => ({ plan: copy, reasons: ["the same name"] })));
    expect(fields.siblingPlans).toMatchObject({ status: "ok", total: 15, landed: 1, records: 1, others: 12 });
    expect(fields.siblingPlans.matching).toHaveLength(1);
    const advocates = fields.siblingPlans.matching[0];
    expect(advocates.id).toBe("changeset-advocates");
    // The checkouts are the first few and how many hold it, not 20 names.
    expect(advocates.checkouts).toHaveLength(5);
    expect(advocates.checkoutCount).toBe(20);
    expect(fields.siblingPlans.more).toContain('list: "siblingPlans"');
    expect(fields.siblingPlansPage).toBeUndefined();
    expect(JSON.stringify(fields)).not.toContain("changeset-other-3");
    // The warning names the plan once, with its checkouts, not once per copy.
    expect(fields.siblingWarning.match(/name-changeset-advocates/g)).toHaveLength(1);
    expect(fields.siblingWarning).toContain("and 15 more");
  });

  it("keeps a record that matched this plan in the list, and says nothing is listed when nothing matches", () => {
    const record = plan("wt-1", "changeset-r", "verification");
    const fields: any = siblingPlanFields({ status: "ok", plans: [record, plan("wt-2", "changeset-p")], notes: [] }, [
      { plan: record, reasons: ["same name"] } as any,
    ]);
    expect(fields.siblingPlans.matching.map((p: any) => p.id)).toEqual(["changeset-r"]);
    expect(fields.siblingPlans).toMatchObject({ total: 2, records: 0, others: 1 });
    const none: any = siblingPlanFields({ status: "ok", plans: [plan("wt-2", "changeset-p")], notes: [] }, []);
    expect(none.siblingPlans.matching).toEqual([]);
    expect(none.siblingPlans.more).toContain("none of them matches this plan");
    expect(none).not.toHaveProperty("siblingWarning");
  });

  it("adds nothing when there are no plans and all was read, and keeps what could not be read", () => {
    expect(siblingPlanFields({ status: "ok", plans: [], notes: [] }, [])).toEqual({});
    expect(siblingPlanFields({ status: "ok", plans: [], notes: ["a note"] }, [])).toEqual({ siblingPlansNotRead: ["a note"] });
  });
});

describe("sibling plan matching and warning (#1869, #1908)", () => {
  const base = { checkout: "wt", branch: "old-work", path: "/wt", active: false };

  it("never matches a verification or upgrade record, even with a shared extract-<base>.. name", () => {
    const record = { ...base, id: "a", name: "extract-52ae1fe..9cdb864", purpose: "verification" };
    expect(matchSiblingPlans({ name: "extract-52ae1fe..7cd41b5" }, [record])).toEqual([]);
    expect(matchSiblingPlans({ name: "x", description: "see #1234" }, [{ ...record, purpose: "upgrade-record", description: "#1234" }])).toEqual([]);
    expect(matchSiblingPlans({ name: "extract-52ae1fe..9cdb864" }, [{ ...record, purpose: "plan" }])).toHaveLength(1);
  });

  it("says how old each matched plan is and how to clear a leftover", () => {
    const now = Date.parse("2026-12-10T00:00:00Z");
    const plan = { ...base, id: "p", name: "add-order-export", created: "2026-11-26T00:00:00Z" };
    const text = siblingPlansWarning([{ plan, reasons: ["the same name"] }], now);
    expect(text).toContain("staged 14 days ago");
    expect(text).toContain("git worktree remove");
    expect(siblingPlansWarning([{ plan: { ...plan, created: undefined }, reasons: ["x"] }], now)).not.toContain(" ago");
  });
});
