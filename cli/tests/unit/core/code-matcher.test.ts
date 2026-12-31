import { describe, expect, it } from "bun:test";
import {
  CodeMatcher,
  elementRouteKey,
  slugReadsAsRoute,
  elementLocations,
  joinRoutePrefix,
  nearTitle,
  normPath,
  renamedTitleCandidates,
  routeKey, sameRouteSymbol,
  routeKeyOf,
  testTitleMatches,
  routeKeysWithPrefixes,
  routerPrefixes,
  routerPrefixReader,
  routeAnswers,
  type MatchableElement,
} from "../../../src/core/code-matcher.js";

const el = (id: string, locations: Array<{ file: string; symbol?: string }>, extra: Partial<MatchableElement> = {}): MatchableElement => {
  const [layer, type] = id.split(".");
  return { id, layer, type, attributes: {}, sourceReference: { locations }, ...extra };
};

describe("elementLocations (#2351)", () => {
  it("reads every location, cleaned, never only the first", () => {
    const e = el("api.operation.get-review-value", [{ file: "./app/routes.py", symbol: "GET /review-value" }, { file: "app\\routes.py", symbol: " get_review_value " }, { file: "" }]);
    expect(elementLocations(e)).toEqual([
      { file: "app/routes.py", symbol: "GET /review-value" },
      { file: "app/routes.py", symbol: "get_review_value" },
    ]);
  });

  it("merges the base element's locations after the element's own", () => {
    const update = el("application.applicationfunction.f", []);
    const base = el("application.applicationfunction.f", [{ file: "src/f.ts", symbol: "f" }]);
    expect(elementLocations(update, { base })).toEqual([{ file: "src/f.ts", symbol: "f", fromBase: true }]);
  });

  it("gives a location in a renamed file at the new path, with where it came from", () => {
    const e = el("testing.testcasesketch.s", [{ file: "tests/old.test.ts", symbol: "suite > case" }]);
    expect(elementLocations(e, { renames: new Map([["tests/old.test.ts", "tests/new.test.ts"]]) })).toEqual([
      { file: "tests/new.test.ts", symbol: "suite > case", renamedFrom: "tests/old.test.ts" },
    ]);
  });
});

describe("routes (#2159, #2274)", () => {
  it("one key for every spelling of a route", () => {
    expect(routeKey("POST /api/boards/{boardId}/generate")).toBe("POST /api/boards/{}/generate");
    expect(routeKey("__route__POST__/api/boards/{}/generate")).toBe("POST /api/boards/{}/generate");
    expect(routeKey("POST /api/boards/:boardId/generate/")).toBe("POST /api/boards/{}/generate");
    expect(routeKeyOf("post", "/api/boards/{id}/generate")).toBe("POST /api/boards/{}/generate");
    expect(routeKey("get_review_value")).toBeNull();
    expect(normPath("")).toBe("/");
  });

  it("tells one route's spellings from two routes (#2930)", () => {
    expect(sameRouteSymbol("GET /users/{id}", "GET /users/:userId")).toBe(true);
    expect(sameRouteSymbol("GET /items", "GET /items/")).toBe(false);
    expect(sameRouteSymbol("__route__GET__/users/{}", "GET /users/:id")).toBe(true);
    expect(sameRouteSymbol("GET /flights/{from}-{to}", "GET /flights/:from-:to")).toBe(true);
    expect(sameRouteSymbol("POST /v1/files:batch", "POST /v1/files:copy")).toBe(false);
    expect(sameRouteSymbol("POST /v1/files/{id}:cancel", "POST /v1/files/:id:archive")).toBe(false);
    expect(sameRouteSymbol("GET /users", "POST /users")).toBe(false);
    expect(sameRouteSymbol("handler", "handler")).toBe(false);
  });

  it("reads FastAPI and Flask router prefixes from a file", () => {
    expect(routerPrefixes('router = APIRouter(prefix="/api", tags=["review"])')).toEqual(["/api"]);
    expect(routerPrefixes("bp = Blueprint('admin', __name__, url_prefix='/admin/')")).toEqual(["/admin"]);
    expect(routerPrefixes("router = APIRouter()")).toEqual([]);
    expect(routerPrefixes(null)).toEqual([]);
    // A prefix after a nested call, as FastAPI dependencies are written.
    expect(routerPrefixes('router = APIRouter(dependencies=[Depends(auth)], prefix="/api")')).toEqual(["/api"]);
  });

  it("reads each file's prefixes once, and an unreadable file as none", () => {
    let reads = 0;
    const of = routerPrefixReader((file) => {
      reads++;
      if (file === "gone.py") throw new Error("ENOENT");
      return 'router = APIRouter(prefix="/api")';
    });
    expect(of("a.py")).toEqual(["/api"]);
    expect(of("a.py")).toEqual(["/api"]);
    expect(of("gone.py")).toEqual([]);
    expect(reads).toBe(2);
  });

  it("answers a key the model names from a route the graph has, the other direction (#2274)", () => {
    expect(routeAnswers("__route__POST__/api/boards/:boardId/generate", "POST /api/boards/{}/generate")).toBe(true);
    expect(routeAnswers("__route__GET__/review-value", "GET /api/review-value")).toBe(false);
    expect(routeAnswers("__route__GET__/review-value", "GET /api/review-value", ["/api"])).toBe(true);
    expect(routeAnswers("helpers", "GET /x")).toBe(false);
  });

  it("joins a prefix to a route path, an empty path being the prefix itself (#2074)", () => {
    expect(joinRoutePrefix("/api", "/review-value")).toBe("/api/review-value");
    expect(joinRoutePrefix("/api/", "/")).toBe("/api");
    expect(routeKeysWithPrefixes("GET /", ["/api/mappings"])).toEqual(["GET /", "GET /api/mappings"]);
    expect(routeKeysWithPrefixes("GET /api/x", ["/api"])).toEqual(["GET /api/x"]);
  });
});

