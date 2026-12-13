/**
 * The completeness question suites (scripts/classify-eval/lib/completeness.ts, #2003): the format
 * validator, the evidence-path check, the fingerprint, and the committed suites of the held-out corpora.
 * The format tests use synthetic suites; the last block only checks the committed suites' shape.
 */
import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bankIdsFrom,
  checkEvidencePaths,
  loadSuite,
  suiteFingerprint,
  SUITE_FORMAT,
  validateSuite,
  type CompletenessSuite,
} from "../../../scripts/classify-eval/lib/completeness.js";
import { corporaWithRole } from "../../../scripts/classify-eval/lib/corpora.js";

const HARNESS = path.resolve(import.meta.dir, "../../../scripts/classify-eval");
const BANK = bankIdsFrom(path.join(HARNESS, "..", "assess-eval", "questions.json"));

function suite(over: Partial<CompletenessSuite> = {}): CompletenessSuite {
  return {
    format: SUITE_FORMAT,
    corpus: "demo",
    source_repository: "acme/demo",
    source_commit: "a".repeat(40),
    version: 1,
    held_out: true,
    note: "Held out: never read while writing rules.",
    questions: [
      {
        id: "api-01",
        area: "api",
        question: "Which HTTP endpoints does the server expose, and who calls them?",
        yes_when: "Every route registered in src/routes.ts, with the web client as caller.",
        evidence: [
          { kind: "file", ref: "src/routes.ts", note: "route table" },
          { kind: "route", ref: "GET /v1/items" },
        ],
        bank: "Q5",
        layers: ["api", "application"],
      },
      {
        id: "data-01",
        area: "data",
        question: "Where is each kind of record stored?",
        yes_when: "The items and users tables and the code that reads and writes each.",
        evidence: [
          { kind: "dir", ref: "migrations" },
          { kind: "symbol", ref: "src/store.ts#ItemStore" },
          { kind: "table", ref: "items" },
        ],
      },
    ],
    ...over,
  };
}

