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

  it("comes back to the element replaced once the change that gave its id away is unstaged", async () => {
    await take(OTHER, THING);
    await w.ok("changeset_unstage", { changeset: "plan", elementId: THING });
    expect(await at(`${THING}::serves::${BUYER}`)).toEqual([]);
    expect(await w.links("base")).toContain(`thing serves ${BUYER}`);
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
      // The base has no such link: only the plan's value is one.
      expect(said).toContain(`the plan "${THING} serves ${SELLER}"`);
    }
  });

  it("leaves the link of an element the base put at the id, where the plan removed the same one of the element before it", async () => {
    await w.ok("relationship_delete", { source: THING, predicate: "serves", target: BUYER });
    await base(() => take(OTHER, THING));
    expect((await land()).isError).toBeFalsy();
    expect(await w.links("base")).toEqual(new Set([`other serves ${BUYER}`, `${SHOP} realizes other`]));
  });

  it("moves a link the base made along with its element", async () => {
    await take(THIRD, THING);
    await base(() => w.ok("relationship_add", { source: THIRD, predicate: "serves", target: SELLER }));
    expect((await land()).isError).toBeFalsy();
    expect(await w.links("base")).toEqual(new Set([`third serves ${SELLER}`, `other serves ${BUYER}`, `${SHOP} realizes other`]));
  });

  it("doesn't bring back a link the base removed from an element the plan renames", async () => {
    await w.ok("model_update", { id: OTHER, newId: SPARE });
    await base(() => w.ok("relationship_delete", { source: OTHER, predicate: "serves", target: BUYER }));
    expect((await land()).isError).toBeFalsy();
    expect(await w.links("base")).toEqual(new Set([`thing serves ${BUYER}`, `${SHOP} realizes other`]));
  });

  it("refuses an edit of an element the base renamed, and says where it is", async () => {
    await w.ok("model_update", { id: THING, description: "the plan's" });
    await base(() => w.ok("model_update", { id: THING, newId: SPARE }));
    expect(await refusal()).toContain(`the base has moved it to ${SPARE}`);
  });

  it.each([
    ["other to its free id first", [[SPARE, OTHER], [THING, SPARE], [OTHER, THING]]],
    ["thing first", [[THING, OTHER], [SPARE, THING], [OTHER, SPARE]]],
  ])("refuses to land an element twice when both renamed it and the plan swaps the two, %s", async (_, moves) => {
    await w.ok("model_update", { id: OTHER, newId: SPARE });
    await base(() => take(OTHER, THING));
    for (const [id, newId] of moves) await w.call("model_update", { id, newId });
    expect(await refusal()).toContain('"other"');
  });

  it("refuses to leave a renamed element at its old id as well", async () => {
    await w.ok("model_update", { id: OTHER, newId: SPARE });
    await w.ok("changeset_unstage", { changeset: "plan", elementId: OTHER });
    expect(await refusal()).toContain(`no change of it takes it from ${OTHER}, so it would be there twice`);
  });

  it("leaves the link of a deleted element with it when the element at the other end is renamed", async () => {
    await w.ok("model_delete", { id: OTHER });
    await base(() => w.ok("relationship_add", { source: OTHER, predicate: "depends-on", target: THING }));
    await w.ok("model_update", { id: THING, newId: SPARE });
    expect((await land()).isError).toBeFalsy();
    expect(await w.links("base")).toEqual(new Set([`thing serves ${BUYER}`]));
  });

  it("refuses a staged link to an element the plan deletes", async () => {
    await w.ok("relationship_add", { source: THIRD, predicate: "depends-on", target: THING });
    const storage = new StagedChangesetStorage(w.rootPath);
    const link = (await links())[0];
    await w.ok("relationship_delete", { source: THIRD, predicate: "depends-on", target: THING });
    await w.ok("model_delete", { id: THING });
    const older = await plan();
    older.changes.push({ ...link, sequenceNumber: 90 } as StagedChange);
    await storage.save(older);
    clearModelCache();
    expect(await refusal()).toContain(`nothing is left at ${THING}`);
  });

  describe("with properties", () => {
    const LINK = { source: THIRD, predicate: "serves", target: SELLER };
    const add = (note: string) => w.ok("relationship_add", { ...LINK, properties: { note } });
    const notes = async () => {
      clearModelCache();
      return (await Model.load(w.rootPath)).getBaseRelationships().filter((r) => r.target === SELLER).map((r) => [r.source, r.properties?.note]);
    };
    const again = async (note: string) => {
      await base(() => w.ok("relationship_delete", LINK));
      await base(() => add(note));
    };
    beforeEach(() => base(() => add("old")));

    it("changes them by a delete and an add, and takes both back in one call", async () => {
      await w.ok("relationship_delete", LINK);
      await add("new");
      expect((await links()).map((c) => c.type)).toEqual(["relationship-delete", "relationship-add"]);
      await w.ok("changeset_unstage", { changeset: "plan", ...LINK });
      expect(await links()).toEqual([]);
      await w.ok("relationship_delete", LINK);
      await add("new");
      expect((await land()).isError).toBeFalsy();
      expect(await notes()).toEqual([[THIRD, "new"]]);
    });

    it("says so when the base has added the link with others", async () => {
      const [mine, theirs] = ["mine", "theirs"].map((note) => ({ source: OTHER, predicate: "serves", target: SELLER, properties: { note } }));
      await w.ok("relationship_add", mine);
      await base(() => w.ok("relationship_add", theirs));
      const result = await land();
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("others than the plan's");
      expect(await notes()).toContainEqual([OTHER, "theirs"]);
    });

    it("restores the link when they are the same", async () => {
      await w.ok("relationship_delete", LINK);
      await add("old");
      expect(await links()).toEqual([]);
    });

    it("carries changed ones with a rename", async () => {
      await w.ok("relationship_delete", LINK);
      await add("new");
      await w.ok("model_update", { id: THIRD, newId: SPARE });
      expect((await land()).isError).toBeFalsy();
      expect(await notes()).toEqual([[SPARE, "new"]]);
    });

    it("keeps the ones the base gave it since in a rename", async () => {
      await w.ok("model_update", { id: THIRD, newId: SPARE });
      await again("newer");
      expect((await land()).isError).toBeFalsy();
      expect(await notes()).toEqual([[SPARE, "newer"]]);
    });

    it("refuses a removal that would drop the ones the base gave it since", async () => {
      await w.ok("relationship_delete", LINK);
      await again("newest");
      expect(await refusal()).toContain("the plan removes the link serves");
      expect(await notes()).toEqual([[THIRD, "newest"]]);
    });
  });

  it("refuses a link whose element another replaced under its id and its name", async () => {
    await w.ok("relationship_add", { source: THIRD, predicate: "serves", target: SELLER });
    await base(async () => {
      await w.ok("model_delete", { id: THIRD });
      await w.ok("model_update", { id: OTHER, newId: THIRD, name: "third" });
    });
    expect(await refusal()).toContain("would be that of another element");
  });

  describe("on an element made again under its id and name", () => {
    const EXTRA = "product.feature.extra";
    const feature = (description: string, name = "extra") =>
      w.ok("model_add", { layer: "product", type: "feature", name, description, attributes: { priority: "high", status: "planned", size: "xl" } });
    const link = () => w.ok("relationship_add", { source: EXTRA, predicate: "serves", target: SELLER });
    const lands = async () => {
      expect((await land()).isError).toBeFalsy();
      clearModelCache();
      expect((await Model.load(w.rootPath)).getBaseRelationships().some((r) => r.source === EXTRA && r.target === SELLER)).toBe(true);
    };

    it("lands when the plan stages the element again", async () => {
      await feature("first");
      await link();
      await w.ok("changeset_unstage", { changeset: "plan", elementId: EXTRA, keepRelationships: true });
      await feature("again");
      await lands();
    });

    /** Another plan has staged the element before this one does. */
    const elsewhere = async () => {
      await w.ok("changeset_deactivate");
      await w.ok("changeset_create", { name: "built", description: "Makes it too" });
      await feature("built");
      await w.ok("changeset_activate", { changeset: "plan" });
    };
    const built = async () => {
      await w.ok("changeset_commit", { changeset: "built" });
      await w.ok("changeset_activate", { changeset: "plan" });
    };

    it("lands when another plan landed the element first", async () => {
      await elsewhere();
      await feature("planned");
      await link();
      expect(((await links())[0].madeOn as any).source).toMatchObject({ name: "extra", added: true });
      expect(((await links())[0].madeOn as any).target).not.toHaveProperty("added");
      await built();
      await w.ok("changeset_unstage", { changeset: "plan", elementId: EXTRA, keepRelationships: true });
      await lands();
    });

    it("lands in a plan that depends on the one that makes it", async () => {
      await elsewhere();
      await feature("planned");
      await w.ok("changeset_create", { name: "next", description: "Builds on it", dependsOn: ["plan"] });
      await link();
      await built();
      expect((await land()).isError).toBeFalsy();
      expect((await w.call("changeset_commit", { changeset: "next" })).isError).toBeFalsy();
      clearModelCache();
      expect((await Model.load(w.rootPath)).getBaseRelationships().some((r) => r.source === EXTRA && r.target === SELLER)).toBe(true);
    });

    it("lands the rest after the part with the element was skipped", async () => {
      await elsewhere();
      await feature("planned");
      await feature("planned", "user");
      await w.ok("relationship_add", { source: "product.feature.user", predicate: "depends-on", target: EXTRA });
      await built();
      expect((await land({ ids: [EXTRA], crossing: "leave" })).isError).toBeFalsy();
      await w.ok("changeset_activate", { changeset: "plan" });
      expect(await links()).toHaveLength(1);
      expect((await land()).isError).toBeFalsy();
      clearModelCache();
      expect((await Model.load(w.rootPath)).getBaseRelationships().some((r) => r.source === "product.feature.user" && r.target === EXTRA)).toBe(true);
    });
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

  it("moves a link the base made by stored id along with the element the plan renames", async () => {
    await w.ok("model_update", { id: OTHER, newId: SPARE });
    await base(async () => {
      const model = await Model.load(w.rootPath);
      await w.ok("changeset_deactivate");
      model.relationships.add({ source: model.getElementById(OTHER)!.id, predicate: "serves", target: SELLER, layer: "product", category: "structural" });
      await model.saveRelationships();
      clearModelCache();
      await w.ok("model_update", { id: THIRD, description: "base-third-1" });
    });
    expect((await land()).isError).toBeFalsy();
    expect(await w.links("base")).toContain(`other serves ${SELLER}`);
  });

  it("lands a part that gives an id to one element and then to another", async () => {
    await take(OTHER, THING);
    await take(THIRD, THING);
    expect((await land({ ids: [THING], crossing: "include" })).isError).toBeFalsy();
    expect([...(await w.links("base"))].some((link) => link.startsWith("third"))).toBe(false);
  });

  it("asks which element a link with no record is on once the base has given its id to another", async () => {
    await w.ok("relationship_add", { source: THING, predicate: "serves", target: SELLER });
    const storage = new StagedChangesetStorage(w.rootPath);
    const older = await plan();
    for (const change of older.changes) delete change.madeOn;
    await storage.save(older);
    await base(() => take(THIRD, THING));
    const refused = await land();
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain(`The base has given ${THING} to another element since the plan was made`);
    expect(refused.content[0].text).toContain('\\"third\\"');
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
