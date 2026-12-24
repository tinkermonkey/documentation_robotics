/**
 * The smallest fixture for the tool contract (#2460): a registered checkout whose model was just
 * initialised (no elements, no changesets), committed to git, with an analyzer session and a code
 * index and no code (contract/tool-calls.ts EMPTY_CODE). Every list a tool offers is empty here, so
 * it is where a list must answer `total: 0`, and where the calls that need something to act on are
 * refused: the refusals' hints are checked too.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { clearModelCache } from "../../../../src/mcp/tools/shared.js";
import { writeIndexMeta, writeSession } from "../../../../src/analyzers/session-state.js";
import { centralFarm, git } from "../central-farm-fixture.js";
import { INDEX_META, type LargeFixture } from "./large-fixture.js";
import type { CodeFixture } from "./tool-calls.js";

/** No code: an empty graph, no routes, nothing changed since the base, the code at the fixture's own commit. */
export function emptyCode(fixture: EmptyFixture): CodeFixture {
  return { graph: { nodes: [], edges: [] }, routes: [], changed: [], head: fixture.head };
}

export interface EmptyFixture extends LargeFixture {
  /** The checkout's commit, which the code index was taken at. */
  head: string;
}

export async function emptyFixture(): Promise<EmptyFixture> {
  clearModelCache();
  const farm = await centralFarm("Empty Fixture Model");
  try {
    const root = farm.project;
    await writeFile(path.join(root, ".gitignore"), ".dr/\n");
    git(root, "add", "-A");
    // Into the model's own commit: nothing has changed since it, so every code-drift list is empty.
    git(root, "commit", "-q", "--amend", "--no-edit");
    await farm.register();
    await writeSession({ active_analyzer: "cbm", selected_at: "2026-12-20T12:00:00.000Z" }, root);
    const head = git(root, "rev-parse", "HEAD").trim();
    await writeIndexMeta({ ...INDEX_META, git_head: head }, root, "cbm");
    clearModelCache();
    return { farm, root, head, worktrees: [], cleanup: () => farm.cleanup() };
  } catch (error) {
    await farm.cleanup();
    throw error;
  }
}
