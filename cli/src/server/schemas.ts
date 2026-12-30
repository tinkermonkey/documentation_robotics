import { z } from '@hono/zod-openapi';
import { CANONICAL_LAYER_NAMES } from '../core/layers.js';
import { DESCRIPTION_IS_MARKDOWN } from '../core/changeset-description.js';

/**
 * Branded type for ElementId
 * Provides compile-time safety by distinguishing ElementId from plain strings
 * Use with parseElementId() to validate and brand a string at runtime
 *
 * This type is exported as a public API contract for external consumers who want
 * to use strong typing in their code. However, internal server.ts implementation
 * uses plain string keys in Maps and other internal structures for simplicity.
 *
 * USAGE PATTERNS:
 * - External/public APIs: Type function parameters with ElementId for contract clarity
 * - Internal state: Use plain strings in Maps/Sets for performance and simplicity
 * - Validation: Use parseElementId() to validate untrusted input
 * - Type guards: Use isElementId() for optional runtime type checking
 *
 * Example:
 *   const brandedId = parseElementId("motivation.goal.customer-satisfaction");
 *   function processElement(id: ElementId) { ... } // Type-safe public API
 *
 *   // Internal implementation can use plain strings:
 *   private annotations: Map<string, Annotation> = new Map();
 */
export type ElementId = string & { readonly __brand: 'ElementId' };

/**
 * Parse and validate a string as an ElementId
 * Returns a branded type for compile-time type safety
 */
export function parseElementId(input: string): ElementId {
  const result = ElementIdSchema.safeParse(input);
  if (!result.success) {
    const errorMessages = result.error.issues.map(issue => issue.message).join('; ');
    throw new Error(`Invalid element ID: ${errorMessages}`);
  }
  return result.data as ElementId;
}

/**
 * Type guard for ElementId
 * Use with function parameters for optional compile-time checking
 */
export function isElementId(value: unknown): value is ElementId {
  return typeof value === 'string' && ElementIdSchema.safeParse(value).success;
}

// WebSocket message schemas with runtime validation
export const SimpleWSMessageSchema = z.object({
  type: z.enum(['subscribe', 'annotate', 'ping']),
  topics: z.array(z.string()).optional(),
  annotation: z.object({
    elementId: z.string(),
    author: z.string(),
    text: z.string(),
    timestamp: z.string(),
  }).optional(),
});

export const JSONRPCRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.string(),
  params: z.unknown().optional(),
  id: z.union([z.string(), z.number()]).optional(),
});

export const JSONRPCResponseSchema = z.object({
  jsonrpc: z.literal('2.0'),
  result: z.unknown().optional(),
  error: z.object({
    code: z.number(),
    message: z.string(),
    data: z.unknown().optional(),
  }).optional(),
  id: z.union([z.string(), z.number(), z.null()]),
}).refine(
  (data) => (data.result !== undefined) !== (data.error !== undefined),
  {
    message: "JSON-RPC 2.0 response must contain either 'result' or 'error', not both",
    path: ["response"],
  }
);

/**
 * A websocket frame subscribing to, or unsubscribing from, one checkout's feed on the central
 * server (issue 1279). A socket receives model, changeset and annotation events only for the
 * checkouts it subscribed to; each event carries its project and checkout.
 * (`data-model.objectschema.feed-subscription`)
 */
export const FeedSubscriptionSchema = z.object({
  action: z.enum(['subscribe', 'unsubscribe']),
  project: z.string().min(1),
  checkout: z.string().min(1),
});

export const WSMessageSchema = z.union([
  SimpleWSMessageSchema,
  JSONRPCRequestSchema,
  JSONRPCResponseSchema,
  FeedSubscriptionSchema,
]);

// Base schemas for common types
// Enforces three-part element ID format: layer.type.name
// - layer: canonical layer name (e.g., motivation, api, data-store)
// - type: lowercase element type (e.g., goal, endpoint, entity)
// - name: kebab-case element name (e.g., customer-satisfaction)
//
// Example valid IDs:
// - motivation.goal.customer-satisfaction
// - api.endpoint.create-order
// - data-store.table.user-profile
// - a.b.c (minimal single-character segments, valid for testing purposes)
// - ux.a.test (two-character segments are valid)
export const ElementIdSchema = z.string()
  .min(1, 'Element ID is required')
  .regex(
    /^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/,
    'Invalid element ID format. Must be: layer.type.name (e.g., motivation.goal.customer-satisfaction)'
  );

export const TimestampSchema = z.string().datetime();

/**
 * Tag validation schema.
 *
 * Format: lowercase alphanumeric with optional internal hyphens
 * Pattern: /^[a-z0-9][a-z0-9-]*[a-z0-9]$|^[a-z0-9]$/
 *
 * Constraints:
 * - Cannot start or end with hyphens: Prevents URL slugification issues and confusion with CLI flags (e.g., --tag-name)
 * - Single character tags allowed (e.g., "a", "1") via the second alternation
 * - Matches common tag conventions (GitHub labels, NPM tags, etc.)
 *
 * Examples:
 * - ✅ "api-critical"
 * - ✅ "high-priority"
 * - ✅ "p0"
 * - ❌ "-api-critical" (starts with hyphen)
 * - ❌ "api-critical-" (ends with hyphen)
 * - ❌ "API-CRITICAL" (uppercase not allowed)
 */
export const TagSchema = z.string()
  .min(1, 'Tag cannot be empty')
  .max(50, 'Tag too long')
  .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$|^[a-z0-9]$/, 'Tag must contain only lowercase letters, digits, and hyphens');

// Annotation schemas - for creating annotations
export const AnnotationCreateSchema = z.object({
  elementId: ElementIdSchema,
  author: z.string()
    .min(1, 'Author is required')
    .max(100, 'Author name too long')
    .optional()
    .default('Anonymous'),
  content: z.string()
    .min(1, 'Content is required')
    .max(5000, 'Content too long'),
  tags: z.array(TagSchema).optional().default([]),
}).strict();

// Annotation schemas - for updating annotations
export const AnnotationUpdateSchema = z.object({
  content: z.string()
    .min(1, 'Content is required')
    .max(5000, 'Content too long')
    .optional(),
  tags: z.array(TagSchema).optional(),
  resolved: z.boolean().optional(),
}).strict().refine(
  (obj) => Object.keys(obj).some(key => obj[key as keyof typeof obj] !== undefined),
  'At least one field must be provided for update'
);

// Annotation schemas - for creating replies
export const AnnotationReplyCreateSchema = z.object({
  author: z.string()
    .min(1, 'Author is required')
    .max(100, 'Author name too long'),
  content: z.string()
    .min(1, 'Content is required')
    .max(5000, 'Content too long'),
}).strict();

// Layer name schema - validates against canonical layer names
export const LayerNameSchema = z.enum(CANONICAL_LAYER_NAMES, {
  message: `Invalid layer name. Must be one of: ${CANONICAL_LAYER_NAMES.join(', ')}`
});

// ID schema - validates generic IDs for annotations, changesets, and other non-element identifiers
// Accepts lowercase alphanumeric characters, hyphens, and underscores
// Note: Different from ElementIdSchema which requires dot-separated format (layer.type.name)
//
// Lowercase-only constraint rationale:
// - Provides case-insensitive ID lookups by normalizing to lowercase at validation time
// - Prevents collisions (MyId vs myid cannot coexist in same namespace)
// - System-generated IDs comply; externally-generated uppercase IDs will be rejected
// - If external systems need uppercase support, IDs should be normalized before API transmission
// - Consider implementing ID normalization in API middleware if integration with external systems is required
export const IdSchema = z.string()
  .min(1, 'ID is required')
  .regex(/^[a-z0-9_-]+$/, 'Invalid ID format. Must contain only lowercase alphanumeric characters, hyphens, and underscores');

/**
 * Which changeset's staged annotations an /api/annotations call works on (#1493). It names a
 * changeset by id or name; left out, it is the checkout's active changeset, and with none the
 * base annotations. A staged annotation lands with its plan and is discarded with it.
 */
