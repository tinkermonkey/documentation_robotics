/**
 * Orders of calls where a plan landed wrong and nothing said so (#2939): each ends as its calls say, or is refused with the
 * elements named and a call that settles it, which is made here as it is printed. The model of `MovingElements`: thing and
 * other serve the buyer, and the shop realizes other.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { MovingElements } from "../../helpers/moving-elements.js";

const [THING, OTHER, THIRD, SPARE, EXTRA] = ["thing", "other", "third", "spare", "extra"].map((name) => `product.feature.${name}`);
const [BUYER, SELLER] = ["product.persona.buyer", "product.persona.seller"];

let w: MovingElements;
let bases = 0;
const answerOf = (result: any) => JSON.parse(result.content[0].text);
const errorOf = (result: any): string => (result.isError ? answerOf(result).error : "");
const link = async (source: string, target: string, note?: string) => answerOf(await w.ok("relationship_add", { source, predicate: "serves", target, ...(note ? { properties: { note } } : {}) }));
const unlink = (source: string, target: string) => w.ok("relationship_delete", { source, predicate: "serves", target });
const rename = (id: string, newId: string) => w.ok("model_update", { id, newId });
const name = (id: string, called: string) => w.ok("model_update", { id, name: called });
const remove = (id: string) => w.ok("model_delete", { id, force: true });
const make = (called: string, description = "made") => w.ok("model_add", { layer: "product", type: "feature", name: called, description, attributes: { priority: "low", status: "planned" } });
const edit = (id: string, description: string) => w.ok("model_update", { id, description });
const swap = async (one: string, other: string) => { await rename(one, SPARE); await rename(other, one); await rename(SPARE, other); };
const unstage = async (args: Record<string, unknown>) => {
  const answer = answerOf(await w.ok("changeset_unstage", { changeset: "plan", ...args }));
  for (const { status } of answer.results ?? [answer]) expect(status).toContain("unstaged");
};
const inBase = async (...acts: Array<() => Promise<unknown>>) => {
  const since = `since-${++bases}`;
  await w.ok("changeset_create", { name: since, description: "The base" });
  for (const act of acts) await act();
  await w.ok("changeset_commit", { changeset: since });
  await w.ok("changeset_activate", { changeset: "plan" });
};
const land = async (part: Record<string, unknown> = {}) => errorOf(await w.call("changeset_commit", { changeset: "plan", ...part })) || "landed";
/** The call a text says to make, as it is printed. */
const callIn = (said: string) => JSON.parse(/changeset_unstage (\{"changes":\[\{"(?:elementId|source)":"[^…]*?\]\})/.exec(said)![1]) as Record<string, unknown>;
/** The refusal of a write that names all of `named`, leaves the plan as it is, and whose printed call is then made. */
const refused = async (call: Promise<any>, ...named: string[]) => {
  const before = await w.staged("plan");
  const said = errorOf(await call);
  for (const one of ["Nothing was staged", ...named]) expect(said).toContain(one);
  expect(await w.staged("plan")).toEqual(before);
  await unstage(callIn(said));
};
/** The same of a landing. */
const landingRefused = async (...named: string[]) => {
  const said = await land();
  for (const one of ["Nothing was landed", ...named]) expect(said).toContain(one);
  await unstage(callIn(said));
};
const inModel = async () => Object.values(await w.places("base")).map(({ who, name: called, description }) => `${who} ${called} ${description}`);
const places = async () => Object.fromEntries(Object.entries(await w.places("base")).map(([id, { who }]) => [id.split(".").at(-1)!, who]).sort());
const links = async () => [...(await w.notes("base"))].filter(([key]) => key.includes(" serves ")).map(([key, notes]) => `${key.split(" serves product.persona.").join(" ")}${notes.length > 1 ? ` twice` : ""} ${notes.join()}`.trim()).sort();

beforeEach(async () => {
  w = await MovingElements.create(0);
  await w.ok("changeset_create", { name: "plan", description: "The plan" });
});
afterEach(() => w.remove());

describe("a link the plan removes and adds again with no properties has those of the base", () => {
  it("where its element is where it was", async () => {
    await inBase(() => link(THIRD, SELLER, "base"));
    await unlink(THIRD, SELLER);
    expect((await link(THIRD, SELLER)).status).toBe("restored");
    await land();
    expect(await links()).toEqual(["other buyer", "thing buyer", "third seller base"]);
  });

  it("where the plan moved its element, and the base made the link since", async () => {
    await remove(THING);
    await rename(THIRD, THING);
    await inBase(() => link(THIRD, SELLER, "base"));
    await unlink(THING, SELLER);
    await link(THING, SELLER);
    expect(await land()).toBe("landed");
    expect(await links()).toEqual(["other buyer", "third seller base"]);
  });
});

describe("a call on an element the base has moved doesn't end what the plan did to it at its old id", () => {
  it("a delete of one that the plan moves", async () => {
    await remove(THING);
    await rename(THIRD, THING);
    await inBase(() => remove(OTHER), () => rename(THIRD, OTHER));
    await refused(w.call("model_delete", { id: OTHER, force: true }), `"third" (${THIRD})`, `"thing" (${THING})`, `moved it to ${OTHER}`);
    await remove(OTHER);
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ thing: "thing" });
  });

  it("a rename of one that the plan deletes, with a link the plan had made on it", async () => {
    await link(THING, SELLER, "mine");
    await remove(THING);
    await inBase(() => rename(THING, SPARE));
    await refused(w.call("model_update", { id: SPARE, newId: EXTRA }), `deletes "thing" (${THING})`, `moved the first to ${SPARE}`, EXTRA);
    await rename(SPARE, EXTRA);
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ extra: "thing", other: "other", third: "third" });
  });

  it("renames that cancel out, of one that the plan gives a name", async () => {
    await name(OTHER, "other 1");
    await inBase(() => rename(THING, SPARE), () => rename(OTHER, THING));
    await rename(THIRD, OTHER);
    await rename(THING, THIRD);
    await refused(w.call("model_update", { id: OTHER, newId: THING }), `edits "other" (${OTHER})`, `moved it to ${THING}`, `for "third"`);
    await name(THING, "other 1");
    expect(await land()).toBe("landed");
    expect(await inModel()).toContain("other other 1 start-other");
  });
});

it("an element made again in place of the base's, and moved, is refused once the change that took that one away is unstaged", async () => {
  await remove(THIRD);
  await make("third", "again");
  await remove(THING);
  await rename(OTHER, THING);
  await rename(THIRD, OTHER);
  await rename(THING, THIRD);
  await rename(OTHER, THING);
  await unstage({ elementId: THIRD });
  await edit(THIRD, "kept");
  await landingRefused(`"third"`, `(${THIRD})`, "both would be there");
  expect(await land()).toBe("landed");
  expect((await inModel()).filter((one) => one.startsWith("third") || one.includes("again"))).toEqual(["third third kept"]);
});

it("an edit at an id where the plan's change is of an element the base has moved away is refused", async () => {
  await name(THIRD, "mine");
  await inBase(() => swap(THIRD, THING));
  await refused(w.call("model_update", { id: THIRD, description: "its" }), `"third"`, `"thing"`, THING);
  await edit(THIRD, "its");
  await name(THING, "mine");
  expect(await land()).toBe("landed");
  expect(await inModel()).toEqual(expect.arrayContaining(["thing thing its", "third mine start-third"]));
});

it("a link doesn't go to an element the plan made elsewhere and gives the id and the name of a deleted one", async () => {
  await make("extra");
  await link(THIRD, SELLER, "mine");
  await inBase(() => remove(THIRD));
  await w.ok("model_update", { id: EXTRA, newId: THIRD, name: "third" });
  await landingRefused(`"third" (${THIRD})`, `"seller" (${SELLER})`, "that of another element");
  expect(await land()).toBe("landed");
  expect(await links()).toEqual(["other buyer", "thing buyer"]);
});

it("a landing of a part leaves out a link of an element the plan takes from there", async () => {
  await link(THING, SELLER, "mine");
  await swap(THING, THIRD);
  await unstage({ elementId: THIRD });
  const result = await w.call("changeset_commit", { changeset: "plan", ids: [THIRD] });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain(`Add the deleted element to ids: ${THING}`);
  expect(await links()).toEqual(["other buyer", "thing buyer"]);
});

it("an unstaged delete brings its element's links back, also where the plan had put another in its place", async () => {
  await remove(THING);
  await make("thing", "again");
  await inBase(() => swap(THING, OTHER));
  await remove(THING);
  await unstage({ elementId: THING });
  expect([...(await w.links("view"))]).toContain(`thing serves ${BUYER}`);
  await land();
  expect(await links()).toEqual(["other buyer", "thing buyer"]);
});

describe("when an element was made", () => {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
  const madeAt = async () => Object.fromEntries(Object.values(await w.places("base")).map(({ who, madeAt: at }) => [who, at]));

  it("goes with it to an id it takes from another", async () => {
    const before = await madeAt();
    await swap(THING, OTHER);
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ other: "thing", thing: "other", third: "third" });
    expect(await madeAt()).toEqual(before);
  });

  for (const [how, act] of [["edit", () => edit(THING, "mine")], ["link", () => link(THING, SELLER, "mine")]] as const) {
    it(`an ${how} doesn't reach a newer element that the base gave the id and the name of the one it was made on`, async () => {
      await act();
      await pause();
      await inBase(() => make("extra"));
      await inBase(() => remove(THING), () => w.ok("model_update", { id: EXTRA, newId: THING, name: "thing" }));
      expect(await land()).toContain("Nothing was landed");
      await unstage(how === "edit" ? { elementId: THING } : { source: THING, target: SELLER });
      expect(await w.staged("plan")).toEqual([]);
    });
  }
});

