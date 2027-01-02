/**
 * Whatever two branches move, replace, edit, link, delete and make, `changeset_merge` leaves each element and link as
 * the two meant, or lists it with a call that is taken (#2935). Each order is generated: a few landed changes on either
 * branch, accepted gaps, other types and elements with one source among them, in some of them on an element that has no
 * stored id, which both may move twice, or with two that share one. Some merges accept the pairings. The judge reads the three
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
const [THING, OTHER, THIRD, SPARE] = IDS;
const FIRST = [THING, OTHER, THIRD];
const sourceOf = (id: string) => ({ sourceFile: `src/${id.slice(PREFIX.length)}.ts`, sourceSymbol: "one", sourceProvenance: "manual" });
const CAPABILITY = "product.softwarecapability.";
const isOurs = (path: string) => path.startsWith(PREFIX) || path.startsWith(CAPABILITY);
/** What no feature here needs, as gap_accept takes it. */
const GAPS = [{ direction: "outgoing", predicate: "realizes", otherType: "product.softwarecapability" }, { direction: "outgoing", predicate: "satisfies", otherType: "motivation.requirement" }];
const [BUYER, SELLER] = ["product.persona.buyer", "product.persona.seller"];

/** An element as a branch has it. Its `documentation` says which it is for good: no order changes that. */
interface Held { id: string; name: string; says: string; gaps: string }
const heldAs = (e: { path: string; name: string; description?: string; accepted_gaps?: Array<{ predicate: string }> }): Held => ({ id: e.path, name: e.name, says: e.description ?? "", gaps: (e.accepted_gaps ?? []).map((gap) => gap.predicate).sort().join(" ") });
interface Side { held: Map<string, Held>; links: Set<string> }
interface Overlap { kind: string; id: string; detail: string }
/** The pairings the merge was told to accept, and the ids of the others' elements that wait on one. */
interface Pairings { accepted: Array<{ theirs: string; ours: string }>; open: string[] }

const CALL = /(model_update|model_delete|relationship_delete) (\{\S*\})/;
/** The other call an entry gives: changeset_merge again with this, which adds the other branch's element. */
const TAKE = /takeTheirs: (\["(\S*?)"\])(?:, which)? adds/;

let w: MovingElements | undefined;
afterEach(async () => { await w?.remove(); w = undefined; });