const ANNOTATION_CHANGESET_DESCRIPTION =
  'Changeset (ID or name) whose staged annotations the call reads or writes. Default: the active changeset; ' +
  'with none active, the base annotations.';

// Query parameters shared by every /api/annotations route that takes no other query
export const AnnotationChangesetQuerySchema = z.object({
  changeset: z.string().optional().describe(ANNOTATION_CHANGESET_DESCRIPTION),
}).strict();

// Annotation filter schema - validates query parameters for GET /api/annotations
// Currently only supports filtering by elementId
// UNIMPLEMENTED FILTERS: author, tags, and resolved fields are defined here but filtering is not yet implemented.
// See /workspace/cli/src/server/server.ts:650-651 for implementation details.
// These fields are reserved for future extensibility and currently ignored by the handler.
export const AnnotationFilterSchema = z.object({
  elementId: ElementIdSchema.optional(),
  changeset: z.string().optional().describe(ANNOTATION_CHANGESET_DESCRIPTION),
  author: z.string().optional(),
  tags: z.string().optional(),
  resolved: z.enum(['true', 'false']).optional(),
}).strict(); // Validate only declared fields

// Spec mappings (cli/src/mapping): the model read through a mapping, and a model sent to be read

export const MappedElementSchema = z.object({
  id: z.string().describe("The `key` (else the id) of its first source node, or the structure's id for a synthetic element"),
  kind: z.string().describe('A kind the mapping declares for its target (for C4: person, system, external-system, container, component)'),
  name: z.string(),
  description: z.string().optional(),
  technology: z.string().optional().describe('Technology line: an attribute of the source, then the nodes folded onto it as technology'),
  shape: z.string().optional().describe("A shape the mapping declares for its target (for C4: datastore)"),
  parentId: z.string().nullable(),
  sources: z.array(z.string()).describe('Ids of the model elements behind it'),
  folded: z.record(z.string(), z.number()).describe('Model elements folded onto it, counted by node type'),
  synthetic: z.literal(true).optional().describe('Not made from a model element: the root, or a stand-in home'),
  rule: z.string().optional().describe('The element rule (or placement rule) that made it; unset for a synthetic element'),
  instanceOf: z.string().optional().describe('For an instance a placement rule made (one per host that holds an element): the element it is an instance of'),
  linkIds: z.array(z.string()).optional().describe('For an instance: the hosting links behind it'),
  instanceCount: z.number().optional().describe('How many instances placements made of this element; unset when none'),
});

export const MappedRelationshipSchema = z.object({
  id: z.string().describe('`sourceId>targetId`'),
  sourceId: z.string().describe("An element's id; an instance's id (`<element>@<host>`) for an arrow an `instance_relationships` rule drew between container instances"),
  targetId: z.string(),
  labels: z.record(z.string(), z.number()).describe('Label to how many model links carry it'),
  relations: z.array(z.string()).describe("The target relations (declared in the mapping) the rules gave it"),
  linkIds: z.array(z.string()).describe('The model links behind it'),
  derivedBy: z.array(z.string()).describe('Ids of the derived rules that made it (empty for a direct link)'),
  rules: z.array(z.string()).describe('Ids of every rule that made it'),
});

export const MappedInteractionSchema = z.object({
  sequence: z.number().describe('The diagram number, 1..n over the scenario with no gaps'),
  sourceId: z.string().describe("An element's id in this graph (a participant, or the actor)"),
  targetId: z.string().describe("An element's id in this graph"),
  label: z.string(),
  stepId: z.string().describe("The model step it comes from: its dotted id"),
  stepSequence: z.number().nullable().describe("The step's own `sequence` attribute"),
  rule: z.string().describe('The interaction rule that made it'),
  linkIds: z.array(z.string()).describe('The model links walked to find its ends'),
});

export const MappedSequenceSchema = z.object({
  id: z.string().describe("The scenario node's dotted id"),
  name: z.string(),
  description: z.string().optional(),
  rule: z.string(),
  sources: z.array(z.string()).describe('Ids of the model elements behind it'),
  participants: z.array(z.string()).describe('Element ids in order of first appearance'),
  steps: z.array(MappedInteractionSchema).describe('The interactions, in diagram order'),
  issues: z.array(z.string()).describe('What the rule could not place for this scenario'),
});

export const MappedGraphSchema = z.object({
  mapping: z.string().describe("The mapping's id"),
  rootId: z.string().nullable().describe("The root element's id, when the mapping has one (null when it groups by environment)"),
  rootIds: z.array(z.string()).describe('Every synthetic root: the root, or one per environment'),
  elements: z.array(MappedElementSchema).describe('Ordered by name, then id, in code-unit order'),
  relationships: z.array(MappedRelationshipSchema),
  elementOf: z.record(z.string(), z.string()).describe('Model element id to the element it is'),
  anchorsOf: z.record(z.string(), z.array(z.string())).describe('Model element id to the elements it is folded onto'),
  unplaced: z.object({ total: z.number(), byType: z.record(z.string(), z.number()) }).describe('Model elements no rule placed'),
  unresolvedLinks: z.array(z.string()).describe('Links whose end is not an element of the model: not read'),
  fired: z.record(z.string(), z.number()).describe('How many times each rule fired'),
  issues: z.array(z.string()).describe('Placements the model left open, and what the engine added to stand in'),
  sequences: z.array(MappedSequenceSchema).describe('One scenario per model element a `sequences` rule reads (a navigation flow); empty when the mapping has none'),
  specVersion: z.string().nullable().describe('The spec version the mapping was compiled against'),
  sourceIssues: z.array(z.string()).describe('What could not be read from the model'),
});

export const MappingListSchema = z.object({
  mappings: z.array(
    z.object({
      id: z.string().describe("The mapping's id: the `:id` of GET and POST /mappings/{id}"),
      title: z.string(),
      target: z.string().describe('The vocabulary it reads the model into (for example c4)'),
    })
  ).describe('The spec mappings this server carries, in manifest order'),
});

