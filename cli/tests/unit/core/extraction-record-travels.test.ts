/**
 * What extraction recorded travels with the changeset and the repository (#1431): the summary
 * committed beside a changeset stands in for the record `.dr/` keeps in one checkout, and the
 * decisions are one file for every checkout of a repository.
 */
import { describe, it, expect, afterAll } from "bun:test";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { readExtractionRecord } from "../../../src/core/changeset-verify.js";
import { readExtractionSummary, summarize, writeExtractionSummary } from "../../../src/core/extraction-summary.js";
import { LOCAL_DECISIONS_FILE, decisionsFilePath, readDecisionsText, writeDecisionsText } from "../../../src/core/extraction-decisions.js";

// Each test makes its own folder: test:unit runs core tests with --concurrent.
const made: string[] = [];

async function newBase(): Promise<string> {
  clearModelCache();
  const dir = join(tmpdir(), `dr-record-travels-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  made.push(dir);
  return realpath(dir);
}

afterAll(async () => {
  clearModelCache();
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf-8" });

const RECORD = {
  changesetId: "",
  changesetName: "as-built",
  gitHead: "9f6f50fabc",
  since: "main",
  layers: null,
  staged: [
    { id: "application.applicationfunction.f", file: "src/a.ts", symbol: "f", label: "Function", name: "f", attributes: { owner: "tbd", keep: 1 }, defaulted: ["owner"], origin: { by: "tier0" } },
  ],
  updated: [{ id: "application.applicationfunction.g", fields: ["description"], values: { description: "g does g" } }],
  candidateDeletes: ["application.applicationfunction.h"],
  suggestedLinks: [{ key: "a::depends-on::b", files: ["src/a.ts"] }],
  suggestedDeletes: ["application.applicationfunction.i"],
};

describe("the extraction summary committed with a changeset", () => {
  it("leaves out the cards and the attributes that are not placeholders", () => {
    const summary = summarize({ ...RECORD, changesetId: "cs-1", cards: [{ big: true }] } as never);
    expect(summary.staged[0]).toEqual({
      id: "application.applicationfunction.f",
      file: "src/a.ts",
      symbol: "f",
      name: "f",
      defaulted: ["owner"],
      attributes: { owner: "tbd" },
      origin: { by: "tier0" },
    });
    expect(JSON.stringify(summary)).not.toContain("big");
    expect(summary.suggestedLinks).toEqual(["a::depends-on::b"]);
  });

  it("stands in for the record when this checkout has none, and the local record wins when there is one", async () => {
    const base = await newBase();
    await Model.init(base, { name: "Travels", version: "0.1.0" });
    const created = JSON.parse(((await changesetCreateHandler({ name: "as-built", rootPath: base })) as any).content[0].text);
    await writeExtractionSummary(base, { ...RECORD, changesetId: created.id });
    expect(existsSync(join(base, "documentation-robotics", "changesets", created.id, "extraction.json"))).toBe(true);
    expect((await readExtractionSummary(base, created.id))?.gitHead).toBe("9f6f50fabc");

    const fromSummary = await readExtractionRecord(base, { id: created.id, name: "as-built" });
    expect(fromSummary).toMatchObject({
      source: "summary",
      summaryOf: { gitHead: "9f6f50fabc", since: "main" },
      cards: [],
      candidateDeletes: ["application.applicationfunction.h"],
      suggestedLinks: ["a::depends-on::b"],
      suggestedDeletes: ["application.applicationfunction.i"],
    });
    expect(fromSummary?.staged.map((s) => s.id)).toEqual(["application.applicationfunction.f"]);

    const dir = join(base, ".dr", "analyzers", "extract");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${created.id}.json`), JSON.stringify({ ...RECORD, changesetId: created.id, cards: [], staged: [] }));
    expect((await readExtractionRecord(base, { id: created.id, name: "as-built" }))?.source).toBe("changeset");
  });

  it("carries what the run read (commit, since, merge base) in the summary, for the staleness check (#2090)", async () => {
    const base = await newBase();
    await Model.init(base, { name: "Travels", version: "0.1.0" });
    const created = JSON.parse(((await changesetCreateHandler({ name: "as-built", rootPath: base })) as any).content[0].text);
    await writeExtractionSummary(base, { ...RECORD, changesetId: created.id, base: "bbbbbbb" });
    expect((await readExtractionRecord(base, { id: created.id, name: "as-built" }))?.read).toEqual({ gitHead: "9f6f50fabc", since: "main", base: "bbbbbbb" });
    // A record made before the base was kept has none.
    await writeExtractionSummary(base, { ...RECORD, changesetId: created.id });
    expect((await readExtractionRecord(base, { id: created.id, name: "as-built" }))?.read).toEqual({ gitHead: "9f6f50fabc", since: "main" });
  });

  it("writes nothing for a changeset that has no folder", async () => {
    const base = await newBase();
    await mkdir(join(base, "documentation-robotics", "changesets"), { recursive: true });
    await writeExtractionSummary(base, { ...RECORD, changesetId: "nope" });
    expect(existsSync(join(base, "documentation-robotics", "changesets", "nope"))).toBe(false);
  });
});

