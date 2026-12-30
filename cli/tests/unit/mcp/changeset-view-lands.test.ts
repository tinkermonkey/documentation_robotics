/**
 * What a changeset's view shows for an updated element is what its landing writes (#2732): the base
 * edits the element after the plan first updated it, the plan writes over the base's value, and the
 * value shown is the one that lands. Where the plan only holds the value it first found, the base's
 * stays, and the preview and the landing say so.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { landedId } from "../../../src/core/landing-merge.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { VirtualProjectionEngine } from "../../../src/core/virtual-projection.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { deterministicUUID } from "../../../src/utils/id-generator.js";

const THING = "product.feature.thing";

let rootPath: string;
let client: Client;

async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  return client.callTool({ name, arguments: { rootPath, ...args } });
}

async function ok(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await call(name, args);
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

type Shown = { name?: string; description?: string; attributes: Record<string, unknown>; files: string[] };

const shown = (element: any): Shown => ({
  name: element.name,
  description: element.description || undefined,
  attributes: element.attributes ?? {},
  files: ((element.source_reference ?? element.sourceReference)?.locations ?? []).map((l: any) => l.file),
});

/** The element in the base model, read fresh from disk. */
async function landed(): Promise<Shown> {
  return shown((await (await Model.load(rootPath)).getBaseLayer("product"))!.getElement(THING)!.toJSON());
}

/** The element as the active plan's view has it. */
async function view(): Promise<Shown> {
  return shown((await ok("model_show", { id: THING })).element);
}

/** One edit landed on the base from another changeset; the plan is active again afterwards. */
async function baseEdits(edit: Record<string, unknown>, name = `other-${Math.random().toString(36).slice(2)}`): Promise<void> {
  await ok("changeset_deactivate");
  await ok("changeset_create", { name, description: "The base moves" });
  await ok("model_update", { id: THING, ...edit });
  await ok("changeset_commit", { changeset: name });
  await ok("changeset_activate", { changeset: "plan" });
}

/** Lands the plan and checks the element is what the plan's view showed. */
async function landsAsShown(): Promise<Shown> {
  const before = await view();
  await ok("changeset_commit", { changeset: "plan" });
  const after = await landed();
  expect(after).toEqual(before);
  return after;
}

/**
 * The landing would give away the id of an element the base has edited since: refused, with keep-base too, naming
 * both elements and `edit`, and nothing is written. Unstaged and staged again (`again`), it lands as the view shows.
 */
async function refusedUntilStagedAgain(edit: string, again: () => Promise<unknown>, reland = false): Promise<Shown> {
  const before = await landed();
  for (const onConflict of ["refuse", "keep-base"]) {
    const refused = await call("changeset_commit", { changeset: "plan", onConflict, ...(reland ? { reland } : {}) });
    expect(refused.isError).toBe(true);
    const said = refused.content[0].text;
    // Renamed in the base, the element replaced can't be told from what an older version's landing left there.
    const known = /the plan gives the id of .*\(product\.feature\.thing\) to .*\(product\.feature\.\w+\), and the base has edited/;
    const either = /the plan replaces .*\(product\.feature\.thing\) with .*\(product\.feature\.other\), and the base's can be either/;
    expect(said).toMatch(edit === "Thing 2" ? either : known);
    expect(said).toContain(edit);
    expect(said).toContain("changeset_unstage");
    expect(said).not.toContain("To keep the base's value");
    expect(await landed()).toEqual(before);
  }
  if (reland) return before;
  await ok("changeset_unstage", { changeset: "plan", ids: [THING, "product.feature.other"] });
  expect((await plan()).changes).toEqual([]);
  await again();
  return landsAsShown();
}

/** The fields the plan's brief shows as its changes to the element. */
async function changedInBrief(): Promise<string[]> {
  const brief = await ok("changeset_brief", { changeset: "plan", sections: ["changes"], detail: "full" });
  return brief.changes[0].changedFields.map((c: { field: string }) => c.field).sort();
}

async function start(element: Record<string, unknown>): Promise<void> {
  await ok("changeset_create", { name: "base", description: "The element" });
  await ok("model_add", { layer: "product", type: "feature", name: "thing", attributes: { priority: "high", status: "planned" }, ...element });
  await ok("changeset_commit", { changeset: "base" });
  await ok("changeset_create", { name: "plan", description: "The plan" });
  // The plan's first update of the element, on a field no test below is about.
  await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
}

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-view-lands-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "View Lands", version: "0.1.0" });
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

describe("what the changeset's view shows is what lands (#2732)", () => {
  it("lands a field set back to the value the plan first found, and never calls it unchanged", async () => {
    await start({ description: "original" });
    await baseEdits({ description: "base text" });
    const sent = await ok("model_update", { id: THING, description: "original" });
    expect(sent.status).toBe("staged");
    expect(sent.resolvedConflicts).toEqual([{ field: "description", base: "base text" }]);
    expect(sent.warnings.join(" ")).toContain("lands over the base's");
    expect((await ok("model_update", { id: THING, description: "original" })).status).toBe("unchanged");
    expect(await landsAsShown()).toMatchObject({ description: "original", attributes: { status: "developing" } });
  });

  it("does the same for an attribute, in a list of updates", async () => {
    await start({ description: "original" });
    await baseEdits({ attributePatch: { priority: "low" } });
    const answer = await ok("model_update", { updates: [{ id: THING, attributePatch: { priority: "high" } }], detail: "full" });
    expect(answer.results[0].status).toBe("staged");
    expect((await landsAsShown()).attributes).toMatchObject({ priority: "high", status: "developing" });
  });

  it("lands a source reference cleared that the base added", async () => {
    await start({ description: "original" });
    await baseEdits({ sourceFile: "src/base.ts" });
    expect((await view()).files).toEqual(["src/base.ts"]);
    await ok("model_update", { id: THING, clearSourceReference: true });
    expect((await landsAsShown()).files).toEqual([]);
  });

  it("lands a description cleared that the base added", async () => {
    await start({});
    await baseEdits({ description: "base text" });
    await ok("model_update", { id: THING, description: "" });
    expect((await view()).description).toBeUndefined();
    expect((await landsAsShown()).description).toBeUndefined();
  });

  it("lands an attribute removed that the base added", async () => {
    await start({ description: "original" });
    await baseEdits({ attributePatch: { documentation: "from the base" } });
    await ok("model_update", { id: THING, attributePatch: { documentation: null } });
    expect("documentation" in (await landsAsShown()).attributes).toBe(false);
  });

  it("lands the first value again after the plan and the base made the same change", async () => {
    await start({ description: "original" });
    await ok("model_update", { id: THING, description: "same text" });
    await baseEdits({ description: "same text" });
    await ok("model_update", { id: THING, description: "original" });
    expect((await landsAsShown()).description).toBe("original");
  });

  it("lands the value a patch brings back, naming the base's it replaces", async () => {
    await start({ description: "original" });
    await ok("model_update", { id: THING, descriptionPatch: [{ append: " and more" }] });
    await baseEdits({ description: "base text" });
    const sent = await ok("model_update", { id: THING, descriptionPatch: [{ oldText: " and more", newText: "" }] });
    expect(sent.resolvedConflicts).toEqual([{ field: "description", base: "base text" }]);
    expect((await landsAsShown()).description).toBe("original");
  });
});

describe("a field the plan never changed (#2732)", () => {
  it("shows and lands the base's newer value, also after the plan writes another field and the base moves again", async () => {
    await start({ description: "original" });
    await baseEdits({ description: "base text", attributePatch: { priority: "low" } });
    expect(await view()).toMatchObject({ description: "base text", attributes: { priority: "low", status: "developing" } });
    // A write to one field takes nothing else from the base for a change of the plan's.
    expect((await ok("model_update", { id: THING, name: "Thing renamed" })).changedFields).toEqual(["name"]);
    await baseEdits({ description: "base text again", attributePatch: { priority: "medium" } });
    expect(await changedInBrief()).toEqual(["attributes.status", "name"]);
    expect(await landsAsShown()).toMatchObject({
      name: "Thing renamed",
      description: "base text again",
      attributes: { priority: "medium", status: "developing" },
    });
  });

  it("is named in the preview and the landing, with the value kept, the plan's and how to land that one", async () => {
    await start({ description: "original" });
    // Set and set back: the plan holds the value it first found, and can't say it was a decision.
    await ok("model_update", { id: THING, description: "plan text" });
    await ok("model_update", { id: THING, description: "original" });
    await baseEdits({ description: "base text" });
    const preview = JSON.stringify(await ok("changeset_commit_preview", { changeset: "plan" }));
    expect(preview).toContain("base text");
    expect(preview).toContain("original");
    expect(preview).toContain("model_update");
    expect((await view()).description).toBe("base text");
    const result = await ok("changeset_commit", { changeset: "plan" });
    expect(result.merged.elements).toEqual([
      {
        element: THING,
        landedFromPlan: ["attributes.status"],
        keptFromBase: ["description"],
        kept: [{ field: "description", base: "base text", plan: "original" }],
      },
    ]);
    expect(result.merged.note).toContain("in a new changeset");
    expect((await landed()).description).toBe("base text");
  });
});

describe("a changeset that depends on another (#2732)", () => {
  it("reads what the one it depends on stages as the base its landing will meet", async () => {
    await start({ description: "original" });
    await ok("model_update", { id: THING, description: "first plan" });
    await ok("changeset_create", { name: "second", description: "Builds on the plan", dependsOn: ["plan"] });
    await ok("model_update", { id: THING, description: "second plan" });
    // Sent again, and another value: neither is an answer to a base edit, for there is none.
    expect((await ok("model_update", { id: THING, description: "second plan" })).status).toBe("unchanged");
    expect((await ok("model_update", { id: THING, description: "second plan, revised" })).resolvedConflicts).toBeUndefined();
    await ok("changeset_commit", { changesets: ["plan", "second"] });
    expect((await landed()).description).toBe("second plan, revised");
  });
});

describe("a changeset an older version staged (#2732)", () => {
  /** Rewrites the plan's staged update of the element on disk, as an older version left it. */
  async function rewrite(edit: (change: any) => void): Promise<void> {
    const storage = new StagedChangesetStorage(rootPath);
    const plan = (await storage.list()).find((c) => c.name === "plan")!;
    edit(plan.changes.find((c) => c.type === "update"));
    await storage.save(plan);
    clearModelCache();
  }

  it("lands as it did, keeping the base's value where the plan holds the one it first found", async () => {
    await start({ description: "original" });
    await rewrite((change) => {
      change.before.source_reference = null;
      change.after.source_reference = null;
    });
    await baseEdits({ description: "base text", sourceFile: "src/base.ts" });
    expect(await landsAsShown()).toMatchObject({ description: "base text", files: ["src/base.ts"], attributes: { status: "developing" } });
  });

  it("lands whole when it records no before, as the view shows it", async () => {
    await start({ description: "original" });
    await rewrite((change) => {
      delete change.before;
    });
    await baseEdits({ attributePatch: { documentation: "from the base" } });
    const result = await landsAsShown();
    expect(result.description).toBe("original");
    expect("documentation" in result.attributes).toBe(false);
  });
});

