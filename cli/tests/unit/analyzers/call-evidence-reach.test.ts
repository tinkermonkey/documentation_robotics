/**
 * #2430: whether the graph's imports tie a use in one file to a definition in another, so a file that
 * only shares a name is not counted as using it.
 */
import { describe, expect, it } from "bun:test";
import { assignsBareName, fileReach, isMember, resolvedToDefinition, type ImportEdge } from "../../../src/analyzers/call-evidence.js";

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

/**
 * The import edges below are what codebase-memory-mcp 0.13.0 gives for each form: the local name for a named, default, namespace or
 * renamed import, and the end of the path (`js`, or `impl` with no extension) for `export ... from`, `require` and a bare import.
 */
describe("fileReach by the imported name (#2714)", () => {
  const IMPL = "src/impl.ts";
  const qn = (file: string, name: string) => `p.${file.replace(/\.[^./]+$/, "").replace(/\//g, ".").replace(/\.index$/, "")}.${name}`;
  const DEFINED: Array<[string, string]> = ["load", "save", "main", "hidden", "Store", "Store.put"].map((n) => [IMPL, qn(IMPL, n)]);
  const tie = (edges: ImportEdge[], defined: Array<[string, string]> = []) => {
    const all = [...DEFINED, ...defined];
    const files = [...new Set([...edges.flatMap(([from, to]) => [from, to]), ...all.map(([f]) => f)])];
    const reaches = fileReach(edges, files, { project: "p", symbols: all });
    return (user: string, name: string, definer = IMPL, namedOnly = false) => reaches(user, definer, qn(definer, name), namedOnly);
  };

  it("ties the name a file imports, and not another name of the same file", () => {
    const tied = tie([["src/a.ts", IMPL, "load"]]);
    expect(tied("src/a.ts", "load")).toBe(true);
    // Its own local, another file's, or a declaration with no export: importing `load` says nothing of them.
    expect(tied("src/a.ts", "save")).toBe(false);
    expect(tied("src/a.ts", "hidden")).toBe(false);
    expect(tied("src/other.ts", "load")).toBe(false);
  });

  it("follows a re-export through a file of any name: export from, export *, and an import exported again", () => {
    const tied = tie([
      ["src/store.ts", IMPL, "js"],
      ["src/bare.ts", IMPL, "impl"],
      ["src/two-step.ts", IMPL, "load"],
      ["src/far.ts", "src/store.ts", "js"],
      ["src/a.ts", "src/store.ts", "load"],
      ["src/b.ts", "src/bare.ts", "load"],
      ["src/c.ts", "src/two-step.ts", "load"],
      ["src/d.ts", "src/far.ts", "load"],
    ]);
    for (const user of ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]) {
      expect([user, tied(user, "load")]).toEqual([user, true]);
      expect([user, tied(user, "save")]).toEqual([user, false]);
    }
  });

  it("does not follow past a file that defines the name itself, or one that imports the name for its own use", () => {
    const own = tie([["src/store.ts", IMPL, "js"], ["src/a.ts", "src/store.ts", "load"]], [["src/store.ts", qn("src/store.ts", "load")]]);
    expect(own("src/a.ts", "load")).toBe(false);
    expect(own("src/a.ts", "load", "src/store.ts")).toBe(true);
    // The whole of user.ts is imported; it imports `load` and exports only `run`.
    const using = tie([["src/user.ts", IMPL, "load"], ["src/a.ts", "src/user.ts", "user"]], [["src/user.ts", qn("src/user.ts", "run")]]);
    expect(using("src/a.ts", "load")).toBe(false);
  });

  it("follows index files by name, to any depth and through a folder", () => {
    const tied = tie([
      ["src/a.ts", "src/lib", "load"],
      ["src/lib/index.ts", "src/lib/deep", "deep"],
      ["src/lib/deep/index.ts", IMPL, "load"],
      ["src/lib/deep/index.ts", "src/lib/index.ts", "js"],
    ]);
    expect(tied("src/a.ts", "load")).toBe(true);
    expect(tied("src/a.ts", "save")).toBe(false);
  });

  it("falls back to the file where the graph can't say which name comes in: default, namespace, renamed, require and bare imports", () => {
    const tied = tie([
      ["src/default.ts", IMPL, "start"],
      ["src/namespace.ts", IMPL, "impl"],
      ["src/renamed.ts", IMPL, "fetchIt"],
      ["src/required.js", IMPL, "js"],
      ["src/bare.ts", IMPL, "js"],
      ["src/store.ts", IMPL, "js"],
      ["src/through.ts", "src/store.ts", "persist"],
    ]);
    for (const user of ["src/default.ts", "src/namespace.ts", "src/renamed.ts", "src/required.js", "src/bare.ts", "src/through.ts"]) {
      expect([user, tied(user, "save")]).toEqual([user, true]);
    }
  });

  it("ties the file for an import named like it, which may be its default or the whole module, whether or not the file defines that name", () => {
    const format = "src/format.ts";
    const defined: Array<[string, string]> = [[format, qn(format, "format")], [format, qn(format, "formatDate")]];
    const tied = tie([
      ["src/a.ts", format, "format"],
      ["src/passes.ts", format, "format"],
      ["src/b.ts", "src/passes.ts", "formatDate"],
    ], defined);
    expect(tied("src/a.ts", "format", format)).toBe(true);
    // `import format from "./format"` and `import * as format` read the same as `import { format }`.
    expect(tied("src/a.ts", "formatDate", format)).toBe(true);
    expect(tied("src/b.ts", "formatDate", format)).toBe(true);
  });

  it("follows a namespace a file imports and exports again, by the name it is asked for", () => {
    const external = "src/lib/external.ts";
    const defined: Array<[string, string]> = [[external, qn(external, "parse")]];
    const tied = tie([
      ["src/lib/index.ts", external, "z"],
      ["src/a.ts", "src/lib/index.ts", "z"],
      ["src/plain.ts", external, "z"],
      ["src/plain.ts", IMPL, "other"],
      ["src/b.ts", "src/plain.ts", "z"],
    ], defined);
    expect(tied("src/a.ts", "parse", external)).toBe(true);
    expect(tied("src/b.ts", "parse", external)).toBe(true);
    // What plain.ts imports under another name is for its own use.
    expect(tied("src/b.ts", "load")).toBe(false);
  });

  it("does not follow what each component on the way imports for its own use", () => {
    const [page, button, theme] = ["src/Page.tsx", "src/Button.tsx", "src/theme.ts"];
    const tied = tie([["src/App.tsx", page, "Page"], [page, button, "Button"], [button, theme, "theme"]],
      [[page, qn(page, "Page")], [button, qn(button, "Button")], [button, qn(button, "size")], [theme, qn(theme, "theme")], [theme, qn(theme, "color")]]);
    expect(tied("src/App.tsx", "size", button)).toBe(false);
    expect(tied("src/App.tsx", "color", theme)).toBe(false);
    expect(tied(button, "color", theme)).toBe(true);
  });

  it("does not follow them when each component is a folder with an index file either", () => {
    const [page, button, theme] = ["src/Page/Page.tsx", "src/Button/Button.tsx", "src/theme.ts"];
    const tied = tie([["src/App.tsx", "src/Page", "Page"], ["src/Page/index.ts", page, "Page"], [page, "src/Button", "Button"], ["src/Button/index.ts", button, "Button"], [button, theme, "theme"]],
      [[page, qn(page, "Page")], [button, qn(button, "Button")], [button, qn(button, "size")], [theme, qn(theme, "theme")], [theme, qn(theme, "color")]]);
    expect(tied("src/App.tsx", "size", button)).toBe(false);
    expect(tied("src/App.tsx", "color", theme)).toBe(false);
    expect(tied(page, "Button", button)).toBe(true);
  });

  it("reads through an index file's exports with no extension: another name of a file, and a sibling's name", () => {
    const [index, button, theme, tokens] = ["src/ui/index.ts", "src/ui/Button.tsx", "src/ui/theme.ts", "src/ui/tokens.ts"];
    const tied = tie([["src/a.ts", index, "ButtonProps"], ["src/b.ts", index, "theme"], [index, button, "Button"], [index, theme, "theme"], [index, tokens, "tokens"]],
      [[button, qn(button, "Button")], [button, qn(button, "ButtonProps")], [button, qn(button, "size")], [theme, qn(theme, "useTheme")], [tokens, qn(tokens, "theme")]]);
    expect(tied("src/a.ts", "ButtonProps", button)).toBe(true);
    expect(tied("src/a.ts", "size", button)).toBe(false);
    expect(tied("src/b.ts", "theme", tokens)).toBe(true);
  });

  it("goes to a file directly in an imported folder that has no index file", () => {
    const tied = tie([["src/a.ts", "src/raw", "load"]], [["src/raw/one.ts", qn("src/raw/one.ts", "load")], ["src/raw/deep/two.ts", qn("src/raw/deep/two.ts", "load")]]);
    expect(tied("src/a.ts", "load", "src/raw/one.ts")).toBe(true);
    expect(tied("src/a.ts", "load", "src/raw/deep/two.ts")).toBe(false);
  });

  it("asked for the imported name alone, leaves out an import that may bring any name", () => {
    const other = "src/other.ts";
    const tied = tie([["src/a.ts", other, "save"], ["src/a.ts", IMPL, "impl"], ["src/b.ts", "src/store.ts", "save"], ["src/store.ts", IMPL, "js"]], [[other, qn(other, "save")]]);
    expect(tied("src/a.ts", "save")).toBe(true);
    expect(tied("src/a.ts", "save", IMPL, true)).toBe(false);
    expect(tied("src/b.ts", "save", IMPL, true)).toBe(true);
    const python = fileReach([["app/use.py", "app/money.py", "tax"]], [], { project: "p", symbols: [] });
    expect(python("app/use.py", "app/money.py", "p.app.money.tax", true)).toBe(false);
  });

  it("ties a member by its file or its class's name, and another language by the file", () => {
    const tied = tie([["src/a.ts", IMPL, "load"], ["src/store.ts", IMPL, "js"], ["src/b.ts", "src/store.ts", "Store"], ["src/c.ts", "src/store.ts", "load"]]);
    expect(tied("src/a.ts", "Store.put")).toBe(true);
    expect(tied("src/b.ts", "Store.put")).toBe(true);
    expect(tied("src/c.ts", "Store.put")).toBe(false);
    const python = fileReach([["app/use.py", "app/money.py", "tax"]], [], { project: "p", symbols: [["app/money.py", "p.app.money.tax"], ["app/money.py", "p.app.money.total"]] });
    expect(python("app/use.py", "app/money.py", "p.app.money.total")).toBe(true);
  });

  it("has no tie for what the graph gives no import for: a dynamic import, or a package it doesn't resolve", () => {
    expect(tie([])("src/dynamic.ts", "load")).toBe(false);
  });
});

