/**
 * Plans an older version of dr has written to, in which an id a link's row names is another element's by now, in the plan
 * or in the base (#2866). Where the row can be read one way only, it is; where it can't, the call refuses and names both.
 */

import { Glob } from "bun";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MovingElements } from "../../helpers/moving-elements.js";

const [THING, OTHER, THIRD, SPARE, EXTRA] = ["thing", "other", "third", "spare", "extra"].map((name) => `product.feature.${name}`);
const SELLER = "product.persona.seller";

let w: MovingElements;
const ends = (source: string) => ({ source, predicate: "serves", target: SELLER });
const link = (source: string, note: string) => w.ok("relationship_add", { ...ends(source), properties: { note } });
const unlink = (source: string) => w.ok("relationship_delete", ends(source));
const change = async (source: string, note: string) => { await unlink(source); await link(source, note); };
const rename = (id: string, newId: string) => w.ok("model_update", { id, newId });
const remove = (id: string) => w.ok("model_delete", { id, force: true });
const unstage = (args: Record<string, unknown>) => w.call("changeset_unstage", { changeset: "plan", ...args });
const older = () => w.forgetElements();
/** Deletes an element as dr 0.25.0 does where it has taken the id: its other rows stay, the adds of its links too. */
const olderRemove = async (id: string) => {
  const was = await w.staged("plan");
  // It takes no row out, so none is recorded as unstaged.
  const records = [...new Glob("documentation-robotics/changesets/*/unstaged.yaml").scanSync(w.rootPath)].map((path) => join(w.rootPath, path));
  const unstaged = await Promise.all(records.map((path) => readFile(path, "utf-8")));
  await remove(id);
  const next = Math.max(...was.map((row) => row.sequenceNumber)) + 1;
  await w.rewriteStaged("plan", (now) => [...was, { ...now.find((row) => row.type === "delete" && row.elementId === id), sequenceNumber: next }]);
  await Promise.all(records.map((path, index) => writeFile(path, unstaged[index]!)));
  await older();
};
const inBase = async (act: () => Promise<unknown>) => {
  const name = `since-${Date.now()}`;
  await w.ok("changeset_create", { name, description: "The base since" });
  await act();
  await w.ok("changeset_commit", { changeset: name });
  await w.ok("changeset_activate", { changeset: "plan" });
};
const land = async () => {
  const answer = await w.call("changeset_commit", { changeset: "plan" });
  return answer.isError ? (JSON.parse(answer.content[0].text).error as string) : "landed";
};
const textOf = (answer: any) => answer.content[0].text as string;
/** The note of the seller's link of each element, by the name it was made with. */
const links = async (of: "base" | "view" = "base") => {
  const places = await w.places(of);
  return Object.fromEntries([...(await w.notes(of))].filter(([name]) => name.endsWith(SELLER)).map(([name, notes]) => [name.split(" ")[0], notes.join("&")]).filter(([who]) => Object.values(places).some((held) => held.who === who)));
};

beforeEach(async () => {
  w = await MovingElements.create(0);
  await w.ok("changeset_create", { name: "links", description: "Links" });
  await link(THIRD, "t");
  await link(OTHER, "o");
  await link(THING, "g");
  await w.ok("changeset_commit", { changeset: "links" });
});
afterEach(() => w.remove());

const plan = () => w.ok("changeset_create", { name: "plan", description: "The plan" });

describe("a link given other properties, whose element the base has moved since", () => {
  beforeEach(async () => {
    await w.allById();
    await plan();
    await change(THIRD, "T");
    await older();
    await inBase(async () => { await rename(THIRD, EXTRA); await rename(OTHER, THIRD); });
  });
  for (const [what, touch] of [
    ["nothing more", async () => undefined],
    ["the element deleted", () => w.call("model_delete", { id: EXTRA, force: true })],
    ["the element renamed", () => w.call("model_update", { id: EXTRA, newId: SPARE })],
    ["its link made again", () => w.call("relationship_add", { ...ends(EXTRA), properties: { note: "again" } })],
  ] as Array<[string, () => Promise<any>]>) {
    it(`never gives the properties to the element at its old id: ${what}`, async () => {
      await touch();
      await land();
      expect((await links()).other).toBe("o");
    });
  }
  it("is taken back whole by its ids, and the base's link stays", async () => {
    expect((await unstage(ends(THIRD))).isError).toBeFalsy();
    expect(await w.staged("plan")).toEqual([]);
    expect(await links()).toEqual({ third: "t", other: "o", thing: "g" });
  });
});

