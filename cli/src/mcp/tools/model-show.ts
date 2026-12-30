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
 *
 * Every answer is sized to fit the client, `DEFAULT_ANSWER_BYTES` (#2795). Several elements are paged
 * by size. An element too big for a page of its own has its relationship lists cut: a card or a
 * default `id` read lowers its per-predicate cap, and the rest (`detail: "full"`, a relationships
 * section, `maxConnections`) is paged, each cut naming its total and the call for what is left out.
 * With `id`, `limit` and `offset` page those lists. An element's own text (its description,
 * attributes, sources, accepted gaps) is never cut, so an element whose own text is past the budget
 * answers past it, with a page of its relationships.
 */

import { z } from "zod";
import { baseArgument, elementIdArgument, limitArgument, sectionsArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { acceptedGapsWithEvidence } from "../../core/accepted-gaps.js";
import type { Changeset } from "../../core/changeset.js";
import { ChangesetGraph } from "../../core/changeset-graph.js";
import type { Model } from "../../core/model.js";
import { DEFAULT_ANSWER_BYTES, listsPager, nextPageCall, nextPageHint, type Page } from "../../core/paging.js";
import { normalizeNodeType } from "../../generated/node-types.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { findElementLayer } from "../../utils/element-utils.js";
import { activeStagedChangeset } from "./changeset-shared.js";
import { baseRead } from "./model-view.js";
import { elementCard, graphConnections, CARD_CONNECTIONS, type CardConnection } from "./element-card.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { compactJson, detailField, jsonResult, loadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";

/** Elements per page of an ids read by default: compact cards, or whole elements with their relationships. */
export const SHOW_IDS_LIMITS = { compact: 25, full: 5, sections: 10 } as const;

/** The parts of an element `sections` can name. */
export const SHOW_SECTIONS = ["description", "attributes", "sources", "relationships", "acceptedGaps"] as const;

/** Relationships `id` read whole lists per predicate and direction by default; `detail: "full"` lists every one. */
export const ID_CONNECTIONS = 25;

/** The line width of the compact answers (cards and sections). */
const LINE_WIDTH = 400;

/** Past this many bytes of ids, the next page's call is "the same arguments and offset", not the ids again. */
const REPEATED_IDS_BYTES = 1500;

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
      `With ids: "compact" (default, up to ${SHOW_IDS_LIMITS.compact} a page) or "full" (up to ${SHOW_IDS_LIMITS.full}). ` +
        `With id: the element whole by default (up to ${ID_CONNECTIONS} relationships per predicate and direction, the rest counted), ` +
        '"full" for every relationship, "compact" for the card.'
    ),
  sections: sectionsArgument(
    SHOW_SECTIONS,
    "Only these parts of each element, in full: description (the whole description), attributes, sources (its source " +
      "locations), relationships (outgoing and incoming, as detail: full lists them), acceptedGaps. With id or ids, " +
      "instead of the card or the whole element: the way to read a description without its relationships. " +
      `Up to ${SHOW_IDS_LIMITS.sections} elements a page with ids.`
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
        "With id: the most relationships per direction, a page at a time (a compact card has no pages). A page size, not a cut-off: fewer come when " +
        "that many would not fit one answer (limitReduced), and page has the total and nextOffset."
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Skip this many elements (ids), or this many relationships in each direction (id): repeat the call with the " +
        "previous result's nextOffset."
    ),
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

/** How an element's relationships are asked for. */
interface Asked {
  /** The most relationships listed per predicate and direction. */
  cap?: number;
  /** The cap is the tool's default: an answer too big for its budget lowers it rather than paging. */
  lowerCap?: boolean;
  /** A page of the relationship lists the caller asked for (`id` only). */
  limit?: number;
  offset?: number;
  /** Whether a card names the call for the connections it only counts (a card read with `id`; `ids` says it once). */
  namesRest?: boolean;
  /** The call that reads this element's relationships: `model_show {…}`, from `offset` when given. */
  restCall(id: string, options?: { offset?: number; limit?: number; maxConnections?: number }): string;
}

/** Whether the answer keeps to its budget with `shown` as the element. */
type Fits = (shown: Record<string, unknown>) => boolean;

/** An element's answer: whole when it fits `fits`, else cut to fit. Without `fits`, as asked. */
type Shown = (fits?: Fits) => Record<string, unknown>;

