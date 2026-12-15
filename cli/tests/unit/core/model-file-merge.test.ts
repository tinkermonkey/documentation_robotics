/**
 * mergeModelFile (#1937): the three-way merge behind `dr merge-model`, case by case. The real
 * `git merge` runs are in tests/integration/merge-model-driver.test.ts.
 */
import { describe, it, expect } from "bun:test";
import yaml from "yaml";
import { mergeModelFile } from "../../../src/core/model-file-merge.js";

const text = (data: unknown) => yaml.stringify(data, { lineWidth: 0 });

function merged(result: ReturnType<typeof mergeModelFile>) {
  if (!result.merged) throw new Error(`not merged: ${result.reason}`);
  return result;
}

describe("mergeModelFile (#1937)", () => {
  it("keeps our bytes for entries it doesn't change and places theirs by key", () => {
    const base = "a.x:\n  name: A   # a comment\nm.x:\n  name: M\n";
    const ours = "a.x:\n  name: A   # a comment\nm.x:\n  name: M\nn.x:\n  name: N\n";
    const theirs = `${base}b.x:\n  name: B\n`;
    const result = merged(mergeModelFile({ base, ours, theirs, path: "model/05_application/x.yaml" }));
    expect(result.conflicts).toEqual([]);
    expect(result.text).toBe("a.x:\n  name: A   # a comment\nb.x:\n  name: B\nm.x:\n  name: M\nn.x:\n  name: N\n");
  });

  it("is a conflict when one side removed an entry the other changed, with an empty side in the markers", () => {
    const base = text({ "a.x": { name: "A" }, "b.x": { name: "B" } });
    const ours = text({ "b.x": { name: "B" } });
    const theirs = text({ "a.x": { name: "A2" }, "b.x": { name: "B" } });
    const result = merged(mergeModelFile({ base, ours, theirs }));
    expect(result.conflicts).toEqual([{ key: "a.x", fields: [], ours: "removed", theirs: "edited" }]);
    expect(result.text).toBe("<<<<<<< ours\n=======\na.x:\n  name: A2\n>>>>>>> theirs\nb.x:\n  name: B\n");
  });

  it("takes an entry both sides added the same way once, and conflicts on one they added differently", () => {
    const base = text({ "a.x": { name: "A" } });
    const ours = text({ "a.x": { name: "A" }, "b.x": { id: "1", name: "B" }, "c.x": { id: "3" } });
    const theirs = text({ "a.x": { name: "A" }, "b.x": { id: "2", name: "B" }, "c.x": { id: "3" } });
    const result = merged(mergeModelFile({ base, ours, theirs }));
    expect(result.conflicts).toEqual([{ key: "b.x", fields: ["id"], ours: "added", theirs: "added" }]);
    expect(result.text.match(/^c\.x:/gm)?.length).toBe(1);
  });

  it("merges attributes key by key, and takes the later metadata stamps", () => {
    const entry = (attributes: object, updated: string, version: number) => ({
      "a.x": { name: "A", attributes, metadata: { created_at: "c", updated_at: updated, version } },
    });
    const result = merged(
      mergeModelFile({
        base: text(entry({ p: 1, q: 1 }, "2026-01-01", 1)),
        ours: text(entry({ p: 2, q: 1 }, "2026-02-01", 2)),
        theirs: text(entry({ p: 1, q: 1, r: 3 }, "2026-03-01", 2)),
      })
    );
    expect(result.conflicts).toEqual([]);
    expect(yaml.parse(result.text)["a.x"]).toEqual({
      name: "A",
      attributes: { p: 2, q: 1, r: 3 },
      metadata: { created_at: "c", updated_at: "2026-03-01", version: 2 },
    });
  });

  it("merges a file both sides added (an empty base)", () => {
    const result = merged(mergeModelFile({ base: "", ours: text({ "a.x": { name: "A" } }), theirs: text({ "b.x": { name: "B" } }) }));
    expect(Object.keys(yaml.parse(result.text))).toEqual(["a.x", "b.x"]);
  });

  it("keeps CRLF line breaks", () => {
    const crlf = (s: string) => s.replace(/\n/g, "\r\n");
    const base = crlf(text({ "a.x": { name: "A" } }));
    const result = merged(mergeModelFile({ base, ours: base, theirs: crlf(text({ "a.x": { name: "A" }, "b.x": { name: "B" } })) }));
    expect(result.text).toBe("a.x:\r\n  name: A\r\nb.x:\r\n  name: B\r\n");
  });

  it("merges relationship rows by source, predicate and target, sorted, keeping our header", () => {
    const row = (source: string, target: string, extra: object = {}) => ({ source, target, predicate: "uses", ...extra });
    const header = "# my header\n\n";
    const result = merged(
      mergeModelFile({
        base: header + text([row("a", "b"), row("c", "d")]),
        ours: header + text([row("a", "b", { properties: { w: 1 } }), row("c", "d")]),
        theirs: header + text([row("a", "b"), row("b", "c")]),
        path: "documentation-robotics/model/relationships.yaml",
      })
    );
    expect(result.kind).toBe("relationships");
    expect(result.text.startsWith("# my header\n\n- source: a\n")).toBe(true);
    expect(yaml.parse(result.text)).toEqual([row("a", "b", { properties: { w: 1 } }), row("b", "c")]);
  });

  it("does not merge what doesn't read as a model file, and says why", () => {
    expect(mergeModelFile({ base: "a: [", ours: "a: [", theirs: "a: [" })).toMatchObject({ merged: false });
    expect(mergeModelFile({ base: "", ours: "just text", theirs: "" })).toEqual({ merged: false, reason: "not a mapping of entries" });
    const rows = mergeModelFile({ base: "", ours: "- source: a\n", theirs: "", path: "x/relationships.yaml" });
    expect(rows).toEqual({ merged: false, reason: "a row without a source, predicate and target" });
    // Conflict markers left by an earlier merge don't parse either
    const marked = mergeModelFile({ base: "", ours: "<<<<<<< ours\na: 1\n=======\na: 2\n>>>>>>> theirs\n", theirs: "" });
    expect(marked.merged).toBe(false);
  });
});