describe("a chain of renames, once its first change is taken back", () => {
  for (const [what, takeBack] of [
    ["unstaged", () => unstage({ elementId: THIRD })],
    ["unstaged but for its links", () => unstage({ elementId: THIRD, keepRelationships: true })],
  ] as Array<[string, () => Promise<any>]>) {
    it(`is refused, for the element would be there twice: ${what}`, async () => {
      await plan();
      await rename(OTHER, SPARE);
      await rename(THIRD, OTHER);
      await older();
      await takeBack();
      expect(await land()).toContain("it would be there twice");
      expect(await links()).toEqual({ third: "t", other: "o", thing: "g" });
    });
  }
});

it("lands a chain of renames whose first id got an element that was deleted again", async () => {
  await plan();
  await rename(OTHER, SPARE);
  await rename(THIRD, OTHER);
  await older();
  await w.ok("model_add", { layer: "product", type: "feature", name: "third", description: "n", attributes: { priority: "low", status: "planned" } });
  await remove(THIRD);
  expect(await land()).toBe("landed");
  expect(Object.entries(await w.places("base")).map(([id, held]) => [held.who, id]).sort()).toEqual([["other", SPARE], ["thing", THING], ["third", OTHER]]);
  expect(await links()).toEqual({ third: "t", other: "o", thing: "g" });
});

describe("elements all made in one write, one moved by an older version to the id of one the plan deletes", () => {
  beforeEach(async () => {
    await w.remove();
    w = await MovingElements.create(1);
    await plan();
    await remove(OTHER);
    await rename(THIRD, OTHER);
    await older();
  });
  for (const name of ["other", "mine"]) {
    it(`gets none of the other's links once it is named "${name}"`, async () => {
      await w.ok("model_update", { id: OTHER, name });
      expect(await land()).toBe("landed");
      expect(Object.entries(await w.places("base")).map(([id, held]) => [id, held.who, held.name]).sort()).toEqual([[OTHER, "third", name], [THING, "thing", "thing"]]);
      expect([...(await w.notes("base")).keys()]).toEqual(["thing serves product.persona.buyer"]);
    });
  }
  it("isn't landed in a part that leaves the other half of its move, though deleted there since", async () => {
    await olderRemove(OTHER);
    const part = await w.call("changeset_commit", { changeset: "plan", ids: [OTHER] });
    expect(textOf(part)).toContain("takes one half of 1 move(s): the plan moves product.feature.third to product.feature.other, and product.feature.third is not in the part");
  });
});

describe("an element an older version deletes at an id it took", () => {
  beforeEach(async () => {
    await plan();
    await remove(THING);
    await rename(THIRD, THING);
    await olderRemove(THING);
  });
  it("lands with both elements and their links gone", async () => {
    expect((await w.staged("plan")).some((row) => row.type === "relationship-add" && row.elementId.startsWith(THING))).toBe(true);
    expect(await land()).toBe("landed");
    expect(await links()).toEqual({ other: "o" });
  });
  it("gives the first one none of its links once the delete is unstaged", async () => {
    expect((await unstage({ elementId: THING })).isError).toBeFalsy();
    expect(await land()).toBe("landed");
    expect(await links()).toEqual({ thing: "g", other: "o" });
  });
});

describe("a link of a moved element, given other properties by an older version that left its removal out", () => {
  const staged = async (make: () => Promise<unknown>) => {
    await plan();
    await remove(OTHER);
    await rename(THIRD, OTHER);
    await make();
    await older();
    await w.rewriteStaged("plan", (rows) => rows.filter((row) => !(row.type === "relationship-delete" && (row.before?.properties as any)?.note === "t")));
  };
  it("lands with them, for the base had the link when the plan was made", async () => {
    await staged(() => change(OTHER, "T"));
    expect(await land()).toBe("landed");
    expect(await links()).toEqual({ third: "T", thing: "g" });
  });
  it("is refused where the base has made the link since", async () => {
    await w.ok("changeset_create", { name: "before", description: "Before the plan" });
    await unlink(THIRD);
    await w.ok("changeset_commit", { changeset: "before" });
    await staged(() => link(OTHER, "T"));
    await inBase(() => link(THIRD, "b"));
    expect(await land()).toContain("the base has made it with other properties");
    expect(await links()).toEqual({ third: "b", other: "o", thing: "g" });
  });
});

