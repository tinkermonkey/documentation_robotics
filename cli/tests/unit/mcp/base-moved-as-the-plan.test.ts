/**
 * A plan an older version of dr staged, and a base in which that version has landed the same moves (#2866). It leaves the
 * stored ids where they were, so a stored id can name another element than it did, or one the base has no more. The
 * plan's own move is done then, and the rest of it lands.
 */

import { afterEach, beforeEach, expect, it } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { MovingElements } from "../../helpers/moving-elements.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";

const [THING, OTHER, THIRD] = ["thing", "other", "third"].map((name) => `product.feature.${name}`);
const [BUYER, SELLER, SHOP] = ["product.persona.buyer", "product.persona.seller", "application.applicationservice.shop"];

let w: MovingElements;
const rename = (id: string, newId: string) => w.ok("model_update", { id, newId });
const remove = (id: string) => w.ok("model_delete", { id, force: true });

/** Runs `act` on every element of the product layer's files. */
async function eachStored(act: (element: { id: string; path: string }) => void): Promise<void> {
  const dir = join(w.rootPath, "documentation-robotics", "model");
  for (const file of await readdir(dir, { recursive: true })) {
    if (!file.includes("product") || !file.endsWith(".yaml")) continue;
    const elements = parse(await readFile(join(dir, file), "utf-8")) ?? {};
    for (const element of Object.values(elements) as any[]) if (element?.path) act(element);
    await writeFile(join(dir, file), stringify(elements));
  }
  clearModelCache();
}

/** The base makes the changes too, and each id keeps the stored id that was there, as 0.25.0 lands it. */
async function inBase(act: () => Promise<unknown>): Promise<void> {
  const was = new Map<string, string>();
  await eachStored(({ id, path }) => was.set(path, id));
  await w.ok("changeset_create", { name: "since", description: "The base since" });
  await act();
  await w.ok("changeset_commit", { changeset: "since" });
  await eachStored((element) => { element.id = was.get(element.path) ?? crypto.randomUUID(); });
  await w.ok("changeset_activate", { changeset: "plan" });
}
const landed = async () => {
  await w.ok("changeset_commit", { changeset: "plan" });
  return [...(await w.links("base"))].sort();
};

beforeEach(async () => {
  w = await MovingElements.create(0);
  await w.ok("changeset_create", { name: "plan", description: "The plan" });
});
afterEach(() => w.remove());

it("keeps the link of an element the plan and the base each moved", async () => {
  await remove(THIRD);
  await rename(THING, THIRD);
  await w.forgetElements();
  await inBase(async () => { await remove(THIRD); await rename(THING, THIRD); });
  expect(await landed()).toEqual([`other serves ${BUYER}`, `${SHOP} realizes other`, `thing serves ${BUYER}`].sort());
});

it("takes out a link the plan gave an element it moved, once the base has moved it and linked it so too", async () => {
  await remove(OTHER);
  await rename(THING, OTHER);
  await w.ok("relationship_add", { source: OTHER, predicate: "serves", target: SELLER, properties: { note: "p" } });
  await inBase(async () => {
    await remove(OTHER);
    await rename(THING, OTHER);
    await w.ok("relationship_add", { source: OTHER, predicate: "serves", target: SELLER, properties: { note: "b" } });
  });
  // 0.25.0 stages the removal of the base's link beside the plan's add at the same ids.
  await w.rewriteStaged("plan", (rows) => [
    ...rows,
    { type: "relationship-delete", elementId: `${OTHER}::serves::${SELLER}`, layerName: "product", before: { source: OTHER, predicate: "serves", target: SELLER, layer: "product", properties: { note: "b" } }, timestamp: new Date().toISOString(), sequenceNumber: rows.length + 9 },
  ]);
  await w.forgetElements();
  expect(await landed()).toEqual([`thing serves ${BUYER}`]);
});

it("does not lose an edit of an element that the plan and the base each gave the same new id", async () => {
  const extra = "product.feature.extra";
  await w.ok("model_update", { id: THING, description: "edited" });
  await rename(THING, extra);
  await inBase(() => rename(THING, extra));
  const refused = await w.call("changeset_commit", { changeset: "plan" });
  const said = JSON.parse(refused.content[0].text).error as string;
  expect(said).toContain(`the plan edits "thing" (${THING}) and moves it to ${extra}, and the base has moved it there too: that edit would be lost`);
  await w.ok("changeset_unstage", { changeset: "plan", ...JSON.parse(/changeset_unstage (\{"changes":\[.*?\]\})/.exec(said)![1]) });
  await w.ok("model_update", { id: extra, description: "edited" });
  await w.ok("changeset_commit", { changeset: "plan" });
  expect((await w.places("base"))[extra].description).toBe("edited");
});

