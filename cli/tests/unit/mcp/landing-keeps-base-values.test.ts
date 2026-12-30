/**
 * Whatever order a plan and the base move, replace, edit and delete elements in, a landing puts no
 * edit on another element than the one it was made to, and loses no value the base set on an element
 * the plan moves or replaces (#2775), whether the plan lands whole or in parts. The orders are generated: each
 * element has a size of its own for good (names move with ids), and each value says who set it on which
 * element, so what a landing did is read from the values alone. A link is known by the elements at its ends,
 * wherever each is, and has to be on them after the landing too (#2866).
 *
 * DR_LANDING_ORDERS=<n> tries more orders than the few a normal run does (about two seconds each), from
 * DR_LANDING_FROM=<n> on. DR_LANDING_LOG=<file> gets a line for each landing: the order so far and what it did.
 * DR_LANDING_OLD=1 drops the records of the elements changes were made on before each landing, as dr 0.25.0 does.
 */

import { describe, it, expect, afterEach } from "bun:test";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { EVERYONE, FIELDS, FURTHER, MovingElements, NAMES, note, ordersToTry, PREFIX, where, whoOf, WIDER, type Notes, type Places } from "../../helpers/moving-elements.js";

/** Orders where the base edits an element whose id the plan has given away already. */
const EDITED_ONCE_REPLACED = [15, 60, 145];
/** From this order on, a second plan depends on the first and lands after it, and the base deletes more. */
const DEPENDENT = 1000;
const USUAL = [...Array(12).keys(), ...EDITED_ONCE_REPLACED, ...[0, 1, 2, 3].map((n) => DEPENDENT + n), ...[0, 1, 2, 3, 4, 5].map((n) => WIDER + n), ...[0, 1, 2, 3].map((n) => FURTHER + n)];

/** What a changeset does to links, by the elements at their ends. */
interface LinkEdits {
  added: Set<string>;
  removed: Set<string>;
}

/**
 * What a changeset does to each link's note: the one it first found and the one it leaves, null for no link. A
 * landing leaves the plan's where the base has what the plan found, and the base's where the plan did nothing.
 */
type NoteEdits = Map<string, { from: string | null; to: string | null; places: Places[]; hidden?: boolean }>;
const noteOf = (notes: Notes, link: string) => notes.get(link)?.[0] ?? null;

const placeOf = (held: Places, who: string) => Object.keys(held).find((id) => held[id].who === who);

/**
 * Whether a landing refused over a link has a reason to. One is a link the plan and the base each did something else
 * to. Another is one the base has changed since the plan moved or let go of its end (`moved`: the base's links then),
 * where that move isn't in the base, the element deleted included, or the base has removed the link since. The last is
 * one the plan changed, whose end the base has moved since, or one the plan's view didn't show as the base has it.
 * What is left of a move once part of it is unstaged is not judged.
 */
function hasReason(edits: NoteEdits, moved: ReadonlyArray<[string, Notes]>, before: Notes, held: Places, shown: Places, view: Notes): boolean {
  const clash = [...edits].some(([link, { from, to, places, hidden }]) => {
    const had = noteOf(before, link);
    const [moves, apart] = [whoOf(link).some((who) => placeOf(shown, who) !== placeOf(held, who) || moved.some(([other]) => other === who)), whoOf(link).some((who) => places.some((at) => placeOf(at, who) !== placeOf(held, who)))];
    // Both made it, and the plan's goes to the element's new id, where the base's is not found. Moved and back, the plan
    // has a removal at its id, of another's link, that would take the base's.
    if (from === null && to !== null && had !== null && had !== to && moves) return true;
    return !!hidden || apart || (had !== from && had !== to && !(from === null && to !== null));
  });
  // One the plan's view never showed as the base has it: a change at its dotted ids was of another element's, or both made it.
  const there = Object.values(shown).map((e) => e.who);
  const misread = [...before.keys()].some((link) => whoOf(link).every((who) => there.includes(who)) && ((!edits.has(link) && noteOf(view, link) !== noteOf(before, link)) || (view.get(link)?.length ?? 0) > 1));
  const behind = moved.some(
    ([who, then]) =>
      [...new Set([...then.keys(), ...before.keys()])].some(
        (link) =>
          whoOf(link).includes(who) && noteOf(then, link) !== noteOf(before, link) &&
          (placeOf(shown, who) !== placeOf(held, who) || !placeOf(held, who) || noteOf(before, link) === null)
      )
  );
  return clash || behind || misread;
}

