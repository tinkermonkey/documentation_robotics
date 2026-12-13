/**
 * The held-out test of TIER1_DESIGN.md section 6: a run's predictions on the held-out corpora
 * (by default those `meta.json` marks `held_out`: jaeger-ui, miniflux and umami, never read while
 * writing rules, question sets, criteria or thresholds), scored at the model's default thresholds from
 * `bands.ts` and set beside the same run on the in-sample corpora. No model calls. The seen corpora
 * (`meta.json` `seen`: viewer, eshop) are scored when named with `--corpus`, in rows of their own:
 * they never enter the pooled rows, the `heldOut` record or a verdict
 * (docs/analyzers/EXTRACTION_EVALUATION.md). An in-sample corpus can't be named: its rows come with every run.
 *
 *   bun held-out.ts --run clef@cbm012-kind-tier0-qset2-spec012-layercrit --corpus jaeger-ui,miniflux,umami,viewer,eshop \
 *     [--gold relabel-full]          # in-sample rows against relabelled gold
 *     [--thresholds 0.6,0.4,0.6]     # score other thresholds instead of the defaults
 *
 * Reports, with Wilson 95% intervals: layer and end-to-end type accuracy on every gold card (rule
 * decided or asked), and on model-asked cards the accept band (coverage, type precision) and the
 * not-element band (coverage, precision), per held-out corpus and pooled. Then the verdict of
 * `verdictOf` (the CLI's `bands.ts`), band by band, under `TIER1_TARGETS`, `HELD_OUT_RULE` and
 * `HELD_OUT_POOLING`, and under alternative targets, rules and poolings, so they can be chosen in
 * review. Prints the `heldOut` record for `DEFAULT_THRESHOLDS` and writes
 * data/held-out@<run>[@<corpora>].md. It never edits bands.ts.
 */
import path from "node:path";
import { writeFileSync } from "node:fs";
import {
  HELD_OUT_MIN_CARDS,
  HELD_OUT_POOLING,
  HELD_OUT_RULE,
  RANKING_FLOOR_MIN_CARDS,
  RANKING_MIN_CARDS,
  RANKING_TARGETS,
  rankingMeets,
  thresholdsFor,
  TIER1_TARGETS,
  wilson,
  verdictOf,
  type HeldOutPooling,
  type HeldOutRecord,
  type HeldOutRule,
  type Thresholds,
  type Tier1Targets,
} from "../../src/analyzers/classifier/bands.js";
import { corporaWithRole } from "./lib/corpora.js";
import { acceptPoint, goldOf, CORPORA, loadRun, notElementPoint, rankingPoints, resolveRun, type AskedCard } from "./lib/bands.js";
import { currentSpec, initSpec } from "./lib/spec.js";
import { criteriaDigest } from "../../src/analyzers/classifier/criteria.js";
import { harnessDir } from "./lib/env.js";
import { corpusDir, flagStr, parseFlags, readJson, readJsonl } from "./lib/io.js";
import type { Gold, Prediction } from "./lib/types.js";

/** The targets shown beside `TIER1_TARGETS` (TIER1_CALIBRATION.md sections 6 and 10). */
export const ALTERNATIVE_TARGETS: Tier1Targets[] = [
  { typePrecision: 0.85, nonePrecision: 0.9 },
  { typePrecision: 0.88, nonePrecision: 0.9 },
  { typePrecision: 0.9, nonePrecision: 0.9 },
  { typePrecision: 0.9, nonePrecision: 0.95 },
];

const pct = (k: number, n: number) => (n ? `${((100 * k) / n).toFixed(1)}%` : "n/a");
const ci = (k: number, n: number) => {
  const w = wilson(k, n);
  return w ? `${pct(k, n)} (${(100 * w.lo).toFixed(1)}-${(100 * w.hi).toFixed(1)})` : "n/a";
};

/** Layer and end-to-end type accuracy over every gold card a run predicted (as compare.ts scores them). */
function accuracy(corpus: string, run: string, goldTag?: string): { cards: number; layerOk: number; typeOk: number } {
  const dir = corpusDir(corpus);
  const gold = goldOf(corpus, goldTag);
  const preds = new Map(readJsonl<Prediction>(path.join(dir, `pred-${run}.jsonl`)).filter((p) => !p.error).map((p) => [p.card_id, p]));
  let cards = 0;
  let layerOk = 0;
  let typeOk = 0;
  for (const [id, g] of gold) {
    const p = preds.get(id);
    if (!p) continue;
    cards++;
    const l = p.layer.choice === g.layer;
    if (l) layerOk++;
    if (l && (g.layer === "none" ? null : g.element_type) === (p.element_type.choice ?? null)) typeOk++;
  }
  return { cards, layerOk, typeOk };
}