it("keeps what gives an element's old id to another, when the element is deleted where the base has moved it", async () => {
  const [extra, spare] = ["extra", "spare"].map((name) => `product.feature.${name}`);
  await rename(OTHER, spare);
  await rename(THING, OTHER);
  // 0.25.0 leaves the stored id with the place, and no record of the move.
  await w.rewriteStaged("plan", (rows) => rows.map((row) => (row.type === "update" ? { ...row, after: { ...row.after, id: row.before!.id } } : row)));
  await w.forgetElements();
  await inBase(() => rename(OTHER, extra));
  await remove(extra);
  expect((await w.staged("plan")).some((row) => row.type === "update" && row.elementId === OTHER)).toBe(true);
  const refused = await w.call("changeset_commit", { changeset: "plan" });
  expect(refused.isError).toBe(true);
});

it("does not rename what the base has at an id the plan moves another element to, edited since or not", async () => {
  const [extra, spare] = ["extra", "spare"].map((name) => `product.feature.${name}`);
  await rename(THING, extra);
  await inBase(() => rename(OTHER, extra));
  for (const isEdited of [false, true]) {
    if (isEdited) await w.ok("model_update", { id: extra, description: "edited" });
    const said = await w.call("model_update", { id: extra, newId: spare });
    expect(said.content[0].text).toContain(`${extra} was not renamed: the plan moves \\"thing\\" (${THING}) here, and the base has \\"other\\" here`);
  }
});

it("keeps the link of an element it moved, also by a stored id the base has no more", async () => {
  await w.allById();
  await rename(THING, "product.feature.extra");
  await w.forgetElements();
  await inBase(() => rename(THING, OTHER.replace("other", "spare")));
  expect([...(await w.links("view"))].filter((link) => link.startsWith("gone"))).toEqual([]);
  expect([...(await w.links("view"))]).toContain(`thing serves ${BUYER}`);
});

it("keeps the link of each of two elements it swaps, where the base has since made the one the plan made too", async () => {
  await w.ok("relationship_add", { source: SHOP, predicate: "realizes", target: THIRD });
  await w.forgetElements();
  await inBase(async () => {
    await w.ok("relationship_add", { source: SHOP, predicate: "realizes", target: THIRD, properties: { note: "b" } });
    await remove(THING);
    await rename(OTHER, THING);
  });
  // The swap of the elements at thing's id and third's as 0.25.0 stages it: its rows, in order.
  const at = new Map<string, any>();
  await eachStored((element) => at.set(element.path, structuredClone(element)));
  const takes = (id: string, from: string) => ({ type: "update", elementId: id, layerName: "product", before: at.get(id), after: { ...at.get(from), id: at.get(id).id, path: id } });
  const row = (type: "relationship-delete" | "relationship-add", source: string, predicate: string, target: string, note?: string) => ({
    type,
    elementId: `${source}::${predicate}::${target}`,
    layerName: source.split(".")[0],
    [type === "relationship-add" ? "after" : "before"]: { source, predicate, target, layer: source.split(".")[0], targetLayer: "product", ...(note ? { properties: { note } } : {}) },
  });
  await w.rewriteStaged("plan", ([made]) =>
    [
      made,
      row("relationship-delete", SHOP, "realizes", THING),
      row("relationship-delete", THING, "serves", BUYER),
      row("relationship-delete", SHOP, "realizes", THIRD, "b"),
      takes(THING, THIRD),
      row("relationship-add", SHOP, "realizes", THING, "b"),
      takes(THIRD, THING),
      row("relationship-add", SHOP, "realizes", THIRD),
      row("relationship-add", THIRD, "serves", BUYER),
    ].map((change, sequenceNumber) => ({ ...change, timestamp: new Date(Date.parse(made.timestamp!) + sequenceNumber * 10).toISOString(), sequenceNumber }) as typeof made)
  );
  const links = [`other serves ${BUYER}`, `${SHOP} realizes other`, `${SHOP} realizes third`].sort();
  expect([...(await w.links("view"))].sort()).toEqual(links);
  expect(await landed()).toEqual(links);
  expect((await w.notes("base")).get(`${SHOP} realizes third`)).toEqual(["b"]);
});
