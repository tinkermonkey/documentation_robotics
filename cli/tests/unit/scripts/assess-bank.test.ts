/**
 * The review question bank 0.2 (scripts/assess-eval/questions.json, bank.ts) and the answer-log
 * check (log-check.ts): the bank validates against the compiled spec, covers what the heimdall
 * pilot found it missed (#1304, B1 to B9), and the ledger assignment follows its pins.
 */
import { describe, expect, it } from "bun:test";
import {
  assign,
  loadBank,
  validateBank
} from "../../../scripts/assess-eval/bank.js";
import { loadCatalog } from "../../../scripts/assess-eval/catalog.js";
import {
  checkLog,
  parseLog,
  type LogLine,
  type WitnessFile
} from "../../../scripts/assess-eval/log-check.js";

const bank = loadBank();
const q = (id: string) => bank.questions.find((x) => x.id === id)!;
const witnessIds = (id: string) => q(id).witnesses.map((w) => w.id);

describe("question bank 0.2", () => {
  it("is version 0.2 and valid against the compiled spec", () => {
    expect(bank.version).toBe("0.2");
    expect(validateBank(bank, loadCatalog())).toEqual([]);
  });

  it("rejects a ledgerPairs entry that names no layers", () => {
    const bad = structuredClone(bank);
    bad.questions[0].ledgerPairs = ["nowhere ~ data-model"];
    expect(validateBank(bad, loadCatalog()).join("\n")).toContain(
      "ledgerPairs"
    );
  });

  it("B1: Q10 applies to client-side and supply-chain exposure", () => {
    expect(q("Q10").applies?.code).toMatch(/tabnabbing/);
    expect(q("Q10").applies?.code).toMatch(/tampered/);
  });

  it("B2: Q11 counts dev-mode warnings and benchmarks", () => {
    expect(q("Q11").applies?.code).toMatch(/dev-mode warnings/);
    expect(q("Q11").applies?.code).toMatch(/benchmarks/);
  });

  it("B3: Q5 covers a library's public API through application interfaces", () => {
    expect(q("Q5").applies?.anyType).toContain(
      "application.applicationinterface"
    );
    expect(witnessIds("Q5")).toEqual(
      expect.arrayContaining([
        "interface-exposes",
        "interface-provided",
        "exports-modelled"
      ])
    );
  });

  it("B4: Q7 covers public types", () => {
    expect(q("Q7").question).toMatch(/public type/);
    expect(witnessIds("Q7")).toContain("public-types-modelled");
  });

  it("B5: Q9 covers packaging and distribution", () => {
    expect(q("Q9").question).toMatch(/packaged and distributed/);
    expect(witnessIds("Q9")).toContain("artifact-held");
  });

  it("B6: Q14 asks about quality attributes", () => {
    expect(q("Q14").view).toBe("quality");
    expect(witnessIds("Q14")).toEqual(
      expect.arrayContaining([
        "no-quality-requirements",
        "requirement-satisfied",
        "requirement-checked"
      ])
    );
  });

  it("B7: Q8 covers UI events", () => {
    expect(q("Q8").applies?.anyType).toContain("ux.actioncomponent");
    expect(witnessIds("Q8")).toContain("action-handled");
  });
});

describe("ledger row assignment", () => {
  it("B8: application ~ data-model goes to Q6, not Q8", () => {
    expect(assign(bank, "application", "data-model")).toBe("Q6");
    expect(assign(bank, "data-model", "application")).toBe("Q6");
  });

  it("keeps the narrowest fit for other pairs, and Q14 takes none by fit", () => {
    expect(assign(bank, "data-model", "apm")).toBe("Q8");
    expect(assign(bank, "application", "api")).toBe("Q5");
    expect(assign(bank, "application", "data-store")).toBe("Q7");
    for (const a of ["motivation", "ux", "testing", "apm", "application"])
      for (const b of ["motivation", "ux", "testing", "apm", "application"])
        if (a !== b) expect(assign(bank, a, b)).not.toBe("Q14");
  });
});

const T = (m: number) => `2026-11-28T10:${String(m).padStart(2, "0")}:00Z`;
const good: LogLine[] = [
  { t: T(0), q: "Q7", event: "begin" },
  {
    t: T(1),
    q: "Q7",
    witness: "collection-accessed",
    item: "x",
    verdict: "wired"
  },
  { t: T(2), q: "Q7", witness: "collection-schema", verdict: "not-fired" },
  { t: T(3), q: "Q7", outside: "compose pins Postgres 16", verdict: "outside" },
  { t: T(4), q: "Q7", ledger: "type a.b.c (unused)", verdict: "stale" },
  { t: T(5), q: "Q7", event: "end" }
];
const witnesses: WitnessFile = {
  questions: [
    {
      id: "Q7",
      applies: "yes",
      witnesses: [
        { witness: "collection-accessed", kind: "has", fired: true },
        { witness: "collection-schema", kind: "has", fired: false },
        { witness: "tables-modelled", kind: "code", fired: true }
      ]
    }
  ]
};

describe("log-check", () => {
  it("passes a log with outside, stale and not-fired rows", () => {
    expect(checkLog(good, witnesses)).toEqual([]);
  });

  it("parses lines and reports a line that is not JSON", () => {
    const { lines, errors } = parseLog('{"q":"Q1"}\nnope\n');
    expect(lines).toHaveLength(1);
    expect(errors).toEqual(["line 2: not JSON"]);
  });

  it("flags a missing end, an unknown verdict and two item keys", () => {
    const problems = checkLog(
      [
        { t: T(0), q: "Q7", event: "begin" },
        { t: T(1), q: "Q7", witness: "a", ledger: "b", verdict: "wired" },
        { t: T(2), q: "Q7", witness: "a", verdict: "mystery" }
      ],
      undefined
    ).join("\n");
    expect(problems).toContain("exactly one of");
    expect(problems).toContain('unknown verdict "mystery"');
    expect(problems).toContain("Q7: verdicts but no end line");
  });

  it("flags an outside verdict without its key", () => {
    const problems = checkLog([
      { t: T(0), q: "Q7", event: "begin" },
      { t: T(1), q: "Q7", witness: "a", verdict: "outside" },
      { t: T(2), q: "Q7", event: "end" }
    ]);
    expect(problems.join("\n")).toContain("`outside`");
  });

  it("flags a fired witness with no verdict and an applying question with no begin", () => {
    const problems = checkLog(
      [
        { t: T(0), q: "Q1", event: "begin" },
        { t: T(1), q: "Q1", event: "end" }
      ],
      witnesses
    ).join("\n");
    expect(problems).toContain("Q7: applies but has no begin line");
    expect(problems).toContain(
      "Q7/collection-accessed: fired but has no verdict"
    );
    expect(problems).not.toContain("tables-modelled");
  });

  it("flags a log written afterwards: time going backwards, begin and end at one instant", () => {
    const problems = checkLog([
      { t: T(5), q: "Q7", event: "begin" },
      { t: T(5), q: "Q7", witness: "a", verdict: "wired", item: "x" },
      { t: T(5), q: "Q7", event: "end" },
      { t: T(1), q: "Q8", event: "begin" }
    ]).join("\n");
    expect(problems).toContain("same instant");
    expect(problems).toContain("time goes backwards");
  });

  it("takes a not-applicable question logged between its begin and end", () => {
    const problems = checkLog(
      [
        { t: T(0), q: "Q7", event: "begin" },
        { t: T(0), q: "Q7", verdict: "not-applicable" },
        { t: T(0), q: "Q7", event: "end" }
      ],
      witnesses
    );
    expect(problems).toEqual([]);
  });
});
