/**
 * Every staged change of an element says which one it was made on (`Change.madeOn`, #2866), so that nothing works that out from
 * names, times and content. The model of `MovingElements`: thing and other serve the buyer, and the shop realizes other.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { deterministicUUID } from "../../../src/utils/id-generator.js";
import { atOneTime, MovingElements } from "../../helpers/moving-elements.js";

const [THING, OTHER, THIRD, SPARE, ONE, TWO] = ["thing", "other", "third", "spare", "one", "two"].map((name) => `product.feature.${name}`);

let w: MovingElements;
let bases = 0;
const rename = (id: string, newId: string) => w.ok("model_update", { id, newId });
const name = (id: string, to: string) => w.ok("model_update", { id, name: to });
const edit = (id: string, description: string) => w.ok("model_update", { id, description });
const remove = (id: string) => w.ok("model_delete", { id, force: true });
const feature = (named: string, description = "made") => ({ layer: "product", type: "feature", name: named, description, attributes: { priority: "low", status: "planned" } });
const inBase = async (...acts: Array<() => Promise<unknown>>) => {
  const since = `since-${++bases}`;
  await w.ok("changeset_create", { name: since, description: "The base" });
  for (const act of acts) await act();
  await w.ok("changeset_commit", { changeset: since });
  await w.ok("changeset_activate", { changeset: "plan" });
};
const land = async (): Promise<string> => {
  const result = await w.call("changeset_commit", { changeset: "plan" });
  return result.isError ? JSON.parse(result.content[0].text).error : "landed";
};
const takeBack = async (said: string) => w.ok("changeset_unstage", { changeset: "plan", ...JSON.parse(/changeset_unstage (\{\S*\})/.exec(said)![1]!) });
const places = async () => Object.fromEntries(Object.entries(await w.places("base")).map(([id, { name }]) => [id.split(".").at(-1)!, name]).sort());
const described = async (id: string) => (await (await Model.load(w.rootPath)).getBaseLayer("product"))!.getElement(id)?.description;
const storedIds = async () => {
  const layer = (await (await Model.load(w.rootPath)).getBaseLayer("product"))!;
  return Object.fromEntries(layer.listElements().map((element) => [element.path, element.id]));
};
/** The plan's changes of elements, each with what it says of its element. */
const rows = async () => (await w.staged("plan")).filter((change) => !change.type.startsWith("relationship-"));
const rewriteModel = async (to: (text: string) => string) => {
  const dir = join(w.rootPath, "documentation-robotics", "model");
  for (const file of await readdir(dir, { recursive: true })) {
    if (file.endsWith(".yaml")) await writeFile(join(dir, file), to(await readFile(join(dir, file), "utf-8")));
  }
  clearModelCache();
};

beforeEach(async () => {
  w = await MovingElements.create(0);
  await w.ok("changeset_create", { name: "plan", description: "The plan" });
});
afterEach(() => w.remove());

describe("what a write says of its element", () => {
  it("a new element, an edit and a delete have its stored id alone, and a rename the whole element with the path it had", async () => {
    const ids = await storedIds();
    await w.ok("model_add", { elements: [feature("one"), feature("two")] });
    await edit(THING, "edited");
    await remove(OTHER);
    await rename(THIRD, SPARE);
    const said = Object.fromEntries((await rows()).map((change) => [`${change.type} ${change.elementId}`, change]));
    for (const id of [ONE, TWO]) expect(said[`add ${id}`].madeOn).toEqual({ id: said[`add ${id}`].after.id });
    expect(said[`update ${THING}`].madeOn).toEqual({ id: ids[THING] });
    expect(said[`delete ${OTHER}`].madeOn).toEqual({ id: ids[OTHER] });
    expect(said[`delete ${THIRD}`].madeOn).toEqual({ id: ids[THIRD] });
    expect(said[`add ${SPARE}`].madeOn).toMatchObject({ id: ids[THIRD], path: THIRD, name: "third" });
  });

  it("stays as it is where a later call rewrites the change", async () => {
    const ids = await storedIds();
    await edit(THING, "edited");
    await name(THING, "other");
    await rename(THIRD, SPARE);
    await edit(SPARE, "edited after it moved");
    await remove(OTHER);
    await rename(THING, OTHER);
    await edit(OTHER, "and again");
    const said = Object.fromEntries((await rows()).map((change) => [`${change.type} ${change.elementId}`, change.madeOn]));
    expect(said[`add ${SPARE}`]).toMatchObject({ id: ids[THIRD], path: THIRD });
    expect(said[`update ${OTHER}`]).toMatchObject({ id: ids[THING], path: THING, name: "thing" });
    expect(said[`delete ${THING}`]).toEqual({ id: ids[THING] });
  });

  it("is left out where an older version staged the change and this one rewrites it: nobody knows", async () => {
    await edit(THING, "edited");
    await w.forgetElements();
    await edit(THING, "edited again");
    await edit(OTHER, "edited by this version");
    const said = Object.fromEntries((await rows()).map((change) => [change.elementId, change.madeOn]));
    expect(said[THING]).toBeUndefined();
    expect(said[OTHER]).toEqual({ id: (await storedIds())[OTHER] });
  });

  it("has an element's own id where an older version moved it there under the id of the one it replaced", async () => {
    const ids = await storedIds();
    await remove(OTHER);
    await rename(THING, OTHER);
    // 0.25.0 stages this so, with no record: the update at other has the stored id of the one that was there.
    await w.forgetElements();
    await remove(OTHER);
    const gone = (await rows()).filter((change) => change.type === "delete").map((change) => change.madeOn?.id);
    expect(gone).toContain(ids[THING]);
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ third: "third" });
  });

  it("is written in the same place each time, so that a later write leaves the line as it was", async () => {
    const lines = async () => {
      const dir = join(w.rootPath, "documentation-robotics", "changesets");
      const all = await Promise.all((await readdir(dir)).map((at) => readFile(join(dir, at, "changes.yaml"), "utf-8").catch(() => "")));
      return all.find((text) => text.includes("plan's"))!.split("\n").filter((line) => line.startsWith("- "));
    };
    await edit(THING, "the plan's");
    await w.ok("model_add", feature("one"));
    await remove(OTHER);
    const before = await lines();
    await edit(THIRD, "later");
    expect((await lines()).slice(0, before.length)).toEqual(before);
  });
});

