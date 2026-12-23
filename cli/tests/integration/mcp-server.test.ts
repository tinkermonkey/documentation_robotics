/**
 * Integration tests for `dr mcp` — spawns the built CLI as a subprocess and
 * drives the MCP stdio transport directly with JSON-RPC messages.
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { mkdir, readdir, realpath, rm, symlink, writeFile, access, constants as fsConstants } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createTempWorkdir, runDr } from "../helpers/cli-runner.js";

const CLI_PATH = path.join(process.cwd(), "dist", "cli.js");
const PROTOCOL_VERSION = "2025-06-18";

const CHAT_BINARIES = ["claude", "copilot"];

/**
 * Build a PATH on which no `claude` or `copilot` executable can be found, while every
 * other tool stays reachable. This is how the "no chat client installed" scenario is
 * exercised even when the machine running these tests has one of those CLIs installed
 * (e.g. this very agent).
 *
 * Dropping a directory that holds a chat CLI is not enough: that directory often holds
 * other tools too (an nvm `bin/` has `node` next to a globally installed `copilot`), and
 * the server is spawned as `node` from this PATH. So each such directory is replaced by a
 * shim directory under `shimRoot` that symlinks every entry except the chat CLIs.
 */
async function pathWithoutChatBinaries(shimRoot: string): Promise<string> {
  const dirs = (process.env.PATH || "").split(":").filter(Boolean);
  const result: string[] = [];

  for (const [index, dir] of dirs.entries()) {
    let hasChatBinary = false;
    for (const name of CHAT_BINARIES) {
      try {
        await access(join(dir, name), fsConstants.X_OK);
        hasChatBinary = true;
        break;
      } catch {
        // Not present/executable in this directory - keep checking others
      }
    }
    if (!hasChatBinary) {
      result.push(dir);
      continue;
    }

    const shimDir = join(shimRoot, `path-${index}`);
    await rm(shimDir, { recursive: true, force: true });
    await mkdir(shimDir, { recursive: true });
    for (const entry of await readdir(dir)) {
      if (CHAT_BINARIES.includes(entry)) continue;
      await symlink(join(dir, entry), join(shimDir, entry));
    }
    result.push(shimDir);
  }

  return result.join(":");
}

