/**
 * An agent given DR's suggestions against the same agent given none (#1593). No model calls.
 *
 *   bun arms-report.ts --a claude-haiku@haiku-with-suggestions-51bc0a4-2a5bcf \
 *     --b claude-haiku@haiku-without-suggestions-51bc0a4-2d49cc [--corpus a,b,...] [--out file]
 *
 * A is the run with the suggestions (Tier 0 rules and the kind rule's note), B the run without. Per
 * scope (the held-out corpora pooled, every corpus pooled, each corpus alone) and per pool of cards:
 *
 * - all cards; the cards the model answered in A (a Tier 0 rule did not decide them, so A and B are
 *   one model with and without the notes), and of those the ones a narrowing rule sent candidates for; the cards A's Tier 0 rule decided with no model
 *   call (A is a rule, B the model);
 * - layer and end-to-end type accuracy against gold, paired, with the exact McNemar test on the cards
 *   one run gets right and the other wrong (as compare.ts); a failed call counts as wrong;
 * - how each run uses `none`; calibration of each run's self-reported confidence (Brier score, expected
 *   calibration error and a reliability table) on the cards the model answered in A; and cost and time.
 *
 * Which corpora are held out is each corpus's `meta.json` (lib/corpora.ts). Writes
 * data/arms@<b>-vs-<a>.md (--out), and prints the report. Pure functions: lib/arms.ts.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { wilson } from "../../src/analyzers/classifier/bands.js";
import {
  accuracyOf,
  noneUse,
  runCalibration,
  spendOf,
  splitOf,
  type ArmCard,
  type Calibration,
  type Paired
} from "./lib/arms.js";
import { goldOf, loadRun } from "./lib/bands.js";
import { loadCorpora } from "./lib/corpora.js";
import { harnessDir } from "./lib/env.js";
import { flagStr, parseFlags } from "./lib/io.js";
import type { Prediction } from "./lib/types.js";

const pct = (k: number, n: number) =>
  n ? `${((100 * k) / n).toFixed(1)}%` : "n/a";
const ci = (k: number, n: number) => {
  const w = wilson(k, n);
  return w
    ? `${pct(k, n)} (${(100 * w.lo).toFixed(1)}-${(100 * w.hi).toFixed(1)})`
    : "n/a";
};
const usd = (x: number) => `$${x.toFixed(4)}`;
const sec = (ms: number | null) =>
  ms === null ? "n/a" : `${(ms / 1000).toFixed(2)} s`;
const num = (x: number | null, d = 3) => (x === null ? "n/a" : x.toFixed(d));
const pText = (p: number) => (p < 0.001 ? "< 0.001" : p.toFixed(3));

function load(corpus: string, a: string, b: string): ArmCard[] {
  const ra = loadRun(corpus, a);
  const rb = loadRun(corpus, b);
  if (!ra) throw new Error(`${corpus}: no pred-${a}.jsonl`);
  if (!rb) throw new Error(`${corpus}: no pred-${b}.jsonl`);
  const last = (preds: Prediction[]) =>
    new Map(preds.map((p) => [p.card_id, p])); // a resumed run's later row replaces the earlier
  const pa = last(ra);
  const pb = last(rb);
  return [...goldOf(corpus).values()].map((gold) => ({
    corpus,
    gold,
    a: pa.get(gold.card_id),
    b: pb.get(gold.card_id)
  }));
}

function accuracyRow(name: string, cards: ArmCard[]): string {
  const acc = accuracyOf(cards);
  const cell = (p: Paired, side: "a" | "b") => ci(p[side], p.cards);
  return [
    `| ${name} | ${cards.length} | ${cell(acc.layer, "a")} | ${cell(acc.layer, "b")} | ${acc.layer.lost} / ${acc.layer.gained} | ${pText(acc.layer.p)} | ${cell(acc.type, "a")} | ${cell(acc.type, "b")} | ${acc.type.lost} / ${acc.type.gained} | ${pText(acc.type.p)} |`
  ].join("");
}

const ACCURACY_HEAD = [
  "| Pool | Cards | Layer, with | Layer, without | Layer: without lost / gained | p | Type, with | Type, without | Type: without lost / gained | p |",
  "|---|---|---|---|---|---|---|---|---|---|"
];

function calibrationRows(name: string, c: Calibration): string[] {
  const head = `| ${name} | ${c.n} | ${num(c.brier)} | ${num(c.ece)} |`;
  return [head];
}

function reliability(c: Calibration): string {
  return c.bins
    .filter((b) => b.n > 0)
    .map(
      (b) =>
        `${b.lo.toFixed(1)}-${b.hi.toFixed(1)}: ${b.n} cards, said ${(100 * b.meanConfidence).toFixed(0)}%, right ${(100 * b.accuracy).toFixed(0)}%`
    )
    .join("; ");
}

function scopeSection(title: string, cards: ArmCard[]): string[] {
  const split = splitOf(cards);
  const md: string[] = [`### ${title}`, ""];
  md.push(...ACCURACY_HEAD);
  md.push(accuracyRow("all cards", split.all));
  md.push(accuracyRow("answered by the model in both runs", split.modelAsked));
  md.push(
    accuracyRow(
      "  of those, a narrowing rule sent its candidates",
      split.narrowed
    )
  );
  md.push(
    accuracyRow(
      "  of those, no narrowing rule (at most the kind note)",
      split.unnarrowed
    )
  );
  md.push(
    accuracyRow("decided by a Tier 0 rule in the with run", split.ruleDecided)
  );
  md.push("");

  // None use, on the cards the model answered in A.
  const row = (
    who: string,
    pool: ArmCard[],
    pick: (c: ArmCard) => Prediction | undefined
  ) => {
    const n = noneUse(pool, pick);
    return `| ${who} | ${n.goldNone} | ${n.placedAsElement} | ${n.saidNone} | ${n.saidNoneRight} |`;
  };
  md.push(
    "| Run, on the cards the model answered | Gold `none` | Of those, placed as an element | Answers `none` | Of those, gold `none` |",
    "|---|---|---|---|---|"
  );
  md.push(
    row("with suggestions", split.modelAsked, (c) => c.a),
    row("without suggestions", split.modelAsked, (c) => c.b)
  );
  md.push(
    row("with: Tier 0 rule", split.ruleDecided, (c) => c.a),
    row("without: the model on the same cards", split.ruleDecided, (c) => c.b)
  );
  md.push("");

  // Calibration on the cards the model answered in A: the same cards for both runs.
  const pool = split.modelAsked.map((c) => ({ gold: c.gold, a: c.a, b: c.b }));
  const ca = runCalibration(pool.map((r) => ({ p: r.a, gold: r.gold })));
  const cb = runCalibration(pool.map((r) => ({ p: r.b, gold: r.gold })));
  md.push(
    "| Calibration (cards the model answered) | Cards | Brier (lower is better) | Expected calibration error |",
    "|---|---|---|---|"
  );
  md.push(
    ...calibrationRows("layer, with", ca.layer),
    ...calibrationRows("layer, without", cb.layer)
  );
  md.push(
    ...calibrationRows("type, with", ca.type),
    ...calibrationRows("type, without", cb.type),
    ""
  );
  md.push(`- Type reliability, with: ${reliability(ca.type) || "n/a"}`);
  md.push(`- Type reliability, without: ${reliability(cb.type) || "n/a"}`, "");

  // Cost and time.
  const sa = spendOf(split.all.map((c) => c.a));
  const sb = spendOf(split.all.map((c) => c.b));
  const ma = spendOf(split.modelAsked.map((c) => c.a));
  const mb = spendOf(split.modelAsked.map((c) => c.b));
  md.push(
    "| Cost and time | Model calls | Failed | Spend | Mean latency | Median latency |",
    "|---|---|---|---|---|---|"
  );
  const spendRow = (name: string, s: ReturnType<typeof spendOf>) =>
    `| ${name} | ${s.modelCalls} | ${s.failed} | ${usd(s.costUsd)} | ${sec(s.meanMs)} | ${sec(s.medianMs)} |`;
  md.push(spendRow("with, all cards", sa), spendRow("without, all cards", sb));
  md.push(
    spendRow("with, the cards the model answered", ma),
    spendRow("without, the same cards", mb),
    ""
  );
  return md;
}

function main() {
  const flags = parseFlags(process.argv.slice(2));
  const a = flagStr(flags, "a");
  const b = flagStr(flags, "b");
  if (!a || !b) {
    console.error(
      "Usage: bun arms-report.ts --a <with backend@tag> --b <without backend@tag> [--corpus a,b,...] [--out file]"
    );
    process.exit(2);
  }
  const all = loadCorpora();
  const named = flagStr(flags, "corpus")
    ?.split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  const corpora = all.filter((c) => !named || named.includes(c.corpus));
  if (!corpora.length) throw new Error("no corpora to report on");
  const byCorpus = new Map(
    corpora.map((c) => [c.corpus, load(c.corpus, a, b)])
  );
  const pooled = (names: string[]) =>
    names.flatMap((n) => byCorpus.get(n) ?? []);
  const heldOut = corpora
    .filter((c) => c.role === "held-out")
    .map((c) => c.corpus);

  const md: string[] = [
    `# ${b} against ${a}`,
    "",
    `With suggestions: \`${a}\`. Without: \`${b}\`. Accuracy is against gold (a failed call counts as wrong); the p-values are exact McNemar tests on the cards one run gets right and the other wrong, never pooled across runs. Wilson 95% intervals.`,
    ""
  ];
  if (heldOut.length)
    md.push(
      ...scopeSection(
        `Held-out corpora, pooled (${heldOut.join(", ")})`,
        pooled(heldOut)
      )
    );
  md.push(
    ...scopeSection(
      `Every corpus, pooled (${corpora.map((c) => c.corpus).join(", ")})`,
      pooled(corpora.map((c) => c.corpus))
    )
  );
  for (const c of corpora)
    md.push(
      ...scopeSection(`${c.corpus} (${c.role})`, byCorpus.get(c.corpus)!)
    );

  const text = md.join("\n");
  const out =
    flagStr(flags, "out") ??
    path.join(
      harnessDir(),
      "data",
      `arms@${b.replace(/^[^@]*@/, "")}-vs-${a.replace(/^[^@]*@/, "")}.md`
    );
  writeFileSync(out, `${text}\n`);
  console.log(text);
  console.error(`wrote ${out}`);
}

if (import.meta.main) main();
