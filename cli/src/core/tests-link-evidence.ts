/**
 * What the code shows of a planned `tests` link the build has no link for (#2446): the test file the sketch
 * names is read for the case, its helpers in the test folders are followed, and the code graph is asked for a
 * path of calls from what the case calls. Each link says which it is: found, with the path; no path; or a path
 * that can't be followed, as when the test starts the program as another process. Evidence for the agent to
 * read, never a verdict: a call is not yet a check.
 */

import { CALL_PATH_LIMITS } from "../analyzers/call-path.js";
import type { CallPathFinder } from "./changeset-verify.js";
import type { CodeRef, LinkReader, TestCaseReading, TestStep } from "./link-evidence.js";

/**
 * - `refers`: the test case itself names what it tests;
 * - `path`: helpers or calls lead from the case to it (`path` lists them);
 * - `no-path`: the case was read and the code graph asked, and neither shows one;
 * - `not-followed`: the way there can't be followed, or could not be looked for; the reason says why.
 */
export type TestsLinkReading = "refers" | "path" | "no-path" | "not-followed";

export interface TestsLinkEvidence {
  reading: TestsLinkReading;
  /** From the test case to what it tests, as `file#symbol`, when helpers or calls lead there. */
  path?: string[];
  /** The evidence, as a sentence without its last full stop. */
  says: string;
  /** The case named by the title itself, not by a pattern, refers to the target, not only in a hook around it. */
  certain?: true;
}

export interface TestsLink {
  test: CodeRef | null;
  target: CodeRef | null;
  targetId: string;
}

const HOOK = /#(before|after)(Each|All)?$/;
/** How far the graph was read, said with every "no path": a longer way, or one through a name, is not seen. */
const SEARCHED = `looked for ${CALL_PATH_LIMITS.hops} calls and ${CALL_PATH_LIMITS.nodes} symbols deep`;
const PATTERN_ONLY = " (the title only matches as a pattern: check which case is meant)";

type Found = Extract<TestCaseReading, { found: true }>;

