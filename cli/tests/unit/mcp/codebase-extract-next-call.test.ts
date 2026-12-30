/**
 * A codebase_extract run, preview or list answer shows the cards or names the one call that reads them
 * (#2757, #2833, #2826, #2809, #2677, #2473).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { createCodebaseExtractHandler } from "../../../src/mcp/tools/codebase-extract.js";
import type { CodebaseToolDeps } from "../../../src/mcp/tools/codebase-shared.js";
import {
  writeIndexMeta,
  writeSession
} from "../../../src/analyzers/session-state.js";
import type { SpawnFn } from "../../../src/analyzers/index-job.js";
import type { AnalyzerBackend } from "../../../src/analyzers/base-analyzer.js";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import {
  CONFIG,
  P,
  fakeGraph,
  type FakeNode,
  type FakeProject
} from "../../helpers/fake-cbm-graph.js";

const HEAD = "1111111111111111111111111111111111111111";
const META = {
  git_head: HEAD,
  timestamp: "2026-11-20T12:00:00.000Z",
  node_count: 120,
  edge_count: 340
};
/** The merge base each since ref of these tests starts at. */
const BASES: Record<string, string> = {
  main: "abc1234",
  other: "def5678"
};

let rootPath: string;
/** HEAD as the tool reads it: a test moves it with `commit`. */
let head = HEAD;
/** Source files changed by the commits since the index was taken; null when git can't say. */
let committed: string[] | null = [];

