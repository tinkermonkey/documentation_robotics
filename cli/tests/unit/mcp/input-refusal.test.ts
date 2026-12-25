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
import { deferredInputSchema, inputRefusalOf, McpToolRegistry, registeredInputSchema } from "../../../src/mcp/tool-registry.js";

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
    const body = await refusal("gap_accept", { zzUnknown: 1 });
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
