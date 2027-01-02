/**
 * What a refused landing advises is done here as it is printed (#2866): the plan's changes to what it names are unstaged,
 * and what is still to do is staged again. The unstaging alone must leave the base as it is, and the whole must land.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { Model } from "../../../src/core/model.js";
import { MovingElements } from "../../helpers/moving-elements.js";

const [THING, OTHER, THIRD, SPARE, EXTRA] = ["thing", "other", "third", "spare", "extra"].map((name) => `product.feature.${name}`);
const SELLER = "product.persona.seller";

let w: MovingElements;
type Act = () => Promise<unknown>;
const all = (...acts: Act[]): Act => async () => { for (const act of acts) await act(); };
const link = (source: string, note: string): Act => () => w.ok("relationship_add", { source, predicate: "serves", target: SELLER, properties: { note } });
const unlink = (source: string): Act => () => w.ok("relationship_delete", { source, predicate: "serves", target: SELLER });
const change = (source: string, note: string) => all(unlink(source), link(source, note));
const rename = (id: string, newId: string): Act => () => w.ok("model_update", { id, newId });
const edit = (id: string, description: string): Act => () => w.ok("model_update", { id, description });
const remove = (id: string): Act => () => w.ok("model_delete", { id, force: true });
const add = (name: string): Act => () => w.ok("model_add", { layer: "product", type: "feature", name, description: `new-${name}`, attributes: { priority: "low", status: "planned" } });
const unstage = (elementId: string): Act => () => w.ok("changeset_unstage", { changeset: "plan", elementId });
const swap = (one: string, two: string) => all(rename(one, EXTRA), rename(two, one), rename(EXTRA, two));
const older: Act = () => w.forgetElements();

/** The model as it is on disk: each feature by its id, with its content, and each of the seller's links. */
const base = async () => {
  const layer = await (await Model.load(w.rootPath)).getBaseLayer("product");
  const features = (layer?.listElements() ?? []).filter(({ path }) => path.startsWith("product.feature."));
  const links = [...(await w.notes("base"))].filter(([name]) => name.endsWith(SELLER)).map(([name, notes]) => [name.split(" ")[0], notes.join()]);
  return { features: Object.fromEntries(features.map((feature) => [feature.path.split(".")[2], feature.description]).sort()), links: Object.fromEntries(links.sort()) };
};
const land = async () => {
  const answer = await w.call("changeset_commit", { changeset: "plan" });
  return { refused: !!answer.isError, text: answer.content[0].text as string };
};

type Ends = { features: Record<string, string>; links: Record<string, string> };
const start = { features: { other: "start-other", thing: "start-thing", third: "start-third" }, links: { other: "o", third: "t" } };

/** Links are named by their element, wherever it is. What the refusal says, what the plan and the base did, what is staged again, and what then is there; `alone`: what lands without that, if anything; `isFirst`: the base's change came before the plan's. */
const refusals: Array<[string, { byId?: true; isFirst?: true; plan: Act; base: Act; again: Act; ends: Ends; alone?: Ends }]> = [
  ["the plan adds", { plan: add("spare"), base: rename(THIRD, SPARE), again: add("extra"), ends: { features: { ...start.features, third: undefined!, spare: "start-third", extra: "new-extra" }, links: start.links } }],
  ["the base has moved it to", { plan: edit(THIRD, "e"), base: rename(THIRD, SPARE), again: edit(SPARE, "e"), ends: { features: { ...start.features, third: undefined!, spare: "e" }, links: start.links } }],
  ["and the base no longer has it", { plan: all(edit(THIRD, "e"), edit(OTHER, "e")), base: remove(THIRD), alone: { features: { other: "e", thing: "start-thing" }, links: { other: "o" } }, again: add("third"), ends: { features: { other: "e", thing: "start-thing", third: "new-third" }, links: { other: "o" } } }],
  ["there, and \"third\" at", { plan: edit(THIRD, "e"), base: swap(THIRD, OTHER), again: edit(OTHER, "e"), ends: { features: { ...start.features, third: "start-other", other: "e" }, links: start.links } }],
  ["here, and the base has \"other\" here", { plan: rename(THIRD, SPARE), base: rename(OTHER, SPARE), again: rename(THIRD, EXTRA), ends: { features: { thing: "start-thing", spare: "start-other", extra: "start-third" }, links: start.links } }],
  ["and the base no longer has", { plan: all(remove(THIRD), rename(OTHER, THIRD)), base: remove(THIRD), again: rename(OTHER, THIRD), ends: { features: { thing: "start-thing", third: "start-other" }, links: { other: "o" } } }],
  ["it would be there twice", { plan: all(remove(THIRD), rename(OTHER, THIRD), unstage(OTHER)), base: async () => 0, again: async () => 0, ends: start }],
  ["it would be there twice", { plan: all(swap(THIRD, OTHER), unstage(OTHER)), base: async () => 0, again: swap(THIRD, OTHER), ends: { features: { ...start.features, third: "start-other", other: "start-third" }, links: start.links } }],
  ["here, and the base has moved it to", { plan: rename(THIRD, SPARE), base: rename(THIRD, EXTRA), again: rename(EXTRA, SPARE), ends: { features: { ...start.features, third: undefined!, spare: "start-third" }, links: start.links } }],
  ["and the base has edited", { plan: all(remove(THIRD), rename(OTHER, THIRD)), base: edit(THIRD, "b"), again: async () => 0, ends: { features: { ...start.features, third: "b" }, links: start.links } }],
  ["the base has removed it since", { plan: change(THIRD, "T"), base: unlink(THIRD), again: link(THIRD, "T"), ends: { ...start, links: { other: "o", third: "T" } } }],
  ["the base has given it other properties since", { plan: change(THIRD, "T"), base: change(THIRD, "b"), again: change(THIRD, "T"), ends: { ...start, links: { other: "o", third: "T" } } }],
  ["the base has made it with other properties", { plan: all(link(THING, "n"), rename(THING, SPARE)), base: link(THING, "b"), alone: { features: { ...start.features, thing: undefined!, spare: "start-thing" }, links: { ...start.links, thing: "b" } }, again: change(SPARE, "n"), ends: { features: { ...start.features, thing: undefined!, spare: "start-thing" }, links: { ...start.links, thing: "n" } } }],
  ["it would be that of another element", { plan: link(THING, "n"), base: all(remove(THING), rename(OTHER, THING)), again: async () => 0, ends: { features: { third: "start-third", thing: "start-other" }, links: start.links } }],
  ["an older version of dr has removed the plan's record", { plan: all(change(THIRD, "T"), older), base: swap(THIRD, OTHER), again: change(OTHER, "T"), ends: { features: { ...start.features, third: "start-other", other: "start-third" }, links: { other: "o", third: "T" } } }],
  ["an older version of dr has removed the plan's record", { byId: true, plan: all(change(THIRD, "T"), older), base: all(rename(THIRD, EXTRA), rename(OTHER, THIRD)), again: change(EXTRA, "T"), ends: { features: { thing: "start-thing", extra: "start-third", third: "start-other" }, links: { other: "o", third: "T" } } }],
  ["nothing has the id", { plan: all(link(THING, "n"), older), base: rename(THING, SPARE), again: link(SPARE, "n"), ends: { features: { ...start.features, thing: undefined!, spare: "start-thing" }, links: { ...start.links, thing: "n" } } }],
  // The rows are the same whether the link was staged before the base's swap or after it.
  ["to another element since the plan was made", { plan: all(link(THING, "n"), older), base: swap(THING, THIRD), again: link(THIRD, "n"), ends: { features: { ...start.features, thing: "start-third", third: "start-thing" }, links: { other: "o", thing: "n", third: "t" } } }],
  ["to another element since the plan was made", { isFirst: true, plan: all(link(THIRD, "n"), older), base: swap(THING, THIRD), again: link(THIRD, "n"), ends: { features: { ...start.features, thing: "start-third", third: "start-thing" }, links: { other: "o", thing: "n", third: "t" } } }],
  ["to another element since the plan was made", { plan: all(unlink(THIRD), older), base: swap(THIRD, OTHER), again: unlink(OTHER), ends: { features: { ...start.features, third: "start-other", other: "start-third" }, links: { other: "o" } } }],
  ["to another element since the plan was made", { isFirst: true, plan: all(unlink(THIRD), older), base: swap(THIRD, OTHER), again: unlink(THIRD), ends: { features: { ...start.features, third: "start-other", other: "start-third" }, links: { third: "t" } } }],
];

