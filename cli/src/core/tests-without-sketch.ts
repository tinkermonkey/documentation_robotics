/**
 * Test cases a range's test files have that no test case sketch names (#2419): the code gained a test and the
 * model wasn't told. Read by file, the cases the range added apart from the older ones of a file it changed.
 * A sketch may stand for one case, a suite or the whole file, and covers what it stands for. A kept rule that
 * says a file's tests are not modelled silences the file. Leads for the agent: never drift, never missing.
 */

import { JS_SOURCE, parseJsTestCalls, requireTypeScript } from "../analyzers/cards/js-tests.js";
import { callNames, isJsTestFile, TEST_CASE_LABEL } from "../analyzers/cards/test-cases.js";
import { OTHER_TEST_FILE } from "../analyzers/cards/routes.js";
import { codeChangesSince, type CodeChangesResult } from "../analyzers/code-changes.js";
import { wholeFileNoneRules } from "../analyzers/project-rules.js";
import { casesTitled, elementLocations, type MatchableElement } from "./code-matcher.js";
import { readFile } from "node:fs/promises";
import path from "node:path";

export interface TestFileWithoutSketch {
  file: string;
  /** The title paths of the cases the range added, as written. */
  new: string[];
  /** Those of the cases the file had before it. */
  older: string[];
  /** Those of either list titled at run time (`it.each`, a template, a variable): how many cases one stands for, the text doesn't say. */
  atRunTime?: string[];
}

export interface TestsWithoutSketch {
  /** Files with new cases first, then by path. */
  files: TestFileWithoutSketch[];
  /** Changed test files whose cases this can't list (not JavaScript or TypeScript), with how many sketches are sourced to each. */
  notRead: Array<{ file: string; sketches: number }>;
}

type Sketch = MatchableElement & { layer: string; type: string };
export const isSketch = (e: { layer: string; type: string }) => e.layer === "testing" && e.type === "testcasesketch";

export interface TestsWithoutSketchInput {
  root: string;
  changes: Pick<CodeChangesResult, "changed" | "deleted" | "fileAtBase">;
  /** The elements the model, the plan and the as-built record have; only test case sketches count. */
  elements: Iterable<Sketch>;
  /** The kept rule that says a file's test cases are not modelled, if one does. */
  notModelled?: (file: string) => unknown;
}

export async function testsWithoutSketch({ root, changes, elements, notModelled }: TestsWithoutSketchInput): Promise<TestsWithoutSketch> {
  const changed = [...changes.changed].filter((f) => (isJsTestFile(f, undefined) || OTHER_TEST_FILE.test(f)) && !notModelled?.(f)).sort();
  if (changed.length === 0) return { files: [], notRead: [] };
  /** By file: the titles its sketches name; null for a sketch of the whole file. */
  const sketched = new Map<string, Array<string | null>>();
  for (const element of elements) {
    if (!isSketch(element)) continue;
    for (const { file, symbol } of elementLocations(element)) sketched.set(file, [...(sketched.get(file) ?? []), symbol?.trim() || null]);
  }
  const renamedFrom = new Map([...changes.deleted].flatMap(([old, to]) => (to ? [[to, old] as const] : [])));
  const casesOf = (file: string, text: string) => {
    const calls = parseJsTestCalls(requireTypeScript(), file, text);
    return callNames(calls).flatMap((name, i) => (calls[i].kind === "case" ? [{ name, atRunTime: !!calls[i].titledAtRunTime }] : []));
  };

  const files: TestFileWithoutSketch[] = [];
  const notRead: TestsWithoutSketch["notRead"] = [];
  for (const file of changed) {
    const titles = sketched.get(file) ?? [];
    if (titles.includes(null)) continue;
    if (!JS_SOURCE.test(file)) {
      notRead.push({ file, sketches: titles.length });
      continue;
    }
    const text = await readFile(path.join(root, file), "utf-8").catch(() => null);
    if (text === null) continue;
    const cases = casesOf(file, text);
    const named = new Set(titles.flatMap((title) => casesTitled(cases, title!)));
    const lacking = cases.filter((c) => !named.has(c));
    if (lacking.length === 0) continue;
    const before = changes.fileAtBase?.(renamedFrom.get(file) ?? file);
    const had = new Set(before ? casesOf(file, before).map((c) => c.name) : []);
    const names = lacking.map((c) => c.name);
    const atRunTime = lacking.filter((c) => c.atRunTime).map((c) => c.name);
    files.push({ file, new: names.filter((name) => !had.has(name)), older: names.filter((name) => had.has(name)), ...(atRunTime.length ? { atRunTime } : {}) });
  }
  files.sort((a, b) => Number(b.new.length > 0) - Number(a.new.length > 0));
  return { files, notRead };
}

/** The same, over the files changed since a git ref, with the project's kept rules. */
export async function testsWithoutSketchSince(args: { rootPath: string; codebaseRoot: string; since: string; elements: Iterable<Sketch> }): Promise<TestsWithoutSketch> {
  return testsWithoutSketch({
    root: args.codebaseRoot,
    changes: await codeChangesSince(args.codebaseRoot, args.since),
    elements: args.elements,
    notModelled: await testsNotModelled(args.rootPath),
  });
}

/** The kept rule that decides a file's test cases are no elements, if one does. */
export const testsNotModelled = (rootPath: string) => wholeFileNoneRules(rootPath, "", TEST_CASE_LABEL);

export const caseCount = (files: readonly TestFileWithoutSketch[], which: "new" | "older" | "atRunTime") => files.reduce((n, f) => n + (f[which]?.length ?? 0), 0);

/** `file (3 new, 12 older; 1 of them titled at run time)`. */
export function testFileText(f: TestFileWithoutSketch): string {
  const older = f.older.length ? `, ${f.older.length} older` : "";
  return `${f.file} (${f.new.length} new${older}${f.atRunTime?.length ? `; ${f.atRunTime.length} of them titled at run time` : ""})`;
}

/** How to answer for the cases: sketch them, or say once that the file's tests are not modelled. */
export const SKETCH_OR_SILENCE =
  "Add a sketch for each that matters (codebase_extract with since suggests one per case; model_add), or keep a rule that a file's tests are not modelled: " +
  'codebase_extract {since, decide: [{where: {files: "<file>", label: "TestCase"}, as: "none", reason: "...", keep: true}]}';
