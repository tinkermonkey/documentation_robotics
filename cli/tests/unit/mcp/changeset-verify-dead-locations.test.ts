/**
 * changeset_verify names each source location of an element the plan adds or updates that the code does not confirm (#2744),
 * even when the element's other location resolves. What can't be told from the file is listed as not checked, never as dead.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { formatVerifyReport } from "../../../src/commands/changeset-verify.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetCommitHandler } from "../../../src/mcp/tools/changeset-commit.js";
import { changesetVerifyHandler } from "../../../src/mcp/tools/changeset-verify.js";

const FUNCTION = "application.applicationfunction.read-viewer-records";

let rootPath: string;

function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

async function source(file: string, text: string): Promise<void> {
  await mkdir(join(rootPath, file, ".."), { recursive: true });
  await writeFile(join(rootPath, file), text);
}

beforeEach(async () => {
  clearModelCache();
  const dir = join(tmpdir(), `dr-verify-dead-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, { name: "Dead locations", version: "0.1.0" });
  await source("src/registry.ts", "export function readViewerRecords() { return []; }\nexport class Registry { load() {} }\n");
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

/** The function in the base model with these locations, then a staged plan that only rewords it. */
async function plan(locations: Array<{ file: string; symbol?: string }>): Promise<void> {
  const [first, ...rest] = locations;
  ok(await modelAddHandler({ layer: "application", type: "applicationfunction", name: "read-viewer-records", sourceFile: first.file, ...(first.symbol ? { sourceSymbol: first.symbol } : {}), rootPath } as any));
  for (const location of rest) ok(await modelUpdateHandler({ id: FUNCTION, addSourceLocation: location, rootPath } as any));
  ok(await changesetCreateHandler({ name: "reword", rootPath } as any));
  ok(await modelUpdateHandler({ id: FUNCTION, description: "Reads the viewer records.", rootPath } as any));
  clearModelCache();
}

const verify = async (args: Record<string, unknown> = {}) => ok(await changesetVerifyHandler({ changeset: "reword", against: { base: true }, rootPath, ...args } as any));

