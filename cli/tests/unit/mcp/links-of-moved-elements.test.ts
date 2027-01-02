/**
 * Orders in which links of elements that moved were lost, came back or were refused with nothing to lose (#2866), where a
 * delete was unstaged after the move, the base moved the element too, or the plan has no record of its elements.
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

const swap = async (a: string, b: string, via = SPARE) => {
  await rename(a, via);
  await rename(b, a);
  await rename(via, b);
};
const seen = async () => [...(await w.notes("view"))].filter(([one]) => one.endsWith(SELLER)).sort();
const same = async (order: [string, string, string][]) => {
  expect(await land()).toBe("landed");
  expect(await rows()).toEqual(order);
};
const BUYER = "product.persona.buyer";

describe("unstaging the delete at the other end of the links a rename moved", () => {
  beforeEach(() => base(async () => { await link(THIRD, "t"); await link(OTHER, "o"); }));
  const there = async () => { await w.ok("model_delete", { id: SELLER }); await w.ok("changeset_unstage", { elementId: SELLER }); };

  it("leaves a swap's links where the swap put them", async () => {
    await swap(THIRD, OTHER);
    await there();
    expect(await seen()).toEqual([[`other serves ${SELLER}`, ["o"]], [`third serves ${SELLER}`, ["t"]]]);
    await same([[OTHER, SELLER, "t"], [THIRD, SELLER, "o"]]);
  });
  it("leaves the link of an element that took an id", async () => {
    await w.ok("model_delete", { id: OTHER });
    await rename(THIRD, OTHER);
    await there();
    await same([[OTHER, SELLER, "t"]]);
  });
});

it("a rename takes along a link whose other end's delete is unstaged after it", async () => {
  await base(() => link(THIRD, "x", OTHER));
  await w.ok("model_delete", { id: OTHER });
  await base(() => rename(THIRD, EXTRA));
  await rename(EXTRA, SPARE);
  await w.ok("changeset_unstage", { elementId: OTHER });
  await same([[SPARE, OTHER, "x"]]);
});

it("a link removed and asked for again lands, where the base has moved its element in between", async () => {
  await base(() => link(THIRD, "t"));
  await unlink(THIRD);
  await base(() => rename(THIRD, EXTRA));
  await link(EXTRA, "t");
  await same([[EXTRA, SELLER, "t"]]);
});

it("an edited element the base has moved can be deleted where it is now", async () => {
  await w.ok("model_update", { id: THIRD, description: "mine" });
  await base(() => rename(THIRD, EXTRA));
  await w.ok("model_delete", { id: EXTRA });
  expect(await land()).toBe("landed");
  expect(Object.keys(await w.places("base"))).not.toContain(EXTRA);
});

describe("a link the base names by stored ids", () => {
  it("is gone once the plan's removal lands, though the base has moved its element", async () => {
    await byId(THIRD, "t");
    await unlink(THIRD);
    await base(() => rename(THIRD, EXTRA));
    await same([]);
  });
  it("has the plan's properties, though the base has moved its element", async () => {
    await byId(THIRD, "t");
    await change(THIRD, "mine");
    await base(() => rename(THIRD, EXTRA));
    await same([[EXTRA, SELLER, "mine"]]);
  });
  it("is not changed along with the plan's change of the element that is gone, which the landing asks about", async () => {
    const all = async () => { await w.ok("changeset_deactivate"); await w.allById(); await w.ok("changeset_activate", { changeset: "plan" }); };
    const buyer = (note?: string) => ({ source: OTHER, predicate: "serves", target: BUYER, ...(note ? { properties: { note } } : {}) });
    const again = async (note: string) => { await w.ok("relationship_delete", buyer()); await w.ok("relationship_add", buyer(note)); };
    await all();
    await again("first");
    await base(async () => { await w.ok("model_delete", { id: OTHER }); await rename(THIRD, OTHER); });
    await base(() => w.ok("relationship_add", buyer("theirs")));
    await all();
    await again("last");
    const said = await land();
    for (const named of ['"other"', '"third" has that id now']) expect(said).toContain(named);
    await w.ok("changeset_unstage", { changeset: "plan", source: OTHER, target: BUYER });
    await again("last");
    expect((await w.notes("view")).get(`third serves ${BUYER}`)).toEqual(["last"]);
    expect(await land()).toBe("landed");
    expect((await w.notes("base")).get(`third serves ${BUYER}`)).toEqual(["last"]);
  });
});

it("a refusal doesn't say the base gave a link other properties when it only moved its element", async () => {
  await base(() => link(THIRD, "t"));
  await rename(THIRD, SPARE);
  await change(SPARE, "mine");
  await base(() => rename(THIRD, SPARE));
  const said = await land();
  if (said !== "landed") expect(said).not.toContain("given it other properties");
});

it("a plan without the records lands a swap and the swap back through a freed id", async () => {
  await w.ok("model_update", { id: OTHER, newId: EXTRA });
  await w.forgetElements();
  await swap(THING, EXTRA, OTHER);
  await swap(EXTRA, THING, OTHER);
  expect(await land()).toBe("landed");
  const at = await w.places("base");
  expect([at[THING]?.who, at[EXTRA]?.who]).toEqual(["thing", "other"]);
});

it("a link the plan changed is kept when it deletes the element that has its element's old id", async () => {
  await base(() => link(THIRD, "t"));
  await change(THIRD, "mine");
  await base(() => swap(THIRD, OTHER));
  await w.ok("model_delete", { id: THIRD });
  expect(await seen()).toEqual([[`third serves ${SELLER}`, ["mine"]]]);
  await same([[OTHER, SELLER, "mine"]]);
});

describe("in a plan an older version has written to", () => {
  const at = (name: string) => `product.feature.${name}`;
  const moves = async (...pairs: string[][]) => {
    for (const [from, to] of pairs) await rename(at(from), at(to));
  };
  const start = async () => {
    await base(async () => { await link(THIRD, "t"); await link(OTHER, "o"); });
  };
  /** What the view shows of the seller's links, and the landing leaves, by element. */
  const lands = async () => {
    const sellers = async (of: "view" | "base") => Object.fromEntries([...(await w.notes(of))].filter(([name]) => name.endsWith(SELLER)).map(([name, notes]) => [name.split(" ")[0], notes.join()]));
    const shown = await sellers("view");
    await w.ok("changeset_commit", { changeset: "plan" });
    expect(await sellers("base")).toEqual(shown);
    return shown;
  };

  it("a link edited on an element whose id another took is that element's", async () => {
    await start();
    await moves(["third", "spare"], ["other", "third"]);
    await w.forgetElements();
    await unlink(THIRD);
    await link(THIRD, "new");
    expect(await lands()).toEqual({ third: "t", other: "new" });
  });

  it("a rename after a rotation takes along the element's own links", async () => {
    await start();
    await moves(["other", "spare"], ["third", "other"], ["thing", "third"]);
    await w.forgetElements();
    await w.ok("model_delete", { id: SPARE, force: true });
    await moves(["other", "thing"]);
    expect(await lands()).toEqual({ third: "t" });
  });

  it("a swap in which one was edited keeps both elements' links", async () => {
    await start();
    await moves(["thing", "extra"], ["third", "thing"], ["extra", "third"]);
    await w.ok("model_update", { id: THIRD, description: "Edited" });
    await w.forgetElements();
    expect(await lands()).toEqual({ third: "t", other: "o" });
  });

  it("one the plan makes at another's id gets none of the other's links", async () => {
    await start();
    await w.ok("model_delete", { id: THIRD, force: true });
    await w.ok("model_add", { layer: "product", type: "feature", name: "third", description: "New", attributes: { priority: "low", status: "planned", size: "xl" } });
    await w.ok("model_update", { id: THIRD, name: "fresh" });
    await moves(["other", "spare"], ["third", "other"], ["spare", "third"]);
    await w.forgetElements();
    expect(await lands()).toEqual({ other: "o" });
  });
});