it("the delete of an element made again and moved names the edit of the base it takes along", async () => {
  await remove(THIRD);
  await make("third", "again");
  await inBase(() => edit(THIRD, "theirs"));
  await rename(THIRD, SPARE);
  const answer = await w.ok("changeset_commit", { changeset: "plan", ids: [THIRD], crossing: "include" });
  expect(answer.content[0].text).toContain("landing deletes it, the base's edit included");
  expect(Object.keys(await places())).not.toContain("third");
});

it("where an older dr dropped the records, the call a refusal prints takes the link back, and the plan lands right", async () => {
  await inBase(() => swap(THING, OTHER));
  await w.allById();
  await swap(THING, OTHER);
  // What 0.25.0 leaves of the exchange when it makes the last of its renames: no record, and of the links to the buyer only
  // the removal of thing's and the add of other's.
  const thing = (await w.staged("plan")).find((change) => change.type === "update" && change.elementId === OTHER)!.before.id;
  const isLost = ({ type, elementId }: any) => elementId.includes("::serves::") && (type === "relationship-add" ? !elementId.startsWith(OTHER) : !elementId.startsWith(thing));
  await w.rewriteStaged("plan", (changes) => changes.filter((change) => !isLost(change)).map(({ madeOn: _madeOn, implied: _implied, ...change }) => change));
  await landingRefused(`"thing" (${THING})`, `"buyer" (${BUYER})`, "an older version of dr");
  expect(await land()).toBe("landed");
  expect(await places()).toEqual({ other: "other", thing: "thing", third: "third" });
  expect(await links()).toEqual(["other buyer", "thing buyer"]);
});

it("the general advice of a refusal names both elements of an exchange in one call", async () => {
  await swap(THING, OTHER);
  await inBase(() => rename(THING, EXTRA));
  expect(await land()).toContain('both elements of an exchange in one call, {"changes":[{"elementId":…},{"elementId":…}]}');
});
