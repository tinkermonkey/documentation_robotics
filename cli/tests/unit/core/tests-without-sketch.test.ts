/** The test cases of a range's files that no sketch names (#2419), read by file, new apart from older. */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { codeChangesSince } from "../../../src/analyzers/code-changes.js";
import { testsWithoutSketchWarnings } from "../../../src/core/landing-tests-without-sketch.js";
import type { Model } from "../../../src/core/model.js";
import { testFileText, testsNotModelled, testsWithoutSketch } from "../../../src/core/tests-without-sketch.js";

const FILE = "tests/orders.test.ts";
const BEFORE = 'describe("orders", () => {\n  it("saves", () => {});\n  it("lists", () => {});\n});\n';
const NOW =
  'describe("orders", () => {\n  it("saves", () => {});\n  it("lists", () => {});\n  it("refunds", () => {});\n  it("ships", () => {});\n  it.each([1, 2])("ships %d", () => {});\n});\n';

const roots: string[] = [];
afterAll(() => Promise.all(roots.map((r) => rm(r, { recursive: true, force: true }))));

/** A folder of the test's own: the tests of a file may run side by side. */
const project = async () => {
  const root = await mkdtemp(join(tmpdir(), "no-sketch-"));
  roots.push(root);
  const write = async (file: string, text: string) => {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text);
  };
  return { root, write };
};
/** A repository with one commit, and what git is asked there. */
const repository = async (at = "") => {
  const { root, write } = await project();
  const git = (...args: string[]) =>
    expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: join(root, at) }).exitCode).toBe(0);
  await write(join(at, "a.ts"), "export const a = 1;\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "base");
  return { root, write };
};
const sketch = (symbol?: string, file = FILE) => ({
  id: `testing.testcasesketch.${symbol ?? "file"}`,
  layer: "testing",
  type: "testcasesketch",
  sourceReference: { provenance: "extracted", locations: [{ file, ...(symbol ? { symbol } : {}) }] } as never,
});
const changesOf = (changed: string[], base: Record<string, string> = {}, renamed: Array<[string, string]> = []) => ({
  changed: new Set(changed),
  deleted: new Map<string, string | null>(renamed),
  fileAtBase: (file: string) => base[file] ?? null,
});

