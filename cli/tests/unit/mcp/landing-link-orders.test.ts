/**
 * Orders of a plan's and the base's changes in which a landing lost a link or its properties, put them on another
 * element, or was refused with nothing to lose (#2866), each found in a review. The generated orders of
 * landing-keeps-base-values cover their kinds; these are the shortest of each.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { MovingElements } from "../../helpers/moving-elements.js";

const [THING, OTHER, THIRD, SPARE, EXTRA] = ["thing", "other", "third", "spare", "extra"].map((name) => `product.feature.${name}`);
const SELLER = "product.persona.seller";

let w: MovingElements;
let clock = 0;
beforeEach(async () => {
  w = await MovingElements.create(0);
  await w.ok("changeset_create", { name: "plan", description: "The plan" });
});
afterEach(() => w.remove());

const link = (source: string, note?: string, target = SELLER) =>
  w.ok("relationship_add", { source, predicate: target === SELLER ? "serves" : "depends-on", target, ...(note ? { properties: { note } } : {}) });
const unlink = (source: string) => w.ok("relationship_delete", { source, predicate: "serves", target: SELLER });
const change = async (source: string, note: string) => {
  await unlink(source);
  await link(source, note);
};
const rename = (id: string, newId: string, name?: string) => w.ok("model_update", { id, newId, ...(name ? { name } : {}) });
const make = (description: string) =>
  w.ok("model_add", { layer: "product", type: "feature", name: "extra", description, attributes: { priority: "low", status: "planned", size: "xl" } });
const base = async (does: () => Promise<unknown>, back = "plan") => {
  await w.ok("changeset_deactivate");
  const name = `base-${++clock}`;
  await w.ok("changeset_create", { name, description: "The base" });
  await does();
  await w.ok("changeset_commit", { changeset: name });
  await w.ok("changeset_activate", { changeset: back });
};
/** The seller's links and those between features, with their notes. */
const rows = async () => {
  clearModelCache();
  const model = await Model.load(w.rootPath);
  const path = new Map((await model.getBaseLayer("product"))!.listElements().map((e) => [e.id, e.path]));
  return model.getBaseRelationships().filter((r) => r.predicate !== "realizes").map((r) => [path.get(r.source) ?? r.source, path.get(r.target) ?? r.target, r.properties?.note ?? ""] as string[])
    .filter(([, target]) => target !== "product.persona.buyer").sort();
};
/** Writes a base link by the stored ids of its ends, as an older dr did. */
const byId = async (source: string, note: string) => {
  // Loaded with the plan active, the model would save the plan's links as the base's.
  await w.ok("changeset_deactivate");
  clearModelCache();
  const model = await Model.load(w.rootPath);
  const idOf = async (id: string) => (await model.getBaseLayer("product"))!.getElement(id)!.id;
  for (const row of model.getBaseRelationships().filter((r) => r.source === source && r.target === SELLER)) model.relationships.delete(row.source, row.target, row.predicate);
  model.relationships.add({ source: await idOf(source), predicate: "serves", target: await idOf(SELLER), layer: "product", category: "structural", properties: { note } });
  await model.saveRelationships();
  await model.saveManifest();
  clearModelCache();
  await w.ok("changeset_activate", { changeset: "plan" });
};
const land = async (args: Record<string, unknown> = {}) => {
  const before = await rows();
  const result = await w.call("changeset_commit", { changeset: "plan", ...args });
  const said = JSON.parse(result.content[0].text);
  if (result.isError) expect(await rows()).toEqual(before);
  return result.isError ? String(said.error) : "landed";
};

