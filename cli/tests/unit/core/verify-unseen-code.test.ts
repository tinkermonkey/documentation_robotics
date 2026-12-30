/**
 * What changeset_verify says only when the evidence shows it: absent (#2371), not done (#2400),
 * unchanged (#2684) and missing (#2685). Each case otherwise says what the reader has to check.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UndecidedCard } from "../../../src/analyzers/cards/types.js";
import { recordedRejections } from "../../../src/analyzers/recorded-rejections.js";
import { planCoverage } from "../../../src/analyzers/triage.js";
import { declaredSymbol, withoutComments } from "../../../src/core/build-evidence.js";
import { Changeset, type Change } from "../../../src/core/changeset.js";
import {
  applyCallPaths,
  compactVerifyReport,
  confidenceOf,
  narrowVerifyReport,
  planFromChangeset,
  sourceReferenceGaps,
  verifyChangeset,
  type BuiltSide,
} from "../../../src/core/changeset-verify.js";
import { verifyAgainstCode, type CodeProbe } from "../../../src/core/code-evidence.js";
import { formatVerifyReport } from "../../../src/commands/changeset-verify.js";
import { readSymbolInFile } from "../../../src/core/symbol-in-file.js";
import { classifyUnseenElements } from "../../../src/core/unverifiable-classification.js";
import { countsOfReport } from "../../../src/core/verify-note.js";

const roots: string[] = [];
afterAll(() => Promise.all(roots.map((r) => rm(r, { recursive: true, force: true }))));

/** A temporary folder holding these files. Each test takes its own: the file's tests may run together. */
async function folder(files: Record<string, string>): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "unseen-code-")));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), text);
  }
  return root;
}

const changeset = (changes: Change[]) =>
  new Changeset({
    id: "plan-id",
    name: "plan",
    created: "2026-11-01T00:00:00Z",
    modified: "2026-11-01T00:00:00Z",
    status: "staged",
    baseSnapshot: "x",
    changes: changes.map((c, i) => ({ ...c, sequenceNumber: i })),
  });

const snapshot = (id: string, file: string, symbol: string) => {
  const [layer, type, ...rest] = id.split(".");
  return { id, path: id, layer_id: layer, type, name: rest.join("."), attributes: {}, source_reference: { provenance: "extracted", locations: [{ file, symbol }] } };
};
const addEl = (id: string, file: string, symbol: string): Change => ({ type: "add", elementId: id, layerName: id.split(".")[0], after: snapshot(id, file, symbol) });
const rel = (type: "relationship-add" | "relationship-delete", source: string, predicate: string, target: string): Change => {
  const record = { source, predicate, target, layer: source.split(".")[0] };
  return { type, elementId: `${source}::${predicate}::${target}`, layerName: record.layer, ...(type === "relationship-add" ? { after: record } : { before: record }) };
};

const A = "application.applicationfunction.a";
const B = "application.applicationfunction.b";