describe("CodeMatcher (#2351)", () => {
  it("pairs a route on any of an operation's locations, not only the first (#2159)", () => {
    const op = el("api.operation.get-review-value", [
      { file: "app/routes.py", symbol: "GET /api/review-value" },
      { file: "app/routes.py", symbol: "get_review_value" },
    ]);
    const matcher = new CodeMatcher([op]);
    expect(matcher.match({ file: "app/routes.py", symbols: ["get_review_value"] })).toMatchObject([{ element: op, by: "symbol" }]);
  });

  it("pairs a route read without its router prefix with the model's full path (#2159)", () => {
    const op = el("api.operation.get-review-value", [{ file: "app/routes.py", symbol: "GET /api/review-value" }]);
    const matcher = new CodeMatcher([op]);
    expect(matcher.match({ file: "app/routes.py", route: "GET /review-value" })).toEqual([]);
    expect(matcher.match({ file: "app/routes.py", route: "GET /review-value", prefixes: ["/api"] })).toMatchObject([{ element: op, by: "route" }]);
  });

  it("pairs path parameters whatever their names (#2274)", () => {
    const op = el("api.operation.generate", [{ file: "apps/worker/src/routes/generate.ts", symbol: "POST /api/boards/{}/generate" }]);
    const matcher = new CodeMatcher([op]);
    expect(matcher.match({ file: "apps/worker/src/routes/generate.ts", route: "__route__POST__/api/boards/:boardId/generate" })).toMatchObject([
      { element: op, by: "route" },
    ]);
  });

  it("pairs an operation by its method and path", () => {
    const op = el("api.operation.list", [], { attributes: { http_method: "get", http_path: "/owners/{ownerId}" } });
    expect(new CodeMatcher([op]).match({ file: "src/x.ts", route: "GET /owners/{}" })).toMatchObject([{ element: op, by: "attributes" }]);
    expect(new CodeMatcher([op], { attributeRoutes: "none" }).match({ file: "src/x.ts", route: "GET /owners/{}" })).toEqual([]);
  });

  it("indexes by method and path only the operations that name no code, when asked", () => {
    const sourced = el("api.operation.health", [{ file: "svc/a.ts", symbol: "health" }], { attributes: { http_method: "GET", http_path: "/health" } });
    expect(new CodeMatcher([sourced], { attributeRoutes: "unsourced" }).match({ file: "svc/b.ts", route: "GET /health" })).toEqual([]);
  });

  it("pairs a symbol in a renamed file at its new path (#2107)", () => {
    const sketch = el("testing.testcasesketch.s", [{ file: "tests/old.test.ts", symbol: "suite > case" }]);
    const matcher = new CodeMatcher([sketch], { renames: new Map([["tests/old.test.ts", "tests/new.test.ts"]]) });
    expect(matcher.match({ file: "tests/new.test.ts", symbols: ["suite > case"] })).toMatchObject([{ element: sketch, by: "symbol", renamed: true }]);
    expect(matcher.match({ file: "tests/old.test.ts", symbols: ["suite > case"] })).toEqual([]);
  });

  it("pairs an update with what it updates, through its base", () => {
    const update = el("application.applicationfunction.f", []);
    const base = el("application.applicationfunction.f", [{ file: "src/f.ts", symbol: "f" }]);
    const matcher = new CodeMatcher([update], { baseOf: () => base });
    expect(matcher.match({ file: "src/f.ts", symbols: ["f"] })).toMatchObject([{ element: update, by: "symbol" }]);
  });

  it("returns every element of the tier that pairs: which is which is the agent's to read", () => {
    const a = el("api.operation.a", [{ file: "src/r.ts", symbol: "GET /x" }]);
    const b = el("api.operation.b", [{ file: "src/r.ts", symbol: "GET /x" }]);
    expect(new CodeMatcher([a, b]).match({ file: "src/r.ts", route: "GET /x" }).map((h) => h.element.id)).toEqual(["api.operation.a", "api.operation.b"]);
  });

  it("pairs a route with no file by the route any location names", () => {
    const op = el("api.operation.x", [{ file: "src/r.ts", symbol: "GET /x" }]);
    expect(new CodeMatcher([op]).match({ file: null, route: "GET /x" })).toMatchObject([{ element: op, by: "route-elsewhere" }]);
  });
});