describe("a landing refuses, naming the link", () => {
  it.each([
    ["adds it, then renames its source", async () => { await link(THIRD, "mine"); await rename(THIRD, SPARE); }],
    ["renames its source, then adds it", async () => { await rename(THIRD, SPARE); await link(SPARE, "mine"); }],
    ["adds it with no properties", async () => { await link(THIRD); await rename(THIRD, SPARE); }],
    ["gives its source a taken id", async () => { await link(THIRD, "mine"); await w.ok("model_delete", { id: THING }); await rename(THIRD, THING); }],
  ])("one both add with other properties, when the plan %s", async (_, plans) => {
    await plans();
    await base(() => link(THIRD, "theirs"));
    expect(await land()).toContain('"third"');
  });

  it("one both add with other properties, when the plan renames its target", async () => {
    await link(THIRD, "mine", OTHER);
    await rename(OTHER, SPARE);
    await base(() => link(THIRD, "theirs", OTHER));
    expect(await land()).toContain('"other"');
  });

  it("one on an element the plan makes, when the base renamed another to that id", async () => {
    await make("the plan's");
    await link(EXTRA);
    await base(() => rename(OTHER, EXTRA));
    const said = await land();
    expect(said).toContain('"extra"');
    expect(said).toContain('"other"');
  });

  it("one a dependent plan made on an element that another has replaced since, under its id and name", async () => {
    await make("the plan's");
    await w.ok("changeset_create", { name: "next", description: "Builds on it", dependsOn: ["plan"] });
    await link(EXTRA);
    expect(await land()).toBe("landed");
    await base(async () => {
      await w.ok("model_delete", { id: EXTRA });
      await rename(OTHER, EXTRA, "extra");
    }, "next");
    expect(await land({ changeset: "next" })).toContain("would be that of another element");
  });
});

describe("a link on an element another plan can land first", () => {
  /** A plan that adds an element, one that builds on it and links it, and another that had it staged before and lands it first. */
  const landedFirst = async (then?: () => Promise<unknown>) => {
    await w.ok("changeset_create", { name: "first", description: "The other plan" });
    await make("the other's");
    await w.ok("changeset_activate", { changeset: "plan" });
    await make("the plan's");
    await w.ok("changeset_create", { name: "next", description: "Builds on it", dependsOn: ["plan"] });
    await link(EXTRA, "mine");
    await w.ok("changeset_deactivate");
    await w.ok("changeset_commit", { changeset: "first" });
    expect(await land()).toBe("landed");
    if (then) await base(then, "next");
    return land({ changeset: "next" });
  };

  it("lands on that one", async () => {
    expect(await landedFirst()).toBe("landed");
    expect(await rows()).toEqual([[EXTRA, SELLER, "mine"]]);
  });

  it("is refused once that one was edited, which a rename onto the id can't be told from", async () => {
    expect(await landedFirst(async () => {
      // Longer after it was made than two times of one call can be apart.
      await Bun.sleep(1100);
      await w.ok("model_update", { id: EXTRA, description: "edited" });
    })).toContain("would be that of another element");
  });

  it("is not marked as made by the plan where a changeset it depends on renames an element", async () => {
    await w.forgetIds();
    await rename(THIRD, SPARE);
    await w.ok("changeset_create", { name: "next", description: "Builds on it", dependsOn: ["plan"] });
    await link(SPARE, "mine");
    const next = await w.staged("next");
    expect(next.length).toBe(1);
    expect(next[0].madeOn?.source).toMatchObject({ name: "third" });
    expect(next[0].madeOn?.source).not.toHaveProperty("added");
  });
});

describe("a rename at an id where the plan's element is not the one shown", () => {
  it("is refused, naming both: the base gave the id to another", async () => {
    await rename(OTHER, SPARE);
    await base(() => rename(THING, SPARE));
    const result = await w.call("model_update", { id: SPARE, newId: EXTRA });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error).toMatch(/"other".*"thing"|"thing".*"other"/);
  });
});

describe("a link the base made", () => {
  it("goes with the element the plan deletes, beside the plan's own on the one it puts there", async () => {
    await w.ok("model_delete", { id: THIRD });
    await rename(OTHER, THIRD);
    await link(THIRD, "mine");
    await base(() => link(THIRD, "theirs"));
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([[THIRD, SELLER, "mine"]]);
  });

  it("follows its element where the plan swaps it with one that has the same link", async () => {
    await base(() => link(THIRD, "old"));
    await rename(THIRD, SPARE);
    await rename(THING, THIRD);
    await rename(SPARE, THING);
    await base(() => link(THING, "theirs"));
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([[THING, SELLER, "old"], [THIRD, SELLER, "theirs"]]);
  });

  it("follows its element with the properties the base gave it since the plan's rename", async () => {
    await base(() => link(THIRD, "old"));
    await rename(THIRD, SPARE);
    await base(() => change(THIRD, "newer"));
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([[SPARE, SELLER, "newer"]]);
  });
});

