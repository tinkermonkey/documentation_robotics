/**
 * A plan removes a link on purpose, or a delete takes the link along. The file holds the same row for both, and unstaging
 * the delete brings back only the second (#2866): `cameWith` in core/link-plan.ts tells them apart, and these are the ways
 * a row's time, number or record of its elements can come to say something else.
 */

import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { Change } from "../../../src/core/changeset.js";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { MovingElements } from "../../helpers/moving-elements.js";

const [OTHER, THIRD, SPARE] = ["other", "third", "spare"].map((name) => `product.feature.${name}`);
const SELLER = "product.persona.seller";

let w: MovingElements;
const link = (source: string, note: string) => w.ok("relationship_add", { source, predicate: "serves", target: SELLER, properties: { note } });
const unlink = (source: string) => w.ok("relationship_delete", { source, predicate: "serves", target: SELLER });
const rename = (id: string, newId: string) => w.ok("model_update", { id, newId });
const remove = (id: string) => w.ok("model_delete", { id });
const unstage = (elementId: string) => w.ok("changeset_unstage", { changeset: "plan", elementId });
/** Changes the base under the plan, which is active again afterwards. */
const inBase = async (act: () => Promise<unknown>) => {
  await w.ok("changeset_create", { name: "since", description: "The base since" });
  await act();
  await w.ok("changeset_commit", { changeset: "since" });
  await w.ok("changeset_activate", { changeset: "plan" });
};
const sellers = async (of: "base" | "view") => Object.fromEntries([...(await w.notes(of))].filter(([name]) => name.endsWith(SELLER)).map(([name, notes]) => [name.split(" ")[0], notes.join()]));
/** The seller's links once the plan has landed, by the element each is from: the view said the same before. */
const landed = async () => {
  const shown = await sellers("view");
  await w.ok("changeset_commit", { changeset: "plan" });
  const links = await sellers("base");
  expect(shown).toEqual(links);
  return links;
};