async function plan() {
  return (await new StagedChangesetStorage(rootPath).list()).find((c) => c.name === "plan")!;
}

async function rewritePlan(edit: (changes: any[]) => void): Promise<void> {
  const staged = await plan();
  edit(staged.changes);
  await new StagedChangesetStorage(rootPath).save(staged);
  clearModelCache();
}

/** Stacks a second update of the element on the plan's, as an older version did. */
async function stackUpdate(seen: Record<string, unknown>, set: Record<string, unknown>): Promise<void> {
  await rewritePlan((changes) => {
    const first = changes.find((c) => c.type === "update");
    const before = structuredClone(first.after);
    Object.assign(before.attributes, seen);
    changes.push({ ...structuredClone(first), before, after: { ...structuredClone(before), ...set }, sequenceNumber: first.sequenceNumber + 1 });
  });
}

describe("updates an older version stacked (#2732)", () => {
  it("land the base's newer value for a field a later one only saw, also after an unrelated update", async () => {
    await start({ description: "original" });
    await stackUpdate({ documentation: "base v1" }, { name: "Renamed" });
    await baseEdits({ attributePatch: { documentation: "base v2" } });

    expect((await view()).attributes.documentation).toBe("base v2");
    await ok("model_update", { id: THING, description: "unrelated" });
    const after = await landsAsShown();
    expect(after).toMatchObject({ name: "Renamed", description: "unrelated", attributes: { documentation: "base v2", status: "developing" } });
  });

  it("read the same as one element and as part of its layer", async () => {
    await start({ description: "original" });
    await stackUpdate({}, { name: "Renamed" });
    await ok("changeset_deactivate");
    const element = await new VirtualProjectionEngine(rootPath).projectElement(await Model.load(rootPath), (await plan()).id!, THING);
    expect(element!.name).toBe("Renamed");
    expect(element!.attributes.status).toBe("developing");
  });
});

describe("an update staged by another tool than model_update (#2732)", () => {
  /** Stages `priority: high`, the value the plan first found, straight on the staging area. */
  async function stageHigh() {
    const model = await Model.load(rootPath);
    const before = (await model.getLayer("product"))!.getElement(THING)!.toJSON() as any;
    const rebased = await new StagingAreaManager(rootPath, model).stageMany((await plan()).id!, [{
      type: "update",
      elementId: THING,
      layerName: "product",
      before,
      after: { ...before, attributes: { ...before.attributes, priority: "high" } },
      timestamp: new Date().toISOString(),
    }]);
    clearModelCache();
    return rebased;
  }

  for (const base of ["low", "medium"]) {
    it(`lands a value set back over the plan's own, with the base at ${base}`, async () => {
      await start({ description: "original" });
      await ok("model_update", { id: THING, attributePatch: { priority: "low" } });
      await baseEdits({ attributePatch: { priority: base } });
      expect(await stageHigh()).toEqual([{ id: THING, field: "attributes.priority", base }]);
      expect((await landsAsShown()).attributes.priority).toBe("high");
    });
  }
});

describe("an element the plan adds and updates (#2732)", () => {
  const thing = { layer: "product", type: "feature", name: "thing", attributes: { priority: "high", status: "planned" } };

  it("shows the base's element when the base gained it first, since the landing skips the add", async () => {
    await ok("changeset_create", { name: "plan", description: "The plan" });
    await ok("model_add", { ...thing, description: "the plan's" });
    await ok("changeset_deactivate");
    await ok("changeset_create", { name: "other", description: "The base moves" });
    await ok("model_add", { ...thing, description: "the base's" });
    await ok("changeset_commit", { changeset: "other" });
    await ok("changeset_activate", { changeset: "plan" });
    expect((await view()).description).toBe("the base's");
    await landsAsShown();
  });

  it("lands an update of an element the plan deletes and adds again", async () => {
    await start({ description: "original" });
    await rewritePlan((changes) => changes.splice(0));
    await ok("model_delete", { id: THING });
    await ok("model_add", { ...thing, description: "recreated" });
    await ok("model_update", { id: THING, description: "recreated, revised" });
    expect((await landsAsShown()).description).toBe("recreated, revised");
  });
});

describe("a staged update whose before is not an element (#2732)", () => {
  it("lands, since it has nothing to merge against", async () => {
    await start({ description: "original" });
    await rewritePlan((changes) => {
      const update = changes.find((c) => c.type === "update");
      update.before = { sourceFile: "src/costs.ts", syncSource: "codebase" };
      update.after.description = "synced";
    });
    expect((await landsAsShown()).description).toBe("synced");
  });
});

