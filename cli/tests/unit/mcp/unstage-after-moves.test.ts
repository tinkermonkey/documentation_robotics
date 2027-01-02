/** Unstaging a delete in a plan that also moves elements: links come back where the moves leave them, and what was removed on purpose stays (#2866). */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { MovingElements } from "../../helpers/moving-elements.js";
const [THING, OTHER, THIRD, SPARE] = ["thing", "other", "third", "spare"].map((n) => `product.feature.${n}`);
const SELLER = "product.persona.seller";
let w: MovingElements;
const link = (source: string, note: string) => w.ok("relationship_add", { source, predicate: "serves", target: SELLER, properties: { note } });
const rename = (id: string, newId: string) => w.ok("model_update", { id, newId });
const del = (id: string) => w.ok("model_delete", { id, force: true });
const unstage = (elementId: string) => w.ok("changeset_unstage", { changeset: "plan", elementId });
const swap = async (a: string, b: string) => { await rename(a, SPARE); await rename(b, a); await rename(SPARE, b); };
const land = async () => { const r = await w.call("changeset_commit", { changeset: "plan" }); return r.isError ? JSON.parse(r.content[0].text).error : "landed"; };
const links = async () => Object.fromEntries([...(await w.notes("base"))].filter(([l]) => l.endsWith(SELLER)).map(([l, n]) => [l.split(" ")[0], n.join()]));
beforeEach(async () => {
  w = await MovingElements.create(0);
  await w.ok("changeset_create", { name: "b", description: "b" });
  await link(THIRD, "t"); await link(OTHER, "o");
  await w.ok("changeset_commit", { changeset: "b" });
  await w.ok("changeset_create", { name: "plan", description: "The plan" });
});
afterEach(() => w.remove());
it("swap, delete the seller, unstage it", async () => {
  await swap(THIRD, OTHER); await del(SELLER); await unstage(SELLER);
  expect(await land()).toBe("landed"); expect(await links()).toEqual({ third: "t", other: "o" });
});
it("swap, delete the seller, lands", async () => {
  await swap(THIRD, OTHER); await del(SELLER);
  expect(await land()).toBe("landed"); expect(await links()).toEqual({});
});
it("a removal made on purpose stays when the delete is unstaged", async () => {
  await w.ok("relationship_delete", { source: THIRD, predicate: "serves", target: SELLER }); await del(THIRD); await unstage(THIRD);
  expect(await land()).toBe("landed"); expect(await links()).toEqual({ other: "o" });
});
it("a link the plan made goes with its element", async () => {
  await link(THING, "p"); await del(THING); await unstage(THING);
  expect(await land()).toBe("landed"); expect(await links()).toEqual({ third: "t", other: "o" });
});
it("delete the seller, then swap, then unstage the seller", async () => {
  await del(SELLER); await swap(THIRD, OTHER); await unstage(SELLER);
  expect(await land()).toBe("landed"); expect(await links()).toEqual({ third: "t", other: "o" });
});
it("an element that took an id and is deleted there: unstaging brings the first one's link back", async () => {
  await del(THIRD); await rename(OTHER, THIRD); await del(THIRD); await unstage(THIRD); await unstage(OTHER);
  expect(await land()).toBe("landed"); expect(await links()).toEqual({ third: "t", other: "o" });
});
it("keepRelationships keeps the removals that came with a delete, now as the plan's own", async () => {
  await del(THIRD);
  await w.ok("changeset_unstage", { changeset: "plan", elementId: THIRD, keepRelationships: true });
  expect(await land()).toBe("landed"); expect(await links()).toEqual({ other: "o" });
});
it("an element deleted, added again and deleted again goes", async () => {
  await del(OTHER); await w.ok("model_add", { layer: "product", type: "feature", name: "other", description: "again", attributes: { priority: "low", status: "planned" } }); await del(OTHER);
  expect(await land()).toBe("landed"); expect(Object.keys(await w.places("base"))).not.toContain(OTHER); expect(await links()).toEqual({ third: "t" });
});
it("unstaging the new id of a rename says that the delete of the old one stays, and the call it gives takes the rename back", async () => {
  await rename(OTHER, SPARE);
  const said = (await w.call("changeset_unstage", { changeset: "plan", elementId: SPARE })).content[0].text as string;
  const note = (JSON.parse(said).notes as string[]).find((one) => one.includes("would remove"))!;
  expect(note).toContain('"other"');
  await w.ok("changeset_unstage", JSON.parse(note.slice(note.indexOf("{"), note.lastIndexOf("}") + 1)));
  expect(await w.staged("plan")).toEqual([]);
});
it("three elements that change places, two of them deleted and a new one made and moved, land", async () => {
  await swap(OTHER, THIRD); await rename(THING, SPARE); await del(OTHER);
  await w.ok("model_add", { layer: "product", type: "feature", name: "other", description: "new", attributes: { priority: "low", status: "planned" } });
  await del(SPARE); await rename(OTHER, THING);
  expect(await land()).toBe("landed"); expect(Object.keys(await w.places("base")).sort()).toEqual([THING, THIRD].sort()); expect(await links()).toEqual({ other: "o" });
});
describe("unstaging a link by its ends takes the one shown at them", () => {
  const change = async (source: string, note: string) => { await w.ok("relationship_delete", { source, predicate: "serves", target: SELLER }); await link(source, note); };
  const unlinked = async (source: string) => JSON.parse((await w.call("changeset_unstage", { changeset: "plan", source, target: SELLER })).content[0].text);
  it("of two that were swapped, and says where the other is", async () => {
    await change(THIRD, "T"); await change(OTHER, "O"); await swap(THIRD, OTHER);
    const answer = await unlinked(THIRD);
    expect(answer.unstagedCount).toBe(2);
    expect(answer.notes.join()).toContain(`${OTHER} serves ${SELLER}`);
    expect(await land()).toBe("landed"); expect(await links()).toEqual({ third: "T", other: "o" });
  });
  it("where the plan moved its element after it", async () => {
    await w.ok("relationship_delete", { source: THIRD, predicate: "serves", target: SELLER });
    await rename(THIRD, SPARE); await rename(OTHER, THIRD);
    expect((await unlinked(SPARE)).status).toBe("unstaged");
    expect(await land()).toBe("landed"); expect(await links()).toEqual({ third: "t", other: "o" });
  });
});
it("an element deleted at the id it took is no element that is there twice", async () => {
  await del(THING); await rename(THIRD, THING); await del(THING); await unstage(THIRD);
  expect(await land()).toBe("landed"); expect(await links()).toEqual({ third: "t", other: "o" });
});
for (const named of [[OTHER, THING], [THING, OTHER]]) {
  it(`a swap and a delete taken back in one call, ${named.map((id) => id.split(".")[2]).join(" first, then ")}, leave nothing`, async () => {
    await swap(THING, OTHER); await del(OTHER);
    await w.ok("changeset_unstage", { changeset: "plan", changes: named.map((elementId) => ({ elementId })) });
    expect(await w.staged("plan")).toEqual([]);
  });
}
