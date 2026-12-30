/**
 * changeset_brief shows a plan's own faults before the build: the elements its description names
 * that it changes nothing for (#2710), and a connection the elements from the same source file have
 * that an added one lacks (#2814).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelDeleteHandler } from "../../../src/mcp/tools/model-delete.js";
import { changesetCreateHandler } from "../../../src/mcp/tools/changeset-lifecycle.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import { relationshipAddHandler } from "../../../src/mcp/tools/relationship-tools.js";
import { changesetBriefHandler } from "../../../src/mcp/tools/changeset-analysis-tools.js";
import { gapAcceptHandler } from "../../../src/mcp/tools/gap-tools.js";

let rootPath: string;

function text(result: any): string {
  if (result.isError) throw new Error(result.content[0].text);
  return result.content[0].text;
}

async function add(layer: string, type: string, name: string, extra: Record<string, unknown> = {}): Promise<string> {
  text(await modelAddHandler({ layer, type, name, ...extra, rootPath } as any));
  return `${layer}.${type}.${name}`;
}

async function relate(source: string, predicate: string, target: string): Promise<void> {
  text(await relationshipAddHandler({ source, predicate, target, rootPath }));
}

async function brief(args: Record<string, unknown> = {}): Promise<any> {
  return JSON.parse(text(await changesetBriefHandler({ ...(args as any), rootPath })));
}

async function plan(description: string): Promise<void> {
  text(await changesetCreateHandler({ name: "the-plan", description, rootPath }));
}

const from = (file: string) => ({ sourceFile: file, sourceProvenance: "manual" });
const fn = (name: string, file = `src/${name}.ts`) => add("application", "applicationfunction", name, from(file));

beforeEach(async () => {
  clearModelCache();
  rootPath = join(tmpdir(), `dr-mcp-plan-faults-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Plan Faults Model", version: "0.1.0" });
});

afterEach(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("changeset_brief descriptionMentions (#2710)", () => {
  const READ = "application.applicationfunction.read-orders";
  const WRITE = "application.applicationfunction.write-orders";
  const MISSING = "application.applicationfunction.sort-orders";
  const PARSE = "application.applicationfunction.parse-orders";

  beforeEach(async () => {
    await fn("read-orders");
    await fn("write-orders");
    await fn("parse-orders");
  });

  it("lists the named elements the plan changes nothing for, apart from ids the model does not have", async () => {
    await plan(
      `Change **${READ}** and \`${WRITE}\`. Also ${MISSING}. Context: ${PARSE}, which stays.\n` +
        `New: application.applicationfunction.export-orders.`
    );
    await fn("export-orders");
    text(await modelUpdateHandler({ id: READ, description: "Reads in batches.", rootPath } as any));

    const json = await brief();
    expect(json.descriptionMentions).toEqual({
      unchanged: { count: 2, ids: [WRITE, PARSE] },
      notInModel: { count: 1, ids: [MISSING] },
      note: expect.stringContaining("context"),
    });
    const full = await brief({ detail: "full" });
    expect(full.descriptionMentions).toEqual({ unchanged: [WRITE, PARSE], notInModel: [MISSING] });
  });

  it("is absent when everything named is staged, an end of a staged relationship, or deleted", async () => {
    await plan(`${READ} now depends on ${WRITE}; ${PARSE} goes.`);
    await relate(READ, "depends-on", WRITE);
    text(await modelDeleteHandler({ id: PARSE, cascade: true, rootPath } as any));

    expect((await brief()).descriptionMentions).toBeUndefined();
  });

  it("matches whole element ids only", async () => {
    await plan(
      "Read the orders. Not ids: motivation.goal.*, application.applicationfunction.<name>, docs/application.applicationfunction.a-doc, " +
        "application.applicationfunction.ts.map, application.thing.name, @other/application.applicationfunction.far-away, " +
        "application.applicationfunction.read-… and testing.testcasesketch.some-*."
    );

    expect((await brief()).descriptionMentions).toBeUndefined();
  });

  it("reads ids written in markdown and against an arrow", async () => {
    await plan(
      `*${MISSING}* and _${PARSE}_; ${READ}->${WRITE}. Not an id: application.applicationfunction.read-* or application.applicationfunction.write*`
    );

    expect((await brief({ detail: "full" })).descriptionMentions).toEqual({ unchanged: [PARSE, READ, WRITE], notInModel: [MISSING] });
  });

  it("reads an id that closes a bold phrase", async () => {
    await plan(`**Context: ${READ}**`);

    expect((await brief({ detail: "full" })).descriptionMentions?.unchanged).toEqual([READ]);
  });

  it("is not narrowed by layers or ids, which pick changed elements", async () => {
    await plan(`See ${READ} and ${MISSING}.`);
    await fn("export-orders");

    const json = await brief({ sections: ["changes", "descriptionMentions"], layers: ["testing"] });
    expect(json.descriptionMentions).toMatchObject({ unchanged: { count: 1, ids: [READ] }, notInModel: { count: 1, ids: [MISSING] } });
  });

  it("is a section of its own, paged with a true total", async () => {
    await plan(`See ${READ}, ${WRITE} and ${MISSING}.`);

    const first = await brief({ sections: ["descriptionMentions"], limit: 1 });
    expect(first.descriptionMentions).toMatchObject({ unchanged: { count: 2, ids: [READ] }, notInModel: { count: 1, ids: [MISSING] } });
    expect(first.page.totals).toEqual({ "descriptionMentions.unchanged": 2, "descriptionMentions.notInModel": 1 });
    const second = await brief({ sections: ["descriptionMentions"], limit: 1, offset: first.page.nextOffset });
    expect(second.descriptionMentions).toMatchObject({ unchanged: { count: 2, ids: [WRITE] }, notInModel: { count: 1, ids: [] } });
    // Only the section asked for carries them.
    expect((await brief({ sections: ["gaps"] })).descriptionMentions).toBeUndefined();
  });
});

describe("changeset_brief peer gaps from one source file (#2814)", () => {
  const FILE = "tests/orders.test.ts";
  const TARGET = "testing.testcoveragetarget.orders";

  const sketch = (name: string, file = FILE) =>
    add("testing", "testcasesketch", name, { attributes: { status: "implemented" }, ...from(file) });

  beforeEach(async () => {
    await add("testing", "testcoveragetarget", "orders", { attributes: { targetType: "application-component" } });
    for (const n of [1, 2, 3]) {
      const target = await fn(`step-${n}`);
      const test = await sketch(`case-${n}`);
      await relate(test, "tests", target);
      await relate(TARGET, "composes", test);
    }
    await fn("step-4");
  });

  it("reports a test sketch left out of the coverage target its file's other sketches are in", async () => {
    await plan("Add a test.");
    const added = await sketch("case-4");
    await relate(added, "tests", "application.applicationfunction.step-4");

    const full = await brief({ detail: "full" });
    expect(full.gaps).toEqual([
      {
        kind: "peer-pattern",
        element: added,
        detail:
          "3 of 3 existing testing.testcasesketch elements from the same source file have testing.testcoveragetarget --composes--> them; this one has none.",
        examples: expect.arrayContaining([`${TARGET} --composes--> testing.testcasesketch.case-1`]),
        connection: { direction: "in", predicate: "composes", otherType: "testing.testcoveragetarget" },
      },
    ]);
    const section = await brief({ sections: ["gaps"] });
    expect(section.gaps).toEqual([
      `${added}: peer-pattern: 3 of 3 peers in its source file have testing.testcoveragetarget --composes--> it`,
    ]);
  });

  it("reports nothing for a sketch in a file whose others have no such connection", async () => {
    await plan("Add a test.");
    const added = await sketch("case-4", "tests/other.test.ts");
    await relate(added, "tests", "application.applicationfunction.step-4");

    expect((await brief({ detail: "full" })).gaps).toEqual([]);
  });

  it("does not tell a sketch to test a second type because its file's others test that type", async () => {
    await plan("Add a test.");
    await add("application", "applicationservice", "orders-api", { attributes: { serviceType: "synchronous" } });
    const added = await sketch("case-4");
    await relate(added, "tests", "application.applicationservice.orders-api");

    const gaps = (await brief({ detail: "full" })).gaps.filter((g: any) => g.element === added);
    expect(gaps.map((g: any) => g.connection.predicate)).toEqual(["composes"]);
  });

  it("closes a same-file gap the sketch accepts", async () => {
    await plan("Add a test.");
    const added = await sketch("case-4");
    await relate(added, "tests", "application.applicationfunction.step-4");
    const gap = { element: added, direction: "incoming", predicate: "composes", otherType: "testing.testcoveragetarget" };
    text(await gapAcceptHandler({ ...gap, reason: "Run by hand", rootPath } as any));

    const full = await brief({ detail: "full" });
    expect(full.gaps).toEqual([]);
    expect(full.acceptedGaps).toEqual([expect.objectContaining({ element: added, answersPeerPattern: expect.anything() })]);
  });

  it("keeps one gap in a delta when the peers that show it change", async () => {
    await plan("Add a test.");
    const added = await sketch("case-4");
    await relate(added, "tests", "application.applicationfunction.step-1");
    const before = await brief({ detail: "full" });
    expect(before.gaps[0].detail).toContain("from the same source file");
    await relate("testing.testcasesketch.case-2", "tests", "application.applicationfunction.step-1");

    const after = await brief({ detail: "full", since: before.revisionToken });
    expect(after.gaps.find((g: any) => g.element === added).detail).toContain("wired like this one");
    expect(after.delta.gaps).toEqual({ opened: [], closed: [] });
  });

  it("counts the two kinds of peer apart, so one does not dilute the other", async () => {
    // Four sketches of other files test step-1 too, and no target composes them.
    for (const n of [1, 2, 3, 4]) {
      await relate(await sketch(`other-${n}`, `tests/other-${n}.test.ts`), "tests", "application.applicationfunction.step-1");
    }
    await plan("Add a test.");
    const added = await sketch("case-4");
    await relate(added, "tests", "application.applicationfunction.step-1");

    const gaps = (await brief({ detail: "full" })).gaps.filter((g: any) => g.element === added);
    expect(gaps.map((g: any) => g.connection.predicate)).toEqual(["composes"]);
  });
});
