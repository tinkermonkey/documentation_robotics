/**
 * project_status and changeset_commit_preview name what a landing left behind, in a git repository:
 * landing records not committed (#2324), a base branch that changed what the plan changes (#2349),
 * and model text a later merge brought in that names an element the plan deleted (#2634). A landing
 * on a manifest an older dr wrote leaves its history where it is (#2324).
 */

import { describe, it, expect, afterEach } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml, stringify } from "yaml";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { changesetActivateHandler, changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { changesetCommitHandler, changesetCommitPreviewHandler } from "../../../src/mcp/tools/changeset-commit.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { modelDeleteHandler } from "../../../src/mcp/tools/model-delete.js";
import { changesetUnstageHandler } from "../../../src/mcp/tools/changeset-editing.js";
import { projectStatus } from "../../../src/mcp/tools/project-status.js";

const parse = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0].text!);

const roots: string[] = [];
afterEach(async () => {
  clearModelCache();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function git(root: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf-8" });
  expect(`${args.join(" ")}: ${r.status === 0 ? "" : r.stderr + r.stdout}`).toBe(`${args.join(" ")}: `);
  return r.stdout;
}

function commit(root: string, message: string): void {
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
  clearModelCache();
}

async function add(root: string, name: string, description = `About ${name}`): Promise<void> {
  clearModelCache();
  const added = parse(await modelAddHandler({ layer: "motivation", type: "goal", name, description, attributes: { priority: "high" }, rootPath: root }));
  expect(added.error).toBeUndefined();
}

/** A model with two goals, committed on main. */
async function project(): Promise<string> {
  clearModelCache();
  const root = join(tmpdir(), `dr-status-landing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  roots.push(root);
  await mkdir(root, { recursive: true });
  await Model.init(root, { name: "Status after landing", version: "0.1.0" });
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  await writeFile(join(root, ".gitignore"), ".dr/\n");
  await add(root, "Plain Port 6000");
  await add(root, "Faster Checkout");
  commit(root, "base");
  return root;
}

const status = async (root: string) => {
  clearModelCache();
  return projectStatus({ rootPath: root });
};

async function land(root: string, name: string): Promise<any> {
  clearModelCache();
  const landed = parse(await changesetCommitHandler({ changeset: name, rootPath: root }));
  clearModelCache();
  expect(landed.error).toBeUndefined();
  return landed;
}

describe("a landing on a manifest an older dr wrote (#2324)", () => {
  it("writes only its own landing record and leaves the manifest's history where it is", async () => {
    const root = await project();
    const manifestPath = join(root, "documentation-robotics", "model", "manifest.yaml");
    const manifest = parseYaml(await readFile(manifestPath, "utf-8"));
    const history = [{ name: "old", committed_at: "2025-01-01T00:00:00.000Z", action: "committed" }];
    manifest.changeset_history = history;
    await writeFile(manifestPath, stringify(manifest));
    commit(root, "an older dr's manifest");

    git(root, "checkout", "-qb", "feature");
    await changesetCreateHandler({ name: "the-plan", rootPath: root });
    await add(root, "Lower Cost");
    const landed = await land(root, "the-plan");

    const written = git(root, "status", "--porcelain", "--untracked-files=all", "--", "documentation-robotics/model/landings")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.slice(3));
    expect(written).toHaveLength(1);
    expect(written[0]).toContain("the-plan");
    expect(landed.filesToCommit).toContain(written[0]);
    expect(parseYaml(await readFile(manifestPath, "utf-8")).changeset_history).toEqual(history);
  });
});

describe("project_status names landing records that are not committed (#2324)", () => {
  it("says so until they are committed, and nothing after", async () => {
    const root = await project();
    git(root, "checkout", "-qb", "feature");
    await changesetCreateHandler({ name: "the-plan", rootPath: root });
    await add(root, "Lower Cost");
    await land(root, "the-plan");

    const untracked = (await status(root)) as any;
    expect(untracked.changesets.untracked.records.total).toBe(1);
    expect(untracked.changesets.untracked.records.files[0]).toContain("-committed-the-plan.yaml");
    expect(untracked.nextStep.summary).toContain("1 landing record(s) in documentation-robotics/model/landings/ are not committed");

    git(root, "add", "-A");
    const staged = (await status(root)) as any;
    expect(staged.changesets.untracked.records.total).toBe(1);

    commit(root, "land");
    const committed = (await status(root)) as any;
    expect(committed.changesets.untracked).toBeUndefined();
  });
});

describe("a base branch that edited an element whose id the plan gives to another (#2775)", () => {
  it.each([
    ["the two read differently", undefined],
    ["the two share the field, so git would not conflict", "Shared"],
  ])("is named when %s", async (_, description) => {
    const root = await project();
    if (description) {
      await modelUpdateHandler({ updates: ["faster-checkout", "plain-port-6000"].map((id) => ({ id: `motivation.goal.${id}`, description })), rootPath: root });
      commit(root, "one description");
    }
    git(root, "checkout", "-qb", "feature");
    await changesetCreateHandler({ name: "the-plan", rootPath: root });
    await modelDeleteHandler({ id: "motivation.goal.faster-checkout", rootPath: root } as any);
    await modelUpdateHandler({ id: "motivation.goal.plain-port-6000", newId: "motivation.goal.faster-checkout", rootPath: root });
    commit(root, "plan");
    git(root, "checkout", "-q", "main");
    await modelUpdateHandler({ id: "motivation.goal.faster-checkout", description: "Edited on main", rootPath: root });
    commit(root, "main edits it");
    git(root, "checkout", "-q", "feature");
    clearModelCache();
    const preview = parse(await changesetCommitPreviewHandler({ changeset: "the-plan", rootPath: root }));
    expect(preview.summary).toContain("motivation.goal.faster-checkout (edited there, and the plan gives its id to another element)");
  });
});

describe("a base branch that changed what a staged plan changes (#2349)", () => {
  async function staged(): Promise<string> {
    const root = await project();
    git(root, "checkout", "-qb", "feature");
    await changesetCreateHandler({ name: "the-plan", rootPath: root });
    clearModelCache();
    await modelUpdateHandler({ id: "motivation.goal.faster-checkout", description: "The plan says", rootPath: root });
    await changesetDeactivateHandler({ rootPath: root });
    commit(root, "plan");
    return root;
  }

  /** On main: the edit `change` makes, committed; back on the branch with the plan active. */
  async function onMain(root: string, change: () => Promise<unknown>): Promise<void> {
    git(root, "checkout", "-q", "main");
    clearModelCache();
    await change();
    commit(root, "main moves");
    git(root, "checkout", "-q", "feature");
    clearModelCache();
    await changesetActivateHandler({ changeset: "the-plan", rootPath: root });
    clearModelCache();
  }

  it("warns in the preview and in project_status, naming the element and field", async () => {
    const root = await staged();
    await onMain(root, () => modelUpdateHandler({ id: "motivation.goal.faster-checkout", description: "Main says", rootPath: root }));

    const expected = "main changed what this plan changes since this branch left it, so they will conflict: motivation.goal.faster-checkout (both changed 'description')";
    const preview = parse(await changesetCommitPreviewHandler({ changeset: "the-plan", rootPath: root }));
    expect(preview.summary).toContain(expected);
    const s = (await status(root)) as any;
    expect(s.changesets.baseConflicts).toContain(expected);
    expect(s.nextStep.summary).toContain(expected);
  });

  it("warns when the base removed what the plan updates", async () => {
    const root = await staged();
    await onMain(root, () => modelDeleteHandler({ id: "motivation.goal.faster-checkout", rootPath: root } as never));
    const s = (await status(root)) as any;
    expect(s.changesets.baseConflicts).toContain("motivation.goal.faster-checkout (removed there)");
  });

  it("says it can't tell in a clone too shallow to hold where the branch left the base", async () => {
    const origin = await staged();
    await onMain(origin, () => modelUpdateHandler({ id: "motivation.goal.faster-checkout", description: "Main says", rootPath: origin }));
    await changesetDeactivateHandler({ rootPath: origin });
    // The clone takes its base branch from the branch checked out here
    git(origin, "checkout", "-q", "main");
    const root = `${origin}-shallow`;
    roots.push(root);
    git(origin, "clone", "-q", "--depth", "1", "--no-single-branch", "--branch", "feature", `file://${origin}`, root);
    clearModelCache();
    await changesetActivateHandler({ changeset: "the-plan", rootPath: root });
    expect(((await status(root)) as any).changesets.baseConflicts).toContain("changed what this plan changes: git finds no commit this branch shares with it");
  });

  it("says nothing when the base only laid the file out again", async () => {
    const root = await staged();
    await onMain(root, async () => {
      const file = join(root, "documentation-robotics", "model", "01_motivation", "goal.yaml");
      const entries = Object.entries(parseYaml(await readFile(file, "utf-8"))).reverse();
      await writeFile(file, stringify(Object.fromEntries(entries)));
    });
    expect(((await status(root)) as any).changesets.baseConflicts).toBeUndefined();
  });

  it("says nothing when the base changed other fields or other elements", async () => {
    const root = await staged();
    await onMain(root, async () => {
      await modelUpdateHandler({ id: "motivation.goal.faster-checkout", attributes: { priority: "low" }, rootPath: root });
      clearModelCache();
      await modelUpdateHandler({ id: "motivation.goal.plain-port-6000", description: "Main says", rootPath: root });
    });
    const preview = parse(await changesetCommitPreviewHandler({ changeset: "the-plan", rootPath: root }));
    expect(preview.summary).not.toContain("will conflict");
    const s = (await status(root)) as any;
    expect(s.changesets.baseConflicts).toBeUndefined();
  });
});