export const MappingModelPayloadSchema = z.object({
  nodes: z.array(
    z.object({
      id: z.string().describe("The element's UUID"),
      path: z.string().optional().describe('Its dotted id, `layer.type.name`; derived from the name when absent'),
      type: z.string(),
      layer_id: z.string(),
      name: z.string(),
      description: z.string().optional(),
      attributes: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
  links: z.array(
    z.object({
      id: z.string(),
      source: z.string().describe("An element's UUID or dotted id"),
      target: z.string().describe("An element's UUID or dotted id"),
      type: z.string().describe('The predicate'),
    }),
  ),
});

// Response schemas for OpenAPI documentation
export const ErrorResponseSchema = z.object({
  error: z.string().describe('Error message'),
});

export const HealthResponseSchema = z.object({
  status: z.string().describe('`ok`, or `degraded` when a service failed to start (see `warnings`)'),
  warnings: z.array(z.string()).optional().describe('What failed to start, e.g. the chat service; only when `status` is `degraded`, and only with the auth token'),
  version: z.string().describe('API version (the version of this HTTP API, not of the dr CLI or the spec)'),
  cliVersion: z.string().describe('Version of the dr CLI that is serving this API, e.g. "0.5.0"; "unknown" when it runs from a checkout or a local build, so a recorded fixture can tell a release from a source build'),
  serverId: z.string().optional().describe('Id of the process, as its server record has it. Only with the auth token'),
  pid: z.number().int().optional().describe('Process id of the server. Only with the auth token'),
  launcherPid: z.number().int().optional().describe('Process id of the process that launched the server. Only with the auth token'),
  farmRoot: z.string().optional().describe('Real path of the farm root the process serves. Only with the auth token'),
  clients: z.number().int().optional().describe('Websockets open now, subscribed or not. Only with the auth token'),
  mcpSessions: z.number().int().optional().describe('MCP sessions open now. Only with the auth token'),
  drBotTurns: z.number().int().optional().describe('DrBot turns running now, across every checkout. Only with the auth token'),
  loadedCheckouts: z.number().int().optional().describe('Checkout contexts loaded now. Only with the auth token'),
  toolCalls: z.array(z.object({ tool: z.string(), seconds: z.number().int() })).optional().describe('The MCP tool calls running now, longest first, with the seconds each has run. Only with the auth token'),
  handover: z.boolean().optional().describe('True when the process can hand over to a new one on the same port (`dr serve --restart`, CLI 0.23.0 on)'),
});

/** A project name in a scoped route: its name in the farm. */
export const ProjectNameParamSchema = z.string().min(1).openapi({
  param: { name: 'project', in: 'path' },
  description: "The project's name in the farm",
  example: 'documentation-robotics',
});

/** A checkout key in a scoped route: `main`, or git's name for a linked worktree. */
export const CheckoutKeyParamSchema = z.string().min(1).openapi({
  param: { name: 'checkout', in: 'path' },
  description: '`main` for the main worktree, else the name git gives the linked worktree',
  example: 'main',
});

/** One checkout as a project listing shows it (`ProjectListCheckout` in checkout-types.ts). */
export const ProjectListCheckoutSchema = z.object({
  key: z.string().describe('`main`, or the linked worktree\'s name'),
  path: z.string().describe('Real path of the working tree'),
  branch: z.string().nullable().describe('Short branch name, or null when detached'),
  head: z.string().describe('Commit the working tree is at'),
  state: z.enum(['present', 'missing', 'prunable']).describe('`missing`: git lists it but the folder is gone'),
  activeChangeset: z.string().nullable().describe("The active changeset's id, when one is active"),
  stagedChangesets: z.number().int().describe('How many changesets are staged in the checkout'),
});

/** A project with its checkouts (`ProjectListEntry` in checkout-types.ts). */
export const ProjectListEntrySchema = z.object({
  name: z.string().describe("The project's name in the farm"),
  repository: z.string().describe("The main checkout's path"),
  model: z.string().describe('The model folder as the farm records it'),
  remote: z.string().optional().describe("origin's URL, when it has one"),
  missing: z
    .literal(true)
    .optional()
    .describe("Set when the repository folder is gone: the project stays in the farm until it is removed"),
  remove: z.string().optional().describe("With missing: the call that drops the project from the farm"),
  nested: z
    .object({ project: z.string(), checkout: z.string(), path: z.string(), remove: z.string() })
    .optional()
    .describe("Set when the repository sits inside a checkout of another project: that project, checkout and folder, and the call that drops this entry"),
  checkouts: z.array(ProjectListCheckoutSchema),
});

export const ProjectsListSchema = z.object({
  projects: z.array(ProjectListEntrySchema),
});

export const ProjectCheckoutsSchema = z.object({
  project: z.string(),
  checkouts: z.array(ProjectListCheckoutSchema),
});

export const AnnotationSchema = z.object({
  id: z.string().describe('Annotation ID'),
  elementId: ElementIdSchema.describe('Target element ID'),
  author: z.string().describe('Author name'),
  content: z.string().describe('Annotation content'),
  createdAt: z.string().describe('Creation timestamp'),
  updatedAt: z.string().optional().describe('Last update timestamp'),
  tags: z.array(z.string()).optional().describe('Annotation tags'),
  resolved: z.boolean().optional().describe('Resolution status'),
  staged: z.object({ changeset: z.string().describe('Name of the changeset holding it') }).optional()
    .describe('Set on an annotation staged in a changeset: it lands with the plan and is discarded with it'),
  replies: z.array(z.object({
    id: z.string(),
    author: z.string(),
    content: z.string(),
    createdAt: z.string(),
  })).optional().describe('Annotation replies'),
});

export const AnnotationReplySchema = z.object({
  id: z.string().describe('Reply ID'),
  author: z.string().describe('Author name'),
  content: z.string().describe('Reply content'),
  createdAt: z.string().describe('Creation timestamp'),
});

export const AnnotationsListSchema = z.object({
  annotations: z.array(AnnotationSchema).describe('List of annotations'),
});

export const AnnotationRepliesSchema = z.object({
  replies: z.array(AnnotationReplySchema).describe('List of replies'),
});

export const LayerResponseSchema = z.object({
  name: z.string().describe('Layer name'),
  elements: z.array(z.object({}).passthrough()).describe('Layer elements (each element is an object with id, name, type, and properties)'),
  elementCount: z.number().describe('Total element count'),
});

const ReportPageSchema = z.object({
  total: z.number().describe('True total of the list, whatever the page'),
  offset: z.number().describe('Where this page starts'),
  limit: z.number().describe('Entries asked for in this page'),
  nextOffset: z.number().nullable().describe('Where the next page starts; null on the last page'),
});

export const LayerReportResponseSchema = z.object({
  layer: LayerNameSchema,
  layerNumber: z.number(),
  generatedAt: z.string().describe('ISO timestamp the report was built'),
  statistics: z.object({
    elementCount: z.number(),
    intraRelationshipCount: z.number(),
    interRelationshipCount: z.number(),
    inboundRelationshipCount: z.number().describe('Inter-layer relationships targeting this layer'),
    outboundRelationshipCount: z.number().describe('Inter-layer relationships sourced from this layer'),
  }),
  upstreamLayers: z.array(LayerNameSchema).describe('Layers with relationships into this one'),
  downstreamLayers: z.array(LayerNameSchema).describe('Layers this one has relationships out to'),
  relationships: z.object({
    total: z.number().describe('Relationships with this layer at either end'),
    intraLayerCount: z.number(),
    interLayerCount: z.number(),
    byCategory: z.record(z.string(), z.number()),
    byPredicate: z.record(z.string(), z.number()),
    circularDependencies: z.array(z.object({
      elements: z.array(z.string()).describe('Element ids around the cycle'),
      predicates: z.array(z.string()),
      pathLength: z.number(),
    })).describe('Cycles that pass through this layer'),
    items: z.array(z.object({
      id: z.string(),
      source: z.string().describe('Source element id'),
      target: z.string().describe('Target element id'),
      predicate: z.string(),
      category: z.string(),
      archimateAlignment: z.string().nullable(),
      directionality: z.string(),
      transitivity: z.boolean(),
      symmetry: z.boolean(),
      reflexivity: z.boolean().optional(),
      sourceLayer: z.string(),
      targetLayer: z.string(),
      isCrossLayer: z.boolean(),
      isSpecCompliant: z.boolean(),
    })).describe('One page of the classified relationships, ordered by id'),
    page: ReportPageSchema,
  }),
  quality: z.object({
    elementCount: z.number(),
    documentedElements: z.number(),
    documentationCoverage: z.number().describe('Percent 0-100'),
    orphanedElements: z.array(z.string()).describe('Element ids with no relationship at either end'),
    unknownPredicateCount: z.number(),
    specCompliance: z.number().describe('Percent 0-100'),
    archimateCompliance: z.number().describe('Percent 0-100'),
  }),
  dataModel: z.object({
    entityCount: z.number(),
    attributeCount: z.number(),
    relationshipCount: z.number(),
    entities: z.array(z.object({
      id: z.string(),
      name: z.string(),
      layer: z.string(),
      attributes: z.array(z.string()),
      relatedEntities: z.array(z.string()),
      isReferenced: z.boolean(),
    })),
    entitiesPage: ReportPageSchema,
    entityCoverage: z.number(),
    attributeCoverage: z.number(),
    avgAttributesPerEntity: z.number(),
    maxAttributesPerEntity: z.number(),
    avgRelationshipsPerEntity: z.number(),
    referencedEntities: z.number(),
    orphanedEntities: z.array(z.string()),
  }).nullable().describe('Present for the data-model layer only'),
});

export const GraphNodeSchema = z.object({
  id: z.string().describe('Element ID (UUID)'),
  spec_node_id: z.string().describe('Spec node type ID (e.g. motivation.goal)'),
  type: z.string().describe('Element type (e.g. goal, endpoint)'),
  layer_id: z.string().describe('Layer this element belongs to'),
  name: z.string().describe('Element display name'),
  description: z.string().optional().describe('Element description'),
  attributes: z.record(z.string(), z.unknown()).optional()
    .describe('Typed attribute bag per spec-node schema'),
  source_reference: z.object({
    provenance: z.enum(['extracted', 'manual', 'inferred', 'generated']),
    locations: z.array(z.object({
      file: z.string(),
      symbol: z.string().optional(),
    })),
    repository: z.object({
      url: z.string().optional(),
      commit: z.string().optional(),
    }).optional(),
  }).optional().describe('Source code provenance linking this element to its implementation'),
  metadata: z.object({
    created_at: z.string().optional(),
    updated_at: z.string().optional(),
    created_by: z.string().optional(),
    version: z.number().optional(),
  }).optional().describe('Element lifecycle metadata (timestamps, version)'),
  accepted_gaps: z.array(z.object({
    direction: z.enum(['outgoing', 'incoming']),
    predicate: z.string(),
    other_spec_node_id: z.string().describe('Spec node type of the other end, layer.type'),
    reason: z.string(),
    decided_by: z.string(),
    decided_at: z.string(),
    changeset: z.string(),
    disposition: z.enum(['not-applicable', 'flagged']).optional()
      .describe('Absent means not-applicable; flagged is a real, open gap'),
  })).optional().describe('Connections the catalog allows for this type that are deliberately absent (well-formed entries only)'),
  properties: z.record(z.string(), z.unknown()).optional()
    .describe('Legacy property bag (deprecated — prefer attributes)'),
});

export const GraphLinkSchema = z.object({
  id: z.string().describe('Stable link ID derived from source, target, and type'),
  source: z.string().describe('Source element ID'),
  target: z.string().describe('Target element ID'),
  type: z.string().describe('Relationship predicate or reference type'),
  // Intra-layer links carry layer_id; cross-layer links carry source/target layer IDs
  layer_id: z.string().optional().describe('Layer ID for intra-layer relationships'),
  source_layer_id: z.string().optional().describe('Source layer ID for cross-layer references'),
  target_layer_id: z.string().optional().describe('Target layer ID for cross-layer references'),
});

export const ModelResponseSchema = z.object({
  nodes: z.array(GraphNodeSchema).describe('All architecture elements across all layers'),
  links: z.array(GraphLinkSchema).describe('Intra-layer relationships and cross-layer references'),
});

export const SpecResponseSchema = z.object({
  version: z.string().describe('Spec version'),
  type: z.string().describe('Response type'),
  description: z.string().describe('Response description'),
  source: z.string().describe('Schema source'),
  schemas: z.record(z.string(), z.unknown()).describe('JSON schema definitions (each schema is a JSON Schema object)'),
  schemaCount: z.number().describe('Number of schemas'),
});

export const ChangesetOriginSchema = z.object({
  kind: z.enum(['chat', 'plan', 'extract', 'cli', 'upgrade'] as const)
    .describe('Who created the changeset: DrBot in `dr visualize` (chat), the changeset_create MCP tool (plan), codebase_extract (extract), `dr changeset create` (cli), or a spec migration run by `dr upgrade` or project_upgrade (upgrade)'),
  detail: z.string().optional(),
}).describe('Where the changeset came from; absent on changesets made before it was recorded');

export const ChangesetPurposeSchema = z.enum(['plan', 'bootstrap', 'reconcile', 'verification', 'chat', 'upgrade-record'] as const)
  .describe(
    'What the changeset is for, declared when it was made (inferred for one made before that): plan (changeset_create; ' +
    'lands with the code), chat (DrBot; lands after review), bootstrap (codebase_extract of the whole code; lands and ' +
    'reconciles code drift), reconcile (codebase_extract with since and no plan active; lands and reconciles code drift), ' +
    'verification (codebase_extract with since while a plan was active: the record of what was built, compared with ' +
    'the plan; never lands, it is kept as a record or discarded), upgrade-record (`dr upgrade` or project_upgrade: the ' +
    'relationships a spec migration dropped because the catalog has no replacement for their types, each a staged ' +
    'relationship delete; never lands, it is reviewed, restored from by hand and discarded)'
  );

export const ChangesetActionsSchema = z.array(z.enum(['commit', 'discard'] as const))
  .describe('The moves its purpose and status allow now: commit and discard while staged, discard only for a verification record or an upgrade record, and for a recorded one (its plan landed); none once committed or discarded');

export const VerificationScopeSchema = z.object({
  since: z.string().describe('The git ref extraction read the changes since'),
  codeCommit: z.string().optional().describe('The commit extraction read the code at'),
  limitedTo: z.array(z.string()).optional().describe('The files the run was limited to, when it read only part of the range: the record says nothing of the rest'),
}).describe('For a verification record: what its extraction read');

// Base drift on the changeset endpoints (cli/src/core/changeset-drift-status.ts): reported on every
// read, so the viewer can show it before Apply instead of learning it from Apply's refusal.

export const ChangesetDriftStateSchema = z.enum(['none', 'content-free', 'drifted', 'not-applicable', 'unknown'] as const)
  .describe(
    'Whether the base model changed under the changeset since it was created or re-baselined: none (the base is as it was), ' +
    'content-free (the base changed, as when another changeset lands, but it overlaps none of this one\'s staged ' +
    'changes), drifted (the base overlaps a staged change, listed in overlapping with what landing does about it, or ' +
    'the changeset has no base index to tell; a commit still lands it and reports the overlaps), ' +
    'not-applicable (a verification record or an upgrade record, which never lands, or a changeset that is no longer staged), ' +
    'unknown (no base snapshot was recorded, or the check failed). A state refuses a commit only when blocksCommit is true'
  );

const driftSummaryShape = {
  state: ChangesetDriftStateSchema,
  blocksCommit: z.boolean()
    .describe('True when the drift read shows a commit would be refused: the plan and the base both changed the same field of an element (see overlapping[].merge.conflicts). False otherwise: drift warns at a commit and does not refuse it'),
  message: z.string().describe('What the state means for this changeset, in a sentence or two. Names no CLI command'),
};

/**
 * `changeset.commit.progress` (issue 1361): a websocket broadcast, not a route body. Registered as
 * a component so clients generate its type from the OpenAPI document.
 */
export const ChangesetCommitProgressSchema = z
  .object({
    type: z.literal('changeset.commit.progress'),
    changesetId: z.string().describe('The changeset being committed'),
    applied: z
      .number()
      .int()
      .describe('Changes handled so far (applied, or skipped as already in the base)'),
    total: z
      .number()
      .int()
      .describe(
        'The changes the commit handles: the staged changes left after a reviewed commit drops some. ' +
          'Relationships deleted with a delete (deleteBlockedLinks) count inside that delete.'
      ),
    phase: z
      .enum(['validating', 'applying', 'saving', 'reloading', 'done'])
      .describe(
        'validating: checking the changeset; applying: writing the changes; saving: writing the files; ' +
          'reloading: the server reloading the model (the viewer\'s Apply and changeset_commit); done: landed.'
      ),
    layer: z.string().optional().describe('While applying: the layer of the change being written'),
    failed: z
      .literal(true)
      .optional()
      .describe('On the last report of a commit that failed; phase is where it stopped. The commit response says why.'),
    project: z.string().describe('The project the checkout belongs to'),
    checkout: z.string().describe('The checkout being committed to'),
    timestamp: z.string().describe('When the server sent it (ISO 8601)'),
  })
  .openapi('ChangesetCommitProgress', {
    description:
      'Websocket broadcast to the subscribers of the checkout a commit lands in, while it runs: after ' +
      'POST .../changesets/{changesetId}/commit or an MCP changeset_commit in the server process. Throttled: ' +
      'the first report, each phase change and the last are always sent, otherwise at most one per 200 ms. ' +
      'A success ends with phase done and applied == total; a failure ends with failed: true. Advisory: the ' +
      "commit's response is what counts.",
  });

export const ChangesetDriftSummarySchema = z.object(driftSummaryShape)
  .describe(
    'Base drift, checked on this read with no commit attempt, against the model as the server last loaded it (it ' +
    'reloads when a model file changes; a commit reads the model from disk). The changeset\'s own endpoint adds what changed'
  )
  .openapi('ChangesetDriftSummary');

const overlapOutcomeShape = {
  consequence: z.string().describe('What landing does about this overlap, as a sentence to show the person before they commit'),
  resolve: z.string().describe('How the plan resolves the overlap (unstage, restage, stage a delete), for the agent revising it'),
};

const keptFieldsSchema = (then: string) => z.array(z.object({
  field: z.string(),
  base: z.string().nullable().describe('The base\'s value, which stays; shortened, null when it has none'),
  plan: z.string().nullable().describe('The value the plan holds, the one it first found; shortened, null when none'),
})).optional().describe('Each field that stays the base\'s, with both values. ' + then);

const droppedFieldsSchema = z.array(z.object({
  field: z.string(),
  base: z.string().nullable().describe('What the base changed it to; shortened, null when it cleared it'),
  plan: z.string().nullable().describe('What the element that took the id has, which lands; shortened, null when none'),
})).optional().describe('Only when the plan gave the element\'s id to another element: the base\'s edits to the one it replaced, which go with it');

const ChangesetOverlappingSchema = (description: string) => z.object({
  elements: z.array(z.object({
    id: z.string().describe('The element (dotted id)'),
    reason: z.enum(['already-in-base', 'already-removed', 'changed-in-base', 'removed-in-base', 'linked-in-base'] as const)
      .describe('already-in-base: a staged add of an element the base now has; already-removed: a staged delete of one the base no longer has; changed-in-base: any staged change (an update, a delete, a delete then an add) of one whose base content is not what that change was staged on (an update restaged on the current base is not one); removed-in-base: a staged update or recreate of one the base removed; linked-in-base: a staged delete of one the base has since linked, whose new relationship the delete would remove, or a staged update that gives the element\'s id to another, which then keeps that relationship'),
    ...overlapOutcomeShape,
    merge: z.object({
      plan: z.array(z.string()).describe('Fields only the plan changed: the plan\'s value lands on the base\'s element'),
      base: z.array(z.string()).describe('Fields only the base changed: the base\'s value stays'),
      conflicts: z.array(z.string()).describe('Fields both changed to different values: a commit is refused (409) until the plan\'s change to them is restaged on the base\'s. With dropped, nothing says for certain which element the base has there, and these are the fields where the two differ. Fields are the element\'s top-level keys, and each key of attributes as attributes.<key>'),
      kept: keptFieldsSchema('To land the plan\'s, send the field again in the changeset before it is committed'),
      conflicting: z.array(z.object({
        field: z.string(),
        base: z.string().nullable(),
        plan: z.string().nullable(),
      })).optional().describe('Each field of conflicts with both values, shortened, null when none'),
      dropped: droppedFieldsSchema,
      unclear: z.string().optional()
        .describe('Only when elements were moved or replaced and landing would put an edit on one it was not made to, or lose one: which, in words. A commit is refused (409), with onConflict: keep-base too, until the changes to them are unstaged and staged again'),
    }).optional().describe('On a changed-in-base update that recorded what it was made on: how a commit merges it onto the base\'s edit, by field'),
  })),
  relationships: z.array(z.object({
    source: z.string().describe('Source element (dotted id)'),
    predicate: z.string(),
    target: z.string().describe('Target element (dotted id)'),
    reason: z.enum(['already-in-base', 'already-removed', 'endpoint-removed-in-base'] as const)
      .describe('already-in-base and already-removed as for elements; endpoint-removed-in-base: a staged relationship change with an end on a base element that was removed. An edit to an element at an end is not an overlap (endpoint-changed-in-base is no longer reported)'),
    endpoints: z.array(z.string()).optional().describe('For endpoint-removed-in-base: the ends the base removed'),
    ...overlapOutcomeShape,
  })),
}).describe(description);

const baseChangeCountsSchema = z.object({
  elementsAdded: z.number().int(),
  elementsRemoved: z.number().int(),
  elementsChanged: z.number().int(),
  relationshipsAdded: z.number().int(),
  relationshipsRemoved: z.number().int(),
});

const RelationshipRefSchema = z.object({
  source: z.string().describe('Source element (dotted id)'),
  predicate: z.string(),
  target: z.string().describe('Target element (dotted id)'),
});

export const ChangesetDriftSchema = z.object({
  ...driftSummaryShape,
  warnings: z.array(z.string()).optional()
    .describe('What could not be told: no base index recorded, an unreadable one, a failed comparison. Empty when everything could be. It never restates overlapping'),
  baseIndex: z.enum(['recorded', 'not-recorded', 'unreadable'] as const).optional()
    .describe('Whether the changeset recorded which elements and relationships the base had when it was created. Without one, baseChanges is absent'),
  rebaselined: z.object({
    at: z.string().describe('ISO timestamp of the last re-baseline'),
    from: z.string().describe('The base hash the changeset had before it'),
    to: z.string().optional().describe('The base hash it was re-baselined to'),
    times: z.number().int().describe('How many times it was re-baselined'),
  }).optional().describe('Set when the changeset was re-baselined (changeset_update with rebaseline): baseChanges then counts from that base, not from its creation. A re-baseline clears no overlap: overlapping is read from the base as it is now'),
  notChecked: z.object({
    elements: z.array(z.string()).describe('Elements staged changes record no element for, whose base edits could not be seen'),
    relationships: z.number().int().describe('Staged relationship changes not checked against what the base removed, for want of a base index'),
    sentence: z.string().describe('The same, for a person: show it beside overlapping, which is not the whole answer when this is present'),
  }).optional().describe('What could not be checked for overlaps; absent when everything was'),
  overlapping: ChangesetOverlappingSchema(
    'The staged changes the base now overlaps, each with what landing does about it. Show them before Apply: a commit lands over them (an update to an element the base edited lands only the fields the plan changed). A base change not listed here overlaps nothing the changeset stages'
  ).optional(),
  baseChanges: z.object({
    counts: baseChangeCountsSchema.describe('Exact, whatever the page of the lists'),
    elementsAdded: z.array(z.string()),
    elementsRemoved: z.array(z.string()),
    elementsChanged: z.array(z.string()),
    relationshipsAdded: z.array(RelationshipRefSchema),
    relationshipsRemoved: z.array(RelationshipRefSchema),
    layers: z.array(z.string())
      .describe('The layers the base changed in: those of every element added, removed or changed and of both ends of every relationship added or removed. Never cut'),
    truncated: z.boolean().describe('True when a list here is not the whole of it; page says what there is and where to go on'),
    page: z.object({
      offset: z.number().int().describe('Where in each list this page starts'),
      limit: z.number().int().describe('How many entries of each list this page holds at most (driftLimit; default 50)'),
      totals: baseChangeCountsSchema.describe('Each list\'s true length'),
      returned: baseChangeCountsSchema.describe('How many entries of each list this page carries'),
      nextOffset: z.number().int().optional()
        .describe('The driftOffset that continues the lists; absent when every list has been read to its end'),
      more: z.string().optional().describe('With nextOffset: the call that reads the next entries, in words'),
    }).describe('What this page of the five lists holds. Read on with driftLimit and driftOffset on GET /api/changesets/:id'),
  }).optional().describe('What changed in the base since the changeset was created or last re-baselined (dotted ids); needs a base index'),
})
  .describe(
    'Base drift, checked on this read with no commit attempt, against the model as the server last loaded it (it ' +
    'reloads when a model file changes; a commit reads the model from disk). warnings, baseIndex, rebaselined, overlapping and ' +
    'baseChanges are present only in states content-free and drifted'
  )
  .openapi('ChangesetDrift');

export const ReviewVerdictSchema = z.enum(['keep', 'drop', 'ask'] as const);

export const ReviewDecisionSchema = z.object({
  verdict: ReviewVerdictSchema,
  note: z.string().optional(),
  atRevision: z.number().int().describe('The changeset revision (nextSequenceNumber) when the decision was made'),
  decidedAt: z.string().describe('ISO timestamp of the decision'),
});

export const ChangesetReviewSchema = z.object({
  decisions: z.record(z.string(), ReviewDecisionSchema)
    .describe('Decisions keyed by the change\'s sequenceNumber, as a string'),
  lastReviewedRevision: z.number().int().optional()
    .describe('The highest atRevision among the decisions; absent when there are none'),
});

export const ChangesetReviewCountsSchema = z.object({
  decided: z.number().int().describe('Decisions whose change is still staged and was not rewritten after the decision (any verdict, ask included)'),
  total: z.number().int().describe('Staged changes'),
  asked: z.number().int().describe('Of the decided, those with verdict ask'),
});

/** A changeset's description: its intent, as markdown (#1210). */
const ChangesetDescriptionSchema = z
  .string()
  .describe(
    "The change's intent, as written, in " + DESCRIPTION_IS_MARKDOWN + '. Plain text is valid markdown. ' +
      'Line breaks are kept, so render it rather than showing it on one line'
  );

export const ChangesetMetadataSchema = z.object({
  name: z.string(),
  description: ChangesetDescriptionSchema.optional(),
  status: z.enum(['staged', 'committed', 'discarded', 'recorded'] as const),
  created: z.string(),
  changes_count: z.number().describe('Elements and links the changeset changes, each counted once'),
  origin: ChangesetOriginSchema.optional(),
  purpose: ChangesetPurposeSchema,
  verifies: z.string().optional().describe('For a verification record: the id of the plan changeset it verifies'),
  actions: ChangesetActionsSchema,
  drift: ChangesetDriftSummarySchema,
  revision: z.number().int().optional().describe('The changeset\'s nextSequenceNumber: a review cursor, not a count of changes'),
  review: ChangesetReviewCountsSchema.optional(),
  stillWriting: z.string().optional().describe(
    'Staged changesets only: evidence that something is still writing into it (its lock held by a write, or another ' +
      'process staged into it in the last 30 s). A snapshot at the time of the read: it ages out. Same string as ' +
      'GET /api/changesets/:id. Warn before Apply, never block it.'
  ),
});

export const ChangesetsListSchema = z.object({
  version: z.string(),
  changesets: z.record(z.string(), ChangesetMetadataSchema),
});

export const DeleteBlockerSchema = z.object({
  relationshipId: z.string().describe('source::predicate::target (dotted ids)'),
  direction: z.enum(['in', 'out'] as const).describe('out: the deleted element is the source; in: it is the target'),
  otherElementId: z.string().describe('The element at the other end (dotted id)'),
  predicate: z.string(),
});

const ChangeTypeSchema = z.enum(['add', 'update', 'delete', 'relationship-add', 'relationship-delete'] as const);

/**
 * Who decided a staged change: `ChangeOrigin` in cli/src/core/changeset.ts
 * (docs/analyzers/TIER1_DESIGN.md section 7). codebase_extract sets it on the adds and
 * relationship-adds it stages; changes staged otherwise, and changesets older than it, have none.
 * Not to be confused with the changeset's own `origin` (ChangesetOriginSchema: who created the
 * changeset). Holds no secret.
 */
export const ChangeOriginSchema = z.object({
  by: z.enum(['tier0', 'tier1', 'agent', 'upgrade'] as const)
    .describe('tier0: a Tier-0 rule or the node or edge mapping; tier1: a decision model (Tier 1); agent: the calling agent; upgrade: a spec migration, which dropped the relationship (the relationship deletes of an upgrade record)'),
  rule: z.string().optional()
    .describe('Tier 0: the rule (e.g. node-mapping:Route, or edge:CALLS for a relationship between elements the run did not add); Tier 1: tier1:<question set> (e.g. tier1:dr-qset-2); upgrade: the retired relationship type and the change record that retired it'),
  provider: z.string().optional().describe('Tier 1: the provider (e.g. cloudflare-workers-ai)'),
  model: z.string().optional().describe('Tier 1: the model, as the provider\'s response named it when it did'),
  upstream: z.string().optional().describe('Tier 1 through OpenRouter: the upstream that served the request'),
  p: z.object({
    layer: z.number().describe('Probability of the chosen layer'),
    type: z.number().nullable().describe('Probability of the chosen element type; null when the type was not asked'),
  }).optional().describe('Tier 1: the probabilities of the chosen layer and type'),
  confirmed: z.enum(['auto', 'agent'] as const).optional()
    .describe('Tier 1: agent (the agent accepted the band with acceptTier1); auto only in changesets an earlier CLI staged in stage mode'),
  suggestedBy: z.string().optional()
    .describe('agent: the suggestion the agent accepted (edge:CALLS for a relationship suggested from a call, candidate-delete:file-deleted for a suggested delete)'),
  reason: z.string().optional()
    .describe('agent: why the agent made the decision, as it gave it (an acceptLinks item\'s reason)'),
}).describe('Who decided this change (codebase_extract, and the relationship deletes of an upgrade record); absent on changes staged otherwise and in older changesets')
  .openapi('ChangeOrigin');

const MadeOnSchema = z.record(z.string(), z.unknown()).optional()
  .describe('The element the change was made on, as the plan found it, where before does not say it: on the add or update a rename stages, the element whose content it carries. On an update where it is another element than before (another stored id), that element takes the id and replaces the one there. Absent in older changesets');

/** A change as stored in a tombstone (compact: no `before` on an add). */
const CompactChangeSchema = z.object({
  type: ChangeTypeSchema,
  elementId: z.string(),
  layerName: z.string(),
  timestamp: z.string().optional(),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
  origin: ChangeOriginSchema.optional(),
  madeOn: MadeOnSchema,
});

export const UnstagedChangeSchema = z.object({
  sequence: z.number().int().describe('The sequence number the change had'),
  removedAt: z.number().int().describe('The revision the unstage or rewrite took'),
  rewritten: z.literal(true).optional()
    .describe('The change was rewritten in place (still staged under the same sequence number); the tombstone holds its earlier version'),
  change: CompactChangeSchema,
});

export const ChangesetCommitRequestSchema = z.object({
  drop: z.array(z.number().int()).optional()
    .describe('Sequence numbers to leave out. Changes that depend on an element a dropped add creates (relationship-adds with it at either end, updates of it) are left out too. All are unstaged (tombstoned) before the commit.'),
  deleteBlockedLinks: z.array(z.number().int()).optional()
    .describe('Sequence numbers of delete changes whose blockers may be deleted with the element. With a body, any other delete with blockers is refused (422).'),
});

export const ChangesetActionResultSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(['staged', 'committed', 'discarded', 'recorded'] as const),
  committed: z.number().optional().describe('Changes applied to the model (commit only)'),
  skipped: z.number().optional().describe('Changes skipped as already present (commit only)'),
  failed: z.number().optional().describe('Changes that failed to apply (commit only)'),
  preExistingErrors: z.number().optional().describe('Validation errors the base model already had (commit only)'),
  deactivated: z.boolean().optional().describe('The changeset was active and was deactivated (commit only)'),
  deactivationError: z.string().optional(),
  drift: z.object({
    message: z.string().describe('What happened, in a sentence'),
    overlapping: ChangesetOverlappingSchema('The staged changes the base overlapped, each with what landing did about it').optional()
      .describe('Absent when the changeset has no base index, so the overlaps could not be listed'),
  }).optional()
    .describe('Commit only, when the base had drifted under the changeset: it landed all the same, and this says what the base overlapped'),
  merged: z.array(z.object({
    element: z.string().describe('The element (dotted id) the base had edited after the plan was staged'),
    landedFromPlan: z.array(z.string()).describe('The fields only the plan changed: the plan\'s value landed. With droppedFromBase, each field the element that took the id has otherwise than the base had'),
    keptFromBase: z.array(z.string()).describe('The fields only the base changed: the base\'s value stayed'),
    kept: keptFieldsSchema('If the plan\'s should stand, change the field in a new changeset'),
    droppedFromBase: droppedFieldsSchema,
  })).optional()
    .describe('Commit only: the updates that landed on an element the base had edited, by field (#2072). Absent when none did'),
  dropped: z.array(z.number().int()).optional()
    .describe('Commit with a body only: every sequence number left out, cascaded ones included'),
  linksDeleted: z.number().int().optional()
    .describe('Commit with a body only: relationships deleted with the deletes named in deleteBlockedLinks'),
  warnings: z.array(z.string()).optional()
    .describe('Commit only: what the plan was not checked against (no verify on record, a last one that failed or found nothing, changes staged since it), as-built records that name no plan, and what the base branch changed that the plan changes too. Nothing here refuses the commit'),
  filesToCommit: z.array(z.string()).optional()
    .describe('Commit only: the files the landing wrote, its landing record among them, relative to the project root: they go in the git commit with the code'),
});

export const ChangesetCommitRefusedSchema = z.object({
  error: z.string(),
  blockers: z.record(z.string(), z.array(DeleteBlockerSchema)).optional()
    .describe('When deletes have blockers and are not in deleteBlockedLinks: their blockers, keyed by sequence number'),
});

export const ChangesetReviewUpdateSchema = z.object({
  decisions: z.array(z.object({
    sequence: z.number().int().min(0),
    verdict: ReviewVerdictSchema.nullable().describe('null clears the decision'),
    note: z.string().optional(),
  })),
});

export const ChangesetDetailSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: ChangesetDescriptionSchema.optional(),
  status: z.enum(['staged', 'committed', 'discarded', 'recorded'] as const),
  created: z.string(),
  modified: z.string(),
  baseSnapshot: z.string().optional(),
  stats: z.object({
    additions: z.number(),
    modifications: z.number(),
    deletions: z.number(),
  }),
  revision: z.number().int().describe('The changeset\'s nextSequenceNumber: one past the highest sequence number used'),
  origin: ChangesetOriginSchema.optional(),
  purpose: ChangesetPurposeSchema,
  verifies: z.string().optional().describe('For a verification record: the id of the plan changeset it verifies'),
  scope: VerificationScopeSchema.optional(),
  actions: ChangesetActionsSchema,
  drift: ChangesetDriftSchema,
  stillWriting: z.string().optional().describe(
    'Staged changesets only: evidence that something is still writing into it (its lock held by a write, or another ' +
      'process staged into it in the last 30 s). Show it before Apply: a write that arrives while it lands is refused.'
  ),
  unstaged: z.array(UnstagedChangeSchema).describe('Unstaged and rewritten changes (tombstones), oldest first'),
  review: ChangesetReviewSchema,
  changes: z.array(z.object({
    type: ChangeTypeSchema,
    elementId: z.string().describe('For relationship changes: source::predicate::target'),
    layerName: z.string(),
    sequenceNumber: z.number().int().optional().describe('Stable identity of the change; never renumbered'),
    timestamp: z.string().optional(),
    before: z.unknown().optional().describe('Previous element state (for update/delete operations)'),
    after: z.unknown().optional().describe('New element state (for add/update operations)'),
    origin: ChangeOriginSchema.optional(),
    madeOn: MadeOnSchema,
    blockers: z.array(DeleteBlockerSchema).optional()
      .describe('Delete changes of a staged changeset only: relationships in the projected model that still reference the deleted element and that the changeset does not delete'),
  })),
});

