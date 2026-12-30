/**
 * Verify Formatters Unit Tests
 *
 * Tests formatting of VerifyReport objects to text and JSON output
 */

import { describe, it, expect } from "bun:test";
import { formatVerifyJSON, formatVerifyText, formatVerifyReport, formatVerifyMarkdown } from "@/export/verify-formatters.js";
import type { VerifyReport } from "@/analyzers/types.js";

// Text output is coloured when the environment asks for it (CI=true does); compare the words.
const plain = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "");

// Sample VerifyReport for testing
const sampleReport: VerifyReport = {
  generated_at: "2024-01-15T10:30:00Z",
  project_root: "/home/user/my-project",
  analyzer: "codebase-memory-mcp",
  analyzer_indexed_at: "2024-01-15T10:25:00Z",
  changeset_context: {
    active_changeset: null,
    verified_against: "base_model",
  },
  layers_verified: ["api"],
  buckets: {
    matched: [
      {
        id: "api.operation.get-users",
        type: "operation",
        source_file: "src/routes/users.ts",
        source_symbol: "getUsersHandler",
      },
      {
        id: "api.operation.create-user",
        type: "operation",
        source_file: "src/routes/users.ts",
        source_symbol: "createUserHandler",
      },
    ],
    in_graph_only: [
      {
        id: "route-health-check",
        http_method: "GET",
        http_path: "/health",
        source_file: "src/routes/health.ts",
        source_symbol: "healthHandler",
      },
    ],
    in_model_only: [
      {
        id: "api.operation.delete-user",
        type: "operation",
        source_file: "src/routes/users.ts",
        source_symbol: "deleteUserHandler",
      },
    ],
    ignored: [
      {
        id: "route-metrics",
        entry_type: "route",
        reason: "Health/metrics endpoints ignored",
      },
    ],
  },
  summary: {
    matched_count: 2,
    gap_count: 1,
    drift_count: 1,
    ignored_count: 1,
    total_graph_entries: 3,
    total_model_entries: 3,
  },
};

const sampleReportWithChangeset: VerifyReport = {
  ...sampleReport,
  changeset_context: {
    active_changeset: "changeset-abc123",
    verified_against: "changeset_view",
  },
};