describe("a link of an element the plan moves back to its first id", () => {
  it("comes along when the base has moved the element away since", async () => {
    await link(THING, "theirs");
    await w.ok("changeset_commit", { changeset: "plan" });
    await w.ok("changeset_create", { name: "back", description: "There and back" });
    await rename(THING, SPARE);
    await base(() => rename(THING, SPARE), "back");
    await rename(SPARE, THING);
    expect(await land({ changeset: "back" })).toBe("landed");
    expect(await rows()).toEqual([[THING, SELLER, "theirs"]]);
  });
});

describe("a link the plan removes with an element it replaces", () => {
  it("stays with the element where the base has given it another id, and the plan's its own", async () => {
    await link(THING, "theirs");
    await w.ok("changeset_commit", { changeset: "plan" });
    await w.ok("changeset_create", { name: "take", description: "Gives the id away" });
    await w.ok("model_delete", { id: THING });
    await rename(THIRD, THING);
    await base(async () => {
      await rename(THING, SPARE);
      await rename(THIRD, THING);
    }, "take");
    const said = await land({ changeset: "take" });
    expect(said).toContain(`the base has moved the first to ${SPARE}`);
    await w.ok("changeset_unstage", { changeset: "take", ...JSON.parse(/changeset_unstage (\{.*?\]\})/.exec(said)![1]) });
    expect(await w.staged("take")).toEqual([]);
    expect(await rows()).toEqual([[SPARE, SELLER, "theirs"]]);
  });
});

describe("a part takes a move whole", () => {
  it("where the plan edited the element before it moved it", async () => {
    await w.ok("model_update", { id: THIRD, description: "the plan's" });
    await rename(THIRD, SPARE);
    expect(await land({ ids: [THIRD] })).toContain(SPARE);
    expect(await land({ ids: [THIRD], crossing: "include" })).toBe("landed");
    expect(Object.keys(await w.places("base"))).toContain(SPARE);
  });
});

describe("a part of a move onto an id the plan deletes and the base has emptied", () => {
  it("is refused with the other half's id", async () => {
    await w.ok("model_delete", { id: THING });
    await base(() => w.ok("model_delete", { id: THING }));
    await rename(OTHER, THING);
    expect(await land({ ids: [OTHER] })).toContain(THING);
    expect(await land({ ids: [OTHER], crossing: "include" })).toBe("landed");
    expect(await w.places("base")).toMatchObject({ [THING]: { who: "other" } });
  });
});

describe("a link the base names by stored id is the same link", () => {
  it("when both add it", async () => {
    await link(THIRD, "mine");
    await byId(THIRD, "theirs");
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([[THIRD, SELLER, "theirs"]]);
  });

  it.each([["removes it", undefined, []], ["gives it other properties", "new", [[THIRD, SELLER, "new"]]]] as const)("when the plan %s", async (_, note, left) => {
    await base(() => link(THIRD, "old"));
    await unlink(THIRD);
    if (note) await link(THIRD, note);
    await byId(THIRD, "old");
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual(left as unknown as string[][]);
  });

  it.each([["alone", undefined], ["in a list", true]])("when both add it and the plan removes it, %s", async (_, list) => {
    await link(THIRD, "mine");
    await byId(THIRD, "theirs");
    const removed = { source: THIRD, predicate: "serves", target: SELLER };
    await w.ok("relationship_delete", list ? { relationships: [removed] } : removed);
    expect([...(await w.notes("view")).keys()].filter((one) => one.endsWith(SELLER))).toEqual([]);
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([]);
  });

  it("when the plan swaps its element with another", async () => {
    await rename(THIRD, SPARE);
    await rename(OTHER, THIRD);
    await rename(SPARE, OTHER);
    await byId(OTHER, "theirs");
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([[THIRD, SELLER, "theirs"]]);
  });

  it("when the plan gives the id of its element to another", async () => {
    await w.ok("model_delete", { id: OTHER });
    await rename(THIRD, OTHER);
    await byId(OTHER, "theirs");
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([]);
  });
});