const MODEL_TOOL_NAMES = [
  "model_list",
  "model_show",
  "model_search",
  "model_stats",
  "model_info",
  "model_trace",
  "model_reports",
  "model_add",
  "model_update",
  "model_delete",
  "model_validate",
  "model_export",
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

function spawnMcp(
  configPath: string,
  apiKey?: string,
  cwd?: string,
  pathOverride?: string
): McpProcess {
  // In process: these suites drive the tools over a real stdio MCP connection without starting
  // the central process (the bridge has its own test, mcp-stdio-bridge.test.ts).
  const env: NodeJS.ProcessEnv = { ...process.env, DR_CONFIG_PATH: configPath, DR_MCP_IN_PROCESS: "1" };
  delete env.DR_MCP_API_KEY;
  if (apiKey !== undefined) {
    env.DR_MCP_API_KEY = apiKey;
  }
  if (pathOverride !== undefined) {
    env.PATH = pathOverride;
  }

  const proc = spawn("node", [CLI_PATH, "mcp"], { env, cwd, stdio: ["pipe", "pipe", "pipe"] });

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
async function waitForResponse(
  state: McpProcess,
  id: number,
  timeoutMs = 5000
): Promise<any> {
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

/** Poll accumulated stdout for the first JSON-RPC message that matches (e.g. a server request). */
async function waitForMessage(
  state: McpProcess,
  matches: (message: any) => boolean,
  timeoutMs = 5000
): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    for (const line of state.stdout.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (matches(parsed)) return parsed;
      } catch {
        // Not yet a complete JSON line; keep waiting.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for a matching message. stdout so far: ${state.stdout}`);
}

describe("dr mcp", () => {
  let testDir: string;
  let configPath: string;
  const spawned: ChildProcessWithoutNullStreams[] = [];

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `dr-mcp-integration-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(testDir, { recursive: true });

    // A key file that must not be needed (or printed) over stdio.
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

  function initialize(state: McpProcess, capabilities: Record<string, unknown> = {}): void {
    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities,
        clientInfo: { name: "integration-test", version: "1.0.0" },
      },
    });
  }

  it("starts over stdio without an API key, sends its instructions and lists the tool surface", async () => {
    const state = spawnMcp(configPath, undefined);
    spawned.push(state.proc);

    initialize(state);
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
    // Landing is an ordinary write tool: git and the PR are the gate (#1419), so no tool is flagged.
    const commitTool = toolsResponse.result.tools.find((t: any) => t.name === "changeset_commit");
    expect(commitTool._meta?.["anthropic/requiresUserInteraction"]).toBeUndefined();
    // Tools are registered loose (so unknown arguments can be refused by name); the listing still
    // describes every argument.
    const briefTool = toolsResponse.result.tools.find((t: any) => t.name === "changeset_brief");
    expect(Object.keys(briefTool.inputSchema.properties)).toEqual(
      expect.arrayContaining(["changeset", "changesetId", "sections", "layers", "ids", "rootPath"])
    );

    // A misnamed argument is refused, not silently dropped, naming the argument meant and its shape.
    // (A name the vocabulary knows, `changesetName`, is read as `changeset` with a note, #2171.)
    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "changeset_brief", arguments: { changesetNme: "x" } },
    });
    const misnamed = await waitForResponse(state, 3);
    expect(misnamed.result.isError).toBe(true);
    expect(misnamed.result.content[0].text).toContain("did you mean 'changeset' (a string) for 'changesetNme'");

    // `changeset` names the changeset (#1158): it reaches the tool, which looks it up.
    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "changeset_brief", arguments: { changeset: "x" } },
    });
    // This call looks the changeset up in the checkout the test runs in, which loads the repository's
    // own model: that took more than the default five seconds on a CI runner (#1730).
    const named = await waitForResponse(state, 4, 30000);
    expect(named.result.isError).toBe(true);
    expect(named.result.content[0].text).toContain("Changeset x not found");

    // Over stdio there is no key to configure, so none is printed.
    expect(state.stderr).not.toContain("MCP API key:");
  });

  it("ignores a DR_MCP_API_KEY left in an older client config", async () => {
    const state = spawnMcp(configPath, "dr-mcp-wrong-key");
    spawned.push(state.proc);

    initialize(state);
    const initResponse = await waitForResponse(state, 1);
    expect(initResponse.error).toBeUndefined();
  });

  it("serves the project the client has open, from its MCP roots", async () => {
    const projectDir = join(testDir, "opened-project");
    await mkdir(projectDir, { recursive: true });
    await runDr(["init", "--name", "Roots Project"], { cwd: projectDir });
    const elsewhere = join(testDir, "elsewhere");
    await mkdir(elsewhere, { recursive: true });

    // Started outside any project, as a user-scope server may be.
    const state = spawnMcp(configPath, undefined, elsewhere);
    spawned.push(state.proc);

    initialize(state, { roots: { listChanged: true } });
    await waitForResponse(state, 1);
    sendRequest(state.proc, { jsonrpc: "2.0", method: "notifications/initialized" });

    // The server asks for the roots; answer with a folder without a model, then the opened project.
    const rootsRequest = await waitForMessage(state, (m) => m.method === "roots/list");
    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: rootsRequest.id,
      result: {
        roots: [
          { uri: pathToFileURL(elsewhere).href, name: "no-model-here" },
          { uri: pathToFileURL(projectDir).href, name: "opened-project" },
        ],
      },
    });

    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "model_info", arguments: {} },
    });
    const info = await waitForResponse(state, 2, 15000);
    expect(info.result.isError).toBeUndefined();
    expect(JSON.parse(info.result.content[0].text).model.name).toBe("Roots Project");
  }, 30000);

  it("runs the codebase tools on the project from the client's roots", async () => {
    const projectDir = join(testDir, "indexed-project");
    await mkdir(projectDir, { recursive: true });
    await runDr(["init", "--name", "Codebase Roots Project"], { cwd: projectDir });
    const elsewhere = join(testDir, "elsewhere");
    await mkdir(elsewhere, { recursive: true });

    const state = spawnMcp(configPath, undefined, elsewhere);
    spawned.push(state.proc);

    initialize(state, { roots: { listChanged: true } });
    await waitForResponse(state, 1);
    sendRequest(state.proc, { jsonrpc: "2.0", method: "notifications/initialized" });
    const rootsRequest = await waitForMessage(state, (m) => m.method === "roots/list");
    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: rootsRequest.id,
      result: { roots: [{ uri: pathToFileURL(projectDir).href, name: "indexed-project" }] },
    });

    // Status only: reads the job record and the index metadata; needs no analyzer.
    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "codebase_index", arguments: { status: true } },
    });
    const status = await waitForResponse(state, 2, 15000);
    expect(status.result.isError).toBeUndefined();
    const statusBody = JSON.parse(status.result.content[0].text);
    expect(await realpath(statusBody.projectRoot)).toBe(await realpath(projectDir));
    expect(statusBody.job).toBeNull();
    expect(statusBody.index.indexed).toBe(false);

    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "codebase_verify", arguments: {} },
    });
    const verify = await waitForResponse(state, 3, 15000);
    expect(verify.result.isError).toBe(true);
    const verifyBody = JSON.parse(verify.result.content[0].text);
    expect(verifyBody.error).toBe("The code is not indexed");
    expect(verifyBody.suggestions.join(" ")).toContain("codebase_index");

    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "codebase_extract", arguments: {} },
    });
    const extract = await waitForResponse(state, 4, 15000);
    expect(extract.result.isError).toBe(true);
    const extractBody = JSON.parse(extract.result.content[0].text);
    // codebase_extract indexes first (#1347), but this project isn't in a git repository, so no index
    // run could succeed: it says so, and why, instead of starting one.
    expect(extractBody.error).toContain("The code was not indexed, and it can't be indexed here");
    expect(extractBody.error).toContain("has no git HEAD");
    expect(extractBody.suggestions.join(" ")).toContain("git init");

    // No run was started, and nothing was written into the project.
    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "codebase_index", arguments: { status: true } },
    });
    const after = JSON.parse((await waitForResponse(state, 5, 15000)).result.content[0].text);
    expect(after.job).toBeNull();
    expect(existsSync(join(projectDir, ".cbmignore"))).toBe(false);
  }, 30000);

  it("project_status reports a folder without a model, found through MCP roots, and points at project_init", async () => {
    const emptyProject = join(testDir, "empty-project");
    await mkdir(emptyProject, { recursive: true });
    const elsewhere = join(testDir, "elsewhere");
    await mkdir(elsewhere, { recursive: true });

    const state = spawnMcp(configPath, undefined, elsewhere);
    spawned.push(state.proc);

    initialize(state, { roots: { listChanged: true } });
    await waitForResponse(state, 1);
    sendRequest(state.proc, { jsonrpc: "2.0", method: "notifications/initialized" });
    const rootsRequest = await waitForMessage(state, (m) => m.method === "roots/list");
    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: rootsRequest.id,
      result: { roots: [{ uri: pathToFileURL(emptyProject).href, name: "empty-project" }] },
    });

    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "project_status", arguments: {} },
    });
    const response = await waitForResponse(state, 2, 15000);
    expect(response.result.isError).toBeUndefined();
    const status = JSON.parse(response.result.content[0].text);
    expect(status.project.resolvedBy).toBe("mcp-roots");
    expect(status.model.status).toBe("absent");
    expect(status.nextStep.tool).toBe("project_init");
  }, 30000);
});

describe("dr mcp model tools and resources", () => {
  let project: { path: string; cleanup: () => Promise<void> };
  let configDir: string;
  let state: McpProcess;
  let nextId = 1;
  let annotationId: string;

  beforeAll(async () => {
    project = await createTempWorkdir();
    await runDr(["init", "--name", "MCP Tools Test Model"], { cwd: project.path });

    configDir = join(tmpdir(), `dr-mcp-tools-config-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(configDir, { recursive: true });
    const keyPath = join(configDir, "mcp-key");
    const apiKey = `dr-mcp-test-${Math.random().toString(36).slice(2)}`;
    await writeFile(keyPath, `${apiKey}\n`, { mode: 0o600 });
    const configPath = join(configDir, ".dr-config.yaml");
    await writeFile(configPath, `mcp:\n  api_key_path: '${keyPath}'\n`);

    state = spawnMcp(configPath, apiKey, project.path);

    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: nextId,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "integration-test", version: "1.0.0" },
      },
    });
    await waitForResponse(state, nextId);
    nextId++;
    sendRequest(state.proc, { jsonrpc: "2.0", method: "notifications/initialized" });
  }, 20000);

  afterAll(async () => {
    if (state?.proc && !state.proc.killed) state.proc.kill("SIGKILL");
    await project?.cleanup();
    await rm(configDir, { recursive: true, force: true });
  });

  async function callTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const id = nextId++;
    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const response = await waitForResponse(state, id);
    expect(response.error).toBeUndefined();
    return response.result;
  }

  function parseToolJSON(result: any): any {
    return JSON.parse(result.content[0].text);
  }

  async function readResource(uri: string): Promise<any> {
    const id = nextId++;
    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id,
      method: "resources/read",
      params: { uri },
    });
    const response = await waitForResponse(state, id);
    expect(response.error).toBeUndefined();
    return response.result;
  }

  it("model_info returns model metadata when no elements exist yet", async () => {
    const result = await callTool("model_info", {});
    const data = parseToolJSON(result);
    expect(data.model.name).toBe("MCP Tools Test Model");
    expect(Array.isArray(data.layers)).toBe(true);
  });

  it("model_add creates a new element through MutationHandler", async () => {
    const result = await callTool("model_add", {
      layer: "business",
      type: "businessservice",
      name: "test-service",
      description: "A service added via MCP",
    });
    const data = parseToolJSON(result);
    expect(data.status).toBe("added");
    expect(data.id).toBe("business.businessservice.test-service");
    expect(data.layer).toBe("business");
  });

  it("model_add rejects an unknown layer with a structured, non-throwing error", async () => {
    const result = await callTool("model_add", {
      layer: "not-a-real-layer",
      type: "whatever",
      name: "broken",
    });
    expect(result.isError).toBe(true);
    const data = parseToolJSON(result);
    expect(data.error).toContain("Unknown layer");
    expect(data.category).toBe("user");
  });

  it("model_list finds the added element when scoped to its layer", async () => {
    const result = await callTool("model_list", { layer: "business" });
    const data = parseToolJSON(result);
    // Compact by default (#1187): id, name and a short description, nothing else.
    expect(data.detail).toBe("compact");
    expect(data.elements).toContainEqual({
      id: "business.businessservice.test-service",
      name: "test-service",
      description: "A service added via MCP",
    });
    expect(data.more).toContain('detail: "full"');
  });

  it('model_list returns whole elements with detail: "full", and refuses another value', async () => {
    const data = parseToolJSON(await callTool("model_list", { layer: "business", detail: "full" }));
    expect(data.detail).toBeUndefined();
    const element = data.elements.find((e: any) => e.path === "business.businessservice.test-service");
    expect(element.spec_node_id).toBe("business.businessservice");
    expect(element.metadata).toBeDefined();

    const refused = await callTool("model_list", { detail: "everything" });
    expect(refused.isError).toBe(true);
  });

  it("model_show returns the element and its relationships", async () => {
    const result = await callTool("model_show", { id: "business.businessservice.test-service" });
    const data = parseToolJSON(result);
    expect(data.element.name).toBe("test-service");
    expect(data.relationships).toEqual({ outgoing: [], incoming: [] });
  });

  it("model_show reports a structured not-found error for a missing element", async () => {
    const result = await callTool("model_show", { id: "business.businessservice.does-not-exist" });
    expect(result.isError).toBe(true);
    const data = parseToolJSON(result);
    expect(data.error).toContain("not found");
    expect(data.category).toBe("not_found");
  });

  it("model_search finds the element by name substring", async () => {
    const result = await callTool("model_search", { query: "test-service" });
    const data = parseToolJSON(result);
    expect(data.count).toBeGreaterThan(0);
    expect(data.results.some((r: any) => r.id === "business.businessservice.test-service")).toBe(true);
  });

  it("model_search leaves out layers and searches descriptions; model_show reads several ids (#1283, #1390, #1395)", async () => {
    const all = parseToolJSON(await callTool("model_search", { query: "test-service" }));
    expect(all.page).toMatchObject({ offset: 0 });
    const none = parseToolJSON(await callTool("model_search", { query: "test-service", excludeLayers: ["business"] }));
    expect(none.results.some((r: any) => r.id === "business.businessservice.test-service")).toBe(false);
    expect(none.filter).toEqual({ excludeLayers: ["business"] });
    const described = parseToolJSON(await callTool("model_search", { query: "added via mcp", fields: ["description"] }));
    expect(described.results).toEqual([expect.objectContaining({ id: "business.businessservice.test-service", matchedIn: ["description"] })]);

    const shown = parseToolJSON(
      await callTool("model_show", { ids: ["business.businessservice.test-service", "business.businessservice.nope"] })
    );
    expect(shown.detail).toBe("compact");
    expect(shown.elements.map((e: any) => e.id)).toEqual(["business.businessservice.test-service"]);
    expect(shown.notFound).toEqual(["business.businessservice.nope"]);
  });

  it("model_trace reports no dependents or dependencies for an isolated element", async () => {
    const result = await callTool("model_trace", { id: "business.businessservice.test-service" });
    const data = parseToolJSON(result);
    expect(data.dependents).toEqual({ direct: [], transitive: [] });
    expect(data.dependencies).toEqual({ direct: [], transitive: [] });
  });

  it("model_stats reports at least one element", async () => {
    const result = await callTool("model_stats", {});
    const data = parseToolJSON(result);
    expect(data.statistics.totalElements).toBeGreaterThan(0);
  });

  it("model_validate reuses the validator pipeline and reports no errors", async () => {
    const result = await callTool("model_validate", {});
    const data = parseToolJSON(result);
    expect(data.summary.errorCount).toBe(0);
  });

  it("model_export writes the export, from the shared export handlers, to a file and says where (#2539)", async () => {
    const result = await callTool("model_export", { format: "markdown" });
    const data = parseToolJSON(result);
    expect(data.content).toBeUndefined();
    expect(data.file.path.endsWith(path.join(".dr", "exports", "markdown.md"))).toBe(true);
    expect(existsSync(data.file.path)).toBe(true);
    expect(data.file.bytes).toBeGreaterThan(0);
    expect(data.file.lines).toBeGreaterThan(0);

    // The same export, a page at a time through the call.
    const paged = parseToolJSON(await callTool("model_export", { format: "markdown", offset: 0 }));
    expect(typeof paged.content).toBe("string");
    expect(paged.content.length).toBeGreaterThan(0);
  });

  it("model_reload reports a fresh summary of the current on-disk state", async () => {
    const result = await callTool("model_reload", {});
    const data = parseToolJSON(result);
    expect(data.status).toBe("reloaded");
    expect(data.model.name).toBe("MCP Tools Test Model");
    expect(
      data.layers.find((l: any) => l.name === "business")?.elementCount
    ).toBeGreaterThan(0);
  });

  it("model_update modifies the element through MutationHandler", async () => {
    const result = await callTool("model_update", {
      id: "business.businessservice.test-service",
      description: "Updated via MCP",
    });
    const data = parseToolJSON(result);
    expect(data.status).toBe("updated");

    const showResult = await callTool("model_show", { id: "business.businessservice.test-service" });
    const showData = parseToolJSON(showResult);
    expect(showData.element.description).toBe("Updated via MCP");
  });

  it("annotation_create adds an annotation to the test element, persisted to disk", async () => {
    const result = await callTool("annotation_create", {
      elementId: "business.businessservice.test-service",
      content: "Needs a description review",
      author: "reviewer",
      tags: ["needs-review"],
    });
    const data = parseToolJSON(result);
    expect(data.elementId).toBe("business.businessservice.test-service");
    expect(data.author).toBe("reviewer");
    expect(data.resolved).toBe(false);
    annotationId = data.id;
  });

  it("annotation_create rejects an annotation on a nonexistent element", async () => {
    const result = await callTool("annotation_create", {
      elementId: "business.businessservice.does-not-exist",
      content: "orphaned annotation",
    });
    expect(result.isError).toBe(true);
    const data = parseToolJSON(result);
    expect(data.category).toBe("not_found");
  });

  it("annotation_list finds the created annotation, filtered by elementId", async () => {
    const result = await callTool("annotation_list", { elementId: "business.businessservice.test-service" });
    const data = parseToolJSON(result);
    expect(data.annotations.some((a: any) => a.id === annotationId)).toBe(true);
  });

  it("annotation_get returns the annotation by ID", async () => {
    const result = await callTool("annotation_get", { annotationId });
    const data = parseToolJSON(result);
    expect(data.content).toBe("Needs a description review");
    expect(data.tags).toEqual(["needs-review"]);
  });

  it("annotation_update partially updates content and resolved state", async () => {
    const result = await callTool("annotation_update", { annotationId, resolved: true });
    const data = parseToolJSON(result);
    expect(data.resolved).toBe(true);
    expect(data.content).toBe("Needs a description review");
    expect(typeof data.updatedAt).toBe("string");
  });

  it("annotation_reply adds a reply visible on subsequent annotation_get calls", async () => {
    const replyResult = await callTool("annotation_reply", {
      annotationId,
      author: "author",
      content: "Fixed in the next commit",
    });
    const replyData = parseToolJSON(replyResult);
    expect(replyData.content).toBe("Fixed in the next commit");

    const getResult = await callTool("annotation_get", { annotationId });
    const getData = parseToolJSON(getResult);
    expect(getData.replies).toHaveLength(1);
    expect(getData.replies[0].content).toBe("Fixed in the next commit");
  });

  it("annotation_delete removes the annotation", async () => {
    const result = await callTool("annotation_delete", { annotationId });
    const data = parseToolJSON(result);
    expect(data.status).toBe("deleted");

    const getResult = await callTool("annotation_get", { annotationId });
    expect(getResult.isError).toBe(true);
  });

  it("model_delete removes the element through MutationHandler", async () => {
    const result = await callTool("model_delete", { id: "business.businessservice.test-service" });
    const data = parseToolJSON(result);
    expect(data.status).toBe("deleted");

    const showResult = await callTool("model_show", { id: "business.businessservice.test-service" });
    expect(showResult.isError).toBe(true);
  });

  it("lists the spec and model manifest resources", async () => {
    const id = nextId++;
    sendRequest(state.proc, { jsonrpc: "2.0", id, method: "resources/list", params: {} });
    const response = await waitForResponse(state, id);
    expect(response.error).toBeUndefined();

    const uris = response.result.resources.map((r: any) => r.uri);
    expect(uris).toContain("dr://spec/manifest");
    expect(uris).toContain("dr://spec/base");
    expect(uris).toContain("dr://model/manifest");
    expect(uris).toContain("dr://model/annotations");
    expect(uris).toContain("dr://spec/layer/api");
    expect(uris.length).toBeGreaterThanOrEqual(15);
  });

  it("reads the dr://spec/manifest resource", async () => {
    const result = await readResource("dr://spec/manifest");
    const data = JSON.parse(result.contents[0].text);
    expect(typeof data.specVersion).toBe("string");
    expect(Array.isArray(data.layers)).toBe(true);
  });

  it("reads the dr://spec/base resource", async () => {
    const result = await readResource("dr://spec/base");
    const data = JSON.parse(result.contents[0].text);
    expect(typeof data.schemas).toBe("object");
  });

  it("reads a templated dr://spec/layer/{name} resource", async () => {
    const result = await readResource("dr://spec/layer/api");
    const data = JSON.parse(result.contents[0].text);
    expect(data).toBeTruthy();
  });

  it("reads the dr://model/manifest resource", async () => {
    const result = await readResource("dr://model/manifest");
    const data = JSON.parse(result.contents[0].text);
    expect(data.name).toBe("MCP Tools Test Model");
  });

  it("reads the dr://model/annotations resource", async () => {
    const result = await readResource("dr://model/annotations");
    const data = JSON.parse(result.contents[0].text);
    expect(Array.isArray(data.annotations)).toBe(true);
  });
});