describe("what the preview says about a field that stays the base's (#2732)", () => {
  const gap = (otherType: string, predicate: string) => ({ element: THING, direction: "outgoing", predicate, otherType });
  const persona = gap("product.persona", "serves");
  const milestone = gap("product.milestone", "scheduled-for");

  /** Another changeset accepts gaps on the element and lands; the plan is active again afterwards. */
  const baseAccepts = (...gaps: Array<Record<string, unknown>>) =>
    baseGaps("other", async () => {
      for (const accepted of gaps) await ok("gap_accept", { ...accepted, reason: "Not needed" });
    });

  async function baseGaps(name: string, edit: () => Promise<unknown>): Promise<void> {
    await ok("changeset_deactivate");
    await ok("changeset_create", { name, description: "The base moves" });
    await edit();
    await ok("changeset_commit", { changeset: name });
    await ok("changeset_activate", { changeset: "plan" });
  }

  const gapsLanded = async (): Promise<string[]> =>
    ((await (await Model.load(rootPath)).getBaseLayer("product"))!.getElement(THING)!.accepted_gaps ?? []).map((g) => g.other_spec_node_id);

  it("names accepted gaps the base gained, and how they are set", async () => {
    await start({ description: "original" });
    await baseAccepts(persona);
    const preview = await ok("changeset_commit_preview", { changeset: "plan" });
    expect(JSON.stringify(preview)).not.toContain("Drift: none");
    expect(JSON.stringify(preview)).toContain("'accepted_gaps' stays");
    expect(JSON.stringify(preview)).toContain("gap_accept");
    expect(JSON.stringify(preview)).toContain('"drifted":true');
  });

  it("keeps a gap the base accepted when the plan takes its own back", async () => {
    await start({ description: "original" });
    await ok("gap_accept", { ...milestone, reason: "Not planned" });
    await baseAccepts(persona, milestone);
    expect((await ok("gap_reopen", milestone)).remaining).toBe(1);
    await ok("changeset_commit", { changeset: "plan" });
    expect(await gapsLanded()).toEqual(["product.persona"]);
  });

  for (const order of [[persona, milestone], [milestone, persona]]) {
    it(`lands neither of two gaps the plan takes back, ${order.map((g) => g.otherType).join(" first, then ")}`, async () => {
      await start({ description: "original" });
      for (const own of [persona, milestone]) await ok("gap_accept", { ...own, reason: "The plan's" });
      await baseAccepts(milestone);
      for (const own of order) await ok("gap_reopen", own);
      await ok("changeset_commit", { changeset: "plan" });
      expect(await gapsLanded()).toEqual([]);
    });
  }

  it("lands a gap accepted beside one of the base's, and never the base's as its own once the base dropped it", async () => {
    await start({ description: "original" });
    await baseAccepts(persona);
    expect((await ok("gap_accept", { ...milestone, reason: "Not planned" })).resolvedConflicts).toBeUndefined();
    const preview = await ok("changeset_commit_preview", { changeset: "plan" });
    expect(JSON.stringify(preview)).not.toContain("accepted_gaps");

    await baseGaps("third", () => ok("gap_reopen", persona));
    const refused = await call("changeset_commit", { changeset: "plan" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("accepted_gaps");
    // Another gap call puts the plan's own on the base's list as it is now.
    await ok("gap_accept", { ...milestone, reason: "Still not planned" });
    await ok("changeset_commit", { changeset: "plan" });
    expect(await gapsLanded()).toEqual(["product.milestone"]);
  });

  it("says so when another gap call lands a gap again that the base took back", async () => {
    await start({ description: "original" });
    await baseAccepts(persona, milestone);
    await ok("changeset_discard", { changesetId: "plan", confirm: true });
    await ok("changeset_create", { name: "plan", description: "The plan" });
    await ok("gap_accept", { ...persona, reason: "The plan's own reason" });
    await baseGaps("third", () => ok("gap_reopen", persona));
    const answer = await ok("gap_accept", { ...gap("motivation.value", "delivers"), reason: "Not needed" });
    expect(answer.resolvedConflicts).toMatchObject([{ field: "accepted_gaps", base: [{ other_spec_node_id: "product.milestone" }] }]);
  });

  it("a refused reopen is settled the way the refusal says", async () => {
    await start({ description: "original" });
    await ok("gap_accept", { ...persona, reason: "From before" });
    await ok("changeset_commit", { changeset: "plan" });
    await ok("changeset_create", { name: "second", description: "Takes the gap back" });
    await ok("gap_reopen", persona);
    await ok("changeset_deactivate");
    await ok("changeset_create", { name: "other", description: "The base moves" });
    await ok("gap_accept", { ...milestone, reason: "Not needed" });
    await ok("changeset_commit", { changeset: "other" });
    await ok("changeset_activate", { changeset: "second" });
    const refused = await call("changeset_commit", { changeset: "second" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("gap_accept it first, then gap_reopen");
    expect(JSON.stringify(await ok("changeset_brief", { changeset: "second", sections: ["drift"] }))).toContain("gap_accept it first");
    await ok("gap_accept", { ...persona, reason: "Again" });
    await ok("gap_reopen", persona);
    await ok("changeset_commit", { changeset: "second" });
    expect(await gapsLanded()).toEqual(["product.milestone"]);
  });

  it("a refused reopen whose connection the plan adds is settled the way the refusal says", async () => {
    await start({ description: "original" });
    await ok("model_add", { layer: "product", type: "persona", name: "buyer", description: "A buyer", attributes: { category: "primary", proficiency: "novice" } });
    await ok("gap_accept", { ...persona, reason: "From before" });
    await ok("changeset_commit", { changeset: "plan" });
    await ok("changeset_create", { name: "second", description: "Adds the connection" });
    await ok("gap_reopen", persona);
    await ok("relationship_add", { source: THING, predicate: "serves", target: "product.persona.buyer" });
    await ok("changeset_deactivate");
    await ok("changeset_create", { name: "other", description: "The base moves" });
    await ok("gap_accept", { ...milestone, reason: "Not needed" });
    await ok("changeset_commit", { changeset: "other" });
    await ok("changeset_activate", { changeset: "second" });
    expect((await call("changeset_commit", { changeset: "second" })).content[0].text).toContain("changeset_unstage the element's change");
    expect((await call("gap_accept", { ...persona, reason: "Again" })).isError).toBe(true);
    await ok("changeset_unstage", { elementId: THING });
    await ok("gap_reopen", persona);
    await ok("changeset_commit", { changeset: "second" });
    expect(await gapsLanded()).toEqual(["product.milestone"]);
  });

  it("lands the plan taking back a gap the base accepted, and says so", async () => {
    await start({ description: "original" });
    await baseAccepts(persona);
    expect((await ok("gap_reopen", persona)).resolvedConflicts).toMatchObject([{ field: "accepted_gaps" }]);
    await ok("changeset_commit", { changeset: "plan" });
    expect(await gapsLanded()).toEqual([]);
  });

  it("says how to land the plan's source reference, and doing so lands it", async () => {
    await start({ description: "original", sourceFile: "src/a.ts", sourceProvenance: "extracted" });
    await baseEdits({ sourceFile: "src/b.ts", sourceProvenance: "manual" });
    expect(JSON.stringify(await ok("changeset_commit_preview", { changeset: "plan" }))).toContain("sourceProvenance included");
    await ok("model_update", { id: THING, sourceFile: "src/a.ts", sourceProvenance: "extracted" });
    expect((await landsAsShown()).files).toEqual(["src/a.ts"]);
  });
});

describe("renaming an element the base edited (#2732)", () => {
  const WIDGET = "product.feature.widget";

  it("is refused while a field is in conflict, and works once it is settled", async () => {
    await start({ description: "original" });
    await ok("model_update", { id: THING, description: "the plan's" });
    await baseEdits({ description: "the base's" });
    const refused = await call("model_update", { id: THING, newId: WIDGET });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("both changed 'description'");
    expect((await ok("model_update", { id: THING, newId: WIDGET, description: "settled" })).resolvedConflicts).toMatchObject([{ field: "description", base: "the base's" }]);
    await ok("changeset_commit", { changeset: "plan" });
    expect((await Model.load(rootPath)).getElementById(WIDGET)?.description).toBe("settled");
  });

  it("is refused when the call itself sends another value for a field the base changed", async () => {
    await start({ description: "original" });
    await baseEdits({ description: "the base's" });
    const refused = await call("model_update", { id: THING, newId: WIDGET, description: "the plan's" });
    expect(refused.isError).toBe(true);
    expect((await ok("model_show", { id: THING })).element.description).toBe("the plan's");
  });

  it("and back keeps what the base changed in between, and lands the plan's own change", async () => {
    await start({ description: "original" });
    await ok("model_update", { id: THING, newId: WIDGET });
    await baseEdits({ description: "the base's" });
    await ok("model_update", { id: WIDGET, newId: THING });
    const after = await landsAsShown();
    expect(after.description).toBe("the base's");
    expect(after.attributes.status).toBe("developing");
  });

  it("compares with what the changeset it depends on stages", async () => {
    await start({ description: "original" });
    await ok("model_update", { id: THING, description: "the first plan's" });
    await ok("changeset_create", { name: "second", description: "Builds on it", dependsOn: ["plan"] });
    await ok("model_update", { id: THING, description: "the second's" });
    await ok("model_update", { id: THING, newId: WIDGET });
    await ok("changeset_commit", { changesets: ["plan", "second"] });
    const landed = await Model.load(rootPath);
    expect(landed.getElementById(WIDGET)?.description).toBe("the second's");
    expect(landed.getElementById(THING)).toBeUndefined();
  });

  it("is refused when the changeset it depends on changed the same field since", async () => {
    await start({ description: "original" });
    await ok("changeset_create", { name: "second", description: "Builds on it", dependsOn: ["plan"] });
    await ok("model_update", { id: THING, description: "the second's" });
    await ok("changeset_activate", { changeset: "plan" });
    await ok("model_update", { id: THING, description: "the first plan's" });
    await ok("changeset_activate", { changeset: "second" });
    expect((await call("model_update", { id: THING, newId: WIDGET })).isError).toBe(true);
  });

  it("of an element the changeset it depends on adds moves that element", async () => {
    await start({ description: "original" });
    await ok("model_add", { layer: "product", type: "feature", name: "other", attributes: { priority: "high", status: "planned" } });
    await ok("changeset_create", { name: "second", description: "Builds on it", dependsOn: ["plan"] });
    await ok("model_update", { id: "product.feature.other", newId: WIDGET });
    await ok("changeset_commit", { changesets: ["plan", "second"] });
    const landed = await Model.load(rootPath);
    expect(landed.getElementById(WIDGET)).toBeDefined();
    expect(landed.getElementById("product.feature.other")).toBeUndefined();
  });

  it("onto a deleted id and back keeps what the base changed in between", async () => {
    await start({ description: "original" });
    await ok("changeset_deactivate");
    await ok("changeset_create", { name: "more", description: "Another element" });
    await ok("model_add", { layer: "product", type: "feature", name: "other", attributes: { priority: "high", status: "planned" } });
    await ok("changeset_commit", { changeset: "more" });
    await ok("changeset_activate", { changeset: "plan" });
    await ok("model_delete", { id: "product.feature.other" });
    await ok("model_update", { id: THING, newId: "product.feature.other" });
    await baseEdits({ description: "the base's" });
    await ok("model_update", { id: "product.feature.other", newId: THING });
    expect((await landsAsShown()).description).toBe("the base's");
  });
});

describe("an element that takes a deleted element's id (#2771)", () => {
  const OTHER = "product.feature.other";

  async function takeId(): Promise<void> {
    await ok("model_delete", { id: THING });
    await ok("model_update", { id: OTHER, newId: THING });
  }

  /** The base holds `thing` and `other` with one description; the plan deletes `thing`. */
  async function deleteThing(sameMoment = false): Promise<void> {
    await start({ description: "shared" });
    await ok("changeset_deactivate");
    await ok("changeset_create", { name: "more", description: "Another element" });
    await ok("model_add", { layer: "product", type: "feature", name: "other", description: "shared", attributes: { priority: "high", status: "planned" } });
    await ok("changeset_commit", { changeset: "more" });
    if (sameMoment) {
      const model = await Model.load(rootPath);
      const layer = (await model.getBaseLayer("product"))!;
      const other = layer.getElement(OTHER)!;
      other.metadata = { ...other.metadata, created_at: layer.getElement(THING)!.metadata!.created_at };
      layer.updateElement(other);
      await model.saveLayer("product");
      clearModelCache();
    }
    await ok("changeset_activate", { changeset: "plan" });
    await ok("model_delete", { id: THING });
  }

  it("keeps its own values over the base's later edit to the deleted one", async () => {
    await deleteThing();
    await baseEdits({ description: "the base's" });
    const taken = await ok("model_update", { id: OTHER, newId: THING });
    expect(taken.restored).toBe(true);
    expect(taken.warnings).toBeUndefined();
    expect((await view()).description).toBe("shared");
    expect((await refusedUntilStagedAgain("the base's", takeId)).description).toBe("shared");
  });

  it("does so when the call or the plan also edits it", async () => {
    await deleteThing();
    await baseEdits({ description: "the base's" });
    await ok("model_update", { id: OTHER, attributePatch: { status: "developing" } });
    await ok("model_update", { id: OTHER, name: "Thing", newId: THING });
    const expected = { name: "Thing", description: "shared", attributes: { status: "developing" } };
    expect(await view()).toMatchObject(expected);
    const after = await refusedUntilStagedAgain("the base's", async () => {
      await ok("model_delete", { id: THING });
      await ok("model_update", { id: OTHER, name: "Thing", attributePatch: { status: "developing" }, newId: THING });
    });
    expect(after).toMatchObject(expected);
  });

  it("does so when the two were created at the same moment and the plan leaves the other as it is", async () => {
    await deleteThing(true);
    await baseEdits({ description: "the base's" });
    await ok("model_update", { id: OTHER, newId: THING });
    expect((await refusedUntilStagedAgain("the base's", takeId)).description).toBe("shared");
  });

  it("says which values are the base's when an older version staged the element and nothing tells the two apart", async () => {
    await deleteThing(true);
    await baseEdits({ description: "the base's" });
    await ok("model_update", { id: OTHER, newId: "product.feature.third" });
    await rewritePlan((changes) => changes.forEach((change) => delete change.madeOn));
    await ok("model_update", { id: "product.feature.third", attributePatch: { status: "developing" } });
    const taken = await ok("model_update", { id: "product.feature.third", newId: THING });
    expect(taken.warnings.join("\n")).toMatch(/takes the base's value of .*description/);
    await ok("model_update", { id: THING, description: "shared" });
    expect((await landsAsShown()).description).toBe("shared");
  });

  it("a rename undone keeps the base's edit and names it", async () => {
    await start({ description: "original" });
    await ok("model_update", { id: THING, newId: "product.feature.widget" });
    await baseEdits({ description: "the base's" });
    const back = await ok("model_update", { id: "product.feature.widget", newId: THING });
    expect(back.warnings.join("\n")).toContain("takes the base's value of description");
    expect((await landsAsShown()).description).toBe("the base's");
  });

  it.each([
    ["as it was", undefined],
    ["edited in between", { status: "deprecated" }],
  ])("and gives it back, %s, keeps the base's edit", async (_, edit) => {
    await deleteThing();
    await ok("changeset_unstage", { elementId: THING });
    await ok("model_delete", { id: OTHER });
    await ok("model_update", { id: THING, newId: OTHER });
    if (edit) await ok("model_update", { id: OTHER, attributePatch: edit });
    await baseEdits({ description: "the base's" });
    await ok("model_update", { id: OTHER, newId: THING });
    expect((await landsAsShown()).description).toBe("the base's");
  });

  it("moved on and back to its own id keeps the base's edit to it", async () => {
    await deleteThing();
    await ok("model_update", { id: OTHER, newId: THING });
    await ok("changeset_deactivate");
    await ok("changeset_create", { name: "edits", description: "The base moves" });
    await ok("model_update", { id: OTHER, description: "the base's" });
    await ok("changeset_commit", { changeset: "edits" });
    await ok("changeset_activate", { changeset: "plan" });
    await ok("model_update", { id: THING, newId: "product.feature.third" });
    await ok("model_update", { id: "product.feature.third", newId: OTHER });
    await ok("changeset_commit", { changeset: "plan" });
    expect((await Model.load(rootPath)).getElementById(OTHER)?.description).toBe("the base's");
  });

  it("moved on and onto the taken id again keeps its own values", async () => {
    await deleteThing();
    await ok("model_update", { id: OTHER, newId: THING });
    await ok("model_update", { id: THING, newId: "product.feature.third" });
    await baseEdits({ description: "the base's" });
    const taken = await ok("model_update", { id: "product.feature.third", newId: THING });
    expect(taken.warnings).toBeUndefined();
    expect((await refusedUntilStagedAgain("the base's", takeId)).description).toBe("shared");
  });
});

describe("a base edit made after another element took a deleted element's id (#2775)", () => {
  const OTHER = "product.feature.other";
  const THIRD = "product.feature.third";
  const FRESH = "product.feature.fresh";
  const attributes = { priority: "high", status: "planned" };

  /** The base holds `thing` and `other`, made in one call as an extraction makes them, so with one creation time. */
  async function twins(other: Record<string, unknown> = {}): Promise<void> {
    await ok("changeset_create", { name: "base", description: "Two elements" });
    await ok("model_add", {
      elements: [
        { layer: "product", type: "feature", name: "thing", description: "shared", attributes },
        { layer: "product", type: "feature", name: "other", description: "shared", attributes, ...other },
      ],
    });
    await ok("changeset_commit", { changeset: "base" });
    const layer = (await (await Model.load(rootPath)).getBaseLayer("product"))!;
    const model = await Model.load(rootPath);
    const target = (await model.getBaseLayer("product"))!;
    const element = target.getElement(OTHER)!;
    element.metadata = { ...element.metadata, created_at: layer.getElement(THING)!.metadata!.created_at };
    target.updateElement(element);
    await model.saveLayer("product");
    clearModelCache();
    await ok("changeset_create", { name: "plan", description: "The plan" });
  }

  async function takeId(): Promise<void> {
    await ok("model_delete", { id: THING });
    await ok("model_update", { id: OTHER, newId: THING });
  }

  const rename = (id: string, newId: string) => ok("model_update", { id, newId });

  async function swap(): Promise<void> {
    await rename(THING, THIRD);
    await rename(OTHER, THING);
    await rename(THIRD, OTHER);
  }

  async function baseEditsBoth(): Promise<void> {
    await ok("changeset_deactivate");
    await ok("changeset_create", { name: "edits", description: "The base moves" });
    await ok("model_update", { updates: [{ id: THING, description: "thing, edited" }, { id: OTHER, description: "other, edited" }] });
    await ok("changeset_commit", { changeset: "edits" });
    await ok("changeset_activate", { changeset: "plan" });
  }

  /** The base moves, in a changeset of its own, while the plan is staged. */
  async function inBase(name: string, edits: () => Promise<unknown>, then = "plan"): Promise<void> {
    await ok("changeset_deactivate");
    await ok("changeset_create", { name, description: "The base moves" });
    await edits();
    if ((await call("changeset_show", { changeset: name })).content[0].text.includes('"status": "staged"')) await ok("changeset_commit", { changeset: name });
    await ok("changeset_activate", { changeset: then });
  }

  const descriptions = async () => {
    const model = await Model.load(rootPath);
    return [THING, OTHER].map((id) => model.getElementById(id)?.description);
  };

  it("does not land on the element that took it, nor go with the one replaced: the landing is refused", async () => {
    await twins();
    await takeId();
    await baseEdits({ description: "the base's" });
    expect((await view()).description).toBe("shared");
    const preview = await call("changeset_commit_preview", { changeset: "plan", onConflict: "keep-base" });
    expect(JSON.stringify(preview)).toContain("and the base has edited");
    expect(JSON.stringify(preview)).toContain("the base's");
    expect((await refusedUntilStagedAgain("the base's", takeId)).description).toBe("shared");
  });

  it("leaves none of its fields on the element that takes the id, staged again", async () => {
    await twins({ description: "other's own" });
    await takeId();
    await baseEdits({ description: "the base's", sourceFile: "src/base.ts", attributePatch: { documentation: "new" } });
    const after = await refusedUntilStagedAgain("src/base.ts", takeId);
    expect(after).toMatchObject({ description: "other's own", files: [], attributes });
    expect("documentation" in after.attributes).toBe(false);
  });

  it("stays off it once the plan edits the element again", async () => {
    await twins();
    await takeId();
    await baseEdits({ description: "the base's" });
    await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
    await ok("model_update", { id: THING, name: "Renamed" });
    expect(await view()).toMatchObject({ name: "Renamed", description: "shared", attributes: { status: "developing" } });
    await refusedUntilStagedAgain("the base's", takeId);
  });

  it("refuses a swap that would lose it, and goes with its own element once the swap is staged again", async () => {
    await twins();
    await swap();
    await baseEditsBoth();
    for (const onConflict of ["refuse", "keep-base"]) {
      const refused = await call("changeset_commit", { changeset: "plan", onConflict });
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain('the plan moves \\"thing\\" (product.feature.thing) to product.feature.other, and the base has edited it since');
      expect(refused.content[0].text).toContain("other, edited");
    }
    expect(await descriptions()).toEqual(["thing, edited", "other, edited"]);
    const { drift } = await ok("changeset_brief", { changeset: "plan", sections: ["drift"] });
    expect(drift.overlapping.elements.map((e: any) => [e.id, !!e.merge.unclear]).sort()).toEqual([[OTHER, true], [THING, true]]);
    await ok("changeset_unstage", { changeset: "plan", ids: [THING, OTHER] });
    await swap();
    await ok("changeset_commit", { changeset: "plan" });
    expect(await descriptions()).toEqual(["other, edited", "thing, edited"]);
  });

  it("refuses a rename to a free id that would lose it, and goes along once the rename is staged again", async () => {
    await twins();
    await rename(THING, THIRD);
    await baseEdits({ description: "the base's" });
    const refused = await call("changeset_commit", { changeset: "plan" });
    expect(refused.content[0].text).toContain('the plan moves \\"thing\\" (product.feature.thing) to product.feature.third, and the base has edited it since');
    await rename(THIRD, THING);
    await rename(THING, THIRD);
    await ok("changeset_commit", { changeset: "plan" });
    expect((await Model.load(rootPath)).getElementById(THIRD)).toMatchObject({ name: "thing", description: "the base's" });
  });

  it.each([
    ["edit", () => ok("model_update", { id: THING, attributePatch: { status: "developing" } })],
    ["delete", () => ok("model_delete", { id: THING })],
  ])("refuses the plan's %s of an element whose id the base gave to another", async (_, change) => {
    await twins();
    await change();
    await inBase("edits", takeId);
    const refused = await call("changeset_commit", { changeset: "plan", onConflict: "keep-base" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('and the base now has \\"other\\" there');
    expect(await landed()).toMatchObject({ name: "other", attributes });
  });

  it.each([
    ["edit", () => ok("model_update", { id: THING, attributePatch: { status: "developing" } })],
    ["delete", () => ok("model_delete", { id: THING })],
  ])("refuses the plan's %s of an element whose id and name the base gave to another", async (_, change) => {
    await twins({ description: "other's own" });
    await change();
    await inBase("edits", async () => {
      await takeId();
      await ok("model_update", { id: THING, name: "thing" });
    });
    const refused = await call("changeset_commit", { changeset: "plan", onConflict: "keep-base" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("and the base now has another element of that name there");
    expect(await landed()).toMatchObject({ name: "thing", description: "other's own", attributes });
  });

  it("refuses a rename to an id the base gave to a new element, which would leave neither", async () => {
    await twins();
    await rename(OTHER, THIRD);
    await inBase("edits", () => ok("model_add", { layer: "product", type: "feature", name: "third", description: "new", attributes }));
    const refused = await call("changeset_commit", { changeset: "plan" });
    expect(refused.content[0].text).toContain('the plan moves \\"other\\" (product.feature.other) here, and the base has \\"third\\" here');
    expect(await descriptions()).toEqual(["shared", "shared"]);
  });

  it("refuses a move of an element the base made again with other values", async () => {
    await twins();
    await takeId();
    await inBase("gone", () => ok("model_delete", { id: OTHER }));
    await inBase("anew", () => ok("model_add", { layer: "product", type: "feature", name: "other", description: "a new one", attributes }));
    const refused = await call("changeset_commit", { changeset: "plan" });
    expect(refused.content[0].text).toContain('the plan moves \\"other\\" (product.feature.other) to product.feature.thing, and the base has edited it since');
    expect(await descriptions()).toEqual(["shared", "a new one"]);
  });

  describe("beside a part of the plan", () => {
    const moves: Array<[string, () => Promise<unknown>, string[]]> = [
      ["a swap", swap, [THING, OTHER]],
      ["a taken id", takeId, [THING, OTHER]],
      ["a rename to a free id", () => rename(OTHER, THIRD), [OTHER, THIRD]],
    ];
    const halves = moves.flatMap(([name, move, ids]) => ids.map((id) => [name, id, move, ids] as const));

    it.each(halves)("is not lost to one half of %s, landed alone (%s)", async (_, id, move, ids) => {
      await twins();
      await move();
      await baseEditsBoth();
      const refused = await call("changeset_commit", { changeset: "plan", ids: [id] });
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain(`${ids.find((other) => other !== id)} is not in the part`);
      for (const rest of [{}, { ids: [...ids] }, { ids: [id], crossing: "include" }]) {
        const whole = await call("changeset_commit", { changeset: "plan", onConflict: "keep-base", ...rest });
        expect(whole.isError).toBe(true);
        expect(whole.content[0].text).toContain("and the base has edited it since");
      }
      expect(await descriptions()).toEqual(["thing, edited", "other, edited"]);
    });

    it.each(halves)("both halves of %s land with crossing: include (%s)", async (_, id, move, ids) => {
      await twins({ description: "other's own" });
      await move();
      const { partOf } = await ok("changeset_commit", { changeset: "plan", ids: [id], crossing: "include" });
      expect(partOf.part.elements.sort()).toEqual([...ids].sort());
      expect(partOf.part.includedBecause[0].because[0]).toContain("both halves land together");
      const names = (await (await Model.load(rootPath)).getBaseLayer("product"))!.listElements().map((e) => `${e.name}: ${e.description}`);
      expect(names).toContain("other: other's own");
      expect(new Set(names).size).toBe(names.length);
    });
  });

  it("lands the plan's edit of an element the base made again under the same name", async () => {
    await twins();
    await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
    await inBase("edits", async () => {
      await ok("model_delete", { id: THING });
      await ok("changeset_commit", { changeset: "edits" });
      await ok("changeset_create", { name: "anew", description: "Another thing" });
      await ok("model_add", { layer: "product", type: "feature", name: "thing", description: "a new one", attributes });
      await ok("changeset_commit", { changeset: "anew" });
    });
    expect(await landsAsShown()).toMatchObject({ description: "a new one", attributes: { status: "developing" } });
  });

  it("stays off an element that reads just like the one it replaced", async () => {
    await twins({ name: "other" });
    await ok("model_update", { id: OTHER, name: "thing" });
    await ok("changeset_commit", { changeset: "plan" });
    await ok("changeset_create", { name: "second", description: "Takes the id" });
    await takeId();
    await inBase("edits", () => ok("model_update", { id: THING, description: "the base's" }), "second");
    const refused = await call("changeset_commit", { changeset: "second", onConflict: "keep-base" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain(`'description': the base has \\"the base's\\", the plan \\"shared\\"`);
    expect((await landed()).description).toBe("the base's");
  });

  it("is named without the plan's own edits, when the plan had edited the element before deleting it", async () => {
    await twins();
    await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
    await takeId();
    await baseEdits({ description: "the base's" });
    const { drift } = await ok("changeset_brief", { changeset: "plan", sections: ["drift"] });
    expect(drift.overlapping.elements.find((e: any) => e.id === THING).merge.conflicts).toEqual(["description"]);
    await refusedUntilStagedAgain("the base's", takeId);
  });

  it("goes with the element, as ever, when the plan deletes it and gives its id to none", async () => {
    await twins();
    await ok("model_delete", { id: THING });
    await baseEdits({ description: "the base's" });
    await ok("changeset_commit", { changeset: "plan" });
    expect(await descriptions()).toEqual([undefined, "shared"]);
  });

  it("stays off the element once it is deleted and the id taken again", async () => {
    await twins();
    await rename(THING, THIRD);
    await rename(OTHER, THING);
    await baseEdits({ description: "the base's" });
    await ok("model_delete", { id: THING });
    await rename(THIRD, THING);
    const { changes } = await plan();
    expect(changes.filter((c: any) => c.elementId === THING)).toEqual([]);
    expect((await landsAsShown()).description).toBe("the base's");
  });

  it("names a link the base gave the replaced element, which stays on the one that took its id", async () => {
    await twins();
    await takeId();
    await ok("changeset_deactivate");
    await ok("changeset_create", { name: "links", description: "The base links it" });
    await ok("model_add", { layer: "product", type: "persona", name: "Buyer", attributes: { category: "primary", proficiency: "novice" } });
    await ok("relationship_add", { source: THING, predicate: "serves", target: "product.persona.buyer" });
    await ok("changeset_commit", { changeset: "links" });
    await ok("changeset_activate", { changeset: "plan" });
    const { drift } = await ok("changeset_brief", { changeset: "plan", sections: ["drift"] });
    expect(drift.overlapping.elements).toMatchObject([{ id: THING, reason: "linked-in-base" }]);
    expect(JSON.stringify(drift.overlapping)).toContain("gave its id to another");
  });

  it("names a link the base gave the replaced element beside its edit to it", async () => {
    await twins();
    await takeId();
    await baseEdits({ description: "the base's" });
    await ok("changeset_deactivate");
    await ok("changeset_create", { name: "links", description: "The base links it" });
    await ok("model_add", { layer: "product", type: "persona", name: "Buyer", attributes: { category: "primary", proficiency: "novice" } });
    await ok("relationship_add", { source: THING, predicate: "serves", target: "product.persona.buyer" });
    await ok("changeset_commit", { changeset: "links" });
    await ok("changeset_activate", { changeset: "plan" });
    const { drift } = await ok("changeset_brief", { changeset: "plan", sections: ["drift"] });
    const said = JSON.stringify(drift.overlapping);
    expect(said).toContain("so it is refused");
    expect(said).toContain(`${THING} --serves--> product.persona.buyer`);
  });

  it("lands with no source reference when the element that took the id has none", async () => {
    await twins();
    await baseEdits({ sourceFile: "src/thing.ts" });
    await takeId();
    expect((await plan()).changes.find((c: any) => c.type === "update").after).toHaveProperty("source_reference", null);
    expect((await landsAsShown()).files).toEqual([]);
  });

  it("is refused when the base has a third element at the id, and lands with its links once staged again", async () => {
    await twins({ description: "other's" });
    await ok("changeset_deactivate");
    await ok("model_add", { layer: "product", type: "persona", name: "Buyer", attributes: { category: "primary", proficiency: "novice" } });
    await ok("relationship_add", { source: OTHER, predicate: "serves", target: "product.persona.buyer" });
    await ok("changeset_activate", { changeset: "plan" });
    await takeId();
    await inBase("edits", async () => {
      await ok("model_delete", { id: THING });
      await ok("changeset_commit", { changeset: "edits" });
      await ok("changeset_create", { name: "anew", description: "Another thing" });
      await ok("model_add", { layer: "product", type: "feature", name: "thing", description: "a new one", attributes });
      await ok("changeset_commit", { changeset: "anew" });
    });
    for (const onConflict of ["refuse", "keep-base"]) {
      const refused = await call("changeset_commit", { changeset: "plan", onConflict });
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain('the plan replaces \\"thing\\" (product.feature.thing) with \\"other\\" (product.feature.other)');
      expect(refused.content[0].text).toContain("each relationship change on either id");
      expect(refused.content[0].text).not.toContain("To keep the base's value");
    }
    const { drift } = await ok("changeset_brief", { changeset: "plan", sections: ["drift"] });
    expect(JSON.stringify(drift.overlapping)).toContain("so it is refused");
    await ok("changeset_unstage", { changeset: "plan", ids: [THING, OTHER] });
    const links = (await plan()).changes.map((c) => (c.after ?? c.before) as Record<string, string>);
    expect(links.length).toBeGreaterThan(0);
    await ok("changeset_unstage", { changeset: "plan", changes: links.map(({ source, predicate, target }) => ({ source, predicate, target })) });
    expect((await plan()).changes).toEqual([]);
    await takeId();
    await ok("changeset_commit", { changeset: "plan" });
    expect((await landed()).description).toBe("other's");
    expect((await Model.load(rootPath)).relationships.getAll().map((r) => `${r.source} ${r.target}`)).toEqual([`${THING} product.persona.buyer`]);
  });

  it("is refused too when it leaves the element with values of the one that took the id", async () => {
    // Neither has a description once the base clears its own.
    await twins({ description: undefined });
    await takeId();
    await baseEdits({ name: "Thing 2", description: "", attributePatch: { priority: "low" } });
    expect(await refusedUntilStagedAgain("Thing 2", takeId)).toMatchObject({ name: "other", attributes });
  });

  it("stands on the element that takes the id only when it is sent there, once staged again", async () => {
    await twins();
    await takeId();
    await baseEdits({ description: "the base's" });
    await ok("model_update", { id: THING, description: "the base's" });
    const after = await refusedUntilStagedAgain("the base's", async () => {
      await takeId();
      await ok("model_update", { id: THING, description: "the base's" });
    });
    expect(after).toMatchObject({ name: "other", description: "the base's" });
  });

  describe("once a slice of the plan has landed the element that takes the id", () => {
    async function sliceLands(set: Record<string, unknown> = {}): Promise<void> {
      await twins();
      await takeId();
      await ok("model_update", { id: THING, attributePatch: { status: "developing" }, ...set });
      await inBase("slice", async () => {
        await takeId();
        await ok("model_update", { id: THING, description: "the slice's" });
      });
    }

    it("is an edit of that element: refused, or kept when asked to", async () => {
      await sliceLands({ description: "the plan's" });
      const refused = await call("changeset_commit", { changeset: "plan" });
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain("'description' was changed by the plan and by the base");
      await ok("changeset_commit", { changeset: "plan", onConflict: "keep-base" });
      expect(await landed()).toMatchObject({ name: "other", description: "the slice's", attributes: { status: "developing" } });
    });

    it("is settled by sending the field again", async () => {
      await sliceLands({ description: "the plan's" });
      const sent = await ok("model_update", { id: THING, description: "the plan's" });
      expect(JSON.stringify(sent)).toContain("resolvedConflicts");
      expect((await landsAsShown()).description).toBe("the plan's");
    });

    it("stays when the plan did not change the field, also at a value the replaced element had", async () => {
      await sliceLands();
      await inBase("named", () => ok("model_update", { id: THING, name: "thing" }));
      expect(await landsAsShown()).toMatchObject({ name: "thing", description: "the slice's", attributes: { status: "developing" } });
    });

    it("stays when the plan edits the element again", async () => {
      await sliceLands();
      await ok("model_update", { id: THING, attributePatch: { priority: "low" } });
      expect(await landsAsShown()).toMatchObject({ name: "other", description: "the slice's", attributes: { status: "developing", priority: "low" } });
    });

    it.each([
      ["only the element is landed", () => ok("changeset_commit", { changeset: "plan", ids: [THING] })],
      ["the other element's delete is unstaged", async () => {
        await ok("changeset_unstage", { changeset: "plan", ids: [OTHER] });
        await ok("changeset_commit", { changeset: "plan" });
      }],
    ])("stays, at the value the replaced element had, when %s", async (_, land) => {
      await twins({ description: "other's" });
      await takeId();
      await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
      await inBase("slice", takeId);
      await inBase("edits", () => ok("model_update", { id: THING, description: "shared" }));
      await land();
      expect(await landed()).toMatchObject({ name: "other", description: "shared", attributes: { status: "developing" } });
    });

    it("stays when the plan renames the swapped element beside it on, at the value the replaced one had", async () => {
      await twins({ description: "other's" });
      await swap();
      await inBase("slice", swap);
      await inBase("edits", () => ok("model_update", { id: OTHER, description: "other's" }));
      await rename(THING, THIRD);
      await ok("changeset_commit", { changeset: "plan" });
      expect(await descriptions()).toEqual([undefined, "other's"]);
      expect((await Model.load(rootPath)).getElementById(OTHER)?.name).toBe("thing");
    });

    it("is not reported when the slice landed the element just as the plan found it", async () => {
      await twins({ description: "other's" });
      await takeId();
      await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
      await inBase("slice", takeId);
      const { drift } = await ok("changeset_brief", { changeset: "plan", sections: ["drift"] });
      expect(drift.overlapping.elements.map((e: any) => [e.id, e.reason])).toEqual([[OTHER, "already-removed"]]);
    });

    it.each([
      ["a write", async () => ok("model_update", { id: THING, attributePatch: { priority: "low" } }), true],
      ["a landing that kept the base's values", async () => ok("changeset_commit", { changeset: "plan", onConflict: "keep-base" }), false],
    ])("never edits the other element when the base loses the slice after %s", async (_, write, lands) => {
      await twins({ description: "other's" });
      await takeId();
      await ok("model_update", { id: THING, description: "the plan's", attributePatch: { status: "developing" } });
      const [model, saved] = [join(rootPath, "documentation-robotics", "model"), join(rootPath, "saved")];
      await cp(model, saved, { recursive: true });
      await inBase("slice", async () => {
        await takeId();
        await ok("model_update", { id: THING, description: "the slice's" });
      });
      await write();
      await rm(model, { recursive: true });
      await cp(saved, model, { recursive: true });
      clearModelCache();
      const refused = await call("changeset_commit", { changeset: "plan", reland: true });
      expect(!refused.isError).toBe(lands);
      if (lands) {
        expect(await landed()).toMatchObject({ name: "other", attributes: { priority: "low", status: "developing" } });
        expect((await Model.load(rootPath)).getElementById(OTHER)).toBeUndefined();
        return;
      }
      // The plan recorded the slice's description as the element's own, and the base has another now.
      expect(refused.content[0].text).toContain('the plan moves \\"other\\" (product.feature.other) to product.feature.thing, and the base has edited it since');
      expect(await landed()).toMatchObject({ name: "thing", attributes });
    });

    it("lets the plan give the id to a third element", async () => {
      await twins();
      await inBase("third", () => ok("model_add", { layer: "product", type: "feature", name: "third", description: "third's", attributes }));
      await takeId();
      await inBase("slice", takeId);
      await rename(THING, "product.feature.spare");
      await rename(THIRD, THING);
      expect(await landsAsShown()).toMatchObject({ name: "third", description: "third's" });
      expect((await Model.load(rootPath)).getElementById("product.feature.spare")?.name).toBe("other");
    });

    it("stays when the plan had edited the element beside an edit of the base's, before it took the id", async () => {
      await twins();
      await ok("model_update", { id: OTHER, attributePatch: { status: "developing" } });
      await inBase("before", () => ok("model_update", { id: OTHER, description: "the base's" }));
      await takeId();
      await inBase("slice", takeId);
      await inBase("after", () => ok("model_update", { id: THING, description: "the base's second" }));
      expect(await landsAsShown()).toMatchObject({ name: "other", description: "the base's second", attributes: { status: "developing" } });
    });

    it("lets the plan replace the element that took it", async () => {
      await twins();
      await inBase("third", () => ok("model_add", { layer: "product", type: "feature", name: "third", description: "third's", attributes }));
      await takeId();
      await inBase("slice", takeId);
      await ok("model_delete", { id: THING });
      await rename(THIRD, THING);
      expect(await landsAsShown()).toMatchObject({ name: "third", description: "third's" });
    });

    it("keeps the source reference the slice gave it beside one the plan adopts", async () => {
      await mkdir(join(rootPath, "src"), { recursive: true });
      for (const file of ["slice", "plan"]) await writeFile(join(rootPath, "src", `${file}.ts`), "export const a = 1;\n");
      await twins();
      await takeId();
      await inBase("slice", async () => {
        await takeId();
        await ok("model_update", { id: THING, sourceFile: "src/slice.ts" });
      });
      await ok("changeset_adopt_source_references", { changeset: "plan", references: [{ id: THING, sourceFile: "src/plan.ts" }] });
      expect((await landsAsShown()).files).toEqual(["src/slice.ts", "src/plan.ts"]);
    });

    it("is refused, naming both elements, when the slice was landed under the replaced one's stored id", async () => {
      await twins({ description: "other's" });
      const replaced = (await Model.load(rootPath)).getElementById(THING)!.id;
      await takeId();
      await inBase("slice", takeId);
      // As a version that didn't move stored ids landed it.
      const model = await Model.load(rootPath);
      const layer = (await model.getBaseLayer("product"))!;
      layer.settleStoredIds(new Map([[THING, [replaced]]]));
      await model.saveLayer("product");
      clearModelCache();
      await inBase("edits", () => ok("model_update", { id: THING, description: "the base's" }));
      for (const onConflict of ["refuse", "keep-base"]) {
        const refused = await call("changeset_commit", { changeset: "plan", onConflict });
        expect(refused.isError).toBe(true);
        expect(refused.content[0].text).toContain('replaces \\"thing\\" (product.feature.thing) with \\"other\\" (product.feature.other)');
      }
      expect((await landed()).description).toBe("the base's");
    });

    it("lands a swap undone, each edit on its own element", async () => {
      await twins({ description: "other's" });
      await swap();
      await ok("model_update", { id: OTHER, attributePatch: { status: "developing" } });
      await inBase("slice", swap);
      await inBase("edits", () => ok("model_update", { id: OTHER, attributePatch: { priority: "low" } }));
      await swap();
      expect(await landsAsShown()).toMatchObject({ name: "thing", description: "shared", attributes: { status: "developing", priority: "low" } });
      expect((await Model.load(rootPath)).getElementById(OTHER)).toMatchObject({ name: "other", description: "other's", attributes });
    });
  });

  it("leaves each element its own stored id, in the model and for a changeset that depends on the plan", async () => {
    await twins();
    const ids = async () => {
      const model = await Model.load(rootPath);
      return [THING, OTHER].map((id) => model.getElementById(id)!.id);
    };
    await ok("changeset_deactivate");
    const [thing, other] = await ids();
    await ok("changeset_activate", { changeset: "plan" });
    await swap();
    await ok("changeset_create", { name: "next", description: "Swaps them back", dependsOn: ["plan"] });
    await swap();
    await ok("changeset_commit", { changeset: "plan" });
    expect(await ids()).toEqual([other, thing]);
    await ok("changeset_commit", { changeset: "next" });
    expect(await ids()).toEqual([thing, other]);
    expect((await landed()).name).toBe("thing");
  });

  it("is one to the element that took the id when it was the plan's own, landed again", async () => {
    await twins();
    await ok("model_add", { layer: "product", type: "feature", name: "third", description: "third's", attributes });
    await ok("model_delete", { id: THING });
    await rename(THIRD, THING);
    await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
    await ok("changeset_commit", { changeset: "plan" });
    await ok("changeset_create", { name: "later", description: "Edits what landed" });
    await ok("model_update", { id: THING, description: "shared", attributePatch: { status: "planned" } });
    await ok("changeset_commit", { changeset: "later" });
    await ok("changeset_commit", { changeset: "plan", reland: true });
    expect(await landed()).toMatchObject({ name: "third", description: "shared", attributes: { status: "developing" } });
  });

  it("knows the element that took the id where the model still holds it under its old one too", async () => {
    await twins();
    await ok("changeset_deactivate");
    await ok("model_add", { layer: "product", type: "feature", name: "third", description: "third's", attributes });
    await ok("changeset_activate", { changeset: "plan" });
    await takeId();
    await ok("changeset_unstage", { changeset: "plan", ids: [OTHER] });
    await ok("changeset_create", { name: "next", description: "Gives the id to a third", dependsOn: ["plan"] });
    await ok("model_delete", { id: THING });
    await rename(THIRD, THING);
    await ok("changeset_commit", { changeset: "plan" });
    const model = await Model.load(rootPath);
    expect(model.getElementById(THING)!.id).not.toBe(model.getElementById(OTHER)!.id);
    await ok("changeset_commit", { changeset: "next" });
    expect(await landed()).toMatchObject({ name: "third", description: "third's" });
  });

  it.each([["one takes the id", () => takeId(), [THING]], ["the two are swapped", () => swap(), [THING, OTHER]]])(
    "leaves the relationships that name an element by its stored id on its path, when %s",
    async (_, change, linked) => {
      await twins();
      await ok("changeset_deactivate");
      await ok("model_add", { layer: "product", type: "persona", name: "Buyer", attributes: { category: "primary", proficiency: "novice" } });
      const model = await Model.load(rootPath);
      for (const id of [THING, OTHER]) {
        model.relationships.add({ source: model.getElementById(id)!.id, predicate: "serves", target: "product.persona.buyer", layer: "product", category: "structural" });
      }
      await model.saveRelationships();
      clearModelCache();
      await ok("changeset_activate", { changeset: "plan" });
      await change();
      await ok("changeset_commit", { changeset: "plan" });
      expect((await Model.load(rootPath)).relationships.getAll().map((r) => r.source).sort()).toEqual([...linked].sort());
    }
  );

  it("each stay on their own element round a cycle of three", async () => {
    await twins();
    await ok("changeset_deactivate");
    await ok("model_add", { layer: "product", type: "feature", name: "third", description: "shared", attributes });
    await ok("changeset_activate", { changeset: "plan" });
    const [spare, ids] = ["product.feature.spare", [THING, OTHER, THIRD]];
    await rename(THING, spare);
    await rename(OTHER, THING);
    await rename(THIRD, OTHER);
    await rename(spare, THIRD);
    await ok("changeset_deactivate");
    await ok("model_update", { updates: ids.map((id) => ({ id, description: `${id}, edited` })) });
    await ok("changeset_activate", { changeset: "plan" });
    const refused = await call("changeset_commit", { changeset: "plan" });
    expect(refused.isError).toBe(true);
    for (const id of ids) expect(refused.content[0].text).toContain(`${id}, edited`);
    const model = await Model.load(rootPath);
    expect(ids.map((id) => model.getElementById(id)?.description)).toEqual(ids.map((id) => `${id}, edited`));
  });

  it("is still one to the element that took the id when the plan is landed again", async () => {
    await twins();
    await takeId();
    await ok("model_update", { id: THING, description: "the plan's", attributePatch: { status: "developing" } });
    await ok("changeset_commit", { changeset: "plan" });
    await ok("changeset_create", { name: "later", description: "Edits the element that took the id" });
    await ok("model_update", { id: THING, description: "later", attributePatch: { status: "planned" } });
    await ok("changeset_commit", { changeset: "later" });
    const again = await call("changeset_commit", { changeset: "plan", reland: true });
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain("'description' was changed by the plan and by the base");
    expect((await landed()).description).toBe("later");
  });

  it("is refused when a landing the base lost is landed again", async () => {
    await twins();
    const before = await (await Model.load(rootPath)).getBaseLayer("product");
    const [thing, other] = [THING, OTHER].map((id) => before!.getElement(id)!);
    await takeId();
    await ok("changeset_commit", { changeset: "plan" });
    const model = await Model.load(rootPath);
    const layer = (await model.getBaseLayer("product"))!;
    thing.description = "the base's";
    layer.updateElement(thing);
    layer.settleStoredIds(new Map([[THING, [thing.id]]]));
    layer.addElement(other);
    await model.saveLayer("product");
    clearModelCache();
    await refusedUntilStagedAgain("the base's", takeId, true);
  });

  it("is ordered before the plan that gives the id away, by changeset_overlaps", async () => {
    await twins();
    await takeId();
    await ok("changeset_deactivate");
    await ok("changeset_create", { name: "edit", description: "Edits the element replaced" });
    await ok("model_update", { id: THING, description: "edited" });
    await ok("changeset_create", { name: "link", description: "Links it" });
    await ok("model_add", { layer: "product", type: "persona", name: "Buyer", attributes: { category: "primary", proficiency: "novice" } });
    await ok("relationship_add", { source: THING, predicate: "serves", target: "product.persona.buyer" });
    const result = await ok("changeset_overlaps", { changesets: ["plan", "edit", "link"] });
    expect(result.suggestedOrder.indexOf("edit")).toBeLessThan(result.suggestedOrder.indexOf("plan"));
    // The link ends on the element that takes the id whichever lands first.
    // The edit and the plan can't both land as they are: the second of the two is refused.
    expect(result.overlaps.filter((o: any) => o.severity === "conflict").map((o: any) => o.of).sort()).toEqual(["element", "relationship"]);
    expect(JSON.stringify(result)).toContain("'plan' is refused, naming it");
    expect(JSON.stringify(result)).toContain("whichever lands first, the link ends on that one");
    expect(JSON.stringify(result)).toContain("gives this element's id to another element");
    expect(JSON.stringify(result)).not.toContain("adds it again");
  });

  it("is compared from the element that takes the id when two plans give it to the same one, by changeset_overlaps", async () => {
    await twins({ description: "other's" });
    await takeId();
    await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
    await ok("changeset_create", { name: "slice", description: "Gives the id to the same one" });
    await takeId();
    await ok("model_update", { id: THING, description: "the slice's" });
    const { overlaps } = await ok("changeset_overlaps", { changesets: ["plan", "slice"] });
    expect(overlaps.filter((o: any) => o.severity === "conflict")).toEqual([]);
    await ok("changeset_commit", { changesets: ["slice", "plan"] });
    expect(await landed()).toMatchObject({ name: "other", description: "the slice's", attributes: { status: "developing" } });
  });

  it("is a conflict when two plans give the id to different elements, by changeset_overlaps", async () => {
    await twins();
    await ok("changeset_deactivate");
    await ok("model_add", { layer: "product", type: "feature", name: "third", description: "another", attributes });
    await ok("changeset_activate", { changeset: "plan" });
    await takeId();
    await ok("changeset_create", { name: "rival", description: "Gives the id to the third" });
    await ok("model_delete", { id: THING });
    await rename(THIRD, THING);
    const { overlaps } = await ok("changeset_overlaps", { changesets: ["plan", "rival"] });
    expect(overlaps.find((o: any) => o.id === THING)).toMatchObject({ severity: "conflict" });
    expect(JSON.stringify(overlaps)).toContain("to different elements");
  });

  it.each([
    ["the base changed the only field that told the two apart", { name: "renamed", description: "the base's" }],
    ["another changeset that deletes the element is active", { description: "later" }],
  ])("stays, on a field the plan never changed, when the plan is landed again and %s", async (why, edit) => {
    await twins();
    await takeId();
    await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
    await ok("changeset_commit", { changeset: "plan" });
    await ok("changeset_create", { name: "later", description: "Edits what landed" });
    await ok("model_update", { id: THING, ...edit, attributePatch: { priority: "low" } });
    await ok("changeset_commit", { changeset: "later" });
    if (why.startsWith("another")) {
      await ok("changeset_create", { name: "gone", description: "Deletes it" });
      await ok("model_delete", { id: THING });
    }
    await ok("changeset_commit", { changeset: "plan", reland: true });
    expect(await landed()).toMatchObject({ ...edit, attributes: { status: "developing", priority: "low" } });
  });

  it("stays off the element that took the id when a lost landing is landed again and the base has one of its values", async () => {
    await twins();
    const thing = (await (await Model.load(rootPath)).getBaseLayer("product"))!.getElement(THING)!;
    await takeId();
    await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
    await ok("changeset_commit", { changeset: "plan" });
    const model = await Model.load(rootPath);
    const layer = (await model.getBaseLayer("product"))!;
    Object.assign(thing, { description: "the base's", attributes: { ...thing.attributes, status: "developing" } });
    layer.updateElement(thing);
    layer.settleStoredIds(new Map([[THING, [thing.id]]]));
    await model.saveLayer("product");
    clearModelCache();
    expect(await refusedUntilStagedAgain("the base's", takeId, true)).toMatchObject({ name: "thing", description: "the base's" });
  });

  it("is marked in the plan as a replacement", async () => {
    await twins();
    await takeId();
    expect(JSON.stringify(await ok("changeset_show", { changeset: "plan" }))).toContain("(another element takes this id)");
  });

  it("is read as before in a changeset staged before the rename recorded it", async () => {
    await twins();
    await takeId();
    await rewritePlan((changes) => changes.forEach((change) => delete change.madeOn));
    await baseEdits({ description: "the base's" });
    expect((await landsAsShown()).description).toBe("the base's");
  });

  it("lands on its own element when the swap is undone", async () => {
    await twins();
    await swap();
    await baseEditsBoth();
    await swap();
    expect((await plan()).changes).toEqual([]);
    expect(await descriptions()).toEqual(["thing, edited", "other, edited"]);
  });

  it("lands on its own element when the swap is undone and the plan changed one of them", async () => {
    await twins();
    await swap();
    await ok("model_update", { id: OTHER, attributePatch: { status: "developing" } });
    await baseEditsBoth();
    await swap();
    expect((await landsAsShown()).attributes.status).toBe("developing");
    expect(await descriptions()).toEqual(["thing, edited", "other, edited"]);
  });

  describe("where a move and the base's own changes meet", () => {
    /** Refused with keep-base too, naming each of `says`, with the base left as it was. */
    async function refused(...says: string[]): Promise<void> {
      const before = await features();
      for (const onConflict of ["refuse", "keep-base"]) {
        const result = await call("changeset_commit", { changeset: "plan", onConflict });
        expect(result.isError).toBe(true);
        for (const said of says) expect(JSON.parse(result.content[0].text).error).toContain(said);
        expect(await features()).toEqual(before);
      }
    }
    /** What the base has, by id: the stored id and the description of each feature. */
    const features = async () => {
      const layer = await (await Model.load(rootPath)).getBaseLayer("product");
      return Object.fromEntries(layer!.listElements().map((e) => [e.path, { id: e.id, description: e.description }]));
    };
    const add = (name: string, description: string) =>
      ok("model_add", { layer: "product", type: "feature", name, description, attributes: { priority: "high", status: "planned" } });

    it.each([
      ["deleted", () => ok("model_delete", { id: THING })],
      ["moved to another id", () => ok("model_update", { id: THING, newId: FRESH })],
    ])("refuses to give away an id whose element the base has %s, which would leave neither, and lands once staged again", async (_, gone) => {
      await twins({ description: "other's" });
      await takeId();
      await inBase("gone", gone);
      await refused('gives the id of "thing" (product.feature.thing) to "other" (product.feature.other)', 'the base no longer has "thing"');
      await ok("changeset_unstage", { changeset: "plan", ids: [THING, OTHER] });
      await ok("model_update", { id: OTHER, newId: THING });
      expect((await landsAsShown()).description).toBe("other's");
    });

    it("refuses to give an id the base has deleted to an element the plan makes, which nothing else would hold", async () => {
      await twins();
      await ok("model_delete", { id: THING });
      await add("fresh", "the plan's");
      await ok("model_update", { id: FRESH, newId: THING });
      await inBase("gone", () => ok("model_delete", { id: THING }));
      await refused('gives the id of "thing" (product.feature.thing) to "fresh" (product.feature.fresh)', 'the base no longer has "thing"');
    });

    it("refuses a move to an id the base gave to a new element, though the plan names its own the same", async () => {
      await twins({ description: "other's" });
      await ok("model_update", { id: OTHER, newId: FRESH, name: "fresh" });
      await inBase("adds", () => add("fresh", "the base's"));
      await refused('the plan moves "other" (product.feature.other) here, and the base has "fresh" here');
    });

    it("names every id of a cycle, and lands it once all are staged again", async () => {
      await twins({ description: "other's" });
      await inBase("third", () => add("third", "third's"));
      const cycle = async () => {
        for (const [id, newId] of [[THING, FRESH], [THIRD, THING], [OTHER, THIRD], [FRESH, OTHER]]) await ok("model_update", { id, newId });
      };
      await cycle();
      await inBase("edits", () => ok("model_update", { id: THING, description: "the base's" }));
      await refused(`between ${[OTHER, THING, THIRD].join(", ")}: unstage them all`);
      await ok("changeset_unstage", { changeset: "plan", ids: [THING, OTHER, THIRD] });
      await cycle();
      await ok("changeset_commit", { changeset: "plan" });
      expect(await features()).toMatchObject({ [THING]: { description: "third's" }, [OTHER]: { description: "the base's" }, [THIRD]: { description: "other's" } });
    });

    /** Two features created at different times, the second described apart. */
    async function apart(): Promise<void> {
      await twins({ description: "other's" });
      await inBase("later", async () => {
        await ok("model_delete", { id: THING });
        await add("thing", "thing's");
      });
    }

    it("refuses to lose an edit to the element that takes the id in a plan an older version staged", async () => {
      await apart();
      await takeId();
      await rewritePlan((changes) => changes.forEach((change) => delete change.madeOn));
      await inBase("edits", () => ok("model_update", { id: OTHER, description: "the base's" }));
      await refused('moves "other" (product.feature.other) to product.feature.thing', "the base's");
    });

    it("lands a plan an older version staged where the base gave the id to the same element", async () => {
      await apart();
      await takeId();
      await rewritePlan((changes) => changes.forEach((change) => delete change.madeOn));
      await inBase("takes", takeId);
      expect((await landsAsShown()).description).toBe("other's");
    });

    it("refuses an edit that makes an element read like the one the base put in its place", async () => {
      await twins({ description: "other's" });
      await ok("model_update", { id: THING, name: "other", description: "other's" });
      await inBase("swaps", async () => {
        await ok("model_update", { id: THING, newId: FRESH });
        await ok("model_update", { id: OTHER, newId: THING });
        await ok("model_update", { id: FRESH, newId: OTHER });
      });
      await refused('the plan edits "thing" (product.feature.thing), and the base now has "other" there', OTHER);
    });

    it.each([
      ["whole, over a base edit to the deleted one", {}, undefined],
      ["the edit alone", { ids: [THING] }, "other's"],
      ["the edit alone, with what its links cross to", { ids: [THING], crossing: "include" }, "other's"],
    ])("lands a plan that gives one element the name of another it deletes as the edit and the delete it is: %s", async (_, part, left) => {
      await twins({ description: "other's" });
      await ok("model_update", { id: THING, name: "other" });
      await ok("model_delete", { id: OTHER });
      if (left === undefined) await inBase("edits", () => ok("model_update", { id: OTHER, description: "the base's" }));
      await ok("changeset_commit", { changeset: "plan", ...part });
      const layer = (await (await Model.load(rootPath)).getBaseLayer("product"))!;
      expect(layer.getElement(THING)!.name).toBe("other");
      expect(layer.getElement(OTHER)?.description).toBe(left as string);
    });

    it("refuses an edit to a replaced element once the plan landed the other there and left it at its old id too", async () => {
      await twins({ description: "other's" });
      await ok("changeset_create", { name: "edits", description: "Edits it" });
      await ok("model_update", { id: THING, description: "for thing" });
      await ok("changeset_activate", { changeset: "plan" });
      await takeId();
      await ok("changeset_unstage", { changeset: "plan", ids: [OTHER] });
      await ok("changeset_commit", { changeset: "plan" });
      const answer = await call("changeset_commit", { changeset: "edits" });
      expect(answer.isError).toBe(true);
      expect(answer.content[0].text).toContain("the plan edits");
      expect((await landed()).description).toBe("other's");
    });

    it("refuses an edit where another element took the id and the name, and nothing says when either was created", async () => {
      await twins({ description: "other's" });
      const model = await Model.load(rootPath);
      const layer = (await model.getBaseLayer("product"))!;
      for (const element of layer.listElements()) {
        element.metadata = undefined;
        layer.updateElement(element);
      }
      await model.saveLayer("product");
      clearModelCache();
      await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
      await inBase("takes", async () => {
        await takeId();
        await ok("model_update", { id: THING, name: "thing" });
      });
      await refused("the base now has another element of that name there");
    });
  });

  describe("an element's own stored id", () => {
    const idAt = async (id: string) => (await (await Model.load(rootPath)).getBaseLayer("product"))!.getElement(id)?.id;

    /** A second plan that edits what the first moved to a free id. */
    async function dependent(): Promise<void> {
      await twins({ description: "other's" });
      await ok("model_update", { id: OTHER, newId: FRESH });
      await ok("changeset_create", { name: "next", description: "Builds on it", dependsOn: ["plan"] });
      await ok("model_update", { id: FRESH, description: "next's" });
      await ok("changeset_activate", { changeset: "plan" });
    }

    it("goes with it to a free id and back, so an edit staged before still lands on it", async () => {
      await twins();
      const own = await idAt(THING);
      await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
      await inBase("away", () => ok("model_update", { id: THING, newId: FRESH }));
      expect(await idAt(FRESH)).toBe(own);
      await inBase("back", () => ok("model_update", { id: FRESH, newId: THING }));
      expect(await idAt(THING)).toBe(own);
      expect((await landsAsShown()).attributes.status).toBe("developing");
    });

    it("goes with it when it is renamed in the model itself, away and back", async () => {
      await twins();
      const own = await idAt(THING);
      await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
      await ok("changeset_deactivate");
      await rename(THING, FRESH);
      expect(await idAt(FRESH)).toBe(own);
      await rename(FRESH, THING);
      expect(await idAt(THING)).toBe(own);
      await ok("changeset_activate", { changeset: "plan" });
      expect((await landsAsShown()).attributes.status).toBe("developing");
    });

    it("stays with one of them when the plan leaves the element at its old id too, however often", async () => {
      await twins();
      const copy = async () => {
        await rename(OTHER, FRESH);
        await ok("changeset_unstage", { changeset: "plan", ids: [OTHER] });
      };
      await inBase("copy", async () => {
        await rename(OTHER, FRESH);
        await ok("changeset_unstage", { changeset: "copy", ids: [OTHER] });
      });
      await inBase("on", () => rename(FRESH, THIRD));
      await copy();
      const ids = async (of: "base" | "view") => {
        const model = await Model.load(rootPath);
        const layer = of === "base" ? await model.getBaseLayer("product") : await model.getLayer("product");
        return [THING, OTHER, THIRD, FRESH].map((id) => layer!.getElement(id)!.id);
      };
      const shown = await ids("view");
      expect(new Set(shown).size).toBe(4);
      await ok("changeset_commit", { changeset: "plan" });
      expect(await ids("base")).toEqual(shown);
    });

    it("keeps the links that name it when a plan deletes it at the id it has left", async () => {
      await twins();
      await ok("model_delete", { id: OTHER });
      await inBase("moves", async () => {
        await rename(OTHER, FRESH);
        await ok("model_add", { layer: "product", type: "persona", name: "buyer", attributes: { category: "primary", proficiency: "novice" } });
      });
      const model = await Model.load(rootPath);
      model.relationships.add({ source: (await idAt(FRESH))!, target: "product.persona.buyer", predicate: "serves", layer: "product", category: "structural" });
      await model.saveRelationships();
      clearModelCache();
      await ok("changeset_commit", { changeset: "plan" });
      expect((await Model.load(rootPath)).relationships.getAll()).toHaveLength(1);
    });

    it.each([
      ["unstaged and staged again", async () => {
        await ok("changeset_unstage", { changeset: "plan", ids: [OTHER, FRESH] });
        await ok("model_update", { id: OTHER, newId: FRESH });
      }],
      ["moved on and back", async () => {
        await ok("model_update", { id: FRESH, newId: "product.feature.nicer" });
        await ok("model_update", { id: "product.feature.nicer", newId: FRESH });
      }],
    ])("lets a plan that depends on the rename land once that was %s", async (_, again) => {
      await dependent();
      await again();
      await ok("changeset_commit", { changesets: ["plan", "next"] });
      expect((await (await Model.load(rootPath)).getBaseLayer("product"))!.getElement(FRESH)!.description).toBe("next's");
    });

    it("is the one an older version staged on what it renamed, for the plan and one that depends on it", async () => {
      await dependent();
      const staged = "3c2f3a0e-6a1b-4f77-9b1c-0d6f0a1b2c3d";
      const own = await idAt(OTHER);
      const storage = new StagedChangesetStorage(rootPath);
      // Up to 0.25.0 a rename to a free id gave the element a new stored id and didn't record what it was made on.
      for (const changeset of (await storage.list()).filter(({ name }) => name === "plan" || name === "next")) {
        for (const change of changeset.changes) {
          delete change.madeOn;
          for (const state of change.elementId === FRESH ? [change.before, change.after] : []) if (state) state.id = staged;
        }
        await storage.save(changeset);
      }
      clearModelCache();
      await ok("changeset_commit", { changesets: ["plan", "next"] });
      const layer = (await (await Model.load(rootPath)).getBaseLayer("product"))!;
      expect(own).not.toBe(staged);
      expect(layer.getElement(OTHER)).toBeUndefined();
      expect(layer.getElement(FRESH)).toMatchObject({ id: staged, description: "next's" });
    });

    it("lets an edit land on an element made again under its name between two edits of the plan", async () => {
      await twins();
      await ok("model_update", { id: THING, attributePatch: { status: "developing" } });
      await inBase("gone", () => ok("model_delete", { id: THING }));
      await inBase("again", () => ok("model_add", { layer: "product", type: "feature", name: "thing", description: "again", attributes: { priority: "high", status: "planned" } }));
      await ok("model_update", { id: THING, attributePatch: { priority: "low" } });
      expect(await landsAsShown()).toMatchObject({ description: "again", attributes: { status: "developing", priority: "low" } });
    });

    it("is never one another element has: made again at the old id, from another plan to the same id, or swapped twice", async () => {
      await twins({ description: "other's" });
      const seen = new Map<string, string>();
      const check = async () => {
        const elements = (await (await Model.load(rootPath)).getBaseLayer("product"))!.listElements().filter((e) => e.path.startsWith("product.feature."));
        expect(new Set(elements.map((e) => e.id)).size).toBe(elements.length);
        // One stored id is one element for good: what it was first seen with never changes here.
        for (const e of elements) expect(seen.get(e.id) ?? seen.set(e.id, e.description!).get(e.id)).toBe(e.description!);
      };
      const make = (description: string) => ok("model_add", { layer: "product", type: "feature", name: "thing", description, attributes: { priority: "high", status: "planned" } });
      await ok("model_update", { id: THING, description: "thing's" });
      await ok("changeset_commit", { changeset: "plan" });
      await ok("changeset_create", { name: "last", description: "The plan" });
      const base = (name: string, edits: () => Promise<unknown>) => inBase(name, edits, "last").then(check);
      await base("move", () => ok("model_update", { id: THING, newId: FRESH }));
      await base("make", () => make("second"));
      await base("replace", async () => {
        await ok("model_delete", { id: FRESH });
        await ok("model_update", { id: THING, newId: FRESH });
      });
      await base("make-again", () => make("third"));
      for (const round of ["one", "two"]) await base(`swap-${round}`, swap);
    });

    it("made from the path, as for an element a model file gives none, stays behind when it moves", () => {
      const legacy = { id: deterministicUUID(THING), path: THING };
      expect(landedId(legacy, FRESH)).not.toBe(legacy.id);
      expect(landedId(legacy, THING)).toBe(legacy.id);
      expect(landedId({ ...legacy, id: "3c2f3a0e-6a1b-4f77-9b1c-0d6f0a1b2c3d" }, FRESH)).toBe("3c2f3a0e-6a1b-4f77-9b1c-0d6f0a1b2c3d");
    });
  });
});

describe("settling an update an older version staged (#2765)", () => {
  /** Two stacked updates: the description set, then set back. */
  async function setAndBack(): Promise<void> {
    await start({ description: "original" });
    await ok("model_update", { id: THING, description: "plan text" });
    await stackUpdate({}, { description: "original" });
    await baseEdits({ description: "base text" });
  }

  it("reads updates that set a field and set it back as one that left it alone", async () => {
    await setAndBack();
    const preview = await ok("changeset_commit_preview", { changeset: "plan" });
    expect(JSON.stringify(preview)).toContain("'description' stays");
    expect((await landsAsShown()).description).toBe("base text");
  });

  it("keeps the base's value of a field they conflict on, when asked to", async () => {
    await start({ description: "original" });
    await ok("model_update", { id: THING, description: "plan text" });
    await stackUpdate({}, { name: "Renamed" });
    await baseEdits({ description: "base text" });
    await ok("changeset_commit", { changeset: "plan", onConflict: "keep-base" });
    expect(await landed()).toMatchObject({ name: "Renamed", description: "base text", attributes: { status: "developing" } });
  });

  it("answers the same once another update has folded them", async () => {
    await setAndBack();
    await ok("model_update", { id: THING, name: "Renamed" });
    expect(await landsAsShown()).toMatchObject({ name: "Renamed", description: "base text" });
  });

  it.each([
    ["is not an element", { sourceFile: "src/costs.ts", syncSource: "codebase" }],
    ["is missing", undefined],
  ])("answers the same before and after a fold when a later update's before %s", async (_, before) => {
    await start({ description: "original" });
    await ok("model_update", { id: THING, description: "plan text" });
    await stackUpdate({}, { description: "original" });
    await rewritePlan((changes) => {
      const update = changes.filter((c) => c.type === "update").at(-1)!;
      if (before) update.before = before;
      else delete update.before;
    });
    expect((await view()).description).toBe("original");
    await ok("model_update", { id: THING, name: "Renamed" });
    expect(await landsAsShown()).toMatchObject({ name: "Renamed", description: "original" });
  });

  it.each([["the first", 0], ["a later", 1]])("keeps a source reference cleared by %s update with no before", async (_, at) => {
    await start({ description: "original", sourceFile: "src/a.ts" });
    if (at) await stackUpdate({}, { description: "plan text" });
    await rewritePlan((changes) => {
      const update = changes.filter((c) => c.type === "update")[at];
      delete update.before;
      delete update.after.sourceReference;
      update.after.source_reference = null;
    });
    expect((await view()).files).toEqual([]);
    await ok("model_update", { id: THING, name: "Renamed" });
    expect((await landsAsShown()).files).toEqual([]);
  });

  it("keeps a conflict on a field the first update, with no before, says nothing about", async () => {
    await start({ description: "original" });
    await stackUpdate({}, { description: "plan text" });
    await rewritePlan((changes) => {
      const update = changes.find((c) => c.type === "update")!;
      delete update.before;
      delete update.after.description;
    });
    await baseEdits({ description: "base text" });
    expect((await call("changeset_commit", { changeset: "plan" })).isError).toBe(true);
    await ok("model_update", { id: THING, name: "Renamed" });
    expect((await call("changeset_commit", { changeset: "plan" })).isError).toBe(true);
    expect((await landed()).description).toBe("base text");
  });

  it("counts each stacked entry the landing applied", async () => {
    await setAndBack();
    const { changes } = await plan();
    expect((await new StagingAreaManager(rootPath, await Model.load(rootPath)).commit(await Model.load(rootPath), "plan")).committed).toBe(changes.length);
  });

  it("lands the field sent again", async () => {
    await setAndBack();
    expect((await ok("model_update", { id: THING, description: "original" })).status).toBe("staged");
    expect((await landsAsShown()).description).toBe("original");
  });

  it.each([
    ["is not an element", { sourceFile: "src/costs.ts", syncSource: "codebase" }],
    ["is missing", undefined],
  ])("clears a field on an update whose before %s", async (_, before) => {
    await start({ description: "original" });
    await rewritePlan((changes) => {
      const update = changes.find((c) => c.type === "update");
      if (before) update.before = before;
      else delete update.before;
    });
    expect((await ok("model_update", { id: THING, description: "" })).status).toBe("staged");
    expect((await view()).description).toBeUndefined();
    const after = await landsAsShown();
    expect(after.description).toBeUndefined();
    expect(after.attributes.status).toBe("developing");
  });

  it.each([
    ["is not an element", { sourceFile: "src/costs.ts", syncSource: "codebase" }],
    ["is missing", undefined],
  ])("settles a conflict on an update whose before %s", async (_, before) => {
    await start({ description: "original" });
    await rewritePlan((changes) => {
      const update = changes.find((c) => c.type === "update");
      if (before) update.before = before;
      else delete update.before;
      delete update.after.description;
    });
    await ok("model_update", { id: THING, description: "plan text" });
    await baseEdits({ description: "base text" });
    expect((await call("changeset_commit", { changeset: "plan" })).isError).toBe(true);
    expect((await ok("model_update", { id: THING, description: "plan text" })).status).toBe("staged");
    expect((await landsAsShown()).description).toBe("plan text");
  });
});