describe("an element an older version gives the id of one with the same link", () => {
  // 0.25.0 removes the one's link and adds the other's at the same ids, and keeps neither row.
  const same = [THING, SELLER].join("::serves::");
  const take = async () => {
    await plan();
    await remove(THING);
    await rename(THIRD, THING);
    await older();
    await w.rewriteStaged("plan", (rows) => rows.filter((row) => row.elementId !== same));
  };
  const alike = async () => {
    await w.ok("changeset_create", { name: "alike", description: "The two links alike" });
    await change(THIRD, "g");
    await w.ok("changeset_commit", { changeset: "alike" });
  };
  it("keeps its own, in the view and landed", async () => {
    await alike();
    await take();
    expect(await links("view")).toEqual({ third: "g", other: "o" });
    expect(await land()).toBe("landed");
    expect(await links()).toEqual({ third: "g", other: "o" });
  });
  it("keeps it through a write of this version", async () => {
    await alike();
    await take();
    await change(OTHER, "O");
    expect(await links("view")).toEqual({ third: "g", other: "O" });
    expect(await land()).toBe("landed");
    expect(await links()).toEqual({ third: "g", other: "O" });
  });
  it("leaves both their links once it is taken back", async () => {
    await alike();
    await take();
    for (const elementId of [THING, THIRD]) await unstage({ elementId });
    expect(await links("view")).toEqual({ third: "g", other: "o", thing: "g" });
    expect(await w.staged("plan")).toEqual([]);
  });
  it("keeps it where the base came to be so after the plan was opened, before anything was staged", async () => {
    await w.ok("changeset_create", { name: "none", description: "Neither has one" });
    await unlink(THING);
    await w.ok("changeset_commit", { changeset: "none" });
    await plan();
    await inBase(() => link(THING, "t"));
    await remove(THING);
    await rename(THIRD, THING);
    await older();
    await w.rewriteStaged("plan", (rows) => rows.filter((row) => row.elementId !== same));
    expect(await links("view")).toEqual({ third: "t", other: "o" });
    expect(await land()).toBe("landed");
    expect(await links()).toEqual({ third: "t", other: "o" });
  });
  it("gets none that the base has made for the other since", async () => {
    await w.ok("changeset_create", { name: "none", description: "Neither has one" });
    await unlink(THING);
    await unlink(THIRD);
    await w.ok("changeset_commit", { changeset: "none" });
    await take();
    await inBase(() => link(THING, "since"));
    // Landed one by one, as 0.25.0 does, the rows would leave the base's link on it.
    expect(await land()).toContain(`changeset_unstage the changes of ${THING}, ${THIRD} in one call, then stage them again`);
    expect(await links()).toEqual({ thing: "since", other: "o" });
    await w.ok("changeset_unstage", { changeset: "plan", changes: [{ elementId: THING }, { elementId: THIRD }] });
    await remove(THING);
    await rename(THIRD, THING);
    expect(await land()).toBe("landed");
    expect(await links()).toEqual({ other: "o" });
  });
});

describe("links through a chain of renames an older version staged", () => {
  it("removes the link of the element an id was given to, where the two swapped had the same", async () => {
    await w.ok("changeset_create", { name: "alike", description: "The two links alike" });
    await change(THIRD, "o");
    await w.ok("changeset_commit", { changeset: "alike" });
    await plan();
    await rename(THIRD, SPARE);
    await rename(OTHER, THIRD);
    await rename(SPARE, OTHER);
    await older();
    // 0.25.0 keeps no row of either link, and then stages the removal alone.
    const removal = { type: "relationship-delete", elementId: `${OTHER}::serves::${SELLER}`, layerName: "product", before: { source: OTHER, predicate: "serves", target: SELLER, layer: "product", properties: { note: "o" } }, timestamp: new Date().toISOString(), sequenceNumber: 99 };
    await w.rewriteStaged("plan", (rows) => [...rows.filter((row) => !row.elementId.includes(SELLER)), removal]);
    // The base changes something else, so the plan is read against it anew.
    await inBase(() => w.ok("model_add", { layer: "product", type: "feature", name: "extra", attributes: { priority: "low", status: "planned" } }));
    expect(await links("view")).toEqual({ other: "o", thing: "g" });
    expect(await land()).toBe("landed");
    expect(await links()).toEqual({ other: "o", thing: "g" });
  });
  it("keeps one whose removal comes after its add", async () => {
    await plan();
    await rename(THIRD, SPARE);
    // 0.25.0 numbers the removal at the first id after the add where a later rename staged it again.
    await w.rewriteStaged("plan", (rows) => rows.map((row) => (row.type === "relationship-delete" ? { ...row, sequenceNumber: row.sequenceNumber + 20 } : row)));
    await older();
    expect(await links("view")).toEqual({ third: "t", other: "o", thing: "g" });
    expect(await land()).toBe("landed");
    expect(await links()).toEqual({ third: "t", other: "o", thing: "g" });
    expect((await w.places("base"))[SPARE].who).toBe("third");
  });
  it("keeps one the plan made, where its element takes the id of one with the same link, which moves elsewhere", async () => {
    await w.ok("changeset_create", { name: "none", description: "Third has none" });
    await unlink(THIRD);
    await w.ok("changeset_commit", { changeset: "none" });
    await plan();
    await link(THIRD, "o");
    await rename(OTHER, SPARE);
    await rename(THIRD, OTHER);
    await older();
    // The removal of the one's link and the add of the other's are the same at the same ids: 0.25.0 keeps neither.
    await w.rewriteStaged("plan", (rows) => rows.filter((row) => row.elementId !== [OTHER, SELLER].join("::serves::")));
    expect(await links("view")).toEqual({ third: "o", other: "o", thing: "g" });
    expect(await land()).toBe("landed");
    expect(await links()).toEqual({ third: "o", other: "o", thing: "g" });
  });
});

