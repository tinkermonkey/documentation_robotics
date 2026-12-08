import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { createTestWorkdir } from "../../helpers/golden-copy.js";
import { Model } from "@/core/model";
import { ModelReportOrchestrator } from "@/reports/model-report-orchestrator";
import { MutationHandler } from "@/core/mutation-handler";
import { Element } from "@/core/element";
import { StagingAreaManager } from "@/core/staging-area";
import * as fs from "fs/promises";
import * as path from "path";
import { CANONICAL_LAYER_NAMES, getLayerOrder } from "@/core/layers";
import { SeverityNumber } from "@/telemetry/index";
import * as telemetry from "@/telemetry/index";

describe("ModelReportOrchestrator Integration", () => {
  let workdir: Awaited<ReturnType<typeof createTestWorkdir>> | null = null;

  // Each test gets its own isolated workdir to avoid test execution order dependencies
  beforeEach(async () => {
    workdir = await createTestWorkdir();
  });

  afterEach(async () => {
    if (workdir) await workdir.cleanup();
  });

  function getWorkdir() {
    if (!workdir) throw new Error("Workdir not initialized");
    return workdir;
  }

  it("should generate all 13 layer reports on first run", async () => {
    const workdir_temp = getWorkdir();
    const model = await Model.load(workdir_temp.path);

    if (!model) {
      throw new Error("Failed to load model");
    }

    const orchestrator = new ModelReportOrchestrator(model, workdir_temp.path);
    await orchestrator.regenerateAll();

    // Verify all 13 reports exist
    const reportsDir = path.join(
      workdir_temp.path,
      "documentation-robotics",
      "reports"
    );

    for (const layerName of CANONICAL_LAYER_NAMES) {
      const layerNumber = getLayerOrder(layerName);
      const filename = `${String(layerNumber).padStart(2, "0")}-${layerName}-layer-report.md`;
      const filePath = path.join(reportsDir, filename);

      const exists = await fs
        .access(filePath)
        .then(() => true)
        .catch(() => false);

      expect(exists).toBe(true);

      // Verify file has content
      const content = await fs.readFile(filePath, "utf-8");
      expect(content.length).toBeGreaterThan(0);

      // Verify markdown structure
      expect(content).toContain("# ");
      expect(content).toContain("## ");
    }
  });

  it("should create reports directory if it does not exist", async () => {
    const workdir_temp = getWorkdir();
    const model = await Model.load(workdir_temp.path);

    if (!model) {
      throw new Error("Failed to load model");
    }

    // Remove reports directory if it exists
    const reportsDir = path.join(
      workdir_temp.path,
      "documentation-robotics",
      "reports"
    );
    try {
      await fs.rm(reportsDir, { recursive: true, force: true });
    } catch {
      // Directory may not exist, that's fine
    }

    // Regenerate should create the directory
    const orchestrator = new ModelReportOrchestrator(model, workdir_temp.path);
    await orchestrator.regenerateAll();

    const exists = await fs
      .access(reportsDir)
      .then(() => true)
      .catch(() => false);

    expect(exists).toBe(true);
  });

  it("should use correct file naming convention", async () => {
    const workdir_temp = getWorkdir();
    const model = await Model.load(workdir_temp.path);

    if (!model) {
      throw new Error("Failed to load model");
    }

    const orchestrator = new ModelReportOrchestrator(model, workdir_temp.path);
    await orchestrator.regenerateAll();

    const reportsDir = path.join(
      workdir_temp.path,
      "documentation-robotics",
      "reports"
    );

    // Check specific examples
    const apiPath = path.join(reportsDir, "07-api-layer-report.md");
    const dataModelPath = path.join(
      reportsDir,
      "08-data-model-layer-report.md"
    );
    const testingPath = path.join(reportsDir, "13-testing-layer-report.md");

    const apiExists = await fs
      .access(apiPath)
      .then(() => true)
      .catch(() => false);
    const dataModelExists = await fs
      .access(dataModelPath)
      .then(() => true)
      .catch(() => false);
    const testingExists = await fs
      .access(testingPath)
      .then(() => true)
      .catch(() => false);

    expect(apiExists).toBe(true);
    expect(dataModelExists).toBe(true);
    expect(testingExists).toBe(true);
  });

  it("should contain model version in reports", async () => {
    const workdir_temp = getWorkdir();
    const model = await Model.load(workdir_temp.path);

    if (!model) {
      throw new Error("Failed to load model");
    }

    const orchestrator = new ModelReportOrchestrator(model, workdir_temp.path);
    await orchestrator.regenerateAll();

    const reportsDir = path.join(
      workdir_temp.path,
      "documentation-robotics",
      "reports"
    );
    const apiPath = path.join(reportsDir, "07-api-layer-report.md");

    const content = await fs.readFile(apiPath, "utf-8");

    // Should contain model version in footer
    expect(content).toContain("Model Version:");
  });

  it("should include back-link to README in all layer reports", async () => {
    const workdir_temp = getWorkdir();
    const model = await Model.load(workdir_temp.path);

    if (!model) {
      throw new Error("Failed to load model");
    }

    const orchestrator = new ModelReportOrchestrator(model, workdir_temp.path);
    await orchestrator.regenerateAll();

    const reportsDir = path.join(
      workdir_temp.path,
      "documentation-robotics",
      "reports"
    );

    // Verify back-link exists in all 13 layer reports
    for (const layerName of CANONICAL_LAYER_NAMES) {
      const layerNumber = getLayerOrder(layerName);
      const filename = `${String(layerNumber).padStart(2, "0")}-${layerName}-layer-report.md`;
      const filePath = path.join(reportsDir, filename);

      const content = await fs.readFile(filePath, "utf-8");

      // Should contain back-link to README
      expect(content).toContain("[← Back to README](../README.md)");

      // Back-link should appear near the top (within first 10% of file)
      const linkIndex = content.indexOf("[← Back to README](../README.md)");
      const fileLength = content.length;
      const relativePosition = linkIndex / fileLength;
      expect(relativePosition).toBeLessThan(0.1);
    }
  });

});

