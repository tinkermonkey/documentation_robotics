/**
 * Two elements of a plan at one id: a call at the id, or an unstage of it, takes nothing of the other one without saying
 * so (#2866). The model of `MovingElements`: thing and other serve the buyer, and the shop realizes other.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { changesetDiscardCommand, changesetUnstageCommand } from "../../../src/commands/changeset.js";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { standInId } from "../../../src/utils/id-generator.js";
import { atOneTime, MovingElements } from "../../helpers/moving-elements.js";

const [THING, OTHER, THIRD, SPARE, EXTRA] = ["thing", "other", "third", "spare", "extra"].map((name) => `product.feature.${name}`);
const [BUYER, SELLER] = ["product.persona.buyer", "product.persona.seller"];

let w: MovingElements;
let bases = 0;
const link = (source: string, target: string, note?: string) => w.ok("relationship_add", { source, predicate: "serves", target, ...(note ? { properties: { note } } : {}) });
const unlink = (source: string, target: string) => w.ok("relationship_delete", { source, predicate: "serves", target });
const rename = (id: string, newId: string) => w.ok("model_update", { id, newId });
const remove = (id: string) => w.ok("model_delete", { id, force: true });
const make = (name: string) => w.ok("model_add", { layer: "product", type: "feature", name, description: "made", attributes: { priority: "low", status: "planned" } });
const edit = (id: string, description: string) => w.ok("model_update", { id, description });
const swap = async (one: string, other: string) => { await rename(one, SPARE); await rename(other, one); await rename(SPARE, other); };
const unstage = async (args: Record<string, unknown>): Promise<{ notes?: string[] }> => {
  const result = await w.call("changeset_unstage", { changeset: "plan", ...args });
  expect(result.isError).toBeFalsy();
  return JSON.parse(result.content[0].text);
};
const inBase = async (...acts: Array<() => Promise<unknown>>) => {
  const since = `since-${++bases}`;
  await w.ok("changeset_create", { name: since, description: "The base" });
  for (const act of acts) await act();
  await w.ok("changeset_commit", { changeset: since });
  await w.ok("changeset_activate", { changeset: "plan" });
};
const errorOf = (result: any): string => (result.isError ? JSON.parse(result.content[0].text).error : "");
const land = async () => errorOf(await w.call("changeset_commit", { changeset: "plan" })) || "landed";
/** The call a text says to make, as it is printed. */
const callIn = (said: string) => JSON.parse(/\{("changeset":"plan",)?"changes":\[.*?\]\}/.exec(said)![0]) as Record<string, unknown>;
const places = async () => Object.fromEntries(Object.entries(await w.places("base")).map(([id, { name }]) => [id.split(".").at(-1)!, name]).sort());
const links = async () => [...(await w.notes("base"))].filter(([key]) => key.includes(" serves ")).map(([key, notes]) => `${key.split(" serves product.persona.").join(" ")}${notes.join()}`).sort();

beforeEach(async () => {
  w = await MovingElements.create(0);
  await w.ok("changeset_create", { name: "plan", description: "The plan" });
});
afterEach(() => w.remove());

describe("unstaging an id with keepRelationships", () => {
  it("keeps the links of an element away that the plan deletes and makes again", async () => {
    await remove(OTHER);
    await make("other");
    await unstage({ elementId: OTHER, keepRelationships: true });
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ other: "other", thing: "thing", third: "third" });
    expect(await links()).toEqual(["thing buyer"]);
  });

  it("keeps away those of the element that comes back, and not those of the one that took its id", async () => {
    await remove(OTHER);
    await rename(THING, OTHER);
    await unstage({ elementId: OTHER, keepRelationships: true });
    const removals = (await w.staged("plan")).filter((change) => change.type === "relationship-delete" && !change.implied);
    expect(removals.map((change) => [change.madeOn.source.name, change.madeOn.target.name])).toEqual(expect.arrayContaining([["other", "buyer"]]));
    expect(removals.map((change) => change.madeOn.source.name)).not.toContain("thing");
  });
});

