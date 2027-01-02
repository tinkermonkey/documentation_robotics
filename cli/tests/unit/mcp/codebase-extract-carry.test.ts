/**
 * Decisions stay with their as-built changeset (#2653): a later run keeps them, asks again about code that changed (#2454), never
 * replaces the active plan (#2472), leaves no empty record (#2284), and calls sent together all count (#2692). In a real git repository.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { readDecisionsText } from "../../../src/core/extraction-decisions.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { createCodebaseExtractHandler, cutInstruction } from "../../../src/mcp/tools/codebase-extract.js";
import { changesetActivateHandler, changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetShowHandler } from "../../../src/mcp/tools/changeset-show.js";
import { inTurn } from "../../../src/mcp/tools/codebase-extract-turn.js";
import { changesetUnstageHandler } from "../../../src/mcp/tools/changeset-editing.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import type { CardGraph } from "../../../src/analyzers/cards/types.js";
import { CONFIG, CONTROLLER_FILE, HELPERS_FILE, OWNER_FILE, SERVICE_FILE, TEST_FILE, fakeGraph, springProject, type FakeProject } from "../../helpers/fake-cbm-graph.js";

const FILES = [CONTROLLER_FILE, OWNER_FILE, SERVICE_FILE, HELPERS_FILE, TEST_FILE];
const SLOW = 60_000;
const SKETCH = "testing.testcasesketch.owner-tests-test-show-owner";
const SCHEMA = "data-model.objectschema.owner";

let root: string;
let project: FakeProject;
/** Whether extraction reads sources from disk (it() calls are read there), in place of the project's own. */
let readsDisk = false;

const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf-8" }).trim();
const analyzer = {
  name: "cbm",
  detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
  extract: async (_root: string, options: any) => collectExtraction(fakeGraph(project), CONFIG, "cbm", { ...options, ...(readsDisk ? { sourceRoot: root } : {}) }),
  withCodeGraph: async (_root: string, ask: (graph: CardGraph) => Promise<unknown>) => ask(fakeGraph(project)),
} as unknown as AnalyzerBackend;
const deps = { getAnalyzer: async () => analyzer, discover: async () => ({ found: [], selected: "cbm" }), isAlive: () => true } as unknown as CodebaseToolDeps;

function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}
const run = async (args: Record<string, unknown> = {}) => (clearModelCache(), ok(await createCodebaseExtractHandler(deps)({ rootPath: root, detail: "full", confirm: true, since: "base", ...args } as any)));

const code = async (file: string, text: string) => {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), text);
};
const node = (name: string) => project.nodes.find((n) => n.name === name)! as any;
/** Writes each file as its symbols' sources, commits and indexes: a build's next commit. */
async function commitCode(message = "next", also: Record<string, string> = {}): Promise<void> {
  for (const f of new Set([...FILES, ...project.nodes.map((n) => n.file_path).filter(Boolean)])) {
    const held = project.nodes.filter((n) => n.file_path === f);
    if (held.length) await code(f, `// ${f}\n${held.map((n) => (n as any).source).join("\n")}\n`);
    else await rm(join(root, f), { force: true });
  }
  for (const [f, text] of Object.entries(also)) await code(f, text);
  git("add", "-A");
  git("commit", "-qm", message, "--allow-empty");
  await writeIndexMeta({ git_head: git("rev-parse", "HEAD"), timestamp: new Date(Date.now() + 1000).toISOString(), node_count: 9, edge_count: 2 } as any, root, "cbm");
}
const cardOf = (answer: any, symbol: string) => answer.undecided.items.flatMap((c: any) => [c, ...(c.members ?? [])]).find((c: any) => c.symbol === symbol);
const manager = async () => (clearModelCache(), new StagingAreaManager(root, await Model.load(root)));
const activeName = async () => (await (await manager()).getActive())?.name ?? null;
const changesets = async () => (await (await manager()).list()).map((c) => c.name).sort();
const stagedIds = async (name: string) => ((await (await manager()).load(name))!.changes as any[]).map((c) => c.elementId);
const record = async (id: string) => JSON.parse(await readFile(join(root, ".dr", "analyzers", "extract", `${id}.json`), "utf-8"));

async function plan(name = "the-plan"): Promise<string> {
  const made = ok(await changesetCreateHandler({ name, rootPath: root } as any));
  ok(await modelAddHandler({ layer: "application", type: "applicationcomponent", name: "Planned Helpers", attributes: { type: "internal" }, rootPath: root } as any));
  return made.id;
}

const ENTITY = { card: "Owner", as: "data-model.objectschema", reason: "an entity" };
const TEST = { card: "OwnerTests.testShowOwner", as: "testing.testcasesketch", attributes: { status: "draft" }, reason: "a test" };
const NONE = { card: "Helpers.format", as: "none", reason: "a utility" };
const DECIDED = [ENTITY, TEST, NONE];

