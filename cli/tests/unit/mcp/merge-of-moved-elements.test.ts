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
    expect(JSON.parse(result.content[0]!.text).overlaps.listed.map(({ kind, id }: { kind: string; id: string }) => [kind, id])).toEqual([["moved-there-changed-here", SPARE], ["added-on-both-sides", OTHER]]);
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
    const result = await merge([() => remove(OTHER), () => rename(THING, OTHER)], [() => link(OTHER, SELLER)]);
    expect(JSON.parse(result.content[0]!.text).counts.relationshipsRemoved).toBe(3);
  });

  it("an element copied by hand there, stored id and all, comes as a new one, and the first keeps its links", async () => {
    const copy = () => w.ok("model_add", { layer: "product", type: "feature", name: "extra", description: "copy", attributes: { priority: "low", status: "planned" } });
    await merge([copy], [], undefined, async () => giveId("product.feature.extra", (await storedId("product.feature.extra"))!, (await storedId(THING))!));
    await w.ok("changeset_commit", { changeset: "merged" });
    expect(Object.keys(await places())).toEqual(["extra", "other", "thing", "third"]);
    expect(await links()).toEqual(["other buyer", "shop other", "thing buyer"]);
  });

  it("an element whose id one that stays here would take isn't deleted where its stored id can't say what became of it", async () => {
    const swapped = [() => rename(OTHER, SPARE), () => rename(THING, OTHER), () => rename(SPARE, THING)];
    const result = await merge([...swapped, () => w.ok("model_update", { id: "product.persona.buyer", description: "there" })], [() => edit(THING, "edited here")], undefined, async () => giveId(THIRD, (await storedId(THIRD))!, (await storedId(THING))!));
    expect(JSON.parse(result.content[0]!.text).overlaps.listed.map(({ kind, id }: { kind: string; id: string }) => `${kind} ${id}`)).toContain(`removed-there-changed-here ${OTHER}`);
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
