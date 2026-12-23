/**
 * model_show and model_search keep to their size budget and say what is true (0.24.0):
 *
 * - #2320: `sections` reads a whole description (or any named part) without the relationship bulk,
 *   and a byte-size test holds each answer to a budget on a hub with many relationships.
 * - #2332: `maxConnections` caps the relationships at every detail level, and says how many it left out.
 * - #2316: a search by source file names the secondary location that matched, and lists the elements
 *   whose primary location matched first.
 * - #2438: `match: "any"` matches whole words; `match: "substring"` is the old behaviour.
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Model } from "../../../src/core/model.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { modelAddHandler } from "../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../src/mcp/tools/model-update.js";
import {
  modelShowHandler,
  capRelationshipRows,
  ID_CONNECTIONS
} from "../../../src/mcp/tools/model-show.js";
import {
  modelSearchHandler,
  hasWholeWord
} from "../../../src/mcp/tools/model-search.js";

const HUB = "application.applicationfunction.hub";
const TESTS = 60;
const DEPENDENCIES = 12;
const LONG_DESCRIPTION = `The hub does one thing. ${"It also streams rows in batches and says so at length. ".repeat(40)}`;

/** Bytes of the JSON a handler returned. */
const size = (result: { content: Array<{ text?: string }> }) =>
  Buffer.byteLength(result.content[0].text!);
const parse = (result: { content: Array<{ text?: string }> }) =>
  JSON.parse(result.content[0].text!);

let rootPath: string;

