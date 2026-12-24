/**
 * relationship_add refuses, at staging time, a link that takes a slot the spec's cardinality limits
 * (#1563): `composes` into a UX action component allows one parent, and a second one used to be
 * accepted and caught only by changeset_commit_preview.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { cardinalityConflict } from "../../../src/core/relationship-staging.js";
import { cardinalityLimits, effectiveCardinality, suggestedLinkConflicts } from "../../../src/core/cardinality.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { relationshipAddHandler, relationshipDeleteHandler } from "../../../src/mcp/tools/relationship-tools.js";

const parse = (result: any) => {
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
};

const LIST = "ux.view.proposal-list";
const DETAIL = "ux.view.proposal-detail";
const ACTION = "ux.actioncomponent.accept-button";
const compose = (source: string) => ({ source, predicate: "composes", target: ACTION });

let rootPath: string;

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-mcp-cardinality-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Cardinality Test Model", version: "0.1.0" });
  parse(await changesetCreateHandler({ name: "plan", rootPath }));
  const added = parse(
    await modelAddHandler({
      detail: "full",
      elements: [
        { layer: "ux", type: "view", name: "proposal-list", attributes: { type: "page" } },
        { layer: "ux", type: "view", name: "proposal-detail", attributes: { type: "page" } },
        { layer: "ux", type: "actioncomponent", name: "accept-button", attributes: { type: "button" } },
      ],
      rootPath,
    } as any)
  );
  expect(added.elements.counts).toEqual({ staged: 3 });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

const addAll = async (relationships: any[]) =>
  parse(await relationshipAddHandler({ relationships, detail: "full", rootPath } as any)).results;

describe("relationship_add cardinality at staging (#1563)", () => {
  it("refuses a second composes parent and names the first, with what to do instead", async () => {
    expect((await addAll([compose(LIST)]))[0].status).toBe("staged");
    const [second] = await addAll([compose(DETAIL)]);
    expect(second.status).toBe("invalid");
    expect(second.reason).toContain(`${ACTION} already has a "composes" parent, ${LIST}`);
    expect(second.suggestions.join("\n")).toContain(`relationship_delete ${LIST} --[composes]--> ${ACTION}`);
  });

  it("refuses the second of two in one call, saying so", async () => {
    const [first, second] = await addAll([compose(LIST), compose(DETAIL)]);
    expect(first.status).toBe("staged");
    expect(second.status).toBe("invalid");
    expect(second.reason).toContain("earlier in this call");
  });

  it("takes the second once the first is deleted", async () => {
    await addAll([compose(LIST)]);
    parse(await relationshipDeleteHandler({ ...compose(LIST), rootPath } as any));
    expect((await addAll([compose(DETAIL)]))[0].status).toBe("staged");
  });

  it("reports the same link again as unchanged, not as a second parent", async () => {
    await addAll([compose(LIST)]);
    expect((await addAll([compose(LIST)]))[0].status).toBe("unchanged");
  });
});

describe("relationship_add: a target takes one parent whatever type holds it (#2047)", () => {
  const INSPECTOR = "ux.subview.inspector";
  const FORM = "ux.subview.form";
  beforeEach(async () => {
    const added = parse(
      await modelAddHandler({
        detail: "full",
        elements: [
          { layer: "ux", type: "subview", name: "inspector" },
          { layer: "ux", type: "subview", name: "form" },
        ],
        rootPath,
      } as any)
    );
    expect(added.elements.counts).toEqual({ staged: 2 });
  });

  it("refuses a second parent after a subview's, naming it (the subview's own entry is many-to-many)", async () => {
    expect((await addAll([compose(INSPECTOR)]))[0].status).toBe("staged");
    const [view] = await addAll([compose(LIST)]);
    expect(view.status).toBe("invalid");
    expect(view.reason).toContain(`${ACTION} already has a "composes" parent, ${INSPECTOR}`);
    const [other] = await addAll([compose(FORM)]);
    expect(other.status).toBe("invalid");
    expect(other.reason).toContain(`${ACTION} already has a "composes" parent, ${INSPECTOR} (in the model or this changeset)`);
    expect(other.reason).toContain('"composes" is one-to-many for ux.view --[composes]--> ux.actioncomponent');
    expect(other.suggestions.join("\n")).toContain(`relationship_delete ${INSPECTOR} --[composes]--> ${ACTION}`);
  });

  it("refuses a subview after a view, and a second subview in the same call", async () => {
    expect((await addAll([compose(LIST)]))[0].status).toBe("staged");
    const [second] = await addAll([compose(INSPECTOR)]);
    expect(second.status).toBe("invalid");
    expect(second.reason).toContain(`already has a "composes" parent, ${LIST}`);
    parse(await relationshipDeleteHandler({ ...compose(LIST), rootPath } as any));
    const [a, b] = await addAll([compose(INSPECTOR), compose(FORM)]);
    expect([a.status, b.status]).toEqual(["staged", "invalid"]);
    expect(b.reason).toContain("earlier in this call");
  });

  it("takes a subview's link to another action: the limit is the target's", async () => {
    await addAll([compose(INSPECTOR)]);
    const other = { source: INSPECTOR, predicate: "composes", target: "ux.actioncomponent.other" };
    parse(await modelAddHandler({ elements: [{ layer: "ux", type: "actioncomponent", name: "other", attributes: { type: "button" } }], rootPath } as any));
    expect((await addAll([other]))[0].status).toBe("staged");
  });
});

describe("cardinalityLimits and suggestedLinkConflicts (#2047)", () => {
  it("reads the limit from every catalog entry for the target type", () => {
    const own = cardinalityLimits("ux.subview", "composes", "ux.actioncomponent")!;
    expect(own.cardinality).toBe("many-to-many");
    expect(own.limitsTarget).toBe(true);
    expect(own.targetVia).toMatchObject({ sourceSpec: "ux.view", cardinality: "one-to-many" });
    expect(effectiveCardinality(own)).toBe("one-to-many");
    const view = cardinalityLimits("ux.view", "composes", "ux.actioncomponent")!;
    expect(view.limitsTarget).toBe(true);
    expect(view.targetVia).toBeUndefined();
    // A target no entry limits, and a link the catalog does not have.
    expect(effectiveCardinality(cardinalityLimits("application.applicationcomponent", "composes", "application.applicationcomponent")!)).toBe("many-to-many");
    expect(cardinalityLimits("ux.view", "composes", "motivation.goal")).toBeUndefined();
  });

  it("finds the suggested links that would be a second parent, against the model and against earlier ones in the call", () => {
    const spec = (id: string) => id.split(".").slice(0, 2).join(".");
    const held = { source: "ux.subview.inspector", predicate: "composes", target: ACTION };
    const links = [
      { source: LIST, predicate: "composes", target: ACTION },
      { source: DETAIL, predicate: "composes", target: ACTION },
      { source: LIST, predicate: "composes", target: "ux.actioncomponent.other" },
    ];
    const fromModel = suggestedLinkConflicts(links, [held], spec);
    expect([...fromModel.keys()]).toEqual([`${LIST}::composes::${ACTION}`, `${DETAIL}::composes::${ACTION}`]);
    expect(fromModel.get(`${LIST}::composes::${ACTION}`)).toMatchObject({ where: "model-or-changeset", holder: held, end: "target" });
    // With no parent in the model, the first accepted link takes the slot and the second is the conflict.
    const inCall = suggestedLinkConflicts(links, [], spec, new Set(links.map((l) => `${l.source}::${l.predicate}::${l.target}`)));
    expect([...inCall.keys()]).toEqual([`${DETAIL}::composes::${ACTION}`]);
    expect(inCall.get(`${DETAIL}::composes::${ACTION}`)?.where).toBe("this-call");
    // Suggestions nobody accepts take no slot: with none accepted, none conflicts with another.
    expect(suggestedLinkConflicts(links, [], spec, new Set()).size).toBe(0);
  });

  it("shows the conflict of a suggestion whatever its place in the list, against what the call stages", () => {
    const spec = (id: string) => id.split(".").slice(0, 2).join(".");
    // LIST is not accepted and comes first; DETAIL is accepted and takes the slot: LIST's card says so.
    const links = [
      { source: LIST, predicate: "composes", target: ACTION },
      { source: DETAIL, predicate: "composes", target: ACTION },
    ];
    const conflicts = suggestedLinkConflicts(links, [], spec, new Set([`${DETAIL}::composes::${ACTION}`]));
    expect([...conflicts.keys()]).toEqual([`${LIST}::composes::${ACTION}`]);
    expect(conflicts.get(`${LIST}::composes::${ACTION}`)).toMatchObject({ where: "this-call", holder: links[1], end: "target" });
  });
});

describe("cardinalityConflict", () => {
  const live = [{ source: LIST, predicate: "composes", target: ACTION }];
  it("one-to-many: a target takes one, from another source", () => {
    expect(cardinalityConflict("one-to-many", compose(DETAIL), live)).toEqual({ holder: live[0], end: "target" });
  });
  it("is not a second one when the same link, another predicate, or the same pair", () => {
    expect(cardinalityConflict("one-to-many", compose(LIST), live)).toBeUndefined();
    expect(cardinalityConflict("one-to-many", { ...compose(DETAIL), predicate: "references" }, live)).toBeUndefined();
  });
  it("many-to-one limits the source, many-to-many nothing", () => {
    const other = { source: LIST, predicate: "composes", target: "ux.actioncomponent.other" };
    expect(cardinalityConflict("many-to-one", compose(LIST), [other])).toEqual({ holder: other, end: "source" });
    expect(cardinalityConflict("one-to-many", compose(LIST), [other])).toBeUndefined();
    expect(cardinalityConflict("many-to-many", compose(DETAIL), live)).toBeUndefined();
  });
});
