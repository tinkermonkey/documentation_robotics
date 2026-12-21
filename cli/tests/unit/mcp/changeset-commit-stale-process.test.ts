/**
 * A DR process whose installed CLI changed under it (#2181): changeset_commit_preview writes nothing,
 * so it is never refused for it; only the landing is, and every refusal names the installed CLI's
 * command that finishes the write. Driven through a real MCP client over an in-memory transport.
 * The guard is process-wide, so every test here is serial and turns it off again.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { McpToolRegistry } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { enableRunningCodeGuard, type RunningCodeDrift } from "../../../src/utils/running-code.js";

const drift: RunningCodeDrift = {
  reason: "version",
  running: "0.20.0",
  installed: { version: "0.21.0", spec: "0.21.0" },
};

let rootPath: string;
let client: Client | undefined;

function parse(result: any): any {
  return JSON.parse(result.content[0].text);
}

async function connect(): Promise<Client> {
  const server = new McpServer({ name: "dr-test", version: "0.0.0" });
  new McpToolRegistry().registerAll(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  return client;
}

async function statusOf(name: string): Promise<string> {
  const model = await Model.load(rootPath, { lazyLoad: false });
  return (await new StagingAreaManager(rootPath, model).list()).find((c) => c.name === name)!.status;
}

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-mcp-stale-process-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Stale Process Test Model", version: "0.1.0" });
  // The plan is staged before the process is told its CLI changed.
  await changesetCreateHandler({ name: "export-orders", description: "Admins export orders as CSV", rootPath });
  await modelAddHandler({ layer: "application", type: "applicationfunction", name: "export-orders", rootPath });
  await modelAddHandler({ layer: "application", type: "applicationfunction", name: "export-invoices", rootPath });
});

afterEach(async () => {
  enableRunningCodeGuard(false);
  await client?.close();
  client = undefined;
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("changeset_commit_preview on a process whose installed CLI changed (#2181)", () => {
  it.serial("answers: it writes nothing, so it is never refused", async () => {
    const c = await connect();
    enableRunningCodeGuard(true, async () => drift);
    const shown = await c.callTool({ name: "changeset_commit_preview", arguments: { changeset: "export-orders", rootPath } });
    expect(shown.isError).toBeFalsy();
    const answer = parse(shown);
    expect(answer.status).toBe("ready-to-commit");
    expect(answer.summary).toContain("Changes: 2");
    expect(answer.filesToCommit.length).toBeGreaterThan(0);
    expect(await statusOf("export-orders")).toBe("staged");
  });

  it.serial("answers for a part of the plan too, which it makes as a changeset and discards", async () => {
    const c = await connect();
    enableRunningCodeGuard(true, async () => drift);
    const shown = await c.callTool({
      name: "changeset_commit_preview",
      arguments: { changeset: "export-orders", ids: ["application.applicationfunction.export-orders"], rootPath },
    });
    expect(shown.isError).toBeFalsy();
    expect(parse(shown).status).toBe("ready-to-commit");
    const model = await Model.load(rootPath, { lazyLoad: false });
    expect((await new StagingAreaManager(rootPath, model).list()).map((c) => c.name)).toEqual(["export-orders"]);
  });

  it.serial("still refuses the landing, naming the command that lands it, and writes nothing", async () => {
    const c = await connect();
    enableRunningCodeGuard(true, async () => drift);
    const landed = await c.callTool({ name: "changeset_commit", arguments: { changeset: "export-orders", rootPath } });
    expect(landed.isError).toBe(true);
    const text = (landed.content as Array<{ text: string }>)[0].text;
    expect(text).toContain("runs CLI 0.20.0, and CLI 0.21.0 is installed now");
    expect(text).toContain("dr changeset apply <name>");
    expect(text).toContain("dr serve --restart");
    expect(await statusOf("export-orders")).toBe("staged");
  });

  it.serial("refuses a part's landing too, and leaves no part changeset behind", async () => {
    const c = await connect();
    enableRunningCodeGuard(true, async () => drift);
    const landed = await c.callTool({
      name: "changeset_commit",
      arguments: { changeset: "export-orders", ids: ["application.applicationfunction.export-orders"], rootPath },
    });
    expect(landed.isError).toBe(true);
    // The CLI can't choose a part, so the command it names says it lands the whole changeset.
    const text = JSON.stringify(landed.content);
    expect(text).toContain("dr changeset apply");
    expect(text).toContain("cannot choose a part");
    const model = await Model.load(rootPath, { lazyLoad: false });
    expect((await new StagingAreaManager(rootPath, model).list()).map((c) => c.name)).toEqual(["export-orders"]);
  });
});

describe("a write refused on a process whose installed CLI changed names the CLI command for it (#2181)", () => {
  it.serial("model_add names dr add, relationship_add dr relationship add, changeset_create dr changeset create", async () => {
    const c = await connect();
    enableRunningCodeGuard(true, async () => drift);
    const refused = async (name: string, args: Record<string, unknown>) => {
      const result = await c.callTool({ name, arguments: { ...args, rootPath } });
      expect(result.isError).toBe(true);
      return (result.content as Array<{ text: string }>)[0].text;
    };
    const add = await refused("model_add", { layer: "application", type: "applicationfunction", name: "export-pdf" });
    expect(add).toContain("`dr add <layer> <type> <name>");
    expect(add).toContain("dr serve --restart");
    expect(await refused("relationship_add", {
      source: "application.applicationfunction.export-orders",
      predicate: "depends-on",
      target: "application.applicationfunction.export-invoices",
    })).toContain("`dr relationship add <source> <target> --predicate");
    expect(await refused("changeset_create", { name: "another-plan" })).toContain("`dr changeset create <name> --intent");
  });

  it.serial("model_update on the base model names the process and the restart, not the model directory (#2365)", async () => {
    const c = await connect();
    await c.callTool({ name: "changeset_deactivate", arguments: { rootPath } });
    const added = await c.callTool({
      name: "model_add",
      arguments: { layer: "application", type: "applicationfunction", name: "export-pdf", rootPath },
    });
    expect(added.isError).toBeFalsy();
    enableRunningCodeGuard(true, async () => drift);
    const result = await c.callTool({
      name: "model_update",
      arguments: { id: "application.applicationfunction.export-pdf", description: "Exports a PDF", rootPath },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toContain("The shared DR process (pid");
    expect(text).toContain("runs CLI 0.20.0, and CLI 0.21.0 is installed now");
    expect(text).toContain("dr update <id>");
    expect(text).toContain("dr serve --restart");
    expect(text).not.toContain("model directory is writable");
    expect(text).not.toContain("Failed to persist changes");
  });

  it.serial("reads still answer", async () => {
    const c = await connect();
    enableRunningCodeGuard(true, async () => drift);
    const listed = await c.callTool({ name: "changeset_list", arguments: { rootPath } });
    expect(listed.isError).toBeFalsy();
  });
});