async function sideOf(world: MovingElements): Promise<Side> {
  const model = await Model.load(world.rootPath);
  const held = new Map<string, Held>();
  const whoAt = new Map<string, string>();
  for (const e of (await model.getBaseLayer("product"))!.listElements()) {
    if (!isOurs(e.path)) continue;
    const who = String(e.attributes!.documentation);
    if (held.has(who)) throw new Error(`${who} is at ${held.get(who)!.id} and ${e.path}`);
    held.set(who, heldAs(e));
    whoAt.set(e.path, who);
  }
  // The rows as written: an end by stored id is read as the element that has it, and two can.
  const pathOf = new Map<string, string>();
  for (const layer of model.getLayerNames()) for (const e of (await model.getBaseLayer(layer))?.listElements() ?? []) pathOf.set(e.id, e.path);
  const end = (is: string) => { const path = pathOf.get(is) ?? is; return whoAt.get(path) ?? (isOurs(path) ? `gone:${path}` : path); };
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

/** A few changes by one branch, each landed on its own or all at once; `first`, where given, before them. */
async function change(world: MovingElements, by: string, gapped: { id: string; gap: (typeof GAPS)[number] }, first?: string): Promise<void> {
  const some = <T>(from: readonly T[]) => world.pick(from);
  let made = 0;
  const one = async (which?: string) => {
    const { held, links } = await viewOf(world);
    const have = [...held.values()].map((el) => el.id);
    const free = IDS.filter((id) => !have.includes(id));
    if (have.length === 0) return;
    const its = which?.endsWith(" its") ? have.find((id) => id === gapped.id) : undefined;
    if (which?.endsWith(" its") && !its) return;
    const [a, b] = [its ?? some(have), some(have)];
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await world.call(name, args);
      world.order.push(`${by}: ${name} ${JSON.stringify(args).replaceAll(PREFIX, "")}${result.isError ? " (refused)" : ""}`);
    };
    const make = (id: string, source = {}) => call("model_add", { layer: "product", type: "feature", name: id.slice(PREFIX.length), description: `new ${by}`, ...source, attributes: { priority: "low", status: "planned", documentation: `${by}-${world.order.length}-${++made}` } });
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
      remake: async () => { await remove(a); if (a.startsWith(PREFIX)) await make(a); },
      accept: () => call("gap_accept", { element: a, ...some(GAPS), reason: "none" }),
      reopen: async () => {
        const open = [...held.values()].flatMap((el) => GAPS.filter((gap) => el.gaps.split(" ").includes(gap.predicate)).map((gap) => ({ element: el.id, ...gap })));
        if (open.length > 0) await call("gap_reopen", some(open));
      },
      // Another type, which has none of its links.
      retype: async () => {
        if (!a.startsWith(PREFIX)) return;
        const [who] = [...held].find(([, el]) => el.id === a)!;
        for (const link of links) if (link.split(" ").includes(who)) { const [source, predicate, target] = link.split(" ").map((end) => held.get(end)?.id ?? end); await call("relationship_delete", { source, predicate, target }); }
        await call("model_update", { id: a, type: "softwarecapability", attributes: { status: "planned", documentation: who } });
      },
      // New, with the source and an accepted gap that the one it can be paired with doesn't have.
      twin: async () => {
        if (free.length === 0) return;
        const id = some(free);
        await make(id, sourceOf(some(FIRST)));
        await call("gap_accept", { element: id, ...some(GAPS), reason: "none" });
      },
      spare: async () => free.includes(SPARE) && make(SPARE),
      // The accepted gaps of one element: one branch reopens what the base has, the other accepts the other.
      "reopen its": () => call("gap_reopen", { element: gapped.id, ...gapped.gap }),
      "accept its": () => call("gap_accept", { element: gapped.id, ...GAPS.find((gap) => gap !== gapped.gap), reason: "none" }),
    };
    const act = { "retype its": "retype", "link its": "link" }[which ?? ""] ?? which;
    await acts[act ?? some(["move", "move", "move", "take", "swap", "remove", "remove", "edit", "edit", "name", "link", "link", "unlink", "unlink", "make", "make", "remake", "accept", "accept", "reopen", "reopen", "retype", "twin"])]();
  };
  const count = 1 + Math.floor(world.next() * 4);
  const isOneLanding = world.next() < 0.5;
  for (let n = 0; n < count; n += isOneLanding ? count : 1) {
    const changeset = `${by}-${n}`;
    await world.ok("changeset_create", { name: changeset, description: "A change on one branch" });
    for (let k = 0; k < (isOneLanding ? count : 1); k++) await one(n + k === 0 ? first : undefined);
    if ((await world.call("changeset_commit", { changeset })).isError) { world.order.push("(not landed)"); await world.call("changeset_deactivate"); }
    clearModelCache();
  }
}

