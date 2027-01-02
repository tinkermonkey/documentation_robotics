/**
 * Whatever two branches move, replace, edit, link and delete, merging one into the other puts no value or link on
 * another element than its own, and drops none without naming the element (#2866, #2851): by `changeset_merge`,
 * staged and landed, with this branch sometimes changed again in between, and by `git merge` through the model
 * merge driver. The orders are generated (see tests/helpers/moving-elements.ts, and its DR_LANDING_* settings, which choose the orders).
 *
 * The second doesn't hold yet, so it runs only with DR_MERGE_ORDERS=1: the driver compares the branches by dotted id, and
 * has to by stored id (#2851). What `changeset_merge` lists is judged closer in merge-settles-or-lists (#2935).
 */
import { describe, it, expect, afterEach } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { FIELDS, MovingElements, NAMES, note, ordersToTry, where, whoOf, type Places } from "../../helpers/moving-elements.js";

const DRIVER = `bun ${new URL("../../../src/cli.ts", import.meta.url).pathname} merge-model %O %A %B %P`;
const KINDS = ["edit", "edit", "edit", "take", "take-name", "swap", "move", "move", "delete", "link", "link", "unlink"];

interface Side {
  places: Places;
  links: Set<string>;
}

let world: MovingElements | undefined;
afterEach(async () => {
  await world?.remove();
  world = undefined;
});

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, encoding: "utf-8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const idOf = (side: Side, who: string) => Object.keys(side.places).find((id) => side.places[id].who === who);

/** What the merged model has wrong, given both branches and where they parted. `says` is what the merge reported. */
function wrongs(was: Side, ours: Side, theirs: Side, merged: Side, says: string): string[] {
  const wrong: string[] = [];
  const named = (who: string) => [was, ours, theirs].some((side) => says.includes(`${idOf(side, who)}`));
  for (const [id, held] of Object.entries(merged.places)) {
    for (const field of FIELDS) if (held[field].split("-")[1] !== held.who) wrong.push(`${id} is ${held.who} and has ${held[field]}`);
  }
  for (const who of NAMES) {
    const [b, o, t, m] = [was, ours, theirs, merged].map((side) => where(side.places, who));
    if (m.length > 1) wrong.push(`${who} is there twice`);
    if (named(who)) continue;
    if (m.length === 0 && o.length > 0 && t.length > 0) wrong.push(`${who} is gone, though both have it`);
    if (o.length !== t.length && b.length > 0) {
      const [left, side] = [o[0] ?? t[0], o[0] ? ours : theirs];
      const touched = FIELDS.some((field) => left[field] !== b[0][field]) || idOf(side, who) !== idOf(was, who);
      if (touched && m.length === 0) wrong.push(`${who} was changed on one side and deleted on the other, and is gone`);
      if (!touched && m.length > 0) wrong.push(`${who} was deleted on one side, and is there`);
    }
    if (m.length !== 1 || b.length === 0) continue;
    for (const field of FIELDS) {
      const [from, our, their] = [b[0][field], o[0]?.[field] ?? b[0][field], t[0]?.[field] ?? b[0][field]];
      const right = our === from ? their : their === from ? our : undefined;
      if (right !== undefined ? m[0][field] !== right : true) if (!(right === undefined && our === their)) wrong.push(`${who}'s ${field} is ${m[0][field]}: ours ${our}, theirs ${their}`);
    }
    const [from, our, their] = [was, ours, theirs].map((side) => idOf(side, who));
    const right = !our || our === from ? their : !their || their === from || their === our ? our : undefined;
    if (idOf(merged, who) !== (right ?? our)) wrong.push(`${who} is at ${idOf(merged, who)}: ours ${our}, theirs ${their}`);
  }
  const stands = (link: string) => whoOf(link).every((who) => where(merged.places, who).length > 0);
  for (const link of merged.links) {
    if (link.includes("gone:")) wrong.push(`${link}: an end is nowhere`);
    else if (!ours.links.has(link) && !theirs.links.has(link)) wrong.push(`${link} was linked by nobody`);
  }
  for (const link of new Set([...was.links, ...ours.links, ...theirs.links])) {
    if (!stands(link) || whoOf(link).some(named)) continue;
    // An element a side deleted took its links with it: that side says nothing about them.
    const has = (side: Side) => (whoOf(link).every((who) => idOf(side, who)) ? side.links.has(link) : was.links.has(link));
    const right = has(ours) === was.links.has(link) ? has(theirs) : has(ours);
    if (merged.links.has(link) !== right) wrong.push(`${link} is ${right ? "lost" : "still there"}`);
  }
  return wrong;
}

