/**
 * The list of every extraction experiment: `experiments/experiments.md`, generated from the registry
 * (`experiments/<id>.json`) and committed with it, so an experiment already run is seen before it is run again.
 * `writeEntry` regenerates it on every registry write; `bun experiment.ts list` regenerates it by hand. For each
 * experiment: its id, source and commit, what it changed, its configuration, whether it is its arm's baseline,
 * an experiment or a test run, its outputs, its cost and its result against the baseline.
 *
 * Dependency-free like the registry, so the CLI's test suite can exercise it. Deterministic: the same registry
 * gives the same file, so a stale list shows in `git diff`.
 */
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { baselineOf, entryDigest, type CorpusBuild, type ExperimentEntry } from "./experiment-registry.js";

/** The list's file name in the registry folder. */
export const LIST_FILE = "experiments.md";

/** A registry file the list could not read, shown as a row of its own rather than dropped. */
export interface UnreadableEntry {
  file: string;
  error: string;
}

/** Every registry file in `dir`, parsed, oldest first, with the ones that don't parse apart. */
export function readForList(dir: string): { entries: ExperimentEntry[]; unreadable: UnreadableEntry[] } {
  if (!existsSync(dir)) return { entries: [], unreadable: [] };
  const entries: ExperimentEntry[] = [];
  const unreadable: UnreadableEntry[] = [];
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    try {
      entries.push(JSON.parse(readFileSync(path.join(dir, f), "utf8")) as ExperimentEntry);
    } catch (e) {
      unreadable.push({ file: f, error: e instanceof Error ? e.message : String(e) });
    }
  }
  entries.sort((a, b) => (a.created ?? "").localeCompare(b.created ?? "") || a.id.localeCompare(b.id));
  return { entries, unreadable };
}

/** An entry's part: a test run, its arm's baseline, an experiment against one, or one whose arm has no baseline yet. */
export function roleOf(entries: ExperimentEntry[], e: ExperimentEntry): { role: "test run" | "baseline" | "experiment" | "no baseline yet"; baseline: string | null } {
  if (e.testRun) return { role: "test run", baseline: null };
  const b = baselineOf(entries, e.configuration, e.cbmVersion);
  if (!b) return { role: "no baseline yet", baseline: null };
  if (b.id === e.id) return { role: "baseline", baseline: null };
  return { role: "experiment", baseline: b.id };
}

/** Why an entry's recorded comparison no longer describes it, or null when it still does. */
export function staleness(entries: ExperimentEntry[], e: ExperimentEntry): string | null {
  const c = e.comparison;
  if (!c) return null;
  const baseline = entries.find((x) => x.id === c.baseline);
  if (!baseline) return `its baseline ${c.baseline} is no longer registered`;
  if (c.baselinePicked === "arm") {
    const now = baselineOf(entries, e.configuration, e.cbmVersion);
    if (now && now.id !== c.baseline) return `the arm's baseline is now ${now.id}`;
  }
  const changed = [...(entryDigest(e) !== c.inputs?.experiment ? ["the experiment"] : []), ...(entryDigest(baseline) !== c.inputs?.baseline ? ["the baseline"] : [])];
  return changed.length ? `${changed.join(" and ")} changed since it was made` : null;
}

const RESULT_TEXT = { improved: "**improved**", worse: "**worse**", "cant-tell": "**can't tell**" } as const;

/** The result column: what the comparison found, or why there is none. */
export function resultOf(entries: ExperimentEntry[], e: ExperimentEntry): string {
  const { role } = roleOf(entries, e);
  if (role === "test run") return "never compared (a test run)";
  const c = e.comparison;
  if (!c) return role === "baseline" ? "the baseline of its arm" : role === "no baseline yet" ? "no baseline to compare with yet" : "not compared yet";
  const stale = staleness(entries, e);
  const by = c.verdict.decidedBy ? `, by ${c.verdict.decidedBy}` : "";
  return `${RESULT_TEXT[c.verdict.result] ?? c.verdict.result} against \`${c.baseline}\`${by} ([report](${c.report.split(path.sep).join("/")}))${stale ? `; **stale**: ${stale}, compare again` : ""}`;
}

/** Where the experiment's code came from: the kind of source, its ref (when it isn't the commit itself) and the commit. */
export function sourceText(e: ExperimentEntry): string {
  const commit = e.source?.commit ?? "";
  // a ref that only abbreviates the commit (`--ref 6fab409`) says nothing the commit does not
  const ref = e.source?.ref && e.source.ref !== commit && !commit.startsWith(e.source.ref) ? e.source.ref : null;
  const where = e.source?.kind === "url" ? e.source.location : ref;
  return `${e.source?.kind ?? "?"}${where ? ` \`${where}\`` : ""} at \`${commit.slice(0, 7)}\``;
}

