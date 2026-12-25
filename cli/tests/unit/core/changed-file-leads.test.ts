import { describe, it, expect } from "bun:test";
import { placeChangedFileLeads } from "../../../src/core/changed-file-leads.js";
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
