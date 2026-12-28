/**
 * model_search — search for elements across the model by name/ID substring, by words in their
 * descriptions and attributes, or by source file reference. Mirrors `dr search`, with the reads'
 * compact default and paging.
 *
 * Changeset-aware: inside an active changeset the layers searched are the projected ones, so a
 * staged element is found by its id, name, description or attributes like any other (#1390), and
 * each result says how the changeset leaves it.
 *
 * What it matches: `fields` (id and name by default; description and attributes on request), and
 * `match`: the query as one phrase (default), every word of it, any whole word of it (`any`, #2438:
 * `pin` is not in `mapping`; `substring` is any word inside other words). Results rank the
 * closest first: an exact id or name, then more words matched, then a name or id hit before one in
 * the description, then one in the attributes; ties keep layer order. `_`, `-` and spaces are one
 * separator (`project_status` finds `project-status`), and an id or name that starts with the query
 * ranks above one that only contains it, test sketches after the elements they test (#1988).
 * `sourceFile` names a file, a folder or a glob, as `changeset_show` and `codebase_extract` do
 * (#2017). `excludeLayers` and `excludeTypes` leave layers and types out (#1283). Results are compact entries a page at a time
 * (`limit`, `offset`), with the true count and counts by layer and type of everything matched.
 */