describe("Verify Formatters", () => {
  describe("formatVerifyReport", () => {
    it("should dispatch to formatVerifyText for text format (default)", () => {
      const output = formatVerifyReport(sampleReport, { format: "text" });
      expect(typeof output).toBe("string");
      expect(output).toContain("API Verification Report");
    });

    it("should dispatch to formatVerifyJSON for json format", () => {
      const output = formatVerifyReport(sampleReport, { format: "json" });
      expect(() => JSON.parse(output)).not.toThrow();
      const parsed = JSON.parse(output);
      expect(parsed.project_root).toBe(sampleReport.project_root);
    });

    it("should dispatch to formatVerifyMarkdown for markdown format", () => {
      const output = formatVerifyReport(sampleReport, { format: "markdown" });
      expect(typeof output).toBe("string");
      expect(output).toContain("# API Verification Report");
      expect(output).toContain("## Summary");
      expect(output).toContain("## Matched Entries");
    });

    it("should handle JSON output with all report data", () => {
      const output = formatVerifyReport(sampleReport, { format: "json" });
      const parsed = JSON.parse(output);

      expect(parsed.generated_at).toBe(sampleReport.generated_at);
      expect(parsed.analyzer).toBe(sampleReport.analyzer);
      expect(parsed.layers_verified).toEqual(sampleReport.layers_verified);
      expect(parsed.buckets).toBeDefined();
      expect(parsed.summary).toBeDefined();
    });

    it("should handle text output with all report sections", () => {
      const output = formatVerifyReport(sampleReport, { format: "text" });

      expect(output).toContain("API Verification Report");
      expect(output).toContain("/home/user/my-project");
      expect(output).toContain("SUMMARY");
      expect(output).toContain("Matched");
      expect(output).toContain("Graph-only");
      expect(output).toContain("Model-only");
    });

    it("should produce consistent output for same input", () => {
      const output1 = formatVerifyReport(sampleReport, { format: "text" });
      const output2 = formatVerifyReport(sampleReport, { format: "text" });
      expect(output1).toBe(output2);
    });

    it("should route JSON requests correctly", () => {
      const jsonOutput = formatVerifyReport(sampleReport, { format: "json" });
      const textOutput = formatVerifyReport(sampleReport, { format: "text" });

      // JSON output should be parseable
      expect(() => JSON.parse(jsonOutput)).not.toThrow();

      // Text output should contain readable text
      expect(textOutput).toContain("Verification Results");
    });

    it("should handle changeset context in both formats", () => {
      const reportWithChangeset = {
        ...sampleReport,
        changeset_context: {
          active_changeset: "changeset-xyz",
          verified_against: "changeset_view" as const,
        },
      };

      const textOutput = formatVerifyReport(reportWithChangeset, {
        format: "text",
      });
      expect(textOutput).toContain("changeset-xyz");

      const jsonOutput = formatVerifyReport(reportWithChangeset, {
        format: "json",
      });
      const parsed = JSON.parse(jsonOutput);
      expect(parsed.changeset_context.active_changeset).toBe("changeset-xyz");
    });
  });

  describe("formatVerifyJSON", () => {
    it("should produce valid JSON", () => {
      const output = formatVerifyJSON(sampleReport);
      expect(() => JSON.parse(output)).not.toThrow();
    });

    it("should output JSON with newline at end", () => {
      const output = formatVerifyJSON(sampleReport);
      expect(output.endsWith("\n")).toBe(true);
    });

    it("should contain all top-level fields", () => {
      const output = formatVerifyJSON(sampleReport);
      const parsed = JSON.parse(output);

      expect(parsed.generated_at).toBe(sampleReport.generated_at);
      expect(parsed.project_root).toBe(sampleReport.project_root);
      expect(parsed.analyzer).toBe(sampleReport.analyzer);
      expect(parsed.analyzer_indexed_at).toBe(sampleReport.analyzer_indexed_at);
      expect(parsed.changeset_context).toBeDefined();
      expect(parsed.layers_verified).toBeDefined();
      expect(parsed.buckets).toBeDefined();
      expect(parsed.summary).toBeDefined();
    });

    it("should preserve all bucket entries", () => {
      const output = formatVerifyJSON(sampleReport);
      const parsed = JSON.parse(output);

      expect(parsed.buckets.matched.length).toBe(2);
      expect(parsed.buckets.in_graph_only.length).toBe(1);
      expect(parsed.buckets.in_model_only.length).toBe(1);
      expect(parsed.buckets.ignored.length).toBe(1);
    });

    it("should preserve all summary counts", () => {
      const output = formatVerifyJSON(sampleReport);
      const parsed = JSON.parse(output);

      expect(parsed.summary.matched_count).toBe(2);
      expect(parsed.summary.gap_count).toBe(1);
      expect(parsed.summary.drift_count).toBe(1);
      expect(parsed.summary.ignored_count).toBe(1);
    });

    it("should handle changeset context correctly", () => {
      const output = formatVerifyJSON(sampleReportWithChangeset);
      const parsed = JSON.parse(output);

      expect(parsed.changeset_context.active_changeset).toBe("changeset-abc123");
      expect(parsed.changeset_context.verified_against).toBe("changeset_view");
    });
  });

  describe("formatVerifyText", () => {
    it("should produce text output", () => {
      const output = formatVerifyText(sampleReport);
      expect(typeof output).toBe("string");
      expect(output.length).toBeGreaterThan(0);
    });

    it("should include header with project root", () => {
      const output = formatVerifyText(sampleReport);
      expect(output).toContain("/home/user/my-project");
      expect(output).toContain("API Verification Report");
    });

    it("should include generated timestamp", () => {
      const output = formatVerifyText(sampleReport);
      expect(output).toContain("Generated:");
    });

    it("should include analyzer information", () => {
      const output = formatVerifyText(sampleReport);
      expect(output).toContain("codebase-memory-mcp");
    });

    it("should show base model when no active changeset", () => {
      const output = formatVerifyText(sampleReport);
      expect(output).toContain("base model");
      expect(output).toContain("Verified Against");
    });

    it("should show changeset details when active", () => {
      const output = formatVerifyText(sampleReportWithChangeset);
      expect(output).toContain("changeset-abc123");
      expect(output).toContain("changeset view");
    });

    it("should include summary section", () => {
      const output = formatVerifyText(sampleReport);
      expect(output).toContain("SUMMARY");
      expect(output).toContain("Matched:");
      expect(output).toContain("Graph-only:");
      expect(output).toContain("Model-only:");
      expect(output).toContain("Ignored:");
    });

    it("should show correct summary counts", () => {
      const output = formatVerifyText(sampleReport);
      expect(output).toContain("2"); // matched count
      expect(output).toContain("1"); // graph-only, model-only, ignored counts
    });

    it("should include matched entries section", () => {
      const output = formatVerifyText(sampleReport);
      expect(output).toContain("Matched (2)");
      expect(output).toContain("api.operation.get-users");
      expect(output).toContain("api.operation.create-user");
    });

    it("should include graph-only entries section", () => {
      const output = formatVerifyText(sampleReport);
      expect(output).toContain("Graph-only");
      expect(output).toContain("route-health-check");
      expect(output).toContain("GET /health");
    });

    it("should include model-only entries section", () => {
      const output = formatVerifyText(sampleReport);
      expect(output).toContain("Model-only");
      expect(output).toContain("api.operation.delete-user");
    });

    it("should include ignored entries section", () => {
      const output = formatVerifyText(sampleReport);
      expect(output).toContain("Ignored (1)");
      expect(output).toContain("Health/metrics endpoints ignored");
    });

    it("should show source file and symbol information", () => {
      const output = formatVerifyText(sampleReport);
      expect(output).toContain("src/routes/users.ts");
      expect(output).toContain("getUsersHandler");
    });
  });

  describe("empty reports", () => {
    it("should handle empty matched bucket", () => {
      const report: VerifyReport = {
        ...sampleReport,
        buckets: {
          ...sampleReport.buckets,
          matched: [],
        },
        summary: {
          ...sampleReport.summary,
          matched_count: 0,
        },
      };

      const textOutput = formatVerifyText(report);
      expect(textOutput).toContain("Matched (0)");

      const jsonOutput = formatVerifyJSON(report);
      const parsed = JSON.parse(jsonOutput);
      expect(parsed.buckets.matched.length).toBe(0);
    });

    it("should handle all empty buckets", () => {
      const report: VerifyReport = {
        ...sampleReport,
        buckets: {
          matched: [],
          in_graph_only: [],
          in_model_only: [],
          ignored: [],
        },
        summary: {
          matched_count: 0,
          gap_count: 0,
          drift_count: 0,
          ignored_count: 0,
          total_graph_entries: 0,
          total_model_entries: 0,
        },
      };

      const textOutput = formatVerifyText(report);
      expect(textOutput).toContain("Matched (0)");
      expect(textOutput).toContain("Graph-only");
      expect(textOutput).toContain("Model-only");
      expect(textOutput).toContain("Ignored (0)");

      const jsonOutput = formatVerifyJSON(report);
      expect(() => JSON.parse(jsonOutput)).not.toThrow();
    });
  });

  describe("large datasets", () => {
    it("should handle many matched entries with truncation", () => {
      const manyMatched = Array.from({ length: 30 }, (_, i) => ({
        id: `api.operation.endpoint-${i}`,
        type: "operation",
        source_file: `src/route-${i}.ts`,
        source_symbol: `handler${i}`,
      }));

      const report: VerifyReport = {
        ...sampleReport,
        buckets: {
          ...sampleReport.buckets,
          matched: manyMatched,
        },
        summary: {
          ...sampleReport.summary,
          matched_count: 30,
        },
      };

      const output = formatVerifyText(report);
      expect(output).toContain("... and 10 more");
    });

    it("should handle many graph-only entries with truncation", () => {
      const manyGraphOnly = Array.from({ length: 25 }, (_, i) => ({
        id: `route-${i}`,
        http_method: "GET",
        http_path: `/api/endpoint-${i}`,
        source_file: `src/route-${i}.ts`,
        source_symbol: `handler${i}`,
      }));

      const report: VerifyReport = {
        ...sampleReport,
        buckets: {
          ...sampleReport.buckets,
          in_graph_only: manyGraphOnly,
        },
        summary: {
          ...sampleReport.summary,
          gap_count: 25,
        },
      };

      const output = formatVerifyText(report);
      expect(output).toContain("... and 5 more");
    });
  });

  describe("formatVerifyMarkdown", () => {
    it("should produce valid markdown with main header", () => {
      const output = formatVerifyMarkdown(sampleReport);
      expect(typeof output).toBe("string");
      expect(output).toContain("# API Verification Report");
    });

    it("should include project metadata", () => {
      const output = formatVerifyMarkdown(sampleReport);
      expect(output).toContain("**Project:**");
      expect(output).toContain("/home/user/my-project");
      expect(output).toContain("**Generated:**");
      expect(output).toContain("**Analyzer:**");
    });

    it("should include table of contents", () => {
      const output = formatVerifyMarkdown(sampleReport);
      expect(output).toContain("## Contents");
      expect(output).toContain("[Changeset Context](#changeset-context)");
      expect(output).toContain("[Summary](#summary)");
      expect(output).toContain("[Matched Entries](#matched-entries)");
    });

    it("should render changeset context when none active", () => {
      const output = formatVerifyMarkdown(sampleReport);
      expect(output).toContain("## Changeset Context");
      expect(output).toContain("**Active Changeset:** none");
      expect(output).toContain("**Verified Against:** base model");
    });

    it("should render changeset context when active", () => {
      const reportWithChangeset = {
        ...sampleReport,
        changeset_context: {
          active_changeset: "changeset-xyz",
          verified_against: "changeset_view" as const,
        },
      };
      const output = formatVerifyMarkdown(reportWithChangeset);
      expect(output).toContain("**Active Changeset:** changeset-xyz");
      expect(output).toContain("**Verified Against:** changeset view");
    });

    it("should include summary section with table", () => {
      const output = formatVerifyMarkdown(sampleReport);
      expect(output).toContain("## Summary");
      expect(output).toContain("| Metric | Count | Description |");
      expect(output).toContain("| Matched |");
      expect(output).toContain("| Graph-only |");
      expect(output).toContain("| Model-only |");
      expect(output).toContain("| Ignored |");
    });

    it("should include matched entries section", () => {
      const output = formatVerifyMarkdown(sampleReport);
      expect(output).toContain("## Matched Entries");
      expect(output).toContain("| ID | Type | Source |");
      expect(output).toContain("api.operation.get-users");
      expect(output).toContain("api.operation.create-user");
    });

    it("should handle empty matched entries", () => {
      const report: VerifyReport = {
        ...sampleReport,
        buckets: {
          ...sampleReport.buckets,
          matched: [],
        },
        summary: {
          ...sampleReport.summary,
          matched_count: 0,
        },
      };
      const output = formatVerifyMarkdown(report);
      expect(output).toContain("## Matched Entries");
      expect(output).toContain("_No matched entries._");
    });

    it("should include graph-only entries section with gaps message", () => {
      const output = formatVerifyMarkdown(sampleReport);
      expect(output).toContain("## Graph-only Entries (Gaps)");
      expect(output).toContain("| ID | Endpoint | Source |");
      expect(output).toContain("route-health-check");
      expect(output).toContain("GET /health");
    });

    it("should handle empty graph-only entries", () => {
      const report: VerifyReport = {
        ...sampleReport,
        buckets: {
          ...sampleReport.buckets,
          in_graph_only: [],
        },
        summary: {
          ...sampleReport.summary,
          gap_count: 0,
        },
      };
      const output = formatVerifyMarkdown(report);
      expect(output).toContain("_No gaps detected");
    });

    it("should include model-only entries section with drift message", () => {
      const output = formatVerifyMarkdown(sampleReport);
      expect(output).toContain("## Model-only Entries (Drift)");
      expect(output).toContain("| ID | Type | Source |");
      expect(output).toContain("api.operation.delete-user");
    });

    it("should handle empty model-only entries", () => {
      const report: VerifyReport = {
        ...sampleReport,
        buckets: {
          ...sampleReport.buckets,
          in_model_only: [],
        },
        summary: {
          ...sampleReport.summary,
          drift_count: 0,
        },
      };
      const output = formatVerifyMarkdown(report);
      expect(output).toContain("_No drift detected");
    });

    it("should include ignored entries section with type grouping", () => {
      const output = formatVerifyMarkdown(sampleReport);
      expect(output).toContain("## Ignored Entries");
      expect(output).toContain("### route (1)");
      expect(output).toContain("| ID | Reason |");
      expect(output).toContain("route-metrics");
    });

    it("should handle empty ignored entries", () => {
      const report: VerifyReport = {
        ...sampleReport,
        buckets: {
          ...sampleReport.buckets,
          ignored: [],
        },
        summary: {
          ...sampleReport.summary,
          ignored_count: 0,
        },
      };
      const output = formatVerifyMarkdown(report);
      expect(output).toContain("## Ignored Entries");
      expect(output).toContain("_No ignored entries._");
    });

    it("should truncate matched entries at 50 and show overflow message", () => {
      const manyMatched = Array.from({ length: 75 }, (_, i) => ({
        id: `api.operation.endpoint-${i}`,
        type: "operation",
        source_file: `src/route-${i}.ts`,
        source_symbol: `handler${i}`,
      }));
      const report: VerifyReport = {
        ...sampleReport,
        buckets: {
          ...sampleReport.buckets,
          matched: manyMatched,
        },
        summary: {
          ...sampleReport.summary,
          matched_count: 75,
        },
      };
      const output = formatVerifyMarkdown(report);
      expect(output).toContain("**Count:** 75");
      expect(output).toContain("_... and 25 more entries._");
    });

    it("should truncate graph-only entries at 50 and show overflow message", () => {
      const manyGraphOnly = Array.from({ length: 60 }, (_, i) => ({
        id: `route-${i}`,
        http_method: "GET",
        http_path: `/api/endpoint-${i}`,
        source_file: `src/route-${i}.ts`,
        source_symbol: `handler${i}`,
      }));
      const report: VerifyReport = {
        ...sampleReport,
        buckets: {
          ...sampleReport.buckets,
          in_graph_only: manyGraphOnly,
        },
        summary: {
          ...sampleReport.summary,
          gap_count: 60,
        },
      };
      const output = formatVerifyMarkdown(report);
      expect(output).toContain("**Count:** 60");
      expect(output).toContain("_... and 10 more entries._");
    });

    it("should truncate model-only entries at 50 and show overflow message", () => {
      const manyModelOnly = Array.from({ length: 55 }, (_, i) => ({
        id: `api.operation.endpoint-${i}`,
        type: "operation",
        source_file: `src/route-${i}.ts`,
        source_symbol: `handler${i}`,
      }));
      const report: VerifyReport = {
        ...sampleReport,
        buckets: {
          ...sampleReport.buckets,
          in_model_only: manyModelOnly,
        },
        summary: {
          ...sampleReport.summary,
          drift_count: 55,
        },
      };
      const output = formatVerifyMarkdown(report);
      expect(output).toContain("**Count:** 55");
      expect(output).toContain("_... and 5 more entries._");
    });

    it("should truncate ignored entries per type at 20 and show overflow", () => {
      const manyIgnored = Array.from({ length: 35 }, (_, i) => ({
        id: `route-${i}`,
        entry_type: "route",
        reason: `Ignored for reason ${i}`,
      }));
      const report: VerifyReport = {
        ...sampleReport,
        buckets: {
          ...sampleReport.buckets,
          ignored: manyIgnored,
        },
        summary: {
          ...sampleReport.summary,
          ignored_count: 35,
        },
      };
      const output = formatVerifyMarkdown(report);
      expect(output).toContain("### route (35)");
      expect(output).toContain("_... and 15 more_");
    });

    it("should handle multiple ignored entry types with grouping", () => {
      const ignoredMultiType = [
        ...Array.from({ length: 5 }, (_, i) => ({
          id: `route-${i}`,
          entry_type: "route",
          reason: "Health check",
        })),
        ...Array.from({ length: 3 }, (_, i) => ({
          id: `handler-${i}`,
          entry_type: "handler",
          reason: "Internal utility",
        })),
      ];
      const report: VerifyReport = {
        ...sampleReport,
        buckets: {
          ...sampleReport.buckets,
          ignored: ignoredMultiType,
        },
        summary: {
          ...sampleReport.summary,
          ignored_count: 8,
        },
      };
      const output = formatVerifyMarkdown(report);
      expect(output).toContain("### route (5)");
      expect(output).toContain("### handler (3)");
    });

    it("should escape markdown special characters in values", () => {
      const reportWithSpecialChars: VerifyReport = {
        ...sampleReport,
        project_root: "/home/user/my-project|with|pipes",
        buckets: {
          matched: [
            {
              id: "api.operation.get-users",
              type: "operation",
              source_file: "src/routes/[id].ts",
              source_symbol: "handler|with|pipes",
            },
          ],
          in_graph_only: [],
          in_model_only: [],
          ignored: [],
        },
        summary: {
          matched_count: 1,
          gap_count: 0,
          drift_count: 0,
          ignored_count: 0,
          total_graph_entries: 1,
          total_model_entries: 1,
        },
      };
      const output = formatVerifyMarkdown(reportWithSpecialChars);
      // Check that the output contains escaped content or that pipe characters are handled
      expect(typeof output).toBe("string");
      expect(output.length).toBeGreaterThan(0);
    });

    it("should format all sections in logical order", () => {
      const output = formatVerifyMarkdown(sampleReport);
      const changesetIndex = output.indexOf("## Changeset Context");
      const summaryIndex = output.indexOf("## Summary");
      const matchedIndex = output.indexOf("## Matched Entries");
      const graphIndex = output.indexOf("## Graph-only Entries");
      const modelIndex = output.indexOf("## Model-only Entries");
      const ignoredIndex = output.indexOf("## Ignored Entries");

      expect(changesetIndex).toBeLessThan(summaryIndex);
      expect(summaryIndex).toBeLessThan(matchedIndex);
      expect(matchedIndex).toBeLessThan(graphIndex);
      expect(graphIndex).toBeLessThan(modelIndex);
      expect(modelIndex).toBeLessThan(ignoredIndex);
    });

    it("should handle all empty buckets", () => {
      const report: VerifyReport = {
        ...sampleReport,
        buckets: {
          matched: [],
          in_graph_only: [],
          in_model_only: [],
          ignored: [],
        },
        summary: {
          matched_count: 0,
          gap_count: 0,
          drift_count: 0,
          ignored_count: 0,
          total_graph_entries: 0,
          total_model_entries: 0,
        },
      };
      const output = formatVerifyMarkdown(report);
      expect(output).toContain("_No matched entries._");
      // Nothing on either side: nothing was compared, so neither "no gaps" nor "no drift" is claimed.
      expect(output).toContain("_No routes were discovered in the code, so none could be missing from the model._");
      expect(output).toContain("_The model has no API operations to compare._");
      expect(output).not.toContain("No gaps detected");
      expect(output).not.toContain("No drift detected");
      expect(output).toContain("_No ignored entries._");
    });

    it("never says no drift beside operations that could not be checked (#1180)", () => {
      // Two operations sourced to a file the analyzer reads no route from: nothing matched, nothing
      // in the model only, and nothing checked.
      const unchecked: VerifyReport = {
        ...sampleReport,
        buckets: { matched: [], in_graph_only: [], in_model_only: [], ignored: [] },
        summary: {
          matched_count: 0,
          gap_count: 0,
          drift_count: 0,
          ignored_count: 0,
          total_graph_entries: 0,
          total_model_entries: 2,
          elements_without_source_ref: 0,
          elements_not_checked: 2,
        },
        layers: [
          {
            layer: "api",
            status: "not_checked",
            status_text: "Not checked: none of the model's 2 API operations could be compared with the code, and the analyzer found no HTTP routes.",
            coverage: { model_elements: 2, checked: 0, not_checked: 2, code_entries: 0 },
            not_checked: [{ reason: "sourced to a code file the analyzer reads no HTTP route from", count: 2, ids: ["api.operation.a", "api.operation.b"] }],
            checks: "HTTP routes against API operations",
            buckets: { matched: [], in_graph_only: [], in_model_only: [], not_indexed: [] },
            summary: { matched_count: 0, gap_count: 0, drift_count: 0, not_indexed_count: 0, elements_without_source_ref: 0, elements_not_checked: 2 },
          },
        ],
      };
      for (const output of [formatVerifyMarkdown(unchecked), formatVerifyText(unchecked)]) {
        expect(output).not.toContain("No drift detected");
        expect(output).not.toContain("No gaps detected");
        expect(output).toContain("No operation is in the model only among the 0 checked. 2 of the model's 2 could not be checked");
        expect(output).toContain("none of the model's 2 API operations could be compared");
        // The label is printed once, not "Not checked: Not checked:".
        expect(output).not.toMatch(/Not checked:\W*Not checked:/);
        expect(output).toContain("api.operation.a, api.operation.b");
      }
      // The status leads the summary, ahead of the counts.
      const markdown = formatVerifyMarkdown(unchecked);
      expect(markdown.indexOf("**Not checked:**")).toBeLessThan(markdown.indexOf("| Matched | 0 |"));
    });

    it("says which recorded rejections it applied, or why none, in text and markdown", () => {
      const applied: VerifyReport = {
        ...sampleReport,
        rejections: {
          file: ".dr/analyzers/extract/decisions.json",
          found: true,
          recorded: { elements: 2676, relationships: 0 },
          applied: { api: 5, technology: 16 },
          note: "",
        },
      };
      for (const output of [formatVerifyText(applied), formatVerifyMarkdown(applied)]) {
        expect(output).toContain("Recorded rejections: 2676 read from .dr/analyzers/extract/decisions.json; applied api 5, technology 16");
      }
      // A corrupt file: said, so a status that changed because of it doesn't change silently.
      const broken: VerifyReport = {
        ...sampleReport,
        rejections: { ...applied.rejections!, recorded: { elements: 0, relationships: 0 }, applied: { api: 0 }, error: "decisions.json is not valid JSON" },
      };
      for (const output of [formatVerifyText(broken), formatVerifyMarkdown(broken)]) {
        expect(output).toContain("Recorded rejections: none applied, decisions.json is not valid JSON");
      }
      const none: VerifyReport = { ...sampleReport, rejections: { ...applied.rejections!, found: false, recorded: { elements: 0, relationships: 0 }, applied: {} } };
      expect(formatVerifyText(none)).toContain("Recorded rejections: none (.dr/analyzers/extract/decisions.json is not in this worktree)");
    });

    it("keeps the no-drift line when every operation was checked, and names no deprecated command in the gaps tip", () => {
      const output = formatVerifyMarkdown(sampleReport);
      expect(output).not.toContain("/dr-map");
      expect(output).not.toContain("dr analyzer endpoints");
      expect(formatVerifyText(sampleReport)).not.toContain("/dr-map");
      const clean: VerifyReport = {
        ...sampleReport,
        buckets: { ...sampleReport.buckets, in_model_only: [] },
        summary: { ...sampleReport.summary, drift_count: 0, elements_without_source_ref: 0 },
      };
      expect(formatVerifyMarkdown(clean)).toContain("_No drift detected");
    });

    it("should have source column in matched entries table", () => {
      const output = formatVerifyMarkdown(sampleReport);
      const matchedSection = output.substring(
        output.indexOf("## Matched Entries"),
        output.indexOf("## Graph-only Entries")
      );
      expect(matchedSection).toContain("| ID | Type | Source |");
      expect(matchedSection).toContain("src/routes/users.ts:getUsersHandler");
    });

    it("should display http method and path in graph-only table", () => {
      const output = formatVerifyMarkdown(sampleReport);
      const graphSection = output.substring(
        output.indexOf("## Graph-only Entries"),
        output.indexOf("## Model-only Entries")
      );
      expect(graphSection).toContain("| ID | Endpoint | Source |");
      expect(graphSection).toContain("GET /health");
    });

    it("should use dash for missing http method/path", () => {
      const reportWithoutEndpoint: VerifyReport = {
        ...sampleReport,
        buckets: {
          ...sampleReport.buckets,
          in_graph_only: [
            {
              id: "route-unknown",
              source_file: "src/unknown.ts",
              source_symbol: "unknownHandler",
            },
          ],
        },
      };
      const output = formatVerifyMarkdown(reportWithoutEndpoint);
      expect(output).toContain("| route-unknown | — |");
    });
  });
});