beforeAll(async () => {
  clearModelCache();
  rootPath = join(
    tmpdir(),
    `dr-model-reads-size-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  await mkdir(rootPath, { recursive: true });
  await Model.init(rootPath, { name: "Reads size", version: "0.1.0" });
  const result = await modelAddHandler({
    rootPath,
    elements: [
      {
        layer: "application",
        type: "applicationfunction",
        name: "hub",
        description: LONG_DESCRIPTION,
        attributes: { documentation: "Documented." },
        sourceFile: "src/viewLogic.ts",
        sourceSymbol: "hub",
        sourceProvenance: "extracted"
      },
      ...Array.from({ length: DEPENDENCIES }, (_, i) => ({
        layer: "application",
        type: "applicationfunction",
        name: `dependency-${i}`
      })),
      ...Array.from({ length: TESTS }, (_, i) => ({
        layer: "testing",
        type: "testcasesketch",
        name: `hub-test-case-${i}-with-a-long-name-that-says-what-it-checks-in-some-detail`,
        attributes: { status: "automated", implementationFormat: "automated" }
      })),
      // Words that hold "pin" without being it, and the ones that are.
      {
        layer: "application",
        type: "applicationfunction",
        name: "mapping-rows"
      },
      { layer: "application", type: "applicationfunction", name: "spinner" },
      { layer: "application", type: "applicationfunction", name: "PinPopover" },
      { layer: "application", type: "applicationfunction", name: "pin-count" },
      // A file whose element has it as a secondary location, and one with it as the primary.
      {
        layer: "application",
        type: "applicationfunction",
        name: "url-state",
        sourceFile: "src/viewLogic.ts",
        sourceProvenance: "extracted"
      },
      {
        layer: "application",
        type: "applicationfunction",
        name: "viewer-reader",
        sourceFile: "src/viewerLogic.ts",
        sourceProvenance: "extracted"
      }
    ],
    relationships: [
      ...Array.from({ length: DEPENDENCIES }, (_, i) => ({
        source: HUB,
        predicate: "depends-on",
        target: `application.applicationfunction.dependency-${i}`
      })),
      ...Array.from({ length: TESTS }, (_, i) => ({
        source: `testing.testcasesketch.hub-test-case-${i}-with-a-long-name-that-says-what-it-checks-in-some-detail`,
        predicate: "tests",
        target: HUB
      }))
    ]
  });
  expect(result.isError).toBeFalsy();
  const secondary = await modelUpdateHandler({
    id: "application.applicationfunction.url-state",
    addSourceLocation: {
      file: "src/viewerLogic.ts",
      symbol: "readViewerState"
    },
    rootPath
  } as any);
  expect(secondary.isError).toBeFalsy();
  clearModelCache();
});

afterAll(async () => {
  clearModelCache();
  await rm(rootPath, { recursive: true, force: true });
});

describe("model_show: sections (#2320)", () => {
  it("reads a whole description without the relationships, in a small answer", async () => {
    const result = await modelShowHandler({
      id: HUB,
      sections: ["description"],
      rootPath
    });
    const shown = parse(result);
    expect(shown.description).toBe(LONG_DESCRIPTION);
    expect(shown.relationships).toBeUndefined();
    expect(shown.element).toBeUndefined();
    expect(size(result)).toBeLessThan(LONG_DESCRIPTION.length + 600);
  });

  it("returns each part named, and only those", async () => {
    const shown = parse(
      await modelShowHandler({
        id: HUB,
        sections: ["attributes", "sources"],
        rootPath
      })
    );
    expect(shown.attributes).toEqual({ documentation: "Documented." });
    expect(shown.sources.locations[0]).toMatchObject({
      file: "src/viewLogic.ts",
      symbol: "hub"
    });
    expect(shown.description).toBeUndefined();
    expect(shown.relationships).toBeUndefined();
  });

  it("with ids, one entry per element, ten a page, with ids not in the model listed", async () => {
    const shown = parse(
      await modelShowHandler({
        ids: [HUB, "application.applicationfunction.nope"],
        sections: ["description"],
        rootPath
      })
    );
    expect(shown.detail).toBe("sections");
    expect(shown.elements).toHaveLength(1);
    expect(shown.elements[0].description).toBe(LONG_DESCRIPTION);
    expect(shown.notFound).toEqual(["application.applicationfunction.nope"]);
  });

  it("refuses a section it does not take, naming the ones it does", async () => {
    const { modelShowTool } =
      await import("../../../src/mcp/tools/model-show.js");
    const parsed = (modelShowTool.inputSchema.sections as any).safeParse([
      "summary"
    ]);
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error.issues)).toContain(
      "sections takes description, attributes, sources, relationships, acceptedGaps"
    );
  });
});

describe("model_show: maxConnections at every detail level (#2332)", () => {
  it("caps the relationships of detail: full per predicate and direction, and counts the rest", async () => {
    const whole = parse(
      await modelShowHandler({ id: HUB, detail: "full", rootPath })
    );
    expect(whole.relationships.incoming).toHaveLength(TESTS);
    expect(whole.relationships.outgoing).toHaveLength(DEPENDENCIES);
    expect(whole.relationships.notListed).toBeUndefined();

    const capped = parse(
      await modelShowHandler({
        id: HUB,
        detail: "full",
        maxConnections: 4,
        rootPath
      })
    );
    expect(capped.relationships.incoming).toHaveLength(4);
    expect(capped.relationships.outgoing).toHaveLength(4);
    expect(capped.relationships.notListed).toEqual({
      "tests ← testing": TESTS - 4,
      "depends-on → application": DEPENDENCIES - 4
    });
    expect(capped.relationships.total).toEqual({
      outgoing: DEPENDENCIES,
      incoming: TESTS
    });
    expect(capped.relationships.message).toContain(
      `${TESTS - 4 + DEPENDENCIES - 4} relationships are not listed`
    );
  });

  it("caps the relationships section and each element of an ids read the same way", async () => {
    const section = parse(
      await modelShowHandler({
        id: HUB,
        sections: ["relationships"],
        maxConnections: 2,
        rootPath
      })
    );
    expect(section.relationships.incoming).toHaveLength(2);
    expect(section.relationships.notListed["tests ← testing"]).toBe(TESTS - 2);

    const several = parse(
      await modelShowHandler({
        ids: [HUB],
        detail: "full",
        maxConnections: 3,
        rootPath
      })
    );
    expect(several.elements[0].relationships.incoming).toHaveLength(3);
  });

  it("maxConnections: 0 lists none and counts all", async () => {
    const none = parse(
      await modelShowHandler({
        id: HUB,
        detail: "full",
        maxConnections: 0,
        rootPath
      })
    );
    expect(none.relationships.incoming).toEqual([]);
    expect(none.relationships.outgoing).toEqual([]);
    expect(
      Object.values(
        none.relationships.notListed as Record<string, number>
      ).reduce((a, b) => a + b, 0)
    ).toBe(TESTS + DEPENDENCIES);
  });

  it("lists the staged ones first, so a cap never hides what a plan changes", () => {
    const rows = [
      {
        source: "testing.a",
        predicate: "tests",
        target: "x.y.z",
        status: "unchanged"
      },
      {
        source: "testing.b",
        predicate: "tests",
        target: "x.y.z",
        status: "added"
      },
      {
        source: "testing.c",
        predicate: "tests",
        target: "x.y.z",
        status: "unchanged"
      }
    ];
    const capped = capRelationshipRows(rows, "in", 1);
    expect(capped.rows.map((r) => r.source)).toEqual(["testing.b"]);
    expect(capped.notListed).toEqual({ "tests ← testing": 2 });
  });
});

describe("model_show answers stay in their size budget (#2320)", () => {
  // A hub with 72 relationships: the whole element is the answer that was 52 KB on a real model.
  it("the element read whole lists at most ID_CONNECTIONS per predicate and direction", async () => {
    const result = await modelShowHandler({ id: HUB, rootPath });
    const shown = parse(result);
    expect(shown.relationships.incoming).toHaveLength(
      Math.min(TESTS, ID_CONNECTIONS)
    );
    expect(shown.relationships.notListed["tests ← testing"]).toBe(
      TESTS - ID_CONNECTIONS
    );
    expect(shown.relationships.message).toContain("detail");
    const full = await modelShowHandler({ id: HUB, detail: "full", rootPath });
    expect(size(result)).toBeLessThan(size(full));
  });

  it("the compact card of a hub is under 3 KB, and the sections answer under 6 KB with its whole description", async () => {
    expect(
      size(await modelShowHandler({ id: HUB, detail: "compact", rootPath }))
    ).toBeLessThan(3_000);
    expect(size(await modelShowHandler({ ids: [HUB], rootPath }))).toBeLessThan(
      3_000
    );
    expect(
      size(
        await modelShowHandler({
          id: HUB,
          sections: ["description", "attributes", "sources"],
          rootPath
        })
      )
    ).toBeLessThan(6_000);
  });

  it("with maxConnections the whole element of a hub is under 12 KB", async () => {
    expect(
      size(
        await modelShowHandler({
          id: HUB,
          detail: "full",
          maxConnections: 5,
          rootPath
        })
      )
    ).toBeLessThan(12_000);
  });
});

describe("model_search answers stay in their size budget (#2320)", () => {
  it("a compact page of 50 results is under 20 KB, with descriptions cut to a sentence", async () => {
    const result = await modelSearchHandler({
      query: "hub",
      fields: ["id", "name"],
      rootPath
    });
    const found = parse(result);
    expect(found.detail ?? "compact").toBe("compact");
    expect(found.results.length).toBeLessThanOrEqual(50);
    expect(found.count).toBeGreaterThan(50);
    expect(size(result)).toBeLessThan(20_000);
    const hub = found.results.find((r: any) => r.id === HUB);
    expect(hub.description.length).toBeLessThanOrEqual(160);
  });
});

describe("model_search by source file names the location that matched (#2316)", () => {
  it("shows the secondary location, with its symbol, and lists primary matches first", async () => {
    const found = parse(
      await modelSearchHandler({ sourceFile: "src/viewerLogic.ts", rootPath })
    );
    expect(found.results.map((r: any) => r.id)).toEqual([
      "application.applicationfunction.viewer-reader",
      "application.applicationfunction.url-state"
    ]);
    const [primary, secondary] = found.results;
    expect(primary.matchedSource).toBeUndefined();
    expect(primary.sourceFile).toBe("src/viewerLogic.ts");
    // The element's own sourceFile stays its primary location; matchedSource says which one matched.
    expect(secondary.sourceFile).toBe("src/viewLogic.ts");
    expect(secondary.matchedSource).toBe("src/viewerLogic.ts#readViewerState");
    expect(found.more).toContain("matchedSource");
  });
});

describe("model_search match: any matches whole words (#2438)", () => {
  const ids = (found: any) => found.results.map((r: any) => r.name).sort();

  it("finds pin, PinPopover and pin-count, not mapping or spinner", async () => {
    const found = parse(
      await modelSearchHandler({ query: "pin", match: "any", rootPath })
    );
    expect(ids(found)).toEqual(["PinPopover", "pin-count"]);
  });

  it("a camelCase name is also found whole, by the word it is written as", async () => {
    const found = parse(
      await modelSearchHandler({ query: "pinpopover", match: "any", rootPath })
    );
    expect(ids(found)).toEqual(["PinPopover"]);
  });

  it("match: substring finds a word inside other words, as any did", async () => {
    const found = parse(
      await modelSearchHandler({ query: "pin", match: "substring", rootPath })
    );
    expect(ids(found)).toEqual([
      "PinPopover",
      "mapping-rows",
      "pin-count",
      "spinner"
    ]);
  });

  it("any with several words counts a word only where it is whole, and ranks more words first", async () => {
    const found = parse(
      await modelSearchHandler({
        query: "pin count spinner",
        match: "any",
        rootPath
      })
    );
    expect(found.results[0].name).toBe("pin-count");
    expect(ids(found)).toEqual(["PinPopover", "pin-count", "spinner"]);
  });

  it("says when whole words found nothing and the substring would", async () => {
    const found = parse(
      await modelSearchHandler({ query: "inn", match: "any", rootPath })
    );
    expect(found.count).toBe(0);
    expect(found.more).toContain('match: "substring"');
  });

  it("phrase and all match as before", async () => {
    expect(
      parse(await modelSearchHandler({ query: "pin", rootPath })).count
    ).toBe(4);
    expect(
      parse(
        await modelSearchHandler({ query: "pin count", match: "all", rootPath })
      ).count
    ).toBeGreaterThan(0);
  });

  it("hasWholeWord bounds a word by the ends or a character that is not a letter or digit", () => {
    expect(hasWholeWord("a.b.pin-popover", "pin")).toBe(true);
    expect(hasWholeWord("a.b.mapping", "pin")).toBe(false);
    expect(hasWholeWord("spinner pin", "pin")).toBe(true);
    expect(hasWholeWord("pin2", "pin")).toBe(false);
  });
});
