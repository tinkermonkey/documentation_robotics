/**
 * Whatever order a plan and the base move, replace, edit and delete elements in, a landing puts no
 * edit on another element than the one it was made to, and loses no value the base set on an element
 * the plan moves or replaces (#2775), whether the plan lands whole or in parts. The orders are generated: each
 * element has a size of its own for good (names move with ids), and each value says who set it on which
 * element, so what a landing did is read from the values alone. A link is known by the elements at its ends,
 * wherever each is, and has to be on them after the landing too (#2866).
 *
 * DR_LANDING_ORDERS=<n> tries more orders than the few a normal run does (about two seconds each), from
 * DR_LANDING_FROM=<n> on, and fails where one was not judged. DR_LANDING_LOG=<file> gets a line for each landing: the order so far and what it did.
 * DR_LANDING_KEPT=<n> keeps only the newest n unstaged changes of a plan, as a long one keeps its newest 200.
 * DR_LANDING_OLD=1 drops the records of the elements changes were made on before each landing, as dr 0.25.0 does.
 */

import { describe, it, expect, afterAll, afterEach } from "bun:test";
import { limitTombstonesForTests, StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { ALIKE, counted, everyOrderJudged, EVERYONE, FIELDS, FURTHER, isAlike, isShared, madeAgainBy, MovingElements, NAMES, note, ordersToTry, PREFIX, SAME, SHARED, where, whoOf, WIDER, WIDEST, type Notes, type Places } from "../../helpers/moving-elements.js";

/** Orders where the base edits an element whose id the plan has given away already. */
const EDITED_ONCE_REPLACED = [15, 60, 145];
/** From this order on, a second plan depends on the first and lands after it, and the base deletes more. */
const DEPENDENT = 1000;
const USUAL = [...Array(12).keys(), ...EDITED_ONCE_REPLACED, ...[0, 1, 2, 3].map((n) => DEPENDENT + n), ...[0, 1, 2, 3, 4, 5].map((n) => WIDER + n), ...[0, 1, 2, 3].map((n) => FURTHER + n), ...[0, 1, 2, 3].map((n) => WIDEST + n), ...[0, 1, 2, 3].map((n) => SHARED + n), ...[1, 14, 15, 17].map((n) => ALIKE + n)];
/** What is done more often where two elements read the same. */
const ALIKE_TOO = ["take-name", "take-name", "take-name", "take-name", "swap-names", "swap-names", "swap-names", "swap-names"];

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
function wrongLinks(edits: NoteEdits, before: Notes, shown: Notes, after: Notes, stands: (link: string) => boolean, part: boolean, back: (link: string) => Array<string | null>): string[] {
  const wrong: string[] = [];
  for (const [link, rows] of after) if (rows.length > 1 && [before, shown].every((notes) => (notes.get(link)?.length ?? 0) < 2)) wrong.push(`${link} is there ${rows.length} times`);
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

if (process.env.DR_LANDING_KEPT) limitTombstonesForTests(Number(process.env.DR_LANDING_KEPT));

import { Meant, stateOf } from "../../helpers/meant-state.js";

describe("a landing keeps each element's values its own, in any order of moves and edits (#2775)", () => {
  const orders = ordersToTry(USUAL);
  afterAll(() => everyOrderJudged(orders));

  it.each(orders)("order %i", counted(async (seed) => {
    const w = (world = await MovingElements.create(seed));
    const { next, order, set, rootPath } = w;
    const wider = seed >= WIDER;
    const further = seed >= FURTHER;
    const widest = seed >= WIDEST;
    const shared = isShared(seed);
    const [call, ok, places, links] = [w.call.bind(w), w.ok.bind(w), w.places.bind(w), w.links.bind(w)];
    const [baseState, viewState] = [async () => stateOf(await places("base"), await w.notes("base")), async () => stateOf(await places("view"), await w.notes("view"))];
    /** What each changeset means, by its calls alone. */
    const meant = new Map<string, Meant>();
    const viewWrong: string[] = [];
    /** The descriptions the plan gave to elements it made. */
    const madeByPlan = new Set<string>();
    /** The plan on the base as it is now, and the one that builds on it on the plan. */
    const takeIn = async () => {
      const base = await baseState();
      const plan = meant.get("plan");
      plan?.onto(base);
      const next = meant.get("next");
      for (const who of plan?.unknown ?? []) next?.unknown.add(who);
      // What the first plan has to be refused for is settled there first.
      for (const key of plan?.state().refuse.keys() ?? []) next?.unknown.add(key.replace(/\+/g, ""));
      next?.onto(plan ? { elements: plan.state().elements, links: plan.state().links } : base);
    };
    /** When the plan let an element go. */
    const gone = new Map<string, number>();
    /** When this side set the value, or undefined when it didn't. */
    const setBy = (side: string, value: string) => (value.startsWith(`${side}-`) ? set.get(value) : undefined);
    if (further && seed % 3 === 1) await w.allById();
    await ok("changeset_create", { name: "plan", description: "The plan" });

    const edits = new Map<string, LinkEdits>();
    const editsOf = (changeset: string) => edits.get(changeset) ?? edits.set(changeset, { added: new Set(), removed: new Set() }).get(changeset)!;

    /** What the plan was told and lost as it staged it. */
    const neverShown: string[] = [];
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
      // What is under the plan: the base, and the plan this one builds on.
      const underOf = (link: string) => {
        const before = changeset === "next" ? noteEditsOf("plan").get(link) : undefined;
        return before ? before.to : noteOf(base, link);
      };
      for (const who of EVERYONE) if (placeOf(held, who) !== placeOf(now, who)) movedBy(changeset).push([who, base]);
      for (const link of new Set([...seen.keys(), ...shown.keys(), ...base.keys(), ...mine.keys()])) {
        // A link goes with its element.
        if (!whoOf(link).every((who) => there.includes(who))) continue;
        // One of an element that is back is as what is under the plan has it, but for what the plan does.
        const back = !whoOf(link).every((who) => had.includes(who));
        const under = underOf(link);
        const [was, to] = [back ? under : noteOf(seen, link), noteOf(shown, link)];
        if (was === to && !back) continue;
        // At the element's new id the view can show the plan's link for one that is gone instead: nothing changed this one.
        const goneAt = link.split(" ").map((end) => (placeOf(now, end) ? `gone:${placeOf(now, end)}` : end));
        if ([[goneAt[0], link.split(" ")[2]], [link.split(" ")[0], goneAt[2]]].some(([source, target]) => to !== null && noteOf(seen, `${source} ${goneAt[1]} ${target}`) === to) && was !== null) continue;
        // Changed as the base has it now, that is what the plan found. A note of the plan's own is none it found.
        // Made again where the base has none any more, nor the plan this one builds on, it found none: both can make it then.
        const step = order.findLast((line) => /^(plan|next): /.test(line));
        const anew = to !== null && !back && !!step?.includes(": link ") && under === null;
        // Where both made it the base's was shown, and a move of its element shows the plan's own again: no new edit.
        const again = !step?.includes(": link ") && !step?.includes(": change ") && mine.get(link)?.from === null && mine.get(link)?.to === to;
        const from = anew || again ? null : back || was === under ? was : (mine.get(link) ?? { from: isOwn(link, was) ? under : was }).from;
        if (from === to) mine.delete(link);
        else {
          // A rename removes no link: one that goes with it was hidden, by a change at its dotted ids for another element.
          mine.set(link, { from, to, places: [...(mine.get(link)?.places ?? []), at], ...(to === null && step?.includes(": move ") ? { hidden: true } : {}) });
        }
      }
      // What an unstage took back is no edit any more. Only then: one that staging lost must show. The links that went with a
      // delete come back with it, also where the plan had deleted another element at that id before (CHANGE_MODELING.md:
      // "Unstaging an element takes back its own changes […]. Every other link comes back as it was").
      if (/^(plan|next): (half-swap|(delete-)?unstage)/.test(order.findLast((line) => /^(plan|next): /.test(line)) ?? "")) {
        const notes = (await w.staged(changeset)).map((change) => change.after?.properties?.note);
        for (const [link, { to }] of mine) if ((to && !notes.includes(to)) || (to === null && noteOf(shown, link) !== null && noteOf(shown, link) === underOf(link))) mine.delete(link);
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
        // Half a swap or an element made again can leave one at two ids, and the links of one of them go with the unstage.
        if (whoOf(link).some((who) => where(held, who).length > 1)) continue;
        // The plan that depends on another meets what that one leaves.
        const earlier = [changeset, ...(changeset === "next" ? ["plan"] : [])].flatMap((name) => noteEditsOf(name).get(link) ?? []);
        const right = [noteOf(base, link), ...(was ? [noteOf(seen, link)] : []), ...earlier.map(({ to }) => to)];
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
      const wasThere = await w.linkIds("view");
      const steps = order.length;
      if (side === "plan") {
        if (!meant.has("plan") && changeset === "plan") meant.set("plan", new Meant(await baseState()));
        if (!meant.has(changeset)) meant.set(changeset, new Meant(await baseState()));
        await takeIn();
      }
      w.heard = (name, args, seen) => {
        meant.get(changeset)!.heard(name, args, seen);
        if (name === "model_add") madeByPlan.add(args.description);
      };
      await w.act(side, kinds, changeset, wider);
      if (side === "plan") {
        await takeIn();
        const off = meant.get(changeset)!.wrong(await viewState());
        if (off.length > 0 && viewWrong.length === 0) viewWrong.push(`after ${order.slice(steps).join(" ").slice(0, 200)}`, ...off);
      }
      // A link made or given other properties shows them. Version 0.25.0 loses some as it stages them: where two versions
      // are compared the order goes on, so that both land the same, and what was lost is said of the next landing.
      // An add of a link that is there changes nothing, and its answer says so.
      const [, changes, named, asked] = (side === "plan" && order.length > steps && order.at(-1)!.match(/^ {2}(changes )?(\S+ \S+ \S+) (plan-\S+) true$/)) || [];
      const shows = [...(await w.notes("view")).values()].flat();
      if (asked && (changes || !wasThere.has(named)) && !shows.includes(asked)) neverShown.push(`${asked} was staged, and the plan never showed it`);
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
      const did = (what: string, detail: unknown) => note({ seed, order: [...order, `${changeset} ${ids ?? "whole"}`], did: what, detail, viewWrong, asked: mean?.questions ?? [], settled: [...new Set(mean?.settled ?? [])], unknown: [...(mean?.unknown ?? [])], ...(what === "wrong" ? { rows } : {}) });
      await takeIn();
      const mean = meant.get(changeset);
      const baseWas = await baseState();
      let kept = false;
      /** What the view shows of the links once the records are dropped: an element made again comes back with those. */
      let dropped: Notes = viewed;
      for (const onConflict of ["refuse", "keep-base"]) {
        // To compare two versions of dr on plans an older one wrote: what those lose is not all seen.
        if (process.env.DR_LANDING_OLD) {
          await world!.forgetElements();
          dropped = await w.notes("view");
        }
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
          // With its record dropped, a property change is refused wherever its ids can't be shown to be the same (#2866).
          !(process.env.DR_LANDING_OLD && said.includes("has removed the plan's record")) &&
          !order.some((step) => /^plan: (half-swap|unstage)/.test(step)) && !hasReason(noteEditsOf(changeset), movedBy(changeset), noted, before, shown, viewed);
        // A link staged at an id nothing is at: the plan's own changes disagree, unless the base deleted its element.
        const bereft = [...noteEditsOf(changeset).keys()].some((link) => whoOf(link).some((who) => EVERYONE.includes(who) && !placeOf(before, who)));
        // An add taken back with its links kept leaves them at an id nothing is at, and the view shows that.
        const left = order.some((step) => step.includes(": unstage-keep ")) && [...viewed.keys()].some((link) => link.includes("gone:"));
        const adrift = further && !bereft && !left && said.includes("Relationship Schema") && said.includes("not found");
        await did(needless || adrift ? "wrong" : "refused", needless || adrift ? [`refused for nothing: ${adrift ? said.slice(0, 600) : reasons.join(" ")}`] : said);
        expect({ order, needless, adrift, reasons: needless ? reasons : [] }).toEqual({ order, needless: false, adrift: false, reasons: [] });
        return "refused";
      }

      const after = await places("base");
      const wrong: string[] = [];
      // One the plan deleted and added again is another element: what the base did to the first since goes with that one.
      // Where the records are dropped, when it was made or what the plan made it with says so.
      const madeAt = (held: Places, who: string) => where(held, who).map((e) => e.madeAt);
      const anew = new Set([...madeAgainBy(rows), ...EVERYONE.filter((who) => madeAt(before, who).length > 0 && madeAt(after, who).some((at) => !madeAt(before, who).includes(at))), ...EVERYONE.filter((who) => where(before, who).every((e) => !madeByPlan.has(e.description)) && where(after, who).some((e) => madeByPlan.has(e.description)))]);
      for (const [id, held] of Object.entries(after)) {
        for (const field of FIELDS) if (held[field] !== SAME && held[field].split("-")[1] !== held.who) wrong.push(`${id} is ${held.who} and has ${held[field]}`);
      }
      // Made by both under one id and name, it is one element, and the base's stays.
      // The view shows the base's by then, so the plan's is read from what it staged too.
      const [plans] = where(shown, "planned");
      const names = [plans?.name, ...rows.filter((row) => row.type === "add" && !row.madeOn && before[row.elementId]?.who === "built").map((row) => row.after?.name)];
      const both = where(after, "planned").length === 0 && Object.values(before).some((e) => e.who === "built" && names.includes(e.name));
      // One deleted and made again elsewhere: a part of the delete alone leaves the new one staged in the plan. The delete
      // has landed by then, and says with the plan as it was that the one left is another.
      const leftMade = new Set(madeAgainBy([...rows.filter((row) => row.type === "delete"), ...(await world!.staged("plan"))]));
      for (const who of EVERYONE) {
        const had = where(shown, who).length > 0 && (!ids || where(before, who).length > 0) && !(both && who === "planned");
        if (had && where(after, who).length === 0 && !leftMade.has(who)) wrong.push(`${who} is gone, though the plan has it`);
        if (where(after, who).length > new Set(madeAt(after, who)).size && where(before, who).length < 2) wrong.push(`${who} is there twice`);
      }
      for (const [id, { who, ...values }] of Object.entries(before)) {
        for (const value of Object.values(values)) {
          const at = setBy("base", value);
          if (at === undefined) continue;
          if (anew.has(who)) continue;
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
      if (mean) wrong.push(...(ids ? mean.wrongPart(baseWas, await baseState()) : mean.wrong(await baseState(), { keepsBase: kept })).map((line) => `by its calls: ${line}`));
      if (ids) mean?.settle(await baseState(), ids, kept);
      else meant.delete(changeset);
      const stands = (link: string) => whoOf(link).every((who) => where(after, who).length > 0);
      if (wider) {
        const [now, mine] = [await w.notes("base"), noteEditsOf(changeset)];
        for (const link of now.keys()) if (link.includes("gone:")) wrong.push(`${link}: an end is nowhere`);
        const named = new Map([...mine].map(([link, edit]) => [both ? link.replace("planned", "built") : link, edit]));
        // Without its record, a link of the plan that builds on another is on whatever that one leaves at the id.
        const isUnknown = changeset === "next" && order.some((line) => line.startsWith("next: forget "));
        const back = (link: string) => (!isUnknown && !whoOf(link).some((who) => anew.has(who)) && whoOf(link).every((who) => !EVERYONE.includes(who) || placeOf(before, who)) ? [] : [noteOf(viewed, link), noteOf(dropped, link)]);
        // A link goes with its element, also where the plan makes another of that name. One kept of an element that is gone
        // (unstage-keep) is on the one at its id once nothing says which it was made on.
        const isKept = !!process.env.DR_LANDING_OLD && order.some((step) => step.includes(": unstage-keep "));
        const other = (link: string) => [...back(link), ...(whoOf(link).some((who) => anew.has(who)) ? [null] : []), ...(isKept ? [noteOf(dropped, link)] : [])];
        wrong.push(...wrongLinks(named, noted, viewed, now, stands, !!ids, other));
        for (const [link, { to }] of mine) if (noteOf(now, link) === to) mine.delete(link);
        wrong.push(...neverShown.splice(0));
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
        await act("plan", ["edit", "edit", "take", "take", "take-name", "swap", "move", "delete", "unstage", "link", "link", "unlink", ...(wider ? ["link", "link", "half-swap", "new"] : []), ...(further ? ["change", "change", "change", "name", "delete", "delete-unstage", "delete-unstage", "delete-unstage", ...(seed % 4 === 0 ? ["forget"] : [])] : []), ...(widest ? ["name", "unstage-name", "unstage-name", "unstage-gone", "unstage-gone", "unstage-keep", "unstage-keep", "delete-moved", "delete-moved", "delete-again", "delete-again"] : []), ...(shared ? ["name-of", "delete-linked", "name-of", "delete-linked", "name-of", "name-of", "new", "new", "new"] : []), ...(isAlike(seed) ? ALIKE_TOO : [])], dependent ? "next" : "plan");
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
      await act("base", ["edit", "edit", "edit", "take", "take-name", "swap", "move", "delete", "link", "link", "unlink", ...(dependents ? ["delete", "delete"] : []), ...(wider ? ["link", "link", "again", "again", "again", "new"] : []), ...(further ? ["move", "move", "swap", "change", "name"] : []), ...(shared ? ["name-of", "delete-linked", "name-of", "new", "new"] : []), ...(isAlike(seed) ? ALIKE_TOO : [])], `base-${step}`);
      if (await staged(`base-${step}`)) await ok("changeset_commit", { changeset: `base-${step}` });
      if (wider) await w.landById();
      if (further && seed % 3 === 1) await w.allById();
      await ok("changeset_activate", { changeset: "plan" });
      // Back in the plan's view, by what the base did since, an element can be let go once more, with what it has now.
      for (const held of Object.values(await places("view"))) gone.delete(held.who);
    }
    await takeIn();
    if (await staged("plan")) order.push(`whole: ${await land()}`);
    else if (meant.has("plan")) {
      // Nothing is left to land. Then the calls mean nothing more either.
      const wrong = meant.get("plan")!.wrong(await baseState()).map((line) => `nothing is staged, and by its calls: ${line}`);
      await note({ seed, order: [...order, "plan empty"], did: wrong.length > 0 ? "wrong" : "empty", detail: wrong, viewWrong, asked: meant.get("plan")!.questions, unknown: [...meant.get("plan")!.unknown] });
      expect({ order, wrong }).toEqual({ order, wrong: [] });
    }
    if (!(await staged("plan")) || order.at(-1) === "whole: landed") {
      if (!(await staged("next"))) return;
      await ok("changeset_activate", { changeset: "next" });
      order.push(`next: ${await land(undefined, "next")}`);
    }
  }), 60_000);
});