describe("elements that a model file gives no stored id", () => {
  const strip = () => rewriteModel((text) => text.replace(/^( *)id: [0-9a-f]{8}-[0-9a-f-]{27}\n/gm, ""));

  it("have one made of their dotted id in the record, and the name they had is in the change", async () => {
    await strip();
    await edit(THING, "edited");
    await remove(OTHER);
    for (const change of await rows()) {
      expect(change.madeOn).toEqual({ id: deterministicUUID(change.elementId) });
      expect(change.before.name).toBe(change.elementId.split(".").at(-1));
    }
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ thing: "thing", third: "third" });
    expect(await described(THING)).toBe("edited");
  });

  it("a delete is refused where the base has one of another name there, and the two are named", async () => {
    await strip();
    await remove(THIRD);
    await rewriteModel((text) => text.replace(/name: third\b/g, "name: newcomer"));
    const said = await land();
    expect(said).toContain(`"third" (${THIRD})`);
    expect(said).toContain('"newcomer"');
    await takeBack(said);
    await remove(THIRD);
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ other: "other", thing: "thing" });
  });
});

describe("a base in which 0.25.0 swapped two elements and left the stored ids where they were", () => {
  const swapped = async () => {
    const ids = await storedIds();
    await inBase(async () => { await rename(THING, SPARE); await rename(OTHER, THING); await rename(SPARE, OTHER); });
    await rewriteModel((text) => text.replaceAll(ids[THING]!, "@").replaceAll(ids[OTHER]!, ids[THING]!).replaceAll("@", ids[OTHER]!));
    expect(await places()).toEqual({ other: "thing", thing: "other", third: "third" });
    expect((await storedIds())[THING]).toBe(ids[THING]);
  };

  for (const [what, act, lands] of [
    ["an edit", () => edit(THING, "edited"), async () => expect(await described(OTHER)).toBe("edited")],
    ["a delete", () => remove(THING), async () => expect(await places()).toEqual({ thing: "other", third: "third" })],
  ] as const) {
    it(`${what} is refused and both are named, and staged again on the one that is meant it lands`, async () => {
      await act();
      await swapped();
      const said = await land();
      expect(said).toContain(`"thing" (${THING})`);
      expect(said).toContain('"other"');
      await takeBack(said);
      await (what === "an edit" ? edit(OTHER, "edited") : remove(OTHER));
      expect(await land()).toBe("landed");
      await lands();
    });
  }

  it("an edit of an element the base only renamed lands on it", async () => {
    await edit(THING, "edited");
    await inBase(() => name(THING, "the thing"));
    expect(await land()).toBe("landed");
    expect(await places()).toMatchObject({ thing: "the thing" });
    expect(await described(THING)).toBe("edited");
  });
});

describe("two elements of the base with one stored id", () => {
  /** As a model file copied by hand leaves them: the one the plan found is at another id, under another name. */
  const copied = async () => {
    const ids = await storedIds();
    await inBase(() => rename(THING, SPARE), () => name(SPARE, "renamed"));
    await rewriteModel((text) => text.replaceAll(ids[OTHER]!, ids[THING]!));
  };

  for (const [what, act] of [["an edit", () => edit(THING, "edited")], ["a delete", () => remove(THING)], ["a move", () => rename(THING, ONE)]] as const) {
    it(`${what} is refused, naming both`, async () => {
      await act();
      await copied();
      const said = await land();
      expect(said).toContain(`"renamed" (${SPARE})`);
      expect(said).toContain(`"other" (${OTHER})`);
    });
  }
});