describe("a symbol the code graph does not hold (#2371)", () => {
  const C_FILE = [
    '#include <stdint.h>',
    "// old_table was replaced",
    "#define REPORT_SIZE 8",
    "static const uint8_t keyboard_report_descriptor[] = { 0x05, 0x01 };",
    "void send(void) {",
    "  push(keyboard_report_descriptor, other_table);",
    "}",
    "",
  ].join("\n");

  it("reads the file: declares, names, lacks or gone, comments aside", async () => {
    const root = await folder({ "fw.c": C_FILE, "src/a.ts": "const LIMIT = 3;\nexport class Order {\n  cancel() {}\n}\napp.get(\"/orders/:id\", h);\n" });
    expect(readSymbolInFile(root, "fw.c", "keyboard_report_descriptor")).toEqual({ state: "names", line: 4, declares: true });
    expect(readSymbolInFile(root, "fw.c", "REPORT_SIZE")).toEqual({ state: "names", line: 3, declares: true });
    expect(readSymbolInFile(root, "fw.c", "send")).toEqual({ state: "names", line: 5, declares: true });
    expect(readSymbolInFile(root, "fw.c", "other_table")).toEqual({ state: "names", line: 6, declares: false });
    expect(readSymbolInFile(root, "fw.c", "old_table")).toEqual({ state: "lacks" });
    expect(readSymbolInFile(root, "fw.c", "report_descriptor")).toEqual({ state: "lacks" }); // not part of a longer name
    expect(readSymbolInFile(root, "gone.c", "send")).toEqual({ state: "gone" });
    expect(readSymbolInFile(root, "../outside.c", "send")).toMatchObject({ state: "unread" });
    expect(readSymbolInFile(root, "src", "send")).toMatchObject({ state: "unread" });
    expect(readSymbolInFile(root, "src/a.ts", "LIMIT")).toMatchObject({ state: "names", declares: true });
    expect(readSymbolInFile(root, "src/a.ts", "Order.cancel")).toMatchObject({ state: "names", line: 3 });
    // The last name is there, its owner is not: still lacks, and said apart (#2744).
    expect(readSymbolInFile(root, "src/a.ts", "Invoice.cancel")).toEqual({ state: "lacks", unowned: true });
    expect(readSymbolInFile(root, "src/a.ts", "GET /api/orders/{id}")).toMatchObject({ state: "names", line: 5 });
    expect(readSymbolInFile(root, "src/a.ts", "GET /invoices")).toEqual({ state: "lacks" });
    expect(readSymbolInFile(root, "src/a.ts", "GET /{id}")).toMatchObject({ state: "unread" });
  });

  /** A graph that holds only the symbols listed: the files are read for the rest. */
  const probe = (root: string, held: string[], elsewhere: Record<string, string[]> = {}): CodeProbe => ({
    symbols: async (sites) =>
      sites.map((s) => ({ exact: held.includes(s.symbol) ? { file: s.file, symbol: s.symbol, line: 1 } : null, elsewhere: elsewhere[s.symbol] ?? [] })),
    paths: async (pairs) => pairs.map(() => null),
    inFile: (site) => readSymbolInFile(root, site.file, site.symbol),
  });

  it("is not checked when its file names it, and absent only when the file was read and lacks it", async () => {
    const root = await folder({ "fw.c": C_FILE });
    const TABLE = "application.applicationfunction.table";
    const OLD = "application.applicationfunction.old";
    const GONE = "application.applicationfunction.gone";
    const plan = planFromChangeset(
      changeset([addEl(TABLE, "fw.c", "keyboard_report_descriptor"), addEl(OLD, "fw.c", "old_table"), addEl(GONE, "gone.c", "x")])
    );
    const report = await verifyAgainstCode(plan, probe(root, []));
    expect(report.summary.elements).toEqual({ found: 0, elsewhere: 0, absent: 2, notChecked: 1 });
    expect(report.elements.map((e) => e.planned).sort()).toEqual([GONE, OLD]);
    expect(report.elementsNotChecked).toEqual([expect.objectContaining({ planned: TABLE, kind: "notIndexed", files: ["fw.c"] })]);
    expect(report.elementsNotChecked[0].reason).toContain("declares it (line 4)");
    expect(report.toRead).toEqual([{ file: "fw.c", elements: [TABLE] }]);
  });

  it("still finds a declaration after a regex literal, or JSX text, that holds '/*'", async () => {
    const root = await folder({
      "ports.ts": 'export const base = (p: string) => p.replace(/\\/*$/, "");\nexport const PORTS = { http: 80 };\nexport const lead = /^\\/*/;\nexport const AFTER = 1;\n',
      "page.tsx": "export const Page = () => <p>src/*.ts</p>;\nexport const LIMIT = 2;\n",
    });
    expect(readSymbolInFile(root, "ports.ts", "PORTS")).toEqual({ state: "names", line: 2, declares: true });
    expect(readSymbolInFile(root, "ports.ts", "AFTER")).toEqual({ state: "names", line: 4, declares: true });
    expect(readSymbolInFile(root, "page.tsx", "LIMIT")).toMatchObject({ state: "names", declares: true });
    // A division and a comment after it are still read as such.
    expect(withoutComments("a.ts", "const a = b / 2; // gone\nconst c = (d) / e; /* gone */")).not.toContain("gone");
    expect(withoutComments("a.ts", "return /[/*]/.test(s); // gone")).toContain("/[/*]/.test(s);");
    // A regex may start with `>`.
    expect(withoutComments("a.ts", 's.replace(/>+/g, ""); // gone')).not.toContain("gone");
    // Nor is the `/` that closes a JSX tag, or divides after `++` or `!`, the start of a regex.
    for (const line of ["<a b={c} /> <d e={`/${f}`} />; // gone", "i++ / 2; // gone", "total! / 2; // gone", "<p>{a} / {b}</p>; // gone"]) {
      expect(withoutComments("a.tsx", line)).not.toContain("gone");
    }
  });

  it("keeps code after JSX text or a regex literal that reads like a comment (#2718)", () => {
    for (const [file, line] of [
      // JSX text with `/*`, closed by a later comment, and with `//`.
      ["a.tsx", "const a = <p>src/*.ts</p>;\nexport const LIMIT = 2;\n/** Doc. */\n"],
      ["a.tsx", "const a = <a>http://x</a>; export const LIMIT = 2;\n"],
      ["a.jsx", "const a = <p>{n} // of {total}</p>; export const LIMIT = 2;\n"],
      ["a.js", "const a = <br/>; const b = <p> /* </p>;\nexport const LIMIT = 2;\n/* c */\n"],
      // A regex literal after `)`, where a character scan reads a division.
      ["a.ts", "if (s) /\\/*$/.test(s);\nexport const LIMIT = 2;\n/** Doc. */\n"],
      // A JSX tag ending in a boolean attribute spelled like a keyword.
      ["a.tsx", "const a = <Collapse in />; export const LIMIT = /x/;\n"],
    ]) {
      expect(withoutComments(file, line)).toContain("LIMIT = ");
    }
  });

  it("blanks every JavaScript and TypeScript comment, and nothing else (#2718)", () => {
    const code = [
      "// gone",
      "/** gone, see http://gone.example */ export const A = 1; // gone",
      "export function f(a: number /* gone */) {",
      "  return `${a /* gone */} // kept`;",
      "  // gone",
      "}",
      "const b = <div>{/* gone */}// kept{f(1) /* gone */}</div>; // gone",
      "const c = '// kept', d = \"/* kept */\"; // gone",
      "/* gone */",
    ].join("\n");
    const stripped = withoutComments("a.tsx", code);
    expect(stripped).not.toContain("gone");
    expect(stripped.match(/kept/g)).toHaveLength(4);
    expect(stripped.split("\n").map((l) => l.length)).toEqual(code.split("\n").map((l) => l.length));
  });

  it("does not call absent a type a JavaScript file declares in a doc comment", async () => {
    const root = await mkdtemp(join(tmpdir(), "typedef-"));
    await writeFile(
      join(root, "shapes.js"),
      "/** @typedef {{ a: { b: string } }} OrderShape */\n/** @callback Done */\n// OrderGone, and TODO: add @typedef Refund\n" +
        "/**\n * @typedef {Object} ns.Order\n * @description An order\n * @property {number} total\n * @property {object} address\n * @property {string} [address.street]\n */\n" +
        "// we do not refund yet\nfunction f() {\n  /** @typedef {{ id: string }} Inner */\n}\nconst o = { cancel() {} };\n"
    );
    await writeFile(join(root, "shapes.ts"), "/** @typedef {Object} OrderShape */\n");
    expect(readSymbolInFile(root, "shapes.js", "OrderShape")).toEqual({ state: "names", line: 1, declares: false });
    expect(readSymbolInFile(root, "shapes.js", "Done")).toEqual({ state: "names", line: 2, declares: false });
    expect(readSymbolInFile(root, "shapes.js", "Order.total")).toMatchObject({ state: "names" });
    for (const declared of ["OrderShape.a", "ns.Order", "Order.address.street", "Inner.id", "Order.cancel"]) {
      expect(readSymbolInFile(root, "shapes.js", declared)).toMatchObject({ state: "names" });
    }
    for (const absent of ["OrderGone", "Refund", "Order.refund"]) expect(readSymbolInFile(root, "shapes.js", absent)).toEqual({ state: "lacks" });
    expect(readSymbolInFile(root, "shapes.ts", "OrderShape")).toEqual({ state: "lacks" });
    await rm(root, { recursive: true, force: true });
  });

  it("strips the comments of a file nested deeper than the call stack holds", () => {
    const text = `const s = ${Array.from({ length: 30_000 }, () => "'a'").join(" + ")}; // gone\n`;
    expect(withoutComments("deep.js", text)).toBe(text.replace("// gone", "       "));
  });

  it("calls absent a name that is only in a comment, in JavaScript as in C", async () => {
    const root = await folder({
      "page.tsx": "export const P = () => <p>src/*.ts</p>;\nexport const LIMIT = 2;\n/** Doc. */\nexport const Z = 1;\n",
      "old.ts": "// export const LIMIT = 2;\n",
      "a.c": "// int gone_table[] = { 1 };\n",
      "gone.ts": '// app.get("/orders", h) was removed\napp.get("/orders-archive", db.orders.all);\n',
      // A route segment the code writes right after an interpolation.
      "base.ts": "// see GET /orders\napp.get(`${base}orders`, h);\n",
    });
    expect(readSymbolInFile(root, "page.tsx", "LIMIT")).toEqual({ state: "names", line: 2, declares: true });
    expect(readSymbolInFile(root, "old.ts", "LIMIT")).toEqual({ state: "lacks" });
    expect(readSymbolInFile(root, "a.c", "gone_table")).toEqual({ state: "lacks" });
    expect(readSymbolInFile(root, "gone.ts", "GET /orders")).toEqual({ state: "lacks" });
    expect(readSymbolInFile(root, "base.ts", "GET /orders")).toEqual({ state: "names", line: 2, declares: false, route: { segment: "orders" } });
    const report = await verifyAgainstCode(planFromChangeset(changeset([addEl(A, "old.ts", "LIMIT")])), probe(root, []));
    expect(report.summary.elements).toMatchObject({ absent: 1, notChecked: 0 });
  });

  it("finds C declarations with a two-word type or an attribute before the name", async () => {
    const root = await folder({ "a.c": "unsigned long long counter;\nconst uint8_t PROGMEM table[] = { 1 };\n" });
    expect(readSymbolInFile(root, "a.c", "counter")).toMatchObject({ declares: true });
    expect(readSymbolInFile(root, "a.c", "table")).toMatchObject({ declares: true });
  });

  it("does not take a route's path segment for the route, which may be another method's", async () => {
    const root = await folder({ "routes.ts": 'router.get("/users/:id", show);\n' });
    const plan = planFromChangeset(changeset([addEl(A, "routes.ts", "DELETE /users/{id}"), { type: "delete", elementId: B, layerName: "application", before: snapshot(B, "routes.ts", "PUT /users/{id}") }]));
    const report = await verifyAgainstCode(plan, probe(root, []));
    const reason = (id: string) => report.elementsNotChecked.find((n) => n.planned === id)!.reason;
    expect(report.summary.elements).toMatchObject({ absent: 0, notChecked: 2 });
    expect(reason(A)).toContain('path segment "users" (line 1), not necessarily for this method');
    expect(reason(B)).toContain("whether it is still there");
    expect(reason(B)).not.toContain("declares it");
  });

  it("is elsewhere when the file only mentions it and the graph has the name in another file", async () => {
    const root = await folder({ "a.ts": 'import { moved } from "./b";\nmoved();\n' });
    const report = await verifyAgainstCode(planFromChangeset(changeset([addEl(A, "a.ts", "moved")])), probe(root, [], { moved: ["b.ts"] }));
    expect(report.elements).toEqual([expect.objectContaining({ found: "elsewhere", candidates: ["b.ts"] })]);
  });

  it("leaves a link from or to it not checked, never 'no path'", async () => {
    const root = await folder({ "fw.c": C_FILE });
    const plan = planFromChangeset(
      changeset([addEl(A, "fw.c", "send"), addEl(B, "fw.c", "keyboard_report_descriptor"), rel("relationship-add", A, "accesses", B), rel("relationship-delete", A, "depends-on", B)])
    );
    const report = await verifyAgainstCode(plan, probe(root, ["send"]));
    expect(report.relationships).toEqual([]);
    expect(report.relationshipsNotChecked.map((r) => r.kind)).toEqual(["notIndexed", "notIndexed"]);
    expect(report.relationshipsNotChecked[0].reason).toContain(B);
  });

  it("still reads 'no path' between two symbols the graph holds", async () => {
    const root = await folder({ "fw.c": C_FILE });
    const plan = planFromChangeset(changeset([addEl(A, "fw.c", "send"), addEl(B, "fw.c", "push"), rel("relationship-add", A, "accesses", B)]));
    const report = await verifyAgainstCode(plan, probe(root, ["send", "push"]));
    expect(report.relationships).toEqual([expect.objectContaining({ reach: "none" })]);
  });

  it("is found as text against an as-built record when it is a C declaration", () => {
    const element = { id: A, name: "a", sourceReference: { provenance: "manual" as const, locations: [{ file: "fw.c", symbol: "keyboard_report_descriptor" }] } };
    expect(declaredSymbol(element, [{ file: "fw.c", text: C_FILE }])).toMatchObject({ file: "fw.c", line: 4 });
    expect(declaredSymbol({ ...element, sourceReference: { provenance: "manual", locations: [{ file: "fw.c", symbol: "other_table" }] } }, [{ file: "fw.c", text: C_FILE }])).toBeNull();
  });
});

