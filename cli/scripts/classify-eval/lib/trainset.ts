/**
 * The training set of human-approved changesets (issue #1473, step 1): pure functions, no I/O beyond
 * what the callers pass in. `trainset.ts` reads the files and writes the output.
 *
 * What an example is: the card Tier 1 is asked about (rendered by the CLI's `renderState`, the text
 * a decision model is sent) and the placement a person approved for the element extracted from it,
 * as the changeset records it. The label is an interpretation by a person (a committed changeset, a
 * reviewer's Keep or Drop); Tier 1's answers are suggestions and are never a label. Nothing here
 * decides how code must be modelled (CLAUDE.md, "agents interpret everything").
 */
import { createHash } from "node:crypto";
import type { Card } from "./types.js";

/**
 * The corpora never trained on: the held-out and the seen corpora (meta.json `held_out` and `seen`,
 * lib/corpora.ts; viewer and eshop are seen since 2026-12-13, #1899). Kept as a list so the leakage
 * guard can't change with a meta.json edit; classify-eval-corpora.test.ts keeps it in step.
 */
export const HELD_OUT_CORPORA = [
  "viewer",
  "jaeger-ui",
  "miniflux",
  "eshop",
  "umami"
] as const;

/** Corpora whose source is a repo with a DR model: where the repo is, and where the corpus sits in it. */
export const CORPUS_SOURCES: Record<string, { repo: string; prefix: string }> =
  {
    "dr-cli": { repo: "documentation_robotics", prefix: "cli/" },
    viewer: { repo: "documentation_robotics_viewer", prefix: "" }
  };

export type Decider = "tier0" | "tier1" | "agent" | "unrecorded";

export interface RawChange {
  type: string;
  elementId?: string;
  sequenceNumber?: number;
  origin?: { by?: unknown; rule?: unknown };
  after?: {
    spec_node_id?: string;
    source_reference?: { locations?: { file?: string; symbol?: string }[] };
  };
}

export interface ChangesetInput {
  id: string;
  repo: string;
  status: string;
  changes: RawChange[];
  /** review.yaml's verdicts by change sequence number (`keep`, `drop`, `ask`). */
  verdicts: Record<number, string>;
}

/** Who decided the change, as its `origin` records it; no origin is a plan or a person through the MCP tools. */
export function deciderOf(c: RawChange): Decider {
  const by = c.origin?.by;
  return by === "tier0" || by === "tier1" || by === "agent" ? by : "unrecorded";
}

export type Basis = "review-keep" | "review-drop" | "commit";

export interface Approved {
  repo: string;
  changeset: string;
  elementId: string;
  specNodeId: string;
  decider: Decider;
  basis: Basis;
  decision: "kept" | "dropped";
  locations: { file: string; symbol: string }[];
}

export interface ApprovalStats {
  adds: number;
  /** adds nobody decided: not committed and no Keep or Drop verdict. */
  undecided: number;
  /** adds a person kept and a later committed delete removed again. */
  laterDeleted: number;
  /** adds without a source_reference symbol, so no card can be found. */
  noLocation: number;
}

/**
 * The adds of every changeset that a person decided: a reviewer's Keep or Drop on the change, else
 * the commit of its changeset (a person lands a changeset; `ask` and no verdict leave it to that).
 * Adds a committed delete of the same element undid are left out: the approval was reversed.
 */
export function approvedAdds(changesets: ChangesetInput[]): {
  approved: Approved[];
  stats: ApprovalStats;
} {
  const deleted = new Set<string>();
  for (const cs of changesets) {
    if (cs.status !== "committed") continue;
    for (const c of cs.changes)
      if (c.type === "delete" && c.elementId)
        deleted.add(`${cs.repo}\0${c.elementId}`);
  }
  const stats: ApprovalStats = {
    adds: 0,
    undecided: 0,
    laterDeleted: 0,
    noLocation: 0
  };
  const approved: Approved[] = [];
  for (const cs of changesets) {
    for (const c of cs.changes) {
      if (c.type !== "add" || !c.elementId || !c.after?.spec_node_id) continue;
      stats.adds++;
      const v =
        c.sequenceNumber === undefined
          ? undefined
          : cs.verdicts[c.sequenceNumber];
      let basis: Basis;
      if (v === "keep") basis = "review-keep";
      else if (v === "drop") basis = "review-drop";
      else if (cs.status === "committed") basis = "commit";
      else {
        stats.undecided++;
        continue;
      }
      const decision = basis === "review-drop" ? "dropped" : "kept";
      if (decision === "kept" && deleted.has(`${cs.repo}\0${c.elementId}`)) {
        stats.laterDeleted++;
        continue;
      }
      const locations = (c.after.source_reference?.locations ?? [])
        .filter(
          (l): l is { file: string; symbol: string } => !!l.file && !!l.symbol
        )
        .map((l) => ({ file: l.file, symbol: l.symbol }));
      if (!locations.length) {
        stats.noLocation++;
        continue;
      }
      approved.push({
        repo: cs.repo,
        changeset: cs.id,
        elementId: c.elementId,
        specNodeId: c.after.spec_node_id,
        decider: deciderOf(c),
        basis,
        decision,
        locations
      });
    }
  }
  return { approved, stats };
}