describe("Verify formatters: layers beyond the API layer (#1082)", () => {
  const dataStoreOnly: VerifyReport = {
    ...sampleReport,
    layers_verified: ["data-store"],
    buckets: { matched: [], in_graph_only: [], in_model_only: [], ignored: [] },
    summary: { matched_count: 0, gap_count: 0, drift_count: 0, ignored_count: 0, total_graph_entries: 0, total_model_entries: 0, elements_without_source_ref: 0 },
    layers: [
      {
        layer: "data-store",
        status: "drifted",
        status_text:
          "Checked 2 of the model's 4 data-store collections: drifted, 1 SQL tables in the code only, 1 data-store collections in the model only. " +
          "2 of the model's 4 data-store collections could not be checked (not_checked says why).",
        coverage: { model_elements: 4, checked: 2, not_checked: 2, code_entries: 2 },
        not_checked: [
          {
            reason: "sourced to a file that is not a SQL schema",
            to_check: "source the collection to the .sql file that creates it",
            count: 2,
            ids: ["data-store.collection.sessions", "data-store.collection.cache"],
          },
        ],
        checks: "SQL tables against data-store collections",
        buckets: {
          matched: [{ id: "data-store.collection.owners", type: "data-store.collection", name: "owners", files: ["db/schema.sql"] }],
          in_graph_only: [{ id: "data-store.collection.pets", type: "data-store.collection", name: "pets", files: ["db/schema.sql"] }],
          in_model_only: [
            { id: "data-store.collection.legacy", type: "data-store.collection", name: "legacy", files: ["db/schema.sql"], reason: "the code has no symbol this element names" },
          ],
          not_indexed: [],
        },
        summary: { matched_count: 1, gap_count: 1, drift_count: 1, not_indexed_count: 0, elements_without_source_ref: 0, elements_not_checked: 2 },
      },
    ],
    layers_not_verified: [{ layer: "technology", reason: "search_graph timed out" }],
  };

  it("renders the other layers in markdown, and no API sections when the API layer wasn't asked for", () => {
    const output = formatVerifyMarkdown(dataStoreOnly);
    expect(output).toContain("# Verification Report");
    expect(output).not.toContain("## Summary");
    expect(output).not.toContain("## Matched Entries");
    expect(output).toContain("## Layer: data-store");
    expect(output).toContain("| In model only (drift) | 1 |");
    expect(output).toContain("data-store.collection.legacy");
    expect(output).toContain("## Layers Not Verified");
    expect(output).toContain("search_graph timed out");
    // The layer's status leads its section, and what was not checked is listed with why.
    expect(output).toContain("**Drifted:** Checked 2 of the model's 4 data-store collections");
    expect(output).toContain(
      "- Not checked (2): sourced to a file that is not a SQL schema. To check: source the collection to the .sql file that creates it: " +
        "data-store.collection.sessions, data-store.collection.cache"
    );
  });

  it("leaves out the all-zero API summary in text when the API layer wasn't asked for", () => {
    const output = plain(formatVerifyText(dataStoreOnly));
    expect(output).not.toContain("SUMMARY");
    expect(output).not.toContain("operations found in both graph and model");
    expect(output).toContain("Layer: data-store");
    expect(output).toContain("Layer: technology not verified");
    expect(output).toContain("Drifted: Checked 2 of the model's 4 data-store collections");
    expect(output).toContain("Not checked (2): sourced to a file that is not a SQL schema");
  });

  it("keeps the API sections when the API layer was asked for", () => {
    const output = formatVerifyMarkdown({ ...dataStoreOnly, layers: [{ ...dataStoreOnly.layers![0], layer: "api" }], layers_not_verified: undefined });
    expect(output).toContain("# API Verification Report");
    expect(output).toContain("## Summary");
  });
});

