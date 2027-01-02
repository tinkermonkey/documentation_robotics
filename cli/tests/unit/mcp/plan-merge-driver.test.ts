/**
 * One plan changed on two branches, merged by git through the driver dr registers (`dr merge-changeset`, #2851): what each
 * branch did lands on the element it was done to, or the merge stops, names both, and leaves a plan dr does not read until
 * it is settled. By real merges, rebases and cherry-picks. What a merge by line leaves is one-plan-on-two-branches.test.ts's.
 *
 * DR_LANDING_ORDERS=<n> tries more of the generated orders, from DR_LANDING_FROM=<n> on.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CHANGESET_DRIVER_RULES, changesetDriverStatus, ensureChangesetMergeDriver } from "../../../src/core/git-attributes.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { counted, everyOrderJudged, MovingElements, numbers, ordersToTry } from "../../helpers/moving-elements.js";

const RUNNER = new URL("../../helpers/merge-changeset-runner.ts", import.meta.url).pathname;
const [THING, OTHER, THIRD, SPARE, EXTRA] = ["thing", "other", "third", "spare", "extra"].map((name) => `product.feature.${name}`);
const SELLER = "product.persona.seller";

/** What is on the PATH as `dr`. */
const DRS = {
  /** This version, from source. */
  ours: `#!/bin/sh\n[ "$2" = --help ] && { echo "Usage: dr merge-changeset [options]"; exit 0; }\nshift\nexec "${process.execPath}" "${RUNNER}" "$@"\n`,
  /** One from before the command: it prints its root help for it, and fails on a call. */
  older: '#!/bin/sh\n[ "$2" = --help ] && { echo "Usage: dr [options] [command]"; exit 0; }\necho "error: unknown command" >&2; exit 1\n',
  /** One that can't start. */
  broken: '#!/bin/sh\necho "Cannot find module" >&2; exit 1\n',
  /** One that is stopped partway. */
  crashing: '#!/bin/sh\n[ "$2" = --help ] && { echo "Usage: dr merge-changeset [options]"; exit 0; }\nkill -9 $$\n',
  none: undefined,
};

let w: MovingElements;
let bin: string;
type Act = () => Promise<unknown>;
const rename = (id: string, newId: string) => w.ok("model_update", { id, newId });
const edit = (id: string, description: string) => w.ok("model_update", { id, description });
const remove = (id: string) => w.ok("model_delete", { id, force: true });
const add = (name: string) => w.ok("model_add", { layer: "product", type: "feature", name, attributes: { size: "xl", priority: "low", status: "planned" } });
const note = (id: string, documentation: string) => w.ok("model_update", { id, attributePatch: { documentation } });
const link = (source: string, note: string) => w.ok("relationship_add", { source, predicate: "serves", target: SELLER, properties: { note } });
const unstage = (elementId: string) => w.ok("changeset_unstage", { changeset: "plan", elementId });
const open = async () => { clearModelCache(); await w.ok("changeset_activate", { changeset: "plan" }); };
const land = async () => {
  clearModelCache();
  const answer = await w.call("changeset_commit", { changeset: "plan" });
  return answer.isError ? (answer.content[0].text as string) : "landed";
};