function bands(cards: AskedCard[], t: Thresholds) {
  const a = acceptPoint(cards, t.layer, t.type);
  const n = notElementPoint(cards, t.none);
  return { asked: cards.length, accept: { cards: a.accepted, correct: a.typeOk }, notElement: { cards: n.hidden, correct: n.correct } };
}

function parseThresholds(v: string): Thresholds {
  const [layer, type, none] = v.split(",").map(Number);
  if (![layer, type, none].every((x) => Number.isFinite(x) && x >= 0 && x <= 1)) throw new Error(`--thresholds <layer,type,none>, e.g. 0.6,0.4,0.6; got ${v}`);
  return { layer, type, none };
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const run = flagStr(flags, "run");
  if (!run) throw new Error("Usage: bun held-out.ts --run <backend@tag> [--corpus jaeger-ui[,miniflux,...]] [--gold <tag>] [--thresholds l,t,n]");
  // Default: the held-out corpora (meta.json held_out), the ones that decide a verdict.
  const corpora = (flagStr(flags, "corpus") ?? corporaWithRole("held-out").join(",")).split(",").map((c) => c.trim()).filter(Boolean);
  // --gold <tag>: the in-sample rows score against gold@<tag>.jsonl; the held-out corpora keep gold.jsonl.
  const goldTag = flagStr(flags, "gold");
  // Only held-out corpora decide the verdict; seen ones are reported apart (meta.json held_out and seen).
  const heldOutSet = new Set(corporaWithRole("held-out"));
  const seenSet = new Set(corporaWithRole("seen"));
  const neither = corpora.filter((c) => !heldOutSet.has(c) && !seenSet.has(c));
  if (neither.length) throw new Error(`${neither.join(", ")}: not a held-out or seen corpus in meta.json (in-sample rows come with every run)`);
  const all = resolveRun({ run, corpora: corpora.join(",") });
  const missing = corpora.filter((c) => !all.corpora.some((h) => h.corpus === c));
  if (missing.length) throw new Error(`no pred-${run}.jsonl in ${missing.join(", ")}`);
  const heldRuns = all.corpora.filter((c) => heldOutSet.has(c.corpus));
  const seenRuns = all.corpora.filter((c) => seenSet.has(c.corpus));
  const heldCorpora = heldRuns.map((c) => c.corpus);
  const inSample = resolveRun({ run, corpora: CORPORA.join(","), ...(goldTag ? { gold: goldTag } : {}) });
  if (!all.qset || !all.canonicalModel) throw new Error(`pred-${run}.jsonl doesn't record its question set or model`);
  if (all.variant) throw new Error(`pred-${run}.jsonl is a harness variant (${all.qsetVariants.join(", ")}): production never sends it`);
  const given = flagStr(flags, "thresholds");
  const t = given ? parseThresholds(given) : thresholdsFor(all.qset, all.canonicalModel);
  if (!t) throw new Error(`no default thresholds for ${all.qset} x ${all.canonicalModel}: pass --thresholds`);
  const commitOf = (c: string) => readJson<{ source_commit?: string }>(path.join(corpusDir(c), "meta.json"), {}).source_commit ?? "";
  const specVersion = [...new Set([...all.specVersions, ...inSample.specVersions])];
  if (specVersion.length !== 1) throw new Error(`the runs record spec versions ${specVersion.join(", ") || "none"}: score one spec at a time`);

  const heldBands = heldRuns.map((c) => ({ corpus: c.corpus, b: bands(c.cards, t) }));
  const heldCards = heldRuns.flatMap((c) => c.cards);
  const pooledCards = inSample.corpora.flatMap((c) => c.cards);
  const heldName = heldCorpora.length > 1 ? `held out, pooled (${heldCorpora.join(", ")})` : `${heldCorpora[0]} (held out)`;
  const scopes = [
    ...(heldCorpora.length > 1 ? heldRuns.map((c) => ({ name: `${c.corpus} (held out)`, acc: accuracy(c.corpus, run), b: bands(c.cards, t) })) : []),
    ...(heldCorpora.length ? [{ name: heldName, acc: sumAcc(heldCorpora.map((c) => accuracy(c, run))), b: bands(heldCards, t) }] : []),
    ...seenRuns.map((c) => ({ name: `${c.corpus} (seen)`, acc: accuracy(c.corpus, run), b: bands(c.cards, t) })),
    { name: `in-sample, pooled (${inSample.corpora.map((c) => c.corpus).join(", ")})`, acc: sumAcc(inSample.corpora.map((c) => accuracy(c.corpus, run, goldTag))), b: bands(pooledCards, t) },
    ...inSample.corpora.map((c) => ({ name: c.corpus, acc: accuracy(c.corpus, run, goldTag), b: bands(c.cards, t) })),
  ];

  const md: string[] = [];
  md.push(`# Held-out test: ${run} on ${corpora.join(", ")}`, "");
  md.push(
    `Generated ${new Date().toISOString()} by \`held-out.ts\`. Question set ${all.qset}, model ${all.canonicalModel}, served by ${all.servingLabel}, spec ${specVersion[0]}. Corpora: ` +
      corpora.map((c) => `${heldOutSet.has(c) ? "held out" : "seen"} \`${c}\` at ${commitOf(c) || "(no source_commit in meta.json)"}`).join(", ") +
      ". Seen corpora are reported in rows of their own and never pooled into the held-out rows, the record or a verdict. " +
      `Thresholds T_layer ${t.layer}, T_type ${t.type}, T_none ${t.none} (${given ? "--thresholds" : `the defaults in \`bands.ts\``}). Intervals are Wilson 95%.` +
      (goldTag ? ` In-sample rows score against \`gold@${goldTag}.jsonl\`.` : ""),
    ""
  );
  md.push(
    "| scope | gold cards | layer accuracy | type accuracy, end to end | model-asked | accept: cards (coverage) | type precision | not-element: cards (coverage) | precision |",
    "|---|---|---|---|---|---|---|---|---|"
  );
  for (const s of scopes) {
    md.push(
      `| ${s.name} | ${s.acc.cards} | ${ci(s.acc.layerOk, s.acc.cards)} | ${ci(s.acc.typeOk, s.acc.cards)} | ${s.b.asked} | ${s.b.accept.cards} (${pct(s.b.accept.cards, s.b.asked)}) | ${ci(s.b.accept.correct, s.b.accept.cards)} | ${s.b.notElement.cards} (${pct(s.b.notElement.cards, s.b.asked)}) | ${ci(s.b.notElement.correct, s.b.notElement.cards)} |`
    );
  }

  // The serving and criteria the run had: stage and hide mode apply to the same serving and criteria only.
  const digests = [...new Set(corpora.flatMap((c) => loadRun(c, run) ?? []).map((p) => p.criteria_digest).filter((d): d is string => !!d))];
  if (digests.length > 1) throw new Error(`pred-${run}.jsonl mixes criteria digests across ${corpora.join(", ")}: score one criteria at a time`);
  await initSpec();
  const criteria = digests[0] ?? criteriaDigest(currentSpec());
  const h = bands(heldCards, t);
  const record: HeldOutRecord = {
    corpora: heldBands.map(({ corpus, b }) => ({ corpus, sourceCommit: commitOf(corpus), cards: b.asked, accept: b.accept, notElement: b.notElement })),
    run,
    cards: h.asked,
    specVersion: specVersion[0],
    date: new Date().toISOString().slice(0, 10),
    serving: { provider: all.serving.provider ?? "unknown", upstream: all.serving.upstream },
    criteriaDigest: criteria,
    accept: h.accept,
    notElement: h.notElement,
  };

  // Ranking quality (#1602): the measure that judges suggestions. The legacy table below predates the founding rule.
  const rk = (cards: AskedCard[]) => rankingPoints(cards, t);
  const heldRank = rk(heldCards);
  const heldRankPerCorpus = heldRuns.map((c) => ({ corpus: c.corpus, r: rk(c.cards) }));
  const rankRows = [
    ...(heldCorpora.length > 1 ? heldRankPerCorpus.map((c) => ({ name: `${c.corpus} (held out)`, r: c.r })) : []),
    ...(heldCorpora.length ? [{ name: heldName, r: heldRank }] : []),
    ...seenRuns.map((c) => ({ name: `${c.corpus} (seen)`, r: rk(c.cards) })),
    { name: `in-sample, pooled`, r: rk(pooledCards) },
    ...inSample.corpora.map((c) => ({ name: c.corpus, r: rk(c.cards) })),
  ];
  const side = (k: number, n: number) => (n ? `${pct(k, n)} (${n})` : "n/a");
  const lift = (k: number, n: number, rk_: number, rn: number) => (n && rn ? `${((100 * (k / n - rk_ / rn))).toFixed(1)} pts` : "n/a");
  md.push("", "## Ranking quality (the measure for suggestions)", "");
  md.push(
    `Tier 1 only suggests: its bands order the cards an agent reads, so a band is judged by how much likelier its suggestions are right than those of the escalate band, the cards it ranks below, not by whether it is right often enough to act alone (#1492, #1602). ` +
      `Target (\`RANKING_TARGETS\`): the band pooled over the held-out corpora, at the lower bound of its Wilson 95% interval, is at least ${(100 * RANKING_TARGETS.lift).toFixed(0)} points above the precision of the escalate band, with at least ${RANKING_MIN_CARDS} cards, ` +
      `and no corpus with ${RANKING_FLOOR_MIN_CARDS} or more cards in the band has it under its own escalate band. A suggestion is right when its layer and type match gold (a not-element suggestion: gold says \`none\`). The AUC is the chance that a card whose suggestion is right outranks one whose suggestion is wrong, by confidence; it is described, not a target.`,
    ""
  );
  md.push(
    "| scope | accept: precision (cards) | escalate band | lift | not-element: precision (cards) | escalate band | lift | AUC |",
    "|---|---|---|---|---|---|---|---|"
  );
  for (const row of rankRows) {
    const a = row.r.accept;
    const n = row.r.notElement;
    md.push(
      `| ${row.name} | ${side(a.correct, a.cards)} | ${side(a.restCorrect, a.restCards)} | ${lift(a.correct, a.cards, a.restCorrect, a.restCards)} | ${side(n.correct, n.cards)} | ${side(n.restCorrect, n.restCards)} | ${lift(n.correct, n.cards, n.restCorrect, n.restCards)} | ${row.r.auc === null ? "n/a" : row.r.auc.toFixed(3)} |`
    );
  }
  if (!heldCorpora.length) {
    md.push("", "No held-out corpus was named: no verdict and no `heldOut` record. Seen corpora are reported apart and never decide one (docs/analyzers/EXTRACTION_EVALUATION.md).");
    return writeReport(md, run, corpora, given ? t : undefined, goldTag);
  }
  const rankAccept = rankingMeets(heldRank.accept, heldRankPerCorpus.map((c) => c.r.accept));
  const rankNone = rankingMeets(heldRank.notElement, heldRankPerCorpus.map((c) => c.r.notElement));
  md.push(
    "",
    `Held out, pooled: the accept band ${rankAccept ? "**ranks above the escalate band**" : "**does not rank above the escalate band by the target**"} and the not-element band ${rankNone ? "**ranks above the escalate band**" : "**does not rank above the escalate band by the target**"}.`
  );

  md.push("", "## Legacy verdict (stage and hide modes, which predate the founding rule)", "");
  md.push(
    `Kept for comparison with TIER1_CALIBRATION.md sections 6 to 15; Tier 1 never stages or hides now, so this no longer judges the suggestions. Each band is verified on its own (\`verdictOf\`). Rule \`lower-bound\` (\`HELD_OUT_RULE\`): the band's Wilson interval clears the target (lower bound >= target); \`within-interval\` (shown for comparison): the interval reaches it. ` +
      `Pooling \`${HELD_OUT_POOLING}\` (\`HELD_OUT_POOLING\`): the band pooled over the held-out corpora meets the rule and no corpus's point estimate is under the target; \`pooled\` drops the floor; \`each-corpus\` asks every corpus to meet the rule alone. ` +
      `A band of fewer than ${HELD_OUT_MIN_CARDS} cards (\`HELD_OUT_MIN_CARDS\`) fails: here accept ${h.accept.cards}, not-element ${h.notElement.cards} pooled. ` +
      "Both bands verified is stage mode; the not-element band alone is hide mode.",
    ""
  );
  md.push("| targets (type / none) | rule | pooling | accept | not-element | mode |", "|---|---|---|---|---|---|");
  const rules: HeldOutRule[] = ["lower-bound", "within-interval"];
  const poolings: HeldOutPooling[] = heldCorpora.length > 1 ? ["pooled-with-floor", "pooled", "each-corpus"] : [HELD_OUT_POOLING];
  const targets = [...ALTERNATIVE_TARGETS];
  if (!targets.some((x) => x.typePrecision === TIER1_TARGETS.typePrecision && x.nonePrecision === TIER1_TARGETS.nonePrecision)) targets.unshift({ ...TIER1_TARGETS });
  const modeName = (v: { accept: boolean; notElement: boolean }) => (v.accept && v.notElement ? "**stage**" : v.notElement ? "**hide**" : "suggest");
  for (const tg of targets) {
    for (const rule of rules) {
      for (const pooling of poolings) {
        const v = verdictOf(record, tg, rule, HELD_OUT_MIN_CARDS, pooling);
        const current = tg.typePrecision === TIER1_TARGETS.typePrecision && tg.nonePrecision === TIER1_TARGETS.nonePrecision && rule === HELD_OUT_RULE && pooling === HELD_OUT_POOLING;
        md.push(
          `| ${tg.typePrecision.toFixed(2)} / ${tg.nonePrecision.toFixed(2)}${current ? " **(the targets and rule)**" : ""} | ${rule} | ${pooling} | ${v.accept ? "meets" : "misses"} | ${v.notElement ? "meets" : "misses"} | ${modeName(v)} |`
        );
      }
    }
  }
  if (!digests.length) {
    md.push("", `The predictions don't record their criteria digest (runs before 2026-11-16): the record takes the digest of the criteria this CLI builds from its bundled spec, ${criteria.slice(0, 12)}…, which is right only if the run used them.`);
  }
  const verdict = verdictOf(record);
  const bandsVerified = [...(verdict.accept ? ["accept"] : []), ...(verdict.notElement ? ["not-element"] : [])];
  md.push(
    "",
    `Under the targets (${TIER1_TARGETS.typePrecision} / ${TIER1_TARGETS.nonePrecision}, ${HELD_OUT_RULE}, ${HELD_OUT_POOLING}): ` +
      (verdict.pass
        ? "**both bands verified**: `fit: \"held-out\"` (stage mode)."
        : bandsVerified.length
          ? `**${bandsVerified.join(" and ")} verified**: \`heldOutBands: ${JSON.stringify(bandsVerified)}\`${verdict.notElement ? " (hide mode)" : ""}.`
          : "**neither band verified**: `in-sample` (suggest mode)."),
    "",
    `The \`heldOut\` record for \`DEFAULT_THRESHOLDS["${all.qset}"]["${all.canonicalModel}"]\`:`,
    "",
    "```json",
    JSON.stringify(record, null, 2),
    "```"
  );
  writeReport(md, run, corpora, given ? t : undefined, goldTag);
}

/** Writes data/held-out@<run>[@<corpora>][@<thresholds>][@gold-<tag>].md and prints it. */
function writeReport(md: string[], run: string, corpora: string[], given: Thresholds | undefined, goldTag: string | undefined) {
  const out = md.join("\n");
  // The viewer alone keeps the original name; other corpora, or relabelled in-sample gold, get their own file.
  const only = corpora.length === 1 && corpora[0] === "viewer" ? "" : `@${corpora.join("+")}`;
  const suffix = `${only}${given ? `@${given.layer}-${given.type}-${given.none}` : ""}${goldTag ? `@gold-${goldTag}` : ""}`;
  const file = path.join(harnessDir(), "data", `held-out@${run}${suffix}.md`);
  writeFileSync(file, out + "\n");
  console.log(out);
}

function sumAcc(xs: Array<{ cards: number; layerOk: number; typeOk: number }>) {
  return xs.reduce((a, b) => ({ cards: a.cards + b.cards, layerOk: a.layerOk + b.layerOk, typeOk: a.typeOk + b.typeOk }), { cards: 0, layerOk: 0, typeOk: 0 });
}

if (import.meta.main) {
  try {
    await main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
}