describe("changeset_verify names dead source locations (#2744)", () => {
  it("names the location whose symbol is gone, beside one that resolves, with the call that removes it", async () => {
    await plan([{ file: "src/registry.ts", symbol: "readViewerRecords" }, { file: "src/registry.ts", symbol: "readViewerRecord" }]);
    const answer = await verify();
    expect(answer.sourceReferences.stale).toEqual(["application.applicationfunction.read-viewer-records: src/registry.ts#readViewerRecord (the file does not hold the symbol)"]);
    expect(answer.sourceReferences.next).toContain("removeSourceLocation");
    const full = await verify({ sections: ["sourceReferences"] });
    expect(full.sourceReferences.stale).toEqual([
      {
        planned: FUNCTION,
        location: { file: "src/registry.ts", symbol: "readViewerRecord" },
        why: "the file does not hold the symbol",
        call: { tool: "model_update", arguments: { id: FUNCTION, removeSourceLocation: { file: "src/registry.ts", symbol: "readViewerRecord" }, changeset: expect.any(String) } },
      },
    ]);
    // The call is the fix: sent as given, the location is gone and nothing is listed.
    ok(await modelUpdateHandler({ ...full.sourceReferences.stale[0].call.arguments, rootPath } as any));
    clearModelCache();
    expect((await verify()).sourceReferences?.stale).toBeUndefined();
    expect(formatVerifyReport((await verify({ detail: "full" })) as any)).not.toContain("readViewerRecord (");
  });

  it("names a location whose file is gone, and a member the class lost", async () => {
    await plan([
      { file: "src/registry.ts", symbol: "Registry.load" },
      { file: "src/registry.ts", symbol: "Registry.landedReason" },
      { file: "src/removed.ts", symbol: "landedByBranch" },
    ]);
    const answer = await verify();
    expect([...answer.sourceReferences.stale].sort()).toEqual([
      `${FUNCTION}: src/registry.ts#Registry.landedReason (the file does not hold the symbol)`,
      `${FUNCTION}: src/removed.ts#landedByBranch (the file is gone)`,
    ]);
  });

  it("never calls dead what the file can't settle", async () => {
    await source("src/utils/graph.ts", "export function degrees() {}\n");
    await source("db/schema.sql", "create table users (id int);\n");
    await source("app/users/route.ts", "export async function GET() {}\n");
    await source("vendor/lib.ts", "export const a = 1;\n");
    await source(".cbmignore", "vendor/\n");
    spawnSync("git", ["init", "-q"], { cwd: rootPath });
    await plan([
      // A module named by its path, a schema-qualified table, a route the folder gives, a file the index leaves out.
      { file: "src/utils/graph.ts", symbol: "src.utils.graph" },
      { file: "db/schema.sql", symbol: "public.users" },
      { file: "app/users/route.ts", symbol: "GET /users" },
      { file: "vendor/lib.ts", symbol: "missing" },
    ]);
    const full = await verify({ sections: ["sourceReferences"] });
    const why = Object.fromEntries(full.sourceReferences.stale.map((s: any) => [s.location.symbol, s.why]));
    expect(why).toEqual({
      "public.users": "not checked: the file names the symbol's last part, not what qualifies it",
      "GET /users": "not checked: the route's path may be set elsewhere (a prefix, a resource, where the file is)",
      missing: "not checked: the index leaves the file out",
    });
  });

  it("never calls dead what a file needn't write: a mounted route, another language's test, a default export", async () => {
    await source("src/routes/users.js", "router.get('/', listUsers);\n");
    await source("config/routes.rb", "resources :users\n");
    await source("pkg/users_test.go", 'func TestFoo(t *testing.T) { t.Run("handles empty", nil) }\n');
    await source("spec/order_spec.rb", "describe Order do\n  it 'cancels' do end\nend\n");
    await source("tests/test_order.py", "class TestOrder:\n    def test_cancel(self): pass\n");
    await source("src/OrderList.tsx", "export default function () { return null; }\n");
    await source("src/use-auth.ts", "export default function () {}\n");
    await source("orders/tests.py", "class TestOrder:\n    def test_cancel(self): pass\n");
    await source("src/order-list/index.tsx", "export default function () { return null; }\n");
    const locations = [
      { file: "src/routes/users.js", symbol: "GET /people" },
      { file: "config/routes.rb", symbol: "GET /users" },
      { file: "pkg/users_test.go", symbol: "TestFoo/handles_empty" },
      { file: "spec/order_spec.rb", symbol: "Order > cancels" },
      { file: "tests/test_order.py", symbol: "TestOrder::test_cancel[paid]" },
      { file: "src/OrderList.tsx", symbol: "OrderList" },
      { file: "src/use-auth.ts", symbol: "useAuth" },
      { file: "orders/tests.py", symbol: "TestOrder::test_cancel[paid]" },
      { file: "src/order-list/index.tsx", symbol: "OrderList" },
    ];
    await plan(locations);
    const full = await verify({ sections: ["sourceReferences"] });
    expect(full.sourceReferences.stale.map((s: any) => s.location.symbol).sort()).toEqual(locations.map((l) => l.symbol).sort());
    expect(full.sourceReferences.stale.filter((s: any) => !s.why.startsWith("not checked: "))).toEqual([]);
  });

  it("still calls dead a spaced or generic name gone from a file that holds no tests, and a class named as its file", async () => {
    await source("tasks/main.yml", "- name: Start nginx\n");
    await source("src/list.hpp", "class List {};\n");
    await source("app/user.py", "class Account: pass\n");
    await source("src/logger.ts", "export class AppLog {}\n");
    const gone = [
      { file: "tasks/main.yml", symbol: "Install nginx" },
      { file: "src/list.hpp", symbol: "List<T>::push" },
      { file: "app/user.py", symbol: "User" },
      { file: "src/logger.ts", symbol: "Logger" },
    ];
    await plan(gone);
    const full = await verify({ sections: ["sourceReferences"] });
    expect(full.sourceReferences.stale.map((s: any) => s.why)).toEqual(gone.map(() => "the file does not hold the symbol"));
  });

  it("names them against the base for a plan that already landed, with a call that names no changeset", async () => {
    await plan([{ file: "src/registry.ts", symbol: "readViewerRecords" }, { file: "src/registry.ts", symbol: "readViewerRecord" }]);
    ok(await changesetCommitHandler({ changeset: "reword", rootPath } as any));
    clearModelCache();
    const full = await verify({ sections: ["sourceReferences"] });
    expect(full.sourceReferences.stale.map((s: any) => s.call.arguments)).toEqual([
      { id: FUNCTION, removeSourceLocation: { file: "src/registry.ts", symbol: "readViewerRecord" } },
    ]);
  });
});