export interface CorpusCard {
  corpus: string;
  card: Card;
}

const FILE_LABELS = new Set(["Module", "File"]);

/** The one card a location names: same file (corpus prefix removed), same symbol. Ambiguous or none: undefined. */
export function matchCard(
  loc: { file: string; symbol: string },
  corpusCards: CorpusCard[],
  sources: Record<string, { repo: string; prefix: string }>,
  repo: string
): { match?: CorpusCard; reason?: "no-card" | "ambiguous" | "file-card" } {
  const hits = corpusCards.filter(({ corpus, card }) => {
    const src = sources[corpus];
    if (!src || src.repo !== repo || !loc.file.startsWith(src.prefix))
      return false;
    if (card.file_path !== loc.file.slice(src.prefix.length)) return false;
    return (
      card.name === loc.symbol || card.qualified_name.endsWith(`.${loc.symbol}`)
    );
  });
  if (!hits.length) return { reason: "no-card" };
  const real = hits.filter((h) => !FILE_LABELS.has(h.card.label));
  if (!real.length) return { reason: "file-card" };
  return real.length === 1 ? { match: real[0] } : { reason: "ambiguous" };
}

/** What the held-out corpora hold, for the leakage guard. */
export interface HeldOut {
  corpora: string[];
  /** `corpus\0cardId`, and `file\0qualified_name` (a symbol read in a held-out corpus under any id). */
  keys: Set<string>;
  /** Source repositories of held-out corpora (`meta.source_repository` basename): never trained on, card or not. */
  repos: Set<string>;
}

export function heldOutOf(
  cards: CorpusCard[],
  metaRepos: string[],
  corpora: readonly string[] = HELD_OUT_CORPORA
): HeldOut {
  const keys = new Set<string>();
  for (const { corpus, card } of cards) {
    if (!corpora.includes(corpus)) continue;
    keys.add(`id\0${card.id}`);
    keys.add(`sym\0${card.file_path}\0${card.qualified_name}`);
  }
  const repos = new Set<string>(metaRepos.map((r) => r.split("/").pop()!));
  for (const c of corpora)
    if (CORPUS_SOURCES[c]) repos.add(CORPUS_SOURCES[c].repo);
  return { corpora: [...corpora], keys, repos };
}

/** Why an example may not be trained on, or null. A held-out card is excluded however it was found. */
export function leakageOf(
  repo: string,
  card: Card,
  heldOut: HeldOut
): "held-out-repo" | "held-out-card" | null {
  if (heldOut.repos.has(repo)) return "held-out-repo";
  if (
    heldOut.keys.has(`id\0${card.id}`) ||
    heldOut.keys.has(`sym\0${card.file_path}\0${card.qualified_name}`)
  )
    return "held-out-card";
  return null;
}

export type Split = "train" | "validation";

/** Deterministic split by hash of the seed and the card id: the same card is on the same side on every run. */
export function splitOf(
  cardId: string,
  seed: string,
  validationFraction: number
): Split {
  const h = createHash("sha256").update(`${seed}:${cardId}`).digest();
  return h.readUInt32BE(0) / 0x100000000 < validationFraction
    ? "validation"
    : "train";
}

/** The `<layer>.<type>` of a spec node id (`application.applicationservice`). */
export function placementOfSpecNode(specNodeId: string): {
  layer: string;
  element_type: string;
} {
  const i = specNodeId.indexOf(".");
  return {
    layer: specNodeId.slice(0, i),
    element_type: specNodeId.slice(i + 1)
  };
}