describe("a planned relationship delete the built side still has (#2400)", () => {
  const plan = () => planFromChangeset(changeset([rel("relationship-delete", A, "depends-on", B)]));
  const element = (id: string, file: string) => ({ id, layer: "application", type: "applicationfunction", name: id.split(".")[2], attributes: {}, sourceReference: { provenance: "extracted" as const, locations: [{ file, symbol: id.split(".")[2] }] } });
  const link = { source: A, predicate: "depends-on", target: B };
  const built = (changed: BuiltSide["changedRelationships"] = []): BuiltSide => ({
    label: "as-built",
    kind: "changeset",
    elements: [element(A, "src/a.ts"), element(B, "src/b.ts")],
    relationships: [link],
    changedElements: [],
    changedRelationships: changed,
    notes: [],
  });

  it("is listed to check, with the file to read, and counted as neither missing nor not done", () => {
    const report = verifyChangeset(plan(), built());
    expect(report.relationships.deletionsNotDone).toEqual([]);
    expect(report.relationships.deletionsToCheck).toEqual([expect.objectContaining({ built: link, files: ["src/a.ts"] })]);
    expect(report.relationships.deletionsToCheck![0].reason).toContain("Read src/a.ts");
    expect(report.summary.relationships).toMatchObject({ deletionsNotDone: 0, deletionsToCheck: 1, missing: 0, matched: 0 });
    expect(countsOfReport(report.summary)).toEqual({ built: 0, missing: 0, unverifiable: 1 });
    expect(confidenceOf(report).level).not.toBe("high");
    expect(compactVerifyReport(report, {})).toMatchObject({ deletionsToCheck: [expect.stringContaining("depends-on")] });
    expect(narrowVerifyReport(report, { ids: [A] }).summary.relationships).toMatchObject({ planned: 1, deletionsToCheck: 1 });
    expect(compactVerifyReport(report, { sections: ["deletionsToCheck"] })).toMatchObject({ summary: { relationships: { deletionsToCheck: 1 } }, sections: expect.anything() });
    expect(JSON.stringify(compactVerifyReport(report, { sections: ["deletionsToCheck"] }))).toContain("Read src/a.ts");
    expect(formatVerifyReport({ ...report, plannedChangeset: { id: "plan-id", name: "plan" } })).toContain("Read src/a.ts");
  });

  it("is not done when the as-built record stages the link again", () => {
    const report = verifyChangeset(plan(), built([{ ...link, change: "added" }]));
    expect(report.relationships.deletionsNotDone).toHaveLength(1);
    expect(report.relationships.deletionsToCheck).toBeUndefined();
  });

  it("says so when the code graph still joins the ends", async () => {
    const side = built();
    const report = verifyChangeset(plan(), side);
    await applyCallPaths(report, plan(), side, async (pairs) => pairs.map(() => ["a", "helper", "b"]));
    expect(report.relationships.deletionsToCheck![0]).toMatchObject({ path: ["a", "helper", "b"], reason: expect.stringContaining("still joins") });
    expect(report.summary.relationships.deletionsToCheck).toBe(1);
  });
});

