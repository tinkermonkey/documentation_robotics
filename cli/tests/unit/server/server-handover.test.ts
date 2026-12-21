/**
 * The central server's side of `dr serve --restart` (#2369): `POST /server/handover` behind the token,
 * `/health` saying it can hand over, and once handed over, API calls told to retry (503) and MCP
 * calls told to reconnect (404, which the dr mcp bridge answers by finding the next process).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import type { HandoverResult } from "../../../src/server/central-server-contract.js";
import { getCliBundledSpecVersion } from "../../../src/utils/spec-version.js";
import { startTestFarmServer, type TestFarmServer } from "../../helpers/test-farm-server.js";

let rootPath: string;
let server: TestFarmServer | undefined;

beforeEach(async () => {
  const dir = join(tmpdir(), `dr-server-handover-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Handover Test", version: "0.1.0", specVersion: getCliBundledSpecVersion() });
});

afterEach(async () => {
  await server?.stop();
  server = undefined;
  await rm(rootPath, { recursive: true, force: true });
});

const result: HandoverResult = {
  handedOver: true,
  pid: 1,
  port: 8080,
  cliVersion: "0.23.0",
  waitedFor: { requests: 0, drBotTurns: 0 },
  waitedMs: 0,
  reconnecting: { tabs: 0, mcpSessions: 0 },
};

const post = (body: unknown, headers: Record<string, string>) =>
  server!.raw("/server/handover", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });

describe("POST /server/handover", () => {
  it.serial("needs the token, passes the wait on, and /health says the process can hand over", async () => {
    const asked: number[] = [];
    server = await startTestFarmServer(rootPath, {
      central: { onHandover: async ({ waitMs }) => (asked.push(waitMs), result) },
    });
    expect((await post({ waitMs: 5 }, {})).status).toBe(401);
    expect(asked).toEqual([]);

    const answer = await post({ waitMs: 5000 }, server.auth);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual(result);
    expect(asked).toEqual([5000]);

    const health = (await (await server.raw("/health", { headers: {} })).json()) as { handover?: boolean };
    expect(health.handover).toBe(true);
  });

  it.serial("says 501 when the process has no handover", async () => {
    server = await startTestFarmServer(rootPath);
    expect((await post({ waitMs: 0 }, server.auth)).status).toBe(501);
    const health = (await (await server.raw("/health", { headers: {} })).json()) as { handover?: boolean };
    expect(health.handover).toBeUndefined();
  });

  it.serial("once closed, refuses API calls with 503 and MCP calls with 404", async () => {
    server = await startTestFarmServer(rootPath);
    expect((await server.request("/model")).status).toBe(200);
    server.server.setHandoverState("closed");
    const api = await server.request("/model");
    expect(api.status).toBe(503);
    expect(((await api.json()) as { error: string }).error).toContain("handing over");
    const mcp = await server.raw("/mcp", { method: "POST", headers: { ...server.auth, "content-type": "application/json" }, body: "{}" });
    expect(mcp.status).toBe(404);
    expect(await mcp.text()).toContain("reconnect");
    server.server.setHandoverState("open");
    expect((await server.request("/model")).status).toBe(200);
  });
});
