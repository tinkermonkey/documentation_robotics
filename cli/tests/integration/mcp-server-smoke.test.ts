/**
 * CI smoke test for `dr mcp` — verifies the server starts over stdio without an API key,
 * completes the MCP initialize handshake and sends its instructions. A lightweight
 * extract of the "dr mcp" suite in mcp-server.test.ts (which also covers the
 * full model/changeset/chat tool surface) so CI smoke runs stay fast.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI_PATH = join(process.cwd(), "dist", "cli.js");
const PROTOCOL_VERSION = "2025-06-18";

const MODEL_TOOL_NAMES = [
  "model_list",
  "model_show",
  "model_search",
  "model_stats",
  "model_info",
  "model_trace",
  "model_add",
  "model_update",
  "model_delete",
  "model_validate",
  "model_export",
  "model_reports",
  "model_reload",
  "changeset_list",
  "changeset_show",
  "changeset_create",
  "changeset_activate",
  "changeset_deactivate",
  "relationship_add",
  "relationship_delete",
  "spec_type",
  "changeset_impact",
  "changeset_overlaps",
  "changeset_merge",
  "changeset_brief",
  "chat_status",
  "chat_launch",
  "annotation_list",
  "annotation_get",
  "annotation_create",
  "annotation_update",
  "annotation_delete",
  "annotation_reply",
  "changeset_update",
  "changeset_unstage",
  "changeset_discard",
  "changeset_verify",
  "changeset_adopt_source_references",
  "changeset_adopt_unplanned",
  "project_init",
  "project_upgrade",
  "codebase_index",
  "codebase_verify",
  "changeset_commit",
  "changeset_commit_preview",
  "review_open",
  "viewer_link",
  "project_status",
  "project_list",
  "codebase_extract",
  "gap_accept",
  "gap_reopen",
  "tier1_status",
  "codebase_query",
  "codebase_tests",
];

interface McpProcess {
  proc: ChildProcessWithoutNullStreams;
  stdout: string;
  stderr: string;
  exitCode: Promise<number | null>;
}

function spawnMcp(configPath: string, apiKey?: string): McpProcess {
  // In process: no central process (the bridge has its own test, mcp-stdio-bridge.test.ts).
  const env: NodeJS.ProcessEnv = { ...process.env, DR_CONFIG_PATH: configPath, DR_MCP_IN_PROCESS: "1" };
  delete env.DR_MCP_API_KEY;
  if (apiKey !== undefined) {
    env.DR_MCP_API_KEY = apiKey;
  }

  const proc = spawn("node", [CLI_PATH, "mcp"], { env, stdio: ["pipe", "pipe", "pipe"] });

  const state: McpProcess = {
    proc,
    stdout: "",
    stderr: "",
    exitCode: new Promise((resolve) => {
      proc.on("close", (code) => resolve(code));
      proc.on("error", () => resolve(null));
    }),
  };

  proc.stdout.on("data", (chunk) => {
    state.stdout += chunk.toString();
  });
  proc.stderr.on("data", (chunk) => {
    state.stderr += chunk.toString();
  });

  return state;
}

function sendRequest(proc: ChildProcessWithoutNullStreams, message: object): void {
  proc.stdin.write(`${JSON.stringify(message)}\n`);
}

/** Poll accumulated stdout for a JSON-RPC response with the given id. */
async function waitForResponse(state: McpProcess, id: number, timeoutMs = 5000): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const lines = state.stdout.split("\n").filter((line) => line.trim().length > 0);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed.id === id) return parsed;
      } catch {
        // Not yet a complete JSON line; keep waiting.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for response id=${id}. stdout so far: ${state.stdout}`);
}

describe("dr mcp", () => {
  let testDir: string;
  let configPath: string;
  const spawned: ChildProcessWithoutNullStreams[] = [];

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `dr-mcp-smoke-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(testDir, { recursive: true });

    const keyPath = join(testDir, "mcp-key");
    await writeFile(keyPath, "dr-mcp-unused-key\n", { mode: 0o600 });

    configPath = join(testDir, ".dr-config.yaml");
    await writeFile(configPath, `mcp:\n  api_key_path: '${keyPath}'\n`);
  });

  afterEach(async () => {
    for (const proc of spawned) {
      if (!proc.killed) proc.kill("SIGKILL");
    }
    spawned.length = 0;
    await rm(testDir, { recursive: true, force: true });
  });

  it("starts over stdio without an API key and lists the model tool surface", async () => {
    const state = spawnMcp(configPath);
    spawned.push(state.proc);

    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "smoke-test", version: "1.0.0" },
      },
    });

    const initResponse = await waitForResponse(state, 1);
    expect(initResponse.error).toBeUndefined();
    expect(initResponse.result.serverInfo.name).toBe("documentation-robotics");
    expect(initResponse.result.instructions).toContain("changeset_create");

    sendRequest(state.proc, { jsonrpc: "2.0", method: "notifications/initialized" });
    sendRequest(state.proc, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

    const toolsResponse = await waitForResponse(state, 2);
    expect(toolsResponse.error).toBeUndefined();
    const names = toolsResponse.result.tools.map((t: any) => t.name).sort();
    expect(names).toEqual([...MODEL_TOOL_NAMES].sort());

    expect(state.stderr).not.toContain("MCP API key:");
  });
});
