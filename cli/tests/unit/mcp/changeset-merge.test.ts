/**
 * changeset_merge (#1421) against real git branches: a model changed on another branch is carried
 * onto this one as a staged changeset, with what overlaps left for a decision.
 */
import { describe, it, expect, afterAll } from "bun:test";
import { mkdir, realpath, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { modelDeleteHandler } from "../../../src/mcp/tools/model-delete.js";
import { changesetUnstageHandler } from "../../../src/mcp/tools/changeset-editing.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { changesetMergeHandler } from "../../../src/mcp/tools/changeset-merge.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";

const made: string[] = [];
afterAll(async () => {
  clearModelCache();
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

const payload = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0].text!);

async function fn(root: string, name: string, extra: Record<string, unknown> = {}) {
  clearModelCache();
  const result = await modelAddHandler({
    rootPath: root,
    elements: [{ layer: "application", type: "applicationfunction", name, description: `${name} does ${name}`, ...extra }],
  } as never);
  expect((result as { isError?: boolean }).isError).toBeFalsy();
}

describe("changeset_merge", () => {
  it("carries the other branch's model changes as a changeset and lists what needs a decision", async () => {
    clearModelCache();
    const dir = join(tmpdir(), `dr-merge-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(dir, { recursive: true });
    made.push(dir);
    const root = await realpath(dir);
    git(root, "init", "-q", "-b", "main");
    await Model.init(root, { name: "Merge", version: "0.1.0" });
    await fn(root, "shared");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");

    git(root, "checkout", "-q", "-b", "other");
    await fn(root, "from-other", { sourceFile: "src/o.ts", sourceSymbol: "fromOther", sourceProvenance: "manual" });
    clearModelCache();
    await modelUpdateHandler({ rootPath: root, id: "application.applicationfunction.shared", description: "changed on other" } as never);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "other");

    git(root, "checkout", "-q", "main");
    await fn(root, "from-main", { sourceFile: "src/o.ts", sourceSymbol: "fromOther", sourceProvenance: "manual" });
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "main");

    // Report only: the other branch's add looks like main's (same source reference), the edit applies
    clearModelCache();
    const report = payload(await changesetMergeHandler({ rootPath: root, from: "other" }));
    expect(report.counts.elementsUpdated).toBe(1);
    expect(report.counts.elementsAdded).toBe(0);
    expect(report.pairings.total).toBe(1);
    expect(report.pairings.listed[0]).toMatchObject({
      theirs: "application.applicationfunction.from-other",
      ours: "application.applicationfunction.from-main",
      accepted: false,
    });
    expect(report.staged).toBeNull();

    // Stage with the pairing declined: only the edit is staged
    clearModelCache();
    const staged = payload(await changesetMergeHandler({ rootPath: root, from: "other", stage: true, changeset: "carry-other" }));
    expect(staged.staged).toMatchObject({ name: "carry-other", changes: 1 });
    const changes = (await new StagedChangesetStorage(root).load(staged.staged.id)).changes;
    expect(changes.map((c) => `${c.type}:${c.elementId}`)).toEqual(["update:application.applicationfunction.shared"]);

    // The same name can't be staged twice
    clearModelCache();
    const again = await changesetMergeHandler({ rootPath: root, from: "other", stage: true, changeset: "carry-other" });
    expect((again as { isError?: boolean }).isError).toBe(true);
  });

  it("reads the links of an element the other branch deleted as the delete's: unstaging it brings them back", async () => {
    clearModelCache();
    const dir = join(tmpdir(), `dr-merge-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(dir, { recursive: true });
    made.push(dir);
    const root = await realpath(dir);
    const id = (name: string) => `application.applicationfunction.${name}`;
    git(root, "init", "-q", "-b", "main");
    await Model.init(root, { name: "Merge", version: "0.1.0" });
    for (const name of ["one", "two", "three"]) await fn(root, name);
    clearModelCache();
    for (const target of ["two", "three"]) await relationshipAddHandler({ rootPath: root, source: id("one"), predicate: "depends-on", target: id(target) } as never);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    git(root, "checkout", "-q", "-b", "other");
    clearModelCache();
    await modelDeleteHandler({ rootPath: root, id: id("two"), force: true } as never);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "other");
    git(root, "checkout", "-q", "main");
    clearModelCache();
    const { staged } = payload(await changesetMergeHandler({ rootPath: root, from: "other", stage: true }));
    const types = async () => (await new StagedChangesetStorage(root).load(staged.id))!.changes.map((change) => change.type);
    expect(await types()).toEqual(["delete", "relationship-delete"]);
    clearModelCache();
    const result = await changesetUnstageHandler({ rootPath: root, changeset: staged.id, elementId: id("two") } as never);
    expect(payload(result).notes.join()).toContain("The other branch may have removed them on purpose");
    expect(await types()).toEqual([]);
  });
});
