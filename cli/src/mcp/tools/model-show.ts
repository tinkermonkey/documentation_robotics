/**
 * model_show — show an element with its relationships. Mirrors `dr show`.
 *
 * `id` reads one element whole (or, with `detail: "compact"`, as the card `ids` gives). `ids` reads several in one call (#1395): a compact card each
 * (`elementCard`: name, the first sentence of its description, its change status and its
 * connections as lines), or with `detail: "full"` each as `id` returns it, a page at a time with the
 * true count. Ids not in the model are listed apart, never dropped.
 *
 * What an element's answer holds is the caller's to size (#2320, #2332): `sections` names the parts
 * wanted (the whole description without the relationship bulk, the attributes, the sources, the
 * relationships, the accepted gaps), and `maxConnections` caps the relationships listed per predicate
 * and direction at every detail level, with the rest counted per `predicate → layer`. `id` read whole
 * lists up to `ID_CONNECTIONS` per predicate and direction unless `detail: "full"` asks for every one.
 */

import { z } from "zod";
import { baseArgument, elementIdArgument, limitArgument, sectionsArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { acceptedGapsWithEvidence } from "../../core/accepted-gaps.js";
import type { Changeset } from "../../core/changeset.js";
import { ChangesetGraph } from "../../core/changeset-graph.js";
import type { Model } from "../../core/model.js";
import { nextPageHint, pageOf } from "../../core/paging.js";
import { normalizeNodeType } from "../../generated/node-types.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { findElementLayer } from "../../utils/element-utils.js";
import { activeStagedChangeset } from "./changeset-shared.js";
import { baseRead } from "./model-view.js";
import { elementCard, graphConnections, CARD_CONNECTIONS, type CardConnection } from "./element-card.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { detailField, jsonResult, loadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";

/** Elements per page of an ids read by default: compact cards, or whole elements with their relationships. */
export const SHOW_IDS_LIMITS = { compact: 25, full: 5, sections: 10 } as const;

/** The parts of an element `sections` can name. */
export const SHOW_SECTIONS = ["description", "attributes", "sources", "relationships", "acceptedGaps"] as const;

/** Relationships `id` read whole lists per predicate and direction by default; `detail: "full"` lists every one. */
export const ID_CONNECTIONS = 25;

const inputSchema = {
  id: elementIdArgument("Element ID or path (e.g. 'api.operation.create-order'). Use id or ids. Read whole by default; " +
        'detail: "compact" gives the card ids gives (counts per predicate, a few connections listed).'),
  ids: z
    .array(z.string())
    .min(1)
    .optional()
    .describe(
      "Several element ids or paths, read in one call: a compact card each (name, first sentence of the " +
        "description, change status, connections as `predicate → id` lines, a few per predicate and the rest " +
        'counted), or with detail: "full" each as id returns it. Ids not in the model are listed in notFound.'
    ),
  detail: detailField()
    .describe(
      `With ids: "compact" (default, ${SHOW_IDS_LIMITS.compact} a page) or "full" (${SHOW_IDS_LIMITS.full} a page). ` +
        `With id: the element whole by default (up to ${ID_CONNECTIONS} relationships per predicate and direction, the rest counted), ` +
        '"full" for every relationship, "compact" for the card.'
    ),
  sections: sectionsArgument(
    SHOW_SECTIONS,
    "Only these parts of each element, in full: description (the whole description), attributes, sources (its source " +
      "locations), relationships (outgoing and incoming, as detail: full lists them), acceptedGaps. With id or ids, " +
      "instead of the card or the whole element: the way to read a description without its relationships. " +
      `${SHOW_IDS_LIMITS.sections} elements a page with ids.`
  ),
  maxConnections: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Relationships listed per predicate and direction, at every detail level and in the relationships section: the " +
        `rest are counted per predicate and layer, never dropped (default ${CARD_CONNECTIONS} on a card, ${ID_CONNECTIONS} with id ` +
        "read whole, none with detail: full or a relationships section)."
    ),
  limit: limitArgument(
      `With ids: the most elements in one call (default ${SHOW_IDS_LIMITS.compact} compact, ${SHOW_IDS_LIMITS.full} full). ` +
        "A page size, not a cut-off: page.total is the true count and page.nextOffset the next page."
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("With ids: skip this many: repeat the call with the previous result's page.nextOffset."),
  base: baseArgument(
    "Read the element as the committed model has it, ignoring the active changeset: no staged changes, no change status, " +
      "and an element the changeset deletes is still there (a view line says so)."
  ),
  rootPath: rootPathSchema,
};

export type ModelShowArgs = z.infer<z.ZodObject<typeof inputSchema>>;

const NOT_FOUND_HINTS = ['Use "model_search" to find similar elements', 'Use "model_list" to list all elements in a layer'];

/** The model as model_show reads it: the active changeset's projection when one is active. */
interface ShowView {
  model: Model;
  active: Changeset | null;
  graph?: ChangesetGraph;
}

async function showView(model: Model, base?: boolean): Promise<ShowView> {
  // With base the model is the committed one and no changeset is read onto it.
  const active = base ? null : await activeStagedChangeset(new StagingAreaManager(model.rootPath, model));
  return { model, active, ...(active ? { graph: await ChangesetGraph.build(model, active) } : {}) };
}

/** The element at `id` in the view, or undefined when the model has none. */
async function findElement(view: ShowView, id: string) {
  const layerName = await findElementLayer(view.model, id);
  if (!layerName) return undefined;
  const layer = await view.model.getLayer(layerName);
  const element = layer?.getElement(id);
  return layer && element ? { layerName, element } : undefined;
}

/** A relationship as listed on an element: either end, its predicate and, in a changeset read, its standing. */
interface RelationshipRow {
  source: string;
  predicate: string;
  target: string;
  status?: string;
  [key: string]: unknown;
}

/** An element as the view has it: the element, its relationships in both directions and what it decided against. */
interface ReadElement {
  layerName: string;
  element: NonNullable<Awaited<ReturnType<typeof findElement>>>["element"];
  changeset?: { id: string; name: string; elementStatus: string };
  outgoing: RelationshipRow[];
  incoming: RelationshipRow[];
  acceptedGaps: ReturnType<typeof acceptedGapsWithEvidence>;
}

/** The element and its relationships, read from the changeset's projection when one is active. */
async function readElement(view: ShowView, id: string): Promise<ReadElement | undefined> {
  const found = await findElement(view, id);
  if (!found) return undefined;
  const { layerName, element } = found;
  const elementId = element.path || element.id;

  // Inside an active changeset, show the element's relationships as the changeset leaves them:
  // staged additions included, staged removals marked, each with its change status.
  if (view.active && view.graph) {
    const graph = view.graph;
    const graphElement = graph.getElement(elementId);
    const neighbors = graph.neighbors(elementId, { includeDeleted: true });
    const row = (n: (typeof neighbors)[number]): RelationshipRow => {
      const rel = n.relationship;
      return {
        source: rel.source,
        predicate: rel.predicate,
        target: rel.target,
        layer: rel.layer,
        ...(rel.targetLayer ? { targetLayer: rel.targetLayer } : {}),
        ...(rel.properties ? { properties: rel.properties } : {}),
        status: rel.status,
      };
    };
    const acceptedGaps = acceptedGapsWithEvidence(
      element.acceptedGaps(),
      neighbors
        .filter((n) => n.relationship.status !== "deleted")
        .flatMap((n) => {
          const other = graph.getElement(n.other);
          if (!other || other.status === "deleted") return [];
          return [{ ...n.relationship, direction: n.direction, otherType: `${other.layer}.${normalizeNodeType(other.layer, other.type)}` }];
        })
    );
    return {
      layerName,
      element,
      changeset: { id: view.active.id, name: view.active.name, elementStatus: graphElement?.status ?? "unchanged" },
      outgoing: neighbors.filter((n) => n.direction === "out").map(row),
      incoming: neighbors.filter((n) => n.direction === "in").map(row),
      acceptedGaps,
    };
  }

  const { outgoing, incoming } = view.model.relationships.getForElement(elementId);
  const typeOf = (other: string) => {
    const [layer, type] = other.split(".");
    return type ? `${layer}.${normalizeNodeType(layer, type)}` : other;
  };
  const acceptedGaps = acceptedGapsWithEvidence(element.acceptedGaps(), [
    ...outgoing.map((r) => ({ ...r, direction: "out" as const, otherType: typeOf(r.target) })),
    ...incoming.map((r) => ({ ...r, direction: "in" as const, otherType: typeOf(r.source) })),
  ]);
  return { layerName, element, outgoing: outgoing as unknown as RelationshipRow[], incoming: incoming as unknown as RelationshipRow[], acceptedGaps };
}

const STAGED = new Set(["added", "deleted"]);

/**
 * The relationships of one direction with at most `max` per predicate listed (the ones a changeset
 * stages first), and the rest counted per `predicate → layer` (`←` for incoming), so the rows and the
 * counts together are all of them (#2332). Without `max`, every row.
 */
export function capRelationshipRows(
  rows: readonly RelationshipRow[],
  direction: "out" | "in",
  max?: number
): { rows: RelationshipRow[]; notListed: Record<string, number> } {
  if (max === undefined) return { rows: [...rows], notListed: {} };
  const ordered = [...rows.filter((r) => r.status && STAGED.has(r.status)), ...rows.filter((r) => !r.status || !STAGED.has(r.status))];
  const arrow = direction === "out" ? "→" : "←";
  const listed = new Map<string, number>();
  const kept: RelationshipRow[] = [];
  const notListed: Record<string, number> = {};
  for (const r of ordered) {
    const seen = listed.get(r.predicate) ?? 0;
    if (seen < max) {
      kept.push(r);
      listed.set(r.predicate, seen + 1);
    } else {
      const key = `${r.predicate} ${arrow} ${(direction === "out" ? r.target : r.source).split(".")[0]}`;
      notListed[key] = (notListed[key] ?? 0) + 1;
    }
  }
  return { rows: kept, notListed };
}

/** The relationships section: both directions, capped at `max` per predicate, with how many were left out. */
function relationshipsOf(read: ReadElement, max?: number) {
  const out = capRelationshipRows(read.outgoing, "out", max);
  const into = capRelationshipRows(read.incoming, "in", max);
  const notListed = { ...out.notListed, ...into.notListed };
  const left = Object.values(notListed).reduce((sum, n) => sum + n, 0);
  return {
    outgoing: out.rows,
    incoming: into.rows,
    ...(left > 0
      ? {
          notListed,
          total: { outgoing: read.outgoing.length, incoming: read.incoming.length },
          message: `${left} relationships are not listed (maxConnections ${max} per predicate and direction): sections: ["relationships"] with maxConnections raised, or detail: "full", lists more.`,
        }
      : {}),
  };
}

/** One element whole, as `id` returns it; `maxConnections` caps the relationships listed per predicate and direction. */
async function showOne(view: ShowView, id: string, maxConnections?: number): Promise<Record<string, unknown> | undefined> {
  const read = await readElement(view, id);
  if (!read) return undefined;
  return {
    layer: read.layerName,
    element: read.element.toJSON(),
    ...(read.changeset ? { changeset: read.changeset } : {}),
    relationships: relationshipsOf(read, maxConnections),
    // Connections decided against, next to the ones it has; contradictedBy marks one it has anyway.
    ...(read.acceptedGaps.length > 0 ? { acceptedGaps: read.acceptedGaps } : {}),
  };
}

/** One element as the parts `sections` names, each whole, with its id, name and changeset standing. */
async function showSections(
  view: ShowView,
  id: string,
  sections: readonly (typeof SHOW_SECTIONS)[number][],
  maxConnections?: number
): Promise<Record<string, unknown> | undefined> {
  const read = await readElement(view, id);
  if (!read) return undefined;
  const json = read.element.toJSON();
  const wanted = new Set(sections);
  return {
    id: read.element.path || read.element.id,
    name: read.element.name,
    layer: read.layerName,
    ...(read.changeset ? { status: read.changeset.elementStatus } : {}),
    ...(wanted.has("description") ? { description: json.description ?? null } : {}),
    ...(wanted.has("attributes") ? { attributes: json.attributes ?? {} } : {}),
    ...(wanted.has("sources") ? { sources: json.source_reference ?? null } : {}),
    ...(wanted.has("relationships") ? { relationships: relationshipsOf(read, maxConnections) } : {}),
    ...(wanted.has("acceptedGaps") ? { acceptedGaps: read.acceptedGaps } : {}),
  };
}

/** One element as a card: its connections as the view has them, staged ones marked. */
async function cardOf(view: ShowView, id: string, maxConnections?: number) {
  const found = await findElement(view, id);
  if (!found) return undefined;
  const { element } = found;
  const elementId = element.path || element.id;
  let connections: CardConnection[];
  let status: string | undefined;
  if (view.graph) {
    status = view.graph.getElement(elementId)?.status ?? "unchanged";
    connections = graphConnections(view.graph, elementId);
  } else {
    const { outgoing, incoming } = view.model.relationships.getForElement(elementId);
    connections = [
      ...outgoing.map((r) => ({ direction: "out" as const, predicate: r.predicate, other: r.target })),
      ...incoming.map((r) => ({ direction: "in" as const, predicate: r.predicate, other: r.source })),
    ];
  }
  return elementCard({ id: elementId, name: element.name, description: element.description }, connections, {
    status,
    maxConnections,
  });
}

export async function modelShowHandler(args: ModelShowArgs): Promise<CallToolResult> {
  return runTool(async () => {
    if ((args.id === undefined) === (args.ids === undefined)) {
      throw new CLIError("Pass id for one element or ids for several, not both and not neither", ErrorCategory.USER, [
        'model_show with id: "<layer.type.name>" reads one element whole',
        "model_show with ids: [...] reads several, a compact card each",
      ]);
    }
    const { model, view: baseView } = baseRead(await loadModel(args.rootPath), args.base);
    const view = await showView(model, args.base);
    const viewed = baseView ? { view: baseView } : {};

    const sections = args.sections?.length ? [...new Set(args.sections)] : undefined;

    if (args.id !== undefined) {
      if (sections) {
        const shown = await showSections(view, args.id, sections, args.maxConnections);
        if (!shown) throw new CLIError(`Element ${args.id} not found`, ErrorCategory.NOT_FOUND, NOT_FOUND_HINTS);
        return jsonResult({ ...viewed, ...shown });
      }
      // One element as the card the ids form gives (#1784); without detail: "compact" it is read whole.
      if (args.detail === "compact") {
        const card = await cardOf(view, args.id, args.maxConnections);
        if (!card) throw new CLIError(`Element ${args.id} not found`, ErrorCategory.NOT_FOUND, NOT_FOUND_HINTS);
        return jsonResult({ ...viewed, ...card }, { compact: true, lineWidth: 400 });
      }
      // Whole: every relationship with detail "full" or a maxConnections, else up to ID_CONNECTIONS per predicate and direction.
      const shown = await showOne(view, args.id, args.maxConnections ?? (args.detail === "full" ? undefined : ID_CONNECTIONS));
      if (!shown) throw new CLIError(`Element ${args.id} not found`, ErrorCategory.NOT_FOUND, NOT_FOUND_HINTS);
      return jsonResult({ ...viewed, ...shown });
    }

    const detail = args.detail ?? "compact";
    const ids = [...new Set(args.ids)];
    const { items, page } = pageOf(ids, { limit: args.limit, offset: args.offset }, sections ? SHOW_IDS_LIMITS.sections : SHOW_IDS_LIMITS[detail]);
    const elements: unknown[] = [];
    const notFound: string[] = [];
    for (const id of items) {
      const shown = sections
        ? await showSections(view, id, sections, args.maxConnections)
        : detail === "full"
          ? await showOne(view, id, args.maxConnections)
          : await cardOf(view, id, args.maxConnections);
      if (shown) elements.push(shown);
      else notFound.push(id);
    }

    const notes: string[] = [];
    const next = nextPageHint("model_show", "ids", page, { ...args });
    if (next) notes.push(next);
    if (notFound.length > 0) notes.push(`Not in the model: ${notFound.join(", ")} (model_search finds similar elements).`);
    if (sections) {
      notes.push(`Only the parts named in sections: ${sections.join(", ")}.`);
    } else if (detail === "compact") {
      notes.push(
        'A card per element: connectionCounts counts the connections not listed. detail: "full" (or id) gives the ' +
          'element whole with every relationship; sections: ["description"] gives its whole description alone.'
      );
    }
    return jsonResult(
      {
        detail: sections ? "sections" : detail,
        ...viewed,
        ...(view.active ? { changeset: { id: view.active.id, name: view.active.name } } : {}),
        elements,
        ...(notFound.length > 0 ? { notFound } : {}),
        page,
        more: notes.join(" "),
      },
      { compact: detail === "compact" || !!sections, lineWidth: 400 }
    );
  });
}

export const modelShowTool: McpToolDefinition<typeof inputSchema> = {
  name: "model_show",
  description:
    "Show an element's details, attributes, and relationships (id: the whole element, up to 25 relationships per " +
    "predicate and direction with the rest counted; detail: \"full\" every one; maxConnections caps them at any detail). " +
    "sections: [...] returns only the parts named (description, attributes, sources, relationships, acceptedGaps), " +
    "the way to read a whole description without the relationships. Inside an active changeset the " +
    "relationships include staged ones, each with a status (added, deleted, unchanged). acceptedGaps lists the " +
    "connections it decided against (gap_accept), each with its reason; contradictedBy marks one it has anyway. " +
    "ids: [...] reads several elements in one call, a compact card each (name, first sentence of the description, " +
    'change status, connections as lines), or with detail: "full" each whole; paged (limit, offset) with the true ' +
    "count, and ids not in the model listed in notFound.",
  inputSchema,
  writes: () => false,
  handler: modelShowHandler,
};
