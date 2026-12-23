/**
 * The tools that can't yet keep the tool contract (#2460), each with the open issue that brings it
 * in line (0.24.0, under #2462 vocabulary, #2463 lists, #2464 hints). The release needs it empty.
 *
 * A key is `<check> <tool>`: `names <tool>` (an argument not built from the shared fragment, or a
 * synonym it doesn't read), `lists <tool>` (a list or sections value that doesn't answer empty),
 * `hints <tool>` (an answer of the tool carries a call its named tool refuses, on the small
 * fixtures of tool-contract.test.ts) or `hints <tool> (large fixture)` (the same, on the answers
 * tool-size-budget.test.ts weighs). An entry whose tool passes fails the test, so the list only shrinks.
 */
const VERBOSE = 'verbose is a detail level (detail: "full"), but the tool takes no shared detail argument';

export const CONTRACT_GAPS: Record<string, { issue: number; why: string }> = {
  "names model_add": { issue: 2575, why: VERBOSE },
  "names model_update": { issue: 2575, why: VERBOSE },
  "names model_delete": { issue: 2575, why: VERBOSE },
  "names relationship_add": { issue: 2575, why: VERBOSE },
  "names relationship_delete": { issue: 2575, why: VERBOSE },
  "names changeset_adopt_source_references": { issue: 2575, why: VERBOSE },
  "hints project_status": {
    issue: 2576,
    why: "nextStep {tool: \"changeset_create\"} carries no name, which changeset_create requires",
  },
};

/** A failure, named so the allowlist can name it. */
export interface ContractFailure {
  /** The allowlist key: `<check> <tool>`. */
  key: string;
  /** What is wrong: the argument or hint, and why. */
  detail: string;
}

/** The failures the allowlist doesn't name, each as `<key>: <detail>`. */
export function unallowed(failures: ContractFailure[]): string[] {
  return failures.filter((f) => !(f.key in CONTRACT_GAPS)).map((f) => `${f.key}: ${f.detail}`);
}

/** Allowlist keys for `check` (and the large fixture or not) that no failure needs any more. */
export function staleGaps(failures: ContractFailure[], keyPattern: RegExp): string[] {
  const failing = new Set(failures.map((f) => f.key));
  return Object.keys(CONTRACT_GAPS).filter((key) => keyPattern.test(key) && !failing.has(key));
}
