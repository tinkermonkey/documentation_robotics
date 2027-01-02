/**
 * changeset_commit_preview with changesets: what it says of each plan is what landing the same list then does
 * (#2686), so each case previews, lands and compares. changeset_commit given no changeset names the call (#2528).
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Model } from "../../../src/core/model.js";
import { trackModelWrite } from "../../../src/core/model-write-tracker.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { MovingElements, PREFIX } from "../../helpers/moving-elements.js";

const BUYER = "product.persona.buyer";
const [THING, OTHER] = ["thing", "other"].map((name) => PREFIX + name);
const FEATURE = { priority: "high", status: "planned" };

let w: MovingElements;

const parse = (result: any) => JSON.parse(result.content[0].text);
const preview = async (args: Record<string, unknown>) => parse(await w.ok("changeset_commit_preview", args));
const land = async (args: Record<string, unknown>) => parse(await w.ok("changeset_commit", args));
/** The call an answer prints, as it is printed. */
const callIn = (text: string, tool = "changeset_commit") => JSON.parse(text.match(new RegExp(`${tool} (\\{.*?\\})(?=\\.|$)`, "m"))![1]);

async function plan(name: string, write: () => Promise<unknown>): Promise<void> {
  await w.ok("changeset_create", { name, description: name });
  await write();
  await w.ok("changeset_deactivate");
}
const add = (name: string, extra: Record<string, unknown> = {}) => w.ok("model_add", { layer: "product", type: "feature", name, attributes: FEATURE, ...extra });

/** Every file under documentation-robotics/ and .dr/, with what it holds. */
async function files(): Promise<Record<string, string>> {
  const held: Record<string, string> = {};
  for (const top of ["documentation-robotics", ".dr"]) {
    const folder = join(w.rootPath, top);
    for (const entry of await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      held[relative(w.rootPath, file)] = createHash("sha1").update(await readFile(file)).digest("hex");
    }
  }
  return held;
}

/** The folder (and id) of the changeset with this name. */
async function idOf(name: string): Promise<string> {
  const changesets = join(w.rootPath, "documentation-robotics", "changesets");
  for (const folder of await readdir(changesets)) {
    const metadata = await readFile(join(changesets, folder, "metadata.yaml"), "utf-8").catch(() => "");
    if (metadata.split("\n").includes(`name: ${name}`)) return folder;
  }
  throw new Error(`no changeset ${name}`);
}

const SAID = ["name", "status", "changes", "byOperation", "layers", "committed", "skipped", "skippedDetails", "failed", "preExistingErrors"] as const;
const saidOf = (one: any) => Object.fromEntries(SAID.map((field) => [field, field === "status" ? undefined : one[field]]));
/** The landed features, each with what it says, and the landed links: what a landing changes here. */
const model = async () => {
  const features = (await (await Model.load(w.rootPath)).getBaseLayer("product"))!.listElements();
  return {
    features: Object.fromEntries(features.filter((e) => e.path.startsWith(PREFIX)).map((e) => [e.path, e.description ?? ""])),
    links: [...(await w.linkIds("base"))].sort(),
  };
};

beforeEach(async () => {
  w = await MovingElements.create(3);
});

afterEach(async () => {
  await w.remove();
});

