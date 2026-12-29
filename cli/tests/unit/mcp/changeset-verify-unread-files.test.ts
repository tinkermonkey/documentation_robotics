/**
 * changeset_verify of planned elements sourced to files codebase_extract makes no cards from (#2819):
 * TOML job files behind a technology.artifact. No as-built record can hold them, so they are never
 * missing: they are unverifiable, with the files to read.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetVerifyHandler } from "../../../src/mcp/tools/changeset-verify.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelDeleteHandler } from "../../../src/mcp/tools/model-delete.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";

const ok = (result: any): any => {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
};

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  rootPath = join(realpathSync(tmpdir()), `dr-mcp-verify-unread-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Jobs", version: "0.1.0" });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

const write = async (file: string, text: string) => {
  await mkdir(dirname(join(rootPath, file)), { recursive: true });
  await writeFile(join(rootPath, file), text);
};

const artifact = async (name: string, sourceFile: string, more: Record<string, unknown> = {}) =>
  ok(await modelAddHandler({ layer: "technology", type: "artifact", name, attributes: { artifactType: "configuration" }, sourceFile, sourceProvenance: "manual", rootPath, ...more } as any));

const plan = async (stage: () => Promise<void>) => {
  ok(await changesetCreateHandler({ name: "plan", rootPath }));
  await stage();
  ok(await changesetDeactivateHandler({ rootPath }));
};

/** The as-built record as codebase_extract leaves it: one function of src/run.ts, nothing of the other files. */
const asBuilt = async (record: Record<string, unknown> = {}, stage?: () => Promise<void>) => {
  const { id } = ok(await changesetCreateHandler({ name: "as-built", rootPath }));
  const dir = join(rootPath, ".dr", "analyzers", "extract");
  await mkdir(dir, { recursive: true });
  const staged = [{ id: RUN, file: "src/run.ts", symbol: "run", label: "Function" }];
  await writeFile(join(dir, `${id}.json`), JSON.stringify({ changesetId: id, changesetName: "as-built", gitHead: "9f6f50f", since: "main", layers: null, createdAt: "", cards: [], staged, ...record }));
  await write("src/run.ts", "export function run() {}\n");
  ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name: "run", sourceFile: "src/run.ts", sourceSymbol: "run", sourceProvenance: "extracted", rootPath } as any));
  await stage?.();
  ok(await changesetDeactivateHandler({ rootPath }));
};

const landed = async (stage: () => Promise<void>) => {
  ok(await changesetCreateHandler({ name: "base", rootPath }));
  await stage();
  const model = await Model.load(rootPath);
  const manager = new StagingAreaManager(rootPath, model);
  const base = (await manager.list()).find((c) => c.name === "base")!;
  await manager.commit(model, base.id!, { validate: true });
  await manager.clearActive();
  clearModelCache();
};

const verify = async (against: Record<string, unknown> = { changeset: "as-built" }) => ok(await changesetVerifyHandler({ detail: "full", changeset: "plan", against, rootPath } as any));

const RUN = "application.applicationfunction.run";
const NIGHTLY = "technology.artifact.nightly-job";
const OLD = "technology.artifact.old-job";
const LINK = "composes";
const JOB = "[job]\nname = \"nightly\"\n";

/** The planned element's entry in the report: which list it is on, and its reason. */
const found = (report: any, id: string, op = "add") => {
  for (const list of ["missing", "unverifiable", "matched", "divergent", "deletionsNotDone"]) {
    const entry = report.elements[list].find((e: any) => e.planned === id && (e.op ?? "delete") === op);
    if (entry) return { list, reason: entry.reason as string | undefined };
  }
  return { list: "none", reason: undefined };
};

