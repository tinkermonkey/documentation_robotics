/**
 * Changeset files are written atomically (#2132): a reader that doesn't hold the changeset's lock
 * (a write refused while a landing runs, a status listing, the viewer) sees a file whole, the old
 * one or the new one, never truncated or half-written. A write that truncates the file in place
 * and then fills it opens that window; a write to a temp file renamed over the target does not.
 *
 * `staging-area-landing-serializes-writes` once failed under the `--concurrent` unit block with
 * "metadata.yaml is not valid YAML ... line 9": its refused writer read the file mid-landing.
 */

import { describe, it, expect } from "bun:test";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearActiveMarker,
  readActiveMarker,
  readLandedNote,
  writeActiveMarker,
  writeLandedNote,
} from "../../../src/core/active-changeset-marker.js";
import { recordChangesetWrite } from "../../../src/core/changeset-write-activity.js";
import { readExtractionSummary, writeExtractionSummary } from "../../../src/core/extraction-summary.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";

async function newRoot(): Promise<string> {
  const root = join(tmpdir(), `dr-atomic-files-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(root, { recursive: true });
  return root;
}

/** The file's inode: an in-place write keeps it, a rename of a fresh temp file over it changes it. */
async function inode(file: string): Promise<number> {
  return (await stat(file)).ino;
}

function goal(name: string) {
  const id = `motivation.goal.${name}`;
  return {
    type: "add" as const,
    elementId: id,
    layerName: "motivation",
    after: {
      id: crypto.randomUUID(),
      path: id,
      spec_node_id: "motivation.goal",
      layer_id: "motivation",
      type: "goal",
      name,
      description: "x".repeat(200),
      attributes: { priority: "high" },
      layer: "motivation",
    },
  };
}

async function newChangeset(root: string, id = "plan") {
  const storage = new StagedChangesetStorage(root);
  await storage.create(id, id, "A plan whose files are rewritten.", "base-snapshot");
  return storage;
}

describe("changeset files are written atomically (#2132)", () => {
  it("replaces metadata.yaml, changes.yaml and the unstaged file instead of rewriting them in place", async () => {
    const root = await newRoot();
    try {
      const storage = await newChangeset(root);
      await storage.addChanges("plan", [goal("one")]);
      const folder = join(root, "documentation-robotics", "changesets", "plan");
      const before = {
        metadata: await inode(join(folder, "metadata.yaml")),
        changes: await inode(join(folder, "changes.yaml")),
      };

      const plan = (await storage.load("plan"))!;
      plan.status = "staged";
      plan.description = "A new description.";
      await storage.save(plan);

      expect(await inode(join(folder, "metadata.yaml"))).not.toBe(before.metadata);
      expect(await inode(join(folder, "changes.yaml"))).not.toBe(before.changes);
      // Nothing is left beside them: no temp file from the writes.
      expect((await readdir(folder)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("creates a changeset's files with no temp file left behind", async () => {
    const root = await newRoot();
    try {
      await newChangeset(root);
      const folder = join(root, "documentation-robotics", "changesets", "plan");
      expect((await readdir(folder)).sort()).toEqual(["changes.yaml", "metadata.yaml"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("replaces the active marker, the landed note and the last-writer record instead of rewriting them in place", async () => {
    const root = await newRoot();
    try {
      await writeActiveMarker(root, "changeset-1");
      const marker = join(root, ".dr", "active-changeset");
      const markerBefore = await inode(marker);
      await writeActiveMarker(root, "changeset-2");
      expect(await inode(marker)).not.toBe(markerBefore);
      expect(await readActiveMarker(root)).toBe("changeset-2");

      // Clearing is an empty marker, written the same way: never a window with a partial one.
      const clearedBefore = await inode(marker);
      await clearActiveMarker(root);
      expect(await inode(marker)).not.toBe(clearedBefore);
      expect(await readActiveMarker(root)).toBeNull();

      const note = { id: "changeset-2", name: "plan", landedAt: new Date().toISOString() };
      await writeLandedNote(root, note);
      const noteFile = join(root, ".dr", "landed-changeset");
      const noteBefore = await inode(noteFile);
      await writeLandedNote(root, { ...note, name: "plan-again" });
      expect(await inode(noteFile)).not.toBe(noteBefore);
      expect((await readLandedNote(root))?.name).toBe("plan-again");

      await recordChangesetWrite(root, "changeset-2");
      const writes = join(root, ".dr", "changeset-writes", "changeset-2.json");
      const writesBefore = await inode(writes);
      await recordChangesetWrite(root, "changeset-2");
      expect(await inode(writes)).not.toBe(writesBefore);

      for (const dir of [join(root, ".dr"), join(root, ".dr", "changeset-writes")]) {
        expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("writes the extraction summary in the changeset folder by replacing the file", async () => {
    const root = await newRoot();
    try {
      await newChangeset(root, "as-built");
      const record = {
        changesetId: "as-built",
        changesetName: "as-built",
        gitHead: "abc123",
        since: "main",
        layers: null,
        staged: [],
        updated: [],
        candidateDeletes: [],
        suggestedLinks: [],
        suggestedDeletes: [],
      };
      await writeExtractionSummary(root, record as never);
      const file = join(root, "documentation-robotics", "changesets", "as-built", "extraction.json");
      const before = await inode(file);
      await writeExtractionSummary(root, { ...record, gitHead: "def456" } as never);
      expect(await inode(file)).not.toBe(before);
      expect((await readExtractionSummary(root, "as-built"))?.gitHead).toBe("def456");
      expect((await readdir(join(root, "documentation-robotics", "changesets", "as-built"))).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