/** Git with only the chosen dr on the PATH, if any. */
function tryGit(...args: string[]): { status: number | null; out: string } {
  const gitDir = dirname(spawnSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).stdout.trim());
  const env = { ...process.env, PATH: `${bin}:${gitDir}:/usr/bin:/bin`, GIT_EDITOR: "true" };
  const run = spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: w.rootPath, encoding: "utf-8", env });
  return { status: run.status, out: `${run.stdout}${run.stderr}` };
}
function git(...args: string[]): string {
  const run = tryGit(...args);
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.out}`);
  return run.out;
}
const commit = (message: string) => { git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", message); };
async function useDr(which: keyof typeof DRS): Promise<void> {
  const text = DRS[which];
  await writeFile(join(bin, "dr"), text ?? "");
  await chmod(join(bin, "dr"), text ? 0o755 : 0o644);
}

const planFolder = async () => {
  const folder = join(w.rootPath, "documentation-robotics", "changesets");
  for (const id of await readdir(folder)) if ((await readFile(join(folder, id, "metadata.yaml"), "utf-8").catch(() => "")).includes("name: plan\n")) return join(folder, id);
  throw new Error("no plan");
};
const planFile = async (name = "changes.yaml") => readFile(join(await planFolder(), name), "utf-8");

/** The plan as each branch leaves it, both from one commit. */
async function branches(ours: Act, theirs: Act): Promise<void> {
  commit("the plan");
  for (const [branch, act] of [["ours", ours], ["theirs", theirs]] as const) {
    git("checkout", "-q", "-b", branch, "main");
    await open();
    await act();
    commit(branch);
  }
}

/** Ways to bring two branches together, with the one that is checked out after. */
const WAYS: Record<string, { run: string[][]; abort: string[] }> = {
  "merged into ours": { run: [["checkout", "-q", "ours"], ["merge", "--no-edit", "theirs"]], abort: ["merge", "--abort"] },
  "merged into theirs": { run: [["checkout", "-q", "theirs"], ["merge", "--no-edit", "ours"]], abort: ["merge", "--abort"] },
  rebased: { run: [["checkout", "-q", "ours"], ["rebase", "theirs"]], abort: ["rebase", "--abort"] },
  "cherry-picked": { run: [["checkout", "-q", "ours"], ["cherry-pick", "theirs"]], abort: ["cherry-pick", "--abort"] },
};
function bring(way: string): { status: number | null; out: string } {
  const [checkout, run] = WAYS[way].run;
  git(...checkout);
  return tryGit(...run);
}

/** Each element by the name it was made with: where it is, what it says, and the note of its link to the seller. */
const base = async () => {
  const [places, notes] = [await w.places("base"), await w.notes("base")];
  return Object.fromEntries(Object.entries(places).map(([id, held]) => [held.who, `${id.split(".").at(-1)}: ${held.description}, ${notes.get(`${held.who} serves ${SELLER}`)?.join() ?? "no link"}`]).sort());
};
const start = { other: "other: start-other, no link", thing: "thing: start-thing, no link", third: "third: start-third, t" };

beforeEach(async () => {
  w = await MovingElements.create(0);
  await w.ok("changeset_create", { name: "links", description: "Links" });
  await link(THIRD, "t");
  await w.ok("changeset_commit", { changeset: "links" });
  await w.ok("changeset_create", { name: "plan", description: "The plan" });
  bin = join(w.rootPath, ".dr", "bin");
  await mkdir(bin, { recursive: true });
  await useDr("ours");
  await writeFile(join(w.rootPath, ".gitignore"), ".dr/\n");
  git("init", "-q", "-b", "main");
  expect((await ensureChangesetMergeDriver(w.rootPath)).status).toBe("registered");
});
afterEach(() => w.remove());

describe("a plan merged through the driver", () => {
  const settled: Array<[string, { shared?: Act; ours: Act; theirs: Act; ends: Record<string, string>; note?: string }]> = [
    ["an edit on the element the other branch renames", { ours: () => rename(THIRD, SPARE), theirs: () => edit(THIRD, "x"), ends: { ...start, third: "spare: x, t" } }],
    ["an edit beside another's that took the id", { shared: () => edit(OTHER, "y"), ours: async () => { await remove(THING); await rename(THIRD, THING); }, theirs: () => edit(OTHER, "z"), ends: { other: "other: z, no link", third: "thing: start-third, t" } }],
    ["changes of different elements", { ours: () => edit(THING, "x"), theirs: async () => { await edit(OTHER, "y"); await link(OTHER, "n"); }, ends: { ...start, thing: "thing: x, no link", other: "other: y, n" } }],
    ["a change one branch takes back", { shared: async () => { await edit(THING, "x"); await edit(OTHER, "y"); }, ours: () => unstage(THING), theirs: () => edit(OTHER, "z"), ends: { ...start, other: "other: z, no link" } }],
    ["what one branch adds to an edit the other takes back", { shared: () => edit(THIRD, "x"), ours: () => unstage(THIRD), theirs: () => note(THIRD, "d"), ends: start, note: "d" }],
    ["what one branch adds to an edit the other takes back and makes anew", { shared: () => edit(THIRD, "x"), ours: async () => { await unstage(THIRD); await edit(THIRD, "x2"); }, theirs: () => note(THIRD, "d"), ends: { ...start, third: "third: x2, t" }, note: "d" }],
    ["an edit one branch takes back and makes anew as the other does", { shared: () => edit(THIRD, "x"), ours: async () => { await unstage(THIRD); await edit(THIRD, "x2"); }, theirs: () => edit(THIRD, "x2"), ends: { ...start, third: "third: x2, t" } }],
    ["an element made anew where the other branch deletes the old one over again", { shared: () => remove(OTHER), ours: () => add("other"), theirs: async () => { await unstage(OTHER); await remove(OTHER); }, ends: { thing: start.thing, third: start.third, planned: "other: , no link" } }],
    ["the same rename on both", { ours: () => rename(THIRD, SPARE), theirs: () => rename(THIRD, SPARE), ends: { ...start, third: "spare: start-third, t" } }],
  ];
  for (const way of Object.keys(WAYS)) {
    for (const [what, { shared, ours, theirs, ends, note: written }] of settled) {
      it(`${way}: lands ${what}`, async () => {
        await shared?.();
        await branches(ours, theirs);
        const run = bring(way);
        expect(run.out).not.toContain("stopped");
        expect(run.status).toBe(0);
        expect(await land()).toBe("landed");
        expect(await base()).toEqual(ends);
        if (written) expect((await w.call("model_show", { id: THIRD, base: true })).content[0].text).toContain(`"documentation": "${written}"`);
      });
    }

    it(`${way}: stops where one branch deletes what the other edits, and dr reads the plan only once that is settled`, async () => {
      await branches(() => remove(THIRD), () => edit(THIRD, "x"));
      const run = bring(way);
      expect(run.status).not.toBe(0);
      expect(run.out).toContain("the two branches of this plan clash");
      expect(run.out).toContain(`"third" (${THIRD})`);
      expect(run.out).toContain("deletes it");
      expect(run.out).toContain("changes its description");

      // Both sides are in the file, and committing it as it is hides nothing: no call reads it.
      const text = await planFile();
      expect(text).toContain("<<<<<<<");
      expect(text).toContain("# ");
      git("add", "-A");
      git("-c", "core.editor=true", "commit", "-q", "--no-verify", "-m", "as it is");
      const said = await land();
      expect(said).toContain("changes.yaml");
      expect(said).not.toBe("landed");
      expect(await w.call("changeset_show", { changeset: "plan" })).toMatchObject({ isError: true });
      expect(git("status", "--porcelain")).toBe("");
    });
  }

  it("prints a call for either branch that settles it, and the merge then goes through", async () => {
    await branches(() => remove(THIRD), () => edit(THIRD, "x"));
    const run = bring("merged into ours");
    const calls = [...run.out.matchAll(/on (ours|theirs) \((\S+)\): changeset_unstage (\{.*\})/g)];
    expect(calls.map(([, side, branch]) => [side, branch])).toEqual([["ours", "HEAD"], ["theirs", "theirs"]]);
    git("merge", "--abort");
    for (const [[, , , args], branch, ends] of [[calls[1], "theirs", { other: start.other, thing: start.thing }], [calls[0], "ours", { ...start, third: "third: x, t" }]] as const) {
      git("checkout", "-q", "-b", `${branch}-settled`, branch);
      await open();
      await w.ok("changeset_unstage", JSON.parse(args));
      commit("take one back");
      git("merge", "--no-edit", branch === "ours" ? "theirs" : "ours");
      expect(await land()).toBe("landed");
      expect(await base()).toEqual(ends as Record<string, string>);
      git("reset", "-q", "--hard");
    }
  });

  it("names two elements that come to one id", async () => {
    await branches(() => rename(THING, SPARE), () => rename(OTHER, SPARE));
    const run = bring("merged into ours");
    expect(run.status).not.toBe(0);
    expect(run.out).toMatch(/"(thing|other)" \(\S+\) and "(thing|other)" \(\S+\), both at product\.feature\.spare/);
  });

  it("stops where one branch takes back the change the other goes on from", async () => {
    await edit(THIRD, "x");
    await branches(() => unstage(THIRD), () => edit(THIRD, "xx"));
    const run = bring("merged into ours");
    expect(run.status).not.toBe(0);
    expect(run.out).toContain("takes back what the plan did to it");
  });

  it("names both ids of a rename where older rows don't say which element is meant, and that call settles it", async () => {
    await rename(THIRD, SPARE);
    await w.forgetElements();
    await branches(() => edit(SPARE, "e"), () => rename(SPARE, THIRD));
    const run = bring("merged into ours");
    expect(run.status).not.toBe(0);
    const [, call] = /on ours \(HEAD\): changeset_unstage (\{.*\})/.exec(run.out) ?? [];
    expect(JSON.parse(call ?? "{}").changes).toEqual(expect.arrayContaining([{ elementId: SPARE }, { elementId: THIRD }]));
    git("merge", "--abort");
    await open();
    await w.ok("changeset_unstage", JSON.parse(call));
    commit("take it back");
    expect(bring("merged into ours").status).toBe(0);
  });

  it("keeps the plan unread where one of its two files is settled and the other is not", async () => {
    await edit(THING, "x");
    await edit(OTHER, "y");
    await branches(async () => { await unstage(THING); await remove(THIRD); }, async () => { await unstage(OTHER); await edit(THIRD, "x"); });
    expect(bring("merged into ours").status).not.toBe(0);
    expect(await planFile()).toContain("<<<<<<<");
    expect(await planFile("unstaged.yaml")).not.toContain("<<<<<<<");
    expect(await w.call("changeset_show", { changeset: "plan" })).toMatchObject({ isError: true });
    // The other way round: the rows settled, and the list of what was taken back left in conflict.
    git("merge", "--abort");
    const file = join(await planFolder(), "unstaged.yaml");
    await writeFile(file, `<<<<<<< ours\n${await readFile(file, "utf-8")}=======\n>>>>>>> theirs\n`);
    expect(await w.call("changeset_show", { changeset: "plan" })).toMatchObject({ isError: true });
  });
});

describe("a clone whose dr can't run the driver", () => {
  for (const which of ["none", "older"] as const) {
    it(`merges by line and says so, with ${which === "none" ? "no dr" : "one from before the command"} on the PATH`, async () => {
      await branches(() => edit(THING, "x"), () => edit(OTHER, "y"));
      await useDr(which);
      const run = bring("merged into ours");
      expect(run.status).toBe(0);
      expect(run.out).toContain("is merged by line");
      expect(await land()).toBe("landed");
      expect(await base()).toEqual({ ...start, thing: "thing: x, no link", other: "other: y, no link" });
    });
  }

  for (const which of ["broken", "crashing"] as const) {
    it(`leaves a conflict with both versions, with a ${which} dr on the PATH`, async () => {
      await branches(() => edit(THING, "x"), () => edit(OTHER, "y"));
      await useDr(which);
      const run = bring("merged into ours");
      expect(run.status).not.toBe(0);
      const text = await planFile();
      expect(text.startsWith("<<<<<<< ours")).toBe(true);
      expect(text).toContain('"description":"x"');
      expect(text).toContain('"description":"y"');
      expect(git("status", "--porcelain")).toMatch(/^UU .*changes\.yaml$/m);
      expect(git("status", "--porcelain")).not.toContain(".both");
      expect(await w.call("changeset_show", { changeset: "plan" })).toMatchObject({ isError: true });
    });
  }
});

describe("registering the driver", () => {
  const attributes = () => readFile(join(w.rootPath, ".git", "info", "attributes"), "utf-8");

  it("keeps the lines a person has, and adds its own once", async () => {
    const file = join(w.rootPath, ".git", "info", "attributes");
    await writeFile(file, "*.psd binary");
    expect(await ensureChangesetMergeDriver(w.rootPath)).toEqual({ status: "registered", wrote: true });
    const text = await attributes();
    expect(text.startsWith("*.psd binary\n#")).toBe(true);
    for (const rule of CHANGESET_DRIVER_RULES) expect(text.split("\n").filter((line) => line === rule)).toHaveLength(1);
    expect(await ensureChangesetMergeDriver(w.rootPath)).toEqual({ status: "registered", wrote: false });
    expect(await attributes()).toBe(text);
  });

  it("stays out where the setting says so, and where somebody chose another merge for these files", async () => {
    const file = join(w.rootPath, ".git", "info", "attributes");
    git("config", "dr.changesetMerge", "false");
    await writeFile(file, "");
    expect(await ensureChangesetMergeDriver(w.rootPath)).toEqual({ status: "off", wrote: false });
    git("config", "--unset", "dr.changesetMerge");
    for (const line of ["*.yaml merge=union\n", "documentation-robotics/** merge=union\n", "**/changes.yaml merge=mine\n**/unstaged.yaml merge=mine\n", "**/changes.yaml merge=union\n"]) {
      await writeFile(file, line);
      expect(await ensureChangesetMergeDriver(w.rootPath)).toEqual({ status: "other", wrote: false });
      expect(await attributes()).toBe(line);
    }
  });

  it("replaces a registration that isn't this version's, and adds no line twice", async () => {
    const text = await attributes();
    git("config", "merge.dr-changeset.driver", "dr merge-changeset %A");
    expect(await changesetDriverStatus(w.rootPath)).toBe("missing");
    expect(await ensureChangesetMergeDriver(w.rootPath)).toEqual({ status: "registered", wrote: true });
    expect(await attributes()).toBe(text);
  });

  it("is one for all worktrees of a clone, and a new clone has none until dr writes there", async () => {
    commit("the plan");
    const [tree, clone] = [join(w.rootPath, ".dr", "tree"), join(w.rootPath, ".dr", "clone")];
    git("worktree", "add", "-q", tree, "-b", "tree");
    expect(await changesetDriverStatus(tree)).toBe("registered");
    git("clone", "-q", w.rootPath, clone);
    expect(await changesetDriverStatus(clone)).toBe("missing");
  });
});

/** What a generated branch does to the plan: each says which elements it changes, by the name they were made with. */
describe("generated orders", () => {
  const orders = ordersToTry([...Array(12).keys()]);
  afterAll(() => everyOrderJudged(orders));

  it.each(orders)("order %i lands each branch's changes on their own elements, or stops", counted(async (seed) => {
    const next = numbers(seed * 7919 + 13);
    const pick = <T>(from: T[]): T => from[Math.floor(next() * from.length)];
    const did: string[] = [];
    /** What a branch left: where each element is and what it says, by the plan's view. */
    const view = async () => Object.fromEntries(Object.entries(await w.places("view")).map(([id, held]) => [held.who, { id, says: held.description }]));
    const act = async (branch: string, n: number) => {
      const places = await w.places("view");
      const here = Object.keys(places).filter((id) => id.startsWith("product.feature."));
      const id = pick(here);
      const free = [THING, OTHER, THIRD, SPARE, EXTRA].filter((one) => !here.includes(one));
      const kind = pick(["edit", "edit", "rename", "take", "delete", "swap", "take back"]);
      // An edit of an element that hasn't moved: what is left of half a rename is not this test's.
      if (kind === "take back") {
        const edited = here.find((one) => one === `product.feature.${places[one].who}` && places[one].description !== `start-${places[one].who}`);
        if (edited) { did.push(`${branch}: take back ${edited}`); await unstage(edited); return next() < 0.5 ? edit(edited, `${branch}${n}`) : undefined; }
      }
      did.push(`${branch}: ${kind} ${id}`);
      if (kind === "edit" || kind === "take back" || here.length < 2) return edit(id, `${branch}${n}`);
      const to = pick(here.filter((one) => one !== id));
      if (kind === "delete") return remove(id);
      if (kind === "rename") return rename(id, pick(free));
      if (kind === "take") { await remove(to); return rename(id, to); }
      const spare = pick(free);
      await rename(id, spare);
      await rename(to, id);
      return rename(spare, to);
    };
    if (next() < 0.5) await act("shared", 0);
    const was = await view();
    const left: Array<Awaited<ReturnType<typeof view>>> = [];
    const side = (branch: string) => async () => {
      for (let n = 1 + Math.floor(next() * 2); n > 0; n--) await act(branch, n);
      left.push(await view());
    };
    await branches(side("ours"), side("theirs"));
    const [ours, theirs] = left;

    // What the two come to, for each element: undefined where they did two things to it.
    const merged: Record<string, { id: string; says: string } | null> = {};
    let clash = "";
    for (const who of Object.keys(was)) {
      const [b, o, t] = [was[who], ours[who], theirs[who]];
      const isSame = (one?: typeof b, two?: typeof b) => one?.id === two?.id && one?.says === two?.says;
      if (!o || !t) {
        if ((o && !isSame(o, b)) || (t && !isSame(t, b))) clash = `${who} deleted and changed`;
        merged[who] = null;
        continue;
      }
      const one = <T>(from: T, our: T, their: T): T => { if (our !== from && their !== from && our !== their) clash = `${who} changed in two ways`; return our === from ? their : our; };
      merged[who] = { id: one(b.id, o.id, t.id), says: one(b.says, o.says, t.says) };
    }
    const ids = Object.values(merged).flatMap((one) => one?.id ?? []);
    if (new Set(ids).size < ids.length) clash ||= "two at one id";

    const run = bring(pick(Object.keys(WAYS)));
    const order = did.join("; ");
    if (clash) {
      expect([order, clash, run.status === 0 ? "merged" : "stopped"]).toEqual([order, clash, "stopped"]);
      return;
    }
    expect([order, run.status === 0 ? "merged" : run.out]).toEqual([order, "merged"]);
    expect([order, await land()]).toEqual([order, "landed"]);
    const now = Object.fromEntries(Object.entries(await w.places("base")).map(([id, held]) => [held.who, { id, says: held.description }]));
    expect([order, now]).toEqual([order, Object.fromEntries(Object.entries(merged).filter(([, one]) => one)) as typeof now]);
  }));
});
