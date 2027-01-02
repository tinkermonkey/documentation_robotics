/**
 * What changeset_overlaps says of two staged changesets is what landing them does (#2855, #2783): each
 * case lands them in the suggested order and in the other one, on copies of the model, and compares the
 * outcome with the answer. Calls the answer prints are run as printed.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { cp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelDeleteHandler } from "../../../src/mcp/tools/model-delete.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { relationshipAddHandler, relationshipDeleteHandler } from "../../../src/mcp/tools/relationship-tools.js";
import {
  changesetActivateHandler,
  changesetCreateHandler,
  changesetDeactivateHandler,
} from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetUnstageHandler, changesetUpdateHandler } from "../../../src/mcp/tools/changeset-editing.js";
import { changesetCommitHandler } from "../../../src/mcp/tools/changeset-commit.js";
import { changesetOverlapsHandler } from "../../../src/mcp/tools/changeset-analysis-tools.js";
import { computeChangesetOverlaps } from "../../../src/core/changeset-overlaps.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";

const fn = (name: string): string => `application.applicationfunction.${name}`;
const A = fn("a");
const B = fn("b");
const C = fn("c");

let rootPath: string;
let copies: string[] = [];

const parse = (result: any): any => JSON.parse(result.content[0].text);
const ok = async (call: Promise<any>): Promise<any> => {
  const result = await call;
  expect(result.isError ? result.content[0].text : "").toBe("");
  return parse(result);
};

const add = (name: string, description: string) =>
  ok(modelAddHandler({ layer: "application", type: "applicationfunction", name, description, rootPath }));
const del = (id: string) => ok(modelDeleteHandler({ id, force: true, rootPath } as any));
const update = (id: string, fields: Record<string, unknown>) => ok(modelUpdateHandler({ id, ...fields, rootPath }));
const link = (source: string, target: string, properties?: Record<string, unknown>) =>
  ok(relationshipAddHandler({ source, predicate: "depends-on", target, properties, rootPath }));
const unlink = (source: string, target: string) => ok(relationshipDeleteHandler({ source, predicate: "depends-on", target, rootPath }));
const again = async (description = "Added again"): Promise<void> => {
  await del(A);
  await add("a", description);
};
/** `a`'s id goes to `b`. */
const give = async (): Promise<void> => {
  await del(A);
  await update(B, { newId: A });
};

const dependsOn = (names: string[]) => ok(changesetUpdateHandler({ dependsOn: names, rootPath }));

/** Stages a changeset, a moment after the one before: what is made again is read by time. */
async function plan(name: string, stage: () => Promise<unknown>, declared?: string[]): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
  await ok(changesetCreateHandler({ name, description: `Plan ${name}`, ...(declared ? { dependsOn: declared } : {}), rootPath }));
  await stage();
  await ok(changesetDeactivateHandler({ rootPath }));
}

const overlaps = async (): Promise<any> => ok(changesetOverlapsHandler({ rootPath }));
const of = (answer: any, id: string): any => answer.overlaps.find((o: any) => o.id === id);
const AB = `${B} --depends-on--> ${A}`;

interface Landed {
  /** For each changeset in order: nothing, or why it was refused. */
  refused: Array<string | undefined>;
  /** `id: name, description` of every application function. */
  elements: string[];
  links: string[];
  /** The `note` of each link that has one. */
  notes: string[];
}

async function read(root: string, refused: Array<string | undefined>): Promise<Landed> {
  clearModelCache();
  const model = await Model.load(root, { lazyLoad: false });
  const layer = await model.getLayer("application");
  const short = (id: string): string => id.replaceAll("application.applicationfunction.", "");
  return {
    refused,
    elements: (layer?.listElements() ?? []).map((e) => `${short(e.path!)}: ${e.name}, ${e.description}`).sort(),
    links: model.relationships.getAll().map((r) => `${short(r.source)} > ${short(r.target)}`).sort(),
    notes: model.relationships.getAll().flatMap((r) => (r.properties?.note ? [String(r.properties.note)] : [])),
  };
}

async function commit(root: string, changeset: string, extra: Record<string, unknown> = {}): Promise<string | undefined> {
  clearModelCache();
  const result: any = await changesetCommitHandler({ changeset, rootPath: root, ...extra });
  return result.isError ? result.content[0].text : undefined;
}

