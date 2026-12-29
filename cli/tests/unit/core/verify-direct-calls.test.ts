/**
 * What `changeset_verify` calls matched agrees with the code: a planned link the built side lacks, whose source calls its
 * target, is matched (#2709); a link only the agent's own as-built edit holds is marked unbacked (#2806); and a suggested
 * link nobody decided on an element the build adds is said (#2813). Each with the side where the link stays as it was.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Changeset, type Change } from "../../../src/core/changeset.js";
import { StagingAreaManager } from "../../../src/core/staging-area.js";
import { LOCAL_DECISIONS_FILE } from "../../../src/core/extraction-decisions.js";
import { Model } from "../../../src/core/model.js";
import {
  changesetCreateHandler,
  changesetDeactivateHandler
} from "../../../src/mcp/tools/changeset-lifecycle.js";
import { changesetVerifyHandler } from "../../../src/mcp/tools/changeset-verify.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import {
  applyDirectCalls,
  confidenceOf,
  markUnbackedLinks,
  planFromChangeset,
  undecidedSuggestionsNote,
  verifyChangeset,
  type BuiltRelationship,
  type BuiltSide,
  type VerifyOptions
} from "../../../src/core/changeset-verify.js";

const roots: string[] = [];
afterAll(() =>
  Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })))
);

/** A temporary project holding these files. Each test takes its own: the file's tests may run together. */
async function project(files: Record<string, string>): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "direct-calls-")));
  roots.push(root);
  const tsconfig = JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "bundler",
      strict: true
    }
  });
  for (const [file, text] of Object.entries({
    "tsconfig.json": tsconfig,
    ...files
  })) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), text);
  }
  return root;
}

const SESSION = [
  "export class Session {",
  "  async disagreement(): Promise<string> { return 'a'; }",
  "}",
  "export class Store<T> {",
  "  save(value: T): T { return value; }",
  "}",
  "export function session(): Session { return new Session(); }",
  "export function refusal(name: string): string { return name; }",
  "export function note(text: string): string { return text; }",
  "export interface Saver { refusal(name: string): string }",
  "export type Remote = { [K in keyof Store<string>]: (value: number) => Promise<number> };",
  "export class Job {",
  "  run(): void { this.run(); this.step(); }",
  "  step(): void {}",
  "}",
  "export class Other { run(): void { note('b'); } }",
  "export function makeStore(): Store<string> { return new Store<string>(); }"
].join("\n");

const REGISTRY = [
  'import { Store, note, refusal, session, type Remote, type Saver } from "./session.js";',
  "declare function span(run: () => Promise<void>): void;",
  "export class Registry {",
  "  registerAll(tools: string[]): void {",
  "    const call = () =>",
  "      span(async () => {",
  "        const said = await session().disagreement();",
  "        refusal(said);",
  "      });",
  "    call();",
  "  }",
  "}",
  "export function keeps(names: string[]): string[] {",
  "  return names.map(note);",
  "}",
  "export function typed(run: typeof note): void { void run; }",
  "export function other(saver: Saver): void {",
  "  saver.refusal('a');",
  "}",
  "export function generic(store: Store<string>): void {",
  "  store.save('a');",
  "}",
  "export function outer(): void {",
  "  const inner = () => refusal('a');",
  "  inner();",
  "}",
  "declare function memo(run: () => string): () => string;",
  "export function held(): void {",
  "  const cached = memo(() => refusal('a'));",
  "  cached();",
  "}",
  "export function both(): void {",
  "  const inner = () => refusal('a');",
  "  inner();",
  "  refusal('b');",
  "}",
  "export function remote(client: Remote): void {",
  "  void client.save(1);",
  "}"
].join("\n");

const CASES = [
  'import { makeStore, note, refusal } from "../src/session.js";',
  'describe("suite", () => {',
  '  it("refuses", () => { refusal("a"); });',
  '  it("notes", () => { note("a"); });',
  '  it("saves", () => { makeStore().save("a"); });',
  "});"
].join("\n");

const FILES = {
  "src/session.ts": SESSION,
  "src/registry.ts": REGISTRY,
  "tests/registry.test.ts": CASES,
  "src/tool.py": "def run(): pass\n"
};

/** An element of the plan and the build: its id and the code it names. */
type Sourced = [id: string, file: string, symbol: string];
const fn = (name: string, file: string, symbol: string): Sourced => [
  `application.applicationfunction.${name}`,
  file,
  symbol
];

