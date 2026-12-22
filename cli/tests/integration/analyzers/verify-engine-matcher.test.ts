/**
 * codebase_verify's API check pairs through the one matcher (#2351): every location of an operation,
 * not only the first, and a route read without its router's prefix (#2159, #2074).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, rm, writeFile } from "fs/promises";
import { join } from "path";
import { spawnSync } from "child_process";
import { VerifyEngine, type DiscoveredRoute } from "@/analyzers/verify-engine.js";

let root = "";
const ROUTES = "local-server/adapters/web/review_routes.py";

async function project(operations: string, routesText: string) {
  const modelDir = join(root, "documentation-robotics", "model", "06_api");
  await mkdir(modelDir, { recursive: true });
  await writeFile(join(root, "documentation-robotics", "model", "manifest.yaml"), 'project:\n  name: "T"\n  version: "1.0.0"\nspec_version: "0.8.3"\n');
  await writeFile(join(modelDir, "operations.yaml"), operations);
  await mkdir(join(root, "local-server/adapters/web"), { recursive: true });
  await writeFile(join(root, ROUTES), routesText);
}

const operation = (name: string, locations: Array<[string, string]>, method: string, path: string) => `
${name}:
  id: "api.operation.${name}"
  path: "api.operation.${name}"
  type: "operation"
  name: "${name}"
  layer_id: "api"
  source_reference:
    provenance: "extracted"
    locations:
${locations.map(([file, symbol]) => `      - file: "${file}"\n        symbol: "${symbol}"`).join("\n")}
  attributes:
    http_method: "${method}"
    http_path: "${path}"
`;

const PREFIXED = 'from fastapi import APIRouter\nrouter = APIRouter(prefix="/api")\n\n@router.get("/review-value")\ndef get_review_value(): ...\n\n@router.get("")\ndef list_mappings(): ...\n';

describe("codebase_verify api through the one matcher (#2159)", () => {
  beforeEach(async () => {
    root = `/tmp/verify-matcher-test-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    await mkdir(root, { recursive: true });
    spawnSync("git", ["init"], { cwd: root, stdio: "pipe" });
  });
  afterEach(async () => {
    if (root.startsWith("/tmp/")) await rm(root, { recursive: true, force: true });
  });

  it("pairs a route by an operation's second location, and reports it neither only in the code nor only in the model", async () => {
    await project(operation("get-review-value", [[ROUTES, "GET /api/review-value"], [ROUTES, "get_review_value"]], "GET", "/api/review-value"), PREFIXED);
    const routes: DiscoveredRoute[] = [{ id: "r1", http_method: "GET", http_path: "/review-value", source_file: ROUTES, source_symbol: "get_review_value" }];
    const report = await new VerifyEngine().computeReport(root, routes, { changesetAware: false });
    expect(report.buckets.matched.map((m) => m.path ?? m.id)).toEqual(["api.operation.get-review-value"]);
    expect(report.buckets.in_graph_only).toEqual([]);
    expect(report.buckets.in_model_only).toEqual([]);
  });

  it("pairs a route the graph reads without its router's prefix, an empty path included (#2074)", async () => {
    await project(
      operation("get-review-value", [[ROUTES, "GET /api/review-value"]], "GET", "/api/review-value") + operation("list-mappings", [[ROUTES, "GET /api"]], "GET", "/api"),
      PREFIXED
    );
    const routes: DiscoveredRoute[] = [
      { id: "r1", http_method: "GET", http_path: "/review-value", source_file: ROUTES, source_symbol: "" },
      { id: "r2", http_method: "GET", http_path: "/", source_file: ROUTES, source_symbol: "" },
    ];
    const report = await new VerifyEngine().computeReport(root, routes, { changesetAware: false });
    expect(report.buckets.matched.map((m) => m.path ?? m.id).sort()).toEqual(["api.operation.get-review-value", "api.operation.list-mappings"]);
    expect(report.buckets.in_graph_only).toEqual([]);
    expect(report.buckets.in_model_only).toEqual([]);
  });

  it("without a prefix in the file, the bare route stays only in the code", async () => {
    await project(operation("get-review-value", [[ROUTES, "GET /api/review-value"]], "GET", "/api/review-value"), "router = APIRouter()\n");
    const routes: DiscoveredRoute[] = [{ id: "r1", http_method: "GET", http_path: "/review-value", source_file: ROUTES, source_symbol: "" }];
    const report = await new VerifyEngine().computeReport(root, routes, { changesetAware: false });
    expect(report.buckets.in_graph_only.map((r) => r.id)).toEqual(["r1"]);
  });
});
