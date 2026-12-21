/**
 * Unit tests for matchPlannedElements, the one matcher changeset_verify pairs planned and built elements with.
 */
import { describe, it, expect } from "bun:test";
import { matchPlannedElements } from "../../../src/core/changeset-matching.js";
import type { BuiltSide, Plan, PlannedElementChange, VerifyElement } from "../../../src/core/changeset-verify.js";

const el = (id: string, extra: Partial<VerifyElement> & { file?: string; symbol?: string } = {}): VerifyElement => {
  const [layer, type, ...rest] = id.split(".");
  const { file, symbol, ...more } = extra;
  return {
    id,
    layer,
    type,
    name: rest.join("."),
    attributes: {},
    ...(file ? { sourceReference: { provenance: "extracted" as const, locations: [{ file, ...(symbol ? { symbol } : {}) }] } } : {}),
    ...more,
  };
};
const plan = (...elements: VerifyElement[]): Plan => ({
  label: "plan",
  elements: elements.map((e): PlannedElementChange => ({ ...e, op: "add" })),
  relationships: [],
  notes: [],
  baseElementIds: [],
});
const built = (...elements: VerifyElement[]): BuiltSide => ({ label: "b", kind: "changeset", elements, relationships: [], changedElements: elements, notes: [] });

describe("matchPlannedElements, a planned test file sketch (#1364)", () => {
  const sketch = (id: string, file: string, symbol?: string) => el(id, { file, symbol });
  it("pairs a sketch that names a test file with the per-test sketches built in it, as a group", () => {
    const tests = [
      sketch("testing.testcasesketch.a-loads", "t.test.ts", "suite > loads"),
      sketch("testing.testcasesketch.b-saves", "t.test.ts", "suite > saves"),
      sketch("testing.testcasesketch.c-other", "u.test.ts", "suite > other"),
    ];
    const { pairs, ambiguous } = matchPlannedElements(plan(sketch("testing.testcasesketch.suite", "t.test.ts")), built(...tests));
    expect(pairs.get("testing.testcasesketch.suite")).toMatchObject({
      match: "probable",
      group: ["testing.testcasesketch.a-loads", "testing.testcasesketch.b-saves"],
    });
    expect(ambiguous.has("testing.testcasesketch.suite")).toBe(false);
  });

  it("leaves a sketch that names a symbol, or one test only, to the other tiers", () => {
    const one = matchPlannedElements(plan(sketch("testing.testcasesketch.suite", "t.test.ts")), built(sketch("testing.testcasesketch.a", "t.test.ts", "suite > a")));
    expect(one.pairs.get("testing.testcasesketch.suite")?.group).toBeUndefined();
    const named = matchPlannedElements(
      plan(sketch("testing.testcasesketch.suite", "t.test.ts", "suite > gone")),
      built(sketch("testing.testcasesketch.a", "t.test.ts", "suite > a"), sketch("testing.testcasesketch.b", "t.test.ts", "suite > b"))
    );
    expect(named.pairs.get("testing.testcasesketch.suite")?.group).toBeUndefined();
  });

  it("does not group other element types", () => {
    const { pairs } = matchPlannedElements(
      plan(sketch("api.operation.all", "r.ts")),
      built(sketch("api.operation.a", "r.ts", "a"), sketch("api.operation.b", "r.ts", "b"))
    );
    expect(pairs.get("api.operation.all")?.group).toBeUndefined();
  });
});

describe("matchPlannedElements", () => {
  it("pairs by file and symbol exactly, among several elements of one file (#1318)", () => {
    const { pairs } = matchPlannedElements(
      plan(el("api.operation.upload", { file: "s.ts", symbol: "putFile" })),
      built(el("api.operation.a", { file: "s.ts", symbol: "getFile" }), el("api.operation.b", { file: "s.ts", symbol: "putFile" }))
    );
    expect(pairs.get("api.operation.upload")).toMatchObject({ built: "api.operation.b", match: "exact", bySource: true });
  });

  it("offers a symbol several planned elements name as probable, never exact", () => {
    const { pairs } = matchPlannedElements(
      plan(el("api.operation.create-order", { file: "r.ts", symbol: "router" }), el("api.operation.list-orders", { file: "r.ts", symbol: "router" })),
      built(el("api.operation.get-orders", { file: "r.ts", symbol: "router" }))
    );
    const taken = [...pairs.values()];
    expect(taken).toHaveLength(1);
    expect(taken[0].match).toBe("probable");
    expect(taken[0].reason).toContain("confirm which is which");
  });

  it("does not pair on a symbol alone: another file is another element", () => {
    const { pairs } = matchPlannedElements(
      plan(el("api.operation.upload", { file: "s.ts", symbol: "putFile" })),
      built(el("api.operation.b", { file: "other.ts", symbol: "putFile" }))
    );
    expect(pairs.has("api.operation.upload")).toBe(false);
  });

  it("offers a file-and-symbol pair built as another type as probable", () => {
    const { pairs } = matchPlannedElements(
      plan(el("data-model.objectschema.x", { file: "s.ts", symbol: "X" })),
      built(el("data-model.entity.y", { file: "s.ts", symbol: "X" }))
    );
    expect(pairs.get("data-model.objectschema.x")).toMatchObject({ match: "probable" });
  });

  it("leaves several same-file candidates ambiguous when nothing tells them apart", () => {
    const m = matchPlannedElements(
      plan(el("api.operation.upload", { file: "s.ts" })),
      built(el("api.operation.a", { file: "s.ts" }), el("api.operation.b", { file: "s.ts" }))
    );
    expect(m.pairs.size).toBe(0);
    expect(m.ambiguous.get("api.operation.upload")).toHaveLength(2);
  });

  it("takes an element that was there before the plan for no planned add", () => {
    const p = plan(el("api.operation.upload", { file: "s.ts", symbol: "putFile" }));
    p.baseElementIds = ["api.operation.old"];
    const m = matchPlannedElements(p, built(el("api.operation.old", { file: "s.ts", symbol: "putFile" })));
    expect(m.pairs.size).toBe(0);
  });
});