afterEach(() => w.remove());
for (const older of [false, true]) {
  describe(older ? "what a refused landing advises, once an older version has written to the plan" : "what a refused landing advises", () => {
    for (const [says, { byId, isFirst, plan, base: meanwhile, again, ends, alone }] of refusals) {
      for (const isWhole of [false, true]) {
        it(`${isWhole ? "lands the change" : "leaves the base as it is until more is staged"}: "${says}"${byId ? ", with links by stored ids" : ""}${isFirst ? ", staged after the base changed" : ""}`, async () => {
          w = await MovingElements.create(0);
          await w.ok("changeset_create", { name: "links", description: "Links" });
          await all(link(THIRD, "t"), link(OTHER, "o"))();
          await w.ok("changeset_commit", { changeset: "links" });
          if (byId) await w.allById();
          await w.ok("changeset_create", { name: "plan", description: "The plan" });
          const stage = async () => {
            await w.ok("changeset_activate", { changeset: "plan" });
            await plan();
            if (older) await w.forgetElements();
          };
          if (!isFirst) await stage();
          await w.ok("changeset_create", { name: "since", description: "The base since" });
          await meanwhile();
          await w.call("changeset_commit", { changeset: "since" });
          if (isFirst) await stage();
          await w.ok("changeset_activate", { changeset: "plan" });
          const before = await base();
          const first = await land();
          if (older && !first.refused) return;
          expect(first).toEqual({ refused: true, text: older ? expect.stringMatching(/Elements were moved or replaced|would be there twice, at/) : expect.stringContaining(JSON.stringify(says).slice(1, -1)) });
          await w.unstageNamed(first.text);
          if (isWhole) await again();
          const second = await land();
          // Nothing is left to land where nothing is still to do.
          if (second.refused) expect(second.text).toMatch(/no (staged )?changes/i);
          expect(await base()).toEqual(isWhole ? ends : (alone ?? before));
        }, 60000);
      }
    }
  });
}

it("a change that can't be applied is refused, nothing of the plan lands, and what it advises lands the rest", async () => {
  w = await MovingElements.create(0);
  await w.ok("changeset_create", { name: "plan", description: "The plan" });
  await all(edit(THIRD, "e"), edit(OTHER, "e"))();
  await w.rewriteStaged("plan", (rows) => rows.map((row) => (row.elementId === THIRD ? { ...row, type: "replace" } : row)));
  const staged = await w.staged("plan");
  const before = await base();
  const refused = await land();
  expect(refused).toEqual({ refused: true, text: expect.stringContaining(`Cannot apply change 'replace' for '${THIRD}'`) });
  expect(refused.text).toContain("changeset_unstage the change (elementId");
  expect(await base()).toEqual(before);
  expect(await w.staged("plan")).toEqual(staged);
  await unstage(THIRD)();
  await edit(THIRD, "e")();
  expect((await land()).refused).toBe(false);
  expect((await base()).features).toEqual({ ...start.features, third: "e", other: "e" });
}, 60000);
