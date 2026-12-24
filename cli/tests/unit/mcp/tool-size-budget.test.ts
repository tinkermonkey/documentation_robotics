/**
 * Every dr MCP tool's answer stays within its size budget on a large model (#2461): each registered
 * tool is called against the large fixture (contract/large-fixture.ts) at its default detail, and
 * with detail "compact" where it takes one, and its answer is held to DEFAULT_BUDGET_BYTES or
 * COMPACT_BUDGET_BYTES (contract/size-budget.ts). A call over budget fails unless OVER_BUDGET names
 * it with the issue that fixes it.
 *
 * The same answers are read for hints (#2460, contract/hints.ts): every call an answer names is one
 * its tool accepts, or CONTRACT_GAPS names the answering tool as `hints <tool> (large fixture)`.
 * tool-contract.test.ts checks the rest of the contract on the empty fixture.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { registeredTools } from "../../../src/mcp/tool-registry.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { largeFixture, type LargeFixture } from "./contract/large-fixture.js";
import {
  CONTRACT_CALLS,
  NOT_CALLED,
  callName,
  contractHandlers,
  initFolder,
  parsedArguments,
  takesCompact,
  type CallState
} from "./contract/tool-calls.js";
import {
  COMPACT_BUDGET_BYTES,
  DEFAULT_BUDGET_BYTES,
  OVER_BUDGET,
  answerBytes,
  weigh
} from "./contract/size-budget.js";
import { hintFailures, type HintFailure } from "./contract/hints.js";
import { staleGaps, unallowed } from "./contract/contract-gaps.js";

const SLOW = 300_000;
const tools = new Map(registeredTools().map((tool) => [tool.name, tool]));

interface Measured {
  name: string;
  /** Pages in the answer that say there is more (nextOffset) with no `more` or `next` line to say how to read on. */
  silentPages?: string[];
  bytes: number;
  budget: number;
  error?: string;
  heaviest?: string;
}

/**
 * The paths of pages in a JSON answer that have more to read (a numeric nextOffset) where neither the
 * page's holder nor anything above it carries a `more` or `next` string naming the call with its offset.
 */
function silentPages(text: string): string[] {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return [];
  }
  const found: string[] = [];
  // A line that says how to read on names the call with its offset; a generic `next` step doesn't count.
  const says = (o: Record<string, unknown>) =>
    [o.more, o.next].some(
      (line) => typeof line === "string" && line.includes("offset")
    );
  const walk = (value: unknown, at: string, told: boolean) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value))
      return value.forEach((item, i) => walk(item, `${at}[${i}]`, told));
    const o = value as Record<string, unknown>;
    const here = told || says(o);
    const page = o.page as Record<string, unknown> | undefined;
    if (
      page &&
      typeof page === "object" &&
      typeof page.nextOffset === "number" &&
      !here
    )
      found.push(`${at}.page`);
    for (const [key, child] of Object.entries(o))
      if (key !== "page") walk(child, `${at}.${key}`, here);
  };
  walk(answer, "$", false);
  return found;
}

let fixture: LargeFixture;
let init: Awaited<ReturnType<typeof initFolder>>;
const measured: Measured[] = [];
/** Hints the answers carry that their tool would refuse (#2460: every hint is a call that works). */
const badHints: HintFailure[] = [];

beforeAll(async () => {
  fixture = await largeFixture();
  init = await initFolder();
  const handlers = contractHandlers(fixture);
  const state: CallState = { initRoot: init.dir };
  for (const call of CONTRACT_CALLS) {
    const tool = tools.get(call.tool)!;
    const handler = handlers.get(call.tool)!;
    const args = call.args(fixture, state);
    const compact = takesCompact(tool);
    const runs: Array<[string, Record<string, unknown>, number]> = [
      [
        callName(call),
        args,
        call.pagedToCompact ? COMPACT_BUDGET_BYTES : DEFAULT_BUDGET_BYTES
      ]
    ];
    if (compact && !call.writes && !call.noCompact)
      runs.push([
        `${callName(call)} (compact)`,
        { ...args, [compact]: "compact" },
        COMPACT_BUDGET_BYTES
      ]);
    for (const [name, sent, budget] of runs) {
      clearModelCache();
      let result;
      try {
        result = await handler(parsedArguments(tool, sent));
      } catch (error) {
        measured.push({
          name,
          bytes: 0,
          budget,
          error: String(error).slice(0, 400)
        });
        continue;
      }
      const text = result.content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("");
      badHints.push(...hintFailures(name, text, " (large fixture)"));
      const entry: Measured = {
        name,
        bytes: answerBytes(result as any, fixture.farm.scratch),
        budget
      };
      if (result.isError) entry.error = text.slice(0, 400);
      else {
        if (entry.bytes > budget) entry.heaviest = weigh(text);
        const silent = silentPages(text);
        if (silent.length > 0) entry.silentPages = silent;
      }
      measured.push(entry);
      if (!result.isError && name === callName(call))
        call.after?.(JSON.parse(text), state);
    }
  }
  if (process.env.DR_SIZE_REPORT) {
    for (const m of measured)
      console.log(
        `${m.name.padEnd(48)} ${String(m.bytes).padStart(8)} / ${m.budget}${m.error ? `  ERROR ${m.error}` : ""}${m.heaviest ? `  ${m.heaviest}` : ""}`
      );
  }
}, SLOW);

afterAll(async () => {
  clearModelCache();
  await fixture?.cleanup();
  await init?.cleanup();
});

describe("every tool's answer stays within its size budget on a large fixture model (#2461)", () => {
  it("calls every registered tool, or says why not", () => {
    const called = new Set(CONTRACT_CALLS.map((call) => call.tool));
    const neither = [...tools.keys()].filter(
      (name) => !called.has(name) && !(name in NOT_CALLED)
    );
    expect(neither).toEqual([]);
    expect(
      Object.keys(NOT_CALLED).filter(
        (name) => called.has(name) || !tools.has(name)
      )
    ).toEqual([]);
  });

  it("answers every call without an error", () => {
    expect(
      measured.filter((m) => m.error).map((m) => `${m.name}: ${m.error}`)
    ).toEqual([]);
  });

  it("keeps every answer within its budget, but the ones OVER_BUDGET names", () => {
    const over = measured.filter(
      (m) => !m.error && m.bytes > m.budget && !(m.name in OVER_BUDGET)
    );
    expect(
      over.map(
        (m) => `${m.name}: ${m.bytes} bytes, over ${m.budget} (${m.heaviest})`
      )
    ).toEqual([]);
  });

  it("says how to read on wherever it cuts a list", () => {
    expect(
      measured
        .filter((m) => m.silentPages)
        .map((m) => `${m.name}: ${m.silentPages!.join(", ")}`)
    ).toEqual([]);
  });

  it("gives only hints their tool accepts, on the large fixture (#2460)", () => {
    expect(unallowed(badHints)).toEqual([]);
    expect(staleGaps(badHints, /^hints .* \(large fixture\)$/)).toEqual([]);
  });

  it("lists only calls that are still over budget in OVER_BUDGET", () => {
    const stillOver = new Set(
      measured.filter((m) => m.bytes > m.budget).map((m) => m.name)
    );
    expect(
      Object.keys(OVER_BUDGET).filter((name) => !stillOver.has(name))
    ).toEqual([]);
  });
});