import { explainUnknownId } from "../../../src/core/source-reference-adoption.js";
import { declaredSymbol } from "../../../src/core/build-evidence.js";

describe("explainUnknownId (#1253)", () => {
  const empty = { matched: [], divergent: [], missing: [], unverifiable: [], unplanned: [], deletionsNotDone: [] };
  it("says why an id names nothing to copy", () => {
    const elements = {
      ...empty,
      matched: [{ planned: "a.b.c", built: "a.b.d", op: "add" as const, match: "probable" as const }],
      missing: [{ planned: "a.b.e", layer: "a", type: "b", name: "e", op: "add" as const, reason: "x" }],
    };
    expect(explainUnknownId("a.b.c", elements)).toContain("nothing to copy");
    expect(explainUnknownId("a.b.e", elements)).toContain("references");
    expect(explainUnknownId("a.b.zzz", elements)).toContain("not a planned element");
  });
});

describe("declaredSymbol (#1429)", () => {
  const element = { id: "data-model.objectschema.t", name: "t", sourceReference: { provenance: "manual" as const, locations: [{ file: "src/t.py", symbol: "parse_t" }] } };
  it("finds the symbol as a whole word outside comments", () => {
    expect(declaredSymbol(element, [{ file: "src/t.py", text: "x = 1\ndef parse_t(d):\n  pass\n" }])).toMatchObject({ symbol: "parse_t", line: 2 });
  });
  it("ignores a comment, a longer word and another file", () => {
    expect(declaredSymbol(element, [{ file: "src/t.py", text: "# parse_t\nparse_to = 1\n" }])).toBeNull();
    expect(declaredSymbol(element, [{ file: "other.py", text: "def parse_t(): pass" }])).toBeNull();
  });
});

describe("declaredSymbol, quoted names", () => {
  it("does not take a quoted string for the symbol", () => {
    const element = { id: "a.b.c", name: "c", sourceReference: { provenance: "manual" as const, locations: [{ file: "s.ts", symbol: "AuditLog" }] } };
    expect(declaredSymbol(element, [{ file: "s.ts", text: 'log("AuditLog")' }])).toBeNull();
  });
});

describe("declaredSymbol, declarations only", () => {
  const sym = (symbol: string) => ({ id: "a.b.c", name: "c", sourceReference: { provenance: "manual" as const, locations: [{ file: "s.ts", symbol }] } });
  it("takes a declaration, not an import or a call", () => {
    expect(declaredSymbol(sym("formatDate"), [{ file: "s.ts", text: "import { formatDate } from './util';\nformatDate(x);\n" }])).toBeNull();
    expect(declaredSymbol(sym("formatDate"), [{ file: "s.ts", text: "export function formatDate(d) {}\n" }])).toMatchObject({ line: 1 });
  });
  it("needs a qualified symbol's qualifier, and a declaration of its last segment", () => {
    expect(declaredSymbol(sym("OrderService.cancel"), [{ file: "s.ts", text: "if (o.cancel) return;\n" }])).toBeNull();
    expect(declaredSymbol(sym("OrderService.cancel"), [{ file: "s.ts", text: "class OrderService {\n  async cancel(id) {}\n}\n" }])).toMatchObject({ line: 2 });
  });
  it("takes only files the build changed when it knows them", () => {
    const files = [{ file: "s.ts", text: "export function formatDate(d) {}\n" }];
    expect(declaredSymbol(sym("formatDate"), files, new Set(["other.ts"]))).toBeNull();
    expect(declaredSymbol(sym("formatDate"), files, new Set(["s.ts"]))).not.toBeNull();
  });
});

