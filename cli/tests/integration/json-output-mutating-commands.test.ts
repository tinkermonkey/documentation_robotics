/**
 * Integration tests for --json flag on mutating commands
 * Tests that mutating commands (add, update, delete, relationship add/delete, changeset subcommands)
 * output valid JSON when --json flag is used
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { createTestWorkdir } from "../helpers/golden-copy.js";
import { spawn } from "child_process";
import * as path from "path";
import * as fs from "fs/promises";

interface TestWorkdir {
  path: string;
  cleanup: () => Promise<void>;
}

// Helper to run CLI command and capture output
async function runCLICommand(
  workdir: string,
  args: string[]
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    const cliPath = path.join(process.cwd(), "dist", "cli.js");
    const proc = spawn("node", [cliPath, ...args], { cwd: workdir });

    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (data) => {
      stdout += data.toString();
    });

    proc.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    proc.on("close", (exitCode) => {
      resolve({ stdout, stderr, exitCode: exitCode ?? 1 });
    });

    proc.on("error", (err) => {
      stderr += err.toString();
      resolve({ stdout, stderr, exitCode: 1 });
    });
  });
}

describe("JSON Output on Mutating Commands", () => {
  let workdir: TestWorkdir;

  beforeEach(async () => {
    workdir = await createTestWorkdir();
  });

  afterEach(async () => {
    if (workdir) {
      await workdir.cleanup();
    }
  });

  describe("dr add --json", () => {
    it("should output valid JSON with elementId, layer, type, name fields", async () => {
      const result = await runCLICommand(workdir.path, [
        "add",
        "motivation",
        "goal",
        "customer-satisfaction",
        "--name",
        "Customer Satisfaction",
        "--attributes",
        '{"priority":"high"}',
        "--json"
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toEqual("");

      const output = result.stdout.trim();
      const json = JSON.parse(output);

      expect(json.status).toBe("ok");
      expect(json.elementId).toContain("motivation.goal.");
      expect(json.layer).toBe("motivation");
      expect(json.type).toBe("goal");
      expect(json.name).toBe("Customer Satisfaction");
      // Should not contain ANSI codes
      expect(output).not.toContain("\x1b");
    });

    it("should include changeset name when staging is active", async () => {
      // Create and activate a changeset
      await runCLICommand(workdir.path, [
        "changeset",
        "create",
        "test-changeset"
      ]);

      const result = await runCLICommand(workdir.path, [
        "add",
        "api",
        "operation",
        "create-order",
        "--name",
        "Create Order",
        "--attributes",
        '{"operationId":"createOrder","summary":"Create a new order","tags":"orders"}',
        "--json"
      ]);

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("ok");
      expect(json.changeset).toBe("test-changeset");
      expect(json.elementId).toContain("api.operation.");
    });
  });

  describe("dr update --json", () => {
    it("should output valid JSON with elementId, layer fields", async () => {
      // First add an element
      const addResult = await runCLICommand(workdir.path, [
        "add",
        "business",
        "process",
        "order-mgmt",
        "--json"
      ]);

      expect(addResult.exitCode).toBe(0);
      const addedJson = JSON.parse(addResult.stdout.trim());
      const elementId = addedJson.elementId;

      // Then update it
      const result = await runCLICommand(workdir.path, [
        "update",
        elementId,
        "--name",
        "Order Management v2",
        "--json"
      ]);

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("ok");
      expect(json.elementId).toBe(elementId);
      expect(json.layer).toBe("business");
      expect(json.name).toBe("Order Management v2");
      // Should not contain ANSI codes
      expect(result.stdout).not.toContain("\x1b");
    });
  });

  describe("dr delete --json", () => {
    it("should output valid JSON with elementId, layer, totalElementsDeleted", async () => {
      // First add an element
      const addResult = await runCLICommand(workdir.path, [
        "add",
        "application",
        "component",
        "temp-component",
        "--attributes",
        '{"type":"generic"}',
        "--json"
      ]);

      expect(addResult.exitCode).toBe(0);
      const addedJson = JSON.parse(addResult.stdout.trim());
      const elementId = addedJson.elementId;

      // Then delete it
      const result = await runCLICommand(workdir.path, [
        "delete",
        elementId,
        "--force",
        "--json"
      ]);

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("ok");
      expect(json.elementId).toBe(elementId);
      expect(json.layer).toBe("application");
      expect(json.totalElementsDeleted).toBe(1);
      // Should not contain ANSI codes
      expect(result.stdout).not.toContain("\x1b");
    });

    it("should output valid JSON with dryRun flag when --dry-run is used", async () => {
      // First add an element
      const addResult = await runCLICommand(workdir.path, [
        "add",
        "technology",
        "artifact",
        "temp-artifact",
        "--attributes",
        '{"artifactType":"file"}',
        "--json"
      ]);

      expect(addResult.exitCode).toBe(0);
      const addedJson = JSON.parse(addResult.stdout.trim());
      const elementId = addedJson.elementId;

      // Run with --dry-run --json
      const result = await runCLICommand(workdir.path, [
        "delete",
        elementId,
        "--dry-run",
        "--json"
      ]);

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("ok");
      expect(json.elementId).toBe(elementId);
      expect(json.layer).toBe("technology");
      expect(json.dryRun).toBe(true);
      // Use the new field names with "Count" suffix
      expect(json.elementsToRemoveCount).toBe(1);
      expect(json.dependentElementsToRemoveCount).toBeGreaterThanOrEqual(0);
      // Should be a single JSON line with no ANSI codes
      expect(result.stdout).not.toContain("\x1b");
      const lines = result.stdout.trim().split("\n");
      expect(lines.length).toBe(1);
    });
  });

  describe("dr relationship add --json", () => {
    it("should output valid JSON with source, target, predicate, layer fields", async () => {
      // Add two elements first
      const add1Result = await runCLICommand(workdir.path, [
        "add",
        "motivation",
        "goal",
        "goal-a",
        "--name",
        "Goal A",
        "--attributes",
        '{"priority":"high"}',
        "--json"
      ]);
      expect(add1Result.exitCode).toBe(0);
      const goal1Id = JSON.parse(add1Result.stdout.trim()).elementId;

      const add2Result = await runCLICommand(workdir.path, [
        "add",
        "motivation",
        "goal",
        "goal-b",
        "--name",
        "Goal B",
        "--attributes",
        '{"priority":"high"}',
        "--json"
      ]);
      expect(add2Result.exitCode).toBe(0);
      const goal2Id = JSON.parse(add2Result.stdout.trim()).elementId;

      const result = await runCLICommand(workdir.path, [
        "relationship",
        "add",
        goal1Id,
        goal2Id,
        "--predicate",
        "aggregates",
        "--json"
      ]);

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("ok");
      expect(json.source).toBe(goal1Id);
      expect(json.target).toBe(goal2Id);
      expect(json.predicate).toBe("aggregates");
      expect(json.layer).toBe("motivation");
      // Cardinality and strength may or may not be present depending on schema
      // Should not contain ANSI codes
      expect(result.stdout).not.toContain("\x1b");
    });

    it("should output duplicate: true in JSON when relationship already exists", async () => {
      // Add two elements
      const add1Result = await runCLICommand(workdir.path, [
        "add",
        "business",
        "process",
        "proc-x",
        "--json"
      ]);
      expect(add1Result.exitCode).toBe(0);
      const proc1Id = JSON.parse(add1Result.stdout.trim()).elementId;

      const add2Result = await runCLICommand(workdir.path, [
        "add",
        "business",
        "process",
        "proc-y",
        "--json"
      ]);
      expect(add2Result.exitCode).toBe(0);
      const proc2Id = JSON.parse(add2Result.stdout.trim()).elementId;

      // Add relationship first time
      const firstAdd = await runCLICommand(workdir.path, [
        "relationship",
        "add",
        proc1Id,
        proc2Id,
        "--predicate",
        "flows-to",
        "--json"
      ]);
      expect(firstAdd.exitCode).toBe(0);

      // Try to add the same relationship again
      const result = await runCLICommand(workdir.path, [
        "relationship",
        "add",
        proc1Id,
        proc2Id,
        "--predicate",
        "flows-to",
        "--json"
      ]);

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("ok");
      expect(json.source).toBe(proc1Id);
      expect(json.target).toBe(proc2Id);
      expect(json.predicate).toBe("flows-to");
      expect(json.layer).toBe("business");
      expect(json.duplicate).toBe(true);
      // Should not contain ANSI codes
      expect(result.stdout).not.toContain("\x1b");
      // Should be a single JSON line
      const lines = result.stdout.trim().split("\n");
      expect(lines.length).toBe(1);
    });
  });

  describe("dr relationship delete --json", () => {
    it("should output valid JSON with source, target, deletedCount fields", async () => {
      // Add two elements and a relationship
      const add1Result = await runCLICommand(workdir.path, [
        "add",
        "business",
        "process",
        "proc-a",
        "--json"
      ]);
      expect(add1Result.exitCode).toBe(0);
      const proc1Id = JSON.parse(add1Result.stdout.trim()).elementId;

      const add2Result = await runCLICommand(workdir.path, [
        "add",
        "business",
        "process",
        "proc-b",
        "--json"
      ]);
      expect(add2Result.exitCode).toBe(0);
      const proc2Id = JSON.parse(add2Result.stdout.trim()).elementId;

      const relAddResult = await runCLICommand(workdir.path, [
        "relationship",
        "add",
        proc1Id,
        proc2Id,
        "--predicate",
        "flows-to"
      ]);
      expect(relAddResult.exitCode).toBe(0);

      const result = await runCLICommand(workdir.path, [
        "relationship",
        "delete",
        proc1Id,
        proc2Id,
        "--force",
        "--json"
      ]);

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("ok");
      expect(json.source).toBe(proc1Id);
      expect(json.target).toBe(proc2Id);
      expect(json.deletedCount).toBe(1);
      expect(json.layer).toBe("business");
      // Should not contain ANSI codes
      expect(result.stdout).not.toContain("\x1b");
    });
  });

  describe("JSON output with verbose flag", () => {
    it("should not mix human-oriented text with JSON in JSON mode", async () => {
      const result = await runCLICommand(workdir.path, [
        "add",
        "technology",
        "artifact",
        "test-artifact",
        "--name",
        "Test Artifact",
        "--attributes",
        '{"artifactType":"file"}',
        "--verbose",
        "--json"
      ]);

      expect(result.exitCode).toBe(0);

      // Output should be a single valid JSON object
      const output = result.stdout.trim();
      expect(output.startsWith("{")).toBe(true);
      expect(output.endsWith("}")).toBe(true);

      // Should parse as single JSON object
      const json = JSON.parse(output);
      expect(json.status).toBe("ok");
      expect(json.elementId).toBeDefined();

      // No separate info messages should appear
      const lines = result.stdout.trim().split("\n");
      expect(lines.length).toBe(1);
    });
  });

  describe("Error handling with --json flag", () => {
    it("should output valid JSON on validation error (missing required field)", async () => {
      const result = await runCLICommand(workdir.path, [
        "add",
        "motivation",
        "goal",
        "test-goal",
        "--json"
        // Missing --name, which is required
      ]);

      // Should fail with validation error
      expect(result.exitCode).not.toBe(0);

      // Stdout should contain valid JSON error response
      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("error");
      expect(json.message).toBeDefined();
      expect(json.code).toBeDefined();
      // Should not contain ANSI codes
      expect(result.stdout).not.toContain("\x1b");
    });

    it("should output valid JSON on element not found error", async () => {
      const result = await runCLICommand(workdir.path, [
        "update",
        "motivation.goal.nonexistent-goal",
        "--name",
        "New Name",
        "--json"
      ]);

      // Should fail with not found error
      expect(result.exitCode).not.toBe(0);

      // Should output valid JSON error
      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("error");
      expect(json.message).toContain("not found");
      // Should not contain ANSI codes
      expect(result.stdout).not.toContain("\x1b");
    });

    it("should output valid JSON on invalid layer error", async () => {
      const result = await runCLICommand(workdir.path, [
        "add",
        "invalid-layer",
        "goal",
        "test-goal",
        "--name",
        "Test Goal",
        "--json"
      ]);

      // Should fail with invalid layer error
      expect(result.exitCode).not.toBe(0);

      // Should output valid JSON error
      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("error");
      // Should not contain ANSI codes
      expect(result.stdout).not.toContain("\x1b");
    });

    it("should output valid JSON with suggestions on error", async () => {
      const result = await runCLICommand(workdir.path, [
        "delete",
        "motivation.goal.nonexistent-goal",
        "--force",
        "--json"
      ]);

      // Should fail with not found error
      expect(result.exitCode).not.toBe(0);

      // Should output valid JSON error with suggestions
      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("error");
      // Suggestions field may or may not be present
      if (json.suggestions) {
        expect(Array.isArray(json.suggestions)).toBe(true);
      }
    });

    it("should output valid JSON when relationship references non-existent element", async () => {
      const result = await runCLICommand(workdir.path, [
        "relationship",
        "add",
        "motivation.goal.nonexistent-1",
        "motivation.goal.nonexistent-2",
        "--predicate",
        "aggregates",
        "--json"
      ]);

      // Should fail because source doesn't exist
      expect(result.exitCode).not.toBe(0);

      // Should output valid JSON error
      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("error");
      // Should not contain ANSI codes
      expect(result.stdout).not.toContain("\x1b");
    });
  });

  describe("Changeset commands JSON output", () => {
    it("dr changeset create --json should output valid JSON", async () => {
      const result = await runCLICommand(workdir.path, [
        "changeset",
        "create",
        "test-changes",
        "--json"
      ]);

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("ok");
      expect(json.changesetName).toBe("test-changes");
      expect(json.changesetId).toBeDefined();
      expect(result.stdout).not.toContain("\x1b");
    });

    it("dr changeset revert --json should output valid JSON", async () => {
      // Create and activate a changeset
      await runCLICommand(workdir.path, [
        "changeset",
        "create",
        "temp-changes"
      ]);

      const result = await runCLICommand(workdir.path, [
        "changeset",
        "revert",
        "temp-changes",
        "--json"
      ]);

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("ok");
      expect(json.changesetName).toBe("temp-changes");
      expect(result.stdout).not.toContain("\x1b");
    });

    it("dr changeset activate --json should output valid JSON", async () => {
      // Create a changeset
      await runCLICommand(workdir.path, [
        "changeset",
        "create",
        "activate-test"
      ]);
      // Deactivate it
      await runCLICommand(workdir.path, ["changeset", "deactivate"]);

      const result = await runCLICommand(workdir.path, [
        "changeset",
        "activate",
        "activate-test",
        "--json"
      ]);

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("ok");
      expect(json.changesetName).toBe("activate-test");
      expect(result.stdout).not.toContain("\x1b");
    });

    // The compatibility suite's "Changeset core lifecycle" pipeline: revert after apply exits 0.
    it("dr changeset revert accepts a changeset that was applied, and leaves the model as it is", async () => {
      await runCLICommand(workdir.path, ["changeset", "create", "applied-then-reverted"]);
      await runCLICommand(workdir.path, ["changeset", "activate", "applied-then-reverted"]);
      await runCLICommand(workdir.path, [
        "add", "motivation", "goal", "applied-revert-goal",
        "--name", "Applied Revert Goal",
        "--attributes", '{"priority": "medium"}',
      ]);
      await runCLICommand(workdir.path, ["changeset", "deactivate"]);
      const applied = await runCLICommand(workdir.path, [
        "changeset", "apply", "applied-then-reverted", "--no-validate", "--force",
      ]);
      expect(applied.exitCode).toBe(0);

      const result = await runCLICommand(workdir.path, ["changeset", "revert", "applied-then-reverted"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Reverted");
      expect(result.stdout).toContain("the model keeps the changes it applied");

      // The element the changeset applied is still in the model.
      const shown = await runCLICommand(workdir.path, ["show", "motivation.goal.applied-revert-goal"]);
      expect(shown.exitCode).toBe(0);

      // In JSON mode the note goes to stderr, so stdout stays one JSON object.
      await runCLICommand(workdir.path, ["changeset", "create", "applied-then-reverted-json"]);
      await runCLICommand(workdir.path, ["changeset", "activate", "applied-then-reverted-json"]);
      await runCLICommand(workdir.path, [
        "add", "motivation", "goal", "applied-revert-goal-json",
        "--name", "Applied Revert Goal JSON",
        "--attributes", '{"priority": "medium"}',
      ]);
      await runCLICommand(workdir.path, ["changeset", "deactivate"]);
      await runCLICommand(workdir.path, ["changeset", "apply", "applied-then-reverted-json", "--no-validate", "--force"]);
      const asJson = await runCLICommand(workdir.path, ["changeset", "revert", "applied-then-reverted-json", "--json"]);
      expect(asJson.exitCode).toBe(0);
      expect(JSON.parse(asJson.stdout.trim()).status).toBe("ok");
    });

    // #1218: a marker left by an interrupted landing (or, before the marker moved to .dr/, one
    // committed to git) outlives its changeset.
    it("a marker that names an applied changeset is not the active changeset: a write goes to the base model", async () => {
      await runCLICommand(workdir.path, ["changeset", "create", "landed-plan"]);
      await runCLICommand(workdir.path, ["changeset", "activate", "landed-plan"]);
      await runCLICommand(workdir.path, [
        "add", "motivation", "goal", "landed-plan-goal",
        "--name", "Landed Plan Goal",
        "--attributes", '{"priority": "medium"}',
      ]);
      const markerPath = path.join(workdir.path, ".dr", "active-changeset");
      const marker = await fs.readFile(markerPath, "utf-8");
      expect(marker.trim()).not.toBe("");
      const applied = await runCLICommand(workdir.path, ["changeset", "apply", "landed-plan", "--no-validate", "--force"]);
      expect(applied.exitCode).toBe(0);

      // Put the marker back, as a landing interrupted before it cleared the marker leaves it. Such a
      // landing never wrote the landed note either (#1437: it is written after the marker is
      // cleared), so take that away too: with the note, writes are refused instead.
      await fs.mkdir(path.dirname(markerPath), { recursive: true });
      await fs.writeFile(markerPath, marker);
      await fs.rm(path.join(workdir.path, ".dr", "landed-changeset"), { force: true });

      const status = await runCLICommand(workdir.path, ["changeset", "status"]);
      expect(status.exitCode).toBe(0);
      expect(status.stdout).toContain("No active changeset");
      expect(status.stdout).toContain("'landed-plan', which is committed");

      const added = await runCLICommand(workdir.path, [
        "add", "motivation", "goal", "written-after-landing",
        "--name", "Written After Landing",
        "--attributes", '{"priority": "low"}',
      ]);
      expect(added.exitCode).toBe(0);
      expect(added.stdout).toContain("Added element");

      // The element is in the model: it can be read back
      const shown = await runCLICommand(workdir.path, ["show", "motivation.goal.written-after-landing"]);
      expect(shown.exitCode).toBe(0);
      expect(shown.stdout).toContain("Written After Landing");

      // Deactivating clears the leftover marker: the file is left empty, which means none (#1452)
      const deactivated = await runCLICommand(workdir.path, ["changeset", "deactivate"]);
      expect(deactivated.exitCode).toBe(0);
      expect(`${deactivated.stdout}${deactivated.stderr}`).toContain("cleared a marker");
      expect((await fs.readFile(markerPath, "utf-8")).trim()).toBe("");
    });

    it("dr changeset apply --json should output valid JSON", async () => {
      // Create a changeset with some changes
      await runCLICommand(workdir.path, ["changeset", "create", "apply-test"]);

      // Add an element (will be staged)
      await runCLICommand(workdir.path, [
        "add",
        "motivation",
        "goal",
        "test-goal",
        "--name",
        "Test Goal",
        "--attributes",
        '{"priority":"high"}'
      ]);

      const result = await runCLICommand(workdir.path, [
        "changeset",
        "apply",
        "apply-test",
        "--json"
      ]);

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("ok");
      expect(json.changesetName).toBe("apply-test");
      // What the landing wrote, for whoever commits it (#2324)
      expect(json.filesToCommit).toContainEqual(expect.stringMatching(/landings\/.*-committed-apply-test\.yaml$/));
      expect(json.committed).toBeGreaterThanOrEqual(0);
      expect(result.stdout).not.toContain("\x1b");
    });

    it("dr changeset deactivate --json should output valid JSON", async () => {
      // Create and keep a changeset active
      await runCLICommand(workdir.path, [
        "changeset",
        "create",
        "deactivate-test"
      ]);

      const result = await runCLICommand(workdir.path, [
        "changeset",
        "deactivate",
        "--json"
      ]);

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("ok");
      expect(json.changesetId).toBeDefined();
      expect(result.stdout).not.toContain("\x1b");
    });

    it("dr changeset delete --json should output valid JSON", async () => {
      // Create and deactivate a changeset
      await runCLICommand(workdir.path, ["changeset", "create", "delete-test"]);
      await runCLICommand(workdir.path, ["changeset", "deactivate"]);

      const result = await runCLICommand(workdir.path, [
        "changeset",
        "delete",
        "delete-test",
        "--force",
        "--json"
      ]);

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout.trim());
      expect(json.status).toBe("ok");
      expect(json.changesetName).toBe("delete-test");
      expect(json.changesetId).toBeDefined();
      expect(result.stdout).not.toContain("\x1b");
    });
  });
});