describe("an element the plan moves, where the base may have given its own the same name", () => {
  it("is refused where both were made in one write and read the same, and what it says lands it", async () => {
    await inBase(() => atOneTime(() => w.ok("model_add", { elements: [feature("one", "same"), feature("two", "same")] })));
    await remove(ONE);
    await rename(TWO, ONE);
    await name(ONE, "one of them");
    await inBase(() => name(ONE, "one of them"));
    const said = await land();
    expect(said).toContain(`"one" (${ONE})`);
    expect(said).toContain(`"two" (${TWO})`);
    await takeBack(said);
    await remove(ONE);
    await rename(TWO, ONE);
    await name(ONE, "one of them");
    expect(await land()).toBe("landed");
    expect(await places()).toMatchObject({ one: "one of them" });
    expect(Object.keys(await places())).not.toContain("two");
  });
});

describe("two elements of the base with one stored id, each where the plan found it", () => {
  const LINKS = async () => [...(await w.notes("base")).keys()].sort();
  const same = async () => {
    const ids = await storedIds();
    await rewriteModel((text) => text.replaceAll(ids[THING]!, ids[OTHER]!));
    return ids;
  };
  for (const [what, act] of [
    ["an edit", () => edit(THING, "edited")],
    ["a delete", () => remove(THING)],
    ["a move", () => rename(THING, SPARE)],
    ["a link made", () => w.ok("relationship_add", { source: THING, predicate: "serves", target: "product.persona.seller" })],
    ["a link removed", () => w.ok("relationship_delete", { source: OTHER, predicate: "serves", target: "product.persona.buyer" })],
  ] as const) {
    it(`${what} is refused, naming both, and no link moves`, async () => {
      await same();
      const links = await LINKS();
      await act();
      const said = await land();
      expect(said).toContain("with one stored id");
      expect(said).toContain(`"thing" (${THING})`);
      expect(said).toContain(`"other" (${OTHER})`);
      expect(await LINKS()).toEqual(links);
    });
  }

  it("lands once the other has the id that the refusal gives", async () => {
    const ids = await storedIds();
    const links = await LINKS();
    // Only the element's own entry in the model file: links name dotted ids.
    const give = (was: string, id: string) => rewriteModel((text) => text.replace(new RegExp(`(product\\.feature\\.other:[\\s\\S]*?\\n\\s+id: )${was}`), (_all, start) => `${start}${id}`));
    await give(ids[OTHER]!, ids[THING]!);
    await edit(THING, "edited");
    const [, named, id, was] = /give ("\S+" \(\S+\)) `id: (\S+)` in place of `id: (\S+)`/.exec(await land())!;
    expect(named).toBe(`"other" (${OTHER})`);
    expect(was).toBe(ids[THING]!);
    await give(was!, id!);
    expect((await storedIds())[OTHER]).toBe(id);
    expect(await land()).toBe("landed");
    expect(await described(THING)).toBe("edited");
    expect(await LINKS()).toEqual(links);
  });

  it("a plan that touches neither lands", async () => {
    await same();
    const links = await LINKS();
    await edit(THIRD, "edited");
    expect(await land()).toBe("landed");
    expect(await LINKS()).toEqual(links);
  });
});

describe("two elements that each got the other's name", () => {
  it("in the plan by plain edits, and in the base by their ids: refused, not taken as done", async () => {
    await w.remove();
    w = await MovingElements.create(0);
    await inBaseOf([feature("one"), feature("two")]);
    await name(ONE, "two");
    await name(TWO, "one");
    await inBase(() => rename(ONE, SPARE), () => rename(TWO, ONE), () => rename(SPARE, TWO));
    const said = await land();
    expect(said).toContain("the base now has");
    expect(said).toContain(`at ${TWO}`);
  });
  const inBaseOf = async (elements: unknown[]) => {
    await w.ok("changeset_create", { name: "made", description: "The base" });
    await w.ok("model_add", { elements });
    await w.ok("changeset_commit", { changeset: "made" });
    await w.ok("changeset_create", { name: "plan", description: "The plan" });
  };
});

describe("an edit of an element that the base has made again under its name", () => {
  it("names the one there now once it is edited again", async () => {
    await edit(OTHER, "edited");
    await inBase(() => remove(OTHER));
    await inBase(() => w.ok("model_add", feature("other")));
    await edit(OTHER, "edited again");
    const change = (await rows()).find((one) => one.elementId === OTHER)!;
    expect(change.madeOn).toEqual({ id: (await storedIds())[OTHER] });
  });
});