import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Element } from "../../core/element.js";
import { ChangesetGraph } from "../../core/changeset-graph.js";
import { elementFilter } from "../../core/element-filter.js";
import { nextPageHint, pageOf, pagingFields } from "../../core/paging.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { fileMatches } from "../../analyzers/suggestions.js";
import { activeStagedChangeset, milestoneArgs, milestoneField } from "./changeset-shared.js";
import { milestoneScope, scopeViewOfGraph, scopeViewOfModel } from "../../core/milestone-scope.js";
import { getAllLayerIds, isValidLayer } from "../../generated/layer-registry.js";
import { NODE_TYPES } from "../../generated/node-types.js";
import { CLIError, ErrorCategory, findSimilar, formatValidOptions } from "../../utils/errors.js";
import { baseArgument } from "../argument-vocabulary.js";
import { baseRead, countByLayerAndType } from "./model-view.js";
import { shortDescription } from "./model-list.js";
import { detailField, jsonResult, loadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";

/** Results per page by default: compact entries are about 250 bytes, full ones carry the whole description. */
export const SEARCH_LIMITS = { compact: 50, full: 20 } as const;

const FIELDS = ["id", "name", "description", "attributes"] as const;
type SearchField = (typeof FIELDS)[number];
/** The order a hit's field ranks in: a name or id hit before a description, a description before an attribute. */
const FIELD_RANK: Record<SearchField, number> = { name: 0, id: 1, description: 2, attributes: 3 };

const inputSchema = {
  query: z
    .string()
    .optional()
    .describe(
      "Text to find (case-insensitive), in the fields named by fields (id and name by default). Ignored when " +
        "sourceFile is set."
    ),
  fields: z
    .array(z.enum(FIELDS))
    .optional()
    .describe(
      'Where to look for the query: any of "id", "name", "description", "attributes" (attribute values), and no other ' +
        'value (to find elements by source file, pass sourceFile; source symbols are not searchable). Default ' +
        '["id", "name"]. Name and id hits rank before description hits, and those before attribute hits.'
    ),
  match: z
    .enum(["phrase", "all", "any", "substring"])
    .optional()
    .describe(
      '"phrase" (default): the whole query as one substring. "all": every word of the query, each in any field ' +
        'searched. "any": at least one whole word (`pin` finds pin-popover and PinPopover, not mapping or spinner); ' +
        'results with more of the words come first. "substring": at least one word, found anywhere, inside other ' +
        'words too (the old behaviour of "any").'
    ),
  layer: z.string().optional().describe("Restrict search to a single layer."),
  type: z.string().optional().describe("Restrict search to a single element type."),
  excludeLayers: z
    .array(z.string())
    .optional()
    .describe('Leave out elements in these layers (e.g. ["testing"] for no test sketches).'),
  excludeTypes: z
    .array(z.string())
    .optional()
    .describe('Leave out elements of these types, as "testcasesketch" or "testing.testcasesketch".'),
  milestone: milestoneField,
  base: baseArgument(
    "Search the committed model only, ignoring the active changeset: staged elements are not found, a staged update or " +
      "deletion is not applied, and no result carries a changeStatus (a view line says so)."
  ),
  sourceFile: z
    .string()
    .optional()
    .describe(
      "Find elements whose source_reference points at this file, at a file under this folder (cli/src/mcp), or at a " +
        "file this glob matches (cli/src/**/*.ts), as changeset_show's sourceFile and codebase_extract's files read it. " +
        "A result whose primary location is not the one that matched says which location did (matchedSource); " +
        "elements whose primary location matches come first."
    ),
  detail: detailField()
    .describe(
      `"compact" (default): each result's id, name, layer, type, the first sentence of its description and its ` +
        `source file, ${SEARCH_LIMITS.compact} a page. "full": the whole description, ${SEARCH_LIMITS.full} a page.`
    ),
  ...pagingFields("results", `${SEARCH_LIMITS.compact} compact, ${SEARCH_LIMITS.full} full`),
  rootPath: rootPathSchema,
};

export type ModelSearchArgs = z.infer<z.ZodObject<typeof inputSchema>>;

/**
 * The source location that matches the file, a file under the folder, or a file the glob matches, or
 * undefined when none does (#2316). The primary location (the first) wins when it matches; else the
 * first secondary one that does.
 */
export function matchedSourceLocation(element: Element, sourceFilePath: string): { file: string; symbol?: string; primary: boolean } | undefined {
  const locations = element.getSourceReference()?.locations ?? [];
  const index = locations.findIndex((loc) => fileMatches(loc.file, [sourceFilePath]));
  if (index < 0) return undefined;
  const { file, symbol } = locations[index];
  return { file, ...(symbol ? { symbol } : {}), primary: index === 0 };
}

/** Lower-cases and reads a run of `_`, `-` and spaces as one separator, so `project_status` is `project-status`. */
function fold(text: string): string {
  return text.trim().toLowerCase().replace(/[_\-\s]+/g, "-");
}

/** Refuses a layer name that is not one, with the names that are. */
function checkLayer(layer: string): void {
  if (isValidLayer(layer)) return;
  const validLayers = getAllLayerIds();
  const similar = findSimilar(layer, validLayers, 3);
  const suggestions: string[] = [`Use a valid layer name: ${formatValidOptions(validLayers)}`];
  if (similar.length > 0) suggestions.unshift(`Did you mean: ${similar.join(" or ")}?`);
  throw new CLIError(`Unknown layer "${layer}"`, ErrorCategory.USER, suggestions);
}

/** Refuses a type that no layer (or not `layer`) has; `layer.type` names its layer itself. */
function checkType(type: string, layer?: string): void {
  const [prefix, bare] = type.includes(".") ? type.split(".", 2) : [layer, type];
  const candidateTypes = prefix
    ? Array.from(NODE_TYPES.values()).filter((t) => t.layer === prefix)
    : Array.from(NODE_TYPES.values());
  if (candidateTypes.some((t) => t.type === bare)) return;
  const validTypeNames = Array.from(new Set(candidateTypes.map((t) => t.type))).sort();
  const similar = findSimilar(bare, validTypeNames, 3);
  const suggestions: string[] = [
    prefix ? `Valid types for ${prefix}: ${formatValidOptions(validTypeNames)}` : `Valid types: ${formatValidOptions(validTypeNames)}`,
  ];
  if (similar.length > 0) suggestions.unshift(`Did you mean: ${similar.join(" or ")}?`);
  throw new CLIError(
    `Unknown element type "${type}"${prefix && !type.includes(".") ? ` for layer "${prefix}"` : ""}`,
    ErrorCategory.USER,
    suggestions
  );
}

/** The searchable text of each field, folded (see {@link fold}). */
function fieldTexts(element: Element, words = false): Record<SearchField, string> {
  const attributes = Object.values(element.attributes ?? {})
    .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
    .join(" ");
  // For whole-word matching a camelCase name is its words: `PinPopover` is `pin-popover`.
  const prepare = (text: string) => (words ? text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2") : text);
  return {
    id: fold(prepare(element.path || element.id)),
    name: fold(prepare(element.name)),
    description: fold(prepare(element.description ?? "")),
    attributes: fold(prepare(attributes)),
  };
}

/** Whether `word` (folded) is a whole word of `text` (folded): bounded by the ends or a character that is not a letter or digit. */
export function hasWholeWord(text: string, word: string): boolean {
  if (word === "") return true;
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) {
    const before = text[at - 1];
    const after = text[at + word.length];
    if ((before === undefined || !/[a-z0-9]/.test(before)) && (after === undefined || !/[a-z0-9]/.test(after))) return true;
  }
  return false;
}

interface Hit {
  /** Words matched (1 for a phrase). */
  words: number;
  /** The best field a hit was in (FIELD_RANK). */
  rank: number;
  /** An exact match: the id, its name part or the name equals the query. */
  exact: boolean;
  /** The length of the id's name part: of two that lead, the shorter is the closer. */
  size: number;
  /** The element's name, or the name part of its id, starts with the query (an exact match does too). */
  leads: boolean;
  /** The fields with a hit. */
  matchedIn: SearchField[];
}

/** How an element matches the query in these fields, or undefined when it does not. */
function hitOf(
  texts: Record<SearchField, string>,
  fields: readonly SearchField[],
  query: string,
  match: string,
  wordTexts: Record<SearchField, string> = texts
): Hit | undefined {
  const phrase = fold(query);
  const words = match === "phrase" ? [phrase] : [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean).map(fold))];
  if (words.length === 0) words.push("");
  const matchedIn = new Set<SearchField>();
  let matchedWords = 0;
  for (const word of words) {
    // "any" counts a word only where it is a whole word (#2438); the other modes find it anywhere. A camelCase name
    // is both its words (`pin` finds `PinPopover`) and itself (`pinpopover` or `oauth` finds `OAuth`).
    const where = fields.filter((field) =>
      match === "any" ? hasWholeWord(wordTexts[field], word) || hasWholeWord(texts[field], word) : texts[field].includes(word)
    );
    if (where.length > 0) matchedWords += 1;
    for (const field of where) matchedIn.add(field);
  }
  const enough = match === "any" || match === "substring" ? matchedWords > 0 : matchedWords === words.length;
  if (!enough) return undefined;
  const found = [...matchedIn].sort((a, b) => FIELD_RANK[a] - FIELD_RANK[b]);
  return {
    words: matchedWords,
    rank: found.length > 0 ? FIELD_RANK[found[0]] : 0,
    exact: phrase.length > 0 && (texts.id === phrase || texts.name === phrase || localName(texts.id) === phrase),
    size: localName(texts.id).length,
    leads: phrase.length > 0 && (texts.name.startsWith(phrase) || localName(texts.id).startsWith(phrase)),
    matchedIn: found,
  };
}

