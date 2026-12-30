/**
 * `dr mcp` started from a binary other than the installed `dr` serves in process (#2042), end to end:
 * the built CLI on a scratch config folder. It says so in one stderr line with its version, answers
 * `project_status` with `server.serving`, starts no central process, and registers nothing in the user farm.
 * (`application.applicationservice.mcp-command`, `application.applicationfunction.decide-mcp-serving`)
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { PACKAGE_ROOT } from "../../src/utils/running-code.js";
import { findInstalledCliRoots } from "../../src/utils/serving-mode.js";
import { getCliBundledSpecVersion, getCliVersion } from "../../src/utils/spec-version.js";
import { createTestWorkdir } from "../helpers/golden-copy.js";

const CLI_PATH = path.join(import.meta.dir, "../../dist/cli.js");
const ready = existsSync(CLI_PATH);

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

describe.skipIf(!ready).serial("dr mcp from a binary other than the installed dr", () => {
  let scratch: string;
  let repo: string;
  let env: Record<string, string>;
  let client: Client | undefined;
  let stderr = "";

  const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, env: GIT_ENV, stdio: "pipe", encoding: "utf-8" });

  beforeAll(async () => {
    scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "dr-serves-itself-")));
    repo = path.join(scratch, "repo");
    const workdir = await createTestWorkdir();
    execFileSync("cp", ["-R", workdir.path, repo]);
    await workdir.cleanup();
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "model");
    repo = await realpath(repo);

    env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
    for (const key of ["DR_MCP_ROOT_PATH", "DR_MCP_IN_PROCESS", "DR_FARM_PATH", "DR_CHAT_MODE", "DR_CHANGESET_ONLY", "DR_SERVE_TEST_STARTER"]) delete env[key];
    Object.assign(env, {
      DR_STATE_DIR: path.join(scratch, "state"),
      XDG_CONFIG_HOME: path.join(scratch, "config"),
      HOME: scratch,
      DR_VIEWER_PROCESS_SCAN: "off",
    });
  }, 60_000);

  afterAll(async () => {
    await client?.close().catch(() => {});
    await rm(scratch, { recursive: true, force: true });
  });

  it("serves in process, says so, and registers nothing in the user farm", async () => {
    // A machine whose installed dr is this very build (npm link, npm install -g .) bridges: nothing to show here.
    if ((await findInstalledCliRoots({ env })).includes(await realpath(PACKAGE_ROOT))) return;

    const transport = new StdioClientTransport({ command: "node", args: [CLI_PATH, "mcp"], cwd: scratch, env: { ...env, DR_MCP_ROOT_PATH: repo }, stderr: "pipe" });
    transport.stderr?.on("data", (chunk) => (stderr += chunk.toString()));
    client = new Client({ name: "serves-itself-test", version: "1.0.0" }, { capabilities: {} });
    await client.connect(transport);

    const lines = stderr.split("\n").filter((line) => line.includes("serving in process"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`CLI ${getCliVersion()}`);
    expect(lines[0]).toContain("other than the installed dr");

    const status: any = JSON.parse(((await client.callTool({ name: "project_status", arguments: {} })) as any).content[0].text);
    expect(status.model.status).toBe("present"); // answered from the pinned repository, without a registry
    expect(status.server.serving).toMatchObject({ mode: "in-process" });
    expect(status.server.serving.summary).toContain("Serving in process");

    // A message over the SDK's 10 MiB default for stdin is read and answered, not the end of the session (#2824).
    const refused: any = await client.callTool({ name: "project_status", arguments: { padding: "x".repeat(11 * 1024 * 1024) } });
    expect(refused.content[0].text).toContain("project_status doesn't take 'padding'");

    // Nothing was registered: the user farm was never created, and no central process was started.
    const config = path.join(scratch, "config");
    expect(existsSync(path.join(config, "dr", "farm.yaml"))).toBe(false);
    expect(existsSync(path.join(scratch, "state")) ? (await readdir(path.join(scratch, "state"))).filter((f) => f.endsWith(".json")) : []).toEqual([]);
  }, 60_000);
});
