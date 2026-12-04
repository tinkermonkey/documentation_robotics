/**
 * toKebabCase and generateElementId. Bug 9 of the gateway validation: a dot between code-symbol
 * parts was dropped without a word break, so "PetTypeRepository.findPetTypes" became
 * "pet-type-repositoryfind-pet-types".
 */

import { describe, it, expect } from "bun:test";
import {
  MAX_ID_SLUG,
  compactId,
  deriveElementId,
  elementUnderEarlierId,
  EARLIER_ID_RULES,
  earlierElementIds,
  namesShareAnId,
  existingElementsIn,
  existingUnderEarlierId,
  generateElementId,
  toKebabCase,
} from "../../../src/utils/id-generator.js";
import { extractedElementId } from "../../../src/analyzers/extraction-plan.js";

describe("toKebabCase", () => {
  it("breaks the word at a dot between code-symbol parts", () => {
    expect(toKebabCase("PetTypeRepository.findPetTypes")).toBe("pet-type-repository-find-pet-types");
    expect(toKebabCase("aB.cD")).toBe("a-b-c-d");
    expect(toKebabCase("OwnerController.showOwner")).toBe("owner-controller-show-owner");
    expect(toKebabCase("graphUtils.nodeDegree.compute")).toBe("graph-utils-node-degree-compute");
    expect(toKebabCase("call PetTypeRepository.findPetTypes now")).toBe("call-pet-type-repository-find-pet-types-now");
  });

  it("keeps product names and version numbers joined, as before", () => {
    expect(toKebabCase("Node.js")).toBe("nodejs");
    expect(toKebabCase("Vue.js")).toBe("vuejs");
    expect(toKebabCase("ASP.NET Core")).toBe("aspnet-core");
    expect(toKebabCase("Node@.js$")).toBe("nodejs");
    expect(toKebabCase("Python 3.12")).toBe("python-312");
    expect(toKebabCase("v1.2.3")).toBe("v123");
  });

  it("keeps the existing conversions", () => {
    expect(toKebabCase("Customer Management")).toBe("customer-management");
    expect(toKebabCase("CustomerManagement")).toBe("customer-management");
    expect(toKebabCase("customer_management")).toBe("customer-management");
    expect(toKebabCase("  --Leading and trailing--  ")).toBe("leading-and-trailing");
  });

  it("gives a three-segment element id for a dotted symbol name", () => {
    const id = generateElementId("application", "applicationfunction", "PetTypeRepository.findPetTypes");
    expect(id).toBe("application.applicationfunction.pet-type-repository-find-pet-types");
    expect(id.split(".")).toHaveLength(3);
  });

  it("model_add names a symbol-named element with the word break", async () => {
    const { mkdir, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { Model } = await import("../../../src/core/model.js");
    const { clearModelCache } = await import("../../../src/mcp/tools/shared.js");
    const { modelAddHandler } = await import("../../../src/mcp/tools/model-add.js");
    const rootPath = join(tmpdir(), `dr-id-generator-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(rootPath, { recursive: true });
    clearModelCache();
    try {
      await Model.init(rootPath, { name: "Id Test Model", version: "0.1.0" });
      const result = await modelAddHandler({
        layer: "application",
        type: "applicationfunction",
        name: "PetTypeRepository.findPetTypes",
        rootPath,
      });
      expect(JSON.parse((result.content[0] as any).text).id).toBe(
        "application.applicationfunction.pet-type-repository-find-pet-types"
      );
    } finally {
      clearModelCache();
      await rm(rootPath, { recursive: true, force: true });
    }
  });
});

describe("toKebabCase and digits (#1184)", () => {
  it("breaks after a digit that a capitalised word follows, as after a lowercase letter", () => {
    expect(toKebabCase("Tier1Status")).toBe("tier1-status");
    expect(toKebabCase("Tier1 Panel")).toBe("tier1-panel");
    expect(toKebabCase("useTier1")).toBe("use-tier1");
    expect(toKebabCase("base64Encode")).toBe("base64-encode");
    expect(toKebabCase("S3Bucket")).toBe("s3-bucket");
  });

  it("keeps a digit joined to a lone capital or an acronym", () => {
    expect(toKebabCase("Vector3D")).toBe("vector3d");
    expect(toKebabCase("3D Object Effect")).toBe("3d-object-effect");
    expect(toKebabCase("P2P")).toBe("p2p");
    expect(toKebabCase("sha256")).toBe("sha256");
    expect(toKebabCase("i18n")).toBe("i18n");
  });
});

describe("toKebabCase keeps a brand word whole (#1518)", () => {
  it("does not split SQLite or an acronym that starts a word", () => {
    expect(toKebabCase("SQLite Advocate Repository")).toBe("sqlite-advocate-repository");
    expect(toKebabCase("SQLite")).toBe("sqlite");
    expect(toKebabCase("SQLiteHelper")).toBe("sqlite-helper");
    expect(toKebabCase("UIKit Bridge")).toBe("uikit-bridge");
    expect(toKebabCase("sqlite-claim-repository")).toBe("sqlite-claim-repository");
  });

  it("still ends an acronym of three or more capitals before the next word", () => {
    expect(toKebabCase("HTTPServer")).toBe("http-server");
    expect(toKebabCase("HTTP Server")).toBe("http-server");
    expect(toKebabCase("XMLParser")).toBe("xml-parser");
    expect(toKebabCase("Vector3DPoint")).toBe("vector3d-point");
  });

  it("keeps a lone lowercase letter with the acronym after it (iOS)", () => {
    expect(toKebabCase("iOS")).toBe("ios");
    expect(toKebabCase("iOS App")).toBe("ios-app");
    expect(toKebabCase("iOSApp")).toBe("ios-app");
  });

  it("keeps an operating system's name and a lone i or e before a capitalised word whole (#1614)", () => {
    expect(toKebabCase("Desktop app for macOS")).toBe("desktop-app-for-macos");
    expect(toKebabCase("watchOS Companion")).toBe("watchos-companion");
    expect(toKebabCase("macOSApp")).toBe("macos-app");
    expect(toKebabCase("iPhone Screen")).toBe("iphone-screen");
    expect(toKebabCase("eBay Listing")).toBe("ebay-listing");
    expect(toKebabCase("getIDs")).toBe("get-ids");
  });

  it("finds an element made before 0.13.0 (mac-os) when its name is added again (#1614)", () => {
    const old = "product.milestone.desktop-app-for-mac-os";
    const found = elementUnderEarlierId("product.milestone.desktop-app-for-macos", "Desktop app for macOS", [{ id: old, name: "Desktop app for macOS" }]);
    expect(found?.id).toBe(old);
  });

  it("splits plain space-separated names and camelCase as before", () => {
    expect(toKebabCase("Customer Management")).toBe("customer-management");
    expect(toKebabCase("customerManagement")).toBe("customer-management");
    expect(toKebabCase("GitHub Client")).toBe("git-hub-client");
  });

  it("gives the same id from dr add, model_add and extraction (deriveElementId)", () => {
    expect(deriveElementId("application", "applicationcomponent", "SQLite Advocate Repository").id).toBe(
      "application.applicationcomponent.sqlite-advocate-repository"
    );
  });

  it("finds an element made under 0.8.0 to 0.10.x when its name is added again", () => {
    const old = "application.applicationcomponent.sq-lite-advocate-repository";
    const found = elementUnderEarlierId("application.applicationcomponent.sqlite-advocate-repository", "SQLite Advocate Repository", [
      { id: old, name: "SQLite Advocate Repository" },
    ]);
    expect(found?.id).toBe(old);
  });
});

describe("toKebabCase and acronyms (#1184)", () => {
  it("ends an acronym before a capitalised word, as a space would", () => {
    const pairs: Array<[string, string]> = [
      ["HTTPServer", "HTTP Server"],
      ["getHTTPResponse", "get HTTP Response"],
      ["AIPEvaluator", "AIP Evaluator"],
      ["JSONRPCRequest", "JSONRPC Request"],
      ["Vector3DPoint", "Vector3D Point"],
      ["use3DModel", "use3D Model"],
      ["P2PNetwork", "P2P Network"],
      ["HTTP2Server", "HTTP2 Server"],
    ];
    for (const [joined, spaced] of pairs) expect({ joined, id: toKebabCase(joined) }).toEqual({ joined, id: toKebabCase(spaced) });
    expect(toKebabCase("HTTPServer")).toBe("http-server");
    expect(toKebabCase("Vector3DPoint")).toBe("vector3d-point");
    // An acronym of two capitals that starts a word is not split (#1518): "IOStream" is iostream.
    expect(toKebabCase("IOStream")).toBe("iostream");
  });

  it("keeps a plural acronym whole", () => {
    expect(toKebabCase("URLs")).toBe("urls");
    expect(toKebabCase("APIs")).toBe("apis");
    expect(toKebabCase("getIDsForUser")).toBe("get-ids-for-user");
    expect(toKebabCase("URLsList")).toBe("urls-list");
  });

  it("reads an acronym before Is or As and a capital as a plural (known ambiguity, as in 0.7.x)", () => {
    // Known ambiguity: "APIIsReady" reads like "APIsFor", so the acronym is not split off the word after it.
    expect(toKebabCase("URLIsValid")).toBe("urlis-valid");
    expect(toKebabCase("URL Is Valid")).toBe("url-is-valid");
    expect(toKebabCase("APIIsReady")).toBe("apiis-ready");
    expect(toKebabCase("APIsFor")).toBe("apis-for");
  });

  it("splits a mixed-case word as camelCase does (accepted: OAuth is o-auth, as GitHub is git-hub)", () => {
    expect(toKebabCase("OAuth2Client")).toBe("o-auth2-client");
    expect(toKebabCase("GitHub")).toBe("git-hub");
  });

  it("leaves all-capital and capitalised words as they were", () => {
    expect(toKebabCase("HTTP")).toBe("http");
    expect(toKebabCase("API Gateway")).toBe("api-gateway");
    expect(toKebabCase("TIER1Status")).toBe("tier1-status");
    expect(toKebabCase("CustomerManagement")).toBe("customer-management");
  });
});

describe("deriveElementId: one id function for dr add, model_add and extraction (#1225)", () => {
  const slug = (name: string) => deriveElementId("testing", "testcasesketch", name).slug;

  it("treats dots, slashes and braces as word breaks, and the root path as 'root'", () => {
    expect(slug("Node.js")).toBe("node-js");
    expect(slug("v1.2.3")).toBe("v1-2-3");
    expect(slug("PetTypeRepository.findPetTypes")).toBe("pet-type-repository-find-pet-types");
    expect(slug("GET /owners/{ownerId}")).toBe("get-owners-owner-id");
    expect(slug("GET /")).toBe("get-root");
    expect(slug("GET /*")).toBe("get");
    expect(slug("src/utils/graphDegree")).toBe("src-utils-graph-degree");
  });

  it("prefixes a slug that starts with a digit, and says so (#1212)", () => {
    const derived = deriveElementId("application", "applicationcomponent", "3D Object Effect");
    expect(derived.id).toBe("application.applicationcomponent.n-3d-object-effect");
    expect(derived.notes).toEqual([
      "The name starts with a digit and an id must start with a letter, so the id is prefixed with 'n-'.",
    ]);
    expect(slug("2FA Enrollment")).toBe("n-2fa-enrollment");
    expect(slug("404 for an unknown route")).toBe("n-404-for-an-unknown-route");
    expect(deriveElementId("api", "operation", "Create Order").notes).toEqual([]);
  });

  it("always gives an id the element schema's pattern accepts, or an empty slug", () => {
    const pattern = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/;
    const names = ["3D", "2FA", "4K Video", "007", "1.2.3", "_private", "$scope", "a", "Ünïcode Name", "x".repeat(300), "9".repeat(300)];
    for (const name of names) {
      expect(deriveElementId("application", "applicationcomponent", name).id).toMatch(pattern);
    }
    expect(deriveElementId("application", "applicationcomponent", "!!!").slug).toBe("");
    expect(deriveElementId("application", "applicationcomponent", "日本語").slug).toBe("");
  });

  it("cuts a long name at a word break and ends it with a hash of the whole, and says so", () => {
    const base = "changeset commit preview refuses to land a verification record even when the caller passes force and the plan it verifies has landed";
    const a = deriveElementId("testing", "testcasesketch", `${base} already`);
    const b = deriveElementId("testing", "testcasesketch", `${base} twice`);
    expect(a.slug.length).toBeLessThanOrEqual(MAX_ID_SLUG + 9);
    expect(a.slug).toMatch(/^changeset-commit-preview-refuses-.*-[0-9a-f]{8}$/);
    expect(a.slug).not.toBe(b.slug);
    expect(a.slug.slice(0, -8)).toBe(b.slug.slice(0, -8));
    // The note says the id was shortened, and from what.
    expect(a.notes).toEqual([
      "The id is shortened: the name is 140 characters as an id and an id keeps 100, so it is cut at a word and ends with a hash of the whole. The element keeps its full name.",
    ]);
    // Stable: the same name gives the same id every time.
    expect(deriveElementId("testing", "testcasesketch", `${base} already`).id).toBe(a.id);
  });

  it("gives model_add's id and extraction's id from the same name", () => {
    const names = [
      "renders the panel",
      "Tier1Status",
      "GET /",
      "GET /owners/{ownerId}/pets",
      "PetTypeRepository.findPetTypes",
      "src/apps/embedded/data/useModel",
      "3D Object Effect",
      "stages the valid items in one write, one sequence number each, and reports every item even when the batch is large and slow",
    ];
    for (const name of names) {
      expect(generateElementId("testing", "testcasesketch", name)).toBe(extractedElementId("testing", "testcasesketch", name));
    }
  });
});

describe("deriveElementId notes", () => {
  it("says when the id is not the name's plain kebab case, and nothing otherwise", () => {
    const notes = (name: string) => deriveElementId("api", "operation", name).notes;
    expect(notes("Node.js")).toEqual(["Dots, slashes and braces in the name are word breaks in the id."]);
    expect(notes("GET /owners/{ownerId}")).toEqual(["Dots, slashes and braces in the name are word breaks in the id."]);
    expect(notes("GET /")).toEqual(["A route on the root path gets an id that ends in -root."]);
    for (const name of ["Create Order", "GraphLayoutSnapshot", "Tier1Status", "customer_management", "PetTypeRepository.findPetTypes"]) {
      expect(notes(name)).toEqual([]);
    }
  });
});

describe("ids that differ only by hyphens", () => {
  it("elementUnderEarlierId finds the same-named element whose id differs only by hyphens", () => {
    const elements = [
      { id: "data-model.objectschema.tier1status", name: "Tier1Status" },
      { id: "data-model.objectschema.tier-1-panel", name: "Tier 1 Panel" },
      { id: "application.applicationfunction.tier1status", name: "Tier1Status" },
    ];
    expect(elementUnderEarlierId("data-model.objectschema.tier1-status", "Tier1Status", elements)).toBe(elements[0]);
    // Another name under a near id is another element; so is the same name in another layer.
    expect(elementUnderEarlierId("data-model.objectschema.tier1-panel", "Tier1Panel", elements)).toBeUndefined();
    expect(elementUnderEarlierId("api.operation.tier1-status", "Tier1Status", elements)).toBeUndefined();
    // The exact id is not an earlier id.
    expect(elementUnderEarlierId("data-model.objectschema.tier1status", "Tier1Status", elements)).toBeUndefined();
    // Not only hyphens: the root route sat at `get` before it was `get-root`.
    const routes = [{ id: "api.operation.get", name: "GET /" }];
    expect(elementUnderEarlierId("api.operation.get-root", "GET /", routes)).toBe(routes[0]);
    // Extraction's lookup (planElements) never hands the root route the catch-all route's element.
    expect(elementUnderEarlierId("api.operation.get-root", "GET /", [{ id: "api.operation.get", name: "GET /*" }])).toBeUndefined();
  });

  it("compactId ignores hyphens and case in the type and name, not the layer", () => {
    expect(compactId("data-model.objectschema.tier1-status")).toBe("data-model.objectschema.tier1status");
    expect(compactId("data-model.objectschema.tier1status")).toBe("data-model.objectschema.tier1status");
    expect(compactId("data-model.object-schema.Tier1Status")).toBe("data-model.objectschema.tier1status");
    expect(compactId("Tier1Status")).toBeUndefined();
  });

  it("earlierElementIds gives the ids CLI 0.6.0 derived, where they differ from today's", () => {
    // dr add and model_add: no word break after a digit, dots dropped, no root route, no prefix, no cut.
    expect(earlierElementIds("data-model", "objectschema", "Tier1Status")).toEqual(["data-model.objectschema.tier1status"]);
    expect(earlierElementIds("technology", "systemsoftware", "Node.js")).toEqual(["technology.systemsoftware.nodejs"]);
    expect(earlierElementIds("api", "operation", "GET /")).toEqual(["api.operation.get"]);
    expect(earlierElementIds("api", "operation", "GET /owners/{ownerId}")).toEqual(["api.operation.get-ownersowner-id"]);
    expect(earlierElementIds("application", "applicationcomponent", "3D Effect")).toEqual(["application.applicationcomponent.3d-effect"]);
    // Nothing changed for a plain name.
    expect(earlierElementIds("api", "operation", "Create Order")).toEqual([]);

    // A long name: model_add left it whole; extraction cut it, and its hash was of the slug without
    // the digit break.
    const long = `reads Tier1Status ${"and keeps going ".repeat(8)}to the end`;
    const [added, extracted] = earlierElementIds("testing", "testcasesketch", long);
    expect(added.length).toBeGreaterThan(140);
    expect(added).toContain("tier1status");
    expect(extracted).toMatch(/^testing\.testcasesketch\.reads-tier1status-.*-[0-9a-f]{8}$/);
    const today = deriveElementId("testing", "testcasesketch", long).id;
    expect(today).toMatch(/^testing\.testcasesketch\.reads-tier1-status-.*-[0-9a-f]{8}$/);
    expect(today.slice(-8)).not.toBe(extracted.slice(-8));
  });

  it("EARLIER_ID_RULES holds every rule a released CLI used (0.1.4 to 0.10.x)", () => {
    expect(EARLIER_ID_RULES.map((r) => r.rule)).toEqual(["add-0.1", "add-0.4", "extract-0.4", "extract-0.5", "derive-0.7", "derive-0.8"]);
    const slug = (rule: string, name: string) => EARLIER_ID_RULES.find((r) => r.rule === rule)!.slug(name);
    // dr add through 0.3.x dropped every dot; 0.4.0 broke the word between camelCase parts.
    expect(slug("add-0.1", "Order.processPayment")).toBe("orderprocess-payment");
    expect(slug("add-0.4", "Order.processPayment")).toBe("order-process-payment");
    // Extraction 0.4.0 did not cut; 0.5.0 cut past 100 characters with a hash of the uncut slug.
    const suite = `Suite/${"Case ".repeat(25)}.spec.ts`;
    expect(slug("extract-0.4", suite).length).toBeGreaterThan(100);
    expect(slug("extract-0.5", suite)).toMatch(/^suite-case-.*-[0-9a-f]{8}$/);
    // None before 0.7.0 broke a word after a digit or prefixed one.
    for (const { rule, slug: derive } of EARLIER_ID_RULES) {
      if (!rule.startsWith("derive-")) expect(derive("Tier1Status")).toBe("tier1status");
    }
    // 0.7.x did, and prefixed a leading digit, but kept an acronym joined to the word after it.
    expect(slug("derive-0.7", "Tier1Status")).toBe("tier1-status");
    expect(slug("derive-0.7", "3D Effect")).toBe("n-3d-effect");
    for (const { rule, slug: derive } of EARLIER_ID_RULES) {
      expect(derive("HTTPServer")).toBe(rule === "derive-0.8" ? "http-server" : "httpserver");
    }
    // 0.8.0 to 0.10.x split "SQLite" and "iOS" inside the word; 0.11.0 does not (#1518).
    expect(slug("derive-0.8", "SQLite Advocate Repository")).toBe("sq-lite-advocate-repository");
    expect(slug("derive-0.8", "iOS App")).toBe("i-os-app");
    // 0.11.0 joins a two-letter start ("AIEvaluator" is aievaluator, as before 0.8.0); 0.8.0 to 0.10.x split it.
    expect(earlierElementIds("application", "applicationcomponent", "AIEvaluator")).toEqual([
      "application.applicationcomponent.ai-evaluator",
    ]);
    expect(earlierElementIds("api", "operation", "Order.processPayment Step")).toEqual(
      expect.arrayContaining(["api.operation.orderprocess-payment-step"])
    );
  });

  it("namesShareAnId: the same name, or one that gives the same id today, and only those", () => {
    const share = (a: string, b: string) => namesShareAnId("api", "operation", a, b);
    expect(share("Tier1Status", "TIER1Status")).toBe(true);
    expect(share("GET /", "GET  /")).toBe(true);
    // Earlier rules merged these; today's rule tells them apart, so they are two elements.
    expect(share("GET /", "GET /*")).toBe(false);
    expect(share("Version 1.2", "Version 12")).toBe(false);
    expect(share("Tier1Status", "Tier 1 Status")).toBe(false);
    expect(share("Create Order", "Cancel Order")).toBe(false);
  });

  it("existingUnderEarlierId names the same-named element at an earlier id, and warns about another name", () => {
    const elements = [
      { id: "data-model.objectschema.tier1status", name: "Tier1Status" },
      { id: "api.operation.get", name: "GET /" },
      { id: "api.operation.get-ownersowner-id", name: "GET /owners/{ownerId}" },
    ];
    const check = (layer: string, type: string, name: string) =>
      existingUnderEarlierId(layer, type, name, deriveElementId(layer, type, name).id, existingElementsIn(elements));
    // Differs only by hyphens.
    expect(check("data-model", "objectschema", "Tier1Status")).toEqual({ existing: "data-model.objectschema.tier1status" });
    // Differs by more: the root route, and slashes that were dropped.
    expect(check("api", "operation", "GET /")).toEqual({ existing: "api.operation.get" });
    expect(check("api", "operation", "GET /owners/{ownerId}")).toEqual({ existing: "api.operation.get-ownersowner-id" });
    // "GET /*" at `get` is the catch-all route: the root route "GET /" (get-root today) is another
    // element, though the rules through 0.6.0 gave both `get`. So is "Version 1.2" beside "Version 12".
    expect(existingUnderEarlierId("api", "operation", "GET /", "api.operation.get-root", existingElementsIn([{ id: "api.operation.get", name: "GET /*" }]))).toEqual({});
    const version = existingUnderEarlierId("api", "operation", "Version 1.2", "api.operation.version-1-2", existingElementsIn([{ id: "api.operation.version-12", name: "Version 12" }]));
    expect(version.existing).toBeUndefined();
    expect(version.warning).toContain("differs only by hyphens from api.operation.version-12");
    // Names that differ in case, spacing or punctuation gave one id too.
    expect(check("data-model", "objectschema", "TIER1Status")).toEqual({ existing: "data-model.objectschema.tier1status", existingName: "Tier1Status" });
    expect(check("api", "operation", "GET  /")).toEqual({ existing: "api.operation.get", existingName: "GET /" });
    // Another name whose id differs only by hyphens gets a warning.
    expect(check("data-model", "objectschema", "Tier 1 Status").warning).toContain(
      "data-model.objectschema.tier-1-status differs only by hyphens from data-model.objectschema.tier1status"
    );
    expect(check("api", "operation", "Create Order")).toEqual({});
    // dr add <id-name> --name <shown>: the element carries the shown name.
    const shown = existingElementsIn([{ id: "technology.systemsoftware.nodejs", name: "Node runtime" }]);
    expect(existingUnderEarlierId("technology", "systemsoftware", "Node.js", "technology.systemsoftware.node-js", shown, "Node runtime")).toEqual({
      existing: "technology.systemsoftware.nodejs",
    });
  });
});
