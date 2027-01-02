/**
 * What a plan keeps of what was unstaged or rewritten in it is bounded, and a plan can have a long history and a long chain
 * of plans before it. Neither changes where its edits and links land (#2866). The model of `MovingElements`: thing and
 * other serve the buyer, and the shop realizes other.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as linkPlan from "../../../src/core/link-plan.js";
import { limitTombstonesForTests, StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { MovingElements } from "../../helpers/moving-elements.js";

const [THING, OTHER, THIRD, SPARE] = ["thing", "other", "third", "spare"].map((name) => `product.feature.${name}`);
const [BUYER, SELLER] = ["product.persona.buyer", "product.persona.seller"];
const KEPT = 3;

let w: MovingElements;
const link = (source: string, target: string) => w.ok("relationship_add", { source, predicate: "serves", target });
const rename = (id: string, newId: string) => w.ok("model_update", { id, newId });
const remove = (id: string) => w.ok("model_delete", { id, force: true });
const make = (name: string) => w.ok("model_add", { layer: "product", type: "feature", name, description: "made", attributes: { priority: "low", status: "planned" } });
const edit = (id: string, description: string) => w.ok("model_update", { id, description });
const edits = async (times: number) => { for (let n = 0; n < times; n++) await edit(THIRD, `edit ${n}`); };
const inBase = async (act: () => Promise<unknown>) => {
  await w.ok("changeset_create", { name: "since", description: "The base" });
  await act();
  await w.ok("changeset_commit", { changeset: "since" });
  await w.ok("changeset_activate", { changeset: "plan" });
};
const errorOf = (result: any): string => (result.isError ? JSON.parse(result.content[0].text).error : "");
const land = async () => errorOf(await w.call("changeset_commit", { changeset: "plan" })) || "landed";
const places = async () => Object.fromEntries(Object.entries(await w.places("base")).map(([id, { name }]) => [id.split(".").at(-1)!, name]).sort());
const tombstones = async () => {
  const storage = new StagedChangesetStorage(w.rootPath);
  return (await storage.list()).find(({ name }) => name === "plan")!.unstaged;
};

beforeEach(async () => {
  w = await MovingElements.create(0);
  await w.ok("changeset_create", { name: "plan", description: "The plan" });
});
afterEach(async () => {
  limitTombstonesForTests();
  await w.remove();
});

describe("a plan with more unstaged and rewritten changes than it keeps", () => {
  beforeEach(() => limitTombstonesForTests(KEPT));

  it("still knows an element it took from the base, and is refused where the base has deleted that", async () => {
    await remove(OTHER);
    await rename(THING, OTHER);
    await w.ok("changeset_unstage", { changeset: "plan", elementId: THING });
    await edits(KEPT + 2);
    await inBase(() => remove(THING));
    expect(await land()).toContain("the base no longer has it: landing would bring it back");
  });

  it("still knows it after a change of its name alone, which takes nothing", async () => {
    await remove(OTHER);
    await rename(THIRD, OTHER);
    await w.ok("changeset_unstage", { changeset: "plan", elementId: THIRD });
    await w.ok("model_update", { id: THIRD, name: "called otherwise" });
    await w.ok("changeset_unstage", { changeset: "plan", elementId: THIRD });
    for (let n = 0; n < 2 * KEPT; n++) await edit(THING, `edit ${n}`);
    await inBase(() => remove(THIRD));
    expect(await land()).toContain("the base no longer has it: landing would bring it back");
  });

  it("still knows an element it made, and lands it with its link", async () => {
    await make("extra");
    await link("product.feature.extra", SELLER);
    await remove(OTHER);
    await rename("product.feature.extra", OTHER);
    await edits(KEPT + 2);
    await rename(OTHER, SPARE);
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ spare: "extra", thing: "thing", third: "third" });
    expect([...(await w.linkIds("base"))]).toContain(`${SPARE} serves ${SELLER}`);
  });

  it("keeps no more than it reads of them, and lets those go once nothing staged names the element", async () => {
    await make("extra");
    await remove(OTHER);
    await rename("product.feature.extra", OTHER);
    await edits(4 * KEPT);
    const older = (await tombstones()).slice(0, -KEPT);
    expect(older.map(({ change }) => `${change.type} ${change.elementId}`).sort()).toEqual([`add product.feature.extra`, `delete ${OTHER}`]);
    await w.ok("changeset_unstage", { changeset: "plan", elementId: OTHER });
    await edits(4 * KEPT);
    expect(await tombstones()).toHaveLength(KEPT);
  });
});

it("works out each plan of a chain of dependent ones once for a read", async () => {
  const length = 7;
  for (let n = 1; n <= length; n++) {
    await w.ok("changeset_create", { name: `next-${n}`, description: "Builds on it", dependsOn: [n === 1 ? "plan" : `next-${n - 1}`] });
    await edit(THIRD, `edit ${n}`);
  }
  const model = await (await import("../../../src/core/model.js")).Model.load(w.rootPath);
  const last = (await new StagedChangesetStorage(w.rootPath).list()).find(({ name }) => name === `next-${length}`)!;
  const planLinks = spyOn(linkPlan, "planLinks");
  try {
    await model.getVirtualProjectionEngine().landingBase(model, last);
    expect(planLinks).toHaveBeenCalledTimes(length);
  } finally {
    planLinks.mockRestore();
  }
});

it("skips an add the base has made too, as before, once the plan is re-baselined", async () => {
  await make("spare");
  await link(SPARE, SELLER);
  await edit(THING, "the plan's");
  await inBase(() => make("spare"));
  await w.ok("changeset_update", { changeset: "plan", rebaseline: true });
  expect(await land()).toBe("landed");
  expect([...(await w.linkIds("base"))]).toEqual(expect.arrayContaining([`${SPARE} serves ${SELLER}`, `${THING} serves ${BUYER}`]));
});
