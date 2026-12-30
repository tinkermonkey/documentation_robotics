/**
 * A staged link records the elements at its ends, and lands between them or is refused, naming them (#2866).
 * The model of `MovingElements`: thing and other serve the buyer, and the shop realizes other.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { StagedChange } from "../../../src/core/changeset.js";
import { Model } from "../../../src/core/model.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { MovingElements } from "../../helpers/moving-elements.js";

const [THING, OTHER, THIRD, SPARE] = ["thing", "other", "third", "spare"].map((name) => `product.feature.${name}`);
const [BUYER, SELLER] = ["product.persona.buyer", "product.persona.seller"];
const SHOP = "application.applicationservice.shop";

let w: MovingElements;
beforeEach(async () => {
  w = await MovingElements.create(0);
  await w.ok("changeset_create", { name: "plan", description: "The plan" });
});
afterEach(() => w.remove());

const plan = async () => (await new StagedChangesetStorage(w.rootPath).list()).find((c) => c.name === "plan")!;
const links = async () => ((await plan()).changes as StagedChange[]).filter((c) => c.type.startsWith("relationship-"));
const at = async (key: string) => (await links()).filter((c) => c.elementId === key).map((c) => [c.type, (c.madeOn as any)?.source?.name]);
const take = async (from: string, to: string) => {
  await w.ok("model_delete", { id: to });
  await w.ok("model_update", { id: from, newId: to });
};
/** What the base does while the plan is staged. */
const base = async (change: () => Promise<unknown>) => {
  await w.ok("changeset_deactivate");
  const name = `base-${++w.clock}`;
  await w.ok("changeset_create", { name, description: "The base" });
  await change();
  if ((await new StagedChangesetStorage(w.rootPath).list()).some((c) => c.name === name && c.changes.length > 0)) await w.ok("changeset_commit", { changeset: name });
  await w.ok("changeset_activate", { changeset: "plan" });
};
const land = (args: Record<string, unknown> = {}) => w.call("changeset_commit", { changeset: "plan", ...args });
const refusal = async (args: Record<string, unknown> = {}): Promise<string> => {
  const before = await w.links("base");
  const result = await land(args);
  expect(result.isError).toBe(true);
  expect(await w.links("base")).toEqual(before);
  return JSON.parse(result.content[0].text).error;
};

describe("a staged link says which elements it was made on", () => {
  it("records the id and name of each end, and the path of one the plan moves", async () => {
    await w.ok("relationship_add", { source: THIRD, predicate: "serves", target: SELLER });
    const [link] = await links();
    expect(link.madeOn).toEqual({ source: { id: expect.any(String), name: "third" }, target: { id: expect.any(String), name: "seller" } });
    await w.ok("model_update", { id: THIRD, newId: SPARE });
    const [moved] = await links();
    expect(moved.elementId).toBe(`${SPARE}::serves::${SELLER}`);
    expect((moved.madeOn as any).source).toMatchObject({ id: (link.madeOn as any).source.id, path: THIRD });
  });

  it("keeps the removal of one element's link and the same link of the one that takes its id", async () => {
    await take(OTHER, THING);
    expect(await at(`${THING}::serves::${BUYER}`)).toEqual([["relationship-delete", "thing"], ["relationship-add", "other"]]);

    // Taking the new one back leaves the removal; putting it back is a link of its own, not the old one restored.
    await w.ok("relationship_delete", { source: THING, predicate: "serves", target: BUYER });
    expect(await at(`${THING}::serves::${BUYER}`)).toEqual([["relationship-delete", "thing"]]);
    await w.ok("relationship_add", { source: THING, predicate: "serves", target: BUYER });
    expect(await at(`${THING}::serves::${BUYER}`)).toEqual([["relationship-delete", "thing"], ["relationship-add", "other"]]);

    expect((await land()).isError).toBeFalsy();
    expect(await w.links("base")).toEqual(new Set([`other serves ${BUYER}`, `${SHOP} realizes other`]));
  });

  it("puts a removed link back for the element it was removed from", async () => {
    await w.ok("relationship_delete", { source: THING, predicate: "serves", target: BUYER });
    await w.ok("relationship_add", { source: THING, predicate: "serves", target: BUYER });
    expect(await links()).toEqual([]);
  });

  it("goes with the change that gave its element the id, when that is unstaged", async () => {
    await take(OTHER, THING);
    await w.ok("changeset_unstage", { changeset: "plan", elementId: THING });
    // The element it replaced is back with the link its delete had taken away.
    expect(await at(`${THING}::serves::${BUYER}`)).toEqual([]);
    expect((await land()).isError).toBeFalsy();
    expect(await w.links("base")).toContain(`thing serves ${BUYER}`);
  });

  it("deletes an element that took an id with its own link", async () => {
    await take(OTHER, THING);
    await w.ok("model_delete", { id: THING });
    expect((await land()).isError).toBeFalsy();
    expect(await w.links("base")).toEqual(new Set());
  });
});