describe("an assignment to a bare name (#2823)", () => {
  it("is one where the code never names the member on its owner, in a language where a member needs one", () => {
    expect(assignsBareName("app/ranking.py", "def _slowed(c):\n    runs = 3\n    return runs", "runs")).toBe(true);
    expect(assignsBareName("app/ranking.py", "def bump(c):\n    c.runs = 3", "runs")).toBe(false);
    expect(assignsBareName("app/ranking.py", 'def bump(c):\n    setattr(c, "runs", 3)', "runs")).toBe(false);
    expect(assignsBareName("src/a.ts", "const runs = 3; other.runsLeft = runs;", "runs")).toBe(true);
    expect(assignsBareName("src/a.ts", "s?.runs = 3; s.#runs = 1", "runs")).toBe(false);
    expect(assignsBareName("src/a.ts", "s.$el = 3", "$el")).toBe(false);
    expect(assignsBareName("src/a.ts", "x = 3", "a(b")).toBe(true);
    // Java and C# reach their own field by its bare name.
    expect(assignsBareName("src/Pet.java", "runs = 3;", "runs")).toBe(false);
  });

  it("tells a member from a top-level symbol by the qualified name", () => {
    expect(isMember("p", "src/impl.ts", "p.src.impl.Store.put")).toBe(true);
    expect(isMember("p", "src/impl.ts", "p.src.impl.load")).toBe(false);
    expect(isMember("p", "src/lib/index.ts", "p.src.lib.load")).toBe(false);
  });
});
