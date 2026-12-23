/**
 * The size budgets every dr MCP answer is held to (#2461), in one place, and the tools that can't
 * keep to them yet.
 *
 * - A default answer fits one tool result: 40 KB, the target changeset_brief's sections
 *   (SECTIONS_TARGET_BYTES) and codebase_verify (VERIFY_SIZE_TARGET) page to.
 * - A compact answer (detail: "compact") is smaller: 15 KB (0.24.0 decision, "Compact by default").
 *
 * The release needs OVER_BUDGET empty.
 */
import { SECTIONS_TARGET_BYTES } from "../../../../src/core/changeset-brief-compact.js";

/** Bytes a default answer may weigh. */
export const DEFAULT_BUDGET_BYTES = SECTIONS_TARGET_BYTES;
/** Bytes a compact answer may weigh. */
export const COMPACT_BUDGET_BYTES = 15 * 1024;

/**
 * Calls whose answer is over its budget on the large fixture, each with the issue that brings it
 * under (0.24.0, under #2465). A call is named as the contract test names it: `<tool>`,
 * `<tool> <label>`, and ` (compact)` after either for the detail: "compact" call. An entry whose
 * call comes in under budget fails the test, so the list only shrinks.
 */
export const OVER_BUDGET: Record<string, { issue: number; why: string }> = {
  // 1.8 MB: the whole markdown export is in the answer.
  model_export: {
    issue: 2539,
    why: "returns the export inline, not as a file or pages"
  },
  // 54 KB: inOtherCheckouts and changesets list all 120 sibling plans, though two pairs overlap.
  changeset_overlaps: {
    issue: 2540,
    why: "lists every sibling plan whole by default"
  },
  // 40 KB: sections pages aim at SECTIONS_TARGET_BYTES whatever the detail.
  "changeset_brief changes (compact)": {
    issue: 2541,
    why: "compact sections are sized to 40 KB"
  },
  // 18 KB: pages aim at VERIFY_RESULT_TARGET (40 KB).
  "changeset_verify (compact)": {
    issue: 2541,
    why: "compact answer is sized to 40 KB"
  },
  // 29 KB: the undecided cards of a 20-file range, listed whole.
  "codebase_extract view (compact)": {
    issue: 2542,
    why: "lists the undecided cards whole"
  },
  // 22 KB: 150 entries a page, by count.
  "model_list (compact)": {
    issue: 2543,
    why: "the compact page is a count, not a size"
  }
};

/** What a path under the fixture's temp folder counts as when an answer is weighed. */
export const SCRATCH_STAND_IN = "/tmp/dr-central-farm-XXXXXX";

/**
 * The size of a tool answer's text, in UTF-8 bytes (what the client receives). Answers name paths
 * under the fixture's temp folder, whose length differs by machine; with `scratch` given, each
 * occurrence counts as a fixed-length stand-in, so a size is the same wherever the test runs.
 */
export function answerBytes(
  result: { content: Array<{ type: string; text?: string }> },
  scratch?: string
): number {
  return result.content.reduce((sum, part) => {
    if (part.type !== "text") return sum;
    let text = part.text ?? "";
    if (scratch) text = text.split(scratch).join(SCRATCH_STAND_IN);
    return sum + Buffer.byteLength(text, "utf-8");
  }, 0);
}

/** The top-level keys of a JSON answer that weigh most, largest first: what a failure prints. */
export function weigh(text: string): string {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return "(not JSON)";
  }
  if (!answer || typeof answer !== "object") return "(not an object)";
  return Object.entries(answer as Record<string, unknown>)
    .map(
      ([key, value]) =>
        [key, Buffer.byteLength(JSON.stringify(value) ?? "", "utf-8")] as const
    )
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([key, n]) => `${key}=${n}`)
    .join(" ");
}
