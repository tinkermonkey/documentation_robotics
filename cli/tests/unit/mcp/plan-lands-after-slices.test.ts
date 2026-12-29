/**
 * A milestone plan that lands after the slices built from it (#2337, #2338). The slices are staged
 * under the plan's ids, with as-built text and source references, and land first. Landing the plan
 * then keeps what they landed (`onConflict: "keep-base"`), and the order suggested for several
 * changesets puts the as-built one first.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";

const THING = "product.feature.thing";
const NEW = "product.feature.new-thing";
const SECOND = "product.feature.second-thing";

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

async function refused(name: string, args: Record<string, unknown>): Promise<{ error: string; suggestions: string[] }> {
  const result = await call(name, args);
  expect(result.isError).toBe(true);
  return JSON.parse(result.content[0].text);
}

/** An element of the base model, read fresh from disk. */
async function base(id: string): Promise<{ description?: string; size?: unknown; files: string[] } | undefined> {
  const element = (await (await Model.load(rootPath)).getBaseLayer("product"))?.getElement(id)?.toJSON() as any;
  if (!element) return undefined;
  return {
    description: element.description,
    size: element.attributes?.size,
    files: (element.source_reference?.locations ?? []).map((l: any) => l.file),
  };
}

const feature = (name: string, description: string, sourceFile?: string): Record<string, unknown> => ({
  layer: "product",
  type: "feature",
  name,
  description,
  attributes: { priority: "high", status: "planned" },
  ...(sourceFile ? { sourceFile, sourceProvenance: "extracted" } : {}),
});

async function stage(name: string, work: () => Promise<unknown>): Promise<void> {
  await ok("changeset_deactivate");
  await ok("changeset_create", { name, description: name });
  await work();
  await ok("changeset_deactivate");
}

/** The milestone plan: it edits `thing`, and adds `new-thing` and `second-thing`, which depends on it. */
async function milestonePlan(): Promise<void> {
  await stage("milestone", async () => {
    await ok("model_update", { id: THING, description: "planned text", attributePatch: { size: "m" } });
    await ok("model_add", feature("new-thing", "planned new"));
    await ok("model_add", feature("second-thing", "planned second"));
    await ok("relationship_add", { source: SECOND, predicate: "depends-on", target: NEW });
  });
}

/** The first slice, under the plan's ids, landed: `thing` and `new-thing` as built. */
async function firstSliceLanded(): Promise<void> {
  await stage("slice-one", async () => {
    await ok("model_update", { id: THING, description: "built text", sourceFile: "src/thing.ts" });
    await ok("model_add", feature("new-thing", "built new", "src/new.ts"));
  });
  await ok("changeset_commit", { changeset: "slice-one" });
}

/** The second slice: `second-thing` as built, linked to `new-thing`, which the base holds by now. */
async function secondSlice(): Promise<void> {
  await stage("slice-two", async () => {
    await ok("model_add", feature("second-thing", "built second", "src/second.ts"));
    await ok("relationship_add", { source: SECOND, predicate: "depends-on", target: NEW });
  });
}

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-plan-after-slices-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Plan After Slices", version: "0.1.0" });
  const server = new McpServer({ name: "dr-test", version: "0.0.0" });
  new McpToolRegistry().registerAll(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  await ok("changeset_create", { name: "start", description: "start" });
  await ok("model_add", feature("thing", "original text"));
  await ok("changeset_commit", { changeset: "start" });
});

