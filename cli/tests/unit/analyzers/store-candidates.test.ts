/**
 * Store candidates (#1196): folders of checked-in files that source code names by path, offered as
 * evidence and a suggestion; changed non-source files grouped by folder, never as drift.
 */

import { describe, it, expect } from "bun:test";
import { findContentFolders, groupContentChanges, accessOf, scanWrittenDirectories } from "../../../src/analyzers/cards/store-candidates.js";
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

const CACHE_APP = {
  "src/main/analysis-cache.ts": [
    'import { app } from "electron";',
    'import crypto from "node:crypto";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    "",
    "const cacheDir = path.join(app.getPath('userData'), 'analysis-cache');",
    "",
    "function cacheKey(file: string): string {",
    "  const st = fs.statSync(file);",
    '  return crypto.createHash("sha256").update(`${file}|${st.size}|${st.mtimeMs}`).digest("hex");',
    "}",
    "",
    "export function save(file: string, data: Buffer): void {",
    "  fs.mkdirSync(cacheDir, { recursive: true });",
    "  const key = cacheKey(file);",
    "  fs.writeFileSync(path.join(cacheDir, `${key}.bin`), data);",
    "}",
    "",
    "export function load(file: string): Buffer | undefined {",
    "  const p = path.join(cacheDir, `${cacheKey(file)}.bin`);",
    "  return fs.existsSync(p) ? fs.readFileSync(p) : undefined;",
    "}",
    "",
    "export function prune(maxAgeMs: number): void {",
    "  for (const f of fs.readdirSync(cacheDir)) if (old(f, maxAgeMs)) fs.unlinkSync(path.join(cacheDir, f));",
    "}",
  ].join("\n"),
  "src/main/log.ts": 'fs.writeFileSync(logFile, "x");',
  "tests/cache.test.ts": 'fs.writeFileSync(path.join(os.tmpdir(), "x", "y.json"), "{}");',
};

describe("scanWrittenDirectories", () => {
  it("finds a directory the code writes, with writers, readers, the key lines and eviction", () => {
    const { candidates } = scanWrittenDirectories(sources(CACHE_APP));
    expect(candidates).toHaveLength(1);
    const c = candidates[0];
    expect(c.directory).toBe("app.getPath('userData') / 'analysis-cache'");
    expect(c.osDirectory).toBe("getPath('userData')");
    expect(c.writers.map((w) => w.line)).toEqual([14, 16]);
    expect(c.readers.map((r) => r.line)).toEqual([21, 25]);
    const key = c.keyDerivation.map((k) => `${k.scope}:${k.text}`).join("\n");
    expect(key).toContain("called function:const st = fs.statSync(file);");
    expect(key).toContain("sha256");
    expect(key).toContain("st.size");
    expect(c.eviction.length).toBeGreaterThan(0);
    expect(c.suggestion).toMatchObject({
      type: "database",
      attributes: { paradigm: "FILE_STORE" },
      accessPattern: { patternType: "UPSERT", keyConditionFrom: "keyDerivation" },
      retentionPolicy: true,
    });
    expect(c.suggestion.collections[0].name).toBe("analysis-cache");
    expect(c.check.some((t) => t.includes("OS lookup"))).toBe(true);
  });

  it("leaves tests out and lists writes whose directory it cannot place", () => {
    const { candidates, unplaced } = scanWrittenDirectories(sources(CACHE_APP));
    expect(candidates.some((c) => c.directory.includes("tmpdir"))).toBe(false);
    expect(unplaced.map((u) => u.file)).toEqual(["src/main/log.ts"]);
  });

  it("says which changed files touch the directory", () => {
    const { candidates } = scanWrittenDirectories(sources(CACHE_APP), new Set(["src/main/analysis-cache.ts"]));
    expect(candidates[0].changedInRange).toEqual({ files: 1, sample: ["src/main/analysis-cache.ts"] });
  });

  it("says when no digest line was found near the writers", () => {
    const { candidates } = scanWrittenDirectories(sources({ "app.py": ["import os", "def save(data):", '    open(os.path.join(CACHE_DIR, "a"), "w")'].join("\n") }));
    expect(candidates).toHaveLength(1);
    expect(candidates[0].keyDerivation).toEqual([]);
    expect(candidates[0].suggestion.accessPattern.patternType).toBe("WRITE");
    expect(candidates[0].check.some((t) => t.includes("No digest or stat line"))).toBe(true);
  });

  it("reads a python writer, with a hashlib key behind a module variable", () => {
    const { candidates } = scanWrittenDirectories(
      sources({
        "cache.py": [
          "import hashlib, os",
          'CACHE_DIR = os.path.join(os.path.expanduser("~"), ".cache", "app")',
          "def put(path, data):",
          "    key = hashlib.sha1(path.encode()).hexdigest()",
          '    with open(os.path.join(CACHE_DIR, key), "w") as f:',
          "        f.write(data)",
        ].join("\n"),
      })
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0].directory).toBe("os.path.expanduser('~') / '.cache' / 'app'");
    expect(candidates[0].keyDerivation.map((k) => k.text)).toEqual(["key = hashlib.sha1(path.encode()).hexdigest()"]);
  });

  it("counts source files it did not reach past the deadline", () => {
    expect(scanWrittenDirectories(sources(CACHE_APP), undefined, Date.now() - 1).notReached).toBe(2);
  });
});