describe("decisions kept per worktree (#2104)", () => {
  async function repoWithWorktrees(names: string[]) {
    const base = await newBase();
    const main = join(base, "main");
    await mkdir(main, { recursive: true });
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "x");
    const worktrees: string[] = [];
    for (const n of names) {
      const wt = join(base, n);
      git(main, "worktree", "add", "-q", "-b", n, wt);
      worktrees.push(wt);
    }
    return { main, worktrees };
  }
  const shared = (main: string) => join(main, ".git", "dr", "extract", "decisions.json");

  it("gives the main checkout and each worktree its own file", async () => {
    const { main, worktrees } = await repoWithWorktrees(["a", "b"]);
    expect(await decisionsFilePath(main)).toBe(shared(main));
    const [a, b] = await Promise.all(worktrees.map((w) => decisionsFilePath(w)));
    expect(a).not.toBe(b);
    expect(a).not.toBe(shared(main));
    expect(a).toContain(join(".git", "worktrees"));
  });

  it("keeps two worktrees' decisions independent", async () => {
    const { main, worktrees } = await repoWithWorktrees(["a", "b"]);
    await writeDecisionsText(worktrees[0], JSON.stringify({ version: 1, notElements: { "a.ts::x": { symbol: "x" } } }));
    expect((await readDecisionsText(worktrees[1])).text).toBeNull();
    await writeDecisionsText(worktrees[1], JSON.stringify({ version: 1, notElements: { "b.ts::y": { symbol: "y" } } }));
    expect(Object.keys(JSON.parse((await readDecisionsText(worktrees[0])).text!).notElements)).toEqual(["a.ts::x"]);
    expect(Object.keys(JSON.parse((await readDecisionsText(worktrees[1])).text!).notElements)).toEqual(["b.ts::y"]);
    expect(existsSync(shared(main))).toBe(false);
  });

  it("starts a worktree from a copy of the shared file on first use and leaves the shared file as it is", async () => {
    const { main, worktrees } = await repoWithWorktrees(["a"]);
    const sharedText = JSON.stringify({ version: 1, notElements: { "s.ts::z": { symbol: "z" } } });
    await mkdir(join(shared(main), ".."), { recursive: true });
    await writeFile(shared(main), sharedText);

    const first = JSON.parse((await readDecisionsText(worktrees[0])).text!);
    expect(Object.keys(first.notElements)).toEqual(["s.ts::z"]);

    // A later change in the shared file does not reach the worktree, and the worktree's does not reach it
    await writeFile(shared(main), JSON.stringify({ version: 1, notElements: {} }));
    expect(Object.keys(JSON.parse((await readDecisionsText(worktrees[0])).text!).notElements)).toEqual(["s.ts::z"]);
    await writeDecisionsText(worktrees[0], JSON.stringify({ version: 1, notElements: { "w.ts::q": { symbol: "q" } } }));
    expect(JSON.parse(await readFile(shared(main), "utf-8")).notElements).toEqual({});
  });

  it("takes in a checkout's own earlier file once, over the copy", async () => {
    const { main, worktrees } = await repoWithWorktrees(["a"]);
    const wt = worktrees[0];
    await mkdir(join(shared(main), ".."), { recursive: true });
    await writeFile(shared(main), JSON.stringify({ version: 1, notElements: { "b.ts::y": { symbol: "y" } } }));
    const own = join(wt, LOCAL_DECISIONS_FILE);
    await mkdir(join(own, ".."), { recursive: true });
    await writeFile(own, JSON.stringify({ version: 1, notElements: { "a.ts::x": { symbol: "x" } } }));

    const seen = JSON.parse((await readDecisionsText(wt)).text!);
    expect(Object.keys(seen.notElements).sort()).toEqual(["a.ts::x", "b.ts::y"]);
    expect(existsSync(own)).toBe(false);
  });

  it("keeps the checkout's own file outside git", async () => {
    const base = await newBase();
    const folder = join(base, "plain");
    await mkdir(folder, { recursive: true });
    expect(await decisionsFilePath(folder)).toBe(join(folder, LOCAL_DECISIONS_FILE));
    expect((await readDecisionsText(folder)).text).toBeNull();
    await writeDecisionsText(folder, "{}");
    expect((await readDecisionsText(folder)).text).toBe("{}");
  });
});
