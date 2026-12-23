/**
 * changeset_overlaps keeps its answer within the size budget (#2540): the default lists the plans
 * that meet something and counts the rest, with the calls that list them; a page of overlaps is as
 * long as the compact budget allows, each with the exact call for the next; detail full lists every
 * plan. Through the real handler over a model in a temp folder.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetOverlapsHandler } from "../../../src/mcp/tools/changeset-analysis-tools.js";

const COMPACT_BUDGET = 15 * 1024;
const SHARED = 120;

let rootPath: string;

const text = (result: any): string => result.content[0].text;
const parse = (result: any): any => JSON.parse(text(result));

async function plan(name: string, elements: Array<{ name: string; description?: string }>, dependsOn?: string[]): Promise<void> {
  const created = await changesetCreateHandler({ name, description: `Plan ${name}`, ...(dependsOn ? { dependsOn } : {}), rootPath });
  expect(created.isError).toBeFalsy();
  const added = await modelAddHandler({
    elements: elements.map((e) => ({ layer: "business", type: "businessservice", ...e })),
    rootPath,
  });
  expect(added.isError).toBeFalsy();
  await changesetDeactivateHandler({ rootPath });
}

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-overlaps-size-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Overlaps Size Test Model", version: "0.1.0" });
  clearModelCache();
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("changeset_overlaps sizes its answer (#2540)", () => {
  it("lists the plans that overlap, counts the ones that do not and names the calls that list them", async () => {
    const shared = Array.from({ length: 3 }, (_, i) => `Shared ${i}`);
    await plan("meets-a", shared.map((name) => ({ name, description: "Text from A" })));
    await plan("meets-b", shared.map((name) => ({ name, description: "Text from B" })));
    for (let i = 0; i < 12; i++) await plan(`alone-${i}`, [{ name: `Alone ${i}` }]);

    const data = parse(await changesetOverlapsHandler({ rootPath }));
    expect(data.changesets.map((c: any) => c.name).sort()).toEqual(["meets-a", "meets-b"]);
    expect([...data.suggestedOrder].sort()).toEqual(["meets-a", "meets-b"]);
    expect(data.counts.total).toBeGreaterThan(0);
    expect(data.overlaps.length).toBe(data.counts.total);
    expect(data.plansNotListed).toMatchObject({ compared: 14, notListed: 12 });
    expect(data.plansNotListed.more).toContain('"detail":"full"');
    expect(data.plansNotListed.more).toContain("project_status");
    expect(data.plansNotListed.more).toContain("changeset_list");

    // detail full lists every compared plan, as the answer did before.
    const full = parse(await changesetOverlapsHandler({ detail: "full", rootPath }));
    expect(full.changesets).toHaveLength(14);
    expect(full.suggestedOrder).toHaveLength(14);
    expect(full.plansNotListed).toBeUndefined();
    expect(full.overlaps).toHaveLength(full.counts.total);
  });

  it("says plans that overlap nothing land in any order, when none overlap", async () => {
    for (let i = 0; i < 3; i++) await plan(`alone-${i}`, [{ name: `Alone ${i}` }]);
    const data = parse(await changesetOverlapsHandler({ rootPath }));
    expect(data.changesets).toEqual([]);
    expect(data.counts.total).toBe(0);
    expect(data.plansNotListed).toMatchObject({ compared: 3, notListed: 3 });
    expect(data.next).toContain("any order");
  });

  it("keeps a plan that depends on another in the list, though they stage different things", async () => {
    await plan("base-plan", [{ name: "Base" }]);
    await plan("builds-on-it", [{ name: "Built" }], ["base-plan"]);
    await plan("unrelated", [{ name: "Unrelated" }]);
    const data = parse(await changesetOverlapsHandler({ rootPath }));
    expect(data.changesets.map((c: any) => c.name).sort()).toEqual(["base-plan", "builds-on-it"]);
    expect(data.plansNotListed).toMatchObject({ compared: 3, notListed: 1 });
  });

  it("lists the plans a caller names, whatever they overlap", async () => {
    await plan("one", [{ name: "One" }]);
    await plan("two", [{ name: "Two" }]);
    const data = parse(await changesetOverlapsHandler({ changesets: ["one", "two"], rootPath }));
    expect(data.changesets.map((c: any) => c.name)).toEqual(["one", "two"]);
    expect(data.plansNotListed).toBeUndefined();
  });

  it("pages the overlaps by bytes, each page within the compact budget with the exact call for the next", async () => {
    const shared = Array.from({ length: SHARED }, (_, i) => `Shared service number ${i}`);
    await plan("page-a", shared.map((name) => ({ name, description: `${name} as plan A describes it, in a sentence of some length.` })));
    await plan("page-b", shared.map((name) => ({ name, description: `${name} as plan B describes it, in a sentence of some length.` })));

    const first = await changesetOverlapsHandler({ rootPath });
    const page = parse(first);
    expect(page.counts.total).toBe(SHARED);
    expect(Buffer.byteLength(text(first), "utf-8")).toBeLessThan(COMPACT_BUDGET);
    expect(page.page.returned).toBeLessThan(SHARED);
    expect(page.page.nextOffset).toBe(page.page.returned);
    expect(page.more).toContain(`changeset_overlaps ${JSON.stringify({ rootPath, offset: page.page.nextOffset })}`);

    // Reading on with the offset the answer names reaches every overlap once, each page within budget.
    const seen: string[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const result = await changesetOverlapsHandler({ rootPath, offset });
      expect(Buffer.byteLength(text(result), "utf-8")).toBeLessThan(COMPACT_BUDGET);
      const data = parse(result);
      expect(data.page.total).toBe(SHARED);
      seen.push(...data.overlaps.map((o: any) => `${o.id}|${o.reason}`));
      offset = data.page.nextOffset;
    }
    expect(seen).toHaveLength(SHARED);
    expect(new Set(seen).size).toBe(SHARED);

    // An explicit limit is taken as given.
    const limited = parse(await changesetOverlapsHandler({ rootPath, limit: SHARED }));
    expect(limited.overlaps).toHaveLength(SHARED);
    expect(limited.page.nextOffset).toBeUndefined();
    // detail full is one page of everything.
    expect(parse(await changesetOverlapsHandler({ rootPath, detail: "full" })).overlaps).toHaveLength(SHARED);
  });

  it("counts the plan pairs it leaves out, and says so when the plans around the overlaps take most of the budget", async () => {
    const PLANS = 60;
    for (let i = 0; i < PLANS; i++) {
      await plan(`crowd-${String(i).padStart(2, "0")}-${"x".repeat(60)}`, [
        { name: "Crowded service one", description: `Described by plan ${i}.` },
        { name: "Crowded service two", description: `Described by plan ${i}.` },
        { name: "Crowded service three", description: `Described by plan ${i}.` },
      ]);
    }
    const data = parse(await changesetOverlapsHandler({ rootPath }));
    expect(data.counts.total).toBeGreaterThan(1);
    // 60 plans that all conflict are n² pairs: 25 are listed, the rest counted, and the plan lists beside them are named as the cause.
    expect(data.page.returned).toBeGreaterThanOrEqual(1);
    expect(data.more).toContain("plans listed take");
    expect(data.pairs.length).toBeLessThan(data.counts.pairs);
    expect(data.pairsNotListed.total).toBe(data.counts.pairs);
    expect(data.pairsNotListed.more).toContain('"detail":"full"');
    expect(Buffer.byteLength(JSON.stringify(data), "utf-8")).toBeLessThan(COMPACT_BUDGET * 2);
    expect(data.page.nextOffset === undefined || data.more.includes("changeset_overlaps")).toBe(true);
  }, 60_000);
});
