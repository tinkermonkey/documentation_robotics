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
      ["src/b.ts", "src/raw"],
      ["src/c.ts", "src/index.ts"],
      ["src/index.ts", "src/util/index.ts"],
      ["src/util/index.ts", "src/util/deep/more.ts"],
      ["src/d.ts", "src/ui"],
      ["src/ui/index.ts", "lib/button.ts"],
      ["py/use.py", "pkg"],
    ]);
    expect(reaches("src/a.ts", "src/util/dom.ts")).toBe(true);
    expect(reaches("src/b.ts", "src/raw/dom.ts")).toBe(true);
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

  it("#2430: reaches a component whose import ends at its stylesheet, which the analyzer names alike", () => {
    const reaches = fileReach([["src/page.tsx", "src/ui/Button.css"], ["src/other.tsx", "src/ui/index.css"], ["src/ui/index.ts", "src/ui/Chip.tsx"]]);
    expect(reaches("src/page.tsx", "src/ui/Button.tsx")).toBe(true);
    expect(reaches("src/other.tsx", "src/ui/Chip.tsx")).toBe(true);
    expect(reaches("src/page.tsx", "src/ui/Chip.tsx")).toBe(false);
  });

  it("goes only through what a JS or TS folder's index passes on, so a test file in the folder is not reached", () => {
    const reaches = fileReach([["src/page.ts", "src/hooks"], ["src/hooks/index.ts", "src/hooks/fields.ts"], ["py/use.py", "pkg"], ["pkg/__init__.py", "pkg/a.py"]]);
    expect(reaches("src/page.ts", "src/hooks/fields.ts")).toBe(true);
    expect(reaches("src/page.ts", "src/hooks/index.ts")).toBe(true);
    expect(reaches("src/page.ts", "src/hooks/fields.test.ts")).toBe(false);
    // Python imports a submodule through its package.
    expect(reaches("py/use.py", "pkg/b.py")).toBe(true);
  });

  it("goes only to the index of a folder whose index imports nothing", () => {
    const reaches = fileReach([["src/page.ts", "src/utils"]], ["src/page.ts", "src/utils/index.ts", "src/utils/format.test.ts"]);
    expect(reaches("src/page.ts", "src/utils/index.ts")).toBe(true);
    expect(reaches("src/page.ts", "src/utils/format.test.ts")).toBe(false);
  });

  it("takes a JVM package across source sets", () => {
    const reaches = fileReach([["app/src/test/java/com/b/OtherTest.java", "app/src/main/java/com/a/Pet.java"]]);
    expect(reaches("app/src/test/java/com/a/OwnerTest.java", "app/src/main/java/com/a/Owner.java")).toBe(true);
    expect(reaches("app/src/test/kotlin/com/a/OwnerTest.kt", "app/src/main/java/com/a/Owner.java")).toBe(true);
    expect(reaches("app/src/test/java/com/b/OtherTest.java", "app/src/test/java/com/a/Fixtures.java")).toBe(true);
    expect(reaches("app/src/test/java/com/c/VetTest.java", "app/src/main/java/com/a/Owner.java")).toBe(false);
    expect(reaches("lib/src/test/java/com/a/LibTest.java", "app/src/main/java/com/a/Owner.java")).toBe(false);
  });

  it("takes a call as resolved only when types, imports or scope resolved it", () => {
    for (const s of ["lsp_ts_import", "import_map", "same_module", "cs_static_typed"]) expect(resolvedToDefinition(s)).toBe(true);
    for (const s of ["unique_name", "suffix_match", "qualified_suffix", "cs_free_func_fallback", "cs_static_typed_unindexed"]) expect(resolvedToDefinition(s)).toBe(false);
  });
});
