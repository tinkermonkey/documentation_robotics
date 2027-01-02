/**
 * A small model whose elements move, take each other's ids, are edited and are linked, in generated orders: what
 * landing-keeps-base-values and merge-keeps-each-branch drive (#2775, #2866). Each feature has a size of its own
 * for good (names move with ids), and each value says who set it on which feature, so what a landing or a merge
 * did is read from the model alone. A link is known by the elements at its ends, wherever each is.
 *
 * Orders from WIDER on do more: links have properties (a note that says who gave it) and some of the base's name
 * their ends by stored id, each side makes an element of its own, swaps are half unstaged, and the base makes some
 * of the plan's changes too.
 *
 * Orders from FURTHER on add what reviews found and those orders never made: elements renamed by name alone, links given
 * other properties often, an element deleted and the delete unstaged at once, a model whose links all name stored ids, and
 * a plan an older version writes to partway.
 *
 * Orders from WIDEST on add a rename by name alone unstaged again, unstaging what is deleted or keeping its links, an
 * element deleted where the base has moved it to, and one deleted and added again under its id and name.
 *
 * In a third of the orders from SHARED on, elements share a creation time: the first three, and the two each side then adds,
 * are made in one write, as most models are. And a plain edit gives an element the name of another, which is often deleted:
 * only what else they say tells that edit from the other's move. Or an element is moved, linked and deleted.
 *
 * In another third from ALIKE on, thing and other read the same but for name and id, and often take each other's: their stored
 * ids tell them apart here. Only where every row was staged by this version, as the rest have no record of those.
 */