/** Gives each of the plan's rows a time of its own, as versions before 0.26.0 stage a delete and its links. */
const retime = async () => {
  const changesets = join(w.rootPath, "documentation-robotics", "changesets");
  for (const dir of await readdir(changesets, { withFileTypes: true })) {
    const file = join(changesets, dir.name, "changes.yaml");
    const text = dir.isDirectory() ? await readFile(file, "utf-8").catch(() => "") : "";
    let at = Date.UTC(2026, 0, 4, 12);
    if (text) await writeFile(file, text.replace(/"timestamp":"[^"]*"/g, () => `"timestamp":"${new Date((at += 1000)).toISOString()}"`));
  }
  clearModelCache();
};

const start = async (seed: number) => {
  w = await MovingElements.create(seed);
  await w.ok("changeset_create", { name: "base", description: "The base" });
  await link(THIRD, "t");
  await link(OTHER, "o");
  await w.ok("changeset_commit", { changeset: "base" });
  await w.ok("changeset_create", { name: "plan", description: "The plan" });
};
beforeEach(() => start(0));
afterEach(async () => {
  setSystemTime();
  await w.remove();
});

describe("unstaging a delete", () => {
  for (const older of [false, true]) {
    const forget = async () => (older ? w.forgetElements() : undefined);
    describe(older ? "in a plan with no record of its elements" : "in a plan of this version", () => {
      for (const [what, then] of [
        ["", async () => undefined],
        [", after another element took the id", () => rename(OTHER, THIRD)],
        [", after another took the id and was edited there", async () => { await rename(OTHER, THIRD); await w.ok("model_update", { id: THIRD, description: "Edited" }); }],
      ] as Array<[string, () => Promise<unknown>]>) {
        it(`brings the element's link back${what}`, async () => {
          await remove(THIRD);
          await then();
          await forget();
          await unstage(THIRD);
          expect((await landed()).third).toBe("t");
        });

        it(`keeps a removal made before it${what}`, async () => {
          await unlink(THIRD);
          await remove(THIRD);
          await then();
          await forget();
          await unstage(THIRD);
          expect((await landed()).third).toBeUndefined();
        });
      }

      it("brings both links back after the two elements were swapped", async () => {
        await rename(THIRD, SPARE);
        await rename(OTHER, THIRD);
        await rename(SPARE, OTHER);
        await remove(SELLER);
        await forget();
        await unstage(SELLER);
        expect(await landed()).toEqual({ third: "t", other: "o" });
      });

      it("keeps the removal of a link of the element that has the id now", async () => {
        await remove(THIRD);
        await rename(OTHER, THIRD);
        await forget();
        await unlink(THIRD);
        await forget();
        expect(await sellers("view")).toEqual({});
        await remove(SELLER);
        await forget();
        await unstage(SELLER);
        expect(await landed()).toEqual({});
      });
    });
  }
});

describe("a clock that says the same time, or an earlier one", () => {
  const noon = Date.UTC(2027, 0, 4, 12);
  for (const [what, step] of [["the same time", 0], ["an earlier time", -60_000]] as const) {
    it(`keeps a removal made before the delete at ${what}`, async () => {
      setSystemTime(new Date(noon));
      await unlink(THIRD);
      setSystemTime(new Date(noon + step));
      await remove(THIRD);
      await unstage(THIRD);
      expect(await landed()).toEqual({ other: "o" });
    });

    it(`keeps a removal made after a delete of the link's other end was taken back, at ${what}`, async () => {
      setSystemTime(new Date(noon));
      await remove(SELLER);
      setSystemTime(new Date(noon + step));
      await unstage(SELLER);
      await unlink(THIRD);
      await remove(THIRD);
      await unstage(THIRD);
      expect(await landed()).toEqual({ other: "o" });
    });
  }
});

describe("the times of a plan's rows", () => {
  const times = async () => new Map((await w.staged("plan")).map((change) => [`${change.type} ${change.elementId}`, change.timestamp as string]));
  const edit = () => w.ok("model_update", { id: "product.persona.buyer", description: "Edited" });

  it("go on from the clock after a write with a fast one", async () => {
    setSystemTime(new Date(Date.UTC(2030, 0, 1)));
    await remove(THIRD);
    setSystemTime();
    const from = Date.now();
    await edit();
    await unlink(OTHER);
    const now = await times();
    expect(now.get(`delete ${THIRD}`)).toStartWith("2030-01-01");
    for (const row of ["update product.persona.buyer", `relationship-delete ${OTHER}::serves::${SELLER}`]) {
      const ahead = Date.parse(now.get(row)!) - Date.now();
      expect(Date.parse(now.get(row)!)).toBeGreaterThanOrEqual(from);
      expect(ahead).toBeLessThan(5);
    }
  });

  it("stay as they are for what was removed on purpose, whatever this version writes to an older plan", async () => {
    // At an id used again, numbered after the delete there, with no record: nothing but its time says it is no part of it.
    await remove(THIRD);
    await rename(OTHER, THIRD);
    await w.forgetElements();
    await unlink(THIRD);
    await w.forgetElements();
    const staged = await w.staged("plan");
    const removal = staged.find((change) => change.type === "relationship-delete" && change.elementId === `${OTHER}::serves::${SELLER}`);
    const deletes = staged.filter((change) => change.type === "delete" || change.type === "update");
    expect(deletes.map((change) => change.elementId).sort()).toEqual([OTHER, THIRD]);
    for (const deleted of deletes) {
      expect(removal.sequenceNumber).toBeGreaterThan(deleted.sequenceNumber);
      expect(removal.timestamp).not.toBe(deleted.timestamp);
    }
    await edit();
    await edit();
    expect((await times()).get(`relationship-delete ${OTHER}::serves::${SELLER}`)).toBe(removal.timestamp);
  });
});

describe("one call that stages a delete and a link's removal", () => {
  /** Both in one write, as given. */
  const stageBoth = async (order: (removal: Change, deleted: Change) => Change[]) => {
    clearModelCache();
    const model = await Model.load(w.rootPath);
    const element = (await model.getLayer("product"))!.getElement(THIRD)!;
    const row = model.relationships.getAll().find((rel) => rel.source === element.id || rel.source === THIRD)!;
    const removal: Change = { type: "relationship-delete", elementId: `${row.source}::${row.predicate}::${row.target}`, layerName: "product", before: { ...row } };
    const deleted: Change = { type: "delete", elementId: THIRD, layerName: "product", before: element.toJSON() as unknown as Record<string, unknown> };
    const manager = new StagingAreaManager(w.rootPath, model);
    await manager.stageMany((await manager.getActive())!.id!, order(removal, deleted));
    clearModelCache();
  };

  it("keeps a removal given ahead of the delete", async () => {
    await stageBoth((removal, deleted) => [removal, deleted]);
    await unstage(THIRD);
    expect(await landed()).toEqual({ other: "o" });
  });

  it("takes one given after it as the delete's", async () => {
    await stageBoth((removal, deleted) => [deleted, removal]);
    await unstage(THIRD);
    expect(await landed()).toEqual({ third: "t", other: "o" });
  });
});

describe("a part of a plan an older version has written to", () => {
  for (const older of [false, true]) {
    for (const name of ["third", "other"]) {
      it(`leaves the links of an element that takes another's id with it, named "${name}"${older ? "" : ", in a plan of this version"}`, async () => {
        if (name === "third") await w.ok("model_update", { id: OTHER, name });
        await remove(THIRD);
        await rename(OTHER, THIRD);
        if (older) await w.forgetElements();
        await w.call("changeset_commit", { changeset: "plan", ids: [SELLER], crossing: "leave" });
        clearModelCache();
        expect(await sellers("base")).toEqual({ third: "t", other: "o" });
      });
    }
  }

  it("takes a link given other properties whole or not at all, where nothing says any more that its two rows are one change", async () => {
    await unlink(THIRD);
    await link(THIRD, "changed");
    await w.ok("model_add", { layer: "product", type: "feature", name: "extra", attributes: { priority: "low", status: "planned" } });
    await w.forgetElements();
    await inBase(() => rename(THIRD, SPARE));
    for (const ids of [["product.feature.extra"], [SPARE], [SELLER]]) {
      await w.call("changeset_commit", { changeset: "plan", ids, crossing: "leave" });
      clearModelCache();
      expect(await sellers("base")).toEqual({ third: "t", other: "o" });
    }
  });
});

describe("an older plan and the base make the same move", () => {
  it.each([
    ["were made at one time", 1, false],
    ["were made one after another", 0, false],
    ["were made one after another, and the delete's rows have times of their own", 0, true],
  ] as Array<[string, number, boolean]>)("lands, where the elements %s", async (_, seed, isApart) => {
    await w.remove();
    await start(seed);
    await remove(OTHER);
    if (isApart) await retime();
    await rename(THIRD, OTHER);
    await w.forgetElements();
    const move = async () => { await remove(OTHER); await rename(THIRD, OTHER); };
    await inBase(move);
    expect(await landed()).toEqual({ third: "t" });
  });
});

describe("two branches of a plan merged in git", () => {
  const git = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: w.rootPath, encoding: "utf-8" });
    if (status !== 0) throw new Error(`git ${args.join(" ")}: ${stdout}${stderr}`);
  };
  const commit = () => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "Changes");
  };
  const branch = async (name: string, does: () => Promise<unknown>) => {
    git("checkout", "-q", "-b", name, "main");
    clearModelCache();
    await w.ok("changeset_activate", { changeset: "plan" });
    await does();
    commit();
  };
  /**
   * Merges in git, without a conflict, a branch where `ours` was done and one where `theirs` was, the first's rows first.
   * `between` is done on main once the first of them (`early`) has branched off, and merged into the other alone.
   */
  const merged = async (ours: () => Promise<unknown>, theirs: () => Promise<unknown>, { between, early }: { between?: () => Promise<unknown>; early?: "ours" | "theirs" } = {}) => {
    if (!(await readFile(join(w.rootPath, ".gitignore")).catch(() => undefined))) {
      git("init", "-q", "-b", "main");
      await writeFile(join(w.rootPath, ".gitignore"), ".dr/\n");
    }
    commit();
    const sides = [["ours", ours], ["theirs", theirs]] as Array<[string, () => Promise<unknown>]>;
    if (early === "theirs") sides.reverse();
    await branch(...sides[0]);
    if (between) {
      git("checkout", "-q", "main");
      clearModelCache();
      await between();
      commit();
    }
    await branch(...sides[1]);
    git("checkout", "-q", "ours");
    git("merge", "-q", "--no-edit", "theirs");
    clearModelCache();
    await w.ok("changeset_activate", { changeset: "plan" });
  };
  const deletes = () => remove(THIRD);
  const unlinks = () => unlink(THIRD);
  /** Enough other edits first that the row this side stages has the higher number. */
  const later = (does: () => Promise<unknown>) => async () => {
    for (const name of ["one", "two", "three"]) await w.ok("model_add", { layer: "product", type: "feature", name, description: name, attributes: { priority: "low", status: "planned" } });
    await does();
  };

  const noon = Date.UTC(2027, 0, 4, 12);
  for (const [what, step] of [["the same time", 0], ["the later time", 60_000], ["the earlier time", -60_000]] as const) {
    for (const [first, ours, theirs] of [["the removal", unlinks, deletes], ["the delete", deletes, unlinks]] as const) {
      it(`keeps one machine's removal beside the other's delete, ${first} at noon and the other at ${what}`, async () => {
        const at = (time: number, does: () => Promise<unknown>) => async () => {
          setSystemTime(new Date(time));
          await does();
        };
        await merged(at(noon, ours), at(noon + step, theirs));
        await unstage(THIRD);
        expect(await landed()).toEqual({ other: "o" });
      });
    }
  }

  const changes = (id: string) => async () => { await unlink(id); await link(id, "changed"); };
  const edits = (...names: string[]) => async () => {
    for (const name of names) await w.ok("model_add", { layer: "product", type: "feature", name, description: name, attributes: { priority: "low", status: "planned" } });
  };
  for (const [what, ours, theirs] of [
    ["fewer changes", edits("one"), changes(THIRD)],
    ["more changes", edits("one", "two", "three"), changes(THIRD)],
    ["one change, after it in the file", changes(THIRD), edits("one")],
  ] as Array<[string, () => Promise<unknown>, () => Promise<unknown>]>) {
    it(`keeps the properties one branch gave a link, where the other staged ${what}`, async () => {
      await merged(ours, theirs);
      expect(await landed()).toEqual({ third: "changed", other: "o" });
    });
  }

  it("keeps a removal made before the delete on one branch, where the other staged one change", async () => {
    await merged(edits("one"), async () => { await unlink(THIRD); await remove(THIRD); });
    await unstage(THIRD);
    expect(await landed()).toEqual({ other: "o" });
  });

  // The older dr's rows of the rename have no record, and higher numbers than the change.
  for (const [what, shared, id, moved] of [
    ["renamed it", async () => undefined, THIRD, SPARE],
    ["renamed it once more", () => rename(THIRD, SPARE), SPARE, "product.feature.extra"],
  ] as Array<[string, () => Promise<unknown>, string, string]>) {
    const older = async () => { await rename(id, moved); await w.forgetElements(); };
    it(`keeps the properties one branch gave an element's link, where an older dr ${what} on the other`, async () => {
      await shared();
      await merged(changes(id), older);
      expect(await landed()).toEqual({ third: "changed", other: "o" });
    });

    it(`keeps one branch's removal of an element's link, where an older dr ${what} on the other`, async () => {
      await shared();
      await merged(() => unlink(id), older);
      expect(await landed()).toEqual({ other: "o" });
    });
  }

  it("gives an older plan's rows the same content on each branch, so git merges them", async () => {
    await unlink(OTHER);
    await remove(THIRD);
    await retime();
    await w.forgetElements();
    const old = await w.staged("plan");
    const add = (name: string) => () => w.ok("model_add", { layer: "product", type: "feature", name, description: name, attributes: { priority: "low", status: "planned" } });
    const first: any[][] = [];
    const wrote = (does: () => Promise<unknown>) => async () => {
      await does();
      first.push((await w.staged("plan")).filter((change) => old.some((was) => was.elementId === change.elementId)));
    };
    await merged(wrote(add("one")), wrote(add("two")));
    expect(first[0]).toEqual(first[1]);
    expect(first[0].map((change) => change.elementId).sort()).toEqual(old.map((change) => change.elementId).sort());
    const timeOf = (id: string) => first[0].find((change) => change.elementId.startsWith(id) && change.type === "relationship-delete").timestamp;
    expect(timeOf(THIRD)).toBe(first[0].find((change) => change.type === "delete").timestamp);
    expect(timeOf(OTHER)).toBe(old.find((change) => change.elementId.startsWith(OTHER)).timestamp);
    await unstage(THIRD);
    expect(await landed()).toEqual({ third: "t" });
    expect(Object.keys(await w.places("base"))).toContain("product.feature.two");
  });

  it("keeps an older plan's rows of a rename where they are, so git has each once", async () => {
    await rename(THIRD, SPARE);
    await w.forgetElements();
    const add = (name: string) => () => w.ok("model_add", { layer: "product", type: "feature", name, description: name, attributes: { priority: "low", status: "planned" } });
    const before = (await w.staged("plan")).map((change) => [change.sequenceNumber, change.elementId, change.timestamp]);
    await merged(add("mine"), later(add("theirs")));
    const rows = (await w.staged("plan")).map((change) => [change.sequenceNumber, change.elementId, change.timestamp]);
    expect(rows.slice(0, before.length)).toEqual(before);
    expect(new Set(rows.map(([, id]) => id)).size).toBe(rows.length);
    expect(await landed()).toEqual({ third: "t", other: "o" });
  });

  const BUYER = "product.persona.buyer";
  const feature = (name: string) => () => w.ok("model_add", { layer: "product", type: "feature", name, description: name, attributes: { priority: "low", status: "planned" } });
  const linkBuyer = () => inBase(() => w.ok("relationship_add", { source: THIRD, predicate: "serves", target: BUYER, properties: { note: "new" } }));
  const ofThird = async (of: "base" | "view") => [...(await w.notes(of))].filter(([name]) => name.startsWith("third ")).map(([name, notes]) => `${name.split(".").at(-1)}: ${notes}`).sort();

  for (const [what, mine, theirs] of [["fewer", feature("mine"), later(feature("theirs"))], ["more", later(feature("mine")), feature("theirs")]] as Array<[string, () => Promise<unknown>, () => Promise<unknown>]>) {
    // An older version that wrote on one of the branches, or on both, has dropped what the rows say of themselves.
    for (const older of ["neither", "ours", "theirs", "both"]) {
      const by = (side: string, does: () => Promise<unknown>) => async () => {
        await does();
        if (older === side || older === "both") await w.forgetElements();
      };
      it(`brings back a link the base gave a deleted element since, whatever else the branches staged: ${what} on ours, an older dr on ${older}`, async () => {
        await remove(THIRD);
        await linkBuyer();
        await merged(by("ours", mine), by("theirs", theirs));
        await unstage(THIRD);
        expect(await ofThird("view")).toEqual(["buyer: new", "seller: t"]);
        await w.ok("changeset_commit", { changeset: "plan" });
        expect(await ofThird("base")).toEqual(["buyer: new", "seller: t"]);
      });
    }

    for (const early of ["ours", "theirs"] as const) {
      it(`keeps the properties the base gave a renamed element's link, which ${early} had not seen: ${what} on ours`, async () => {
        await rename(THIRD, SPARE);
        const between = () => inBase(async () => { await unlink(THIRD); await link(THIRD, "changed"); });
        await merged(mine, theirs, { between, early });
        expect(await landed()).toEqual({ third: "changed", other: "o" });
      });
    }

    // Each branch deletes the element, or its target, so the plan has two deletes and two removals of the link.
    for (const other of [THIRD, SELLER]) {
      for (const older of ["neither", "ours", "theirs", "both", "the merge"]) {
        it(`brings a link back where one branch deleted ${THIRD} and the other ${other}: ${what} on ours, an older dr on ${older}`, async () => {
          const by = (side: string, id: string, does: () => Promise<unknown>) => async () => {
            await does();
            await remove(id);
            if (older === side || older === "both") await w.forgetElements();
          };
          await merged(by("ours", THIRD, mine), by("theirs", other, theirs));
          if (older === "the merge") await w.forgetElements();
          expect((await sellers("view")).third).toBeUndefined();
          await unstage(THIRD);
          if (other !== THIRD) await unstage(other);
          expect(await landed()).toEqual({ third: "t", other: "o" });
        });
      }
    }
  }

  for (const older of [false, true]) {
    for (const [what, ours, theirs] of [
      ["the removal has the higher number", later(unlinks), deletes],
      ["the delete has the higher number", unlinks, later(deletes)],
      ["both have the same number, the removal first", unlinks, deletes],
      ["both have the same number, the delete first", deletes, unlinks],
      ["the removal has the higher number, the delete first", deletes, later(unlinks)],
    ] as Array<[string, () => Promise<unknown>, () => Promise<unknown>]>) {
      it(`keeps one side's removal when the other's delete is unstaged: ${what}${older ? ", with no record of the elements" : ""}`, async () => {
        await merged(ours, theirs);
        if (older) await w.forgetElements();
        expect(await sellers("view")).toEqual({ other: "o" });
        await unstage(THIRD);
        expect(await landed()).toEqual({ other: "o" });
      });
    }
  }
});