describe("Mutation → no report generation (#1748)", () => {
  let workdir: Awaited<ReturnType<typeof createTestWorkdir>> | null = null;

  beforeEach(async () => {
    workdir = await createTestWorkdir();
  });

  afterEach(async () => {
    if (workdir) await workdir.cleanup();
  });

  function getWorkdir() {
    if (!workdir) throw new Error("Workdir not initialized");
    return workdir;
  }

  it("staged change does not trigger report generation", async () => {
    const workdir_temp = getWorkdir();
    const model = await Model.load(workdir_temp.path);

    if (!model) throw new Error("Failed to load model");

    // Create a changeset and activate it
    const stagingManager = new StagingAreaManager(workdir_temp.path, model);
    const changeset = await stagingManager.create(
      "test-changeset",
      "Test staged changes"
    );

    // Activate the changeset to intercept mutations
    await stagingManager.setActive(changeset.id);

    // Remove reports directory to verify it doesn't get created
    const reportsDir = path.join(
      workdir_temp.path,
      "documentation-robotics",
      "reports"
    );
    try {
      await fs.rm(reportsDir, { recursive: true, force: true });
    } catch {
      // Directory may not exist
    }

    // Add an element while changeset is active
    const handler = new MutationHandler(
      model,
      "api.endpoint.staged-test",
      "api"
    );
    const newElement = new Element({
      id: "api.endpoint.staged-test",
      name: "Staged Test Endpoint",
      type: "endpoint",
      description: "Test",
      metadata: {}
    });

    await handler.executeAdd(newElement, async () => {
      const layer = await model.getLayer("api");
      if (layer) {
        layer.addElement(newElement);
      }
    });

    // Reports directory should NOT be created (staging doesn't trigger reports)
    const dirExists = await fs
      .access(reportsDir)
      .then(() => true)
      .catch(() => false);

    expect(dirExists).toBe(false);

    // Clean up
    await stagingManager.clearActive();
  });

  it("should generate README.md on regenerateAll()", async () => {
    const workdir_temp = getWorkdir();
    const model = await Model.load(workdir_temp.path);

    if (!model) {
      throw new Error("Failed to load model");
    }

    const orchestrator = new ModelReportOrchestrator(model, workdir_temp.path);
    await orchestrator.regenerateAll();

    const readmePath = path.join(
      workdir_temp.path,
      "documentation-robotics",
      "README.md"
    );

    // Verify README exists
    const readmeExists = await fs
      .access(readmePath)
      .then(() => true)
      .catch(() => false);

    expect(readmeExists).toBe(true);

    // Verify README has content
    const content = await fs.readFile(readmePath, "utf-8");
    expect(content.length).toBeGreaterThan(0);

    // Verify README has expected sections
    expect(content).toContain("## Model Statistics");
    expect(content).toContain("## Project Summary");
    expect(content).toContain("## About Documentation Robotics");
    expect(content).toContain("## Layer Reports");
  });

  it("should generate valid README with empty model", async () => {
    const workdir_temp = getWorkdir();
    const model = await Model.load(workdir_temp.path);

    if (!model) {
      throw new Error("Failed to load model");
    }

    const orchestrator = new ModelReportOrchestrator(model, workdir_temp.path);
    await orchestrator.regenerateAll();

    const readmePath = path.join(
      workdir_temp.path,
      "documentation-robotics",
      "README.md"
    );
    const content = await fs.readFile(readmePath, "utf-8");

    // For an empty model, should show 0 elements and 0 relationships
    expect(content).toContain("Total Elements");
    expect(content).toContain("Total Relationships");

    // All 13 layers should be in the layer reports table
    expect(content).toContain("Motivation");
    expect(content).toContain("Business");
    expect(content).toContain("Product");
    expect(content).toContain("Security");
    expect(content).toContain("Application");
    expect(content).toContain("Technology");
    expect(content).toContain("API");
    expect(content).toContain("Data Model");
    expect(content).toContain("Data Store");
    expect(content).toContain("UX");
    expect(content).toContain("Navigation");
    expect(content).toContain("APM");
    expect(content).toContain("Testing");
  });

  it("should include project metadata in README", async () => {
    const workdir_temp = getWorkdir();
    const model = await Model.load(workdir_temp.path);

    if (!model) {
      throw new Error("Failed to load model");
    }

    const orchestrator = new ModelReportOrchestrator(model, workdir_temp.path);
    await orchestrator.regenerateAll();

    const readmePath = path.join(
      workdir_temp.path,
      "documentation-robotics",
      "README.md"
    );
    const content = await fs.readFile(readmePath, "utf-8");

    // Should include project name from manifest
    expect(content).toContain(model.manifest.name);

    // Should include model version
    expect(content).toContain("Model Version");

    // Should include CLI version
    expect(content).toContain("CLI Version");
  });
});
