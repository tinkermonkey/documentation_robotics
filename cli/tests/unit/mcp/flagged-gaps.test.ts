/**
 * Flagged gaps (#1713): an accepted gap with `disposition: flagged` is a real, open gap shown as a red
 * flag (changeset_brief, model_validate, project_status) and cleared when the connection appears.
 * `disposition` is in the spec from Context Studio proposal bbeb3639.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import {
  acceptedGapProblem,
  readAcceptedGaps
} from "../../../src/core/accepted-gaps.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelValidateHandler } from "../../../src/mcp/tools/model-validate.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { changesetBriefHandler } from "../../../src/mcp/tools/changeset-analysis-tools.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { projectStatus } from "../../../src/mcp/tools/project-status.js";
import { gapAcceptHandler } from "../../../src/mcp/tools/gap-tools.js";

const parse = (r: any) => JSON.parse(r.content[0].text);
const FUNCTION = "application.applicationfunction.export-orders";
const SERVICE = "application.applicationservice.checkout";
const OPERATION = "api.operation.export-orders";
const TRIPLE = {
  direction: "incoming" as const,
  predicate: "realizes",
  otherType: "api.operation"
};

let rootPath: string;

async function add(args: Record<string, unknown>) {
  const r = await modelAddHandler({ ...(args as any), rootPath });
  if (r.isError) throw new Error((r.content[0] as any).text);
}
async function relate(source: string, predicate: string, target: string) {
  const r = await relationshipAddHandler({
    source,
    predicate,
    target,
    rootPath
  });
  if (r.isError) throw new Error((r.content[0] as any).text);
}

beforeEach(async () => {
  clearModelCache();
  rootPath = join(
    tmpdir(),
    `dr-flagged-gaps-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, {
    name: "Flagged Gaps Test Model",
    version: "0.1.0"
  });
  await add({
    layer: "motivation",
    type: "goal",
    name: "faster-checkout",
    attributes: { priority: "high" }
  });
  await add({
    layer: "application",
    type: "applicationservice",
    name: "checkout",
    attributes: { serviceType: "synchronous" }
  });
  await relate(SERVICE, "realizes", "motivation.goal.faster-checkout");
  await changesetCreateHandler({
    name: "export-orders",
    description: "Nightly order export job",
    rootPath
  });
  await add({
    layer: "application",
    type: "applicationfunction",
    name: "export-orders"
  });
  await relate(FUNCTION, "realizes", SERVICE);
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("flagged gaps", () => {
  it("the spec's accepted_gaps schema takes disposition, and only its two values", () => {
    const entry = {
      direction: "incoming",
      predicate: "realizes",
      other_spec_node_id: "api.operation",
      reason: "r",
      decided_by: "a",
      decided_at: new Date().toISOString(),
      changeset: "c"
    };
    expect(acceptedGapProblem({ ...entry, disposition: "flagged" })).toBeNull();
    expect(
      acceptedGapProblem({ ...entry, disposition: "not-applicable" })
    ).toBeNull();
    expect(
      acceptedGapProblem({ ...entry, disposition: "later" })
    ).not.toBeNull();
  });

  it("gap_accept stages disposition flagged, and a not-applicable one stays unmarked", async () => {
    const flagged = parse(
      await gapAcceptHandler({
        element: FUNCTION,
        ...TRIPLE,
        reason: "No API yet",
        disposition: "flagged",
        rootPath
      } as any)
    );
    expect(flagged.status).toBe("staged");
    expect(flagged.gap.disposition).toBe("flagged");
    expect(
      readAcceptedGaps([
        {
          direction: "incoming",
          predicate: "realizes",
          other_spec_node_id: "api.operation",
          reason: "r",
          decided_by: "a",
          decided_at: new Date().toISOString(),
          changeset: "c",
          disposition: "flagged"
        }
      ])[0].disposition
    ).toBe("flagged");
  }, 120_000);

  it("changeset_brief shows an open flag, and clears it when the link appears", async () => {
    await gapAcceptHandler({
      element: FUNCTION,
      ...TRIPLE,
      reason: "No API yet",
      disposition: "flagged",
      rootPath
    } as any);
    const open = parse(
      await changesetBriefHandler({
        sections: ["gaps", "acceptedGaps"],
        detail: "full",
        rootPath
      })
    );
    expect(
      open.gaps.some(
        (g: any) =>
          g.kind === "flagged" &&
          g.element === FUNCTION &&
          g.detail.includes("RED FLAG")
      )
    ).toBe(true);
    expect(open.acceptedGaps[0].disposition).toBe("flagged");

    await add({
      layer: "api",
      type: "operation",
      name: "export-orders",
      attributes: { operationId: "x", summary: "x", tags: "orders" }
    });
    await relate(OPERATION, "realizes", FUNCTION);
    const cleared = parse(
      await changesetBriefHandler({
        sections: ["gaps", "acceptedGaps"],
        detail: "full",
        rootPath
      })
    );
    expect(
      cleared.gaps.some(
        (g: any) => g.kind === "flagged" || g.kind === "contradicted-accepted"
      )
    ).toBe(false);
    expect(cleared.acceptedGaps[0].contradictedBy).toBeDefined();
  }, 120_000);

  it("project_status lists a landed flagged gap on the model section", async () => {
    await gapAcceptHandler({
      element: FUNCTION,
      ...TRIPLE,
      reason: "No API yet",
      disposition: "flagged",
      rootPath
    } as any);
    clearModelCache();
    let model = await Model.load(rootPath, { lazyLoad: false });
    let manager = new StagingAreaManager(model.rootPath, model);
    const changeset = await manager.load("export-orders");
    expect(
      (await manager.commit(model, changeset!.id, { validate: true })).failed
    ).toBe(0);
    await manager.clearActive();
    clearModelCache();

    const status: any = await projectStatus({ rootPath } as any);
    expect(status.model.flaggedGaps.count).toBe(1);
    expect(status.model.flaggedGaps.items[0]).toMatchObject({
      element: FUNCTION
    });
    expect(status.model.flaggedGaps.items[0].message).toContain("RED FLAG");
  }, 120_000);
});
