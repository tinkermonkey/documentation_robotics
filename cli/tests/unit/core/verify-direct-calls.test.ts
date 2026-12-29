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
import {
  applyDirectCalls,
  confidenceOf,
  markUnbackedLinks,
  planFromChangeset,
  undecidedSuggestionsNote,
  verifyChangeset,
  type BuiltRelationship,
  type BuiltSide,
  type VerifyOptions,
} from "../../../src/core/changeset-verify.js";

const roots: string[] = [];
afterAll(() => Promise.all(roots.map((r) => rm(r, { recursive: true, force: true }))));

/** A temporary project holding these files. Each test takes its own: the file's tests may run together. */
async function project(files: Record<string, string>): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "direct-calls-")));
  roots.push(root);
  const tsconfig = JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler", strict: true } });
  for (const [file, text] of Object.entries({ "tsconfig.json": tsconfig, ...files })) {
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
].join("\n");

const REGISTRY = [
  'import { Store, note, refusal, session, type Saver } from "./session.js";',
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
].join("\n");

const FILES = { "src/session.ts": SESSION, "src/registry.ts": REGISTRY };

/** An element of the plan and the build: its id and the code it names. */
type Sourced = [id: string, file: string, symbol: string];
const fn = (name: string, file: string, symbol: string): Sourced => [`application.applicationfunction.${name}`, file, symbol];

const REGISTER = fn("register-all", "src/registry.ts", "Registry.registerAll");
const KEEPS = fn("keeps", "src/registry.ts", "keeps");
const TYPED = fn("typed", "src/registry.ts", "typed");
const OTHER = fn("other", "src/registry.ts", "other");
const GENERIC = fn("generic", "src/registry.ts", "generic");
const OUTER = fn("outer", "src/registry.ts", "outer");
const DISAGREEMENT = fn("disagreement", "src/session.ts", "Session.disagreement");
const REFUSAL = fn("refusal", "src/session.ts", "refusal");
const NOTE = fn("note", "src/session.ts", "note");
const SAVE = fn("save", "src/session.ts", "Store.save");
const STORE: Sourced = ["application.applicationcomponent.store", "src/session.ts", "Store"];
const INNER = fn("inner", "src/registry.ts", "inner");

const snapshot = ([id, file, symbol]: Sourced) => {
  const [layer, type, ...rest] = id.split(".");
  return { id, path: id, layer_id: layer, type, name: rest.join("."), attributes: {}, source_reference: { provenance: "extracted", locations: [{ file, symbol }] } };
};
const element = (sourced: Sourced): Change => ({ type: "add", elementId: sourced[0], layerName: sourced[0].split(".")[0], after: snapshot(sourced) });

type Link = [source: Sourced, predicate: string, target: Sourced];
const key = ([source, predicate, target]: Link) => `${source[0]}::${predicate}::${target[0]}`;
const added = (link: Link): Change => {
  const [source, predicate, target] = link;
  const record = { source: source[0], predicate, target: target[0], layer: "application" };
  return { type: "relationship-add", elementId: key(link), layerName: "application", after: record };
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
      changes: [...elements.map(element), ...links.map(added)].map((c, i) => ({ ...c, sequenceNumber: i })),
    })
  );

const relationship = ([source, predicate, target]: Link): BuiltRelationship => ({ source: source[0], predicate, target: target[0], change: "added" });

const builtOf = (elements: Sourced[], links: Link[] = []): BuiltSide => {
  const built = elements.map((sourced) => {
    const { id, layer_id, type, name, source_reference } = snapshot(sourced);
    return { id, layer: layer_id, type, name, attributes: {}, sourceReference: source_reference as never, change: "added" as const };
  });
  const relationships = links.map(relationship);
  return { label: "as-built", kind: "changeset", elements: built, relationships, changedElements: built, changedRelationships: relationships, notes: [] };
};

/** Verifies a plan of these links against a build that has the elements and none of the links. */
async function calls(elements: Sourced[], links: Link[], options: VerifyOptions = {}, builtElements = elements) {
  const root = await project(FILES);
  const plan = planOf(elements, links);
  const built = builtOf(builtElements);
  const report = verifyChangeset(plan, built, options);
  applyDirectCalls(report, plan, built, root);
  return report;
}

