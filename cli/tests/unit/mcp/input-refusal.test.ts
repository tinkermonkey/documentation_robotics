/**
 * A call a tool refuses on its input is answered through the shared error path (#2590): an isError
 * result of {error, category, suggestions}, not the MCP SDK's `Input validation error` text. The
 * contract test (tool-contract.test.ts) checks the shape for every tool; this file reads what the
 * answers say for the refusals agents make.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { deferredInputSchema, inputRefusalOf, McpToolRegistry, registeredInputSchema, registeredTools } from "../../../src/mcp/tool-registry.js";
import { ONE_OR_SEVERAL } from "../../../src/mcp/strict-schema.js";

let client: Client;

beforeEach(async () => {
  const server = new McpServer({ name: "dr-test", version: "0.0.0" });
  new McpToolRegistry().registerAll(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
});

async function refusal(name: string, args?: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).toBe(true);
  const text = (result.content as Array<{ text: string }>)[0].text;
  expect(text).not.toContain("Input validation error");
  return JSON.parse(text) as { error: string; category: string; suggestions: string[] };
}

describe("a refused call is the shared error shape (#2590)", () => {
  it("a union argument sent the wrong kind of value says what it takes, not one form's refusal", async () => {
    const body = await refusal("codebase_index", { crossRepo: "/other/repo" });
    expect(body.error).toContain("'crossRepo' can't take that value");
    expect(body.error).not.toContain("expected false");
    expect(body.error).toContain("list");
    const merge = await refusal("changeset_merge", { acceptPairings: 12345 });
    expect(merge.error).not.toContain("expected true.");
    expect(merge.error).toContain("'acceptPairings' can't take that value");
  });

  it("an argument the tool doesn't take names it, the nearest match and what the tool takes", async () => {
    const body = await refusal("changeset_create", { name: "a", intnt: "x" });
    expect(body.category).toBe("user");
    expect(body.error).toContain("doesn't take 'intnt'");
    expect(body.suggestions[0]).toBe("Did you mean 'intent' (a string) for 'intnt'?");
    expect(body.suggestions).toContain("changeset_create takes: name (required), intent, description, activate, dependsOn, rootPath");
  });

  it("a wrong type names the argument and what it takes", async () => {
    const body = await refusal("changeset_create", { name: 5 });
    expect(body.error).toBe("changeset_create: 'name': expected string, received number.");
    expect(body.suggestions).toContain("'name' takes a string");
  });

  it("a missing required argument says it is needed, and a call with no arguments is read as one with none", async () => {
    expect((await refusal("changeset_create", {})).error).toBe("changeset_create needs 'name'.");
    const bare = await refusal("changeset_create");
    expect(bare.error).toBe("changeset_create needs 'name'.");
    expect(bare.suggestions).toContain("Send 'name' as a string");
    // A tool that needs no argument answers a call that sends none.
    const status = await client.callTool({ name: "chat_status" });
    expect((status.content as Array<{ text: string }>)[0].text).not.toContain("Input validation error");
  });

  it("a bad key inside a list item names the item, the keys it takes and the nearest match", async () => {
    const body = await refusal("model_add", { elements: [{ layer: "product", type: "feature", name: "x", descripton: "d" }] });
    expect(body.error).toContain("doesn't take 'descripton'");
    expect(body.suggestions).toContain("Did you mean 'description' (a string) for 'descripton'?");
    expect(body.suggestions.some((item) => item.startsWith("elements[0] takes: layer, type, name"))).toBe(true);
  });

  it("a union that fails says what its closest form refused, not 'Invalid input'", async () => {
    const body = await refusal("codebase_index", { crossRepo: [{ codebase: "/x", modle: "y" }] });
    expect(body.error).toContain("modle");
    expect(body.error).not.toContain("Invalid input");
  });

  it("an unknown argument is said first, with the others counted past five", async () => {
    const body = await refusal("gap_accept", { zzUnknown: 1, direction: 1, predicate: 1, otherType: 1, reason: 1, decidedBy: 1 });
    expect(body.error.startsWith("gap_accept doesn't take 'zzUnknown'")).toBe(true);
    expect(body.error).toContain("And 1 more.");
  });

  it("registeredInputSchema still fails to parse, and deferredInputSchema carries the refusal instead", () => {
    const shape = { name: z.string() };
    expect(registeredInputSchema("t", shape).safeParse({ name: 1 }).success).toBe(false);
    const parsed = deferredInputSchema("t", shape).safeParse({ name: 1, rootPath: "/x" });
    expect(parsed.success).toBe(true);
    const refused = inputRefusalOf(parsed.data);
    expect(refused?.message).toBe("t: 'name': expected string, received number.");
    expect(refused?.suggestions).toContain("t takes: name (required), rootPath");
    expect((parsed.data as { rootPath?: string }).rootPath).toBe("/x");
    expect(inputRefusalOf(deferredInputSchema("t", shape).parse({ name: "a" }))).toBeUndefined();
  });
});

describe("a write tool that takes one or several says both forms when a refusal is about which (#2474)", () => {
  const BOTH_FORMS = "or several as updates: [{id, and its fields}]";

  it("changes that are not a list of updates are not an argument, and both forms are named", async () => {
    for (const args of [
      { changes: "tightened the wording" },
      { id: "a.b.c", changes: "tightened the wording" },
      { id: "a.b.c", changes: { description: "d" } },
      { changes: { description: "d" } },
    ]) {
      const body = await refusal("model_update", args);
      expect(body.error).toContain("model_update doesn't take 'changes' (send one update as id");
      expect(body.error).toContain(BOTH_FORMS);
      expect(body.suggestions[0]).toStartWith("Send one update as id");
    }
  });

  it("a list name a tool doesn't take gets its forms, not 'did you mean changeset'", async () => {
    for (const [tool, key, forms] of [
      ["model_add", "changes", "several as elements:"],
      ["model_add", "updates", "several as elements:"],
      ["model_delete", "changes", "several as ids:"],
      ["relationship_add", "changes", "several as relationships:"],
      ["relationship_delete", "elements", "several as relationships:"],
      ["changeset_unstage", "items", "several as changes:"],
    ]) {
      const body = await refusal(tool, { [key]: [] });
      expect(body.error).toContain(`${tool} doesn't take '${key}'`);
      expect(body.error).toContain(forms);
      expect(body.error).not.toContain("'changeset' (");
    }
  });

  it("another wrong key in the same call still gets its nearest match", async () => {
    const body = await refusal("relationship_add", { items: [], sorce: "a.b.c" });
    expect(body.error).toContain("several as relationships:");
    expect(body.error).toContain("did you mean 'source' (a string) for 'sorce'?");
  });

  it("links sent to a tool that writes elements are pointed at the relationship tools, not at its own forms", async () => {
    for (const tool of ["model_update", "model_delete"]) {
      const body = await refusal(tool, { id: "a.b.c", relationships: [] });
      expect(body.error).toContain("relationship_delete");
      expect(body.error).not.toContain("or several as");
    }
    const misspelled = await refusal("model_delete", { id: "a.b.c", relationships: [], cascde: true });
    expect(misspelled.error).toContain("did you mean 'cascade'");
    const both = await refusal("model_update", { id: "a.b.c", relationships: [], changes: "d" });
    expect(both.error).toContain("relationship_delete");
    expect(both.error).toContain("or several as updates:");
  });

  it("a bad item of a list sent as changes is refused as that item", async () => {
    const body = await refusal("model_update", { changes: [{ id: "a.b.c", description: "d" }, { description: "d" }] });
    expect(body.error).toContain("updates[1].id");
  });

  it("the single and the list form of every tool in the table are accepted by its schema", () => {
    const link = { source: "a.b.c", predicate: "realizes", target: "a.b.d" };
    const element = { layer: "motivation", type: "goal", name: "g" };
    const gap = { element: "a.b.c", direction: "outgoing", predicate: "accesses", otherType: "data-model.objectschema" };
    const examples: Record<string, Array<Record<string, unknown>>> = {
      gap_accept: [{ ...gap, reason: "r" }, { gaps: [{ ...gap, reason: "r" }] }],
      gap_reopen: [gap, { gaps: [gap] }],
      model_add: [element, { elements: [element], relationships: [link] }],
      model_update: [{ id: "a.b.c", description: "d" }, { updates: [{ id: "a.b.c", description: "d" }] }],
      model_delete: [{ id: "a.b.c" }, { ids: ["a.b.c"] }],
      relationship_add: [link, { relationships: [link] }],
      relationship_delete: [{ source: "a.b.c", target: "a.b.d" }, { relationships: [link] }],
      changeset_unstage: [{ elementId: "a.b.c" }, { source: "a.b.c" }, { changes: [{ elementId: "a.b.c" }, link] }],
    };
    // A new entry needs an example here.
    expect(Object.keys(examples).sort()).toEqual(Object.keys(ONE_OR_SEVERAL).sort());
    for (const tool of registeredTools()) {
      for (const example of examples[tool.name] ?? []) {
        expect(registeredInputSchema(tool.name, tool.inputSchema).safeParse(example).success).toBe(true);
      }
    }
  });

  it("a list argument, or an item of it, that isn't one says both forms", async () => {
    for (const [tool, args, forms] of [
      ["model_update", { updates: { id: "a.b.c" } }, BOTH_FORMS],
      ["model_add", { elements: "orders" }, "several as elements:"],
      ["model_delete", { ids: "a.b.c" }, "several as ids:"],
      ["relationship_add", { relationships: {} }, "several as relationships:"],
      ["changeset_unstage", { changes: [3] }, "several as changes:"],
      ["gap_accept", { gaps: { element: "a.b.c" } }, "several as gaps:"],
      ["gap_reopen", { gaps: "a.b.c" }, "several as gaps:"],
    ] as const) {
      const body = await refusal(tool, args);
      expect(body.error).toContain(forms);
    }
  });

  it("a bad field inside an item is about that field, not the form", async () => {
    const body = await refusal("model_update", { updates: [{ id: "a.b.c", sourceProvenance: "guessed" }] });
    expect(body.error).not.toContain(BOTH_FORMS);
  });

  it("every list named is an argument of its tool", () => {
    const shapes = new Map(registeredTools().map((tool) => [tool.name, Object.keys(tool.inputSchema)]));
    for (const [tool, { lists }] of Object.entries(ONE_OR_SEVERAL)) {
      for (const list of lists) expect(shapes.get(tool)).toContain(list);
    }
  });
});