describe("a landing goes through", () => {
  it("when a slice landed the rename and the base changed the link's properties after it", async () => {
    await base(() => link(THIRD, "old"));
    await rename(THIRD, SPARE);
    await base(() => rename(THIRD, SPARE));
    await base(() => change(SPARE, "newer"));
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([[SPARE, SELLER, "newer"]]);
  });

  it("when both sides remove a link and the plan then makes it again with other properties", async () => {
    await base(() => link(THIRD, "old"));
    await unlink(THIRD);
    await base(() => unlink(THIRD));
    await link(THIRD, "new");
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([[THIRD, SELLER, "new"]]);
  });

  it.each([["", undefined, "landed"], [", unless the base changed them too", "newer", '"third"']])("with the properties the plan gave a link, when both sides swap its element and the plan then renames it again%s", async (_, note, said) => {
    const swap = async () => {
      await rename(THIRD, SPARE);
      await rename(OTHER, THIRD);
      await rename(SPARE, OTHER);
    };
    await base(() => link(THIRD, "old"));
    await change(THIRD, "new");
    await swap();
    await base(swap);
    if (note) await base(() => change(OTHER, note));
    await rename(OTHER, SPARE);
    expect(await land()).toContain(said);
    expect(await rows()).toEqual(note ? [[OTHER, SELLER, note]] : [[SPARE, SELLER, "new"]]);
  });

  it("when the plan swaps two linked elements, deletes one and renames the other back", async () => {
    await base(async () => {
      await link(THIRD, "third's");
      await link(OTHER, "other's");
    });
    await rename(THIRD, SPARE);
    await rename(OTHER, THIRD);
    await rename(SPARE, OTHER);
    await w.ok("model_delete", { id: OTHER });
    await rename(THIRD, OTHER);
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([[OTHER, SELLER, "other's"]]);
  });

  it("when both sides swap two elements and the plan then renames one again", async () => {
    const swap = async () => {
      await rename(THIRD, SPARE);
      await rename(THING, THIRD);
      await rename(SPARE, THING);
    };
    await base(() => link(THIRD, "old"));
    await swap();
    await base(swap);
    await rename(THING, SPARE);
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([[SPARE, SELLER, "old"]]);
  });

  it.each([
    ["renames its element", () => rename(THIRD, SPARE), [[SPARE, SELLER, "new"]]],
    ["removes the link", () => unlink(THIRD), []],
    ["changes it again", () => change(THIRD, "newest"), [[THIRD, SELLER, "newest"]]],
  ] as Array<[string, () => Promise<unknown>, string[][]]>)("when the base made the plan's change to a link as well, and the plan then %s", async (_, then, left) => {
    await base(() => link(THIRD, "old"));
    await change(THIRD, "new");
    await base(() => change(THIRD, "new"));
    await then();
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual(left);
  });
});

describe("a link the base removes stays removed", () => {
  it("when the plan renames its element, in a part and whole, and the base removed it", async () => {
    await base(() => link(THIRD, "old"));
    await rename(THIRD, SPARE);
    await w.ok("model_update", { id: OTHER, description: "the plan's" });
    await base(async () => { await rename(THIRD, SPARE); await unlink(SPARE); });
    expect(await land({ ids: [SPARE] })).toBe("landed");
    expect(await rows()).toEqual([]);
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([]);
  });

  it("when the plan had made the same move, and renames the element there and back before that", async () => {
    const take = async () => {
      await w.ok("model_delete", { id: THIRD });
      await rename(THING, THIRD);
    };
    const buyers = async () => [...(await w.notes("base")).keys()].filter((link) => link.endsWith("persona.buyer"));
    await take();
    await base(take);
    await rename(THIRD, SPARE);
    await rename(SPARE, THIRD);
    await base(() => w.ok("relationship_delete", { source: THIRD, predicate: "serves", target: "product.persona.buyer" }));
    expect((await w.staged("plan")).filter((change) => change.type === "relationship-add")).toEqual([]);
    expect(await buyers()).toEqual(["other serves product.persona.buyer"]);
    // Refused for the delete left of the first move, or landed: the link is not made again.
    await land();
    expect(await buyers()).toEqual(["other serves product.persona.buyer"]);
  });

  it("when another element had the id in between, with a link of its own, and is deleted there", async () => {
    await base(async () => {
      await link(THIRD, "old");
      await link(OTHER, "theirs");
    });
    await rename(THIRD, SPARE);
    await rename(OTHER, THIRD);
    await base(() => unlink(THIRD));
    await w.ok("model_delete", { id: THIRD });
    await rename(SPARE, THIRD);
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([]);
  });

  it("when the plan moves its element away and back, and the base removes it in between", async () => {
    await base(() => link(THIRD, "old"));
    await rename(THIRD, SPARE);
    await base(() => unlink(THIRD));
    await rename(SPARE, THIRD);
    expect(await w.staged("plan")).toEqual([]);
    expect(await rows()).toEqual([]);
  });
});

