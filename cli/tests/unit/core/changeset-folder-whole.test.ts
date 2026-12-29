/**
 * A reader finds a changeset that is being created or removed whole or not at all, never
 * "corrupted" (#2791). Each interleaving is forced at the file call where it happens, not left to
 * timing. Serial: the core block runs with --concurrent, and these replace module functions.
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fsp from "fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { ChangesetRemovalRefusedError } from "../../../src/core/changeset-write-refusal.js";
import * as fileIo from "../../../src/utils/file-io.js";
import { FileLock } from "../../../src/utils/file-lock.js";

const realWrite = fileIo.atomicWrite;
const realExists = fileIo.fileExists;
const realRead = fsp.readFile;
const realRm = fsp.rm;

const ID = "changeset-1-abc";

let root: string;
let storage: StagedChangesetStorage;

const folder = (id = ID) => path.join(root, "documentation-robotics", "changesets", id);
const create = (name = "plan", id = ID) => storage.create(id, name, undefined, "sha256:base");
const onDisk = async () => (await fsp.readdir(path.join(root, "documentation-robotics", "changesets"), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();

/** What every reader of the changesets folder answers now. */
async function readers() {
  const reader = new StagedChangesetStorage(root);
  const { changesets, unreadable } = await reader.listWithProblems();
  const summaries = await reader.listStagedSummaries();
  return {
    load: (await reader.load(ID))?.name ?? null,
    listed: changesets.map((c) => c.name),
    unreadable,
    summaries: summaries.summaries.map((s) => s.name),
    summaryProblems: [...summaries.unreadable, ...summaries.absent],
    statuses: await reader.listStatuses(),
    metadata: (await reader.listMetadata()).map((c) => c.name),
    ids: await reader.listIds(),
  };
}

const NOT_THERE = { load: null, listed: [], unreadable: [], summaries: [], summaryProblems: [], statuses: [], metadata: [], ids: [] };

/** Runs `during` once, just before the first write of a file of this name. */
function beforeWriting(name: string, during: () => Promise<void>) {
  let done = false;
  spyOn(fileIo, "atomicWrite").mockImplementation(async (file: string, content: string) => {
    if (!done && path.basename(file) === name) {
      done = true;
      await during();
    }
    return realWrite(file, content);
  });
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(tmpdir(), "dr-whole-"));
  storage = new StagedChangesetStorage(root);
});

afterEach(async () => {
  mock.restore();
  await realRm(root, { recursive: true, force: true });
});

describe("a changeset being created (#2791)", () => {
  it.serial("is not there to any reader between its two files", async () => {
    let seen: unknown;
    let ignore: string | undefined;
    beforeWriting("changes.yaml", async () => {
      seen = await readers();
      const hidden = (await onDisk()).find((name) => name.startsWith(".new-"))!;
      ignore = await fsp.readFile(path.join(folder(hidden), ".gitignore"), "utf-8");
    });

    await create();

    expect(seen).toEqual(NOT_THERE);
    // Hidden from git too while it is being written, and not once it is published
    expect(ignore).toBe("*\n");
    expect(await fsp.readdir(folder())).toEqual(expect.not.arrayContaining([".gitignore"]));
    expect((await readers()).listed).toEqual(["plan"]);
    expect(await onDisk()).toEqual([ID]);
  });

  it.serial("is not there either when it is first written by save, as an import is", async () => {
    const made = await create();
    await storage.delete(ID);
    let seen: unknown;
    beforeWriting("changes.yaml", async () => {
      seen = await readers();
    });

    await storage.save(made);

    expect(seen).toEqual(NOT_THERE);
    expect((await storage.load(ID))?.name).toBe("plan");
  });

  it.serial("is whole when two calls create one id at once, and leaves nothing behind", async () => {
    // Each call holds at its second file until the other is there too: neither has published.
    let waiting = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    spyOn(fileIo, "atomicWrite").mockImplementation(async (file: string, content: string) => {
      if (path.basename(file) === "changes.yaml") {
        if (++waiting === 2) release();
        await both;
      }
      return realWrite(file, content);
    });

    const made = await Promise.all([create("first"), create("second")]);

    expect(made.map((c) => c.name)).toEqual(["first", "second"]);
    expect(["first", "second"]).toContain((await storage.load(ID))!.name);
    expect(await onDisk()).toEqual([ID]);
  });

  it.serial("leaves no folder when its write fails", async () => {
    beforeWriting("changes.yaml", async () => {
      throw new Error("no space left");
    });

    await expect(create()).rejects.toThrow("no space left");

    expect(await onDisk()).toEqual([]);
  });

  it.serial("is not listed from the hidden folder a killed write left", async () => {
    await fsp.mkdir(folder(`.new-${ID}-99-1`), { recursive: true });
    await fsp.writeFile(path.join(folder(`.new-${ID}-99-1`), "metadata.yaml"), `id: ${ID}\nname: plan\nstatus: staged\n`);

    expect(await readers()).toEqual(NOT_THERE);
  });
});

