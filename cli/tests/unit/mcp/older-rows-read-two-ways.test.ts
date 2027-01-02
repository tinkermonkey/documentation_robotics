/**
 * The one rule for a plan an older version of dr wrote or has written to (#2866): its rows are landed one by one, as that
 * version does, and read by the elements they were made on. Where the two leave different links, and an id of the link has
 * had two elements, the landing, the staging or the unstaging is refused, and what the refusal says to do works.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { MovingElements } from "../../helpers/moving-elements.js";

const [THING, OTHER, THIRD, SPARE] = ["thing", "other", "third", "spare"].map((name) => `product.feature.${name}`);
const SELLER = "product.persona.seller";

let w: MovingElements;
const serves = (source: string) => ({ source, predicate: "serves", target: SELLER });
const link = (source: string, note: string) => w.ok("relationship_add", { ...serves(source), properties: { note } });
const unlink = (source: string) => w.ok("relationship_delete", serves(source));
const rename = (id: string, newId: string) => w.ok("model_update", { id, newId });
const edit = (id: string, description: string) => w.ok("model_update", { id, description });
const remove = (id: string) => w.ok("model_delete", { id, force: true });
const older = () => w.forgetElements();
const inBase = async (act: () => Promise<unknown>) => {
  await w.ok("changeset_create", { name: "since", description: "The base since" });
  await act();
  await w.ok("changeset_commit", { changeset: "since" });
  await w.ok("changeset_activate", { changeset: "plan" });
};
const land = async (changeset = "plan") => {
  const answer = await w.call("changeset_commit", { changeset });
  return answer.isError ? (JSON.parse(answer.content[0].text).error as string) : "landed";
};
const at = async () => Object.fromEntries(Object.entries(await w.places("base")).map(([id, held]) => [held.who, `${id.split(".").at(-1)}: ${held.description}`]));
const noteOf = async (who: string) => (await w.notes("base")).get(`${who} serves ${SELLER}`)?.join();

beforeEach(async () => {
  w = await MovingElements.create(0);
  await w.ok("changeset_create", { name: "links", description: "Links" });
  await link(THIRD, "t");
  await link(THING, "g");
  await w.ok("changeset_commit", { changeset: "links" });
  await w.ok("changeset_create", { name: "plan", description: "The plan" });
});
afterEach(() => w.remove());

/** A link of `thing` this version changed, after which an older one deleted `thing` and gave its id to `third`, leaving the change's rows. */
const changedThenGiven = async () => {
  await unlink(THING);
  await link(THING, "J");
  const changed = await w.staged("plan");
  await remove(THING);
  await rename(THIRD, THING);
  const rest = (await w.staged("plan")).filter((row) => !changed.some((one) => one.type === row.type && one.elementId === row.elementId && one.sequenceNumber === row.sequenceNumber));
  await w.rewriteStaged("plan", () => [...changed, ...rest]);
  await older();
};

describe("a link changed before its element's id was given to another", () => {
  beforeEach(changedThenGiven);
  it("is never put on the element there now without a word", async () => {
    const said = await land();
    if (said === "landed") return expect(await noteOf("third")).toBe("t");
    expect(said).toContain('"third"');
    expect(await noteOf("third")).toBe("t");
    expect(await noteOf("thing")).toBe("g");
  });
});

describe("a link staged at an id, in a plan whose rows have no record", () => {
  it("lands on the element of the plan it depends on", async () => {
    await remove(OTHER);
    await rename(THING, OTHER);
    await older();
    await w.ok("changeset_create", { name: "next", description: "Next", dependsOn: ["plan"] });
    await w.ok("relationship_add", { source: THIRD, predicate: "depends-on", target: OTHER, properties: { note: "Q" } });
    const rows = await w.staged("next");
    await w.rewriteStaged("next", (now) => now.map(({ madeOn: _made, implied: _implied, ...row }) => row));
    expect(rows.length).toBeGreaterThan(0);
    expect(await land("plan")).toBe("landed");
    expect(await land("next")).toBe("landed");
    expect((await w.notes("base")).get("third depends-on thing")).toEqual(["Q"]);
  });

  it("goes with the element unstaged there, once the base has given the id away", async () => {
    await rename(THING, SPARE);
    await older();
    await inBase(async () => { await remove(OTHER); await rename(THING, OTHER); });
    expect(await land()).not.toBe("landed");
    await w.ok("changeset_unstage", { changeset: "plan", changes: [{ elementId: THING }, { elementId: SPARE }] });
    expect(await land()).toBe("landed");
    expect(await noteOf("thing")).toBe("g");
    expect(await at()).toEqual({ thing: "other: start-thing", third: "third: start-third" });
  });
});

describe("two elements that changed places, planned by an older version", () => {
  it("keeps the edit of one where the other is deleted", async () => {
    await rename(THING, SPARE);
    await rename(OTHER, THING);
    await rename(SPARE, OTHER);
    await remove(OTHER);
    await edit(THING, "edited");
    await older();
    expect(await land()).toBe("landed");
    expect(await at()).toEqual({ other: "thing: edited", third: "third: start-third" });
  });
});

it("a link moved with an element that the base has no more, and the plan makes again, is in the view as it lands", async () => {
  const SHOP = "application.applicationservice.shop";
  await w.allById();
  await rename(OTHER, SPARE);
  await rename(THING, OTHER);
  await rename(SPARE, THING);
  await older();
  // An older version's rename gives the element another stored id, as this does.
  await inBase(async () => {
    await remove(OTHER);
    await w.ok("model_add", { layer: "product", type: "feature", name: "spare", description: "start-other", attributes: { priority: "high", status: "planned", size: "m" } });
    await w.ok("relationship_add", { source: SHOP, predicate: "realizes", target: SPARE });
  });
  await remove(THIRD);
  await rename(THING, THIRD);
  await older();
  const shown = (await w.notes("view")).get(`${SHOP} realizes other`);
  await w.ok("changeset_commit", { changeset: "plan", ids: [THIRD] });
  expect((await w.notes("base")).get(`${SHOP} realizes other`)).toEqual(shown);
});
