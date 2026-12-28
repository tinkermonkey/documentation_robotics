/**
 * The application interface's protocol and interfaceType under spec 0.16.0 (Context Studio
 * 43f52ae5): the values the 0.15.0 -> 0.16.0 migration rewrites, and the spellings the validator
 * recommends.
 */
import { describe, it, expect } from "bun:test";
import { migrateInterface, recommendedProtocol } from "@/core/interface-protocol";

const attrsOf = (name: string | undefined, attributes: Record<string, unknown>, description?: string) =>
  migrateInterface({ name, description }, attributes)?.attributes ?? null;

describe("migrateInterface", () => {
  it("writes REST and HTTPS as HTTP and leaves interfaceType empty, for review (#2453)", () => {
    for (const protocol of ["REST", "HTTPS"]) {
      const migration = migrateInterface({ name: "x" }, { protocol })!;
      expect(migration.attributes).toEqual({ protocol: "HTTP" });
      expect(migration.interfaceTypeForReview).toBe(true);
      expect(migration.interfaceTypeSet).toBeUndefined();
    }
  });

  it("changes nothing on a plain HTTP interface with no interfaceType, and lists it for review (#2453)", () => {
    const migration = migrateInterface({ name: "x" }, { protocol: "HTTP" })!;
    expect(migration).toEqual({ attributes: { protocol: "HTTP" }, interfaceTypeForReview: true });
  });

  it("removes an empty interfaceType from an interface left for review, which the schema would refuse", () => {
    for (const interfaceType of [null, ""]) {
      const migration = migrateInterface({ name: "x" }, { protocol: "HTTP", interfaceType })!;
      expect(migration).toEqual({ attributes: { protocol: "HTTP" }, interfaceTypeForReview: true, emptyInterfaceTypeRemoved: true });
    }
  });

  it("sets interfaceType from the protocols that say it, keeping the protocol", () => {
    for (const protocol of ["gRPC", "GraphQL", "SOAP", "WebSocket", "SSE", "MCP", "JSON-RPC"]) {
      expect(attrsOf("x", { protocol })).toEqual({ protocol, interfaceType: "api" });
    }
    for (const protocol of ["AMQP", "Kafka", "MQTT", "NATS"]) {
      expect(attrsOf("x", { protocol })).toEqual({ protocol, interfaceType: "message-channel" });
    }
    expect(migrateInterface({ name: "x" }, { protocol: "gRPC" })!.interfaceTypeForReview).toBeUndefined();
  });

  it("maps a REST or HTTPS interface to MCP, GraphQL or gRPC where its name or description plainly says so, and types neither from the words", () => {
    const mcp = migrateInterface({ name: "house-mcp", description: "MCP over streamable HTTP" }, { protocol: "HTTPS" })!;
    expect(mcp.attributes).toEqual({ protocol: "MCP" });
    expect(mcp.protocolChanged).toEqual({ from: "HTTPS", to: "MCP" });
    expect(mcp.protocolReadFrom).toContain("MCP");
    expect(mcp.interfaceTypeForReview).toBe(true);
    expect(attrsOf("graphql-endpoint", { protocol: "REST" })).toEqual({ protocol: "GraphQL" });
    expect(attrsOf("x", { protocol: "REST", documentation: "Served over gRPC" })).toEqual({ protocol: "gRPC", documentation: "Served over gRPC" });
  });

  it("never overwrites an explicit HTTP with a protocol its description only mentions (#1888)", () => {
    const description =
      "Local-only HTTP endpoint at /__stagecraft/edit on the player's dev server, through which edit mode calls the MCP edit tools.";
    const migration = migrateInterface({ name: "Viewer edit channel (HTTP)", description }, { protocol: "HTTP" })!;
    expect(migration.attributes).toEqual({ protocol: "HTTP" });
    expect(migration.protocolChanged).toBeUndefined();
    expect(migration.protocolReadFrom).toBeUndefined();
    // The words still apply where the migration has to rewrite the value anyway
    expect(attrsOf("Viewer edit channel", { protocol: "HTTPS" }, description)).toEqual({ protocol: "MCP" });
  });

  it("leaves the protocol alone where the words name two protocols, or an interfaceType is already set", () => {
    expect(attrsOf("mcp-and-graphql", { protocol: "HTTPS" })).toEqual({ protocol: "HTTP" });
    expect(migrateInterface({ name: "house-mcp" }, { protocol: "HTTP", interfaceType: "api" })).toBeNull();
  });

  it("keeps an interfaceType already set and the other attributes, so running it again changes nothing", () => {
    expect(attrsOf("x", { protocol: "REST", interfaceType: "user-interface", version: "v2" })).toEqual({
      protocol: "HTTP",
      interfaceType: "user-interface",
      version: "v2",
    });
    const once = attrsOf("x", { protocol: "REST", interfaceType: "api" })!;
    expect(attrsOf("x", once)).toBeNull();
  });

  it("writes nothing on a second run over an interface left for review", () => {
    const once = attrsOf("x", { protocol: "HTTPS" })!;
    const again = migrateInterface({ name: "x" }, once)!;
    expect(again).toEqual({ attributes: once, interfaceTypeForReview: true });
  });

  it("changes nothing without a protocol, or for one that needs nothing", () => {
    expect(attrsOf("x", {})).toBeNull();
    expect(attrsOf("x", { interfaceType: "in-process" })).toBeNull();
    expect(attrsOf("x", { protocol: "MCP", interfaceType: "api" })).toBeNull();
    expect(attrsOf("x", { protocol: "Thrift" })).toBeNull();
  });
});

describe("recommendedProtocol", () => {
  it("keeps a recommended name as it is", () => {
    for (const name of ["HTTP", "MCP", "GraphQL", "gRPC", "JSON-RPC", "Kafka"]) expect(recommendedProtocol(name)).toBe(name);
  });

  it("names the rewrite for REST and HTTPS, and the spelling for another case", () => {
    expect(recommendedProtocol("REST")).toBe("HTTP");
    expect(recommendedProtocol("https")).toBe("HTTP");
    expect(recommendedProtocol("graphql")).toBe("GraphQL");
  });

  it("has nothing to say about a protocol outside the vocabulary", () => {
    expect(recommendedProtocol("Thrift")).toBeNull();
  });
});