// GET /api/tier1: Tier 1's state and spend (docs/analyzers/TIER1_DESIGN.md sections 4.3 and 7).
// The body is the tier1_status MCP tool's, built by the same code (cli/src/analyzers/classifier/
// status.ts), without the probe: a GET never sends a request to a provider. It never holds a key.

export const Tier1StateSchema = z.enum(['off', 'misconfigured', 'no-credentials', 'on', 'warming', 'capped'] as const)
  .describe('on: Tier 1 runs; warming: on, while the codebase_index job fills the answer cache (warming has its progress); capped: opted in and ready, but this month\'s spend reached the cap (cached answers are still used); off: no tier1.json (the default); misconfigured: tier1.json is unreadable, invalid, tracked by git, too open, or names an unknown provider or model; no-credentials: a key is missing');

export const Tier1MonthSchema = z.object({
  spentUsd: z.number().describe('Spent this calendar month (UTC), from the ledger'),
  capUsd: z.number().describe('The monthly cap (monthlyCapUsd in tier1.json; $20 by default; 0 sends nothing)'),
  remainingUsd: z.number().describe('What is left of the cap this month (never below 0)'),
  resetsAt: z.string().describe('When the window resets: the first of next month, 00:00 UTC (ISO 8601)'),
  cards: z.number().int().describe('Cards asked this month'),
  percentUsed: z.number().min(0).max(100).nullable()
    .describe('spentUsd as a percentage of capUsd, 0 to 100 (held at 100 past the cap), to one decimal; null when the cap is 0'),
});