/** Two branches from one commit, each with a few changes landed and committed. `ours` is checked out. */
async function branches(seed: number): Promise<{ w: MovingElements; was: Side; ours: Side; theirs: Side }> {
  const w = (world = await MovingElements.create(seed));
  const root = w.rootPath;
  await writeFile(join(root, ".gitattributes"), "documentation-robotics/model/**/*.yaml merge=dr-model\n");
  // What the changesets and the counts in the manifest merge to is not what is tested.
  await writeFile(join(root, ".gitignore"), "documentation-robotics/changesets/\n.dr/\n");
  git(root, "init", "-q", "-b", "ours");
  git(root, "config", "merge.dr-model.driver", DRIVER);
  const side = async (): Promise<Side> => ({ places: await w.places("base"), links: await w.links("base") });
  const commit = (message: string) => {
    git(root, "add", "-A");
    expect(git(root, "commit", "-q", "--allow-empty", "-m", message).status).toBe(0);
  };
  commit("start");
  const was = await side();
  const change = async (name: string) => {
    const count = 1 + Math.floor(w.next() * 3);
    for (let n = 0; n < count; n++) await land(w, name, `${name}-${n}`);
    commit(name);
    return side();
  };
  git(root, "checkout", "-q", "-b", "theirs");
  const theirs = await change("theirs");
  git(root, "checkout", "-q", "ours");
  clearModelCache();
  const ours = await change("ours");
  return { w, was, ours, theirs };
}

/** One change by `side`, landed. */
async function land(w: MovingElements, side: string, name: string): Promise<void> {
  await w.ok("changeset_create", { name, description: "A change on one branch" });
  await w.act(side, KINDS, name);
  if ((await w.call("changeset_commit", { changeset: name })).isError) await w.call("changeset_deactivate");
  clearModelCache();
}

const ASKED = !!process.env.DR_MERGE_ORDERS;

describe("a merge keeps each element's values and links its own, in any order of moves and edits (#2866)", () => {
  it.each(ordersToTry([...Array(4).keys()]))("changeset_merge, order %i", async (seed) => {
    const { w, was, ours: before, theirs } = await branches(seed);
    let ours = before;
    const result = await w.call("changeset_merge", { from: "theirs", stage: true, changeset: "merge" });
    clearModelCache();
    const nothing = result.isError && result.content[0].text.includes("Nothing to stage");
    if (result.isError && !nothing) throw new Error(result.content[0].text);
    const report = nothing ? await w.ok("changeset_merge", { from: "theirs" }) : result;
    const { overlaps, pairings, ambiguous } = JSON.parse(report.content[0].text);
    const says = JSON.stringify([overlaps, pairings, ambiguous]);
    if (!nothing) {
      if (w.next() < 0.3) {
        await w.ok("changeset_deactivate");
        await land(w, "ours", "ours-later");
        ours = { places: await w.places("base"), links: await w.links("base") };
        await w.ok("changeset_activate", { changeset: "merge" });
      }
      const landed = await w.call("changeset_commit", { changeset: "merge" });
      clearModelCache();
      if (landed.isError) {
        const text = landed.content[0].text;
        await note({ seed, order: w.order, did: "refused", detail: text });
        expect({ order: w.order, text }).toEqual({ order: w.order, text: expect.stringMatching(/product\.feature\./) });
        return;
      }
    }
    const merged = { places: await w.places("base"), links: await w.links("base") };
    const wrong = wrongs(was, ours, theirs, merged, says);
    await note({ seed, order: w.order, did: wrong.length > 0 ? "wrong" : overlaps.total > 0 ? "landed, with overlaps" : "landed", detail: wrong });
    expect({ order: w.order, wrong }).toEqual({ order: w.order, wrong: [] });
  }, 60_000);

  it.skipIf(!ASKED).each(ordersToTry([...Array(6).keys()]))("git merge through the driver, order %i", async (seed) => {
    const { w, was, ours, theirs } = await branches(seed);
    const { status, out } = git(w.rootPath, "merge", "--no-edit", "theirs");
    clearModelCache();
    const conflicts = git(w.rootPath, "diff", "--name-only", "--diff-filter=U").out.split("\n").filter(Boolean);
    if (conflicts.some((file) => file.includes("/model/") && !file.endsWith("manifest.yaml"))) {
      await note({ seed, order: w.order, did: "conflict", detail: out });
      expect({ order: w.order, out }).toEqual({ order: w.order, out: expect.stringMatching(/dr merge-model: .*to decide:\n {2}.*product\.feature\./s) });
      return;
    }
    if (status !== 0) for (const file of conflicts) git(w.rootPath, "checkout", "--ours", file);
    const merged = { places: await w.places("base"), links: await w.links("base") };
    const wrong = wrongs(was, ours, theirs, merged, "");
    await note({ seed, order: w.order, did: wrong.length > 0 ? "wrong" : "merged", detail: wrong });
    expect({ order: w.order, wrong }).toEqual({ order: w.order, wrong: [] });
  }, 60_000);
});
