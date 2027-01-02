/**
 * What dr 0.25.0 staged, where another branch, the base or a changeset it depends on changed the same elements (#2866).
 * Its rows name no element and leave some links out, so each order here lands as it was meant, or is refused with both
 * elements named, and then what the refusal says is done as it is printed. The rows are those the released 0.25.0 stages
 * for the calls named beside them, written here in short (`by25`).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { MovingElements } from "../../helpers/moving-elements.js";

const [THING, OTHER, THIRD, SPARE, EXTRA] = ["thing", "other", "third", "spare", "extra"].map((name) => `product.feature.${name}`);
const [BUYER, SELLER, SHOP] = ["product.persona.buyer", "product.persona.seller", "application.applicationservice.shop"];

let w: MovingElements;
type Act = () => Promise<unknown>;
const ends = (source: string, target: string) => ({ source, target, predicate: target.includes("persona") ? "serves" : source === SHOP ? "realizes" : "depends-on" });
const link = (source: string, target: string, note?: string) => w.ok("relationship_add", { ...ends(source, target), ...(note ? { properties: { note } } : {}) });
const unlink = (source: string, target: string) => w.ok("relationship_delete", ends(source, target));
const rename = (id: string, newId: string) => w.ok("model_update", { id, newId });
const edit = (id: string, description: string) => w.ok("model_update", { id, description });
const remove = (id: string) => w.ok("model_delete", { id, force: true });
const make = (name: string) => w.ok("model_add", { layer: "product", type: "feature", name, description: "made", attributes: { priority: "low", status: "planned" } });
const unstage = (...changes: Array<Record<string, string>>) => w.ok("changeset_unstage", { changeset: "plan", changes });
/**
 * Adds what 0.25.0 stages to the plan, and drops the fields it doesn't know from what is there, as it does. One text for
 * each write: "- thing serves buyer" and "+ ..." are links (with the note after a colon), "add spare: third" puts that
 * element there, "other: thing" gives an id to one, and "delete third: other" takes one out, both with the stored id of
 * the one the base has there.
 */
const by25 = async (...writes: string[]) => {
  const layer = await (await Model.load(w.rootPath)).getBaseLayer("product");
  const known = Object.fromEntries(layer!.listElements().map((element) => [element.name, element.toSpecNode ? element.toSpecNode() : element])) as Record<string, any>;
  const pathOf = (name: string) => (name === "shop" ? SHOP : `product.${["buyer", "seller"].includes(name) ? "persona" : "feature"}.${name}`);
  await w.forgetElements();
  await w.rewriteStaged("plan", (rows) => {
    let last = Math.max(0, ...rows.map((row) => row.sequenceNumber));
    const start = Date.now();
    const made = writes.flatMap((write, step) => write.split("; ").map((text) => {
      const [what, note] = text.split(": ") as [string, string | undefined];
      const words = what.split(" ");
      const at = { timestamp: new Date(start + step * 40).toISOString(), sequenceNumber: ++last };
      if (words[0] === "-" || words[0] === "+") {
        const [source, predicate, target] = [pathOf(words[1]!), words[2]!, pathOf(words[3]!)];
        const row = { source, target, predicate, layer: source.split(".")[0], ...(words[1] === "shop" ? { targetLayer: "product" } : {}), ...(note ? { properties: { note } } : {}) };
        return { type: words[0] === "-" ? "relationship-delete" : "relationship-add", elementId: `${source}::${predicate}::${target}`, layerName: row.layer, [words[0] === "-" ? "before" : "after"]: row, ...at };
      }
      const [elementId, there] = [pathOf(words.at(-1)!), known[words.at(-1)!]];
      const put = { ...known[note!], path: elementId, id: there?.id ?? known[note!].id };
      const type = words.length === 1 ? "update" : words[0]!;
      return { type, elementId, layerName: "product", ...(type === "update" ? { before: there, after: put } : type === "add" ? { after: { ...put, id: randomUUID() } } : { before: put }), ...at };
    }));
    // An id given to another has no delete left, and a link removed and made again as it was has no row.
    const undoes = (one: any, row: any) => one.elementId === row.elementId && one.type === "relationship-add" && row.type === "relationship-delete" && isDeepStrictEqual(one.after, row.before);
    const isOver = (row: any) => made.some((one) => undoes(one, row) || (one.elementId === row.elementId && one.type === "update" && row.type === "delete"));
    return [...rows.filter((row) => !isOver(row)), ...made.filter((one) => !rows.some((row) => undoes(one, row)))];
  });  clearModelCache();
};
const inBase = async (...acts: Act[]) => {
  await w.ok("changeset_create", { name: "since", description: "The base" });
  for (const act of acts) await act();
  await w.ok("changeset_commit", { changeset: "since" });
  await w.ok("changeset_activate", { changeset: "plan" });
};
const land = async (changeset = "plan") => {
  const answer = await w.call("changeset_commit", { changeset });
  return answer.isError ? (JSON.parse(answer.content[0].text).error as string) : "landed";
};