/** Lands the changesets in this order on a copy of the model, as it is staged now. */
async function land(order: string[]): Promise<Landed> {
  const copy = `${rootPath}-${copies.length}`;
  copies.push(copy);
  await cp(rootPath, copy, { recursive: true });
  const refused: Array<string | undefined> = [];
  for (const changeset of order) refused.push(await commit(copy, changeset));
  return read(copy, refused);
}

/** The arguments of each call to `tool` that a text prints. */
function printed(text: string, tool: string): any[] {
  return [...text.matchAll(new RegExp(`${tool} (?=\\{)`, "g"))].map((match) => {
    const from = match.index + match[0].length;
    for (let end = text.indexOf("}", from); end >= 0; end = text.indexOf("}", end + 1)) {
      try {
        return JSON.parse(text.slice(from, end + 1));
      } catch {
        // The object goes on past this brace.
      }
    }
    throw new Error(`No arguments after ${tool} in: ${text}`);
  });
}

async function unstageAsPrinted(text: string): Promise<void> {
  const calls = printed(text, "changeset_unstage");
  expect(calls).toHaveLength(1);
  await ok(changesetUnstageHandler({ ...calls[0], rootPath }));
}

async function linkAsPrinted(text: string): Promise<void> {
  const [[activate], [add]] = [printed(text, "changeset_activate"), printed(text, "relationship_add")];
  await ok(changesetActivateHandler({ ...activate, rootPath }));
  await ok(relationshipAddHandler({ ...add, rootPath }));
  await ok(changesetDeactivateHandler({ rootPath }));
}

