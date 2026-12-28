/**
 * Adopting source references keeps every location that still resolves and flags the ones that don't:
 * it adds to what an element already references (#2335), finds a test sketch's title among the file's
 * tests instead of searching for the title path as text (#2380), and replaces a location whose file is
 * gone, listing the rest that the code no longer holds (#2440).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Model } from "../../src/core/model.js";
import { StagingAreaManager } from "../../src/core/staging-area.js";
import { stagedSourceReference } from "../../src/core/staged-source-reference.js";
import { sourceLocationResolves } from "../../src/core/source-reference-adoption.js";
import { clearModelCache } from "../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../src/mcp/tools/model-update.js";
import { changesetCreateHandler, changesetDeactivateHandler } from "../../src/mcp/tools/changeset-lifecycle.js";
import { changesetAdoptSourceReferencesHandler } from "../../src/mcp/tools/changeset-adopt-source-references.js";

const HELPERS = "application.applicationcomponent.helpers";
const COMPONENT = { layer: "application", type: "applicationcomponent", name: "helpers", attributes: { type: "internal" } };

let rootPath: string;

function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

async function code(file: string, text: string): Promise<void> {
  await mkdir(dirname(join(rootPath, file)), { recursive: true });
  await writeFile(join(rootPath, file), text);
}

beforeEach(async () => {
  clearModelCache();
  const dir = join(tmpdir(), `dr-adopt-keeps-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Adopt Keeps Locations", version: "0.1.0" });
  await code("src/a.ts", "export function alpha() {}\n");
  await code("src/b.ts", "export function beta() {}\n");
  await code("src/c.ts", "export function gamma() {}\n");
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

/** A staged changeset holding what `stage` writes, left inactive. */
async function changeset(name: string, stage: () => Promise<unknown>): Promise<void> {
  ok(await changesetCreateHandler({ name, description: name, rootPath }));
  await stage();
  ok(await changesetDeactivateHandler({ rootPath }));
}

const add = async (fields: Record<string, unknown> = {}) => ok(await modelAddHandler({ ...COMPONENT, ...fields, rootPath } as any));
const update = async (fields: Record<string, unknown>) => ok(await modelUpdateHandler({ id: HELPERS, ...fields, rootPath } as any));
const adopt = async (args: Record<string, unknown> = {}) => ok(await changesetAdoptSourceReferencesHandler({ changeset: "plan", ...args, rootPath } as any));

/** The source locations the plan's latest add or update of the element carries. */
async function planned(): Promise<Array<{ file: string; symbol?: string }> | undefined> {
  clearModelCache();
  const model = await Model.load(rootPath, { lazyLoad: false });
  const plan = (await new StagingAreaManager(model.rootPath, model).load("plan"))!;
  const changes = plan.changes.filter((c) => c.type === "add" || c.type === "update");
  return stagedSourceReference(changes[changes.length - 1].after as any)?.locations;
}

const A = { file: "src/a.ts", symbol: "alpha" };
const B = { file: "src/b.ts", symbol: "beta" };
const C = { file: "src/c.ts", symbol: "gamma" };

/** The element in the base model with two locations, after a plan that says nothing about them was staged. */
async function baseReferencedAfterPlanning(): Promise<void> {
  await add();
  await changeset("plan", () => update({ description: "String helpers.", attributes: { type: "external" } }));
  await update({ sourceFile: A.file, sourceSymbol: A.symbol });
  await update({ addSourceLocation: B });
}

describe("adopting adds to what an element already references (#2335)", () => {
  it("keeps the base model's locations when the plan's update says nothing about them", async () => {
    await baseReferencedAfterPlanning();

    const result = await adopt({ references: [{ id: HELPERS, sourceFile: C.file, sourceSymbol: C.symbol }] });

    expect(result.counts.written).toBe(1);
    expect(await planned()).toEqual([A, B, C]);
  });

  it("keeps them when it copies the as-built reference", async () => {
    await baseReferencedAfterPlanning();
    await changeset("as-built", () => update({ attributes: { type: "external" }, sourceFile: C.file, sourceSymbol: C.symbol }));

    const result = await adopt({ against: { changeset: "as-built" }, ids: [HELPERS] });

    expect(result.adopted[0].locations).toEqual(["src/c.ts#gamma"]);
    expect(await planned()).toEqual([A, B, C]);
  });
});