describe("an element the plan moves and the base has deleted", () => {
  for (const [how, move] of [
    ["to a free id", () => rename(THIRD, SPARE)],
    ["to an id it takes from another", async () => { await remove(OTHER); await rename(THIRD, OTHER); }],
  ] as const) {
    it(`${how}: refused, and what it says lands the rest`, async () => {
      await move();
      await link(THING, SELLER);
      await inBase(() => remove(THIRD));
      const said = await land();
      expect(said).toContain('the plan moves "third"');
      expect(said).toContain("the base no longer has it");
      await unstage(callIn(said));
      expect(await land()).toBe("landed");
      expect(await places()).toEqual({ other: "other", thing: "thing" });
      expect(await links()).toContain("thing seller");
    });
  }

  it("after half of a swap is unstaged: refused too", async () => {
    await swap(THIRD, THING);
    await unstage({ elementId: THIRD });
    await inBase(() => remove(THIRD));
    const said = await land();
    expect(said).toContain("the base no longer has it");
    await unstage(callIn(said));
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ other: "other", thing: "thing" });
  });

  it("one the plan itself makes lands at the id it takes", async () => {
    await make("extra");
    await remove(THIRD);
    await rename(EXTRA, THIRD);
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ other: "other", thing: "thing", third: "extra" });
  });
});

it("a call at the id of an element the base has deleted leaves the link the plan gave it, and the landing asks", async () => {
  await link(THIRD, SELLER, "mine");
  await inBase(() => remove(THIRD));
  await rename(THING, THIRD);
  await link(THIRD, SELLER, "its");
  const said = await land();
  expect(said).toContain("third");
  await unstage({ source: THIRD, target: SELLER });
  await link(THIRD, SELLER, "its");
  expect(await land()).toBe("landed");
  expect(await links()).toEqual(["other buyer", "thing buyer", "thing sellerits"]);
});

describe("half of a rename unstaged by the old id", () => {
  for (const [how, first] of [["a free id", async () => {}], ["an id it takes", () => remove(THING)]] as const) {
    it(`where it goes to ${how}: the answer says what stays, and the call it gives takes that back`, async () => {
      await first();
      const to = how === "a free id" ? SPARE : THING;
      await rename(OTHER, to);
      const note = (await unstage({ elementId: OTHER })).notes!.find((one) => one.includes("no longer taken from"))!;
      expect(note).toContain(`gives "other" the id ${to} stays`);
      await unstage(callIn(note));
      expect(await w.staged("plan")).toEqual([]);
    });
  }
});

it("a write that would drop the delete of an element the base has moved is refused, naming both", async () => {
  await remove(OTHER);
  await rename(THING, OTHER);
  await inBase(() => swap(OTHER, THING));
  const before = await w.staged("plan");
  const said = errorOf(await w.call("model_update", { id: OTHER, newId: SPARE }));
  expect(said).toContain("Nothing was staged");
  for (const named of [`"other" (${OTHER})`, `"thing" (${THING})`, `moved the first to ${THING}`]) expect(said).toContain(named);
  expect(await w.staged("plan")).toEqual(before);
  await unstage(callIn(said));
  await rename(OTHER, SPARE);
  await remove(THING);
  expect(await land()).toBe("landed");
  expect(await places()).toEqual({ spare: "thing", third: "third" });
});

it("unstaging half of a swap keeps the links given to the other element, and lists what it takes back", async () => {
  await swap(THIRD, OTHER);
  await link(THIRD, SELLER, "mine");
  const answer = JSON.stringify(await unstage({ elementId: THIRD }));
  expect(answer).toContain(`relationship-add ${THIRD} --serves--> ${BUYER}`);
  expect(answer).not.toContain(`relationship-add ${THIRD} --serves--> ${SELLER}`);
  await unstage({ elementId: OTHER });
  expect(await land()).toBe("landed");
  expect(await links()).toEqual(["other buyer", "other sellermine", "thing buyer"]);
});

