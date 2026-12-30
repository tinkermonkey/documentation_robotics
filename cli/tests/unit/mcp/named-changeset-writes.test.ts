/**
 * Writes that name their changeset (#2249): `changeset` on the tools that stage model changes stages
 * into that changeset and leaves the active one alone, reads the model as the named one leaves it,
 * and refuses a name that is unknown, ambiguous or closed to writes.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { readActiveMarkerSync } from "../../../src/core/active-changeset-marker.js";
import { CHANGESET_ONLY_ENV } from "../../../src/core/changeset-only-guard.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";

const callbacks = new Map<string, (args: Record<string, unknown>) => Promise<any>>();
new McpToolRegistry().registerAll({
  registerTool: (name: string, _config: unknown, callback: (args: Record<string, unknown>) => Promise<any>) => callbacks.set(name, callback),
} as any);

let rootPath: string;

/** Calls a tool as an MCP client does; `ok` fails the test on an error answer. */
async function call(tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await callbacks.get(tool)!({ ...args, rootPath });
  const text = result.content[0].text;
  return { isError: result.isError === true, text, ...(text.startsWith("{") ? JSON.parse(text) : {}) };
}
async function ok(tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const answer = await call(tool, args);
  if (answer.isError) throw new Error(`${tool}: ${answer.text}`);
  return answer;
}

const manager = () => new StagingAreaManager(rootPath);
/** What a changeset stages, as "operation key", in order. */
async function staged(name: string): Promise<string[]> {
  return (await manager().load(name))!.changes.map((c) => `${c.type} ${c.elementId}`);
}
/** A second changeset named "other", as a merge of two branches can leave one; returns its id. */
async function namesake(status: string): Promise<string> {
  const id = "changeset-1-twin";
  const dir = join(rootPath, "documentation-robotics", "changesets", id);
  await mkdir(dir, { recursive: true });
  const now = new Date().toISOString();
  await writeFile(join(dir, "metadata.yaml"), `id: ${id}\nname: other\nstatus: ${status}\ncreated: ${now}\nmodified: ${now}\nbaseSnapshot: ""\n`);
  await writeFile(join(dir, "changes.yaml"), "[]\n");
  return id;
}
/** Everything about the active changeset a named write must leave as it was. */
async function activeState(): Promise<string> {
  const active = await manager().getActive();
  return JSON.stringify({ marker: readActiveMarkerSync(rootPath), changes: active?.changes, modified: active?.modified });
}

const goal = (name: string) => ({ layer: "motivation", type: "goal", name, attributes: { priority: "high" } });
const service = (name: string) => ({ layer: "application", type: "applicationservice", name, attributes: { serviceType: "synchronous" } });
const BASE_GOAL = "motivation.goal.base-goal";
const BASE_FN = "application.applicationfunction.base-function";
const BASE_SVC = "application.applicationservice.base-service";
const GAP = { direction: "incoming", predicate: "realizes", otherType: "api.operation" };