describe("a base branch that changed a link a staged plan changes (#2349)", () => {
  const link = { source: "motivation.goal.faster-checkout", predicate: "aggregates", target: "motivation.goal.plain-port-6000" };

  /** The plan adds the link with `ours`, main adds it with `theirs`: project_status after. */
  async function bothAdd(ours: Record<string, unknown>, theirs: Record<string, unknown>): Promise<any> {
    const root = await project();
    git(root, "checkout", "-qb", "feature");
    await changesetCreateHandler({ name: "the-plan", rootPath: root });
    clearModelCache();
    expect(parse(await relationshipAddHandler({ ...link, properties: ours, rootPath: root })).error).toBeUndefined();
    await changesetDeactivateHandler({ rootPath: root });
    commit(root, "plan");
    git(root, "checkout", "-q", "main");
    clearModelCache();
    expect(parse(await relationshipAddHandler({ ...link, properties: theirs, rootPath: root })).error).toBeUndefined();
    commit(root, "main moves");
    git(root, "checkout", "-q", "feature");
    clearModelCache();
    await changesetActivateHandler({ changeset: "the-plan", rootPath: root });
    return status(root);
  }

  it("warns when the two added it with different properties", async () => {
    const s = await bothAdd({ weight: "1" }, { weight: "2" });
    expect(s.changesets.baseConflicts).toContain(
      "motivation.goal.faster-checkout::aggregates::motivation.goal.plain-port-6000 (added there too, differently)"
    );
  });

  it("says nothing when the two added it alike", async () => {
    const s = await bothAdd({ weight: "1" }, { weight: "1" });
    expect(s.changesets.baseConflicts).toBeUndefined();
  });
});

