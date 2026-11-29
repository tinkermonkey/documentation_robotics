/**
 * Question set dr-qset-1 against the harness it was ported from.
 *
 * tests/fixtures/classifier/dr-qset-1/ was captured from the classify-eval harness before the port
 * (see `note` in spec-snapshot.json): the exact request bodies `callClef` sent for 20 dr-cli cards
 * spanning Tier-0 narrowing, the kind rule and no rule, and the spec input it built criteria from.
 * The ported builders must produce the same bytes from the same input.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { CloudflareWorkersAiModel } from "../../../../src/analyzers/classifier/decision-model/adapters/cloudflare-workers-ai.js";
import {
  CURRENT_QSET,
  CURRENT_QSET_ID,
  NONE_OPTION,
  QSETS,
  qsetById,
  qsetVariantId,
  specCriteriaFromLayers,
  v1,
  v2,
  v3,
  loadSpecCriteria,
  type LayerInfo,
  type Narrowing,
  type QsetModule,
  type StateCard,
} from "../../../../src/analyzers/classifier/index.js";

const FIXTURES = path.join(import.meta.dir, "../../../fixtures/classifier/dr-qset-1");

interface FixtureCard {
  category: string;
  tier0_rule: string | null;
  narrow: Narrowing | null;
  card: StateCard & { id: string };
}
interface FixtureRequest {
  card_id: string;
  category: string;
  stage: 1 | 2;
  layer: string | null;
  criteria: "full" | "core";
  asked?: boolean;
  body: string;
}

const readJsonl = <T>(file: string): T[] =>
  readFileSync(path.join(FIXTURES, file), "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as T);

const snapshot = JSON.parse(readFileSync(path.join(FIXTURES, "spec-snapshot.json"), "utf8")) as { layers: LayerInfo[] };
const cards = new Map(readJsonl<FixtureCard>("cards.jsonl").map((c) => [c.card.id, c]));
const requests = readJsonl<FixtureRequest>("requests.jsonl");
// The fixture was captured before layer criteria left out the "Modelling rules:" paragraphs: keep them.
const full = specCriteriaFromLayers(snapshot.layers, "full", undefined, { layerRules: "keep" });
const core = specCriteriaFromLayers(snapshot.layers, "core", undefined, { layerRules: "keep" });
const clef = new CloudflareWorkersAiModel({
  model: "clef",
  credentials: { accountId: "acct", apiToken: "tok" },
  fetch: () => Promise.reject(new Error("no network in tests")),
});

/** The request body a question set builds for a fixture request (dr-qset-1 by default: the ported code). */
function bodyFor(r: FixtureRequest, qset: QsetModule = v1): string {
  const c = cards.get(r.card_id)!;
  const state = qset.stateOf(c.card);
  const narrow = c.narrow ?? undefined;
  const spec = r.criteria === "core" ? core : full;
  const questions = r.stage === 1 ? qset.stage1Questions(spec, narrow) : qset.stage2Questions(spec, r.layer!, c.card.label, true, narrow);
  return clef.requestBody(state, questions);
}

/** The digest of a question set's request bodies for the fixture requests. */
function digestOf(qset: QsetModule): string {
  const hash = createHash("sha256");
  for (const r of requests) hash.update(bodyFor(r, qset)).update("\n");
  return hash.digest("hex");
}

/**
 * The digest of the question builders' output for the fixture cards. Pinned per question set id:
 * an edit to `qset/` or `state.ts` that changes what is sent must also change QSET_ID (and this pin).
 */
const QSET_DIGESTS: Record<string, string> = {
  "dr-qset-1": "3cad0b4ae90b4e1402bd97b54aacd0b266f3113f5e193c6d4809fd6167af3e5e",
  "dr-qset-2": "9b416dc54697b9a324e1e7cc93e18d55d0587f0670548d9f4a1e924bc554efea",
  "dr-qset-3": "14a68d5a7f08306bc538e29db4833ae295f091f1bf8628533b3b2fb25493c4d2",
};

/**
 * The fixture's spec predates application.message, so on it dr-qset-3 differs from dr-qset-2 only by the Class kind list (applicationfunction). The
 * same fixture cards against a spec that has the type: pinned per set too, and dr-qset-3 differs.
 */