it("an element the plan adds where the base has moved an older one of that name is refused, naming both", async () => {
  await make("spare");
  await link(SPARE, SELLER, "mine");
  await inBase(() => w.ok("model_update", { id: THIRD, newId: SPARE, name: "spare" }));
  const said = await land();
  expect(said).toContain(`the plan adds "spare" (${SPARE}), and the base has an older "spare" there`);
  await unstage(callIn(said));
  expect(await w.staged("plan")).toEqual([]);
  await make("extra");
  expect(await land()).toBe("landed");
  expect(await places()).toEqual({ extra: "extra", other: "other", spare: "spare", thing: "thing" });
  expect(await links()).toEqual(["other buyer", "thing buyer"]);
});

it("an element both sides add is the base's, also when the base has deleted another", async () => {
  await make("spare");
  await inBase(() => make("spare"), () => remove(THIRD));
  expect(await land()).toBe("landed");
  expect(await places()).toEqual({ other: "other", spare: "spare", thing: "thing" });
});

describe("a swap of which one element is then deleted, and the other one's change unstaged", () => {
  it("leaves no delete of the one that stays", async () => {
    await swap(THIRD, OTHER);
    await remove(OTHER);
    await unstage({ elementId: THIRD });
    await land();
    expect(await places()).toEqual({ other: "other", thing: "thing", third: "third" });
    expect(await links()).toEqual(["other buyer", "thing buyer"]);
  });

  it("is refused where the plan made an element at the id that comes back, and what it says lands the rest", async () => {
    await swap(THIRD, OTHER);
    await remove(OTHER);
    await make("other");
    await unstage({ elementId: THIRD });
    await link(THING, SELLER, "mine");
    const said = await land();
    expect(said).toContain(`the plan adds "other" (${OTHER}), and the base has an older "other" there: the plan's would not be added`);
    await unstage(callIn(said));
    await make("extra");
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ extra: "extra", other: "other", thing: "thing", third: "third" });
    expect(await links()).toEqual(["other buyer", "thing buyer", "thing sellermine"]);
  });

  for (const [first, second] of [[OTHER, THIRD], [THIRD, OTHER]]) {
    it(`keeps the other's delete where the plan deleted both, ${first.split(".")[2]} first`, async () => {
      await swap(THIRD, OTHER);
      await remove(first);
      await remove(second);
      await unstage({ elementId: THIRD });
      expect(await land()).toBe("landed");
      expect(await places()).toEqual({ thing: "thing", third: "third" });
    });
  }

  it("keeps the delete of one that the plan moved elsewhere", async () => {
    await rename(OTHER, SPARE);
    await rename(THIRD, OTHER);
    await remove(OTHER);
    await unstage({ elementId: THIRD });
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ spare: "other", thing: "thing", third: "third" });
  });
});

it("a new name is not lost where the base moves the element as the plan does, and what the refusal says lands it", async () => {
  await w.ok("model_update", { id: THING, name: "mine" });
  await rename(THING, SPARE);
  await inBase(() => rename(THING, SPARE));
  const said = await land();
  expect(said).toContain(`the plan edits "thing" (${THING}) and moves it to ${SPARE}, and the base has moved it there too: that edit would be lost`);
  await unstage(callIn(said));
  await w.ok("model_update", { id: SPARE, name: "mine" });
  expect(await land()).toBe("landed");
  expect(await places()).toEqual({ other: "other", spare: "mine", third: "third" });
});

it("a delete made at an id while another element had it does not take the one that is back there", async () => {
  await w.ok("model_update", { id: THIRD, name: "mine" });
  await inBase(() => swap(THIRD, THING));
  await remove(THIRD);
  await inBase(() => swap(THIRD, THING));
  const said = await land();
  expect(said).toContain(`the plan deletes "thing" (${THIRD}), and the base now has "third" there, and "thing" at ${THING}`);
  await unstage({ elementId: THIRD });
  await remove(THING);
  expect(await land()).toBe("landed");
  expect(await places()).toEqual({ other: "other", third: "third" });
});

it("a link follows its element, made again after the plan deleted another that had the id meanwhile", async () => {
  await link(THIRD, SELLER, "mine");
  await inBase(() => remove(THIRD), () => rename(OTHER, THIRD));
  await remove(THIRD);
  await make("third");
  expect(await land()).toBe("landed");
  expect(await places()).toEqual({ thing: "thing", third: "third" });
  expect(await links()).toEqual(["planned sellermine", "thing buyer"]);
});