describe("validateSuite", () => {
  it("accepts a well-formed suite", () => {
    expect(validateSuite(suite(), BANK)).toEqual([]);
  });

  it("requires the held-out mark, the format, a full commit and a positive version", () => {
    const errors = validateSuite({ ...suite(), held_out: false, format: "x", source_commit: "abc", version: 0 });
    expect(errors).toContain("suite: held_out must be true");
    expect(errors.some((e) => e.includes("format"))).toBe(true);
    expect(errors.some((e) => e.includes("source_commit"))).toBe(true);
    expect(errors.some((e) => e.includes("version"))).toBe(true);
  });

  it("rejects unknown keys at every level, so a typo can't pass silently", () => {
    const s = suite();
    const raw = {
      ...s,
      extra: 1,
      questions: [{ ...s.questions[0], yesWhen: "x", evidence: [{ kind: "file", ref: "a.ts", path: "a.ts" }] }],
    };
    const errors = validateSuite(raw);
    expect(errors).toContain('suite: unknown key "extra"');
    expect(errors.some((e) => e.includes('unknown key "yesWhen"'))).toBe(true);
    expect(errors.some((e) => e.includes('unknown key "path"'))).toBe(true);
  });

  it("ids are <area>-<NN>, start with their own area and are unique", () => {
    const s = suite();
    const q = s.questions[0];
    expect(validateSuite(suite({ questions: [{ ...q, id: "api1" }] })).some((e) => e.includes("<area>-<NN>"))).toBe(true);
    expect(validateSuite(suite({ questions: [{ ...q, id: "data-07" }] })).some((e) => e.includes('its area and a number, "api-<NN>"'))).toBe(
      true
    );
    expect(validateSuite(suite({ questions: [q, q] })).some((e) => e.includes("duplicate id"))).toBe(true);
  });

  it("a question is a question, with a real yes criterion, a known area and evidence", () => {
    const q = suite().questions[0];
    const errors = validateSuite(
      suite({ questions: [{ ...q, question: "List the endpoints.", yes_when: "complete", evidence: [] }] })
    );
    expect(errors.some((e) => e.includes('ending in "?"'))).toBe(true);
    expect(errors.some((e) => e.includes("yes_when"))).toBe(true);
    expect(errors.some((e) => e.includes("evidence must be a non-empty array"))).toBe(true);
    expect(
      validateSuite(suite({ questions: [{ ...q, id: "misc-01", area: "misc" as never }] })).some((e) =>
        e.includes("area must be one of")
      )
    ).toBe(true);
  });

  it("checks evidence kinds, relative paths and symbol refs", () => {
    const q = suite().questions[0];
    const errors = validateSuite(
      suite({
        questions: [
          {
            ...q,
            evidence: [
              { kind: "url" as never, ref: "x" },
              { kind: "file", ref: "/etc/passwd" },
              { kind: "dir", ref: "../outside" },
              { kind: "symbol", ref: "src/a.ts" },
            ],
          },
        ],
      })
    );
    expect(errors.some((e) => e.includes("evidence[0]: kind must be one of"))).toBe(true);
    expect(errors.some((e) => e.includes("evidence[1]: ref must be a path relative"))).toBe(true);
    expect(errors.some((e) => e.includes("evidence[2]: ref must be a path relative"))).toBe(true);
    expect(errors.some((e) => e.includes("evidence[3]: a symbol ref is path#Name"))).toBe(true);
  });

  it("detail is optional, and non-empty when given", () => {
    const q = suite().questions[0];
    expect(validateSuite(suite({ questions: [{ ...q, detail: "The router also mounts /healthz." }] }))).toEqual([]);
    expect(validateSuite(suite({ questions: [{ ...q, detail: " " }] })).some((e) => e.includes("detail, when given"))).toBe(
      true
    );
  });

  it("a bank id must exist in the generic bank, and layers must be canonical", () => {
    const q = suite().questions[0];
    const errors = validateSuite(suite({ questions: [{ ...q, bank: "Q99", layers: ["data_model"] }] }), BANK);
    expect(errors.some((e) => e.includes("Q99 is not in the generic bank"))).toBe(true);
    expect(errors.some((e) => e.includes('unknown layer "data_model"'))).toBe(true);
    const twice = validateSuite(suite({ questions: [{ ...q, layers: ["api", "api"] }] }), BANK);
    expect(twice.some((e) => e.includes('layer "api" is listed twice'))).toBe(true);
  });

  it("an id is its own area and a number, not a longer name that starts with it", () => {
    const q = suite().questions[0];
    const errors = validateSuite(suite({ questions: [{ ...q, id: "api-flows-01" }] }));
    expect(errors.some((e) => e.includes('id must be its area and a number, "api-<NN>"'))).toBe(true);
  });
});

describe("checkEvidencePaths", () => {
  it("reports a missing path and a file named as a dir, and passes what exists", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "completeness-"));
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src", "routes.ts"), "");
    writeFileSync(path.join(root, "migrations"), ""); // a file where the suite says dir
    const errors = checkEvidencePaths(suite(), root);
    expect(errors).toEqual([
      "data-01: migrations is a file, not a dir",
      "data-01: symbol src/store.ts does not exist",
    ]);
  });

  it("reports a symbol whose name does not appear in its file", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "completeness-"));
    mkdirSync(path.join(root, "src"));
    mkdirSync(path.join(root, "migrations"));
    writeFileSync(path.join(root, "src", "routes.ts"), "");
    writeFileSync(path.join(root, "src", "store.ts"), "export class ItemStre {}");
    expect(checkEvidencePaths(suite(), root)).toEqual(["data-01: ItemStore does not appear in src/store.ts"]);
    writeFileSync(path.join(root, "src", "store.ts"), "export class ItemStoreFactory {}"); // a longer name
    expect(checkEvidencePaths(suite(), root)).toEqual(["data-01: ItemStore does not appear in src/store.ts"]);
    writeFileSync(path.join(root, "src", "store.ts"), "export class ItemStore {}");
    expect(checkEvidencePaths(suite(), root)).toEqual([]);
  });

  it("reports a path that a link leads outside the clone", () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), "completeness-outside-"));
    writeFileSync(path.join(outside, "store.ts"), "export class ItemStore {}");
    const root = mkdtempSync(path.join(os.tmpdir(), "completeness-"));
    mkdirSync(path.join(root, "src"));
    mkdirSync(path.join(root, "migrations"));
    writeFileSync(path.join(root, "src", "routes.ts"), "");
    symlinkSync(path.join(outside, "store.ts"), path.join(root, "src", "store.ts"));
    const errors = checkEvidencePaths(suite(), root);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toStartWith("data-01: src/store.ts leads outside the clone");
  });
});

