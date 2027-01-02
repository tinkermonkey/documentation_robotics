/**
 * Whatever two branches move, replace, edit, link, delete and make, `changeset_merge` leaves each element and link as
 * the two meant, or lists it with a call that is taken (#2935). Each order is generated: a few landed changes on either
 * branch, in some of them on an element that has no stored id, or with two that share one. The judge reads the three
 * models and what the merge listed, by the rules its answer and docs/CHANGE_MODELING.md give, and nothing of how it is done.
 *
 * DR_LANDING_ORDERS=<n> and DR_LANDING_FROM=<n> try more (see tests/helpers/moving-elements.ts).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { counted, everyOrderJudged, MovingElements, note, ordersToTry, PREFIX } from "../../helpers/moving-elements.js";

const IDS = ["thing", "other", "third", "spare", "extra"].map((name) => `${PREFIX}${name}`);
const [THING, OTHER, THIRD] = IDS;
const [BUYER, SELLER] = ["product.persona.buyer", "product.persona.seller"];

/** An element as a branch has it. Its `documentation` says which it is for good: no order changes that. */
interface Held { id: string; name: string; says: string }
interface Side { held: Map<string, Held>; links: Set<string> }
interface Overlap { kind: string; id: string; detail: string }

const CALL = /(model_update|model_delete|relationship_delete) (\{\S*\})/;

let w: MovingElements | undefined;
afterEach(async () => { await w?.remove(); w = undefined; });

async function sideOf(world: MovingElements): Promise<Side> {
  const model = await Model.load(world.rootPath);
  const held = new Map<string, Held>();
  const whoAt = new Map<string, string>();
  for (const e of (await model.getBaseLayer("product"))!.listElements()) {
    if (!e.path.startsWith(PREFIX)) continue;
    const who = String(e.attributes!.documentation);
    if (held.has(who)) throw new Error(`${who} is at ${held.get(who)!.id} and ${e.path}`);
    held.set(who, { id: e.path, name: e.name, says: e.description ?? "" });
    whoAt.set(e.path, who);
  }
  // The rows as written: an end by stored id is read as the element that has it, and two can.
  const pathOf = new Map<string, string>();
  for (const layer of model.getLayerNames()) for (const e of (await model.getBaseLayer(layer))?.listElements() ?? []) pathOf.set(e.id, e.path);
  const end = (is: string) => { const path = pathOf.get(is) ?? is; return whoAt.get(path) ?? (path.startsWith(PREFIX) ? `gone:${path}` : path); };
  return { held, links: new Set(model.getBaseRelationships().map((r) => `${end(r.source)} ${r.predicate} ${end(r.target)}`)) };
}

/** Writes an element's stored id in its model file, or takes it out. */
async function writeId(world: MovingElements, path: string, id?: string): Promise<void> {
  const dir = join(world.rootPath, "documentation-robotics", "model");
  const entry = new RegExp(`(^${path.replaceAll(".", "\\.")}:\\n(?:  .*\\n)*?)  id: .*\\n`, "m");
  for (const file of await readdir(dir, { recursive: true })) {
    if (!file.endsWith(".yaml")) continue;
    const text = await readFile(join(dir, file), "utf-8");
    if (entry.test(text)) await writeFile(join(dir, file), text.replace(entry, (_all, start: string) => `${start}${id ? `  id: ${id}\n` : ""}`));
  }
  clearModelCache();
}
const storedId = async (world: MovingElements, path: string) => (await (await Model.load(world.rootPath)).getBaseLayer("product"))!.getElement(path)!.id;

