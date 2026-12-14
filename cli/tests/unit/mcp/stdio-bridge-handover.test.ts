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
import { runMcpStdioBridge } from "../../../src/mcp/stdio-bridge.js";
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
async function fakeProcess(name: string, options: { failInitialize?: boolean } = {}): Promise<FakeProcess> {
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
        res.writeHead(200).end();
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
});
