/**
 * Step A's close (RUNBOOK.md): checks an answer log against its witnesses, with no model or code
 * index. A log that passes has a begin and an end for each question, in order and written when the
 * work happened, one key per item, a known verdict, and a verdict for every witness that fired.
 *
 *   bun log-check.ts --model heimdall [--log data/heimdall/answers.jsonl]
 *
 * Exits 1 when it finds a problem.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { HARNESS_DIR } from "./catalog.js";

export const VERDICTS = [
  "wired",
  "added",
  "expected-absent",
  "not-fired",
  "blind-spot",
  "spec-gap",
  "stale",
  "unsure",
  "not-applicable",
  "outside"
] as const;

/** An item's key: exactly one of these is on a row that carries a verdict. */
const ITEM_KEYS = ["witness", "ledger", "p0", "outside"] as const;

export interface LogLine {
  t?: string;
  q?: string;
  event?: string;
  verdict?: string;
  witness?: string;
  ledger?: string;
  p0?: string;
  outside?: string;
}

/** The part of `witnesses.json` the check reads. */
export interface WitnessFile {
  questions: Array<{
    id: string;
    applies: string;
    witnesses: Array<{ witness: string; kind: string; fired: boolean }>;
  }>;
}

export function parseLog(text: string): { lines: LogLine[]; errors: string[] } {
  const lines: LogLine[] = [];
  const errors: string[] = [];
  text.split("\n").forEach((raw, i) => {
    if (!raw.trim()) return;
    try {
      lines.push(JSON.parse(raw) as LogLine);
    } catch {
      errors.push(`line ${i + 1}: not JSON`);
    }
  });
  return { lines, errors };
}

export function checkLog(lines: LogLine[], witnesses?: WitnessFile): string[] {
  const problems: string[] = [];
  const begin = new Map<string, number>();
  const end = new Map<string, number>();
  const notApplicable = new Set<string>();
  const covered = new Set<string>();
  const withRows = new Set<string>();
  let last = -Infinity;
  lines.forEach((l, i) => {
    const at = `line ${i + 1}`;
    const t = l.t ? Date.parse(l.t) : NaN;
    if (!l.q) problems.push(`${at}: no question key \`q\``);
    if (Number.isNaN(t)) problems.push(`${at}: no valid time \`t\``);
    else {
      if (t < last)
        problems.push(
          `${at}: time goes backwards (log lines are written in order, as the work happens)`
        );
      last = Math.max(last, t);
    }
    const q = l.q ?? "?";
    if (l.event === "begin") {
      if (begin.has(q)) problems.push(`${at}: second begin for ${q}`);
      else begin.set(q, t);
      return;
    }
    if (l.event === "end") {
      if (!begin.has(q)) problems.push(`${at}: end for ${q} with no begin`);
      if (end.has(q)) problems.push(`${at}: second end for ${q}`);
      end.set(q, t);
      return;
    }
    if (!l.verdict) {
      problems.push(`${at}: neither an event nor a verdict`);
      return;
    }
    withRows.add(q);
    if (!(VERDICTS as readonly string[]).includes(l.verdict))
      problems.push(`${at}: unknown verdict "${l.verdict}"`);
    const keys = ITEM_KEYS.filter((k) => l[k] !== undefined);
    if (l.verdict === "not-applicable") {
      if (keys.length)
        problems.push(
          `${at}: not-applicable is a question-level verdict and takes no item key`
        );
      notApplicable.add(q);
      return;
    }
    if (keys.length !== 1)
      problems.push(
        `${at}: needs exactly one of ${ITEM_KEYS.join(", ")} (has ${keys.length})`
      );
    if ((l.verdict === "outside") !== (l.outside !== undefined))
      problems.push(
        `${at}: the verdict \`outside\` and the \`outside\` key go together`
      );
    if (l.witness !== undefined) covered.add(`${q}/${l.witness}`);
  });
  for (const q of withRows) {
    if (!begin.has(q)) problems.push(`${q}: verdicts but no begin line`);
    if (!end.has(q)) problems.push(`${q}: verdicts but no end line`);
    const b = begin.get(q);
    const e = end.get(q);
    if (b !== undefined && e !== undefined && e < b)
      problems.push(`${q}: end is before begin`);
    if (b !== undefined && b === e && !notApplicable.has(q))
      problems.push(
        `${q}: begin and end are the same instant, so the work was logged afterwards, not as it happened`
      );
  }
  if (witnesses) {
    for (const q of witnesses.questions) {
      if (q.applies === "no" || notApplicable.has(q.id)) continue;
      if (!begin.has(q.id))
        problems.push(`${q.id}: applies but has no begin line`);
      for (const w of q.witnesses)
        if (
          w.fired &&
          w.kind !== "code" &&
          !covered.has(`${q.id}/${w.witness}`)
        )
          problems.push(`${q.id}/${w.witness}: fired but has no verdict`);
    }
  }
  return problems;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const argv = process.argv.slice(2);
  const arg = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const model = arg("model");
  const logPath =
    arg("log") ??
    (model
      ? path.join(HARNESS_DIR, "data", model, "answers.jsonl")
      : undefined);
  if (!logPath) {
    console.error(
      "Pass --model <name> (reads data/<name>/answers.jsonl) or --log <file>"
    );
    process.exit(2);
  }
  const witnessPath = model
    ? path.join(HARNESS_DIR, "data", model, "witnesses.json")
    : undefined;
  const { lines, errors } = parseLog(readFileSync(logPath, "utf8"));
  const witnesses =
    witnessPath && existsSync(witnessPath)
      ? (JSON.parse(readFileSync(witnessPath, "utf8")) as WitnessFile)
      : undefined;
  const problems = [...errors, ...checkLog(lines, witnesses)];
  if (!witnesses)
    console.error("No witnesses.json: fired witnesses were not checked.");
  for (const p of problems) console.error(p);
  console.log(`${lines.length} log lines, ${problems.length} problems`);
  process.exit(problems.length ? 1 : 0);
}