/** The configuration in a line. */
export function configurationText(e: ExperimentEntry): string {
  const c = e.configuration;
  const suggestions = c.tier0 && c.kindNarrow ? "suggestions on" : !c.tier0 && !c.kindNarrow ? "suggestions off" : `Tier 0 ${c.tier0 ? "on" : "off"}, kind rule ${c.kindNarrow ? "on" : "off"}`;
  return [
    c.backend,
    ...(c.effort ? [`effort ${c.effort}`] : []),
    ...(c.qset ? [`qset ${c.qset}`] : []),
    suggestions,
    `agent ${c.agentModel ?? "unset"}`,
    ...(e.cbmVersion ? [`codebase-memory ${e.cbmVersion}`] : []),
    `${(c.corpora ?? []).join(", ")}`,
    ...(c.limit ? [`limit ${c.limit}`] : []),
  ].join("; ");
}

/** What the experiment produced: its outputs by kind, its builds and judgments. */
export function outputsText(e: ExperimentEntry): string {
  const byKind = new Map<string, number>();
  for (const o of e.outputs ?? []) byKind.set(o.kind, (byKind.get(o.kind) ?? 0) + 1);
  const perCard = Object.keys(e.perCard?.corpora ?? {}).length;
  const builds = (e.endToEnd?.builds ?? []) as CorpusBuild[];
  const judgments = (e.endToEnd?.judgments ?? []) as unknown[];
  const parts = [
    ...(perCard ? [`predictions on ${perCard} corpora`] : []),
    ...[...byKind].filter(([k]) => k !== "predictions").map(([k, n]) => `${n} ${k}`),
    ...(builds.length ? [`${builds.length} build${builds.length > 1 ? "s" : ""} (${builds.map((b) => `${b.corpus} ${b.status}${b.test ? ", test" : ""}`).join("; ")})`] : []),
    ...(judgments.length ? [`${judgments.length} judgment${judgments.length > 1 ? "s" : ""}`] : []),
  ];
  return parts.join("; ") || "none yet";
}

const usd = (x: number) => `$${x.toFixed(2)}`;
const minutes = (ms: number) => `${Math.round(ms / 60000)} min`;

/** What the experiment cost: per card, its builds' Clef and agent time, the judge's. */
export function costText(e: ExperimentEntry): string {
  const parts = [`per card ${usd(Number(e.cost?.perCardUsd ?? 0))}`];
  const builds = (e.endToEnd?.builds ?? []) as CorpusBuild[];
  if (builds.length) {
    const sum = (f: (b: CorpusBuild) => number | null | undefined) => builds.reduce((n, b) => n + (f(b) ?? 0), 0);
    parts.push(`builds: Clef ${usd(sum((b) => b.cost?.clefUsd))}, ${sum((b) => b.cost?.turns)} turns, ${minutes(sum((b) => b.cost?.durationMs))}`);
  }
  const judge = e.cost?.judge as { turns?: number; wallMs?: number } | undefined;
  if (judge) parts.push(`judge: ${judge.turns ?? 0} turns, ${minutes(judge.wallMs ?? 0)}`);
  return parts.join("; ");
}

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n+/g, " ");

/** The list, as markdown. */
export function experimentList(entries: ExperimentEntry[], unreadable: UnreadableEntry[] = []): string {
  const md = [
    "# Extraction experiments",
    "",
    "Generated from the registry (`experiments/<id>.json`) whenever it is written, or by `bun experiment.ts list`; don't edit it by hand. " +
      "Read it before running an experiment: the same commit and configuration is refused a second time, and a different one that changes the same thing is worth knowing about. " +
      "Each experiment is compared with the baseline of its arm (same backend, effort, agent model and corpora, with the suggestions on; `bun compare-experiment.ts <id>`); a test run never is. " +
      "How a result is judged: docs/analyzers/EXTRACTION_EVALUATION.md.",
    "",
    "| Experiment | Part | Status | Source | Configuration | Result |",
    "|---|---|---|---|---|---|",
  ];
  for (const e of entries) {
    const { role, baseline } = roleOf(entries, e);
    const part = role === "experiment" ? `experiment against \`${baseline}\`` : role;
    md.push(`| \`${e.id}\` | ${part} | ${e.status} | ${cell(sourceText(e))} | ${cell(configurationText(e))} | ${cell(resultOf(entries, e))} |`);
  }
  for (const u of unreadable) md.push(`| \`${u.file}\` | unreadable | | | | ${cell(u.error)} |`);
  if (!entries.length && !unreadable.length) md.push("| (none yet) | | | | | |");
  md.push("");
  for (const e of entries) {
    md.push(`## ${e.id}`, "");
    md.push(`- **Changes:** ${e.changes}`);
    md.push(`- **Created:** ${e.created}${e.rerunOf ? `, a rerun of \`${e.rerunOf}\`` : ""}${e.note ? `. Note: ${e.note}` : ""}`);
    md.push(`- **Outputs:** ${outputsText(e)}`);
    md.push(`- **Cost:** ${costText(e)}`);
    const reasons = e.comparison?.verdict?.reasons ?? [];
    if (reasons.length) md.push(`- **Against the baseline:**`, ...reasons.map((r) => `  - ${r}`));
    md.push("");
  }
  return md.join("\n");
}

/** Regenerate `<dir>/experiments.md` from the registry files in `dir` (atomically). */
export function writeExperimentList(dir: string): string {
  const { entries, unreadable } = readForList(dir);
  const file = path.join(dir, LIST_FILE);
  // One temporary file per process: two runs may write the registry at once.
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, experimentList(entries, unreadable));
  renameSync(tmp, file);
  return file;
}