/**
 * What a landing did to links that it shouldn't have. `part` of a plan may leave what it does to a link undone. An
 * element the base deleted and the plan still has comes back with its links as the plan shows them (`back`).
 */
function wrongLinks(edits: NoteEdits, before: Notes, after: Notes, stands: (link: string) => boolean, part: boolean, back: (link: string) => Array<string | null>): string[] {
  const wrong: string[] = [];
  for (const [link, rows] of after) if (rows.length > 1 && (before.get(link)?.length ?? 0) < 2) wrong.push(`${link} is there ${rows.length} times`);
  for (const link of new Set([...before.keys(), ...after.keys(), ...edits.keys()])) {
    if (!stands(link) || link.includes("gone:")) continue;
    const [had, has] = [noteOf(before, link), noteOf(after, link)];
    const { from, to } = edits.get(link) ?? { from: had, to: had };
    // A link both add stays as the base has it.
    const kept = had === to || (from === null && had !== null && to !== null);
    const right = from === had ? [to] : kept ? [had] : [];
    if (part) right.push(had);
    right.push(...back(link));
    const says = (note: string | null) => (note === null ? "no link" : `"${note}"`);
    if (!right.includes(has)) wrong.push(`${link} is ${says(has)}: the base had ${says(had)}, the plan found ${says(from)} and leaves ${says(to)}`);
  }
  return wrong;
}

let world: MovingElements | undefined;
afterEach(async () => {
  await world?.remove();
  world = undefined;
});

