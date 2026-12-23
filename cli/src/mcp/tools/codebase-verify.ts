/**
 * codebase_verify — compare what the code analyzer found in the code with the model, layer by
 * layer, as structured data: HTTP routes against API operations (analyzers/verify-engine.ts), and
 * SQL tables, infrastructure and test cases against the data-store, technology and testing layers
 * (analyzers/layer-verify.ts). A model element sourced to a file the analyzer didn't index is
 * reported as not indexed, not as drift. `status` leads the result: each layer is in step,
 * drifted or not checked (analyzers/verify-status.ts), and a layer that compared nothing is
 * never reported as in step. The same report as `dr analyzer verify --json`, through
 * the analyzer's verify(), except for the default layers: this tool checks every layer with a
 * check, while `dr analyzer verify` without --layer checks only the API layer. Read-only.
 *
 * It needs a usable index (codebase-shared.ts judgeIndex): when there is none, a run is in
 * flight, or source files changed in commits since the last one, it says so and points at
 * codebase_index. Uncommitted edits newer than the index give a warning, not a refusal.
 */

import { z } from "zod";
import { limitArgument, sectionsArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { splitVerifyLayers, VERIFIABLE_LAYERS } from "../../analyzers/active-analyzer.js";
import { apiLayerReport } from "../../analyzers/verify-engine.js";
import { suggestionDriftFor } from "../../analyzers/suggestion-drift.js";
import { findApiClientCandidates } from "../../analyzers/cards/api-client-candidates.js";
import { readCodebaseFiles } from "../../analyzers/codebase-files.js";
import {
  checkConsumedApis,
  countConsumedApis,
  groupConsumedApis,
  CONSUMED_APIS_NOTE,
  type CheckedElement,
  type ConsumedApiCheck,
} from "../../analyzers/consumed-api-check.js";
import type { LayerVerifyEntry, LayerVerifyReport } from "../../analyzers/types.js";
import { PagedLists, type MultiListPage, type PageArgs } from "../../core/list-page.js";
import { compactJson, jsonResult, loadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";
import type { Model } from "../../core/model.js";
import { codebaseVerifyInterpret } from "../../core/verify-interpret.js";
import {
  routeHandlerContradictions,
  type ContradictedByHandler,
  type LocatedElement,
} from "../../core/accepted-gaps-verify.js";
import {
  analyzerNotFoundError,
  canonicalRoots,
  defaultCodebaseToolDeps,
  requireFreshIndex,
  type CodebaseToolDeps,
} from "./codebase-shared.js";

/**
 * Entries returned per list by default. A page size and a size target (four layers of findings in
 * about 40 KB), never a cut-off: every list gives its true total and the offset of its next page.
 */
export const VERIFY_PAGE_SIZE = 50;
/**
 * The size the default page aims at, in bytes of the printed result. Without a limit the page is
 * the most entries per list (VERIFY_MIN_PAGE_SIZE to VERIFY_MAX_PAGE_SIZE) that fit it: all of them
 * still reachable. An explicit limit is a ceiling on that (#1895).
 */
export const VERIFY_SIZE_TARGET = 40_000;
export const VERIFY_MIN_PAGE_SIZE = 10;
/** The most entries per list a default page holds, however small they are. */
export const VERIFY_MAX_PAGE_SIZE = 1_000;

/**
 * The lists of a result, by the name `page.totals` gives them under a layer (`testing.relationships.tests_to_check`
 * is `relationships.tests_to_check` of the testing layer; `api.matched` is the top-level `matched`). `sections` takes
 * these names: the same list of every layer asked for. `consumedApis` is the consumed-APIs block's findings, grouped.
 */
export const VERIFY_SECTIONS = [
  "matched",
  "in_graph_only",
  "in_model_only",
  "not_indexed",
  "ignored",
  "suggested_to_check_groups",
  "not_checked",
  "relationships.matched",
  "relationships.in_graph_only",
  "relationships.tests_to_check",
  "relationships.inferred_to_check",
  "consumedApis",
] as const;

/** The section a list belongs to: a not-checked group's ids (`not_checked[0].ids`) are the `not_checked` section. */
export const sectionOfList = (name: string): string => name.replace(/^not_checked\[\d+\]\.ids$/, "not_checked");

/** Which lists carry entries when `sections` is given; undefined when it is not (every list does). */
export function sectionIncluder(sections: readonly string[] | undefined): ((name: string) => boolean) | undefined {
  if (!sections || sections.length === 0) return undefined;
  const wanted = new Set(sections);
  return (name) => wanted.has(sectionOfList(name));
}

const inputSchema = {
  layers: z
    .array(z.string())
    .optional()
    .describe(`Layers to verify (default: all of ${VERIFIABLE_LAYERS.join(", ")}, the layers with a check); others are listed as not verified.`),
  limit: limitArgument(
      `The most entries to return from each list (default: as many as fit about ${Math.round(VERIFY_SIZE_TARGET / 1000)} KB, ` +
        `${VERIFY_MIN_PAGE_SIZE} to ${VERIFY_MAX_PAGE_SIZE}; page.limit says what was used; any size is accepted). A page size, not a cut-off: ` +
        "statuses, coverage and summary counts are over everything, and each layer's page.totals gives every list's true length."
    ),
  summary: z
    .boolean()
    .optional()
    .describe(
      "Return only the summary: each layer's status, coverage and summary counts, page.totals (every list's true length), interpret and scope, with no entries. " +
        "Read it first on a large model, then call again with layers: [one layer] for that layer's entries."
    ),
  sections: sectionsArgument(
    VERIFY_SECTIONS,
    "Only these lists carry entries (default: every list): the others are counted in page.totals and left empty, so `limit` applies to the lists you asked for and fits the size budget with room. " +
      "A section is the same list of every layer asked for (testing's relationships.in_graph_only, and the api layer's, are both `relationships.in_graph_only`; narrow with layers). " +
      "consumedApis lists the consumed-API findings grouped per element; without it the answer holds only their counts."
  ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Skip this many entries of each list: repeat the call with the same arguments and the result's page.nextOffset for the next page."),
  rootPath: rootPathSchema,
};

export type CodebaseVerifyArgs = z.infer<z.ZodObject<typeof inputSchema>>;

/** What every report says about its reach, so its findings aren't read as more than they are. */
export const VERIFY_SCOPE =
  `codebase_verify checks the ${VERIFIABLE_LAYERS.join(", ")} layers against the code: HTTP routes against API operations (and the ` +
  "routes an OpenAPI file declares against the operations sourced to that file), SQL tables against data-store collections, " +
  "compose services, Kubernetes objects, images and launched programs against technology elements (a Kubernetes Secret as a " +
  "configuration artifact; system software sourced to a dependency manifest against what the manifest lists), and test cases " +
  "and their tests relationships against the testing layer. status gives each layer's result first: in_step (compared, nothing " +
  "differs), drifted (the buckets say what) or not_checked (nothing could be compared; not_checked under the layer says why and " +
  "what would make it checkable). A layer that was not checked is not in step. The model's tests links the code graph can't confirm are listed under the testing layer's relationships.tests_to_check, each with its reason: not drift, no gap_accept, and they don't count against status; check each in the code (tests_to_check_note says how). The tests links it shows only by inference (the test file's name, or calls through a symbol a decision rejected) are listed under relationships.inferred_to_check: not drift and not counted against status (inferred_to_check_note says how). A layer's suggested_to_check_groups counts the symbols a Tier 0 rule or the node mapping suggests are elements the model has none for, grouped by rule and suggested type with a sample of each group (suggested_to_check_total is the whole count; codebase_extract has a card for each symbol): a suggestion is not a decision, so it is never a gap or drift and doesn't count against status; read the code and decide. not_indexed is a parse gap, not drift. It says " +
  "nothing about the other layers, or about elements of other types in these.";

/** Said when the code serves no routes the analyzer can read: a library's operations are not drift. */
export const NO_ROUTES_NOTE =
  "The analyzer found no HTTP routes served in the code (a library, a CLI, a frontend, or routes it can't read). An API " +
  "operation sourced to code is then listed under the api layer's not_checked, not as drift, unless its source file is gone " +
  "or no longer names it; don't change the model because of it.";

/** Said when routes are in the code only: which tools close the gap. */
export const IN_CODE_ONLY_HINT =
  "Routes in the code that the model has no operation for: codebase_extract stages an operation for each, with its source " +
  "reference (an operation added with model_add is matched only when it has sourceFile and sourceSymbol, or http_method and " +
  "http_path). For a route that is not product code (a test fixture, an example), codebase_extract with reject records it, and " +
  "this check then leaves it out.";

/**
 * The model_delete call that deletes the elements of a page of `in_model_only`, with their full ids
 * (#1979). It is offered, never sent: the list says the code has no symbol an element names, which
 * is evidence to read, not a ruling, so the agent reads the code behind each, takes out any it
 * finds is still there, and sends the rest. With a changeset active the deletes stage into it.
 * Undefined for an empty page.
 */
export function modelDeleteCallFor(entries: Array<{ id: string; path?: string }>) {
  if (entries.length === 0) return undefined;
  return {
    tool: "model_delete",
    arguments: { ids: entries.map((e) => e.path ?? e.id) },
    note:
      "Ready to send once you have read the code and confirmed each of these is gone (in_model_only is evidence: the code has no symbol the element names, or its file is gone, " +
      "which a renamed file or symbol also reads as). Drop the ids of any you find still in the code, or record them with the right source reference instead. Nothing is deleted for you; " +
      "with a changeset active the deletes stage into it, else activate one first.",
  };
}

/** How many entries of a suggestion group are shown as a sample (#2403). */
export const SUGGESTION_SAMPLE = 3;

/**
 * Suggestions of one rule and kind grouped and counted, with a sample (#2403): a testing layer
 * returned about 9,800 of them, which hid the real differences. Largest group first; the entries
 * stay in the layer's own report (codebase_extract has them as cards).
 */
export function groupSuggestions(entries: LayerVerifyEntry[]) {
  const groups = new Map<string, { suggested_by: string; as: string; count: number; sample: LayerVerifyEntry[] }>();
  for (const e of entries) {
    const rule = e.suggested_by ?? e.suggestion?.rule ?? "unknown rule";
    const as = e.suggestion?.as ?? e.type;
    const key = `${rule}\u0000${as}`;
    const g = groups.get(key) ?? { suggested_by: rule, as, count: 0, sample: [] };
    g.count++;
    if (g.sample.length < SUGGESTION_SAMPLE) g.sample.push(e);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.suggested_by.localeCompare(b.suggested_by));
}

/** One layer's report with each list a page; `page.totals` holds every list's true length. */
type PagedLayer = Omit<LayerVerifyReport, "buckets"> & { buckets: Record<string, unknown> } & { page: MultiListPage; model_delete?: ReturnType<typeof modelDeleteCallFor> };

/**
 * A layer's report with every list a page of it: its buckets, the ids of its not-checked groups
 * and its relationships. The status, coverage, summary and each group's count are untouched: they
 * are over the whole layer. One window applies to every list, so one call returns the next page of
 * each.
 */
export function pageLayerReport(layer: LayerVerifyReport, args: PageArgs, include?: (name: string) => boolean): { layer: PagedLayer; pager: PagedLists } {
  const pager = new PagedLists(args, VERIFY_PAGE_SIZE, include);
  // An entry whose symbol is its name (a test case's title) says it once: on a layer of thousands
  // that is a third of the page.
  const lean = (entries: LayerVerifyEntry[]) =>
    entries.map((e) => (e.symbol !== undefined && e.symbol === e.name ? (({ symbol: _symbol, ...rest }) => rest)(e) : e));
  const inModelOnly = pager.list("in_model_only", layer.buckets.in_model_only);
  // A sketch the matcher offers rename candidates for is left out of the ready delete: it is probably renamed, not gone (#2057).
  const modelDelete = modelDeleteCallFor(inModelOnly.filter((e) => !(e as LayerVerifyEntry).renamed_to?.length));
  const buckets = {
    matched: lean(pager.list("matched", layer.buckets.matched)),
    in_graph_only: lean(pager.list("in_graph_only", layer.buckets.in_graph_only)),
    in_model_only: lean(inModelOnly),
    not_indexed: lean(pager.list("not_indexed", layer.buckets.not_indexed)),
    ...(layer.buckets.ignored ? { ignored: lean(pager.list("ignored", layer.buckets.ignored)) } : {}),
  };
  // Suggestions are grouped by rule and kind, counted, with a sample: thousands of them hid the real differences (#2403).
  const suggested = layer.buckets.suggested_to_check?.length
    ? {
        suggested_to_check_groups: pager.list("suggested_to_check_groups", groupSuggestions(layer.buckets.suggested_to_check).map((g) => ({ ...g, sample: lean(g.sample) }))),
        suggested_to_check_total: layer.buckets.suggested_to_check.length,
        suggested_to_check_note:
          "Suggestions of one rule and kind are grouped and counted, with a sample. They are evidence for you to check in the code, not drift and not a gap; the relationship differences above are the ones to read first. codebase_extract has a card for each symbol.",
      }
    : undefined;
  const notChecked = layer.not_checked?.map((group, i) => ({ ...group, ids: pager.list(`not_checked[${i}].ids`, group.ids) }));
  const relationships = layer.relationships
    ? {
        matched: pager.list("relationships.matched", layer.relationships.matched),
        in_graph_only: pager.list("relationships.in_graph_only", layer.relationships.in_graph_only),
        tests_to_check: pager.list("relationships.tests_to_check", layer.relationships.tests_to_check),
        ...(layer.relationships.inferred_to_check ? { inferred_to_check: pager.list("relationships.inferred_to_check", layer.relationships.inferred_to_check) } : {}),
      }
    : undefined;
  return {
    pager,
    layer: {
      ...layer,
      ...(notChecked ? { not_checked: notChecked } : {}),
      ...(relationships ? { relationships } : {}),
      // The suggestions come last in the buckets, grouped.
      buckets: { ...buckets, ...(suggested ?? {}) },
      ...(modelDelete ? { model_delete: modelDelete } : {}),
      page: pager.page(),
    },
  };
}

/**
 * What `layers` carries for a layer. The API layer's lists are the top-level buckets (the same
 * entries, in the route form), so its entry here keeps the status, coverage and summary and names
 * where its lists are, instead of repeating them (#1587).
 */
export function layerForResult(paged: PagedLayer): Record<string, unknown> {
  if (paged.layer !== "api") return { ...paged };
  const { buckets: _buckets, not_checked: _notChecked, relationships: _relationships, page: _page, model_delete: _delete, ...rest } = paged;
  return { ...rest, lists: "the top-level buckets and not_checked are the API layer's lists" };
}

/**
 * The summary-first answer (#1895): the result with every list left out. Statuses, coverage,
 * summaries and each list's true length (page.totals) stay; the entries come from a call without
 * `summary`, for one layer at a time.
 */
export function summaryOf(result: Record<string, any>): Record<string, unknown> {
  const { buckets: _buckets, more: _more, limitReduced: _reduced, page, layers, hints: _hints, acceptedGaps, consumedApis, model_delete: _delete, ...rest } = result;
  return {
    ...rest,
    page: { totals: page.totals },
    ...(layers
      ? {
          layers: layers.map((l: Record<string, any>) => {
            const { buckets: _b, not_checked: _n, relationships: _r, page: _p, lists: _l, model_delete: _d, ...keep } = l;
            return keep;
          }),
        }
      : {}),
    ...(consumedApis ? { consumedApis: (({ items: _items, ...counts }) => counts)(consumedApis) } : {}),
    ...(acceptedGaps ? { acceptedGaps: { contradictedCount: acceptedGaps.contradicted.length, note: acceptedGaps.note } } : {}),
    more: "This is the summary: page.totals gives every list's true length. For entries call codebase_verify again without summary, with layers: [one layer] and limit.",
  };
}

/**
 * What the model leaves unlinked of the APIs the code calls (#1946): a client with no element, an
 * element for it that reaches no operation or external component, an operation nothing reaches.
 * Leads for the agent to check, never drift. Undefined when there are none or the files can't be read.
 */
async function consumedApisOf(model: Model, sources: ReturnType<typeof readCodebaseFiles>) {
  const { candidates } = findApiClientCandidates(sources, undefined);
  if (candidates.length === 0) return undefined;
  const elements: CheckedElement[] = [];
  for (const layerName of model.getLayerNames()) {
    const layer = await model.getLayer(layerName);
    for (const e of layer?.listElements() ?? []) {
      const kind = (e.attributes as Record<string, unknown> | undefined)?.type;
      elements.push({
        id: e.id,
        ...(e.path ? { path: e.path } : {}),
        ...(e.name ? { name: e.name } : {}),
        layer: layerName,
        type: e.type,
        ...(typeof kind === "string" ? { kind } : {}),
        files: (e.source_reference?.locations ?? []).map((l: { file: string }) => l.file),
      });
    }
  }
  return checkConsumedApis(candidates, elements, model.relationships.getAll());
}

/**
 * What an answer says when `limit` was lowered to fit the size target (#2197): the limit asked for, the one
 * used, the lists that hold the bytes (the longest, by their true length) and the calls that read one of
 * them whole. `page.limit` is the one used; `page.limitAsked` is the one asked for.
 */
export function limitReduced(
  asked: number,
  used: number,
  page: { totals: Record<string, number>; nextOffset?: number },
  layers: readonly string[] | undefined,
  include?: (name: string) => boolean
): { limitReduced: string; limitAsked: number } {
  // A list `sections` left out holds no entries on this page: it is not why the limit was lowered.
  const longest = Object.entries(page.totals)
    .filter(([key, n]) => n > used && (include?.(key.slice(key.indexOf(".") + 1)) ?? true))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);
  const call = (key: string) => {
    const dot = key.indexOf(".");
    const layer = key.slice(0, dot);
    return `codebase_verify ${JSON.stringify({ layers: layer === "api" && layers ? layers : [layer], sections: [sectionOfList(key.slice(dot + 1))], limit: asked })}`;
  };
  return {
    limitAsked: asked,
    limitReduced:
      `limit ${asked} would have made this result larger than about ${Math.round(VERIFY_SIZE_TARGET / 1000)} KB, so each list holds ${used}, not ${asked}.` +
      (longest.length > 0 ? ` The longest lists: ${longest.map(([name, n]) => `${name} (${n})`).join(", ")}. To read one at limit ${asked}: ${call(longest[0][0])}.` : "") +
      ` Or call again with offset: ${page.nextOffset ?? 0} for the next page of every list, or with summary: true for counts per layer and status only.`,
  };
}

/** The call that lists the consumed-APIs findings, grouped per element. */
export function consumedApisCall(layers: readonly string[] | undefined): string {
  return `codebase_verify ${JSON.stringify({ ...(layers && layers.length > 0 ? { layers } : {}), sections: ["consumedApis"] })}`;
}

/**
 * The consumed-APIs block of an answer (#2056, #2422). Counts only, with the call that lists them (the
 * compact-answer form: a model that has a client per environment variable listed 37 findings in every
 * call, whatever layer was asked for); the grouped findings, paged with the other lists, when `sections`
 * names consumedApis.
 */
export function consumedApisSection(
  check: ConsumedApiCheck | undefined,
  options: { listed: boolean; layers: readonly string[] | undefined; list: <T>(name: string, all: readonly T[]) => T[] }
): Record<string, unknown> | undefined {
  if (!check) return undefined;
  const counts = countConsumedApis(check);
  const head = { total: counts.findings, groups: counts.groups, elements: counts.elements, byKind: counts.byKind };
  if (!options.listed) {
    return {
      ...head,
      note: "Leads to check against the code, never drift.",
      more: `None of the ${counts.findings} findings (${counts.groups} grouped per element) are listed here: ${consumedApisCall(options.layers)} lists them.`,
    };
  }
  return { ...head, note: CONSUMED_APIS_NOTE, items: options.list("consumedApis", groupConsumedApis(check.findings)) };
}

export function createCodebaseVerifyHandler(deps: CodebaseToolDeps = defaultCodebaseToolDeps) {
  return async function codebaseVerifyHandler(args: CodebaseVerifyArgs): Promise<CallToolResult> {
    return runTool(async () => {
      const model = await loadModel(args.rootPath);
      // The same spelling codebase_index's run indexed under (see canonicalRoots).
      const { projectRoot, codebaseRoot } = await canonicalRoots(model);

      const { verifiable, unsupported } = splitVerifyLayers(args.layers && args.layers.length > 0 ? args.layers : VERIFIABLE_LAYERS);
      const notVerified = unsupported.map((layer) => ({ layer, reason: "No verification available for this layer" }));
      if (verifiable.length === 0) {
        return jsonResult({
          status: notVerified.map((n) => ({ layer: n.layer, status: "not_checked" as const, text: `Not checked: ${n.reason}.` })),
          layers_verified: [],
          layers_not_verified: notVerified,
          scope: VERIFY_SCOPE,
          interpret: codebaseVerifyInterpret(),
        });
      }

      const { analyzer, index } = await requireFreshIndex(projectRoot, codebaseRoot, deps, "codebase_verify", {
        uncommittedEdits: true,
      });

      const backend = await deps.getAnalyzer(analyzer);
      if (!backend) throw analyzerNotFoundError(analyzer);

      const report = await backend.verify(projectRoot, {
        layers: verifiable,
        changesetAware: true,
        codebaseRoot,
      });
      // The layers the analyzer couldn't check (its check failed) and the ones no check exists for.
      const notVerifiedAll = [...(report.layers_not_verified ?? []), ...notVerified];
      const failed = new Set(notVerifiedAll.map((n) => n.layer));
      // Routes the code serves, as the analyzer reads them: matched, in the code only, or left out
      // by a rule or a recorded rejection. Routes an API description declares are not served ones.
      const routesInCode = report.summary.total_graph_entries - report.buckets.matched.filter((m) => m.declared_in).length - report.buckets.in_graph_only.filter((g) => g.declared_in).length;
      const acceptedGaps = await acceptedGapsInRoutes(model, report.buckets.matched);
      // What the cascade suggested then and now (two recorded snapshots), or why it can't say: leads, never gaps.
      // Only the findings' counts (and the call that lists them) by default; the code is read when the api layer is asked for or the findings are (#2056).
      const consumedListed = args.sections?.includes("consumedApis") ?? false;
      const consumedRead = verifiable.includes("api") || consumedListed;
      const consumedCheck = consumedRead ? await consumedApisOf(model, (deps.codebaseFiles ?? readCodebaseFiles)(codebaseRoot)) : undefined;
      const include = sectionIncluder(args.sections);
      const suggestionDrift = await suggestionDriftFor(projectRoot, analyzer, args.limit ? { limit: args.limit } : {});
      const apiVerified = verifiable.includes("api") && !failed.has("api");
      // Each layer's result first: in step, drifted, or not checked. A layer whose check failed,
      // or that has no check, was not checked.
      // A backend that returns only the API buckets still gets the API layer's status.
      const layers = report.layers ?? (apiVerified ? [apiLayerReport(report)] : []);
      // Every list is a page (limit, offset); what is not whole is named, with the call for the rest.
      const pageAt = (pageArgs: PageArgs) => {
        const paged = layers.map((l) => pageLayerReport(l, pageArgs, include));
        const top = new PagedLists(pageArgs, VERIFY_PAGE_SIZE, include);
        // The top-level buckets are the API layer's lists, on the same page.
        const buckets = {
          ...report.buckets,
          matched: top.list("matched", report.buckets.matched),
          in_graph_only: top.list("in_graph_only", report.buckets.in_graph_only),
          in_model_only: top.list("in_model_only", report.buckets.in_model_only),
          ignored: top.list("ignored", report.buckets.ignored),
          ...(report.buckets.not_indexed ? { not_indexed: top.list("not_indexed", report.buckets.not_indexed) } : {}),
          ...(report.buckets.not_checked
            ? { not_checked: report.buckets.not_checked.map((group, i) => ({ ...group, ids: top.list(`not_checked[${i}].ids`, group.ids) })) }
            : {}),
        };
        return { paged, top, buckets };
      };
      // Without a limit, the page is as large as fits the size target at this offset (a later page
      // holds only the long lists, so it holds more of them: nextOffset follows whatever size was
      // used, so the pages stay contiguous) (between VERIFY_MIN_PAGE_SIZE and VERIFY_MAX_PAGE_SIZE
      // entries per list), so a layer of thousands pages in tens of calls, not hundreds. An explicit
      // limit is a ceiling on it. The size is measured on the whole result, built at each candidate
      // limit and printed as the caller receives it (compact JSON): an estimate from part of it ran
      // over the target by whatever the rest held (a long path, a warning).
      const compose = (limit: number) => {
        const page = pageAt({ limit, offset: args.offset });
        const { paged, top, buckets } = page;
        // The consumed-APIs findings page with the other lists when asked for; otherwise their counts.
        const consumedApis = consumedRead
          ? consumedApisSection(consumedCheck, { listed: consumedListed, layers: args.layers, list: (name, all) => top.list(name, all) })
          : { notChecked: `layers leaves out the api layer, so the code's API clients were not read: ${consumedApisCall(args.layers)} reads them.` };
        const consumedShort = top.pages["consumedApis"];
        const apiDelete = modelDeleteCallFor(buckets.in_model_only);
        const shortened = paged.filter((p) => Object.keys(p.pager.pages).length > 0);
        const nextOffset = shortened.some((p) => p.pager.nextOffset !== undefined) || consumedShort?.nextOffset !== undefined ? top.offset + top.limit : undefined;
        // The multi-list page: one offset pages every list, and totals holds each list's true length
        // (the top-level buckets as `api.<list>`, each layer's as `<layer>.<list>`).
        const totals: Record<string, number> = {};
        for (const [name, n] of Object.entries(top.totals)) totals[`api.${name}`] = n;
        for (const p of paged) for (const [name, n] of Object.entries(p.pager.totals)) totals[`${p.layer.layer}.${name}`] = n;
        const pageInfo = {
          limit: top.limit,
          offset: top.offset,
          totals,
          ...(args.sections?.length ? { sections: args.sections } : {}),
          ...(nextOffset !== undefined ? { nextOffset } : {}),
        };
        const more =
          shortened.length > 0 || consumedShort
            ? (
                  `Lists are pages of ${top.limit} entries from ${top.offset}` +
                  (args.limit === undefined ? ` (sized to keep this result near ${Math.round(VERIFY_SIZE_TARGET / 1000)} KB)` : "") +
                  "; statuses, coverage and summary counts are over everything. " +
                  `Not whole here: ${[
                    ...shortened.map((p) => `${p.layer.layer} (${p.pager.describe()})`),
                    ...(consumedShort ? [`consumedApis (${consumedShort.returned} of ${consumedShort.total} groups)`] : []),
                  ].join("; ")}. ` +
                  (nextOffset !== undefined
                    ? `For the next page call codebase_verify again with the same arguments and offset: ${nextOffset}` +
                      (args.limit === undefined
                        ? ` (later pages hold more, since the short lists are done; about ${Math.ceil(
                            Math.max(
                              1,
                              ...[...shortened.flatMap((p) => Object.values(p.pager.pages)), ...(consumedShort ? [consumedShort] : [])].map((g) => g.total - (g.offset + g.returned))
                            ) / Math.max(top.limit, 1)
                          )} calls at this size at most)`
                        : "") +
                      (shortened.length > 0 && shortened.length < paged.length
                        ? ` (layers: ${JSON.stringify(shortened.filter((p) => p.pager.nextOffset !== undefined).map((p) => p.layer.layer))} is enough)`
                        : "") +
                      "; limit takes any size, for more at once."
                    : "This is the last page: call again with offset: 0 for the start.")
              )
            : undefined;
        const status = [
          ...layers.map((l) => ({ layer: l.layer, status: l.status, text: l.status_text, coverage: l.coverage })),
          ...notVerifiedAll.map((n) => ({ layer: n.layer, status: "not_checked" as const, text: `Not checked: ${n.reason}.` })),
        ];
        // The engine's hints name no tool (the CLI prints them too): say which tools apply here.
        const { hints: _engineHints, ...rest } = report;
        const hints = [
          ...(report.buckets.in_graph_only.length > 0 ? [IN_CODE_ONLY_HINT] : []),
        ];
        return {
          status,
          page: pageInfo,
          ...(more ? { more } : {}),
          ...rest,
          buckets,
          ...(report.layers ? { layers: paged.map((p) => layerForResult(p.layer)) } : {}),
          ...(apiDelete ? { model_delete: apiDelete } : {}),
          ...(hints.length > 0 ? { hints } : {}),
          // The layers compared with the code: not one whose check failed, and not one whose check
          // ran and could compare nothing (status not_checked).
          ...(report.layers_verified
            ? { layers_verified: report.layers_verified.filter((l) => !failed.has(l) && !layers.some((x) => x.layer === l && x.status === "not_checked")) }
            : {}),
          ...(acceptedGaps ? { acceptedGaps } : {}),
          ...(consumedApis ? { consumedApis } : {}),
          suggestionDrift,
          ...(notVerifiedAll.length > 0 ? { layers_not_verified: notVerifiedAll } : {}),
          scope: VERIFY_SCOPE,
          // Counted over every list, not this page: the totals the layers' own statuses hold.
          interpret: codebaseVerifyInterpret({ layers, buckets: report.buckets }),
          ...(apiVerified && routesInCode === 0 ? { note: NO_ROUTES_NOTE } : {}),
          ...(index.state === "fresh-with-uncommitted-edits"
            ? { warning: `This report may miss uncommitted edits: ${index.reason}. Call codebase_index with wait: 30 to re-index them.` }
            : {}),
        };
      };
      const sizeOf = (limit: number) => compactJson(compose(limit)).length;
      // The most entries per list that keep the result within the size target. A `limit` is a
      // ceiling on it, not a promise: a limit of 40 on four layers is 40 entries in each of dozens
      // of lists, which overran the client's tool-output limit (#1895).
      const fitting = (ceiling: number, floor: number) => {
        let low = floor;
        let high = ceiling;
        if (sizeOf(high) <= VERIFY_SIZE_TARGET) return high;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          if (sizeOf(mid) <= VERIFY_SIZE_TARGET) low = mid;
          else high = mid - 1;
        }
        return low;
      };
      if (args.summary) return jsonResult(summaryOf(compose(1)), { compact: true });
      const limit =
        args.limit === undefined ? fitting(VERIFY_MAX_PAGE_SIZE, VERIFY_MIN_PAGE_SIZE) : fitting(args.limit, 1);
      const result = compose(limit);
      // Short objects on one line: a long list is the bulk of the result.
      return jsonResult(args.limit !== undefined && limit < args.limit ? { ...result, ...limitReduced(args.limit, limit, result.page, args.layers, include) } : result, { compact: true });
    });
  };
}

/**
 * Accepted gaps (#1026) the code contradicts: a matched operation whose route handler the model
 * holds as an application function, where the operation or the handler accepted a gap toward the
 * other. Undefined when none is.
 */
async function acceptedGapsInRoutes(
  model: Model,
  matched: Array<{ id: string; source_file: string; source_symbol: string }>
): Promise<{ contradicted: ContradictedByHandler[]; note: string } | undefined> {
  if (matched.length === 0) return undefined;
  const elements: LocatedElement[] = [];
  let anyGaps = false;
  for (const layerName of model.getLayerNames()) {
    const layer = await model.getLayer(layerName);
    for (const e of layer?.listElements() ?? []) {
      anyGaps ||= e.acceptedGaps().length > 0;
      elements.push({
        id: e.id,
        path: e.path || undefined,
        layer: layerName,
        type: e.type,
        locations: e.source_reference?.locations ?? [],
        acceptedGaps: e.acceptedGaps(),
      });
    }
  }
  if (!anyGaps) return undefined;
  const contradicted = routeHandlerContradictions(matched, elements);
  if (contradicted.length === 0) return undefined;
  return {
    contradicted,
    note:
      "The code routes these operations to a handler the model holds as an application function, and the operation (or " +
      "the handler) accepted a gap toward the other: the decision is stale (gap_reopen in a changeset) or the code " +
      "drifted. Ask the user which.",
  };
}

export const codebaseVerifyHandler = createCodebaseVerifyHandler();

export const codebaseVerifyTool: McpToolDefinition<typeof inputSchema> = {
  name: "codebase_verify",
  description:
    "Compares the indexed code with the model (the active changeset's view when one is active), per layer: HTTP routes " +
    "against API operations, and the routes an OpenAPI file declares against the operations sourced to it; SQL tables " +
    "against data-store collections; compose services, Kubernetes objects, images and launched programs against technology " +
    "elements (system software sourced to a dependency manifest against what it lists); test cases and their tests " +
    "relationships against the testing layer. layers (default all of api, data-store, technology, testing) picks which. " +
    "Every answer carries `interpret`: what each list is, where it came from (a symbol a Tier 0 rule suggests is an element is under suggested_to_check, with suggested_by naming the rule: never a gap or drift), that the judgement is yours, and how to start. " +
    "consumedApis (when present) counts where the model leaves an API the code calls unlinked: a client the model lacks, a client element that reaches no operation or external component, an operation of an API description the code holds that nothing reaches: leads, never drift. It carries the counts and the call that lists them; sections: [\"consumedApis\"] lists the findings grouped per element (named by dotted id), each with what to check, paged with limit and offset. It is read only when layers includes api (or sections names it). sections: [...] gives entries for only the lists named (the others stay counted in page.totals): one list at the limit you ask for. suggestionDrift compares what the cascade suggested for each symbol at the last two full `dr analyzer classify` runs (state: compared, with the symbols whose suggestion moved, new and gone, and basis: what differs besides the code), or not_checked with why: a lead to read in the code, never drift or a gap, and not_checked never means no drift. "+
    "The comparison is evidence, not a verdict: you read the code behind what it lists, and what it can't see or confirm is yours to check, never counted as drift. " +
    "Read status first: each layer is in_step (compared, nothing differs), drifted, or not_checked (nothing could be " +
    "compared: never read that as in step), with its coverage (model elements, how many were checked). Each layer under " +
    "layers has buckets: matched, in_graph_only (in the code, not the model), suggested_to_check (when a rule suggests a symbol is an element the model lacks), in_model_only (in the model, not found in the " +
    "code: read the code to confirm it is drift, each with its reason) and not_indexed (a parse gap, not drift), a not_checked list by reason with what " +
    "would make each group checkable, and a summary; the top-level buckets are the API layer's. Every list is a page: " +
    "limit entries (default: as many as fit about 40 KB; a limit is a ceiling, lowered when it would make the result larger, and limitReduced says so, with limitAsked, the longest lists and the call that reads one of them at the limit asked) from offset; summary: true returns only each layer's status, coverage, counts and page.totals, no entries (read it first on a large model, then ask for one layer). Statuses, coverage and counts are always over everything; " +
    "page.totals gives every list's true length (and each layer's page its own), page.nextOffset is the next offset (absent on the last page), and more " +
    "names the call for the next page. Symbols " +
    "codebase_extract recorded as not elements (reject) are left out of in_graph_only and listed under ignored; rejections " +
    "says where those decisions were read from, how many, and how many each layer applied (they are local to a checkout). " +
    "The project's kept rules (documentation-robotics/extraction-rules.yaml) are applied as codebase_extract applies them: what a rule " +
    "says is not an element is listed under ignored with the rule, and rules says how many rules were read and applied. It doesn't check other layers. Needs a fresh index: if there is none, " +
    "a run is in flight, or source files changed since, it says so; run codebase_index first. Read-only.",
  inputSchema,
  handler: codebaseVerifyHandler,
};