const withMessage = specCriteriaFromLayers(
  snapshot.layers.map((l) =>
    l.id === "application" ? { ...l, types: [...l.types, { ...l.types.find((t) => t.id === "dataobject")!, id: "message", specNodeId: "application.message", title: "Message" }] } : l
  ),
  "full",
  undefined,
  { layerRules: "keep" }
);
function digestWithMessage(qset: QsetModule): string {
  const hash = createHash("sha256");
  for (const r of requests) {
    if (r.stage !== 2) continue;
    const c = cards.get(r.card_id)!;
    const q = qset.stage2Questions(withMessage, r.layer!, c.card.label, true, c.narrow ?? undefined);
    hash.update(clef.requestBody(qset.stateOf(c.card), q)).update("\n");
  }
  return hash.digest("hex");
}
const KIND_DIGESTS: Record<string, string> = { "dr-qset-1": "f4575c69f09bb5779e03c488fcf02c2aabb15b7f44704fd8e712143d0e030fbf", "dr-qset-2": "307a06eaae3d199c5fd91336264c7450c6dbe3401317d92fc9ae4197f438ef83", "dr-qset-3": "c97a605386cbd9fce66de5986752291696e89cd6c55e598fce9638861ea34880" };

describe("dr-qset-1 request parity with the harness", () => {
  test("the fixture spans narrowed, kind-narrowed and no-rule cards", () => {
    const categories = new Set([...cards.values()].map((c) => c.category));
    expect(categories).toEqual(new Set(["tier0-narrowed", "tier0-narrowed-none", "kind-narrowed", "no-rule-other-layer", "no-rule-none"]));
    expect(cards.size).toBe(20);
    expect(requests.filter((r) => r.stage === 2).length).toBeGreaterThan(10);
  });

  for (const r of requests) {
    test(`${r.card_id} stage ${r.stage}${r.layer ? ` (${r.layer})` : ""}${r.criteria === "core" ? " core" : ""} is byte-identical`, () => {
      expect(bodyFor(r)).toBe(r.body);
    });
  }

});

describe("question set ids", () => {
  for (const [id, qset] of Object.entries(QSETS)) {
    test(`${id}: the question builders' digest is pinned to its QSET_ID`, () => {
      expect(qset.QSET_ID).toBe(id);
      expect(digestOf(qset)).toBe(QSET_DIGESTS[id]);
    });
  }

  for (const [id, qset] of Object.entries(QSETS)) {
    test(`${id}: the kind-narrowed requests against a spec with application.message are pinned`, () => {
      expect(digestWithMessage(qset)).toBe(KIND_DIGESTS[id]);
    });
  }

  test("every question set sends something different (on the spec that has application.message)", () => {
    const digests = Object.values(QSETS).map(digestWithMessage);
    expect(new Set(digests).size).toBe(digests.length);
  });

  test("the current question set is a known one", () => {
    expect(QSETS[CURRENT_QSET_ID]).toBe(CURRENT_QSET);
    expect(qsetById(CURRENT_QSET_ID)).toBe(CURRENT_QSET);
    expect(() => qsetById("dr-qset-0")).toThrow("Unknown question set dr-qset-0");
  });
});

describe("dr-qset-1 questions", () => {
  test("stage 1 asks layer, significance and six concerns, none last among the layers", () => {
    const q = v1.stage1Questions(full);
    expect(Object.keys(q)).toEqual([
      "layer",
      "significance",
      "concern_authentication",
      "concern_authorization",
      "concern_data_persistence",
      "concern_external_integration",
      "concern_observability",
      "concern_user_interface",
    ]);
    const layer = q.layer;
    expect(layer.type).toBe("choice");
    if (layer.type !== "choice") return;
    expect(Object.keys(layer.criteria)).toHaveLength(14);
    expect(Object.keys(layer.criteria).at(-1)).toBe(NONE_OPTION);
    expect(q.significance.type === "score" && q.significance.criteria.length).toBe(5);
  });

  test("Tier-0 narrowing restricts the layers and keeps none", () => {
    const q = v1.stage1Questions(full, [{ layer: "application", type: "dataobject" }, { layer: "data-model", type: null }]);
    const layer = q.layer;
    if (layer.type !== "choice") throw new Error("layer is a choice");
    expect(Object.keys(layer.criteria)).toEqual(["application", "data-model", NONE_OPTION]);
    expect(layer.instructions).toContain("Only the layers this kind of symbol can belong to are listed.");
  });

  test("stage 2: Tier-0 types win over the kind rule; a layer-wide narrowing falls back to the kind rule", () => {
    const narrowed = v1.stage2Questions(full, "application", "Class", true, [{ layer: "application", type: "dataobject" }]).element_type;
    if (narrowed.type !== "choice") throw new Error("element_type is a choice");
    expect(Object.keys(narrowed.criteria)).toEqual(["dataobject", NONE_OPTION]);
    expect(narrowed.instructions).toContain("Only the element types this symbol can be are listed.");

    const wide = v1.stage2Questions(full, "application", "Function", true, [{ layer: "application", type: null }]).element_type;
    if (wide.type !== "choice") throw new Error("element_type is a choice");
    expect(Object.keys(wide.criteria).sort()).toEqual([...v1.KIND_CANDIDATES.application.Function, NONE_OPTION].sort());
    expect(wide.instructions).toContain("The symbol is a Function;");
  });

  test("stage 2 outside the kind rule's layers offers every type of the layer and none", () => {
    const q = v1.stage2Questions(full, "data-model", "Class", true).element_type;
    if (q.type !== "choice") throw new Error("element_type is a choice");
    const layer = snapshot.layers.find((l) => l.id === "data-model")!;
    expect(Object.keys(q.criteria)).toEqual([...layer.types.map((t) => t.id), NONE_OPTION]);
  });

  test("stage 2 is asked only for a real layer with at least two options", () => {
    expect(v1.asksStage2(NONE_OPTION, v1.stage2Questions(full, "application"))).toBe(false);
    expect(v1.asksStage2("application", v1.stage2Questions(full, "application"))).toBe(true);
    expect(v1.asksStage2("no-such-layer", v1.stage2Questions(full, "no-such-layer"))).toBe(false);
  });

  test("the narrowing key is sorted and order-free", () => {
    expect(v1.narrowingKey([{ layer: "b", type: "x" }, { layer: "a", type: null }])).toEqual(["a.*", "b.x"]);
    expect(v1.narrowingKey([{ layer: "a", type: null }, { layer: "b", type: "x" }])).toEqual(["a.*", "b.x"]);
    expect(v1.narrowingKey(undefined)).toBeNull();
  });

  test("harness variants get their own ids", () => {
    expect(qsetVariantId()).toBe("dr-qset-2");
    expect(qsetVariantId({ criteria: "core" }, "dr-qset-1")).toBe("dr-qset-1+core");
    expect(qsetVariantId({ criteria: "core" })).toBe("dr-qset-2+core");
    expect(qsetVariantId({ criteria: "core", facts: true, charter: "short" })).toBe("dr-qset-2+core+facts+charter-short");
  });
});