afterEach(async () => {
  await client.close();
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("a plan landing after its slices keeps what they landed (#2337)", () => {
  beforeEach(async () => {
    await milestonePlan();
    await firstSliceLanded();
  });

  it("is refused without the option, and says what keep-base would keep", async () => {
    for (const tool of ["changeset_commit_preview", "changeset_commit"]) {
      const { error: message } = await refused(tool, { changeset: "milestone" });
      expect(message).toContain(THING);
      expect(message).toContain('onConflict: "keep-base"');
      expect(message).toContain('the base has "built text", the plan "planned text"');
    }
    expect(await base(THING)).toEqual({ description: "built text", size: undefined, files: ["src/thing.ts"] });
    expect(await base(SECOND)).toBeUndefined();
  });

  it("previews and lands with keep-base: the base's value stays, the plan's own fields land", async () => {
    const preview = await ok("changeset_commit_preview", { changeset: "milestone", onConflict: "keep-base" });
    expect(preview.summary).toContain('\'description\' stays "built text", where the plan has "planned text"');
    expect(await base(SECOND)).toBeUndefined();

    const result = await ok("changeset_commit", { changeset: "milestone", onConflict: "keep-base" });
    expect(result.status).toBe("committed");
    const merged = result.merged.elements.find((e: any) => e.element === THING);
    expect(merged.keptFromBase).toContain("description");
    expect(merged.landedFromPlan).toContain("attributes.size");
    expect(merged.kept).toContainEqual({ field: "description", base: "built text", plan: "planned text", bothChanged: true });
    expect(await base(THING)).toEqual({ description: "built text", size: "m", files: ["src/thing.ts"] });
    expect(await base(NEW)).toEqual({ description: "built new", size: undefined, files: ["src/new.ts"] });
    expect((await base(SECOND))?.description).toBe("planned second");

    // The record reads as landed: it does not claim the value it did not write.
    const again = await ok("changeset_commit", { changeset: "milestone" });
    expect(again.status).toBe("already-landed");
  });

  it("writes nothing to an element where keep-base leaves the plan nothing", async () => {
    await stage("text-only", async () => {
      await ok("model_update", { id: THING, description: "another plan's text" });
    });
    await stage("moves", async () => {
      await ok("model_update", { id: THING, description: "moved on" });
    });
    await ok("changeset_commit", { changeset: "moves" });
    const version = async () =>
      ((await (await Model.load(rootPath)).getBaseLayer("product"))!.getElement(THING)!.toJSON() as any).metadata?.version;
    const before = await version();
    const result = await ok("changeset_commit", { changeset: "text-only", onConflict: "keep-base" });
    expect(result.status).toBe("committed");
    expect(await version()).toBe(before);
    expect((await base(THING))?.description).toBe("moved on");
  });

  it("lands a part of the plan with keep-base", async () => {
    const { error: message, suggestions } = await refused("changeset_commit", { changeset: "milestone", ids: [THING] });
    expect(message).toContain('onConflict: "keep-base"');
    // The part's changeset goes with the refusal: what to call next names the plan.
    expect(message).toContain("Changeset 'milestone' was not committed");
    expect(suggestions.join("\n")).not.toContain("milestone-landed-");
    const preview = await ok("changeset_commit_preview", { changeset: "milestone", ids: [THING], onConflict: "keep-base" });
    expect(preview.summary).toContain('"built text"');
    expect(preview.next).toContain('onConflict: "keep-base"');
    const result = await ok("changeset_commit", { changeset: "milestone", ids: [THING], onConflict: "keep-base" });
    expect(result.status).toBe("committed");
    expect(await base(THING)).toEqual({ description: "built text", size: "m", files: ["src/thing.ts"] });
    // The landed change leaves the plan: the kept field doesn't stay behind to refuse its next landing.
    expect(JSON.stringify(result.warnings ?? [])).not.toContain("stay staged");
    const rest = await ok("changeset_show", { changeset: "milestone", detail: "ids" });
    expect(JSON.stringify(rest)).not.toContain(`"${THING}"`);
    expect(JSON.stringify(rest)).toContain(`"${SECOND}"`);
  });

  it("records the base's value for a field it kept, not the one the plan started from", async () => {
    await ok("changeset_commit", { changeset: "milestone", onConflict: "keep-base" });
    const record = JSON.stringify(await ok("changeset_show", { changeset: "milestone", detail: "full" }));
    expect(record).toContain("built text");
    expect(record).not.toContain("original text");
    expect(record).not.toContain("planned text");
  });

  it("names in the preview an element it would leave as the base has it, and how to land it", async () => {
    await stage("text-only", async () => {
      await ok("model_update", { id: THING, description: "another text" });
    });
    await stage("moves", async () => {
      await ok("model_update", { id: THING, description: "moved on" });
    });
    await ok("changeset_commit", { changeset: "moves" });
    const preview = await ok("changeset_commit_preview", { changeset: "text-only", onConflict: "keep-base" });
    expect(preview.summary).toContain(`nothing is written there (the base changed every field the plan did): ${THING}`);
    expect(preview.next).toContain('onConflict: "keep-base"');
  });

  it("lands several in one call with keep-base", async () => {
    await secondSlice();
    const result = await ok("changeset_commit", { changesets: ["slice-two", "milestone"], onConflict: "keep-base" });
    expect(result.landed.map((c: any) => c.status)).toEqual(["committed", "committed"]);
    expect(await base(SECOND)).toEqual({ description: "built second", size: undefined, files: ["src/second.ts"] });
    expect(await base(THING)).toEqual({ description: "built text", size: "m", files: ["src/thing.ts"] });
  });
});

describe("the suggested order for a plan and its slices (#2338)", () => {
  it("does not put the plan first for an element the base already holds", async () => {
    await milestonePlan();
    await firstSliceLanded();
    await secondSlice();

    const report = await ok("changeset_overlaps", { changesets: ["milestone", "slice-two"] });
    expect(report.suggestedOrder).toEqual(["slice-two", "milestone"]);
    const link = report.overlaps.find((o: any) => o.endpoint === NEW);
    if (link) {
      expect(link.severity).toBe("info");
      expect(link.consequence).toContain("the base already holds");
    }
    for (const note of report.orderNotes) expect(note).not.toContain(`${NEW} that 'milestone' adds`);
  });

  it("puts the changeset whose version of a shared add has a source reference first", async () => {
    await milestonePlan();
    await stage("slice", async () => {
      await ok("model_add", feature("new-thing", "built new", "src/new.ts"));
    });

    const report = await ok("changeset_overlaps", { changesets: ["milestone", "slice"] });
    expect(report.suggestedOrder).toEqual(["slice", "milestone"]);
    expect(report.orderNotes.join(" ")).toContain("source reference");
    const overlap = report.overlaps.find((o: any) => o.id === NEW);
    expect(overlap.severity).toBe("ordered");
    expect(overlap.consequence).toContain("source reference");

    const result = await ok("changeset_commit", { changesets: ["milestone", "slice"] });
    expect(result.overlaps.suggestedOrder).toEqual(["slice", "milestone"]);
  });

  it("puts the slice's update first when only it sets a source reference, so keep-base keeps the as-built", async () => {
    await stage("plan", async () => {
      await ok("model_update", { id: THING, description: "planned text", attributePatch: { size: "m" } });
    });
    await stage("slice", async () => {
      await ok("model_update", { id: THING, description: "built text", sourceFile: "src/thing.ts" });
    });

    const report = await ok("changeset_overlaps", { changesets: ["plan", "slice"] });
    expect(report.suggestedOrder).toEqual(["slice", "plan"]);
    await ok("changeset_commit", { changesets: report.suggestedOrder, onConflict: "keep-base" });
    expect(await base(THING)).toEqual({ description: "built text", size: "m", files: ["src/thing.ts"] });
  });

  it("says an element deleted and added again replaces the other's change", async () => {
    await stage("size", async () => {
      await ok("model_update", { id: THING, attributePatch: { size: "l" } });
    });
    await stage("replace", async () => {
      await ok("model_delete", { id: THING });
      await ok("model_add", feature("thing", "replaced text"));
    });

    const report = await ok("changeset_overlaps", { changesets: ["size", "replace"] });
    expect(report.suggestedOrder).toEqual(["replace", "size"]);
    const landed = await ok("changeset_commit", { changesets: ["size", "replace"] });
    expect(landed.overlaps.conflicts[0].consequence).toContain("replaces what 'size' landed");
  });

  it("reads each landing order against the base: only the refused one is a conflict", async () => {
    await stage("plan", async () => {
      await ok("model_update", { id: THING, description: "planned text" });
    });
    await stage("one", async () => {
      await ok("model_update", { id: THING, description: "planned text" });
    });
    await ok("changeset_commit", { changeset: "one" });
    await stage("two", async () => {
      await ok("model_update", { id: THING, description: "built differently" });
    });

    for (const changesets of [["plan", "two"], ["two", "plan"]]) {
      const report = await ok("changeset_overlaps", { changesets });
      expect(report.suggestedOrder).toEqual(["plan", "two"]);
      expect(report.overlaps[0].severity).toBe("ordered");
    }
    const other = await call("changeset_commit", { changesets: ["two", "plan"] });
    expect(other.content[0].text).toContain("'description' was changed by the plan and by the base");
  });

  it("puts the changeset that adds an element again first, so the other's change and link stay", async () => {
    await stage("size", async () => {
      await ok("model_update", { id: THING, attributePatch: { size: "l" } });
      await ok("model_add", feature("new-thing", "planned new"));
      await ok("relationship_add", { source: NEW, predicate: "depends-on", target: THING });
    });
    await stage("replace", async () => {
      await ok("model_delete", { id: THING });
      await ok("model_add", feature("thing", "replaced text"));
    });

    const report = await ok("changeset_overlaps", { changesets: ["size", "replace"] });
    expect(report.suggestedOrder).toEqual(["replace", "size"]);
    expect(report.overlaps.map((o: any) => o.severity)).not.toContain("conflict");
    await ok("changeset_commit", { changesets: report.suggestedOrder });
    expect((await base(THING))?.size).toBe("l");
    const links = (await Model.load(rootPath)).relationships.getAll().map((r: any) => `${r.source} ${r.target}`);
    expect(links).toContain(`${NEW} ${THING}`);
  });

  it("says an update is refused after a replacement that writes the same field", async () => {
    await stage("replace", async () => {
      await ok("model_delete", { id: THING });
      await ok("model_add", feature("thing", "original text"));
    });
    await stage("moves", async () => {
      await ok("model_update", { id: THING, description: "moved on" });
    });
    await ok("changeset_commit", { changeset: "moves" });
    await stage("update", async () => {
      await ok("model_update", { id: THING, description: "built text" });
    });

    const report = await ok("changeset_overlaps", { changesets: ["update", "replace"] });
    expect(report.suggestedOrder).toEqual(["replace", "update"]);
    expect(report.overlaps[0].severity).toBe("conflict");
    expect(report.overlaps[0].consequence).toContain("description");
  });

  it("lets dependsOn fix the order, with a link to an element added again", async () => {
    await stage("linker", async () => {
      await ok("model_add", feature("new-thing", "planned new"));
      await ok("relationship_add", { source: NEW, predicate: "depends-on", target: THING });
    });
    await stage("replacer", async () => {
      await ok("changeset_update", { dependsOn: ["linker"] });
      await ok("model_delete", { id: THING });
      await ok("model_add", feature("thing", "replaced text"));
    });

    const report = await ok("changeset_overlaps", { changesets: ["replacer", "linker"] });
    expect(report.suggestedOrder).toEqual(["linker", "replacer"]);
    expect(report.orderNotes.join(" ")).not.toContain("no order satisfies");
    expect(report.orderNotes.join(" ")).not.toContain("would go before");
  });

  it("puts the source-referenced version first where both orders refuse, before an order that merges", async () => {
    await stage("add-other", async () => {
      await ok("model_add", feature("new-thing", "original new"));
    });
    await ok("changeset_commit", { changeset: "add-other" });
    await stage("plan", async () => {
      await ok("model_update", { id: THING, description: "planned text" });
      await ok("model_update", { id: NEW, description: "planned new" });
    });
    await stage("drift", async () => {
      await ok("model_update", { id: THING, description: "planned text" });
    });
    await ok("changeset_commit", { changeset: "drift" });
    await stage("slice", async () => {
      await ok("model_update", { id: THING, description: "built text" });
      await ok("model_update", { id: NEW, description: "built new", sourceFile: "src/new.ts" });
    });

    const report = await ok("changeset_overlaps", { changesets: ["plan", "slice"] });
    expect(report.suggestedOrder).toEqual(["slice", "plan"]);
  });

  it("predicts no git conflict for a field keep-base leaves to the base", async () => {
    const git = (...args: string[]) => {
      const run = Bun.spawnSync(["git", "-c", "user.email=t@example.test", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: rootPath });
      if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    };
    await stage("plan", async () => {
      await ok("model_update", { id: THING, description: "planned text", attributePatch: { size: "m" } });
    });
    const land = async (name: string, description: string) => {
      await stage(name, async () => {
        await ok("model_update", { id: THING, description });
      });
      await ok("changeset_commit", { changeset: name });
      git("add", "-A");
      git("commit", "-qm", name);
    };
    git("init", "-qb", "main");
    git("add", "-A");
    git("commit", "-qm", "start");
    git("checkout", "-qb", "work");
    await land("first", "built text");
    git("branch", "-f", "main", "work");
    git("checkout", "-q", "main");
    await land("second", "built again");
    git("checkout", "-q", "work");
    clearModelCache();

    const preview = await ok("changeset_commit_preview", { changeset: "plan", onConflict: "keep-base" });
    expect(preview.summary).not.toContain("so they will conflict");
  });

  it("tells a changeset-only session that the viewer's Apply has no keep-base", async () => {
    await stage("plan", async () => {
      await ok("model_update", { id: THING, description: "planned text" });
    });
    process.env.DR_CHANGESET_ONLY = "true";
    try {
      const preview = await ok("changeset_commit_preview", { changeset: "plan", onConflict: "keep-base" });
      expect(preview.next).toContain("Apply has no keep-base");
    } finally {
      delete process.env.DR_CHANGESET_ONLY;
    }
  });

  it("sees accepted gaps, which landing refuses when both changesets accept one", async () => {
    for (const [name, direction] of [["out", "outgoing"], ["in", "incoming"]]) {
      await stage(name, async () => {
        await ok("gap_accept", { id: THING, direction, predicate: "depends-on", otherType: "product.feature", reason: name });
      });
    }

    const [overlap] = (await ok("changeset_overlaps", { changesets: ["out", "in"] })).overlaps;
    expect(overlap.severity).toBe("conflict");
    expect(overlap.consequence).toContain("accepted_gaps");
    const result = await call("changeset_commit", { changesets: ["out", "in"] });
    expect(result.content[0].text).toContain("accepted_gaps");
  });

  it("says two updates of one element are merged, or refused for the fields both change", async () => {
    await stage("size", async () => {
      await ok("model_update", { id: THING, attributePatch: { size: "l" } });
    });
    await stage("text", async () => {
      await ok("model_update", { id: THING, description: "one text" });
    });
    await stage("other-text", async () => {
      await ok("model_update", { id: THING, description: "another text" });
    });

    const apart = await ok("changeset_overlaps", { changesets: ["size", "text"] });
    expect(apart.overlaps[0].severity).toBe("info");
    expect(apart.overlaps[0].consequence).toContain("field by field");

    const both = await ok("changeset_overlaps", { changesets: ["text", "other-text"] });
    expect(both.overlaps[0].severity).toBe("conflict");
    expect(both.overlaps[0].consequence).toContain("keep-base");
    expect(both.overlaps[0].consequence).not.toContain("silently");
  });
});
