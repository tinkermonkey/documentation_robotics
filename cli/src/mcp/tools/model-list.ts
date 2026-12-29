/**
 * model_list — list elements in the architecture model, optionally scoped to
 * a single layer and/or element type. Mirrors `dr list`.
 *
 * Sized to fit one tool result by default (#1187): a compact entry per element (its id, name and
 * the start of its description) when the listing has `LIST_COMPACT_LIMIT` elements or fewer, and
 * counts by layer and type when it has more, so the default never grows with the model.
 * A compact page is sized by bytes (#2543): as many entries as keep the answer within 15 KB for
 * `detail: "compact"` (40 KB for the default's listing), at least one, with the exact call for the
 * next page; an explicit `limit` is taken as given. `detail: "full"` returns every element whole,
 * as `Element.toJSON()` writes it, 30 a page.
 *
 * `orphans: true` keeps only the elements with no relationship and no cross-layer reference, in
 * the same forms, so the orphans of a layer or type can be read without the rest.
 */

import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Element } from "../../core/element.js";
import { CANONICAL_LAYER_NAMES } from "../../core/layers.js";
import { baseArgument } from "../argument-vocabulary.js";
import { detailField, jsonResult, layerElements, loadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";
import { baseRead, modelView, orphanIds } from "./model-view.js";
import { COMPACT_ANSWER_BYTES, DEFAULT_ANSWER_BYTES, nextPageHint, pageOf, pageWithinBytes, pagingFields } from "../../core/paging.js";

const inputSchema = {
  layer: z
    .string()
    .optional()
    .describe("Canonical layer name to list (e.g. 'api', 'data-model'). Omit to list across all layers."),
  type: z.string().optional().describe("Restrict results to a single element type."),
  orphans: z
    .boolean()
    .optional()
    .describe(
      "List only orphaned elements: those with no relationship and no cross-layer reference, in either direction. " +
        "Combines with layer, type and detail."
    ),
  detail: detailField({ extra: ["summary"] }).describe(
    "Omit for the default: compact (a page of at most 40 KB) when 150 elements or fewer match, summary when more do. " +
      "summary: element counts by layer and type, no elements. compact: one entry per element with its id " +
      "(layer.type.name), name and the first sentence of its description (160 characters at most), as many a page as keep the " +
      "answer within 15 KB (limit takes any number). " +
      "full: every element whole (description, attributes, source reference, metadata), about 1 KB each, 30 a " +
      "page. A listing longer than a page says so and gives nextOffset."
  ),
  ...pagingFields("elements of a compact or full listing", "as many as fit 15 KB compact (40 KB in the default listing), 30 full"),
  base: baseArgument(
    "List the committed model only, ignoring the active changeset: an element it adds is not listed and one it deletes still is " +
      "(a view line says so)."
  ),
  rootPath: rootPathSchema,
};

export type ModelListArgs = z.infer<z.ZodObject<typeof inputSchema>>;

/**
 * The most elements the default lists one by one. A listing of more is summarized as counts unless
 * the caller asks for `compact` or `full`. A threshold, not a page: a compact page holds as many
 * entries as fit its byte budget (compactPageBudget).
 */
export const LIST_COMPACT_LIMIT = 150;

/**
 * What a compact page may weigh, entries and the answer around them: the 15 KB compact budget for
 * `detail: "compact"`, the default answer's 40 KB for the default's one-by-one listing.
 */
function compactPageBudget(requested: ModelListArgs["detail"]): number {
  return requested === "compact" ? COMPACT_ANSWER_BYTES : DEFAULT_ANSWER_BYTES;
}

/** What the answer around a page's entries weighs at most: the page, the more line, each layer's header. */
const LISTING_ENVELOPE_BYTES = 1536;

/** An entry's weight on the page: its line, its indentation and its comma. */
function listedBytes(entry: CompactElement): number {
  return Buffer.byteLength(JSON.stringify(entry), "utf-8") + 12;
}

/** The default page of a full listing: about 35 KB of whole elements. */
export const LIST_FULL_LIMIT = 30;

/** A compact entry's description is at most this long, the `…` that marks a cut included. */
export const LIST_DESCRIPTION_LIMIT = 160;

/**
 * How long a line of the compact listing may be: an entry with a long id and name and a
 * description at the limit fits, so each element takes one line (a layer of one or two short
 * entries fits on a line whole).
 */
const LISTING_LINE_WIDTH = 400;

/** A full stop that ends an abbreviation or a list number (`1.`), not a sentence. */
const NOT_A_SENTENCE_END = /(?:\b(?:e\.g|i\.e|vs|cf)|(?:^|\s)\d+)\.$/i;

/**
 * A description for the compact listing: its first sentence, on one line. A longer first sentence
 * is cut at a word boundary. Whatever was left out is marked with `…`, and the result is never
 * longer than `limit`.
 */
export function shortDescription(text: string | undefined, limit = LIST_DESCRIPTION_LIMIT): string | undefined {
  const whole = (text ?? "").trim().replace(/\s+/g, " ");
  if (!whole) return undefined;
  // The first paragraph, then its first sentence.
  const paragraph = (text ?? "").trim().split(/\n\s*\n/)[0].replace(/\s+/g, " ").trim();
  let sentence = paragraph;
  const end = /[.!?](?=\s)/g;
  for (let match = end.exec(paragraph); match; match = end.exec(paragraph)) {
    const candidate = paragraph.slice(0, match.index + 1);
    if (NOT_A_SENTENCE_END.test(candidate)) continue;
    sentence = candidate;
    break;
  }
  const short = sentence.length < whole.length ? `${sentence} …` : sentence;
  if (short.length <= limit) return short;
  const head = sentence.slice(0, limit - 1);
  const space = head.lastIndexOf(" ");
  // A word boundary, unless the only one is so early that most of the text would go.
  return `${(space >= limit / 2 ? head.slice(0, space) : head).replace(/[\s,;:]+$/, "")}…`;
}

/**
 * An element in the compact listing. Its layer and type are the id's first two segments
 * (`layer.type.name`), so neither is repeated.
 */
export interface CompactElement {
  id: string;
  name: string;
  description?: string;
}

function compactElement(element: Element): CompactElement {
  const description = shortDescription(element.description);
  return {
    id: element.path || element.id,
    name: element.name,
    ...(description ? { description } : {}),
  };
}

/** Says what the compact listing holds and how to get more. */
const COMPACT_MORE =
  "Compact listing: each element's id (layer.type.name), name and the first sentence of its description. Pass " +
  'detail: "full" for attributes, source references and metadata (about 1 KB an element; layer and type ' +
  "narrow either form), or model_show for one element.";

/** Says what the summary holds, why it was given when the caller did not ask for it, and how to list elements. */
function summaryMore(total: number, byDefault: boolean, orphans: boolean): string {
  const noun = orphans ? "orphaned elements" : "elements";
  const why = byDefault
    ? `${total} ${noun} match, more than the ${LIST_COMPACT_LIMIT} the default lists one by one, so these are counts by layer and type. `
    : `Summary: ${orphans ? "orphaned element" : "element"} counts by layer and type. `;
  return (
    `${why}Pass layer or type to list fewer elements, or detail: "compact" to list them, a page of 15 KB at a time ` +
    "(about 200 characters an element; each page names the call for the next)."
  );
}

/** Element counts by type, most common first. */
function countByType(elements: Element[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const e of elements) counts.set(e.type, (counts.get(e.type) ?? 0) + 1);
  return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

export async function modelListHandler(args: ModelListArgs): Promise<CallToolResult> {
  return runTool(async () => {
    const { model, view } = baseRead(await loadModel(args.rootPath), args.base);
    // Orphans are read from the same view as the listing: the model as the active changeset leaves it, or with base the committed one.
    const orphaned = args.orphans ? new Set(orphanIds((await modelView(model)).model)) : null;
    const viewed = view ? { view } : {};
    const matching = (elements: Element[]): Element[] =>
      elements.filter((e) => (!args.type || e.type === args.type) && (!orphaned || orphaned.has(e.path || e.id)));

    const groups: Array<{ layer: string; elements: Element[] }> = [];
    // Said instead of how to read the listing when the layer named has no element at all (#2728).
    let emptyLayer: string | undefined;
    if (args.layer) {
      const elements = await layerElements(model, args.layer);
      if (elements.length === 0) emptyLayer = `The model has no elements in the ${args.layer} layer.`;
      groups.push({ layer: args.layer, elements: matching(elements) });
    } else {
      for (const layerName of CANONICAL_LAYER_NAMES) {
        const layer = await model.getLayer(layerName);
        if (!layer) continue;
        const elements = matching(layer.listElements());
        if (elements.length > 0) groups.push({ layer: layerName, elements });
      }
    }
    const total = groups.reduce((sum, g) => sum + g.elements.length, 0);
    const detail = args.detail ?? (total > LIST_COMPACT_LIMIT ? "summary" : "compact");

    const only = orphaned ? { orphans: true } : {};
    if (detail === "summary") {
      const layers = groups.map((g) => ({ layer: g.layer, count: g.elements.length, types: countByType(g.elements) }));
      const more = emptyLayer ?? summaryMore(total, args.detail === undefined, orphaned !== null);
      return jsonResult(args.layer ? { detail, ...only, ...viewed, ...layers[0], more } : { detail, ...only, ...viewed, totalElements: total, layers, more }, {
        compact: true,
        lineWidth: LISTING_LINE_WIDTH,
      });
    }

    // A listing is one list across the layers, paged in layer order. Each layer's count is its
    // total, whatever part of it is on this page; a layer with nothing on the page is left out.
    const all = groups.flatMap((g) => g.elements.map((element) => ({ layer: g.layer, element })));
    // The compact form's page is sized by bytes, the full form's by count (whole elements are about 1 KB each).
    const { items, page } =
      detail === "full"
        ? pageOf(all, { limit: args.limit, offset: args.offset }, LIST_FULL_LIMIT)
        : pageWithinBytes(
            all,
            { limit: args.limit, offset: args.offset },
            compactPageBudget(args.detail) - LISTING_ENVELOPE_BYTES - groups.length * 64,
            (item) => listedBytes(compactElement(item.element))
          );
    const next = nextPageHint("model_list", orphaned ? "orphaned elements" : "elements", page, { ...args });
    const onPage = (layer: string): Element[] => items.filter((item) => item.layer === layer).map((item) => item.element);
    const listed = groups
      .map((g) => ({ layer: g.layer, count: g.elements.length, elements: onPage(g.layer) }))
      .filter((g) => args.layer !== undefined || g.elements.length > 0);

    // The full form is the tool's shape from before the compact default (no detail field), plus the page.
    if (detail === "full") {
      const layers = listed.map((g) => ({ ...g, elements: g.elements.map((e) => e.toJSON()) }));
      const more = emptyLayer ? { more: emptyLayer } : next ? { more: `${next} Each layer's count is its total.` } : {};
      return jsonResult(args.layer ? { ...viewed, ...layers[0], page, ...more } : { ...viewed, layers, totalElements: total, page, ...more });
    }

    const layers = listed.map((g) => ({ ...g, elements: g.elements.map(compactElement) }));
    const sized = next ? `${next} A page holds as many entries as keep the answer within ${compactPageBudget(args.detail) / 1024} KB (limit takes any number).` : "";
    const more = emptyLayer ?? (next ? `${sized} Each layer's count is its total. ${COMPACT_MORE}` : COMPACT_MORE);
    return jsonResult(
      args.layer ? { detail, ...only, ...viewed, ...layers[0], page, more } : { detail, ...only, ...viewed, totalElements: total, layers, page, more },
      { compact: true, lineWidth: LISTING_LINE_WIDTH }
    );
  });
}

export const modelListTool: McpToolDefinition<typeof inputSchema> = {
  name: "model_list",
  description:
    "List the elements in the architecture model, grouped by layer, optionally scoped to a layer and/or element " +
    "type; a layer with no elements is an empty list. The default fits one result: a compact listing (one line per element with its id, name and the first " +
    "sentence of its description) when 150 elements or fewer match, and counts by layer and type when more do; " +
    'narrow with layer or type, or pass detail: "compact" to list them, as many a page as fit 15 KB. orphans: true lists only the ' +
    'elements with no relationship at all, in the same forms. detail: "full" returns elements whole (description, ' +
    "attributes, source reference, metadata; about 1 KB each), 30 a page. A listing is paged, never cut off: " +
    "limit and offset, with page.total the true count and page.nextOffset the next page; counts are always of " +
    "everything that matches. model_show reads one element with its relationships; model_search finds " +
    "elements by name, id or source file.",
  inputSchema,
  writes: () => false,
  handler: modelListHandler,
};