describe("a link given other properties, in a plan an older version has written to since", () => {
  const change = async () => {
    await unlink(THIRD);
    await link(THIRD, "changed");
  };
  const edit = (id: string) => w.ok("model_update", { id, description: "Edited since" });
  const refusal = async () => {
    const result = await w.call("changeset_commit", { changeset: "plan" });
    expect(result.isError).toBe(true);
    return result.content[0].text as string;
  };

  for (const [what, since] of [
    ["the base is as it was", async () => undefined],
    ["the base has edited its element", () => inBase(() => edit(THIRD))],
    ["the base has edited both its elements", () => inBase(async () => { await edit(THIRD); await edit(SELLER); })],
    ["the base has edited and added others", () => inBase(async () => { await edit("product.persona.buyer"); await w.ok("model_add", { layer: "product", type: "feature", name: "fresh", attributes: { priority: "low", status: "planned" } }); })],
  ] as Array<[string, () => Promise<unknown>]>) {
    it(`lands where ${what}`, async () => {
      await change();
      await since();
      await w.forgetElements();
      expect(await landed()).toEqual({ third: "changed", other: "o" });
    });
  }

  const take = async () => { await rename(THIRD, SPARE); await rename(OTHER, THIRD); };

  it("is refused where the base has given its id to another element, and names both", async () => {
    await change();
    await w.forgetElements();
    await inBase(take);
    const said = await refusal();
    expect(said).toContain("an older version of dr has removed the plan's record");
    expect(said.replaceAll("\\", "")).toContain(`"other" has that id now, and the one it had may be "third" (${SPARE})`);
    expect(await sellers("base")).toEqual({ third: "t", other: "o" });
  });

  it("is refused too where the base names the link by stored ids", async () => {
    await w.ok("changeset_deactivate");
    await w.allById();
    await w.ok("changeset_activate", { changeset: "plan" });
    await change();
    await w.forgetElements();
    await inBase(take);
    expect(await refusal()).toContain("an older version of dr has removed");
    expect(await sellers("base")).toEqual({ third: "t", other: "o" });
  });

  it("is still refused once this version has written to the plan, and lands once it is staged again", async () => {
    await change();
    await w.forgetElements();
    await inBase(take);
    await edit("product.persona.buyer");
    expect(await refusal()).toContain("an older version of dr has removed");
    await w.ok("changeset_unstage", { changeset: "plan", source: THIRD, target: SELLER });
    await unlink(SPARE);
    await link(SPARE, "changed");
    expect(await landed()).toEqual({ third: "changed", other: "o" });
  });

  for (const [what, moves] of [
    ["the element at its other end", [["seller", "agent"], ["agent", "seller"]]],
    ["the element at its other end, and stays there", [["seller", "agent"]]],
  ] as Array<[string, string[][]]>) {
    it(`is still refused once the plan renames ${what}`, async () => {
      await change();
      await w.forgetElements();
      await inBase(take);
      const at = (name: string) => `product.${["seller", "agent"].includes(name) ? "persona" : "feature"}.${name}`;
      for (const [id, newId] of moves) await rename(at(id), at(newId));
      expect(await refusal()).toContain("an older version of dr has removed");
      expect(await sellers("base")).toEqual({ third: "t", other: "o" });
    });
  }

  it("keeps the one that has the id now from being renamed until it is settled", async () => {
    await change();
    await w.forgetElements();
    await inBase(take);
    const result = await w.call("model_update", { id: THIRD, newId: "product.feature.extra" });
    expect(result.content[0].text.replaceAll("\\", "")).toContain(`Nothing was staged: the plan changes the link serves from "other" (${THIRD}) to "seller"`);
    await w.ok("changeset_unstage", { changeset: "plan", source: THIRD, target: SELLER });
    await rename(THIRD, "product.feature.extra");
    expect(await landed()).toEqual({ third: "t", other: "o" });
  });

  it("is refused where nothing has its id any more, and says which it may be", async () => {
    await change();
    await w.forgetElements();
    await inBase(() => rename(THIRD, SPARE));
    expect((await refusal()).replaceAll("\\", "")).toContain(`nothing has that id now, and the one it had may be "third" (${SPARE})`);
    expect(await sellers("base")).toEqual({ third: "t", other: "o" });
  });

  it("lands by the calls the refusal gives, where its element had not moved", async () => {
    await change();
    await w.forgetElements();
    await inBase(async () => { await edit(THIRD); await edit(OTHER); });
    expect(await refusal()).toContain("It may not have moved");
    await w.ok("changeset_unstage", { changeset: "plan", source: THIRD, target: SELLER });
    await change();
    expect(await landed()).toEqual({ third: "changed", other: "o" });
  });

  it("lands on its element, moved or not, where the record is there", async () => {
    await change();
    await inBase(take);
    expect(await landed()).toEqual({ third: "changed", other: "o" });
  });
});
