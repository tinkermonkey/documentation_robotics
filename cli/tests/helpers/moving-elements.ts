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
 */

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
export const MADE: Record<string, { name: string; priority: string }> = { plan: { name: "planned", priority: "low" }, base: { name: "built", priority: "medium" } };
export const EVERYONE = [...NAMES, ...Object.values(MADE).map((made) => made.name)];
export const WIDER = 2000;
export const FURTHER = 20000;
const PERSONAS = ["product.persona.buyer", "product.persona.seller"];
const SERVICE = "application.applicationservice.shop";
export const PREFIX = "product.feature.";
export const FIELDS = ["description", "documentation"] as const;

export type Held = { who: string; name: string } & Record<(typeof FIELDS)[number], string>;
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

/** Adds what a landing or a merge did to the file DR_LANDING_LOG names, one line each, to compare two versions of dr. */
export async function note(line: Record<string, unknown>): Promise<void> {
  if (process.env.DR_LANDING_LOG) await appendFile(process.env.DR_LANDING_LOG, `${JSON.stringify(line)}\n`);
}

/** One order's model on disk, and the tools that change it. */
export class MovingElements {
  /** When each side set a value, by the value. */
  readonly set = new Map<string, number>();
  readonly order: string[] = [];
  clock = 0;
  /** The plan's calls that moved, deleted or linked, for the base to make as well. */
  private readonly calls: Array<[string, Record<string, unknown>]>[] = [];
  /** Links the base is to have by the stored ids of their ends. */
  private readonly byId: Array<{ source: string; predicate: string; target: string; note: string }> = [];

  private constructor(
    readonly rootPath: string,
    private readonly client: Client,
    readonly next: () => number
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
    const world = new MovingElements(rootPath, client, numbers(seed * 7919 + 13));
    await world.start();
    return world;
  }

  async remove(): Promise<void> {
    await this.client.close();
    clearModelCache();
    await rm(this.rootPath, { recursive: true, force: true });
  }

  /** Drops what every staged change says of the element it was made on, as dr 0.25.0 does when it writes to a changeset. */
  async forgetElements(): Promise<void> {
    const dir = join(this.rootPath, "documentation-robotics", "changesets");
    for (const name of await readdir(dir)) {
      const file = join(dir, name, "changes.yaml");
      const text = await readFile(file, "utf-8").catch(() => "");
      if (text.includes("madeOn")) await writeFile(file, stringify(parse(text, (key, value) => (key === "madeOn" ? undefined : value))));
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
    await this.ok("model_add", {
      elements: NAMES.map((name) => ({
        layer: "product",
        type: "feature",
        name,
        description: `start-${name}`,
        attributes: { priority: "high", status: "planned", size: SIZES[name], documentation: `start-${name}` },
      })),
    });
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
  }

  /** Which element is where, in the base or as the active changeset has it. */
  async places(of: "base" | "view"): Promise<Places> {
    const model = await Model.load(this.rootPath);
    const layer = of === "base" ? await model.getBaseLayer("product") : await model.getLayer("product");
    return Object.fromEntries(
      (layer?.listElements() ?? [])
        .filter((e) => e.path.startsWith(PREFIX))
        .map((e) => [
          e.path,
          { who: NAMES.find((name) => SIZES[name] === e.attributes?.size) ?? Object.values(MADE).find((made) => made.priority === e.attributes?.priority)!.name, name: e.name, description: e.description ?? "", documentation: String(e.attributes?.documentation ?? "") },
        ])
    );
  }

  /** The links of the base or of the active changeset's view, each by the elements at its ends. An end that is nowhere is `gone`. */
  async links(of: "base" | "view"): Promise<Set<string>> {
    return new Set((await this.notes(of)).keys());
  }

  /** The same links, each with the note of every row that names it. */
  async notes(of: "base" | "view"): Promise<Notes> {
    const model = await Model.load(this.rootPath);
    const held = await this.places(of);
    const ids = new Map<string, string>();
    for (const name of model.getLayerNames()) {
      for (const e of (of === "base" ? await model.getBaseLayer(name) : await model.getLayer(name))?.listElements() ?? []) ids.set(e.path, e.path).set(e.id, e.path);
    }
    const end = (id: string) => {
      const path = ids.get(id);
      return path ? (held[path]?.who ?? path) : `gone:${id}`;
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
      const done = !(await this.call(name, args)).isError;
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
      if (!this.everMade(side)) await does("model_add", { layer: "product", type: "feature", name: "extra", description: value, attributes: { priority, status: "planned", size: "xl", documentation: value } });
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
    if (kind === "unstage") await does("changeset_unstage", { changeset, ...(next() < 0.7 ? { elementId: a } : { source: a }) });
    if (side === "plan" && made.length > 0) this.calls.push(made);
  }

  private readonly makers = new Set<string>();
  /** Whether this side has made its element, which it does once: made again it would be another one. */
  private everMade(side: string): boolean {
    return this.makers.has(side) || !this.makers.add(side);
  }
}