/** A few changes by one branch, each landed on its own or all at once. */
async function change(world: MovingElements, by: string): Promise<void> {
  const some = <T>(from: readonly T[]) => world.pick(from);
  let made = 0;
  const one = async () => {
    const { held, links } = await viewOf(world);
    const have = [...held.values()].map((el) => el.id);
    const free = IDS.filter((id) => !have.includes(id));
    if (have.length === 0) return;
    const [a, b] = [some(have), some(have)];
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await world.call(name, args);
      world.order.push(`${by}: ${name} ${JSON.stringify(args).replaceAll(PREFIX, "")}${result.isError ? " (refused)" : ""}`);
    };
    const make = (id: string) => call("model_add", { layer: "product", type: "feature", name: id.slice(PREFIX.length), description: `new ${by}`, attributes: { priority: "low", status: "planned", documentation: `${by}-${world.order.length}-${++made}` } });
    const rename = (id: string, newId: string) => call("model_update", { id, newId });
    const remove = (id: string) => call("model_delete", { id, force: true });
    const acts: Record<string, () => Promise<unknown>> = {
      move: async () => free.length > 0 && rename(a, some(free)),
      take: async () => { if (a !== b) { await remove(b); await rename(a, b); } },
      swap: async () => { if (a !== b) { await rename(a, `${PREFIX}tmp`); await rename(b, a); await rename(`${PREFIX}tmp`, b); } },
      remove: () => remove(a),
      edit: () => call("model_update", { id: a, description: `${by} ${world.order.length}` }),
      name: () => call("model_update", { id: a, name: `${by} name ${world.order.length}` }),
      link: () => call("relationship_add", a !== b && world.next() < 0.5 ? { source: a, predicate: "depends-on", target: b } : { source: a, predicate: "serves", target: SELLER }),
      unlink: async () => {
        if (links.size === 0) return;
        const [source, predicate, target] = some([...links]).split(" ").map((end) => held.get(end)?.id ?? end);
        await call("relationship_delete", { source, predicate, target });
      },
      make: async () => free.length > 0 && make(some(free)),
      remake: async () => { await remove(a); await make(a); },
    };
    await acts[some(["move", "move", "move", "take", "swap", "remove", "remove", "edit", "edit", "name", "link", "link", "unlink", "unlink", "make", "make", "remake"])]();
  };
  const count = 1 + Math.floor(world.next() * 4);
  const isOneLanding = world.next() < 0.5;
  for (let n = 0; n < count; n += isOneLanding ? count : 1) {
    const changeset = `${by}-${n}`;
    await world.ok("changeset_create", { name: changeset, description: "A change on one branch" });
    for (let k = 0; k < (isOneLanding ? count : 1); k++) await one();
    if ((await world.call("changeset_commit", { changeset })).isError) { world.order.push("(not landed)"); await world.call("changeset_deactivate"); }
    clearModelCache();
  }
}

/** What an open plan leaves, for the next call to name elements by. */
async function viewOf(world: MovingElements): Promise<Side> {
  const model = await Model.load(world.rootPath);
  const elements = ((await model.getLayer("product"))?.listElements() ?? []).filter((e) => e.path.startsWith(PREFIX));
  const held = new Map(elements.map((e) => [String(e.attributes?.documentation), { id: e.path, name: e.name, says: e.description ?? "" }]));
  const whoAt = new Map([...held].map(([who, { id }]) => [id, who]));
  for (const e of elements) whoAt.set(e.id, String(e.attributes?.documentation));
  const end = (is: string) => whoAt.get(is) ?? is;
  return { held, links: new Set(model.relationships.getAll().map((r) => `${end(r.source)} ${r.predicate} ${end(r.target)}`)) };
}

/**
 * Two elements that the merge reads as one: made again under the id and name of the base's where the other branch left
 * that as it was, or made on both branches under one id and name. Gives them one name to judge by.
 */
function readAsOne(was: Side, ours: Side, theirs: Side): Map<string, string> {
  const one = new Map<string, string>();
  const isSame = (a: Held, b: Held) => a.id === b.id && a.name === b.name;
  const remade = (side: Side, who: string) => (side.held.has(who) ? undefined : [...side.held].find(([other, el]) => !was.held.has(other) && isSame(el, was.held.get(who)!))?.[0]);
  for (const [who, el] of was.held) {
    const [here, there, mine] = [remade(ours, who), remade(theirs, who), ours.held.get(who)];
    if (there && (here || !mine || (isSame(mine, el) && mine.says === el.says))) one.set(there, who);
    if (here) one.set(here, who);
  }
  for (const [who, el] of theirs.held) {
    if (was.held.has(who) || one.has(who)) continue;
    const mine = [...ours.held].find(([other, its]) => !was.held.has(other) && !one.has(other) && isSame(el, its));
    if (mine) one.set(who, mine[0]);
  }
  return one;
}

const readBy = (side: Side, one: Map<string, string>): Side => ({
  held: new Map([...side.held].map(([who, el]) => [one.get(who) ?? who, el])),
  links: new Set([...side.links].map((link) => link.split(" ").map((end) => one.get(end) ?? end).join(" "))),
});