/** The largest n from `min` to `max` that `fits`, or `min` when none does; `fits` holds up to some n and not past it. */
function largestFitting(min: number, max: number, fits: (n: number) => boolean): number {
  if (max <= min) return min;
  if (fits(max)) return max;
  let low = min;
  let high = max - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** The relationships section: both directions, capped at `max` per predicate, with how many were left out. */
function relationshipsOf(read: ReadElement, asked: Asked, max?: number) {
  const out = capRelationshipRows(read.outgoing, "out", max);
  const into = capRelationshipRows(read.incoming, "in", max);
  const notListed = { ...out.notListed, ...into.notListed };
  const left = Object.values(notListed).reduce((sum, n) => sum + n, 0);
  const lowered = asked.cap !== undefined && max !== undefined && max < asked.cap;
  return {
    outgoing: out.rows,
    incoming: into.rows,
    ...(left > 0
      ? {
          notListed,
          total: { outgoing: read.outgoing.length, incoming: read.incoming.length },
          message:
            `${left} relationships are not listed (maxConnections ${max} per predicate and direction` +
            `${lowered ? `, lowered from ${asked.cap} to fit the answer` : ""}): sections: ["relationships"] with ` +
            `maxConnections raised, or detail: "full", lists more. ${asked.restCall(read.element.path || read.element.id)} ` +
            "lists every one, a page at a time when they are long.",
        }
      : {}),
  };
}

/**
 * The relationships of an element a page at a time: at most `perList` of each direction from
 * `asked.offset`, the ones a changeset stages first, with each list's true length and the call for
 * the next page. A cap the caller gave still applies, and what it leaves out is counted.
 */
function relationshipPage(read: ReadElement, asked: Asked, perList: number) {
  // A cap no list reaches keeps every row, the staged ones first, so every page reads one order.
  const cap = asked.cap ?? Number.MAX_SAFE_INTEGER;
  const out = capRelationshipRows(read.outgoing, "out", cap);
  const into = capRelationshipRows(read.incoming, "in", cap);
  const notListed = { ...out.notListed, ...into.notListed };
  const left = Object.values(notListed).reduce((sum, n) => sum + n, 0);
  const pager = listsPager({ limit: perList, offset: asked.offset }, perList);
  const outgoing = pager.cut("outgoing", out.rows);
  const incoming = pager.cut("incoming", into.rows);
  const page = pager.page();
  const { totals } = page;
  const id = read.element.path || read.element.id;
  return {
    outgoing,
    incoming,
    // What a cap leaves out is on no page: it has its own call, without the cap.
    ...(left > 0
      ? {
          notListed,
          total: { outgoing: read.outgoing.length, incoming: read.incoming.length },
          message:
            `${left} relationships are past maxConnections ${asked.cap} per predicate and direction, on no page: ` +
            `${asked.restCall(id)} lists every one, a page at a time when they are long.`,
        }
      : {}),
    page,
    ...(page.nextOffset !== undefined
      ? {
          more:
            `${outgoing.length + incoming.length} of ${totals.outgoing + totals.incoming} relationships listed ` +
            `(${totals.outgoing} outgoing, ${totals.incoming} incoming, from offset ${page.offset}); next page: ` +
            `${asked.restCall(id, { offset: page.nextOffset, limit: asked.limit, maxConnections: asked.cap })}.`,
        }
      : {}),
  };
}

/** An element whose answer holds its relationships: `body` puts them in it. */
function withRelationships(read: ReadElement, asked: Asked, body: (relationships: unknown) => Record<string, unknown>): Shown {
  return (fits) => {
    // An element whose own text is past the budget: listing none of its relationships would not help.
    const oversized = !!fits && !fits(body({ outgoing: [], incoming: [] }));
    if (asked.limit === undefined && asked.offset === undefined) {
      const whole = body(relationshipsOf(read, asked, asked.cap));
      if (!fits || fits(whole)) return whole;
      if (asked.lowerCap && asked.cap !== undefined) {
        const lowered = (max: number) => body(relationshipsOf(read, asked, max));
        if (oversized) return whole;
        return lowered(fits(lowered(0)) ? largestFitting(0, asked.cap - 1, (max) => fits(lowered(max))) : 0);
      }
    }
    const longest = Math.max(read.outgoing.length, read.incoming.length) - (asked.offset ?? 0);
    const wanted = Math.min(asked.limit ?? longest, longest);
    const paged = (perList: number) => {
      const relationships = relationshipPage(read, asked, perList);
      // With no next page the lists are whole, whatever the limit (a maxConnections keeps them shorter).
      const reduced = asked.limit !== undefined && perList < wanted && relationships.page.nextOffset !== undefined;
      return {
        ...body(relationships),
        ...(reduced
          ? {
              limitAsked: asked.limit,
              limitReduced:
                (oversized
                  ? `This element's own text is past ${Math.round(DEFAULT_ANSWER_BYTES / 1024)} KB, `
                  : `limit ${asked.limit} would have made this answer larger than ${Math.round(DEFAULT_ANSWER_BYTES / 1024)} KB, `) +
                `so each direction holds at most ${perList}, not ${asked.limit}; relationships.more names the next page.`,
            }
          : {}),
      };
    };
    // At least one a direction, so reading on always moves on. Next to an element past the budget by
    // itself, as many as a default read lists.
    if (!fits) return paged(Math.max(wanted, 1));
    if (oversized) return paged(Math.max(Math.min(wanted, ID_CONNECTIONS), 1));
    return paged(largestFitting(1, wanted, (perList) => fits(paged(perList))));
  };
}

/** One element whole, as `id` returns it. */
async function showOne(view: ShowView, id: string, asked: Asked): Promise<Shown | undefined> {
  const read = await readElement(view, id);
  if (!read) return undefined;
  return withRelationships(read, asked, (relationships) => ({
    layer: read.layerName,
    element: read.element.toJSON(),
    ...(read.changeset ? { changeset: read.changeset } : {}),
    relationships,
    // Connections decided against, next to the ones it has; contradictedBy marks one it has anyway.
    ...(read.acceptedGaps.length > 0 ? { acceptedGaps: read.acceptedGaps } : {}),
  }));
}

/** One element as the parts `sections` names, each whole, with its id, name and changeset standing. */
async function showSections(
  view: ShowView,
  id: string,
  sections: readonly (typeof SHOW_SECTIONS)[number][],
  asked: Asked
): Promise<Shown | undefined> {
  const read = await readElement(view, id);
  if (!read) return undefined;
  const json = read.element.toJSON();
  const wanted = new Set(sections);
  const body = (relationships?: unknown) => ({
    id: read.element.path || read.element.id,
    name: read.element.name,
    layer: read.layerName,
    ...(read.changeset ? { status: read.changeset.elementStatus } : {}),
    ...(wanted.has("description") ? { description: json.description ?? null } : {}),
    ...(wanted.has("attributes") ? { attributes: json.attributes ?? {} } : {}),
    ...(wanted.has("sources") ? { sources: json.source_reference ?? null } : {}),
    ...(relationships !== undefined ? { relationships } : {}),
    ...(wanted.has("acceptedGaps") ? { acceptedGaps: read.acceptedGaps } : {}),
  });
  if (!wanted.has("relationships")) return () => body();
  return withRelationships(read, asked, body);
}

/** One element as a card: its connections as the view has them, staged ones marked. */
async function cardOf(view: ShowView, id: string, asked: Asked): Promise<Shown | undefined> {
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
  const card = (maxConnections: number) => ({
    ...elementCard({ id: elementId, name: element.name, description: element.description }, connections, {
      status,
      maxConnections,
    }),
  });
  const cap = asked.cap ?? CARD_CONNECTIONS;
  return (fits) => {
    const whole = card(cap);
    const listed = (answer: ReturnType<typeof card>) =>
      asked.namesRest && answer.connectionCounts
        ? {
            ...answer,
            message: `connectionCounts counts the connections not listed; ${asked.restCall(elementId)} lists every relationship.`,
          }
        : answer;
    if (!fits || fits(listed(whole))) return listed(whole);
    // A card has no pages: it lists fewer and counts the rest.
    const lowered = (max: number) => ({
      ...card(max),
      message: `maxConnections lowered from ${cap} to ${max} to fit the answer; ${asked.restCall(elementId)} lists every relationship.`,
    });
    return lowered(largestFitting(0, cap - 1, (max) => fits(lowered(max))));
  };
}

/** The bytes of an answer as it is sent. */
function answerBytes(answer: unknown, compact: boolean): number {
  return Buffer.byteLength(compact ? compactJson(answer, LINE_WIDTH) : JSON.stringify(answer, null, 2), "utf-8");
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
    const restCall: Asked["restCall"] = (id, options = {}) => {
      const call = {
        id,
        sections: ["relationships"],
        limit: options.limit,
        maxConnections: options.maxConnections,
        base: args.base,
        rootPath: args.rootPath,
      };
      if (options.offset !== undefined) return nextPageCall("model_show", call, options.offset);
      return `model_show ${JSON.stringify(call)}`;
    };
    if (args.id !== undefined) {
      const card = !sections && args.detail === "compact";
      // Whole: every relationship with detail "full" or a maxConnections, else up to ID_CONNECTIONS per predicate and direction.
      const byDefault = !sections && args.detail !== "full" && args.maxConnections === undefined;
      const paging = args.limit !== undefined || args.offset !== undefined;
      const asked: Asked = {
        cap: byDefault && !paging && !card ? ID_CONNECTIONS : args.maxConnections,
        lowerCap: byDefault && !paging,
        limit: args.limit,
        offset: args.offset,
        namesRest: card,
        restCall,
      };
      const shown = sections
        ? await showSections(view, args.id, sections, asked)
        : card
          ? await cardOf(view, args.id, asked)
          : await showOne(view, args.id, asked);
      if (!shown) throw new CLIError(`Element ${args.id} not found`, ErrorCategory.NOT_FOUND, NOT_FOUND_HINTS);
      const answer = (element: Record<string, unknown>) => ({ ...viewed, ...element });
      const fitted = shown((element) => answerBytes(answer(element), card) <= DEFAULT_ANSWER_BYTES);
      return jsonResult(answer(fitted), card ? { compact: true, lineWidth: LINE_WIDTH } : undefined);
    }

    const detail = args.detail ?? "compact";
    const card = !sections && detail === "compact";
    const compact = card || !!sections;
    const ids = [...new Set(args.ids)];
    const offset = Math.min(args.offset ?? 0, ids.length);
    const limit = args.limit ?? (sections ? SHOW_IDS_LIMITS.sections : SHOW_IDS_LIMITS[detail]);
    const wanted = ids.slice(offset, offset + limit);
    const idsRepeatable = Buffer.byteLength(JSON.stringify(ids), "utf-8") <= REPEATED_IDS_BYTES;

    /** The answer for the first `returned` ids of the page. */
    const answerOf = (elements: unknown[], notFound: string[], returned: number) => {
      const end = offset + returned;
      const page: Page = { total: ids.length, returned, offset, ...(end < ids.length ? { nextOffset: end } : {}) };
      const notes: string[] = [];
      const next = nextPageHint("model_show", "ids", page, idsRepeatable ? { ...args } : undefined);
      if (next) notes.push(next);
      if (notFound.length > 0) notes.push(`Not in the model: ${notFound.join(", ")} (model_search finds similar elements).`);
      if (sections) {
        notes.push(`Only the parts named in sections: ${sections.join(", ")}.`);
      } else if (card) {
        notes.push(
          'A card per element: connectionCounts counts the connections not listed. detail: "full" gives each element ' +
            'whole with every relationship; sections: ["description"] gives its whole description alone.'
        );
      }
      const short = returned < wanted.length;
      return {
        detail: sections ? "sections" : detail,
        ...viewed,
        ...(view.active ? { changeset: { id: view.active.id, name: view.active.name } } : {}),
        elements,
        ...(notFound.length > 0 ? { notFound } : {}),
        page,
        ...(short && args.limit !== undefined
          ? {
              limitAsked: args.limit,
              limitReduced:
                `limit ${args.limit} would have made this answer larger than ${Math.round(DEFAULT_ANSWER_BYTES / 1024)} KB, so it holds ` +
                `${returned} ids, not ${args.limit}; more names the next page.`,
            }
          : {}),
        more: notes.join(" "),
      };
    };

    const elements: unknown[] = [];
    const notFound: string[] = [];
    let returned = 0;
    for (const id of wanted) {
      const asked: Asked = { cap: args.maxConnections, restCall };
      const shown = sections
        ? await showSections(view, id, sections, asked)
        : card
          ? await cardOf(view, id, asked)
          : await showOne(view, id, asked);
      if (!shown) {
        // Unknown ids are listed back, so they take room too.
        if (returned > 0 && answerBytes(answerOf(elements, [...notFound, id], returned + 1), compact) > DEFAULT_ANSWER_BYTES) break;
        notFound.push(id);
        returned++;
        continue;
      }
      const fits: Fits = (element) =>
        answerBytes(answerOf([...elements, element], notFound, returned + 1), compact) <= DEFAULT_ANSWER_BYTES;
      let element = shown();
      if (!fits(element)) {
        // The next element starts the next page; only one too big for a page of its own is cut.
        if (returned > 0) break;
        element = shown(fits);
      }
      elements.push(element);
      returned++;
    }
    return jsonResult(answerOf(elements, notFound, returned), { compact, lineWidth: LINE_WIDTH });
  });
}

export const modelShowTool: McpToolDefinition<typeof inputSchema> = {
  name: "model_show",
  description:
    "Show an element's details, attributes, and relationships (id: the whole element, up to 25 relationships per " +
    "predicate and direction with the rest counted; detail: \"full\" every one, paged when long; maxConnections caps them at any detail). " +
    "sections: [...] returns only the parts named (description, attributes, sources, relationships, acceptedGaps), " +
    "the way to read a whole description without the relationships. Inside an active changeset the " +
    "relationships include staged ones, each with a status (added, deleted, unchanged). acceptedGaps lists the " +
    "connections it decided against (gap_accept), each with its reason; contradictedBy marks one it has anyway. " +
    "ids: [...] reads several elements in one call, a compact card each (name, first sentence of the description, " +
    'change status, connections as lines), or with detail: "full" each whole; paged (limit, offset) with the true ' +
    "count, and ids not in the model listed in notFound. An answer is sized to fit: fewer ids a page, and long " +
    "relationship lists cut with their totals and the call for the rest.",
  inputSchema,
  writes: () => false,
  handler: modelShowHandler,
};
