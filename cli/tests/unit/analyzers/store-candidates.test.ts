/**
 * Store candidates (#1196): folders of checked-in files that source code names by path, offered as
 * evidence and a suggestion; changed non-source files grouped by folder, never as drift.
 */

import { describe, it, expect } from "bun:test";
import { findContentFolders, groupContentChanges, accessOf } from "../../../src/analyzers/cards/store-candidates.js";
import type { StoreSources } from "../../../src/analyzers/cards/store-candidates.js";

function sources(files: Record<string, string>): StoreSources {
  return { files: Object.keys(files), read: (f) => files[f] };
}

const REPO = {
  "integration/three-act/act1.layer.json": "{}",
  "integration/three-act/act2.layer.json": "{}",
  "integration/three-act/notes.md": "# notes",
  "fixtures/pets.csv": "a,b",
  "src/merge.ts": [
    'import path from "node:path";',
    'const dir = path.join(root, "integration", "three-act");',
    'fs.writeFileSync(path.join(root, "integration", "three-act", "merged.json"), "{}");',
    'console.log("test");',
  ].join("\n"),
  "tests/three-act.test.ts": 'const text = readFileSync("integration/three-act/act1.layer.json", "utf-8");',
  "tests/pets.test.ts": 'const rows = readFileSync(join(__dirname, "../fixtures/pets.csv"));',
  "src/other.ts": 'const word = "fixtures";\nconst data = "data";',
};

describe("findContentFolders", () => {
  it("finds the folders code names by path, with who reads and writes them", () => {
    const { candidates } = findContentFolders(sources(REPO));
    const three = candidates.find((c) => c.folder === "integration/three-act")!;
    expect(three).toBeDefined();
    expect(three.files.total).toBe(3);
    expect(three.files.byKind).toEqual({ json: 2, md: 1 });
    expect(three.referencedByTotal).toBe(3);
    expect(three.testsReferencing).toBe(1);
    expect(three.referencedBy.map((r) => [r.file, r.access])).toContainEqual(["src/merge.ts", "writes"]);
    expect(three.suggestion).toMatchObject({ layer: "data-store", type: "database", attributes: { paradigm: "FILE_STORE" } });
    expect(three.suggestion.collections.map((c) => c.name).sort()).toEqual(["json files", "md files"]);
    expect(three.check.length).toBeGreaterThan(0);
  });

  it("resolves a path against the naming file's own folder", () => {
    const { candidates } = findContentFolders(sources(REPO));
    const fixtures = candidates.find((c) => c.folder === "fixtures")!;
    expect(fixtures.referencedBy.map((r) => r.file)).toContain("tests/pets.test.ts");
  });

  it("counts a one-word literal only on a line that does something with paths", () => {
    const { candidates } = findContentFolders(sources(REPO));
    const fixtures = candidates.find((c) => c.folder === "fixtures")!;
    expect(fixtures.referencedBy.map((r) => r.file)).not.toContain("src/other.ts");
  });

  it("says which of a folder's files the range changed", () => {
    const { candidates } = findContentFolders(sources(REPO), new Set(["integration/three-act/act1.layer.json", "src/merge.ts"]));
    expect(candidates.find((c) => c.folder === "integration/three-act")!.changedInRange).toEqual({
      files: 1,
      sample: ["integration/three-act/act1.layer.json"],
    });
  });

  it("lists source files it could not read instead of passing over them", () => {
    const { unreadable } = findContentFolders({ files: ["a.ts", "b.ts"], read: (f) => (f === "a.ts" ? "x" : undefined) });
    expect(unreadable).toEqual(["b.ts"]);
  });

  it("counts the source files it did not reach when the deadline has passed", () => {
    const { candidates, notReached } = findContentFolders(sources(REPO), undefined, Date.now() - 1);
    expect(candidates).toEqual([]);
    expect(notReached).toBe(4);
  });

  it("offers nothing for a folder no code names", () => {
    const { candidates } = findContentFolders(sources({ "docs/a.md": "x", "src/a.ts": "const x = 1;" }));
    expect(candidates).toEqual([]);
  });
});

describe("groupContentChanges", () => {
  it("groups changed content under the candidate folder, else its own folder, with who names it", () => {
    const { candidates } = findContentFolders(sources(REPO));
    const groups = groupContentChanges(
      ["integration/three-act/act1.layer.json", "integration/three-act/sub/x.json", "docs/readme.md", "src/merge.ts"],
      ["integration/three-act/old.json"],
      candidates
    );
    const three = groups.find((g) => g.folder === "integration/three-act")!;
    expect(three).toMatchObject({ changed: 2, deleted: 1 });
    expect(three.referencedBy!.tests).toBe(1);
    expect(groups.find((g) => g.folder === "integration/three-act/sub")).toBeUndefined();
    expect(groups.map((g) => g.folder)).toContain("docs");
    // A source file is a card's business, not content.
    expect(groups.flatMap((g) => g.sample)).not.toContain("src/merge.ts");
  });
});

describe("accessOf", () => {
  it("reads a line's verb", () => {
    expect(accessOf("fs.writeFileSync(p, d)")).toBe("writes");
    expect(accessOf("readFileSync(p)")).toBe("reads");
    expect(accessOf('const p = "a/b"')).toBe("names");
  });
});
