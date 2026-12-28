/**
 * #2430: whether the graph's imports tie a use in one file to a definition in another, so a file that
 * only shares a name is not counted as using it.
 */
import { describe, expect, it } from "bun:test";
import { fileReach, resolvedToDefinition } from "../../../src/analyzers/call-evidence.js";

describe("fileReach", () => {
  it("follows an imported file, a folder, and what index files pass on, to any depth", () => {
    const reaches = fileReach([
      ["src/a.ts", "src/util/dom.ts"],
      ["src/b.ts", "src/util"],
      ["src/c.ts", "src/index.ts"],
      ["src/index.ts", "src/util/index.ts"],
      ["src/util/index.ts", "src/util/deep/more.ts"],
      ["src/d.ts", "src/ui"],
      ["src/ui/index.ts", "lib/button.ts"],
      ["py/use.py", "pkg"],
    ]);
    expect(reaches("src/a.ts", "src/util/dom.ts")).toBe(true);
    expect(reaches("src/b.ts", "src/util/dom.ts")).toBe(true);
    expect(reaches("src/c.ts", "src/util/deep/more.ts")).toBe(true);
    expect(reaches("src/d.ts", "lib/button.ts")).toBe(true);
    expect(reaches("py/use.py", "pkg/money.py")).toBe(true);
    expect(reaches("src/a.ts", "lib/button.ts")).toBe(false);
    expect(reaches("tests/one.test.ts", "tests/two.test.ts")).toBe(false);
  });

  it("stops at index files that import each other", () => {
    const reaches = fileReach([["a.ts", "x/index.ts"], ["x/index.ts", "y/index.ts"], ["y/index.ts", "x/index.ts"]]);
    expect(reaches("a.ts", "z/def.ts")).toBe(false);
  });

  it("ties files of one package or namespace folder in Go, C# and the JVM, and an import of another file of it", () => {
    const reaches = fileReach([["src/visit/Visit.java", "src/owner/Pet.java"]]);
    expect(reaches("go/svc/a.go", "go/svc/b.go")).toBe(true);
    expect(reaches("src/owner/Pet.java", "src/owner/Owner.java")).toBe(true);
    expect(reaches("Services/A.cs", "Services/B.cs")).toBe(true);
    // The analyzer resolves a Java import to one file of the package, not always the class imported.
    expect(reaches("src/visit/Visit.java", "src/owner/Owner.java")).toBe(true);
    expect(reaches("src/util/a.ts", "src/util/b.ts")).toBe(false);
    expect(reaches("src/visit/Visit.java", "src/vet/Vet.java")).toBe(false);
  });

  it("takes a call as resolved only when types, imports or scope resolved it", () => {
    for (const s of ["lsp_ts_import", "import_map", "same_module", "cs_static_typed"]) expect(resolvedToDefinition(s)).toBe(true);
    for (const s of ["unique_name", "suffix_match", "qualified_suffix", "cs_free_func_fallback", "cs_static_typed_unindexed"]) expect(resolvedToDefinition(s)).toBe(false);
  });
});