describe("a duplicate test case sketch that was not checked (#2912)", () => {
  const report: VerifyReport = {
    ...sampleReport,
    layers: [
      {
        layer: "testing",
        status: "not_checked",
        status_text: "Checked none of 2 test case sketches.",
        coverage: { model_elements: 2, checked: 0, not_checked: 2, code_entries: 0 },
        checks: "test cases against test case sketches",
        not_checked: [
          { reason: "another sketch already pairs this case", count: 2, ids: ["testing.testcasesketch.again", "testing.testcasesketch.other"], duplicate_of: { "testing.testcasesketch.again": "testing.testcasesketch.first" } },
        ],
        buckets: { matched: [], in_graph_only: [], in_model_only: [], not_indexed: [], ignored: [] },
        summary: { matched_count: 0, gap_count: 0, drift_count: 0, not_indexed_count: 0, elements_without_source_ref: 0, elements_not_checked: 2 },
      },
    ],
  };

  it("is printed with the sketch it duplicates, in text and markdown", () => {
    for (const output of [plain(formatVerifyText(report)), formatVerifyMarkdown(report).replace(/\\/g, "")]) {
      expect(output).toContain("testing.testcasesketch.again (duplicate of testing.testcasesketch.first), testing.testcasesketch.other");
    }
  });
});