describe("changeset_commit_preview of several changesets (#2686)", () => {
  it("says of each what landing the same list then does, and writes nothing", async () => {
    await plan("first", async () => {
      await add("shared");
      await w.ok("relationship_add", { source: `${PREFIX}shared`, predicate: "serves", target: BUYER });
    });
    await plan("second", async () => {
      await add("shared");
      await add("extra");
      await w.ok("model_update", { id: THING, description: "reworded" });
    });
    const before = await files();
    const held = await model();

    const shown = await preview({ changesets: ["first", "second"] });

    expect(await files()).toEqual(before);
    expect(await model()).toEqual(held);
    expect(shown.status).toBe("ready-to-commit");
    expect(shown.changesets.map((one: any) => one.status)).toEqual(["ready-to-commit", "ready-to-commit"]);
    // The second's add of what the first adds: said before it happens.
    expect(shown.changesets[1].skipped).toBe(1);
    expect(shown.summary[1]).toContain("second: would land, 3 change(s)");

    const landed = await land(callIn(shown.next));

    expect(landed.status).toBe("committed");
    expect(shown.changesets.map(saidOf)).toEqual(landed.landed.map(saidOf));
    expect((await model()).features).toHaveProperty([`${PREFIX}extra`]);
  });

  it("stops where the landing stops, with its words, when a later plan can't land after an earlier one", async () => {
    await plan("first", () => w.ok("model_update", { id: THING, description: "first's" }));
    await plan("second", () => w.ok("model_update", { id: THING, description: "second's" }));
    await plan("third", () => add("extra"));
    const names = ["first", "second", "third"];

    const shown = await preview({ changesets: names });

    expect(shown.status).toBe("stopped");
    expect(shown.stoppedAt.changeset).toBe("second");
    expect(shown.stoppedAt.error).toContain("description");
    expect(shown.notAttempted).toEqual(["third"]);

    const landed = await land({ changesets: names });

    expect(landed.status).toBe("stopped");
    expect(shown.stoppedAt).toEqual(landed.stoppedAt);
    expect(shown.notAttempted).toEqual(landed.notAttempted);
  });

  it("lands them on a copy with onConflict keep-base as the landing does", async () => {
    await plan("first", () => w.ok("model_update", { id: THING, description: "first's" }));
    await plan("second", async () => {
      await w.ok("model_update", { id: THING, description: "second's" });
      await add("extra");
    });
    const args = { changesets: ["first", "second"], onConflict: "keep-base" };

    const shown = await preview(args);
    expect(shown.status).toBe("ready-to-commit");
    const landed = await land(callIn(shown.next));

    expect(shown.changesets.map(saidOf)).toEqual(landed.landed.map(saidOf));
    expect(shown.changesets[1].merged.elements).toEqual(landed.landed[1].merged.elements);
    expect((await model()).features[THING]).toBe("first's");
  });

  it("validates them together: a link to what an earlier plan deletes", async () => {
    await plan("removes", () => w.ok("model_delete", { id: THING, cascade: true }));
    await plan("links", () => w.ok("relationship_add", { source: "application.applicationservice.shop", predicate: "realizes", target: THING }));
    const names = ["removes", "links"];

    const shown = await preview({ changesets: names });
    const landed = parse(await w.call("changeset_commit", { changesets: names }));

    expect(shown.status).toBe("stopped");
    expect(landed.status).toBe("stopped");
    expect(shown.stoppedAt).toEqual(landed.stoppedAt);
  });

  it("refuses as the landing does when the first of the list can't land", async () => {
    await plan("first", () => w.ok("model_update", { id: THING, description: "reworded" }));

    const shown = await w.call("changeset_commit_preview", { changesets: ["absent", "first"] });
    const landed = await w.call("changeset_commit", { changesets: ["absent", "first"] });

    expect(shown.isError).toBe(true);
    expect(parse(shown).error).toBe(parse(landed).error);
  });

  it("names a sketch no target composes only when no later plan of the list composes it, as the landing does", async () => {
    const sketch = () => w.ok("model_add", { layer: "testing", type: "testcasesketch", name: "orders export", attributes: { status: "draft" } });
    await plan("sketches", sketch);
    await plan("composes", async () => {
      // Staged here too, so that there is an element to link: skipped where the first plan has landed it.
      await sketch();
      await w.ok("model_add", { layer: "testing", type: "testcoveragetarget", name: "orders", attributes: { targetType: "application-component", priority: "high" } });
      await w.ok("relationship_add", { source: "testing.testcoveragetarget.orders", predicate: "composes", target: "testing.testcasesketch.orders-export" });
    });

    expect((await preview({ changeset: "sketches" })).summary).toContain("composed by no testing.testcoveragetarget");

    const names = ["sketches", "composes"];
    const shown = await preview({ changesets: names });

    expect(shown.status).toBe("ready-to-commit");
    expect(JSON.stringify(shown.changesets)).not.toContain("composed by no testing.testcoveragetarget");
    const landed = await land({ changesets: names });
    expect(JSON.stringify(landed.landed)).not.toContain("composed by no testing.testcoveragetarget");
    expect(shown.changesets.map(saidOf)).toEqual(landed.landed.map(saidOf));
  });

  it("follows a linked model folder, and leaves the folder it points to alone", async () => {
    await plan("first", () => add("one"));
    await plan("second", () => add("two"));
    const linked = join(tmpdir(), `dr-linked-${Date.now()}`);
    await mkdir(linked, { recursive: true });
    await rename(join(w.rootPath, "documentation-robotics", "model"), join(linked, "model"));
    await symlink(join(linked, "model"), join(w.rootPath, "documentation-robotics", "model"));
    clearModelCache();
    try {
      const held = await model();
      const shown = await preview({ changesets: ["first", "second"] });
      expect(shown.status).toBe("ready-to-commit");
      expect(await model()).toEqual(held);
    } finally {
      await rm(linked, { recursive: true, force: true });
    }
  });

  it("takes one name in changesets as changeset does, and no part of several", async () => {
    await plan("first", () => add("one"));
    await plan("second", () => add("two"));

    expect((await preview({ changesets: ["first"] })).summary).toContain('Land changeset "first"');

    const part = await w.call("changeset_commit_preview", { changesets: ["first", "second"], ids: [`${PREFIX}one`] });
    expect(part.isError).toBe(true);
    expect(parse(part).error).toContain("A part of a plan lands from one changeset");
  });
});

