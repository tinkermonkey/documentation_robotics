/**
 * Two elements of the base with one stored id, as an entry copied by hand in a model file leaves them (#2948). A plan that
 * changes another element lands, and the links of the two stay as they are. One that touches one of the two is refused, naming
 * both, and lands once the model file has the id that the refusal gives.
 *
 * The orders are generated. What each should come to is worked out from its calls alone: a feature is known by its
 * description, whatever its id. DR_LANDING_ORDERS, DR_LANDING_FROM and DR_LANDING_LOG are as in landing-keeps-base-values.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { counted, everyOrderJudged, MovingElements, note, numbers, ordersToTry, PREFIX } from "../../helpers/moving-elements.js";

const [THING, OTHER, THIRD, FOURTH, SPARE] = ["thing", "other", "third", "fourth", "spare"].map((name) => PREFIX + name);
const TWINS = ["start-thing", "start-other"];
const [BUYER, SELLER, SHOP] = ["product.persona.buyer", "product.persona.seller", "application.applicationservice.shop"];

interface Link {
  source: string;
  predicate: string;
  target: string;
}

let w: MovingElements;
const modelDir = () => join(w.rootPath, "documentation-robotics", "model");
const files = async () => {
  const names = ((await readdir(modelDir(), { recursive: true })) as string[]).filter((name) => name.endsWith(".yaml")).sort();
  return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await readFile(join(modelDir(), name), "utf-8")] as const)));
};
const rewrite = async (file: string, to: (text: string) => string) => {
  await writeFile(join(modelDir(), file), to(await readFile(join(modelDir(), file), "utf-8")));
  clearModelCache();
};
const features = async (of: "base" | "view" = "base") => {
  const model = await Model.load(w.rootPath);
  const layer = (await (of === "base" ? model.getBaseLayer("product") : model.getLayer("product")))!;
  return layer.listElements().filter((element) => element.path.startsWith(PREFIX));
};
const linksOf = async (of: "base" | "view" = "base"): Promise<Link[]> => {
  const model = await Model.load(w.rootPath);
  return [...(of === "base" ? model.getBaseRelationships() : model.relationships.getAll())].map(({ source, predicate, target }) => ({ source, predicate, target }));
};
const textOf = ({ source, predicate, target }: Link) => `${source} ${predicate} ${target}`;
const named = async (of: "base" | "view" = "base") => (await linksOf(of)).map(textOf).sort();
/** Gives the first feature's stored id to the second one too, in the model file only. */
const copyId = async (from: string, to: string) => {
  const ids = Object.fromEntries((await features()).map(({ path, id }) => [path, id]));
  await rewrite("03_product/feature.yaml", (text) => text.replaceAll(ids[to]!, ids[from]!));
  const now = Object.fromEntries((await features()).map(({ path, id }) => [path, id]));
  expect(now[to]).toBe(now[from]);
};
/** Does what a refusal says: gives one of the two another stored id in the model file. */
const giveIds = async (said: string) => {
  const given = [...said.matchAll(/give "[^"]+" \((\S+?)\) `id: (\S+?)`/g)];
  const [, was] = /in place of `id: (\S+?)`/.exec(said) ?? [];
  expect(given.length).toBeGreaterThan(0);
  for (const [, path, id] of given) {
    await rewrite("03_product/feature.yaml", (text) => {
      const at = text.indexOf(`path: ${path}\n`);
      const start = text.lastIndexOf(`id: ${was}`, at);
      expect(start).toBeGreaterThan(-1);
      return `${text.slice(0, start)}id: ${id}${text.slice(start + `id: ${was}`.length)}`;
    });
  }
};
/** Makes or removes a link in the base's own file, as a hand edit does. */
const byHand = (link: Link, isThere = false) =>
  rewrite("relationships.yaml", (text) => {
    const rows = (parse(text) ?? []) as Array<Link & Record<string, unknown>>;
    return stringify(isThere ? rows.filter((row) => textOf(row) !== textOf(link)) : [...rows, { ...link, layer: "product", category: "structural" }]);
  });
/** Lands the plan, and checks that the preview said the same and that a refused landing left every model file as it was. */
const land = async (args: Record<string, unknown> = {}): Promise<string> => {
  const before = await files();
  const preview = await w.call("changeset_commit_preview", { changeset: "plan", ...args });
  const result = await w.call("changeset_commit", { changeset: "plan", ...args });
  if (!result.isError) return "landed";
  expect(await files()).toEqual(before);
  expect(preview.isError || !/"ready-to-commit"/.test(preview.content[0].text)).toBe(true);
  return JSON.parse(result.content[0].text).error;
};
const feature = (name: string) => ({ layer: "product", type: "feature", name, description: `start-${name}`, attributes: { priority: "low", status: "planned" } });
const inBase = async (...calls: Array<[string, Record<string, unknown>]>) => {
  await w.ok("changeset_create", { name: "since", description: "The base" });
  for (const [name, args] of calls) await w.ok(name, args);
  await w.ok("changeset_commit", { changeset: "since" });
};

beforeEach(async () => {
  w = await MovingElements.create(0);
});
afterEach(() => w.remove());

describe("a plan that changes a third element", () => {
  const acts: Array<[string, string, Record<string, unknown>]> = [
    ["a rename", "model_update", { id: THIRD, newId: SPARE }],
    ["a delete", "model_delete", { id: THIRD, force: true }],
    ["a link removed", "relationship_delete", { source: THIRD, predicate: "serves", target: BUYER }],
    ["a link made", "relationship_add", { source: THIRD, predicate: "serves", target: SELLER }],
  ];
  for (const isBoth of [false, true]) {
    for (const [what, call, args] of acts) {
      it(`${what} lands, and the links of the two stay, where ${isBoth ? "both" : "one of them"} has a link to the same target`, async () => {
        const links = [{ source: THIRD, predicate: "serves", target: BUYER }, ...(isBoth ? [] : [{ source: OTHER, predicate: "serves", target: BUYER }])];
        await inBase(["relationship_add", { relationships: [links[0]] }], ...(isBoth ? [] : [["relationship_delete", links[1]] as [string, Record<string, unknown>]]));
        await copyId(THING, OTHER);
        const before = (await named()).filter((link) => !link.startsWith(THIRD));
        await w.ok("changeset_create", { name: "plan", description: "The plan" });
        await w.ok(call, args);
        expect((await named("view")).filter((link) => !link.startsWith(THIRD) && !link.startsWith(SPARE))).toEqual(before);
        expect(await land()).toBe("landed");
        const after = await named();
        expect(after.filter((link) => !link.startsWith(THIRD) && !link.startsWith(SPARE))).toEqual(before);
        expect(after.includes(`${THIRD} serves ${BUYER}`)).toBe(what === "a link made");
        expect(after.includes(`${SPARE} serves ${BUYER}`)).toBe(what === "a rename");
      });
    }
  }

  it("is renamed with its links to the two, also one the base made since", async () => {
    await inBase(["relationship_add", { relationships: [{ source: THING, predicate: "depends-on", target: THIRD }, { source: THIRD, predicate: "depends-on", target: OTHER }] }]);
    await copyId(THING, OTHER);
    await w.ok("changeset_create", { name: "plan", description: "The plan" });
    await w.ok("model_update", { id: THIRD, newId: SPARE });
    await byHand({ source: OTHER, predicate: "depends-on", target: THIRD });
    expect(await land()).toBe("landed");
    const ends = (await named()).filter((link) => link.includes("depends-on"));
    expect(ends).toEqual([`${OTHER} depends-on ${SPARE}`, `${SPARE} depends-on ${OTHER}`, `${THING} depends-on ${SPARE}`]);
  });
});

/** What an order should come to: where each feature is, by its description, and the links by the features at their ends. */
class Meant {
  readonly at = new Map<string, string>();
  links: Link[] = [];
  readonly who = (id: string) => [...this.at].find(([, path]) => path === id)?.[0] ?? id;
  readonly id = (who: string) => this.at.get(who) ?? who;
  named(): string[] {
    return this.links.map(({ source, predicate, target }) => textOf({ source: this.id(source), predicate, target: this.id(target) })).sort();
  }
  places(): Record<string, string> {
    return Object.fromEntries([...this.at].map(([who, path]) => [path, who]).sort());
  }
  copy(): Meant {
    const copy = new Meant();
    for (const [who, path] of this.at) copy.at.set(who, path);
    copy.links = [...this.links];
    return copy;
  }
}

describe("generated orders", () => {
  const ORDERS = ordersToTry([...Array(8).keys()]);
  afterAll(() => everyOrderJudged(ORDERS));

  it.each(ORDERS)(
    "order %i",
    counted(async (seed: number) => {
      const next = numbers(seed * 104729 + 7);
      const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)];
      const order: string[] = [];
      const base = new Meant();
      for (const path of [THING, OTHER, THIRD, FOURTH]) base.at.set(`start-${path.slice(PREFIX.length)}`, path);
      const say = (link: Link) => ({ source: base.id(link.source), predicate: link.predicate, target: base.id(link.target) });
      // Both twins have a link to the buyer, one of them has, or neither. Each can have one with a feature, either way.
      const starts: Link[] = [];
      const to = Math.floor(seed / 2) % 3;
      if (to === 1) starts.push({ source: pick(TWINS), predicate: "serves", target: BUYER });
      if (to === 2) for (const source of TWINS) starts.push({ source, predicate: "serves", target: BUYER });
      for (const who of ["start-third", "start-fourth"]) {
        if (next() < 0.8) starts.push({ source: who, predicate: "serves", target: BUYER });
        if (next() < 0.5) starts.push({ source: pick(TWINS), predicate: "depends-on", target: who });
        if (next() < 0.5) starts.push({ source: who, predicate: "depends-on", target: pick(TWINS) });
      }
      if (next() < 0.5) starts.push({ source: SHOP, predicate: "realizes", target: pick(TWINS) });
      const were = await linksOf();
      await inBase(...were.map((link): [string, Record<string, unknown>] => ["relationship_delete", { ...link }]), ["model_add", { elements: [feature("fourth")] }], ["relationship_add", { relationships: starts.map(say) }]);
      base.links = starts;
      await copyId(...(pick([[THING, OTHER], [OTHER, THING]]) as [string, string]));
      await w.ok("changeset_create", { name: "plan", description: "The plan" });

      const view = base.copy();
      /** What both sides do, one after the other: nothing here is changed by both. */
      const both = base.copy();
      const named = new Set<string>();
      let isTouched = false;
      /** Those of the two that the plan moves or deletes. */
      const moved = new Set<string>();
      const touches = (...ends: string[]) => ends.some((end) => TWINS.includes(end));
      const wrong = async (what: string, got: unknown, meant: unknown) => {
        await note({ seed, did: "wrong", what, isTouched, order });
        throw new Error(`order ${seed}: ${what}\n${order.join("\n")}\ngot   ${JSON.stringify(got)}\nmeant ${JSON.stringify(meant)}`);
      };
      const check = async (what: string, of: "base" | "view", meant: Meant) => {
        const places = Object.fromEntries((await features(of)).map(({ path, description }) => [path, description]).sort());
        if (JSON.stringify(places) !== JSON.stringify(meant.places())) await wrong(`${what}: elements`, places, meant.places());
        const links = (await linksOf(of)).map(textOf).sort();
        if (JSON.stringify(links) !== JSON.stringify(meant.named())) await wrong(`${what}: links`, links, meant.named());
      };
      const plan = async (name: string, args: Record<string, unknown>, ends: string[], does: (meant: Meant) => void) => {
        const result = await w.call(name, args);
        order.push(`plan ${name} ${JSON.stringify(args)}${result.isError ? ` refused: ${result.content[0].text.slice(0, 200)}` : ""}`);
        if (result.isError) return false;
        isTouched ||= touches(...ends);
        if (name.startsWith("model_")) for (const end of ends.filter((end) => touches(end))) moved.add(end);
        for (const meant of [view, both]) does(meant);
        return true;
      };
      const free = () => [SPARE, ...["extra", "more", "last", "late", "left"].map((name) => PREFIX + name), THIRD, FOURTH].find((path) => ![...view.at.values(), ...both.at.values(), ...base.at.values()].includes(path))!;
      const rename = (who: string, newId: string) => plan("model_update", { id: view.id(who), newId }, [who], (meant) => meant.at.set(who, newId));
      // One order in four touches one of the two itself.
      const isBold = seed % 4 === 3;
      for (let step = 0; step < 4 + Math.floor(next() * 4); step++) {
        const others = [...view.at.keys()].filter((who) => !TWINS.includes(who));
        const who = isBold && next() < 0.4 ? pick(TWINS.filter((one) => view.at.has(one))) : pick(others);
        const turn = next();
        if (turn < 0.3) {
          // The base makes or removes a link by hand, also one of the two.
          const link = next() < 0.6 ? { source: pick(TWINS), predicate: "depends-on", target: pick(["start-third", "start-fourth"]) } : { source: pick([...TWINS, "start-third"]), predicate: "serves", target: pick([BUYER, SELLER]) };
          const key = textOf(link);
          if (named.has(key) || [link.source, link.target].some((end) => end.startsWith("start-") && !view.at.has(end))) continue;
          named.add(key);
          const is = base.links.some((one) => textOf(one) === key);
          const at = say(link);
          await byHand(at, is);
          order.push(`base ${is ? "removes" : "makes"} ${textOf(at)}`);
          for (const meant of [base, view, both]) meant.links = is ? meant.links.filter((one) => textOf(one) !== key) : [...meant.links, link];
        } else if (!who) continue;
        else if (turn < 0.5) await rename(who, free());
        else if (turn < 0.6 && others.length === 2) {
          const [[one, two], via] = [others, free()];
          const [a, b] = [view.id(one), view.id(two)];
          if ((await rename(one, via)) && (await rename(two, a))) await rename(one, b);
        } else if (turn < 0.72) {
          await plan("model_delete", { id: view.id(who), force: true }, [who], (meant) => {
            meant.at.delete(who);
            meant.links = meant.links.filter(({ source, target }) => source !== who && target !== who);
          });
        } else {
          const end = isBold && next() < 0.3 ? pick(TWINS) : pick([BUYER, SELLER]);
          const link = { source: who, predicate: end.startsWith("start-") ? "depends-on" : "serves", target: end };
          const key = textOf(link);
          if (who === end || named.has(key) || (end.startsWith("start-") && !view.at.has(end))) continue;
          named.add(key);
          const is = view.links.some((one) => textOf(one) === key);
          const at = { source: view.id(link.source), predicate: link.predicate, target: view.id(link.target) };
          await plan(is ? "relationship_delete" : "relationship_add", at, [who, end], (meant) => {
            meant.links = is ? meant.links.filter((one) => textOf(one) !== key) : [...meant.links, link];
          });
        }
        await check("the view", "view", view);
      }
      let said = await land();
      order.push(`landing: ${said}`);
      const did = said === "landed" ? "landed" : "refused";
      if (said !== "landed") {
        await check("a refused landing", "base", base);
        if (!isTouched || !said.includes("with one stored id") || !TWINS.every((who) => said.includes(`"${who.slice(6)}"`))) await wrong("refused without naming the two", said, null);
        await giveIds(said);
        said = await land();
        order.push(`and again: ${said}`);
        if (said !== "landed") {
          // The plan moves or deletes both, and recorded one stored id for the two: it has to be staged again.
          await check("a landing refused again", "base", base);
          if (moved.size < 2 || !said.includes("changeset_unstage")) await wrong("refused once the ids are told apart", said, null);
          return note({ seed, did: "refused again", isTouched });
        }
      }
      await check("the landing", "base", both);
      await note({ seed, did, isTouched });
    }),
    60000
  );
});
