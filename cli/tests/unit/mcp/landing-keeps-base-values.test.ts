/**
 * Whatever order a plan and the base move, replace, edit and delete elements in, a landing puts no
 * edit on another element than the one it was made to, and loses no value the base set without
 * refusing or naming it (#2775). The orders are generated: each element has its name for good, and
 * each value says who set it on which element, so what a landing did is read from the values alone.
 *
 * DR_LANDING_ORDERS=<n> tries more orders than the few a normal run does (about two seconds each).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";

const ORDERS = Number(process.env.DR_LANDING_ORDERS ?? 12);
const NAMES = ["thing", "other", "third"];
const PREFIX = "product.feature.";
const FIELDS = ["description", "documentation"] as const;

type Held = { who: string } & Record<(typeof FIELDS)[number], string>;
type Places = Record<string, Held>;

let rootPath: string;
let client: Client;

const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: { rootPath, ...args } }) as Promise<any>;

async function ok(name: string, args: Record<string, unknown> = {}): Promise<void> {
  const result = await call(name, args);
  if (result.isError) throw new Error(result.content[0].text);
}

/** Numbers from 0 to 1, the same ones for the same seed (mulberry32). */
function numbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Which element is where, in the base or as the active changeset has it. */
async function places(of: "base" | "view"): Promise<Places> {
  const model = await Model.load(rootPath);
  const layer = of === "base" ? await model.getBaseLayer("product") : await model.getLayer("product");
  return Object.fromEntries(
    (layer?.listElements() ?? []).map((e) => [
      e.path,
      { who: e.name, description: e.description ?? "", documentation: String(e.attributes?.documentation ?? "") },
    ])
  );
}

const where = (held: Places, who: string) => Object.values(held).filter((e) => e.who === who);

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-landing-orders-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Landing Orders", version: "0.1.0" });
  const server = new McpServer({ name: "dr-test", version: "0.0.0" });
  new McpToolRegistry().registerAll(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("a landing keeps each element's values its own, in any order of moves and edits (#2775)", () => {
  it.each(Array.from({ length: ORDERS }, (_, i) => [i]))("order %i", async (seed) => {
    const next = numbers(seed * 7919 + 13);
    const pick = <T>(from: T[]): T => from[Math.floor(next() * from.length)];
    const order: string[] = [];
    /** When each side set a value, and when the plan let an element go. */
    const set = { plan: new Map<string, number>(), base: new Map<string, number>() };
    const gone = new Map<string, number>();
    let clock = 0;

    await ok("changeset_create", { name: "start", description: "Three elements" });
    await ok("model_add", {
      elements: NAMES.map((name) => ({
        layer: "product",
        type: "feature",
        name,
        description: `start-${name}`,
        attributes: { priority: "high", status: "planned", documentation: `start-${name}` },
      })),
    });
    await ok("changeset_commit", { changeset: "start" });
    await ok("changeset_create", { name: "plan", description: "The plan" });

    // A call may be refused (a rename over a conflict): the order goes on without it.
    const act = async (side: "plan" | "base", kinds: string[]): Promise<void> => {
      const now = await places("view");
      const here = Object.keys(now);
      if (here.length === 0) return;
      const kind = pick(kinds);
      const a = pick(here);
      const b = pick(here.filter((id) => id !== a));
      const free = [...NAMES, "spare"].map((name) => PREFIX + name).find((id) => !now[id])!;
      const does = async (name: string, args: Record<string, unknown>) => !(await call(name, args)).isError;
      const rename = (id: string, newId: string) => does("model_update", { id, newId });
      order.push(`${side}: ${kind} ${a} ${b}`);
      if (kind === "edit") {
        const [field, value] = [pick([...FIELDS]), `${side}-${now[a].who}-${++clock}`];
        set[side].set(value, clock);
        await does("model_update", { id: a, ...(field === "description" ? { description: value } : { attributePatch: { documentation: value } }) });
      }
      if (kind === "take" && b && (await does("model_delete", { id: b }))) await rename(a, b);
      if (kind === "swap" && b && (await rename(a, free)) && (await rename(b, a))) await rename(free, b);
      if (kind === "move") await rename(a, free);
      if (kind === "delete") await does("model_delete", { id: a });
      if (kind === "unstage") await does("changeset_unstage", { changeset: "plan", ids: [a] });
    };
    const staged = async (name: string) => (await new StagedChangesetStorage(rootPath).list()).find((c) => c.name === name)!.changes.length > 0;

    const steps = 3 + Math.floor(next() * 5);
    for (let step = 0; step < steps; step++) {
      if (next() < 0.6) {
        await act("plan", ["edit", "edit", "take", "take", "swap", "move", "delete", "unstage"]);
        const left = await places("view");
        for (const who of NAMES) {
          if (where(left, who).length > 0) gone.delete(who);
          else if (!gone.has(who)) gone.set(who, clock);
        }
        continue;
      }
      await ok("changeset_deactivate");
      await ok("changeset_create", { name: `base-${step}`, description: "The base moves" });
      await act("base", ["edit", "edit", "edit", "take", "swap", "delete"]);
      if (await staged(`base-${step}`)) await ok("changeset_commit", { changeset: `base-${step}` });
      await ok("changeset_activate", { changeset: "plan" });
    }
    if (!(await staged("plan"))) return;

    const [before, shown] = [await places("base"), await places("view")];
    let said = "";
    for (const onConflict of ["refuse", "keep-base"]) {
      const result = await call("changeset_commit", { changeset: "plan", onConflict });
      clearModelCache();
      said = result.content[0].text;
      if (!result.isError) break;
      expect(await places("base")).toEqual(before);
      if (onConflict === "keep-base") return;
    }

    const after = await places("base");
    const wrong: string[] = [];
    for (const [id, held] of Object.entries(after)) {
      for (const field of FIELDS) if (held[field].split("-")[1] !== held.who) wrong.push(`${id} is ${held.who} and has ${held[field]}`);
    }
    for (const who of NAMES) {
      if (where(shown, who).length > 0 && where(after, who).length === 0) wrong.push(`${who} is gone, though the plan has it`);
      if (where(after, who).length > Math.max(1, where(shown, who).length)) wrong.push(`${who} is there twice`);
    }
    for (const [id, { who, ...values }] of Object.entries(before)) {
      for (const value of Object.values(values)) {
        const at = set.base.get(value);
        if (at === undefined) continue;
        const [now] = where(after, who);
        const kept = now && FIELDS.some((field) => now[field] === value || (values[field] === value && (set.plan.get(now[field]) ?? 0) > at));
        if (now && !kept) wrong.push(`${value} is lost`);
        // An edit of an element the plan had let go already goes with it, and is named.
        if (!now && after[id] && at > (gone.get(who) ?? Infinity) && !said.includes(value)) wrong.push(`${value} went unnamed`);
      }
    }
    expect({ order, wrong }).toEqual({ order, wrong: [] });
  }, 60_000);
});
