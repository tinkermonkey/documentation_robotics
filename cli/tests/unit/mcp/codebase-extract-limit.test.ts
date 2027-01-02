/**
 * A since run limited to some of its range's files (#2444): `files` with `since`, over a repository whose range holds two changes.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import type { SpawnFn } from "../../../src/analyzers/index-job.js";
import { writeIndexMeta, writeSession } from "../../../src/analyzers/session-state.js";
import { verifyChangesetInModel } from "../../../src/core/changeset-verify.js";
import { applyRecordLimit } from "../../../src/core/limited-record.js";
import { Model } from "../../../src/core/model.js";
import { StagedChangesetStorage } from "../../../src/core/staged-changeset-storage.js";
import { relationshipDeleteHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { createCodebaseExtractHandler } from "../../../src/mcp/tools/codebase-extract.js";
import { changesetCreateHandler, changesetDeactivateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetVerifyHandler } from "../../../src/mcp/tools/changeset-verify.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { CONFIG, fakeGraph, HELPERS_FILE, OWNER_FILE, SERVICE_FILE, springProject } from "../../helpers/fake-cbm-graph.js";

let rootPath: string;
let base: string;

const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: rootPath, encoding: "utf-8" }).trim();

function write(file: string, text: string): void {
  mkdirSync(path.dirname(path.join(rootPath, file)), { recursive: true });
  writeFileSync(path.join(rootPath, file), text);
}

/** A source file long enough for every symbol the fake graph places in it. */
const source = (marker: string) => Array.from({ length: 90 }, (_, i) => `// ${marker} ${i}`).join("\n") + "\n";

function commit(message: string): string {
  git("add", "--", "src", "docs");
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}

async function indexed(): Promise<void> {
  await writeIndexMeta({ git_head: git("rev-parse", "HEAD"), timestamp: new Date().toISOString(), node_count: 120, edge_count: 340 }, rootPath, "cbm");
}

beforeEach(async () => {
  clearModelCache();
  rootPath = realpathSync(mkdtempSync(path.join(tmpdir(), "dr-limit-")));
  await Model.init(rootPath, { name: "Limit Test Model", version: "0.1.0" });
  await writeSession({ active_analyzer: "cbm", selected_at: new Date().toISOString() }, rootPath);
  git("init", "-q");
  for (const file of [SERVICE_FILE, OWNER_FILE, HELPERS_FILE]) write(file, source("base"));
  write("docs/notes.md", "# Notes\n");
  base = commit("base");
  // One change: the service.
  write(SERVICE_FILE, source("service"));
  commit("change the service");
  // Another change merged into the same range: the owner and the helpers.
  write(OWNER_FILE, source("owner"));
  write(HELPERS_FILE, source("helpers"));
  commit("change the owner and the helpers");
  await indexed();
});

afterEach(() => {
  clearModelCache();
  rmSync(rootPath, { recursive: true, force: true });
});

