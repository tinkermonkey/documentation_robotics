/**
 * Code a range moved or deleted is listed for a decision (#2658).
 *
 * - #2381: a symbol now declared in another file is listed with that file, whether or not the old
 *   file still imports or re-exports it, and its card offers the element the model has.
 * - #2317: an element with a location in a file the range deleted is listed, though another of its
 *   locations is still there.
 *
 * Evidence only: nothing is matched, staged or deleted until the agent decides.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_CALL_GATE } from "../../../src/analyzers/call-evidence.js";
import { extractionConfigFrom, type ExtractionGraph } from "../../../src/analyzers/cards/extract.js";
import { planElements } from "../../../src/analyzers/extraction-plan.js";
import { acceptedDeletes } from "../../../src/analyzers/suggestions.js";
import { tier0RulesFrom } from "../../../src/analyzers/tier0-rules.js";
import type { AnalyzerHeuristic } from "../../../src/analyzers/types.js";

const CBM = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../../spec/dist/analyzers/cbm.json"), "utf-8"));
const CONFIG = extractionConfigFrom(tier0RulesFrom(CBM.heuristics.heuristics as AnalyzerHeuristic[]), Object.values(CBM.edges_by_type), Object.values(CBM.nodes_by_label), DEFAULT_CALL_GATE);

const OLD = "src/extraction-plan.ts";
const NEW = "src/code-matcher.ts";

type Location = { file: string; symbol: string };
const element = (name: string, ...locations: Location[]) => ({
  id: `application.applicationfunction.${name}`,
  layer: "application",
  type: "applicationfunction",
  name,
  status: "active",
  attributes: {},
  sourceReference: { provenance: "manual", locations },
});
const model = (...elements: ReturnType<typeof element>[]) => ({ elements: new Map(elements.map((e) => [e.id, e])), getRelationship: () => undefined }) as any;

const fn = (name: string, file: string, tier0: any = { kind: "decide", layer: "application", type: "applicationfunction", rule: "node-mapping:Function", confidence: "medium" }) =>
  ({
    qualifiedName: `p.${file}.${name}`,
    card: { id: `${file}:${name}`, label: "Function", name, qualified_name: `p.${file}.${name}`, file_path: file, start_line: 1, end_line: 9 },
    facts: { decorator_names: [] },
    tier0,
  }) as any;

const extraction = (symbols: any[], fileSymbols: Record<string, string[]>) =>
  ({
    analyzer: "cbm",
    project: "p",
    config: CONFIG,
    symbols,
    edges: [],
    fileSymbols,
    routes: [],
    summary: { cards: 0, decided: 0, rejected: 0, narrowed: 0, undecided: 0, no_source: 0 },
  }) as unknown as ExtractionGraph;

/** A range: the files it changed, their text now, and the text of each at its base (null: it didn't exist). */
const range = (now: Record<string, string>, base: Record<string, string | null>, deleted: Array<[string, string | null]> = []) => ({
  changes: { base: "base", changed: new Set(Object.keys(now)), deleted: new Map(deleted), fileAtBase: (file: string) => (file in base ? base[file] : now[file] ?? null) } as any,
  fileExists: (file: string) => file in now,
  fileText: (file: string) => now[file] ?? null,
});

const DECLARED = "export function routeKey(s) { return s; }\nexport function plan() { return routeKey('a'); }\n";
const MOVED_TO = "export function routeKey(s) { return s; }\n";
const OLD_FORMS: Array<[string, string]> = [
  ["imports it", `import { routeKey } from "./code-matcher.js";\nexport function plan() { return routeKey('a'); }\n`],
  ["re-exports it", `export { routeKey } from "./code-matcher.js";\nexport function plan() {}\n`],
  ["imports it and exports it again", `import { routeKey } from "./code-matcher.js";\nexport { routeKey };\nexport function plan() {}\n`],
  ["names it only in a comment", `// routeKey lives in code-matcher now\nexport function plan() {}\n`],
  ["no longer names it", `export function plan() {}\n`],
];

const moved = (oldNow: string) =>
  planElements(
    extraction([fn("routeKey", NEW)], { [OLD]: ["plan"], [NEW]: ["routeKey"] }),
    model(element("route-key", { file: OLD, symbol: "routeKey" })),
    range({ [OLD]: oldNow, [NEW]: MOVED_TO }, { [OLD]: DECLARED, [NEW]: null })
  );