describe("suiteFingerprint", () => {
  it("changes with a question, not with key order or the note", () => {
    const a = suite();
    const reordered = JSON.parse(JSON.stringify({ questions: a.questions, ...a, note: "another note" })) as CompletenessSuite;
    expect(suiteFingerprint(reordered)).toBe(suiteFingerprint(a));
    const edited = suite();
    edited.questions[0].yes_when += " And the mobile client.";
    expect(suiteFingerprint(edited)).not.toBe(suiteFingerprint(a));
    expect(suiteFingerprint(a)).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("loadSuite", () => {
  it("throws with every problem, and checks the suite against the corpus's meta.json", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "completeness-data-"));
    mkdirSync(path.join(dir, "demo", "completeness"), { recursive: true });
    writeFileSync(path.join(dir, "demo", "meta.json"), JSON.stringify({ source_commit: "b".repeat(40) }));
    writeFileSync(path.join(dir, "demo", "completeness", "suite.json"), JSON.stringify(suite()));
    expect(() => loadSuite(dir, "demo")).toThrow("source_commit is not meta.json's");
    expect(() => loadSuite(dir, "absent")).toThrow("no suite at");
  });

  it("checks the corpus and repository too, and requires a meta.json that names the commit", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "completeness-data-"));
    mkdirSync(path.join(dir, "demo", "completeness"), { recursive: true });
    const meta = path.join(dir, "demo", "meta.json");
    const file = path.join(dir, "demo", "completeness", "suite.json");
    writeFileSync(file, JSON.stringify(suite()));
    expect(() => loadSuite(dir, "demo")).toThrow("must exist and name the corpus's source_commit");
    writeFileSync(meta, JSON.stringify({ source_repository: "acme/other", source_commit: "a".repeat(40) }));
    expect(() => loadSuite(dir, "demo")).toThrow("source_repository is not meta.json's acme/other");
    writeFileSync(meta, JSON.stringify({ source_repository: "acme/demo", source_commit: "a".repeat(40) }));
    expect(loadSuite(dir, "demo").corpus).toBe("demo");
    writeFileSync(file, JSON.stringify(suite({ corpus: "other" })));
    expect(() => loadSuite(dir, "demo")).toThrow('corpus "other" is not "demo"');
  });

  it("names the file when it is not valid JSON", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "completeness-data-"));
    mkdirSync(path.join(dir, "demo", "completeness"), { recursive: true });
    const file = path.join(dir, "demo", "completeness", "suite.json");
    writeFileSync(file, "{ not json");
    expect(() => loadSuite(dir, "demo")).toThrow(`demo: ${file}:`);
  });
});

/**
 * Each committed suite's version and fingerprint. An edit to a suite changes its fingerprint, so this
 * fails until the edit bumps the suite's version and records both here (README: "bumped on any edit").
 */
const COMMITTED: Record<string, { version: number; fingerprint: string }> = {
  "jaeger-ui": { version: 1, fingerprint: "3cad2650bc7fc4fb" },
  miniflux: { version: 1, fingerprint: "54ec86e884fa6218" },
  umami: { version: 1, fingerprint: "588eb7c03ea6e6aa" },
};

describe("the committed suites of the held-out corpora", () => {
  const dataDir = path.join(HARNESS, "data");
  it("every held-out corpus has a suite, and no other corpus does", () => {
    expect(Object.keys(COMMITTED).sort()).toEqual(corporaWithRole("held-out", dataDir).sort());
  });
  for (const corpus of corporaWithRole("held-out", dataDir))
    it(`${corpus}: valid, held out, pinned to the corpus's commit, and versioned with its fingerprint`, () => {
      const s = loadSuite(dataDir, corpus, BANK);
      expect(s.held_out).toBe(true);
      expect(s.questions.length).toBeGreaterThan(0);
      expect({ version: s.version, fingerprint: suiteFingerprint(s) }).toEqual(COMMITTED[corpus]);
    });
});
