/**
 * Listing changesets without parsing them (#1436): StagedChangesetStorage.listStatuses reads each
 * folder's status from metadata.yaml alone, cached by mtime and size; changesetFilesStamp tells a
 * reader when a changeset's files changed.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  StagedChangesetStorage,
  changesetFilesStamp,
  readMetadataStatus,
} from "../../../src/core/staged-changeset-storage.js";
import { changesetsOfUnstagedDecisions } from "../../../src/core/extraction-decisions.js";

const scratchDirs: string[] = [];
async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dr-statuses-"));
  scratchDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(scratchDirs.map((d) => rm(d, { recursive: true, force: true })));
});

async function changeset(root: string, id: string, metadata: string, changes = "[]\n"): Promise<string> {
  const dir = path.join(root, "documentation-robotics", "changesets", id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "metadata.yaml"), metadata);
  await writeFile(path.join(dir, "changes.yaml"), changes);
  return dir;
}

describe("readMetadataStatus", () => {
  it("reads a top-level status line, plain or quoted", () => {
    expect(readMetadataStatus("id: a\nstatus: staged\nstats:\n  additions: 1\n")).toBe("staged");
    expect(readMetadataStatus('id: a\nstatus: "committed"\n')).toBe("committed");
    expect(readMetadataStatus("id: a\nstatus: 'discarded' # landed\n")).toBe("discarded");
  });

  it("ignores an indented status (a tombstone's) and parses the file when there is no single top-level one", () => {
    const text = "id: a\nunstaged:\n  - change:\n      status: staged\nstatus: committed\n";
    expect(readMetadataStatus(text)).toBe("committed");
    // Two top-level lines (not valid YAML as one mapping): parsed, and unreadable is null.
    expect(readMetadataStatus("status: staged\nstatus: committed\n")).toBeNull();
  });

  it("skips an empty metadata.yaml (one read mid-write), as load() does", async () => {
    expect(readMetadataStatus("")).toBeNull();
    expect(readMetadataStatus("\n  \n")).toBeNull();
    expect(readMetadataStatus("- a list\n")).toBeNull();
    const root = await scratch();
    await changeset(root, "half", "");
    const storage = new StagedChangesetStorage(root);
    expect(await storage.listStatuses()).toEqual([{ id: "half", status: null }]);
    await expect(storage.load("half")).rejects.toThrow("metadata.yaml is empty or not a mapping");
  });

  it("reads metadata with no status as staged, as loading the changeset does", () => {
    expect(readMetadataStatus("description: |\n  status: committed\nname: x\n")).toBe("staged");
    expect(readMetadataStatus("id: a\nname: a\n")).toBe("staged");
  });
});

describe("StagedChangesetStorage.listStatuses", () => {
  it("lists every folder's status from metadata.yaml, whatever changes.yaml holds", async () => {
    const root = await scratch();
    await changeset(root, "one", "id: one\nstatus: staged\n");
    await changeset(root, "two", "id: two\nstatus: committed\n", "{{{ not yaml at all");
    await mkdir(path.join(root, "documentation-robotics", "changesets", "empty"), { recursive: true });

    const statuses = await new StagedChangesetStorage(root).listStatuses();
    expect(statuses.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "empty", status: null },
      { id: "one", status: "staged" },
      { id: "two", status: "committed" },
    ]);
  });

  it("reads a status again when the file changes, not before", async () => {
    const root = await scratch();
    const dir = await changeset(root, "one", "id: one\nstatus: staged\n");
    const storage = new StagedChangesetStorage(root);
    expect(await storage.listStatuses()).toEqual([{ id: "one", status: "staged" }]);

    // Same size and mtime: the cached status stands (proof the file is not read again).
    const file = path.join(dir, "metadata.yaml");
    const when = new Date("2026-11-25T10:00:00Z");
    await utimes(file, when, when);
    expect(await storage.listStatuses()).toEqual([{ id: "one", status: "staged" }]);
    await writeFile(file, "id: one\nstatus: landed\n");
    await utimes(file, when, when);
    expect(await storage.listStatuses()).toEqual([{ id: "one", status: "staged" }]);

    // A rewrite that moves the mtime is read.
    await utimes(file, new Date(), new Date());
    expect(await storage.listStatuses()).toEqual([{ id: "one", status: "landed" }]);
  });

  it("is empty for a project with no changesets folder", async () => {
    expect(await new StagedChangesetStorage(await scratch()).listStatuses()).toEqual([]);
    expect(await new StagedChangesetStorage(await scratch()).listIds()).toEqual([]);
  });
});

describe("changesetFilesStamp", () => {
  it("changes when metadata, changes or the review file is rewritten", async () => {
    const root = await scratch();
    const dir = await changeset(root, "one", "id: one\nstatus: staged\n");
    const first = await changesetFilesStamp(dir);
    expect(await changesetFilesStamp(dir)).toBe(first);
    await writeFile(path.join(dir, "changes.yaml"), "- type: add\n  elementId: a.b.c\n");
    const second = await changesetFilesStamp(dir);
    expect(second).not.toBe(first);
    await writeFile(path.join(dir, "review.yaml"), "decisions: []\n");
    expect(await changesetFilesStamp(dir)).not.toBe(second);
  });

  it("sees metadata rewritten at the same size within one timestamp tick", async () => {
    const root = await scratch();
    const dir = await changeset(root, "one", "id: one\nstatus: staged\n");
    const file = path.join(dir, "metadata.yaml");
    const when = new Date("2026-11-25T10:00:00Z");
    await utimes(file, when, when);
    const before = await changesetFilesStamp(dir);
    await writeFile(file, "id: one\nstatus: landed\n");
    await utimes(file, when, when);
    expect(await changesetFilesStamp(dir)).not.toBe(before);
  });
});

describe("StagedChangesetStorage.statusesOf (#2893)", () => {
  const metadata = (id: string, status: string) =>
    `id: ${id}\nname: ${id}\ncreated: 2026-01-01T00:00:00.000Z\nmodified: 2026-01-01T00:00:00.000Z\nstatus: ${status}\nbaseSnapshot: ""\n`;

  it("gives the named changesets the statuses the full listing gives them, and no others", async () => {
    const root = await scratch();
    await changeset(root, "one", metadata("one", "staged"));
    await changeset(root, "two", metadata("two", "committed"));
    await changeset(root, "other", metadata("other", "staged"));
    // A folder named otherwise than its changeset: found by the id its metadata names.
    await changeset(root, "folder", metadata("renamed", "recorded"));
    // Damaged: the listing leaves it out, and so does this.
    await changeset(root, "broken", metadata("broken", "staged"), "- [unclosed\n");
    const storage = new StagedChangesetStorage(root);

    const listed = (await storage.listWithProblems()).changesets.map((c) => ({ id: c.id, status: c.status }));
    const asked = new Set(["one", "two", "renamed", "broken", "gone"]);
    const statuses = await storage.statusesOf(asked);
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    expect(statuses.sort(byId)).toEqual(listed.filter((c) => asked.has(c.id)).sort(byId));
    expect(statuses.map((s) => s.id)).toEqual(["one", "renamed", "two"]);
  });

  it("reads nothing when no changeset is named, and finds none where there is no folder", async () => {
    const storage = new StagedChangesetStorage(await scratch());
    expect(await storage.statusesOf(new Set())).toEqual([]);
    expect(await storage.statusesOf(new Set(["one"]))).toEqual([]);
  });
});

describe("changesetsOfUnstagedDecisions (#2893)", () => {
  it("names the changesets of unstage decisions, in either map, and nothing else", async () => {
    const root = await scratch();
    const dir = path.join(root, ".dr", "analyzers", "extract");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "decisions.json"),
      JSON.stringify({
        version: 1,
        notElements: { a: { how: "unstaged", changesetId: "one" }, b: { how: "rejected", changesetId: "two" }, c: null },
        notRelationships: { d: { how: "unstaged", changesetId: "three" }, e: { how: "unstaged" } },
      })
    );
    expect([...(await changesetsOfUnstagedDecisions(root))].sort()).toEqual(["one", "three"]);
  });

  it("names none when there is no decisions file, or it is not JSON", async () => {
    const root = await scratch();
    expect([...(await changesetsOfUnstagedDecisions(root))]).toEqual([]);
    await mkdir(path.join(root, ".dr", "analyzers", "extract"), { recursive: true });
    await writeFile(path.join(root, ".dr", "analyzers", "extract", "decisions.json"), "{ not json");
    expect([...(await changesetsOfUnstagedDecisions(root))]).toEqual([]);
  });
});
