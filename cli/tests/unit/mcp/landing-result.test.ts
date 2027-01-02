/**
 * What no landing may leave, however its rows came about: a link with nothing at one of its ends, an element there
 * twice, and an element of the base deleted for another (#2866). Each is refused, and what the refusal says is done.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { MovingElements } from "../../helpers/moving-elements.js";

const [THING, OTHER, THIRD, SPARE, EXTRA] = ["thing", "other", "third", "spare", "extra"].map((name) => `product.feature.${name}`);
const SELLER = "product.persona.seller";

let w: MovingElements;
type Act = () => Promise<unknown>;
const link = (source: string, target: string) => w.ok("relationship_add", { source, predicate: target === SELLER ? "serves" : "depends-on", target });
const rename = (id: string, newId: string) => w.ok("model_update", { id, newId });
const remove = (id: string) => w.ok("model_delete", { id, force: true });
const make = (name: string) => w.ok("model_add", { layer: "product", type: "feature", name, description: "made", attributes: { priority: "low", status: "planned" } });
const land = async () => {
  const answer = await w.call("changeset_commit", { changeset: "plan" });
  return answer.isError ? (JSON.parse(answer.content[0].text).error as string) : "landed";
};
const inBase = async (...acts: Act[]) => {
  await w.ok("changeset_create", { name: "since", description: "The base" });
  for (const act of acts) await act();
  await w.ok("changeset_commit", { changeset: "since" });
  await w.ok("changeset_activate", { changeset: "plan" });
};
/** Does what the refusal says, as it is printed. */
const doAsSaid = async (said: string) => {
  const args = /changeset_unstage (\{"changes":\[.*?\]\}|\{"elementId":"[^"]+"\})/.exec(said)?.[1];
  await w.ok("changeset_unstage", { changeset: "plan", ...JSON.parse(args ?? "{}") });
};
const places = async () => Object.fromEntries(Object.entries(await w.places("base")).map(([id, held]) => [id.split(".").at(-1)!, held.name]).sort());
const links = async () => [...(await w.notes("base")).keys()].filter((key) => key.includes("depends-on") || key.endsWith(SELLER));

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

beforeEach(async () => {
  w = await MovingElements.create(0);
  await w.ok("changeset_create", { name: "plan", description: "The plan" });
});
afterEach(() => w.remove());

describe("a link the plan makes to an element the base has deleted since", () => {
  it("whose other end the plan moves afterwards", async () => {
    await link(THIRD, THING);
    await inBase(() => remove(THING));
    await rename(THIRD, SPARE);
    const said = await land();
    expect(said).toContain(`nothing has the id ${THING} any more`);
    expect(said).toContain("changeset_unstage the link by source and target");
    await w.ok("changeset_unstage", { changeset: "plan", source: SPARE, target: THING });
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ other: "other", spare: "third" });
    expect(await links()).toEqual([]);
  });

  it("with nothing moved, is refused with the call that takes it back", async () => {
    await link(THIRD, THING);
    await inBase(() => remove(THING));
    const said = await land();
    expect(said).toContain(`Relationship target element '${THING}' not found: nothing would be at that end of ${THIRD} depends-on ${THING}`);
    await doAsSaid(said);
    expect(await w.staged("plan")).toEqual([]);
  });
});

describe("two branches of a plan that git merged", () => {
  const swap = async (one: string, two: string) => { await rename(one, SPARE); await rename(two, one); await rename(SPARE, two); };

  it("an element one branch moves on and another it deletes, both swapped before the branches", async () => {
    await swap(OTHER, THIRD);
    await merged("two", () => w.ok("model_update", { id: THING, description: "edited" }), async () => { await rename(OTHER, EXTRA); await remove(THIRD); });
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ extra: "third", thing: "thing" });
  });

  it("an element that each branch moves elsewhere", async () => {
    await inBase(() => link(THING, OTHER), () => link(OTHER, THIRD), () => link(THIRD, SELLER));
    await rename(THING, SPARE);
    await rename(THIRD, THING);
    await merged("two", () => rename(SPARE, THIRD), async () => { await rename(OTHER, THIRD); await rename(SPARE, OTHER); });
    const said = await land();
    expect(said).toContain(`the plan moves "thing" (${THING}) to ${THIRD} and to ${OTHER}, and it would be there twice`);
    // As it says: the plan's changes to the ids named, and what is meant staged again.
    await w.ok("changeset_unstage", { changeset: "plan", changes: [THING, THIRD, OTHER, SPARE].map((elementId) => ({ elementId })) });
    await rename(THING, SPARE);
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ other: "other", spare: "thing", third: "third" });
  });
});

describe("a delete, where the base has something else at the id", () => {
  it("an element of another name: refused, and asked for again it lands", async () => {
    await remove(THING);
    await inBase(() => w.ok("model_update", { id: THING, name: "Renamed" }));
    const said = await land();
    expect(said).toContain(`the plan deletes "thing" (${THING}), and the base now has "Renamed" there`);
    await doAsSaid(said);
    expect(await w.staged("plan")).toEqual([]);
    await remove(THING);
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ other: "other", third: "third" });
  });

  for (const [when, before] of [["", async () => {}], [", which the plan had moved away and back", async () => { await rename(THING, SPARE); await rename(SPARE, THING); }]] as const) {
    it(`one the base made again under its name${when}: refused, and asked for again it lands`, async () => {
      await before();
      await remove(THING);
      await inBase(() => remove(THING), () => make("thing"));
      const said = await land();
      expect(said).toContain(`the plan deletes "thing" (${THING}), and the base now has another element of that name there`);
      await w.ok("changeset_unstage", { changeset: "plan", elementId: THING });
      await remove(THING);
      expect(await land()).toBe("landed");
      expect(await places()).toEqual({ other: "other", third: "third" });
    });
  }

  it("one the plan replaced and the base moved away, where both then gave its id to the same element: refused", async () => {
    await remove(THIRD);
    await rename(THING, THIRD);
    await inBase(() => rename(THIRD, EXTRA), () => rename(THING, THIRD));
    const said = await land();
    expect(said).toContain(`the plan deletes "third" (${THIRD}) and gives its id to "thing" (${THING}), and the base has moved the first to ${EXTRA}`);
    await doAsSaid(said);
    await remove(EXTRA);
    expect(await land()).toBe("landed");
    expect(await places()).toEqual({ other: "other", third: "thing" });
  });

  it("an element the base only edited goes", async () => {
    await remove(THING);
    await inBase(() => w.ok("model_update", { id: THING, description: "edited" }));
    expect(await land()).toBe("landed");
  });
});

it("two elements of one name are no element that is there twice", async () => {
  await rename(THING, SPARE);
  await make("thing");
  expect(await land()).toBe("landed");
  expect(await places()).toEqual({ other: "other", spare: "thing", thing: "thing", third: "third" });
});

it("an element an older version left at two ids is seen by when it was created", async () => {
  await rename(THIRD, SPARE);
  await rename(THING, THIRD);
  await rename(SPARE, THING);
  // 0.25.0 leaves the stored id with the place, and no record of the move.
  await w.rewriteStaged("plan", (rows) => rows.filter((row) => row.elementId === THING).map((row) => ({ ...row, after: { ...row.after, id: row.before!.id } })));
  await w.forgetElements();
  const said = await land();
  expect(said).toContain(`"third" would be there twice, at ${THING} and ${THIRD}`);
  await doAsSaid(said);
  expect(await w.staged("plan")).toEqual([]);
});