describe("matchPlannedElements, an operation's route (#2166)", () => {
  const op = (id: string, extra: Partial<VerifyElement> & { file?: string; symbol?: string } = {}) => el(id, extra);
  const card = (symbol: string, id = "api.operation.card") => op(id, { file: "src/routes/boards.ts", symbol });

  it("pairs a plan's id-name with the route card whose parameters are named differently", () => {
    const { pairs } = matchPlannedElements(
      plan(op("api.operation.get-api-boards-board-id")),
      built(card("GET /api/boards/{}", "api.operation.get-api-boards-param"), card("GET /api/boards/{}/bases", "api.operation.get-api-boards-param-bases"))
    );
    expect(pairs.get("api.operation.get-api-boards-board-id")).toMatchObject({ built: "api.operation.get-api-boards-param", match: "probable" });
    expect(pairs.get("api.operation.get-api-boards-board-id")?.reason).toContain("GET /api/boards/{}");
  });

  it("pairs two parameters, and by the plan's method and path attributes", () => {
    const delOp = "api.operation.delete-api-boards-board-id-generations-generation-id";
    const a = matchPlannedElements(plan(op(delOp)), built(card("DELETE /api/boards/{}/generations/{}", "api.operation.delete-api-boards-param-generations-param")));
    expect(a.pairs.get(delOp)?.built).toBe("api.operation.delete-api-boards-param-generations-param");
    const b = matchPlannedElements(
      plan(op("api.operation.board-detail", { attributes: { http_method: "get", http_path: "/api/boards/{boardId}" } })),
      built(card("GET /api/boards/{}", "api.operation.x"), card("POST /api/boards/{}", "api.operation.y"))
    );
    expect(b.pairs.get("api.operation.board-detail")?.built).toBe("api.operation.x");
  });

  it("does not pair a planned longer route with the shorter route that was built", () => {
    const { pairs } = matchPlannedElements(plan(op("api.operation.get-api-boards-board-id-copy")), built(card("GET /api/boards/{}", "api.operation.a")));
    expect(pairs.has("api.operation.get-api-boards-board-id-copy")).toBe(false);
  });

  it("does not pair a different method, or a route with an extra segment", () => {
    const { pairs } = matchPlannedElements(
      plan(op("api.operation.get-api-boards-board-id")),
      built(card("POST /api/boards/{}", "api.operation.a"), card("GET /api/boards/{}/copy", "api.operation.b"))
    );
    expect(pairs.has("api.operation.get-api-boards-board-id")).toBe(false);
  });
});

describe("matchPlannedElements, planned JS/TS test sketches (#2245)", () => {
  const sketch = (id: string, file: string, symbol?: string) => el(id, { file, symbol });
  const FILE = "src/page-map.test.ts";

  it("pairs a sketch that names the case's own title with the extracted case under its suites, by source", () => {
    const { pairs } = matchPlannedElements(
      plan(sketch("testing.testcasesketch.roots-stay-clear", FILE, "keeps each root clear")),
      built(sketch("testing.testcasesketch.page-map-placement-keeps-each-root-clear", FILE, "page map placement (#559) > keeps each root clear"))
    );
    expect(pairs.get("testing.testcasesketch.roots-stay-clear")).toMatchObject({ built: "testing.testcasesketch.page-map-placement-keeps-each-root-clear", match: "probable", bySource: true });
  });

  it("pairs a sketch named as a describe.each template with the case the code names", () => {
    const { pairs } = matchPlannedElements(
      plan(sketch("testing.testcasesketch.open-state", FILE, "%s open state (#684) > closes")),
      built(sketch("testing.testcasesketch.drawer-open-state-closes", FILE, "Drawer open state (#684) > closes"))
    );
    expect(pairs.get("testing.testcasesketch.open-state")?.built).toBe("testing.testcasesketch.drawer-open-state-closes");
  });

  it("pairs a sketch that names a describe block with the cases under it, as a group", () => {
    const { pairs } = matchPlannedElements(
      plan(sketch("testing.testcasesketch.inspector", FILE, "values in the review inspector")),
      built(
        sketch("testing.testcasesketch.a", FILE, "values in the review inspector > shows old"),
        sketch("testing.testcasesketch.b", FILE, "values in the review inspector > shows new"),
        sketch("testing.testcasesketch.c", FILE, "other suite > shows")
      )
    );
    expect(pairs.get("testing.testcasesketch.inspector")).toMatchObject({ match: "probable", group: ["testing.testcasesketch.a", "testing.testcasesketch.b"] });
  });

  it("marks a sketch paired with a case by the shared file alone, so no rename or reference is offered", () => {
    const { pairs } = matchPlannedElements(
      plan(sketch("testing.testcasesketch.whole-file-behaviour", FILE, "behaviour of both blocks")),
      built(sketch("testing.testcasesketch.only-case", FILE, "one block > the one case"))
    );
    expect(pairs.get("testing.testcasesketch.whole-file-behaviour")).toMatchObject({ match: "probable", fileOnly: true });
  });
});
