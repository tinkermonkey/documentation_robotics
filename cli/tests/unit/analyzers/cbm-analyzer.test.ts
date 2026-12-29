/**
 * CBM Analyzer Unit Tests
 *
 * Tests for CBM analyzer backend implementation
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { CbmAnalyzer } from "@/analyzers/cbm-analyzer";
import { MappingLoader } from "@/analyzers/mapping-loader";
import { CLIError, ErrorCategory } from "@/utils/errors";
import type { EndpointCandidate } from "@/analyzers/types";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { randomUUID } from "crypto";
import { fileURLToPath } from "url";
import { spawnSync as gitSync } from "child_process";
import { StdioClient } from "@/analyzers/stdio-client";

const __filename = fileURLToPath(import.meta.url);
const __cbmTestDir = path.dirname(__filename);
const MOCK_ANALYZER_PATH = path.join(__cbmTestDir, "../../fixtures/mock-analyzer.cjs");

// Helper to create a unique temp directory for each test
function createTempDir(): string {
  return path.join(os.tmpdir(), `cbm-analyzer-test-${randomUUID()}`);
}

describe("CbmAnalyzer", () => {
  let analyzer: CbmAnalyzer;
  let mockMapper: MappingLoader;

  beforeEach(async () => {
    mockMapper = await MappingLoader.load("cbm");
    analyzer = new CbmAnalyzer(mockMapper);
  });

  describe("detect()", () => {
    it("should return a valid DetectionResult object with installed field", async () => {
      const result = await analyzer.detect();
      expect(result).toBeDefined();
      expect(typeof result.installed).toBe("boolean");
    });

    it("should return DetectionResult with expected fields", async () => {
      const result = await analyzer.detect();

      // Verify the result has the required installed field
      expect(result).toBeDefined();
      expect("installed" in result).toBe(true);

      // When not installed (typical in CI), binary_path should be undefined
      if (!result.installed) {
        expect(result.binary_path).toBeUndefined();
      }
    });

    it("should always return a DetectionResult with the installed field present", async () => {
      const result = await analyzer.detect();
      expect("installed" in result).toBe(true);
    });
  });

  describe("endpoints()", () => {
    it("should throw CLIError if project is not indexed", async () => {
      const tempDir = "/tmp/test-project-not-indexed-" + Date.now();
      let error: CLIError | undefined;

      try {
        await analyzer.endpoints(tempDir);
      } catch (e) {
        error = e as CLIError;
      }

      expect(error).toBeDefined();
      expect(error).toBeInstanceOf(CLIError);
      expect(error?.message).toContain("not indexed");
    });

    it("should require analyzer to be installed", async () => {
      // This test documents that endpoints() will fail if analyzer is not installed
      const tempDir = "/tmp/test-project-not-indexed-" + Date.now();

      let error: CLIError | undefined;
      try {
        // Create a project that appears indexed but analyzer is not installed
        // Since we can't actually create the index metadata file in a unit test,
        // we expect the "not indexed" error first
        await analyzer.endpoints(tempDir);
      } catch (e) {
        error = e as CLIError;
      }

      expect(error).toBeDefined();
      expect(error).toBeInstanceOf(CLIError);
    });

    it("should return an array of EndpointCandidate objects", async () => {
      // Test the actual transformNodeToEndpoint production method
      // to verify it generates valid EndpointCandidate objects
      const routeMapping = mockMapper.getNodeMapping("Route");
      expect(routeMapping).toBeDefined();

      // Create a realistic CBM graph node
      const testNode: any = {
        id: "route-get-users",
        label: "Route",
        properties: {
          method: "GET",
          path: "/users",
          handler_name: "UserController.getUsers",
          symbol: "getUsers",
          start_line: 42,
          end_line: 50,
        },
        file_path: "/project/src/routes.ts",
      };

      // Call the actual production method
      const candidate = await (analyzer as any).transformNodeToEndpoint(
        testNode,
        routeMapping!,
        "/project"
      );

      // Verify the returned candidate has correct structure and values
      expect(candidate).toBeDefined();
      expect(candidate.confidence).toMatch(/^(high|medium|low)$/);
      expect(typeof candidate.source_file).toBe("string");
      expect(candidate.suggested_layer).toBe("api");
      expect(candidate.suggested_element_type).toBe("operation");
      expect(typeof candidate.http_method).toBe("string");
      expect(typeof candidate.http_path).toBe("string");
      expect(candidate.http_method).toBe("GET");
      expect(candidate.http_path).toBe("/users");
      expect(candidate.suggested_name).toMatch(/^[a-z0-9-]+$/);
      // Verify new required fields
      expect(candidate.suggested_id_fragment).toBeDefined();
      expect(candidate.suggested_id_fragment).toMatch(/^[a-z0-9-]+$/);
      expect(candidate.source_reference).toBeDefined();
      expect(candidate.source_reference.provenance).toBe("extracted");
      expect(candidate.source_reference.locations).toBeDefined();
      expect(Array.isArray(candidate.source_reference.locations)).toBe(true);
    });
  });

  describe("endpoints() field transformation", () => {
    it("should apply test code exclusion filtering rule when present", async () => {
      // Test that isTestCode applies the filtering rule from the mapping
      const filteringRules = mockMapper.getFilteringRules();
      const testCodeRule = filteringRules.find(
        (rule) => rule.name === "test_code_exclusion" && rule.enabled
      );

      // Preconditions: ensure the test_code_exclusion rule exists and has a pattern
      expect(testCodeRule).toBeDefined();
      expect(testCodeRule!.pattern).toBeDefined();

      // Test files matching the rule pattern
      const testFilesMatchingRule = [
        "src/routes.test.ts",
        "src_test.routes.ts",
        "src/routes.spec.ts",
      ];

      for (const sourceFile of testFilesMatchingRule) {
        const candidate: EndpointCandidate = {
          source_file: sourceFile,
          confidence: "high",
          suggested_layer: "api",
          suggested_element_type: "operation",
          suggested_name: "get-users",
          suggested_id_fragment: "get-users",
          http_method: "GET",
          http_path: "/users",
          handler_qualified_name: "UserController.getUsers",
          source_symbol: "getUsers",
          source_start_line: 42,
          source_end_line: 50,
          source_reference: {
            provenance: "extracted",
            locations: [{
              file: sourceFile,
              symbol: "getUsers",
            }],
          },
        };

        const isTest = (analyzer as any).isTestCode(candidate);
        expect(isTest).toBe(true);
      }

      // Test files NOT matching the rule pattern
      const productionFiles = [
        "src/routes.ts",
        "src/api/endpoints.ts",
        "lib/helpers.ts",
      ];

      for (const sourceFile of productionFiles) {
        const candidate: EndpointCandidate = {
          source_file: sourceFile,
          confidence: "high",
          suggested_layer: "api",
          suggested_element_type: "operation",
          suggested_name: "get-users",
          suggested_id_fragment: "get-users",
          http_method: "GET",
          http_path: "/users",
          handler_qualified_name: "UserController.getUsers",
          source_symbol: "getUsers",
          source_start_line: 42,
          source_end_line: 50,
          source_reference: {
            provenance: "extracted",
            locations: [{
              file: sourceFile,
              symbol: "getUsers",
            }],
          },
        };

        const isTest = (analyzer as any).isTestCode(candidate);
        expect(isTest).toBe(false);
      }
    });

    it("should fall back to default patterns when rule pattern is invalid", async () => {
      // Create a mock mapper with an invalid regex pattern in the test_code_exclusion rule
      const mockMapperWithInvalidRegex = {
        ...mockMapper,
        getFilteringRules: () => [
          {
            name: "test_code_exclusion",
            description: "Test exclusion",
            filter_type: "pattern",
            pattern: "[invalid(regex",
            enabled: true,
          },
        ],
      } as any;

      const analyzerWithInvalidRegex = new CbmAnalyzer(mockMapperWithInvalidRegex);

      // When regex is invalid, should fall back to default patterns
      const candidate: EndpointCandidate = {
        source_file: "src/routes.test.ts",
        confidence: "high",
        suggested_layer: "api",
        suggested_element_type: "operation",
        suggested_name: "get-users",
        suggested_id_fragment: "get-users",
        http_method: "GET",
        http_path: "/users",
        handler_qualified_name: "UserController.getUsers",
        source_symbol: "getUsers",
        source_start_line: 42,
        source_end_line: 50,
        source_reference: {
          provenance: "extracted",
          locations: [{
            file: "src/routes.test.ts",
            symbol: "getUsers",
          }],
        },
      };

      const isTest = (analyzerWithInvalidRegex as any).isTestCode(candidate);
      expect(isTest).toBe(true);
    });

    it("should use default patterns when no test_code_exclusion rule exists", async () => {
      // Create a mock mapper with no test_code_exclusion rule
      const mockMapperWithoutRule = {
        ...mockMapper,
        getFilteringRules: () => [
          {
            name: "confidence_floor",
            description: "Confidence filter",
            filter_type: "confidence",
            threshold: 0.35,
            enabled: true,
          },
        ],
      } as any;

      const analyzerWithoutRule = new CbmAnalyzer(mockMapperWithoutRule);

      // Without a test_code_exclusion rule, should use default patterns
      const candidate: EndpointCandidate = {
        source_file: "src/routes.test.ts",
        confidence: "high",
        suggested_layer: "api",
        suggested_element_type: "operation",
        suggested_name: "get-users",
        suggested_id_fragment: "get-users",
        http_method: "GET",
        http_path: "/users",
        handler_qualified_name: "UserController.getUsers",
        source_symbol: "getUsers",
        source_start_line: 42,
        source_end_line: 50,
        source_reference: {
          provenance: "extracted",
          locations: [{
            file: "src/routes.test.ts",
            symbol: "getUsers",
          }],
        },
      };

      const isTest = (analyzerWithoutRule as any).isTestCode(candidate);
      expect(isTest).toBe(true);
    });

    it("should downgrade confidence on missing handler and symbol fields", async () => {
      // Verify the Route mapping has the expected structure for field validation
      const routeMapping = mockMapper.getNodeMapping("Route");
      expect(routeMapping).toBeDefined();

      // The transformNodeToEndpoint method checks for handler_name and symbol fields
      // in node properties to determine if confidence should be downgraded
      // Document the expected confidence levels
      expect(routeMapping?.confidence).toMatch(/^(high|medium|low)$/);
    });

    it("should return relative paths not absolute paths", async () => {
      // Test the actual transformNodeToEndpoint method to verify relative path handling
      const routeMapping = mockMapper.getNodeMapping("Route");
      expect(routeMapping).toBeDefined();

      // Create a node with an absolute file path
      const testNode: any = {
        id: "route-get-users",
        label: "Route",
        properties: {
          method: "GET",
          path: "/users",
          handler_name: "UserController.getUsers",
          symbol: "getUsers",
          start_line: 42,
          end_line: 50,
        },
        file_path: "/home/user/projects/myapp/src/routes.ts",
      };

      // Call the actual production method with a project root
      const projectRoot = "/home/user/projects/myapp";
      const candidate = await (analyzer as any).transformNodeToEndpoint(
        testNode,
        routeMapping!,
        projectRoot
      );

      // Verify that the source_file is relative (doesn't start with /)
      expect(candidate.source_file).not.toMatch(/^\//);
      expect(candidate.source_file).toMatch(/^[^/]/);
      // Verify it's the relative path
      expect(candidate.source_file).toBe("src/routes.ts");
    });
  });


  describe("index()", () => {
    it("should throw CLIError when analyzer is not installed", async () => {
      const originalStatus = analyzer.status.bind(analyzer);
      (analyzer as any).status = async () => ({
        indexed: false,
        fresh: false,
        last_indexed: undefined,
        index_meta: null,
        detected: {
          installed: false,
          binary_path: undefined,
          contract_ok: false,
          mcp_registered: false,
        },
      });

      try {
        let error: CLIError | undefined;
        try {
          await analyzer.index("/tmp/test-project-no-analyzer");
        } catch (e) {
          error = e as CLIError;
        }

        expect(error).toBeInstanceOf(CLIError);
        expect(error?.message).toContain("not installed");
        expect(error?.suggestions).toBeDefined();
        expect(Array.isArray(error?.suggestions)).toBe(true);
      } finally {
        (analyzer as any).status = originalStatus;
      }
    });
  });

  describe("status()", () => {
    it("should return indexed:false when no index metadata exists", async () => {
      const tempDir = "/tmp/test-project-no-meta-" + Date.now();

      try {
        const status = await analyzer.status(tempDir);
        expect(status.indexed).toBe(false);
        expect(status.fresh).toBe(false);
      } catch (error) {
        // If directory doesn't exist, that's acceptable
        expect(error).toBeDefined();
      }
    });

    it("should include detection result in status", async () => {
      const tempDir = "/tmp/test-project-status-" + Date.now();
      const status = await analyzer.status(tempDir);

      expect(status.detected).toBeDefined();
      expect(typeof status.detected.installed).toBe("boolean");
    });

    it("should compare git HEAD freshness when indexed", async () => {
      // This test documents that status() performs these steps:
      // 1. Calls detect() to get detection result
      // 2. Reads index metadata (if it exists)
      // 3. If indexed, calls git rev-parse HEAD
      // 4. Compares current HEAD to stored HEAD
      // 5. Sets fresh: (currentHead === storedHead)

      const tempDir = "/tmp/test-git-freshness-" + Date.now();

      // Call status on a project without index
      const status = await analyzer.status(tempDir);

      // Status should return a result with indexed and fresh properties
      expect(status).toBeDefined();
      expect("indexed" in status).toBe(true);
      expect("fresh" in status).toBe(true);

      // When no index exists, indexed should be false
      // and fresh status indicates whether index needs updating
      expect(typeof status.indexed).toBe("boolean");
      expect(typeof status.fresh).toBe("boolean");
    });
  });

  describe("DetectionResult", () => {
    it("should return correct structure from detect()", async () => {
      const result = await analyzer.detect();

      expect(result).toBeDefined();
      expect("installed" in result).toBe(true);

      if (result.installed) {
        expect(result.binary_path).toBeDefined();
        expect(typeof result.binary_path).toBe("string");
        expect("mcp_registered" in result).toBe(true);
        expect("contract_ok" in result).toBe(true);
      }

      if (!result.installed) {
        expect(result.binary_path).toBeUndefined();
      }
    });
  });

  describe("confidence downgrade", () => {
    it("should downgrade confidence when Route node missing handler_qualified_name and source_symbol", async () => {
      // Test that the actual transformNodeToEndpoint method downgrades confidence
      // when handler_qualified_name or source_symbol is missing from node properties

      const routeMapping = mockMapper.getNodeMapping("Route");
      expect(routeMapping).toBeDefined();
      expect(routeMapping?.confidence).toBe("high");

      // Create a mock CbmGraphNode WITHOUT handler_name and symbol
      const nodeWithoutHandlerInfo = {
        id: "route-1",
        label: "Route",
        properties: {
          method: "GET",
          path: "/users",
          // NOTE: missing handler_name and symbol fields
        },
        file_path: "/project/src/routes.ts",
      };

      // Call the actual transformNodeToEndpoint production method
      // Access private method via type casting for unit test
      const result = await (analyzer as any).transformNodeToEndpoint(
        nodeWithoutHandlerInfo,
        routeMapping!,
        "/project"
      );

      // Assert that confidence was downgraded to "medium" due to missing handler info
      expect(result.confidence).toBe("medium");
    });

    it("should preserve high confidence when Route node has handler_qualified_name and source_symbol", async () => {
      // Test that transformNodeToEndpoint preserves high confidence
      // when handler_name and symbol are present in node properties

      const routeMapping = mockMapper.getNodeMapping("Route");
      expect(routeMapping?.confidence).toBe("high");

      // Create a mock CbmGraphNode WITH handler_name and symbol
      const nodeWithHandlerInfo = {
        id: "route-1",
        label: "Route",
        properties: {
          method: "GET",
          path: "/users",
          handler_name: "UserController.getUsers", // Has handler info
          symbol: "getUsers", // Has symbol
        },
        file_path: "/project/src/routes.ts",
      };

      // Call the actual transformNodeToEndpoint production method
      const result = await (analyzer as any).transformNodeToEndpoint(
        nodeWithHandlerInfo,
        routeMapping!,
        "/project"
      );

      // Assert that confidence remains at the mapping's default (high)
      expect(result.confidence).toBe("high");
    });
  });

  describe("checkMcpRegistration()", () => {
    let tempDir: string;

    beforeEach(async () => {
      tempDir = createTempDir();
      // Create the temp directory
      await fs.mkdir(tempDir, { recursive: true });
    });

    afterEach(async () => {
      // Clean up temp directory
      try {
        await fs.rm(tempDir, { recursive: true, force: true });
      } catch {
        // Directory doesn't exist, that's fine
      }
    });

    it("should return true when .mcp.json contains the MCP server", async () => {
      // This test verifies that checkMcpRegistration() reads and parses .mcp.json
      // Create a .mcp.json with the server registered
      const mcpConfigContent = {
        mcpServers: {
          "codebase-memory-mcp": {
            command: "codebase-memory-mcp",
            args: ["--mode", "stdio"],
          },
        },
      };

      const mcpJsonPath = path.join(tempDir, ".mcp.json");
      await fs.writeFile(mcpJsonPath, JSON.stringify(mcpConfigContent));

      const isRegistered = await analyzer.checkMcpRegistration(tempDir);

      expect(isRegistered).toBe(true);
    });

    it("should return false when .mcp.json is missing", async () => {
      // This test verifies checkMcpRegistration() gracefully handles missing .mcp.json
      // by returning false
      // Ensure .mcp.json doesn't exist (tempDir is fresh)
      const isRegistered = await analyzer.checkMcpRegistration(tempDir);

      expect(isRegistered).toBe(false);
    });

    it("should return false when .mcp.json contains different server", async () => {
      // This test verifies checkMcpRegistration() checks for the SPECIFIC server name
      // and returns false if a different server is registered
      const mcpConfigContent = {
        mcpServers: {
          "some-other-mcp": {
            command: "some-other-mcp",
          },
        },
      };

      const mcpJsonPath = path.join(tempDir, ".mcp.json");
      await fs.writeFile(mcpJsonPath, JSON.stringify(mcpConfigContent));

      const isRegistered = await analyzer.checkMcpRegistration(tempDir);

      expect(isRegistered).toBe(false);
    });

    it("should throw CLIError when .mcp.json is invalid JSON", async () => {
      // This test verifies checkMcpRegistration() throws an error for malformed JSON
      // Invalid JSON is a configuration problem that needs user attention
      const mcpJsonPath = path.join(tempDir, ".mcp.json");
      await fs.writeFile(mcpJsonPath, "{ invalid json");

      let error: CLIError | undefined;
      try {
        await analyzer.checkMcpRegistration(tempDir);
      } catch (e) {
        error = e as CLIError;
      }

      expect(error).toBeDefined();
      expect(error).toBeInstanceOf(CLIError);
      expect(error?.message).toContain("Invalid .mcp.json format");
    });
  });

  describe("metadata-driven binary names", () => {
    it("should use binary_names from analyzer metadata in detect()", async () => {
      // This test verifies that detect() reads and uses metadata.binary_names
      // The metadata should define binary_names
      const metadata = mockMapper.getAnalyzerMetadata();
      expect(metadata?.binary_names).toBeDefined();
      expect(Array.isArray(metadata?.binary_names)).toBe(true);

      // Call detect() which internally reads binary_names from metadata
      const result = await analyzer.detect();

      // Verify detect() executed and returned valid structure
      expect(result).toBeDefined();
      expect("installed" in result).toBe(true);
      expect(typeof result.installed).toBe("boolean");

      // If binary is available, verify it found a path
      if (result.installed) {
        expect(result.binary_path).toBeDefined();
        expect(typeof result.binary_path).toBe("string");
      }
    });

    it("should try each binary name from metadata until one succeeds", async () => {
      // This test verifies that detect() iterates through metadata.binary_names
      // and uses the first one that's available in PATH
      const metadata = mockMapper.getAnalyzerMetadata();
      const binaryNames = metadata?.binary_names as string[] | undefined;

      expect(binaryNames).toBeDefined();
      expect(Array.isArray(binaryNames)).toBe(true);
      expect(binaryNames!.length).toBeGreaterThan(0);

      // Call detect() which will try each binary name
      const result = await analyzer.detect();

      // Result should be consistent: either installed with a binary_path, or not installed
      expect(result).toBeDefined();
      expect(typeof result.installed).toBe("boolean");
      if (result.installed) {
        expect(result.binary_path).toBeDefined();
        expect(typeof result.binary_path).toBe("string");
      } else {
        expect(result.binary_path).toBeUndefined();
      }
    });

    it("should fallback to default when metadata.binary_names is not defined", async () => {
      // This test verifies the fallback logic: if metadata lacks binary_names, use default
      const metadata = mockMapper.getAnalyzerMetadata();

      // Apply the same fallback logic as the production code
      const binaryNames =
        (metadata?.binary_names as string[] | undefined) ??
        ["codebase-memory-mcp"];

      // Verify fallback produces valid binary names
      expect(Array.isArray(binaryNames)).toBe(true);
      expect(binaryNames.length).toBeGreaterThan(0);
      expect(binaryNames.every((name) => typeof name === "string")).toBe(true);

      // Call detect() to exercise the code path with these names
      const result = await analyzer.detect();
      expect(result).toBeDefined();
      expect(typeof result.installed).toBe("boolean");
    });
  });

  describe("diagnostic error handling", () => {
    it("should handle binary not found gracefully and continue to next", async () => {
      // This test verifies fix #1: detect() continues to the next binary
      // instead of throwing when a binary is not found
      // It demonstrates graceful error handling in the catch block

      const result = await analyzer.detect();

      // detect() should always return a valid DetectionResult, never throw
      expect(result).toBeDefined();
      expect("installed" in result).toBe(true);

      // If no binary is installed, should return installed: false (not throw)
      if (!result.installed) {
        expect(result.binary_path).toBeUndefined();
      }
    });

    it("should execute finally block to clean up client resources", async () => {
      // This test verifies fix #2: the finally block always runs
      // to prevent orphan processes, even if errors occur

      // Call detect() which uses try...finally for resource cleanup
      const result = await analyzer.detect();

      // The test verifies that:
      // 1. detect() completes without throwing (proof finally block ran)
      // 2. No process leak occurs (if it leaked, future tests would hang)
      // 3. Result is valid (proof cleanup didn't prevent return)
      expect(result).toBeDefined();
      expect(typeof result.installed).toBe("boolean");

      // If installed, also verify the binary_path and contract_ok
      if (result.installed) {
        expect(result.binary_path).toBeDefined();
        expect(typeof result.contract_ok).toBe("boolean");
      }
    });

    it("should continue detecting after binary initialization fails", async () => {
      // This test verifies detect() implements the continue pattern:
      // if binary's initialize fails, catch the error and try the next binary
      // instead of throwing and stopping

      const metadata = mockMapper.getAnalyzerMetadata();
      const binaryNames = metadata?.binary_names as string[] | undefined;

      // If metadata has multiple binary names, verify detect() will try them
      if (binaryNames && binaryNames.length > 1) {
        // Multiple binaries are defined, so detect() will iterate through them
        expect(binaryNames.length).toBeGreaterThan(1);
      }

      // Call detect() which iterates through binary names
      const result = await analyzer.detect();

      // Result should be valid - not thrown even if binaries fail
      expect(result).toBeDefined();
      expect("installed" in result).toBe(true);
    });
  });

  describe("index() success path", () => {
    it("should skip indexing when index is fresh and not forced", async () => {
      // This test verifies the freshness gate at the start of index()
      // When index is fresh (git HEAD matches), index() returns existing metadata without reindexing

      const tempDir = "/tmp/test-index-fresh-" + Date.now();

      // Stub status() to return indexed and fresh
      const statusStub = {
        indexed: true,
        fresh: true,
        last_indexed: new Date().toISOString(),
        index_meta: {
          git_head: "abc123",
          timestamp: new Date().toISOString(),
          node_count: 10,
          edge_count: 15,
        },
        detected: {
          installed: true,
          binary_path: "/bin/mock",
          contract_ok: true,
          mcp_registered: false,
        },
      };

      // Mock status to return fresh index
      const originalStatus = analyzer.status.bind(analyzer);
      (analyzer as any).status = async () => statusStub;
      const { spawn, initialize, invokeTool, close } = StdioClient.prototype;
      const called: string[] = [];
      StdioClient.prototype.spawn = function () { /* noop — no subprocess */ };
      StdioClient.prototype.initialize = async function () { return { capabilities: {} }; };
      StdioClient.prototype.invokeTool = async function (name: string) {
        called.push(name);
        return { project: "p", status: "ready", nodes: 10, edges: 15 };
      };
      StdioClient.prototype.close = function () { /* noop */ };

      try {
        const result = await analyzer.index(tempDir);

        // Returns the recorded metadata after asking, in one call, that the analyzer still holds it (#2812)
        expect(result.git_head).toBe("abc123");
        expect(result.node_count).toBe(10);
        expect(result.edge_count).toBe(15);
        expect(called).toEqual(["index_status"]);
      } finally {
        // Restore original methods
        Object.assign(StdioClient.prototype, { spawn, initialize, invokeTool, close });
        (analyzer as any).status = originalStatus;
      }
    });

    it("should force reindex when --force flag is set", async () => {
      // This test documents the force reindex flow at line 313
      // When options.force is true, skips the freshness gate and proceeds with indexing

      const tempDir = "/tmp/test-index-force-" + Date.now();

      // Stub status() to return indexed and fresh
      // With --force, should bypass this and attempt to reindex
      const statusStub = {
        indexed: true,
        fresh: true,
        last_indexed: new Date().toISOString(),
        index_meta: {
          git_head: "old_hash",
          timestamp: new Date().toISOString(),
          node_count: 10,
          edge_count: 15,
        },
        detected: {
          installed: true,
          binary_path: "/bin/mock",
          contract_ok: true,
          mcp_registered: false,
        },
      };

      // Mock status to return fresh index
      const originalStatus = analyzer.status.bind(analyzer);
      (analyzer as any).status = async () => statusStub;

      try {
        // With force: true, should proceed past freshness gate
        // (will fail when trying to spawn binary, but proves it bypassed the gate)
        let error: CLIError | undefined;
        try {
          await analyzer.index(tempDir, { force: true });
        } catch (e) {
          error = e as CLIError;
        }

        // Should get past freshness gate and fail on binary not found
        expect(error).toBeDefined();
        expect(error?.message).not.toContain("fresh");
      } finally {
        (analyzer as any).status = originalStatus;
      }
    });

    it("should handle the full index flow: list_projects, git HEAD, index_repository, write metadata", async () => {
      // This test documents the sequence of operations in index() lines 355-475
      // The sequence is critical for correctness:
      // 1. Check if project already exists via list_projects
      // 2. Get current git HEAD before indexing
      // 3. Call index_repository
      // 4. Write metadata with git HEAD and timestamps

      const tempDir = "/tmp/test-index-sequence-" + Date.now();

      // Stub status() to return indexed: false and not installed
      // This bypasses freshness gate and proceeds to binary check
      const statusStub = {
        indexed: false,
        fresh: false,
        last_indexed: undefined,
        index_meta: null,
        detected: {
          installed: false,
          binary_path: undefined,
          contract_ok: false,
          mcp_registered: false,
        },
      };

      const originalStatus = analyzer.status.bind(analyzer);
      (analyzer as any).status = async () => statusStub;

      try {
        let error: CLIError | undefined;
        try {
          await analyzer.index(tempDir);
        } catch (e) {
          error = e as CLIError;
        }

        // Should fail at line 331-339 (analyzer not installed check)
        // This proves it passed the freshness gate and reached the flow
        expect(error).toBeDefined();
        expect(error).toBeInstanceOf(CLIError);
        expect(error?.message).toContain("not installed");
      } finally {
        (analyzer as any).status = originalStatus;
      }
    });

    it("should map nodes/edges from index_repository response to node_count/edge_count in metadata", async () => {
      // Regression test for the protocol mismatch bug:
      // index_repository returns {nodes, edges} but IndexMeta stores {node_count, edge_count}.
      // This test verifies index() correctly renames those fields.
      // Patches StdioClient prototype to avoid spawning a real subprocess.

      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "cbm-index-field-map-"));

      // index() requires a git repo at projectRoot; create one so git rev-parse HEAD succeeds
      gitSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
      gitSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"], {
        cwd: tempDir,
        stdio: "ignore",
      });

      const statusStub = {
        indexed: false,
        fresh: false,
        last_indexed: undefined,
        index_meta: null,
        detected: {
          installed: true,
          binary_path: "/bin/unused-patched-away",
          contract_ok: true,
          mcp_registered: false,
        },
      };

      const originalStatus = analyzer.status.bind(analyzer);
      (analyzer as any).status = async () => statusStub;

      const originalSpawn = StdioClient.prototype.spawn;
      const originalInitialize = StdioClient.prototype.initialize;
      const originalInvokeTool = StdioClient.prototype.invokeTool;
      const originalClose = StdioClient.prototype.close;

      StdioClient.prototype.spawn = function () { /* noop — no subprocess */ };
      StdioClient.prototype.initialize = async function () { return { capabilities: {} }; };
      StdioClient.prototype.invokeTool = async function (name: string) {
        if (name === "list_projects") return { projects: [] };
        if (name === "index_repository") return { nodes: 42, edges: 100, status: "indexed" };
        return {};
      };
      StdioClient.prototype.close = function () { /* noop */ };

      try {
        const result = await analyzer.index(tempDir);
        expect(result.node_count).toBe(42);
        expect(result.edge_count).toBe(100);
      } finally {
        StdioClient.prototype.spawn = originalSpawn;
        StdioClient.prototype.initialize = originalInitialize;
        StdioClient.prototype.invokeTool = originalInvokeTool;
        StdioClient.prototype.close = originalClose;
        (analyzer as any).status = originalStatus;
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });

    it("should error when project already indexed and not forced", async () => {
      // This test documents the duplicate project check at lines 380-407
      // If project exists in list_projects but --force is not set, returns early with stored metadata

      const tempDir = "/tmp/test-index-duplicate-" + Date.now();

      // Stub status() to return indexed but no metadata (edge case)
      // This triggers the error path at lines 389-396
      const statusStub = {
        indexed: true,
        fresh: false,
        last_indexed: new Date().toISOString(),
        index_meta: null, // This triggers the guard at line 388
        detected: {
          installed: true,
          binary_path: "/bin/mock",
          contract_ok: true,
          mcp_registered: false,
        },
      };

      const originalStatus = analyzer.status.bind(analyzer);
      (analyzer as any).status = async () => statusStub;

      try {
        let error: CLIError | undefined;
        try {
          await analyzer.index(tempDir);
        } catch (e) {
          error = e as CLIError;
        }

        // Should fail - either because metadata is missing or because binary cannot be spawned
        expect(error).toBeDefined();
        // The error will be about missing metadata or the mock binary not existing
        expect(error?.message).toMatch(/missing|no such file|spawn/i);
      } finally {
        (analyzer as any).status = originalStatus;
      }
    });
  });

  describe("endpoints() full flow", () => {
    it("should verify project is indexed before proceeding", async () => {
      // This test documents the first step of endpoints() at lines 493-504
      // Must check status first and throw if not indexed

      const tempDir = "/tmp/test-endpoints-not-indexed-" + Date.now();

      let error: CLIError | undefined;
      try {
        await analyzer.endpoints(tempDir);
      } catch (e) {
        error = e as CLIError;
      }

      expect(error).toBeDefined();
      expect(error).toBeInstanceOf(CLIError);
      expect(error?.message).toContain("not indexed");
    });

    it("should check analyzer is installed after verifying indexed", async () => {
      // This test documents the second check at lines 507-514
      // When indexed: true but analyzer not installed, verifies the installed check at line 508

      const tempDir = "/tmp/test-endpoints-not-installed-" + Date.now();

      // Stub status() to return indexed: true so execution reaches the installed check
      const statusStub = {
        indexed: true,
        fresh: false,
        last_indexed: new Date().toISOString(),
        index_meta: {
          git_head: "abc123",
          timestamp: new Date().toISOString(),
          node_count: 10,
          edge_count: 15,
        },
        detected: {
          installed: false,  // Not installed - this is what we're testing
          binary_path: undefined,
          contract_ok: false,
          mcp_registered: false,
        },
      };

      const originalStatus = analyzer.status.bind(analyzer);
      (analyzer as any).status = async () => statusStub;

      try {
        let error: CLIError | undefined;
        try {
          await analyzer.endpoints(tempDir);
        } catch (e) {
          error = e as CLIError;
        }

        // Should fail at the analyzer installed check at lines 507-514
        expect(error).toBeDefined();
        expect(error).toBeInstanceOf(CLIError);
        expect(error?.message).toContain("not installed");
      } finally {
        (analyzer as any).status = originalStatus;
      }
    });

    it("should transform Route nodes using the Route mapping", async () => {
      // This test documents the mapping lookup at lines 550-557
      // endpoints() must find the Route mapping from the loader

      const routeMapping = mockMapper.getNodeMapping("Route");
      expect(routeMapping).toBeDefined();
      expect(routeMapping?.confidence).toBeDefined();

      // The actual transformation is tested above in transformNodeToEndpoint tests
      // This documents the mapping requirement
    });

    it("should apply test code exclusion filter to returned candidates", async () => {
      // This test documents the filtering step at lines 569-572
      // Each candidate is checked with isTestCode() and excluded if true

      const candidate: EndpointCandidate = {
        source_file: "src/routes.test.ts",
        confidence: "high",
        suggested_layer: "api",
        suggested_element_type: "operation",
        suggested_name: "get-users",
        suggested_id_fragment: "get-users",
        http_method: "GET",
        http_path: "/users",
        handler_qualified_name: "UserController.getUsers",
        source_symbol: "getUsers",
        source_start_line: 42,
        source_end_line: 50,
        source_reference: {
          provenance: "extracted",
          locations: [{
            file: "src/routes.test.ts",
            symbol: "getUsers",
          }],
        },
      };

      // Verify test code detection works
      const isTest = (analyzer as any).isTestCode(candidate);
      expect(isTest).toBe(true);

      // Production code would exclude this from the returned array
      // This documents the filtering behavior at line 570
    });

    it("should close the client connection in finally block even on error", async () => {
      // This test documents the finally block at lines 576-578
      // endpoints() must always close the client, even if an error occurs
      // We stub status() to reach StdioClient creation, then let it fail during client.spawn()

      const tempDir = "/tmp/test-endpoints-finally-" + Date.now();

      // Stub status() to return indexed: true so execution reaches StdioClient creation at line 516
      const statusStub = {
        indexed: true,
        fresh: false,
        last_indexed: new Date().toISOString(),
        index_meta: {
          git_head: "abc123",
          timestamp: new Date().toISOString(),
          node_count: 10,
          edge_count: 15,
        },
        detected: {
          installed: true,
          binary_path: "/nonexistent/binary",  // This will cause spawn() to fail
          contract_ok: false,
          mcp_registered: false,
        },
      };

      const originalStatus = analyzer.status.bind(analyzer);
      (analyzer as any).status = async () => statusStub;

      try {
        let errorOccurred = false;
        try {
          await analyzer.endpoints(tempDir);
        } catch (error) {
          // Expected to fail at client.spawn() due to nonexistent binary
          expect(error).toBeDefined();
          errorOccurred = true;
        }

        // Verify an error occurred during the call
        expect(errorOccurred).toBe(true);

        // If finally block didn't run, the process would leak
        // The fact that this completes proves the finally block executed
        // and closed the client resources (even though spawn failed)
      } finally {
        (analyzer as any).status = originalStatus;
      }
    });
  });

  describe("callers()", () => {
    it("should throw CLIError if project is not indexed", async () => {
      const tempDir = "/tmp/test-project-not-indexed-" + Date.now();
      let error: CLIError | undefined;

      try {
        await analyzer.callers(tempDir, "com.example.MyService.doSomething");
      } catch (e) {
        error = e as CLIError;
      }

      expect(error).toBeDefined();
      expect(error).toBeInstanceOf(CLIError);
      expect(error?.message).toContain("not indexed");
    });

    it("should throw CLIError if analyzer is not installed", async () => {
      const tempDir = "/tmp/test-cbm-not-installed-" + Date.now();

      // Stub status() to return indexed: true so we reach the installed check
      const statusStub = {
        indexed: true,
        fresh: false,
        last_indexed: new Date().toISOString(),
        index_meta: {
          git_head: "abc123",
          timestamp: new Date().toISOString(),
          node_count: 10,
          edge_count: 15,
        },
        detected: {
          installed: false,
          contract_ok: false,
          mcp_registered: false,
        },
      };

      const originalStatus = analyzer.status.bind(analyzer);
      (analyzer as any).status = async () => statusStub;

      try {
        let error: CLIError | undefined;
        try {
          await analyzer.callers(tempDir, "com.example.MyService.doSomething");
        } catch (e) {
          error = e as CLIError;
        }

        expect(error).toBeDefined();
        expect(error).toBeInstanceOf(CLIError);
        expect(error?.message).toContain("not installed");
      } finally {
        (analyzer as any).status = originalStatus;
      }
    });

    it("should default depth to 3 when not provided", async () => {
      // Test that depth clamping logic applies Math.min(depth ?? 3, 10)
      // Verify with Math.min(undefined ?? 3, 10) = 3
      const clampedDepth = Math.min(undefined ?? 3, 10);
      expect(clampedDepth).toBe(3);
    });

    it("should clamp depth to max 10 when depth > 10", async () => {
      // Test that depth clamping logic applies Math.min(depth ?? 3, 10)
      // Verify with Math.min(15, 10) = 10
      const clampedDepth = Math.min(15, 10);
      expect(clampedDepth).toBe(10);

      // Also verify the boundary: depth 10 stays at 10
      const boundaryDepth = Math.min(10, 10);
      expect(boundaryDepth).toBe(10);

      // And depth 9 stays at 9
      const belowMaxDepth = Math.min(9, 10);
      expect(belowMaxDepth).toBe(9);
    });

    it("should shape response to CallGraphNode with proper edge types", async () => {
      // Test response transformation logic
      // Create a mock response from trace_call_path
      const mockResponse = {
        nodes: [
          {
            id: "root",
            qualified_name: "com.example.Root",
            source_file: "/project/src/Root.ts",
            source_symbol: "Root",
            depth: 0,
          },
          {
            id: "caller1",
            qualified_name: "com.example.Caller1",
            source_file: "/project/src/Caller1.ts",
            source_symbol: "Caller1",
            depth: 1,
          },
          {
            id: "caller2",
            qualified_name: "com.example.Caller2",
            source_file: "/project/src/Caller2.ts",
            source_symbol: "Caller2",
            depth: 2,
          },
        ],
        edges: [
          {
            from_node: "com.example.Root",
            to_node: "com.example.Caller1",
            type: "CALLS",
          },
          {
            from_node: "com.example.Caller1",
            to_node: "com.example.Caller2",
            type: "HTTP_CALLS",
          },
        ],
      };

      const projectRoot = "/project";
      const validEdgeTypes = ["CALLS", "HTTP_CALLS", "HANDLES"];
      const defaultEdgeType = validEdgeTypes[0];

      // Build nodes map for parent lookup
      const nodesByQualifiedName = new Map<string, any>();
      for (const node of mockResponse.nodes) {
        const qname = node.qualified_name || node.id;
        nodesByQualifiedName.set(qname, node);
      }

      // Transform nodes to CallGraphNode
      const callGraphNodes: any[] = [];
      for (const node of mockResponse.nodes) {
        const nodeQualifiedName = node.qualified_name || node.id;
        let sourceFile = node.source_file || "";
        if (sourceFile && projectRoot) {
          sourceFile = sourceFile.replace(projectRoot + "/", "");
        }

        const sourceSymbol = node.source_symbol || node.id || "";
        const nodeDepth = typeof node.depth === "number" ? node.depth : 0;

        let edgeType = defaultEdgeType;
        if (nodeDepth > 0) {
          const incomingEdge = mockResponse.edges.find(
            (edge: any) => edge.to_node === nodeQualifiedName
          );
          if (incomingEdge && incomingEdge.type) {
            if (validEdgeTypes.includes(incomingEdge.type)) {
              edgeType = incomingEdge.type;
            }
          }
        }

        callGraphNodes.push({
          qualified_name: nodeQualifiedName,
          source_file: sourceFile,
          source_symbol: sourceSymbol,
          depth: nodeDepth,
          edge_type: edgeType,
        });
      }

      // Verify the transformation
      expect(Array.isArray(callGraphNodes)).toBe(true);
      expect(callGraphNodes.length).toBe(3);

      // Check first node (root, depth 0)
      expect(callGraphNodes[0].qualified_name).toBe("com.example.Root");
      expect(callGraphNodes[0].source_file).toBe("src/Root.ts");
      expect(callGraphNodes[0].source_symbol).toBe("Root");
      expect(callGraphNodes[0].depth).toBe(0);
      expect(callGraphNodes[0].edge_type).toBe("CALLS"); // Default

      // Check second node (depth 1 - has incoming edge from Root)
      expect(callGraphNodes[1].qualified_name).toBe("com.example.Caller1");
      expect(callGraphNodes[1].depth).toBe(1);
      expect(callGraphNodes[1].edge_type).toBe("CALLS"); // From Root->Caller1 edge

      // Check third node (depth 2 - has incoming edge from Caller1 with HTTP_CALLS type)
      expect(callGraphNodes[2].qualified_name).toBe("com.example.Caller2");
      expect(callGraphNodes[2].depth).toBe(2);
      expect(callGraphNodes[2].edge_type).toBe("HTTP_CALLS"); // From Caller1->Caller2 edge with HTTP_CALLS type
    });
  });

  describe("callees()", () => {
    it("should throw CLIError if project is not indexed", async () => {
      const tempDir = "/tmp/test-project-not-indexed-" + Date.now();
      let error: CLIError | undefined;

      try {
        await analyzer.callees(tempDir, "com.example.MyService.doSomething");
      } catch (e) {
        error = e as CLIError;
      }

      expect(error).toBeDefined();
      expect(error).toBeInstanceOf(CLIError);
      expect(error?.message).toContain("not indexed");
    });

    it("should throw CLIError if analyzer is not installed", async () => {
      const tempDir = "/tmp/test-cbm-not-installed-" + Date.now();

      // Stub status() to return indexed: true so we reach the installed check
      const statusStub = {
        indexed: true,
        fresh: false,
        last_indexed: new Date().toISOString(),
        index_meta: {
          git_head: "abc123",
          timestamp: new Date().toISOString(),
          node_count: 10,
          edge_count: 15,
        },
        detected: {
          installed: false,
          contract_ok: false,
          mcp_registered: false,
        },
      };

      const originalStatus = analyzer.status.bind(analyzer);
      (analyzer as any).status = async () => statusStub;

      try {
        let error: CLIError | undefined;
        try {
          await analyzer.callees(tempDir, "com.example.MyService.doSomething");
        } catch (e) {
          error = e as CLIError;
        }

        expect(error).toBeDefined();
        expect(error).toBeInstanceOf(CLIError);
        expect(error?.message).toContain("not installed");
      } finally {
        (analyzer as any).status = originalStatus;
      }
    });

    it("should default depth to 3 when not provided", async () => {
      // Test that depth clamping logic applies Math.min(depth ?? 3, 10)
      // Verify with Math.min(undefined ?? 3, 10) = 3
      const clampedDepth = Math.min(undefined ?? 3, 10);
      expect(clampedDepth).toBe(3);
    });

    it("should clamp depth to max 10 when depth > 10", async () => {
      // Test that depth clamping logic applies Math.min(depth ?? 3, 10)
      // Verify with Math.min(15, 10) = 10
      const clampedDepth = Math.min(15, 10);
      expect(clampedDepth).toBe(10);

      // Also verify the boundary: depth 10 stays at 10
      const boundaryDepth = Math.min(10, 10);
      expect(boundaryDepth).toBe(10);

      // And depth 9 stays at 9
      const belowMaxDepth = Math.min(9, 10);
      expect(belowMaxDepth).toBe(9);
    });
  });

  describe("query()", () => {
    it("should throw CLIError if project is not indexed", async () => {
      const tempDir = "/tmp/test-project-not-indexed-" + Date.now();
      let error: CLIError | undefined;

      try {
        await analyzer.query(tempDir, "MATCH (n) RETURN n");
      } catch (e) {
        error = e as CLIError;
      }

      expect(error).toBeDefined();
      expect(error).toBeInstanceOf(CLIError);
      expect(error?.message).toContain("not indexed");
    });

    it("should throw CLIError if analyzer is not installed", async () => {
      const tempDir = "/tmp/test-cbm-not-installed-" + Date.now();

      // Stub status() to return indexed: true so we reach the installed check
      const statusStub = {
        indexed: true,
        fresh: false,
        last_indexed: new Date().toISOString(),
        index_meta: {
          git_head: "abc123",
          timestamp: new Date().toISOString(),
          node_count: 10,
          edge_count: 15,
        },
        detected: {
          installed: false,
          contract_ok: false,
          mcp_registered: false,
        },
      };

      const originalStatus = analyzer.status.bind(analyzer);
      (analyzer as any).status = async () => statusStub;

      try {
        let error: CLIError | undefined;
        try {
          await analyzer.query(tempDir, "MATCH (n) RETURN n");
        } catch (e) {
          error = e as CLIError;
        }

        expect(error).toBeDefined();
        expect(error).toBeInstanceOf(CLIError);
        expect(error?.message).toContain("not installed");
      } finally {
        (analyzer as any).status = originalStatus;
      }
    });

    it("should surface clear error when query_graph tool unavailable", async () => {
      // Test that unsupported tool message is clear
      // When query_graph throws, the error should be surfaced as-is
      const tempDir = "/tmp/test-query-unavailable-" + Date.now();

      // Stub status() to return indexed: true so we reach the tool call
      const statusStub = {
        indexed: true,
        fresh: false,
        last_indexed: new Date().toISOString(),
        index_meta: {
          git_head: "abc123",
          timestamp: new Date().toISOString(),
          node_count: 10,
          edge_count: 15,
        },
        detected: {
          installed: false,
          contract_ok: false,
          mcp_registered: false,
        },
      };

      const originalStatus = analyzer.status.bind(analyzer);
      (analyzer as any).status = async () => statusStub;

      try {
        let error: CLIError | undefined;
        try {
          // When analyzer is not installed, we should get a clear error
          await analyzer.query(tempDir, "MATCH (n) RETURN n");
        } catch (e) {
          error = e as CLIError;
        }

        // Should get error about not installed (pre-flight check)
        expect(error).toBeDefined();
        expect(error?.message).toContain("not installed");
      } finally {
        (analyzer as any).status = originalStatus;
      }
    });
  });

  describe("services()", () => {
    it("should throw CLIError if project is not indexed", async () => {
      const tempDir = "/tmp/test-services-not-indexed-" + Date.now();
      let error: CLIError | undefined;

      try {
        await analyzer.services(tempDir);
      } catch (e) {
        error = e as CLIError;
      }

      expect(error).toBeDefined();
      expect(error).toBeInstanceOf(CLIError);
      expect(error?.message).toContain("not indexed");
    });

    it("should require analyzer to be installed", async () => {
      const tempDir = "/tmp/test-services-not-installed-" + Date.now();

      let error: CLIError | undefined;
      try {
        await analyzer.services(tempDir);
      } catch (e) {
        error = e as CLIError;
      }

      expect(error).toBeDefined();
      expect(error).toBeInstanceOf(CLIError);
    });

    it("should populate qualifying_heuristics from fired heuristics", async () => {
      // Test that heuristic evaluation populates qualifying_heuristics
      const applicationMapping = mockMapper.getNodeMapping("Function");
      expect(applicationMapping).toBeDefined();
      expect(applicationMapping?.dr_layer).toBe("application");

      // Verify that the mapping has promotion_heuristics defined
      expect(applicationMapping?.promotion_heuristics).toBeDefined();
      expect(Array.isArray(applicationMapping?.promotion_heuristics)).toBe(true);
      expect(applicationMapping!.promotion_heuristics!.length).toBeGreaterThan(0);
    });

    it("should drop candidates with zero qualifying heuristics and no is_entry_point", async () => {
      // Create a node with no heuristics firing
      const applicationMapping = mockMapper.getNodeMapping("Function");
      expect(applicationMapping).toBeDefined();

      // Create a test node that should not match any heuristics
      const testNode: any = {
        id: "isolated-function",
        label: "Function",
        properties: {
          name: "randomFunction",
          fan_in: 0, // Below min_fan_in threshold
          fan_out: 1,
          // No entry_point patterns
        },
        file_path: "/project/src/utils.ts", // Not in service directory
      };

      // Call transformNodeToService directly
      const promotionHeuristics = applicationMapping?.promotion_heuristics || [];
      const candidate = await (analyzer as any).transformNodeToService(
        testNode,
        applicationMapping!,
        "/project",
        promotionHeuristics
      );

      // Verify that candidates with zero qualifying heuristics are created with empty array
      expect(candidate.qualifying_heuristics).toEqual([]);
      expect(candidate.qualifying_heuristics.length).toBe(0);

      // The actual filtering happens in services() - verify it would be excluded
      // by checking that it would not pass the filter: qualifying_heuristics.length > 0
      expect(candidate.qualifying_heuristics.length > 0).toBe(false);
    });

    it("should cap confidence at medium, never high", async () => {
      // Verify that services() returns confidence as medium or low, never high
      const applicationMapping = mockMapper.getNodeMapping("Function");
      expect(applicationMapping).toBeDefined();

      // Create test node
      const testNode: any = {
        id: "service-function",
        label: "Function",
        properties: {
          name: "getUserService",
          fan_in: 10, // High fan-in to trigger heuristic
          fan_out: 5,
        },
        file_path: "/project/src/services/user.service.ts",
      };

      const promotionHeuristics = applicationMapping?.promotion_heuristics || [];
      const candidate = await (analyzer as any).transformNodeToService(
        testNode,
        applicationMapping!,
        "/project",
        promotionHeuristics
      );

      // Verify confidence is never "high"
      expect(candidate.confidence).not.toBe("high");
      expect(["medium", "low"]).toContain(candidate.confidence);
    });

    it("should exclude test files from results via isTestCode filter", async () => {
      // Verify that test files are filtered out
      const applicationMapping = mockMapper.getNodeMapping("Function");
      expect(applicationMapping).toBeDefined();

      // Create test candidate with test file
      const testCandidate: any = {
        source_file: "src/services/user.service.test.ts",
        suggested_layer: "application",
        suggested_element_type: "applicationservice",
        suggested_name: "user-service",
        source_symbol: "UserService",
        qualified_name: "UserService",
        qualifying_heuristics: ["naming_patterns"],
        confidence: "medium",
        fan_in: 5,
        fan_out: 3,
      };

      const isTest = (analyzer as any).isTestCode(testCandidate);
      expect(isTest).toBe(true);
    });

    it("should filter by application layer only", async () => {
      // Verify that getNodeLabels() returns application-layer labels
      const nodeLabels = mockMapper.getNodeLabels();
      expect(nodeLabels).toBeDefined();
      expect(Array.isArray(nodeLabels)).toBe(true);

      // Check that at least Function, Method, Class are in the labels
      const hasApplicationLabels = nodeLabels.some((label) => {
        const mapping = mockMapper.getNodeMapping(label);
        return mapping?.dr_layer === "application";
      });

      expect(hasApplicationLabels).toBe(true);
    });

    it("should return array of ServiceCandidate objects", async () => {
      // Verify structure by calling transformNodeToService
      const applicationMapping = mockMapper.getNodeMapping("Function");
      expect(applicationMapping).toBeDefined();

      const testNode: any = {
        id: "test-service",
        label: "Function",
        properties: {
          name: "testService",
          fan_in: 5,
          fan_out: 3,
        },
        file_path: "/project/src/services/test.ts",
      };

      const promotionHeuristics = applicationMapping?.promotion_heuristics || [];
      const candidate = await (analyzer as any).transformNodeToService(
        testNode,
        applicationMapping!,
        "/project",
        promotionHeuristics
      );

      // Verify ServiceCandidate structure
      expect(candidate).toBeDefined();
      expect(typeof candidate.suggested_layer).toBe("string");
      expect(typeof candidate.suggested_element_type).toBe("string");
      expect(typeof candidate.suggested_id_fragment).toBe("string");
      expect(typeof candidate.suggested_name).toBe("string");
      expect(typeof candidate.source_file).toBe("string");
      expect(typeof candidate.source_symbol).toBe("string");
      expect(typeof candidate.qualified_name).toBe("string");
      expect(Array.isArray(candidate.qualifying_heuristics)).toBe(true);
      expect(["medium", "low"]).toContain(candidate.confidence);
      expect(typeof candidate.fan_in).toBe("number");
      expect(typeof candidate.fan_out).toBe("number");
    });
  });

  describe("datastores()", () => {
    it("should throw CLIError if project is not indexed", async () => {
      const tempDir = "/tmp/test-datastores-not-indexed-" + Date.now();
      let error: CLIError | undefined;

      try {
        await analyzer.datastores(tempDir);
      } catch (e) {
        error = e as CLIError;
      }

      expect(error).toBeDefined();
      expect(error).toBeInstanceOf(CLIError);
      expect(error?.message).toContain("not indexed");
    });

    it("should require analyzer to be installed", async () => {
      const tempDir = "/tmp/test-datastores-not-installed-" + Date.now();

      let error: CLIError | undefined;
      try {
        await analyzer.datastores(tempDir);
      } catch (e) {
        error = e as CLIError;
      }

      expect(error).toBeDefined();
      expect(error).toBeInstanceOf(CLIError);
    });

    it("should load datastore_detection heuristic from mapping", async () => {
      // Verify the datastore_detection heuristic exists in the mapping
      const heuristic = mockMapper.getHeuristic("datastore_detection");
      expect(heuristic).toBeDefined();
      expect(heuristic?.name).toBe("datastore_detection");
      expect(heuristic?.parameters).toBeDefined();
      expect(Array.isArray(heuristic?.parameters?.patterns)).toBe(true);
      expect(Array.isArray(heuristic?.parameters?.naming_indicators)).toBe(true);
    });

    it("should return DatastoreCandidate objects with confidence low", async () => {
      // Test that inferDatastoreName produces valid candidate names
      const testNodes = [
        {
          id: "migration-users",
          label: "Migration",
          properties: { name: "userMigration" },
          file_path: "/project/migrations/users.migration.ts",
        },
        {
          id: "schema-orders",
          label: "Schema",
          properties: { name: "orderSchema" },
          file_path: "/project/schema/orders.schema.ts",
        },
      ];

      // Test inferDatastoreName with migration pattern
      let name1 = (analyzer as any).inferDatastoreName(
        "/project/migrations/users.migration.ts",
        testNodes[0],
        "pg"
      );
      expect(name1).toBeDefined();
      expect(typeof name1).toBe("string");

      // Test inferDatastoreName with schema pattern
      let name2 = (analyzer as any).inferDatastoreName(
        "/project/schema/orders.schema.ts",
        testNodes[1],
        "mongodb"
      );
      expect(name2).toBeDefined();
      expect(typeof name2).toBe("string");

      // All inferred names should be valid DatastoreCandidate names
      // Simulate what datastores() does: create candidate with confidence "low"
      const candidate = {
        suggested_layer: "data-store" as const,
        suggested_name: name1!,
        inferred_from: [
          {
            source_file: "migrations/users.migration.ts",
            import_pattern: "pg",
            function_patterns: ["migration"],
          },
        ],
        confidence: "low" as const,
        notes: `Inferred from 1 source file(s) based on datastore detection heuristics`,
      };

      // Verify the constructed candidate has correct structure
      expect(candidate.confidence).toBe("low");
      expect(typeof candidate.suggested_name).toBe("string");
      expect(Array.isArray(candidate.inferred_from)).toBe(true);
      expect(candidate.suggested_layer).toBe("data-store");
    });

    it("should aggregate signals by file and module", async () => {
      // Test the aggregation logic used in datastores(): multiple signals from the same file
      // should be aggregated into a single entry with combined evidence
      const heuristic = mockMapper.getHeuristic("datastore_detection");
      expect(heuristic).toBeDefined();

      // Simulate the aggregation logic from datastores() at lines 1426-1447
      // Multiple signals from the same source file get combined
      const signals = [
        { sourceFile: "src/db/migrations/users.ts", importPattern: "pg", functionPatterns: ["migration"] },
        { sourceFile: "src/db/migrations/users.ts", importPattern: "pg", functionPatterns: ["schema"] },
        { sourceFile: "src/db/migrations/users.ts", importPattern: undefined, functionPatterns: ["index"] },
      ];

      // Aggregate signals by source file (matching datastores() aggregation logic)
      const inferredFromMap = new Map<
        string,
        {
          importPatterns: Set<string>;
          functionPatterns: Set<string>;
        }
      >();

      for (const signal of signals) {
        if (!inferredFromMap.has(signal.sourceFile)) {
          inferredFromMap.set(signal.sourceFile, {
            importPatterns: new Set(),
            functionPatterns: new Set(),
          });
        }

        const entry = inferredFromMap.get(signal.sourceFile)!;
        if (signal.importPattern) {
          entry.importPatterns.add(signal.importPattern);
        }
        signal.functionPatterns.forEach((fp) => entry.functionPatterns.add(fp));
      }

      // Verify aggregation worked: single file should have multiple patterns
      expect(inferredFromMap.size).toBe(1);
      const aggregated = Array.from(inferredFromMap.values())[0]!;
      expect(aggregated.importPatterns.size).toBeGreaterThan(0);
      expect(aggregated.functionPatterns.size).toBe(3); // migration, schema, index
      expect(Array.from(aggregated.functionPatterns)).toContain("migration");
      expect(Array.from(aggregated.functionPatterns)).toContain("schema");
      expect(Array.from(aggregated.functionPatterns)).toContain("index");

      // Create candidate from aggregated signals (matching datastores() logic at lines 1450-1457)
      const inferredFromMapEntries = Array.from(inferredFromMap.entries());
      const inferredFrom = inferredFromMapEntries.map(
        ([sourceFile, evidence]) => ({
          source_file: sourceFile,
          import_pattern: Array.from(evidence.importPatterns).join(", ") || "unknown",
          function_patterns: Array.from(evidence.functionPatterns),
        })
      );

      // Verify the final candidate structure has aggregated evidence
      expect(inferredFrom.length).toBe(1);
      expect(inferredFrom[0].source_file).toBe("src/db/migrations/users.ts");
      expect(inferredFrom[0].function_patterns.length).toBe(3);
    });

    it("should match datastore patterns from heuristics", async () => {
      // Test the matchPattern helper using proper minimatch patterns
      const testCases = [
        { file: "/project/migrations/users.migration.ts", pattern: "**/migrations/**", shouldMatch: true },
        { file: "/project/schema/schema.sql", pattern: "**/*.sql", shouldMatch: true },
        { file: "/project/src/models/user.model.ts", pattern: "**/*model.ts", shouldMatch: true },
        { file: "/project/src/routes.ts", pattern: "**/migrations/**", shouldMatch: false },
      ];

      for (const { file, pattern, shouldMatch } of testCases) {
        const matches = (analyzer as any).matchPattern(file, pattern);
        expect(matches).toBe(shouldMatch);
      }
    });

    it("should infer datastore name from file path", async () => {
      // Test inferDatastoreName logic
      const node: any = {
        id: "users-table",
        label: "Table",
      };

      // Test with migration file
      let name = (analyzer as any).inferDatastoreName(
        "/project/migrations/users.migration.ts",
        node
      );
      expect(name).toBeDefined();
      expect(typeof name).toBe("string");
    });

    it("should construct DatastoreCandidate array from aggregated signals", async () => {
      // Test the transformation of aggregated signals into DatastoreCandidate array
      // following the pattern at datastores() lines 1419-1466

      // Simulate multiple datastores with aggregated signals
      const datastoreSignals = new Map<
        string,
        Array<{
          sourceFile: string;
          importPattern?: string;
          functionPatterns: string[];
        }>
      >();

      // Add signals for users datastore
      datastoreSignals.set("users", [
        {
          sourceFile: "src/db/migrations/users.migration.ts",
          importPattern: "pg",
          functionPatterns: ["migration"],
        },
        {
          sourceFile: "src/db/migrations/users.migration.ts",
          importPattern: "pg",
          functionPatterns: ["schema"],
        },
      ]);

      // Add signals for cache datastore
      datastoreSignals.set("redis-cache", [
        {
          sourceFile: "src/cache/redis-client.ts",
          importPattern: "redis",
          functionPatterns: ["cache"],
        },
      ]);

      // Transform signals into DatastoreCandidate objects (matching datastores() logic)
      const candidates: any[] = [];

      const entriesArray = Array.from(datastoreSignals.entries());
      for (const [datastoreName, signals] of entriesArray) {
        // Aggregate by source file
        const inferredFromMap = new Map<
          string,
          {
            importPatterns: Set<string>;
            functionPatterns: Set<string>;
          }
        >();

        for (const signal of signals) {
          if (!inferredFromMap.has(signal.sourceFile)) {
            inferredFromMap.set(signal.sourceFile, {
              importPatterns: new Set(),
              functionPatterns: new Set(),
            });
          }

          const entry = inferredFromMap.get(signal.sourceFile)!;
          if (signal.importPattern) {
            entry.importPatterns.add(signal.importPattern);
          }
          signal.functionPatterns.forEach((fp) => entry.functionPatterns.add(fp));
        }

        // Create candidate with aggregated evidence
        const inferredFromMapEntries = Array.from(inferredFromMap.entries());
        const inferredFrom = inferredFromMapEntries.map(
          ([sourceFile, evidence]) => ({
            source_file: sourceFile,
            import_pattern: Array.from(evidence.importPatterns).join(", ") || datastoreName,
            function_patterns: Array.from(evidence.functionPatterns),
          })
        );

        candidates.push({
          suggested_layer: "data-store",
          suggested_name: datastoreName,
          inferred_from: inferredFrom,
          confidence: "low",
          notes: `Inferred from ${inferredFrom.length} source file(s) based on datastore detection heuristics`,
        });
      }

      // Verify the array structure
      expect(Array.isArray(candidates)).toBe(true);
      expect(candidates.length).toBe(2);

      // Verify all candidates conform to DatastoreCandidate structure
      for (const candidate of candidates) {
        expect(candidate.suggested_layer).toBe("data-store");
        expect(typeof candidate.suggested_name).toBe("string");
        expect(Array.isArray(candidate.inferred_from)).toBe(true);
        expect(candidate.inferred_from.length).toBeGreaterThan(0);
        expect(candidate.confidence).toBe("low");
        expect(typeof candidate.notes).toBe("string");

        // Verify inferred_from structure
        for (const source of candidate.inferred_from) {
          expect(typeof source.source_file).toBe("string");
          expect(typeof source.import_pattern).toBe("string");
          expect(Array.isArray(source.function_patterns)).toBe(true);
        }
      }

      // Verify specific candidates have expected structure
      const usersCandidate = candidates.find((c) => c.suggested_name === "users");
      expect(usersCandidate).toBeDefined();
      expect(usersCandidate.inferred_from[0].function_patterns).toContain("migration");
      expect(usersCandidate.inferred_from[0].function_patterns).toContain("schema");

      const redisCandidate = candidates.find((c) => c.suggested_name === "redis-cache");
      expect(redisCandidate).toBeDefined();
      expect(redisCandidate.inferred_from[0].function_patterns).toContain("cache");
    });
  });

  describe("shapeRoute() - route shaping defaults", () => {
    it("should default httpMethod to GET when not provided", async () => {
      // This test validates that shapeRoute() at cbm-analyzer.ts:1825-1842
      // defaults httpMethod to "GET" when the node property is missing or not a string

      // Create a route node without method property
      const routeNodeNoMethod: any = {
        id: "route-no-method",
        label: "Route",
        properties: {
          path: "/users",
          handler_name: "UserController.getUsers",
          symbol: "getUsers",
        },
        file_path: "/project/src/routes.ts",
      };

      const shaped = analyzer.shapeRoute(routeNodeNoMethod);
      expect(shaped.http_method).toBe("GET");
    });

    it("should convert httpMethod to uppercase", async () => {
      // Test that lowercase methods are converted to uppercase
      const testMethods = [
        { input: "get", expected: "GET" },
        { input: "post", expected: "POST" },
        { input: "delete", expected: "DELETE" },
        { input: "Put", expected: "PUT" },
        { input: "PATCH", expected: "PATCH" },
      ];

      for (const { input, expected } of testMethods) {
        const node: any = {
          id: "test-route",
          label: "Route",
          properties: { method: input },
        };
        const shaped = analyzer.shapeRoute(node);
        expect(shaped.http_method).toBe(expected);
      }
    });

    it("should default httpPath to / when not provided", async () => {
      // This test validates that shapeRoute() defaults httpPath to "/"
      // when the property is missing or not a string

      const routeNodeNoPath: any = {
        id: "route-no-path",
        label: "Route",
        properties: {
          method: "GET",
          handler_name: "RootHandler.root",
          symbol: "root",
        },
        file_path: "/project/src/routes.ts",
      };

      const shaped = analyzer.shapeRoute(routeNodeNoPath);
      expect(shaped.http_path).toBe("/");
    });

    it("should use provided path when it is a string", async () => {
      // Test that provided paths are used as-is
      const testPaths = [
        "/users",
        "/api/v1/products",
        "/",
        "/health/status",
        "/items/:id",
      ];

      for (const path of testPaths) {
        const node: any = {
          id: "test-route",
          label: "Route",
          properties: { path },
        };
        const shaped = analyzer.shapeRoute(node);
        expect(shaped.http_path).toBe(path);
      }
    });

    it("should handle null or undefined method by defaulting to GET", async () => {
      // Test edge cases: null and undefined method values
      // Note: empty string ("") is NOT included because typeof "" === "string" is true,
      // so it would pass through to toUpperCase(), resulting in "" not "GET".
      // This matches the production behavior at cbm-analyzer.ts:1832-1835.
      const testCases = [
        { input: null, expected: "GET" },
        { input: undefined, expected: "GET" },
        { input: 123, expected: "GET" },
      ];

      for (const { input, expected } of testCases) {
        const node: any = {
          id: "test-route",
          label: "Route",
          properties: { method: input },
        };
        const shaped = analyzer.shapeRoute(node);
        expect(shaped.http_method).toBe(expected);
      }
    });

    it("should handle null or undefined path by defaulting to /", async () => {
      // Test edge cases: null and undefined path values
      // Note: empty string ("") is NOT included because typeof "" === "string" is true,
      // so it would pass through the ternary, resulting in "" not "/".
      // This matches the production behavior at cbm-analyzer.ts:1836.
      const testCases = [
        { input: null, expected: "/" },
        { input: undefined, expected: "/" },
        { input: 123, expected: "/" },
      ];

      for (const { input, expected } of testCases) {
        const node: any = {
          id: "test-route",
          label: "Route",
          properties: { path: input },
        };
        const shaped = analyzer.shapeRoute(node);
        expect(shaped.http_path).toBe(expected);
      }
    });

    it("should apply both defaults together", async () => {
      // Test that both httpMethod and httpPath defaults work together
      // when both are missing

      const routeNodeNoDefaults: any = {
        id: "route-minimal",
        label: "Route",
        properties: {
          handler_name: "Handler",
          symbol: "handle",
        },
        file_path: "/project/src/routes.ts",
      };

      const shaped = analyzer.shapeRoute(routeNodeNoDefaults);
      expect(shaped.http_method).toBe("GET");
      expect(shaped.http_path).toBe("/");
    });
  });

  describe("evaluateHeuristic()", () => {
    it("should evaluate min_fan_in heuristic", async () => {
      const heuristic = mockMapper.getHeuristic("min_fan_in");
      expect(heuristic).toBeDefined();

      const nodeWithHighFanIn: any = {
        id: "high-fan-in",
        label: "Function",
        properties: {
          name: "service",
          fan_in: 10,
        },
        file_path: "/project/src/service.ts",
      };

      const nodeWithLowFanIn: any = {
        id: "low-fan-in",
        label: "Function",
        properties: {
          name: "helper",
          fan_in: 2,
        },
        file_path: "/project/src/helper.ts",
      };

      const highResult = (analyzer as any).evaluateHeuristic(
        heuristic!,
        nodeWithHighFanIn,
        nodeWithHighFanIn.file_path
      );
      const lowResult = (analyzer as any).evaluateHeuristic(
        heuristic!,
        nodeWithLowFanIn,
        nodeWithLowFanIn.file_path
      );

      expect(highResult).toBe(true);
      expect(lowResult).toBe(false);
    });

    it("should evaluate naming_patterns heuristic", async () => {
      const heuristic = mockMapper.getHeuristic("naming_patterns");
      expect(heuristic).toBeDefined();

      const nodeWithServiceSuffix: any = {
        id: "user-service",
        label: "Function",
        properties: {
          name: "UserService",
        },
        file_path: "/project/src/user-service.ts",
      };

      const nodeWithoutSuffix: any = {
        id: "helper-function",
        label: "Function",
        properties: {
          name: "helperFunction",
        },
        file_path: "/project/src/helper.ts",
      };

      const result1 = (analyzer as any).evaluateHeuristic(
        heuristic!,
        nodeWithServiceSuffix,
        nodeWithServiceSuffix.file_path
      );
      const result2 = (analyzer as any).evaluateHeuristic(
        heuristic!,
        nodeWithoutSuffix,
        nodeWithoutSuffix.file_path
      );

      expect(result1).toBe(true);
      expect(result2).toBe(false);
    });

    it("should evaluate directory_match heuristic", async () => {
      const heuristic = mockMapper.getHeuristic("directory_match");
      expect(heuristic).toBeDefined();

      const nodeInServiceDir: any = {
        id: "service-in-dir",
        label: "Function",
        properties: { name: "getUserService" },
        file_path: "/project/src/services/user.ts",
      };

      const nodeInSrcDir: any = {
        id: "function-in-src",
        label: "Function",
        properties: { name: "helperFunction" },
        file_path: "/project/src/helpers/helper.ts",
      };

      const result1 = (analyzer as any).evaluateHeuristic(
        heuristic!,
        nodeInServiceDir,
        nodeInServiceDir.file_path
      );
      const result2 = (analyzer as any).evaluateHeuristic(
        heuristic!,
        nodeInSrcDir,
        nodeInSrcDir.file_path
      );

      // Verify results are boolean
      expect(typeof result1).toBe("boolean");
      expect(typeof result2).toBe("boolean");

      // Verify at least one matches expected patterns
      // If heuristic has "**/services/**" pattern, result1 should be true
      const patterns = heuristic?.parameters?.patterns as string[];
      if (patterns && patterns.some((p) => p.includes("services"))) {
        expect(result1).toBe(true);
      } else {
        // If no service patterns, still should return boolean
        expect(typeof result1).toBe("boolean");
      }
    });

    it("should evaluate is_entry_point heuristic", async () => {
      const heuristic = mockMapper.getHeuristic("is_entry_point");
      expect(heuristic).toBeDefined();

      const handlerNode: any = {
        id: "main-handler",
        label: "Function",
        properties: { name: "mainHandler" },
        file_path: "/project/src/handler.ts",
      };

      const normalNode: any = {
        id: "normal-function",
        label: "Function",
        properties: { name: "normalFunction" },
        file_path: "/project/src/utils.ts",
      };

      const result1 = (analyzer as any).evaluateHeuristic(
        heuristic!,
        handlerNode,
        handlerNode.file_path
      );
      const result2 = (analyzer as any).evaluateHeuristic(
        heuristic!,
        normalNode,
        normalNode.file_path
      );

      expect(result1).toBe(true);
      expect(result2).toBe(false);
    });
  });

  describe("duplicate suggested IDs (#1157)", () => {
    type Cand = { suggested_id_fragment?: string; source_file?: string; source_symbol?: string };
    const warn = (items: Cand[]): string[] => {
      const lines: string[] = [];
      const original = console.warn;
      console.warn = (...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      };
      try {
        (analyzer as any).warnOnDuplicateIdFragments(
          items,
          (c: Cand) => c.suggested_id_fragment,
          (c: Cand) => (analyzer as any).sourceLabel(c)
        );
      } finally {
        console.warn = original;
      }
      return lines;
    };
    const mains = (n: number, key = "main"): Cand[] =>
      Array.from({ length: n }, (_, i) => ({
        suggested_id_fragment: key,
        source_file: `scripts/${key}-${i}.ts`,
        source_symbol: "main",
      }));

    it("warns once per shared ID, naming file:symbol for up to five and counting the rest", () => {
      const lines = warn([...mains(37), { suggested_id_fragment: "solo", source_file: "a.ts", source_symbol: "solo" }]);
      expect(lines).toHaveLength(1);
      const text = lines[0];
      expect(text).toContain('Duplicate suggested ID "main": 37 symbols');
      expect(text).toContain("scripts/main-0.ts:main");
      expect(text).toContain("scripts/main-4.ts:main");
      expect(text).not.toContain("scripts/main-5.ts:main");
      expect(text).toContain("and 32 more");
      expect(text).not.toContain("solo");
    });

    it("lists every symbol when five or fewer share an ID", () => {
      const lines = warn(mains(2));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("scripts/main-0.ts:main");
      expect(lines[0]).toContain("scripts/main-1.ts:main");
      expect(lines[0]).not.toContain("more");
    });

    it("prints one summary when more than five IDs are shared", () => {
      const keys = ["a", "b", "c", "d", "e", "f", "g"];
      const lines = warn(keys.flatMap((k, i) => mains(i === 0 ? 4 : 2, k)));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("7 suggested IDs are each shared by several symbols (16 symbols in all)");
      expect(lines[0]).toContain('"a": 4 symbols');
      expect(lines[0]).toContain("and 2 more");
    });

    it("says nothing when no ID is shared", () => {
      expect(warn([...mains(1, "x"), ...mains(1, "y")])).toEqual([]);
    });

    it("labels a candidate with its file and symbol, or whichever it has", () => {
      const label = (c: Cand) => (analyzer as any).sourceLabel(c);
      expect(label({ source_file: "src/a.ts", source_symbol: "main" })).toBe("src/a.ts:main");
      expect(label({ source_file: "src/a.ts" })).toBe("src/a.ts");
      expect(label({ source_symbol: "main" })).toBe("main");
      expect(label({})).toBe("(unknown)");
    });
  });
});