describe("a landing puts a link between its own elements, or names them", () => {
  it("refuses a link the plan added to an element whose id the base gave to another", async () => {
    await w.ok("relationship_add", { source: THING, predicate: "serves", target: SELLER });
    await base(() => take(THIRD, THING));
    for (const onConflict of ["refuse", "keep-base"]) {
      const said = await refusal({ onConflict });
      expect(said).toContain('"thing"');
      expect(said).toContain('"third"');
    }
  });

  it("refuses the removal of a link of an element whose id the base gave to another with the same link", async () => {
    await w.ok("relationship_delete", { source: THING, predicate: "serves", target: BUYER });
    await base(() => take(OTHER, THING));
    const said = await refusal();
    expect(said).toContain('"thing"');
    expect(said).toContain('"other"');
  });

  it("refuses to leave a link the base made on an element the plan moves", async () => {
    await take(THIRD, THING);
    await base(() => w.ok("relationship_add", { source: THIRD, predicate: "serves", target: SELLER }));
    expect(await refusal()).toContain('"third"');
  });

  it("refuses to bring back a link a rename carries and the base removed", async () => {
    await w.ok("model_update", { id: OTHER, newId: SPARE });
    await base(() => w.ok("relationship_delete", { source: OTHER, predicate: "serves", target: BUYER }));
    expect(await refusal()).toContain("the base has removed it since");
  });

  it("refuses an edit of an element the base renamed, and says where it is", async () => {
    await w.ok("model_update", { id: THING, description: "the plan's" });
    await base(() => w.ok("model_update", { id: THING, newId: SPARE }));
    expect(await refusal()).toContain(`the base has moved it to ${SPARE}`);
  });

  it("refuses to land an element twice when the base moved it too", async () => {
    await take(OTHER, THIRD);
    await base(() => take(OTHER, THING));
    await refusal();
  });

  it("lands links the base has already, and a delete over a link the base added", async () => {
    await w.ok("relationship_add", { source: THIRD, predicate: "serves", target: SELLER });
    await w.ok("model_delete", { id: THING });
    await base(async () => {
      await w.ok("relationship_add", { source: THIRD, predicate: "serves", target: SELLER });
      await w.ok("relationship_add", { source: THING, predicate: "serves", target: SELLER });
    });
    expect((await land()).isError).toBeFalsy();
    expect(await w.links("base")).toEqual(new Set([`third serves ${SELLER}`, `other serves ${BUYER}`, `${SHOP} realizes other`]));
  });

  it("refuses to leave an element at two ids when half of a swap is unstaged", async () => {
    await w.ok("model_update", { id: THING, newId: SPARE });
    await w.ok("model_update", { id: OTHER, newId: THING });
    await w.ok("model_update", { id: SPARE, newId: OTHER });
    await w.ok("changeset_unstage", { changeset: "plan", elementId: THING });
    expect(await refusal()).toContain("it would be there twice");
  });

  it("refuses what is left when two of three elements turned round are unstaged", async () => {
    for (const [from, to] of [[THING, SPARE], [THIRD, THING], [OTHER, THIRD], [SPARE, OTHER]]) await w.ok("model_update", { id: from, newId: to });
    await w.ok("changeset_unstage", { changeset: "plan", ids: [OTHER, THIRD] });
    expect(await refusal()).toContain("it would be there twice");
  });

  it("refuses to drop the base's edit to an element both renamed, which the plan then deletes there", async () => {
    await w.ok("model_update", { id: OTHER, newId: SPARE });
    await base(async () => {
      await take(OTHER, THING);
      await w.ok("model_update", { id: THING, description: "base-other-1" });
    });
    await take(SPARE, THING);
    expect(await refusal()).toContain('the plan deletes "other" (product.feature.other), and the base has moved it to product.feature.thing');
    expect((await w.places("base"))[THING].description).toBe("base-other-1");
  });

  it("refuses to delete a link the base made by stored id on an element the plan renames", async () => {
    await w.ok("model_update", { id: OTHER, newId: SPARE });
    await base(async () => {
      const model = await Model.load(w.rootPath);
      await w.ok("changeset_deactivate");
      model.relationships.add({ source: model.getElementById(OTHER)!.id, predicate: "serves", target: SELLER, layer: "product", category: "structural" });
      await model.saveRelationships();
      clearModelCache();
      await w.ok("model_update", { id: THIRD, description: "base-third-1" });
    });
    expect(await refusal()).toContain('"other"');
  });

  it("lands a part that gives an id to one element and then to another", async () => {
    await take(OTHER, THING);
    await take(THIRD, THING);
    expect((await land({ ids: [THING], crossing: "include" })).isError).toBeFalsy();
    expect([...(await w.links("base"))].some((link) => link.startsWith("third"))).toBe(false);
  });

  it("lands a link with no record by its ids, as before", async () => {
    await w.ok("relationship_add", { source: THING, predicate: "serves", target: SELLER });
    const storage = new StagedChangesetStorage(w.rootPath);
    const older = await plan();
    for (const change of older.changes) delete change.madeOn;
    await storage.save(older);
    await base(() => take(THIRD, THING));
    expect((await land()).isError).toBeFalsy();
    expect(await w.links("base")).toContain(`third serves ${SELLER}`);
  });

  it("asks for the element a link was made on when a part leaves out the change that gives it the id", async () => {
    await take(OTHER, THING);
    await w.ok("model_update", { id: THIRD, description: "the plan's" });
    await w.ok("relationship_add", { source: THIRD, predicate: "depends-on", target: THING });
    const result = await land({ ids: [THIRD] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(THING);
    expect((await land({ ids: [THIRD], crossing: "include" })).isError).toBeFalsy();
    expect(await w.links("base")).toContain("third depends-on other");
  });
});