beforeEach(async () => {
  clearModelCache();
  copies = [];
  rootPath = join(tmpdir(), `dr-overlaps-landings-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Overlaps Landings", version: "0.1.0" });
  await add("a", "A");
  await add("b", "B");
  await add("c", "C");
  clearModelCache();
});

afterEach(async () => {
  clearModelCache();
  for (const root of [rootPath, ...copies]) await rm(root, { recursive: true, force: true });
});

describe("a delete of an element whose id another plan gives away (#2855)", () => {
  beforeEach(async () => {
    await plan("gives", give);
    // Something else too, so there is still something to land once the delete is cleared.
    await plan("gone", async () => {
      await del(A);
      await add("d", "D");
    });
  });

  it("names both elements and orders the plan that gives the id away first", async () => {
    const answer = await overlaps();
    expect(answer.suggestedOrder).toEqual(["gives", "gone"]);
    const overlap = of(answer, A);
    expect(overlap).toMatchObject({ severity: "conflict", changesets: ["gives", "gone"] });
    expect(overlap.consequence).toContain(`gives the id of "a" (${A}) to "b" (${B})`);
    expect(overlap.consequence).toContain("whichever lands second is refused");

    const suggested = await land(["gives", "gone"]);
    expect(suggested.refused[0]).toBeUndefined();
    expect(suggested.refused[1]).toContain("was not committed");
    expect(suggested.elements).toEqual(["a: b, B", "c: c, C"]);

    const other = await land(["gone", "gives"]);
    expect(other.refused[0]).toBeUndefined();
    expect(other.refused[1]).toContain("was not committed");
    expect(other.elements).toEqual(["b: b, B", "c: c, C", "d: d, D"]);

    // The call it prints clears the delete, and both are then landed with `b` on the id.
    expect(await commit(rootPath, "gives")).toBeUndefined();
    await unstageAsPrinted(overlap.resolve);
    expect(await commit(rootPath, "gone")).toBeUndefined();
    expect((await read(rootPath, [])).elements).toEqual(["a: b, B", "c: c, C", "d: d, D"]);
  });

  it("still says so where a dependsOn is declared after the plan was staged", async () => {
    await ok(changesetActivateHandler({ changeset: "gives", rootPath }));
    await dependsOn(["gone"]);
    await ok(changesetDeactivateHandler({ rootPath }));

    const overlap = of(await overlaps(), A);
    expect(overlap).toMatchObject({ severity: "conflict", changesets: ["gone", "gives"] });
    expect((await land(["gone", "gives"])).refused[1]).toContain("was not committed");
    // The dependency fixes the order, so it doesn't say to land them the other way round.
    expect(overlap.resolve).not.toContain("Land 'gives' first");
    await unstageAsPrinted(overlap.resolve);
    const cleared = await land(["gone", "gives"]);
    expect(cleared.refused).toEqual([undefined, undefined]);
    expect(cleared.elements).toEqual(["b: b, B", "c: c, C", "d: d, D"]);
  });
});

describe("a delete and a plan that adds the element again (#2855)", () => {
  it("orders the delete first, and the other order refuses it", async () => {
    await plan("again", again);
    await plan("gone", () => del(A));

    const answer = await overlaps();
    expect(answer.suggestedOrder).toEqual(["gone", "again"]);
    expect(of(answer, A)).toMatchObject({ severity: "ordered" });
    expect(of(answer, A).consequence).toContain("in this order only");

    const suggested = await land(["gone", "again"]);
    expect(suggested.refused).toEqual([undefined, undefined]);
    expect(suggested.elements).toContain("a: a, Added again");
    expect((await land(["again", "gone"])).refused[1]).toContain("was not committed");
  });

  it("says the second of two that add it again is refused, with the same content too", async () => {
    await plan("one", again);
    await plan("two", again);

    const answer = await overlaps();
    expect(of(answer, A)).toMatchObject({ severity: "conflict" });
    expect((await land(["one", "two"])).refused[1]).toContain("was not committed");
    expect((await land(["two", "one"])).refused[1]).toContain("was not committed");
    await unstageAsPrinted(of(answer, A).resolve);
  });

  it("says a rename and a delete of one element are each refused second, not that one is skipped", async () => {
    await plan("renames", () => update(A, { newId: fn("renamed") }));
    await plan("gone", () => del(A));

    const answer = await overlaps();
    expect(of(answer, A)).toMatchObject({ severity: "conflict" });
    expect(of(answer, A).consequence).toContain(`renames "a" (${A}) to ${fn("renamed")}`);
    expect(answer.suggestedOrder).toEqual(["renames", "gone"]);
    for (const order of [["renames", "gone"], ["gone", "renames"]]) {
      expect((await land(order)).refused[1]).toContain("was not committed");
    }
  });
});

describe("an update, then delete and add again, against an update (#2783)", () => {
  const saidInOrder = async (order: string[]): Promise<any> => {
    const manager = new StagingAreaManager(rootPath, await Model.load(rootPath, { lazyLoad: false }));
    const changesets = await Promise.all(order.map(async (name) => (await manager.list()).find((c) => c.name === name)!));
    return of(computeChangesetOverlaps(changesets, { landOrder: order }), A);
  };

  beforeEach(async () => {
    await plan("updates", () => update(A, { description: "Updated" }));
    await plan("triple", async () => {
      await update(A, { description: "Before the delete" });
      await again();
    });
  });

  it("says the replacement is refused where it lands second, and keep-base lands it", async () => {
    const said = await saidInOrder(["updates", "triple"]);
    expect(said.severity).toBe("conflict");
    expect(said.consequence).toContain("'triple' changes description before it deletes");
    expect(said.consequence).toContain(`onConflict: "keep-base"`);

    const landed = await land(["updates", "triple"]);
    expect(landed.refused[1]).toContain("'description' was changed by the plan and by the base");
    expect(await commit(copies.at(-1)!, "triple", { onConflict: "keep-base" })).toBeUndefined();
    expect((await read(copies.at(-1)!, [])).elements).toContain("a: a, Added again");
  });

  it("suggests the replacement first, and says the update is then refused", async () => {
    const answer = await overlaps();
    expect(answer.suggestedOrder).toEqual(["triple", "updates"]);
    expect(of(answer, A).consequence).toContain("landing 'updates' is refused");
    const landed = await land(["triple", "updates"]);
    expect(landed.refused[0]).toBeUndefined();
    expect(landed.refused[1]).toContain("was not committed");
  });
});

describe("an update then a delete, against an update (#2783)", () => {
  it("says the delete is refused where it lands second, not that it takes the edit", async () => {
    await plan("updates", () => update(A, { description: "Updated" }));
    await plan("triple", async () => {
      await update(A, { description: "Before the delete" });
      await del(A);
    });

    const answer = await overlaps();
    expect(answer.suggestedOrder).toEqual(["updates", "triple"]);
    expect(of(answer, A).consequence).toContain("landing 'triple' is refused");
    expect((await land(["updates", "triple"])).refused[1]).toContain("'description' was changed");
    expect((await land(["triple", "updates"])).refused[1]).toContain("was not committed");
  });
});

describe("an edit staged before the element is added again (#2783)", () => {
  const sourced = async (): Promise<string[]> => {
    clearModelCache();
    const model = await Model.load(copies.at(-1)!, { lazyLoad: false });
    const element = (await model.getLayer("application"))!.listElements().find((e) => e.path === A)!;
    return [element.description!, ...(element.source_reference?.locations.map((l) => l.file) ?? [])];
  };

  it("follows to the new one in the suggested order, and is dropped in the other", async () => {
    await plan("sources", () => update(A, { sourceFile: "src/a.ts" }));
    await plan("again", again);

    // The new element keeps the name the edit was made on, so the edit follows to it.
    const answer = await overlaps();
    expect(answer.suggestedOrder).toEqual(["again", "sources"]);
    expect(of(answer, A)).toMatchObject({ severity: "ordered" });
    expect((await land(["again", "sources"])).refused).toEqual([undefined, undefined]);
    expect(await sourced()).toEqual(["Added again", "src/a.ts"]);
    expect((await land(["sources", "again"])).refused).toEqual([undefined, undefined]);
    expect(await sourced()).toEqual(["Added again"]);
  });

  it("says a rename of the element refuses the replacement where it lands second", async () => {
    await plan("renames", () => update(A, { name: "Renamed" }));
    await plan("again", again);

    const answer = await overlaps();
    expect(answer.suggestedOrder).toEqual(["again", "renames"]);
    expect((await land(["again", "renames"])).elements).toContain("a: Renamed, Added again");
    expect((await land(["renames", "again"])).refused[1]).toContain("was not committed");
  });

  it("says a rename of the element refuses the delete, and the delete the rename", async () => {
    await plan("renames", () => update(A, { name: "Renamed" }));
    await plan("gone", async () => {
      await del(A);
      await add("d", "D");
    });

    const answer = await overlaps();
    expect(of(answer, A).consequence).toContain(`delete of "a" (${A}) is refused`);
    expect((await land(["renames", "gone"])).refused[1]).toContain("was not committed");
    expect((await land(["gone", "renames"])).refused[1]).toContain("was not committed");
    expect(await commit(rootPath, "renames")).toBeUndefined();
    await unstageAsPrinted(of(answer, A).resolve);
    expect(await commit(rootPath, "gone")).toBeUndefined();
  });
});

describe("a link on an element another plan takes away (#2783)", () => {
  const links = async (): Promise<unknown> => link(B, A);
  const never = (answer: any): void => {
    for (const overlap of answer.overlaps) expect(overlap.resolve).not.toContain("Nothing to do");
  };

  it("says which order keeps a link staged before the element is added again", async () => {
    await plan("linker", links);
    await plan("again", again);

    const answer = await overlaps();
    never(answer);
    expect(answer.suggestedOrder).toEqual(["again", "linker"]);
    expect(of(answer, AB)).toMatchObject({ severity: "ordered" });
    expect(of(answer, AB).consequence).toContain("Landed the other way round it is lost");
    expect((await land(["again", "linker"])).links).toEqual(["b > a"]);
    expect((await land(["linker", "again"])).links).toEqual([]);
  });

  it("says neither order keeps a link staged after it, and prints the calls that do", async () => {
    await plan("again", again);
    await plan("linker", links);

    const answer = await overlaps();
    never(answer);
    expect(of(answer, AB)).toMatchObject({ severity: "conflict" });
    const suggested = await land(answer.suggestedOrder);
    expect(suggested.refused[1]).toContain("was not committed");
    expect((await land([...answer.suggestedOrder].reverse())).links).toEqual([]);

    await linkAsPrinted(of(answer, AB).resolve);
    const after = await overlaps();
    never(after);
    expect(after.suggestedOrder).toEqual(["linker", "again"]);
    const kept = await land(["linker", "again"]);
    expect(kept.refused).toEqual([undefined, undefined]);
    expect(kept.links).toEqual(["b > a"]);
  });

  it("says a link is taken without a word where dependsOn came after the replacement was staged", async () => {
    await plan("linker", links);
    await plan("again", async () => {
      await again();
      await dependsOn(["linker"]);
    });

    const answer = await overlaps();
    never(answer);
    expect(of(answer, AB)).toMatchObject({ severity: "conflict", changesets: ["linker", "again"] });
    expect(of(answer, AB).consequence).toContain("without a word");
    expect((await land(["linker", "again"])).links).toEqual([]);

    await linkAsPrinted(of(answer, AB).resolve);
    expect((await land(["linker", "again"])).links).toEqual(["b > a"]);
  });

  it("says the replacement takes a link it was staged on top of, and prints the calls that keep it", async () => {
    await plan("linker", links);
    await plan("again", again, ["linker"]);

    const answer = await overlaps();
    never(answer);
    expect(of(answer, AB)).toMatchObject({ severity: "ordered" });
    expect(of(answer, AB).consequence).toContain("stages the removal of this link");
    expect((await land(["linker", "again"])).links).toEqual([]);

    await linkAsPrinted(of(answer, AB).resolve);
    expect((await land(["linker", "again"])).links).toEqual(["b > a"]);
  });

  it("says a delete takes a link it was staged without seeing, where dependsOn came after", async () => {
    await plan("linker", links);
    await plan("gone", async () => {
      await del(A);
      await dependsOn(["linker"]);
    });

    const answer = await overlaps();
    never(answer);
    expect(of(answer, AB)).toMatchObject({ severity: "conflict", reason: "linked-in-base" });
    expect((await land(["linker", "gone"])).links).toEqual([]);
  });

  it("says a link is lost in either order where the element's id goes to another", async () => {
    await plan("linker", links);
    await plan("gives", async () => {
      await del(A);
      await update(C, { newId: A });
    });

    const answer = await overlaps();
    never(answer);
    expect(answer.suggestedOrder).toEqual(["gives", "linker"]);
    expect(of(answer, AB).consequence).toContain(`gives the id of "a" (${A}) to "c" (${C})`);
    const suggested = await land(["gives", "linker"]);
    expect(suggested.refused[1]).toContain("was not committed");
    expect(suggested.links).toEqual([]);
    expect((await land(["linker", "gives"])).links).toEqual([]);
  });

  it("says a link stays in either order where the replacement stages it too", async () => {
    await plan("linker", links);
    await plan("again", async () => {
      await again();
      await link(B, A);
    });

    const answer = await overlaps();
    never(answer);
    expect((await land(["linker", "again"])).links).toEqual(["b > a"]);
    expect((await land(["again", "linker"])).links).toEqual(["b > a"]);
  });
});

describe("an edit a dependsOn doesn't show the later plan (#2783)", () => {
  const edited = () => update(A, { description: "Edited" });

  it("says the edit is lost where the replacement was staged before the dependency", async () => {
    await plan("edits", edited);
    await plan("again", async () => {
      await again();
      await dependsOn(["edits"]);
    });

    const answer = await overlaps();
    expect(of(answer, A)).toMatchObject({ severity: "conflict", changesets: ["edits", "again"] });
    expect(of(answer, A).consequence).toContain("silently");
    expect(of(answer, A).resolve).not.toContain("Land 'again' first");
    expect((await land(["edits", "again"])).elements).toContain("a: a, Added again");
  });

  it("says the same of an edit made after the dependent was staged, through a chain too", async () => {
    await plan("edits", () => update(B, { description: "Edited" }));
    await plan("middle", () => update(C, { description: "Middle" }), ["edits"]);
    await plan("again", again, ["middle"]);
    await ok(changesetActivateHandler({ changeset: "edits", rootPath }));
    await edited();
    await ok(changesetDeactivateHandler({ rootPath }));

    expect(of(await overlaps(), A)).toMatchObject({ severity: "conflict" });
    expect((await land(["edits", "middle", "again"])).elements).toContain("a: a, Added again");
  });

  it("says a rename staged before the dependency is refused after the edit", async () => {
    await plan("edits", edited);
    await plan("renames", async () => {
      await update(A, { newId: fn("renamed") });
      await dependsOn(["edits"]);
    });

    expect(of(await overlaps(), A)).toMatchObject({ severity: "conflict" });
    expect((await land(["edits", "renames"])).refused[1]).toContain("was not committed");
  });
});

describe("a plan that renames an element and adds another at its id (#2855)", () => {
  const renameAndAdd = async (): Promise<void> => {
    await update(A, { newId: fn("d") });
    await add("a", "New a");
  };

  it("says a delete and the rename are each refused second, and clears with the printed call", async () => {
    await plan("renames", renameAndAdd);
    await plan("gone", async () => {
      await del(A);
      await add("e", "E");
    });

    const answer = await overlaps();
    expect(of(answer, A)).toMatchObject({ severity: "conflict" });
    expect(of(answer, A).consequence).toContain(`renames "a" (${A}) to ${fn("d")} and adds another`);
    expect(answer.suggestedOrder).toEqual(["renames", "gone"]);
    for (const order of [["renames", "gone"], ["gone", "renames"]]) expect((await land(order)).refused[1]).toContain("was not committed");

    expect(await commit(rootPath, "renames")).toBeUndefined();
    await unstageAsPrinted(of(answer, A).resolve);
    expect(await commit(rootPath, "gone")).toBeUndefined();
  });

  it("says an edit of the element is refused second, not that it follows", async () => {
    await plan("edits", () => update(A, { description: "Edited" }));
    await plan("renames", renameAndAdd);

    const answer = await overlaps();
    expect(of(answer, A)).toMatchObject({ severity: "conflict" });
    expect(of(answer, A).consequence).toContain("whichever lands second is refused");
    expect(answer.suggestedOrder).toEqual(["renames", "edits"]);
    for (const order of [["renames", "edits"], ["edits", "renames"]]) expect((await land(order)).refused[1]).toContain("was not committed");
  });
});

describe("a link added by a plan that also edits its end (#2783)", () => {
  const edits = async (): Promise<void> => {
    await update(A, { description: "Edited" });
    await link(B, A);
  };

  it("names the link the replacement drops, and keeps it in the order it gives", async () => {
    await plan("linker", edits);
    await plan("again", again);

    const answer = await overlaps();
    expect(answer.suggestedOrder).toEqual(["again", "linker"]);
    expect(of(answer, AB).consequence).toContain("Landed the other way round it is lost");
    expect((await land(["linker", "again"])).links).toEqual([]);

    // The edit conflicts with the new element's text, which its own overlap says; with that settled, the link lands.
    expect(await commit(rootPath, "again")).toBeUndefined();
    expect(await commit(rootPath, "linker", { onConflict: "keep-base" })).toBeUndefined();
    expect((await read(rootPath, [])).links).toEqual(["b > a"]);
  });

  it("doesn't say to land the edit first where that would take the link", async () => {
    await plan("again", again);
    await plan("linker", edits);

    const answer = await overlaps();
    expect(of(answer, A).consequence).toContain("landing 'linker' is refused");
    expect(of(answer, A).resolve).not.toContain("the replacement then drops its change");
    expect((await land(["linker", "again"])).links).toEqual([]);
    await linkAsPrinted(of(answer, AB).resolve);
    expect((await land(["linker", "again"])).links).toEqual(["b > a"]);
  });
});

describe("the properties of a link (#2783)", () => {
  it("prints calls that keep them", async () => {
    await plan("again", again);
    await plan("linker", () => link(B, A, { note: "kept" }));

    await linkAsPrinted(of(await overlaps(), AB).resolve);
    expect((await land(["linker", "again"])).notes).toEqual(["kept"]);
  });

  it("orders a rewrite after the replacement that stages the link", async () => {
    await link(B, A);
    await plan("linker", async () => {
      await unlink(B, A);
      await link(B, A, { note: "new" });
    });
    await plan("again", async () => {
      await again();
      await link(B, A);
    });

    const answer = await overlaps();
    expect(answer.suggestedOrder).toEqual(["again", "linker"]);
    expect(of(answer, AB)).toMatchObject({ severity: "ordered" });
    expect((await land(["again", "linker"])).notes).toEqual(["new"]);
    expect((await land(["linker", "again"])).notes).toEqual([]);
  });

  it("says a new link's properties are lost to a replacement that stages it without them", async () => {
    await plan("linker", () => link(B, A, { note: "kept" }));
    await plan("again", async () => {
      await again();
      await link(B, A);
    });

    const answer = await overlaps();
    expect(answer.overlaps.filter((o: any) => o.id === AB)).toHaveLength(1);
    expect(of(answer, AB)).toMatchObject({ severity: "conflict" });
    for (const order of [["linker", "again"], ["again", "linker"]]) expect((await land(order)).notes).toEqual([]);

    const resolve: string = of(answer, AB).resolve;
    const [[first, second], [activate], [added]] = [printed(resolve, "changeset_unstage"), printed(resolve, "changeset_activate"), printed(resolve, "relationship_add")];
    await ok(changesetUnstageHandler({ ...first, rootPath }));
    await ok(changesetActivateHandler({ ...activate, rootPath }));
    await ok(relationshipAddHandler({ ...added, rootPath }));
    await ok(changesetDeactivateHandler({ rootPath }));
    await ok(changesetUnstageHandler({ ...second, rootPath }));
    expect((await land(["again"])).notes).toEqual(["kept"]);
  });

  it("says two adds of one link with other properties don't agree", async () => {
    await plan("one", () => link(B, A, { note: "one" }));
    await plan("two", () => link(B, A, { note: "two" }));

    const answer = await overlaps();
    expect(of(answer, AB)).toMatchObject({ severity: "conflict" });
    expect(of(answer, AB).consequence).toContain("skipped");
    expect((await land(["one", "two"])).notes).toEqual(["one"]);
    await unstageAsPrinted(of(answer, AB).resolve);
  });

  it("says the second rewrite of one link is refused", async () => {
    await link(B, A);
    for (const name of ["one", "two"]) {
      await plan(name, async () => {
        await unlink(B, A);
        await link(B, A, { note: name });
      });
    }

    const answer = await overlaps();
    expect(of(answer, AB).consequence).toContain("is refused");
    expect((await land(["one", "two"])).refused[1]).toContain("was not committed");
  });
});

describe("calls for a link the other plan can't stage (#2783)", () => {
  it("stages it again in the linking plan where the other end is its own", async () => {
    await plan("again", again);
    await plan("linker", async () => {
      await add("d", "D");
      await link(fn("d"), A);
    });

    const id = `${fn("d")} --depends-on--> ${A}`;
    const resolve: string = of(await overlaps(), id).resolve;
    expect(await commit(rootPath, "again")).toBeUndefined();
    await unstageAsPrinted(resolve);
    await linkAsPrinted(resolve);
    expect((await land(["linker"])).links).toEqual(["d > a"]);
  });

  it("stages it in the other plan where that one depends on the linking plan", async () => {
    await plan("linker", async () => {
      await add("d", "D");
      await link(fn("d"), A);
    });
    await plan("again", async () => {
      await again();
      await dependsOn(["linker"]);
    });

    await linkAsPrinted(of(await overlaps(), `${fn("d")} --depends-on--> ${A}`).resolve);
    expect((await land(["linker", "again"])).links).toEqual(["d > a"]);
  });

  it("prints no add, and no \"goes with the element\", where the other takes both ends", async () => {
    await plan("linker", () => link(B, A));
    await plan("gives", give);

    const answer = await overlaps();
    const said = answer.overlaps.filter((o: any) => o.id === AB);
    expect(said).toHaveLength(1);
    expect(said[0].resolve).not.toContain("relationship_add");
    await unstageAsPrinted(said[0].resolve);
  });
});

describe("a link, a delete of its end and a plan that adds the end again (#2855)", () => {
  it("has an order, which lands all three and keeps the link", async () => {
    await plan("linker", () => link(B, A));
    await plan("gone", () => del(A));
    await plan("again", again);

    const answer = await overlaps();
    expect(answer.orderNotes.join(" ")).not.toContain("no order satisfies them");
    expect(answer.suggestedOrder).toEqual(["gone", "again", "linker"]);
    const landed = await land(answer.suggestedOrder);
    expect(landed.refused).toEqual([undefined, undefined, undefined]);
    expect(landed.links).toEqual(["b > a"]);
  });
});

describe("a link removed and staged again by a plan that adds its end again (#2783)", () => {
  it("doesn't say the removal goes in either order", async () => {
    await link(B, A);
    await plan("unlinks", () => unlink(B, A));
    await plan("again", async () => {
      await again();
      await link(B, A);
    });

    const answer = await overlaps();
    expect(answer.overlaps.filter((o: any) => o.id === AB).map((o: any) => o.severity)).toEqual(["conflict"]);
  });
});

/** A `dependsOn` declared on a changeset that is already staged. */
const declareLate = async (changeset: string, on: string[]): Promise<void> => {
  await ok(changesetActivateHandler({ changeset, rootPath }));
  await dependsOn(on);
  await ok(changesetDeactivateHandler({ rootPath }));
};

describe("a dependsOn declared late, on a link with other properties (#2783)", () => {
  it("says one add's properties are skipped all the same", async () => {
    await plan("one", () => link(B, A, { note: "one" }));
    await plan("two", () => link(B, A, { note: "two" }));
    await declareLate("two", ["one"]);

    expect(of(await overlaps(), AB)).toMatchObject({ severity: "conflict", changesets: ["one", "two"] });
    expect((await land(["one", "two"])).notes).toEqual(["one"]);
  });

  it("says a new link's properties are lost to the replacement it was then made to depend on", async () => {
    await plan("linker", () => link(B, A, { note: "kept" }));
    await plan("again", async () => {
      await again();
      await link(B, A);
    });
    await declareLate("linker", ["again"]);

    expect(of(await overlaps(), AB)).toMatchObject({ severity: "conflict" });
    expect((await land(["again", "linker"])).notes).toEqual([]);
  });
});

describe("a rewrite of a link the replacement stages with yet other properties (#2783)", () => {
  it("promises neither order, and puts the refusal before the silent loss", async () => {
    await link(B, A, { note: "old" });
    await plan("linker", async () => {
      await unlink(B, A);
      await link(B, A, { note: "mine" });
    });
    await plan("again", async () => {
      await again();
      await link(B, A, { note: "theirs" });
    });

    const answer = await overlaps();
    expect(of(answer, AB)).toMatchObject({ severity: "conflict" });
    expect(answer.suggestedOrder).toEqual(["again", "linker"]);
    expect((await land(["again", "linker"])).refused[1]).toContain("was not committed");
    expect((await land(["linker", "again"])).notes).toEqual(["theirs"]);
  });
});

describe("three plans, each staged on the one before (#2783)", () => {
  const edit = (description: string) => () => update(A, { description });

  it("builds on a plan through the one between: a delete after two edits", async () => {
    await plan("one", edit("ONE"));
    await plan("two", edit("TWO"), ["one"]);
    await plan("three", () => del(A), ["two"]);

    const answer = await overlaps();
    for (const overlap of answer.overlaps) expect(overlap.severity).toBe("ordered");
    expect((await land(["one", "two", "three"])).refused).toEqual([undefined, undefined, undefined]);
  });

  it("builds on a plan through the one between: a rename after two edits", async () => {
    await plan("one", edit("ONE"));
    await plan("two", edit("TWO"), ["one"]);
    await plan("three", () => update(A, { newId: fn("d") }), ["two"]);

    for (const overlap of (await overlaps()).overlaps) expect(overlap.severity).not.toBe("conflict");
    expect((await land(["one", "two", "three"])).refused).toEqual([undefined, undefined, undefined]);
  });

  it("builds on a plan through the one between: edits of an element added again", async () => {
    await plan("one", again);
    await plan("two", edit("TWO"), ["one"]);
    await plan("three", edit("THREE"), ["two"]);

    for (const overlap of (await overlaps()).overlaps) expect(overlap.severity).toBe("ordered");
    expect((await land(["one", "two", "three"])).refused).toEqual([undefined, undefined, undefined]);
  });
});

describe("a delete that a plan adding the element again follows (#2855)", () => {
  it("stays after the link's plan where that breaks nothing, so all three land", async () => {
    await plan("gone", () => del(A));
    await plan("again", async () => {
      await again();
      await link(B, A);
    });
    await plan("linker", () => link(B, A));

    const answer = await overlaps();
    expect(answer.orderNotes.join(" ")).not.toContain("no order satisfies them");
    const landed = await land(answer.suggestedOrder);
    expect(landed.refused).toEqual([undefined, undefined, undefined]);
    expect(landed.links).toEqual(["b > a"]);
  });

  it("goes first where the plan that edits and links the element needs the new one", async () => {
    await plan("editor", async () => {
      await ok(modelUpdateHandler({ id: A, sourceFile: "src/a.ts", rootPath }));
      await link(B, A);
    });
    await plan("gone", () => del(A));
    await plan("again", again);

    const answer = await overlaps();
    expect(answer.orderNotes.join(" ")).not.toContain("no order satisfies them");
    expect(answer.suggestedOrder).toEqual(["gone", "again", "editor"]);
    const landed = await land(answer.suggestedOrder);
    expect(landed.refused).toEqual([undefined, undefined, undefined]);
    expect(landed.links).toEqual(["b > a"]);
  });
});

describe("calls for a link under a dependsOn (#2783)", () => {
  const id = `${fn("d")} --depends-on--> ${A}`;

  it("stages it again in the linking plan where that depends on the other", async () => {
    await plan("again", again);
    await plan("linker", async () => {
      await add("d", "D");
      await link(fn("d"), A);
    });
    await declareLate("linker", ["again"]);

    const resolve: string = of(await overlaps(), id).resolve;
    expect(await commit(rootPath, "again")).toBeUndefined();
    await unstageAsPrinted(resolve);
    await linkAsPrinted(resolve);
    expect((await land(["linker"])).links).toEqual(["d > a"]);
  });

  it("stages it again in the linking plan where a third plan adds the other end", async () => {
    await plan("again", again);
    await plan("maker", () => add("d", "D"));
    await plan("linker", () => link(fn("d"), A), ["maker"]);

    const resolve: string = of(await overlaps(), id).resolve;
    expect(await commit(rootPath, "again")).toBeUndefined();
    expect(await commit(rootPath, "maker")).toBeUndefined();
    await unstageAsPrinted(resolve);
    await linkAsPrinted(resolve);
    expect((await land(["linker"])).links).toEqual(["d > a"]);
  });
});