describe("dr-qset-3 questions (issue #1148)", () => {
  // The fixture spec predates application.message, so these use the bundled spec.
  const typesOf = async (qset: QsetModule, kind: string, narrow?: Narrowing): Promise<string[]> => {
    const spec = await loadSpecCriteria();
    const q = qset.stage2Questions(spec, "application", kind, true, narrow).element_type;
    if (q.type !== "choice") throw new Error("element_type is a choice");
    return Object.keys(q.criteria);
  };

  test("offers application.message and applicationfunction to a class, as candidates among the others", async () => {
    expect(await typesOf(v3, "Class")).toContain("message");
    expect(await typesOf(v3, "Class")).toContain("applicationfunction");
    expect(await typesOf(v2, "Class")).not.toContain("applicationfunction");
    expect(await typesOf(v2, "Class")).not.toContain("message");
    expect((await typesOf(v3, "Class")).length).toBe((await typesOf(v2, "Class")).length + 2);
  });

  test("a Module (a file) gets no new option: Tier 1 is never asked about one", async () => {
    expect(v3.KIND_CANDIDATES.application.Module).toEqual(v2.KIND_CANDIDATES.application.Module);
  });

  test("only adds: every type dr-qset-2 offers is still offered, and nothing else changes", async () => {
    for (const kind of ["Class", "Module", "Interface", "Function", "Method"]) {
      const before = await typesOf(v2, kind);
      const after = await typesOf(v3, kind);
      for (const t of before) expect(after).toContain(t);
    }
    expect(v3.KIND_CANDIDATES.application.Interface).toEqual(v2.KIND_CANDIDATES.application.Interface);
    expect(v3.KIND_CANDIDATES.application.Function).toEqual(v2.KIND_CANDIDATES.application.Function);
    expect(v3.KIND_CANDIDATES.application.Method).toEqual(v2.KIND_CANDIDATES.application.Method);
    expect(v3.KIND_CANDIDATES.application.Class).toContain("applicationfunction"); // a class that wraps one handler entry point (proposal 6bf85a7b)
    expect(v3.stateOf).toBeDefined();
    expect(v3.STATE_OPTIONS).toEqual(v2.STATE_OPTIONS);
  });

  test("a Tier-0 rule that names types still replaces the list, and none is always an answer", async () => {
    expect(await typesOf(v3, "Class", [{ layer: "application", type: "dataobject" }])).toEqual(["dataobject", NONE_OPTION]);
    expect(await typesOf(v3, "Class")).toContain(NONE_OPTION);
  });

  test("stage 1 is dr-qset-2's, and dr-qset-3 is registered but not the set Tier 1 asks", () => {
    const spec = full;
    expect(JSON.stringify(v3.stage1Questions(spec))).toBe(JSON.stringify(v2.stage1Questions(spec)));
    expect(QSETS["dr-qset-3"]).toBe(v3);
    expect(CURRENT_QSET_ID).toBe("dr-qset-2");
    expect(qsetVariantId({}, "dr-qset-3")).toBe("dr-qset-3");
  });
});