const git = (...args: string[]) => {
  const run = spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: w.rootPath, encoding: "utf-8" });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stdout}${run.stderr}`);
};
const commit = () => { git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", "x"); };
const open = async () => { clearModelCache(); await w.ok("changeset_activate", { changeset: "plan" }); };
const merged = async (into: string, one: Act, two: Act) => {
  await writeFile(join(w.rootPath, ".gitignore"), ".dr/\n");
  git("init", "-q", "-b", "main");
  commit();
  for (const [branch, act] of [["one", one], ["two", two]] as const) {
    git("checkout", "-q", "-b", branch, "main");
    await open();
    await act();
    commit();
  }
  git("checkout", "-q", into);
  git("merge", "-q", "--no-edit", into === "one" ? "two" : "one");
  await open();
};

/** Where each element of the base is, by the name it was made with, and the links by those names. */
const base = async () => {
  const at = Object.fromEntries(Object.entries(await w.places("base")).map(([id, held]) => [held.who, id.split(".").at(-1)!]));
  const short = (key: string) => key.replace(/product\.persona\.|application\.applicationservice\./g, "");
  return { at, links: [...(await w.notes("base")).keys()].map(short).sort() };
};
const LINKS = ["other depends-on third", "other serves buyer", "shop realizes other", "thing depends-on other", "thing serves buyer", "third serves seller"];
/** `delete other`, then `rename thing to other`. */
const DELETE_OTHER = "delete other: other; - other serves buyer; - shop realizes other; - other depends-on third: ot; - thing depends-on other: to";
const THING_TO_OTHER = "delete thing: thing; - thing serves buyer; other: thing; + other serves buyer";
/** The base with these elements elsewhere, or gone with their links (null), and without the links `no` names. */
const left = (moved: Record<string, string | null>, ...no: string[]) => {
  const at = Object.fromEntries(Object.entries({ thing: "thing", other: "other", third: "third", ...moved }).filter(([, id]) => id));
  return { at, links: LINKS.filter((key) => !no.includes(key) && !key.split(" ").some((end) => moved[end] === null)) };
};

beforeEach(async () => {
  w = await MovingElements.create(0);
  await w.ok("changeset_create", { name: "links", description: "Links" });
  await link(THING, OTHER, "to");
  await link(OTHER, THIRD, "ot");
  await link(THIRD, SELLER, "ts");
  await w.ok("changeset_commit", { changeset: "links" });
  await w.ok("changeset_create", { name: "plan", description: "The plan" });
});
afterEach(() => w.remove());

for (const into of ["one", "two"]) {
  describe(`merged into ${into}`, () => {
    it("one branch deletes an element, and the other deletes it and gives its id to another", async () => {
      await merged(into, async () => { await by25(DELETE_OTHER); await by25(THING_TO_OTHER); }, () => remove(OTHER));
      const said = await land();
      expect(said).toContain('one branch of the plan deletes "other" (product.feature.other), and on another an older version of dr gave its id to "thing"');
      expect(said).toContain(`changeset_unstage the changes of ${OTHER}, ${THING} in one call, then stage them again`);
      await unstage({ elementId: OTHER }, { elementId: THING });
      await remove(OTHER);
      await rename(THING, OTHER);
      expect(await land()).toBe("landed");
      expect(await base()).toEqual(left({ other: null, thing: "other" }));
    });

    it("one branch moves an element, and the other deletes it and gives its id to another", async () => {
      await merged(into, async () => { await by25(DELETE_OTHER); await by25(THING_TO_OTHER); }, () => rename(OTHER, SPARE));
      const said = await land();
      expect(said).toContain(`changeset_unstage the changes of ${OTHER}, ${SPARE}, ${THING} in one call`);
      expect(said).toContain("whether that was on purpose, and another branch of the plan still has the link");
      const elements = { changes: [OTHER, SPARE, THING].map((elementId) => ({ elementId })) };
      // Until each link in doubt is unstaged the elements can't be: the plan would lose what says that it is.
      for (const [source, target] of [[OTHER, SPARE], [SHOP, SPARE], [SPARE, THIRD]] as const) {
        const refused = await w.call("changeset_unstage", { changeset: "plan", ...elements });
        expect(refused.isError ? refused.content[0].text : "unstaged").toContain("Nothing was staged: the plan removes the link");
        await unstage({ source, target });
      }
      await unstage(...elements.changes);
      await rename(OTHER, SPARE);
      await rename(THING, OTHER);
      expect(await land()).toBe("landed");
      expect(await base()).toEqual(left({ other: "spare", thing: "other" }));
    });

    it("an element deleted before the branches, whose id one gives to another", async () => {
      await remove(OTHER);
      await merged(into, () => by25(THING_TO_OTHER), () => edit(THIRD, "z"));
      expect(await land()).toBe("landed");
      expect(await base()).toEqual(left({ other: null, thing: "other" }));
    });

    it("one branch gives the id of a link's end to its other end", async () => {
      await merged(into, async () => { await remove(THIRD); await rename(OTHER, THIRD); }, () => by25("+ third depends-on other: n"));
      expect(await land()).toContain("an older version of dr has removed the plan's record of which elements its links were made on");
      await unstage({ source: THIRD, target: OTHER });
      expect(await land()).toBe("landed");
      expect(await base()).toEqual(left({ third: null, other: "third" }));
    });
  });
}

it("a link an older version removed after its element moved, once the base has moved the other end", async () => {
  await rename(THING, SPARE);
  // It takes out the row that made the link at the new id.
  await w.rewriteStaged("plan", (rows) => rows.filter((row) => row.elementId !== `${SPARE}::depends-on::${OTHER}`));
  await w.forgetElements();
  await inBase(() => rename(OTHER, EXTRA));
  const said = await land();
  expect(said).toContain(`Nothing has the id ${OTHER} now. changeset_unstage the link by source and target`);
  await unstage({ source: SPARE, target: OTHER });
  await unlink(SPARE, EXTRA);
  expect(await land()).toBe("landed");
  expect(await base()).toEqual(left({ thing: "spare", other: "extra" }, "thing depends-on other"));
});

it("a chain of renames whose end is deleted, by an older version alone", async () => {
  await by25(
    "- other depends-on third: ot; - third serves seller: ts; add spare: third; + spare serves seller: ts",
    "- shop realizes other; - thing depends-on other: to; third: other; + shop realizes third; + third serves buyer; + third depends-on spare: ot",
    "delete thing: thing; - thing serves buyer; other: thing; + other depends-on third: to",
    "delete third: other", "- shop realizes third", "- third serves buyer", "- third depends-on spare: ot"
  );
  expect(await land()).toBe("landed");
  expect(await base()).toEqual(left({ third: "spare", other: null, thing: "other" }));
});

it("two elements swapped and one deleted, by an older version alone", async () => {
  await by25(
    "- thing depends-on other: to",
    "- shop realizes other; - other depends-on third: ot; thing: other; + shop realizes thing; + thing depends-on third: ot",
    "other: thing; + other depends-on thing: to",
    "delete other: thing", "- other serves buyer", "- other depends-on thing: to"
  );
  expect(await land()).toBe("landed");
  expect(await base()).toEqual(left({ thing: null, other: "thing" }));
});

describe("two elements an older version swapped, one deleted since", () => {
  const swap = () => by25(
    "- thing depends-on other: to",
    "- shop realizes other; - other depends-on third: ot; thing: other; + shop realizes thing; + thing depends-on third: ot",
    "other: thing; + other depends-on thing: to"
  );
  it("the one now at the first id", async () => {
    await swap();
    await remove(THING);
    expect(await land()).toBe("landed");
    expect(await base()).toEqual(left({ other: null, thing: "other" }));
  });
  it("the one now at the second", async () => {
    await swap();
    await remove(OTHER);
    expect(await land()).toBe("landed");
    expect(await base()).toEqual(left({ thing: null, other: "thing" }));
  });
});

it("an element moved to an id and deleted there, before an older version moves another", async () => {
  await rename(OTHER, SPARE);
  await rename(THIRD, OTHER);
  await remove(OTHER);
  await by25("- thing depends-on spare: to; delete thing: thing; - thing serves buyer; third: thing; + third serves buyer; + third depends-on spare: to");
  expect(await land()).toBe("landed");
  expect(await base()).toEqual(left({ other: "spare", third: null, thing: "third" }));
});

it("elements and links in doubt together are taken back by the one call the refusal gives", async () => {
  await by25("- thing depends-on other: to", "- thing serves buyer", "delete third: third; - other depends-on third: ot; - third serves seller: ts; thing: third; + thing serves seller: ts; + other depends-on thing: ot");
  await inBase(() => rename(OTHER, EXTRA));
  const said = await land();
  const call = /changeset_unstage (\{"changes":\[.*?\]\}), then stage again/.exec(said)?.[1];
  expect(call).toContain(`{"elementId":"${THING}"},{"elementId":"${THIRD}"},{"source"`);
  await unstage(...JSON.parse(call!).changes);
  await remove(THING);
  await rename(THIRD, THING);
  expect(await land()).toBe("landed");
  expect(await base()).toEqual(left({ thing: null, third: "thing", other: "extra" }));
});

it("a link staged by an older version, whose element a changeset the plan depends on moves afterwards", async () => {
  await w.ok("changeset_create", { name: "next", description: "Next", dependsOn: ["plan"] });
  await link(THIRD, THING, "Q");
  await w.forgetElements();
  await w.ok("changeset_activate", { changeset: "plan" });
  await rename(THIRD, SPARE);
  await rename(OTHER, THIRD);
  expect(await land()).toBe("landed");
  await w.ok("changeset_activate", { changeset: "next" });
  const said = await land("next");
  expect(said).toContain("to another element since the plan was made");
  await w.ok("changeset_unstage", { changeset: "next", changes: [{ source: THIRD, target: THING }] });
  await link(SPARE, THING, "Q");
  expect(await land("next")).toBe("landed");
  expect(await base()).toEqual({ ...left({ third: "spare", other: "third" }), links: [...LINKS, "third depends-on thing"].sort() });
});

describe("an element that took an id, deleted there, and one made and deleted there again", () => {
  const takes: Record<string, [Act, ReturnType<typeof left>]> = {
    "a deleted one's id": [async () => { await remove(OTHER); await rename(THING, OTHER); }, left({ other: null, thing: null })],
    "the id of one it swapped with": [async () => { await rename(THING, SPARE); await rename(OTHER, THING); await rename(SPARE, OTHER); }, left({ thing: null, other: "thing" })],
    "the id of one moved on": [async () => { await rename(OTHER, SPARE); await rename(THING, OTHER); }, left({ thing: null, other: "spare" })],
  };
  for (const [name, [take, ends]] of Object.entries(takes)) {
    it(name, async () => {
      await take();
      await remove(OTHER);
      await make("other");
      await remove(OTHER);
      expect(await land()).toBe("landed");
      expect(await base()).toEqual(ends);
    });
  }
});

describe("a delete 0.25.0 stages or takes back after this version's changes", () => {
  it("takes a link's other properties along, with the removal they are one change with", async () => {
    await unlink(THIRD, SELLER);
    await link(THIRD, SELLER, "other");
    await by25("delete third: third; - other depends-on third: ot");
    await unstage({ elementId: THIRD });
    expect(await w.staged("plan")).toEqual([]);
    expect((await w.notes("base")).get("third serves product.persona.seller")).toEqual(["ts"]);
  });

  it("finds every removal that goes with an element after the delete at its id, as it reads which to take back", async () => {
    await remove(THING);
    await rename(OTHER, THING);
    await remove(THING);
    const rows = await w.staged("plan");
    const deleted = rows.find((row) => row.type === "delete" && row.elementId === THING).sequenceNumber;
    const gone = rows.filter((row) => row.type === "relationship-delete" && row.implied && row.elementId.includes("thing"));
    expect(gone.map((row) => row.elementId).sort()).toEqual([`${THING}::depends-on::${OTHER}`, `${THING}::serves::${BUYER}`]);
    for (const row of gone) expect(row.sequenceNumber).toBeGreaterThan(deleted);
  });
});