/** What the merged model has that neither branch meant, and no entry says. */
function wrongs(sides: { was: Side; ours: Side; theirs: Side; merged: Side }, overlaps: Overlap[]): string[] {
  const one = readAsOne(sides.was, sides.ours, sides.theirs);
  const [was, ours, theirs, merged] = [sides.was, sides.ours, sides.theirs, sides.merged].map((side) => readBy(side, one));
  const wrong: string[] = [];
  const lists = (ids: Array<string | undefined>, ...kinds: string[]) => overlaps.some(({ kind, id }) => kinds.includes(kind) && ids.includes(id));
  const linkOf = (side: Side, link: string) => { const [source, predicate, target] = link.split(" ").map((end) => side.held.get(end)?.id ?? end); return `${source} --${predicate}--> ${target}`; };
  const linkedHere = (who: string) => [...ours.links].some((link) => !was.links.has(link) && link.split(" ").includes(who));
  const staysFor = new Set<string>();
  for (const who of new Set([was, ours, theirs, merged].flatMap((side) => [...side.held.keys()]))) {
    const [b, o, t, m] = [was, ours, theirs, merged].map((side) => side.held.get(who));
    // Such an entry has the id of one it may be, and names the others.
    const unclear = overlaps.some(({ kind, id, detail }) => kind === "unclear-which-element" && [b, o, t].some((el) => el && `${id} ${detail}`.match(/product\.feature\.[\w-]+/g)!.includes(el.id)));
    const isSame = (x: Held, y: Held) => x.id === y.id && x.name === y.name && x.says === y.says;
    const isAt = (x: Held | undefined) => !!m && !!x && isSame(m, x);
    if (b && o && !t) {
      if (!isSame(b, o) || linkedHere(who) || unclear) {
        staysFor.add(who);
        if (!isAt(o)) wrong.push(`${who}: removed there and changed here, and is ${m ? `at ${m.id}` : "gone"}`);
        if (!unclear && !lists([o.id], "removed-there-changed-here")) wrong.push(`${who}: removed there and changed here, and not listed`);
      } else if (m) wrong.push(`${who}: removed there, and is still at ${m.id}`);
    } else if (t && !o) {
      const isNew = !b;
      if (m ? !isNew || !isAt(t) : !(b && isSame(b, t)) && !unclear && !lists([t.id], isNew ? "id-taken-here" : "changed-there-removed-here", ...(isNew ? ["changed-there-removed-here", "added-on-both-sides"] : []))) {
        wrong.push(`${who}: ${isNew ? "new there" : "removed here"}, and is ${m ? `at ${m.id}` : "nowhere, and not listed"}`);
      }
    } else if (o && !t) {
      if (!isAt(o)) wrong.push(`${who}: new here, and is ${m ? `at ${m.id}` : "gone"}`);
    } else if (o && t) {
      if (!m) { wrong.push(`${who}: both have it, and it is gone`); continue; }
      const from = b ?? { id: o.id, name: "", says: "" };
      const settle = (field: keyof Held, ...kinds: string[]) => {
        if (o[field] === t[field] || t[field] === from[field]) { if (m[field] !== o[field]) wrong.push(`${who}: its ${field} is ${m[field]}, not ${o[field]}`); return; }
        if (o[field] === from[field] && m[field] === t[field]) return;
        if (m[field] !== o[field]) wrong.push(`${who}: its ${field} is ${m[field]}: ${o[field]} here, ${t[field]} there`);
        else if (!unclear && !lists([field === "id" ? t.id : o.id], ...kinds)) wrong.push(`${who}: its ${field} stays ${o[field]}, ${t[field]} there, and not listed`);
      };
      settle("id", "moved-there-changed-here");
      for (const field of ["name", "says"] as const) settle(field, "changed-on-both-sides", "added-on-both-sides");
    } else if (m) wrong.push(`${who}: removed on both, and is at ${m.id}`);
  }
  const isThere = (link: string) => [link.split(" ")[0], link.split(" ")[2]].every((end) => merged.held.has(end) || !was.held.has(end) && !ours.held.has(end) && !theirs.held.has(end));
  for (const link of new Set([...was.links, ...ours.links, ...theirs.links, ...merged.links])) {
    const [b, o, t, m] = [was, ours, theirs, merged].map((side) => side.links.has(link));
    const isListed = lists([linkOf(theirs, link), linkOf(ours, link)], "endpoint-missing-here", "unclear-which-element");
    if (!isThere(link)) {
      if (m) wrong.push(`${link}: an end is nowhere`);
      else if (t && !b && !isListed) wrong.push(`${link}: new there, not here, and not listed`);
      continue;
    }
    const isKept = o && link.split(" ").some((end) => staysFor.has(end));
    const want = b ? o && (t || isKept) : o || t;
    if (m !== want && !isListed) wrong.push(`${link}: ${want ? "lost" : b || o || t ? "still there" : "linked by nobody"}`);
  }
  return wrong;
}

