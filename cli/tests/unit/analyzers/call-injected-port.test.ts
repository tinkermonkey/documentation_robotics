/**
 * #1618: a call through a constructor-injected port attribute (`self._scope.atomic()`), where the
 * port is typed only by a `TYPE_CHECKING` import (`transaction_scope: TransactionScope | None`),
 * was missing from codebase-memory-mcp 0.12.1's graph, so DR had nothing to suggest a `depends-on`
 * link from. 0.13.0 records it as a CALLS edge to the port's method, resolved by its LSP pass.
 *
 * The edge below is what 0.13.0 returned on that fixture (query_graph and trace_path with
 * include_evidence: `lsp`, confidence 0.85); it needs no binary here. The test keeps DR's side of
 * the fix: the evidence gate keeps the edge and the relationship plan turns it into the suggestion
 * `bundle-import-service depends-on transaction-scope`, never a rule (the agent decides).
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_CALL_GATE, callEdgeVerdict } from "../../../src/analyzers/call-evidence.js";
import { extractionConfigFrom, type ExtractionGraph } from "../../../src/analyzers/cards/extract.js";
import { planRelationships } from "../../../src/analyzers/extraction-plan.js";
import { tier0RulesFrom } from "../../../src/analyzers/tier0-rules.js";
import type { AnalyzerHeuristic } from "../../../src/analyzers/types.js";
import { getValidRelationships } from "../../../src/generated/relationship-index.js";

const CBM = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../../spec/dist/analyzers/cbm.json"), "utf-8"));

const SERVICE = "application.applicationservice.bundle-import-service";
const PORT = "application.applicationservice.transaction-scope";

// BundleImportService._dry_run_new_taxonomy -> TransactionScope.atomic, through self._scope.
const injectedPortCall = {
  type: "CALLS",
  from: {
    qualifiedName: "p.local-server.domain.versioning.bundle_import.BundleImportService._dry_run_new_taxonomy",
    name: "_dry_run_new_taxonomy",
    file: "local-server/domain/versioning/bundle_import.py",
  },
  to: { qualifiedName: "p.local-server.domain.ports.TransactionScope.atomic", name: "atomic", file: "local-server/domain/ports.py" },
  evidence: { strategy: "lsp", confidence: 0.85, candidates: 1, callee: "atomic", calleeImportance: 1, importedFrom: [] },
};

describe("a call through a constructor-injected port (#1618)", () => {
  it("passes the call-evidence gate", () => {
    expect(callEdgeVerdict(injectedPortCall.evidence, DEFAULT_CALL_GATE).keep).toBe(true);
  });

  it("is suggested as a depends-on link from the service to the port", () => {
    const config = extractionConfigFrom(
      tier0RulesFrom(CBM.heuristics.heuristics as AnalyzerHeuristic[]),
      Object.values(CBM.edges_by_type),
      Object.values(CBM.nodes_by_label),
      DEFAULT_CALL_GATE
    );
    const extraction = {
      analyzer: "cbm",
      project: "p",
      config,
      symbols: [],
      edges: [injectedPortCall],
      fileSymbols: {},
      routes: [],
      summary: { cards: 0, decided: 0, rejected: 0, narrowed: 0, undecided: 0, no_source: 0 },
    } as ExtractionGraph;
    const elementOf = new Map([
      [injectedPortCall.from.qualifiedName, SERVICE],
      [injectedPortCall.to.qualifiedName.replace(".atomic", ""), PORT],
      [injectedPortCall.to.qualifiedName, PORT],
    ]);
    const elements = new Map([
      [SERVICE, { layer: "application", type: "applicationservice" }],
      [PORT, { layer: "application", type: "applicationservice" }],
    ]);
    const hasTriple = (id: string) => {
      const p = id.split(".");
      return p.length === 5 && getValidRelationships(`${p[0]}.${p[1]}`, p[2], `${p[3]}.${p[4]}`).length > 0;
    };
    const model = { elements: new Map(), getRelationship: () => undefined } as any;

    const plan = planRelationships(extraction, model, elementOf, elements, hasTriple);
    expect(plan.relationships).toEqual([expect.objectContaining({ source: SERVICE, predicate: "depends-on", target: PORT, edge: "CALLS" })]);
    expect(plan.weakCalls).toBe(0);
  });
});