it("a move both sides made lands where an older dr has dropped its record, though the element before it was deleted", async () => {
  await w.ok("model_update", { id: THING, name: "mine" });
  await inBase(() => remove(OTHER));
  await rename(THIRD, OTHER);
  await w.forgetElements();
  await inBase(() => rename(THIRD, OTHER));
  expect(await land()).toBe("landed");
  expect(await places()).toEqual({ other: "third", thing: "mine" });
});

describe("an element given the name of one the plan deletes, both made in one write", () => {
  beforeEach(async () => {
    await w.remove();
    w = await MovingElements.create(1);
    await w.ok("changeset_create", { name: "plan", description: "The plan" });
    await remove(OTHER);
    await w.ok("model_update", { id: THIRD, name: "other", description: "x" });
  });
  for (const then of ["", "mine"]) {
    it(`is edited and not replaced: the other's links aren't its own${then && `, named "${then}" since`}`, async () => {
      if (then) await w.ok("model_update", { id: THIRD, name: then });
      expect(await land()).toBe("landed");
      expect([...(await w.notes("base")).keys()]).toEqual(["thing serves product.persona.buyer"]);
    });
  }
  it("lands in a part of its own", async () => {
    await w.ok("changeset_commit", { changeset: "plan", ids: [THIRD] });
    expect(Object.keys(await w.places("base")).sort()).toEqual([OTHER, THING, THIRD].sort());
  });
});

describe("two elements made in one write that differ only in name and id, one deleted and the other given its name", () => {
  const [ONE, TWO] = ["one", "two"].map((name) => `product.feature.${name}`);
  const links = async () => [...(await w.notes("base")).keys()].filter((link) => link.includes("seller")).length;
  beforeEach(async () => {
    const twin = (name: string) => ({ layer: "product", type: "feature", name, description: "a twin", attributes: { priority: "low", status: "planned" } });
    await inBase(async () => {
      // Made in one millisecond, as one write mostly is.
      await atOneTime(() => w.ok("model_add", { elements: [twin("one"), twin("two")] }));
      await w.ok("relationship_add", { source: ONE, predicate: "serves", target: "product.persona.seller" });
    });
  });
  const rename = () => w.ok("model_update", { id: TWO, name: "one" });
  for (const [order, acts] of [["deleted first", [() => remove(ONE), rename]], ["named first", [rename, () => remove(ONE)]]] as Array<[string, Array<() => Promise<unknown>>]>) {
    it(`is the edit it was staged as: ${order}`, async () => {
      for (const act of acts) await act();
      expect(await land()).toBe("landed");
      expect(Object.keys(await w.places("base"))).not.toContain(ONE);
      expect(await links()).toBe(0);
    });
    it(`is refused and names both once an older dr has dropped the record, and lands as the refusal says: ${order}`, async () => {
      for (const act of acts) await act();
      await w.forgetElements();
      const answer = await land();
      expect(answer).toContain(`the plan may edit "two" (${TWO}) and give it the name "one", or move "one" (${ONE}) to its id`);
      const part = await w.call("changeset_commit", { changeset: "plan", ids: [TWO] });
      expect(part.isError).toBe(true);
      await w.ok("changeset_unstage", { changeset: "plan", ...JSON.parse(/changeset_unstage (\{"changes":.*?\]\})/.exec(answer)![1]!) });
      for (const act of acts) await act();
      expect(await land()).toBe("landed");
      expect(await links()).toBe(0);
    });
  }
});

describe("an element the plan makes, given the id of one it deletes and then another", () => {
  for (const [to, then] of [["a free id", [SPARE]], ["and back to where it was made", [EXTRA]], ["the id of another it deletes", [THIRD]]] as Array<[string, string[]]>) {
    it(`lands: ${to}`, async () => {
      await w.ok("model_add", { layer: "product", type: "feature", name: "extra", description: "new", attributes: { priority: "low", status: "planned", size: "xl", documentation: "new" } });
      await remove(OTHER);
      if (then[0] === THIRD) await remove(THIRD);
      await rename(EXTRA, OTHER);
      await rename(OTHER, then[0]!);
      expect(await land()).toBe("landed");
      const places = await w.places("base");
      expect(places[then[0]!]?.description).toBe("new");
      expect(Object.keys(places)).not.toContain(OTHER);
    });
  }
});