describe("a planned link the source's code calls (#2709)", () => {
  it("matches a call written in the source's own closures, a method on a returned instance among them", async () => {
    const report = await calls(
      [REGISTER, DISAGREEMENT, REFUSAL],
      [
        [REGISTER, "depends-on", DISAGREEMENT],
        [REGISTER, "depends-on", REFUSAL],
      ]
    );
    expect(report.relationships.matched.map((m) => [m.built.target, m.match])).toEqual([
      [DISAGREEMENT[0], "exact"],
      [REFUSAL[0], "exact"],
    ]);
    expect(report.relationships.matched[1].reason).toContain("Registry.registerAll calls refusal (src/registry.ts:8, `refusal`)");
    expect(report.relationships.unverifiable).toEqual([]);
    expect(report.summary.relationships).toMatchObject({ planned: 2, matched: 2, unverifiable: 0 });
    expect(report.summary.relationships.notFoundInBuild).toBeUndefined();
    expect(report.notes.join(" ")).toContain("2 planned links the built side doesn't hold are matched from the code");
  });

  it("takes a link extraction suggested off suggestedToCheck, and matches a member of a generic class and its class", async () => {
    const links: Link[] = [
      [GENERIC, "depends-on", SAVE],
      [GENERIC, "uses", STORE],
    ];
    const report = await calls([GENERIC, SAVE, STORE], links, { suggested: { links: new Set([key(links[0])]), deletes: new Set() } });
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
        [REGISTER, "serves", REFUSAL],
      ]
    );
    expect(report.relationships.matched).toEqual([]);
    expect(report.relationships.unverifiable).toHaveLength(4);
  });

  it("leaves a link whose target the build doesn't have", async () => {
    const report = await calls([REGISTER, REFUSAL], [[REGISTER, "depends-on", REFUSAL]], {}, [REGISTER]);
    expect(report.relationships.matched).toEqual([]);
    expect(report.relationships.missing).toHaveLength(1);
  });

  it("leaves a call written in a function another element names to that element", async () => {
    const report = await calls([OUTER, INNER, REFUSAL], [[OUTER, "depends-on", REFUSAL]]);
    expect(report.relationships.matched).toEqual([]);
    const alone = await calls([OUTER, REFUSAL], [[OUTER, "depends-on", REFUSAL]]);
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
        ...(link === ACCEPTED ? { origin: { by: "agent" as const, suggestedBy: "edge:CALLS" } } : {}),
      })),
      new Set([key(SUGGESTED)]),
      root
    );
    expect(report.relationships.matched.filter((m) => m.unbacked).map((m) => m.built.source)).toEqual([OTHER[0]]);
    expect(report.relationships.matched.find((m) => m.unbacked)!.reason).toContain("only your own edit of the as-built changeset holds this link");
    expect(report.summary.relationships).toMatchObject({ matched: 5, unbacked: 1 });
    const confidence = confidenceOf(report);
    expect(confidence.level).toBe("medium");
    expect(confidence.because.join(" ")).toContain("1 matched link(s) are held only by your own edit");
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
    const changes = [CALLED, gone].map((link) => ({ type: "relationship-delete" as const, elementId: key(link) }));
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
          before: { source: link[0][0], predicate: link[1], target: link[2][0], layer: "application" },
          sequenceNumber: i,
        })),
      })
    );
    const built = builtOf([REGISTER, KEEPS, REFUSAL]);
    built.changedRelationships = [CALLED, gone].map((link) => ({ ...relationship(link), change: "deleted" as const }));
    // The plan's ends are elements it leaves alone: the build has them as the model does.
    const report = verifyChangeset(plan, built);
    markUnbackedLinks(report, plan, built, changes, new Set(), root);
    expect(report.relationships.matched.map((m) => [m.built.source, !!m.unbacked])).toEqual([
      [REGISTER[0], true],
      [KEEPS[0], false],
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
    undecidedSuggestionsNote(report, plan, built, new Set([key(planned), key(undecided), key(elsewhere)]));
    expect(report.notes.slice(before)).toEqual([
      expect.stringContaining(`1 link extraction suggested and nobody decided names an element this build adds`),
    ]);
    expect(report.notes.at(-1)).toContain(`${REGISTER[0]} --depends-on--> ${NOTE[0]}`);
    expect(report.notes.at(-1)).not.toContain(TYPED[0]);
  });

  it("names the first five and counts the rest", async () => {
    const plan = planOf([REGISTER], []);
    const built = builtOf([REGISTER]);
    const report = verifyChangeset(plan, built);
    undecidedSuggestionsNote(report, plan, built, new Set([1, 2, 3, 4, 5, 6, 7].map((n) => `${REGISTER[0]}::depends-on::application.applicationfunction.t${n}`)));
    expect(report.notes.at(-1)).toContain("7 links extraction suggested");
    expect(report.notes.at(-1)).toContain("and 2 more");
    expect(report.notes.at(-1)).not.toContain(".t6");
  });
});