describe("a refusal about a link", () => {
  it("can be followed for a link both sides changed", async () => {
    await base(() => link(THIRD, "old"));
    await change(THIRD, "mine");
    await base(() => change(THIRD, "theirs"));
    expect(await land()).toContain("changeset_unstage takes one by source and target");
    await w.ok("changeset_unstage", { source: THIRD, target: SELLER, predicate: "serves" });
    await change(THIRD, "mine");
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([[THIRD, SELLER, "mine"]]);
  });

  it.each([["the base's", undefined, "theirs"], ["the plan's", "mine", "mine"]])("can be followed for one both made and the plan moved, to land %s", async (_, note, left) => {
    await link(THIRD, "mine");
    await w.ok("model_delete", { id: THING });
    await rename(THIRD, THING);
    await base(() => link(THIRD, "theirs"));
    expect(await land()).toContain("the base has made it with other properties");
    await w.ok("changeset_unstage", { source: THING, target: SELLER, predicate: "serves" });
    if (note) await change(THING, note);
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([[THING, SELLER, left]]);
  });

  it.each([["at one time", 1, true], ["one after another", 0, true], ["one after another", 0, false]])("can be followed where another plan has deleted the element whose id this one gives away: made %s, seed %i, an older plan %p", async (_, seed, older) => {
    await w.remove();
    w = await MovingElements.create(seed);
    await w.ok("changeset_create", { name: "plan", description: "The plan" });
    await w.ok("model_delete", { id: OTHER });
    await rename(THING, OTHER);
    if (older) await w.forgetElements();
    await base(() => w.ok("model_delete", { id: OTHER }));
    expect(await land({ onConflict: "keep-base" })).toContain('the base no longer has "other"');
    const said = await land();
    expect(said).toContain('the plan gives the id of "other" (product.feature.other) to "thing" (product.feature.thing), and the base no longer has "other"');
    expect(said).toContain("changeset_unstage the plan's changes to those ids, and stage again");
    await w.ok("changeset_unstage", { ids: [OTHER, THING] });
    await rename(THING, OTHER);
    expect(await land()).toBe("landed");
    expect(await w.places("base")).toMatchObject({ [OTHER]: { who: "thing" } });
  });
});

describe("a link to an element of another model", () => {
  const LOGIN = "@auth/product.feature.login";
  /** Writes the base's link by hand: relationship_add makes none to another model. */
  const elsewhere = async (source: string, note: string) => {
    await w.ok("changeset_deactivate");
    clearModelCache();
    const model = await Model.load(w.rootPath);
    model.relationships.delete(source, LOGIN, "depends-on");
    model.relationships.add({ source, predicate: "depends-on", target: LOGIN, layer: "product", category: "structural", properties: { note } });
    await model.saveRelationships();
    await model.saveManifest();
    clearModelCache();
    await w.ok("changeset_activate", { changeset: "plan" });
  };
  const swap = async () => {
    await rename(THIRD, EXTRA);
    await rename(THING, THIRD);
    await rename(EXTRA, THING);
  };

  it("goes along with the element the plan renames", async () => {
    await elsewhere(THIRD, "old");
    await rename(THIRD, SPARE);
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([[SPARE, LOGIN, "old"]]);
  });

  it.each<[string, () => Promise<unknown>, () => Promise<unknown>, string[][]]>([
    ["the base adds it where the plan renames", () => rename(THIRD, SPARE), () => elsewhere(THIRD, "theirs"), [[SPARE, LOGIN, "theirs"]]],
    ["the base adds it where the plan swaps", swap, () => elsewhere(THIRD, "theirs"), [[THING, LOGIN, "theirs"]]],
    ["the base changes one the plan moves along", async () => { await elsewhere(THIRD, "old"); await rename(THIRD, SPARE); }, () => elsewhere(THIRD, "newer"), [[SPARE, LOGIN, "newer"]]],
    ["the base moves one the plan removes", async () => { await elsewhere(THIRD, "old"); await w.ok("relationship_delete", { source: THIRD, predicate: "depends-on", target: LOGIN }); }, () => base(swap), []],
  ])("follows its element when %s", async (_, plan, theirs, left) => {
    await plan();
    await theirs();
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual(left);
  });
});