describe("renamed test titles (#2057)", () => {
  it("reads a reworded tail, a moved suite and a reworded title as near", () => {
    expect(
      nearTitle(
        "gold mode > shows the note of an element not in gold (a spurious candidate), not of one in gold",
        "gold mode > shows the note of an element not in gold (a spurious candidate), not a gold element's tier note"
      )
    ).toBe(true);
    expect(nearTitle("changeset_commit confirmation > lands the plan", "changeset_commit > lands the plan")).toBe(true);
    expect(nearTitle("model > loads layers", "model > saves the manifest")).toBe(false);
  });

  it("offers the near titles, else the only unpaired one beside the only missing sketch", () => {
    expect(renamedTitleCandidates("suite > old name for the drag test", ["suite > old name for the drag test, renamed", "suite > other"])).toEqual([
      { title: "suite > old name for the drag test, renamed", why: "near" },
    ]);
    expect(renamedTitleCandidates("survives a one-node drag", ["other pins move only where a gap needs room"], { onlyMissing: true })).toEqual([
      { title: "other pins move only where a gap needs room", why: "only-unpaired" },
    ]);
    expect(renamedTitleCandidates("survives a one-node drag", ["other pins move only where a gap needs room"])).toEqual([]);
    expect(renamedTitleCandidates("a", ["b", "c"], { onlyMissing: true })).toEqual([]);
  });
});

describe("an operation's route from its id (#2166)", () => {
  it("reads a route key from attributes, a name or a symbol", () => {
    expect(elementRouteKey(el("api.operation.a", [], { attributes: { http_method: "get", http_path: "/a/{id}/" } }))).toBe("GET /a/{}");
    expect(elementRouteKey(el("api.operation.b", [], { name: "POST /a/{x}" }))).toBe("POST /a/{}");
    expect(elementRouteKey(el("api.operation.c", [{ file: "r.ts", symbol: "DELETE /a" }]))).toBe("DELETE /a");
    expect(elementRouteKey(el("api.operation.d", [{ file: "r.ts", symbol: "handler" }]))).toBeNull();
  });

  it("an id-name reads as a route when the method and fixed segments are there and a parameter is any words", () => {
    expect(slugReadsAsRoute("get-api-boards-board-id", "GET /api/boards/{}")).toBe(true);
    expect(slugReadsAsRoute("getApiBoardsBoardId", "GET /api/boards/{}")).toBe(true);
    expect(slugReadsAsRoute("delete-api-boards-board-id-generations-generation-id", "DELETE /api/boards/{}/generations/{}")).toBe(true);
    expect(slugReadsAsRoute("get-api-boards", "GET /api/boards/{}")).toBe(false);
    expect(slugReadsAsRoute("post-api-boards-board-id", "GET /api/boards/{}")).toBe(false);
    // A parameter takes one or two words, so a longer route's own segment is not read as a parameter.
    expect(slugReadsAsRoute("get-api-boards-board-id-copy", "GET /api/boards/{}")).toBe(false);
    expect(slugReadsAsRoute("get-api-boards-board-id-copy", "GET /api/boards/{}/copy")).toBe(true);
    expect(slugReadsAsRoute("get-api-boards-board-id", "GET /api/boards/{}/copy")).toBe(false);
  });
});

describe("testTitleMatches reads a planned test title against a case's name (#2245)", () => {
  it("reads the same title, a case under suites the sketch leaves out, and a describe block", () => {
    expect(testTitleMatches("a > b", "a > b")).toBe("same");
    expect(testTitleMatches("keeps each root clear", "page map placement (#559) > keeps each root clear")).toBe("trailing");
    expect(testTitleMatches("an update's values", "an update's values > shows the old value")).toBe("suite");
    expect(testTitleMatches("other", "a > b")).toBeNull();
  });

  it("reads %s, %d and $name in a describe.each / it.each title as anything, either way round", () => {
    expect(testTitleMatches("%s open state (#684) > closes", "Drawer open state (#684) > closes")).toBe("same");
    expect(testTitleMatches("Drawer open state (#684) > closes", "%s open state (#684) > closes")).toBe("same");
    expect(testTitleMatches("closes", "%s open state > closes")).toBe("trailing");
    expect(testTitleMatches("adds $a and $b", "math > adds 1 and 2")).toBe("trailing");
  });

  it("ignores the #2 suffix extraction gives a case repeated in a file", () => {
    expect(testTitleMatches("a > b", "a > b #2")).toBe("same");
  });
});
