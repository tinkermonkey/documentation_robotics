/**
 * settleIndexCounts (#1345): an index_repository answer without counts used to be recorded as 0
 * nodes and 0 edges, and every codebase tool then read that empty index as fresh. Now the counts
 * come from the answer, or from index_status once another process's run of the same code is over,
 * and anything else fails the run.
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cbmHoldsIndex, settleIndexCounts, type IndexCountTools } from "../../../src/analyzers/cbm-analyzer.js";
import { assertToolResult, CbmNoIndexError, CbmToolError } from "../../../src/analyzers/cbm-responses.js";

const ROOT = "/work/app";

/** Fake CBM tools: index_status answers in turn from `statuses` (the last one repeats). */
function tools(statuses: Array<Record<string, unknown> | Error>, projects = [{ name: "work-app", root_path: ROOT }]) {
  const asked: string[] = [];
  let turn = 0;
  const fake: IndexCountTools = {
    listProjects: async () => projects,
    indexStatus: async (project) => {
      asked.push(project);
      const answer = statuses[Math.min(turn++, statuses.length - 1)];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { fake, asked };
}

const noSleep = async () => undefined;

describe("settleIndexCounts", () => {
  it("takes the counts from an indexed answer, asking nothing more", async () => {
    const { fake, asked } = tools([]);
    const counts = await settleIndexCounts(fake, { project: "work-app", status: "indexed", nodes: 9671, edges: 35488 }, ROOT);
    expect(counts).toEqual({ nodes: 9671, edges: 35488, joined: false });
    expect(asked).toEqual([]);
  });

  it("waits for another process's run through index_status, then reads its counts", async () => {
    const { fake, asked } = tools([
      { status: "indexing" },
      { status: "indexing" },
      { status: "ready", nodes: 8, edges: 9, indexed_at: "2026-11-25T16:04:42Z" },
    ]);
    // CBM's answer while a run of the same code is in flight carries no counts and no project.
    const counts = await settleIndexCounts(fake, { status: "indexing", slot: 1, path: ROOT }, ROOT, { sleep: noSleep });
    // joined: index_status gives no commit and no start time (its indexed_at is when that run
    // finished), so the caller can't say what code this index read.
    expect(counts).toEqual({ nodes: 8, edges: 9, joined: true });
    // The project came from list_projects, by root path.
    expect(asked).toEqual(["work-app", "work-app", "work-app"]);
  });

  it("fails, saying another run is indexing, when that run doesn't finish in time", async () => {
    const { fake } = tools([{ status: "indexing" }]);
    const run = settleIndexCounts(fake, { status: "busy", project: "work-app" }, ROOT, { timeoutMs: 0, sleep: noSleep });
    await expect(run).rejects.toThrow("Another codebase-memory-mcp run is indexing this code");
    await expect(run).rejects.toThrow("this run recorded no index");
  });

  it("fails when codebase-memory-mcp says the index failed, with its reason", async () => {
    const { fake } = tools([]);
    await expect(settleIndexCounts(fake, { status: "failed", error: "Analysis worker unavailable." }, ROOT)).rejects.toThrow(
      "could not index the code: Analysis worker unavailable."
    );
    const later = tools([{ status: "failed", error: "Persistent index required." }]);
    await expect(settleIndexCounts(later.fake, { status: "pending", project: "work-app" }, ROOT, { sleep: noSleep })).rejects.toThrow(
      "Persistent index required."
    );
  });

  it("fails on an index of 0 nodes instead of recording it (#1345)", async () => {
    const { fake } = tools([]);
    const run = settleIndexCounts(fake, { project: "work-app", status: "indexed", nodes: 0, edges: 0 }, ROOT);
    await expect(run).rejects.toThrow("indexed no code at /work/app (0 nodes, 0 edges)");
  });

  it("fails when the counts stay unreadable, naming what CBM answered but not its whole text", async () => {
    const { fake } = tools([{ status: "ready", nodes: "many" }], []);
    const error = await settleIndexCounts(fake, { status: "done", nodes: "n/a", project: "work-app" }, ROOT, { sleep: noSleep }).catch((e) => e);
    expect(error.message).toContain("did not say what it indexed");
    expect(error.message).toContain("status ready");
    expect(error.message).toContain("nothing reads as fresh");

    // No project in the answer and none at this root: nothing to ask, the same error.
    const none = tools([], [{ name: "other", root_path: "/elsewhere" }]);
    await expect(settleIndexCounts(none.fake, { status: "indexing" }, ROOT, { sleep: noSleep })).rejects.toThrow("Another codebase-memory-mcp run");
    expect(none.asked).toEqual([]);
  });

  it("keeps waiting through an index_status call that errors", async () => {
    const { fake } = tools([new Error("socket closed"), { status: "ready", nodes: 3, edges: 2 }]);
    expect(await settleIndexCounts(fake, { status: "indexing", project: "work-app" }, ROOT, { sleep: noSleep })).toEqual({ nodes: 3, edges: 2, joined: true });
  });
});

describe("cbmHoldsIndex (#2812)", () => {
  // codebase-memory-mcp 0.13.0's answer to a call that names a project it has no index of.
  const NOT_FOUND = { error: "project not found or not indexed", hint: 'Run list_projects to see indexed projects, then pass project="<name>".', available_projects: [] };
  const answers = (answer: () => Record<string, unknown>) => ({ indexStatus: async () => answer() });

  it("asks index_status once, by the directory", async () => {
    const { fake, asked } = tools([{ status: "ready", nodes: 8, edges: 9 }]);
    expect(await cbmHoldsIndex(fake, ROOT)).toBe(true);
    expect(asked).toEqual([ROOT]);
  });

  it("is false for a project the analyzer doesn't have, or one with an empty or failed index", async () => {
    expect(await cbmHoldsIndex(answers(() => (assertToolResult("index_status", NOT_FOUND), {})), ROOT)).toBe(false);
    expect(await cbmHoldsIndex(answers(() => ({ status: "ready", nodes: 0 })), ROOT)).toBe(false);
    expect(await cbmHoldsIndex(answers(() => ({ status: "failed" })), ROOT)).toBe(false);
  });

  it("is false when the analyzer answers for a project above the folder, as it does for a worktree with no index", async () => {
    const above = answers(() => ({ status: "ready", nodes: 8, root_path: "/work" }));
    expect(await cbmHoldsIndex(above, ROOT)).toBe(false);
    expect(await cbmHoldsIndex(answers(() => ({ status: "ready", nodes: 8, root_path: ROOT })), ROOT)).toBe(true);
    // One folder spelled through a symlink is the same folder.
    const real = mkdtempSync(join(tmpdir(), "dr-holds-"));
    const link = `${real}-link`;
    symlinkSync(real, link);
    try {
      expect(await cbmHoldsIndex(answers(() => ({ status: "ready", nodes: 8, root_path: real })), link)).toBe(true);
    } finally {
      rmSync(link);
      rmSync(real, { recursive: true });
    }
  });

  it("is false for an index the analyzer says to rebuild: unreadable tables, or a corrupt store", async () => {
    const unreadable = { status: "error", nodes: 0, hint: "The nodes table could not be read; the database may be corrupt. Re-run index_repository(repo_path=...) or remove the project cache and re-index." };
    const corrupt = { error: "project store is corrupt (left untouched); run index_repository to rebuild it" };
    for (const answer of [unreadable, corrupt]) {
      expect(await cbmHoldsIndex(answers(() => (assertToolResult("index_status", answer), {})), ROOT)).toBe(false);
    }
  });

  it("passes another failure on", async () => {
    await expect(cbmHoldsIndex(answers(() => (assertToolResult("index_status", { error: "database is locked" }), {})), ROOT)).rejects.toThrow("database is locked");
  });

  it("names the missing index and the next call, not the analyzer's own hint", () => {
    let error: unknown;
    try {
      assertToolResult("query_graph", NOT_FOUND);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(CbmNoIndexError);
    expect(error).toBeInstanceOf(CbmToolError);
    expect((error as CbmNoIndexError).message).toContain("holds no index of this project");
    expect((error as CbmNoIndexError).suggestions?.join(" ")).toContain("codebase_index");
    expect((error as CbmNoIndexError).suggestions?.join(" ")).not.toContain("list_projects");
  });
});