it("a link kept for an element added again under another spelling of its name lands on it", async () => {
  await make("First");
  await link(EXTRA, "mine");
  await w.ok("changeset_unstage", { elementId: EXTRA, keepRelationships: true });
  await w.ok("model_add", { layer: "product", type: "feature", name: "Extra", description: "Again", attributes: { priority: "low", status: "planned", size: "xl" } });
  expect(await land()).toBe("landed");
  expect(await rows()).toEqual([[EXTRA, SELLER, "mine"]]);
});

it("a part can't leave one half of a link that moves with it", async () => {
  await base(() => link(THIRD, "old"));
  await rename(THIRD, SPARE);
  for (const source of [SPARE, THIRD]) {
    expect(await land({ ids: [THIRD, SPARE], leaveStaged: [{ source, target: SELLER }] })).toContain("the plan moves that link along with an element of the part");
  }
  expect(await land({ ids: [THIRD, SPARE] })).toBe("landed");
  expect(await rows()).toEqual([[SPARE, SELLER, "old"]]);
});

it("unstaging the delete of an element that took an id brings back the first one's link, where the plan had made one over its removal", async () => {
  await base(async () => {
    await link(THIRD, "old");
    await link(OTHER, "other's");
  });
  await w.ok("model_delete", { id: THIRD });
  await unlink(OTHER);
  await rename(OTHER, THIRD);
  await link(THIRD, "mine");
  await w.ok("model_delete", { id: THIRD });
  await w.ok("changeset_unstage", { elementId: THIRD });
  expect(await land()).toBe("landed");
  expect((await rows()).filter(([source]) => source === THIRD)).toEqual([[THIRD, SELLER, "old"]]);
});

it("a delete at an id the element took removes the base's link there, written by stored ids", async () => {
  await w.ok("model_delete", { id: THIRD });
  await rename(OTHER, THIRD);
  await link(THIRD, "mine");
  await byId(THIRD, "theirs");
  await w.ok("model_delete", { id: THIRD });
  expect(await land()).toBe("landed");
  expect(await rows()).toEqual([]);
});

describe("a part that takes neither of two swapped elements", () => {
  const swapped = async () => {
    await base(() => link(THIRD, "third's"));
    await rename(THIRD, SPARE);
    await rename(OTHER, THIRD);
    await rename(SPARE, OTHER);
    await link(THING, "mine");
  };
  it.each<[string, Record<string, unknown>]>([["", {}], [", one half of it named in leaveStaged", { leaveStaged: [{ source: OTHER, target: SELLER }] }]])("leaves the link that moves with one%s", async (_, args) => {
    await swapped();
    expect(await land({ ids: [THING, SELLER], crossing: "leave", ...args })).toBe("landed");
    expect(await rows()).toEqual([[THING, SELLER, "mine"], [THIRD, SELLER, "third's"]]);
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([[OTHER, SELLER, "third's"], [THING, SELLER, "mine"]]);
  });
});

it("an element back at its id keeps what the base gave it while the plan had it elsewhere", async () => {
  await rename(OTHER, SPARE);
  await rename(THIRD, OTHER);
  await rename(SPARE, THIRD);
  await w.ok("changeset_unstage", { elementId: THIRD });
  await base(() => w.ok("model_update", { id: THIRD, description: "The base's" }));
  await w.ok("model_delete", { id: THIRD });
  await rename(OTHER, THIRD);
  await w.ok("model_update", { id: THIRD, attributePatch: { documentation: "The plan's" } });
  expect(await land({ ids: [THIRD] })).toBe("landed");
  clearModelCache();
  const third = (await (await Model.load(w.rootPath)).getBaseLayer("product"))!.getElement(THIRD)!;
  expect([third.description, third.attributes?.documentation]).toEqual(["The base's", "The plan's"]);
});

