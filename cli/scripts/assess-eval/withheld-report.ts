/**
 * Unmatched code edges, with the catalog triples the edge mapping withholds. Evidence for the
 * reviewing agent: nothing here changes the mapping, stages or rejects anything.
 *
 *   bun withheld-report.ts --models viewer=~/workspace/documentation_robotics_viewer,context-studio=~/workspace/context-studio
 *   bun withheld-report.ts --models ... --top 30 --out /tmp/withheld.md
 *
 * A code edge between two modelled elements is unmatched when no preference of its edge mapping
 * finds a catalog triple for the two element types. For each group (edge kind, source type,
 * destination type) the report says how many edges and how many element pairs it holds, how many
 * edges stay inside one file (often one element claiming a whole file), the catalog triples
 * between the two types that the mapping does not produce and what the mapping lacks for each,
 * and a few example edges. Groups with no catalog triple at all are listed apart: those are
 * candidates for a catalog proposal, not for a mapping preference.
 *
 * Needs a current codebase-memory index of each model's repository (`dr analyzer index`).
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { claimNodes } from "./code-graph.js";
import { dataDir, num, parseFlags, setup } from "./run.js";
import {
  REASON_TEXT,
  unmatchedGroups,
  type UnmatchedGroup
} from "./withheld-core.js";

const flags = parseFlags(process.argv.slice(2));
const top = Number(flags.top ?? 20);
const { catalog, models } = await setup(flags);
const out: string[] = [];
const say = (s = "") => out.push(s);

say("# Unmatched code edges and the triples the mapping withholds");
say();
say(
  `Spec ${catalog.specVersion}. Evidence for the reviewing agent: each group below is a question, not a finding. A suggested preference is one way to answer it; so is a catalog proposal or a fix to the model, and the agent decides which.`
);

const fileShare = (g: UnmatchedGroup) =>
  `${Math.round((100 * g.inOneFile) / g.edges)}%`;

for (const { model, graph } of models) {
  say();
  say(`## ${model.name} (${model.commit})`);
  say();
  if (!graph) {
    say(
      "No code index for this repository: run `dr analyzer index` first, then this report again."
    );
    continue;
  }
  const claims = claimNodes(model, graph);
  const groups = unmatchedGroups(graph, claims, catalog, model.elements);
  const total = groups.reduce((n, g) => n + g.edges, 0);
  const withheld = groups.filter((g) => g.withheld.length);
  const noTriple = groups.filter((g) => !g.catalogTriples.length);
  const sum = (gs: UnmatchedGroup[]) => gs.reduce((n, g) => n + g.edges, 0);
  say(
    `${num(total)} unmatched edges in ${num(groups.length)} groups. In ${num(withheld.length)} groups (${num(sum(withheld))} edges) the catalog holds a triple between the two types that the mapping does not produce. In ${num(noTriple.length)} groups (${num(sum(noTriple))} edges) the catalog holds no triple between them.`
  );

  say();
  say(`### Groups where the catalog has a triple the mapping withholds (top ${top})`);
  for (const g of withheld.slice(0, top)) {
    say();
    say(
      `#### ${g.edgeType}: ${g.fromType} → ${g.toType}`
    );
    say();
    say(
      `- ${num(g.edges)} edges over ${num(g.pairs)} element pairs; ${fileShare(g)} of the edges stay inside one file.`
    );
    for (const w of g.withheld) {
      say(
        `- Withheld: \`${w.triple.id}\`${w.inverted ? " (against the edge's direction)" : ""}: ${REASON_TEXT[w.reason]}. A preference that would produce it: \`${JSON.stringify(w.suggestedPreference)}\`.`
      );
    }
    for (const e of g.examples)
      say(
        `- Example: \`${e.from.element}\` (\`${e.from.file}\` ${e.from.symbol}) → \`${e.to.element}\` (\`${e.to.file}\` ${e.to.symbol})`
      );
  }

  say();
  say(`### Groups with no catalog triple between the types (top ${top})`);
  say();
  say("| Edge | From → to | Edges | Element pairs | Inside one file |");
  say("| --- | --- | --- | --- | --- |");
  for (const g of noTriple.slice(0, top))
    say(
      `| ${g.edgeType} | ${g.fromType} → ${g.toType} | ${num(g.edges)} | ${num(g.pairs)} | ${fileShare(g)} |`
    );
}

const file =
  typeof flags.out === "string"
    ? path.resolve(flags.out)
    : path.join(dataDir(), "withheld-report.md");
writeFileSync(file, `${out.join("\n")}\n`);
console.log(out.slice(0, 40).join("\n"));
console.log(`\nWrote ${file}`);