const asked = ordersToTry([...Array(6).keys()]);

describe("a merge settles or lists what two branches did (#2935)", () => {
  it.each(asked)("order %i", counted(async (seed) => {
    const world = (w = await MovingElements.create(seed));
    const git = (...args: string[]) => { const r = spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: world.rootPath, encoding: "utf-8" }); if (r.status !== 0) throw new Error(r.stderr); };
    const commit = () => { git("add", "-A", "-f"); git("commit", "-q", "--allow-empty", "-m", "x"); };
    await world.ok("changeset_create", { name: "links", description: "More links" });
    await world.ok("relationship_add", { relationships: [{ source: THING, predicate: "depends-on", target: OTHER }, { source: OTHER, predicate: "depends-on", target: THIRD }, { source: THIRD, predicate: "serves", target: BUYER }] });
    await world.ok("changeset_commit", { changeset: "links" });
    const kind = world.next();
    const copied = async (by: string) => {
      const have = [...(await sideOf(world)).held.values()].map((el) => el.id);
      if (have.length < 2) return;
      const [to, from] = [have[0], have[1 + Math.floor(world.next() * (have.length - 1))]];
      world.order.push(`${by}: ${to} has the stored id of ${from}`.replaceAll(PREFIX, ""));
      await writeId(world, to, await storedId(world, from));
    };
    if (kind < 0.3) { const path = world.pick([THING, OTHER, THIRD]); world.order.push(`${path.slice(PREFIX.length)} has no stored id`); await writeId(world, path); }
    git("init", "-q", "-b", "main");
    commit();
    const was = await sideOf(world);
    git("checkout", "-q", "-b", "theirs");
    await change(world, "there");
    const theirs = await sideOf(world);
    if (kind >= 0.3 && kind < 0.36) await copied("there");
    commit();
    git("checkout", "-q", "main");
    clearModelCache();
    await change(world, "here");
    const ours = await sideOf(world);
    if (kind >= 0.36 && kind < 0.42) await copied("here");
    commit();

    const report = JSON.parse((await world.ok("changeset_merge", { from: "theirs" })).content[0].text);
    const overlaps = report.overlaps.listed as Overlap[];
    const { order } = world;
    const staged = await world.call("changeset_merge", { from: "theirs", stage: true, changeset: "merged" });
    if (!staged.isError) {
      const landed = await world.call("changeset_commit", { changeset: "merged" });
      if (landed.isError) {
        await note({ seed, order, did: "refused", detail: landed.content[0].text });
        expect({ order, refused: landed.content[0].text }).toEqual({ order, refused: undefined });
      }
    } else expect(staged.content[0].text).toContain("Nothing to stage");
    clearModelCache();
    const merged = await sideOf(world);
    const wrong = wrongs({ was, ours, theirs, merged }, overlaps);

    // The calls it gives are taken, once the merge has landed: of one entry, as another's can change the same element.
    const withCall = overlaps.filter(({ detail }) => CALL.test(detail));
    if (wrong.length === 0 && withCall.length > 0) {
      const { detail } = world.pick(withCall);
      const [, name, args] = CALL.exec(detail)!;
      await world.ok("changeset_create", { name: "settled", description: "As an entry says" });
      const said = await world.call(name, JSON.parse(args));
      const answer = said.content[0].text as string;
      if (said.isError || /"invalid":\s*[1-9]/.test(answer)) wrong.push(`the call of "${detail}" is refused: ${answer.slice(0, 400)}`);
      else { const landed = await world.call("changeset_commit", { changeset: "settled" }); if (landed.isError) wrong.push(`the call of "${detail}" doesn't land: ${landed.content[0].text.slice(0, 600)}`); }
    }
    await note({ seed, order, did: wrong.length > 0 ? "wrong" : overlaps.length > 0 ? "listed" : "settled", kinds: overlaps.map(({ kind: of }) => of), detail: wrong });
    expect({ order, overlaps: overlaps.map(({ kind: of, id }) => `${of} ${id}`), wrong }).toEqual({ order, overlaps: expect.any(Array), wrong: [] });
  }), 60_000);

  it("had a verdict on every order asked for", () => everyOrderJudged(asked));
});
