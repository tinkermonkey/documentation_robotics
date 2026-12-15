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

describe("decisions shared by the checkouts of a repository", () => {
  it("is one file for the main checkout and its worktrees, and takes in a checkout's own earlier file once", async () => {
    const base = await newBase();
    const main = join(base, "main");
    await mkdir(main, { recursive: true });
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "x");
    const worktree = join(base, "wt");
    git(main, "worktree", "add", "-q", "-b", "other", worktree);

    expect(await decisionsFilePath(worktree)).toBe(await decisionsFilePath(main));
    expect(await decisionsFilePath(main)).toBe(join(main, ".git", "dr", "extract", "decisions.json"));

    // The worktree had decided something before the file was shared
    const own = join(worktree, LOCAL_DECISIONS_FILE);
    await mkdir(join(own, ".."), { recursive: true });
    await writeFile(own, JSON.stringify({ version: 1, notElements: { "a.ts::x": { symbol: "x" } } }));
    await writeDecisionsText(main, JSON.stringify({ version: 1, notElements: { "b.ts::y": { symbol: "y" } } }));

    const seen = JSON.parse((await readDecisionsText(worktree)).text!);
    expect(Object.keys(seen.notElements).sort()).toEqual(["a.ts::x", "b.ts::y"]);
    expect(existsSync(own)).toBe(false);
    expect(JSON.parse(await readFile(await decisionsFilePath(main), "utf-8")).notElements["a.ts::x"]).toBeDefined();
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
