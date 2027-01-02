/**
 * What changeset_merge stages where the other branch moved elements (#2935): the move itself, with the element's links, or
 * nothing where this branch changed or moved it too. The model of `MovingElements`: thing and other serve the buyer, and the
 * shop realizes other.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { atOneTime, MovingElements } from "../../helpers/moving-elements.js";

const [THING, OTHER, THIRD, SPARE, EXTRA] = ["thing", "other", "third", "spare", "extra"].map((name) => `product.feature.${name}`);
const SELLER = "product.persona.seller";

let w: MovingElements;
let landings = 0;
const rename = (id: string, newId: string) => w.ok("model_update", { id, newId });
const edit = (id: string, description: string) => w.ok("model_update", { id, description });
const remove = (id: string) => w.ok("model_delete", { id, force: true });
const link = (source: string, target: string) => w.ok("relationship_add", { source, predicate: "serves", target });
type Act = () => Promise<unknown>;
const landed = async (...acts: Act[]) => {
  const changeset = `landed-${++landings}`;
  await w.ok("changeset_create", { name: changeset, description: "d" });
  for (const act of acts) await act();
  await w.ok("changeset_commit", { changeset });
};
const git = (...args: string[]) => {
  const { status, stderr } = spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: w.rootPath, encoding: "utf-8" });
  if (status !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
};
const commit = () => { git("add", "-A", "-f"); git("commit", "-q", "--allow-empty", "-m", "x"); };
/** Lands `theirs` on a branch and `ours` on main, and merges the branch's model into main's as a changeset. */
const merge = async (theirs: Act[], ours: Act[] = [], then: Act = async () => {}, byHand: Act = async () => {}) => {
  git("init", "-q", "-b", "main");
  commit();
  git("checkout", "-q", "-b", "theirs");
  await landed(...theirs);
  await byHand();
  commit();
  git("checkout", "-q", "main");
  clearModelCache();
  if (ours.length > 0) { await landed(...ours); commit(); }
  await then();
  return w.call("changeset_merge", { from: "theirs", stage: true, changeset: "merged" });
};
type Entry = { kind: string; id: string; detail: string };
/** What the merge lists, in a report of its own. */
const overlaps = async (args: Record<string, unknown> = {}): Promise<Entry[]> => JSON.parse((await w.ok("changeset_merge", { from: "theirs", ...args })).content[0]!.text).overlaps.listed;
const listed = async (args: Record<string, unknown> = {}) => (await overlaps(args)).map(({ kind, id }) => `${kind} ${id.replaceAll("product.feature.", "")}`);
const land = async () => { await w.ok("changeset_commit", { changeset: "merged" }); commit(); };
/** Makes the call the entry for `id` gives, lands it and commits. */
const doAsSaid = async (id: string) => {
  const { detail } = (await overlaps()).find((entry) => entry.id === id)!;
  const [, name, args] = /(model_update|model_delete|relationship_delete) (\{\S*\})/.exec(detail)!;
  await landed(() => w.ok(name!, JSON.parse(args!)));
  commit();
};
/** Merges again, with what has been decided, and lands it. */
const again = async (args: Record<string, unknown> = {}) => {
  await w.ok("changeset_merge", { from: "theirs", stage: true, changeset: "again", ...args });
  await w.ok("changeset_commit", { changeset: "again" });
  commit();
};
const add = (name: string, description = "new") => w.ok("model_add", { layer: "product", type: "feature", name, description, attributes: { priority: "low", status: "planned" } });
const says = async (id: string) => (await (await Model.load(w.rootPath)).getBaseLayer("product"))!.getElement(id)?.description;
const places = async () => Object.fromEntries(Object.entries(await w.places("base")).map(([id, { name }]) => [id.split(".").at(-1)!, name]).sort());
/** The base's links as its file has them, by the last part of each id. */
const links = async () => (await Model.load(w.rootPath)).relationships.getAll().map(({ source, target }) => `${source.split(".").at(-1)} ${target.split(".").at(-1)}`).sort();
const storedId = async (id: string) => (await (await Model.load(w.rootPath)).getBaseLayer("product"))!.getElement(id)?.id;

beforeEach(async () => { w = await MovingElements.create(0); });
afterEach(() => w.remove());

/** Writes another stored id for an element in its model file, as an entry copied by hand has one. */
const giveId = async (at: string, was: string, id: string) => {
  const dir = join(w.rootPath, "documentation-robotics", "model");
  const entry = new RegExp(`(${at.replaceAll(".", "\\.")}:[\\s\\S]*?\\n\\s+id: )${was}`);
  for (const file of await readdir(dir, { recursive: true })) if (file.endsWith(".yaml")) await writeFile(join(dir, file), (await readFile(join(dir, file), "utf-8")).replace(entry, (_all, start) => `${start}${id}`));
  clearModelCache();
};