describe("a test sketch's title resolves among its file's tests (#2380)", () => {
  const FILE = "tests/format.spec.ts";
  const TESTS = [
    `test.describe("format: names", () => {`,
    `  test('trims a name\\'s spaces', async () => {});`,
    "  test(`renders ${section} in v1.2`, async () => {});",
    `  test("repeats", async () => {});`,
    `  test("repeats", async () => {});`,
    `});`,
    "",
  ].join("\n");

  it("finds title paths the file never holds as text", async () => {
    await code(FILE, TESTS);
    for (const symbol of [
      "format: names > trims a name's spaces",
      "format: names > renders ${section} in v1.2",
      "format: names > repeats #2",
      "format: names",
      "trims a name's spaces",
    ]) {
      expect(sourceLocationResolves(rootPath, { file: FILE, symbol })).toBe(true);
    }
  });

  it("does not take a fragment of a title for the test", async () => {
    await code(FILE, TESTS);
    // The last piece of this title ("2") is all over the file; the test is not there.
    expect(sourceLocationResolves(rootPath, { file: FILE, symbol: "format: names > drops v1.2" })).toBe(false);
    expect(sourceLocationResolves(rootPath, { file: FILE, symbol: "other > repeats" })).toBe(false);
  });

  it("does not list an existing title as stale", async () => {
    await code(FILE, TESTS);
    await changeset("plan", () => add({ sourceFile: FILE, sourceSymbol: "format: names > trims a name's spaces" }));

    const result = await adopt();

    expect(result.stale).toBeUndefined();
  });
});

describe("a location the code no longer holds (#2440)", () => {
  const GONE = { file: "src/old.ts", symbol: "alpha" };
  const RENAMED = { file: "src/b.ts", symbol: "betaBefore" };

  it("replaces one whose file is gone, and lists one whose file lacks the symbol with a call that removes it", async () => {
    await changeset("plan", async () => {
      await add({ sourceFile: GONE.file, sourceSymbol: GONE.symbol });
      await update({ addSourceLocation: RENAMED });
    });

    const result = await adopt({ references: [{ id: HELPERS, sourceFile: A.file, sourceSymbol: A.symbol }] });

    expect(result.replaced).toEqual([{ planned: HELPERS, removed: [GONE], locations: [RENAMED, A] }]);
    expect(result.stale).toEqual([
      {
        planned: HELPERS,
        location: RENAMED,
        why: "the file does not hold the symbol",
        call: { tool: "model_update", arguments: { id: HELPERS, removeSourceLocation: RENAMED } },
      },
    ]);
    expect(result.counts).toMatchObject({ replaced: 1, stale: 1 });
    expect(await planned()).toEqual([RENAMED, A]);
  });

  it("removes a gone file's location when another resolves and there is nothing to copy", async () => {
    await changeset("plan", async () => {
      await add({ sourceFile: GONE.file, sourceSymbol: GONE.symbol });
      await update({ addSourceLocation: A });
    });
    await changeset("as-built", () => add({ sourceFile: A.file, sourceSymbol: A.symbol, sourceProvenance: "extracted" }));

    const result = await adopt({ against: { changeset: "as-built" } });

    expect(result.counts).toMatchObject({ written: 0, replaced: 1 });
    expect(result.next).not.toContain("Nothing was written");
    expect(await planned()).toEqual([A]);
  });

  it("keeps what it just copied when it removes a gone file's location", async () => {
    await changeset("plan", () => add({ sourceFile: GONE.file, sourceSymbol: GONE.symbol }));
    await changeset("as-built", () => add({ sourceFile: A.file, sourceSymbol: A.symbol, sourceProvenance: "extracted" }));

    const result = await adopt({ against: { changeset: "as-built" }, ids: [HELPERS] });

    expect(result.counts).toMatchObject({ written: 1, replaced: 1 });
    expect(await planned()).toEqual([A]);
  });

  it("keeps a gone file's location that nothing stands in for, and lists it", async () => {
    await changeset("plan", () => add({ sourceFile: GONE.file, sourceSymbol: GONE.symbol }));
    await changeset("as-built", () => add());

    const result = await adopt({ against: { changeset: "as-built" } });

    expect(result.replaced).toBeUndefined();
    expect(result.stale.map((s: any) => [s.location, s.why])).toEqual([[GONE, "the file is gone"]]);
    expect(await planned()).toEqual([GONE]);
  });

  it("with only the plan, lists them and writes nothing", async () => {
    await changeset("plan", async () => {
      await add({ sourceFile: GONE.file, sourceSymbol: GONE.symbol });
      await update({ addSourceLocation: A });
    });

    const result = await adopt();

    expect(result.counts.stale).toBe(1);
    expect(result.next).toContain("stale");
    expect(await planned()).toEqual([GONE, A]);
  });
});