export async function readTestsLinks(
  links: readonly TestsLink[],
  reader: LinkReader,
  options: {
    /** Asks the code graph; null when it could not be asked. */
    find?: (pairs: Parameters<CallPathFinder>[0]) => Promise<Array<string[] | null> | null>;
    /** Which of the symbols the code graph has; null when it could not say. */
    placed?: (symbols: CodeRef[]) => Promise<ReadonlySet<string> | null>;
  } = {}
): Promise<TestsLinkEvidence[]> {
  const out: Array<TestsLinkEvidence | undefined> = links.map(({ test, target, targetId }) => {
    if (!test) return { reading: "not-followed", says: "The source of the link names no test case to read" };
    if (!target) return { reading: "not-followed", says: `${targetId} names no symbol in the code, so no path to it can be looked for` };
    return undefined;
  });
  const readings = links.map(({ test, target }, i) => (out[i] ? null : reader.testCase(test!, target)));
  links.forEach((link, i) => {
    const reading = readings[i];
    if (reading) out[i] = fromText(link.test!, link.target!, reading);
  });

  // What the text leaves open is asked of the graph, in one call: many cases of a file start from the same functions.
  const open = links.flatMap((link, i) => (out[i] ? [] : [{ i, test: link.test!, target: link.target!, reading: readings[i] as Found | null }]));
  const starts = ({ test, reading }: (typeof open)[number]): Array<CodeRef & { via: string[]; factory?: Found["factories"][number] }> =>
    reading
      ? [
          ...reading.factories.map((f) => ({ file: f.file, symbol: f.name, via: f.via, factory: f })),
          ...reading.calls.filter((c) => !reading.factories.some((f) => f.file === c.file && f.name === c.symbol)),
        ]
      : [{ ...test, via: [] }];
  const label = (at: CodeRef) => `${at.file}#${at.symbol}`;
  const pairs = new Map<string, { from: CodeRef; to: CodeRef }>();
  for (const link of open) {
    for (const from of starts(link)) {
      pairs.set(`${label(from)} ${label(link.target)}`, { from: { file: from.file, symbol: from.symbol }, to: { file: link.target.file, symbol: link.target.symbol } });
    }
  }
  const asked = pairs.size > 0 && options.find ? await options.find([...pairs.values()]) : null;
  const paths = new Map([...pairs.keys()].map((key, n) => [key, asked?.[n] ?? null]));
  const placed = asked && options.placed ? await options.placed([...new Map(open.flatMap((o) => [o.target, ...starts(o)]).map(({ file, symbol }) => [`${file}#${symbol}`, { file, symbol }])).values()]) : null;

  for (const link of open) {
    const { i, test, target, reading } = link;
    const unsure = reading && !reading.exact ? PATTERN_ONLY : "";
    const at = starts(link)
      .map((from) => ({ from, path: paths.get(`${label(from)} ${label(target)}`) }))
      .find(({ path }) => path && path.length > 1);
    if (at) {
      const path = [...new Set([label(test), ...at.from.via, ...at.path!])];
      out[i] = at.from.factory
        ? { reading: "path", path, says: factoryText(test, at.from.factory, `calls join ${at.from.symbol} to it: ${at.path!.join(" -> ")}`, unsure) }
        : { reading: "path", path, says: `Calls join the test case to ${target.symbol}${unsure}: ${path.join(" -> ")}. Read the test to confirm that it checks it` };
      continue;
    }
    const beside = reading?.factories.find((f) => f.file === target.file);
    if (beside) {
      out[i] = { reading: "not-followed", says: factoryText(test, beside, `${beside.name} is declared in ${target.file}, where ${target.symbol} is`, unsure) };
    } else if (reading?.runs) {
      const { call, file } = reading.runs;
      out[i] = { reading: "not-followed", says: `The test case starts another process (${call} in ${file}), and calls are not followed into one: read what it runs for ${target.symbol}` };
    } else if (!asked && pairs.size > 0) {
      out[i] = { reading: "not-followed", says: `Nothing in the test case refers to ${target.symbol}, and the code graph was not asked for a path of calls: read the test` };
    } else if (!reading) {
      out[i] = { reading: "not-followed", says: `${test.file} is read by the code graph only, which shows no path of calls to ${target.symbol} (${SEARCHED}): read the test` };
    } else if (asked && !placed) {
      out[i] = { reading: "not-followed", says: `The code graph shows no path of calls to ${target.symbol}, and could not say whether it has the code as it is now: read the test` };
    } else if (placed && !placed.has(label(target))) {
      out[i] = { reading: "not-followed", says: `The code graph has no ${target.symbol} in ${target.file}, so no path to it could be looked for (codebase_index brings the graph up to date)` };
    } else if (placed && starts(link).some((from) => !placed.has(label(from)))) {
      const lacking = starts(link).filter((from) => !placed.has(label(from)));
      out[i] = {
        reading: "not-followed",
        says: `The code graph has no ${lacking.slice(0, 3).map(label).join(", ")}${lacking.length > 3 ? ` and ${lacking.length - 3} more` : ""}, which the test case leads to, and shows no path of calls to ${target.symbol} from the rest${reading.callsLeft ? `; ${reading.callsLeft} more were not asked` : ""}${unsure}: read the test`,
      };
    } else if (reading.callsLeft) {
      out[i] = {
        reading: "not-followed",
        says: `The test case leads to ${reading.calls.length + reading.callsLeft} of the project's functions, and the code graph shows no path of calls to ${target.symbol} from the first ${reading.calls.length} (${SEARCHED}); the others were not asked${unsure}: read the test`,
      };
    } else {
      out[i] = {
        reading: "no-path",
        says: reading.calls.length
          ? `Nothing in the test case refers to ${target.symbol}, and the code graph shows no path of calls to it from what the case calls (${SEARCHED})${unsure}: read the test for how it gets there, such as a tool or route called by its name`
          : `The test case names none of the project's code outside its tests${unsure}: read the test for how it reaches ${target.symbol}`,
      };
    }
  }
  return out as TestsLinkEvidence[];
}

/** What the test file alone settles, or undefined. */
function fromText(test: CodeRef, target: CodeRef, reading: TestCaseReading): TestsLinkEvidence | undefined {
  if (!reading.found) {
    return { reading: "not-followed", says: `${test.file} has no test case titled "${test.symbol}" (renamed, removed or titled at run time): read the file` };
  }
  const unsure = reading.exact ? "" : PATTERN_ONLY;
  const ends = (via: string[]) => [`${test.file}#${test.symbol}`, ...via, `${target.file}#${target.symbol}`];
  const { refers } = reading;
  if (refers) {
    const certain = reading.exact && !(refers.via[0] && HOOK.test(refers.via[0])) ? { certain: true as const } : {};
    const at = `${target.symbol}${throughText(refers)} (${refers.file}:${refers.line})`;
    const says = `The test case refers to ${at}${unsure}: read the test to confirm the link`;
    return refers.via.length ? { reading: "path", path: ends(refers.via), says, ...certain } : { reading: "refers", says, ...certain };
  }
  const factory = reading.factories.find((f) => f.refersToTarget);
  if (!factory) return undefined;
  return { reading: "path", path: ends([...factory.via, `${factory.file}#${factory.name}`]), says: factoryText(test, factory, `${factory.name} refers to ${target.symbol}`, unsure) };
}

const throughText = ({ via }: Pick<TestStep, "via">) => (via.length ? ` through ${via.map((v) => v.split("#").pop()).join(", ")}` : "");

/** A call to what a factory returns: the graph shows the call to the factory only. */
function factoryText(test: CodeRef, factory: Found["factories"][number], why: string, unsure: string): string {
  return `The test calls what ${factory.name} returns (${factory.at ?? test.file}:${factory.line}), which the code graph does not follow, and ${why}${unsure}: read the test for the call`;
}