describe("a link the plan makes on an element it then deletes goes with it", () => {
  const link = (source: string) => w.ok("relationship_add", { source, predicate: "serves", target: "product.persona.seller" });
  const orders: Record<string, () => Promise<unknown>> = {
    "linked, renamed and deleted": async () => (await link(THIRD), await rename(THIRD, EXTRA), remove(EXTRA)),
    "renamed, linked and deleted": async () => (await rename(THIRD, EXTRA), await link(EXTRA), remove(EXTRA)),
    "given the id of another, linked and deleted": async () => (await remove(OTHER), await rename(THIRD, OTHER), await link(OTHER), remove(OTHER)),
  };
  for (const [name, act] of Object.entries(orders)) {
    it(name, async () => {
      await act();
      expect([...(await w.notes("view")).keys()].filter((known) => known.includes("seller"))).toEqual([]);
      expect(await land()).toBe("landed");
      expect(Object.keys(await w.places("base"))).not.toContain(THIRD);
    });
  }
});

describe("two elements of the base that 0.25.0 swapped, one with an id that stands in for the other's", () => {
  /** What the swap leaves with 0.25.0 making its middle rename: "other" has the id "thing" had, and "thing" one made from it. */
  const swapAsOlder = async () => {
    const layer = (await (await Model.load(w.rootPath)).getBaseLayer("product"))!;
    const [thing, other] = [THING, OTHER].map((path) => layer.getElement(path)!.id);
    await inBase(() => swap(THING, OTHER));
    const dir = join(w.rootPath, "documentation-robotics", "model");
    for (const file of await readdir(dir, { recursive: true })) {
      if (!file.endsWith(".yaml")) continue;
      const text = await readFile(join(dir, file), "utf-8");
      await writeFile(join(dir, file), text.replaceAll(thing!, standInId(thing!, OTHER)).replaceAll(other!, thing!));
    }
    clearModelCache();
  };

  it("one deleted and its id given to the other: the other one lands there", async () => {
    await swapAsOlder();
    expect(await places()).toEqual({ other: "thing", thing: "other", third: "third" });
    await remove(OTHER);
    await rename(THING, OTHER);
    expect(Object.fromEntries(Object.entries(await w.places("view")).map(([id, { name }]) => [id, name]))[OTHER]).toBe("other");
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ other: "other", third: "third" });
    expect(await links()).toEqual(["other buyer"]);
  });
});

