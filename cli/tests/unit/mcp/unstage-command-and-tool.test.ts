/**
 * dr changeset unstage takes out of a plan what changeset_unstage takes (#2899): each case stages a plan, unstages
 * with the tool, puts the plan back, unstages with the command, and compares what is left staged.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { cp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { parse } from "yaml";
import { changesetDiscardCommand, changesetUnstageCommand } from "../../../src/commands/changeset.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { MovingElements, PREFIX } from "../../helpers/moving-elements.js";

const SELLER = "product.persona.seller";
const [THING, OTHER, SPARE] = ["thing", "other", "spare"].map((name) => PREFIX + name);

let w: MovingElements;
let folder: string;
let kept: string;

async function folderOf(changeset: string): Promise<string> {
  const changesets = join(w.rootPath, "documentation-robotics", "changesets");
  for (const name of await readdir(changesets)) {
    const metadata = parse(await readFile(join(changesets, name, "metadata.yaml"), "utf-8").catch(() => "")) ?? {};
    if (metadata.name === changeset) return join(changesets, name);
  }
  throw new Error(`no changeset ${changeset}`);
}

/** What is staged, less what differs between two writes of the same change. */
const staged = async () => (await w.staged("plan")).map(({ type, elementId, implied }) => `${type} ${elementId}${implied ? " (follows)" : ""}`).sort();

const saying = async (run: () => Promise<unknown>) => {
  const said: string[] = [];
  const spies = (["log", "warn", "error"] as const).map((way) => spyOn(console, way).mockImplementation((...args) => void said.push(args.join(" "))));
  try {
    await run();
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
  // The command colors its lines where color is on (CI), and not where it isn't.
  return stripVTControlCharacters(said.join("\n"));
};

/** Unstages with the tool, then from the plan as it was with the command: both results. */
async function both(args: Record<string, unknown>, keys: string[], command = changesetUnstageCommand as (keys: any, options: { model: string }) => Promise<void>) {
  await cp(folder, kept, { recursive: true });
  const answer = JSON.parse((await w.ok("changeset_unstage", { changeset: "plan", ...args })).content[0].text);
  const byTool = await staged();
  await rm(folder, { recursive: true });
  await cp(kept, folder, { recursive: true });
  clearModelCache();
  const said = await saying(() => command(keys, { model: w.rootPath }));
  clearModelCache();
  return { answer, byTool, byCommand: await staged(), said };
}

beforeEach(async () => {
  w = await MovingElements.create(1);
  await w.ok("changeset_create", { name: "base", description: "a link of the base's" });
  await w.ok("relationship_add", { source: THING, predicate: "serves", target: SELLER });
  await w.ok("changeset_commit", { changeset: "base" });
  await w.ok("changeset_create", { name: "plan", description: "the plan" });
  kept = join(w.rootPath, "plan-as-it-was");
});

afterEach(async () => {
  await w.remove();
});

const unlinkRenameLink = async () => {
  await w.ok("relationship_delete", { source: THING, predicate: "serves", target: SELLER });
  await w.ok("model_update", { id: THING, name: "spare", renameId: true });
  await w.ok("model_update", { id: OTHER, name: "thing", renameId: true });
  await w.ok("relationship_add", { source: THING, predicate: "serves", target: SELLER });
  folder = await folderOf("plan");
};

describe("dr changeset unstage takes what changeset_unstage takes (#2899)", () => {
  it("a link at an id a rename has given to another element: only the change made to the link there now", async () => {
    await unlinkRenameLink();
    const before = await staged();

    const { answer, byTool, byCommand, said } = await both({ source: THING, predicate: "serves", target: SELLER }, [`${THING}::serves::${SELLER}`]);

    expect(byCommand).toEqual(byTool);
    expect(before.length - byTool.length).toBe(1);
    expect(byTool).toContain(`relationship-delete ${THING}::serves::${SELLER}`);
    expect(said).not.toContain("not found");
    for (const note of answer.notes) expect(said).toContain(note);
  });

  it("one half of a rename, naming the command that takes the whole rename back, which does", async () => {
    await w.ok("model_update", { id: THING, name: "spare", renameId: true });
    folder = await folderOf("plan");

    const { byTool, byCommand, said } = await both({ elementId: SPARE }, [SPARE]);

    expect(byCommand).toEqual(byTool);
    expect(byTool).toContain(`delete ${THING}`);
    const printed = said.match(/run: dr changeset unstage ([\w.:\- ]+)/)![1].trim().split(" ");
    await saying(() => changesetUnstageCommand(printed, { model: w.rootPath }));
    expect(await staged()).toEqual([]);
  });

  it("both halves of a rename named in one call, as changes: [...] does", async () => {
    await unlinkRenameLink();

    const { byTool, byCommand } = await both({ changes: [{ elementId: THING }, { elementId: SPARE }] }, [THING, SPARE]);

    expect(byCommand).toEqual(byTool);
  });

  it("an added element, with the links that would dangle", async () => {
    await w.ok("model_add", { layer: "product", type: "feature", name: "fresh", attributes: { priority: "high", status: "planned" } });
    await w.ok("relationship_add", { source: `${PREFIX}fresh`, predicate: "serves", target: SELLER });
    folder = await folderOf("plan");

    const { byTool, byCommand } = await both({ elementId: `${PREFIX}fresh` }, [`${PREFIX}fresh`]);

    expect(byCommand).toEqual(byTool);
    expect(byTool).toEqual([]);
  });

  it("of several keys, says it unstaged only those that had something staged", async () => {
    await w.ok("model_update", { id: THING, description: "reworded" });

    const said = await saying(() => changesetUnstageCommand([THING, SPARE], { model: w.rootPath }));

    expect(said).toContain(`Unstaged: ${THING}\n`);
    expect(said).toContain(`No staged change to ${SPARE}`);
    expect(said).not.toContain(`Unstaged: ${THING} ${SPARE}`);
  });

  it("dr changeset discard of one element is the same unstage", async () => {
    await unlinkRenameLink();

    const { byTool, byCommand } = await both({ source: THING, predicate: "serves", target: SELLER }, `${THING}::serves::${SELLER}` as any, changesetDiscardCommand as any);

    expect(byCommand).toEqual(byTool);
  });

  it("says there is nothing staged as the tool does", async () => {
    await w.ok("model_update", { id: THING, description: "reworded" });

    const said = await saying(() => changesetUnstageCommand(OTHER, { model: w.rootPath }));

    expect(said).toContain(`No staged change to ${OTHER} in 'plan'`);
    expect(await staged()).toEqual([`update ${THING}`]);
  });
});