export const Tier1WarmingSchema = z.object({
  jobId: z.string().describe('The codebase_index job filling the cache'),
  startedAt: z.string().describe('When the fill started (ISO 8601)'),
  cards: z.object({
    done: z.number().int().describe('Cards answered from the cache, asked, or skipped so far'),
    total: z.number().int().describe('Cards Tier 0 left undecided, which Tier 1 is asked about'),
  }).nullable().describe('Null while the cards are still being built'),
  costUsd: z.number().describe('Spent by the fill so far (also in month and bySource.index)'),
  etaSeconds: z.number().int().optional().describe('About how many seconds the fill has left, from its rate so far or its estimate'),
}).describe('State warming only: how far the codebase_index job\'s cache fill has got');

const Tier1SourceSpendSchema = z.object({
  cards: z.number().int(),
  costUsd: z.number(),
  lastAt: z.string().describe('The last time this source spent (ISO 8601)'),
});

export const Tier1StatusResponseSchema = z.object({
  state: Tier1StateSchema,
  reason: z.string().optional().describe('Why Tier 1 is not on, for a person: set for every state but on (capped included: the cap, when it resets, how to raise it; warming: the fill\'s progress)'),
  analyzer: z.string().describe('The analyzer Tier 1 is configured for (the active one, else cbm)'),
  config: z.string().describe('The opt-in file, relative to the project root (.dr/analyzers/<analyzer>/tier1.json)'),
  provider: z.string().optional().describe('The provider tier1.json names (on, capped, no-credentials)'),
  model: z.string().optional().describe('The model tier1.json names (on, capped, no-credentials)'),
  modelId: z.string().optional().describe('The provider\'s model id, e.g. @cf/cloudflare/clef (on, warming and capped only)'),
  monthlyCapUsd: z.number().optional().describe('The cap tier1.json sets, default filled in (on, capped, no-credentials); month.capUsd is always present'),
  concurrency: z.number().int().optional().describe('Requests in flight at once (on, capped, no-credentials)'),
  mode: z.enum(['suggest', 'hide', 'stage'] as const).optional()
    .describe('stage: codebase_extract stages the accept band (origin confirmed auto) and hides the not-element band without the agent, because both bands of the model\'s default thresholds are verified on held-out labels and tier1.json leaves mode at auto; hide: only the not-element band is verified, so it is hidden and the accept band stays a suggestion; suggest: nothing is staged or hidden without the agent. Set when tier1.json names a known model'),
  modeReason: z.string().optional().describe('Why mode: held-out verified defaults (both bands, or the not-element band alone), in-sample ones, overridden thresholds, or "mode": "suggest" in tier1.json'),
  routing: z.object({
    only: z.array(z.string()).describe('The upstreams allowed to receive card text (OpenRouter provider slugs, e.g. cloudflare, deepinfra/fp8)'),
    allowFallbacks: z.literal(false).describe('Always false: OpenRouter never falls back to another upstream'),
    dataCollection: z.literal('deny').describe('Always deny: only upstreams that do not collect the data'),
    zdr: z.literal(true).optional().describe('Zero-data-retention endpoints only, when configured'),
  }).optional().describe('OpenRouter only: the routing every request carries (on, capped, no-credentials). OpenRouter\'s Decisions API is in alpha and may change'),
  credentials: z.record(z.string(), z.object({
    set: z.boolean(),
    from: z.string().nullable().describe('Where the value comes from: tier1.json or an environment variable\'s name; null when unset. Never the value'),
  })).describe('Per credential the provider needs: whether it is set and where from (never the value); empty when off or misconfigured'),
  month: Tier1MonthSchema,
  nearCap: z.boolean().describe('True at 80% of the cap or more, before it is reached: the warning state (a cap of 0 never warns)'),
  bySource: z.record(z.string(), Tier1SourceSpendSchema)
    .describe('This month\'s spend per source (extract, index, classify, probe); a source that spent nothing this month is absent'),
  cache: z.object({
    entries: z.number().int().describe('Lines in the cache files, one per cached answer, before compaction drops any (read without parsing; `dr analyzer tier1 cache status` has the exact count)'),
    bytes: z.number().int(),
    files: z.number().int(),
    lastCompaction: z.string().nullable().describe('When the cache was last compacted (ISO 8601), or null'),
  }).describe('The Tier-1 answer cache'),
  dotDrIgnored: z.boolean().nullable().describe('Whether git ignores .dr/ (null when git cannot say: outside a git work tree, or git is unavailable)'),
  warming: Tier1WarmingSchema.optional(),
  warnings: z.array(z.string()),
  summary: z.string().describe('One line for a person: the state, then this month\'s spend against the cap (and the 80% warning)'),
  note: z.string().describe('How a person changes Tier 1 (dr analyzer tier1 ...; nothing over this API) and what the spend counts'),
}).openapi('Tier1Status');

