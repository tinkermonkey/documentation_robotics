/**
 * Plans staged in a project's other checkouts (#1368) and the branch beside every checkout (#1422):
 * changeset_create warns when a sibling's plan looks like the same work, project_status lists the
 * siblings' plans, both say so when the farm can't tell, and a landing names its branch.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { landsOnSentence } from "../../../src/mcp/tools/central-viewer.js";
import { projectStatus, projectStatusList } from "../../../src/mcp/tools/project-status.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCommitPreviewHandler } from "../../../src/mcp/tools/changeset-commit.js";
import { siblingPlansWarning } from "../../../src/mcp/tools/sibling-plans.js";
import { matchSiblingPlans } from "../../../src/core/sibling-plans.js";
import { siblingPlanFields } from "../../../src/mcp/tools/sibling-plans.js";
import { withResultCheckout } from "../../../src/mcp/tool-registry.js";
import { jsonResult } from "../../../src/mcp/tools/shared.js";
import path from "node:path";
import { centralFarm, fakeFind, git, type CentralFarm } from "./central-farm-fixture.js";

let farm: CentralFarm;

beforeEach(async () => {
  clearModelCache();
  farm = await centralFarm("Sibling Plans Model");
});

afterEach(async () => {
  clearModelCache();
  await farm.cleanup();
});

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
    expect(result.siblingPlans).toHaveLength(1);
    expect(result.siblingPlans[0]).toMatchObject({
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

  it("lists a sibling's plan without a warning when nothing matches", async () => {
    await farm.register();
    const other = await farm.addWorktree("other");
    const mine = await farm.addWorktree("mine");
    await changesetCreateHandler({ name: "audit-export", intent: "Export the audit log.", rootPath: other });
    const result = created(await changesetCreateHandler({ name: "viewer-dark-mode", intent: "Dark theme.", rootPath: mine }));
    expect(result.siblingPlans.map((p: any) => p.name)).toEqual(["audit-export"]);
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

describe("siblingPlanFields: a short, deduplicated list (#1617)", () => {
  const plan = (checkout: string, id: string, purpose = "plan") => ({
    checkout,
    branch: null,
    path: `/farm/${checkout}`,
    id,
    name: `name-${id}`,
    purpose,
    active: false,
  });

  it("names a plan once with every checkout that holds it, leaves records out and pages the rest", () => {
    const plans = [
      ...Array.from({ length: 20 }, (_, i) => plan(`wt-${i}`, "changeset-advocates")),
      plan("wt-1", "changeset-extract-1", "verification"),
      ...Array.from({ length: 14 }, (_, i) => plan("wt-0", `changeset-other-${i}`)),
    ];
    const fields: any = siblingPlanFields({ status: "ok", plans, notes: [] }, []);
    expect(fields.siblingPlans).toHaveLength(10);
    const advocates = fields.siblingPlans.find((p: any) => p.id === "changeset-advocates");
    expect(advocates.checkouts).toHaveLength(20);
    expect(fields.siblingPlansPage).toMatchObject({ total: 15, returned: 10, recordsLeftOut: 1 });
    expect(fields.siblingPlansPage.more).toContain('list: "siblingPlans"');
  });

  it("keeps a record that matched this plan, and adds no page note when everything fits", () => {
    const record = plan("wt-1", "changeset-r", "verification");
    const fields: any = siblingPlanFields({ status: "ok", plans: [record, plan("wt-2", "changeset-p")], notes: [] }, [
      { plan: record, reasons: ["same name"] } as any,
    ]);
    expect(fields.siblingPlans.map((p: any) => p.id).sort()).toEqual(["changeset-p", "changeset-r"]);
    expect(fields.siblingPlansPage).toBeUndefined();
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
