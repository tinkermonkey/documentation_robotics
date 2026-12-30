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
 */

import { describe, it, expect, afterEach } from "bun:test";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { FIELDS, MovingElements, NAMES, note, ordersToTry, PREFIX, where, whoOf } from "../../helpers/moving-elements.js";

/** Orders where the base edits an element whose id the plan has given away already. */
const EDITED_ONCE_REPLACED = [15, 60, 145];
/** From this order on, a second plan depends on the first and lands after it, and the base deletes more. */
const DEPENDENT = 1000;
const USUAL = [...Array(12).keys(), ...EDITED_ONCE_REPLACED, ...[0, 1, 2, 3].map((n) => DEPENDENT + n)];

/** What a changeset does to links, by the elements at their ends. */
interface LinkEdits {
  added: Set<string>;
  removed: Set<string>;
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
    const [call, ok, places, links] = [w.call.bind(w), w.ok.bind(w), w.places.bind(w), w.links.bind(w)];
    /** When the plan let an element go. */
    const gone = new Map<string, number>();
    /** When this side set the value, or undefined when it didn't. */
    const setBy = (side: string, value: string) => (value.startsWith(`${side}-`) ? set.get(value) : undefined);
    await ok("changeset_create", { name: "plan", description: "The plan" });
    const start = await places("base");
    const idOf = (held: Places, who: string) => Object.keys(held).find((id) => held[id].who === who);

    const edits = new Map<string, LinkEdits>();
    const editsOf = (changeset: string) => edits.get(changeset) ?? edits.set(changeset, { added: new Set(), removed: new Set() }).get(changeset)!;

    const act = async (side: "plan" | "base", kinds: string[], changeset = "plan"): Promise<void> => {
      const seen = await links("view");
      await w.act(side, kinds, changeset);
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
      const part = ids ? { ids, crossing: w.pick(["refuse", "include"]) } : {};
      const [before, shown] = [await places("base"), await places("view")];
      const linked = await links("base");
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
        expect(await links("base")).toEqual(linked);
        if (!kept) continue;
        await did("refused", result.content[0].text);
        return "refused";
      }

      const after = await places("base");
      const wrong: string[] = [];
      for (const [id, held] of Object.entries(after)) {
        for (const field of FIELDS) if (held[field].split("-")[1] !== held.who) wrong.push(`${id} is ${held.who} and has ${held[field]}`);
      }
      for (const who of NAMES) {
        const had = where(shown, who).length > 0 && (!ids || where(before, who).length > 0);
        if (had && where(after, who).length === 0) wrong.push(`${who} is gone, though the plan has it`);
        // A rename to a free id with its delete unstaged is a copy, as the view shows, where the base hasn't moved the element.
        const copied = where(shown, who).length > 1 && idOf(before, who) === idOf(start, who);
        if (where(after, who).length > 1 && !copied) wrong.push(`${who} is there twice`);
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
      const { added, removed } = editsOf(changeset);
      const now = await links("base");
      const stands = (link: string) => whoOf(link).every((who) => where(after, who).length > 0);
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

    const steps = 3 + Math.floor(next() * 5);
    for (let step = 0; step < steps; step++) {
      const turn = next();
      if (turn < 0.55) {
        const dependent = seed >= DEPENDENT && next() < 0.5 && (await staged("plan"));
        if (dependent && !(await staged("next"))) await call("changeset_create", { name: "next", description: "Builds on the plan", dependsOn: ["plan"] });
        if (dependent) await ok("changeset_activate", { changeset: "next" });
        await act("plan", ["edit", "edit", "take", "take", "take-name", "swap", "move", "delete", "unstage", "link", "link", "unlink"], dependent ? "next" : "plan");
        if (dependent) await ok("changeset_activate", { changeset: "plan" });
        const left = await places("view");
        for (const who of NAMES) {
          if (where(left, who).length > 0) gone.delete(who);
          else if (!gone.has(who)) gone.set(who, w.clock);
        }
        continue;
      }
      if (turn < 0.65 && (await staged("plan"))) {
        const ids = [w.pick([...NAMES, "spare"].map((name) => PREFIX + name))];
        order.push(`part ${ids}: ${await land(ids)}`);
        // Landed to its last change, the plan is a record.
        if (!(await staged("plan"))) return;
        await ok("changeset_activate", { changeset: "plan" });
        continue;
      }
      await ok("changeset_deactivate");
      await ok("changeset_create", { name: `base-${step}`, description: "The base moves" });
      edits.delete(`base-${step}`);
      await act("base", ["edit", "edit", "edit", "take", "take-name", "swap", "move", "delete", "link", "link", "unlink", ...(seed >= DEPENDENT ? ["delete", "delete"] : [])], `base-${step}`);
      if (await staged(`base-${step}`)) await ok("changeset_commit", { changeset: `base-${step}` });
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
