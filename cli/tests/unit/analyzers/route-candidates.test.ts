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

describe("findRouteCandidates: registrations the graph has no served route for (#2062)", () => {
  const go: Record<string, string> = {
    "internal/api/api.go": [
      "func Serve(mux *http.ServeMux, h *handler) {",
      '\tmux.HandleFunc("POST /v1/users", h.createUserHandler)',
      '\tmux.HandleFunc("GET /v1/users/{userID}", h.userByIDHandler)',
      '\tmux.Handle("/v1/", apiHandler)',
      "}",
    ].join("\n"),
    "internal/fever/handler.go": 'mux.HandleFunc("/fever/", h.serve)',
    "client/client.go": 'resp, err := c.request.Post("/v1/users", body)',
  };
  const goSources = { files: Object.keys(go), read: (f: string) => go[f] };

  it("reads method patterns and Handle/HandleFunc paths, and groups the candidates by file", () => {
    const { candidates, byFile } = findRouteCandidates(goSources, undefined, new Set(["ANY /fever"]));
    expect(candidates.filter((c) => c.file === "internal/api/api.go").map((c) => `${c.method} ${c.path} ${c.receiver}`)).toEqual([
      "POST /v1/users mux",
      "GET /v1/users/{userID} mux",
      "ANY /v1/ mux",
    ]);
    expect(byFile[0]).toEqual({ file: "internal/api/api.go", candidates: 3 });
    // A served Route card covers the fever registration.
    expect(candidates.map((c) => c.file)).not.toContain("internal/fever/handler.go");
  });

  it("is hidden only by a served route's card, so the caller passes served routes alone", () => {
    const served = new Set(["POST /v1/users"]);
    expect(findRouteCandidates(goSources, ["internal/api/api.go"], served).candidates.map((c) => c.path)).not.toContain("/v1/users");
    expect(findRouteCandidates(goSources, ["internal/api/api.go"], new Set()).candidates.map((c) => c.path)).toContain("/v1/users");
  });
});

describe("findRouteCandidates: a line already on a route card (#2062)", () => {
  it("leaves out a call the graph reaches the route from, in that file", () => {
    const files: Record<string, string> = { "client/client.go": 'c.request.Post("/v1/users", body)', "internal/api/api.go": 'mux.HandleFunc("POST /v1/users", h)' };
    const sources = { files: Object.keys(files), read: (f: string) => files[f] };
    const { candidates } = findRouteCandidates(sources, undefined, new Set(), new Set(["POST /v1/users@client/client.go"]));
    expect(candidates.map((c) => c.file)).toEqual(["internal/api/api.go"]);
  });

  it("skips block-comment lines and lists a route once per line", () => {
    const files: Record<string, string> = {
      "src/routes.ts": '/** e.g. app.get("/doc", handler) */\nmux.Handle("/v1/", a); mux.Handle("/v1/", a)',
    };
    const sources = { files: Object.keys(files), read: (f: string) => files[f] };
    expect(findRouteCandidates(sources, undefined, new Set()).candidates.map((c) => `${c.method} ${c.path} :${c.line}`)).toEqual(["ANY /v1/ :2"]);
  });
});

describe("findRouteCandidates: only the lines a range changed (#2521)", () => {
  const server = [
    'import { Hono } from "hono";',
    "class Server {",
    '  setup() { this.app.all("/mcp", mcpHandler); }',
    "  routes() {",
    '    this.app.get("/health", healthHandler);',
    '    this.app.post("/central/health", centralHealth);',
    "  }",
    "}",
  ].join("\n");
  const files: Record<string, string> = { "src/server.ts": server, "src/new.ts": 'app.get("/created", h);' };
  const sources = { files: Object.keys(files), read: (f: string) => files[f] };
  const key = (c: { method: string; path: string; line: number }) => `${c.method} ${c.path}:${c.line}`;

  it("lists a registration on a changed line, and counts the ones the changed file holds on lines it did not change", () => {
    const hunks = new Map([["src/server.ts", [[6, 6] as [number, number]]]]);
    const result = findRouteCandidates(sources, ["src/server.ts"], new Set(), new Set(), hunks);
    expect(result.candidates.map(key)).toEqual(["POST /central/health:6"]);
    expect(result.outsideChangedLines).toBe(2);
    expect(result.byFile).toEqual([{ file: "src/server.ts", candidates: 1 }]);
    expect(result.changedLinesUnread).toBeUndefined();
  });

  it("lists every registration of a file the range created, and none of a file with no changed lines", () => {
    const hunks = new Map<string, "all" | Array<[number, number]>>([
      ["src/new.ts", "all"],
      ["src/server.ts", []],
    ]);
    const result = findRouteCandidates(sources, ["src/server.ts", "src/new.ts"], new Set(), new Set(), hunks);
    expect(result.candidates.map((c) => `${c.file}:${c.line}`)).toEqual(["src/new.ts:1"]);
    expect(result.outsideChangedLines).toBe(3);
  });

  it("a deletion marker next to a registration does not make it a changed line", () => {
    const hunks = new Map([["src/server.ts", [[4, 4, true] as [number, number, boolean]]]]);
    const result = findRouteCandidates(sources, ["src/server.ts"], new Set(), new Set(), hunks);
    expect(result.candidates).toEqual([]);
  });

  it("says the changed lines were not read when a range comes without them, and lists the whole file", () => {
    const result = findRouteCandidates(sources, ["src/server.ts"], new Set());
    expect(result.candidates.map(key)).toEqual(["ANY /mcp:3", "GET /health:5", "POST /central/health:6"]);
    expect(result.changedLinesUnread).toBe(true);
    expect(result.outsideChangedLines).toBeUndefined();
  });

  it("a run with no range reads every file and says nothing of lines", () => {
    const result = findRouteCandidates(sources, undefined, new Set());
    expect(result.outsideChangedLines).toBeUndefined();
    expect(result.changedLinesUnread).toBeUndefined();
  });
});