const REGISTER = fn("register-all", "src/registry.ts", "Registry.registerAll");
const KEEPS = fn("keeps", "src/registry.ts", "keeps");
const TYPED = fn("typed", "src/registry.ts", "typed");
const OTHER = fn("other", "src/registry.ts", "other");
const GENERIC = fn("generic", "src/registry.ts", "generic");
const OUTER = fn("outer", "src/registry.ts", "outer");
const DISAGREEMENT = fn(
  "disagreement",
  "src/session.ts",
  "Session.disagreement"
);
const REFUSAL = fn("refusal", "src/session.ts", "refusal");
const NOTE = fn("note", "src/session.ts", "note");
const SAVE = fn("save", "src/session.ts", "Store.save");
const STORE: Sourced = [
  "application.applicationcomponent.store",
  "src/session.ts",
  "Store"
];
const INNER = fn("inner", "src/registry.ts", "inner");
const CACHED = fn("cached", "src/registry.ts", "cached");
const HELD = fn("held", "src/registry.ts", "held");
const BOTH = fn("both", "src/registry.ts", "both");
const REMOTE = fn("remote", "src/registry.ts", "remote");
const JOB: Sourced = [
  "application.applicationcomponent.job",
  "src/session.ts",
  "Job"
];
const JOB_SERVICE: Sourced = [
  "application.applicationservice.job-service",
  "src/session.ts",
  "Job"
];
const RUN = fn("run", "src/session.ts", "Job.run");
const STEP = fn("step", "src/session.ts", "Job.step");
const ANY_RUN = fn("any-run", "src/session.ts", "run");
const sketch = (name: string): Sourced => [
  `testing.testcasesketch.${name}`,
  "tests/registry.test.ts",
  `suite > ${name}`
];

const snapshot = ([id, file, symbol]: Sourced) => {
  const [layer, type, ...rest] = id.split(".");
  return {
    id,
    path: id,
    layer_id: layer,
    type,
    name: rest.join("."),
    attributes: {},
    source_reference: { provenance: "extracted", locations: [{ file, symbol }] }
  };
};
const element = (sourced: Sourced): Change => ({
  type: "add",
  elementId: sourced[0],
  layerName: sourced[0].split(".")[0],
  after: snapshot(sourced)
});

type Link = [source: Sourced, predicate: string, target: Sourced];
const key = ([source, predicate, target]: Link) =>
  `${source[0]}::${predicate}::${target[0]}`;
const added = (link: Link): Change => {
  const [source, predicate, target] = link;
  const record = {
    source: source[0],
    predicate,
    target: target[0],
    layer: "application"
  };
  return {
    type: "relationship-add",
    elementId: key(link),
    layerName: "application",
    after: record
  };
};

const planOf = (elements: Sourced[], links: Link[]) =>
  planFromChangeset(
    new Changeset({
      id: "plan-id",
      name: "plan",
      created: "2026-11-01T00:00:00Z",
      modified: "2026-11-01T00:00:00Z",
      status: "staged",
      baseSnapshot: "x",
      changes: [...elements.map(element), ...links.map(added)].map((c, i) => ({
        ...c,
        sequenceNumber: i
      }))
    })
  );

const relationship = ([
  source,
  predicate,
  target
]: Link): BuiltRelationship => ({
  source: source[0],
  predicate,
  target: target[0],
  change: "added"
});

const builtOf = (elements: Sourced[], links: Link[] = []): BuiltSide => {
  const built = elements.map((sourced) => {
    const { id, layer_id, type, name, source_reference } = snapshot(sourced);
    return {
      id,
      layer: layer_id,
      type,
      name,
      attributes: {},
      sourceReference: source_reference as never,
      change: "added" as const
    };
  });
  const relationships = links.map(relationship);
  return {
    label: "as-built",
    kind: "changeset",
    elements: built,
    relationships,
    changedElements: built,
    changedRelationships: relationships,
    notes: []
  };
};

/** Verifies a plan of these links against a build that has the elements and none of the links. */
async function calls(
  elements: Sourced[],
  links: Link[],
  options: VerifyOptions = {},
  builtElements = elements,
  rejected?: Set<string>
) {
  const root = await project(FILES);
  const plan = planOf(elements, links);
  const built = builtOf(builtElements);
  const report = verifyChangeset(plan, built, options);
  applyDirectCalls(report, plan, built, root, rejected);
  return report;
}

