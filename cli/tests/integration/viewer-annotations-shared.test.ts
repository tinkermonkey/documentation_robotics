/**
 * The viewer server and the MCP annotation tools share one annotation store, the files under
 * documentation-robotics/annotations/:
 * - a comment left in the viewer is seen by annotation_list, and survives a restart;
 * - an annotation or reply the agent makes through MCP is served by GET .../annotations and
 *   broadcast to connected viewers;
 * - the viewer accepts a comment on an element the open changeset adds.
 *
 * Runs the central server in-process over a scratch farm whose one project is a copy of the
 * golden model; the changeset is staged through the real CLI. Starts the server on a free port
 * so its file watcher runs.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createTestWorkdir } from "../helpers/golden-copy.js";
import { runDr } from "../helpers/cli-runner.js";
import { startTestFarmServer, type TestFarmServer } from "../helpers/test-farm-server.js";
import { clearModelCache } from "../../src/mcp/tools/shared.js";
import { annotationCreateHandler } from "../../src/mcp/tools/annotation-create.js";
import { annotationDeleteHandler } from "../../src/mcp/tools/annotation-delete.js";
import { annotationGetHandler } from "../../src/mcp/tools/annotation-get.js";
import { annotationListHandler } from "../../src/mcp/tools/annotation-list.js";
import { annotationReplyHandler } from "../../src/mcp/tools/annotation-reply.js";
import { changesetCreateHandler, changesetDeactivateHandler } from "../../src/mcp/tools/changeset-lifecycle.js";
import { annotationUpdateHandler } from "../../src/mcp/tools/annotation-update.js";
import { createFakeWs, waitFor } from "../unit/server/helpers.js";
import path from "node:path";
import { AnnotationStore } from "../../src/core/annotation-store.js";

const BASE_ELEMENT = "motivation.goal.manage-tasks";
const PLANNED_ELEMENT = "api.operation.planned-review-operation";

function parse(result: any): any {
  return JSON.parse(result.content[0].text);
}

describe("viewer and MCP share annotations", () => {
  // The annotation store replaces a file by renaming a temp file over it. Under Bun on Linux,
  // fs.watch misses that rename, so the in-process server's chokidar watcher never sees the MCP
  // write and nothing is broadcast (the 0.4.0 release gate failed on it). `dr` runs under Node,
  // where chokidar sees every replace (checked in node:22 on Linux), so only this test polls.
  const pollUnderBunOnLinux = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined" && process.platform === "linux";
  const savedPolling = process.env.CHOKIDAR_USEPOLLING;
  beforeAll(() => {
    if (pollUnderBunOnLinux) process.env.CHOKIDAR_USEPOLLING = "1";
  });
  afterAll(() => {
    if (!pollUnderBunOnLinux) return;
    if (savedPolling === undefined) delete process.env.CHOKIDAR_USEPOLLING;
    else process.env.CHOKIDAR_USEPOLLING = savedPolling;
  });

  let dir: string;
  let cleanup: () => Promise<void>;
  const servers: TestFarmServer[] = [];

  beforeEach(async () => {
    clearModelCache();
    const workdir = await createTestWorkdir();
    dir = workdir.path;
    cleanup = workdir.cleanup;
  });

  afterEach(async () => {
    for (const server of servers.splice(0)) await server.stop();
    clearModelCache();
    await cleanup().catch(() => {});
  });

  /**
   * A central server whose one project is the workdir, listening so the checkout's file watcher
   * runs, with a fake viewer socket subscribed to the checkout.
   */
  async function startServer(): Promise<{ server: TestFarmServer; ws: ReturnType<typeof createFakeWs> }> {
    const server = await startTestFarmServer(dir, { listen: true });
    servers.push(server);
    const ws = createFakeWs();
    (await server.context()).subscribers.add(ws);
    return { server, ws };
  }

  /** An in-process request to the checkout's scoped path for `path` (e.g. "/annotations"), with the token. */
  function request(server: TestFarmServer, path: string, init?: RequestInit): Promise<Response> {
    return server.request(path, init);
  }

  function post(server: TestFarmServer, path: string, body: unknown): Promise<Response> {
    return request(server, path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("a comment and reply left in the viewer reach annotation_list, and survive a restart", async () => {
    const { server, ws } = await startServer();

    const created = await post(server, "/annotations", {
      elementId: BASE_ELEMENT,
      author: "Reviewer",
      content: "Is this goal still in scope?",
      tags: ["question"],
    });
    expect(created.status).toBe(201);
    const annotation = await created.json();
    expect(annotation).toMatchObject({ elementId: BASE_ELEMENT, author: "Reviewer", resolved: false, replies: [] });

    const replied = await post(server, `/annotations/${annotation.id}/replies`, {
      author: "Reviewer",
      content: "Asking because of the rescope.",
    });
    expect(replied.status).toBe(201);
    const reply = await replied.json();

    const listed = parse(await annotationListHandler({ rootPath: dir }));
    expect(listed.annotations).toHaveLength(1);
    expect(listed.annotations[0]).toMatchObject({
      id: annotation.id,
      content: "Is this goal still in scope?",
      tags: ["question"],
      replies: [{ id: reply.id, author: "Reviewer", content: "Asking because of the rescope." }],
    });

    // Broadcast once each, by the route; the watcher sees the files but nothing new in them.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(ws.sent.filter((m) => m.type === "annotation.added")).toHaveLength(1);
    expect(ws.sent.filter((m) => m.type === "annotation.reply.added")).toHaveLength(1);

    // A new server (a restart) serves the same annotation and its reply.
    await server.stop();
    servers.length = 0;
    const restarted = await startServer();
    const all = await (await request(restarted.server, "/annotations")).json();
    expect(all.annotations.map((a: any) => a.id)).toEqual([annotation.id]);
    const replies = await (await request(restarted.server, `/annotations/${annotation.id}/replies`)).json();
    expect(replies.replies.map((r: any) => r.id)).toEqual([reply.id]);
  }, 30000);

  it("an annotation and reply made through MCP are served and broadcast to the viewer", async () => {
    const { server, ws } = await startServer();

    const created = parse(
      await annotationCreateHandler({
        elementId: BASE_ELEMENT,
        content: "Open gap: no owner for this goal yet.",
        author: "agent",
        tags: ["open-gap"],
        rootPath: dir,
      })
    );

    const added = await waitFor(() => ws.sent.find((m) => m.type === "annotation.added"));
    expect(added).toMatchObject({ annotationId: created.id, elementId: BASE_ELEMENT });

    const served = await (await request(server, `/annotations?elementId=${BASE_ELEMENT}`)).json();
    expect(served.annotations).toHaveLength(1);
    expect(served.annotations[0]).toMatchObject({ id: created.id, author: "agent", tags: ["open-gap"] });

    const reply = parse(
      await annotationReplyHandler({ annotationId: created.id, author: "agent", content: "Recorded as accepted.", rootPath: dir })
    );
    const replyAdded = await waitFor(() => ws.sent.find((m) => m.type === "annotation.reply.added"));
    expect(replyAdded).toMatchObject({ annotationId: created.id, replyId: reply.id });
    const replies = await (await request(server, `/annotations/${created.id}/replies`)).json();
    expect(replies.replies.map((r: any) => r.id)).toEqual([reply.id]);

    await annotationUpdateHandler({ annotationId: created.id, resolved: true, rootPath: dir });
    const updated = await waitFor(() => ws.sent.find((m) => m.type === "annotation.updated"));
    expect(updated.annotationId).toBe(created.id);
    expect((await (await request(server, `/annotations/${created.id}`)).json()).resolved).toBe(true);

    await annotationDeleteHandler({ annotationId: created.id, rootPath: dir });
    const deleted = await waitFor(() => ws.sent.find((m) => m.type === "annotation.deleted"));
    expect(deleted.annotationId).toBe(created.id);
    expect((await request(server, `/annotations/${created.id}`)).status).toBe(404);

    // Each change was broadcast once.
    for (const type of ["annotation.added", "annotation.reply.added", "annotation.updated", "annotation.deleted"]) {
      expect(ws.sent.filter((m) => m.type === type)).toHaveLength(1);
    }
  }, 30000);

  it("a viewer write inside the watcher's debounce doesn't swallow an MCP change made just before", async () => {
    const { server, ws } = await startServer();
    const created = await (
      await post(server, "/annotations", { elementId: BASE_ELEMENT, author: "Reviewer", content: "Why this goal?" })
    ).json();

    // The agent replies (another process), and the reviewer edits before the watcher syncs.
    const agentReply = parse(
      await annotationReplyHandler({ annotationId: created.id, author: "agent", content: "Because of X.", rootPath: dir })
    );
    const patched = await request(server, `/annotations/${created.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "Why this goal, given the rescope?" }),
    });
    expect(patched.status).toBe(200);

    // Then a reviewer reply races a second agent reply the same way.
    const secondAgentReply = parse(
      await annotationReplyHandler({ annotationId: created.id, author: "agent", content: "And Y.", rootPath: dir })
    );
    const reviewerReply = await (
      await post(server, `/annotations/${created.id}/replies`, { author: "Reviewer", content: "OK." })
    ).json();

    await new Promise((resolve) => setTimeout(resolve, 600));
    const replyIds = ws.sent.filter((m) => m.type === "annotation.reply.added").map((m) => m.replyId);
    expect(replyIds.sort()).toEqual([agentReply.id, secondAgentReply.id, reviewerReply.id].sort());
    expect(ws.sent.filter((m) => m.type === "annotation.updated")).toHaveLength(1);
    expect(ws.sent.filter((m) => m.type === "annotation.added")).toHaveLength(1);
  }, 30000);

  it("an update, reply and delete made in the viewer are what annotation_get sees", async () => {
    const { server } = await startServer();
    const created = parse(
      await annotationCreateHandler({ elementId: BASE_ELEMENT, content: "Agent note", author: "agent", rootPath: dir })
    );

    const patched = await request(server, `/annotations/${created.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resolved: true }),
    });
    expect(patched.status).toBe(200);
    expect(parse(await annotationGetHandler({ annotationId: created.id, rootPath: dir })).resolved).toBe(true);

    expect((await request(server, `/annotations/${created.id}`, { method: "DELETE" })).status).toBe(204);
    const gone = await annotationGetHandler({ annotationId: created.id, rootPath: dir });
    expect(gone.isError).toBe(true);
  }, 30000);

  it("accepts a comment on an element the open changeset adds, and refuses an unknown one", async () => {
    expect((await runDr(["changeset", "create", "review-plan"], { cwd: dir })).exitCode).toBe(0);
    const add = await runDr(
      [
        "add",
        "api",
        "operation",
        "Planned Review Operation",
        "--attributes",
        '{"operationId":"plannedReviewOperation","summary":"Planned","tags":"review"}',
      ],
      { cwd: dir }
    );
    expect(add.exitCode).toBe(0);

    const { server } = await startServer();
    const planned = await post(server, "/annotations", {
      elementId: PLANNED_ELEMENT,
      author: "Reviewer",
      content: "Should this be a batch operation?",
    });
    expect(planned.status).toBe(201);
    expect((await planned.json()).elementId).toBe(PLANNED_ELEMENT);
    const listed = parse(await annotationListHandler({ elementId: PLANNED_ELEMENT, rootPath: dir }));
    expect(listed.annotations).toHaveLength(1);

    const unknown = await post(server, "/annotations", {
      elementId: "api.operation.not-in-any-plan",
      author: "Reviewer",
      content: "?",
    });
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).error).toBe("Element not found");
  }, 60000);

  describe("with a changeset open (#1493)", () => {
    async function stagePlan(name = "review-plan"): Promise<string> {
      clearModelCache();
      return parse(await changesetCreateHandler({ name, rootPath: dir })).id;
    }

    function patch(server: TestFarmServer, path: string, body: unknown): Promise<Response> {
      return request(server, path, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    }

    it("stages a viewer comment in the active changeset, with its replies, updates and delete", async () => {
      const id = await stagePlan();
      const { server, ws } = await startServer();

      const created = await post(server, "/annotations", { elementId: BASE_ELEMENT, author: "Reviewer", content: "Staged comment" });
      expect(created.status).toBe(201);
      const annotation = await created.json();
      expect(annotation).toMatchObject({ elementId: BASE_ELEMENT, staged: { changeset: "review-plan" } });

      // In the changeset's folder, not the base store.
      const staged = parse(await annotationListHandler({ rootPath: dir }));
      expect(staged.annotations).toHaveLength(1);
      expect(staged.annotations[0]).toMatchObject({ id: annotation.id, staged: { changeset: "review-plan" } });
      expect(await new AnnotationStore(dir).list()).toHaveLength(0);
      expect(await AnnotationStore.forChangeset(path.join(dir, "documentation-robotics", "changesets", id)).list()).toHaveLength(1);

      // The reply, update and read all find it where it is.
      const replied = await post(server, `/annotations/${annotation.id}/replies`, { author: "Reviewer", content: "More." });
      expect(replied.status).toBe(201);
      expect((await patch(server, `/annotations/${annotation.id}`, { resolved: true })).status).toBe(200);
      const read = await (await request(server, `/annotations/${annotation.id}`)).json();
      expect(read).toMatchObject({ resolved: true, staged: { changeset: "review-plan" } });
      expect(read.replies).toHaveLength(1);
      expect((await (await request(server, `/annotations/${annotation.id}/replies`)).json()).replies).toHaveLength(1);
      const listed = await (await request(server, "/annotations")).json();
      expect(listed.annotations.map((a: any) => a.id)).toEqual([annotation.id]);
      expect(await new AnnotationStore(dir).list()).toHaveLength(0);

      // Every broadcast names the changeset, and none repeats.
      await new Promise((resolve) => setTimeout(resolve, 600));
      for (const type of ["annotation.added", "annotation.reply.added", "annotation.updated"]) {
        const sent = ws.sent.filter((m) => m.type === type);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ annotationId: annotation.id, changeset: id });
      }

      expect((await request(server, `/annotations/${annotation.id}`, { method: "DELETE" })).status).toBe(204);
      expect(ws.sent.find((m) => m.type === "annotation.deleted")).toMatchObject({ annotationId: annotation.id, changeset: id });
      expect((await request(server, `/annotations/${annotation.id}`)).status).toBe(404);
    }, 60000);

    it("writes to the changeset the call names, and to the base when none is active", async () => {
      const id = await stagePlan("named-plan");
      await changesetDeactivateHandler({ rootPath: dir });
      clearModelCache();
      const { server } = await startServer();

      // Nothing active: the base store, as before.
      const base = await (await post(server, "/annotations", { elementId: BASE_ELEMENT, author: "R", content: "Base comment" })).json();
      expect(base.staged).toBeUndefined();
      expect(await new AnnotationStore(dir).list()).toHaveLength(1);

      // Named: staged in that changeset by id or by name.
      const byName = await post(server, "/annotations?changeset=named-plan", { elementId: BASE_ELEMENT, author: "R", content: "By name" });
      expect(byName.status).toBe(201);
      const byId = await post(server, `/annotations?changeset=${id}`, { elementId: BASE_ELEMENT, author: "R", content: "By id" });
      expect((await byId.json()).staged).toEqual({ changeset: "named-plan" });
      const stagedStore = AnnotationStore.forChangeset(path.join(dir, "documentation-robotics", "changesets", id));
      expect(await stagedStore.list()).toHaveLength(2);

      // The list with that changeset shows the base's and the staged ones; without, only the base's.
      const withPlan = await (await request(server, "/annotations?changeset=named-plan")).json();
      expect(withPlan.annotations).toHaveLength(3);
      expect((await (await request(server, "/annotations")).json()).annotations).toHaveLength(1);

      // A changeset that isn't there is a 404 and writes nothing.
      const missing = await post(server, "/annotations?changeset=no-such-plan", { elementId: BASE_ELEMENT, author: "R", content: "Lost" });
      expect(missing.status).toBe(404);
      expect(await stagedStore.list()).toHaveLength(2);
      expect(await new AnnotationStore(dir).list()).toHaveLength(1);
    }, 60000);

    it("broadcasts an annotation the agent stages through MCP, naming its changeset", async () => {
      const id = await stagePlan();
      const { server, ws } = await startServer();

      const created = parse(
        await annotationCreateHandler({ elementId: BASE_ELEMENT, content: "Agent note in the plan", author: "agent", rootPath: dir })
      );
      expect(created.staged).toEqual({ changeset: "review-plan" });
      const added = await waitFor(() => ws.sent.find((m) => m.type === "annotation.added"));
      expect(added).toMatchObject({ annotationId: created.id, elementId: BASE_ELEMENT, changeset: id });

      const reply = parse(await annotationReplyHandler({ annotationId: created.id, author: "agent", content: "Follow-up", rootPath: dir }));
      const replyAdded = await waitFor(() => ws.sent.find((m) => m.type === "annotation.reply.added"));
      expect(replyAdded).toMatchObject({ annotationId: created.id, replyId: reply.id, changeset: id });

      const served = await (await request(server, `/annotations/${created.id}`)).json();
      expect(served).toMatchObject({ id: created.id, staged: { changeset: "review-plan" } });

      await annotationDeleteHandler({ annotationId: created.id, rootPath: dir });
      const deleted = await waitFor(() => ws.sent.find((m) => m.type === "annotation.deleted"));
      expect(deleted).toMatchObject({ annotationId: created.id, changeset: id });
      expect(ws.sent.filter((m) => m.type === "annotation.added")).toHaveLength(1);
    }, 60000);
  });
});
