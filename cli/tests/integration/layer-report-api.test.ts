/**
 * GET /api/layers/{layerName}/report (#1853): the structured layer report the viewer's layer page
 * reads. Over real HTTP, as visualization-server-api.test.ts does.
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "bun";
import { startTestFarmServer, type TestFarmServer } from "../helpers/test-farm-server.js";

const CLI_PATH = join(import.meta.dir, "../../dist/cli.js");
const VIEWER_PATH = join(import.meta.dir, "../../dist/viewer");

let dir: string;
let t: TestFarmServer;

function dr(args: string[]): void {
  const r = spawnSync({ cmd: ["node", CLI_PATH, ...args], cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
  if (r.exitCode !== 0) throw new Error(`dr ${args.join(" ")}: ${r.stderr?.toString()}`);
}

function get(path: string): Promise<Response> {
  return fetch(t.url(t.api(path)), { headers: t.auth });
}

describe.serial("Layer report API", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "dr-layer-report-"));
    dr(["init", "--name", "Layer Report Test", "--description", "x"]);
    dr(["add", "business", "businessservice", "support", "--name", "Support", "--description", "Answers customers"]);
    dr(["add", "business", "businessprocess", "billing", "--name", "Billing"]);
    dr(["add", "application", "applicationservice", "portal", "--name", "Portal", "--description", "Customer portal", "--attributes", '{"serviceType":"synchronous"}']);
    dr(["add", "data-model", "objectschema", "customer", "--name", "Customer", "--description", "A customer", "--attributes", '{"type":"object"}']);
    dr(["relationship", "add", "business.businessprocess.billing", "business.businessservice.support", "--predicate", "realizes"]);
    dr(["relationship", "add", "application.applicationservice.portal", "business.businessservice.support", "--predicate", "realizes"]);
    t = await startTestFarmServer(dir, { listen: true, server: { viewerPath: VIEWER_PATH } });
  });

  afterAll(async () => {
    await t?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it("serves true totals, classified relationships and quality for a layer", async () => {
    const res = await get("/layers/business/report");
    expect(res.status).toBe(200);
    const r = await res.json();
    expect(r.layer).toBe("business");
    expect(r.statistics.elementCount).toBe(2);
    expect(r.relationships.total).toBe(2);
    expect(r.relationships.intraLayerCount).toBe(1);
    expect(r.relationships.interLayerCount).toBe(1);
    expect(r.upstreamLayers).toContain("application");
    expect(r.relationships.items.every((x: any) => x.source.includes(".") && x.target.includes("."))).toBe(true);
    expect(r.relationships.page).toEqual({ total: 2, offset: 0, limit: 100, nextOffset: null });
    expect(r.quality.elementCount).toBe(2);
    expect(r.quality.documentedElements).toBe(1);
    expect(r.quality.documentationCoverage).toBe(50);
    expect(r.dataModel).toBeNull();
  });

  it("pages the relationships and keeps the total", async () => {
    const r = await (await get("/layers/business/report?limit=1")).json();
    expect(r.relationships.items.length).toBe(1);
    expect(r.relationships.total).toBe(2);
    expect(r.relationships.page.nextOffset).toBe(1);
    const next = await (await get("/layers/business/report?limit=1&offset=1")).json();
    expect(next.relationships.items.length).toBe(1);
    expect(next.relationships.items[0].id).not.toBe(r.relationships.items[0].id);
    expect(next.relationships.page.nextOffset).toBeNull();
  });

  it("includes the data-model notes for the data-model layer only", async () => {
    const r = await (await get("/layers/data-model/report")).json();
    expect(r.dataModel.entityCount).toBe(1);
    expect(r.dataModel.entitiesPage.total).toBe(1);
  });

  it("answers an empty layer with zero counts", async () => {
    const r = await (await get("/layers/testing/report")).json();
    expect(r.relationships.total).toBe(0);
    expect(r.quality.specCompliance).toBe(100);
  });

  it("refuses an unknown layer and a bad limit", async () => {
    expect((await get("/layers/nope/report")).status).toBe(400);
    expect((await get("/layers/business/report?limit=0")).status).toBe(400);
  });
});