beforeEach(async () => {
  clearModelCache();
  head = HEAD;
  committed = [];
  const dir = join(
    tmpdir(),
    `dr-mcp-next-call-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  await mkdir(dir, { recursive: true });
  rootPath = await realpath(dir);
  await Model.init(rootPath, {
    name: "Next Call Test Model",
    version: "0.1.0"
  });
  await writeSession(
    { active_analyzer: "cbm", selected_at: new Date().toISOString() },
    rootPath
  );
  await writeIndexMeta(META, rootPath, "cbm");
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

const fileOf = (i: number) => `src/area${i % 9}/module${i % 30}.ts`;
const qnOf = (i: number) =>
  `${P}.${fileOf(i).replace(/\.ts$/, "").replace(/\//g, ".")}.doThing${i}`;

/** `count` exported functions; with `chain`, each calls the next. */
function project(count: number, chain = false): FakeProject {
  const nodes: FakeNode[] = [];
  const edges: FakeProject["edges"] = [];
  for (let i = 0; i < count; i++) {
    nodes.push({
      label: "Function",
      name: `doThing${i}`,
      qualified_name: qnOf(i),
      file_path: fileOf(i),
      start_line: 1,
      end_line: 9,
      source: `export function doThing${i}() {}`
    });
    if (chain && i + 1 < count) {
      edges.push({
        type: "CALLS",
        from: qnOf(i),
        to: qnOf(i + 1),
        evidence: {
          strategy: "lsp_ts_import",
          confidence: 0.95,
          candidates: 1,
          callee: `doThing${i + 1}`,
          importance: 4
        }
      });
    }
  }
  return { nodes, edges };
}

/** The tool over the faked graph; `changed` are files the range changed beside the graph's own. */
function extractor(graph: FakeProject, changed: string[] = []) {
  const files = new Set([...graph.nodes.map((n) => n.file_path!), ...changed]);
  const backend = {
    name: "cbm",
    detect: async () => ({ installed: true, binary_path: "/bin/cbm" }),
    extract: async (_root: string, options: any) =>
      collectExtraction(fakeGraph(graph), CONFIG, "cbm", options)
  } as unknown as AnalyzerBackend;
  const spawn: SpawnFn = () =>
    Object.assign(new EventEmitter(), { pid: 60000, unref() {} }) as any;
  const handler = createCodebaseExtractHandler({
    getAnalyzer: async (name) => (name === "cbm" ? backend : undefined),
    discover: async () => ({ found: [], selected: "cbm" }),
    spawn,
    drCommand: { command: "/usr/bin/node", args: ["/opt/dr/dist/cli.js"] },
    isAlive: () => true,
    gitHead: () => head,
    committedChanges: async () => committed,
    codeChanges: async (_root, since) => ({
      base: BASES[since] ?? "0000000",
      changed: files,
      deleted: new Map()
    }),
    codebaseFiles: () => ({ files: [...files], read: () => "" })
  } as CodebaseToolDeps);
  return async (args: Record<string, unknown>) => {
    const result: any = await handler({ rootPath, ...args } as any);
    const text: string = result.content[0].text;
    if (result.isError) throw new Error(text);
    return Object.assign(JSON.parse(text), {
      bytes: Buffer.byteLength(text, "utf-8")
    });
  };
}

async function commit() {
  head = "2222222222222222222222222222222222222222";
  await writeIndexMeta({ ...META, git_head: head }, rootPath, "cbm");
  clearModelCache();
}

const stagedChangesets = async () =>
  (
    await readdir(join(rootPath, "documentation-robotics", "changesets")).catch(
      () => [] as string[]
    )
  ).length;

/** The arguments a step names, as a call takes them: `call codebase_extract with preview: true, since: "main", view: {}.` */
function argsOf(step: string): Record<string, unknown> {
  const written = step.slice(
    step.indexOf("call codebase_extract with ") +
      "call codebase_extract with ".length
  );
  const end = written.indexOf("}", written.indexOf("view: {")) + 1;
  return JSON.parse(`{${written.slice(0, end).replace(/(\w+): /g, '"$1": ')}}`);
}

describe("a run answered in groups names the call that reads its cards (#2757)", () => {
  it("puts the view call first in next, and that call lists the cards", async () => {
    const extract = extractor(project(60));
    const run = await extract({ since: "main" });
    expect(run.undecided.items).toBeUndefined();
    expect(run.next[0]).toStartWith("To read the 60 cards grouped here");
    const read = await extract(argsOf(run.next[0]));
    expect(read.undecided.total).toBe(60);
    expect(read.undecided.items.length).toBeGreaterThan(0);
  });

  it("after a pass narrowed by files, names a view of those files", async () => {
    const extract = extractor(project(60));
    await extract({ since: "main" });
    const pass = await extract({
      changeset: "extract-abc1234..1111111",
      files: ["src/area1"],
      pageSize: 2
    });
    expect(pass.next[0]).toStartWith("To read the 7 cards grouped here");
    const read = await extract(argsOf(pass.next[0]));
    expect(read.undecided.total).toBe(7);
  });
});

describe("a preview names the call that reads the cards it would leave (#2833)", () => {
  it("puts the preview read before the run, and the read stages nothing", async () => {
    const extract = extractor(project(3));
    const preview = await extract({ since: "main", preview: true });
    expect(preview.next[0]).toStartWith("To read the 3 card(s)");
    const read = await extract(argsOf(preview.next[0]));
    expect(read.preview).toBe(true);
    expect(read.undecided.items.map((c: any) => c.symbol)).toEqual([
      "doThing0",
      "doThing1",
      "doThing2"
    ]);
    expect(read.changeset).toBeNull();
    expect(await stagedChangesets()).toBe(0);
  });
});

describe("a preview read follows the since it is given (#2826)", () => {
  it("after a run waiting under another since, reads a preview of this one instead of refusing", async () => {
    const extract = extractor(project(3));
    await extract({ since: "main" });
    const read = await extract({ since: "other", preview: true, view: {} });
    expect(read.scope.since).toBe("other");
    expect(read.undecided.items).toHaveLength(3);
    // The run's own cards still wait under its since.
    expect((await extract({ since: "main", view: {} })).scope.since).toBe(
      "main"
    );
  });

  it("previews again when the saved preview was of another since, and reads the saved one when none is named", async () => {
    const extract = extractor(project(3));
    await extract({ since: "main", preview: true });
    expect(
      (await extract({ since: "other", preview: true, view: {} })).scope.since
    ).toBe("other");
    expect((await extract({ preview: true, view: {} })).scope.since).toBe(
      "other"
    );
    expect(
      (await extract({ since: "main", preview: true, list: "groups" })).scope
        .since
    ).toBe("main");
  });

  it("previews first when there is no saved preview", async () => {
    const extract = extractor(project(3));
    const read = await extract({ since: "main", preview: true, view: {} });
    expect(read.preview).toBe(true);
    expect(read.undecided.items).toHaveLength(3);
  });

  it("has nothing to read for a call that names no run and finds no preview", async () => {
    const extract = extractor(project(3));
    await expect(extract({ preview: true, view: {} })).rejects.toThrow(
      "No preview to read"
    );
  });

  it("reads a preview narrowed by files, in any order, and previews again for the whole range", async () => {
    const extract = extractor(project(20));
    const read = await extract({
      since: "main",
      preview: true,
      files: ["src/area2", "./src/area1"],
      view: {}
    });
    expect(read.undecided.total).toBe(5);
    expect(read.note).toContain('files: ["src/area1","src/area2"]');
    const list = await extract({
      since: "main",
      preview: true,
      files: ["src/area1", "src/area2"],
      list: "groups"
    });
    expect(list.cards).toBe(5);
    const whole = await extract({ since: "main", preview: true, view: {} });
    expect(whole.undecided.total).toBe(20);
    expect(whole.note).not.toContain("files:");
  });

  it("previews again after a commit, and a read naming nothing says to preview, not to run", async () => {
    const graph = project(3);
    const extract = extractor(graph, [fileOf(3), fileOf(4)]);
    await extract({ since: "main", preview: true });
    graph.nodes.push(...project(5).nodes.slice(3));
    await commit();
    const bare = await extract({ preview: true, view: {} });
    expect(bare.undecided.total).toBe(3);
    expect(bare.stale.note).toContain('it had since: "main"');
    const named = await extract({ since: "main", preview: true, view: {} });
    expect(named.undecided.total).toBe(5);
  });
});

describe("a preview read is of the range and narrowing the call names (#2826)", () => {
  /** When the saved preview was made: unchanged means a read didn't preview again. */
  const previewedAt = async () =>
    JSON.parse(
      await readFile(
        join(rootPath, ".dr", "analyzers", "extract", "preview.json"),
        "utf-8"
      )
    ).createdAt as string;

  it("previews the whole range again when the saved preview took a changeset's file limit", async () => {
    const extract = extractor(project(20));
    await extract({
      since: "main",
      files: ["src/area1"],
      changeset: "lim",
      intent: "a limited run",
      decide: [
        {
          where: { name: "doThing1" },
          as: "application.applicationfunction",
          reason: "a function"
        }
      ],
      confirm: true
    });
    await extract({ changeset: "lim", preview: true });
    const limited = await extract({
      changeset: "lim",
      preview: true,
      view: {}
    });
    expect(limited.note).toContain('files: ["src/area1"]');
    const whole = await extract({ since: "main", preview: true, view: {} });
    expect(whole.note).not.toContain("files:");
    expect(whole.undecided.total).toBeGreaterThan(limited.undecided.total);
  });

  it("previews the whole codebase for layers named with no since", async () => {
    const extract = extractor(project(3));
    await extract({ since: "main", layers: ["application"], preview: true });
    const read = await extract({
      layers: ["application"],
      preview: true,
      view: {}
    });
    expect(read.scope.since ?? null).toBeNull();
  });

  it("reads a later page from the saved preview, by the hint of the first", async () => {
    const extract = extractor(project(12));
    const first = await extract({
      since: "main",
      preview: true,
      view: {},
      pageSize: 5
    });
    expect(first.next).toContain(
      "preview: true, view: {}, page: 2, pageSize: 5"
    );
    const at = await previewedAt();
    await Bun.sleep(5);
    const second = await extract({
      preview: true,
      view: {},
      page: 2,
      pageSize: 5
    });
    expect(second.undecided.page).toBe(2);
    expect(await previewedAt()).toBe(at);
  });

  it("reads a preview's decisions by its next step, and previews without them for a read naming since", async () => {
    const extract = extractor(project(3));
    const preview = await extract({
      since: "main",
      preview: true,
      decide: [{ where: { name: "doThing1" }, as: "none", reason: "a helper" }]
    });
    const read = await extract(argsOf(preview.next[0]));
    expect(read.undecided.total).toBe(2);
    expect(read.note).toContain("decisions applied");
    const named = await extract({ since: "main", preview: true, view: {} });
    expect(named.undecided.total).toBe(3);
  });

  it("previews again for a read naming since, never answering it from the saved preview", async () => {
    const graph = project(3);
    const extract = extractor(graph, [fileOf(3)]);
    const call = { since: "main", preview: true, view: {} };
    expect((await extract(call)).undecided.total).toBe(3);
    graph.nodes.push(...project(4).nodes.slice(3));
    expect((await extract(call)).undecided.total).toBe(4);
  });

  it("answers preview reads sent at once each with its own range", async () => {
    const extract = extractor(project(3));
    const reads = await Promise.all(
      ["main", "other"].map((since) =>
        extract({ since, preview: true, view: {} })
      )
    );
    expect(reads.map((r) => r.scope.since)).toEqual(["main", "other"]);
  });

  it("after the base model changed, sends a preview read to a preview of its range", async () => {
    const extract = extractor(project(3));
    const preview = await extract({ since: "main", preview: true });
    // What a landing leaves: the base model is newer than the cards' record.
    await appendFile(
      join(rootPath, "documentation-robotics", "model", "manifest.yaml"),
      "updated: 2030-01-01T00:00:00.000Z\n"
    );
    clearModelCache();
    const read = await extract(argsOf(preview.next[0]));
    expect(read.warning).toContain(
      'it had since: "main"), then read it with preview: true, view: {}'
    );
  });

  it("after the previewed changeset landed, says what the preview had, not a call that is refused", async () => {
    const extract = extractor(project(3));
    await extract({
      since: "main",
      layers: ["application"],
      changeset: "boot",
      intent: "a run",
      purpose: "reconcile",
      decide: [
        {
          where: { name: "doThing1" },
          as: "application.applicationfunction",
          reason: "a function"
        }
      ],
      confirm: true
    });
    await extract({ changeset: "boot", preview: true });
    const model = await Model.load(rootPath, { lazyLoad: false });
    const staging = new StagingAreaManager(model.rootPath, model);
    const landed = await staging.load("boot");
    await staging.commit(model, landed!.id!, { validate: true });
    clearModelCache();
    const read = await extract({ preview: true, view: {} });
    expect(read.warning).toContain(
      'it had changeset: "boot", since: "main", layers: ["application"]'
    );
    const again = await extract({
      since: "main",
      layers: ["application"],
      preview: true,
      view: {}
    });
    expect(again.warning).toBeUndefined();
  });

  it("on an index stale in some files, asks for codebase_index before the call", async () => {
    const extract = extractor(project(3));
    // A commit changed one file the index holds, and nothing re-indexed it.
    head = "2222222222222222222222222222222222222222";
    committed = [fileOf(0)];
    const read = await extract({ since: "main", preview: true, view: {} });
    expect(read.stale.note).toContain(
      'Run codebase_index, then call codebase_extract with preview: true and that preview\'s arguments (it had since: "main")'
    );
  });

  it("on a stale index, asks for codebase_index and the same call, never a run", async () => {
    const extract = extractor(project(20));
    const call = {
      since: "main",
      preview: true,
      files: ["src/area1"],
      view: {}
    };
    await extract(call);
    head = "2222222222222222222222222222222222222222";
    committed = null;
    clearModelCache();
    const refused = await extract(call).then(
      () => "",
      (e: Error) => e.message
    );
    expect(refused).toContain("run codebase_index, then repeat this call");
    expect(refused).not.toContain("indexes first and re-runs");
  });
});

describe('detail: "full" keeps the cards and shortens file lists last (#2809)', () => {
  it("lists every card when the range's files are what is over the budget", async () => {
    const long = "a_role_name_long_enough_to_weigh_".repeat(28);
    const extract = extractor(
      project(3),
      Array.from(
        { length: 200 },
        (_, i) => `ansible/roles/${long}${i}/tasks/main.yml`
      )
    );
    const run = await extract({ since: "main", detail: "full" });
    expect(run.undecided.items).toHaveLength(3);
    expect(run.undecided.detail).toBeUndefined();
    expect(run.foldedForSize).toContain("scope.notRead (first files)");
    expect(run.scope.notRead.notCode.total).toBe(200);
    expect(run.bytes).toBeLessThanOrEqual(40 * 1024);
  });
});

describe("suggested links leave a page for links (#2677)", () => {
  const decideAll = [
    {
      where: { files: "src" },
      as: "application.applicationfunction",
      reason: "all of them"
    }
  ];

  it("names call sites without the project prefix, beside their files", async () => {
    const extract = extractor(project(4, true));
    const run = await extract({
      since: "main",
      decide: decideAll,
      confirm: true,
      detail: "full"
    });
    const [site] = run.suggested.links.items[0].evidence.sites;
    expect(site.from).toStartWith("src.area");
    expect(site.to).toStartWith("src.area");
    expect(site.fromFile).toStartWith("src/area");
  });

  it("after a decide, fills the list's page and names the next one with the limit asked for", async () => {
    const extract = extractor(project(60, true));
    const answer = await extract({
      since: "main",
      decide: decideAll,
      confirm: true,
      list: "suggestedLinks",
      limit: 100
    });
    expect(answer.listRead.total).toBe(59);
    expect(answer.listRead.returned).toBeGreaterThanOrEqual(8);
    expect(answer.listRead.more).toContain("limit: 100 and offset: ");
  });

  for (const detail of ["compact", "full"]) {
    it(`keeps the list to what a ${detail} decide answer leaves of the budget, or half of it`, async () => {
      const extract = extractor(project(60, true));
      const answer = await extract({
        since: "main",
        decide: decideAll,
        confirm: true,
        detail,
        list: "suggestedLinks",
        limit: 100
      });
      const listBytes = Buffer.byteLength(JSON.stringify(answer.listRead));
      const rest = answer.bytes - listBytes;
      expect(listBytes).toBeLessThanOrEqual(
        Math.max(15 * 1024 - rest, 7.5 * 1024) + 256
      );
      expect(answer.listRead.returned).toBeGreaterThan(0);
    });
  }
});

describe('list: "notElements" is narrowed by files (#2473)', () => {
  const reject = async () => {
    const extract = extractor(project(20));
    await extract({ since: "main" });
    await extract({
      since: "main",
      reject: [{ files: "src/**", reason: "not elements" }]
    });
    return extract;
  };

  it("takes a file, a folder or a glob, and says how many are recorded in all", async () => {
    const extract = await reject();
    const all = await extract({ list: "notElements" });
    expect(all.total).toBe(20);
    expect(all.recordedInAll).toBeUndefined();
    const folder = await extract({ list: "notElements", files: ["src/area1"] });
    expect(folder.items.map((i: any) => i.symbol).sort()).toEqual([
      "doThing1",
      "doThing10",
      "doThing19"
    ]);
    expect(folder.total).toBe(3);
    expect(folder.recordedInAll).toBe(20);
    expect(
      (await extract({ list: "notElements", files: ["**/module2.ts"] })).total
    ).toBe(1);
  });

  it("takes one symbol as file#symbol, keeps the filter on the next page, and says when nothing matches", async () => {
    const extract = await reject();
    const one = await extract({
      list: "notElements",
      files: [`${fileOf(1)}#doThing1`]
    });
    expect(one.items.map((i: any) => i.symbol)).toEqual(["doThing1"]);
    const page = await extract({
      list: "notElements",
      files: ["src/area1"],
      limit: 1
    });
    expect(page.more).toContain('files: ["src/area1"]');
    const none = await extract({ list: "notElements", files: ["docs"] });
    expect(none.total).toBe(0);
    expect(none.matchedNothing).toContain("20 are recorded in all");
  });

  it("filters the list beside a reject, and does not narrow a run", async () => {
    const extract = extractor(project(20));
    await extract({ since: "main" });
    const answer = await extract({
      since: "main",
      reject: [{ files: "src/**", reason: "not elements" }],
      list: "notElements",
      files: ["src/area1"]
    });
    expect(answer.total).toBe(3);
  });
});

describe("a read or reject is of the since it names (#2927)", () => {
  const asFunction = (n: number) => ({
    card: `doThing${n}`,
    as: "application.applicationfunction",
    reason: "it is a function of the application"
  });
  const rejectAll = [{ files: "src/**", reason: "not an element" }];
  const rejected = async (extract: ReturnType<typeof extractor>) =>
    (await extract({ list: "notElements" })).total;

  it("takes the run of that range when the checkout has runs of several", async () => {
    const extract = extractor(project(3));
    await extract({ since: "main", decide: [asFunction(0)] });
    await extract({ since: "other", decide: [asFunction(1), asFunction(2)] });
    for (const [since, name, left] of [
      ["main", "extract-abc1234..1111111", 2],
      ["other", "extract-def5678..1111111", 1]
    ] as const) {
      const read = await extract({ since, view: {} });
      expect(read.changeset.name).toBe(name);
      expect(read.scope.since).toBe(since);
      expect(read.undecided.total).toBe(left);
      expect((await extract({ since, list: "groups" })).changeset.name).toBe(
        name
      );
    }
    expect(
      (await extract({ since: "main", reject: rejectAll })).changeset.name
    ).toBe("extract-abc1234..1111111");
  });

  it("reads the cards waiting for that range beside a later run of another that staged", async () => {
    const extract = extractor(project(3));
    await extract({ since: "main" });
    await extract({ since: "other", decide: [asFunction(1)] });
    const read = await extract({ since: "main", view: {} });
    expect(read.changeset).toBeNull();
    expect(read.scope.since).toBe("main");
    // It names no changeset, so an intent beside it makes none.
    const before = await stagedChangesets();
    await extract({ since: "main", view: {}, intent: "Read main" });
    expect(await stagedChangesets()).toBe(before);
  });

  it("refuses a reject naming another range than the run's, and records nothing", async () => {
    const extract = extractor(project(3));
    await extract({ since: "main" });
    for (const preview of [undefined, true]) {
      await expect(
        extract({ since: "other", reject: rejectAll, preview })
      ).rejects.toThrow(
        /No run of since: other is in this checkout to reject from.*since: main.*Nothing was read, recorded, staged or created[^]*call codebase_extract with since: \\"other\\", then send this call again/
      );
    }
    await expect(
      extract({
        since: "other",
        changeset: "extract-abc1234..1111111",
        reject: rejectAll
      })
    ).rejects.toThrow("this call names since: other");
    expect(await rejected(extract)).toBe(0);
    await extract({ since: "main", reject: rejectAll });
    expect(await rejected(extract)).toBe(3);
  });

  it("refuses a read naming another range than a landed or an empty run's", async () => {
    const empty = extractor({ nodes: [], edges: [] });
    await empty({ since: "third" });
    expect((await empty({ since: "third", list: "groups" })).scope.since).toBe(
      "third"
    );
    await expect(empty({ since: "other", list: "groups" })).rejects.toThrow(
      "No run of since: other"
    );
    const named = { changeset: "extract-0000000..1111111", list: "groups" };
    await expect(empty({ ...named, since: "other" })).rejects.toThrow(
      "this call names since: other"
    );

    // A plan made under the empty run's name since holds none of its cards.
    await new StagingAreaManager(rootPath, await Model.load(rootPath)).create(
      "extract-0000000..1111111"
    );
    clearModelCache();
    expect((await empty({ since: "third", list: "groups" })).scope.since).toBe(
      "third"
    );

    const extract = extractor(project(3));
    const made = await extract({ since: "main", decide: [asFunction(0)] });
    const metadata = join(
      rootPath,
      "documentation-robotics/changesets",
      made.changeset.id,
      "metadata.yaml"
    );
    const text = await readFile(metadata, "utf-8");
    expect(text).toMatch(/^status: staged$/m);
    await writeFile(
      metadata,
      text.replace(/^status: staged$/m, "status: recorded")
    );
    clearModelCache();
    const landed = { changeset: made.changeset.name, view: {} };
    expect((await extract({ ...landed, since: "main" })).scope.since).toBe(
      "main"
    );
    await expect(extract({ ...landed, since: "other" })).rejects.toThrow(
      "this call names since: other"
    );
    // Unnamed, a read finds it; a reject can't be recorded on it.
    const read = await extract({ since: "main", view: {} });
    expect(read.changeset.name).toBe(made.changeset.name);
    await expect(extract({ since: "main", reject: rejectAll })).rejects.toThrow(
      "read at 1111111, kept after its plan landed"
    );
  });

  it("refuses, naming since, when no run is of that range", async () => {
    const extract = extractor(project(3));
    // With no run at all, a read says how to make one.
    await expect(extract({ since: "main", view: {} })).rejects.toThrow(
      "No run has been made"
    );
    await extract({ since: "main", decide: [asFunction(0)] });
    await extract({ since: "other", decide: [asFunction(1)] });
    for (const call of [
      { view: {} },
      { list: "groups" },
      { reject: rejectAll }
    ]) {
      await expect(
        extract({ since: "third", purpose: "reconcile", ...call })
      ).rejects.toThrow(
        /No run of since: third is in this checkout[^]*\(since: main, read at 1111111\)[^]*call codebase_extract with since: \\"third\\", purpose: \\"reconcile\\", then/
      );
    }
    expect(await rejected(extract)).toBe(0);
    // The call it names, then the same read.
    await extract({ since: "third", purpose: "reconcile" });
    expect(
      (await extract({ since: "third", purpose: "reconcile", view: {} })).scope
        .since
    ).toBe("third");
  });

  it("previews the range named for a preview read that also rejects", async () => {
    const extract = extractor(project(3));
    await extract({ since: "main", preview: true });
    const read = await extract({
      since: "other",
      preview: true,
      view: {},
      reject: [{ card: `${fileOf(0)}#doThing0`, reason: "not an element" }]
    });
    expect(read.scope.since).toBe("other");
    expect(await rejected(extract)).toBe(0);
  });

  it("refuses a since that names another range once the commit moved", async () => {
    const extract = extractor(project(3));
    BASES["HEAD~1"] = "aaaaaaa";
    const made = await extract({ since: "HEAD~1", decide: [asFunction(0)] });
    const read = { since: "HEAD~1", changeset: made.changeset.name, view: {} };
    expect((await extract(read)).undecided.total).toBe(2);
    await commit();
    BASES["HEAD~1"] = "bbbbbbb";
    await expect(extract(read)).rejects.toThrow(
      "this call names since: HEAD~1 (its run had since: HEAD~1, which starts at aaaaaaa; HEAD~1 starts at bbbbbbb)"
    );
  });
});
