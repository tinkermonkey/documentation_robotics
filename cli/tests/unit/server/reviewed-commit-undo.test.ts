/**
 * A reviewed commit unstages what the reviewer dropped, and lands the rest. Where any write on the way fails, the plan has to
 * be as it was, the links that the unstage wrote anew included, and the model too (#2866). Each file write of the commit is
 * made to fail in its turn.
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { limitTombstonesForTests, StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import * as fileIo from "../../../src/utils/file-io.js";
import { MovingElements } from "../../helpers/moving-elements.js";
import { startTestFarmServer, type TestFarmServer } from "../../helpers/test-farm-server.js";

const [THING, OTHER] = ["thing", "other"].map((name) => `product.feature.${name}`);
const BUYER = "product.persona.buyer";
/** What a landing saves of the model, which goes another way to its files. */
const SAVES = ["saveLayer", "saveRelationships", "saveManifest"] as const;

let w: MovingElements | undefined;
let server: TestFarmServer | undefined;
afterEach(async () => {
  limitTombstonesForTests();
  await server?.stop();
  await w?.remove();
  [server, w] = [undefined, undefined];
});

const link = (source: string, target: string) => w!.ok("relationship_add", { source, predicate: "serves", target });
const remove = (id: string) => w!.ok("model_delete", { id, force: true });
/** The delete of an element that had taken the id another has now. Unstaged, it changes rows of links that it didn't stage. */
async function stage(): Promise<void> {
  await remove(THING);
  await w!.ok("model_update", { id: OTHER, newId: THING });
  await remove(THING);
  await w!.ok("model_add", { layer: "product", type: "feature", name: "thing", description: "made", attributes: { priority: "low", status: "planned" } });
  await link(THING, BUYER);
}

/** Commits the plan without its last delete, with the write numbered `failing`, or a save of the model, made to fail. */
async function commitFailing(failing: number | (typeof SAVES)[number], kept?: number) {
  const world = (w = await MovingElements.create(0));
  await world.ok("changeset_create", { name: "plan", description: "The plan" });
  await stage();
  const storage = new StagedChangesetStorage(world.rootPath);
  const plan = (await storage.list()).find((changeset) => changeset.name === "plan")!;
  const dropped = (await world.staged("plan")).filter((change) => change.type === "delete").at(-1).sequenceNumber;
  const state = async () => {
    clearModelCache();
    const { status, changes, unstaged } = (await storage.load(plan.id!))!;
    const rows = await readFile(join(world.rootPath, "documentation-robotics", "model", "relationships.yaml"), "utf-8");
    return { status, changes, unstaged, rows, base: await world.places("base"), view: [...(await world.notes("view"))].sort() };
  };
  server = await startTestFarmServer(world.rootPath, { watch: false });
  const before = await state();
  limitTombstonesForTests(kept);
  const write = fileIo.atomicWrite;
  const written: string[] = [];
  const spy = spyOn(fileIo, "atomicWrite").mockImplementation(async (file, content) => {
    written.push(basename(file));
    if (written.length === failing) throw new Error(`EIO: ${file}`);
    return write(file, content);
  });
  const saves = typeof failing === "string" ? spyOn(Model.prototype, failing).mockRejectedValue(new Error(`EIO: ${failing}`)) : undefined;
  const body = JSON.stringify({ drop: [dropped] });
  const response = await server.request(`/changesets/${plan.id}/commit`, { method: "POST", headers: { "Content-Type": "application/json" }, body }).finally(() => {
    spy.mockRestore();
    saves?.mockRestore();
  });
  const after = await state();
  const said = await response.text();
  await server.stop();
  await world.remove();
  return { said, ok: response.ok, file: typeof failing === "number" ? written[failing - 1] : failing, before, after };
}

describe("a reviewed commit that fails", () => {
  it.serial("leaves the plan and the model as they were, whichever file can't be written", async () => {
    const failedAt: string[] = [];
    for (let failing = 1; ; failing++) {
      const { ok, file, before, after } = await commitFailing(failing);
      // A landing does without some, such as the note that no plan is active.
      if (ok) expect(after.status).toBe("committed");
      else expect(after).toEqual(before);
      if (!file) break;
      if (!ok) failedAt.push(file);
    }
    // The unstage writes the plan, and so does the landing, at its end.
    expect(failedAt.slice(0, 3)).toEqual(["metadata.yaml", "unstaged.yaml", "changes.yaml"]);
    expect(failedAt.slice(-3)).toEqual(["metadata.yaml", "unstaged.yaml", "changes.yaml"]);
    expect(failedAt.length).toBeGreaterThan(6);
  }, 120_000);

  it.serial.each(SAVES.map((save) => [save]))("leaves them as they were where %s fails", async (save) => {
    const { ok, before, after } = await commitFailing(save);
    expect(ok).toBe(false);
    expect(after).toEqual(before);
  });

  it.serial("leaves them as they were in a plan with more unstaged changes than it keeps", async () => {
    const { ok, before, after } = await commitFailing("saveManifest", 1);
    expect(ok).toBe(false);
    expect(before.unstaged.length).toBeGreaterThan(1);
    expect(after).toEqual(before);
  });

  it.serial("says so where the dropped changes can't be put back", async () => {
    const undo = spyOn(StagedChangesetStorage.prototype, "undoWrite").mockRejectedValue(new Error("EIO: changes.yaml"));
    try {
      expect((await commitFailing("saveManifest")).said).toContain("The changes you dropped are still out of the plan, and could not be put back (EIO: changes.yaml)");
    } finally {
      undo.mockRestore();
    }
  });
});
