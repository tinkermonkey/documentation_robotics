/**
 * Registers the dr MCP server for GitHub Copilot in the project's `.mcp.json`.
 *
 * `.mcp.json` at the project root is the portable MCP config: Copilot CLI and VS Code's Copilot
 * harness both read it (top-level `mcpServers`, stdio entries with `command` and `args`). Copilot
 * has no plugin, so this is how a Copilot user reaches the dr tools and the extract and plan
 * prompts the server serves. The file is merged, never replaced: other servers a project has
 * there are left as they are, and a `dr` entry the project already has is not overwritten.
 */

import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const MCP_SERVER_NAME = "dr";
export const DR_SERVER_ENTRY = { type: "stdio", command: "dr", args: ["mcp"] } as const;

export type McpConfigOutcome =
  | { status: "added" | "removed" | "already-registered" | "not-registered"; path: string }
  | { status: "unreadable"; path: string; reason: string };

interface McpFile {
  mcpServers?: Record<string, unknown>;
  [key: string]: unknown;
}

async function readConfig(path: string): Promise<{ config: McpFile } | { error: string }> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf-8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { error: "not a JSON object" };
    return { config: parsed as McpFile };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** Add the dr server to `<projectRoot>/.mcp.json`, creating the file when there is none. */
export async function registerMcpServer(projectRoot: string): Promise<McpConfigOutcome> {
  const path = join(projectRoot, ".mcp.json");
  let config: McpFile = {};
  if (existsSync(path)) {
    const read = await readConfig(path);
    if ("error" in read) return { status: "unreadable", path, reason: read.error };
    config = read.config;
  }
  if (config.mcpServers && MCP_SERVER_NAME in config.mcpServers) return { status: "already-registered", path };
  config.mcpServers = { ...(config.mcpServers ?? {}), [MCP_SERVER_NAME]: { ...DR_SERVER_ENTRY } };
  await writeFile(path, JSON.stringify(config, null, 2) + "\n", "utf-8");
  return { status: "added", path };
}

/** Remove the dr server from `.mcp.json` when it is the entry dr wrote; delete the file if that leaves it empty. */
export async function unregisterMcpServer(projectRoot: string): Promise<McpConfigOutcome> {
  const path = join(projectRoot, ".mcp.json");
  if (!existsSync(path)) return { status: "not-registered", path };
  const result = await readConfig(path);
  if ("error" in result) return { status: "unreadable", path, reason: result.error };
  const read = result.config;
  const entry = read.mcpServers?.[MCP_SERVER_NAME] as { command?: string; args?: string[] } | undefined;
  if (!entry || entry.command !== "dr" || entry.args?.join(" ") !== "mcp") return { status: "not-registered", path };
  delete read.mcpServers![MCP_SERVER_NAME];
  if (Object.keys(read.mcpServers!).length === 0) delete read.mcpServers;
  if (Object.keys(read).length === 0) await rm(path);
  else await writeFile(path, JSON.stringify(read, null, 2) + "\n", "utf-8");
  return { status: "removed", path };
}

/** One line for the CLI to print about an outcome. */
export function describeMcpOutcome(outcome: McpConfigOutcome): string {
  switch (outcome.status) {
    case "added":
      return "Registered the dr MCP server in .mcp.json (Copilot CLI and VS Code read it; approve it when asked)";
    case "already-registered":
      return "The dr MCP server is already in .mcp.json; left as it is";
    case "removed":
      return "Removed the dr MCP server from .mcp.json";
    case "not-registered":
      return "No dr MCP server entry of dr's own in .mcp.json";
    case "unreadable":
      return `Could not read .mcp.json (${outcome.reason}), so the dr MCP server was not registered; add {"mcpServers":{"dr":{"command":"dr","args":["mcp"]}}} yourself`;
  }
}
