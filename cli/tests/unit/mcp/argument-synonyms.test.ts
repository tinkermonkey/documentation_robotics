/**
 * One argument vocabulary (#2032): a tool reads the common alternative name for an argument as the
 * canonical one and says so (`argumentNotes`), a null argument is absent, and nothing is renamed
 * (#1973, #1968).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { McpToolRegistry, registeredInputSchema } from "../../../src/mcp/tool-registry.js";
import { normalizeToolArguments } from "../../../src/mcp/strict-schema.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateTool } from "../../../src/mcp/tools/model-update.js";
import { changesetUnstageTool } from "../../../src/mcp/tools/changeset-editing.js";
import { gapAcceptTool } from "../../../src/mcp/tools/gap-tools.js";
import { registeredTools } from "../../../src/mcp/tool-registry.js";
import {
  changesetArgument,
  describeShape,
  elementIdArgument,
  limitArgument,
  filesArgument,
  sectionsArgument,
  sinceArgument,
  vocabularyArgumentOf,
} from "../../../src/mcp/argument-vocabulary.js";

describe("normalizeToolArguments", () => {
  const accepted = ["id", "updates", "attributePatch", "description", "rootPath"];

  it("drops a null argument and a null on a key of a list's item, and keeps the nulls inside a value", () => {
    const { args } = normalizeToolArguments("model_update", {
      id: "a.b.c",
      attributePatch: null,
      description: "d",
      updates: [{ id: "a.b.c", attributePatch: null, attributes: { note: null } }, "text"],
    }, accepted);
    expect(args).toEqual({ id: "a.b.c", description: "d", updates: [{ id: "a.b.c", attributes: { note: null } }, "text"] });
    // A null that is a value of the patch means "remove that key": untouched.
    expect(normalizeToolArguments("model_update", { id: "a.b.c", attributePatch: { old: null } }, accepted).args).toEqual({
      id: "a.b.c",
      attributePatch: { old: null },
    });
  });

  it("reads path as id, with a note naming the canonical argument", () => {
    const { args, notes } = normalizeToolArguments("model_update", { path: "a.b.c", description: "d" }, accepted);
    expect(args).toEqual({ description: "d", id: "a.b.c" });
    expect(notes).toEqual(["'path' was read as 'id': model_update takes 'id'"]);
  });

  it("leaves a call that sent the canonical argument too, so the strict refusal names the synonym", () => {
    const { args, notes } = normalizeToolArguments("model_update", { id: "a.b.c", path: "x.y.z" }, accepted);
    expect(args).toEqual({ id: "a.b.c", path: "x.y.z" });
    expect(notes).toEqual([]);
  });

  it("reads a synonym only for a tool that doesn't take the name itself", () => {
    // changeset_update takes `name` (the changeset's new name); model_update has no synonym for it.
    expect(normalizeToolArguments("changeset_update", { name: "n" }, ["changeset", "name"]).notes).toEqual([]);
    expect(normalizeToolArguments("changeset_commit", { name: "n" }, ["changeset", "name"]).notes).toEqual([]);
  });

  it("reads changes as updates, wrapping a single update", () => {
    expect(normalizeToolArguments("model_update", { changes: { id: "a.b.c", description: "d" } }, accepted).args).toEqual({
      updates: [{ id: "a.b.c", description: "d" }],
    });
    expect(normalizeToolArguments("model_update", { changes: [{ id: "a.b.c" }] }, accepted).args).toEqual({ updates: [{ id: "a.b.c" }] });
  });

  it("leaves changes that are not updates: a string, fields without an id, or a single update's fields wrapped in it (#2474)", () => {
    for (const sent of [
      { changes: "tightened the wording" },
      { changes: { description: "d" } },
      { changes: ["tightened the wording"] },
      { id: "a.b.c", changes: { description: "d" } },
      { id: "a.b.c", changes: [{ id: "a.b.c" }] },
      { path: "a.b.c", changes: [{ id: "a.b.c" }] },
    ]) {
      expect(normalizeToolArguments("model_update", sent, accepted).args).toHaveProperty("changes", sent.changes);
    }
  });

  it("reads a list of objects as updates whatever they hold, so a bad item is refused as that item (#2474)", () => {
    const changes = [{ id: "a.b.c" }, { elementId: "a.b.d" }];
    expect(normalizeToolArguments("model_update", { changes }, accepted).args).toEqual({ updates: changes });
  });

  it("reads ids as elementId for one, as a changes list for several, and leaves a call with both a changes list and several", () => {
    const takes = ["changeset", "elementId", "changes"];
    expect(normalizeToolArguments("changeset_unstage", { ids: ["a.b.c"] }, takes).args).toEqual({ elementId: "a.b.c" });
    expect(normalizeToolArguments("changeset_unstage", { ids: "a.b.c" }, takes).args).toEqual({ elementId: "a.b.c" });
    expect(normalizeToolArguments("changeset_unstage", { ids: ["a.b.c", "d.e.f"] }, takes).args).toEqual({
      changes: [{ elementId: "a.b.c" }, { elementId: "d.e.f" }],
    });
    const both = normalizeToolArguments("changeset_unstage", { ids: ["a.b.c", "d.e.f"], changes: [{ elementId: "x.y.z" }] }, takes);
    expect(both.notes).toEqual([]);
    expect(both.args).toEqual({ ids: ["a.b.c", "d.e.f"], changes: [{ elementId: "x.y.z" }] });
  });

  it("passes what is not an object through", () => {
    expect(normalizeToolArguments("model_update", undefined, accepted).args).toBeUndefined();
    expect(normalizeToolArguments("model_update", [1], accepted).args).toEqual([1]);
  });
});

describe("registeredInputSchema reads synonyms and nulls", () => {
  it("accepts the names agents used in #1973, and the canonical ones still", () => {
    const parse = (tool: { name: string; inputSchema: any }, args: Record<string, unknown>) =>
      registeredInputSchema(tool.name, tool.inputSchema).safeParse(args);
    expect(parse(modelUpdateTool, { path: "a.b.c", description: "d" })).toMatchObject({ success: true, data: { id: "a.b.c" } });
    expect(parse(modelUpdateTool, { id: "a.b.c", description: "d" }).success).toBe(true);
    expect(parse(changesetUnstageTool, { ids: ["a.b.c"] })).toMatchObject({ success: true, data: { elementId: "a.b.c" } });
    expect(
      parse(gapAcceptTool, { element: "a.b.c", direction: "outgoing", predicate: "serves", type: "api.operation", reason: "r" })
    ).toMatchObject({ success: true, data: { otherType: "api.operation" } });
  });

  it("keeps the schema, and so tools/list, to the canonical names", () => {
    const json = z.toJSONSchema(registeredInputSchema(modelUpdateTool.name, modelUpdateTool.inputSchema)) as {
      properties: Record<string, unknown>;
      additionalProperties: boolean;
    };
    expect(json.additionalProperties).toBe(false);
    expect(json.properties).toHaveProperty("id");
    expect(json.properties).not.toHaveProperty("path");
  });

  it("still refuses a name nothing maps, and a synonym beside its canonical argument", () => {
    const schema = registeredInputSchema(modelUpdateTool.name, modelUpdateTool.inputSchema);
    const refused = schema.safeParse({ id: "a.b.c", path: "x.y.z" });
    expect(refused.success).toBe(false);
    expect(refused.error!.issues[0].message).toContain("did you mean 'id' (a string) for 'path'");
    expect(schema.safeParse({ id: "a.b.c", elementId: "x" }).success).toBe(false);
  });

  it("treats attributePatch: null as absent, for the call and for an updates item", () => {
    const schema = registeredInputSchema(modelUpdateTool.name, modelUpdateTool.inputSchema);
    expect(schema.safeParse({ id: "a.b.c", description: "d", attributePatch: null }).success).toBe(true);
    expect(schema.safeParse({ updates: [{ id: "a.b.c", attributePatch: null, description: "d" }] }).success).toBe(true);
    // A key of the patch set to null still removes it.
    expect(schema.safeParse({ id: "a.b.c", attributePatch: { gone: null } }).success).toBe(true);
    // Not-null values are still checked.
    expect(schema.safeParse({ id: "a.b.c", attributePatch: "x" }).success).toBe(false);
  });
});

describe("a call through the tool surface", () => {
  let rootPath: string;
  let client: Client;

  const parse = (result: any) => JSON.parse(result.content[0].text);
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: { rootPath, ...args } });

  beforeEach(async () => {
    clearModelCache();
    rootPath = join(tmpdir(), `dr-mcp-synonyms-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(rootPath, { recursive: true });
    await Model.init(rootPath, { name: "Synonyms Test Model", version: "0.1.0" });
    await changesetCreateHandler({ name: "plan", description: "A plan", rootPath });
    await modelAddHandler({ layer: "product", type: "feature", name: "Export", attributes: { priority: "high", status: "planned" }, rootPath });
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

  it("changeset_show with id or name answers, and says which argument it read", async () => {
    for (const key of ["id", "name"]) {
      const result = await call("changeset_show", { [key]: "plan" });
      expect(result.isError).toBeFalsy();
      const shown = parse(result);
      expect(shown.argumentNotes).toEqual([`'${key}' was read as 'changeset': changeset_show takes 'changeset'`]);
      expect(shown.name).toBe("plan");
    }
    // The canonical name carries no note.
    expect(parse(await call("changeset_show", { changeset: "plan" })).argumentNotes).toBeUndefined();
  });

  it("changeset_commit_preview with name reads it as changeset", async () => {
    const shown = parse(await call("changeset_commit_preview", { name: "plan" }));
    expect(shown.argumentNotes).toEqual(["'name' was read as 'changeset': changeset_commit_preview takes 'changeset'"]);
    expect(shown.name).toBe("plan");
  });

  it("model_update with path, and with a single update sent as changes, stages the update", async () => {
    const byPath = parse(await call("model_update", { path: "product.feature.export", description: "one" }));
    expect(byPath.status).toBe("staged");
    expect(byPath.argumentNotes).toEqual(["'path' was read as 'id': model_update takes 'id'"]);

    const asChanges = parse(await call("model_update", { changes: { id: "product.feature.export", description: "two" } }));
    expect(asChanges.argumentNotes).toEqual(["'changes' was read as 'updates': model_update takes 'updates'"]);
    expect(asChanges.counts).toEqual({ staged: 1 });
  });

  it("model_update with attributePatch: null updates what else it was sent", async () => {
    const result = parse(await call("model_update", { id: "product.feature.export", description: "three", attributePatch: null }));
    expect(result.status).toBe("staged");
    expect(result.changedFields).toEqual(["description"]);
    expect(result.argumentNotes).toBeUndefined();
  });

  it("changeset_unstage with ids unstages the element", async () => {
    const result = parse(await call("changeset_unstage", { ids: ["product.feature.export"] }));
    expect(result.argumentNotes).toEqual(["'ids' was read as 'elementId': changeset_unstage takes 'elementId'"]);
    expect(JSON.stringify(result)).toContain("product.feature.export");
  });

  it("an error result carries the note as a text line", async () => {
    const result = await call("model_update", { path: "product.feature.missing", description: "x" });
    expect(result.isError).toBe(true);
    expect(result.content.map((c: any) => c.text).join("\n")).toContain("'path' was read as 'id'");
  });

  it("changeset_activate with id activates the changeset, and says which argument it read (#2171)", async () => {
    await call("changeset_deactivate", {});
    const result = parse(await call("changeset_activate", { id: "plan" }));
    expect(result.argumentNotes).toEqual(["'id' was read as 'changeset': changeset_activate takes 'changeset'"]);
    expect(JSON.stringify(result)).toContain("plan");
  });

  it("changeset_adopt_source_references with from says it read it as against (#2297)", async () => {
    await changesetCreateHandler({ name: "built", description: "As built", rootPath });
    const result = await call("changeset_adopt_source_references", { changeset: "plan", from: "built" });
    expect(result.content.map((c: any) => c.text).join("\n")).toContain("'from' was read as 'against': changeset_adopt_source_references takes 'against'");
  });

  it("a name no tool maps is refused with the arguments it takes", async () => {
    const result = await call("model_update", { id: "product.feature.export", properties: { description: "x" } });
    const text = JSON.stringify(result);
    expect(text).toContain("'properties' is not a field");
    expect(text).toContain("top-level");
  });
});

describe("the shared argument vocabulary (#2171)", () => {
  const tool = (name: string) => {
    const found = registeredTools().find((t) => t.name === name);
    if (!found) throw new Error(`no tool ${name}`);
    return found;
  };
  const parse = (name: string, args: Record<string, unknown>) => registeredInputSchema(name, tool(name).inputSchema).safeParse(args);
  const refusal = (name: string, args: Record<string, unknown>) => {
    const parsed = parse(name, args);
    if (parsed.success) throw new Error("expected the call to be refused");
    return parsed.error.issues[0].message;
  };
  const notes = (name: string, args: Record<string, unknown>) =>
    normalizeToolArguments(name, args, Object.keys(tool(name).inputSchema).concat("rootPath"), tool(name).inputSchema).notes;

  it("records each fragment as its canonical argument, through optional and describe", () => {
    expect(vocabularyArgumentOf(changesetArgument("x"))).toBe("changeset");
    expect(vocabularyArgumentOf(changesetArgument("x").describe("y"))).toBe("changeset");
    expect(vocabularyArgumentOf(elementIdArgument("x", { required: true }).optional())).toBe("id");
    expect(vocabularyArgumentOf(limitArgument("x"))).toBe("limit");
    expect(vocabularyArgumentOf(sectionsArgument(["a", "b"], "x"))).toBe("sections");
    expect(vocabularyArgumentOf(z.string().optional())).toBeUndefined();
  });

  it("builds every tool's changeset, id, detail, sections and limit from the shared fragments", () => {
    for (const t of registeredTools()) {
      for (const argument of ["changeset", "id", "detail", "sections", "limit"] as const) {
        const schema = (t.inputSchema as Record<string, z.ZodType>)[argument];
        if (schema) expect(`${t.name}.${argument}: ${vocabularyArgumentOf(schema)}`).toBe(`${t.name}.${argument}: ${argument}`);
      }
    }
  });

  it("builds since (a git ref) and files from the shared fragments on the tools that take them (#2508, #2531)", () => {
    expect(vocabularyArgumentOf(sinceArgument("x"))).toBe("since");
    expect(vocabularyArgumentOf(filesArgument("x"))).toBe("files");
    for (const name of ["codebase_extract", "codebase_verify"]) expect(vocabularyArgumentOf(tool(name).inputSchema.since as z.ZodType)).toBe("since");
    expect(vocabularyArgumentOf(tool("codebase_verify").inputSchema.files as z.ZodType)).toBe("files");
    // changeset_brief's since is a brief's revision, and codebase_extract's files narrows a re-run: each its own.
    expect(vocabularyArgumentOf(tool("changeset_brief").inputSchema.since as z.ZodType)).toBeUndefined();
    expect(vocabularyArgumentOf(tool("codebase_extract").inputSchema.files as z.ZodType)).toBeUndefined();
  });

  it("reads id as changeset on changeset_activate (the call #2171 reports), and changesetId as changeset on any tool", () => {
    expect(parse("changeset_activate", { id: "plan" })).toMatchObject({ success: true, data: { changeset: "plan" } });
    expect(parse("annotation_list", { changesetId: "plan" })).toMatchObject({ success: true, data: { changeset: "plan" } });
    expect(notes("annotation_list", { changesetId: "plan" })).toEqual(["'changesetId' was read as 'changeset': annotation_list takes 'changeset'"]);
  });

  it("reads an element id under any of its names as the name the tool takes", () => {
    expect(parse("model_show", { elementId: "a.b.c" })).toMatchObject({ success: true, data: { id: "a.b.c" } });
    expect(parse("changeset_unstage", { id: "a.b.c" })).toMatchObject({ success: true, data: { elementId: "a.b.c" } });
    expect(parse("gap_accept", { id: "a.b.c", direction: "outgoing", predicate: "serves", otherType: "api.operation", reason: "r" })).toMatchObject({
      success: true,
      data: { element: "a.b.c" },
    });
  });

  it("reads a page size and one section under their other names", () => {
    expect(parse("model_search", { query: "x", pageSize: 5 })).toMatchObject({ success: true, data: { limit: 5 } });
    expect(parse("changeset_list", { maxResults: 5 })).toMatchObject({ success: true, data: { limit: 5 } });
    expect(parse("changeset_brief", { section: "changes" })).toMatchObject({ success: true, data: { sections: ["changes"] } });
    // codebase_extract takes pageSize itself: it is not read as limit there.
    expect(notes("codebase_extract", { pageSize: 5 })).toEqual([]);
    // It has two page sizes: a maximum asked for is its cards' page size, not its lists' limit.
    expect(parse("codebase_extract", { maxResults: 20 })).toMatchObject({ success: true, data: { pageSize: 20 } });
    expect(parse("codebase_extract", { max: 20 })).toMatchObject({ success: true, data: { pageSize: 20 } });
  });

  it("reads baseOnly and committed as base on every model read (#2164)", () => {
    for (const name of ["model_trace", "model_list", "model_validate", "model_show", "model_search"]) {
      const args = name === "model_trace" || name === "model_show" ? { id: "a.b.c" } : name === "model_search" ? { query: "x" } : {};
      expect(parse(name, { ...args, committed: true })).toMatchObject({ success: true, data: { base: true } });
      expect(notes(name, { ...args, baseOnly: true })).toEqual([`'baseOnly' was read as 'base': ${name} takes 'base'`]);
    }
    // A tool with no base doesn't read them.
    expect(notes("changeset_brief", { committed: true })).toEqual([]);
  });

  it("does not read a name that means something else on a tool", () => {
    // viewer_link's target may be a changeset or an annotation: `id` is not read as its element.
    expect(refusal("viewer_link", { target: "changeset", id: "my-plan" })).toContain("name what to open by its target");
    // model_trace's base is true or false: a git ref sent as since is refused, naming where a ref goes.
    expect(refusal("model_trace", { id: "a.b.c", since: "origin/main" })).toContain("a git ref goes in since on codebase_extract");
  });

  it("base is the shared true-or-false switch; a git ref is since, and changeset_merge's base is its own (#2171)", () => {
    expect(vocabularyArgumentOf(tool("model_trace").inputSchema.base as z.ZodType)).toBe("base");
    expect(vocabularyArgumentOf(tool("changeset_merge").inputSchema.base as z.ZodType)).toBeUndefined();
    expect(parse("model_trace", { id: "a.b.c", base: true })).toMatchObject({ success: true });
    // A string where the switch is expected is refused, naming since and changeset_merge.
    expect(refusal("model_trace", { id: "a.b.c", base: "origin/main" })).toContain("A git ref goes in since (codebase_extract, codebase_verify)");
    // codebase_extract doesn't read base as since: it refuses it, naming since.
    expect(notes("codebase_extract", { base: "origin/main" })).toEqual([]);
    expect(refusal("codebase_extract", { base: "origin/main" })).toContain("is since");
    // changeset_merge's merge base, under its other names.
    expect(parse("changeset_merge", { from: "feature", mergeBase: "abc123" })).toMatchObject({ success: true, data: { base: "abc123" } });
    expect(refusal("changeset_merge", { from: "feature", since: "abc123" })).toContain("doesn't take 'since'");
  });

  it("reads a name only when its value fits the argument it would be read as", () => {
    // changeset_brief takes no base: a branch name sent as base is refused, not read as its since (a brief's revision).
    expect(notes("changeset_brief", { base: "origin/main" })).toEqual([]);
    expect(refusal("changeset_brief", { base: "origin/main" })).toContain("doesn't take 'base'");
  });

  it("refuses an unknown argument naming the closest argument the tool takes and its shape", () => {
    expect(refusal("changeset_activate", { changesetNme: "plan" })).toContain("did you mean 'changeset' (a string) for 'changesetNme'");
    expect(refusal("model_show", { id: "a.b.c", detial: "full" })).toContain("did you mean 'detail' (one of compact, full) for 'detial'");
    expect(refusal("changeset_brief", { sectons: ["changes"] })).toContain("'sections' (a list of values from summary, byLayer");
  });

  it("names the shapes of changeset_adopt_source_references's arguments (#2436)", () => {
    expect(refusal("changeset_adopt_source_references", { againts: "built" })).toContain(
      "did you mean 'against' (a string or an object {changeset, changesetId, base, extracted, code}) for 'againts'"
    );
    expect(refusal("changeset_adopt_source_references", { refrences: [] })).toContain("'references' (a list of objects {id, sourceFile, sourceSymbol, locations})");
  });

  it("refuses a section the tool doesn't take naming the ones it does, and why it has no summary (#2436)", () => {
    const message = refusal("changeset_verify", { sections: ["summary"] });
    expect(message).toContain("sections takes missing, divergent");
    expect(message).toContain("'summary' is not one of them (the counts head every changeset_verify answer");
  });

  it("answers changeset_update sent an element's fields with the calls that change a staged element (#2297)", () => {
    const message = refusal("changeset_update", { id: "api.operation.export", description: "d" });
    expect(message).toContain("changeset_update edits the changeset itself");
    expect(message).toContain("model_update the element with this changeset");
  });
});

describe("describeShape", () => {
  it("says what an argument takes in a few words", () => {
    expect(describeShape(z.string().optional())).toBe("a string");
    expect(describeShape(z.number().int().positive())).toBe("a whole number");
    expect(describeShape(z.boolean())).toBe("true or false");
    expect(describeShape(z.enum(["a", "b"]))).toBe("one of a, b");
    expect(describeShape(z.array(z.string()))).toBe("a list of strings");
    expect(describeShape(z.union([z.literal(true), z.array(z.string())]))).toBe("true or a list of strings");
    expect(describeShape(z.object({ a: z.string(), b: z.number() }))).toBe("an object {a, b}");
  });
});

describe("a boolean sent as a string (#2173)", () => {
  const schema = registeredInputSchema("t", {
    rebaseline: z.union([z.boolean(), z.literal("preview")]).optional(),
    flag: z.boolean().optional(),
    name: z.string().optional(),
    mode: z.enum(["true", "other"]).optional(),
  });

  it("reads \"true\" and \"false\" as booleans for a field that takes a boolean", () => {
    expect(schema.parse({ rebaseline: "true", flag: "false" })).toMatchObject({ rebaseline: true, flag: false });
    expect(schema.parse({ rebaseline: "preview" })).toMatchObject({ rebaseline: "preview" });
  });

  it("leaves a field that takes the string as sent", () => {
    expect(schema.parse({ name: "true", mode: "true" })).toMatchObject({ name: "true", mode: "true" });
  });

  it("still refuses a string that is not a boolean", () => {
    expect(schema.safeParse({ flag: "yes" }).success).toBe(false);
  });
});

describe("verbose is read as detail on the batch writes and changeset_adopt_source_references (#2575)", () => {
  const TOOLS = ["model_add", "model_update", "model_delete", "relationship_add", "relationship_delete", "changeset_adopt_source_references"];
  const byName = new Map(registeredTools().map((tool) => [tool.name, tool]));

  for (const name of TOOLS) {
    it(`${name} takes detail, not verbose, and reads verbose: true as detail: "full" with a note`, () => {
      const tool = byName.get(name)!;
      const accepted = [...Object.keys(tool.inputSchema), "rootPath"];
      expect(accepted).toContain("detail");
      expect(accepted).not.toContain("verbose");
      const { args, notes } = normalizeToolArguments(name, { verbose: true, rootPath: "/x" }, accepted, tool.inputSchema);
      expect(args).toEqual({ detail: "full", rootPath: "/x" });
      expect(notes).toEqual([`'verbose: true' was read as 'detail: "full"': detail is compact (the default) or full`]);
      // Through the registry's schema too: the call parses as detail: "full".
      expect(registeredInputSchema(name, tool.inputSchema).parse({ verbose: true })).toMatchObject({ detail: "full" });
    });
  }

  it("reads verbose: false as the default, compact", () => {
    const tool = byName.get("model_add")!;
    expect(registeredInputSchema("model_add", tool.inputSchema).parse({ verbose: false })).toMatchObject({ detail: "compact" });
  });

  it("refuses a verbose that is not true or false, naming detail", () => {
    const tool = byName.get("relationship_add")!;
    const result = registeredInputSchema("relationship_add", tool.inputSchema).safeParse({ verbose: "all" });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain("'detail'");
  });

  it("leaves a call that sent detail too, so the strict refusal names verbose", () => {
    const tool = byName.get("model_delete")!;
    expect(registeredInputSchema("model_delete", tool.inputSchema).safeParse({ verbose: true, detail: "compact" }).success).toBe(false);
  });
});