describe("the moves of the branch that changeset_merge brings in", () => {
  it("a rename is staged as the move it is, and lands with its links and its stored id", async () => {
    const id = await storedId(OTHER);
    await merge([() => rename(OTHER, SPARE), () => link(SPARE, SELLER)]);
    expect((await w.staged("merged")).find((change) => change.type === "add")!.madeOn).toMatchObject({ id, path: OTHER });
    await w.ok("changeset_commit", { changeset: "merged" });
    expect(await places()).toEqual({ spare: "other", thing: "thing", third: "third" });
    expect(await storedId(SPARE)).toBe(id);
    expect(await links()).toEqual(["shop spare", "spare buyer", "spare seller", "thing buyer"]);
  });

  it("an element that takes the id of one deleted there keeps its links, and those made to it here", async () => {
    await merge([() => remove(OTHER), () => rename(THING, OTHER)], [() => link(THING, SELLER)]);
    await w.ok("changeset_commit", { changeset: "merged" });
    expect(await places()).toEqual({ other: "thing", third: "third" });
    expect(await links()).toEqual(["other buyer", "other seller"]);
  });

  it("an element whose id another takes is at its new one", async () => {
    await merge([() => rename(OTHER, SPARE), () => rename(THING, OTHER)]);
    await w.ok("changeset_commit", { changeset: "merged" });
    expect(await places()).toEqual({ other: "thing", spare: "other", third: "third" });
    expect(await links()).toEqual(["other buyer", "shop spare", "spare buyer"]);
  });

  it("an element whose id a new one takes is at its new one", async () => {
    await merge([() => rename(OTHER, SPARE), () => w.ok("model_add", { layer: "product", type: "feature", name: "other", description: "new", attributes: { priority: "low", status: "planned" } })]);
    await w.ok("changeset_commit", { changeset: "merged" });
    expect(await places()).toEqual({ other: "other", spare: "other", thing: "thing", third: "third" });
    expect(await links()).toEqual(["shop spare", "spare buyer", "thing buyer"]);
  });

  it("a link removed there from an element it moved goes", async () => {
    await merge([() => rename(OTHER, SPARE), () => w.ok("relationship_delete", { source: SPARE, predicate: "serves", target: "product.persona.buyer" })]);
    await w.ok("changeset_commit", { changeset: "merged" });
    expect(await links()).toEqual(["shop spare", "thing buyer"]);
  });

  for (const [what, ours, at] of [["edited", () => edit(OTHER, "edited here"), OTHER], ["moved elsewhere", () => rename(OTHER, EXTRA), EXTRA]] as const) {
    it(`an element this branch has ${what} stays, is listed, and has the links made to it there`, async () => {
      const result = await merge([() => rename(OTHER, SPARE), () => link(SPARE, SELLER)], [ours]);
      if (result.isError) throw new Error(result.content[0]!.text);
      const overlaps = JSON.parse(result.content[0]!.text).overlaps.listed as Array<{ kind: string; id: string; detail: string }>;
      expect(overlaps.map(({ kind, id }) => [kind, id])).toEqual([["moved-there-changed-here", SPARE]]);
      expect(overlaps[0]!.detail).toContain(at);
      await w.ok("changeset_commit", { changeset: "merged" });
      expect(Object.keys(await places())).toEqual([at.split(".").at(-1)!, "thing", "third"].sort());
      const name = at.split(".").at(-1);
      expect(await links()).toEqual([`${name} buyer`, `${name} seller`, `shop ${name}`, "thing buyer"].sort());
      // As the entry says, where the move stands.
      await w.ok("changeset_create", { name: "after", description: "d" });
      await w.ok("model_update", JSON.parse(/model_update (\{\S*\})/.exec(overlaps[0]!.detail)![1]!));
      await w.ok("changeset_commit", { changeset: "after" });
      expect(await links()).toEqual(["shop spare", "spare buyer", "spare seller", "thing buyer"]);
    });
  }

  it("two elements that the branches moved to one id: this branch's is there, and the other stays and is listed", async () => {
    const result = await merge([() => rename(OTHER, SPARE), () => edit(THIRD, "edited there")], [() => rename(THING, SPARE)]);
    expect(JSON.parse(result.content[0]!.text).overlaps.listed.map(({ kind, id }: { kind: string; id: string }) => [kind, id])).toEqual([["moved-there-changed-here", SPARE]]);
    await w.ok("changeset_commit", { changeset: "merged" });
    expect(await places()).toEqual({ other: "other", spare: "thing", third: "third" });
    expect(await links()).toEqual(["other buyer", "shop other", "spare buyer"]);
  });

  it("an element that stays keeps its id where the other branch made a new one there", async () => {
    const result = await merge(
      [() => rename(OTHER, SPARE), () => w.ok("model_add", { layer: "product", type: "feature", name: "other", description: "new", attributes: { priority: "low", status: "planned" } }), () => edit(THIRD, "edited there")],
      [() => edit(OTHER, "edited here")]
    );
    expect(JSON.parse(result.content[0]!.text).overlaps.listed.map(({ kind, id }: { kind: string; id: string }) => [kind, id])).toEqual([["id-taken-here", OTHER], ["moved-there-changed-here", SPARE]]);
    await w.ok("changeset_commit", { changeset: "merged" });
    expect((await (await Model.load(w.rootPath)).getBaseLayer("product"))!.getElement(OTHER)!.description).toBe("edited here");
    expect(await links()).toEqual(["other buyer", "shop other", "thing buyer"]);
  });

  it("a link of the new one at the id of an element that stays is listed, and not put on that one", async () => {
    const result = await merge(
      [() => rename(OTHER, SPARE), () => w.ok("model_add", { layer: "product", type: "feature", name: "other", description: "new", attributes: { priority: "low", status: "planned" } }), () => link(OTHER, SELLER), () => edit(THIRD, "edited there")],
      [() => edit(OTHER, "edited here")]
    );
    expect(JSON.parse(result.content[0]!.text).overlaps.listed.map(({ kind }: { kind: string }) => kind)).toContain("endpoint-missing-here");
    await w.ok("changeset_commit", { changeset: "merged" });
    expect(await links()).toEqual(["other buyer", "shop other", "thing buyer"]);
  });

  it("an element takes the id of one that reads the same", async () => {
    const twin = (name: string) => ({ layer: "product", type: "feature", name, description: "same", attributes: { priority: "low", status: "planned" } });
    const [ONE, TWO] = ["product.feature.one", "product.feature.two"];
    await landed(() => atOneTime(() => w.ok("model_add", { elements: [twin("one"), twin("two")] })), () => link(ONE, SELLER), () => w.ok("model_update", { id: ONE, name: "same" }), () => w.ok("model_update", { id: TWO, name: "same" }));
    const id = await storedId(TWO);
    await merge([() => remove(ONE), () => rename(TWO, ONE), () => link(ONE, "product.persona.buyer")], [() => link(TWO, SELLER)]);
    await w.ok("changeset_commit", { changeset: "merged" });
    expect(Object.keys(await places())).toEqual(["one", "other", "thing", "third"]);
    expect(await storedId(ONE)).toBe(id);
    expect(await links()).toEqual(["one buyer", "one seller", "other buyer", "shop other", "thing buyer"]);
  });

  it("one stored id on two elements is no sign of a move, also where this branch has given one its own", async () => {
    const [thing, other] = [(await storedId(THING))!, (await storedId(OTHER))!];
    const give = (was: string, id: string) => giveId(OTHER, was, id);
    await give(other, thing);
    const result = await merge([() => edit(THIRD, "edited there")], [() => give(thing, other), () => link(THING, SELLER)]);
    expect(JSON.parse(result.content[0]!.text).overlaps.total).toBe(0);
    expect((await w.staged("merged")).map(({ type, elementId }) => [type, elementId])).toEqual([["update", THIRD]]);
    await w.ok("changeset_commit", { changeset: "merged" });
    expect(await links()).toEqual(["other buyer", "shop other", "thing buyer", "thing seller"]);
  });

  it("a link that a changeset open here makes is still the other branch's to bring", async () => {
    await merge([() => rename(OTHER, SPARE), () => link(SPARE, SELLER)], [], async () => {
      await w.ok("changeset_create", { name: "open", description: "d" });
      await link(OTHER, SELLER);
    });
    await w.ok("changeset_commit", { changeset: "merged" });
    expect((await Model.load(w.rootPath)).getBaseRelationships().some(({ source, target }) => source === SPARE && target === SELLER)).toBe(true);
  });

  it("an element deleted there and changed here stays with its links", async () => {
    await merge([() => remove(OTHER), () => edit(THIRD, "edited there")], [() => edit(OTHER, "edited here")]);
    await w.ok("changeset_commit", { changeset: "merged" });
    expect(await links()).toEqual(["other buyer", "shop other", "thing buyer"]);
  });

  it("counts the links that go with an element whose id another takes", async () => {
    const result = await merge([() => remove(OTHER), () => rename(THING, OTHER)]);
    expect(JSON.parse(result.content[0]!.text).counts.relationshipsRemoved).toBe(2);
  });

  it("an element copied by hand there, stored id and all, comes as a new one, and the first keeps its links", async () => {
    const copy = () => w.ok("model_add", { layer: "product", type: "feature", name: "extra", description: "copy", attributes: { priority: "low", status: "planned" } });
    await merge([copy], [], undefined, async () => giveId("product.feature.extra", (await storedId("product.feature.extra"))!, (await storedId(THING))!));
    await w.ok("changeset_commit", { changeset: "merged" });
    expect(Object.keys(await places())).toEqual(["extra", "other", "thing", "third"]);
    expect(await links()).toEqual(["other buyer", "shop other", "thing buyer"]);
  });

  it("an element whose stored id another has there too is the one the rest leaves, and isn't deleted", async () => {
    const swapped = [() => rename(OTHER, SPARE), () => rename(THING, OTHER), () => rename(SPARE, THING)];
    const result = await merge([...swapped, () => w.ok("model_update", { id: "product.persona.buyer", description: "there" })], [() => edit(THING, "edited here")], undefined, async () => giveId(THIRD, (await storedId(THIRD))!, (await storedId(THING))!));
    expect(JSON.parse(result.content[0]!.text).overlaps.listed.map(({ kind, id }: { kind: string; id: string }) => `${kind} ${id}`)).toEqual([`moved-there-changed-here ${OTHER}`, `moved-there-changed-here ${THING}`]);
    await w.ok("changeset_commit", { changeset: "merged" });
    expect(Object.keys(await places())).toEqual(["other", "thing", "third"]);
    expect(await links()).toEqual(["other buyer", "shop other", "thing buyer"]);
  });

  it("an accepted pairing keeps the element under its id here, with the links the other branch has for it", async () => {
    const source = { sourceFile: "src/o.ts", sourceSymbol: "one", sourceProvenance: "manual" };
    await landed(() => w.ok("model_update", { id: OTHER, ...source }));
    const remade = () => w.ok("model_add", { layer: "product", type: "feature", name: "extra", description: "new", attributes: { priority: "low", status: "planned" }, ...source });
    await merge([() => remove(OTHER), remade, () => link("product.feature.extra", SELLER)]);
    await w.ok("changeset_merge", { from: "theirs", stage: true, changeset: "paired", acceptPairings: true });
    await w.ok("changeset_commit", { changeset: "paired" });
    expect(Object.keys(await places())).toEqual(["other", "thing", "third"]);
    expect(await links()).toEqual(["other seller", "thing buyer"]);
  });
});

