/**
 * Whatever order a plan and the base move, replace, edit and delete elements in, a landing puts no
 * edit on another element than the one it was made to, and loses no value the base set on an element
 * the plan moves or replaces (#2775), whether the plan lands whole or in parts. The orders are generated: each
 * element has a size of its own for good (names move with ids), and each value says who set it on which
 * element, so what a landing did is read from the values alone. Links are staged and moved along, and where
 * they end up is not checked: a link names its ends by their ids alone.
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
/** Orders where the base edits an element whose id the plan has given away already. */
const EDITED_ONCE_REPLACED = [15, 60, 145];
/** From this order on, a second plan depends on the first and lands after it, and the base deletes more. */
const DEPENDENT = 1000;
const DEPENDENT_ORDERS = [0, 1, 2, 3].map((n) => DEPENDENT + n);
const NAMES = ["thing", "other", "third"];
/** The one attribute no order changes: which element it is, whatever its id and name. */
const SIZES: Record<string, string> = { thing: "s", other: "m", third: "l" };
const PERSONA = "product.persona.buyer";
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
    (layer?.listElements() ?? []).filter((e) => e.path.startsWith(PREFIX)).map((e) => [
      e.path,
      { who: NAMES.find((name) => SIZES[name] === e.attributes?.size)!, description: e.description ?? "", documentation: String(e.attributes?.documentation ?? "") },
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
  it.each([...new Set([...Array(ORDERS).keys(), ...EDITED_ONCE_REPLACED, ...DEPENDENT_ORDERS])].map((seed) => [seed]))("order %i", async (seed) => {
    const next = numbers(seed * 7919 + 13);
    const pick = <T>(from: T[]): T => from[Math.floor(next() * from.length)];
    const order: string[] = [];
    /** When each side set a value, and when the plan let an element go. */
    const set = { plan: new Map<string, number>(), base: new Map<string, number>() };
    const gone = new Map<string, number>();
    /** Elements the base moved to an id nothing had: it doesn't say so, and the plan may have them where it put them as well. */
    const movedInBase = new Set<string>();
    let clock = 0;

    await ok("changeset_create", { name: "start", description: "Three elements" });
    await ok("model_add", {
      elements: NAMES.map((name) => ({
        layer: "product",
        type: "feature",
        name,
        description: `start-${name}`,
        attributes: { priority: "high", status: "planned", size: SIZES[name], documentation: `start-${name}` },
      })),
    });
    await ok("model_add", { layer: "product", type: "persona", name: "buyer", attributes: { category: "primary", proficiency: "novice" } });
    await ok("changeset_commit", { changeset: "start" });
    await ok("changeset_create", { name: "plan", description: "The plan" });

    // A call may be refused (a rename over a conflict): the order goes on without it.
    const act = async (side: "plan" | "base", kinds: string[], changeset = "plan"): Promise<void> => {
      const now = await places("view");
      const names = Object.fromEntries(((await (await Model.load(rootPath)).getLayer("product"))?.listElements() ?? []).map((e) => [e.path, e.name]));
      const here = Object.keys(now);
      if (here.length === 0) return;
      const kind = pick(kinds);
      const a = pick(here);
      const b = pick(here.filter((id) => id !== a));
      const free = [...NAMES, "spare"].map((name) => PREFIX + name).find((id) => !now[id])!;
      const does = async (name: string, args: Record<string, unknown>) => !(await call(name, args)).isError;
      const rename = (id: string, newId: string) => does("model_update", { id, newId });
      order.push(`${side === "base" ? side : changeset}: ${kind} ${a} ${b}`);
      if (kind === "edit") {
        const [field, value] = [pick([...FIELDS]), `${side}-${now[a].who}-${++clock}`];
        set[side].set(value, clock);
        await does("model_update", { id: a, ...(field === "description" ? { description: value } : { attributePatch: { documentation: value } }) });
      }
      if (kind === "take" && b && (await does("model_delete", { id: b }))) await rename(a, b);
      if (kind === "swap" && b && (await rename(a, free)) && (await rename(b, a))) await rename(free, b);
      if (kind === "move" && (await rename(a, free)) && side === "base") movedInBase.add(now[a].who);
      if (kind === "take-name" && b && (await does("model_delete", { id: b })) && (await rename(a, b))) await does("model_update", { id: b, name: names[b] });
      if (kind === "link") await does("relationship_add", { source: a, predicate: "serves", target: PERSONA });
      if (kind === "delete") await does("model_delete", { id: a });
      if (kind === "unstage") await does("changeset_unstage", { changeset, ids: [a] });
    };
    const staged = async (name: string) => ((await new StagedChangesetStorage(rootPath).list()).find((c) => c.name === name)?.changes.length ?? 0) > 0;

    /** Lands the plan (or the one that depends on it), or the part of it `ids` names, and checks what that did. */
    const land = async (ids?: string[], changeset = "plan"): Promise<string> => {
      const part = ids ? { ids, crossing: pick(["refuse", "include"]) } : {};
      const [before, shown] = [await places("base"), await places("view")];
      for (const onConflict of ["refuse", "keep-base"]) {
        const result = await call("changeset_commit", { changeset, onConflict, ...part });
        clearModelCache();
        if (!result.isError) break;
        expect(await places("base")).toEqual(before);
        if (onConflict === "keep-base") return "refused";
      }

      const after = await places("base");
      const wrong: string[] = [];
      for (const [id, held] of Object.entries(after)) {
        for (const field of FIELDS) if (held[field].split("-")[1] !== held.who) wrong.push(`${id} is ${held.who} and has ${held[field]}`);
      }
      for (const who of NAMES) {
        const had = where(shown, who).length > 0 && (!ids || where(before, who).length > 0);
        if (had && where(after, who).length === 0) wrong.push(`${who} is gone, though the plan has it`);
        if (where(after, who).length > Math.max(1, where(before, who).length, where(shown, who).length) && !movedInBase.has(who)) wrong.push(`${who} is there twice`);
      }
      for (const [id, { who, ...values }] of Object.entries(before)) {
        for (const value of Object.values(values)) {
          const at = set.base.get(value);
          if (at === undefined) continue;
          const now = where(after, who);
          const kept = now.some((e) => FIELDS.some((field) => e[field] === value || (values[field] === value && (set.plan.get(e[field]) ?? 0) > at)));
          if (now.length > 0 && !kept) wrong.push(`${value} is lost`);
          // The plan let the element go and gave its id away before the base edited it: a plain delete takes the edit with it, this must not.
          if (now.length === 0 && after[id] && at > (gone.get(who) ?? Infinity)) wrong.push(`${value} went with the element replaced`);
        }
      }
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
        await act("plan", ["edit", "edit", "take", "take", "take-name", "swap", "move", "delete", "unstage", "link"], dependent ? "next" : "plan");
        if (dependent) await ok("changeset_activate", { changeset: "plan" });
        const left = await places("view");
        for (const who of NAMES) {
          if (where(left, who).length > 0) gone.delete(who);
          else if (!gone.has(who)) gone.set(who, clock);
        }
        continue;
      }
      if (turn < 0.65 && (await staged("plan"))) {
        const ids = [pick([...NAMES, "spare"].map((name) => PREFIX + name))];
        order.push(`part ${ids}: ${await land(ids)}`);
        // Landed to its last change, the plan is a record.
        if (!(await staged("plan"))) return;
        await ok("changeset_activate", { changeset: "plan" });
        continue;
      }
      await ok("changeset_deactivate");
      await ok("changeset_create", { name: `base-${step}`, description: "The base moves" });
      await act("base", ["edit", "edit", "edit", "take", "take-name", "swap", "move", "delete", "link", ...(seed >= DEPENDENT ? ["delete", "delete"] : [])]);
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