describe("the copy the preview of several rehearses on (#2686)", () => {
  it("holds a dependency that has landed, whole, and says nothing of other staged changesets", async () => {
    await plan("parent", () => add("base-of-it"));
    await w.ok("changeset_create", { name: "child", description: "child", dependsOn: ["parent"] });
    await add("built-on-it");
    await w.ok("changeset_deactivate");
    await plan("other", () => add("unrelated"));
    await plan("extra", () => add("extra"));
    await land({ changeset: "parent" });
    const names = ["child", "extra"];
    const errors = spyOn(console, "error").mockImplementation(() => {});

    const shown = await preview({ changesets: names }).finally(() => errors.mockRestore());

    expect(shown.status).toBe("ready-to-commit");
    expect(errors.mock.calls.flat().join("\n")).not.toContain("could not be moved to recorded");
    const landed = await land({ changesets: names });
    expect(shown.changesets.map(saidOf)).toEqual(landed.landed.map(saidOf));
  });

  it("asks of the model the earlier ones leave whether a landed plan is in the base, as the landing does", async () => {
    await plan("made", () => add("made"));
    await land({ changeset: "made" });
    await plan("removes", () => w.ok("model_delete", { id: `${PREFIX}made`, cascade: true }));
    const names = ["removes", "made"];

    const shown = await preview({ changesets: names });
    const landed = await land({ changesets: names });

    expect(shown.changesets[1].status).toBe("landed-not-in-base");
    expect(shown.changesets.map((one: any) => one.status).slice(1)).toEqual(landed.landed.map((one: any) => one.status).slice(1));
    expect(shown.changesets[1].missing).toEqual(landed.landed[1].missing);
  });

  it("says, as the landing does, that no earlier record goes while two changesets share the name", async () => {
    await plan("same", () => add("one"));
    await plan("again", () => add("two"));
    await plan("extra", () => add("extra"));
    // Landed after "again" was created, so its record is one that a landing of that name would replace.
    await land({ changeset: "same" });
    const id = await idOf("again");
    const file = join(w.rootPath, "documentation-robotics", "changesets", id, "metadata.yaml");
    await writeFile(file, (await readFile(file, "utf-8")).replace(/^name: again$/m, "name: same"));
    clearModelCache();
    const names = [id, "extra"];

    const shown = await preview({ changesets: names });
    const landed = await land({ changesets: names });

    const said = (one: any) => (one.warnings ?? []).filter((warning: string) => warning.startsWith("Another changeset is also named 'same'"));
    expect(said(shown.changesets[0])).toHaveLength(1);
    expect(said(landed.landed[0])).toHaveLength(1);
  });

  it("names by its pattern a record of that name that only an earlier plan of the list makes", async () => {
    await plan("one-of-two", () => add("one"));
    await plan("two-of-two", () => add("two"));
    const ids = [];
    for (const name of ["one-of-two", "two-of-two"]) {
      const id = await idOf(name);
      const file = join(w.rootPath, "documentation-robotics", "changesets", id, "metadata.yaml");
      await writeFile(file, (await readFile(file, "utf-8")).replace(`name: ${name}`, "name: same"));
      ids.push(id);
    }
    clearModelCache();

    const shown = await preview({ changesets: ids });
    const landed = await land({ changesets: ids });

    const said = (one: any) => (one.warnings ?? []).find((warning: string) => warning.startsWith("Another changeset is also named 'same'")) ?? "";
    expect(said(landed.landed[1])).toMatch(/landings\/\d{8}T\d+Z-committed-same\.yaml/);
    expect(said(shown.changesets[1])).toContain("<landing time>-committed-same.yaml");
    expect(said(shown.changesets[1])).not.toMatch(/\d{8}T\d+Z/);
  });

  it("leaves out a lock a crash left, which the landing clears", async () => {
    await plan("first", () => add("one"));
    await plan("second", () => add("two"));
    const changesets = join(w.rootPath, "documentation-robotics", "changesets");
    const first = await idOf("first");
    const lock = join(changesets, `${first}.lock`);
    await mkdir(lock, { recursive: true });
    const old = new Date(Date.now() - 3_600_000);
    await utimes(lock, old, old);
    const started = Date.now();

    const shown = await preview({ changesets: ["first", "second"] });

    expect(shown.status).toBe("ready-to-commit");
    expect(Date.now() - started).toBeLessThan(25_000);
    expect(await readdir(changesets)).toContain(`${first}.lock`);
  });

  it("takes the copy only once a write under way has ended, the viewer's Apply among them", async () => {
    await plan("first", () => add("one"));
    await plan("second", () => add("two"));
    let release!: () => void;
    const writing = trackModelWrite((await Model.load(w.rootPath)).rootPath, undefined, () => new Promise<void>((resolve) => void (release = resolve)));
    let answered = false;

    const shown = preview({ changesets: ["first", "second"] }).finally(() => void (answered = true));
    await Bun.sleep(3_000);
    const early = answered;
    release();
    await writing;

    expect(early).toBe(false);
    expect((await shown).status).toBe("ready-to-commit");
  });

  it("takes the copy again when a write takes a file from under it", async () => {
    await plan("first", () => add("one"));
    await plan("second", () => add("two"));
    const root = (await Model.load(w.rootPath)).rootPath;
    const read = StagedChangesetStorage.prototype.listStatuses;
    let failed = 0;
    // The copy's first read, and no other: a write begins during it, and it fails as one of a removed file does.
    const spy = spyOn(StagedChangesetStorage.prototype, "listStatuses").mockImplementation(async function (this: StagedChangesetStorage, ...args) {
      if (failed === 0 && new Error().stack!.includes("copyToLandOn")) {
        failed++;
        await trackModelWrite(root, undefined, async () => {});
        throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
      }
      return read.apply(this, args);
    });

    const shown = await preview({ changesets: ["first", "second"] }).finally(() => spy.mockRestore());

    expect(failed).toBe(1);
    expect(shown.status).toBe("ready-to-commit");
  });

  it("removes the old copy of a server that ended during a preview, and nothing else", async () => {
    await plan("first", () => add("one"));
    await plan("second", () => add("two"));
    const ended = Bun.spawn(["true"]);
    await ended.exited;
    const left = join(tmpdir(), `dr-preview-${ended.pid}-leftXX`);
    // A live server's, one of another process table that shares the folder, and a folder that only starts like one.
    const kept = [`dr-preview-${process.ppid}-runXXX`, `dr-preview-${ended.pid}-youngX`, `dr-preview-${ended.pid}-notes-of-mine`].map((name) => join(tmpdir(), name));
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    try {
      await mkdir(join(left, "documentation-robotics"), { recursive: true });
      for (const folder of kept) await mkdir(folder, { recursive: true });
      for (const folder of [left, kept[0], kept[2]]) await utimes(folder, old, old);

      await preview({ changesets: ["first", "second"] });

      expect(existsSync(left)).toBe(false);
      expect(kept.map((folder) => existsSync(folder))).toEqual([true, true, true]);
    } finally {
      for (const folder of [left, ...kept]) await rm(folder, { recursive: true, force: true });
    }
  });

  it("removes the copy when it can't be taken", async () => {
    await plan("first", () => add("one"));
    await plan("second", () => add("two"));
    const temp = join(w.rootPath, "temp");
    const unreadable = join(w.rootPath, "documentation-robotics", "unreadable.txt");
    await mkdir(temp);
    await writeFile(unreadable, "kept");
    await chmod(unreadable, 0);
    const before = process.env.TMPDIR;
    process.env.TMPDIR = temp;
    try {
      const shown = await w.call("changeset_commit_preview", { changesets: ["first", "second"] });
      expect(shown.isError).toBe(true);
      expect(await readdir(temp)).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
      await chmod(unreadable, 0o644);
    }
  });

  it("for one that builds on a plan that hasn't landed, prints no preview call, which would be refused", async () => {
    await plan("parent", () => add("one"));
    await w.ok("changeset_create", { name: "child", description: "child", dependsOn: ["parent"] });
    await add("two");
    await w.ok("changeset_deactivate");
    const before = process.env.DR_CHANGESET_ONLY;
    process.env.DR_CHANGESET_ONLY = "1";
    try {
      const { suggestions } = parse(await w.call("changeset_commit_preview", { changesets: ["parent", "child"] }));

      expect(suggestions[0]).toStartWith("Call changeset_commit_preview ");
      expect(suggestions[1]).toStartWith('"child" can\'t be previewed here');
      expect(suggestions[1]).toContain("have not landed");
    } finally {
      if (before === undefined) delete process.env.DR_CHANGESET_ONLY;
      else process.env.DR_CHANGESET_ONLY = before;
    }
  });

  it("prints no preview call, in a changeset-only session, for a name that none would answer", async () => {
    await plan("first", () => add("one"));
    await w.ok("changeset_create", { name: "built", description: "as built" });
    await add("one");
    const project = await Model.load(w.rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(project.rootPath, project);
    await manager.declarePurpose((await manager.load("built"))!.id!, { purpose: "verification", verifies: (await manager.load("first"))!.id!, scope: { since: "main" } });
    clearModelCache();
    const before = process.env.DR_CHANGESET_ONLY;
    process.env.DR_CHANGESET_ONLY = "1";
    try {
      const { suggestions } = parse(await w.call("changeset_commit_preview", { changesets: ["absent", "built", "first"] }));

      expect(suggestions[0]).toStartWith('"absent" can\'t be previewed here');
      expect(suggestions[1]).toContain("never landed");
      expect(suggestions[2]).toStartWith("Call changeset_commit_preview ");
    } finally {
      if (before === undefined) delete process.env.DR_CHANGESET_ONLY;
      else process.env.DR_CHANGESET_ONLY = before;
    }
  });

  it("follows the single preview, in a changeset-only session, for what was discarded and what has landed", async () => {
    await plan("gone", () => add("one"));
    await plan("parent", () => add("two"));
    await w.ok("changeset_create", { name: "child", description: "child", dependsOn: ["parent"] });
    await add("three");
    await w.ok("changeset_deactivate");
    await land({ changesets: ["parent", "child"] });
    const changesets = join(w.rootPath, "documentation-robotics", "changesets");
    const discarded = join(changesets, await idOf("gone"), "metadata.yaml");
    await writeFile(discarded, (await readFile(discarded, "utf-8")).replace("status: staged", "status: discarded"));
    await rm(join(changesets, await idOf("parent")), { recursive: true });
    clearModelCache();
    const before = process.env.DR_CHANGESET_ONLY;
    process.env.DR_CHANGESET_ONLY = "1";
    try {
      const { suggestions } = parse(await w.call("changeset_commit_preview", { changesets: ["gone", "child"] }));

      expect(suggestions[0]).toContain("is discarded");
      expect(suggestions[0]).toStartWith('"gone" can\'t be previewed here');
      expect((await preview(JSON.parse(suggestions[1].slice(suggestions[1].indexOf("{"))))).status).toBe("already-landed");
    } finally {
      if (before === undefined) delete process.env.DR_CHANGESET_ONLY;
      else process.env.DR_CHANGESET_ONLY = before;
    }
  });

  it("is refused in a changeset-only session, which can't write the copy, with the calls that preview each", async () => {
    await plan("first", () => add("one"));
    await plan("second", () => add("two"));
    const before = process.env.DR_CHANGESET_ONLY;
    process.env.DR_CHANGESET_ONLY = "1";
    try {
      const refusal = await w.call("changeset_commit_preview", { changesets: ["first", "second"] });
      expect(refusal.isError).toBe(true);
      const { error, suggestions } = parse(refusal);
      expect(error).toContain("changeset-only");
      expect(suggestions).toHaveLength(2);
      for (const suggestion of suggestions) {
        const call = JSON.parse(suggestion.slice(suggestion.indexOf("{")));
        expect((await preview(call)).status).toBe("ready-to-commit");
      }
    } finally {
      if (before === undefined) delete process.env.DR_CHANGESET_ONLY;
      else process.env.DR_CHANGESET_ONLY = before;
    }
  });
});

describe("changeset_commit given no changeset (#2528)", () => {
  const refused = async (args: Record<string, unknown> = {}) => {
    const result = await w.call("changeset_commit", args);
    expect(result.isError).toBe(true);
    return parse(result) as { error: string; suggestions: string[] };
  };

  it("names the active one and the call that lands it, with the arguments given, and lands nothing", async () => {
    await w.ok("changeset_create", { name: "work", description: "work" });
    await add("one");
    const held = await model();

    const answer = await refused({ onConflict: "keep-base" });

    expect(answer.error).toContain('The active changeset is "work"');
    expect(await model()).toEqual(held);
    const call = callIn(answer.suggestions.join("\n"));
    expect(call).toEqual({ changeset: "work", onConflict: "keep-base", rootPath: w.rootPath });
    expect((await land(call)).status).toBe("committed");
  });

  it("for an active record, which never lands, prints the call that lands its plan", async () => {
    await plan("work", () => add("one"));
    await w.ok("changeset_create", { name: "built", description: "as built" });
    await add("one");
    const project = await Model.load(w.rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(project.rootPath, project);
    const [record, planned] = [(await manager.load("built"))!, (await manager.load("work"))!];
    await manager.declarePurpose(record.id!, { purpose: "verification", verifies: planned.id!, scope: { since: "main" } });
    clearModelCache();

    const answer = await refused();

    expect(answer.error).toContain('"built", is a record, which is never landed');
    expect((await land(callIn(answer.suggestions.join("\n")))).name).toBe("work");
  });

  it("says when none is active", async () => {
    await plan("work", () => add("one"));

    expect((await refused()).error).toContain("No changeset is active");
  });
});