/** Takes an element's stored id out of its model file, as an older dr or a hand edit left it. */
const dropId = async (at: string) => {
  const dir = join(w.rootPath, "documentation-robotics", "model");
  const entry = new RegExp(`(^${at.replaceAll(".", "\\.")}:\\n(?:  .*\\n)*?)  id: .*\\n`, "m");
  for (const file of await readdir(dir, { recursive: true })) if (file.endsWith(".yaml")) await writeFile(join(dir, file), (await readFile(join(dir, file), "utf-8")).replace(entry, "$1"));
  clearModelCache();
};

describe("what both branches did to one element (#2935)", () => {
  it("one that the other branch deleted and this one moved stays with its links, and goes by the call the entry gives", async () => {
    await merge([() => remove(OTHER), () => edit(THIRD, "edited there")], [() => rename(OTHER, SPARE)]);
    await land();
    expect(await places()).toEqual({ spare: "other", thing: "thing", third: "third" });
    expect(await links()).toEqual(["shop spare", "spare buyer", "thing buyer"]);
    expect(await listed()).toEqual(["removed-there-changed-here spare"]);
    await doAsSaid(SPARE);
    expect(await places()).toEqual({ thing: "thing", third: "third" });
    expect(await listed()).toEqual([]);
  });

  it("one that the other branch moved and this one deleted is listed, and takeTheirs adds it with its links", async () => {
    await merge([() => rename(OTHER, SPARE), () => edit(THIRD, "edited there")], [() => remove(OTHER)]);
    await land();
    expect(await places()).toEqual({ thing: "thing", third: "third" });
    expect(await listed()).toEqual(["changed-there-removed-here spare"]);
    expect(await listed({ takeTheirs: [SPARE] })).toEqual([]);
    await again({ takeTheirs: [SPARE] });
    expect(await places()).toEqual({ spare: "other", thing: "thing", third: "third" });
    expect(await links()).toEqual(["shop spare", "spare buyer", "thing buyer"]);
  });

  it("one that the other branch deleted and this one linked stays, and is listed", async () => {
    await merge([() => remove(OTHER), () => edit(THIRD, "edited there")], [() => link(OTHER, SELLER)]);
    await land();
    expect(await listed()).toEqual(["removed-there-changed-here other"]);
    expect(await links()).toEqual(["other buyer", "other seller", "shop other", "thing buyer"]);
  });

  it("an edit there reaches the element where this branch has moved it", async () => {
    await merge([() => edit(OTHER, "edited there"), () => link(OTHER, SELLER)], [() => rename(OTHER, SPARE)]);
    await land();
    expect(await listed()).toEqual([]);
    expect(await says(SPARE)).toBe("edited there");
    expect(await links()).toEqual(["shop spare", "spare buyer", "spare seller", "thing buyer"]);
  });

  it("a link removed there from an element this branch renamed goes", async () => {
    await merge([() => w.ok("relationship_delete", { source: OTHER, predicate: "serves", target: "product.persona.buyer" })], [() => rename(OTHER, SPARE)]);
    await land();
    expect(await links()).toEqual(["shop spare", "thing buyer"]);
  });

  it("a new element at an id this branch gave to another isn't put on that one, nor its links, and comes once the id is free", async () => {
    await merge([() => add("spare", "new there"), () => link(THING, SELLER), () => link(SPARE, SELLER)], [() => rename(OTHER, SPARE)]);
    await land();
    expect(await links()).toEqual(["shop spare", "spare buyer", "thing buyer", "thing seller"]);
    expect(await listed()).toEqual(["id-taken-here spare", "endpoint-missing-here spare --serves--> product.persona.seller"]);
    await doAsSaid(SPARE);
    await again();
    expect(await listed()).toEqual([]);
    expect(await places()).toEqual({ spare: "spare", "spare-2": "other", thing: "thing", third: "third" });
    expect(await says(SPARE)).toBe("new there");
    expect(await links()).toEqual(["shop spare-2", "spare seller", "spare-2 buyer", "thing buyer", "thing seller"]);
  });

  it("two elements that changed places there, one of them edited here, change places by the calls given", async () => {
    const swap = [() => rename(OTHER, SPARE), () => rename(THING, OTHER), () => rename(SPARE, THING)];
    await merge([...swap, () => edit(THIRD, "edited there")], [() => edit(THING, "edited here")]);
    await land();
    expect(await listed()).toEqual(["moved-there-changed-here other", "moved-there-changed-here thing"]);
    await doAsSaid(OTHER);
    expect(await listed()).toEqual(["moved-there-changed-here thing"]);
    await doAsSaid(THING);
    expect(await listed()).toEqual([]);
    expect(await places()).toEqual({ other: "thing", thing: "other", third: "third" });
    expect(await links()).toEqual(["other buyer", "shop thing", "thing buyer"]);
  });

  it("one without a stored id is known where the other branch moved it", async () => {
    await dropId(OTHER);
    await merge([() => rename(OTHER, SPARE)], [() => link(OTHER, SELLER)]);
    await land();
    expect(await listed()).toEqual([]);
    expect(await places()).toEqual({ spare: "other", thing: "thing", third: "third" });
    expect(await links()).toEqual(["shop spare", "spare buyer", "spare seller", "thing buyer"]);
  });

  /** Two moves there, by way of an id that no branch has: the stored id it has then says nothing of where it was. */
  const movedTwice = async () => {
    await dropId(OTHER);
    await merge([() => rename(OTHER, EXTRA), () => edit(THIRD, "edited there")], [], undefined, async () => landed(() => rename(EXTRA, SPARE)));
    await land();
    expect(await places()).toEqual({ other: "other", thing: "thing", third: "third" });
    expect(await listed()).toContain("unclear-which-element other");
  };

  it("one without a stored id that can't be told stays and is listed, and follows by the call given", async () => {
    await movedTwice();
    await doAsSaid(OTHER);
    expect(await listed()).toEqual([]);
    expect(await links()).toEqual(["shop spare", "spare buyer", "thing buyer"]);
  });

  it("a link the other branch removed from one this branch can't tell is listed, and goes by the call given", async () => {
    await dropId(OTHER);
    const unlink = () => w.ok("relationship_delete", { source: OTHER, predicate: "serves", target: "product.persona.buyer" });
    await merge([unlink, () => edit(THIRD, "edited there")], [() => rename(OTHER, EXTRA)], async () => { await landed(() => rename(EXTRA, SPARE)); commit(); });
    await land();
    expect(await listed()).toEqual(["unclear-which-element spare --serves--> product.persona.buyer"]);
    await doAsSaid((await overlaps())[0]!.id);
    expect(await links()).toEqual(["shop spare", "thing buyer"]);
    expect(await listed()).toEqual([]);
  });

  it("one that can't be told is added as another by takeTheirs", async () => {
    await movedTwice();
    await again({ takeTheirs: [SPARE] });
    expect(Object.keys(await places())).toEqual(["spare", "thing", "third"]);
    expect(await listed()).toEqual([]);
  });

  it("a pairing accepted onto an element the other branch moved gives it both: the move and the pairing's accepted gaps", async () => {
    const source = { sourceFile: "src/o.ts", sourceSymbol: "one", sourceProvenance: "manual" };
    await landed(() => w.ok("model_update", { id: OTHER, ...source }));
    await merge([
      () => rename(OTHER, SPARE),
      () => w.ok("model_add", { layer: "product", type: "feature", name: "extra", description: "new", attributes: { priority: "low", status: "planned" }, ...source }),
      () => w.ok("gap_accept", { elementId: EXTRA, direction: "outgoing", predicate: "depends-on", otherType: "product.feature", reason: "no" }),
      () => link(EXTRA, SELLER),
    ]);
    await again({ acceptPairings: [EXTRA] });
    expect(await places()).toEqual({ spare: "other", thing: "thing", third: "third" });
    expect(await links()).toEqual(["shop spare", "spare buyer", "spare seller", "thing buyer"]);
    expect((await (await Model.load(w.rootPath)).getBaseLayer("product"))!.getElement(SPARE)!.accepted_gaps).toHaveLength(1);
  });

  it("nothing is staged on two elements that share a stored id here, and it is once one has the id the entry gives", async () => {
    const id = (await storedId(OTHER))!;
    await merge([() => edit(OTHER, "edited there"), () => edit(THING, "there too"), () => link(OTHER, SELLER), () => edit(THIRD, "edited there")], [], async () => { await giveId(OTHER, id, (await storedId(THING))!); commit(); });
    await land();
    expect(await says(THIRD)).toBe("edited there");
    expect(await says(OTHER)).toBe("start-other");
    expect((await listed()).sort()).toEqual(["endpoint-missing-here other --serves--> product.persona.seller", "unclear-which-element other", "unclear-which-element thing"]);
    const [, give, held] = /Give it `id: (\S+)` .* in place of `id: (\S+)`/.exec((await overlaps()).find((entry) => entry.id === OTHER)!.detail)!;
    expect(give).toBe(id);
    await giveId(OTHER, held!, give!);
    commit();
    await again();
    expect([await says(OTHER), await says(THING)]).toEqual(["edited there", "there too"]);
    expect(await links()).toEqual(["other buyer", "other seller", "shop other", "thing buyer"]);
    expect(await listed()).toEqual([]);
  });

  const [NEEDS_NONE, SERVES_NONE] = [{ direction: "outgoing", predicate: "depends-on", otherType: "product.feature" }, { direction: "outgoing", predicate: "serves", otherType: "product.persona" }];
  const gap = (element: string, which: typeof NEEDS_NONE) => w.ok("gap_accept", { element, ...which, reason: "no" });
  const gapsOf = async (id: string) => ((await (await Model.load(w.rootPath)).getBaseLayer("product"))!.getElement(id)!.accepted_gaps ?? []).map((one) => one.predicate).sort();
  for (const [who, reopens, accepts] of [["there", 0, 1], ["here", 1, 0]] as const) {
    it(`an accepted gap reopened ${who} stays reopened where the other branch accepted another`, async () => {
      await landed(() => gap(THIRD, NEEDS_NONE));
      const acts: Act[][] = [[], []];
      acts[reopens]!.push(() => w.ok("gap_reopen", { element: THIRD, ...NEEDS_NONE }));
      acts[accepts]!.push(() => gap(THIRD, SERVES_NONE));
      await merge(acts[0]!, acts[1]!);
      await land();
      expect(await gapsOf(THIRD)).toEqual(["serves"]);
      expect(await listed()).toEqual([]);
    });
  }

  it("one that the other branch deleted and this one gave another type stays, and is listed", async () => {
    await merge([() => remove(THIRD), () => edit(THING, "edited there too")], [() => w.ok("model_update", { id: THIRD, type: "softwarecapability", attributes: { status: "planned" } })]);
    await land();
    expect(await listed()).toEqual(["removed-there-changed-here product.softwarecapability.third"]);
  });

  it("one given another type there has it here", async () => {
    await merge([() => w.ok("model_update", { id: THIRD, type: "softwarecapability", attributes: { status: "planned" } })]);
    await land();
    expect(Object.keys(await places())).not.toContain("third");
    expect(await says("product.softwarecapability.third")).toBe("start-third");
    expect(await listed()).toEqual([]);
  });

  it("an edit there on one this branch gave another type is listed, and not staged", async () => {
    await merge([() => edit(THIRD, "edited there"), () => edit(THING, "edited there too")], [() => w.ok("model_update", { id: THIRD, type: "softwarecapability", attributes: { status: "planned" } })]);
    await land();
    expect(await listed()).toEqual(["changed-on-both-sides product.softwarecapability.third"]);
  });

  it("one without a stored id that both branches moved is listed as that, and follows by the call given", async () => {
    await dropId(OTHER);
    const HERE = "product.feature.here";
    await merge([() => rename(OTHER, EXTRA), () => edit(THIRD, "edited there")], [() => rename(OTHER, "product.feature.by-way")], async () => { await landed(() => rename("product.feature.by-way", HERE)); commit(); }, async () => landed(() => rename(EXTRA, SPARE)));
    await land();
    const [entry] = await overlaps();
    expect(entry).toMatchObject({ kind: "unclear-which-element", id: SPARE });
    expect(entry!.detail).not.toContain("removed");
    await doAsSaid(SPARE);
    expect(await places()).toEqual({ spare: "other", thing: "thing", third: "third" });
  });

  it("the copy is the one to get another stored id, also where only the element it was copied from changed there", async () => {
    const id = (await storedId(OTHER))!;
    await merge([() => edit(THING, "edited there"), () => edit(THIRD, "edited there")], [], async () => { await giveId(OTHER, id, (await storedId(THING))!); commit(); });
    await land();
    const [entry] = await overlaps();
    expect(entry).toMatchObject({ kind: "unclear-which-element", id: THING });
    expect(entry!.detail).toContain(`${OTHER} has the stored id of another element here (${THING}). Give it \`id: ${id}\``);
  });

  it("what both branches added is listed where it shares a stored id here", async () => {
    await merge([() => add("spare", "new there"), () => edit(THIRD, "edited there")], [() => add("spare", "new here")], async () => { await giveId(SPARE, (await storedId(SPARE))!, (await storedId(THING))!); commit(); });
    await land();
    expect(await says(SPARE)).toBe("new here");
    expect(await listed()).toEqual(["unclear-which-element spare"]);
  });

  it("one id names one element in takeTheirs, also where another took the id of the one removed here", async () => {
    await merge([() => edit(THING, "thing there"), () => edit(OTHER, "other there"), () => edit(THIRD, "edited there")], [() => remove(THING), () => rename(OTHER, THING), () => edit(THING, "other here")]);
    await land();
    expect(await listed()).toEqual(["changed-there-removed-here thing", "changed-on-both-sides thing"]);
    expect(await listed({ takeTheirs: [THING] })).toEqual(["changed-there-removed-here thing"]);
    await doAsSaid(THING);
    await again({ takeTheirs: [THING] });
    expect([await says(THING), await says("product.feature.thing-2")]).toEqual(["thing there", "other here"]);
  });

  it("a link is not put on a copy where another element with a link to the same target moves", async () => {
    const id = (await storedId(OTHER))!;
    await landed(() => link(THIRD, "product.persona.buyer"));
    await merge([() => rename(THIRD, SPARE)], [() => w.ok("relationship_delete", { source: OTHER, predicate: "serves", target: "product.persona.buyer" })], async () => { await giveId(OTHER, id, (await storedId(THING))!); commit(); });
    expect(await links()).toEqual(["shop other", "thing buyer", "third buyer"]);
    expect(await listed()).toEqual(["unclear-which-element third"]);
    await giveId(OTHER, (await storedId(THING))!, id);
    commit();
    await again();
    expect(await links()).toEqual(["shop other", "spare buyer", "thing buyer"]);
  });

  it("of several with one source, none goes before it is decided which the other branch's is, and takeTheirs adds it", async () => {
    const source = { sourceFile: "src/o.ts", sourceSymbol: "one", sourceProvenance: "manual" };
    await landed(() => w.ok("model_update", { id: OTHER, ...source }), () => w.ok("model_update", { id: THIRD, ...source }));
    await merge([() => remove(OTHER), () => w.ok("model_add", { layer: "product", type: "feature", name: "extra", description: "new", attributes: { priority: "low", status: "planned" }, ...source }), () => link(EXTRA, SELLER), () => edit(THING, "edited there")]);
    await land();
    expect(await listed()).toEqual(["waits-on-pairing other", "waits-on-pairing extra --serves--> product.persona.seller"]);
    await again({ takeTheirs: [EXTRA] });
    expect(Object.keys(await places())).toEqual(["extra", "thing", "third"]);
    expect(await links()).toEqual(["extra seller", "thing buyer"]);
  });

  it("references written in the model file are merged as the other fields are", async () => {
    const refer = async (to: string) => {
      const dir = join(w.rootPath, "documentation-robotics", "model");
      for (const file of await readdir(dir, { recursive: true })) {
        if (!file.endsWith(".yaml")) continue;
        const text = await readFile(join(dir, file), "utf-8");
        const entry = /(product\.feature\.other:\n)(\s+)/;
        if (/^product\.feature\.other:/m.test(text)) await writeFile(join(dir, file), text.replace(entry, (_all, start, indent) => `${start}${indent}references:\n${indent}  - source: product.feature.other\n${indent}    target: "${to}"\n${indent}    type: uses\n${indent}`));
      }
      clearModelCache();
    };
    await merge([() => edit(THIRD, "edited there")], [], undefined, () => refer(THING));
    await land();
    expect((await (await Model.load(w.rootPath)).getBaseLayer("product"))!.getElement(OTHER)!.references).toHaveLength(1);
    expect(await listed()).toEqual([]);
  });

  const CAPABILITY = "product.softwarecapability.third";
  const retype = (id = THIRD) => w.ok("model_update", { id, type: "softwarecapability", attributes: { status: "planned" } });

  it("one given another type there stays where this branch linked it, and follows once the links the entry names are removed", async () => {
    await merge([() => retype(), () => edit(THING, "edited there")], [() => link(THIRD, SELLER)]);
    await land();
    const [entry, ...rest] = await overlaps();
    expect([entry!.kind, entry!.id, rest]).toEqual(["moved-there-changed-here", CAPABILITY, []]);
    expect(entry!.detail).toContain(`relationship_delete: ${THIRD} --serves--> ${SELLER}`);
    await landed(() => w.ok("relationship_delete", { source: THIRD, predicate: "serves", target: SELLER }));
    commit();
    await again();
    expect(await says(CAPABILITY)).toBe("start-third");
    expect(await listed()).toEqual([]);
  });

  it("a link made there to one that has another type on the other branch is listed, and not staged", async () => {
    await merge([() => link(THIRD, SELLER), () => edit(THING, "edited there")], [() => retype()]);
    await land();
    expect(await says(THING)).toBe("edited there");
    expect(await listed()).toEqual([`endpoint-missing-here third --serves--> ${SELLER}`]);
  });

  it("a link made there to one given another type there waits for the move where it is edited here", async () => {
    await merge([() => retype(), () => w.ok("relationship_add", { source: THING, predicate: "realizes", target: CAPABILITY }), () => edit(THING, "edited there")], [() => edit(THIRD, "edited here")]);
    await land();
    expect((await listed()).sort()).toEqual([`endpoint-missing-here thing --realizes--> ${CAPABILITY}`, `moved-there-changed-here ${CAPABILITY}`]);
    await doAsSaid(CAPABILITY);
    await again();
    expect(await links()).toContain("thing third");
    expect(await says(CAPABILITY)).toBe("edited here");
  });

  it("the call to free an id for a new element gives the type its holder has there", async () => {
    await merge([() => retype(), () => add("third", "new there")], [() => edit(THIRD, "edited here")]);
    await land().catch(() => {});
    const entry = (await overlaps()).find(({ kind }) => kind === "id-taken-here")!;
    await doAsSaid(entry.id);
    await again();
    expect([await says(CAPABILITY), await says(THIRD)]).toEqual(["edited here", "new there"]);
  });

  it("one without a stored id, moved and given another type there, is listed where this branch deleted it", async () => {
    await dropId(THIRD);
    await merge([() => rename(THIRD, EXTRA), () => edit(THING, "edited there")], [() => remove(THIRD)], undefined, async () => landed(() => retype(EXTRA)));
    await land();
    expect(await listed()).toEqual(["changed-there-removed-here product.softwarecapability.extra"]);
  });

  const SOURCE = { sourceFile: "src/o.ts", sourceSymbol: "one", sourceProvenance: "manual" };
  const addAt = (name: string) => w.ok("model_add", { layer: "product", type: "feature", name, description: `new ${name}`, attributes: { priority: "low", status: "planned" }, ...SOURCE });

  it("a pairing that isn't accepted says how to add the element where its id is another's here", async () => {
    await landed(() => w.ok("model_update", { id: OTHER, ...SOURCE }));
    await merge([() => addAt("extra"), () => link(EXTRA, SELLER), () => edit(THIRD, "edited there")], [() => rename(THING, EXTRA), () => edit(EXTRA, "edited here")]);
    await land();
    const held = (await overlaps()).find(({ id }) => id.startsWith(EXTRA) && id.includes("--serves-->"))!;
    await doAsSaid(held.id);
    await again({ takeTheirs: [EXTRA] });
    expect([await says(EXTRA), await says("product.feature.extra-2")]).toEqual(["new extra", "edited here"]);
    expect(await links()).toContain("extra seller");
  });

  it("two pairings accepted onto one element give it the links and gaps of both, and no link to itself", async () => {
    await landed(() => w.ok("model_update", { id: OTHER, ...SOURCE }));
    await merge([
      () => addAt("extra"), () => gap(EXTRA, NEEDS_NONE),
      () => addAt("spare"), () => link(SPARE, SELLER),
      () => w.ok("relationship_add", { source: SPARE, predicate: "depends-on", target: OTHER }),
    ]);
    await again({ acceptPairings: true });
    expect(Object.keys(await places())).toEqual(["other", "thing", "third"]);
    expect(await gapsOf(OTHER)).toEqual(["depends-on"]);
    expect(await links()).toEqual(["other buyer", "other seller", "shop other", "thing buyer"]);
    expect(await listed({ acceptPairings: true })).toEqual(["endpoint-missing-here spare --depends-on--> other"]);
  });

  it("an accepted pairing's gaps come where the element has another type there, and one reopened here doesn't", async () => {
    await landed(() => w.ok("model_update", { id: THIRD, ...SOURCE }), () => gap(THIRD, SERVES_NONE));
    await merge([() => retype(), () => addAt("extra"), () => gap(EXTRA, NEEDS_NONE), () => gap(EXTRA, SERVES_NONE)], [() => edit(THIRD, "edited here"), () => w.ok("gap_reopen", { element: THIRD, ...SERVES_NONE })]);
    await again({ acceptPairings: true });
    expect(await gapsOf(THIRD)).toEqual(["depends-on"]);
  });
});