import { expect } from "bun:test";
import { appendFile, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { parse, stringify } from "yaml";
import { Model } from "../../src/core/model.js";
import { McpToolRegistry } from "../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../src/mcp/tools/shared.js";

export const NAMES = ["thing", "other", "third"];
/** The one attribute no order changes: which element it is, whatever its id and name. */
const SIZES: Record<string, string> = { thing: "s", other: "m", third: "l" };
/** What each side makes, under one id and name. Told apart by priority, as a size is all the others have of their own. */
export const MADE: Record<string, { name: string; priority: string }> = { plan: { name: "planned", priority: "low" }, base: { name: "built", priority: "medium" }, "plan-too": { name: "planned2", priority: "critical" }, "base-too": { name: "built2", priority: "informational" } };
export const EVERYONE = [...NAMES, ...Object.values(MADE).map((made) => made.name)];
export const WIDER = 2000;
export const FURTHER = 20000;
export const WIDEST = 40000;
export const SHARED = 90000;
export const ALIKE = 100000;
export const isAlike = (seed: number): boolean => seed >= ALIKE && Math.floor(seed / 6) % 3 === 1 && seed % 4 !== 0 && !process.env.DR_MIX && !process.env.DR_LANDING_OLD;
/** What an element that reads the same as another says: nothing of which it is. */
export const SAME = "start-same";
/** Which is which of the elements that read the same, by stored id. */
const alike = new Map<unknown, string>();
/** Whether an order's elements are made together. By sixes, so that each mix of the other kinds has some. */
export const isShared = (seed: number): boolean => seed >= SHARED && Math.floor(seed / 6) % 3 === 0;
const PERSONAS = ["product.persona.buyer", "product.persona.seller"];
const SERVICE = "application.applicationservice.shop";
export const PREFIX = "product.feature.";
export const FIELDS = ["description", "documentation"] as const;

/** `madeAt` is when it was created, which no move or edit changes. */
export type Held = { who: string; name: string; madeAt: string } & Record<(typeof FIELDS)[number], string>;
/** Which feature is at each id. */
export type Places = Record<string, Held>;

export const where = (held: Places, who: string) => Object.values(held).filter((e) => e.who === who);
export const whoOf = (link: string) => link.split(" ").filter((end) => EVERYONE.includes(end));

/** The notes on each link, by the elements at its ends: one for each row that says it. */
export type Notes = Map<string, string[]>;

/** Numbers from 0 to 1, the same ones for the same seed (mulberry32). */
export function numbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The orders to try: DR_LANDING_ORDERS=<n> of them from DR_LANDING_FROM=<n> on, or the few a normal run does. */
export function ordersToTry(usual: number[]): number[][] {
  const { DR_LANDING_ORDERS: count, DR_LANDING_FROM: from } = process.env;
  const chosen = count || from ? [...Array(Number(count ?? 12)).keys()].map((n) => Number(from ?? 0) + n) : [];
  return [...new Set(from ? chosen : [...chosen, ...usual])].map((seed) => [seed]);
}

const judged = new Set<number>();

/** An order that is counted as judged once it ends, or was found wrong: not where it ran out of time or a call of its own failed. */
export const counted = (order: (seed: number) => Promise<void>) => async (seed: number): Promise<void> => {
  await order(seed);
  judged.add(seed);
};

/** Says how many orders were asked for and judged, and fails where any was not, so that a count of wrong ones can't hide it. */
export function everyOrderJudged(asked: number[][]): void {
  const without = asked.flat().filter((seed) => !judged.has(seed));
  const said = `orders asked ${asked.length}, with a verdict ${asked.length - without.length}, without ${without.length}${without.length > 0 ? `: ${without.join(" ")}` : ""}`;
  if (process.env.DR_LANDING_ORDERS) console.log(said);
  if (without.length > 0) throw new Error(said);
}

/** Adds what a landing or a merge did to the file DR_LANDING_LOG names, one line each, to compare two versions of dr. */
export async function note(line: Record<string, unknown>): Promise<void> {
  if (line.did === "wrong") judged.add(Number(line.seed));
  if (process.env.DR_LANDING_LOG) await appendFile(process.env.DR_LANDING_LOG, `${JSON.stringify(line)}\n`);
}

const sizeOf = (element: { id?: string; attributes?: { size?: string } } | undefined) => alike.get(element?.id) ?? NAMES.find((name) => SIZES[name] === element?.attributes?.size);
/** Which of the first elements a plan's changes make again: they are others by then, under the same id. */
export const madeAgainBy = (changes: any[]): string[] =>
  changes.flatMap((change) => {
    // The record of an element that is where it was made is its stored id alone.
    const who = sizeOf(change.madeOn) ?? sizeOf(change.after);
    // Moved since, the new one's record says so: its stored id is another than the deleted one's.
    const isNew = change.madeOn?.id ? changes.some(({ type, before }) => type === "delete" && sizeOf(before) === who && before.id !== change.madeOn.id) : change.type === "add";
    return (isNew && who) || [];
  });

/** What `make` creates has one time. Only `Date` stands still, in this process. */
export async function atOneTime<T>(make: () => Promise<T>): Promise<T> {
  const Clock = globalThis.Date;
  const now = Clock.now();
  globalThis.Date = class extends Clock {
    constructor(...given: ConstructorParameters<typeof Date>) {
      super(...((given.length > 0 ? given : [now]) as ConstructorParameters<typeof Date>));
    }
    static override now(): number {
      return now;
    }
  } as DateConstructor;
  try {
    return await make();
  } finally {
    globalThis.Date = Clock;
  }
}

/** One order's model on disk, and the tools that change it. */
export class MovingElements {
  /** When each side set a value, by the value. */
  readonly set = new Map<string, number>();
  readonly order: string[] = [];
  clock = 0;
  /** Which element the next add makes again. */
  private making: string | undefined;
  /** Told each call of an order that was answered, with what its ids named to the one who made it. */
  heard: (name: string, args: Record<string, any>, seen: Record<string, string>) => void = () => {};
  /** Which element each id names in the view, dotted or stored. */
  async seen(): Promise<Record<string, string>> {
    const [model, held, seen] = [await Model.load(this.rootPath), await this.places("view"), {} as Record<string, string>];
    for (const layer of model.getLayerNames()) for (const e of (await model.getLayer(layer))?.listElements() ?? []) seen[e.id] = seen[e.path] = held[e.path]?.who ?? e.path;
    return seen;
  }
  /** The plan's calls that moved, deleted or linked, for the base to make as well. */
  private readonly calls: Array<[string, Record<string, unknown>]>[] = [];
  /** Links the base is to have by the stored ids of their ends. */
  private readonly byId: Array<{ source: string; predicate: string; target: string; note: string }> = [];

  private constructor(
    readonly rootPath: string,
    private readonly client: Client,
    readonly next: () => number,
    /** Whether the first elements were all created at one time. */
    private readonly isAtOnce: boolean,
    private readonly isShared: boolean,
    private readonly isAlike: boolean
  ) {}

  static async create(seed: number): Promise<MovingElements> {
    clearModelCache();
    const made = join(tmpdir(), `dr-orders-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(made, { recursive: true });
    const rootPath = await realpath(made);
    await Model.init(rootPath, { name: "Moving Elements", version: "0.1.0" });
    const server = new McpServer({ name: "dr-test", version: "0.0.0" });
    new McpToolRegistry().registerAll(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
    await client.connect(clientTransport);
    const world = new MovingElements(rootPath, client, numbers(seed * 7919 + 13), seed % 2 === 1 || isShared(seed), isShared(seed), isAlike(seed));
    await world.start();
    return world;
  }

  async remove(): Promise<void> {
    await this.client.close();
    clearModelCache();
    await rm(this.rootPath, { recursive: true, force: true });
  }

  /** Drops the fields dr 0.25.0 doesn't know from every staged change, as it does when it writes to a changeset. */
  async forgetElements(): Promise<void> {
    const dir = join(this.rootPath, "documentation-robotics", "changesets");
    for (const name of await readdir(dir)) {
      const file = join(dir, name, "changes.yaml");
      const text = await readFile(file, "utf-8").catch(() => "");
      if (/"(madeOn|implied)"/.test(text)) await writeFile(file, text.replace(/^- (\{.*)$/gm, (_, json) => `- ${JSON.stringify(JSON.parse(json, (key, value) => (key === "madeOn" || key === "implied" ? undefined : value)))}`));
    }
    clearModelCache();
  }

  call(name: string, args: Record<string, unknown> = {}): Promise<any> {
    return this.client.callTool({ name, arguments: { rootPath: this.rootPath, ...args } });
  }

  /** Takes the stored ids out of the model's files, as an older dr or a hand edit left them. */
  async forgetIds(): Promise<void> {
    const dir = join(this.rootPath, "documentation-robotics", "model");
    for (const file of await readdir(dir, { recursive: true })) {
      if (!file.endsWith(".yaml") || file.includes("manifest") || file.includes("relationships")) continue;
      const elements = parse(await readFile(join(dir, file), "utf-8")) ?? {};
      for (const element of Object.values(elements)) if (element && typeof element === "object") delete (element as { id?: string }).id;
      await writeFile(join(dir, file), stringify(elements));
    }
    clearModelCache();
  }

  /** The changes staged in a changeset, as its file holds them. */
  async staged(changeset: string): Promise<any[]> {
    const dir = join(this.rootPath, "documentation-robotics", "changesets");
    for (const name of await readdir(dir)) {
      const metadata = parse(await readFile(join(dir, name, "metadata.yaml"), "utf-8").catch(() => "")) ?? {};
      if (metadata.name !== changeset) continue;
      const changes = parse(await readFile(join(dir, name, "changes.yaml"), "utf-8")) ?? [];
      return changes.changes ?? changes;
    }
    return [];
  }

  /** Writes a changeset's staged changes as `edit` leaves them, each on its line: what another version of dr or a branch would have there. */
  async rewriteStaged(changeset: string, edit: (changes: any[]) => any[]): Promise<void> {
    const dir = join(this.rootPath, "documentation-robotics", "changesets");
    const changes = edit(await this.staged(changeset));
    for (const name of await readdir(dir)) {
      const metadata = parse(await readFile(join(dir, name, "metadata.yaml"), "utf-8").catch(() => "")) ?? {};
      if (metadata.name === changeset) await writeFile(join(dir, name, "changes.yaml"), changes.map((change) => `- ${JSON.stringify(change)}\n#\n`).join(""));
    }
    clearModelCache();
  }

  async ok(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const result = await this.call(name, args);
    if (result.isError) throw new Error(result.content[0].text);
    return result;
  }

  pick<T>(from: readonly T[]): T {
    return from[Math.floor(this.next() * from.length)];
  }

  /** Three features, two linked to the same persona and one linked from another layer, landed. */
  private async start(): Promise<void> {
    await this.ok("changeset_create", { name: "start", description: "Three elements" });
    // Elements made in one call can have one creation time, which is one thing that tells them apart in an older plan:
    // every other order has them so, and the rest never, or an order could end one way or another by the millisecond.
    alike.clear();
    const elements = NAMES.map((name) => {
      const isSame = this.isAlike && name !== "third";
      const says = isSame ? SAME : `start-${name}`;
      return { layer: "product", type: "feature", name, description: says, attributes: { priority: "high", status: "planned", size: SIZES[isSame ? "thing" : name], documentation: says } };
    });
    if (this.isAtOnce) await atOneTime(() => this.ok("model_add", { elements }));
    else for (const element of elements) await this.ok("model_add", { elements: [element] });
    await this.ok("model_add", {
      elements: ["buyer", "seller"].map((name) => ({ layer: "product", type: "persona", name, attributes: { category: "primary", proficiency: "novice" } })),
    });
    await this.ok("model_add", { layer: "application", type: "applicationservice", name: "shop", attributes: { serviceType: "synchronous" } });
    await this.ok("relationship_add", {
      relationships: [
        { source: `${PREFIX}thing`, predicate: "serves", target: PERSONAS[0] },
        { source: `${PREFIX}other`, predicate: "serves", target: PERSONAS[0] },
        { source: SERVICE, predicate: "realizes", target: `${PREFIX}other` },
      ],
    });
    await this.ok("changeset_commit", { changeset: "start" });
    if (!this.isAlike) return;
    for (const element of (await (await Model.load(this.rootPath)).getBaseLayer("product"))!.listElements()) if (NAMES.includes(element.name)) alike.set(element.id, element.name);
  }

  /** The records of the elements the plans put at each id, in place of the base's: those of the one that builds on the other first. */
  private async putBy(): Promise<Map<string, any>> {
    const put = new Map<string, any>();
    if (!this.isAlike) return put;
    const id = (await Model.load(this.rootPath)).getActiveChangesetId();
    const at = join(this.rootPath, "documentation-robotics", "changesets", String(id), "metadata.yaml");
    const active = (parse(await readFile(at, "utf-8").catch(() => "")) ?? {}).name;
    for (const name of active === "next" ? ["plan", "next"] : active ? [active] : []) {
      for (const change of await this.staged(name)) {
        const record = change.madeOn?.id ? change.madeOn : change.type === "add" ? change.after : undefined;
        if (record && !change.type.startsWith("relationship-")) put.set(change.elementId, record);
      }
    }
    return put;
  }

  /** Which element is where, in the base or as the active changeset has it. */
  async places(of: "base" | "view"): Promise<Places> {
    const model = await Model.load(this.rootPath);
    const layer = of === "base" ? await model.getBaseLayer("product") : await model.getLayer("product");
    const put = of === "view" ? await this.putBy() : undefined;
    return Object.fromEntries(
      (layer?.listElements() ?? [])
        .filter((e) => e.path.startsWith(PREFIX))
        .map((e) => [
          e.path,
          { who: sizeOf(put?.get(e.path) ?? e) ?? Object.values(MADE).find((made) => made.priority === e.attributes?.priority)!.name, name: e.name, description: e.description ?? "", documentation: String(e.attributes?.documentation ?? ""), madeAt: String(e.metadata?.created_at ?? "") },
        ])
    );
  }

  /** The links of the base or of the active changeset's view, each by the elements at its ends. An end that is nowhere is `gone`. */
  async links(of: "base" | "view"): Promise<Set<string>> {
    return new Set((await this.notes(of)).keys());
  }

  /** The same links, each with the note of every row that names it. */
  async notes(of: "base" | "view"): Promise<Notes> {
    const held = await this.places(of);
    return this.rows(of, (path) => held[path]?.who ?? path);
  }

  /** The links by the dotted ids of their ends, whichever way each names them. */
  async linkIds(of: "base" | "view"): Promise<Set<string>> {
    return new Set((await this.rows(of, (path) => path)).keys());
  }

  private async rows(of: "base" | "view", called: (path: string) => string): Promise<Notes> {
    const model = await Model.load(this.rootPath);
    const ids = new Map<string, string>();
    for (const name of model.getLayerNames()) {
      for (const e of (of === "base" ? await model.getBaseLayer(name) : await model.getLayer(name))?.listElements() ?? []) ids.set(e.path, e.path).set(e.id, e.path);
    }
    const end = (id: string) => {
      const path = ids.get(id);
      return path ? called(path) : `gone:${id}`;
    };
    const rows = of === "base" ? model.getBaseRelationships() : model.relationships.getAll();
    const notes: Notes = new Map();
    for (const rel of rows) {
      const link = `${end(rel.source)} ${rel.predicate} ${end(rel.target)}`;
      notes.set(link, [...(notes.get(link) ?? []), String(rel.properties?.note ?? "")]);
    }
    return notes;
  }

  /** Writes the links the base has by stored id, as a model an older dr wrote has them. */
  async landById(): Promise<void> {
    clearModelCache();
    const model = await Model.load(this.rootPath);
    const elements = (await Promise.all(model.getLayerNames().map((name) => model.getBaseLayer(name)))).flatMap((layer) => layer?.listElements() ?? []);
    const idOf = (end: string) => elements.find((e) => e.path === end)?.id;
    for (const { source, predicate, target, note } of this.byId.splice(0)) {
      const [from, to] = [idOf(source), idOf(target)];
      const same = (end: string, path: string, id?: string) => end === path || end === id;
      if (!from || !to || model.getBaseRelationships().some((r) => r.predicate === predicate && same(r.source, source, from) && same(r.target, target, to))) continue;
      model.relationships.add({ source: from, predicate, target: to, layer: "product", category: "structural", properties: { note } });
    }
    await model.saveRelationships();
    await model.saveManifest();
    clearModelCache();
  }

  /** Names the ends of every link the base has by stored id. */
  async allById(): Promise<void> {
    clearModelCache();
    const model = await Model.load(this.rootPath);
    const elements = (await Promise.all(model.getLayerNames().map((name) => model.getBaseLayer(name)))).flatMap((layer) => layer?.listElements() ?? []);
    const idOf = (end: string) => elements.find((e) => e.path === end)?.id ?? end;
    for (const row of [...model.getBaseRelationships()]) {
      const [source, target] = [idOf(row.source), idOf(row.target)];
      if (source === row.source && target === row.target) continue;
      model.relationships.delete(row.source, row.target, row.predicate);
      model.relationships.add({ ...row, source, target });
    }
    await model.saveRelationships();
    await model.saveManifest();
    clearModelCache();
  }

  /**
   * One change by `side` in the active changeset (`changeset`), of one of `kinds`. A call may be refused (a rename
   * over a conflict): the order goes on without it.
   */
  async act(side: string, kinds: string[], changeset: string, wider = false): Promise<void> {
    const { next, order, set } = this;
    const now = await this.places("view");
    const names = Object.fromEntries(((await (await Model.load(this.rootPath)).getLayer("product"))?.listElements() ?? []).map((e) => [e.path, e.name]));
    const here = Object.keys(now);
    if (here.length === 0) return;
    const kind = this.pick(kinds);
    const a = this.pick(here);
    const b = this.pick(here.filter((id) => id !== a));
    const free = [...NAMES, "spare", ...(wider ? ["extra"] : [])].map((name) => PREFIX + name).find((id) => !now[id])!;
    const made: Array<[string, Record<string, unknown>]> = [];
    const does = async (name: string, args: Record<string, unknown>) => {
      const seen = side === "plan" ? await this.seen() : {};
      const result = await this.call(name, args);
      const done = !result.isError;
      if (done && this.isAlike && this.making) alike.set((await this.staged(changeset)).findLast((change) => change.type === "add" && change.elementId === `${PREFIX}${args.name}`)?.after.id, this.making);
      const unstagedAdd = done && /"unstagedAdd": ?true/.test(result.content[0].text);
      const size = (args as any).attributes?.size;
      if (done && side === "plan" && Array.isArray(args.elements)) for (const [n, made] of args.elements.entries()) this.heard(name, { ...made, key: MADE[n ? `${side}-too` : side].name }, seen);
      else if (done && side === "plan") this.heard(name, name === "model_add" ? { ...args, key: this.making ?? NAMES.find((n) => SIZES[n] === size) ?? MADE[side].name } : { ...args, unstagedAdd, notes: name === "changeset_unstage" ? JSON.parse(result.content[0].text).notes : undefined }, seen);
      if (done && !("description" in args || "attributePatch" in args || name === "changeset_unstage" || name === "model_add")) made.push([name, args]);
      return done;
    };
    const rename = (id: string, newId: string) => does("model_update", { id, newId });
    order.push(`${changeset}: ${kind} ${a} ${b}`);
    if (kind === "edit") {
      const [field, value] = [this.pick([...FIELDS]), `${side}-${now[a].who}-${++this.clock}`];
      set.set(value, this.clock);
      await does("model_update", { id: a, ...(field === "description" ? { description: value } : { attributePatch: { documentation: value } }) });
    }
    if (kind === "take" && b && (await does("model_delete", { id: b }))) await rename(a, b);
    if (kind === "swap" && b && (await rename(a, free)) && (await rename(b, a))) await rename(free, b);
    if (kind === "move") await rename(a, free);
    if (kind === "take-name" && b && (await does("model_delete", { id: b })) && (await rename(a, b))) await does("model_update", { id: b, name: names[b] });
    if (kind === "half-swap" && b && (await rename(a, free)) && (await rename(b, a)) && (await rename(free, b))) {
      await does("changeset_unstage", { changeset, elementId: this.pick([a, b]) });
    }
    if (kind === "new" && !now[`${PREFIX}extra`]) {
      const [value, { priority }] = [`${side}-${MADE[side].name}-${++this.clock}`, MADE[side]];
      // An add the base has already is skipped, so what the plan's says is not looked for.
      if (side === "base") set.set(value, this.clock);
      if (this.isShared && !now[`${PREFIX}more`] && !this.everMade(side)) {
        const too = `${side}-${MADE[`${side}-too`].name}-${++this.clock}`;
        if (side === "base") set.set(too, this.clock);
        const both = [["extra", value, priority], ["more", too, MADE[`${side}-too`].priority]];
        await atOneTime(() => does("model_add", { elements: both.map(([name, says, priority]) => ({ layer: "product", type: "feature", name, description: says, attributes: { priority, status: "planned", size: "xl", documentation: says } })) }));
      } else if (!this.everMade(side)) await does("model_add", { layer: "product", type: "feature", name: "extra", description: value, attributes: { priority, status: "planned", size: "xl", documentation: value } });
    }
    if (kind === "again" && this.calls.length > 0) {
      for (const [name, args] of this.pick(this.calls.slice(-3))) await does(name, args);
      order.push(`  again ${JSON.stringify(made)}`);
    }
    if (kind === "link" && wider) {
      const turn = next();
      const known = this.calls.flat().filter(([name]) => name.startsWith("relationship_"));
      const [source, predicate, target] =
        side === "base" && known.length > 0 && turn < 0.4
          ? (({ source, predicate, target }) => [source, predicate, target] as string[])(this.pick(known)[1] as Record<string, string>)
          : turn < 0.75 ? [a, "serves", this.pick(PERSONAS)] : turn < 0.85 || !b ? [SERVICE, "realizes", a] : [a, "depends-on", b];
      const note = `${side}-${++this.clock}`;
      const properties = next() < 0.8 ? { properties: { note } } : {};
      const linked = (await Model.load(this.rootPath)).relationships.getAll().some((r) => r.source === source && r.predicate === predicate && r.target === target);
      if (linked) await does("relationship_delete", { source, predicate, target });
      else if (side === "base" && predicate !== "realizes" && next() < 0.25) {
        this.byId.push({ source, predicate, target, note });
        order.push(`  by id ${source} ${predicate} ${target} ${note}`);
        return;
      }
      const done = await does("relationship_add", { source, predicate, target, ...properties });
      order.push(`  ${linked ? "changes " : ""}${source} ${predicate} ${target} ${properties.properties ? note : ""} ${done}`);
    }
    if (kind === "link" && !wider) {
      const [to, turn] = [this.pick(PERSONAS), next()];
      if (turn < 0.5) await does("relationship_add", { source: a, predicate: "serves", target: to });
      else if (turn < 0.75 || !b) await does("relationship_add", { source: SERVICE, predicate: "realizes", target: a });
      else await does("relationship_add", { source: a, predicate: "depends-on", target: b });
    }
    if (kind === "unlink") {
      const rows = (await Model.load(this.rootPath)).relationships.getAll().filter((rel) => rel.source === a || rel.target === a);
      if (rows.length > 0) {
        const { source, predicate, target } = this.pick(rows);
        await does("relationship_delete", { source, predicate, target });
      }
    }
    if (kind === "delete") await does("model_delete", { id: a });
    if (kind === "name-of" && b) {
      const [turn, value] = [next(), `${side}-${now[a].who}-${++this.clock}`];
      const isSaid = next() < 0.5;
      if (turn < 0.5) await does("model_delete", { id: b });
      if (isSaid) set.set(value, this.clock);
      const done = await does("model_update", { id: a, name: names[b], ...(isSaid ? { description: value } : {}) });
      if (turn >= 0.5 && turn < 0.8) await does("model_delete", { id: b });
      order.push(`  "${names[b]}" ${isSaid ? value : ""} ${done}`);
    }
    if (kind === "swap-names" && b && (await rename(a, free)) && (await rename(b, a)) && (await rename(free, b))) {
      for (const id of [a, b]) await does("model_update", { id, name: names[id] });
    }
    if (kind === "delete-linked") {
      const [turn, value] = [next(), `${side}-${++this.clock}`];
      const link = (source: string) => does("relationship_add", { source, predicate: "serves", target: this.pick(PERSONAS), properties: { note: value } });
      const linked = turn < 0.5 && (await link(a));
      const moved = await rename(a, free);
      const at = moved ? free : a;
      order.push(`  ${linked || (await link(at))} ${moved} ${next() < 0.8 && (await does("model_delete", { id: at }))}`);
    }
    if (kind === "name") await does("model_update", { id: a, name: `${names[a].split(" ")[0]} ${++this.clock}` });
    if (kind === "delete-unstage" && (await does("model_delete", { id: a }))) await does("changeset_unstage", { changeset, elementId: a });
    if (kind === "forget") await this.forgetElements();
    if (kind === "change") {
      const model = await Model.load(this.rootPath);
      const elements = (await Promise.all(model.getLayerNames().map((name) => model.getLayer(name)))).flatMap((layer) => layer?.listElements() ?? []);
      const pathOf = (end: string) => elements.find((e) => e.id === end || e.path === end)?.path;
      const rows = model.relationships.getAll().map((r) => ({ source: pathOf(r.source), predicate: r.predicate, target: pathOf(r.target) })).filter((r) => r.source && r.target);
      // By name: the model's own order follows the stored ids, which are other ones in each run.
      const nameOf = (row: (typeof rows)[number]) => `${row.source} ${row.predicate} ${row.target}`;
      rows.sort((x, y) => (nameOf(x) < nameOf(y) ? -1 : 1));
      if (rows.length > 0) {
        const link = this.pick(rows);
        const note = `${side}-${++this.clock}`;
        const done = (await does("relationship_delete", link)) && (await does("relationship_add", { ...link, properties: { note } }));
        order.push(`  changes ${link.source} ${link.predicate} ${link.target} ${note} ${done}`);
      }
    }
    if (kind === "unstage-name" && (await does("model_update", { id: a, name: `${names[a].split(" ")[0]} ${++this.clock}` }))) await does("changeset_unstage", { changeset, elementId: a });
    if (kind === "unstage-gone" || kind === "unstage-keep") {
      const rows = (await this.staged(changeset)).filter((change) => !change.type.startsWith("relationship-") && (kind === "unstage-keep" || change.type === "delete"));
      if (rows.length > 0) {
        const elementId = this.pick([...new Set<string>(rows.map((change) => change.elementId))].sort());
        order.push(`  ${elementId} ${await does("changeset_unstage", { changeset, elementId, ...(kind === "unstage-keep" ? { keepRelationships: true } : {}) })}`);
      }
    }
    if (kind === "delete-moved") {
      const there = await this.places("base");
      const staged = (await this.staged(changeset)).filter((change) => !change.type.startsWith("relationship-"));
      const movedByBase = here.filter((id) => there[id]?.who === now[id].who && !staged.some((change) => change.elementId === id) && staged.some((change) => sizeOf(change.before) === now[id].who));
      const id = this.pick(movedByBase.length > 0 ? movedByBase : here);
      order.push(`  ${id} ${await does("model_delete", { id })}`);
    }
    if (kind === "delete-again" && NAMES.includes(now[a].who) && (await does("model_delete", { id: a }))) {
      const { who } = now[a];
      const [value, size] = [`${side}-${who}-${++this.clock}`, SIZES[who]];
      set.set(value, this.clock);
      this.making = who;
      const again = await does("model_add", { layer: "product", type: "feature", name: a.slice(PREFIX.length), description: value, attributes: { priority: "high", status: "planned", size, documentation: value } });
      this.making = undefined;
      const linked = again && next() < 0.6 && (await does("relationship_add", { source: a, predicate: "serves", target: this.pick(PERSONAS) }));
      order.push(`  ${a} ${again} ${linked}`);
    }
    if (kind === "unstage") await does("changeset_unstage", { changeset, ...(next() < 0.7 ? { elementId: a } : { source: a }) });
    if (side === "plan" && made.length > 0) this.calls.push(made);
  }

  private readonly makers = new Set<string>();
  /** Whether this side has made its element, which it does once: made again it would be another one. */
  private everMade(side: string): boolean {
    return this.makers.has(side) || !this.makers.add(side);
  }

  /**
   * Does the first half of what a refused landing advises, as it is printed: unstages the links it names by source and
   * target, and the changes to the ids.
   */
  async unstageNamed(refusal: string): Promise<void> {
    const lines = JSON.parse(refusal).error.split("\n").filter((line: string) => line.startsWith("  - "));
    expect(lines.length).toBeGreaterThan(0);
    const changes = lines.flatMap((line: string) => {
      const call = /changeset_unstage \{"changes":(\[.*?\])\}/.exec(line);
      if (call) return JSON.parse(call[1]);
      const [, source, target] = /the link \S+ from ".*?" \((\S+?)\) to ".*?" \((\S+?)\)/.exec(line) ?? [];
      return source ? [{ source, target }] : [...new Set(line.match(/product\.feature\.[a-z-]+/g))].map((elementId) => ({ elementId }));
    });
    expect((await this.ok("changeset_unstage", { changeset: "plan", changes })).content[0].text).toContain('"unstaged"');
  }
}