describe("test cases without a sketch", () => {
  it("names every case of a changed file no sketch names, the ones the range added apart from the older ones", async () => {
    const { root, write } = await project();
    await write(FILE, NOW);
    const { files } = await testsWithoutSketch({ root, changes: changesOf([FILE], { [FILE]: BEFORE }), elements: [sketch("orders > saves"), sketch("orders > ships")] });
    expect(files).toEqual([{ file: FILE, new: ["orders > refunds", "orders > ships %d"], older: ["orders > lists"], atRunTime: ["orders > ships %d"] }]);
    expect(testFileText(files[0])).toBe(`${FILE} (2 new, 1 older; 1 of them titled at run time)`);
  });

  it("reads a file the range added as all new, and one it renamed against its old path", async () => {
    const { root, write } = await project();
    await write(FILE, BEFORE);
    expect((await testsWithoutSketch({ root, changes: changesOf([FILE]), elements: [] })).files[0]).toMatchObject({ new: ["orders > saves", "orders > lists"], older: [] });
    const renamed = changesOf([FILE], { "tests/old.test.ts": BEFORE }, [["tests/old.test.ts", FILE]]);
    expect((await testsWithoutSketch({ root, changes: renamed, elements: [] })).files[0]).toMatchObject({ new: [], older: ["orders > saves", "orders > lists"] });
  });

  it("takes a sketch of the suite or of the whole file for the cases in it", async () => {
    const { root, write } = await project();
    await write(FILE, NOW);
    for (const covering of [sketch("orders"), sketch()]) {
      expect(await testsWithoutSketch({ root, changes: changesOf([FILE]), elements: [covering] })).toEqual({ files: [], notRead: [] });
    }
  });

  it("puts files with new cases first, and leaves out files that are not tests", async () => {
    const { root, write } = await project();
    await write("tests/a.test.ts", BEFORE);
    await write(FILE, NOW);
    await write("src/orders.ts", "export const it = 1;\n");
    const { files } = await testsWithoutSketch({ root, changes: changesOf(["tests/a.test.ts", FILE, "src/orders.ts"], { "tests/a.test.ts": BEFORE }), elements: [] });
    expect(files.map((f) => f.file)).toEqual([FILE, "tests/a.test.ts"]);
  });

  it("says which test files it can't list the cases of, with the sketches sourced to each", async () => {
    const { root, write } = await project();
    await write("tests/test_orders.py", "def test_saves(): pass\n");
    const changes = changesOf(["tests/test_orders.py"]);
    expect((await testsWithoutSketch({ root, changes, elements: [] })).notRead).toEqual([{ file: "tests/test_orders.py", sketches: 0 }]);
    expect((await testsWithoutSketch({ root, changes, elements: [sketch("test_saves", "tests/test_orders.py")] })).notRead).toEqual([{ file: "tests/test_orders.py", sketches: 1 }]);
  });

  it("tells a title filled in at run time by how it is written, not by its signs", async () => {
    const { root, write } = await project();
    await write(FILE, 'for (const label of ["p", "q"]) it(label, () => {});\nit("costs $5", () => {});\nit("resolves $ref", () => {});\nit(`row ${1}`, () => {});\n');
    const { files } = await testsWithoutSketch({ root, changes: changesOf([FILE]), elements: [] });
    expect(files).toEqual([{ file: FILE, new: ["label", "costs $5", "resolves $ref", "row ${1}"], older: [], atRunTime: ["label", "row ${1}"] }]);
  });

  it("takes a sketch of a plain title with a sign in it for that case alone", async () => {
    const { root, write } = await project();
    await write(FILE, 'it("charges $5", () => {});\nit("charges nothing when free", () => {});\n');
    const lacking = async (title: string) => (await testsWithoutSketch({ root, changes: changesOf([FILE]), elements: [sketch(title)] })).files[0].new;
    expect(await lacking("charges $5")).toEqual(["charges nothing when free"]);
    expect(await lacking("charges nothing when free")).toEqual(["charges $5"]);
    expect(await lacking("charges $6")).toEqual(["charges $5", "charges nothing when free"]);
  });

  it("takes a sketch of a repeated title for the case of that number", async () => {
    const { root, write } = await project();
    await write(FILE, 'it("same", () => {});\nit("same", () => {});\n');
    const { files } = await testsWithoutSketch({ root, changes: changesOf([FILE]), elements: [sketch("same #2")] });
    expect(files[0].new).toEqual(["same"]);
  });

  it("leaves out a file a kept rule sets aside, whole or for its test cases, and no other", async () => {
    const { root, write } = await project();
    await write(FILE, NOW);
    await write("tests/a.test.ts", BEFORE);
    const silenced = async (where: string) => {
      await write(
        "documentation-robotics/extraction-rules.yaml",
        `version: 1\nrules:\n  - name: not-modelled\n    where:\n${where}\n    as: none\n    reason: covered elsewhere\n`
      );
      const { files } = await testsWithoutSketch({ root, changes: changesOf([FILE, "tests/a.test.ts"]), elements: [], notModelled: await testsNotModelled(root) });
      return files.map((f) => f.file);
    };
    expect(await silenced(`      files: ${FILE}\n      label: TestCase`)).toEqual(["tests/a.test.ts"]);
    expect(await silenced(`      files: ${FILE}`)).toEqual(["tests/a.test.ts"]);
    expect(await silenced(`      files: ${FILE}\n      label: Function`)).toHaveLength(2);
  });
});

describe("the range the cases are read from", () => {
  it("is the same through a symlink to the project", async () => {
    const { root, write } = await repository("real");
    await write(`real/${FILE}`, NOW);
    await symlink(join(root, "real"), join(root, "link"));
    expect([...(await codeChangesSince(join(root, "link"), "HEAD")).changed]).toEqual([FILE]);
  });
});

describe("a landing's warning", () => {
  it("names new files whose cases are all titled at run time, and those in a language not read", async () => {
    const { root, write } = await repository();
    await write("tests/each.test.ts", 'it.each([1, 2])("adds %d", () => {});\n');
    await write("tests/money.test.ts", 'it("charges $5", () => {});\n');
    await write("tests/test_new.py", "def test_a(): pass\n");
    const model = { rootPath: root, codebaseRoot: root } as Model;
    const warnings = await testsWithoutSketchWarnings(model, [{ plan: "plan", since: "HEAD", sketches: [] }], []);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("tests/test_new.py");
    for (const file of ["tests/each.test.ts", "tests/money.test.ts"]) expect(warnings[1]).toContain(`${file} (1 new`);
  });
});
