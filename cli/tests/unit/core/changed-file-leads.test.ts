import { describe, it, expect } from "bun:test";
import { placeChangedFileLeads, placeUnreferencedFiles } from "../../../src/core/changed-file-leads.js";
import { symbolsNamed, type SymbolLines } from "../../../src/analyzers/call-path.js";
import type { LineRanges } from "../../../src/analyzers/code-changes.js";

const sym = (qualifiedName: string, name: string, start: number | null, end: number | null): SymbolLines => ({ qualifiedName, name, start, end });

describe("placeChangedFileLeads (#2605)", () => {
  const changed = new Set(["a.ts", "new.ts"]);
  const hunks = new Map<string, LineRanges>([
    ["a.ts", [[12, 12]]],
    ["new.ts", "all"],
  ]);
  const lines = new Map([["a.ts", [sym("p.a.big", "big", 1, 10), sym("p.a.small", "small", 11, 20), sym("p.a.Svc.run", "run", 21, 30)]]]);

  it("reads each element by its own symbol: changed first, unplaced next, unchanged last, then by id", () => {
    const leads = placeChangedFileLeads(
      [
        { id: "x.big", locations: [{ file: "a.ts", symbol: "big" }] },
        { id: "x.small", locations: [{ file: "a.ts", symbol: "small" }] },
        { id: "x.module", locations: [{ file: "a.ts" }] },
        { id: "x.gone", locations: [{ file: "a.ts", symbol: "vanished" }] },
        { id: "x.fresh", locations: [{ file: "new.ts", symbol: "anything" }] },
        { id: "x.elsewhere", locations: [{ file: "untouched.ts", symbol: "f" }] },
      ],
      changed,
      hunks,
      lines
    );
    expect(leads.map((l) => [l.id, l.reading])).toEqual([
      ["x.fresh", "changed"],
      ["x.module", "changed"],
      ["x.small", "changed"],
      ["x.gone", "unplaced"],
      ["x.big", "unchanged"],
    ]);
    expect(leads.find((l) => l.id === "x.small")).toEqual({ id: "x.small", files: ["a.ts"], reading: "changed", symbols: ["small"] });
  });

  it("keeps the strongest reading across an element's locations, and a symbol with no lines is unplaced, never unchanged", () => {
    const leads = placeChangedFileLeads(
      [
        { id: "x.two", locations: [{ file: "a.ts", symbol: "big" }, { file: "a.ts", symbol: "small" }] },
        { id: "x.nolines", locations: [{ file: "a.ts", symbol: "big" }] },
      ],
      changed,
      hunks,
      new Map([["a.ts", [sym("p.a.big", "big", null, null), sym("p.a.small", "small", 11, 20)]]])
    );
    expect(leads.map((l) => [l.id, l.reading])).toEqual([["x.two", "changed"], ["x.nolines", "unplaced"]]);
  });

  it("leaves a symbol unplaced when the lines or the diff are missing", () => {
    const candidates = [{ id: "x.big", locations: [{ file: "a.ts", symbol: "big" }] }];
    expect(placeChangedFileLeads(candidates, changed, hunks, undefined)[0].reading).toBe("unplaced");
    expect(placeChangedFileLeads(candidates, changed, undefined, lines)[0].reading).toBe("unplaced");
  });

  it("counts a deletion after a symbol's last line as the container's change, not the symbol's", () => {
    const after = new Map<string, LineRanges>([["a.ts", [[10, 10, true]]]]);
    expect(placeChangedFileLeads([{ id: "x.big", locations: [{ file: "a.ts", symbol: "big" }] }], changed, after, lines)[0].reading).toBe("unchanged");
  });
});