describe("a landing keeps each element's values its own, in any order of moves and edits (#2775)", () => {
  it.each(ordersToTry(USUAL))("order %i", async (seed) => {
    const w = (world = await MovingElements.create(seed));
    const { next, order, set, rootPath } = w;
    const wider = seed >= WIDER;
    const further = seed >= FURTHER;
    const [call, ok, places, links] = [w.call.bind(w), w.ok.bind(w), w.places.bind(w), w.links.bind(w)];
    /** When the plan let an element go. */
    const gone = new Map<string, number>();
    /** When this side set the value, or undefined when it didn't. */
    const setBy = (side: string, value: string) => (value.startsWith(`${side}-`) ? set.get(value) : undefined);
    if (further && seed % 3 === 1) await w.allById();
    await ok("changeset_create", { name: "plan", description: "The plan" });

    const edits = new Map<string, LinkEdits>();
    const editsOf = (changeset: string) => edits.get(changeset) ?? edits.set(changeset, { added: new Set(), removed: new Set() }).get(changeset)!;

    const noteEdits = new Map<string, NoteEdits>();
    const noteEditsOf = (changeset: string) => noteEdits.get(changeset) ?? noteEdits.set(changeset, new Map()).get(changeset)!;
    /** The base's links each time a changeset moved an element or let it go. */
    const moves = new Map<string, Array<[string, Notes]>>();
    const movedBy = (changeset: string) => moves.get(changeset) ?? moves.set(changeset, []).get(changeset)!;
    /** Records what a call did to the links the plan shows. `isOwn` says whether the changeset had made one before it. */
    const follow = async (changeset: string, seen: Notes, held: Places, isOwn: (link: string, note: string | null) => boolean): Promise<void> => {
      const [shown, base, mine] = [await w.notes("view"), await w.notes("base"), noteEditsOf(changeset)];
      const [now, at] = [await places("view"), await places("base")];
      const [had, there] = [held, now].map((all) => Object.values(all).map((e) => e.who));
      for (const who of EVERYONE) if (placeOf(held, who) !== placeOf(now, who)) movedBy(changeset).push([who, base]);
      for (const link of new Set([...seen.keys(), ...shown.keys(), ...base.keys()])) {
        // A link goes with its element.
        if (!whoOf(link).every((who) => there.includes(who))) continue;
        // One of an element that is back is as the base has it, but for what the plan does.
        const back = !whoOf(link).every((who) => had.includes(who));
        const [was, to] = [back ? noteOf(base, link) : noteOf(seen, link), noteOf(shown, link)];
        if (was === to && !back) continue;
        // At the element's new id the view can show the plan's link for one that is gone instead: nothing changed this one.
        const goneAt = link.split(" ").map((end) => (placeOf(now, end) ? `gone:${placeOf(now, end)}` : end));
        if ([[goneAt[0], link.split(" ")[2]], [link.split(" ")[0], goneAt[2]]].some(([source, target]) => to !== null && noteOf(seen, `${source} ${goneAt[1]} ${target}`) === to) && was !== null) continue;
        // Changed as the base has it now, that is what the plan found. A note of the plan's own is none it found.
        // Made again where the base has none any more, nor the plan this one builds on, it found none: both can make it then.
        const step = order.findLast((line) => /^(plan|next): /.test(line));
        const before = changeset === "next" ? noteEditsOf("plan").get(link) : undefined;
        const anew = to !== null && !back && !!step?.includes(": link ") && (before ? before.to : noteOf(base, link)) === null;
        const from = anew ? null : back || was === noteOf(base, link) ? was : (mine.get(link) ?? { from: isOwn(link, was) ? noteOf(base, link) : was }).from;
        if (from === to) mine.delete(link);
        else {
          // A rename removes no link: one that goes with it was hidden, by a change at its dotted ids for another element.
          mine.set(link, { from, to, places: [...(mine.get(link)?.places ?? []), at], ...(to === null && step?.includes(": move ") ? { hidden: true } : {}) });
        }
      }
      // What an unstage took back is no edit any more. Only then: one that staging lost must show.
      if (/^(plan|next): (half-swap|unstage)/.test(order.findLast((line) => /^(plan|next): /.test(line)) ?? "")) {
        const notes = (await w.staged(changeset)).map((change) => change.after?.properties?.note);
        for (const [link, { to }] of mine) if (to && !notes.includes(to)) mine.delete(link);
      }
    };

    /** Checks that unstaging a delete left each link as the plan showed it, as the base has it, or as the plan left it before. */
    const tookBack = async (changeset: string, seen: Notes, held: Places): Promise<void> => {
      const [shown, base, now, there] = [await w.notes("view"), await w.notes("base"), await places("view"), await places("base")];
      const wrong: string[] = [];
      for (const link of new Set([...seen.keys(), ...shown.keys()])) {
        if (link.includes("gone:") || !whoOf(link).every((who) => placeOf(now, who) && placeOf(there, who))) continue;
        const has = noteOf(shown, link);
        const was = whoOf(link).every((who) => placeOf(held, who));
        const earlier = noteEditsOf(changeset).get(link);
        const right = [noteOf(base, link), ...(was ? [noteOf(seen, link)] : []), ...(earlier ? [earlier.to] : [])];
        // The base's, or the plan's own: what a removal leaves is neither, unless the plan showed no link before.
        if (!right.includes(has)) wrong.push(`${link} is ${has === null ? "no link" : `"${has}"`} once the delete is unstaged: ${JSON.stringify(right)}`);
      }
      if (wrong.length > 0) await note({ seed, order: [...order], did: "wrong", detail: wrong, rows: await w.staged(changeset) });
      expect({ order, wrong }).toEqual({ order, wrong: [] });
    };

    const act = async (side: "plan" | "base", kinds: string[], changeset = "plan"): Promise<void> => {
      const seen = await links("view");
      const [notes, had] = [await w.notes("view"), await places("view")];
      // The links the changeset itself had made before this, not those a rename of its brought along.
      const made = (await w.staged(changeset)).filter((change) => change.type === "relationship-add" && !change.madeOn?.source?.path && !change.madeOn?.target?.path);
      const isOwn = (link: string, note: string | null) => {
        const at = (end: string) => placeOf(had, end) ?? end;
        const [source, predicate, target] = link.split(" ");
        return made.some((change) => change.elementId === `${at(source)}::${predicate}::${at(target)}` && String(change.after.properties?.note ?? "") === note);
      };
      await w.act(side, kinds, changeset, wider);
      if (further && side === "plan" && order.some((line, n) => n === order.length - 1 && line.includes(": delete-unstage "))) await tookBack(changeset, notes, had);
      if (wider && side === "plan") await follow(changeset, notes, had, isOwn);
      const left = await links("view");
      const { added, removed } = editsOf(changeset);
      // Taken back is not done at all. A link that goes or comes with its element is no edit of it.
      const there = Object.values(await places("view")).map((e) => e.who);
      const own = (link: string) => whoOf(link).every((who) => there.includes(who)) && !link.includes("gone:");
      for (const link of left) if (!seen.has(link) && own(link) && !removed.delete(link)) added.add(link);
      for (const link of seen) if (!left.has(link) && !added.delete(link) && own(link)) removed.add(link);
    };
    const staged = async (name: string) => ((await new StagedChangesetStorage(rootPath).list()).find((c) => c.name === name)?.changes.length ?? 0) > 0;

    /** Lands the plan (or the one that depends on it), or the part of it `ids` names, and checks what that did. */
    const land = async (ids?: string[], changeset = "plan"): Promise<string> => {
      const part = ids ? { ids, crossing: w.pick(["refuse", "include", ...(wider ? ["leave"] : [])]) } : {};
      const [before, shown] = [await places("base"), await places("view")];
      const linked = await links("base");
      const [noted, viewed] = [await w.notes("base"), await w.notes("view")];
      const rows = (await new StagedChangesetStorage(rootPath).list()).find((c) => c.name === changeset)?.changes ?? [];
      const did = (what: string, detail: unknown) => note({ seed, order: [...order, `${changeset} ${ids ?? "whole"}`], did: what, detail, ...(what === "wrong" ? { rows } : {}) });
      let kept = false;
      for (const onConflict of ["refuse", "keep-base"]) {
        // To compare two versions of dr on plans an older one wrote: what those lose is not all seen.
        if (process.env.DR_LANDING_OLD) await world!.forgetElements();
        const result = await call("changeset_commit", { changeset, onConflict, ...part });
        clearModelCache();
        kept = onConflict === "keep-base";
        if (!result.isError) break;
        expect(await places("base")).toEqual(before);
        expect(await w.notes("base")).toEqual(noted);
        if (!kept) continue;
        const said: string = JSON.parse(result.content[0].text).error;
        const reasons = said.split("\n").filter((line) => line.startsWith("  - "));
        const needless =
          wider && !ids && changeset === "plan" && reasons.length > 0 && reasons.every((line) => line.includes("the link ")) &&
          !order.some((step) => /^plan: (half-swap|unstage)/.test(step)) && !hasReason(noteEditsOf(changeset), movedBy(changeset), noted, before, shown, viewed);
        // A link staged at an id nothing is at: the plan's own changes disagree, unless the base deleted its element.
        const bereft = [...noteEditsOf(changeset).keys()].some((link) => whoOf(link).some((who) => EVERYONE.includes(who) && !placeOf(before, who)));
        const adrift = further && !bereft && said.includes("Relationship Schema") && said.includes("not found");
        await did(needless || adrift ? "wrong" : "refused", needless || adrift ? [`refused for nothing: ${adrift ? said.slice(0, 600) : reasons.join(" ")}`] : said);
        expect({ order, needless, adrift, reasons: needless ? reasons : [] }).toEqual({ order, needless: false, adrift: false, reasons: [] });
        return "refused";
      }

      const after = await places("base");
      const wrong: string[] = [];
      for (const [id, held] of Object.entries(after)) {
        for (const field of FIELDS) if (held[field].split("-")[1] !== held.who) wrong.push(`${id} is ${held.who} and has ${held[field]}`);
      }
      // Made by both under one id and name, it is one element, and the base's stays.
      // The view shows the base's by then, so the plan's is read from what it staged too.
      const [plans] = where(shown, "planned");
      const names = [plans?.name, ...rows.filter((row) => row.type === "add" && !row.madeOn && before[row.elementId]?.who === "built").map((row) => row.after?.name)];
      const both = where(after, "planned").length === 0 && Object.values(before).some((e) => e.who === "built" && names.includes(e.name));
      for (const who of EVERYONE) {
        const had = where(shown, who).length > 0 && (!ids || where(before, who).length > 0) && !(both && who === "planned");
        if (had && where(after, who).length === 0) wrong.push(`${who} is gone, though the plan has it`);
        if (where(after, who).length > 1) wrong.push(`${who} is there twice`);
      }
      for (const [id, { who, ...values }] of Object.entries(before)) {
        for (const value of Object.values(values)) {
          const at = setBy("base", value);
          if (at === undefined) continue;
          const now = where(after, who);
          const kept = now.some((e) => FIELDS.some((field) => e[field] === value || (values[field] === value && (setBy("plan", e[field]) ?? 0) > at)));
          if (now.length > 0 && !kept) wrong.push(`${value} is lost`);
          // The plan let the element go and gave its id away before the base edited it: a plain delete takes the edit with it, this must not.
          if (now.length === 0 && after[id] && at > (gone.get(who) ?? Infinity)) wrong.push(`${value} went with the element replaced`);
        }
      }
      // What the plan set is there, on its own element, unless the base's was asked for.
      for (const { who, ...values } of Object.values(ids ? {} : shown)) {
        for (const value of Object.values(values)) {
          const now = where(after, who);
          if (setBy("plan", value) !== undefined && now.length > 0 && !kept && !now.some((e) => FIELDS.some((field) => e[field] === value))) wrong.push(`${value} did not land`);
        }
      }
      const stands = (link: string) => whoOf(link).every((who) => where(after, who).length > 0);
      if (wider) {
        const [now, mine] = [await w.notes("base"), noteEditsOf(changeset)];
        for (const link of now.keys()) if (link.includes("gone:")) wrong.push(`${link}: an end is nowhere`);
        const named = new Map([...mine].map(([link, edit]) => [both ? link.replace("planned", "built") : link, edit]));
        const back = (link: string) => (whoOf(link).every((who) => !EVERYONE.includes(who) || placeOf(before, who)) ? [] : [noteOf(viewed, link)]);
        wrong.push(...wrongLinks(named, noted, now, stands, !!ids, back));
        for (const [link, { to }] of mine) if (noteOf(now, link) === to) mine.delete(link);
        await did(wrong.length > 0 ? "wrong" : "landed", wrong);
        expect({ order, wrong }).toEqual({ order, wrong: [] });
        return "landed";
      }
      const { added, removed } = editsOf(changeset);
      const now = await links("base");
      for (const link of now) {
        if (link.includes("gone:")) wrong.push(`${link}: an end is nowhere`);
        else if (!linked.has(link) && !added.has(link)) wrong.push(`${link} was linked by nobody`);
        else if (!ids && removed.has(link) && !added.has(link)) wrong.push(`${link} is still there, though the plan removes it`);
      }
      for (const link of linked) if (!now.has(link) && !removed.has(link) && stands(link) && !link.includes("gone:")) wrong.push(`${link} is lost`);
      for (const link of ids ? [] : added) if (!now.has(link) && stands(link)) wrong.push(`${link} did not land`);
      for (const link of now) added.delete(link);
      for (const link of removed) if (!now.has(link)) removed.delete(link);
      await did(wrong.length > 0 ? "wrong" : "landed", wrong);
      expect({ order, wrong }).toEqual({ order, wrong: [] });
      return "landed";
    };

    const steps = (wider ? 4 : 3) + Math.floor(next() * 5);
    const dependents = wider ? seed % 3 === 0 : seed >= DEPENDENT;
    for (let step = 0; step < steps; step++) {
      const turn = next();
      if (turn < 0.55) {
        const dependent = dependents && next() < 0.5 && (await staged("plan"));
        if (dependent && !(await staged("next"))) await call("changeset_create", { name: "next", description: "Builds on the plan", dependsOn: ["plan"] });
        if (dependent) await ok("changeset_activate", { changeset: "next" });
        await act("plan", ["edit", "edit", "take", "take", "take-name", "swap", "move", "delete", "unstage", "link", "link", "unlink", ...(wider ? ["link", "link", "half-swap", "new"] : []), ...(further ? ["change", "change", "change", "name", "delete", "delete-unstage", "delete-unstage", "delete-unstage", ...(seed % 4 === 0 ? ["forget"] : [])] : [])], dependent ? "next" : "plan");
        if (dependent) await ok("changeset_activate", { changeset: "plan" });
        const left = await places("view");
        const there = await places("base");
        for (const who of EVERYONE) {
          if (where(left, who).length > 0) gone.delete(who);
          // One the base has not made yet is not gone.
          else if (!gone.has(who) && (!wider || where(there, who).length > 0)) gone.set(who, w.clock);
        }
        continue;
      }
      if (turn < 0.65 && (await staged("plan"))) {
        const ids = [w.pick([...NAMES, "spare", ...(wider ? ["extra"] : [])].map((name) => PREFIX + name))];
        order.push(`part ${ids}: ${await land(ids)}`);
        // Landed to its last change, the plan is a record.
        if (!(await staged("plan"))) return;
        await ok("changeset_activate", { changeset: "plan" });
        continue;
      }
      await ok("changeset_deactivate");
      await ok("changeset_create", { name: `base-${step}`, description: "The base moves" });
      edits.delete(`base-${step}`);
      await act("base", ["edit", "edit", "edit", "take", "take-name", "swap", "move", "delete", "link", "link", "unlink", ...(dependents ? ["delete", "delete"] : []), ...(wider ? ["link", "link", "again", "again", "again", "new"] : []), ...(further ? ["move", "move", "swap", "change", "name"] : [])], `base-${step}`);
      if (await staged(`base-${step}`)) await ok("changeset_commit", { changeset: `base-${step}` });
      if (wider) await w.landById();
      if (further && seed % 3 === 1) await w.allById();
      await ok("changeset_activate", { changeset: "plan" });
    }
    if (await staged("plan")) order.push(`whole: ${await land()}`);
    if (!(await staged("plan")) || order.at(-1) === "whole: landed") {
      if (!(await staged("next"))) return;
      await ok("changeset_activate", { changeset: "next" });
      order.push(`next: ${await land(undefined, "next")}`);
    }
  }, 60_000);
});
