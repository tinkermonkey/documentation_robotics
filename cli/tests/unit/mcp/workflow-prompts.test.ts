/**
 * The dr workflows served as MCP prompts: listed by the server, answered with the skill's text,
 * and (for the Copilot-without-plugin case) complete without any file copied into the project.
 */
import { describe, it, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDrMcpServer } from "../../../src/mcp/central-mcp.js";
import { skillBody } from "../../../src/mcp/workflow-prompts.js";

async function connect() {
  const server = await createDrMcpServer();
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe("workflow prompts", () => {
  it("lists extract and plan", async () => {
    const client = await connect();
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual(["extract", "plan", "verify"]);
  });

  it("serves the extract workflow with the user's arguments", async () => {
    const client = await connect();
    const result = await client.getPrompt({ name: "extract", arguments: { path: "services/api", since: "v1.2" } });
    const text = (result.messages[0].content as { text: string }).text;
    expect(text).toContain("in services/api, since v1.2");
    expect(text).toContain("## 4. Decide every card");
    expect(text).not.toContain("triggers:");
    expect(text).not.toContain("Generated from");
  });

  it("serves the verify workflow, read-only", async () => {
    const client = await connect();
    const result = await client.getPrompt({ name: "verify", arguments: { layers: "api" } });
    const text = (result.messages[0].content as { text: string }).text;
    expect(text).toContain("for the layers api");
    expect(text).toContain("read-only");
    expect(text).toContain("codebase_verify");
    expect(text).not.toContain("changeset_create");
  });

  it("serves the plan workflow", async () => {
    const client = await connect();
    const result = await client.getPrompt({ name: "plan", arguments: { change: "let admins export orders" } });
    const text = (result.messages[0].content as { text: string }).text;
    expect(text).toContain("let admins export orders");
    expect(text).toContain("changeset_create");
  });

  it("strips frontmatter and the generated-file note from a skill", () => {
    expect(skillBody("---\nname: x\n---\n\n<!-- Generated -->\n\n# Title\nbody\n")).toBe("# Title\nbody");
  });
});