// GET /api/changesets/:id/verification: changeset_verify's report, for a viewer to draw.
const VerifyRelationshipSchema = z.object({
  source: z.string().describe('Source element id'),
  predicate: z.string(),
  target: z.string().describe('Target element id'),
});
const FieldDifferenceSchema = z.object({
  field: z.string(),
  planned: z.unknown(),
  built: z.unknown(),
});
const PlannedOpSchema = z.enum(['add', 'update', 'delete'] as const);
const ElementMatchSchema = z.object({
  planned: z.string().describe('The planned element id'),
  built: z.string().describe('The as-built element id it matched'),
  op: PlannedOpSchema,
  match: z.enum(['exact', 'probable'] as const),
  reason: z.string().optional(),
}).passthrough();
const VerificationCountsSchema = z.object({
  planned: z.number().int(),
  matched: z.number().int(),
  probable: z.number().int(),
  missing: z.number().int(),
  divergent: z.number().int(),
  unplanned: z.number().int(),
  deletionsNotDone: z.number().int(),
  deletionsToCheck: z.number().int().optional().describe('Planned relationship deletes of links the built side still has, to check in the code'),
  unverifiable: z.number().int(),
  missingUnlessRegisteredByName: z.number().int().optional().describe('Elements only: of unverifiable, those a code file may register by name'),
  notFoundInBuild: z.number().int().optional().describe('Relationships only: of unverifiable, the planned links the build could have shown and does not, with nothing to show the code lacks them. Any may be a gap'),
  renamed: z.number().int().optional().describe('Planned changes read as part of a rename: the delete of the old id, or the links the rename moved'),
}).passthrough();