beforeEach(async () => {
  clearModelCache();
  rootPath = await mkdtemp(join(tmpdir(), "dr-named-changeset-"));
  await Model.init(rootPath, { name: "Named changeset", version: "0.1.0" });
  await ok("model_add", {
    elements: [goal("base-goal"), service("base-service"), { layer: "application", type: "applicationfunction", name: "base-function" }],
    relationships: [{ source: BASE_FN, predicate: "realizes", target: BASE_SVC }],
  });
  await ok("changeset_create", { name: "other", intent: "The plan the calls name" });
  await ok("changeset_create", { name: "active", intent: "The active plan" });
  await ok("model_add", goal("only-in-active"));
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("a write that names its changeset", () => {
  it("stages into the named changeset with every tool, says so, and leaves the active one as it was", async () => {
    const before = await activeState();
    const writes: Array<[string, Record<string, unknown>]> = [
      ["model_add", goal("single")],
      ["model_add", { elements: [service("batched")], relationships: [{ source: BASE_FN, predicate: "realizes", target: "application.applicationservice.batched" }] }],
      ["model_update", { id: BASE_GOAL, description: "Changed" }],
      ["model_update", { updates: [{ id: "motivation.goal.single", description: "Folded into its add" }] }],
      ["model_update", { id: "motivation.goal.single", newId: "motivation.goal.renamed" }],
      ["relationship_delete", { source: BASE_FN, target: BASE_SVC }],
      ["relationship_add", { source: BASE_FN, predicate: "realizes", target: BASE_SVC }],
      ["relationship_delete", { relationships: [{ source: BASE_FN, target: "application.applicationservice.batched" }] }],
      ["relationship_add", { relationships: [{ source: BASE_FN, predicate: "realizes", target: "application.applicationservice.batched" }] }],
      ["model_delete", { id: "motivation.goal.renamed" }],
      ["model_delete", { ids: [BASE_GOAL] }],
    ];
    for (const [tool, args] of writes) {
      expect([tool, (await ok(tool, { ...args, changeset: "other" })).changeset]).toEqual([tool, "other"]);
      expect(await activeState()).toBe(before);
    }
    for (const tool of ["gap_accept", "gap_accept", "gap_reopen"]) {
      const answer = await ok(tool, { element: BASE_FN, ...GAP, ...(tool === "gap_accept" ? { reason: "Internal" } : {}), changeset: "other" });
      expect(answer.changeset.name).toBe("other");
      expect(await activeState()).toBe(before);
    }
    expect(await staged("other")).toContain("add application.applicationservice.batched");
    expect(await staged("other")).toContain(`delete ${BASE_GOAL}`);
  });

  it("takes the id as well as the name", async () => {
    const id = (await manager().load("other"))!.id;
    expect((await ok("model_add", { ...goal("by-id"), changeset: id })).changeset).toBe("other");
    expect(await staged("other")).toEqual(["add motivation.goal.by-id"]);
  });

  it("reads the model as the named changeset leaves it: its own elements link, the active plan's don't", async () => {
    await ok("model_add", { ...service("only-in-other"), changeset: "other" });
    const link = { source: BASE_FN, predicate: "realizes", target: "application.applicationservice.only-in-other" };
    expect((await ok("relationship_add", { ...link, changeset: "other" })).status).toBe("staged");
    expect((await call("relationship_add", link)).isError).toBe(true);

    await ok("model_add", service("active-service"));
    const leak = { source: BASE_FN, predicate: "realizes", target: "application.applicationservice.active-service" };
    expect((await call("relationship_add", { ...leak, changeset: "other" })).isError).toBe(true);
    expect((await ok("relationship_add", { relationships: [leak], changeset: "other" })).counts).toEqual({ invalid: 1 });
    expect((await call("model_update", { id: "motivation.goal.only-in-active", description: "x", changeset: "other" })).isError).toBe(true);
    expect((await call("model_delete", { id: "motivation.goal.only-in-active", dryRun: true, changeset: "other" })).isError).toBe(true);
    // An element the active plan adds is new to the other one.
    expect((await ok("model_add", { ...goal("only-in-active"), changeset: "other" })).status).toBe("staged");
  });

  it("sees what the named changeset depends on, and the active plan sees a write to one it depends on", async () => {
    await ok("changeset_update", { changeset: "active", dependsOn: ["other"] });
    await ok("model_add", { ...service("foundation"), changeset: "other" });
    const link = { source: BASE_FN, predicate: "realizes", target: "application.applicationservice.foundation" };
    expect((await ok("relationship_add", link)).changeset).toBe("active");
    await ok("changeset_create", { name: "third", dependsOn: ["other"], activate: false });
    expect((await ok("relationship_add", { ...link, changeset: "third" })).changeset).toBe("third");
  });

  it("names the plan that holds an element when model_add is refused", async () => {
    await ok("model_add", { ...goal("held"), changeset: "other" });
    const refused = await call("model_add", { ...goal("held"), description: "Another", changeset: "other" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("the plan 'other' holds it");
    expect(refused.suggestions.join(" ")).toContain('"changeset": "other"');
    const batch = await ok("model_add", { elements: [{ ...goal("held"), description: "Another" }], changeset: "other" });
    expect(batch.elements.counts).toEqual({ invalid: 1 });
    expect(batch.text).toContain('\\"changeset\\": \\"other\\"');
  });

  it("names the changeset also when nothing was staged, and says how to go on with it", async () => {
    await ok("model_add", { ...goal("kept"), description: "Same", changeset: "other" });
    const id = "motivation.goal.kept";
    const before = await staged("other");
    for (const [tool, args] of [
      ["model_update", { id }],
      ["model_update", { id, description: "Same" }],
      ["model_update", { updates: [{ id, description: "Same" }] }],
      ["model_delete", { id, dryRun: true }],
      ["codebase_tests", {}],
    ] as const) {
      const answer = await ok(tool, { ...args, changeset: "other" });
      expect([tool, answer.changeset]).toEqual([tool, "other"]);
      expect(answer.argumentNotes.join(" ")).toContain("This call named changeset 'other'");
      expect((await ok(tool, { ...args, ...(tool === "codebase_tests" ? {} : { id: BASE_GOAL, updates: undefined }) })).argumentNotes).toBeUndefined();
    }
    expect(await staged("other")).toEqual(before);
  });

  it("reads a long id in a batch file as the named changeset's element", async () => {
    const long = `a goal whose name is far too long to be an id ${"and goes on ".repeat(20)}`.trim();
    const { id } = await ok("model_add", { ...goal(long), changeset: "other" });
    const untruncated = `motivation.goal.${long.replaceAll(" ", "-")}`;
    expect(untruncated).not.toBe(id);
    await writeFile(join(rootPath, "ids.json"), JSON.stringify({ ids: [id] }));
    await writeFile(join(rootPath, "batch.json"), JSON.stringify({ updates: [{ id: untruncated, description: "From the file" }] }));
    const answer = await ok("model_update", { file: "batch.json", changeset: "other" });
    // Said once, though a file call loads the model twice.
    expect((await ok("model_delete", { file: "ids.json", dryRun: true, changeset: "other" })).argumentNotes).toHaveLength(1);
    expect(answer.counts).toMatchObject({ staged: 1 });
    const change = (await manager().load("other"))!.changes.find((c) => c.elementId === id);
    expect(change!.after!.description).toBe("From the file");
  });

  it("verify's ready calls write to the plan whichever changeset is active, and name it only while it is staged", async () => {
    await ok("model_add", { ...goal("both"), changeset: "other" });
    await ok("changeset_create", { name: "built", intent: "What was built" });
    await ok("model_add", { elements: [goal("unplanned"), { ...goal("both"), attributes: { priority: "low" } }] });
    const takeBuilt = async (): Promise<any[]> => {
      const { elements } = await ok("changeset_verify", { changeset: "other", against: "built", detail: "full" });
      return [...elements.unplanned, ...elements.divergent].flatMap((item: any) => item.takeBuilt);
    };
    const calls = await takeBuilt();
    expect(calls.map((c) => c.tool)).toEqual(["model_add", "model_update"]);

    const plan = (await manager().load("other"))!;
    const storage = new StagedChangesetStorage(rootPath);
    plan.status = "committed";
    await storage.save(plan);
    for (const { arguments: args } of await takeBuilt()) expect(args).not.toHaveProperty("changeset");
    expect((await ok("changeset_verify", { changeset: "other", against: "built" })).notes.join(" ")).toContain("takes no more writes");
    await ok("model_delete", { id: BASE_GOAL });
    const adopt = await ok("changeset_adopt_unplanned", { changeset: "other", against: "built" });
    expect(adopt.next.split("make a new plan with changeset_create")).toHaveLength(2);
    expect(adopt.next).not.toContain("confirm: true");
    await ok("changeset_unstage", { changeset: "built", elementId: BASE_GOAL });
    plan.status = "staged";
    await storage.save(plan);

    const before = await activeState();
    for (const { tool, arguments: args } of calls) await ok(tool, args);
    expect(await staged("other")).toEqual(["add motivation.goal.both", "add motivation.goal.unplanned"]);
    expect((await manager().load("other"))!.changes[0].after!.attributes).toMatchObject({ priority: "low" });
    expect(await activeState()).toBe(before);
  });

  it("changeset_adopt_unplanned's calls for an accepted gap write to the plan", async () => {
    await ok("changeset_create", { name: "built", intent: "What was built" });
    await ok("gap_accept", { element: BASE_FN, ...GAP, reason: "Internal" });
    await ok("changeset_activate", { changeset: "active" });
    const before = await activeState();
    const { notTaken } = await ok("changeset_adopt_unplanned", { changeset: "other", against: "built" });
    const calls = notTaken.flatMap((n: any) => n.calls);
    expect(calls.map((c: any) => c.tool)).toEqual(["gap_accept"]);
    for (const { tool, arguments: args } of calls) await ok(tool, args);
    expect(await staged("other")).toEqual([`update ${BASE_FN}`]);
    expect(await activeState()).toBe(before);
  });

  it("changeset_adopt_unplanned writes to the plan named by id, not to an active one of the same name", async () => {
    const plan = (await manager().load("other"))!.id;
    await ok("changeset_create", { name: "built", intent: "What was built" });
    await ok("model_add", goal("fresh"));
    const twin = await namesake("staged");
    await ok("changeset_activate", { changeset: twin });
    const answer = await ok("changeset_adopt_unplanned", { changeset: plan, against: "built", confirm: true });
    expect(answer.previousActive).toBe(twin);
    expect(await staged(plan)).toEqual(["add motivation.goal.fresh"]);
    expect(await staged(twin)).toEqual([]);
  });

  it("changeset_brief's call to reopen a gap names the plan it is about", async () => {
    await ok("changeset_deactivate");
    await ok("model_add", { layer: "api", type: "operation", name: "op", attributes: { operationId: "op", summary: "Op", tags: "op" } });
    await ok("changeset_activate", { changeset: "active" });
    await ok("gap_accept", { element: BASE_FN, ...GAP, reason: "Internal", changeset: "other" });
    await ok("relationship_add", { source: "api.operation.op", predicate: "realizes", target: BASE_FN, changeset: "other" });
    const { gaps } = await ok("changeset_brief", { changeset: "other", detail: "full" });
    const item = gaps.find((g: any) => g.kind === "contradicted-accepted");
    const { tool, ...args } = item.reopen;
    expect(item.detail).toContain(`changeset: ${args.changeset}`);
    const before = await activeState();
    expect((await ok(tool, args)).changeset.name).toBe("other");
    expect(await activeState()).toBe(before);
  });

  it("places a workflow step in the named changeset", async () => {
    const step = (name: string, sequence?: number) => ({
      layer: "product", type: "workflowstep", name, attributes: { action: name, ...(sequence ? { sequence } : {}) },
    });
    await ok("model_add", { ...step("first", 1), changeset: "other" });
    const before = await activeState();
    const placed = await ok("model_add", { ...step("second"), after: "product.workflowstep.first", changeset: "other" });
    expect([placed.changeset, placed.inserted.sequence]).toEqual(["other", 2]);
    expect(await activeState()).toBe(before);
  });

  it("leaves both changesets as they were when the call's write fails", async () => {
    const before = await activeState();
    const otherChanges = async () => (await new StagedChangesetStorage(rootPath).list()).find((c) => c.name === "other")!.changes;
    const others = await otherChanges();
    const original = StagedChangesetStorage.prototype.addChanges;
    let writes = 0;
    // The delete and the removal of its relationship are one write.
    StagedChangesetStorage.prototype.addChanges = async function () {
      writes++;
      throw new Error("disk full");
    };
    try {
      const failed = await call("model_delete", { id: BASE_SVC, force: true, changeset: "other" });
      expect(failed.isError).toBe(true);
      expect(failed.text).toContain("disk full");
    } finally {
      StagedChangesetStorage.prototype.addChanges = original;
    }
    expect(writes).toBe(1);
    expect(await activeState()).toBe(before);
    expect(await otherChanges()).toEqual(others);
    expect((await ok("model_show", { id: BASE_SVC })).text).toContain(BASE_SVC);
    expect((await ok("model_add", goal("after"))).changeset).toBe("active");
  });

  it("does not mix calls to different changesets made at the same time", async () => {
    await ok("changeset_create", { name: "third", activate: false });
    const names = ["other", "active", "third", undefined];
    const answers = await Promise.all(
      Array.from({ length: 24 }, (_, i) => {
        const changeset = names[i % names.length];
        const svc = `application.applicationservice.s-${i}`;
        return ok("model_add", {
          elements: [service(`s-${i}`)],
          relationships: [{ source: BASE_FN, predicate: "realizes", target: svc }],
          ...(changeset ? { changeset } : {}),
        });
      })
    );
    for (const name of ["other", "active", "third"]) {
      const mine = answers.flatMap((_, i) => ((names[i % names.length] ?? "active") === name ? [i] : []));
      for (const i of mine) expect(answers[i].changeset).toBe(name);
      const adds = (await staged(name)).filter((c) => c.startsWith("add application."));
      expect(adds.sort()).toEqual(mine.map((i) => `add application.applicationservice.s-${i}`).sort());
      expect((await staged(name)).filter((c) => c.startsWith("relationship-add"))).toHaveLength(mine.length);
    }
  });

  it("needs no active changeset, and writes nothing to the base model", async () => {
    await ok("changeset_deactivate");
    expect((await ok("model_add", { ...goal("no-active"), changeset: "other" })).status).toBe("staged");
    expect((await ok("gap_accept", { element: BASE_FN, ...GAP, reason: "Internal", changeset: "other" })).changeset.name).toBe("other");
    expect(readActiveMarkerSync(rootPath)).toBeFalsy();
    expect((await call("model_show", { id: "motivation.goal.no-active" })).isError).toBe(true);
    // With no changeset named the write still goes to the model.
    expect((await ok("model_add", goal("to-base"))).status).toBe("added");
  });

  it("is allowed in changeset-only mode with none active", async () => {
    await ok("changeset_deactivate");
    const saved = process.env[CHANGESET_ONLY_ENV];
    process.env[CHANGESET_ONLY_ENV] = "true";
    try {
      expect((await call("model_add", goal("refused"))).isError).toBe(true);
      expect((await ok("model_add", { ...goal("allowed"), changeset: "other" })).changeset).toBe("other");
      expect((await call("model_add", { ...goal("typo"), changeset: "othr" })).isError).toBe(true);
    } finally {
      if (saved === undefined) delete process.env[CHANGESET_ONLY_ENV];
      else process.env[CHANGESET_ONLY_ENV] = saved;
    }
  });
});

describe("a changeset a write can't go to", () => {
  /** The call is refused, names what it must, and stages nothing anywhere. */
  async function refused(changeset: string, ...says: string[]): Promise<void> {
    const before = [await activeState(), await staged("other")];
    for (const [tool, args] of [
      ["model_add", goal("x")],
      ["relationship_add", { source: BASE_FN, predicate: "realizes", target: BASE_SVC }],
      ["gap_accept", { element: BASE_FN, ...GAP, reason: "Internal" }],
    ] as const) {
      const answer = await call(tool, { ...args, changeset });
      expect(answer.isError).toBe(true);
      for (const part of says) expect(answer.text).toContain(part);
      expect(answer.text).not.toContain("This call named changeset");
    }
    expect([await activeState(), await staged("other")]).toEqual(before);
  }

  it("refuses an unknown or empty name with the staged choices", async () => {
    await refused("othr", "'othr' not found", "Staged changesets: other, active", "changeset_create");
    await refused("", "not found", "Staged changesets:");
  });

  it("refuses a name more than one changeset has, with their ids", async () => {
    const twin = await manager().load("other");
    await namesake("committed");
    const answer = await call("model_add", { ...goal("x"), changeset: "other" });
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain(`${twin!.id} (staged)`);
    expect(answer.text).toContain("changeset-1-twin (committed)");
    expect((await ok("model_add", { ...goal("x"), changeset: twin!.id })).changeset).toBe("other");
  });

  it("refuses a landed, recorded or discarded changeset, saying what to do instead", async () => {
    await ok("changeset_create", { name: "closed", activate: false });
    const storage = new StagedChangesetStorage(rootPath);
    for (const [status, state, next] of [
      ["committed", "is landed", "new plan"],
      ["recorded", "is a record kept beside a landed plan", "new plan"],
      ["discarded", "is discarded", "new plan"],
    ] as const) {
      const changeset = (await manager().load("closed"))!;
      changeset.status = status;
      await storage.save(changeset);
      await refused("closed", state, next, "pass another staged changeset");
    }
    const record = (await manager().load("closed"))!;
    record.status = "staged";
    record.purpose = "upgrade-record";
    await storage.save(record);
    await refused("closed", "is an upgrade record");
  });
});
