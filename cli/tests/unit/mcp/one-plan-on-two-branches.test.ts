/**
 * One plan changed on two branches that git merges: its files are joined line by line (`merge=union`), and what each
 * branch staged or took back is read from the lines of both (#2866), as a host's merge button leaves them. What the lines can't say is refused (#2851).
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
const link = (source: string, note: string) => w.ok("relationship_add", { source, predicate: "serves", target: SELLER, properties: { note } });
const unlink = (source: string) => w.ok("relationship_delete", { source, predicate: "serves", target: SELLER });
const change = async (source: string, note: string) => { await unlink(source); await link(source, note); };
const rename = (id: string, newId: string) => w.ok("model_update", { id, newId });
const edit = (id: string, description: string) => w.ok("model_update", { id, description });
const remove = (id: string) => w.ok("model_delete", { id, force: true });
const older = () => w.forgetElements();
/** Each row at a time of its own, as 0.25.0 stages what comes with a delete. */
const atTheirOwnTimes = () => w.rewriteStaged("plan", (rows) => rows.map((row, index) => ({ ...row, timestamp: new Date(Date.parse(row.timestamp) + index).toISOString() })));
const unstage = (elementId: string) => w.ok("changeset_unstage", { changeset: "plan", elementId });
const swap = async (one: string, two: string) => { await rename(one, EXTRA); await rename(two, one); await rename(EXTRA, two); };
const land = async () => {
  const answer = await w.call("changeset_commit", { changeset: "plan" });
  return answer.isError ? (answer.content[0].text as string) : "landed";
};

