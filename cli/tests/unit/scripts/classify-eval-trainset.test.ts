/**
 * The classify-eval training set builder (scripts/classify-eval/lib/trainset.ts, issue #1473 step 1):
 * which changeset adds count as human-approved, how they meet a card, and the held-out guard.
 * Synthetic changesets and cards, no corpus files.
 */
import { describe, expect, it } from "bun:test";
import {
  approvedAdds,
  buildExamples,
  chatLine,
  deciderOf,
  heldOutOf,
  leakageOf,
  matchCard,
  splitOf,
  type ChangesetInput,
  type CorpusCard,
  type RawChange
} from "../../../scripts/classify-eval/lib/trainset.js";
import type { Card } from "../../../scripts/classify-eval/lib/types.js";

const SOURCES = {
  "dr-cli": { repo: "dr", prefix: "cli/" },
  viewer: { repo: "viewer-repo", prefix: "" }
};

function card(over: Partial<Card>): Card {
  return {
    id: "c1",
    corpus: "x",
    label: "Class",
    name: "Foo",
    qualified_name: "src.a.Foo",
    file_path: "src/a.ts",
    ...over
  } as Card;
}

function add(
  seq: number,
  symbol: string,
  file: string,
  specNode = "application.applicationservice",
  origin?: RawChange["origin"]
): RawChange {
  return {
    type: "add",
    elementId: `${specNode}.${symbol.toLowerCase()}`,
    sequenceNumber: seq,
    origin,
    after: {
      spec_node_id: specNode,
      source_reference: { locations: [{ file, symbol }] }
    }
  };
}

function cs(
  over: Partial<ChangesetInput> & Pick<ChangesetInput, "changes">
): ChangesetInput {
  return { id: "cs-1", repo: "dr", status: "committed", verdicts: {}, ...over };
}

const corpusCards: CorpusCard[] = [
  {
    corpus: "dr-cli",
    card: card({
      id: "a",
      name: "Foo",
      qualified_name: "src.a.Foo",
      file_path: "src/a.ts"
    })
  },
  {
    corpus: "viewer",
    card: card({
      id: "v",
      name: "Bar",
      qualified_name: "src.b.Bar",
      file_path: "src/b.ts"
    })
  }
];

describe("approvedAdds", () => {
  it("counts adds of a committed changeset and leaves staged ones undecided", () => {
    const r = approvedAdds([
      cs({ changes: [add(0, "Foo", "cli/src/a.ts")] }),
      cs({
        id: "cs-2",
        status: "staged",
        changes: [add(0, "Baz", "cli/src/z.ts")]
      })
    ]);
    expect(r.approved).toHaveLength(1);
    expect(r.approved[0].basis).toBe("commit");
    expect(r.stats.undecided).toBe(1);
  });

  it("takes a reviewer's verdict over the commit: Keep on a staged add counts, Drop is dropped", () => {
    const r = approvedAdds([
      cs({
        status: "staged",
        verdicts: { 0: "keep", 1: "drop", 2: "ask" },
        changes: [add(0, "A", "f.ts"), add(1, "B", "f.ts"), add(2, "C", "f.ts")]
      })
    ]);
    expect(r.approved.map((a) => [a.basis, a.decision])).toEqual([
      ["review-keep", "kept"],
      ["review-drop", "dropped"]
    ]);
    expect(r.stats.undecided).toBe(1);
  });

  it("leaves out an add a later committed delete undid", () => {
    const r = approvedAdds([
      cs({ changes: [add(0, "Foo", "f.ts")] }),
      cs({
        id: "cs-2",
        changes: [
          { type: "delete", elementId: "application.applicationservice.foo" }
        ]
      })
    ]);
    expect(r.approved).toHaveLength(0);
    expect(r.stats.laterDeleted).toBe(1);
  });

  it("needs a source location to find a card", () => {
    const c: RawChange = {
      type: "add",
      elementId: "x.y.z",
      sequenceNumber: 0,
      after: { spec_node_id: "x.y" }
    };
    expect(approvedAdds([cs({ changes: [c] })]).stats.noLocation).toBe(1);
  });

  it("reads who decided from origin", () => {
    expect(deciderOf({ type: "add", origin: { by: "tier1" } })).toBe("tier1");
    expect(deciderOf({ type: "add", origin: { by: "upgrade" } })).toBe(
      "unrecorded"
    );
    expect(deciderOf({ type: "add" })).toBe("unrecorded");
  });
});

describe("matchCard", () => {
  it("matches file (corpus prefix removed) and symbol, and only in the corpus's own repo", () => {
    expect(
      matchCard(
        { file: "cli/src/a.ts", symbol: "Foo" },
        corpusCards,
        SOURCES,
        "dr"
      ).match?.card.id
    ).toBe("a");
    expect(
      matchCard(
        { file: "cli/src/a.ts", symbol: "Foo" },
        corpusCards,
        SOURCES,
        "other"
      ).reason
    ).toBe("no-card");
    expect(
      matchCard(
        { file: "cli/src/a.ts", symbol: "Nope" },
        corpusCards,
        SOURCES,
        "dr"
      ).reason
    ).toBe("no-card");
  });

  it("refuses an ambiguous match and a file card", () => {
    const two: CorpusCard[] = [
      corpusCards[0],
      { corpus: "dr-cli", card: card({ id: "a2" }) }
    ];
    expect(
      matchCard({ file: "cli/src/a.ts", symbol: "Foo" }, two, SOURCES, "dr")
        .reason
    ).toBe("ambiguous");
    const file: CorpusCard[] = [
      { corpus: "dr-cli", card: card({ id: "m", label: "Module" }) }
    ];
    expect(
      matchCard({ file: "cli/src/a.ts", symbol: "Foo" }, file, SOURCES, "dr")
        .reason
    ).toBe("file-card");
  });
});

