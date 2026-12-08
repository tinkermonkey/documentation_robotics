import { describe, it, expect } from "bun:test";
import { findRouteCandidates } from "../../../src/analyzers/cards/route-candidates.js";

const files: Record<string, string> = {
  "src/share.ts": [
    "export const shareRoutes = new Hono();",
    'shareRoutes.post("/share", async (c) => c.json({}));',
    '// shareRoutes.get("/commented", h)',
    'shareSetupRoutes.get(`/setup/share/:token`, h);',
    'app.get("/owners/:ownerId", h);',
    'const x = map.get(key);',
  ].join("\n"),
  "src/other.ts": 'router.delete("/untouched", h);',
  "tests/share.test.ts": 'app.get("/in-a-test", h);',
};
const sources = { files: Object.keys(files), read: (f: string) => files[f] };

describe("findRouteCandidates (#1722)", () => {
  it("lists verb calls with a path literal that no Route card covers, with where to check", () => {
    const { candidates } = findRouteCandidates(sources, ["src/share.ts"], new Set());
    expect(candidates.map((c) => `${c.method} ${c.path} ${c.file}:${c.line}`)).toEqual([
      "POST /share src/share.ts:2",
      "GET /setup/share/:token src/share.ts:4",
      "GET /owners/:ownerId src/share.ts:5",
    ]);
    expect(candidates[0].receiver).toBe("shareRoutes");
    expect(candidates[0].check).toContain("mounted");
  });

  it("leaves out a route a Route card already has, whatever its parameter spelling", () => {
    const { candidates } = findRouteCandidates(sources, ["src/share.ts"], new Set(["GET /owners/{}"]));
    expect(candidates.map((c) => c.path)).not.toContain("/owners/:ownerId");
  });

  it("reads only the changed files, and skips tests", () => {
    expect(findRouteCandidates(sources, ["src/other.ts"], new Set()).candidates.map((c) => c.path)).toEqual(["/untouched"]);
    expect(findRouteCandidates(sources, undefined, new Set()).candidates.map((c) => c.file)).not.toContain("tests/share.test.ts");
  });

  it("says which files it could not read", () => {
    const result = findRouteCandidates({ files: ["src/a.ts"], read: () => undefined }, undefined, new Set());
    expect(result.notRead).toEqual(["src/a.ts"]);
  });
});