function git(...args: string[]): void {
  const run = spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: w.rootPath, encoding: "utf-8" });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stdout}${run.stderr}`);
}
const commit = (message: string) => { git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", message); };
const open = async () => { clearModelCache(); await w.ok("changeset_activate", { changeset: "plan" }); };

/** The plan as `ours` and `theirs` leave it on a branch each, merged into the one or the other; `meanwhile` is done before the merge is committed. */
async function merged(into: "ours" | "theirs", ours: Act, theirs: Act, meanwhile?: Act): Promise<void> {
  commit("the plan");
  for (const [branch, act] of [["ours", ours], ["theirs", theirs]] as const) {
    git("checkout", "-q", "-b", branch, "main");
    await open();
    await act();
    commit(branch);
  }
  git("checkout", "-q", into);
  git("merge", "-q", "--no-edit", ...(meanwhile ? ["--no-commit"] : []), into === "ours" ? "theirs" : "ours");
  await open();
  if (!meanwhile) return;
  await meanwhile();
  commit("merged");
}

/** Each element by the name it was made with: where it is, what it says, and the note of its link to the seller. */
const base = async () => {
  const [places, notes] = [await w.places("base"), await w.notes("base")];
  return Object.fromEntries(Object.entries(places).map(([id, held]) => [held.who, `${id.split(".").at(-1)}: ${held.description}, ${notes.get(`${held.who} serves ${SELLER}`)?.join() ?? "no link"}`]).sort());
};
const start = { other: "other: start-other, o", thing: "thing: start-thing, no link", third: "third: start-third, t" };

beforeEach(async () => {
  w = await MovingElements.create(0);
  await w.ok("changeset_create", { name: "links", description: "Links" });
  await link(THIRD, "t");
  await link(OTHER, "o");
  await w.ok("changeset_commit", { changeset: "links" });
  await w.ok("changeset_create", { name: "plan", description: "The plan" });
  await writeFile(join(w.rootPath, ".gitignore"), ".dr/\n");
  git("init", "-q", "-b", "main");
  // By line, whatever dr this machine has: plan-merge-driver.test.ts has the merge driver's.
  git("config", "dr.changesetMerge", "false");
});
afterEach(() => w.remove());

for (const into of ["ours", "theirs"] as const) {
  describe(`merged into ${into}`, () => {
    it("asks what a link's removal was, and lands once the link is unstaged by the ids it names", async () => {
      await w.ok("changeset_create", { name: "more", description: "A link between two" });
      await w.ok("relationship_add", { source: OTHER, predicate: "depends-on", target: THIRD });
      await w.ok("changeset_commit", { changeset: "more" });
      await w.ok("changeset_activate", { changeset: "plan" });
      await merged(into, async () => { await remove(OTHER); await rename(THING, OTHER); await older(); await atTheirOwnTimes(); }, () => rename(THIRD, SPARE));
      const said = await land();
      const [, source, target] = /the link depends-on from ".*?" \((\S+?)\) to ".*?" \((\S+?)\)/.exec(said === "landed" ? "" : JSON.parse(said).error) ?? [];
      expect([source, target]).toEqual([OTHER, THIRD]);
      await w.ok("changeset_unstage", { changeset: "plan", source, target });
      expect(await land()).toBe("landed");
      expect(await base()).toEqual({ thing: "other: start-thing, no link", third: "spare: start-third, t" });
      expect((await w.links("base")).has("thing depends-on third")).toBe(false);
    });

    it("keeps a change of one branch where the other takes back its own of that number", async () => {
      await merged(into, async () => { await edit(THIRD, "ours"); await unstage(THIRD); await edit(THING, "x"); }, () => edit(THIRD, "theirs"));
      expect(await land()).toBe("landed");
      expect(await base()).toEqual({ ...start, thing: "thing: x, no link", third: "third: theirs, t" });
    });

    it("lands a rename and a link's change", async () => {
      await merged(into, () => rename(THIRD, SPARE), () => change(THIRD, "x"));
      expect(await land()).toBe("landed");
      expect(await base()).toEqual({ ...start, third: "spare: start-third, x" });
    });

    it("keeps both links of a swap where an older version has written on one branch", async () => {
      await swap(THIRD, OTHER);
      await merged(into, async () => { await edit(THING, "x"); await older(); }, () => w.ok("model_add", { layer: "product", type: "persona", name: "new", attributes: { category: "primary", proficiency: "novice" } }));
      expect(await land()).toBe("landed");
      expect(await base()).toMatchObject({ other: "third: start-other, o", thing: "thing: x, no link", third: "other: start-third, t" });
    });

    // What one branch takes back stays out where an older version has written the other's rows without their marks.
    for (const [what, act, back] of [
      ["a delete", () => remove(THIRD), () => unstage(THIRD)],
      ["a rename", () => rename(THIRD, SPARE), async () => { await unstage(SPARE); await unstage(THIRD); }],
      ["a link's removal", () => unlink(THIRD), () => w.ok("changeset_unstage", { changeset: "plan", source: THIRD, target: SELLER })],
    ] as Array<[string, Act, Act]>) {
      it(`leaves out ${what} that one branch unstages, though an older version has written on the other`, async () => {
        await act();
        await merged(into, async () => { await back(); await edit(THING, "x"); }, async () => { await edit(OTHER, "y"); await older(); });
        expect(await land()).toBe("landed");
        expect(await base()).toEqual({ other: "other: y, o", thing: "thing: x, no link", third: start.third });
      });
    }

    // What each branch does, what the landing says, what is staged again after its advice, and what then is there.
    const refused: Array<[string, { ours: Act; theirs: Act; shared?: Act; says: string; again: Act; ends: Record<string, string> }]> = [
      // Main lands this one: the rename that an older version's rows are of has been taken further on the other branch.
      ["a rename an older version wrote to on one, and moved on on the other", { shared: () => rename(THIRD, SPARE), ours: async () => { await edit(THING, "x"); await older(); }, theirs: () => rename(SPARE, EXTRA), says: "another branch of the plan still has the link", again: async () => 0, ends: { ...start, thing: "thing: x, no link", third: "extra: start-third, t" } }],
      ["a rename to another id on each", { ours: () => rename(THIRD, SPARE), theirs: () => rename(THIRD, EXTRA), says: "and it would be there twice", again: () => rename(THIRD, EXTRA), ends: { ...start, third: "extra: start-third, t" } }],
      [
        "a swap an older version wrote to on one, and moved on on the other",
        { shared: () => swap(THIRD, OTHER), ours: async () => { await edit(THING, "x"); await older(); }, theirs: () => rename(THIRD, SPARE), says: "another branch of the plan still has the link", again: async () => 0, ends: { other: "spare: start-other, o", thing: "thing: x, no link", third: "other: start-third, t" } },
      ],
      [
        "a removal beside a rename, where an older version has written on both",
        { shared: () => rename(THIRD, SPARE), ours: async () => { await unlink(SPARE); await older(); }, theirs: async () => { await rename(SPARE, EXTRA); await older(); }, says: "another branch of the plan still has the link", again: () => unlink(EXTRA), ends: { ...start, third: "extra: start-third, no link" } },
      ],
      [
        "a link's change beside a rename, where an older version has written on both",
        { shared: () => change(THIRD, "x"), ours: async () => { await change(THIRD, "y"); await older(); }, theirs: async () => { await rename(THIRD, SPARE); await older(); }, says: "another branch of the plan gives it other properties", again: () => change(SPARE, "y"), ends: { ...start, third: "spare: start-third, y" } },
      ],
    ];
    // One deletes the element the other renames: nothing says which is meant (#2851).
    refused.push(
      ["an element one branch renames and the other replaces", { ours: () => rename(THING, SPARE), theirs: async () => { await remove(THING); await rename(THIRD, THING); }, says: `\\"thing\\" (${THING}): one branch `, again: async () => { await rename(THING, SPARE); await rename(THIRD, THING); }, ends: { other: start.other, thing: "spare: start-thing, no link", third: "thing: start-third, t" } }],
      [
        "a chain one branch moves on where the other deletes the element at its end",
        { shared: () => rename(OTHER, SPARE), ours: async () => { await rename(THIRD, OTHER); await rename(SPARE, THIRD); }, theirs: () => remove(THIRD), says: `\\"third\\" (${THIRD}): one branch `, again: () => swap(THIRD, OTHER), ends: { other: "third: start-other, o", third: "other: start-third, t", thing: start.thing } },
      ]
    );
    // The other way round the delete is the later of the two, and takes the link along.
    if (into === "ours") refused.push(["a link one branch makes on an element the other deletes", { ours: () => remove(THING), theirs: async () => { await edit(OTHER, "x"); await link(THING, "n"); }, says: `nothing is left at ${THING}`, again: async () => 0, ends: { other: "other: x, o", third: start.third } }]);
    for (const [what, { ours, theirs, shared, says, again, ends }] of refused) {
      it(`refuses ${what}, and what it advises lands`, async () => {
        await shared?.();
        await merged(into, ours, theirs);
        const said = await land();
        expect(said).toContain(says);
        expect(await base()).toEqual(start);
        await w.unstageNamed(said);
        await again();
        expect(await land()).toBe("landed");
        expect(await base()).toEqual(ends);
      });
    }

    for (const [what, move, at] of [["renames", () => rename(THIRD, SPARE), SPARE], ["swaps", () => swap(THIRD, OTHER), OTHER]] as Array<[string, Act, string]>) {
      it(`refuses an edit one branch makes of an element the other ${what}, and what it advises lands both`, async () => {
        await merged(into, move, () => edit(THIRD, "theirs"));
        const said = await land();
        expect(JSON.parse(said).error).toContain(`the plan moves "third" (${THIRD}) to ${at}, and another branch of it edits it at ${THIRD}: that edit would be lost`);
        expect(await base()).toEqual(start);
        await w.unstageNamed(said);
        await move();
        await edit(at, "theirs");
        expect(await land()).toBe("landed");
        expect((await base()).third).toBe(`${at.split(".").at(-1)}: theirs, t`);
        expect((await base()).other).toMatch(/start-other, o$/);
      });
    }

    // What only git's history shows: the rows alone read as one person's.
    const note = (id: string, documentation: string) => w.ok("model_update", { id, attributePatch: { documentation } });

    it("refuses two edits of one field, though one branch made its in two goes", async () => {
      await merged(into, () => edit(THIRD, "o"), async () => { await edit(THIRD, "t0"); await edit(THIRD, "t1"); });
      const said = await land();
      expect(said).toContain(`\\"third\\" (${THIRD}): one branch sets description to`);
      await w.unstageNamed(said);
      await edit(THIRD, "both");
      expect(await land()).toBe("landed");
      expect((await base()).third).toBe("third: both, t");
    });

    it("still refuses them where the plan was written to before the merge was committed", async () => {
      await merged(into, () => edit(THIRD, "a"), () => edit(THIRD, "b"), () => edit(OTHER, "later"));
      expect(await land()).toContain(`\\"third\\" (${THIRD}): one branch sets description to`);
    });

    it("takes them as settled where one was unstaged before the merge was committed", async () => {
      await merged(into, () => edit(THIRD, "a"), () => edit(THIRD, "b"), async () => { await unstage(THIRD); await edit(THIRD, "c"); });
      expect(await land()).toBe("landed");
      expect((await base()).third).toBe("third: c, t");
    });

    it("lands what was staged before the merge was committed, where the two don't clash", async () => {
      await edit(THIRD, "x");
      await merged(into, () => edit(THIRD, "x2"), () => edit(OTHER, "y"), () => edit(THING, "later"));
      expect(await land()).toBe("landed");
      expect(await base()).toEqual({ other: "other: y, o", thing: "thing: later, no link", third: "third: x2, t" });
    });

    for (const [what, settle, third] of [
      ["staged again", () => edit(THIRD, "xx"), "third: xx, t"],
      ["staged again and taken back", async () => { await edit(THIRD, "xx"); await unstage(THIRD); await edit(THING, "y"); }, start.third],
    ] as Array<[string, Act, string]>) {
      it(`refuses an edit the merge dropped for what the other branch took back, until it is ${what}`, async () => {
        await edit(THIRD, "x");
        await edit(OTHER, "y");
        await merged(into, () => unstage(THIRD), () => edit(THIRD, "xx"));
        const said = await land();
        expect(said).toContain(`\\"third\\" (${THIRD}): one branch`);
        expect(said).toContain("Nothing of it is staged now: stage it again as it should be");
        await settle();
        expect(await land()).toBe("landed");
        expect((await base()).third).toBe(third);
      });
    }

    it("refuses what the lines lose of an edit, though the two don't clash, and what it advises lands", async () => {
      await edit(THIRD, "x");
      await merged(into, async () => { await unstage(THIRD); await edit(THIRD, "x2"); }, () => note(THIRD, "d"));
      const said = await land();
      expect(said).toContain("came to something else than the two did");
      await w.unstageNamed(said);
      await edit(THIRD, "x2");
      await note(THIRD, "d");
      expect(await land()).toBe("landed");
      expect((await base()).third).toBe("third: x2, t");
    });

    it("refuses a rename both branches made where a later delete took only one of the two, and what it advises lands", async () => {
      await merged(into, () => rename(THIRD, SPARE), () => rename(THIRD, SPARE));
      await remove(SPARE);
      const said = await land();
      expect(said).toContain("each made the same change, which is there twice");
      await w.unstageNamed(said);
      await remove(THIRD);
      expect(await land()).toBe("landed");
      expect(await base()).toEqual({ other: start.other, thing: start.thing });
    });

    it("lands a link's removal beside the element's delete, once the delete is taken back", async () => {
      await merged(into, () => remove(THIRD), () => unlink(THIRD));
      await unstage(THIRD);
      expect(await land()).toBe("landed");
      expect((await base()).third).toBe("third: start-third, no link");
    });
  });
}