describe("a link's removal numbered between two deletes at one id", () => {
  beforeEach(async () => {
    await plan();
    await remove(THING);
    await rename(THIRD, THING);
    await olderRemove(THING);
    // 0.25.0 gives the link's removal a time of its own.
    await w.rewriteStaged("plan", (rows) => rows.map((row) => (row.type === "relationship-delete" ? { ...row, timestamp: new Date(Date.parse(row.timestamp) + 1).toISOString() } : row)));
  });
  it("refuses to unstage the delete, and what it advises brings the link back", async () => {
    const said = await unstage({ elementId: THING });
    expect(said.isError).toBe(true);
    expect(textOf(said)).toContain("whether it went with the element or was removed on purpose");
    for (let left = 5; left > 0; left--) {
      const [, source, target] = /the link \S+ from \\".*?\\" \((\S+?)\) to \\".*?\\" \((\S+?)\)/.exec(textOf(await unstage({ elementId: THING }))) ?? [];
      if (!source) break;
      expect((await unstage({ source, target })).isError).toBeFalsy();
    }
    expect(await land()).toBe("landed");
    expect(await links()).toEqual({ thing: "g", other: "o" });
    expect(await w.links("base")).toContain("thing serves product.persona.buyer");
  });
});

describe("a removal an older version staged", () => {
  /** The rows of a removal as 0.25.0 stages it: with no record, at the ids the plan leaves the elements at. */
  const olderUnlink = async (source: string, note: string) => {
    await w.rewriteStaged("plan", (rows) => [
      ...rows.map(({ madeOn: _m, implied: _i, ...row }) => row),
      { type: "relationship-delete", elementId: `${source}::serves::${SELLER}`, layerName: "product", before: { source, predicate: "serves", target: SELLER, layer: "product", properties: { note } }, timestamp: new Date().toISOString(), sequenceNumber: Math.max(...rows.map((row) => row.sequenceNumber)) + 1 },
    ]);
  };
  it("is of the link the plan moved to those ids before it", async () => {
    await plan();
    await remove(THIRD);
    await rename(OTHER, THIRD);
    await olderUnlink(THIRD, "o");
    expect(await links("view")).toEqual({ thing: "g" });
    expect(await land()).toBe("landed");
    expect(await links()).toEqual({ thing: "g" });
  });
  it("says so when it finds no link, and what has each id now", async () => {
    await plan();
    await unlink(THIRD);
    await older();
    await inBase(async () => { await rename(THIRD, EXTRA); });
    const said = textOf(await w.ok("changeset_commit", { changeset: "plan" }));
    expect(said).toContain(`finds no link ${THIRD} serves ${SELLER}`);
    expect(said).toContain(`nothing has the id ${THIRD} now`);
    expect((await links()).third).toBe("t");
  });
});

describe("what is unstaged", () => {
  it("lists no link that stays staged at another id", async () => {
    await plan();
    await rename(THIRD, SPARE);
    await w.ok("relationship_add", { source: SPARE, predicate: "depends-on", target: OTHER, properties: { note: "p" } });
    await unstage({ elementId: THIRD });
    const said = textOf(await unstage({ elementId: SPARE }));
    const staged = (await w.staged("plan")).filter((row) => row.type === "relationship-add");
    expect(staged.map((row) => row.elementId)).toEqual([`${THIRD}::depends-on::${OTHER}`]);
    expect(said).not.toContain(`relationship-add ${SPARE}::depends-on`);
  });
  it("keeps the removal of an element's links with keepRelationships, also where another took its id", async () => {
    await plan();
    await remove(THIRD);
    await rename(OTHER, THIRD);
    expect((await unstage({ elementId: THIRD, keepRelationships: true })).isError).toBeFalsy();
    expect((await links("view")).third).toBeUndefined();
    expect(await land()).toBe("landed");
    expect(await links()).toEqual({ thing: "g" });
  });
});