describe("held-out guard", () => {
  const held = heldOutOf(corpusCards, ["tinkermonkey/viewer-repo"], ["viewer"]);
  const opts = { deciders: ["unrecorded" as const], includeDropped: false };

  it("never trains on a repo that is a held-out corpus's source, card or not", () => {
    const a = approvedAdds([
      cs({
        repo: "viewer-repo",
        changes: [add(0, "Bar", "src/b.ts"), add(1, "Other", "src/zzz.ts")]
      })
    ]).approved;
    const r = buildExamples(a, corpusCards, held, opts, SOURCES);
    expect(r.examples).toHaveLength(0);
    expect(r.counts.heldOutRepo).toBe(2);
  });

  it("excludes a candidate card that is a held-out card by id or by file and qualified name", () => {
    const h = heldOutOf(
      [{ corpus: "viewer", card: card({ id: "a" }) }],
      [],
      ["viewer"]
    );
    expect(leakageOf("dr", corpusCards[0].card, h)).toBe("held-out-card");
    const sym = heldOutOf(
      [{ corpus: "viewer", card: card({ id: "zz" }) }],
      [],
      ["viewer"]
    );
    expect(leakageOf("dr", corpusCards[0].card, sym)).toBe("held-out-card");
    expect(
      leakageOf(
        "dr",
        card({ id: "q", qualified_name: "src.q.Q", file_path: "src/q.ts" }),
        sym
      )
    ).toBeNull();
  });

  it("builds an example from a non-held-out repo, and never from a held-out corpus's cards", () => {
    const a = approvedAdds([
      cs({
        changes: [
          add(0, "Foo", "cli/src/a.ts", "application.applicationcomponent")
        ]
      })
    ]).approved;
    const r = buildExamples(
      a,
      corpusCards.filter((c) => !held.corpora.includes(c.corpus)),
      held,
      opts,
      SOURCES
    );
    expect(r.examples).toHaveLength(1);
    expect(r.examples[0]).toMatchObject({
      card_id: "a",
      layer: "application",
      element_type: "applicationcomponent",
      decision: "kept"
    });
    expect(r.examples.every((e) => e.corpus !== "viewer")).toBe(true);
  });
});

describe("buildExamples", () => {
  const held = heldOutOf([], []);
  const o = {
    deciders: ["unrecorded" as const, "tier1" as const],
    includeDropped: false
  };

  it("collapses repeat approvals of one card and drops a card approved with two placements", () => {
    const same = approvedAdds([
      cs({ changes: [add(0, "Foo", "cli/src/a.ts")] }),
      cs({ id: "cs-2", changes: [add(0, "Foo", "cli/src/a.ts")] })
    ]).approved;
    const r = buildExamples(same, corpusCards, held, o, SOURCES);
    expect(r.examples).toHaveLength(1);
    expect(r.examples[0].changesets).toEqual(["cs-1", "cs-2"]);
    const diff = approvedAdds([
      cs({ changes: [add(0, "Foo", "cli/src/a.ts")] }),
      cs({
        id: "cs-2",
        changes: [
          add(0, "Foo", "cli/src/a.ts", "application.applicationcomponent")
        ]
      })
    ]).approved;
    const d = buildExamples(diff, corpusCards, held, o, SOURCES);
    expect(d.examples).toHaveLength(0);
    expect(d.counts.conflicting).toBe(1);
  });

  it("excludes deciders not asked for, and drops unless asked", () => {
    const a = approvedAdds([
      cs({
        verdicts: { 1: "drop" },
        changes: [
          add(0, "Foo", "cli/src/a.ts", "application.applicationservice", {
            by: "tier0"
          }),
          add(1, "Foo", "cli/src/a.ts")
        ]
      })
    ]).approved;
    const r = buildExamples(a, corpusCards, held, o, SOURCES);
    expect(r.counts).toMatchObject({
      excludedDecider: 1,
      droppedSkipped: 1,
      examples: 0
    });
    const withDrop = buildExamples(
      a,
      corpusCards,
      held,
      { ...o, includeDropped: true },
      SOURCES
    );
    expect(withDrop.examples[0]).toMatchObject({
      layer: "none",
      element_type: null,
      decision: "dropped"
    });
  });
});

describe("split and format", () => {
  it("splits deterministically by card id and seed", () => {
    expect(splitOf("abc", "s", 0.1)).toBe(splitOf("abc", "s", 0.1));
    const n = Array.from({ length: 1000 }, (_, i) =>
      splitOf(`card${i}`, "s", 0.1)
    ).filter((s) => s === "validation").length;
    expect(n).toBeGreaterThan(60);
    expect(n).toBeLessThan(140);
    expect(splitOf("abc", "s", 0)).toBe("train");
  });

  it("writes a chat line whose answer is the approved placement", () => {
    const l = chatLine("state text", { layer: "none", element_type: null });
    expect(l.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant"
    ]);
    expect(l.messages[1].content).toBe("state text");
    expect(JSON.parse(l.messages[2].content)).toEqual({
      layer: "none",
      element_type: null
    });
  });
});
