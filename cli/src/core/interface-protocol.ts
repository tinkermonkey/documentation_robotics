/**
 * The application interface's protocol and interfaceType, as spec 0.16.0 has them (Context Studio
 * 43f52ae5). protocol is open text with a recommended vocabulary: the highest-level named protocol
 * (MCP for an MCP server, GraphQL for a GraphQL endpoint), with REST written as HTTP (REST is a
 * style) and HTTPS written as HTTP (TLS belongs in the technology layer). interfaceType classifies
 * the channel. The 0.15.0 -> 0.16.0 migration and the validator's advice both read this module.
 */

/** The recommended protocol names, spelled as each protocol's own documentation spells it */
export const RECOMMENDED_INTERFACE_PROTOCOLS = [
  "HTTP",
  "MCP",
  "GraphQL",
  "gRPC",
  "SOAP",
  "JSON-RPC",
  "WebSocket",
  "SSE",
  "AMQP",
  "MQTT",
  "Kafka",
  "NATS",
] as const;

/** Values the spec writes another way: REST is a style over HTTP, HTTPS is HTTP plus TLS */
const PROTOCOL_REWRITES: Record<string, string> = { rest: "HTTP", https: "HTTP" };

/**
 * The interfaceType a protocol value says. HTTP, HTTPS and REST say none: an API, a served page and
 * an in-process port have all been recorded with them (#2453), so the migration leaves the type
 * empty and lists the interface for review.
 */
const INTERFACE_TYPE_OF_PROTOCOL: Record<string, string> = {
  grpc: "api",
  graphql: "api",
  soap: "api",
  websocket: "api",
  mcp: "api",
  "json-rpc": "api",
  sse: "api",
  amqp: "message-channel",
  mqtt: "message-channel",
  kafka: "message-channel",
  nats: "message-channel",
};

/**
 * Protocols that are only HTTP's spelling. They don't say the interfaceType, and where the name or
 * description of one says more, the migration offers that protocol.
 */
const HTTP_SPELLINGS = new Set(["rest", "http", "https"]);

/** What a name or description saying a protocol plainly looks like. */
const PROTOCOL_MENTIONS: Array<{ protocol: string; pattern: RegExp }> = [
  { protocol: "MCP", pattern: /\bmcp\b|model context protocol/i },
  { protocol: "GraphQL", pattern: /\bgraphql\b/i },
  { protocol: "gRPC", pattern: /\bgrpc\b/i },
];

/** The recommended spelling of a protocol value, or the rewrite the spec asks for; null when neither applies */
export function recommendedProtocol(protocol: string): string | null {
  const key = protocol.trim().toLowerCase();
  if (PROTOCOL_REWRITES[key]) return PROTOCOL_REWRITES[key];
  return RECOMMENDED_INTERFACE_PROTOCOLS.find((name) => name.toLowerCase() === key) ?? null;
}

/** What the 0.16.0 migration does to one application interface, for the summary and the preview. */
export interface InterfaceMigration {
  /** The attributes as 0.16.0 has them; the other attributes are kept. */
  attributes: Record<string, unknown>;
  /** The interfaceType the migration wrote. */
  interfaceTypeSet?: string;
  /** True when the old protocol was HTTP, HTTPS or REST and no interfaceType was set: left empty, for review. */
  interfaceTypeForReview?: boolean;
  /** True when an interfaceType with an empty value was removed: the schema refuses an empty one. */
  emptyInterfaceTypeRemoved?: boolean;
  /** The protocol the migration wrote, with what it replaced. */
  protocolChanged?: { from: string; to: string };
  /** Set when the protocol was read from the name or description instead of the old value: for a person to check. */
  protocolReadFrom?: string;
}

/** The part of an element the migration reads besides its attributes. */
export interface InterfaceElementText {
  name?: unknown;
  description?: unknown;
}

/** The one of MCP, GraphQL and gRPC the text names, null when it names none or several. */
function protocolNamedIn(text: string): string | null {
  const named = PROTOCOL_MENTIONS.filter((m) => m.pattern.test(text));
  return named.length === 1 ? named[0].protocol : null;
}

/**
 * An application interface as spec 0.16.0 has it. REST and HTTPS become HTTP, and a protocol that
 * says the kind of channel sets interfaceType (api for the network protocols, message-channel for
 * brokers). HTTP, HTTPS and REST don't say it, so an interface with one of those and no
 * interfaceType keeps none and is flagged for review. Where a REST or HTTPS interface's name or
 * description plainly says MCP, GraphQL or gRPC (an explicit HTTP is never read from the words,
 * #1888), the protocol is that one and the result says which words it read, so a person can look: it
 * is a suggestion the migration acts on, not a rule about how to read the name. An interfaceType
 * already set is kept. Null when there is nothing to change or to review.
 */
export function migrateInterface(element: InterfaceElementText, attributes: Record<string, unknown>): InterfaceMigration | null {
  const protocol = attributes.protocol;
  if (typeof protocol !== "string") return null;
  const next = { ...attributes };
  const result: InterfaceMigration = { attributes: next };
  const key = protocol.trim().toLowerCase();
  const unsetBefore = attributes.interfaceType === undefined || attributes.interfaceType === null || attributes.interfaceType === "";

  let finalProtocol = protocol;
  // The words are read only where nobody has classified the interface yet: an interfaceType already
  // set means a person (or a development dr) has looked, and running it again changes nothing.
  // An explicit HTTP is a person's statement (or a development dr's): a description saying what the
  // endpoint calls ("edit mode calls the MCP tools") must not overwrite it (#1888). Words are read
  // only where the value is REST or HTTPS, which the migration has to rewrite anyway.
  if (HTTP_SPELLINGS.has(key)) {
    const text = [element.name, element.description, attributes.documentation].filter((v): v is string => typeof v === "string").join(" ");
    const named = unsetBefore && key !== "http" ? protocolNamedIn(text) : null;
    if (named) {
      finalProtocol = named;
      result.protocolReadFrom = `its name or description says ${named}`;
    } else if (protocol !== "HTTP" && PROTOCOL_REWRITES[key]) {
      finalProtocol = PROTOCOL_REWRITES[key];
    }
  } else if (PROTOCOL_REWRITES[key]) {
    finalProtocol = PROTOCOL_REWRITES[key];
  }
  if (finalProtocol !== protocol) {
    next.protocol = finalProtocol;
    result.protocolChanged = { from: protocol, to: finalProtocol };
  }

  // The old value decides: MCP read from the words of an HTTPS interface doesn't type it either
  if (unsetBefore && HTTP_SPELLINGS.has(key)) {
    result.interfaceTypeForReview = true;
    if (attributes.interfaceType === "" || attributes.interfaceType === null) {
      delete next.interfaceType;
      result.emptyInterfaceTypeRemoved = true;
    }
  } else if (unsetBefore) {
    const interfaceType = INTERFACE_TYPE_OF_PROTOCOL[finalProtocol.trim().toLowerCase()];
    if (interfaceType) {
      next.interfaceType = interfaceType;
      result.interfaceTypeSet = interfaceType;
    }
  }
  return result.protocolChanged || result.interfaceTypeSet || result.interfaceTypeForReview ? result : null;
}
