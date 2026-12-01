/**
 * The layer descriptions (what `spec_type` shows an agent) say how to link elements. A predicate
 * they name that the catalog doesn't have sends an agent to a refused link (#1328: `influences`
 * for `influence`, `delivers-value` for `delivers`). This checks the names the prose commits to.
 */
import { describe, test, expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const specDir = path.resolve(__dirname, "..", "..", "..", "..", "spec");
const predicates = new Set(
  Object.keys(JSON.parse(fs.readFileSync(path.join(specDir, "dist", "base.json"), "utf-8")).predicates)
);

/**
 * Names in `text` that read as a predicate and aren't one: a backticked word, a parenthesised
 * hyphenated word, or a hyphenated word that begins with a predicate (or its plural), like
 * `delivers-value`. Plain verbs in a sentence are not checked: "drivers influence goals" is English.
 */
export function unknownPredicateNames(text: string, known: Set<string>): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/`([a-z][a-z-]*)`/g)) if (!known.has(m[1])) found.add(m[1]);
  for (const m of text.matchAll(/\(([a-z]+(?:-[a-z]+)+)\)/g)) if (!known.has(m[1])) found.add(m[1]);
  for (const m of text.matchAll(/\b([a-z]+(?:-[a-z]+)+)\b/g)) {
    const word = m[1];
    if (known.has(word)) continue;
    const head = word.split("-")[0];
    if (known.has(head) || known.has(head.replace(/(es|s)$/, "")) || known.has(`${head}s`)) found.add(word);
  }
  return [...found].sort();
}

describe("layer descriptions name only catalog predicates", () => {
  const layerFiles = fs.readdirSync(path.join(specDir, "layers")).filter((f) => f.endsWith(".layer.json"));

  test("there are layers and predicates to check", () => {
    expect(layerFiles.length).toBe(13);
    expect(predicates.size).toBeGreaterThan(0);
  });

  for (const file of layerFiles) {
    test(file, () => {
      const layer = JSON.parse(fs.readFileSync(path.join(specDir, "layers", file), "utf-8"));
      expect(unknownPredicateNames(String(layer.description ?? ""), predicates)).toEqual([]);
    });
  }

  test("the check catches the names #1328 found", () => {
    const prose = "Drivers `influences` goals, and services `delivers-value` to personas (assigned-to) (made-up-name).";
    expect(unknownPredicateNames(prose, predicates)).toEqual(["delivers-value", "influences", "made-up-name"]);
  });
});