describe("an element that reads the same as the one whose id it takes", () => {
  const [ONE, TWO] = ["one", "two"].map((name) => `product.feature.${name}`);
  const name = (id: string, name: string) => w.ok("model_update", { id, name });
  beforeEach(async () => {
    await inBase(
      () => atOneTime(() => w.ok("model_add", { elements: ["one", "two"].map((name) => ({ layer: "product", type: "feature", name, description: "Same", attributes: { priority: "low", status: "planned" } })) })),
      () => link(ONE, SELLER)
    );
  });
  const ours = async () => (await Model.load(w.rootPath)).getBaseRelationships().filter((row) => row.target === SELLER).map(({ source }) => `${source.split(".").at(-1)} seller`);

  it("the links of the deleted one stay away", async () => {
    await remove(ONE);
    await rename(TWO, ONE);
    await name(ONE, "one");
    expect(await land()).toBe("landed");
    expect(await ours()).toEqual([]);
  });

  it("its own links go along", async () => {
    await remove(TWO);
    await rename(ONE, TWO);
    await name(TWO, "two");
    expect(await land()).toBe("landed");
    expect(await ours()).toEqual(["two seller"]);
  });

  it("swapped and each given the other's name, the link is on its element", async () => {
    await swap(ONE, TWO);
    await name(ONE, "one");
    await name(TWO, "two");
    expect(await land()).toBe("landed");
    expect(await ours()).toEqual(["two seller"]);
  });

  it("moved to a free id, the other given its name: they are two elements", async () => {
    await rename(ONE, SPARE);
    await name(TWO, "one");
    expect(await land()).toBe("landed");
    expect(await places()).toMatchObject({ spare: "one", two: "one" });
    expect(await ours()).toEqual(["spare seller"]);
  });

  it("moved to a free id and given the name of the deleted one there, its links stay on it", async () => {
    await remove(TWO);
    await rename(ONE, SPARE);
    await name(SPARE, "two");
    expect(await land()).toBe("landed");
    expect(await ours()).toEqual(["spare seller"]);
  });

  it("is refused where the base gave the replaced one the name the new one has, and its links stay away once it is settled", async () => {
    await w.ok("model_add", { layer: "product", type: "feature", name: "extra", description: "Same", attributes: { priority: "low", status: "planned" } });
    await remove(ONE);
    await rename(EXTRA, ONE);
    await name(ONE, "two");
    await inBase(() => name(ONE, "two"));
    // The base's can be the plan's, moved by an older version: both were made in one write or read the same.
    const said = await land();
    expect(said).toContain(`the plan gives the id of "one" (${ONE}) to "extra"`);
    await unstage(callIn(said));
    await remove(ONE);
    expect(await land()).toBe("landed");
    expect(await ours()).toEqual([]);
  });

  it("with the record dropped it is refused, and what it says takes both back", async () => {
    await rename(ONE, SPARE);
    await name(TWO, "one");
    await w.forgetElements();
    const said = await land();
    expect(said).toContain("nothing else tells them apart");
    await unstage(callIn(said));
    await edit(THING, "edited");
    expect(await land()).toBe("landed");
    expect(await places()).toMatchObject({ one: "one", two: "two" });
    expect(await ours()).toEqual(["one seller"]);
  });
});

describe("an element moved on from an id it took", () => {
  it("is refused where the base had it and has deleted it, though its delete was unstaged", async () => {
    await remove(OTHER);
    await rename(THIRD, OTHER);
    await unstage({ elementId: THIRD });
    await inBase(() => remove(THIRD));
    await rename(OTHER, SPARE);
    expect(await land()).toContain("landing would bring it back");
  });

  it("lands where the plan made it, with another made at its first id since", async () => {
    await make("extra");
    await remove(OTHER);
    await rename(EXTRA, OTHER);
    await make("extra");
    await rename(OTHER, SPARE);
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ extra: "extra", spare: "extra", thing: "thing", third: "third" });
  });
});

describe("an element renamed back to an id the base has given to another since", () => {
  it("is refused, naming both, and what it says lands it", async () => {
    await rename(THIRD, SPARE);
    await inBase(() => swap(THING, THIRD));
    const refused = await w.call("model_update", { id: SPARE, newId: THIRD });
    const said = errorOf(refused);
    for (const named of ['"third"', '"thing"', THING, THIRD]) expect(said).toContain(named);
    await unstage(callIn(JSON.parse(refused.content[0].text).suggestions.join()));
    await edit(THING, "edited");
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ other: "other", thing: "third", third: "thing" });
  });
});

describe("dr changeset unstage and discard of a link that only follows from a delete", () => {
  for (const [name, command] of [["unstage", changesetUnstageCommand], ["discard", changesetDiscardCommand]] as const) {
    it(`${name} keeps it, and says what to unstage`, async () => {
      await remove(OTHER);
      const before = await w.staged("plan");
      const { elementId } = before.find((change) => change.type === "relationship-delete" && change.implied);
      const said: string[] = [];
      const spies = (["log", "warn", "error"] as const).map((way) => spyOn(console, way).mockImplementation((...args) => void said.push(args.join(" "))));
      try {
        await command(elementId, { model: w.rootPath });
      } finally {
        spies.forEach((spy) => spy.mockRestore());
      }
      // The words changeset_unstage says, as the two take the same (#2899).
      expect(said.join("\n")).toContain("that follow from a staged delete or rename");
      expect(said.join("\n")).not.toContain("not found");
      expect(await w.staged("plan")).toEqual(before);
    });
  }
});
