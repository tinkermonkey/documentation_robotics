/**
 * The dr mcp bridge hands its session to a process on the installed CLI after an upgrade (#2181):
 * before the next tool call it compares the installed CLI with the version its process recorded,
 * asks `ensureCentralServer` for a process on the installed one, ends its session on the old process
 * and replays the client's initialize on the new one, so the call is answered by the installed CLI.
 * The two central processes are fake streamable-HTTP MCP servers on real ports.
 * (`application.applicationfunction.hand-over-if-upgraded`)
 */

import { afterEach, describe, expect, it } from "bun:test";
import http from "node:http";
import { PassThrough } from "node:stream";
import { HANDOVER_RETRY_MS, runMcpStdioBridge } from "../../../src/mcp/stdio-bridge.js";
import type { EnsureCentralServerOptions, EnsuredCentralServer } from "../../../src/server/central-mcp-contract.js";

interface FakeProcess {
  name: string;
  port: number;
  methods: string[];
  deletes: number;
  /** Answers the tool call named `slow` that is being held (it streams its answer, as the real /mcp does). */
  release(): void;
  close(): Promise<void>;
}

const open: FakeProcess[] = [];

/** A central process's `/mcp`, answering initialize, tool calls (with its own name) and the end of a session. */
async function fakeProcess(name: string, options: { failInitialize?: boolean; failDelete?: boolean; hangInitialize?: boolean } = {}): Promise<FakeProcess> {
  const methods: string[] = [];
  const state = { deletes: 0 };
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.method === "DELETE") {
        state.deletes++;
        res.writeHead(options.failDelete ? 500 : 200).end();
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const message = JSON.parse(body);
      methods.push(message.method);
      if (message.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      if (message.method === "initialize" && options.hangInitialize) return; // busy with an earlier call: never answers
      if (message.method === "initialize" && options.failInitialize) {
        res.writeHead(500).end("this process can't serve a session");
        return;
      }
      if (message.method === "tools/call" && message.params?.name === "slow") {
        // Streams, like the real /mcp: the POST is answered at once and the result follows.
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": open\n\n");
        void gate.then(() => {
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: name }] } })}\n\n`);
          res.end();
        });
        return;
      }
      const result =
        message.method === "initialize"
          ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: "0" } }
          : { content: [{ type: "text", text: name }] };
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `${name}-session` });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const fake: FakeProcess = {
    name,
    port: (server.address() as { port: number }).port,
    methods,
    get deletes() {
      return state.deletes;
    },
    release: () => release(),
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
  open.push(fake);
  return fake;
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

afterEach(async () => {
  for (const fake of open.splice(0)) await fake.close();
});

function recordOf(fake: FakeProcess, cliVersion: string): EnsuredCentralServer {
  return {
    record: {
      farmRoot: "/farm",
      pid: fake.port,
      port: fake.port,
      cliVersion,
      startedAt: new Date().toISOString(),
      tokenPath: "/farm/token",
    },
    token: "token",
    started: false,
  };
}

/** A bridge over streams, and a client that sends it requests and reads its answers. */
function harness(options: {
  ensure: (options?: EnsureCentralServerOptions) => Promise<EnsuredCentralServer>;
  installed: { version: string | null };
  now?: () => number;
  servingNote?: string;
  fetchHealth?: (record: any, token: string | null) => Promise<any>;
  replayTimeoutMs?: number;
}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const log: string[] = [];
  const answers = new Map<number, (message: any) => void>();
  const seen: any[] = [];
  let buffer = "";
  stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const message = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      seen.push(message);
      answers.get(message.id)?.(message);
    }
  });
  const finished = runMcpStdioBridge({
    ensure: options.ensure,
    installedVersion: async () => options.installed.version,
    ...(options.now ? { now: options.now } : {}),
    ...(options.fetchHealth ? { fetchHealth: options.fetchHealth } : {}),
    ...(options.replayTimeoutMs ? { replayTimeoutMs: options.replayTimeoutMs } : {}),
    ...(options.servingNote ? { servingNote: options.servingNote } : {}),
    stdin,
    stdout,
    log: (line) => log.push(line),
    cwd: "/scratch",
    env: {},
  });
  const request = (id: number, method: string, params: unknown): Promise<any> => {
    const answered = new Promise<any>((resolve) => answers.set(id, resolve));
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return answered;
  };
  const start = async () => {
    await request(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  };
  const callTool = async (id: number, name: string): Promise<string> => (await request(id, "tools/call", { name, arguments: {} })).result.content[0].text;
  const call = (id: number): Promise<string> => callTool(id, "model_info");
  const stop = async () => {
    stdin.end();
    await finished;
  };
  return { start, call, callTool, stop, log, seen };
}

describe("the dr mcp bridge after an upgrade (#2181)", () => {
  it("stays on its process while the installed CLI is the one the process runs", async () => {
    const old = await fakeProcess("old");
    const asked: Array<EnsureCentralServerOptions | undefined> = [];
    const installed = { version: "0.20.0" as string | null };
    const bridge = harness({ installed, ensure: async (o) => (asked.push(o), recordOf(old, "0.20.0")) });
    await bridge.start();
    expect(await bridge.call(2)).toBe("old");
    expect(await bridge.call(3)).toBe("old");
    await bridge.stop();
    expect(asked).toHaveLength(1);
    expect(bridge.log.join("\n")).not.toContain("handing this session");
  });

  it("hands the session to a process on the installed CLI before the next tool call, and ends it on the old one", async () => {
    const old = await fakeProcess("old");
    const fresh = await fakeProcess("fresh");
    const asked: Array<string | undefined> = [];
    const installed = { version: "0.20.0" as string | null };
    const bridge = harness({
      installed,
      ensure: async (o) => {
        asked.push(o?.cliVersion);
        return o?.cliVersion === "0.21.0" ? recordOf(fresh, "0.21.0") : recordOf(old, "0.20.0");
      },
    });
    await bridge.start();
    expect(await bridge.call(2)).toBe("old");

    installed.version = "0.21.0"; // the CLI is upgraded in place under the running session
    expect(await bridge.call(3)).toBe("fresh");
    expect(await bridge.call(4)).toBe("fresh");
    await bridge.stop();

    expect(asked).toEqual([undefined, "0.21.0"]);
    expect(old.deletes).toBe(1);
    // The client's initialize was replayed to the new process, and its answer never reached the client.
    expect(fresh.methods.slice(0, 2)).toEqual(["initialize", "notifications/initialized"]);
    expect(bridge.seen.filter((m) => m.id !== undefined).map((m) => m.id)).toEqual([1, 2, 3, 4]);
    expect(bridge.log.join("\n")).toContain("CLI 0.21.0 is installed and the DR process runs 0.20.0");
  });

  it("stays on the old process, once, when no process on the installed CLI can be started", async () => {
    const old = await fakeProcess("old");
    let asked = 0;
    const installed = { version: "0.20.0" as string | null };
    const bridge = harness({
      installed,
      ensure: async (o) => {
        if (!o?.cliVersion) return recordOf(old, "0.20.0");
        asked++;
        throw new Error("the DR process did not start");
      },
    });
    await bridge.start();
    installed.version = "0.21.0";
    expect(await bridge.call(2)).toBe("old");
    expect(await bridge.call(3)).toBe("old");
    await bridge.stop();
    // Tried once for 0.21.0: the old process's refusals name the CLI commands meanwhile.
    expect(asked).toBe(1);
    expect(old.deletes).toBe(1); // ended by the bridge closing, not by a handover
    expect(bridge.log.join("\n")).toContain("could not hand this session to a process on CLI 0.21.0");
  });

  it("stays when ensureCentralServer answers with the same process, and does not ask again for that version", async () => {
    const old = await fakeProcess("old");
    let asked = 0;
    const installed = { version: "0.20.0" as string | null };
    const bridge = harness({
      installed,
      ensure: async (o) => {
        if (o?.cliVersion) asked++;
        return recordOf(old, "0.20.0");
      },
    });
    await bridge.start();
    installed.version = "0.21.0";
    expect(await bridge.call(2)).toBe("old");
    expect(await bridge.call(3)).toBe("old");
    await bridge.stop();
    expect(asked).toBe(1);
  });

  it("does nothing when the installed CLI can't be read", async () => {
    const old = await fakeProcess("old");
    let asked = 0;
    const installed = { version: null as string | null };
    const bridge = harness({ installed, ensure: async () => (asked++, recordOf(old, "0.20.0")) });
    await bridge.start();
    expect(await bridge.call(2)).toBe("old");
    await bridge.stop();
    expect(asked).toBe(1);
  });
  it("keeps the old session open for a call still running on it, and answers that call", async () => {
    const old = await fakeProcess("old");
    const fresh = await fakeProcess("fresh");
    const installed = { version: "0.20.0" as string | null };
    const bridge = harness({
      installed,
      ensure: async (o) => (o?.cliVersion === "0.21.0" ? recordOf(fresh, "0.21.0") : recordOf(old, "0.20.0")),
    });
    await bridge.start();
    const slow = bridge.callTool(2, "slow");
    await until(() => old.methods.filter((m) => m === "tools/call").length === 1);

    installed.version = "0.21.0"; // upgraded while the slow call runs
    expect(await bridge.call(3)).toBe("fresh");
    expect(old.deletes).toBe(0); // the session is not ended under the running call

    old.release();
    expect(await slow).toBe("old");
    await until(() => old.deletes === 1); // ended once it was answered
    await bridge.stop();
  });

  it("stays on the old process, still usable, when the new one won't initialize", async () => {
    const old = await fakeProcess("old");
    const broken = await fakeProcess("broken", { failInitialize: true });
    const installed = { version: "0.20.0" as string | null };
    const bridge = harness({
      installed,
      ensure: async (o) => (o?.cliVersion === "0.21.0" ? recordOf(broken, "0.21.0") : recordOf(old, "0.20.0")),
    });
    await bridge.start();
    installed.version = "0.21.0";
    expect(await bridge.call(2)).toBe("old");
    expect(await bridge.call(3)).toBe("old");
    expect(old.deletes).toBe(0); // its session was never ended
    await bridge.stop();
    expect(old.deletes).toBe(1);
    expect(bridge.log.join("\n")).toContain("could not hand this session to a process on CLI 0.21.0");
  });

  it("says at startup which process it bridges to, its CLI version and why", async () => {
    const old = await fakeProcess("old");
    const bridge = harness({ installed: { version: "0.20.0" }, ensure: async () => recordOf(old, "0.20.0"), servingNote: "bridging, as this binary is the installed dr" });
    await bridge.start();
    await bridge.stop();
    const line = bridge.log.find((l) => l.startsWith("bridging to the shared DR process"));
    expect(line).toContain(`port ${old.port}`);
    expect(line).toContain("which serves CLI 0.20.0");
    expect(line).toContain("bridging, as this binary is the installed dr");
  });
});

describe("a handover that fails is tried again after a minute (#2234)", () => {
  it("does not try again on every call, and does once the minute has passed", async () => {
    const old = await fakeProcess("old");
    const fresh = await fakeProcess("fresh");
    let attempts = 0;
    let clock = 1_000_000;
    const installed = { version: "0.20.0" as string | null };
    const bridge = harness({
      installed,
      now: () => clock,
      ensure: async (o) => {
        if (!o?.cliVersion) return recordOf(old, "0.20.0");
        attempts++;
        if (attempts === 1) throw new Error("another caller is starting it");
        return recordOf(fresh, "0.21.0");
      },
    });
    await bridge.start();
    installed.version = "0.21.0";
    expect(await bridge.call(2)).toBe("old");
    expect(await bridge.call(3)).toBe("old");
    expect(attempts).toBe(1);
    clock += HANDOVER_RETRY_MS - 1;
    expect(await bridge.call(4)).toBe("old");
    expect(attempts).toBe(1);
    clock += 2;
    expect(await bridge.call(5)).toBe("fresh");
    expect(attempts).toBe(2);
    // Moved: never tried again for this version.
    clock += 10 * HANDOVER_RETRY_MS;
    expect(await bridge.call(6)).toBe("fresh");
    await bridge.stop();
    expect(attempts).toBe(2);
    expect(bridge.log.join("\n")).toContain("is tried again in about a minute");
  });

  it("tries again after a minute when ensureCentralServer kept the same process, which is a failed handover", async () => {
    const old = await fakeProcess("old");
    let attempts = 0;
    let clock = 5_000_000;
    const installed = { version: "0.20.0" as string | null };
    const bridge = harness({
      installed,
      now: () => clock,
      ensure: async (o) => {
        if (o?.cliVersion) attempts++;
        return recordOf(old, "0.20.0");
      },
    });
    await bridge.start();
    installed.version = "0.21.0";
    await bridge.call(2);
    await bridge.call(3);
    expect(attempts).toBe(1);
    clock += HANDOVER_RETRY_MS + 1;
    await bridge.call(4);
    expect(attempts).toBe(2);
    await bridge.stop();
  });

  it("does not start another process on every call when the one that came up is older than the installed CLI", async () => {
    const old = await fakeProcess("old");
    const behind = await fakeProcess("behind");
    let attempts = 0;
    let clock = 9_000_000;
    const installed = { version: "0.20.0" as string | null };
    const bridge = harness({
      installed,
      now: () => clock,
      ensure: async (o) => {
        if (!o?.cliVersion) return recordOf(old, "0.20.0");
        attempts++;
        return recordOf(behind, "0.20.5"); // a build behind its package.json
      },
    });
    await bridge.start();
    installed.version = "0.21.0";
    expect(await bridge.call(2)).toBe("behind");
    clock += 10 * HANDOVER_RETRY_MS;
    expect(await bridge.call(3)).toBe("behind");
    await bridge.stop();
    expect(attempts).toBe(1);
  });
});

describe("a session that can't be ended on the process it left (#2234)", () => {
  it("is logged, and the handover still completes", async () => {
    const old = await fakeProcess("old", { failDelete: true });
    const fresh = await fakeProcess("fresh");
    const installed = { version: "0.20.0" as string | null };
    const bridge = harness({
      installed,
      ensure: async (o) => (o?.cliVersion === "0.21.0" ? recordOf(fresh, "0.21.0") : recordOf(old, "0.20.0")),
    });
    await bridge.start();
    installed.version = "0.21.0";
    expect(await bridge.call(2)).toBe("fresh");
    await until(() => old.deletes === 1);
    await until(() => bridge.log.some((l) => l.includes("could not end the session on the DR process it left")));
    await bridge.stop();
  });
});

describe("a process that does not answer the replayed initialize says whether it is busy (#2397)", () => {
  async function attempt(health: unknown): Promise<string> {
    const old = await fakeProcess("old");
    const stuck = await fakeProcess("stuck", { hangInitialize: true });
    const installed = { version: "0.20.0" as string | null };
    const bridge = harness({
      installed,
      replayTimeoutMs: 150,
      fetchHealth: async () => health,
      ensure: async (o) => (o?.cliVersion === "0.21.0" ? recordOf(stuck, "0.21.0") : recordOf(old, "0.20.0")),
    });
    await bridge.start();
    installed.version = "0.21.0";
    expect(await bridge.call(2)).toBe("old"); // the session stays where it was
    await bridge.stop();
    return bridge.log.join("\n");
  }

  it("names the tool call the process is still running", async () => {
    const log = await attempt({ status: "ok", cliVersion: "0.21.0", toolCalls: [{ tool: "codebase_extract", seconds: 112 }, { tool: "model_info", seconds: 1 }] });
    expect(log).toContain("did not answer initialize within 0.15s");
    expect(log).toContain("busy with 2 tool call(s) still running, the longest codebase_extract for 112 s");
    expect(log).toContain("the same call is faster");
  });

  it("says it is not busy when it answers /health with no call running", async () => {
    const log = await attempt({ status: "ok", cliVersion: "0.21.0", toolCalls: [] });
    expect(log).toContain("answers /health and runs no tool call, so it is not busy with an earlier call");
  });

  it("says it is busy or hung when it does not answer /health either", async () => {
    const log = await attempt(null);
    expect(log).toContain("does not answer /health either: it is busy or hung");
  });
});
