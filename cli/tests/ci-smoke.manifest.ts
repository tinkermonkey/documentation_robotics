/**
 * CI Smoke Test Manifest
 *
 * Curated list of test files that cover all critical CLI paths.
 * CI's Build & Smoke Tests job runs these, and its Unit Tests jobs run the whole unit suite
 * (scripts/test-blocks.mjs), so the integration tests listed here are the only ones CI runs.
 * The full suite runs locally via `npm test`.
 *
 * Selection criteria:
 * - CLI entry point and every major command group
 * - Core domain model (Model, Layer, Element, Manifest)
 * - Validation pipeline (schema, naming, references)
 * - Export system (multi-format roundtrip)
 * - Changeset/staging workflow
 * - Schema integrity (spec/dist sync)
 *
 * To add a test: append its path (relative to cli/) to this array.
 * To validate locally: run `npm run test:smoke`
 */
export const SMOKE_TESTS: string[] = [
  // CLI Entry Point & Commands
  "tests/integration/commands.test.ts",
  "tests/integration/version-command.test.ts",
  "tests/integration/element-command.test.ts",
  "tests/integration/info-command.test.ts",
  "tests/integration/stats-command.test.ts",
  "tests/integration/error-scenarios.test.ts",

  // Core Domain Model
  "tests/unit/core/model.test.ts",
  "tests/unit/core/layer.test.ts",
  "tests/unit/core/element.test.ts",
  "tests/unit/core/manifest.test.ts",
  "tests/unit/core/reference-registry.test.ts",

  // Validation Pipeline
  "tests/unit/validators/schema-validator-fallback.test.ts",
  "tests/unit/validators/naming-validator.test.ts",
  "tests/unit/validators/reference-validator.test.ts",

  // Export System
  "tests/integration/export-command.test.ts",
  "tests/integration/export-roundtrip.test.ts",

  // Changesets & Staging
  "tests/unit/core/staged-changeset.test.ts",
  "tests/integration/changeset-export-import.test.ts",
  "tests/integration/staging-workflow.test.ts",

  // Schema & Spec Integrity
  "tests/integration/validate-schemas.test.ts",
  "tests/integration/conformance-command.test.ts",

  // Cross-Layer References
  "tests/integration/source-reference.test.ts",

  // Farm Commands (JSON output for automation)
  "tests/integration/farm-commands-json.test.ts",

  // MCP Server
  "tests/integration/mcp-server-smoke.test.ts",
  "tests/integration/mcp-http-transport-smoke.test.ts",
  // The server instructions stay under the 4,096-character cap clients truncate at (#1522)
  "tests/unit/mcp/server-instructions.test.ts",
  // changeset_verify results stay within their 15 KB compact target, sized note included (#1554, #2541)
  "tests/unit/mcp/changeset-verify-tool.test.ts",
];
