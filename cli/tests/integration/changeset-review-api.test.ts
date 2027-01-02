/**
 * The changeset review API: GET detail/list review fields and delete blockers, PUT
 * /api/changesets/:id/review, and POST .../commit with `drop` / `deleteBlockedLinks`. Runs the
 * server's Hono app in-process against a copy of the golden model; changes are staged through the
 * real CLI (and, for a delete without its relationship deletes, through StagingAreaManager).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { createTestWorkdir } from "../helpers/golden-copy.js";
import { runDr } from "../helpers/cli-runner.js";
import { Model } from "../../src/core/model.js";
import { StagingAreaManager } from "../../src/core/staging-area.js";
import { startTestFarmServer, type TestFarmServer } from "../helpers/test-farm-server.js";
import { createFakeWs } from "../unit/server/helpers.js";

const TEMP = "application.applicationcomponent.temp-comp";
const OTHER = "application.applicationcomponent.other-comp";
const NEW = "application.applicationcomponent.new-comp";
const OTHER_NEW = "application.applicationcomponent.second-comp";
const LINK = `${TEMP}::uses::${OTHER}`;

describe("changeset review API", () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  let server: TestFarmServer | undefined;

  beforeEach(async () => {
    const workdir = await createTestWorkdir();
    dir = workdir.path;
    cleanup = workdir.cleanup;
  });

  afterEach(async () => {
    await server?.stop();
    server = undefined;
    await cleanup().catch(() => {});
  });

  async function dr(args: string[]): Promise<void> {
    const result = await runDr(args, { cwd: dir });
    expect(result.exitCode).toBe(0);
  }

  const component = (name: string) => [
    "add", "application", "component", name, "--description", "x", "--attributes", '{"type":"internal"}',
  ];

  /**
   * Base: TEMP uses OTHER. Changeset (made with `dr changeset create`, so origin cli):
   *   0 add NEW, 1 NEW uses OTHER, 2 delete TEMP (no relationship delete: TEMP uses OTHER, made in the base since, blocks it).
   */
  async function seed(): Promise<string> {
    await dr(component("Temp Comp"));
    await dr(component("Other Comp"));
    await dr(["changeset", "create", "review-test"]);
    await dr(component("New Comp"));
    await dr(["relationship", "add", NEW, OTHER, "--predicate", "uses"]);
    const model = await Model.load(dir, { lazyLoad: false });
    const manager = new StagingAreaManager(dir, model);
    const id = (await manager.getActiveId())!;
    const temp = (await model.getBaseLayer("application"))!.getElement(TEMP)!;
    await manager.stage(id, {
      type: "delete",
      elementId: TEMP,
      layerName: "application",
      before: temp.toJSON() as unknown as Record<string, unknown>,
    });
    await dr(["changeset", "deactivate"]);
    await dr(["relationship", "add", TEMP, OTHER, "--predicate", "uses"]);
    await dr(["changeset", "activate", "review-test"]);
    return id;
  }

  /**
   * A server over the model on disk, with one recording client subscribed to its checkout.
   * `request("/changesets")` goes to `/api/projects/<p>/checkouts/main/changesets`, with the token.
   */
  async function app() {
    const t = await startTestFarmServer(dir);
    server = t;
    const ws = createFakeWs();
    (await t.context()).subscribers.add(ws as any);
    const request = (rest: string, init?: RequestInit) => t.request(rest, init);
    const json = (method: string, body: unknown): RequestInit => ({
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { request, json, ws };
  }

  async function baseRows(): Promise<Array<{ source: string; target: string; predicate: string }>> {
    const content = await readFile(join(dir, "documentation-robotics", "model", "relationships.yaml"), "utf-8");
    return parseYaml(content) ?? [];
  }

  it("GET detail carries revision, origin, unstaged, review and the delete's blockers", async () => {
    const id = await seed();
    const { request } = await app();

    const detail = await (await request(`/changesets/${id}`)).json();

    expect(detail.revision).toBe(3);
    expect(detail.origin).toEqual({ kind: "cli" });
    expect(detail.unstaged).toEqual([]);
    expect(detail.review).toEqual({ decisions: {} });
    expect(detail.changes.map((c: any) => [c.sequenceNumber, c.type])).toEqual([
      [0, "add"],
      [1, "relationship-add"],
      [2, "delete"],
    ]);
    expect(detail.changes[0].blockers).toBeUndefined();
    expect(detail.changes[2].blockers).toEqual([
      { relationshipId: LINK, direction: "out", otherElementId: OTHER, predicate: "uses" },
    ]);

    const list = (await (await request("/changesets")).json()).changesets;
    expect(list[id]).toMatchObject({
      name: "review-test",
      origin: { kind: "cli" },
      revision: 3,
      review: { decided: 0, total: 3, asked: 0 },
    });
  });

  it("PUT review records, stamps and clears decisions, and broadcasts changesets.updated", async () => {
    const id = await seed();
    const { request, json, ws } = await app();

    const res = await request(
      `/changesets/${id}/review`,
      json("PUT", {
        decisions: [
          { sequence: 0, verdict: "keep" },
          { sequence: 2, verdict: "ask", note: "  move the link to X?  " },
        ],
      })
    );
    expect(res.status).toBe(200);
    const review = await res.json();
    expect(review.lastReviewedRevision).toBe(3);
    expect(review.decisions["0"]).toMatchObject({ verdict: "keep", atRevision: 3 });
    expect(review.decisions["0"].note).toBeUndefined();
    expect(review.decisions["2"]).toMatchObject({ verdict: "ask", note: "move the link to X?", atRevision: 3 });
    expect(typeof review.decisions["2"].decidedAt).toBe("string");
    expect(ws.sent.some((m) => m.type === "changesets.updated")).toBe(true);
    expect(existsSync(join(dir, "documentation-robotics", "changesets", id, "review.yaml"))).toBe(true);

    const list = (await (await request("/changesets")).json()).changesets;
    expect(list[id].review).toEqual({ decided: 2, total: 3, asked: 1 });
    expect((await (await request(`/changesets/${id}`)).json()).review).toEqual(review);

    const cleared = await (
      await request(`/changesets/${id}/review`, json("PUT", { decisions: [{ sequence: 0, verdict: null }] }))
    ).json();
    expect(Object.keys(cleared.decisions)).toEqual(["2"]);
  });

  it("a rewrite in place after the review marks the decision revised (removedAt > atRevision)", async () => {
    await dr(["changeset", "create", "rewrite-test"]);
    await dr(component("New Comp"));
    await dr(component("Second Comp"));
    await dr(["relationship", "add", NEW, OTHER_NEW, "--predicate", "uses"]);
    const model = await Model.load(dir, { lazyLoad: false });
    const id = (await new StagingAreaManager(dir, model).getActiveId())!;
    const { request, json } = await app();
    expect((await (await request(`/changesets/${id}`)).json()).revision).toBe(3);

    const put = await request(
      `/changesets/${id}/review`,
      json("PUT", { decisions: [0, 1, 2].map((sequence) => ({ sequence, verdict: "keep" })) })
    );
    const review = await put.json();
    expect(review.lastReviewedRevision).toBe(3);

    // Folds into the add of NEW (sequence 0): a rewrite in place.
    await dr(["update", NEW, "--description", "rewritten"]);

    const detail = await (await request(`/changesets/${id}`)).json();
    const tombstone = detail.unstaged.find((t: any) => t.sequence === 0);
    expect(tombstone).toMatchObject({ rewritten: true });
    expect(tombstone.removedAt).toBeGreaterThan(detail.review.decisions["0"].atRevision);
    expect(detail.changes.map((c: any) => c.sequenceNumber)).toEqual([0, 1, 2]);
    const list = (await (await request("/changesets")).json()).changesets;
    expect(list[id].review).toEqual({ decided: 2, total: 3, asked: 0 });
  });

  it("PUT review refuses unknown sequences (422), unknown changesets (404) and bad bodies (400)", async () => {
    const id = await seed();
    const { request, json } = await app();

    const unknown = await request(`/changesets/${id}/review`, json("PUT", { decisions: [{ sequence: 9, verdict: "drop" }] }));
    expect(unknown.status).toBe(422);
    expect((await unknown.json()).error).toContain("9");
    expect(existsSync(join(dir, "documentation-robotics", "changesets", id, "review.yaml"))).toBe(false);

    const missing = await request(`/changesets/changeset-missing/review`, json("PUT", { decisions: [] }));
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toBeDefined();

    const bad = await request(`/changesets/${id}/review`, json("PUT", { decisions: [{ sequence: 0, verdict: "maybe" }] }));
    expect(bad.status).toBe(400);
  });

  it("refuses a reviewed commit whose delete still has blockers, without writing anything", async () => {
    const id = await seed();
    const { request, json } = await app();

    const res = await request(`/changesets/${id}/commit`, json("POST", { drop: [0] }));

    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.error).toContain("deleteBlockedLinks");
    expect(body.blockers).toEqual({
      "2": [{ relationshipId: LINK, direction: "out", otherElementId: OTHER, predicate: "uses" }],
    });
    const detail = await (await request(`/changesets/${id}`)).json();
    expect(detail.status).toBe("staged");
    expect(detail.changes).toHaveLength(3);
    expect(detail.unstaged).toEqual([]);

    const unknown = await request(`/changesets/${id}/commit`, json("POST", { drop: [7], deleteBlockedLinks: [2] }));
    expect(unknown.status).toBe(422);
    expect((await unknown.json()).error).toContain("7");
  });

  it("refuses to drop a link's removal that came with a delete, unless its links may go", async () => {
    const id = await seed();
    await dr(["delete", OTHER, "--force"]);
    const { request, json } = await app();
    const { changes } = await (await request(`/changesets/${id}`)).json();
    const came = changes.find((c: any) => c.type === "relationship-delete" && c.elementId === LINK);
    expect(came.implied).toBe(true);
    const left = { drop: [changes.find((c: any) => c.type === "delete" && c.elementId === TEMP).sequenceNumber, came.sequenceNumber] };

    const res = await request(`/changesets/${id}/commit`, json("POST", left));

    expect(res.status).toBe(422);
    expect(Object.values((await res.json()).blockers)).toEqual([[{ relationshipId: LINK, direction: "in", otherElementId: TEMP, predicate: "uses" }]]);
  });

  it("commits the kept changes: drops cascade, blocked links go with the delete, broadcasts", async () => {
    const id = await seed();
    const { request, json, ws } = await app();

    const res = await request(`/changesets/${id}/commit`, json("POST", { drop: [0], deleteBlockedLinks: [2] }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ id, status: "committed", dropped: [0, 1], linksDeleted: 1, committed: 2 });
    expect(ws.sent.some((m) => m.type === "changesets.updated")).toBe(true);
    expect(ws.sent.some((m) => m.type === "model.updated")).toBe(true);

    const model = await Model.load(dir, { lazyLoad: false });
    const layer = (await model.getBaseLayer("application"))!;
    expect(layer.getElement(TEMP)).toBeUndefined();
    expect(layer.getElement(NEW)).toBeUndefined();
    expect(layer.getElement(OTHER)).toBeDefined();
    expect(await baseRows()).toEqual([]);

    // The record shows the link that went with the element, and what was left out: one unstage revision for both dropped changes.
    const detail = await (await request(`/changesets/${id}`)).json();
    expect(detail.changes.map((c: any) => [c.type, c.elementId])).toEqual([["delete", TEMP], ["relationship-delete", LINK]]);
    expect(detail.unstaged.map((t: any) => [t.sequence, t.removedAt, t.rewritten])).toEqual([
      [0, 3, undefined],
      [1, 3, undefined],
    ]);

    const review = await request(`/changesets/${id}/review`, json("PUT", { decisions: [{ sequence: 2, verdict: "keep" }] }));
    expect(review.status).toBe(409);
  });

  it("restores the dropped changes when the commit then fails validation", async () => {
    const id = await seed();
    const model = await Model.load(dir, { lazyLoad: false });
    await new StagingAreaManager(dir, model).stage(id, {
      type: "add",
      elementId: "api.operation.invalid-operation",
      layerName: "api",
      after: { type: "operation", name: "Invalid Operation", attributes: {} },
    });
    const { request, json } = await app();

    const res = await request(`/changesets/${id}/commit`, json("POST", { drop: [1], deleteBlockedLinks: [2] }));

    expect(res.status).toBe(422);
    expect((await res.json()).error).toContain("Validation failed");
    const detail = await (await request(`/changesets/${id}`)).json();
    expect(detail.status).toBe("staged");
    expect(detail.changes.map((c: any) => c.sequenceNumber)).toEqual([0, 1, 2, 3]);
    expect(detail.unstaged).toEqual([]);
    expect(await baseRows()).toHaveLength(1);
  });

  it("a commit with a JSON content-type and an empty body is the plain commit (the viewer's client)", async () => {
    const id = await seed();
    const { request } = await app();

    const res = await request(`/changesets/${id}/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("committed");
    expect(body.dropped).toBeUndefined();
  });

  it("a commit with no content-type and no body is the plain commit", async () => {
    const id = await seed();
    const { request } = await app();

    const res = await request(`/changesets/${id}/commit`, { method: "POST" });

    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("committed");
  });

  it("refuses a malformed or invalid commit body with 400 { error }", async () => {
    const id = await seed();
    const { request } = await app();
    const post = (body: string) =>
      request(`/changesets/${id}/commit`, { method: "POST", headers: { "Content-Type": "application/json" }, body });

    const malformed = await post("{nope");
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).error).toContain("Malformed JSON");
    const invalid = await post(JSON.stringify({ drop: ["x"] }));
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error).toContain("drop");
    expect((await (await request(`/changesets/${id}`)).json()).status).toBe("staged");
  });

  it("a discard with a JSON content-type and an empty body works", async () => {
    const id = await seed();
    const { request } = await app();

    const res = await request(`/changesets/${id}/discard`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("discarded");
  });

  it("refuses a reviewed commit that would add a link to an element it deletes", async () => {
    const id = await seed();
    // NEW uses TEMP, staged after the delete of TEMP (sequence 3)
    const model = await Model.load(dir, { lazyLoad: false });
    await new StagingAreaManager(dir, model).stage(id, {
      type: "relationship-add",
      elementId: `${NEW}::uses::${TEMP}`,
      layerName: "application",
      after: { source: NEW, predicate: "uses", target: TEMP, layer: "application" },
    });
    const { request, json } = await app();

    const detail = await (await request(`/changesets/${id}`)).json();
    // The staged link is not a blocker of the delete
    expect(detail.changes[2].blockers.map((b: any) => b.relationshipId)).toEqual([LINK]);

    const res = await request(`/changesets/${id}/commit`, json("POST", { deleteBlockedLinks: [2] }));
    expect(res.status).toBe(422);
    expect((await res.json()).error).toContain("sequence 3");
    expect((await (await request(`/changesets/${id}`)).json()).status).toBe("staged");
  });

  it("a commit without drop or deleteBlockedLinks is the plain commit", async () => {
    const id = await seed();
    const { request, json } = await app();

    const res = await request(`/changesets/${id}/commit`, json("POST", {}));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("committed");
    expect(body.dropped).toBeUndefined();
    expect(body.linksDeleted).toBeUndefined();
  });
});