describe("a planned add whose card a recorded rejection stopped (#2684)", () => {
  const decisions = {
    version: 1,
    notElements: {
      "a.ts|helper": { file: "a.ts", symbol: "helper", reason: "a private helper", how: "rejected", changeset: "extract-1", at: "2026-11-01" },
      "a.ts|Order.total": { file: "a.ts", symbol: "Order.total", reason: "a getter", how: "rejected", changeset: "extract-1", at: "2026-11-01" },
      "a.ts|dropped": { file: "a.ts", symbol: "dropped", reason: "unstaged", how: "unstaged", changeset: "gone", changesetId: "gone-id", at: "2026-11-01" },
    },
    notRelationships: {},
  };
  const rule = "version: 1\nrules:\n  - name: no-generated\n    where: {files: \"gen/**\"}\n    as: none\n    reason: generated code\n";

  async function repo() {
    const root = await folder({
      "a.ts": "export function helper() {\n  return 1;\n}\nexport class Order {\n  total() {}\n}\nexport function dropped() {}\n",
      "gen/b.ts": "export function made() {}\n",
      "documentation-robotics/extraction-rules.yaml": rule,
    });
    const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-qm", "base");
    await mkdir(join(root, ".git", "dr", "extract"), { recursive: true });
    await writeFile(join(root, ".git", "dr", "extract", "decisions.json"), JSON.stringify(decisions));
    return root;
  }
  const planned = (id: string, file: string, symbol: string) => ({ id, layer: "application", type: "applicationfunction", op: "add" as const, sourceReference: { provenance: "manual" as const, locations: [{ file, symbol }] } });

  it("finds what stopped a card: a decision (by member name too) or a rule; not a dropped unstage", async () => {
    const root = await repo();
    const { rejectionOf, errors } = await recordedRejections(root, []);
    expect(errors).toEqual([]);
    expect(rejectionOf("a.ts", "helper")).toMatchObject({ changeset: "extract-1", reason: "a private helper" });
    expect(rejectionOf("a.ts", "total")).toMatchObject({ symbol: "Order.total" });
    expect(rejectionOf("gen/b.ts", "made")).toMatchObject({ how: "rule", rule: "no-generated" });
    expect(rejectionOf("a.ts", "dropped")).toBeUndefined();
    expect(rejectionOf("a.ts", "other")).toBeUndefined();
  });

  it("names the rejection, the changeset and clearRejected, never 'unchanged in the range'", async () => {
    const root = await repo();
    await writeFile(join(root, "a.ts"), "export function helper() {\n  return 2;\n}\n");
    const { rejectionOf } = await recordedRejections(root, []);
    const out = await classifyUnseenElements([planned(A, "a.ts", "helper"), planned(B, "gen/b.ts", "made")], { codebaseRoot: root, since: "HEAD", builtIds: new Set(), rejectionOf });
    const first = out.byId.get(A)!;
    expect(first.kind).toBe("rejected-card");
    expect(first.reason).toContain("changeset 'extract-1'");
    expect(first.reason).toContain('clearRejected: ["a.ts#helper"]');
    expect(first.reason).not.toContain("unchanged in the range");
    expect(out.byId.get(B)!.reason).toContain("no-generated");
  });

  it("only says 'may have' of a none rule when a kept rule that gives a type covers the symbol too, or may", async () => {
    const none = "  - {name: wide, where: {files: \"gen/**\"}, as: none, reason: generated code}\n";
    for (const [where, rivals] of [
      ["{file: gen/b.ts}", ["typed"]],
      ["{label: Function}", ["typed"]],
      ["{files: \"gen/**\", visibility: exported}", ["typed"]],
      ["{file: a.ts, label: Function}", undefined],
    ] as const) {
      const root = await repo();
      await writeFile(join(root, "documentation-robotics/extraction-rules.yaml"), `version: 1\nrules:\n${none}  - {name: typed, where: ${where}, as: application.applicationfunction, reason: x}\n`);
      const { rejectionOf } = await recordedRejections(root, []);
      expect(rejectionOf("gen/b.ts", "made")?.rivals).toEqual(rivals ? [...rivals] : undefined);
      const out = await classifyUnseenElements([planned(B, "gen/b.ts", "made")], { codebaseRoot: root, builtIds: new Set(), rejectionOf });
      const reason = out.byId.get(B)!.reason;
      expect(reason).toStartWith(rivals ? "a recorded rejection may have stopped its card" : "a recorded rejection stopped its card");
      expect(reason.includes("'typed' may give it a type")).toBe(!!rivals);
      expect(reason).toContain(rivals ? "model it with model_add" : "remove or narrow that rule");
    }
  });

  it("counts a rule on a member's full name when the plan names the member alone", async () => {
    const root = await repo();
    await writeFile(
      join(root, "documentation-robotics/extraction-rules.yaml"),
      "version: 1\nrules:\n  - {name: wide, where: {files: \"gen/**\"}, as: none, reason: x}\n  - {name: typed, where: {symbol: '^Order\\.total$'}, as: application.applicationfunction, reason: x}\n"
    );
    const { rejectionOf } = await recordedRejections(root, []);
    expect(rejectionOf("gen/b.ts", "Order.total")?.rivals).toEqual(["typed"]);
    expect(rejectionOf("gen/b.ts", "total")?.rivals).toEqual(["typed"]);
    expect(rejectionOf("gen/b.ts", "Order.other")?.rivals).toBeUndefined();
  });

  it("does not excuse code that is gone", async () => {
    const root = await repo();
    await writeFile(join(root, "a.ts"), "export const other = 1;\n");
    const { rejectionOf } = await recordedRejections(root, []);
    const out = await classifyUnseenElements([planned(A, "a.ts", "helper")], { codebaseRoot: root, builtIds: new Set(), rejectionOf });
    expect(out.byId.has(A)).toBe(false);
  });

  it("does not say a symbol the range removed is declared", async () => {
    const root = await repo();
    await writeFile(join(root, "a.ts"), "export const other = 1;\n");
    const out = await classifyUnseenElements([planned(A, "a.ts", "helper")], { codebaseRoot: root, since: "HEAD", builtIds: new Set() });
    expect(out.byId.has(A)).toBe(false);
  });

  it("only says 'may have' of a member's rejection when the plan names the bare name", async () => {
    const root = await repo();
    const { rejectionOf } = await recordedRejections(root, []);
    expect(rejectionOf("a.ts", "total")).toMatchObject({ symbol: "Order.total", asked: "total" });
    expect(rejectionOf("a.ts", "Order.total")!.asked).toBeUndefined();
    const out = await classifyUnseenElements([planned(A, "a.ts", "total")], { codebaseRoot: root, builtIds: new Set(), rejectionOf });
    expect(out.byId.get(A)!.reason).toStartWith("a recorded rejection may have stopped its card");
    expect(out.byId.get(A)!.reason).toContain('the plan names "total" alone');
  });

  it("says 'unchanged' only of a file the range left alone", async () => {
    const root = await repo();
    const untouched = await classifyUnseenElements([planned(A, "a.ts", "helper")], { codebaseRoot: root, since: "HEAD", builtIds: new Set() });
    expect(untouched.byId.get(A)!.kind).toBe("exists-unchanged");
    await writeFile(join(root, "a.ts"), "export function helper() {\n  return 2;\n}\n");
    const touched = await classifyUnseenElements([planned(A, "a.ts", "helper")], { codebaseRoot: root, since: "HEAD", builtIds: new Set() });
    expect(touched.byId.get(A)!.kind).toBe("existed-before");
    expect(touched.byId.get(A)!.reason).not.toContain("unchanged");
  });

  it("is what planCoverage says of a planned symbol with no card", async () => {
    const root = await repo();
    const { rejectionOf } = await recordedRejections(root, []);
    const ref = { id: A, layer: "application", type: "applicationfunction", name: "a", locations: [{ file: "a.ts", symbol: "helper" }] };
    const [item] = planCoverage([ref], new Map(), [] as UndecidedCard[], { staged: new Set(), suggested: new Set() }, rejectionOf);
    expect(item).toMatchObject({ status: "none", reason: expect.stringContaining("clearRejected") });
  });
});

