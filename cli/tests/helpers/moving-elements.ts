/**
 * A small model whose elements move, take each other's ids, are edited and are linked, in generated orders: what
 * landing-keeps-base-values and merge-keeps-each-branch drive (#2775, #2866). Each feature has a size of its own
 * for good (names move with ids), and each value says who set it on which feature, so what a landing or a merge
 * did is read from the model alone. A link is known by the elements at its ends, wherever each is.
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
const PERSONAS = ["product.persona.buyer", "product.persona.seller"];
const SERVICE = "application.applicationservice.shop";
export const PREFIX = "product.feature.";
export const FIELDS = ["description", "documentation"] as const;

export type Held = { who: string } & Record<(typeof FIELDS)[number], string>;
/** Which feature is at each id. */
export type Places = Record<string, Held>;

export const where = (held: Places, who: string) => Object.values(held).filter((e) => e.who === who);
export const whoOf = (link: string) => link.split(" ").filter((end) => NAMES.includes(end));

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
          { who: NAMES.find((name) => SIZES[name] === e.attributes?.size)!, description: e.description ?? "", documentation: String(e.attributes?.documentation ?? "") },
        ])
    );
  }

  /** The links of the base or of the active changeset's view, each by the elements at its ends. An end that is nowhere is `gone`. */
  async links(of: "base" | "view"): Promise<Set<string>> {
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
    return new Set(rows.map((rel) => `${end(rel.source)} ${rel.predicate} ${end(rel.target)}`));
  }

  /**
   * One change by `side` in the active changeset (`changeset`), of one of `kinds`. A call may be refused (a rename
   * over a conflict): the order goes on without it.
   */
  async act(side: string, kinds: string[], changeset: string): Promise<void> {
    const { next, order, set } = this;
    const now = await this.places("view");
    const names = Object.fromEntries(((await (await Model.load(this.rootPath)).getLayer("product"))?.listElements() ?? []).map((e) => [e.path, e.name]));
    const here = Object.keys(now);
    if (here.length === 0) return;
    const kind = this.pick(kinds);
    const a = this.pick(here);
    const b = this.pick(here.filter((id) => id !== a));
    const free = [...NAMES, "spare"].map((name) => PREFIX + name).find((id) => !now[id])!;
    const does = async (name: string, args: Record<string, unknown>) => !(await this.call(name, args)).isError;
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
    if (kind === "link") {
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
    if (kind === "unstage") await does("changeset_unstage", { changeset, ...(next() < 0.7 ? { elementId: a } : { source: a }) });
  }
}