function ok(result: any): any {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

function refused(result: any): string {
  expect(result.isError).toBe(true);
  return result.content[0].text;
}

const neverEnds: SpawnFn = () => Object.assign(new EventEmitter(), { pid: 60000, unref() {} }) as any;

function handler(project = springProject(), spawn = neverEnds) {
  const backend = {
    name: "cbm",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    extract: async (_root: string, options: any) => collectExtraction(fakeGraph(project), CONFIG, "cbm", options),
  } as unknown as AnalyzerBackend;
  return createCodebaseExtractHandler({
    getAnalyzer: async (name: string) => (name === "cbm" ? backend : undefined),
    discover: async () => ({ found: [], selected: "cbm" }),
    spawn,
    drCommand: { command: "/usr/bin/node", args: ["/opt/dr/dist/cli.js"] },
    isAlive: () => true,
  } as unknown as CodebaseToolDeps);
}

type Card = { cardId: string; file: string };
const cards = async (run: ReturnType<typeof handler>, args: Record<string, unknown>): Promise<Card[]> => ok(await run({ rootPath, view: {}, pageSize: 200, ...args })).undecided.items;
const cardFiles = async (run: ReturnType<typeof handler>, args: Record<string, unknown>) => [...new Set((await cards(run, args)).map((c) => c.file))].sort();

/** A decision staging the card of a file as an application service, which is what makes a run's as-built changeset. */
const asService = (card: Card, name: string) => ({
  card: card.cardId,
  as: "application.applicationservice",
  name,
  description: `${name}.`,
  attributes: { serviceType: "synchronous" },
  reason: "it is a service",
});

/** Runs a limited run of `file` and stages its card, returning the answer of the decision. */
async function stageLimited(run: ReturnType<typeof handler>, file: string, name: string): Promise<any> {
  const args = { since: base, files: [file] };
  ok(await run({ rootPath, ...args }));
  const [card] = await cards(run, args);
  return ok(await run({ rootPath, ...args, decide: [asService(card, name)] }));
}

const metadataOf = (id: string) => readFileSync(path.join(rootPath, "documentation-robotics", "changesets", id, "metadata.yaml"), "utf-8");

describe("codebase_extract limited by files (#2444)", () => {
  it("reads only the listed files of a range that holds two changes, and says what it left out", async () => {
    const run = handler();
    const limited = ok(await run({ rootPath, since: base, files: [SERVICE_FILE] }));
    expect(limited.message).toStartWith("Limited by files to 1 of the 3 file(s) the range changed: this is not the whole change");
    expect(limited.scope.limitedTo).toMatchObject({ inRange: 1, leftOut: { total: 2, files: [OWNER_FILE, HELPERS_FILE].sort() } });
    expect(limited.scope.changedFiles).toBe(1);
    expect(limited.scope.files).toEqual({ carded: 1 });
    expect(await cardFiles(run, { since: base, files: [SERVICE_FILE] })).toEqual([SERVICE_FILE]);
    const left = ok(await run({ rootPath, list: "leftOut" }));
    expect(left.items.sort()).toEqual([OWNER_FILE, HELPERS_FILE].sort());
  });

  it("records a verification record with the files it read, apart from the whole range's record", async () => {
    const run = handler();
    ok(await run({ rootPath, since: base }));
    const service = (await cards(run, { since: base })).find((c) => c.file === SERVICE_FILE)!;
    const whole = ok(await run({ rootPath, since: base, decide: [asService(service, "Owner Service")] }));
    const limited = await stageLimited(run, `./${OWNER_FILE}`, "Owner");

    expect(limited.changeset.id).not.toBe(whole.changeset.id);
    expect(limited.changeset.name).toBe(`${whole.changeset.name}-files`);
    expect(metadataOf(limited.changeset.id)).toContain("purpose: verification");
    expect(metadataOf(limited.changeset.id)).toMatch(new RegExp(`limitedTo:\\s*\\n\\s+- ${OWNER_FILE}\\n`));
    expect(metadataOf(whole.changeset.id)).not.toContain("limitedTo");

    // The same list goes on with its record and says the whole range's is as it was; another list takes a record of its own.
    const again = ok(await run({ rootPath, since: base, files: [OWNER_FILE] }));
    expect(again.changeset.name).toBe(limited.changeset.name);
    expect(again.message).toContain(`'${whole.changeset.name}', the record of the whole range, is unchanged`);
    const other = await stageLimited(run, HELPERS_FILE, "Helpers");
    expect(other.changeset.name).toBe(`${whole.changeset.name}-files-2`);
  });

  it("keeps the limit on later calls into the record, without files", async () => {
    const run = handler();
    const limited = await stageLimited(run, SERVICE_FILE, "Owner Service");
    const again = ok(await run({ rootPath, since: base, changeset: limited.changeset.name }));
    expect(again.scope.limitedTo).toMatchObject({ inRange: 1, leftOut: { total: 2 } });
    expect(ok(await run({ rootPath, changeset: limited.changeset.name, list: "leftOut" })).items.sort()).toEqual([OWNER_FILE, HELPERS_FILE].sort());
    // A call naming files outside the limit is refused, not read.
    expect(refused(await run({ rootPath, since: base, changeset: limited.changeset.name, files: [OWNER_FILE] }))).toContain("holds a run limited to other files");
    // The limit is held by the changeset's metadata too, when its run's record is gone from this checkout.
    rmSync(path.join(rootPath, ".dr", "analyzers", "extract"), { recursive: true, force: true });
    const fresh = ok(await run({ rootPath, since: base, changeset: limited.changeset.name }));
    expect(fresh.scope.limitedTo).toMatchObject({ inRange: 1, leftOut: { total: 2 } });
  });

  it("refuses a decision that would leave the limit, and stages decisions into the limited record", async () => {
    const run = handler();
    const limited = ok(await run({ rootPath, since: base, files: [SERVICE_FILE] }));
    expect(limited.changeset).toBeNull();
    const [card] = await cards(run, { since: base, files: [SERVICE_FILE] });
    const decide = [asService(card, "Owner Service")];
    expect(refused(await run({ rootPath, since: base, decide }))).toContain("The last run of this range was limited by files");
    const decided = ok(await run({ rootPath, since: base, files: [SERVICE_FILE], decide }));
    expect(decided.changeset.name).toEndWith("-files");
    expect(decided.scope.limitedTo).toMatchObject({ inRange: 1 });
    expect(metadataOf(decided.changeset.id)).toContain("limitedTo");
  });

  it("holds the limit on a decision made after a later commit, as since holds the record", async () => {
    const later = async (name: string) => {
      write(`docs/${name}.md`, name);
      commit(name);
      await indexed();
    };
    const run = handler();
    ok(await run({ rootPath, since: base, files: [SERVICE_FILE] }));
    const [card] = await cards(run, { since: base, files: [SERVICE_FILE] });
    const decide = [asService(card, "Owner Service")];
    await later("first-fix");
    expect(refused(await run({ rootPath, since: base, decide }))).toContain("The last run of this range was limited by files");

    const staged = ok(await run({ rootPath, since: base, files: [SERVICE_FILE], decide }));
    await later("second-fix");
    expect(refused(await run({ rootPath, since: base, decide }))).toContain(`changeset: \\"${staged.changeset.name}\\"`);
    const again = ok(await run({ rootPath, since: base, changeset: staged.changeset.name, decide }));
    expect(again.changeset.id).toBe(staged.changeset.id);
    expect(again.scope.limitedTo).toMatchObject({ inRange: 1 });
  });

  it("says which entries name no file of the range, and why", async () => {
    const run = handler();
    const answer = ok(
      await run({
        rootPath,
        since: base,
        preview: true,
        files: [SERVICE_FILE, "docs/notes.md", "src/Nope.java", "../elsewhere.ts", "documentation-robotics/manifest.yaml", `repo/${OWNER_FILE}`],
      })
    );
    const why = Object.fromEntries((answer.scope.limitedTo.notMatched as Array<{ file: string; why: string }>).map((n) => [n.file, n.why]));
    expect(why["docs/notes.md"]).toBe("the range did not change it");
    expect(why["src/Nope.java"]).toStartWith("no such file");
    expect(why["../elsewhere.ts"]).toBe("outside the codebase");
    expect(why["documentation-robotics/manifest.yaml"]).toContain("DR's own folder");
    expect(why[`repo/${OWNER_FILE}`]).toContain(`did you mean "${OWNER_FILE}"`);
    expect(Object.keys(why)).toHaveLength(5);
  });

  it("takes an absolute path inside the codebase, a folder and a glob", async () => {
    const run = handler();
    const absolute = ok(await run({ rootPath, since: base, preview: true, files: [path.join(rootPath, SERVICE_FILE)] }));
    expect(absolute.scope.limitedTo.inRange).toBe(1);
    expect(ok(await run({ rootPath, since: base, preview: true, files: ["src/owner"] })).scope.limitedTo.inRange).toBe(2);
    expect(ok(await run({ rootPath, since: base, preview: true, files: ["src/util/*.java"] })).scope.limitedTo.inRange).toBe(1);
    expect(ok(await run({ rootPath, since: base, preview: true, files: ["src"] })).message).toContain("Limited by files, which name all 3 file(s)");
  });

  it("refuses, staging nothing, when no entry names a file the range changed, and refuses an empty list", async () => {
    const run = handler();
    const text = refused(await run({ rootPath, since: base, files: ["docs/notes.md", "src/Nope.java"], intent: "x" }));
    expect(text).toContain("files names no file the range since");
    expect(text).toContain("docs/notes.md: the range did not change it");
    expect(refused(await run({ rootPath, since: base, files: [] }))).toContain("files is an empty list");
    expect(ok(await run({ rootPath, since: base, preview: true })).scope.limitedTo).toBeUndefined();
  });

  it("names a deleted file, and both paths of a renamed one", async () => {
    git("rm", "-q", HELPERS_FILE);
    git("mv", OWNER_FILE, "src/owner/Person.java");
    git("commit", "-q", "-m", "remove the helpers, rename the owner");
    await indexed();
    const run = handler();
    const deleted = ok(await run({ rootPath, since: "HEAD~1", preview: true, files: [HELPERS_FILE] }));
    expect(deleted.scope.limitedTo).toMatchObject({ inRange: 1, leftOut: { total: 2 } });
    expect(deleted.scope.limitedTo.notMatched).toBeUndefined();
    const renamed = ok(await run({ rootPath, since: "HEAD~1", preview: true, files: [OWNER_FILE] }));
    expect(renamed.scope.limitedTo).toMatchObject({ inRange: 2, leftOut: { total: 1, files: [HELPERS_FILE] } });
  });

  // What the run reads, not only what its scope says: an entry is applied once, as git names the files.
  it("reads the cards of a file named by its absolute path, and of a renamed one named by its old path", async () => {
    const run = handler();
    const absolute = [path.join(rootPath, SERVICE_FILE)];
    ok(await run({ rootPath, since: base, files: absolute }));
    expect(await cardFiles(run, { since: base, files: absolute })).toEqual([SERVICE_FILE]);

    git("mv", OWNER_FILE, "src/owner/Person.java");
    git("commit", "-q", "-m", "rename the owner away");
    const before = git("rev-parse", "HEAD");
    git("mv", "src/owner/Person.java", OWNER_FILE);
    write(OWNER_FILE, source("owner").replace("owner 10\n", "a changed line\n"));
    git("add", "--", "src");
    git("commit", "-q", "-m", "and back");
    await indexed();
    const args = { since: before, files: ["src/owner/Person.java"] };
    const renamed = ok(await run({ rootPath, ...args }));
    expect(renamed.scope.files).toEqual({ carded: 1, deleted: 1 });
    expect(await cardFiles(run, args)).toEqual([OWNER_FILE]);
  });

  it("plans a decision from the run it was made on, as any run is saved", async () => {
    const run = handler();
    const args = { since: base, files: [SERVICE_FILE] };
    ok(await run({ rootPath, ...args }));
    const [card] = await cards(run, args);
    write("docs/later.md", "later");
    commit("a later commit, not indexed");
    const decided = ok(await run({ rootPath, ...args, decide: [asService(card, "Owner Service")] }));
    expect(decided.scope.savedRun).toMatchObject({ changedSince: 1 });
    expect(decided.changeset.name).toEndWith("-files");
  });

  it("drops a staged element whose code is gone when the run is read again with the same files", async () => {
    const project = springProject();
    const run = handler(project);
    const staged = await stageLimited(run, SERVICE_FILE, "Owner Service");
    const changes = () => readFileSync(path.join(rootPath, "documentation-robotics", "changesets", staged.changeset.id, "changes.yaml"), "utf-8");
    expect(changes()).toContain("application.applicationservice.owner-service");

    project.nodes = project.nodes.filter((n) => n.name !== "OwnerService");
    write(SERVICE_FILE, source("the service is gone"));
    commit("remove the service");
    await indexed();
    ok(await run({ rootPath, since: base, files: [SERVICE_FILE], changeset: staged.changeset.name }));
    expect(changes()).not.toContain("application.applicationservice.owner-service");
  });

  it("takes a reject that repeats the run's files, and keeps the record limited", async () => {
    const run = handler();
    const staged = await stageLimited(run, SERVICE_FILE, "Owner Service");
    const reject = [{ card: `${SERVICE_FILE}#OwnerService`, reason: "not an element" }];
    ok(await run({ rootPath, since: base, files: [SERVICE_FILE], reject }));
    expect(metadataOf(staged.changeset.id)).toContain("limitedTo");
  });

  it("extends the limit of a named record when a longer list covers it, and keeps its decisions", async () => {
    const run = handler();
    const staged = await stageLimited(run, SERVICE_FILE, "Owner Service");
    expect(metadataOf(staged.changeset.id)).toContain("limited by files");
    const longer = { since: base, files: [SERVICE_FILE, OWNER_FILE], changeset: staged.changeset.name };
    const grown = ok(await run({ rootPath, ...longer }));
    expect(grown.changeset.id ?? grown.changeset).toBeDefined();
    expect(grown.scope.limitedTo).toMatchObject({ inRange: 2, leftOut: { total: 1, files: [HELPERS_FILE] } });
    expect(await cardFiles(run, longer)).toEqual([OWNER_FILE]);
    expect(metadataOf(staged.changeset.id)).toContain(OWNER_FILE);
    // A list that drops a file the run read is another run.
    expect(refused(await run({ rootPath, since: base, changeset: staged.changeset.name, files: [HELPERS_FILE] }))).toContain("limited to other files");
  });

  it("never records as read a file that a pass over part of the record did not read", async () => {
    const run = handler();
    const staged = await stageLimited(run, SERVICE_FILE, "Owner Service");
    const longer = { since: base, files: [SERVICE_FILE, OWNER_FILE], changeset: staged.changeset.name };
    for (const part of [{ layers: ["api"] }, { forAdded: true }]) {
      expect(refused(await run({ rootPath, ...longer, ...part }))).toContain("limited to other files");
    }
    expect(metadataOf(staged.changeset.id)).not.toContain(OWNER_FILE);
  });

  it("keeps a folder limit's account on a pass over part of it, and extends it for a list that covers it", async () => {
    const run = handler();
    const staged = await stageLimited(run, "src/owner", "Owner Service");
    write("src/owner/Pet.java", source("pet"));
    commit("add a pet");
    await indexed();
    const named = { since: base, changeset: staged.changeset.name };
    ok(await run({ rootPath, ...named, files: [SERVICE_FILE] }));
    expect(metadataOf(staged.changeset.id)).not.toContain("Pet.java");
    const covering = ok(await run({ rootPath, ...named, files: ["src"] }));
    expect(covering.scope.limitedTo).toMatchObject({ inRange: 4, leftOut: { total: 0 } });
    expect(metadataOf(staged.changeset.id)).toContain("Pet.java");
  });

  it("narrows, never replaces the limit, for a glob that matches its entry's text and not its files", async () => {
    const run = handler();
    const staged = await stageLimited(run, "src/**", "Owner Service");
    const named = { since: base, changeset: staged.changeset.name };
    refused(await run({ rootPath, ...named, files: ["src/*"] }));
    ok(await run({ rootPath, ...named }));
    expect(metadataOf(staged.changeset.id)).toContain(OWNER_FILE);
  });

  it("refuses a pass over part of a record when the range changes none of the files it read any more", async () => {
    write("src/owner/Pet.java", source("pet"));
    commit("add a pet");
    await indexed();
    const run = handler();
    const staged = await stageLimited(run, "src/owner/*.java", "Owner Service");
    git("reset", "-q", "--hard", base);
    write("src/owner/Animal.java", source("animal"));
    commit("an animal instead");
    await indexed();
    const before = metadataOf(staged.changeset.id);
    expect(refused(await run({ rootPath, since: base, changeset: staged.changeset.name, layers: ["application"] }))).toContain("changes none of the files");
    expect(metadataOf(staged.changeset.id)).toBe(before);
  });

  it("is never a reconcile or a bootstrap, and files without since or a run is still refused", async () => {
    const run = handler();
    expect(refused(await run({ rootPath, since: base, files: [SERVICE_FILE], purpose: "reconcile" }))).toContain("can't be a reconcile");
    expect(refused(await run({ rootPath, files: [SERVICE_FILE] }))).toContain("Or pass since too");
  });

  it("is verified only over its files: a planned element outside them is unverifiable, never missing or matched", async () => {
    // A plan of three elements, one per file, and a base element the plan changes in a file the record leaves out.
    const planned = (name: string, file: string, symbol: string) => ({
      layer: "application",
      type: "applicationservice",
      name,
      description: `${name}.`,
      attributes: { serviceType: "synchronous" },
      sourceFile: file,
      sourceSymbol: symbol,
      sourceProvenance: "manual",
    });
    const plan = ok(await changesetCreateHandler({ name: "plan", rootPath }));
    ok(await modelAddHandler({ rootPath, elements: [planned("Owner Service", SERVICE_FILE, "OwnerService"), planned("Owner", OWNER_FILE, "Owner"), planned("Formatter", HELPERS_FILE, "Helpers")] }));
    clearModelCache();
    const limited = await stageLimited(handler(), SERVICE_FILE, "Owner Service");
    clearModelCache();

    const report = ok(await changesetVerifyHandler({ rootPath, changeset: plan.id ?? "plan", against: { changeset: limited.changeset.id }, detail: "full" } as any));
    expect(report.elements.missing).toEqual([]);
    expect(report.elements.matched.map((m: any) => m.planned)).toEqual(["application.applicationservice.owner-service"]);
    expect(report.elements.unverifiable.map((u: any) => u.planned).sort()).toEqual(["application.applicationservice.formatter", "application.applicationservice.owner"]);
    expect(report.elements.unverifiable[0].reason).toContain("limited by files");
    expect(report.summary.elements).toMatchObject({ planned: 3, matched: 1, missing: 0, unverifiable: 2 });
    expect(report.limitedRecord).toEqual({ files: 1, unverifiable: 2 });
    expect(report.notes[0]).toStartWith("This as-built record was limited by files to 1 file(s)");
    expect(report.confidence.level).toBe("low");
    expect(readFileSync(path.join(rootPath, "documentation-robotics", "changesets", plan.id ?? "", "last-verify.yaml"), "utf-8")).toContain("limited: true");
  });

  it("lists no link to check outside its files, and writes no note that counts one as missing", async () => {
    const plan = ok(await changesetCreateHandler({ name: "plan", rootPath }));
    const service = (name: string, file: string, symbol: string) => ({
      layer: "application",
      type: "applicationservice",
      name,
      description: `${name}.`,
      attributes: { serviceType: "synchronous" },
      sourceFile: file,
      sourceSymbol: symbol,
      sourceProvenance: "manual",
    });
    ok(
      await modelAddHandler({
        rootPath,
        elements: [
          service("Owner Service", SERVICE_FILE, "OwnerService"),
          service("Owner", OWNER_FILE, "Owner"),
          service("Formatter", HELPERS_FILE, "Helpers"),
          { layer: "testing", type: "testcasesketch", name: "Formats an owner", attributes: { status: "implemented" }, sourceFile: HELPERS_FILE, sourceSymbol: "formats", sourceProvenance: "manual" },
        ],
        relationships: [
          { source: "application.applicationservice.owner", predicate: "depends-on", target: "application.applicationservice.formatter" },
          { source: "testing.testcasesketch.formats-an-owner", predicate: "tests", target: "application.applicationservice.formatter" },
        ],
      })
    );
    clearModelCache();
    const limited = await stageLimited(handler(), SERVICE_FILE, "Owner Service");
    clearModelCache();

    const report = ok(await changesetVerifyHandler({ rootPath, changeset: plan.id ?? "plan", against: { changeset: limited.changeset.id }, detail: "full" } as any));
    expect(report.relationships.testsToCheck).toBeUndefined();
    expect(report.relationships.missing).toEqual([]);
    expect(report.relationships.unverifiable.map((u: any) => u.planned.predicate).sort()).toEqual(["depends-on", "tests"]);
    expect(report.summary.relationships).toMatchObject({ planned: 2, missing: 0, unverifiable: 2 });
    expect(report.notes.join("\n")).not.toContain("missing planned relationship");
  });

  it("writes no note that counts an element outside its files as moved, unbuilt or registered by name", async () => {
    write(OWNER_FILE, source("owner") + 'void x() { register("pet-sync"); }\n');
    commit("register by name");
    await indexed();
    const plan = ok(await changesetCreateHandler({ name: "plan", rootPath }));
    const service = (name: string, file?: string, symbol?: string) => ({
      layer: "application",
      type: "applicationservice",
      name,
      description: `${name}.`,
      attributes: { serviceType: "synchronous" },
      ...(file ? { sourceFile: file, sourceSymbol: symbol, sourceProvenance: "manual" } : {}),
    });
    ok(
      await modelAddHandler({
        rootPath,
        elements: [
          service("Pet Sync"),
          service("Legacy Proprietor", OWNER_FILE, "OwnerService"),
          ...Array.from({ length: 10 }, (_, i) => service(`Thing ${i}`, OWNER_FILE, `Thing${i}`)),
        ],
      })
    );
    clearModelCache();
    const limited = await stageLimited(handler(), SERVICE_FILE, "Owner Service");
    clearModelCache();

    const report = ok(await changesetVerifyHandler({ rootPath, changeset: plan.id ?? "plan", against: { changeset: limited.changeset.id }, detail: "full" } as any));
    expect(report.summary.elements).toMatchObject({ planned: 12, missing: 0, unverifiable: 12 });
    expect(report.summary.elements.missingUnlessRegisteredByName).toBeUndefined();
    expect(report.limitedRecord.unverifiable).toBe(12);
    const notes = report.notes.join("\n");
    expect(notes).not.toContain("may have moved");
    expect(notes).not.toContain("registers it by name");
    expect(notes).not.toContain("most of the plan reads as missing");
  });

  it("still finds a name registered outside its files for an element whose files it read", async () => {
    write(OWNER_FILE, source("owner") + 'void x() { register("pet-sync"); }\n');
    commit("register by name");
    await indexed();
    const plan = ok(await changesetCreateHandler({ name: "plan", rootPath }));
    ok(
      await modelAddHandler({
        rootPath,
        elements: [
          { layer: "application", type: "applicationfunction", name: "Pet Sync", description: "Syncs pets.", sourceFile: SERVICE_FILE, sourceSymbol: "petSync", sourceProvenance: "manual" },
        ],
      })
    );
    clearModelCache();
    const limited = await stageLimited(handler(), SERVICE_FILE, "Owner Service");
    clearModelCache();

    const report = ok(await changesetVerifyHandler({ rootPath, changeset: plan.id ?? "plan", against: { changeset: limited.changeset.id }, detail: "full" } as any));
    expect(report.summary.elements).toMatchObject({ planned: 1, missing: 0, unverifiable: 1, missingUnlessRegisteredByName: 1 });
  });

  it("leaves a link delete with an end outside its files unverifiable, though the range removed the call", async () => {
    write("src/a.ts", 'import { bee } from "./b.js";\nexport function ay() {\n  return bee();\n}\n');
    write("src/b.ts", "export function bee() {\n  return 1;\n}\n");
    const from = commit("ay calls bee");
    write("src/a.ts", "export function ay() {\n  return 2;\n}\n");
    commit("ay no longer calls bee");
    const [a, b] = ["application.applicationservice.ay-service", "application.applicationservice.bee-service"];
    const service = (name: string, file: string, symbol: string) => ({
      layer: "application",
      type: "applicationservice",
      name,
      description: `${name}.`,
      attributes: { serviceType: "synchronous" },
      sourceFile: file,
      sourceSymbol: symbol,
      sourceProvenance: "manual",
    });
    ok(
      await modelAddHandler({
        rootPath,
        elements: [service("Ay Service", "src/a.ts", "ay"), service("Bee Service", "src/b.ts", "bee")],
        relationships: [{ source: a, predicate: "depends-on", target: b }],
      })
    );
    clearModelCache();
    const plan = ok(await changesetCreateHandler({ name: "plan", rootPath }));
    ok(await relationshipDeleteHandler({ rootPath, source: a, target: b, predicate: "depends-on" } as any));
    ok(await changesetDeactivateHandler({ rootPath }));
    const built = ok(await changesetCreateHandler({ name: "built", rootPath }));
    ok(await changesetDeactivateHandler({ rootPath }));
    clearModelCache();
    const storage = new StagedChangesetStorage(rootPath);
    const asBuilt = (await storage.load(built.id))!;
    (asBuilt as any).scope = { since: from, limitedTo: ["src/a.ts"] };

    const report = await verifyChangesetInModel(await Model.load(rootPath), {
      planned: (await storage.load(plan.id))!,
      against: { changeset: asBuilt },
      callPaths: async (pairs) => pairs.map(() => null),
      symbolLines: async (files) => new Map(files.map((f) => [f, [{ qualifiedName: f.endsWith("a.ts") ? "ay" : "bee", name: f.endsWith("a.ts") ? "ay" : "bee", start: 1, end: 3 }]])),
    });
    expect(report.relationships.matched).toEqual([]);
    expect(report.relationships.unverifiable.map((u) => u.op)).toEqual(["delete"]);
    expect(report.limitedRecord?.unverifiable).toBe(1);
  });

  it("moves a call path or a link delete to check unless both ends are in its files", () => {
    const at = (id: string, file: string) => ({ id, sourceReference: { provenance: "manual", locations: [{ file }] } });
    const link = (source: string, target: string) => ({ source, predicate: "depends-on", target });
    const [inside, outside] = [link("a", "b"), link("a", "c")];
    const elements = [at("a", SERVICE_FILE), at("b", SERVICE_FILE), at("c", OWNER_FILE)];
    const none = { matched: [], divergent: [], missing: [], deletionsNotDone: [] };
    const report = {
      elements: { ...none, unverifiable: [] },
      relationships: {
        ...none,
        // Listed to check because the build doesn't show it (#2803): past the limit, that says nothing.
        unverifiable: [inside, outside].map((planned) => ({ planned, op: "add", reason: "not found in the build", notFoundInBuild: true })) as any[],
        callPathsToCheck: [{ planned: inside }, { planned: outside }], deletionsToCheck: [{ planned: outside }],
      },
    };
    applyRecordLimit(report as any, { elements, relationships: [] } as any, { elements: [] } as any, [SERVICE_FILE]);
    expect(report.relationships.callPathsToCheck).toEqual([{ planned: inside }]);
    expect(report.relationships.deletionsToCheck).toBeUndefined();
    expect(report.relationships.unverifiable.map((u) => [u.op, u.planned.target, u.notFoundInBuild])).toEqual([
      ["add", "b", true],
      ["add", "c", undefined],
      ["add", "c", undefined],
      ["delete", "c", undefined],
    ]);
  });
});

describe("a reject is of the since it names, over a repository (#2927)", () => {
  const stagedIn = async (id: string) => (await new StagedChangesetStorage(rootPath).load(id))!.changes.filter((c) => c.type === "add").length;

  it("takes the latest run of the range, limited or not, and unstages from it", async () => {
    const run = handler();
    ok(await run({ rootPath, since: base }));
    const helper = (await cards(run, { since: base })).find((c) => c.file === HELPERS_FILE)!;
    const whole = ok(await run({ rootPath, since: base, decide: [asService(helper, "Helper")] }));
    const limited = await stageLimited(run, SERVICE_FILE, "Service");
    expect(limited.changeset.id).not.toBe(whole.changeset.id);
    expect(ok(await run({ rootPath, since: base, view: {} })).changeset.id).toBe(limited.changeset.id);

    // A later run of the range that left nothing holds no card to reject.
    ok(await run({ rootPath, since: base, layers: ["security"], changeset: "sec" }));
    expect(ok(await run({ rootPath, since: base, list: "groups" })).scope.since).toBe(base);
    const answer = ok(await run({ rootPath, since: base, reject: [{ card: "application.applicationservice.service", reason: "not an element" }] }));
    expect(answer.changeset.id).toBe(limited.changeset.id);
    expect(await stagedIn(limited.changeset.id)).toBe(0);
    expect(await stagedIn(whole.changeset.id)).toBe(1);
  });

  it("refuses a since that names another range once the commit moved, and records nothing", async () => {
    const run = handler();
    ok(await run({ rootPath, since: "HEAD~1" }));
    const [card] = await cards(run, { since: "HEAD~1" });
    const staged = ok(await run({ rootPath, since: "HEAD~1", decide: [asService(card, "Owner")] }));
    write("docs/notes.md", "# More notes\n");
    commit("edit the notes");
    const reject = [{ files: "src/**", reason: "not an element" }];
    expect(refused(await run({ rootPath, since: "HEAD~1", reject }))).toContain("No run of since: HEAD~1 is in this checkout to reject from");
    expect(refused(await run({ rootPath, since: "HEAD~1", changeset: staged.changeset.name, reject }))).toContain("this call names since: HEAD~1");
    expect(ok(await run({ rootPath, list: "notElements" })).total).toBe(0);
    // The commit it named then is still that run's range.
    expect(ok(await run({ rootPath, since: git("rev-parse", "HEAD~2"), view: {} })).changeset.id).toBe(staged.changeset.id);
  });

  it("takes the later of two runs of one range under other names", async () => {
    git("tag", "start", base);
    const run = handler();
    ok(await run({ rootPath, since: base }));
    const [first, second] = await cards(run, { since: base });
    const early = ok(await run({ rootPath, since: base, decide: [asService(first, "Early")] }));
    ok(await run({ rootPath, since: "start", changeset: "later" }));
    const late = ok(await run({ rootPath, since: "start", changeset: "later", decide: [asService(second, "Late")] }));
    expect(late.changeset.id).not.toBe(early.changeset.id);
    expect(ok(await run({ rootPath, since: base, view: {} })).changeset.id).toBe(late.changeset.id);
    ok(await run({ rootPath, since: base, reject: [{ card: "application.applicationservice.late", reason: "not an element" }] }));
    expect(await stagedIn(late.changeset.id)).toBe(0);
    expect(await stagedIn(early.changeset.id)).toBe(1);
  });

  it("keeps to the plan named when a later run of the range is another plan's", async () => {
    git("tag", "start", base);
    const run = handler();
    for (const name of ["p1", "p2"]) ok(await changesetCreateHandler({ rootPath, name, description: name } as any));
    const staged: string[] = [];
    for (const [plan, since] of [["p1", "start"], ["p2", base]]) {
      ok(await run({ rootPath, since, plan, changeset: `built-${plan}` }));
      const [card] = await cards(run, { since, plan, changeset: `built-${plan}` });
      staged.push(ok(await run({ rootPath, since, plan, changeset: `built-${plan}`, decide: [asService(card, "Same")] })).changeset.id);
    }
    expect(ok(await run({ rootPath, since: base, plan: "p1", view: {} })).changeset.id).toBe(staged[0]);
    ok(await run({ rootPath, since: base, plan: "p1", reject: [{ card: "application.applicationservice.same", reason: "not an element" }] }));
    expect(await stagedIn(staged[0])).toBe(0);
    expect(await stagedIn(staged[1])).toBe(1);
  });

  it("previews a reject on the last preview's cards, and indexes for a view of a landed range whose code moved", async () => {
    const run = handler();
    const made = await stageLimited(run, SERVICE_FILE, "Service");
    const metadata = path.join(rootPath, "documentation-robotics", "changesets", made.changeset.id, "metadata.yaml");
    writeFileSync(metadata, metadataOf(made.changeset.id).replace(/^status: staged$/m, "status: recorded"));
    clearModelCache();
    const reject = [{ files: "src/**", reason: "not an element" }];
    expect(refused(await run({ rootPath, since: base, reject }))).toContain("kept after its plan landed");
    ok(await run({ rootPath, since: "HEAD~1", preview: true }));
    expect(ok(await run({ rootPath, since: "HEAD~1", preview: true, reject })).reject.counts["would-record"]).toBe(1);

    expect(ok(await run({ rootPath, since: base, view: {} })).changeset.id).toBe(made.changeset.id);
    write(SERVICE_FILE, source("again"));
    commit("change the service again");
    let started = false;
    const indexing = handler(springProject(), () => {
      started = true;
      throw new Error("no index run in this test");
    });
    refused(await indexing({ rootPath, since: base, view: {} }));
    expect(started).toBe(true);
  });
});