describe("a location the plan's own update removes (#2685)", () => {
  const S = "testing.testcasesketch.a";
  const at = (...symbols: string[]) => ({ provenance: "extracted" as const, locations: symbols.map((symbol) => ({ file: "t.test.ts", symbol })) });
  const update = (before: string[], after: string[]): Change => ({
    type: "update",
    elementId: S,
    layerName: "testing",
    before: { ...snapshot(S, "t.test.ts", before[0]), source_reference: at(...before) },
    after: { ...snapshot(S, "t.test.ts", before[0]), source_reference: at(...after) },
  });
  const gaps = (changes: Change[], built: string[]) => {
    const plan = planFromChangeset(changeset(changes));
    const side: BuiltSide = { label: "base", kind: "base", elements: [{ id: S, layer: "testing", type: "testcasesketch", name: "a", attributes: {}, sourceReference: at(...built) }], relationships: [], notes: [] };
    return sourceReferenceGaps(plan, side, verifyChangeset(plan, side));
  };

  it("is not offered back", () => {
    expect(gaps([update(["old title"], ["new title"])], ["old title"])).toEqual([]);
  });

  it("leaves the other locations the plan lacks on offer", () => {
    const [gap] = gaps([update(["old title"], ["new title"])], ["old title", "another title"]);
    expect(gap.missing.map((l) => l.symbol)).toEqual(["another title"]);
    expect(gap.adopt.locations!.map((l) => l.symbol)).not.toContain("old title");
  });

  it("counts a location a later update put back as the plan's, not removed", () => {
    const changes = [update(["old title"], ["new title"]), update(["new title"], ["old title"])];
    expect(planFromChangeset(changeset(changes)).elements[0].removedLocations).toEqual([{ file: "t.test.ts", symbol: "new title" }]);
    expect(gaps(changes, ["old title", "new title"])).toEqual([]);
  });
});