describe("placeUnreferencedFiles (#2613)", () => {
  it("reads a file added whole as new, an edited one as changed with its lines, and lists new first, then by path", () => {
    const hunks = new Map<string, LineRanges>([
      ["docs/a.md", [[1, 3], [10, 10]]],
      ["src/fresh.ts", "all"],
      ["CHANGELOG.md", [[5, 5, true]]],
    ]);
    // git says logo.png existed at the base, so it changed, though it has no lines (a binary)
    const added = (file: string) => file !== "logo.png" && file !== "docs/a.md" && file !== "CHANGELOG.md" ? undefined : false;
    expect(placeUnreferencedFiles(["docs/a.md", "src/fresh.ts", "CHANGELOG.md", "logo.png"], hunks, added)).toEqual([
      { file: "src/fresh.ts", reading: "new" },
      { file: "CHANGELOG.md", reading: "changed", lines: 0 },
      { file: "docs/a.md", reading: "changed", lines: 4 },
      { file: "logo.png", reading: "changed" },
    ]);
  });

  it("reads a new document or data file as new though git places no lines for it, and an existing one as changed without a count", () => {
    const addedInRange = (file: string) => file === "docs/new.md" || file === "config/new.json";
    expect(placeUnreferencedFiles(["docs/old.md", "docs/new.md", "config/new.json"], new Map(), addedInRange)).toEqual([
      { file: "config/new.json", reading: "new" },
      { file: "docs/new.md", reading: "new" },
      { file: "docs/old.md", reading: "changed" },
    ]);
  });

  it("reads a file git can say nothing about as unplaced, never as changed by default", () => {
    expect(placeUnreferencedFiles(["b.ts", "a.ts"], undefined)).toEqual([
      { file: "a.ts", reading: "unplaced" },
      { file: "b.ts", reading: "unplaced" },
    ]);
    // Git's lines still say a file existed at the base even when its base can't be read
    expect(placeUnreferencedFiles(["c.ts"], new Map<string, LineRanges>([["c.ts", [[2, 3]]]]), () => undefined)).toEqual([{ file: "c.ts", reading: "changed", lines: 2 }]);
  });
});

describe("symbolsNamed", () => {
  const symbols = [sym("p.a.Foo.run", "run", 1, 5), sym("p.a.Bar.run", "run", 6, 9), sym("p.a.helper", "helper", 10, 12)];
  it("matches the last word of the symbol and narrows by the whole symbol when several share it", () => {
    expect(symbolsNamed(symbols, "helper").map((s) => s.qualifiedName)).toEqual(["p.a.helper"]);
    expect(symbolsNamed(symbols, "Foo.run").map((s) => s.qualifiedName)).toEqual(["p.a.Foo.run"]);
    expect(symbolsNamed(symbols, "Bar#run").map((s) => s.qualifiedName)).toEqual(["p.a.Bar.run"]);
    expect(symbolsNamed(symbols, "Baz.run")).toHaveLength(2);
    expect(symbolsNamed(symbols, "nothing")).toEqual([]);
  });
});

describe("placeChangedFileLeads for a test-case sketch (#2607)", () => {
  const file = "tests/a.test.ts";
  const hunks = new Map<string, LineRanges>([[file, [[12, 12]]]]);
  // The test reader's lines for the file's cases, beside the graph's own symbols.
  const lines = new Map([
    [file, [sym("p.a.helper", "helper", 1, 4), sym("m::Suite > touched", "Suite > touched", 10, 14), sym("m::Suite > left alone", "Suite > left alone", 15, 20), sym("m::v1.2 > dotted", "v1.2 > dotted", 21, 25)]],
  ]);
  const sketch = (id: string, symbol: string) => ({ id, locations: [{ file, symbol }] });

  it("reads a sketch by its test's lines: changed when the range touched the test, unchanged when it left it alone", () => {
    const leads = placeChangedFileLeads([sketch("t.touched", "Suite > touched"), sketch("t.alone", "Suite > left alone"), sketch("t.dotted", "v1.2 > dotted")], new Set([file]), hunks, lines);
    expect(leads.map((l) => [l.id, l.reading])).toEqual([["t.touched", "changed"], ["t.alone", "unchanged"], ["t.dotted", "unchanged"]]);
    expect(leads[0].symbols).toEqual(["Suite > touched"]);
  });

  it("leaves a sketch the reader can't find unplaced, never unchanged", () => {
    const leads = placeChangedFileLeads([sketch("t.gone", "Suite > renamed away")], new Set([file]), hunks, lines);
    expect(leads.map((l) => [l.id, l.reading])).toEqual([["t.gone", "unplaced"]]);
  });
});

describe("symbolsNamed for a whole name (#2607)", () => {
  it("takes the symbol whose name is the whole symbol before splitting it on dots and slashes", () => {
    const symbols = [sym("m::api/v1.x", "api/v1.x", 1, 2), sym("p.x", "x", 3, 4)];
    expect(symbolsNamed(symbols, "api/v1.x").map((s) => s.qualifiedName)).toEqual(["m::api/v1.x"]);
    expect(symbolsNamed(symbols, "Svc.x").map((s) => s.qualifiedName)).toEqual(["p.x"]);
  });

  it("keeps both a helper and a test of the same name, so a change to either is not hidden", () => {
    const symbols = [sym("p.parse", "parse", 1, 5), sym("m::parse", "parse", 10, 12)];
    expect(symbolsNamed(symbols, "parse").map((s) => s.qualifiedName)).toEqual(["p.parse", "m::parse"]);
  });
});
