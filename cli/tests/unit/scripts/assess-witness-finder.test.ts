/**
 * The question bank's witnesses as assess-eval finders (finders.ts `witnessFinder`), and the
 * legacy finders kept behind `--legacy-finders`. The bank-wide test is the free regression test
 * for a bank version: for every `has` witness, cut the relationship it asks for out of a two
 * element model and the witness finder must point back at the hole.
 */
import { describe, expect, it } from "bun:test";
import { loadBank, matches } from "../../../scripts/assess-eval/bank.js";
import { loadCatalog } from "../../../scripts/assess-eval/catalog.js";
import {
  LEGACY_CODE_FINDERS,
  CODE_FINDERS
} from "../../../scripts/assess-eval/code-graph.js";
import {
  LEGACY_MODEL_FINDERS,
  MODEL_FINDERS,
  witnessFinder,
  type FinderContext
} from "../../../scripts/assess-eval/finders.js";
import { buildLedger } from "../../../scripts/assess-eval/ledger-core.js";
import {
  ablate,
  indexModel,
  relKey,
  shapeKey,
  type El,
  type Model,
  type Rel
} from "../../../scripts/assess-eval/model.js";
import {
  finderNames,
  runFinders,
  wantsLegacy
} from "../../../scripts/assess-eval/run.js";
import { applies } from "../../../scripts/assess-eval/witness-core.js";

const catalog = loadCatalog();
const bank = loadBank();

const el = (type: string, name: string): El => ({
  id: `${type}.${name}`,
  type,
  layer: type.split(".")[0],
  name,
  locations: []
});
const modelOf = (els: El[], rels: Rel[]): Model => ({
  name: "fixture",
  dir: "",
  root: "",
  commit: "none",
  elements: new Map(els.map((e) => [e.id, e])),
  rels,
  dangling: 0
});
const ctxOf = (model: Model): FinderContext => {
  const idx = indexModel(model);
  return {
    model,
    idx,
    catalog,
    ledger: buildLedger(model, idx, catalog),
    fleet: []
  };
};
const isConcrete = (t: string) => t !== "" && !t.endsWith(".");

describe("witness finder", () => {
  it("flags the elements that lack the shape, and only those", () => {
    const a = el("product.feature", "a");
    const b = el("product.feature", "b");
    const p = el("product.persona", "p");
    const model = modelOf(
      [a, b, p],
      [{ source: a.id, predicate: "serves", target: p.id }]
    );
    const found = witnessFinder(ctxOf(model));
    const keys = found.map((f) => f.key);
    expect(keys).toContain(shapeKey(b.id, "out", "serves", "product.persona"));
    expect(keys).not.toContain(
      shapeKey(a.id, "out", "serves", "product.persona")
    );
    expect(
      found.every((f) => f.finder === "witness" && f.level === "shape")
    ).toBe(true);
    expect(found.find((f) => f.element === b.id)?.evidence).toMatch(
      /^Q1\/feature-persona:/
    );
  });

  it("names no other type the model lacks, and gives each shape once", () => {
    const a = el("product.feature", "a");
    const found = witnessFinder(ctxOf(modelOf([a], [])));
    expect(found).toEqual([]);
    const p = el("product.persona", "p");
    const twice = witnessFinder(ctxOf(modelOf([a, p], [])));
    const keys = twice.map((f) => f.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("points back at a hole cut in a model, for every `has` witness", () => {
    let tested = 0;
    const missed: string[] = [];
    for (const q of bank.questions)
      for (const w of q.witnesses) {
        if (w.kind !== "has") continue;
        const alt = w.anyOf.find((a) => isConcrete(a.otherType));
        if (!alt) continue;
        const subject = el(w.type, "subject");
        const other = el(alt.otherType, "other");
        const rel: Rel =
          alt.direction === "out"
            ? { source: subject.id, predicate: alt.predicate, target: other.id }
            : {
                source: other.id,
                predicate: alt.predicate,
                target: subject.id
              };
        const whole = modelOf([subject, other], [rel]);
        // The question must apply to this model for its witnesses to run at all.
        if (applies(q, indexModel(whole)) === "no") continue;
        tested++;
        const baseKeys = new Set(witnessFinder(ctxOf(whole)).map((f) => f.key));
        const cut = ablate(whole, new Set([relKey(rel)]));
        const fresh = witnessFinder(ctxOf(cut)).filter(
          (f) => !baseKeys.has(f.key)
        );
        const want = shapeKey(
          subject.id,
          alt.direction,
          alt.predicate,
          alt.otherType
        );
        if (!fresh.some((f) => f.key === want)) missed.push(`${q.id}/${w.id}`);
      }
    expect(tested).toBeGreaterThan(20);
    expect(missed).toEqual([]);
  });

  it("matches layer prefixes and any-type alternatives against the model's types", () => {
    const goal = el("motivation.goal", "g");
    const found = witnessFinder(ctxOf(modelOf([goal], [])));
    // Q2 goal-unreached accepts an incoming supports or realizes from any type; the model has
    // only the goal, so the catalog-allowed sources present are none and nothing is named.
    expect(found.filter((f) => f.element === goal.id)).toEqual([]);
    expect(matches("motivation.goal", "motivation.")).toBe(true);
  });
});

describe("legacy finders", () => {
  it("are out of the default run and in the legacy one", () => {
    const legacy = [
      "review-check",
      "same-symbol",
      "frontier-probe",
      "residual"
    ];
    for (const name of legacy) {
      expect(name in MODEL_FINDERS || name in CODE_FINDERS).toBe(false);
      expect(name in LEGACY_MODEL_FINDERS || name in LEGACY_CODE_FINDERS).toBe(
        true
      );
      expect(finderNames(false)).not.toContain(name);
      expect(finderNames(true)).toContain(name);
    }
    expect(MODEL_FINDERS.witness).toBe(witnessFinder);
  });

  it("run only when asked, and review-check still reads checks.json", () => {
    const a = el("product.feature", "a");
    const p = el("product.persona", "p");
    const model = modelOf([a, p], []);
    const names = (legacy: boolean) => [
      ...runFinders(model, catalog, [], null, legacy).findings.keys()
    ];
    expect(names(false)).toContain("witness");
    expect(names(false)).not.toContain("review-check");
    expect(names(true)).toEqual(
      expect.arrayContaining(["witness", "review-check", "same-symbol"])
    );
    expect(wantsLegacy({})).toBe(false);
    expect(wantsLegacy({ "legacy-finders": true })).toBe(true);
  });
});