it.each([["as it was", "old"], ["with other properties", "mine"]])("a link the plan makes again %s, after the base moved its element and the plan took that one, is the plan's own", async (_, note) => {
  await base(() => link(THIRD, "old"));
  await rename(THIRD, SPARE);
  await base(() => rename(THIRD, EXTRA));
  await w.ok("model_delete", { id: SPARE });
  await rename(EXTRA, SPARE);
  await change(SPARE, note);
  expect(await land()).toBe("landed");
  expect(await rows()).toEqual([[SPARE, SELLER, note]]);
});

it.each([
  ["", THIRD, async () => {}],
  [", moved again by both", EXTRA, async () => {
    await base(() => rename(THIRD, EXTRA));
    await w.ok("model_delete", { id: SPARE });
    await rename(EXTRA, SPARE);
    // The removal went along with the element: there is no link to remove again.
    await expect(unlink(SPARE)).rejects.toThrow("No matching relationships found");
  }],
])("a link the plan makes again on an element it moved%s lands when the base has removed its own", async (_, at, moves) => {
  await base(() => link(THIRD, "old"));
  await rename(THIRD, SPARE);
  await unlink(SPARE);
  await moves();
  await base(() => unlink(at));
  await link(SPARE, "mine");
  expect(await land()).toBe("landed");
  expect(await rows()).toEqual([[SPARE, SELLER, "mine"]]);
});

it.each([[{}], [{ crossing: "leave" }]])("a part takes the link made on an element the base has moved to the same id itself (%j)", async (args) => {
  const take = async () => {
    await w.ok("model_delete", { id: THIRD });
    await rename(OTHER, THIRD);
  };
  await take();
  await w.ok("model_update", { id: THING, description: "the plan's" });
  await link(THING, "mine", THIRD);
  await base(take);
  expect(await land({ ids: [THING], ...args })).toBe("landed");
  expect(await rows()).toEqual([[THING, THIRD, "mine"]]);
});

it("unstaging a delete in an older version's plan leaves no link of the element that had taken the id", async () => {
  await base(() => link(THIRD, "old"));
  await w.ok("model_delete", { id: THIRD });
  await rename(OTHER, THIRD);
  await w.forgetElements();
  await w.ok("model_delete", { id: THIRD });
  await w.ok("changeset_unstage", { elementId: THIRD });
  await land();
  clearModelCache();
  const model = await Model.load(w.rootPath);
  const third = (await model.getBaseLayer("product"))!.getElement(THIRD)!;
  expect(model.getBaseRelationships().filter((r) => r.predicate === "realizes" && [THIRD, third.id].includes(r.target))).toEqual([]);
});

it.each([
  ["links", () => link(THIRD, "a"), THIRD],
  ["moves with its link", async () => { await base(() => link(THIRD, "a")); await rename(THIRD, EXTRA); }, EXTRA],
])("a link changed on an element moved by a dependent plan lands, where the plan before it %s it", async (_, first, at) => {
  await first();
  await w.ok("changeset_create", { name: "next", description: "The next", dependsOn: ["plan"] });
  await rename(at, SPARE);
  await change(SPARE, "mine");
  expect(await land()).toBe("landed");
  expect(await land({ changeset: "next" })).toBe("landed");
  expect(await rows()).toEqual([[SPARE, SELLER, "mine"]]);
});

it("a link made again on a moved element lands when the base moves its own away and back", async () => {
  await base(() => link(THIRD, "old"));
  await rename(THIRD, SPARE);
  await unlink(SPARE);
  await base(() => rename(THIRD, EXTRA));
  await link(SPARE, "mine");
  await base(() => rename(EXTRA, THIRD));
  expect(await land()).toBe("landed");
  expect(await rows()).toEqual([[SPARE, SELLER, "mine"]]);
});

it("a link's changed properties go along when the base has moved its element before the plan does", async () => {
  await base(() => link(THIRD, "old"));
  await change(THIRD, "mine");
  await base(() => rename(THIRD, EXTRA));
  await rename(EXTRA, SPARE);
  expect(await land()).toBe("landed");
  expect(await rows()).toEqual([[SPARE, SELLER, "mine"]]);
});