describe("a changeset being removed (#2791)", () => {
  it.serial("is not there to any reader while its files are deleted", async () => {
    await create();
    let seen: unknown;
    spyOn(fsp, "rm").mockImplementation((async (target: string, options: any) => {
      if (seen === undefined && path.basename(target).includes(ID) && !target.endsWith(".lock")) {
        // A recursive removal takes one file at a time: stop it with one gone.
        await realRm(path.join(target, "changes.yaml"));
        seen = await readers();
      }
      return realRm(target, options);
    }) as typeof fsp.rm);

    await storage.delete(ID);

    expect(seen).toEqual(NOT_THERE);
    expect(await onDisk()).toEqual([]);
  });

  it.serial("waits for a write under way, which would otherwise leave half a folder behind", async () => {
    await create();
    let deleted!: Promise<void>;
    await new FileLock(folder()).withLock(async () => {
      deleted = storage.delete(ID);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await onDisk()).toContain(ID);
    });

    await deleted;

    expect(await onDisk()).toEqual([]);
  });

  it.serial("leaves a plan that landed while its discard waited", async () => {
    const made = await create();
    const lock = new FileLock(folder());
    await lock.acquire();
    // The discard has read the plan as staged and now finds the lock held: the landing finishes.
    let landed = false;
    spyOn(FileLock, "readOwner").mockImplementation(async () => {
      if (!landed) {
        landed = true;
        made.status = "committed";
        await storage.save(made);
        await lock.release();
      }
      return null;
    });
    await expect(new StagingAreaManager(root).discard(ID)).rejects.toThrow("is committed");

    expect(landed).toBe(true);
    expect((await storage.load(ID))?.status).toBe("committed");
  });

  it.serial("refuses to discard a landed plan with the refusal the viewer answers 409 for", async () => {
    const made = await create();
    made.status = "committed";
    await storage.save(made);

    await expect(new StagingAreaManager(root).discard(ID)).rejects.toBeInstanceOf(ChangesetRemovalRefusedError);

    expect((await storage.load(ID))?.status).toBe("committed");
  });

  it.serial("is refused while the changeset is being landed, before anything else is done", async () => {
    await create();
    let deactivated = false;

    await new FileLock(folder()).withLock(
      async () => {
        await expect(storage.delete(ID, async () => void (deactivated = true))).rejects.toThrow("was not discarded or deleted");
      },
      { owner: { purpose: "landing" } }
    );

    expect(deactivated).toBe(false);
    expect((await storage.load(ID))?.name).toBe("plan");
  });

  it.serial("reads as not there when it goes between the look for its folder and for its files", async () => {
    await create();
    let gone = false;
    spyOn(fileIo, "fileExists").mockImplementation(async (file: string) => {
      if (!gone && path.basename(file) === "metadata.yaml") {
        gone = true;
        await storage.delete(ID);
      }
      return realExists(file);
    });

    expect(await storage.load(ID)).toBeNull();
    expect(gone).toBe(true);
  });

  for (const file of ["metadata.yaml", "changes.yaml"]) {
    it.serial(`reads as not there, and is not reported, when it goes as ${file} is read`, async () => {
      await create();
      let gone = false;
      spyOn(fsp, "readFile").mockImplementation((async (target: string, options: any) => {
        if (!gone && path.basename(target) === file) {
          gone = true;
          await storage.delete(ID);
        }
        return realRead(target, options);
      }) as typeof fsp.readFile);

      expect(await storage.listWithProblems()).toEqual({ changesets: [], unreadable: [] });
      expect(gone).toBe(true);
    });
  }

  it.serial("is still read when a side file goes as it is read, as a revert removes them", async () => {
    await create();
    const unstaged = path.join(folder(), "unstaged.yaml");
    await fsp.writeFile(unstaged, "");
    let gone = false;
    spyOn(fsp, "readFile").mockImplementation((async (target: string, options: any) => {
      if (!gone && target === unstaged) {
        gone = true;
        await realRm(unstaged);
      }
      return realRead(target, options);
    }) as typeof fsp.readFile);

    expect((await storage.load(ID))?.name).toBe("plan");
    expect(gone).toBe(true);
  });
});

describe("a write's lock beside the changesets (#2791)", () => {
  it.serial("is not listed as a changeset that may be corrupted", async () => {
    await create();

    const seen = await new FileLock(folder()).withLock(readers);

    expect(seen.unreadable).toEqual([]);
    expect(seen.summaryProblems).toEqual([]);
    expect(seen.ids).toEqual([ID]);
  });
});

describe("a changeset that is damaged", () => {
  for (const file of ["metadata.yaml", "changes.yaml"]) {
    it.serial(`is still reported when ${file} is missing`, async () => {
      await create();
      await realRm(path.join(folder(), file));

      await expect(storage.load(ID)).rejects.toThrow(`is corrupted (missing ${file})`);
      const { unreadable } = await storage.listWithProblems();
      expect(unreadable.map((u) => u.id)).toEqual([ID]);
      expect(unreadable[0].error).toContain("disk failure");
    });
  }

  it.serial("is not reported when its folder holds no changeset file, which is what a checkout leaves (#2773)", async () => {
    await fsp.mkdir(folder(), { recursive: true });

    expect(await storage.load(ID)).toBeNull();
    expect(await storage.listWithProblems()).toEqual({ changesets: [], unreadable: [] });
    expect((await storage.listStagedSummaries()).absent).toEqual([ID]);
  });
});