export const ChangesetVerificationSchema = z.object({
  plannedChangeset: z.object({ id: z.string(), name: z.string() }).describe('The plan'),
  asBuiltChangeset: z.object({ id: z.string(), name: z.string() }).describe('The changeset it was compared with'),
  planned: z.object({ label: z.string(), elements: z.number().int(), relationships: z.number().int() }),
  against: z.object({ label: z.string(), kind: z.enum(['changeset', 'base', 'snapshot'] as const) }),
  summary: z.object({ elements: VerificationCountsSchema, relationships: VerificationCountsSchema }),
  elements: z.object({
    matched: z.array(ElementMatchSchema).describe('Built as planned (match exact) or probably (match probable)'),
    divergent: z.array(ElementMatchSchema.extend({ fields: z.array(FieldDifferenceSchema) })),
    missing: z.array(z.object({
      planned: z.string(), layer: z.string(), type: z.string(), name: z.string(), op: PlannedOpSchema, reason: z.string(),
    }).passthrough()).describe('Planned, not found in the build'),
    unverifiable: z.array(z.object({
      planned: z.string(), layer: z.string(), type: z.string(), name: z.string(), op: PlannedOpSchema, reason: z.string(),
    }).passthrough()).describe('Planned, but extraction cannot see this kind of element: not checked'),
    unplanned: z.array(z.object({
      id: z.string(), layer: z.string(), type: z.string(), name: z.string(),
      change: z.enum(['added', 'updated', 'deleted', 'present'] as const),
    }).passthrough()).describe('Built, not in the plan'),
    deletionsNotDone: z.array(z.object({ planned: z.string(), built: z.string() }).passthrough()),
  }),
  relationships: z.object({
    matched: z.array(z.object({
      planned: VerifyRelationshipSchema, built: VerifyRelationshipSchema, op: z.enum(['add', 'delete'] as const),
      match: z.enum(['exact', 'probable'] as const), reason: z.string().optional(),
    }).passthrough()),
    divergent: z.array(z.object({
      planned: VerifyRelationshipSchema, built: VerifyRelationshipSchema, fields: z.array(FieldDifferenceSchema),
    }).passthrough()),
    missing: z.array(z.object({ planned: VerifyRelationshipSchema, reason: z.string() }).passthrough())
      .describe('Planned links the code lacks: an end is not in the build, or the code that would show the link was read and does not'),
    unverifiable: z.array(z.object({
      planned: VerifyRelationshipSchema, op: z.enum(['add', 'delete'] as const), reason: z.string(),
      notFoundInBuild: z.boolean().optional().describe('The build could have shown this link and does not, and nothing shows the code lacks it: it may be a gap, to read in the code'),
    }).passthrough()),
    unplanned: z.array(VerifyRelationshipSchema.extend({
      change: z.enum(['added', 'deleted', 'present'] as const),
    }).passthrough()),
    deletionsNotDone: z.array(z.object({ planned: VerifyRelationshipSchema, built: VerifyRelationshipSchema }).passthrough()),
    deletionsToCheck: z.array(z.object({ planned: VerifyRelationshipSchema, built: VerifyRelationshipSchema, reason: z.string() }).passthrough()).optional()
      .describe('Planned relationship deletes of links the built side still has: not "not done", to check in the files named'),
    testsToCheck: z.array(z.object({
      planned: VerifyRelationshipSchema, reason: z.string(),
      reading: z.enum(['refers', 'path', 'no-path', 'not-followed'] as const).optional().describe('How the test case reaches what it tests'),
      path: z.array(z.string()).optional().describe('The way there, as file#symbol, when helpers or calls lead to it'),
    }).passthrough()).optional().describe('Planned tests links the build does not show: not missing, to check in the test'),
  }),
  renames: z.array(z.object({
    from: z.string(), to: z.string(), links: z.array(z.object({}).passthrough()), reason: z.string(), stillInCode: z.array(z.string()).optional(),
  }).passthrough()).optional().describe("Planned renames of an element's id, each read as one change with the links it moved"),
  testsWithoutSketch: z.array(z.object({
    file: z.string(), new: z.array(z.string()), older: z.array(z.string()), atRunTime: z.array(z.string()).optional(),
  }).passthrough()).optional().describe('Test cases in changed test files that no test case sketch names, the ones the range added apart from older ones'),
  warning: z.string().optional().describe('Set when the comparison says little about the code'),
  notes: z.array(z.string()),
}).passthrough();

// Type inference from input schemas
export type AnnotationCreate = z.infer<typeof AnnotationCreateSchema>;
export type AnnotationUpdate = z.infer<typeof AnnotationUpdateSchema>;
export type AnnotationReplyCreate = z.infer<typeof AnnotationReplyCreateSchema>;