describe("a merge that brings model changes in after a plan landed (#2634)", () => {
  async function landedDelete(): Promise<string> {
    const root = await project();
    git(root, "checkout", "-qb", "feature");
    await changesetCreateHandler({ name: "retire-port", rootPath: root });
    clearModelCache();
    await modelDeleteHandler({ id: "motivation.goal.plain-port-6000", rootPath: root } as never);
    await land(root, "retire-port");
    // The landed plan was active: without this, later writes are refused
    await changesetDeactivateHandler({ rootPath: root });
    commit(root, "land");
    return root;
  }

  async function mergeFromMain(root: string, name: string, description: string): Promise<void> {
    git(root, "checkout", "-q", "main");
    await add(root, name, description);
    commit(root, "main adds");
    git(root, "checkout", "-q", "feature");
    git(root, "merge", "-q", "--no-edit", "main");
    clearModelCache();
  }

  it("says the landing is not the last model change and lists the text to check", async () => {
    const root = await landedDelete();
    expect(((await status(root)) as any).changesets.landedOnBranch.mergedAfter).toBeUndefined();

    // "Audit Events" sorts away from the deleted entry, so git's line merge does it with no dr installed
    await mergeFromMain(root, "Audit Events", "Events arrive over TLS (Cantina: plain port 6000).");
    const s = (await status(root)) as any;
    const found = s.changesets.landedOnBranch.mergedAfter;
    expect(found.mentions).toEqual([{ id: "motivation.goal.audit-events", field: "description", deleted: "motivation.goal.plain-port-6000" }]);
    expect(s.nextStep.summary).toContain('after "retire-port" landed, so the landing is not the last model change');
    expect(s.nextStep.summary).toContain("motivation.goal.audit-events (description) names motivation.goal.plain-port-6000");
    expect(JSON.stringify(s.codeDrift)).not.toContain("audit-events");

    // Fixed on the branch: nothing left to check in it
    await modelUpdateHandler({ id: "motivation.goal.audit-events", description: "Events arrive over TLS.", rootPath: root });
    clearModelCache();
    const fixed = (await status(root)) as any;
    expect(fixed.changesets.landedOnBranch.mergedAfter.mentions).toEqual([]);
    expect(fixed.nextStep.summary).toContain("None of the text it brought still holds the id or name of an element the landing deleted");
  });

  it("says nothing of the merge that brought the landing itself in", async () => {
    const root = await landedDelete();
    git(root, "checkout", "-q", "main");
    git(root, "checkout", "-qb", "milestone");
    git(root, "merge", "-q", "--no-ff", "--no-edit", "feature");
    clearModelCache();
    const s = (await status(root)) as any;
    expect(s.changesets.landedOnBranch.plans.map((plan: { name: string }) => plan.name)).toEqual(["retire-port"]);
    expect(s.changesets.landedOnBranch.mergedAfter).toBeUndefined();
  });

  /** A second plan, landed on top of the merge, that sets `description` on the text the merge brought. */
  async function landedAfterTheMerge(description: string, rewrite?: (root: string) => void): Promise<any> {
    const root = await landedDelete();
    await mergeFromMain(root, "Audit Events", "Events arrive over TLS (Cantina: plain port 6000).");
    rewrite?.(root);
    await changesetCreateHandler({ name: "after-merge", rootPath: root });
    clearModelCache();
    await modelUpdateHandler({ id: "motivation.goal.audit-events", description, rootPath: root });
    await land(root, "after-merge");
    await changesetDeactivateHandler({ rootPath: root });
    commit(root, "second landing");
    return status(root);
  }

  it("says nothing once a later plan landed on top of the merge and fixed the text", async () => {
    const s = await landedAfterTheMerge("Events arrive over TLS.");
    expect(s.changesets.landedOnBranch.mergedAfter).toBeUndefined();
  });

  it("still lists the text a later landing left, without calling the merge the last model change", async () => {
    const s = await landedAfterTheMerge("Events arrive over TLS, not on plain port 6000.");
    const found = s.changesets.landedOnBranch.mergedAfter;
    expect(found.lastChange).toBe(false);
    expect(found.mentions.map((mention: { id: string }) => mention.id)).toEqual(["motivation.goal.audit-events"]);
    expect(found.note).not.toContain("last model change");
  });

  it("still counts a later landing after a rebase rewrote the merge", async () => {
    // What a rebase that keeps merges does: the same author time, a later committer time
    const s = await landedAfterTheMerge("Events arrive over TLS.", (root) => {
      const later = new Date(Date.now() + 3_600_000).toISOString();
      const r = spawnSync("git", ["commit", "--amend", "--no-edit"], { cwd: root, env: { ...process.env, GIT_COMMITTER_DATE: later } });
      expect(r.status).toBe(0);
    });
    expect(s.changesets.landedOnBranch.mergedAfter).toBeUndefined();
  });

  it("reads a signed merge where git is set to show signatures", async () => {
    const root = await landedDelete();
    const key = join(root, ".dr", "signing-key");
    await mkdir(join(root, ".dr"), { recursive: true });
    expect(spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]).status).toBe(0);
    git(root, "config", "gpg.format", "ssh");
    // A signing program set for the developer (a password manager's) would be handed this key
    git(root, "config", "gpg.ssh.program", "ssh-keygen");
    git(root, "config", "user.signingkey", key);
    git(root, "config", "commit.gpgsign", "true");
    git(root, "config", "log.showSignature", "true");
    await mergeFromMain(root, "Audit Events", "Events arrive over TLS (Cantina: plain port 6000).");
    const s = (await status(root)) as any;
    expect(s.changesets.landedOnBranch.mergedAfter.lastChange).toBe(true);
  });

  it("does not call a merge the last model change once the plan was relanded after it", async () => {
    const root = await landedDelete();
    await mergeFromMain(root, "Audit Events", "Events arrive over TLS (Cantina: plain port 6000).");
    // The delete is lost, and the plan lands again
    await add(root, "Plain Port 6000");
    commit(root, "delete lost");
    // It is a new element of that name, so its delete is asked for again
    const refused = parse(await changesetCommitHandler({ changeset: "retire-port", reland: true, rootPath: root }));
    expect(refused.error).toContain("the base now has another element of that name there");
    clearModelCache();
    await changesetUnstageHandler({ changeset: "retire-port", elementId: "motivation.goal.plain-port-6000", rootPath: root } as never);
    await changesetActivateHandler({ changeset: "retire-port", rootPath: root } as never);
    await modelDeleteHandler({ id: "motivation.goal.plain-port-6000", rootPath: root } as never);
    const landed = parse(await changesetCommitHandler({ changeset: "retire-port", reland: true, rootPath: root }));
    clearModelCache();
    await changesetDeactivateHandler({ rootPath: root });
    expect(landed.error).toBeUndefined();
    for (const step of ["uncommitted", "committed"]) {
      if (step === "committed") commit(root, "reland");
      const found = ((await status(root)) as any).changesets.landedOnBranch.mergedAfter;
      expect(found.mentions.map((mention: { id: string }) => mention.id)).toEqual(["motivation.goal.audit-events"]);
      expect(found.lastChange).toBe(false);
      expect(found.note).not.toContain("last model change");
    }
  });

  it("lands a plan again after a merge brought the deleted element back", async () => {
    const root = await landedDelete();
    const idOf = async () => (await Model.load(root)).getElementById("motivation.goal.plain-port-6000")?.id;
    git(root, "checkout", "-q", "main");
    clearModelCache();
    const id = await idOf();
    await modelUpdateHandler({ id: "motivation.goal.plain-port-6000", description: "Edited on main", rootPath: root });
    commit(root, "main edits it");
    git(root, "checkout", "-q", "feature");
    // Main edited what the plan deleted, and the merge keeps main's side
    spawnSync("git", ["merge", "-q", "--no-edit", "-X", "theirs", "main"], { cwd: root });
    git(root, "checkout", "-q", "main", "--", "documentation-robotics/model");
    commit(root, "delete lost in the merge");
    clearModelCache();
    expect(id).toBeTruthy();
    expect(await idOf()).toBe(id);
    const landed = parse(await changesetCommitHandler({ changeset: "retire-port", reland: true, rootPath: root }));
    expect(landed.error).toBeUndefined();
    clearModelCache();
    expect(await idOf()).toBeUndefined();
  });

  it("does not list mentions of an element the model holds again", async () => {
    const root = await landedDelete();
    await mergeFromMain(root, "Audit Events", "Events arrive over TLS (Cantina: plain port 6000).");
    await add(root, "Plain Port 6000");
    const s = (await status(root)) as any;
    expect(s.changesets.landedOnBranch.mergedAfter.mentions).toEqual([]);
  });

  it("says nothing of a merge that changes no model file", async () => {
    const root = await landedDelete();
    git(root, "checkout", "-q", "main");
    await writeFile(join(root, "code.txt"), "code\n");
    commit(root, "main code");
    git(root, "checkout", "-q", "feature");
    git(root, "merge", "-q", "--no-edit", "main");
    const s = (await status(root)) as any;
    expect(s.changesets.landedOnBranch.mergedAfter).toBeUndefined();
    expect(s.nextStep.summary).not.toContain("last model change");
  });
});