describe("in an older version's plan that gives an id to another element", () => {
  const older = async () => {
    await w.ok("model_delete", { id: THIRD });
    await rename(OTHER, THIRD);
    await w.forgetElements();
  };

  it("unstaging the delete of the element at a link's other end keeps the link", async () => {
    await base(async () => { await link(THIRD, "old", THING); await link(OTHER, "o", THING); });
    await older();
    await w.ok("model_delete", { id: THING });
    await w.ok("changeset_unstage", { elementId: THING });
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([[THIRD, THING, "o"]]);
  });
});

describe("the plan's own change of a link whose element the base has moved since", () => {
  const swapThird = () => base(async () => { await rename(THIRD, SPARE); await rename(OTHER, THIRD); await rename(SPARE, OTHER); });

  it.each<[string, () => Promise<unknown>, string, () => Promise<unknown>, string[]]>([
    ["renames the target, the base the source", () => base(() => rename(THIRD, EXTRA)), OTHER, () => rename(OTHER, SPARE), [EXTRA, SPARE, "mine"]],
    ["renames the source, the base the target", () => base(() => rename(OTHER, EXTRA)), OTHER, () => rename(THIRD, SPARE), [SPARE, EXTRA, "mine"]],
    ["renames the target, the base swaps the source", () => base(async () => { await rename(THIRD, SPARE); await rename(THING, THIRD); await rename(SPARE, THING); }), OTHER, () => rename(OTHER, SPARE), [THING, SPARE, "mine"]],
  ])("goes along once when the plan %s", async (_, theirs, target, mine, row) => {
    await base(() => link(THIRD, "old", target));
    await w.ok("relationship_delete", { source: THIRD, predicate: "depends-on", target });
    await link(THIRD, "mine", target);
    await theirs();
    await mine();
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([row]);
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ["renamed", () => base(() => rename(THIRD, EXTRA)), EXTRA],
    ["swapped", swapThird, OTHER],
  ])("goes with the element the plan deletes when the base has %s it", async (_, theirs, at) => {
    await base(() => link(THIRD, "old"));
    await change(THIRD, "mine");
    await theirs();
    await w.ok("model_delete", { id: at });
    expect(await land()).toBe("landed");
    expect(await rows()).toEqual([]);
  });

  it("goes with the element a dependent plan deletes when the plan before it has moved it", async () => {
    await base(() => link(THIRD, "old"));
    await w.ok("model_update", { id: THING, description: "The plan's" });
    await w.ok("changeset_create", { name: "next", description: "The next", dependsOn: ["plan"] });
    await change(THIRD, "mine");
    await w.ok("changeset_activate", { changeset: "plan" });
    await rename(THIRD, EXTRA);
    await w.ok("changeset_activate", { changeset: "next" });
    await w.ok("model_delete", { id: EXTRA });
    expect(await land()).toBe("landed");
    expect(await land({ changeset: "next" })).toBe("landed");
    expect(await rows()).toEqual([]);
  });
});

it.each([["by dotted ids", () => link(THIRD, "old")], ["by stored ids", () => byId(THIRD, "old")]])("a link the base names %s is there once the delete of its element is unstaged, though the plan had changed it", async (_, theirs) => {
  if (_ === "by dotted ids") await base(theirs);
  else await theirs();
  await change(THIRD, "mine");
  await w.ok("model_delete", { id: THIRD });
  await w.ok("changeset_unstage", { elementId: THIRD });
  expect(await land()).toBe("landed");
  expect(await rows()).toHaveLength(1);
  expect((await rows())[0][2]).toBe("old");
});

it.each([["dotted", false], ["stored", true]])("a link both sides changed alike is gone from the plan once it removes it, where the base names it by %s ids", async (_, stored) => {
  await (stored ? byId(THIRD, "old") : base(() => link(THIRD, "old")));
  await change(THIRD, "new");
  await base(() => change(THIRD, "new"));
  if (stored) await byId(THIRD, "new");
  await unlink(THIRD);
  expect([...(await w.notes("view")).keys()].filter((one) => one.endsWith(SELLER))).toEqual([]);
  expect(await land()).toBe("landed");
  expect(await rows()).toEqual([]);
});