describe("a symbol the range moved to another file (#2381)", () => {
  for (const [how, oldNow] of OLD_FORMS) {
    it(`is listed with the file that declares it when the old file ${how}`, () => {
      const plan = moved(oldNow);
      expect(plan.candidateDeletes.map((d) => [d.id, d.file, d.evidence, d.movedTo?.map((m) => m.file)])).toEqual([
        ["application.applicationfunction.route-key", OLD, "symbol-missing", [NEW]],
      ]);
      // Never deleted in bulk, and the card offers the element the model has.
      expect(acceptedDeletes([{ all: true }, { evidence: ["symbol-missing"] }], plan.candidateDeletes).accepted).toEqual([]);
      expect(plan.undecided.map((c) => [c.kind, c.movedFrom?.[0]?.id])).toEqual([["ambiguous", "application.applicationfunction.route-key"]]);
      expect(plan.adds).toEqual([]);
    });
  }

  it("lists the file though no card asks about the symbol there", () => {
    const plan = planElements(
      extraction([], { [OLD]: ["plan"], [NEW]: ["routeKey"] }),
      model(element("route-key", { file: OLD, symbol: "routeKey" })),
      range({ [OLD]: OLD_FORMS[0][1], [NEW]: MOVED_TO }, { [OLD]: DECLARED, [NEW]: null })
    );
    expect(plan.candidateDeletes[0].movedTo).toEqual([{ file: NEW }]);
  });

  it("says nothing of an element whose file still declares it", () => {
    const plan = planElements(
      extraction([fn("routeKey", NEW)], { [OLD]: ["plan"], [NEW]: ["routeKey"] }),
      model(element("route-key", { file: OLD, symbol: "routeKey" })),
      range({ [OLD]: DECLARED, [NEW]: MOVED_TO }, { [OLD]: DECLARED, [NEW]: null })
    );
    expect(plan.candidateDeletes).toEqual([]);
  });

  it("does not take a same-named symbol another file already had for where it went", () => {
    const plan = planElements(
      extraction([], { [OLD]: ["plan"], [NEW]: ["routeKey"] }),
      model(element("route-key", { file: OLD, symbol: "routeKey" })),
      range({ [OLD]: "export function plan() {}\n", [NEW]: `${MOVED_TO}// changed\n` }, { [OLD]: DECLARED, [NEW]: MOVED_TO })
    );
    expect(plan.candidateDeletes.map((d) => [d.evidence, d.movedTo])).toEqual([["symbol-missing", undefined]]);
  });
});

describe("an element with a location in a file the range deleted (#2317)", () => {
  const GONE = "src/clients/elevenlabs.ts";
  const KEPT = "src/clients/async-call.ts";
  const two = element("eleven-labs-api", { file: GONE, symbol: "gptImage2" }, { file: KEPT, symbol: "startAsyncCall" });
  const options = range({ [KEPT]: "export function startAsyncCall() {}\n" }, {}, [[GONE, null]]);

  it("is listed with the location that is still there, and only its id accepts it", () => {
    const plan = planElements(extraction([], { [KEPT]: ["startAsyncCall"] }), model(two), options);
    expect(plan.candidateDeletes.map((d) => [d.id, d.file, d.evidence, d.stillAt])).toEqual([
      [two.id, GONE, "file-deleted", [{ file: KEPT, symbol: "startAsyncCall" }]],
    ]);
    expect(acceptedDeletes([{ all: true }, { files: [GONE] }], plan.candidateDeletes).accepted).toEqual([]);
    expect(acceptedDeletes([{ ids: [two.id] }], plan.candidateDeletes).accepted.map((d) => d.id)).toEqual([two.id]);
  });

  it("is listed when the location still there is a symbol the run matched to it", () => {
    const plan = planElements(extraction([fn("startAsyncCall", KEPT)], { [KEPT]: ["startAsyncCall"] }), model(two), options);
    expect(plan.candidateDeletes.map((d) => [d.id, d.file, d.stillAt?.map((l) => l.file)])).toEqual([[two.id, GONE, [KEPT]]]);
  });
});