/** What an open plan leaves, for the next call to name elements by. */
async function viewOf(world: MovingElements): Promise<Side> {
  const model = await Model.load(world.rootPath);
  const elements = ((await model.getLayer("product"))?.listElements() ?? []).filter((e) => isOurs(e.path));
  const held = new Map(elements.map((e) => [String(e.attributes?.documentation), heldAs(e)]));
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
    if (there && (here || !mine || (isSame(mine, el) && mine.says === el.says && mine.gaps === el.gaps))) one.set(there, who);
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
function wrongs(sides: { was: Side; ours: Side; theirs: Side; merged: Side }, overlaps: Overlap[], pairings: Pairings): string[] {
  const one = readAsOne(sides.was, sides.ours, sides.theirs);
  // An accepted pairing is one element: the other branch's gives this one's its gaps and its links.
  const whoHas = (side: Side, id: string) => [...side.held].find(([, el]) => el.id === id)![0];
  const gains = new Map<string, string>();
  const twins = new Map<string, string>();
  for (const pair of pairings.accepted) {
    const [there, here] = [whoHas(sides.theirs, pair.theirs), whoHas(sides.ours, pair.ours)];
    twins.set(one.get(here) ?? here, pair.theirs);
    gains.set(one.get(here) ?? here, sides.theirs.held.get(there)!.gaps);
    one.set(there, one.get(here) ?? here);
    sides.theirs.held.delete(there);
  }
  const [was, ours, theirs, merged] = [sides.was, sides.ours, sides.theirs, sides.merged].map((side) => readBy(side, one));
  const wrong: string[] = [];
  const lists = (ids: Array<string | undefined>, ...kinds: string[]) => overlaps.some(({ kind, id }) => kinds.includes(kind) && ids.includes(id));
  const linkOf = (side: Side, link: string) => { const [source, predicate, target] = link.split(" ").map((end) => side.held.get(end)?.id ?? end); return `${source} --${predicate}--> ${target}`; };
  const linkedHere = (who: string) => [...ours.links].some((link) => !was.links.has(link) && link.split(" ").includes(who));
  const staysFor = new Set<string>();
  for (const who of new Set([was, ours, theirs, merged].flatMap((side) => [...side.held.keys()]))) {
    const [b, o, t, m] = [was, ours, theirs, merged].map((side) => side.held.get(who));
    // Such an entry has the element's id. Where it says what the element may be, it names each: one that leaves out where either branch has it is none.
    // One that lost its creation time too (#2939) is listed with the pairings.
    const ofMoves = (detail: string) => /^The other branch (moved|removed) .* landing that can put/.test(detail);
    const isUnclear = (isOfFields: boolean) => (!!t && pairings.open.includes(t.id)) || overlaps.some(({ kind, id, detail }) => {
      if (kind !== "unclear-which-element" || id.includes(" ") || (isOfFields && ofMoves(detail))) return false;
      if (!detail.includes("may be")) return [b, o, t].some((el) => el?.id === id);
      const named = `${id} ${detail}`.match(/product\.\w+\.[\w-]+/g)!;
      return [b, o, t].some((el) => el && named.includes(el.id)) && [o, t].every((el) => !el || named.includes(el.id));
    });
    const [unclear, isUnstaged] = [isUnclear(false), isUnclear(true)];
    const isSame = (x: Held, y: Held) => x.id === y.id && x.name === y.name && x.says === y.says && x.gaps === y.gaps;
    const waits = !!o && lists([o.id], "waits-on-pairing");
    const isAt = (x: Held | undefined) => !!m && !!x && isSame(m, x);
    if (b && o && !t) {
      if (gains.has(who)) {
        if (!m || m.id !== o.id) wrong.push(`${who}: paired, and is ${m ? `at ${m.id}` : "gone"}`);
        else if (!unclear && gains.get(who)!.split(" ").some((gap) => !m.gaps.split(" ").includes(gap))) wrong.push(`${who}: its gaps are ${m.gaps}, without the pairing's ${gains.get(who)}`);
      } else if (!isSame(b, o) || linkedHere(who) || unclear || waits) {
        staysFor.add(who);
        if (!isAt(o)) wrong.push(`${who}: removed there and changed here, and is ${m ? `at ${m.id}` : "gone"}`);
        if (!unclear && !waits && !lists([o.id], "removed-there-changed-here")) wrong.push(`${who}: removed there and changed here, and not listed`);
      } else if (m) wrong.push(`${who}: removed there, and is still at ${m.id}`);
    } else if (t && !o) {
      const isNew = !b;
      if (m ? !isNew || !isAt(t) : !(b && isSame(b, t)) && !unclear && !pairings.open.includes(t.id) && !lists([t.id], isNew ? "id-taken-here" : "changed-there-removed-here", ...(isNew ? ["changed-there-removed-here", "added-on-both-sides"] : []))) {
        wrong.push(`${who}: ${isNew ? "new there" : "removed here"}, and is ${m ? `at ${m.id}` : "nowhere, and not listed"}`);
      }
    } else if (o && !t) {
      const gaps = [...new Set([o.gaps, gains.get(who) ?? ""].join(" ").split(" "))].filter(Boolean).sort().join(" ");
      if (!isAt({ ...o, gaps }) && !(unclear && isAt(o))) wrong.push(`${who}: new here, and is ${m ? `at ${m.id}, with the gaps ${m.gaps}, not ${gaps}` : "gone"}`);
    } else if (o && t) {
      if (!m) { wrong.push(`${who}: both have it, and it is gone`); continue; }
      const from = b ?? { id: o.id, name: "", says: "", gaps: "" };
      const isRetyped = o.id.split(".")[1] !== t.id.split(".")[1];
      const settle = (field: keyof Held, ...kinds: string[]) => {
        if (o[field] === t[field] || t[field] === from[field]) { if (m[field] !== o[field]) wrong.push(`${who}: its ${field} is ${m[field]}, not ${o[field]}`); return; }
        if (o[field] === from[field] && m[field] === t[field]) return;
        if (m[field] !== o[field]) wrong.push(`${who}: its ${field} is ${m[field]}: ${o[field]} here, ${t[field]} there`);
        else if (!(field === "id" ? unclear : isUnstaged) && !lists([field === "id" ? t.id : o.id], ...kinds) && !(isRetyped && lists([t.id], "moved-there-changed-here"))) wrong.push(`${who}: its ${field} stays ${o[field]}, ${t[field]} there, and not listed`);
      };
      settle("id", "moved-there-changed-here");
      for (const field of ["name", "says"] as const) settle(field, "changed-on-both-sides", "added-on-both-sides");
      for (const gap of GAPS.map(({ predicate }) => predicate)) {
        const [before, here, there, is, paired] = [from.gaps, o.gaps, t.gaps, m.gaps, gains.get(who) ?? ""].map((gaps) => gaps.split(" ").includes(gap));
        const want = paired || (here === before ? there : here);
        if (is !== want && !isUnstaged && !(isRetyped && is === here)) wrong.push(`${who}: its gap ${gap} is ${is ? "there" : "not there"}: ${before} in the base, ${here} here, ${there} there`);
      }
    } else if (m) wrong.push(`${who}: removed on both, and is at ${m.id}`);
  }
  const isThere = (link: string) => [link.split(" ")[0], link.split(" ")[2]].every((end) => merged.held.has(end) || !was.held.has(end) && !ours.held.has(end) && !theirs.held.has(end));
  for (const link of new Set([...was.links, ...ours.links, ...theirs.links, ...merged.links])) {
    const [b, o, t, m] = [was, ours, theirs, merged].map((side) => side.links.has(link));
    const asTwin: Side = { ...theirs, held: new Map([...theirs.held, ...[...twins].map(([who, id]) => [who, { id, name: "", says: "", gaps: "" }] as const)]) };
    const isListed = lists([linkOf(theirs, link), linkOf(ours, link), linkOf(asTwin, link)], "endpoint-missing-here", "unclear-which-element", "waits-on-pairing");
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

// Each of these reached a fault once: no stored id, a copied one, a pairing, another type, accepted gaps.
const asked = ordersToTry([6, 9, 14, 20, 28, 29]);

describe("a merge settles or lists what two branches did (#2935)", () => {
  it.each(asked)("order %i", counted(async (seed) => {
    const world = (w = await MovingElements.create(seed));
    const git = (...args: string[]) => { const r = spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: world.rootPath, encoding: "utf-8" }); if (r.status !== 0) throw new Error(r.stderr); };
    const commit = () => { git("add", "-A", "-f"); git("commit", "-q", "--allow-empty", "-m", "x"); };
    await world.ok("changeset_create", { name: "links", description: "More links" });
    await world.ok("relationship_add", { relationships: [{ source: THING, predicate: "depends-on", target: OTHER }, { source: OTHER, predicate: "depends-on", target: THIRD }, { source: THIRD, predicate: "serves", target: BUYER }] });
    await world.ok("model_update", { updates: FIRST.map((id) => ({ id, ...sourceOf(id) })) });
    const gapped = { id: world.pick(FIRST), gap: world.pick(GAPS) };
    await world.ok("gap_accept", { element: gapped.id, ...gapped.gap, reason: "none" });
    await world.ok("changeset_commit", { changeset: "links" });
    const kind = world.next();
    const copied = async (by: string) => {
      const have = [...(await sideOf(world)).held.values()].map((el) => el.id);
      if (have.length < 2) return;
      const to = world.pick(have);
      const from = world.pick(have.filter((id) => id !== to));
      world.order.push(`${by}: ${to} has the stored id of ${from}`.replaceAll(PREFIX, ""));
      await writeId(world, to, await storedId(world, from));
    };
    /** Which element has no stored id. Either branch can move it by way of an id that none of the models has. */
    let without: string | undefined;
    const wander = async (by: string): Promise<string | undefined> => {
      const [path, free] = [without, IDS.filter((id) => !FIRST.includes(id))];
      if (!path || world.next() < 0.4) return;
      const to = world.pick(free);
      for (const [id, newId] of [[path, `${PREFIX}by-way-${by}`], [`${PREFIX}by-way-${by}`, to]]) {
        world.order.push(`${by}: model_update ${JSON.stringify({ id, newId })} (landed on its own)`.replaceAll(PREFIX, ""));
        await world.ok("changeset_create", { name: `way-${by}-${newId === to}`, description: "A move" });
        await world.ok("model_update", { id, newId });
        await world.ok("changeset_commit", { changeset: `way-${by}-${newId === to}` });
        clearModelCache();
      }
      return to;
    };
    /** In some orders both branches make an element at one id, or change the gaps of one. */
    const both = kind >= 0.3 ? world.next() : 1;
    const [firstThere, firstHere] = both < 0.3 ? ["spare", "spare"] : both < 0.4 ? ["reopen its", "accept its"] : both < 0.5 ? ["accept its", "reopen its"] : both < 0.58 ? ["retype its", "link its"] : both < 0.66 ? ["link its", "retype its"] : [];
    if (kind < 0.3) { const path = (without = world.pick(FIRST)); world.order.push(`${path.slice(PREFIX.length)} has no stored id`); await writeId(world, path); }
    git("init", "-q", "-b", "main");
    commit();
    const was = await sideOf(world);
    git("checkout", "-q", "-b", "theirs");
    const went = await wander("there");
    await change(world, "there", went ? { ...gapped, id: went } : gapped, went && world.next() < 0.3 ? "retype its" : firstThere);
    const theirs = await sideOf(world);
    if (kind >= 0.3 && kind < 0.4) await copied("there");
    commit();
    git("checkout", "-q", "main");
    clearModelCache();
    const gone = await wander("here");
    await change(world, "here", gone ? { ...gapped, id: gone } : gapped, gone && world.next() < 0.3 ? "retype its" : firstHere);
    const ours = await sideOf(world);
    if (kind >= 0.4 && kind < 0.6) await copied("here");
    commit();

    const decided = { from: "theirs", ...(world.next() < 0.5 ? { acceptPairings: true } : {}) };
    const report = JSON.parse((await world.ok("changeset_merge", decided)).content[0].text);
    const pairings: Pairings = {
      accepted: report.pairings.listed.filter((pair: { accepted: boolean }) => pair.accepted),
      open: [...report.pairings.listed.filter((pair: { accepted: boolean }) => !pair.accepted), ...report.ambiguous].map(({ theirs: id }: { theirs: string }) => id),
    };
    const overlaps = report.overlaps.listed as Overlap[];
    const { order } = world;
    const staged = await world.call("changeset_merge", { ...decided, stage: true, changeset: "merged" });
    if (!staged.isError) {
      const landed = await world.call("changeset_commit", { changeset: "merged" });
      if (landed.isError) {
        await note({ seed, order, did: "refused", detail: landed.content[0].text });
        expect({ order, refused: landed.content[0].text }).toEqual({ order, refused: undefined });
      }
    } else expect(staged.content[0].text).toContain("Nothing to stage");
    clearModelCache();
    const merged = await sideOf(world);
    const wrong = wrongs({ was, ours, theirs, merged }, overlaps, pairings);

    // The calls it gives are taken, once the merge has landed: of one entry, as another's can change the same element.
    const withCall = overlaps.filter(({ detail }) => CALL.test(detail) || TAKE.test(detail));
    if (wrong.length === 0 && withCall.length > 0) {
      const { detail } = world.pick(withCall);
      const land = async (changeset: string, said: any) => {
        if (said.isError || /"invalid":\s*[1-9]/.test(said.content[0].text)) { wrong.push(`the call of "${detail}" is refused: ${said.content[0].text.slice(0, 400)}`); return; }
        const landed = await world.call("changeset_commit", { changeset });
        if (landed.isError) wrong.push(`the call of "${detail}" doesn't land: ${landed.content[0].text.slice(0, 600)}`);
      };
      const [call, take] = [CALL.exec(detail), TAKE.exec(detail)];
      // Where the entry has both, the call is what makes room for what is taken, or is the other way to settle it.
      if (call && (!take || call.index < take.index)) {
        await world.ok("changeset_create", { name: "settled", description: "As an entry says" });
        // Links that are in its way go first, in the same changeset.
        const calls = [...detail.matchAll(new RegExp(CALL, "g"))];
        for (const [, name, args] of calls.slice(0, calls.findIndex(([, name]) => name !== "relationship_delete"))) await world.ok(name!, JSON.parse(args!));
        const last = calls.find(([, name]) => name !== "relationship_delete") ?? calls.at(-1)!;
        await land("settled", await world.call(last[1]!, JSON.parse(last[2]!)));
      } else {
        commit();
        await land("taken", await world.call("changeset_merge", { ...decided, takeTheirs: JSON.parse(take![1]), stage: true, changeset: "taken" }));
        clearModelCache();
        const who = [...theirs.held].find(([, el]) => el.id === take![2])![0];
        if (wrong.length === 0 && !(await sideOf(world)).held.has(who)) wrong.push(`"${detail}" doesn't add ${who}`);
      }
    }
    await note({ seed, order, paired: pairings.accepted.length, did: wrong.length > 0 ? "wrong" : overlaps.length > 0 ? "listed" : "settled", kinds: overlaps.map(({ kind: of }) => of), detail: wrong });
    expect({ order, overlaps: overlaps.map(({ kind: of, id }) => `${of} ${id}`), wrong }).toEqual({ order, overlaps: expect.any(Array), wrong: [] });
  }), 60_000);

  it("had a verdict on every order asked for", () => everyOrderJudged(asked));
});