describe("a planned element sourced to files extraction reads nothing from (#2819)", () => {
  it("is unverifiable, with the file to read, when it is added", async () => {
    await write("jobs/nightly.toml", JOB);
    await plan(() => artifact("nightly-job", "jobs/nightly.toml"));
    await asBuilt();
    const report = await verify();
    expect(report.elements.missing).toEqual([]);
    expect(report.summary.elements.missing).toBe(0);
    expect(report.elements.unverifiable).toEqual([expect.objectContaining({ planned: NIGHTLY, op: "add", reason: expect.stringContaining("read jobs/nightly.toml") })]);
  });

  it("is unverifiable when it is renamed by a delete and an add", async () => {
    await write("jobs/nightly.toml", JOB);
    await landed(() => artifact("old-job", "jobs/nightly.toml"));
    await plan(async () => {
      ok(await modelDeleteHandler({ id: OLD, rootPath } as any));
      await artifact("nightly-job", "jobs/nightly.toml");
    });
    await asBuilt();
    const report = await verify();
    expect(found(report, NIGHTLY)).toEqual({ list: "unverifiable", reason: expect.stringContaining("jobs/nightly.toml") });
    expect(report.elements.missing).toEqual([]);
    expect(report.elements.deletionsNotDone).toEqual([]);
  });

  it("is unverifiable when its id is renamed in one call", async () => {
    await write("jobs/nightly.toml", JOB);
    await landed(() => artifact("old-job", "jobs/nightly.toml"));
    await plan(async () => {
      ok(await modelUpdateHandler({ id: OLD, name: "nightly-job", renameId: true, rootPath } as any));
    });
    await asBuilt();
    const report = await verify();
    expect(found(report, NIGHTLY)).toEqual({ list: "unverifiable", reason: expect.stringContaining("jobs/nightly.toml") });
    expect(report.elements.missing).toEqual([]);
    expect(report.elements.deletionsNotDone).toEqual([]);
  });

  it("is unverifiable when the build does not carry its update", async () => {
    // An operation's summary is one of the few fields extraction writes, so the update would read missing.
    const query = "api.operation.jobs-query";
    await write("schema/jobs.graphql", "type Query { jobs: [String] }\n");
    await landed(async () => {
      ok(await modelAddHandler({ layer: "api", type: "operation", name: "jobs-query", attributes: { operationId: "jobsQuery", summary: "Jobs", tags: "jobs" }, sourceFile: "schema/jobs.graphql", sourceProvenance: "manual", rootPath } as any));
    });
    await plan(async () => {
      ok(await modelUpdateHandler({ id: query, description: "Finds jobs", attributePatch: { summary: "Jobs by name" }, rootPath } as any));
    });
    await asBuilt();
    const report = await verify();
    expect(report.elements.missing).toEqual([]);
    expect(report.elements.unverifiable).toEqual([
      expect.objectContaining({ planned: query, op: "update", built: query, fields: [expect.objectContaining({ field: "description" }), expect.objectContaining({ field: "attributes.summary" })], reason: expect.stringContaining("read schema/jobs.graphql") }),
    ]);
  });

  it("is unverifiable when it is deleted and its file is still there", async () => {
    await write("jobs/nightly.toml", JOB);
    await landed(async () => {
      await artifact("nightly-job", "jobs/nightly.toml");
      await artifact("gone-job", "jobs/gone.toml");
    });
    await plan(async () => {
      ok(await modelDeleteHandler({ id: NIGHTLY, rootPath } as any));
      ok(await modelDeleteHandler({ id: "technology.artifact.gone-job", rootPath } as any));
    });
    await asBuilt();
    const report = await verify();
    expect(found(report, NIGHTLY, "delete")).toEqual({ list: "unverifiable", reason: expect.stringContaining("check that what it stood for is gone") });
    // The build could have shown this one: its file is gone, and the element is still in the model.
    expect(report.elements.deletionsNotDone.map((d: any) => d.planned)).toEqual(["technology.artifact.gone-job"]);
  });

  it("is not done when it is deleted and its file still names its symbol", async () => {
    await write("jobs/nightly.toml", JOB);
    await write("src/jobs.c", "int weekly(void) { return 0; }\n");
    await landed(async () => {
      await artifact("nightly-job", "jobs/nightly.toml", { sourceSymbol: "nightly" });
      await artifact("weekly-job", "src/jobs.c", { sourceSymbol: "weekly" });
      await artifact("hourly-job", "src/jobs.c", { sourceSymbol: "hourly" });
    });
    await plan(async () => {
      for (const id of [NIGHTLY, "technology.artifact.weekly-job", "technology.artifact.hourly-job"]) ok(await modelDeleteHandler({ id, rootPath } as any));
    });
    await asBuilt();
    const report = await verify();
    expect(report.elements.deletionsNotDone.map((d: any) => d.planned).sort()).toEqual([NIGHTLY, "technology.artifact.weekly-job"]);
    expect(found(report, "technology.artifact.hourly-job", "delete")).toEqual({ list: "unverifiable", reason: expect.stringContaining("src/jobs.c doesn't name hourly") });
  });

  it("is unverifiable when it is renamed by a delete and an add that keep its symbol", async () => {
    await write("jobs/nightly.toml", JOB);
    await landed(() => artifact("old-job", "jobs/nightly.toml", { sourceSymbol: "nightly" }));
    await plan(async () => {
      ok(await modelDeleteHandler({ id: OLD, rootPath } as any));
      await artifact("nightly-job", "jobs/nightly.toml", { sourceSymbol: "nightly" });
    });
    await asBuilt();
    const report = await verify();
    expect(found(report, NIGHTLY).list).toBe("unverifiable");
    expect(found(report, OLD, "delete").list).toBe("unverifiable");
  });

  it("is unverifiable when .cbmignore keeps its source file out of the index", async () => {
    await write("src/gen/client.ts", "export function call() {}\n");
    await write("src/plain.ts", "export {};\n");
    await write(".cbmignore", "src/gen/\n");
    execFileSync("git", ["init", "-q"], { cwd: rootPath });
    await plan(async () => {
      await artifact("client", "src/gen/client.ts");
      await artifact("plain", "src/plain.ts");
      // git refuses a call that names a path outside the repository: the others are still looked up.
      await artifact("outside", "../out/x.toml");
    });
    await asBuilt();
    const report = await verify();
    expect(found(report, "technology.artifact.client")).toEqual({ list: "unverifiable", reason: expect.stringContaining("as .cbmignore leaves it out of the index, so the comparison can't show it: read src/gen/client.ts") });
    expect(found(report, "technology.artifact.plain").list).toBe("missing");
  });

  it("is unverifiable against the base model, which can't hold a staged add", async () => {
    await write("jobs/nightly.toml", JOB);
    await landed(() => artifact("old-job", "jobs/nightly.toml"));
    await plan(async () => {
      await artifact("nightly-job", "jobs/nightly.toml");
      ok(await modelDeleteHandler({ id: OLD, rootPath } as any));
    });
    const report = await verify({ base: true });
    expect(found(report, NIGHTLY)).toEqual({ list: "unverifiable", reason: expect.stringContaining("read jobs/nightly.toml") });
    expect(report.elements.deletionsNotDone.map((d: any) => d.planned)).toEqual([OLD]);
  });

  it("is missing against the base model when its plan has landed", async () => {
    await write("jobs/nightly.toml", JOB);
    const commit = async (name: string) => {
      const model = await Model.load(rootPath);
      const manager = new StagingAreaManager(rootPath, model);
      await manager.commit(model, (await manager.list()).find((c) => c.name === name)!.id!, { validate: true });
      await manager.clearActive();
      clearModelCache();
    };
    await plan(async () => {
      await artifact("nightly-job", "jobs/nightly.toml");
      await artifact("weekly-job", "jobs/nightly.toml");
    });
    await commit("plan");
    ok(await changesetCreateHandler({ name: "later", rootPath }));
    ok(await modelDeleteHandler({ id: NIGHTLY, rootPath } as any));
    await commit("later");
    expect(found(await verify({ base: true }), NIGHTLY).list).toBe("missing");
    expect(found(await verify({ base: true, extracted: true }), NIGHTLY).list).toBe("missing");
  });

  it("is unverifiable when a resource is deleted whose kind and name other resources of the file have", async () => {
    await write("ops/web.yaml", "kind: Deployment\nmetadata:\n  name: api\n---\nkind: DBInstance\nmetadata:\n  name: api\n---\nkind: Service\nmetadata:\n  name: web\n");
    const ids = ["technology.artifact.web", "technology.artifact.database"];
    await landed(async () => {
      await artifact("web", "ops/web.yaml", { sourceSymbol: "Deployment/web" });
      await artifact("database", "ops/web.yaml", { sourceSymbol: "DBInstance/web" });
    });
    await plan(async () => {
      for (const id of ids) ok(await modelDeleteHandler({ id, rootPath } as any));
    });
    await asBuilt();
    const report = await verify();
    expect(ids.map((id) => found(report, id, "delete").list)).toEqual(["unverifiable", "unverifiable"]);
  });

  it("keeps the links of an element whose update alone can't be shown", async () => {
    const query = "api.operation.jobs-query";
    await write("schema/jobs.graphql", "type Query { jobs: [String] }\n");
    await landed(async () => {
      ok(await modelAddHandler({ layer: "api", type: "operation", name: "jobs-query", attributes: { operationId: "jobsQuery", summary: "Jobs", tags: "jobs" }, sourceFile: "schema/jobs.graphql", sourceProvenance: "manual", rootPath } as any));
      ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name: "find-jobs", sourceFile: "src/find.ts", sourceSymbol: "findJobs", sourceProvenance: "manual", rootPath } as any));
    });
    await write("src/find.ts", "export function findJobs() {}\n");
    await plan(async () => {
      ok(await modelUpdateHandler({ id: query, attributePatch: { summary: "Jobs by name" }, rootPath } as any));
      ok(await relationshipAddHandler({ source: query, predicate: "realizes", target: "application.applicationfunction.find-jobs", rootPath }));
    });
    await asBuilt();
    const report = await verify();
    expect(report.elements.unverifiable.map((u: any) => u.planned)).toEqual([query]);
    expect(report.relationships.missing).toEqual([]);
    const link = report.relationships.unverifiable.filter((r: any) => r.planned.source === query);
    expect(link).toEqual([expect.objectContaining({ reason: expect.not.stringContaining("this update") })]);
  });

  it("makes a link to it unverifiable", async () => {
    await write("jobs/nightly.toml", JOB);
    await landed(() => artifact("base-job", "jobs/nightly.toml"));
    const node = "technology.node.host";
    await plan(async () => {
      ok(await modelAddHandler({ layer: "technology", type: "node", name: "host", attributes: { nodeType: "runtime-host" }, sourceFile: "ops/host.toml", sourceProvenance: "manual", rootPath } as any));
      await artifact("nightly-job", "jobs/nightly.toml");
      for (const target of [NIGHTLY, "technology.artifact.base-job"]) ok(await relationshipAddHandler({ source: node, predicate: LINK, target, rootPath }));
    });
    await write("ops/host.toml", "[host]\n");
    await asBuilt();
    const report = await verify();
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable.map((u: any) => u.planned.target).sort()).toEqual(["technology.artifact.base-job", NIGHTLY]);
  });

  it("names the files that are gone beside the ones to read", async () => {
    await write("jobs/nightly.toml", JOB);
    await plan(async () => {
      await artifact("nightly-job", "jobs/nightly.toml");
      ok(await modelUpdateHandler({ id: NIGHTLY, addSourceLocation: { file: "jobs/defaults.toml" }, rootPath } as any));
    });
    await asBuilt();
    const entry = found(await verify(), NIGHTLY);
    expect(entry.list).toBe("unverifiable");
    expect(entry.reason).toContain("read jobs/nightly.toml and");
    expect(entry.reason).toContain("Not there: jobs/defaults.toml");
  });

  it("says when a file does not name its symbol", async () => {
    await write("jobs/nightly.toml", JOB);
    await plan(() => artifact("nightly-job", "jobs/nightly.toml", { sourceSymbol: "weekly" }));
    await asBuilt();
    expect(found(await verify(), NIGHTLY)).toEqual({ list: "unverifiable", reason: expect.stringContaining("jobs/nightly.toml doesn't name weekly") });
  });

  it("is missing when its file is gone", async () => {
    await plan(() => artifact("nightly-job", "jobs/nightly.toml"));
    await asBuilt();
    expect(found(await verify(), NIGHTLY).list).toBe("missing");
  });

  it("is missing when extraction reads another of its files", async () => {
    await write("jobs/nightly.toml", JOB);
    await write("deploy/Dockerfile", "FROM scratch\n");
    await plan(async () => {
      for (const [name, other] of [["nightly-job", "deploy/Dockerfile"], ["weekly-job", "src/gone.ts"]]) {
        await artifact(name, "jobs/nightly.toml");
        ok(await modelUpdateHandler({ id: `technology.artifact.${name}`, addSourceLocation: { file: other }, rootPath } as any));
      }
    });
    await asBuilt();
    const report = await verify();
    expect(found(report, NIGHTLY).list).toBe("missing");
    expect(found(report, "technology.artifact.weekly-job").list).toBe("missing");
  });

  it("is missing when the record staged or offered something from its file", async () => {
    await write("ops/web.yaml", "kind: Deployment\n");
    await plan(() => artifact("nightly-job", "ops/web.yaml"));
    await asBuilt({ cards: [{ file: "ops/web.yaml", symbol: "Deployment/web", label: "Resource", candidates: [] }] });
    expect(found(await verify(), NIGHTLY).list).toBe("missing");
  });

  it("is missing when it is an operation with a route, which extraction finds whatever its file", async () => {
    await write("docs/api.json", '{ "paths": { "/jobs": {} } }\n');
    await plan(async () => {
      ok(await modelAddHandler({ layer: "api", type: "operation", name: "list-jobs", attributes: { operationId: "listJobs", summary: "List jobs", tags: "jobs", http_method: "GET", http_path: "/jobs" }, sourceFile: "docs/api.json", sourceProvenance: "manual", rootPath } as any));
    });
    await asBuilt();
    expect(found(await verify(), "api.operation.list-jobs").list).toBe("missing");
  });

  it("is missing when a file in an indexed language does not name its symbol", async () => {
    await write("src/jobs.c", "int weekly(void) { return 0; }\n");
    await plan(async () => {
      ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name: "nightly", sourceFile: "src/jobs.c", sourceSymbol: "nightly", sourceProvenance: "manual", rootPath } as any));
    });
    await asBuilt();
    expect(found(await verify(), "application.applicationfunction.nightly").list).toBe("missing");
  });

  it("is missing when a YAML file does not name its resource or variable", async () => {
    await write("ops/web.yaml", "kind: Deployment\nmetadata:\n  name: web\n");
    await plan(async () => {
      await artifact("api", "ops/web.yaml", { sourceSymbol: "Deployment/api" });
      await artifact("database", "ops/web.yaml", { sourceSymbol: "DBInstance/api" });
      await artifact("pipeline", "ops/web.yaml", { sourceSymbol: "CI/CD" });
      await artifact("token", "ops/web.yaml", { sourceSymbol: "API_TOKEN" });
      await artifact("web", "ops/web.yaml", { sourceSymbol: "Deployment/web" });
      await artifact("label", "ops/web.yaml", { sourceSymbol: "the web job" });
    });
    await asBuilt();
    const report = await verify();
    expect(["api", "database", "token", "web", "label", "pipeline"].map((n) => found(report, `technology.artifact.${n}`).list)).toEqual(["missing", "missing", "missing", "unverifiable", "unverifiable", "unverifiable"]);
  });

  it("is missing when its source is a folder", async () => {
    await write("jobs/nightly.toml", JOB);
    await plan(async () => {
      await artifact("nightly-job", "jobs");
      // A folder may hold code extraction reads, so a file it doesn't read beside it settles nothing.
      await artifact("weekly-job", "jobs/nightly.toml");
      ok(await modelUpdateHandler({ id: "technology.artifact.weekly-job", addSourceLocation: { file: "jobs" }, rootPath } as any));
    });
    await asBuilt();
    const report = await verify();
    expect(found(report, NIGHTLY).list).toBe("missing");
    expect(found(report, "technology.artifact.weekly-job").list).toBe("missing");
  });
});
