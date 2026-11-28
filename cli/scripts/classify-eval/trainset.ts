/**
 * Build the training set of human-approved changesets (issue #1473, step 1). No model calls, no
 * network: it reads changesets from repos' `documentation-robotics/changesets/` and the committed
 * card sets in `data/`, and writes JSONL. The fine-tune itself (step 2) is not part of this.
 *
 *   bun trainset.ts --repos-root /home/user --repos documentation_robotics,documentation_robotics_viewer,heimdall \
 *     [--out data/trainset] [--deciders tier1,agent,unrecorded] [--include-dropped] \
 *     [--validation 0.1] [--seed trainset-1]
 *
 * Writes to --out: train.jsonl and validation.jsonl (`{messages}` chat lines, see `chatLine`),
 * examples.jsonl (the provenance of each: corpus, card id, who decided, on what basis, which
 * changesets) and manifest.json (counts, exclusions, held-out corpora, the options). Output is
 * deterministic: same inputs, same bytes.
 *
 * What counts: an element add a person approved (a reviewer's Keep, a Drop as `none` with
 * --include-dropped, or the commit of its changeset), matched through its source_reference to the
 * card in a committed card set. The label is that person's interpretation. Tier 1's answers are
 * suggestions and are never labels; Tier-0 decided adds are left out by default (a rule's suggestion
 * the person accepted teaches Clef the rule, and Tier 0 decided cards never reach it).
 *
 * Leakage: the held-out corpora (HELD_OUT_CORPORA) are never trained on: a repo that is one's source
 * is left out whole, and any card that is a held-out card by id or by file and qualified name.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import {
  CURRENT_QSET,
  renderState
} from "../../src/analyzers/classifier/index.js";
import { harnessDir } from "./lib/env.js";
import { flagNum, flagStr, parseFlags, readJson, readJsonl } from "./lib/io.js";
import {
  approvedAdds,
  buildExamples,
  chatLine,
  heldOutOf,
  HELD_OUT_CORPORA,
  splitOf,
  type ChangesetInput,
  type CorpusCard,
  type Decider
} from "./lib/trainset.js";
import type { Card } from "./lib/types.js";

const SOURCE_LINES = 40;

function readChangesets(repo: string, repoPath: string): ChangesetInput[] {
  const dir = path.join(repoPath, "documentation-robotics", "changesets");
  if (!existsSync(dir)) return [];
  const out: ChangesetInput[] = [];
  for (const id of readdirSync(dir).sort()) {
    const base = path.join(dir, id);
    const meta = path.join(base, "metadata.yaml");
    const changes = path.join(base, "changes.yaml");
    if (!existsSync(meta) || !existsSync(changes)) continue;
    const m = parse(readFileSync(meta, "utf8")) ?? {};
    const raw = parse(readFileSync(changes, "utf8")) ?? [];
    const verdicts: Record<number, string> = {};
    const rv = path.join(base, "review.yaml");
    if (existsSync(rv)) {
      const d = (parse(readFileSync(rv, "utf8")) ?? {}).decisions ?? {};
      for (const [seq, v] of Object.entries<{ verdict?: string }>(d))
        if (v?.verdict) verdicts[Number(seq)] = v.verdict;
    }
    out.push({
      id,
      repo,
      status: String(m.status ?? ""),
      changes: Array.isArray(raw) ? raw : (raw.changes ?? []),
      verdicts
    });
  }
  return out;
}

function main() {
  const flags = parseFlags(process.argv.slice(2));
  const root = flagStr(flags, "repos-root");
  const repos = (flagStr(flags, "repos") ?? "").split(",").filter(Boolean);
  if (!root || !repos.length) {
    console.error(
      "Usage: bun trainset.ts --repos-root <dir> --repos a,b,c [--out dir] [--deciders list] [--include-dropped]"
    );
    process.exit(2);
  }
  const decidersAll: Decider[] = ["tier0", "tier1", "agent", "unrecorded"];
  const deciders = (flagStr(flags, "deciders", "tier1,agent,unrecorded") ?? "")
    .split(",")
    .filter(Boolean) as Decider[];
  const bad = deciders.filter((d) => !decidersAll.includes(d));
  if (bad.length)
    throw new Error(
      `--deciders: unknown ${bad.join(", ")} (known: ${decidersAll.join(", ")})`
    );
  const seed = flagStr(flags, "seed", "trainset-1")!;
  const validation = flagNum(flags, "validation", 0.1);
  const out = path.resolve(
    flagStr(flags, "out") ?? path.join(harnessDir(), "data", "trainset")
  );

  // every committed card set: candidates come from the non-held-out ones, the held-out ones feed the guard
  const dataDir = path.join(harnessDir(), "data");
  const cards: CorpusCard[] = [];
  const metaRepos: string[] = [];
  for (const corpus of readdirSync(dataDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== "trainset")
    .map((e) => e.name)
    .sort()) {
    const f = path.join(dataDir, corpus, "cards.jsonl");
    if (!existsSync(f)) continue;
    for (const card of readJsonl<Card>(f)) cards.push({ corpus, card });
    const meta = readJson<{ source_repository?: string; held_out?: boolean }>(
      path.join(dataDir, corpus, "meta.json"),
      {}
    );
    if (
      (HELD_OUT_CORPORA as readonly string[]).includes(corpus) &&
      meta.source_repository
    )
      metaRepos.push(meta.source_repository);
  }
  const heldOut = heldOutOf(cards, metaRepos);
  const candidates = cards.filter((c) => !heldOut.corpora.includes(c.corpus));

  const changesets = repos.flatMap((r) =>
    readChangesets(r, path.join(root, r))
  );
  const { approved, stats } = approvedAdds(changesets);
  const { examples, counts } = buildExamples(approved, candidates, heldOut, {
    deciders,
    includeDropped: !!flags["include-dropped"]
  });

  const cardOf = new Map(
    candidates.map((c) => [`${c.corpus}\0${c.card.id}`, c.card])
  );
  const train: string[] = [];
  const val: string[] = [];
  const metaLines: string[] = [];
  const split = { train: 0, validation: 0 };
  for (const ex of examples) {
    const card = cardOf.get(`${ex.corpus}\0${ex.card_id}`)!;
    const { id: _id, corpus: _c, ...stateCard } = card;
    const line = JSON.stringify(
      chatLine(
        renderState(
          stateCard,
          SOURCE_LINES,
          undefined,
          CURRENT_QSET.STATE_OPTIONS
        ),
        ex
      )
    );
    const side = splitOf(ex.card_id, seed, validation);
    split[side]++;
    (side === "train" ? train : val).push(line);
    metaLines.push(JSON.stringify({ ...ex, split: side }));
  }
  mkdirSync(out, { recursive: true });
  const w = (n: string, lines: string[]) =>
    writeFileSync(
      path.join(out, n),
      lines.join("\n") + (lines.length ? "\n" : "")
    );
  w("train.jsonl", train);
  w("validation.jsonl", val);
  w("examples.jsonl", metaLines);
  const byDecider: Record<string, number> = {};
  const byLayer: Record<string, number> = {};
  for (const ex of examples) {
    byDecider[ex.decider] = (byDecider[ex.decider] ?? 0) + 1;
    byLayer[ex.layer] = (byLayer[ex.layer] ?? 0) + 1;
  }
  const manifest = {
    format:
      "chat-jsonl: one {messages:[system,user,assistant]} per line; user = the card's state text (CLI renderState, current question set's state options, 40 source lines), assistant = JSON {layer, element_type} a person approved. Provider's fine-tuning format not fixed yet (#1473 step 2).",
    state_qset: CURRENT_QSET.QSET_ID,
    options: {
      repos,
      deciders,
      include_dropped: !!flags["include-dropped"],
      validation_fraction: validation,
      seed
    },
    held_out: { corpora: heldOut.corpora, repos: [...heldOut.repos].sort() },
    changesets: {
      read: changesets.length,
      by_repo: Object.fromEntries(
        repos.map((r) => [r, changesets.filter((c) => c.repo === r).length])
      )
    },
    adds: stats,
    exclusions: counts,
    examples: examples.length,
    split,
    by_decider: byDecider,
    by_layer: byLayer
  };
  writeFileSync(
    path.join(out, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n"
  );
  console.log(JSON.stringify(manifest, null, 2));
}

main();