/** The name part of a folded id (`layer.type.name`), which may itself hold dots. */
function localName(id: string): string {
  return id.split(".").slice(2).join(".");
}

interface SearchResult {
  layer: string;
  id: string;
  type: string;
  name: string;
  description?: string;
  sourceFile?: string;
  sourceSymbol?: string;
  /** With sourceFile: the secondary location that matched, `file#symbol`, when the element's primary location did not (#2316). */
  matchedSource?: string;
  /** The fields the query was found in, when not the id or name. */
  matchedIn?: SearchField[];
  changeStatus?: string;
  /** With milestone: why the element is in its scope (`scheduled-for <milestone>`, or `<predicate> <element it reaches>`). */
  scopeVia?: string;
}

export async function modelSearchHandler(args: ModelSearchArgs): Promise<CallToolResult> {
  return runTool(async () => {
    const milestones = milestoneArgs(args.milestone);
    if (!args.query && !args.sourceFile && !args.layer && !args.type && milestones.length === 0) {
      throw new CLIError(
        "At least one of query, sourceFile, layer, type or milestone must be provided",
        ErrorCategory.USER,
        ['Use "model_list" to list all elements without filtering']
      );
    }

    if (args.layer) checkLayer(args.layer);
    for (const layer of args.excludeLayers ?? []) checkLayer(layer);
    if (args.type) checkType(args.type, args.layer);
    for (const type of args.excludeTypes ?? []) checkType(type);

    const { model, view } = baseRead(await loadModel(args.rootPath), args.base);
    const isSourceFileSearch = !!args.sourceFile;
    const fields: SearchField[] = args.fields?.length ? [...new Set(args.fields)] : ["id", "name"];
    const match = args.match ?? "phrase";
    const detail = args.detail ?? "compact";
    const filter = elementFilter({
      ...(args.layer ? { layers: [args.layer] } : {}),
      ...(args.type ? { types: [args.type] } : {}),
      excludeLayers: args.excludeLayers,
      excludeTypes: args.excludeTypes,
    });
    // Elements the query matches only with fields not searched, counted per such field, so an empty or
    // short answer says where else they are.
    const otherFields = FIELDS.filter((f) => !fields.includes(f));
    const elsewhere: Record<string, number> = {};

    // A milestone keeps the elements in its scope (read from the plan as it leaves the model, or the base).
    const earlyActive = milestones.length > 0 && !args.base ? await activeStagedChangeset(new StagingAreaManager(model.rootPath, model)) : undefined;
    const scope =
      milestones.length > 0
        ? milestoneScope(earlyActive ? scopeViewOfGraph(await ChangesetGraph.build(model, earlyActive)) : await scopeViewOfModel(model), milestones)
        : undefined;
    const inScope = scope ? new Set(scope.elements) : undefined;

    const found: Array<{ result: SearchResult; hit?: Hit; order: number; secondary?: boolean }> = [];
    for (const layerName of model.getLayerNames()) {
      if (args.layer && layerName !== args.layer) continue;
      const layerObj = await model.getLayer(layerName);
      if (!layerObj) continue;

      for (const element of layerObj.listElements()) {
        if (!filter.keepsLayerType(layerName, element.type)) continue;
        if (inScope && !inScope.has(element.path || element.id)) continue;

        let hit: Hit | undefined;
        let matchedSource: { file: string; symbol?: string; primary: boolean } | undefined;
        if (isSourceFileSearch) {
          matchedSource = matchedSourceLocation(element, args.sourceFile!);
          if (!matchedSource) continue;
        } else if (args.query) {
          const texts = fieldTexts(element);
          const wordTexts = match === "any" ? fieldTexts(element, true) : texts;
          hit = hitOf(texts, fields, args.query, match, wordTexts);
          if (!hit) {
            // Would it match with every field searched? Then name the fields not searched that it needs:
            // with match "all" the words may be split between a searched field and one that is not.
            const wide = otherFields.length > 0 ? hitOf(texts, FIELDS, args.query, match, wordTexts) : undefined;
            for (const field of wide?.matchedIn ?? []) {
              if (!fields.includes(field)) elsewhere[field] = (elsewhere[field] ?? 0) + 1;
            }
            continue;
          }
        }

        const sourceRef = element.getSourceReference();
        const location = sourceRef?.locations?.[0];
        const description = detail === "full" ? element.description : shortDescription(element.description);
        found.push({
          order: found.length,
          hit,
          secondary: !!matchedSource && !matchedSource.primary,
          result: {
            layer: layerName,
            id: element.path || element.id,
            type: element.type,
            name: element.name,
            ...(description ? { description } : {}),
            ...(location?.file ? { sourceFile: location.file } : {}),
            ...(location?.symbol ? { sourceSymbol: location.symbol } : {}),
            ...(matchedSource && !matchedSource.primary
              ? { matchedSource: matchedSource.symbol ? `${matchedSource.file}#${matchedSource.symbol}` : matchedSource.file }
              : {}),
            ...(hit && hit.rank > FIELD_RANK.id ? { matchedIn: hit.matchedIn } : {}),
            ...(scope ? { scopeVia: scope.via[element.path || element.id] } : {}),
          },
        });
      }
    }

    // The closest first: an exact id, name or id name part, then one that starts with the query, the shorter
    // first (a test sketch's name often does too, so it counts as leading only when it is not one), more
    // words, the better field, a test sketch after the rest; then layer order.
    const isTest = (f: { result: SearchResult }) => f.result.layer === "testing";
    const leads = (f: { hit?: Hit; result: SearchResult }) => Boolean(f.hit?.leads) && !isTest(f);
    found.sort((a, b) => {
      // A source file search: the elements whose primary location matched, then the ones a secondary location did.
      if (!a.hit || !b.hit) return Number(!!a.secondary) - Number(!!b.secondary) || a.order - b.order;
      return (
        Number(b.hit.exact) - Number(a.hit.exact) ||
        Number(leads(b)) - Number(leads(a)) ||
        (leads(a) ? a.hit.size - b.hit.size : 0) ||
        b.hit.words - a.hit.words ||
        a.hit.rank - b.hit.rank ||
        Number(isTest(a)) - Number(isTest(b)) ||
        a.order - b.order
      );
    });
    const all = found.map((f) => f.result);
    const { items, page } = pageOf(all, { limit: args.limit, offset: args.offset }, SEARCH_LIMITS[detail]);

    // Inside an active changeset, say which results the changeset adds or updates.
    const active = args.base ? null : await activeStagedChangeset(new StagingAreaManager(model.rootPath, model));
    let results = items;
    if (active) {
      const graph = await ChangesetGraph.build(model, active);
      results = items.map((r) => ({ ...r, changeStatus: graph.getElement(r.id)?.status ?? "unchanged" }));
    }

    const notes: string[] = [];
    const next = nextPageHint("model_search", "results", page, { ...args });
    if (next) notes.push(next);
    if (Object.keys(elsewhere).length > 0) {
      const where = Object.entries(elsewhere).map(([field, n]) => `${n} in ${field}`);
      notes.push(
        `More elements have the query only in fields not searched (${where.join(", ")}): pass fields: ` +
          `${JSON.stringify([...fields, ...Object.keys(elsewhere)])} to include them.`
      );
    }
    if (all.length === 0 && args.query && match === "phrase" && /\s/.test(args.query.trim())) {
      notes.push('Nothing has the whole phrase: match: "all" or "any" matches its words apart.');
    }
    const byLayer = page.nextOffset !== undefined || page.offset > 0 ? countByLayerAndType(all.map((r) => r.id)) : undefined;
    if (byLayer && !args.excludeLayers?.length && byLayer.some((l) => l.layer === "testing")) {
      notes.push('excludeLayers: ["testing"] leaves the test sketches out.');
    }
    if (match === "any" && all.length === 0 && args.query) {
      notes.push('match: "any" finds whole words only: match: "substring" finds a word inside other words.');
    }
    if (isSourceFileSearch && results.some((r) => r.matchedSource)) {
      notes.push("matchedSource names the secondary source location that matched where the element's own sourceFile is its primary one.");
    }

    return jsonResult(
      {
        query: args.query ?? "",
        ...(args.sourceFile ? { sourceFile: args.sourceFile } : {}),
        ...(active ? { changeset: { id: active.id, name: active.name } } : {}),
        ...(view ? { view } : {}),
        ...(isSourceFileSearch || !args.query ? {} : { fields, match }),
        ...(filter.active ? { filter: filter.applied } : {}),
        ...(scope
          ? {
              milestone: {
                milestones: scope.milestones.map((m) => m.id),
                scheduled: scope.scheduled.length,
                inScope: scope.elements.length,
                note: "The milestone's elements and what the model links to them with realizes, serves or composes; a starting set to check, not a statement of what the milestone needs.",
              },
            }
          : {}),
        count: all.length,
        ...(byLayer ? { byLayer } : {}),
        results,
        page,
        ...(notes.length > 0 ? { more: notes.join(" ") } : {}),
      },
      { compact: detail === "compact", lineWidth: 400 }
    );
  });
}

export const modelSearchTool: McpToolDefinition<typeof inputSchema> = {
  name: "model_search",
  description:
    "Search for elements across the model (inside an active changeset, the model as it leaves it, staged elements " +
    "included) by name/ID substring, by words in descriptions and attributes (fields), or by source file reference. " +
    'match: "all" or "any" (whole words) or "substring" (words inside other words) matches the query\'s words apart. The closest come first: an exact id or name, then ' +
    "one that starts with the query, then more words, then name and id hits before description hits, test sketches " +
    "after the elements they test. _, - and spaces match one another (project_status finds project-status). layer and " +
    "type narrow; excludeLayers and excludeTypes " +
    `leave layers and types out. Compact entries, ${SEARCH_LIMITS.compact} a page (limit, offset): count is the true ` +
    "total, milestone (one or several) lists the elements scheduled for it and what realizes, serves or composes them (scopeVia says why each is in), byLayer counts every match by layer and type when there is more than one page, and more names the next call.",
  inputSchema,
  writes: () => false,
  handler: modelSearchHandler,
};