export interface Example {
  card_id: string;
  corpus: string;
  repo: string;
  layer: string;
  element_type: string | null;
  decider: Decider;
  basis: Basis;
  decision: "kept" | "dropped";
  changesets: string[];
  elements: string[];
}

export interface BuildCounts {
  approvedAdds: number;
  noCard: number;
  ambiguous: number;
  fileCard: number;
  heldOutRepo: number;
  heldOutCard: number;
  excludedDecider: number;
  droppedSkipped: number;
  conflicting: number;
  examples: number;
}

export interface BuildOptions {
  deciders: Decider[];
  includeDropped: boolean;
}

/**
 * One example per card: the approved adds matched to a card, minus held-out and excluded deciders.
 * Several changesets approving the same card with the same placement collapse into one example that
 * names them all; a card approved with two different placements is left out (the people disagreed,
 * or the element was reshaped: a person, not this script, says which stands).
 */
export function buildExamples(
  approved: Approved[],
  cards: CorpusCard[],
  heldOut: HeldOut,
  opts: BuildOptions,
  sources: Record<string, { repo: string; prefix: string }> = CORPUS_SOURCES
): { examples: Example[]; counts: BuildCounts } {
  const counts: BuildCounts = {
    approvedAdds: approved.length,
    noCard: 0,
    ambiguous: 0,
    fileCard: 0,
    heldOutRepo: 0,
    heldOutCard: 0,
    excludedDecider: 0,
    droppedSkipped: 0,
    conflicting: 0,
    examples: 0
  };
  // A held-out repo is never read for examples, card or no card.
  const byCard = new Map<string, Example[]>();
  for (const a of approved) {
    if (heldOut.repos.has(a.repo)) {
      counts.heldOutRepo++;
      continue;
    }
    if (!opts.deciders.includes(a.decider)) {
      counts.excludedDecider++;
      continue;
    }
    if (a.decision === "dropped" && !opts.includeDropped) {
      counts.droppedSkipped++;
      continue;
    }
    let found: CorpusCard | undefined;
    let why: "no-card" | "ambiguous" | "file-card" | undefined;
    for (const loc of a.locations) {
      const m = matchCard(loc, cards, sources, a.repo);
      if (m.match) {
        found = m.match;
        break;
      }
      why = why === "ambiguous" ? why : m.reason;
    }
    if (!found) {
      if (why === "ambiguous") counts.ambiguous++;
      else if (why === "file-card") counts.fileCard++;
      else counts.noCard++;
      continue;
    }
    if (leakageOf(a.repo, found.card, heldOut)) {
      counts.heldOutCard++;
      continue;
    }
    const p =
      a.decision === "dropped"
        ? { layer: "none", element_type: null }
        : placementOfSpecNode(a.specNodeId);
    const key = `${found.corpus}\0${found.card.id}`;
    const ex: Example = {
      card_id: found.card.id,
      corpus: found.corpus,
      repo: a.repo,
      ...p,
      decider: a.decider,
      basis: a.basis,
      decision: a.decision,
      changesets: [a.changeset],
      elements: [a.elementId]
    };
    byCard.set(key, [...(byCard.get(key) ?? []), ex]);
  }
  const examples: Example[] = [];
  for (const list of byCard.values()) {
    const first = list[0];
    if (
      list.some(
        (e) => e.layer !== first.layer || e.element_type !== first.element_type
      )
    ) {
      counts.conflicting++;
      continue;
    }
    examples.push({
      ...first,
      changesets: [...new Set(list.flatMap((e) => e.changesets))].sort(),
      elements: [...new Set(list.flatMap((e) => e.elements))].sort()
    });
  }
  examples.sort((a, b) =>
    a.corpus + a.card_id < b.corpus + b.card_id ? -1 : 1
  );
  counts.examples = examples.length;
  return { examples, counts };
}

/** One training line, chat style: the state a decision model is sent, the placement a person approved. */
export function chatLine(
  state: string,
  ex: Pick<Example, "layer" | "element_type">
): { messages: { role: string; content: string }[] } {
  return {
    messages: [
      {
        role: "system",
        content:
          "Place the code symbol described by this state card in a Documentation Robotics layer and element type, or in layer none when it is not an element. Answer with JSON."
      },
      { role: "user", content: state },
      {
        role: "assistant",
        content: JSON.stringify({
          layer: ex.layer,
          element_type: ex.element_type
        })
      }
    ]
  };
}
