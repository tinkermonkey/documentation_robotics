import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerMcpServer, unregisterMcpServer } from "../../../src/integrations/mcp-config.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dr-mcp-config-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
const read = async () => JSON.parse(await readFile(join(dir, ".mcp.json"), "utf-8"));

describe("registerMcpServer", () => {
  it("creates .mcp.json with the dr stdio server", async () => {
    expect((await registerMcpServer(dir)).status).toBe("added");
    expect((await read()).mcpServers.dr).toEqual({ type: "stdio", command: "dr", args: ["mcp"] });
  });

  it("keeps the project's other servers and other keys", async () => {
    await writeFile(join(dir, ".mcp.json"), JSON.stringify({ extra: 1, mcpServers: { other: { command: "x" } } }));
    await registerMcpServer(dir);
    const config = await read();
    expect(config.extra).toBe(1);
    expect(config.mcpServers.other).toEqual({ command: "x" });
    expect(config.mcpServers.dr.command).toBe("dr");
  });

  it("leaves an existing dr entry as it is", async () => {
    const mine = { command: "node", args: ["my-dr.js"] };
    await writeFile(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { dr: mine } }));
    expect((await registerMcpServer(dir)).status).toBe("already-registered");
    expect((await read()).mcpServers.dr).toEqual(mine);
  });

  it("doesn't touch a file it can't read", async () => {
    await writeFile(join(dir, ".mcp.json"), "{ not json");
    expect((await registerMcpServer(dir)).status).toBe("unreadable");
    expect(await readFile(join(dir, ".mcp.json"), "utf-8")).toBe("{ not json");
  });
});

describe("unregisterMcpServer", () => {
  it("removes its own entry, and the file when nothing else is left", async () => {
    await registerMcpServer(dir);
    expect((await unregisterMcpServer(dir)).status).toBe("removed");
    expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
  });

  it("keeps other servers", async () => {
    await writeFile(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    await registerMcpServer(dir);
    await unregisterMcpServer(dir);
    expect((await read()).mcpServers).toEqual({ other: { command: "x" } });
  });

  it("leaves a dr entry that isn't the one dr writes", async () => {
    const mine = { command: "node", args: ["my-dr.js"] };
    await writeFile(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { dr: mine } }));
    expect((await unregisterMcpServer(dir)).status).toBe("not-registered");
    expect((await read()).mcpServers.dr).toEqual(mine);
  });
});
