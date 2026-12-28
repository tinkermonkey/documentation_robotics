/**
 * With `since`, each drift entry says whether its difference was there at the range's merge base
 * (#2315): absent, present or unknown, read from the base's files and model in a real git
 * repository. The analyzer is stubbed with what it would list at HEAD.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelDeleteHandler } from "../../../src/mcp/tools/model-delete.js";
import { createCodebaseVerifyHandler, VERIFY_SIZE_TARGET } from "../../../src/mcp/tools/codebase-verify.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import { VerifyEngine } from "../../../src/analyzers/verify-engine.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import type { LayerVerifyReport } from "../../../src/analyzers/types.js";

let rootPath: string;
let head: string;

const git = (...args: string[]) => {
  const r = spawnSync("git", args, { cwd: rootPath, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = async (file: string, text: string) => {
  await mkdir(dirname(join(rootPath, file)), { recursive: true });
  await writeFile(join(rootPath, file), text);
};
const ok = (result: any): any => {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
};

const operation = async (method: string, path: string, file: string, symbol: string) =>
  ok(
    await modelAddHandler({
      layer: "api",
      type: "operation",
      name: `${method} ${path}`,
      attributes: { operationId: `${method} ${path}`, summary: path, tags: "t", http_method: method, http_path: path },
      sourceFile: file,
      sourceSymbol: symbol,
      sourceProvenance: "extracted",
      rootPath,
    })
  );

/** Commits everything as the base the range starts from. */
async function commitBase() {
  git("add", "-A");
  git("commit", "-qm", "base");
  git("branch", "-f", "start");
  head = git("rev-parse", "HEAD");
  await writeIndexMeta({ git_head: head, timestamp: new Date().toISOString(), node_count: 1, edge_count: 1 }, rootPath, "cbm");
  clearModelCache();
}

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-verify-at-base-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  rootPath = await realpath(rootPath);
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  await put(".gitignore", ".dr/\n");
  await Model.init(rootPath, { name: "At base test", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

const route = (method: string, path: string, file: string, handler = "") => ({
  id: `${file}:${method} ${path}`,
  http_method: method,
  http_path: path,
  handler,
  source_file: file,
  source_symbol: handler || `${method} ${path}`,
});

/** The analyzer's answer: these routes served, read by the real engine against the model, and any layer given. */
function deps(routes: Array<ReturnType<typeof route>>, layer?: LayerVerifyReport): CodebaseToolDeps {
  const backend = {
    name: "cbm",
    displayName: "codebase-memory-mcp",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    verify: async (projectRoot: string, options: any) => {
      const report = await new VerifyEngine().computeReport(projectRoot, routes, { ...options, layers: ["api"] }, "cbm", {
        git_head: head,
        timestamp: new Date().toISOString(),
        node_count: 1,
        edge_count: 1,
      });
      return layer ? { ...report, layers: [layer] } : report;
    },
  } as unknown as AnalyzerBackend;
  return {
    getAnalyzer: async () => backend,
    discover: async () => ({ found: [], selected: "cbm" }),
    spawn: (() => {
      throw new Error("no spawn");
    }) as any,
    drCommand: { command: "/usr/bin/node", args: [] },
    isAlive: () => false,
    kill: () => {},
    gitHead: () => head,
    codebaseFiles: () => ({ files: [], read: () => "" }),
  };
}

const verify = async (d: CodebaseToolDeps, args: Record<string, unknown> = {}) =>
  ok(await createCodebaseVerifyHandler(d)({ rootPath, layers: ["api"], since: "start", ...args } as any));

/** `METHOD /path` → its mark, over a top-level list. */
const marks = (list: any[]) =>
  Object.fromEntries(list.map((e) => [e.name ?? `${e.http_method} ${e.http_path}`, e.difference_at_base_why ? `${e.difference_at_base}: ${e.difference_at_base_why}` : e.difference_at_base]));

const serve = (...routes: string[]) => routes.map((r) => `app.${r.split(" ")[0].toLowerCase()}("${r.split(" ")[1]}", handler);\n`).join("");

describe("codebase_verify since says whether a difference was there at the base (#2315)", () => {
  it("an old route in a changed file is present, a new one absent, listed first", async () => {
    await put("src/stub.mjs", serve("POST /api/client-errors"));
    await commitBase();
    await put("src/stub.mjs", serve("POST /api/client-errors", "GET /api/client-errors", "GET /api/new"));

    const answer = await verify(
      deps([route("POST", "/api/client-errors", "src/stub.mjs"), route("GET", "/api/client-errors", "src/stub.mjs"), route("GET", "/api/new", "src/stub.mjs")])
    );

    expect(marks(answer.buckets.in_graph_only)).toEqual({
      "GET /api/client-errors": "absent",
      "GET /api/new": "absent",
      "POST /api/client-errors": "present",
    });
    expect(answer.buckets.in_graph_only.map((e: any) => e.difference_at_base)).toEqual(["absent", "absent", "present"]);
    expect(answer.range.lists["api.in_graph_only"]).toEqual({ in_range: 3, outside_range: 0, difference_at_base: { absent: 2, unknown: 0, present: 1 } });
    expect(answer.range.difference_at_base).toEqual({ absent: 2, unknown: 0, present: 1 });
  });

  it("an element the range removed makes an unchanged route's difference new, and the compact answer lists it", async () => {
    await put("src/a.ts", serve("GET /kept", "GET /old"));
    await operation("GET", "/kept", "src/a.ts", "GET /kept");
    await commitBase();
    ok(await modelDeleteHandler({ id: "api.operation.get-kept", rootPath } as any));
    clearModelCache();

    const answer = await verify(deps([route("GET", "/kept", "src/a.ts"), route("GET", "/old", "src/a.ts")]));

    // /old was never modelled: outside the range and present, so counted, not listed.
    expect(marks(answer.buckets.in_graph_only)).toEqual({ "GET /kept": "absent" });
    expect(answer.buckets.in_graph_only[0].in_range).toBeUndefined();
    expect(answer.range.lists["api.in_graph_only"]).toEqual({ in_range: 0, outside_range: 2, difference_at_base: { absent: 1, unknown: 0, present: 1 }, not_listed: 1 });
    const full = await verify(deps([route("GET", "/kept", "src/a.ts"), route("GET", "/old", "src/a.ts")]), { detail: "full" });
    expect(marks(full.buckets.in_graph_only)).toEqual({ "GET /kept": "absent", "GET /old": "present" });
  });

  it("a model element naming missing code: present when it did at the base, absent when the range removed the code or added the element", async () => {
    // One route the analyzer reads in the file, so what else the model sources there is compared.
    await put("src/a.ts", serve("GET /served", "GET /removed") + "export function handler() {}\n");
    await operation("GET", "/dangling", "src/a.ts", "neverThere");
    await operation("GET", "/removed", "src/a.ts", "handler");
    await commitBase();
    await put("src/a.ts", serve("GET /served") + "export function handler() {}\n");
    await operation("GET", "/added", "src/a.ts", "plannedOnly");
    clearModelCache();

    const answer = await verify(deps([route("GET", "/served", "src/a.ts")]), { detail: "full" });

    expect(marks(answer.buckets.in_model_only)).toEqual({
      "GET /dangling": "present",
      "GET /removed": "absent",
      "GET /added": "absent",
    });
  });

  it("a route removed while its handler stays is absent: the range took the route away", async () => {
    await put("src/a.ts", serve("GET /gone", "GET /stays") + "function handler() {}\n");
    await operation("GET", "/gone", "src/a.ts", "handler");
    await commitBase();
    await put("src/a.ts", serve("GET /stays") + "function handler() {}\n");

    const answer = await verify(deps([route("GET", "/stays", "src/a.ts")]));

    expect(marks(answer.buckets.in_model_only)).toEqual({ "GET /gone": "absent" });
  });

  it("an old route in a renamed file is present", async () => {
    await put("src/old.ts", serve("GET /a", "GET /b", "GET /c"));
    await commitBase();
    git("mv", "src/old.ts", "src/new.ts");
    await put("src/new.ts", serve("GET /a", "GET /b", "GET /c", "GET /d"));

    const answer = await verify(deps([route("GET", "/a", "src/new.ts"), route("GET", "/d", "src/new.ts")]));

    expect(marks(answer.buckets.in_graph_only)).toEqual({ "GET /d": "absent", "GET /a": "present" });
  });

  it("a route that moved from another file is unknown, naming the file", async () => {
    await put("src/old.ts", serve("GET /moved"));
    await put("src/new.ts", "// routes\n");
    await commitBase();
    await put("src/old.ts", "// routes\n");
    await put("src/new.ts", serve("GET /moved"));

    const answer = await verify(deps([route("GET", "/moved", "src/new.ts")]));

    expect(marks(answer.buckets.in_graph_only)).toEqual({ "GET /moved": "unknown: moved from src/old.ts?" });
    expect(answer.range.difference_at_base).toEqual({ absent: 0, unknown: 1, present: 0 });
  });

  it("with no model at the base it says so once, and still says new code is absent", async () => {
    await put("src/a.ts", serve("GET /old"));
    await rm(join(rootPath, "documentation-robotics"), { recursive: true });
    await commitBase();
    await Model.init(rootPath, { name: "At base test", version: "0.1.0" });
    await put("src/a.ts", serve("GET /old", "GET /new"));
    clearModelCache();

    const answer = await verify(deps([route("GET", "/old", "src/a.ts"), route("GET", "/new", "src/a.ts")]));

    expect(marks(answer.buckets.in_graph_only)).toEqual({ "GET /new": "absent", "GET /old": "unknown" });
    expect(answer.range.difference_at_base.not_read).toStartWith("the model at the base can't be read");
  });

  it("a link: a new test case is absent, an unchanged one in a changed file present, a changed one unknown", async () => {
    await put("src/a.ts", "export function one() {}\nexport function two() {}\nexport function three() {}\n");
    await put("tests/a.test.ts", `it("old", () => { one(); });\nit("edited", () => { two(); });\n`);
    for (const name of ["one", "two", "three"]) {
      ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name, sourceFile: "src/a.ts", sourceSymbol: name, sourceProvenance: "extracted", rootPath }));
    }
    for (const name of ["old", "edited"]) {
      ok(await modelAddHandler({ layer: "testing", type: "testcasesketch", name, attributes: { status: "implemented" }, sourceFile: "tests/a.test.ts", sourceSymbol: name, sourceProvenance: "extracted", rootPath }));
    }
    await commitBase();
    await put("tests/a.test.ts", `it("old", () => { one(); });\nit("edited", () => { two(); three(); });\nit("fresh", () => { three(); });\n`);
    ok(await modelAddHandler({ layer: "testing", type: "testcasesketch", name: "fresh", attributes: { status: "implemented" }, sourceFile: "tests/a.test.ts", sourceSymbol: "fresh", sourceProvenance: "extracted", rootPath }));
    clearModelCache();

    const link = (test: string, target: string) => ({ source: `testing.testcasesketch.${test}`, predicate: "tests", target: `application.applicationfunction.${target}` });
    const layer: LayerVerifyReport = {
      layer: "testing",
      status: "drifted",
      status_text: "drifted",
      coverage: { model_elements: 3, checked: 3, not_checked: 0, code_entries: 3 },
      checks: "tests",
      buckets: { matched: [], in_graph_only: [], in_model_only: [], not_indexed: [], ignored: [] },
      relationships: { matched: [], in_graph_only: [link("old", "one"), link("edited", "three"), link("fresh", "three")], tests_to_check: [] },
      summary: { matched_count: 0, gap_count: 0, drift_count: 0, not_indexed_count: 0, elements_without_source_ref: 0, elements_not_checked: 0, relationships: { matched_count: 0, gap_count: 3, drift_count: 0 } },
    };

    const answer = await verify(deps([], layer), { layers: ["testing"], detail: "full" });

    const links = answer.layers[0].relationships.in_graph_only;
    expect(links.map((l: any) => [l.source.split(".").pop(), l.difference_at_base])).toEqual([
      ["fresh", "absent"],
      ["edited", "unknown"],
      ["old", "present"],
    ]);
  });

  it("stays inside the size budget with hundreds of marked entries", async () => {
    const paths = Array.from({ length: 600 }, (_, i) => `GET /r/${i}`);
    await put("src/a.ts", serve(...paths.slice(0, 300)));
    await commitBase();
    await put("src/a.ts", serve(...paths));

    const d = deps(paths.map((p) => route("GET", p.split(" ")[1], "src/a.ts")));
    const result = await createCodebaseVerifyHandler(d)({ rootPath, layers: ["api"], since: "start" } as any);

    expect(Buffer.byteLength((result.content[0] as { text: string }).text, "utf-8")).toBeLessThanOrEqual(VERIFY_SIZE_TARGET);
    expect(ok(result).range.difference_at_base).toEqual({ absent: 300, unknown: 0, present: 300 });
  });
});
