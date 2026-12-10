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
  it("writes REST as HTTP and calls it an api", () => {
    expect(attrsOf("x", { protocol: "REST" })).toEqual({ protocol: "HTTP", interfaceType: "api" });
  });

  it("writes HTTPS as HTTP and gives every HTTP interface an interfaceType, marked as a default to check", () => {
    expect(attrsOf("x", { protocol: "HTTPS" })).toEqual({ protocol: "HTTP", interfaceType: "api" });
    const plain = migrateInterface({ name: "x" }, { protocol: "HTTP" })!;
    expect(plain.attributes).toEqual({ protocol: "HTTP", interfaceType: "api" });
    expect(plain.interfaceTypeDefaulted).toBe(true);
    expect(plain.protocolChanged).toBeUndefined();
  });

  it("sets interfaceType from the protocols that say it, keeping the protocol", () => {
    for (const protocol of ["gRPC", "GraphQL", "SOAP", "WebSocket", "MCP", "JSON-RPC"]) {
      expect(attrsOf("x", { protocol })).toEqual({ protocol, interfaceType: "api" });
    }
    for (const protocol of ["AMQP", "Kafka", "MQTT", "NATS"]) {
      expect(attrsOf("x", { protocol })).toEqual({ protocol, interfaceType: "message-channel" });
    }
    expect(migrateInterface({ name: "x" }, { protocol: "gRPC" })!.interfaceTypeDefaulted).toBeUndefined();
  });

  it("maps an HTTP-family interface to MCP, GraphQL or gRPC where its name or description plainly says so, and says it read the words", () => {
    const mcp = migrateInterface({ name: "house-mcp", description: "MCP over streamable HTTP" }, { protocol: "HTTPS" })!;
    expect(mcp.attributes).toEqual({ protocol: "MCP", interfaceType: "api" });
    expect(mcp.protocolChanged).toEqual({ from: "HTTPS", to: "MCP" });
    expect(mcp.protocolReadFrom).toContain("MCP");
    expect(attrsOf("graphql-endpoint", { protocol: "REST" })).toEqual({ protocol: "GraphQL", interfaceType: "api" });
    expect(attrsOf("x", { protocol: "REST", documentation: "Served over gRPC" })).toEqual({ protocol: "gRPC", interfaceType: "api", documentation: "Served over gRPC" });
  });

  it("never overwrites an explicit HTTP with a protocol its description only mentions (#1888)", () => {
    const description =
      "Local-only HTTP endpoint at /__stagecraft/edit on the player's dev server, through which edit mode calls the MCP edit tools.";
    const migration = migrateInterface({ name: "Viewer edit channel (HTTP)", description }, { protocol: "HTTP" })!;
    expect(migration.attributes).toEqual({ protocol: "HTTP", interfaceType: "api" });
    expect(migration.protocolChanged).toBeUndefined();
    expect(migration.protocolReadFrom).toBeUndefined();
    // The words still apply where the migration has to rewrite the value anyway
    expect(attrsOf("Viewer edit channel", { protocol: "HTTPS" }, description)).toEqual({ protocol: "MCP", interfaceType: "api" });
  });

  it("leaves the protocol alone where the words name two protocols, or an interfaceType is already set", () => {
    expect(attrsOf("mcp-and-graphql", { protocol: "HTTPS" })).toEqual({ protocol: "HTTP", interfaceType: "api" });
    expect(attrsOf("house-mcp", { protocol: "HTTP", interfaceType: "api" })).toBeNull();
  });

  it("keeps an interfaceType already set and the other attributes, so running it again changes nothing", () => {
    expect(attrsOf("x", { protocol: "REST", interfaceType: "user-interface", version: "v2" })).toEqual({
      protocol: "HTTP",
      interfaceType: "user-interface",
      version: "v2",
    });
    const once = attrsOf("x", { protocol: "REST" })!;
    expect(attrsOf("x", once)).toBeNull();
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