describe("a planned link the source's code calls (#2709)", () => {
  it("matches a call written in the source's own closures, a method on a returned instance among them", async () => {
    const report = await calls(
      [REGISTER, DISAGREEMENT, REFUSAL],
      [
        [REGISTER, "depends-on", DISAGREEMENT],
        [REGISTER, "depends-on", REFUSAL]
      ]
    );
    expect(
      report.relationships.matched.map((m) => [m.built.target, m.match])
    ).toEqual([
      [DISAGREEMENT[0], "exact"],
      [REFUSAL[0], "exact"]
    ]);
    expect(report.relationships.matched[1].reason).toContain(
      "Registry.registerAll calls refusal (src/registry.ts:8, `refusal`)"
    );
    expect(report.relationships.unverifiable).toEqual([]);
    expect(report.summary.relationships).toMatchObject({
      planned: 2,
      matched: 2,
      unverifiable: 0
    });
    expect(report.summary.relationships.notFoundInBuild).toBeUndefined();
    expect(report.notes.join(" ")).toContain(
      "2 planned links the built side doesn't hold are matched from the code"
    );
  });

  it("takes a link extraction suggested off suggestedToCheck, and matches a member of a generic class and its class", async () => {
    const links: Link[] = [
      [GENERIC, "depends-on", SAVE],
      [GENERIC, "uses", STORE]
    ];
    const report = await calls([GENERIC, SAVE, STORE], links, {
      suggested: { links: new Set([key(links[0])]), deletes: new Set() }
    });
    expect(report.relationships.matched).toHaveLength(2);
    expect(report.relationships.suggestedToCheck).toBeUndefined();
    expect(report.summary.relationships.suggestedToCheck).toBeUndefined();
  });

  it("leaves a link no call shows: a function passed or named as a type, another type's method of the name, another predicate", async () => {
    const report = await calls(
      [KEEPS, TYPED, OTHER, NOTE, REFUSAL, REGISTER],
      [
        [KEEPS, "depends-on", NOTE],
        [TYPED, "depends-on", NOTE],
        [OTHER, "depends-on", REFUSAL],
        [REGISTER, "serves", REFUSAL]
      ]
    );
    expect(report.relationships.matched).toEqual([]);
    expect(report.relationships.unverifiable).toHaveLength(4);
  });

  it("leaves a call a hook holds under another element's name, and counts the source's own call beside it", async () => {
    const hooked = await calls(
      [HELD, CACHED, REFUSAL],
      [[HELD, "depends-on", REFUSAL]]
    );
    expect(hooked.relationships.matched).toEqual([]);
    const both = await calls(
      [BOTH, INNER, REFUSAL],
      [[BOTH, "depends-on", REFUSAL]]
    );
    expect(both.relationships.matched.map((m) => m.reason)).toEqual([
      expect.stringContaining("`refusal`")
    ]);
  });

  it("leaves a link between the same code, or a class and its own member", async () => {
    // Without the member's own element beside them, so that only the code rules the link out.
    for (const [elements, link] of [
      [
        [JOB, JOB_SERVICE],
        [JOB, "uses", JOB_SERVICE]
      ],
      [
        [JOB, STEP],
        [JOB, "uses", STEP]
      ],
      [
        [RUN, JOB],
        [RUN, "depends-on", JOB]
      ]
    ] as Array<[Sourced[], Link]>) {
      expect((await calls(elements, [link])).relationships.matched).toEqual([]);
    }
    // A member calling another member is a call of it.
    const sibling = await calls([RUN, STEP], [[RUN, "depends-on", STEP]]);
    expect(sibling.relationships.matched).toHaveLength(1);
  });

  it("leaves a link whose symbol two declarations share, and a mapped type's member of the name", async () => {
    const shared = await calls(
      [ANY_RUN, NOTE, STEP],
      [
        [ANY_RUN, "depends-on", NOTE],
        [ANY_RUN, "depends-on", STEP]
      ]
    );
    expect(shared.relationships.matched).toEqual([]);
    // The target's side is read the same way.
    expect(
      (await calls([RUN, ANY_RUN], [[RUN, "depends-on", ANY_RUN]]))
        .relationships.matched
    ).toEqual([]);
    const mapped = await calls(
      [REMOTE, SAVE, STORE],
      [
        [REMOTE, "depends-on", SAVE],
        [REMOTE, "uses", STORE]
      ]
    );
    expect(mapped.relationships.matched).toEqual([]);
  });

  it("reads only the code the build names, never the code the plan names for an element that moved", async () => {
    const root = await project(FILES);
    const moved: Sourced = [REFUSAL[0], "src/session.ts", "note"];
    const plan = planOf(
      [REGISTER, REFUSAL],
      [[REGISTER, "depends-on", REFUSAL]]
    );
    const built = builtOf([REGISTER, moved]);
    const report = verifyChangeset(plan, built);
    applyDirectCalls(report, plan, built, root);
    expect(report.relationships.matched).toEqual([]);
  });

  it("leaves a call of code that both ends name", async () => {
    const root = await project(FILES);
    const plan = planOf([BOTH, REFUSAL], [[BOTH, "depends-on", REFUSAL]]);
    const built = builtOf([BOTH, REFUSAL]);
    built.elements[0].sourceReference!.locations.push({
      file: "src/session.ts",
      symbol: "refusal"
    });
    const report = verifyChangeset(plan, built);
    applyDirectCalls(report, plan, built, root);
    expect(report.relationships.matched).toEqual([]);

    // Nor a call that code both ends name makes into the target's own.
    const shared = planOf([KEEPS, REFUSAL], [[KEEPS, "depends-on", REFUSAL]]);
    const sharing = builtOf([KEEPS, REFUSAL]);
    for (const element of sharing.elements)
      element.sourceReference!.locations.push({
        file: "src/registry.ts",
        symbol: "both"
      });
    const from = verifyChangeset(shared, sharing);
    applyDirectCalls(from, shared, sharing, root);
    expect(from.relationships.matched).toEqual([]);
  });

  it("leaves a link the build changed to another predicate, and names one the build holds beside it", async () => {
    const root = await project(FILES);
    const plan = planOf([REGISTER, REFUSAL], [[REGISTER, "uses", REFUSAL]]);
    const built = builtOf(
      [REGISTER, REFUSAL],
      [[REGISTER, "depends-on", REFUSAL]]
    );
    const report = verifyChangeset(plan, built);
    applyDirectCalls(report, plan, built, root);
    expect(report.relationships.matched).toEqual([]);
    expect(report.relationships.divergent).toHaveLength(1);

    const beside = builtOf(
      [REGISTER, REFUSAL],
      [[REFUSAL, "flows-to", REGISTER]]
    );
    beside.changedRelationships = [];
    const said = verifyChangeset(plan, beside);
    applyDirectCalls(said, plan, beside, root);
    expect(said.relationships.matched.map((m) => m.reason)).toEqual([
      expect.stringContaining(
        `The built side also holds ${REFUSAL[0]} --flows-to--> ${REGISTER[0]}`
      )
    ]);
  });

  it("leaves a link outside a limited record", async () => {
    const root = await project(FILES);
    const plan = planOf([], [[REGISTER, "depends-on", REFUSAL]]);
    const built = builtOf([REGISTER, REFUSAL]);
    built.changedElements = [];
    const report = verifyChangeset(plan, built, {
      limitedTo: ["src/other.ts"]
    });
    applyDirectCalls(report, plan, built, root);
    expect(report.relationships.matched).toEqual([]);
    expect(report.relationships.unverifiable).toHaveLength(1);
  });

  it("leaves a link recorded as not in the code, and gives the call to settle it by", async () => {
    const link: Link = [REGISTER, "depends-on", REFUSAL];
    const report = await calls(
      [REGISTER, REFUSAL],
      [link],
      {},
      [REGISTER, REFUSAL],
      new Set([key(link)])
    );
    expect(report.relationships.matched).toEqual([]);
    expect([
      ...report.relationships.missing,
      ...report.relationships.unverifiable
    ]).toHaveLength(1);
    expect(report.notes.join(" ")).toMatch(
      /Recorded as not in the code.*Registry\.registerAll calls refusal \(src\/registry\.ts:8/
    );
  });

  it("leaves a link whose target the build doesn't have", async () => {
    const report = await calls(
      [REGISTER, REFUSAL],
      [[REGISTER, "depends-on", REFUSAL]],
      {},
      [REGISTER]
    );
    expect(report.relationships.matched).toEqual([]);
    expect(report.relationships.missing).toHaveLength(1);
  });

  it("leaves a call written in a function another element names to that element", async () => {
    const report = await calls(
      [OUTER, INNER, REFUSAL],
      [[OUTER, "depends-on", REFUSAL]]
    );
    expect(report.relationships.matched).toEqual([]);
    const alone = await calls(
      [OUTER, REFUSAL],
      [[OUTER, "depends-on", REFUSAL]]
    );
    expect(alone.relationships.matched).toHaveLength(1);
  });
});

describe("a link only the agent's own as-built edit holds (#2806)", () => {
  const CALLED: Link = [REGISTER, "depends-on", REFUSAL];
  const NAMED: Link = [KEEPS, "depends-on", NOTE];
  const NOT_THERE: Link = [OTHER, "depends-on", REFUSAL];
  const SUGGESTED: Link = [OUTER, "depends-on", NOTE];
  const ACCEPTED: Link = [TYPED, "depends-on", REFUSAL];
  const ELEMENTS = [REGISTER, REFUSAL, KEEPS, NOTE, OTHER, OUTER, TYPED];
  const LINKS = [CALLED, NAMED, NOT_THERE, SUGGESTED, ACCEPTED];

  it("marks only the hand-added link nothing backs, counts it and lowers the confidence", async () => {
    const root = await project(FILES);
    const plan = planOf(ELEMENTS, LINKS);
    const built = builtOf(ELEMENTS, LINKS);
    const report = verifyChangeset(plan, built);
    markUnbackedLinks(
      report,
      plan,
      built,
      LINKS.map((link) => ({
        type: "relationship-add" as const,
        elementId: key(link),
        ...(link === ACCEPTED
          ? { origin: { by: "agent" as const, suggestedBy: "edge:CALLS" } }
          : {})
      })),
      new Set([key(SUGGESTED)]),
      root
    );
    expect(
      report.relationships.matched
        .filter((m) => m.unbacked)
        .map((m) => m.built.source)
    ).toEqual([OTHER[0]]);
    expect(
      report.relationships.matched.find((m) => m.unbacked)!.reason
    ).toContain("only your own edit of the as-built changeset holds this link");
    expect(
      report.relationships.matched.find((m) => m.unbacked)!.reason
    ).toContain("the code read doesn't show it");
    expect(report.summary.relationships).toMatchObject({
      matched: 5,
      unbacked: 1
    });
    const confidence = confidenceOf(report);
    expect(confidence.level).toBe("medium");
    expect(confidence.because.join(" ")).toContain(
      "1 matched link(s) are held only by your own edit"
    );
  });

  it("says the code couldn't show a link to an element that names no code", async () => {
    const root = await project(FILES);
    const goal: Sourced = ["motivation.goal.faster", "", ""];
    const link: Link = [REGISTER, "supports-goals", goal];
    const plan = planOf([REGISTER, goal], [link]);
    const built = builtOf([REGISTER, goal], [link]);
    built.elements[1].sourceReference = undefined;
    plan.elements[1].sourceReference = undefined;
    const report = verifyChangeset(plan, built);
    markUnbackedLinks(
      report,
      plan,
      built,
      [{ type: "relationship-add", elementId: key(link) }],
      new Set(),
      root
    );
    expect(report.relationships.matched[0].reason).toContain(
      "the code read can't show it"
    );
  });

  it("reads a tests link's case: a hand-added one by what it refers to, a hand-staged delete by whether it still does", async () => {
    const root = await project(FILES);
    const tested: Link = [sketch("refuses"), "tests", REFUSAL];
    const other: Link = [sketch("notes"), "tests", REFUSAL];
    const elements = [sketch("refuses"), sketch("notes"), REFUSAL];
    const plan = planOf(elements, [tested, other]);
    const built = builtOf(elements, [tested, other]);
    const report = verifyChangeset(plan, built);
    const adds = [tested, other].map((link) => ({
      type: "relationship-add" as const,
      elementId: key(link)
    }));
    markUnbackedLinks(report, plan, built, adds, new Set(), root);
    expect(
      report.relationships.matched.map((m) => [m.built.source, !!m.unbacked])
    ).toEqual([
      [tested[0][0], false],
      [other[0][0], true]
    ]);
    expect(report.relationships.matched[1].reason).toContain(
      "the code read doesn't show it"
    );

    const deletes = planFromChangeset(
      new Changeset({
        id: "plan-id",
        name: "plan",
        created: "2026-11-01T00:00:00Z",
        modified: "2026-11-01T00:00:00Z",
        status: "staged",
        baseSnapshot: "x",
        changes: [tested, other].map((link, i) => ({
          type: "relationship-delete" as const,
          elementId: key(link),
          layerName: "testing",
          before: {
            source: link[0][0],
            predicate: link[1],
            target: link[2][0],
            layer: "testing"
          },
          sequenceNumber: i
        }))
      })
    );
    const without = builtOf(elements);
    without.changedRelationships = [tested, other].map((link) => ({
      ...relationship(link),
      change: "deleted" as const
    }));
    const deleted = verifyChangeset(deletes, without);
    const staged = [tested, other].map((link) => ({
      type: "relationship-delete" as const,
      elementId: key(link)
    }));
    markUnbackedLinks(deleted, deletes, without, staged, new Set(), root);
    expect(
      deleted.relationships.matched.map((m) => [m.built.source, !!m.unbacked])
    ).toEqual([
      [tested[0][0], true],
      [other[0][0], false]
    ]);
  });

  it("takes a factory's result as reaching the target, and a target it can't read as nothing shown", async () => {
    const root = await project(FILES);
    const made: Link = [sketch("saves"), "tests", STORE];
    const unread: Link = [
      sketch("notes"),
      "tests",
      fn("tool", "src/tool.py", "run")
    ];
    const elements = [made[0], unread[0], STORE, unread[2]];
    const plan = planOf(elements, [made, unread]);
    const built = builtOf(elements, [made]);
    const report = verifyChangeset(plan, built);
    markUnbackedLinks(
      report,
      plan,
      built,
      [{ type: "relationship-add", elementId: key(made) }],
      new Set(),
      root
    );
    expect(report.relationships.matched.map((m) => !!m.unbacked)).toEqual([
      false
    ]);

    const deletes = planFromChangeset(
      new Changeset({
        id: "plan-id",
        name: "plan",
        created: "2026-11-01T00:00:00Z",
        modified: "2026-11-01T00:00:00Z",
        status: "staged",
        baseSnapshot: "x",
        changes: [made, unread].map((link, i) => ({
          type: "relationship-delete" as const,
          elementId: key(link),
          layerName: "testing",
          before: {
            source: link[0][0],
            predicate: link[1],
            target: link[2][0],
            layer: "testing"
          },
          sequenceNumber: i
        }))
      })
    );
    const without = builtOf(elements);
    without.changedRelationships = [made, unread].map((link) => ({
      ...relationship(link),
      change: "deleted" as const
    }));
    const deleted = verifyChangeset(deletes, without);
    const staged = [made, unread].map((link) => ({
      type: "relationship-delete" as const,
      elementId: key(link)
    }));
    markUnbackedLinks(deleted, deletes, without, staged, new Set(), root);
    expect(
      deleted.relationships.matched.map((m) => [m.built.source, !!m.unbacked])
    ).toEqual([
      [made[0][0], true],
      [unread[0][0], true]
    ]);
    expect(deleted.relationships.matched[1].reason).toContain(
      "the code read can't show it gone"
    );

    // A location of the target that the build removed is gone, not unread.
    const part = fn("part", "src/session.ts", "removedFn");
    const dropped: Link = [sketch("notes"), "tests", part];
    const partly = builtOf([dropped[0], part]);
    partly.elements[1].sourceReference!.locations.push({
      file: "src/session.ts",
      symbol: "refusal"
    });
    partly.changedRelationships = [
      { ...relationship(dropped), change: "deleted" }
    ];
    const removal = planFromChangeset(
      new Changeset({
        id: "plan-id",
        name: "plan",
        created: "2026-11-01T00:00:00Z",
        modified: "2026-11-01T00:00:00Z",
        status: "staged",
        baseSnapshot: "x",
        changes: [
          {
            type: "relationship-delete",
            elementId: key(dropped),
            layerName: "testing",
            before: {
              source: dropped[0][0],
              predicate: "tests",
              target: part[0],
              layer: "testing"
            },
            sequenceNumber: 0
          }
        ]
      })
    );
    const said = verifyChangeset(removal, partly);
    markUnbackedLinks(
      said,
      removal,
      partly,
      [{ type: "relationship-delete", elementId: key(dropped) }],
      new Set(),
      root
    );
    expect(said.relationships.matched.map((m) => !!m.unbacked)).toEqual([
      false
    ]);
  });

  it("says nothing of a build with no hand-added link", async () => {
    const root = await project(FILES);
    const plan = planOf(ELEMENTS, LINKS);
    const built = builtOf(ELEMENTS, LINKS);
    const report = verifyChangeset(plan, built);
    markUnbackedLinks(report, plan, built, [], new Set(), root);
    expect(report.summary.relationships.unbacked).toBeUndefined();
  });

  it("marks a hand-staged delete the code still calls, and not one it no longer has", async () => {
    const root = await project(FILES);
    const gone: Link = [KEEPS, "depends-on", REFUSAL];
    const changes = [CALLED, gone].map((link) => ({
      type: "relationship-delete" as const,
      elementId: key(link)
    }));
    const plan = planFromChangeset(
      new Changeset({
        id: "plan-id",
        name: "plan",
        created: "2026-11-01T00:00:00Z",
        modified: "2026-11-01T00:00:00Z",
        status: "staged",
        baseSnapshot: "x",
        changes: [CALLED, gone].map((link, i) => ({
          type: "relationship-delete",
          elementId: key(link),
          layerName: "application",
          before: {
            source: link[0][0],
            predicate: link[1],
            target: link[2][0],
            layer: "application"
          },
          sequenceNumber: i
        }))
      })
    );
    const built = builtOf([REGISTER, KEEPS, REFUSAL]);
    built.changedRelationships = [CALLED, gone].map((link) => ({
      ...relationship(link),
      change: "deleted" as const
    }));
    // The plan's ends are elements it leaves alone: the build has them as the model does.
    const report = verifyChangeset(plan, built);
    markUnbackedLinks(report, plan, built, changes, new Set(), root);
    expect(
      report.relationships.matched.map((m) => [m.built.source, !!m.unbacked])
    ).toEqual([
      [REGISTER[0], true],
      [KEEPS[0], false]
    ]);
  });
});

describe("a suggested link nobody decided (#2813)", () => {
  it("is said when it names an element the build adds and no list holds it", async () => {
    const planned: Link = [REGISTER, "depends-on", REFUSAL];
    const undecided: Link = [REGISTER, "depends-on", NOTE];
    const elsewhere: Link = [KEEPS, "depends-on", TYPED];
    const plan = planOf([REGISTER, REFUSAL], [planned]);
    const built = builtOf([REGISTER, REFUSAL], [planned]);
    const report = verifyChangeset(plan, built);
    const before = report.notes.length;
    undecidedSuggestionsNote(
      report,
      plan,
      built,
      new Set([key(planned), key(undecided), key(elsewhere)])
    );
    expect(report.notes.slice(before)).toEqual([
      expect.stringContaining(
        `1 link extraction suggested and nobody decided names an element this build adds`
      )
    ]);
    expect(report.notes.at(-1)).toContain(
      `${REGISTER[0]} --depends-on--> ${NOTE[0]}`
    );
    expect(report.notes.at(-1)).not.toContain(TYPED[0]);
  });

  it("names the first five and counts the rest", async () => {
    const plan = planOf([REGISTER], []);
    const built = builtOf([REGISTER]);
    const report = verifyChangeset(plan, built);
    undecidedSuggestionsNote(
      report,
      plan,
      built,
      new Set(
        [1, 2, 3, 4, 5, 6, 7].map(
          (n) =>
            `${REGISTER[0]}::depends-on::application.applicationfunction.t${n}`
        )
      )
    );
    expect(report.notes.at(-1)).toContain("7 links extraction suggested");
    expect(report.notes.at(-1)).toContain("and 2 more");
    expect(report.notes.at(-1)).not.toContain(".t6");
  });
});

describe("through changeset_verify", () => {
  const CALLER = "application.applicationfunction.caller";
  const CALLEE = "application.applicationfunction.callee";
  const OTHERS = "application.applicationfunction.bystander";
  const parsed = (result: any): any => {
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };

  async function seed(): Promise<string> {
    const root = await project({
      "src/code.ts":
        "export function callee(): void {}\nexport function caller(): void { callee(); }\nexport function bystander(): void {}\n"
    });
    clearModelCache();
    await Model.init(root, { name: "Calls", version: "0.1.0" });
    for (const symbol of ["caller", "callee", "bystander"]) {
      parsed(
        await modelAddHandler({
          layer: "application",
          type: "applicationfunction",
          name: symbol,
          description: `The ${symbol}.`,
          sourceFile: "src/code.ts",
          sourceSymbol: symbol,
          sourceProvenance: "extracted",
          rootPath: root
        } as any)
      );
    }
    return root;
  }

  async function changeset(
    rootPath: string,
    name: string,
    links: Array<[string, string]>
  ): Promise<void> {
    parsed(await changesetCreateHandler({ name, rootPath } as any));
    for (const [source, target] of links)
      parsed(
        await relationshipAddHandler({
          source,
          predicate: "depends-on",
          target,
          rootPath
        } as any)
      );
  }

  it("matches a call against an as-built changeset and not against the base, and marks a hand-added link", async () => {
    const rootPath = await seed();
    await changeset(rootPath, "the-plan", [
      [CALLER, CALLEE],
      [OTHERS, CALLEE]
    ]);
    parsed(await changesetDeactivateHandler({ rootPath } as any));
    await changeset(rootPath, "as-built", [[OTHERS, CALLEE]]);

    const report = parsed(
      await changesetVerifyHandler({
        detail: "full",
        changeset: "the-plan",
        against: { changeset: "as-built" },
        rootPath
      } as any)
    );
    expect(
      report.relationships.matched.map((m: any) => [
        m.built.source,
        !!m.unbacked
      ])
    ).toEqual(
      expect.arrayContaining([
        [CALLER, false],
        [OTHERS, true]
      ])
    );
    expect(report.summary.relationships).toMatchObject({
      matched: 2,
      unbacked: 1
    });

    const base = parsed(
      await changesetVerifyHandler({
        detail: "full",
        changeset: "the-plan",
        against: { base: true },
        rootPath
      } as any)
    );
    expect(base.relationships.matched).toEqual([]);
  });

  it("leaves a link the repository records as not in the code", async () => {
    const rootPath = await seed();
    await changeset(rootPath, "the-plan", [[CALLER, CALLEE]]);
    parsed(await changesetDeactivateHandler({ rootPath } as any));
    await changeset(rootPath, "as-built", [[OTHERS, CALLEE]]);
    await mkdir(join(rootPath, LOCAL_DECISIONS_FILE, ".."), {
      recursive: true
    });
    await writeFile(
      join(rootPath, LOCAL_DECISIONS_FILE),
      JSON.stringify({
        notRelationships: { [`${CALLER}::depends-on::${CALLEE}`]: {} }
      })
    );
    const report = parsed(
      await changesetVerifyHandler({
        detail: "full",
        changeset: "the-plan",
        against: { changeset: "as-built" },
        rootPath
      } as any)
    );
    expect(report.relationships.matched).toEqual([]);
    expect(JSON.stringify(report.notes)).toContain(
      "Recorded as not in the code"
    );
  });

  it("keeps who staged a link when model_rename moves it, so an accepted suggestion doesn't read as a hand edit", async () => {
    const rootPath = await seed();
    await changeset(rootPath, "as-built", []);
    const model = await Model.load(rootPath, { lazyLoad: false });
    const manager = new StagingAreaManager(rootPath, model);
    const active = (await manager.getActiveId())!;
    const origin = { by: "agent" as const, suggestedBy: "edge:CALLS" };
    await manager.stageMany(active, [
      {
        type: "relationship-add",
        elementId: `${CALLER}::depends-on::${CALLEE}`,
        layerName: "application",
        after: {
          source: CALLER,
          predicate: "depends-on",
          target: CALLEE,
          layer: "application"
        },
        origin
      }
    ]);
    clearModelCache();
    parsed(
      await modelUpdateHandler({
        id: CALLEE,
        newId: "application.applicationfunction.called",
        rootPath
      } as any)
    );
    const staged = (await manager.load(active))!.changes.filter(
      (c) => c.type === "relationship-add"
    );
    expect(staged.map((c) => [c.elementId, c.origin])).toEqual([
      [`${CALLER}::depends-on::application.applicationfunction.called`, origin]
    ]);
  });
});