describe("dr mcp changeset tools", () => {
  let project: { path: string; cleanup: () => Promise<void> };
  let configDir: string;
  let state: McpProcess;
  let nextId = 1;
  let changesetId: string;

  beforeAll(async () => {
    project = await createTempWorkdir();
    await runDr(["init", "--name", "MCP Changeset Tools Test Model"], { cwd: project.path });
    const createResult = await runDr(["changeset", "create", "v1 migration", "--description", "Test changeset"], {
      cwd: project.path,
    });
    expect(createResult.exitCode).toBe(0);

    configDir = join(tmpdir(), `dr-mcp-changeset-config-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(configDir, { recursive: true });
    const keyPath = join(configDir, "mcp-key");
    const apiKey = `dr-mcp-test-${Math.random().toString(36).slice(2)}`;
    await writeFile(keyPath, `${apiKey}\n`, { mode: 0o600 });
    const configPath = join(configDir, ".dr-config.yaml");
    await writeFile(configPath, `mcp:\n  api_key_path: '${keyPath}'\n`);

    state = spawnMcp(configPath, apiKey, project.path);

    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: nextId,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "integration-test", version: "1.0.0" },
      },
    });
    await waitForResponse(state, nextId);
    nextId++;
    sendRequest(state.proc, { jsonrpc: "2.0", method: "notifications/initialized" });

    const changesetListResult = await callTool("changeset_list");
    const listData = parseToolJSON(changesetListResult);
    const ids = Object.keys(listData.changesets);
    if (ids.length !== 1) {
      throw new Error(`Expected exactly one changeset, got: ${JSON.stringify(listData)}`);
    }
    changesetId = ids[0];
  }, 20000);

  afterAll(async () => {
    if (state?.proc && !state.proc.killed) state.proc.kill("SIGKILL");
    await project?.cleanup();
    await rm(configDir, { recursive: true, force: true });
  });

  async function callTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const id = nextId++;
    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const response = await waitForResponse(state, id);
    expect(response.error).toBeUndefined();
    return response.result;
  }

  function parseToolJSON(result: any): any {
    return JSON.parse(result.content[0].text);
  }

  it("changeset_list returns the created changeset with REST-equivalent metadata", async () => {
    const result = await callTool("changeset_list");
    const data = parseToolJSON(result);

    expect(data.version).toBe("1.0.0");
    expect(data.changesets[changesetId]).toMatchObject({
      name: "v1 migration",
      status: "staged",
      changes_count: 0,
    });
    expect(data.activeChangesetId).toBe(changesetId);
  });

  it("changeset_show returns the full changeset detail", async () => {
    const result = await callTool("changeset_show", { changesetId, detail: "full" });
    const data = parseToolJSON(result);

    expect(data.id).toBe(changesetId);
    expect(data.name).toBe("v1 migration");
    expect(data.description).toBe("Test changeset");
    expect(data.stats).toEqual({ additions: 0, modifications: 0, deletions: 0 });
    expect(data.changes).toEqual([]);
  });

  it("changeset_show and changeset_list are compact and paged by default (#1250, #1257)", async () => {
    const shown = parseToolJSON(await callTool("changeset_show", { changesetId }));
    expect(shown).toMatchObject({ detail: "compact", changes: [], page: { total: 0, returned: 0, offset: 0 } });
    expect(shown.totals.total).toBe(0);
    expect(shown.stats).toBeUndefined();

    const listed = parseToolJSON(await callTool("changeset_list", { status: "all", limit: 10 }));
    expect(listed).toMatchObject({ status: "all", counts: { staged: 1, committed: 0, discarded: 0 }, page: { total: 1, returned: 1 } });
  });

  it("changeset_show reports a structured not-found error for a missing changeset", async () => {
    const result = await callTool("changeset_show", { changesetId: "does-not-exist" });
    expect(result.isError).toBe(true);
    const data = parseToolJSON(result);
    expect(data.category).toBe("not_found");
  });
});

describe("dr mcp chat tools", () => {
  let project: { path: string; cleanup: () => Promise<void> };
  let configDir: string;
  let mockBinDir: string;
  let state: McpProcess;
  let nextId = 1;
  const spawnedProcs: ChildProcessWithoutNullStreams[] = [];

  beforeAll(async () => {
    project = await createTempWorkdir();
    await runDr(["init", "--name", "MCP Chat Tools Test Model"], { cwd: project.path });

    configDir = join(tmpdir(), `dr-mcp-chat-config-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(configDir, { recursive: true });

    mockBinDir = join(configDir, "mock-bin");
    await mkdir(mockBinDir, { recursive: true });

    // Mock `claude` CLI: `which claude` (isAvailable) just needs the file to
    // exist and be executable. `--print --verbose --output-format
    // stream-json` mode reads the prompt from stdin and emits one NDJSON
    // assistant event, matching what ClaudeCodeClient.sendMessage() parses.
    await writeFile(
      join(mockBinDir, "claude"),
      `#!/bin/bash
if [ "$1" == "--version" ]; then
  echo "mock-claude 1.0.0"
  exit 0
fi
message=$(cat)
echo "{\\"type\\":\\"assistant\\",\\"message\\":{\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"mock claude reply to: $message\\"}]}}"
exit 0
`,
      { mode: 0o755 }
    );
  }, 20000);

  afterAll(async () => {
    await project?.cleanup();
    await rm(configDir, { recursive: true, force: true });
  });

  afterEach(() => {
    for (const proc of spawnedProcs) {
      if (!proc.killed) proc.kill("SIGKILL");
    }
    spawnedProcs.length = 0;
  });

  async function startServer(withMockClients: boolean): Promise<void> {
    const keyPath = join(configDir, `mcp-key-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const apiKey = `dr-mcp-test-${Math.random().toString(36).slice(2)}`;
    await writeFile(keyPath, `${apiKey}\n`, { mode: 0o600 });
    const configPath = join(configDir, `.dr-config-${Date.now()}-${Math.random().toString(36).slice(2)}.yaml`);
    await writeFile(configPath, `mcp:\n  api_key_path: '${keyPath}'\n`);

    const scrubbedPath = await pathWithoutChatBinaries(join(configDir, "path-shims"));
    const pathOverride = withMockClients ? `${mockBinDir}:${scrubbedPath}` : scrubbedPath;

    state = spawnMcp(configPath, apiKey, project.path, pathOverride);
    spawnedProcs.push(state.proc);

    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id: nextId,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "integration-test", version: "1.0.0" },
      },
    });
    await waitForResponse(state, nextId);
    nextId++;
    sendRequest(state.proc, { jsonrpc: "2.0", method: "notifications/initialized" });
  }

  async function callTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const id = nextId++;
    sendRequest(state.proc, {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const response = await waitForResponse(state, id);
    expect(response.error).toBeUndefined();
    return response.result;
  }

  function parseToolJSON(result: any): any {
    return JSON.parse(result.content[0].text);
  }

  it("chat_status reports no client available when PATH has no chat CLIs", async () => {
    // PATH hides any real claude/copilot binary (other tools in the same
    // directories stay reachable), so this holds even when the machine running
    // this test suite has one installed (e.g. this very agent's environment).
    await startServer(false);

    const result = await callTool("chat_status");
    const data = parseToolJSON(result);
    expect(data.sdk_available).toBe(false);
    expect(data.available).toEqual([]);
    expect(data.error_message).toContain("No chat client available");
  });

  it("chat_status reports Claude Code as available when its binary is on PATH", async () => {
    await startServer(true);

    const result = await callTool("chat_status");
    const data = parseToolJSON(result);
    expect(data.sdk_available).toBe(true);
    expect(data.available).toContain("Claude Code");
    expect(data.selected).toBe("Claude Code");
    expect(data.error_message).toBeNull();
  });

  it("chat_launch returns a not-available result when no chat CLI is installed", async () => {
    await startServer(false);

    const result = await callTool("chat_launch", { prompt: "Describe the model" });
    expect(result.isError).toBe(true);
    const data = parseToolJSON(result);
    expect(data.status).toBe("unavailable");
    expect(data.message).toContain("No AI coding agent is installed");
  });

  it("chat_launch launches the mock Claude Code CLI and returns its full response", async () => {
    await startServer(true);

    const result = await callTool("chat_launch", { prompt: "Describe the model" });
    const data = parseToolJSON(result);
    expect(data.status).toBe("ok");
    expect(data.client).toBe("Claude Code");
    expect(data.response).toContain("mock claude reply to: Describe the model");
  }, 15000);
});