beforeEach(async () => {
  clearModelCache();
  root = await realpath(await mkdtemp(join(tmpdir(), "dr-carry-")));
  project = springProject();
  readsDisk = false;
  git("init", "-q", "-b", "main");
  await writeFile(join(root, ".gitignore"), ".dr/\n");
  await Model.init(root, { name: "Carry Test Model", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, root);
  git("add", "-A");
  git("commit", "-qm", "base");
  git("tag", "base");
  await commitCode("code");
});

afterEach(async () => {
  clearModelCache();
  await rm(root, { recursive: true, force: true });
});

describe("the active plan and empty runs (#2472, #2284)", () => {
  it("leaves the plan active and makes no changeset for a run that stages nothing, with intent too", async () => {
    await plan();
    const first = await run({ intent: "check the build" });
    expect(first.changeset).toBeNull();
    expect(first.stillActive.name).toBe("the-plan");
    expect(first.next[0]).toContain("'the-plan' is still active");
    expect(await changesets()).toEqual(["the-plan"]);
    expect((await readdir(join(root, "documentation-robotics", "changesets"))).filter((f) => f.startsWith("changeset-"))).toHaveLength(1);

    const decided = await run({ decide: DECIDED });
    expect(decided.changeset).toMatchObject({ created: true, active: false, purpose: "verification" });
    expect(await activeName()).toBe("the-plan");
  }, SLOW);

  it("makes no verification changeset active when nothing was, and a reconcile active only then", async () => {
    expect((await run({ decide: [ENTITY] })).changeset.active).toBe(false);
    expect(await activeName()).toBeNull();
    const reconcile = await run({ changeset: "catch-up", purpose: "reconcile", decide: [ENTITY] });
    expect(reconcile.changeset.active).toBe(true);
    expect(await activeName()).toBe("catch-up");
  }, SLOW);

  it("compares with the plan an active as-built record verifies, not with the record", async () => {
    await plan();
    const first = await run({ decide: [ENTITY] });
    ok(await changesetActivateHandler({ changeset: first.changeset.id, rootPath: root } as any));
    const again = await run({ decide: [NONE] });
    expect(again.changeset).toMatchObject({ id: first.changeset.id, active: true });
    expect(again.plan.name).toBe("the-plan");
  }, SLOW);

  it("names the plan in a record whose waiting run knew none (#2667)", async () => {
    expect((await run()).purposeNote).toContain("found no staged plan");
    const id = await plan();
    const named = await run({ plan: "the-plan" });
    expect(named.purposeNote).toContain("the-plan");
    const decided = await run({ plan: "the-plan", decide: [ENTITY] });
    expect((await (await manager()).load(decided.changeset.id))!.verifies).toBe(id);
  }, SLOW);

  it("gives a staged record that found no plan the one named later (#2667)", async () => {
    const first = await run({ decide: [ENTITY] });
    expect((await (await manager()).load(first.changeset.id))!.verifies).toBeUndefined();
    const id = await plan();
    const again = await run();
    expect(again.changeset.id).toBe(first.changeset.id);
    expect((await (await manager()).load(first.changeset.id))!.verifies).toBe(id);
  }, SLOW);
});

describe("an as-built record whose name a second changeset shares (#2738)", () => {
  it("goes on by id when the call names no changeset, instead of being refused", async () => {
    const planId = await plan();
    const first = await run({ decide: [ENTITY] });
    const { id: twinId } = ok(await changesetCreateHandler({ name: "twin-tmp", rootPath: root } as any));
    const metadata = join(root, "documentation-robotics", "changesets", twinId, "metadata.yaml");
    await writeFile(metadata, (await readFile(metadata, "utf-8")).replaceAll("twin-tmp", first.changeset.name));
    ok(await changesetActivateHandler({ changeset: planId, rootPath: root } as any));

    for (const args of [{}, { decide: [NONE] }]) {
      const answer = await run(args);
      expect(answer.changeset.id).toBe(first.changeset.id);
      expect(answer.changesetChosen).toContain(`'${first.changeset.name}'`);
    }
  }, SLOW);
});

describe("decisions through later runs (#2454)", () => {
  it("go on into the same as-built changeset after a commit, without being sent again", async () => {
    await plan();
    const first = await run({ decide: DECIDED });
    // The symbols move and one is reformatted: no change to any of them.
    for (const n of project.nodes as any[]) (n.start_line += 40), (n.end_line += 40);
    node("Owner").source = "@Entity\n\n    public class Owner extends Person {\n    }";
    await commitCode();
    const again = await run();
    // The same record, named for the range as it is now read (#2774).
    expect(again.changeset).toMatchObject({ id: first.changeset.id, created: false, renamedFrom: first.changeset.name });
    expect(again.changeset.name).not.toBe(first.changeset.name);
    expect(again.changesetChosen).toContain(again.changeset.name);
    expect(again.carried).toBeUndefined();
    for (const s of ["Owner", "OwnerTests.testShowOwner", "Helpers.format"]) expect(cardOf(again, s)).toBeUndefined();
    expect(cardOf(again, "OwnerService")).toBeDefined();
    expect(await stagedIds(first.changeset.id)).toEqual(expect.arrayContaining([SCHEMA, SKETCH]));
    expect((await record(first.changeset.id)).gitHead).toBe(git("rev-parse", "HEAD"));
  }, SLOW);

  it("ask again about a card whose code changed, past the lines a card shows, until it is decided", async () => {
    await plan();
    const long = (last: string) => `@Entity\npublic class Owner extends Person {\n${Array.from({ length: 200 }, (_, i) => `  int f${i};`).join("\n")}\n  ${last}\n}`;
    node("Owner").source = long("int a;");
    await commitCode();
    const first = await run({ decide: DECIDED });
    node("Owner").source = long("int b;");
    node("format").source = "static String format(String s) {\n  return s;\n}";
    await commitCode();
    const again = await run();
    expect(again.carried.checkAgain.total).toBe(2);
    expect(again.undecided.items.slice(0, 2).map((c: any) => [c.symbol, c.checkAgain.decided]).sort()).toEqual([["Helpers.format", "none"], ["Owner", SCHEMA]]);
    // The element stays staged, and a further run or page still asks.
    expect(await stagedIds(first.changeset.id)).toContain(SCHEMA);
    expect((await run()).carried.checkAgain.total).toBe(2);
    expect(cardOf(await run({ view: {} }), "Owner").checkAgain.decided).toBe(SCHEMA);

    // Decided the same: the element is kept. Decided as something else: it is staged.
    // One that can't be staged leaves the "none" a check-again card, in a view too.
    await run({ decide: [{ card: "Helpers.format", as: "security.threat", reason: "a threat" }] });
    expect(cardOf(await run({ since: undefined, view: {} }), "Helpers.format").checkAgain.decided).toBe("none");
    const same = await run({ decide: [ENTITY, { card: "Helpers.format", as: "application.applicationfunction", reason: "a function now" }] });
    expect(same.carried?.checkAgain).toBeUndefined();
    expect(same.decide.counts).toEqual({ applied: 2 });
    expect(await stagedIds(first.changeset.id)).toEqual(expect.arrayContaining([SCHEMA, "application.applicationfunction.helpers-format"]));
    const settled = await run();
    expect(settled.carried).toBeUndefined();
    expect(cardOf(settled, "Owner")).toBeUndefined();
    expect(cardOf(settled, "Helpers.format")).toBeUndefined();
  }, SLOW);

  it("replace the staged element when a check-again card is decided as something else", async () => {
    const first = await run({ decide: [ENTITY] });
    node("Owner").source += "\n// more";
    await commitCode();
    await run();
    const none = await run({ decide: [{ card: "Owner", as: "none", reason: "no longer one" }] });
    expect(none.carried.replaced.items).toMatchObject([{ id: SCHEMA, by: "none" }]);
    expect(await stagedIds(first.changeset.id)).not.toContain(SCHEMA);
    expect(cardOf(await run(), "Owner")).toBeUndefined();
  }, SLOW);

  it("reject answers a check-again card, and it stays answered", async () => {
    await run({ decide: DECIDED });
    node("format").source += "\n// more";
    await commitCode();
    const card = cardOf(await run(), "Helpers.format");
    expect(card.checkAgain.decided).toBe("none");
    await run({ since: undefined, reject: [{ card: card.cardId, reason: "still a utility" }] });
    expect(cardOf(await run(), "Helpers.format")).toBeUndefined();
  }, SLOW);

  it("a cleared rejection is an open card, not a check-again one", async () => {
    await run({ decide: DECIDED });
    node("format").source += "\n// more";
    await commitCode();
    await run({ since: undefined, clearRejected: true });
    const card = cardOf(await run(), "Helpers.format");
    expect(card).toBeDefined();
    expect(card.checkAgain).toBeUndefined();
  }, SLOW);

  it("asks about a model_add element whose code changed too", async () => {
    const first = await run({ decide: [ENTITY] });
    ok(await changesetActivateHandler({ changeset: first.changeset.id, rootPath: root } as any));
    ok(await modelAddHandler({ layer: "application", type: "applicationservice", name: "Owner Service", attributes: { serviceType: "synchronous" }, sourceFile: SERVICE_FILE, sourceSymbol: "OwnerService", sourceProvenance: "extracted", rootPath: root } as any));
    await run();
    node("OwnerService").source = "@Service\npublic class OwnerService {\n  void audit() {}\n}";
    await commitCode();
    expect(cardOf(await run(), "OwnerService").checkAgain.decided).toBe("application.applicationservice.owner-service");
  }, SLOW);

  it("offer a new card, and never apply a decision to it", async () => {
    await run({ decide: [{ where: { files: HELPERS_FILE }, as: "none", reason: "utilities" }] });
    project.nodes.push({ ...node("format"), name: "trim", qualified_name: node("format").qualified_name.replace("format", "trim"), source: "static String trim(String s) {\n  return s.trim();\n}" });
    await commitCode();
    const again = await run();
    expect(cardOf(again, "Helpers.trim")).toBeDefined();
    expect(cardOf(again, "Helpers.format")).toBeUndefined();
  }, SLOW);

  it("list a decision kept without its code's hash once, and compare from then on", async () => {
    const first = await run({ decide: [ENTITY] });
    const file = join(root, ".dr", "analyzers", "extract", `${first.changeset.id}.json`);
    const stored = JSON.parse(await readFile(file, "utf-8"));
    for (const s of stored.staged) delete s.code;
    await writeFile(file, JSON.stringify(stored));
    node("Owner").source += "\n// one";
    await commitCode();
    const again = await run();
    expect(again.carried.cantTell.items).toMatchObject([{ symbol: "Owner", decided: SCHEMA }]);
    expect((await run()).carried).toBeUndefined();
    node("Owner").source += "\n// two";
    await commitCode();
    expect(cardOf(await run(), "Owner").checkAgain.decided).toBe(SCHEMA);
  }, SLOW);

  it("a run that leaves such a decision unread keeps the commit it stands for", async () => {
    const first = await run({ decide: [ENTITY, NONE] });
    const file = join(root, ".dr", "analyzers", "extract", `${first.changeset.id}.json`);
    const stored = JSON.parse(await readFile(file, "utf-8"));
    for (const s of stored.staged) delete s.code;
    await writeFile(file, JSON.stringify(stored));
    const decisions = readDecisionsText(root);
    const { text, file: decisionsFile } = await decisions;
    const parsed = JSON.parse(text!);
    for (const d of Object.values<any>(parsed.notElements)) delete d.code;
    await writeFile(decisionsFile, JSON.stringify(parsed));
    for (const n of ["Owner", "format"]) node(n).source += "\n// changed";
    await commitCode();
    await run({ changeset: first.changeset.name, files: [SERVICE_FILE] });
    const again = await run();
    expect(again.carried.cantTell.items.map((c: any) => c.symbol).sort()).toEqual(["Helpers.format", "Owner"]);
  }, SLOW);
});

describe("a new decision on a check-again card", () => {
  const SERVICE = { card: "OwnerService", as: "application.applicationservice", attributes: { serviceType: "synchronous" }, reason: "a service" };
  const OWNER_SERVICE = "application.applicationservice.owner-service";
  /** Decides, then changes one symbol's code and runs, so its card is check again. */
  const changedSince = async (symbol: string, decide: object[]) => {
    const first = await run({ decide });
    node(symbol).source += "\n// more";
    await commitCode();
    await run();
    return first.changeset.id as string;
  };

  it("that can't be staged leaves the element, and says what it lacks", async () => {
    const id = await changedSince("Owner", [ENTITY]);
    for (const [item, status, says] of [
      [{ card: "Owner", as: "testing.testcasesketch", attributes: { status: "nonsense" }, reason: "a test" }, "invalid-attributes", "nonsense"],
      [{ card: "Owner", as: "security.threat", reason: "a threat" }, "needs-attributes", "likelihood"],
    ] as const) {
      const answer = await run({ decide: [item] });
      expect(answer.carried.replaced).toBeUndefined();
      expect(answer.carried.checkAgain.total).toBe(1);
      expect(answer.decide.attention[0].status).toBe(status);
      expect(cardOf(answer, "Owner").reason).toContain("was not taken");
      expect(cardOf(answer, "Owner").reason).toContain(says);
      expect(await stagedIds(id)).toContain(SCHEMA);
      expect((await record(id)).staged.map((s: any) => s.id)).toContain(SCHEMA);
    }
    const taken = await run({ decide: [{ card: "Owner", as: "application.applicationcomponent", attributes: { type: "internal" }, reason: "a component" }, NONE] });
    expect(taken.carried.replaced.items).toMatchObject([{ id: SCHEMA, by: "application.applicationcomponent" }]);
    expect(await stagedIds(id)).not.toContain(SCHEMA);
  }, SLOW);

  it("of the same type takes the attributes it sends, or says why it can't", async () => {
    const id = await changedSince("testShowOwner", [DECIDED[1]]);
    const status = async () => ((await (await manager()).load(id))!.changes as any[]).find((c) => c.elementId === SKETCH).after.attributes.status;
    const bad = await run({ decide: [{ ...DECIDED[1], attributes: { status: "nonsense" } }] });
    expect(bad.decide.attention[0].status).toBe("invalid-attributes");
    expect(bad.carried.checkAgain.total).toBe(1);
    expect(await status()).toBe("draft");
    const good = await run({ decide: [{ ...DECIDED[1], attributes: { status: "approved" } }] });
    expect(good.decide.counts).toEqual({ applied: 1 });
    expect(good.carried?.checkAgain).toBeUndefined();
    expect(await status()).toBe("approved");
    expect((await record(id)).staged.find((s: any) => s.id === SKETCH).attributes.status).toBe("approved");
  }, SLOW);

  /** An element staged for two symbols, both changed since. */
  const shared = async () => {
    const first = await run({ decide: [SERVICE] });
    await run({ decide: [{ card: "Helpers", as: "application.applicationservice", element: OWNER_SERVICE, reason: "part of it" }] });
    for (const n of ["OwnerService", "Helpers"]) node(n).source += "\n// more";
    await commitCode();
    await run();
    return first.changeset.id as string;
  };
  const PET = "application.applicationservice.pet-service";
  const locationsOf = async (id: string, element: string) => ((await (await manager()).load(id))!.changes as any[]).find((c) => c.elementId === element).after.source_reference.locations.map((l: any) => l.symbol);

  it("that renames an element of two symbols keeps the other one's card", async () => {
    const id = await shared();
    const renamed = await run({ decide: [{ ...SERVICE, name: "Pet Service" }] });
    expect(cardOf(renamed, "Helpers").checkAgain.decided).toBe(PET);
    expect(cardOf(await run(), "Helpers").checkAgain.decided).toBe(PET);
    expect((await record(id)).staged.map((s: any) => s.id)).toEqual([PET, PET]);
  }, SLOW);

  it("that renames an element of two symbols takes the other's decision too", async () => {
    const id = await shared();
    const answer = await run({ decide: [{ ...SERVICE, name: "Pet Service" }, { card: "Helpers", as: "none", reason: "no" }] });
    expect(answer.decide.counts).toEqual({ applied: 2 });
    expect(await locationsOf(id, PET)).toEqual(["OwnerService"]);
    expect(cardOf(await run(), "Helpers")).toBeUndefined();
  }, SLOW);

  it("is refused for its own attributes only, not for another card's of the same element", async () => {
    await shared();
    const answer = await run({
      decide: [
        { ...SERVICE, name: "Pet Service" },
        { card: "Helpers", as: "application.applicationservice", element: OWNER_SERVICE, attributes: { serviceType: "nonsense" }, reason: "part of it" },
      ],
    });
    expect(answer.decide.counts).toEqual({ applied: 1, "invalid-attributes": 1 });
    expect(cardOf(answer, "Helpers").checkAgain.decided).toBe(PET);
  }, SLOW);

  it("takes a name that gives the same id", async () => {
    const id = await changedSince("OwnerService", [SERVICE]);
    await run({ decide: [{ ...SERVICE, name: "Owner Service" }] });
    expect(((await (await manager()).load(id))!.changes as any[]).find((c) => c.elementId === OWNER_SERVICE).after.name).toBe("Owner Service");
    expect((await record(id)).staged[0].name).toBe("Owner Service");
  }, SLOW);

  it("that makes nothing, as another element names the symbol, leaves the element", async () => {
    const first = await run({ decide: [ENTITY, { ...ENTITY, card: "Helpers" }] });
    const schemas = (await stagedIds(first.changeset.id)).sort();
    ok(await changesetActivateHandler({ changeset: first.changeset.id, rootPath: root } as any));
    ok(await modelAddHandler({ layer: "application", type: "applicationservice", name: "Owners", attributes: { serviceType: "synchronous" }, sourceFile: OWNER_FILE, sourceSymbol: "Owner", sourceProvenance: "manual", rootPath: root } as any));
    ok(await modelUpdateHandler({ id: "application.applicationservice.owners", addSourceLocation: { file: HELPERS_FILE, symbol: "Helpers" }, rootPath: root } as any));
    for (const n of ["Owner", "Helpers"]) node(n).source += "\n// more";
    await commitCode();
    await run();
    const answer = await run({ decide: ["Owner", "Helpers"].map((card) => ({ card, as: "application.applicationcomponent", attributes: { type: "internal" }, reason: "a component" })) });
    expect(answer.carried.replaced).toBeUndefined();
    for (const symbol of ["Owner", "Helpers"]) expect(cardOf(answer, symbol).reason).toContain("application.applicationservice.owners names this symbol too");
    expect(await stagedIds(first.changeset.id)).toEqual(expect.arrayContaining(schemas));
  }, SLOW);

  it("names the links that went with the element it replaces", async () => {
    const first = await run({ decide: [ENTITY, SERVICE] });
    ok(await changesetActivateHandler({ changeset: first.changeset.id, rootPath: root } as any));
    ok(await relationshipAddHandler({ source: OWNER_SERVICE, predicate: "accesses", target: SCHEMA, rootPath: root } as any));
    node("OwnerService").source += "\n// more";
    await commitCode();
    await run();
    const answer = await run({ decide: [{ card: "OwnerService", as: "application.applicationcomponent", attributes: { type: "internal" }, reason: "a component" }] });
    expect(answer.carried.replaced.items).toMatchObject([{ id: OWNER_SERVICE, links: [`${OWNER_SERVICE}::accesses::${SCHEMA}`] }]);
    expect(answer.carried.replaced.note).toContain("relationship_add");
  }, SLOW);

  it("of the same type under another name renames the element, links included", async () => {
    const id = await changedSince("Owner", [ENTITY]);
    const answer = await run({ decide: [{ ...ENTITY, name: "Pet Owner" }] });
    expect(answer.carried.renamed.items).toMatchObject([{ from: { id: SCHEMA }, to: { id: "data-model.objectschema.pet-owner" } }]);
    expect(await stagedIds(id)).toContain("data-model.objectschema.pet-owner");
    expect(await stagedIds(id)).not.toContain(SCHEMA);
    expect((await run()).carried).toBeUndefined();
  }, SLOW);

  it("goes with a reject and a new decision of the same call", async () => {
    const id = await changedSince("Owner", [ENTITY]);
    await run({ decide: [{ ...ENTITY, as: "none" }, SERVICE], reject: [{ card: "Helpers.format", reason: "a utility" }] });
    expect((await stagedIds(id)).filter((e) => !e.includes("::"))).toEqual([OWNER_SERVICE]);
    const after = await run();
    for (const s of ["Owner", "OwnerService", "Helpers.format"]) expect(cardOf(after, s)).toBeUndefined();
  }, SLOW);

  it("by the element's id stays answered too", async () => {
    await changedSince("Owner", [ENTITY]);
    await run({ since: undefined, reject: [{ card: SCHEMA, reason: "not one" }] });
    expect(cardOf(await run(), "Owner")).toBeUndefined();
  }, SLOW);

  it("is the agent's to send: a kept rule that says otherwise is only named on the card", async () => {
    const first = await run({ decide: DECIDED });
    await writeFile(
      join(root, "documentation-robotics", "extraction-rules.yaml"),
      "version: 1\nrules:\n  - name: fns\n    where:\n      files: src/util/**\n      label: Method\n    as: application.applicationfunction\n    reason: utilities are functions\n" +
        "  - name: owners\n    where:\n      files: '**/Owner.java'\n    as: none\n    reason: not ours\n"
    );
    for (const n of ["format", "Owner"]) node(n).source += "\n// more";
    await commitCode();
    const answer = await run();
    expect(cardOf(answer, "Helpers.format").checkAgain).toMatchObject({ decided: "none", keptRule: "fns (application.applicationfunction)" });
    expect(cardOf(answer, "Owner").checkAgain).toMatchObject({ decided: SCHEMA, keptRule: "owners (none)" });
    expect(await stagedIds(first.changeset.id)).toContain(SCHEMA);
    expect((await stagedIds(first.changeset.id)).join()).not.toContain("applicationfunction");
    expect(JSON.parse((await readDecisionsText(root)).text!).notElements[`${HELPERS_FILE}#Helpers.format`].reason).toBe("a utility");
  }, SLOW);
});

/** Renames a symbol in the fake project, its source with it. */
function rename(from: string, to: string, body?: string): void {
  const n = node(from);
  n.qualified_name = n.qualified_name.replace(from, to);
  n.source = (body ?? n.source).replaceAll(from, to);
  n.name = to;
}

describe("staged items whose symbol is gone or renamed (#2454)", () => {
  it("drops an element whose file is still there with nothing in it", async () => {
    const first = await run({ decide: [ENTITY] });
    project.nodes = project.nodes.filter((n) => n.name !== "Owner");
    project.edges = [];
    await commitCode();
    await code(OWNER_FILE, "// nothing here any more\n");
    git("add", "-A");
    git("commit", "-qm", "emptied");
    await writeIndexMeta({ git_head: git("rev-parse", "HEAD"), timestamp: new Date(Date.now() + 1000).toISOString(), node_count: 9, edge_count: 2 } as any, root, "cbm");
    expect((await run()).carried.dropped.items).toMatchObject([{ id: SCHEMA }]);
    expect(await stagedIds(first.changeset.id)).not.toContain(SCHEMA);
  }, SLOW);

  it("lists an added element that names no code to check, not to delete", async () => {
    const first = await run({ decide: [ENTITY] });
    ok(await changesetActivateHandler({ changeset: first.changeset.id, rootPath: root } as any));
    ok(await modelAddHandler({ layer: "application", type: "applicationservice", name: "Hidden", attributes: { serviceType: "synchronous" }, sourceFile: SERVICE_FILE, sourceSymbol: "HIDDEN_CONST", sourceProvenance: "extracted", rootPath: root } as any));
    const answer = await run();
    expect(answer.candidateDeletes?.total ?? 0).toBe(0);
    expect(answer.carried.toCheck.items).toMatchObject([{ id: "application.applicationservice.hidden", why: expect.stringContaining("changeset_unstage") }]);
  }, SLOW);

  it("lists what is past the first 20 by its list", async () => {
    const fns = Array.from({ length: 25 }, (_, i) => ({ ...node("format"), name: `fn${i}`, qualified_name: node("format").qualified_name.replace("format", `fn${i}`), source: `static int fn${i}() {\n  return ${i};\n}` }));
    project.nodes.push(...fns);
    await commitCode();
    await run({ decide: fns.map((f) => ({ card: `Helpers.${f.name}`, as: "application.applicationfunction", reason: "a function" })) });
    project.nodes = project.nodes.filter((n) => !/^fn\d/.test(n.name));
    await commitCode();
    const answer = await run();
    expect(answer.carried.dropped.total).toBe(25);
    expect(answer.carried.dropped.items).toHaveLength(20);
    expect(answer.carried.more).toContain('list: "carried"');
    const listed = await run({ since: undefined, list: "carried" });
    expect(listed.total).toBe(25);
    expect(listed.items[24]).toMatchObject({ what: "dropped" });
  }, SLOW);

  it("does not read a run's own unstaging, cut off before its record, as the agent's decision", async () => {
    const first = await run({ decide: [ENTITY] });
    const file = join(root, ".dr", "analyzers", "extract", `${first.changeset.id}.json`);
    ok(await changesetUnstageHandler({ changesetId: first.changeset.id, elementId: SCHEMA, rootPath: root } as any));
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf-8")), leaving: [SCHEMA] }));
    expect(cardOf(await run(), "Owner")).toBeDefined();
    expect((await record(first.changeset.id)).leaving).toBeUndefined();
  }, SLOW);

  it("leaves the record as it was when the changeset can't be written", async () => {
    const first = await run({ decide: [ENTITY, NONE] });
    node("Owner").source += "\n// more";
    await commitCode();
    await run();
    const before = await record(first.changeset.id);
    const stage = spyOn(StagingAreaManager.prototype, "stageMany").mockImplementationOnce(async () => {
      throw new Error("disk full");
    });
    await expect(run({ decide: [{ ...ENTITY, as: "none" }] })).rejects.toThrow("disk full");
    stage.mockRestore();
    expect(await record(first.changeset.id)).toEqual(before);
    expect(cardOf(await run(), "Owner").checkAgain.decided).toBe(SCHEMA);
  }, SLOW);

  it("leaves a followed rename in the record when the write fails after the changeset was saved", async () => {
    const first = await run({ decide: DECIDED });
    rename("testShowOwner", "testShowsOwner");
    await commitCode();
    const stageMany = StagingAreaManager.prototype.stageMany;
    const stage = spyOn(StagingAreaManager.prototype, "stageMany").mockImplementationOnce(async function (this: StagingAreaManager, ...args: any[]) {
      await (stageMany as any).apply(this, args);
      throw new Error("after the save");
    });
    await expect(run()).rejects.toThrow("after the save");
    stage.mockRestore();
    await run();
    expect((await record(first.changeset.id)).staged.map((s: any) => s.symbol)).toContain("OwnerTests.testShowsOwner");
    expect(Object.keys(JSON.parse((await readDecisionsText(root)).text!).notElements).join(" ")).not.toContain("testShowOwner");
  }, SLOW);

  it("says nothing of a decision record that is still there", async () => {
    const file = "docs/adr/0001-use-x.md";
    const first = await run({ decide: DECIDED });
    ok(await changesetActivateHandler({ changeset: first.changeset.id, rootPath: root } as any));
    for (const [id, text] of [["", "# Use X\n\n## Status\nAccepted\n"], ["ADR-0001", "# ADR-0001: Use X\n\n## Status\nAccepted\n"]]) {
      (project as any).adrs = [{ qualified_name: "p.docs.adr.0001-use-x", file_path: file, adr_id: id, title: "Use X", status: "accepted" }];
      await commitCode("adr", { [file]: text });
      await run();
      const card = (await record(first.changeset.id)).cards.find((c: any) => c.kind === "decision-record");
      ok(await modelAddHandler({ layer: "motivation", type: "principle", name: `Use X ${id}`, attributes: { category: "architecture" }, sourceFile: file, sourceSymbol: card.symbol, sourceProvenance: "extracted", rootPath: root } as any));
      expect((await run()).carried?.toCheck).toBeUndefined();
      ok(await changesetUnstageHandler({ changesetId: first.changeset.id, elementId: `motivation.principle.use-x${id ? `-${id.toLowerCase()}` : ""}`, rootPath: root } as any));
    }
  }, SLOW);

  it("a followed rename is kept when the run is cut off before its record", async () => {
    const first = await run({ decide: DECIDED });
    rename("testShowOwner", "testShowsOwner");
    await commitCode();
    const stageMany = StagingAreaManager.prototype.stageMany;
    let cut: any;
    const stage = spyOn(StagingAreaManager.prototype, "stageMany").mockImplementationOnce(async function (this: StagingAreaManager, ...args: any[]) {
      const rebased = await (stageMany as any).apply(this, args);
      cut = await record(first.changeset.id);
      return rebased;
    });
    await run();
    stage.mockRestore();
    await writeFile(join(root, ".dr", "analyzers", "extract", `${first.changeset.id}.json`), JSON.stringify(cut));
    node("testShowsOwner").source += "\n// more";
    await commitCode();
    expect(cardOf(await run(), "OwnerTests.testShowsOwner").checkAgain.decided).toBe("testing.testcasesketch.owner-tests-test-shows-owner");
  }, SLOW);

  it("a view says so when the agent unstaged a check-again card's element", async () => {
    const first = await run({ decide: [ENTITY] });
    node("Owner").source += "\n// more";
    await commitCode();
    await run();
    ok(await changesetUnstageHandler({ changesetId: first.changeset.id, elementId: SCHEMA, rootPath: root } as any));
    const card = cardOf(await run({ since: undefined, view: {} }), "Owner");
    expect(card.checkAgain).toBeUndefined();
    expect(card.reason).toContain("you unstaged it");
    expect(cardOf(await run(), "Owner")).toBeUndefined();
  }, SLOW);

  it("a renamed test's sketch follows the test", async () => {
    const first = await run({ decide: DECIDED });
    rename("testShowOwner", "testShowsOwner");
    await commitCode();
    const again = await run();
    expect(again.carried.renamed.items).toMatchObject([{ from: { id: SKETCH }, to: { symbol: "OwnerTests.testShowsOwner" } }]);
    const ids = await stagedIds(first.changeset.id);
    expect(ids).toContain("testing.testcasesketch.owner-tests-test-shows-owner");
    expect(ids).not.toContain(SKETCH);
    expect(cardOf(again, "OwnerTests.testShowsOwner")).toBeUndefined();
    expect((await run()).carried).toBeUndefined();
  }, SLOW);

  it("follows a TypeScript test through a new title and a new describe", async () => {
    const file = "tests/plan.test.ts";
    const text = (suite: string, title: string) => `describe("${suite}", () => {\n  it("${title}", () => {\n    expect(plan(1)).toBe(2);\n  });\n});\n`;
    readsDisk = true;
    (project as any).modules = [{ file, qualified_name: "p.tests.plan", is_test: true }];
    await code(file, text("plan", "adds one"));
    await commitCode();
    const cards = await run();
    const card = cards.undecided.items.flatMap((c: any) => [c, ...(c.members ?? [])]).find((c: any) => c.file === file && c.label === "TestCase");
    const first = await run({ decide: [{ card: card.cardId, as: "testing.testcasesketch", attributes: { status: "automated" }, reason: "a test" }] });
    for (const [suite, title] of [["plan", "adds a step"], ["planning", "adds a step"]]) {
      await code(file, text(suite, title));
      await commitCode();
      const again = await run();
      expect(again.carried.renamed.items.map((r: any) => r.to.symbol)).toEqual([expect.stringContaining(title)]);
      expect(again.carried.dropped).toBeUndefined();
      const adds = ((await (await manager()).load(first.changeset.id))!.changes as any[]).filter((c) => c.type === "add");
      expect(adds).toHaveLength(1);
      expect(JSON.stringify(adds[0].after)).toContain(suite);
    }
  }, SLOW);

  it("a test renamed and edited is dropped, and its code is a new card", async () => {
    const first = await run({ decide: DECIDED });
    rename("testShowOwner", "testListsOwners", "@Test\nvoid testShowOwner() {\n  list();\n}");
    await commitCode();
    const again = await run();
    expect(again.carried.dropped.items).toMatchObject([{ id: SKETCH }]);
    expect(await stagedIds(first.changeset.id)).not.toContain(SKETCH);
    expect(cardOf(again, "OwnerTests.testListsOwners")).toBeDefined();
  }, SLOW);

  it("follows neither of two new tests with the same body", async () => {
    const first = await run({ decide: DECIDED });
    rename("testShowOwner", "testOne");
    project.nodes.push({ ...node("testOne"), name: "testTwo", qualified_name: node("testOne").qualified_name.replace("testOne", "testTwo"), source: node("testOne").source.replace("testOne", "testTwo") });
    await commitCode();
    const again = await run();
    expect(again.carried.renamed).toBeUndefined();
    expect(await stagedIds(first.changeset.id)).not.toContain(SKETCH);
    expect(cardOf(again, "OwnerTests.testOne")).toBeDefined();
    expect(cardOf(again, "OwnerTests.testTwo")).toBeDefined();
  }, SLOW);

  it("keeps an element whose file .cbmignore now leaves out of the index", async () => {
    const first = await run({ decide: DECIDED });
    project.nodes = project.nodes.filter((n) => n !== node("Owner"));
    const file = (await record(first.changeset.id)).staged.find((s: any) => s.id === SCHEMA).file;
    await writeFile(join(root, ".cbmignore"), `${file}\n`);
    await commitCode("next", { [file]: "// nothing by that name\n" });
    const again = await run();
    expect(again.carried?.dropped).toBeUndefined();
    expect(await stagedIds(first.changeset.id)).toContain(SCHEMA);
  }, SLOW);

  it("drops an element whose file is deleted, and offers the symbol again when it comes back", async () => {
    const first = await run({ decide: DECIDED });
    const owner = node("Owner");
    project.nodes = project.nodes.filter((n) => n !== owner);
    project.edges = project.edges.filter((e) => e.to !== owner.qualified_name);
    await commitCode();
    const gone = await run();
    expect(gone.carried.dropped.items).toMatchObject([{ id: SCHEMA }]);
    expect(await stagedIds(first.changeset.id)).not.toContain(SCHEMA);
    project.nodes.push(owner);
    await commitCode();
    expect(cardOf(await run(), "Owner")).toBeDefined();
  }, SLOW);

  it("lists, and keeps, one the file still names or the agent added by hand", async () => {
    const first = await run({ decide: [ENTITY] });
    ok(await changesetActivateHandler({ changeset: first.changeset.id, rootPath: root } as any));
    ok(await modelAddHandler({ layer: "application", type: "applicationservice", name: "Owner Service", attributes: { serviceType: "synchronous" }, sourceFile: SERVICE_FILE, sourceSymbol: "OwnerService", sourceProvenance: "extracted", rootPath: root } as any));
    await run();
    project.nodes = project.nodes.filter((n) => n.name !== "Owner" && n.name !== "OwnerService");
    project.nodes.push({ ...node("Helpers"), name: "Pet", qualified_name: "t.Pet", file_path: OWNER_FILE, source: "// was Owner\nclass Pet {}" }, { ...node("Helpers"), name: "Vet", qualified_name: "t.Vet", file_path: SERVICE_FILE, source: "class Vet {}" });
    project.edges = [];
    await commitCode();
    const again = await run();
    expect(again.carried.toCheck.items.map((c: any) => c.id).sort()).toEqual(["application.applicationservice.owner-service", SCHEMA]);
    expect(await stagedIds(first.changeset.id)).toEqual(expect.arrayContaining([SCHEMA, "application.applicationservice.owner-service"]));
  }, SLOW);

  it("a decision, a preview and a run narrowed to some layers drop nothing", async () => {
    const first = await run({ decide: DECIDED });
    project.nodes = project.nodes.filter((n) => n.name !== "testShowOwner");
    project.nodes.push({ ...node("Helpers"), name: "Other", qualified_name: "t.Other", file_path: TEST_FILE, source: "class Other {}" });
    await commitCode();
    expect((await run({ preview: true })).carried.dropped.items).toMatchObject([{ id: SKETCH }]);
    expect(await stagedIds(first.changeset.id)).toContain(SKETCH);
    await run({ changeset: first.changeset.name, layers: ["data-model"] });
    expect(await stagedIds(first.changeset.id)).toContain(SKETCH);
    expect((await run()).carried.dropped.total).toBe(1);
  }, SLOW);

  it("an element the agent unstaged is not staged again", async () => {
    const first = await run({ decide: DECIDED });
    ok(await changesetUnstageHandler({ changesetId: first.changeset.id, elementId: SCHEMA, rootPath: root } as any));
    await commitCode();
    await run();
    expect(await stagedIds(first.changeset.id)).not.toContain(SCHEMA);
  }, SLOW);
});

describe("decisions sent at the same time (#2692)", () => {
  it("are all staged and all in the record", async () => {
    await plan();
    await run();
    clearModelCache();
    const handler = createCodebaseExtractHandler(deps);
    const items = [ENTITY, { card: "OwnerService", as: "application.applicationservice", reason: "a service" }, { card: "OwnerController", as: "application.applicationinterface", reason: "a controller" }, NONE];
    const answers = (await Promise.all(items.map((d) => handler({ rootPath: root, since: "base", confirm: true, decide: [d] } as any)))).map(ok);
    // The "none" stages nothing, so it names no changeset when it goes first.
    const ids = new Set(answers.map((a) => a.changeset?.id).filter(Boolean));
    expect(ids.size).toBe(1);
    const [id] = ids;
    const expected = ["application.applicationinterface.owner-controller", "application.applicationservice.owner-service", SCHEMA];
    expect((await record(id)).staged.map((s: any) => s.id).sort()).toEqual(expected);
    expect((await stagedIds(id)).filter((e) => !e.includes("::")).sort()).toEqual(expected);
    const decisions = JSON.parse((await readDecisionsText(root)).text!);
    expect(Object.keys(decisions.notElements)).toEqual([`${HELPERS_FILE}#Helpers.format`]);
    expect(await changesets()).toHaveLength(2);
  }, SLOW);

  it("from separate processes are all in the record too", async () => {
    await run();
    const items = [ENTITY, { card: "OwnerController", as: "application.applicationinterface", reason: "a controller" }, NONE];
    const script = resolve(import.meta.dir, "../../helpers/extract-decide-process.ts");
    const answers = await Promise.all(items.map(async (d) => JSON.parse((await promisify(execFile)(process.execPath, [script, root, JSON.stringify(d)], { maxBuffer: 1 << 26 })).stdout)));
    const [id, ...others] = [...new Set(answers.map((a) => a.changeset?.id).filter(Boolean))];
    expect(others).toEqual([]);
    expect((await record(id)).staged.map((s: any) => s.id).sort()).toEqual(["application.applicationinterface.owner-controller", SCHEMA]);
    expect(Object.keys(JSON.parse((await readDecisionsText(root)).text!).notElements)).toEqual([`${HELPERS_FILE}#Helpers.format`]);
  }, SLOW);

  it("an answer stands when its turn can't be marked at the end", async () => {
    const value = await inTurn(async (turn) => {
      await turn.start(root);
      await turn.take({ decides: true, writes: true, budgetMs: 1000 });
      await rm(join(root, ".dr", "analyzers", "extract", "run.turn"), { force: true });
      await mkdir(join(root, ".dr", "analyzers", "extract", "run.turn"));
      return "done";
    });
    expect(value).toBe("done");
  }, SLOW);
});

describe("the record a run goes on with", () => {
  const going = (args: Record<string, unknown> = {}) => run(args).then((a) => a.changeset?.id ?? null);

  it("is none for a ref that moved with HEAD, another branch's or another plan's, or a run of more layers", async () => {
    const moved = await run({ since: "HEAD~1", decide: [ENTITY] });
    await commitCode();
    expect(await going({ since: "HEAD~1" })).toBeNull();
    const first = (await run({ layers: ["data-model"], decide: [ENTITY] })).changeset.id;
    expect(first).not.toBe(moved.changeset.id);
    await commitCode();
    expect(await going()).toBeNull();
    expect(await going({ layers: ["data-model"] })).toBe(first);
    // Another branch, with the changeset still in the working tree.
    git("branch", "other", "base");
    git("symbolic-ref", "HEAD", "refs/heads/other");
    await commitCode("elsewhere");
    expect(await going({ layers: ["data-model"] })).toBeNull();
  }, SLOW);

  it("is none when records of two plans fit and no plan is in force", async () => {
    const [a, b] = [await plan("plan-a"), await plan("plan-b")];
    const one = (await run({ plan: a, decide: [ENTITY] })).changeset.id;
    const two = (await run({ plan: b, decide: [ENTITY] })).changeset.id;
    expect(two).not.toBe(one);
    expect(await going({ plan: a })).toBe(one);
    ok(await changesetDeactivateHandler({ rootPath: root } as any));
    await commitCode();
    expect(await going()).toBeNull();
  }, SLOW);
});

describe("reading on after a page cut for size (#2431)", () => {
  it("starts at the first card not shown, at every size", () => {
    for (const pageSize of [1, 7, 30]) {
      for (let page = 1; page <= 3; page++) {
        for (let shown = 1; shown <= pageSize; shown++) {
          expect(cutInstruction({ page, pageSize }, shown)).toBe(`call codebase_extract with view: {}, offset: ${(page - 1) * pageSize + shown} and pageSize: ${pageSize}`);
        }
      }
    }
    expect(cutInstruction({ page: 1, pageSize: 30, offset: 13 }, 4, 'view: {"kind":"unmapped"}, ')).toBe('call codebase_extract with view: {"kind":"unmapped"}, offset: 17 and pageSize: 30');
  });

  it("a decide with a view reads from its offset", async () => {
    const all = (await run({ since: undefined, view: {}, pageSize: 50 }).catch(() => run())).undecided.items.length;
    const first = await run({ decide: [NONE], view: {}, pageSize: 2 });
    const next = await run({ decide: [NONE], view: {}, pageSize: 2, offset: 2 });
    expect(all).toBeGreaterThan(4);
    const ids = (a: any) => a.undecided.items.map((c: any) => c.cardId);
    expect(ids(next).some((id: string) => ids(first).includes(id))).toBe(false);
    expect(next.undecided.more).toContain("offset: 4");
  }, SLOW);

  it("following the calls reads every card once", async () => {
    const long = "x".repeat(900);
    for (let i = 0; i < 90; i++) {
      project.nodes.push({ label: "Function", name: `fn${i}`, qualified_name: `p.big.fn${i}${long}`, file_path: `src/big/${"d".repeat(120)}${i % 9}.ts`, start_line: i * 10 + 1, end_line: i * 10 + 9, docstring: `${i} ${long}`, source: `function fn${i}() {}` } as any);
    }
    await commitCode();
    const total = (await run()).undecided.total;
    const seen: string[] = [];
    let args: Record<string, unknown> | undefined = { view: {}, pageSize: 50 };
    let calls = 0;
    while (args && calls++ < 40) {
      clearModelCache();
      const page: any = ok(await createCodebaseExtractHandler(deps)({ rootPath: root, ...args } as any));
      seen.push(...page.undecided.items.map((c: any) => c.cardId));
      const next = /view: \{\}, (page|offset): (\d+)(?: and pageSize: (\d+))?/.exec(page.next ?? "");
      args = next ? { view: {}, pageSize: 50, [next[1]]: Number(next[2]) } : undefined;
    }
    expect(calls).toBeGreaterThan(2);
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
  }, SLOW);
});

describe("an as-built record read again is named for what it holds (#2774)", () => {
  it("takes the new range's name, and is still found by the one it had", async () => {
    const first = await run({ decide: [ENTITY] });
    await commitCode();
    const again = await run();
    const name = `extract-${git("rev-parse", "base").slice(0, 7)}..${git("rev-parse", "HEAD").slice(0, 7)}`;
    expect(again.changeset).toMatchObject({ id: first.changeset.id, name, renamedFrom: first.changeset.name });
    expect(await changesets()).toEqual([name]);
    // The description codebase_extract wrote names the commit too.
    const shown = ok(await changesetShowHandler({ changeset: name, rootPath: root } as any));
    expect(shown.description).toContain(`As-built extraction of the code at ${git("rev-parse", "HEAD").slice(0, 7)}`);
    // The agent still holds the old name.
    const byOld = await run({ changeset: first.changeset.name, decide: [NONE] });
    expect(byOld.changeset).toMatchObject({ id: first.changeset.id, name });
    expect(await changesets()).toEqual([name]);
  }, SLOW);

  it("leaves the name, and answers the run, when the rename fails", async () => {
    const first = await run({ decide: [ENTITY] });
    await commitCode();
    const update = StagingAreaManager.prototype.update;
    const failing = spyOn(StagingAreaManager.prototype, "update").mockImplementation(async function (this: StagingAreaManager, ...args: any[]) {
      if (args[1]?.name) throw new Error("disk full");
      return (update as any).apply(this, args);
    });
    const again = await run();
    failing.mockRestore();
    expect(again.changeset).toMatchObject({ id: first.changeset.id, name: first.changeset.name });
    expect(again.changeset.renamedFrom).toBeUndefined();
  }, SLOW);

  it("keeps a name the agent gave it", async () => {
    const first = await run({ changeset: "catch-up", decide: [ENTITY] });
    await commitCode();
    const again = await run({ changeset: "catch-up" });
    expect(again.changeset).toMatchObject({ id: first.changeset.id, name: "catch-up" });
    expect(again.changeset.renamedFrom).toBeUndefined();
  }, SLOW);
});

describe("an earlier record a run leaves as it was is named (#2914)", () => {
  it("says why a run of more layers did not update it, and the call that does", async () => {
    const first = await run({ layers: ["data-model"], decide: [ENTITY] });
    await commitCode();
    const other = await run();
    expect(other.changesetChosen).toContain(`'${first.changeset.name}' holds an earlier record of this range`);
    expect(other.changesetChosen).toContain("this run did not update it");
    expect(other.changesetChosen).toContain(`changeset: "${first.changeset.name}"`);
    expect((await record(first.changeset.id)).gitHead).not.toBe(git("rev-parse", "HEAD"));
  }, SLOW);

  it("says it of a record read at a commit the branch was rebuilt over", async () => {
    const first = await run({ decide: [ENTITY] });
    git("commit", "--amend", "-qm", "rewritten");
    await writeIndexMeta({ git_head: git("rev-parse", "HEAD"), timestamp: new Date(Date.now() + 1000).toISOString(), node_count: 9, edge_count: 2 } as any, root, "cbm");
    const after = await run();
    expect(after.changesetChosen).toContain(`'${first.changeset.name}' holds an earlier record of this range`);
    expect(after.changesetChosen).toContain("this run did not update it");
  }, SLOW);

  it("leaves a files-limited run beside the whole range's record to its own message", async () => {
    const first = await run({ decide: [ENTITY] });
    await commitCode();
    const limited = await run({ files: [SERVICE_FILE] });
    expect(limited.message).toContain(`'${first.changeset.name}', the record of the whole range, is unchanged`);
    expect(limited.changesetChosen ?? "").not.toContain("earlier record");
  }, SLOW);

  it("says it to a files-limited run whose message can't name the record", async () => {
    const first = await run({ decide: [ENTITY] });
    git("commit", "--amend", "-qm", "rewritten");
    await writeIndexMeta({ git_head: git("rev-parse", "HEAD"), timestamp: new Date(Date.now() + 1000).toISOString(), node_count: 9, edge_count: 2 } as any, root, "cbm");
    const limited = await run({ files: [SERVICE_FILE] });
    expect(limited.changesetChosen).toContain(`'${first.changeset.name}' holds an earlier record of this range`);
    expect(limited.changesetChosen).toContain("it is of the whole range, and this run is limited by files");
    // Once a later run of the whole range made its own record, the message names that one and the earlier one is left out.
    const second = await run({ changeset: "second", decide: [ENTITY] });
    await commitCode();
    const after = await run({ files: [SERVICE_FILE] });
    expect(after.message).toContain(`'${second.changeset.name}', the record of the whole range, is unchanged`);
    expect(after.changesetChosen ?? "").not.toContain("earlier record");
  }, SLOW);

  it("says nothing of a record of another range", async () => {
    await run({ decide: [ENTITY] });
    await commitCode();
    await commitCode("more");
    const other = await run({ since: "HEAD~1" });
    expect(other.changesetChosen ?? "").not.toContain("earlier record");
  }, SLOW);
});
