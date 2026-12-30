/**
 * codebase_verify on an index that is stale in only some source files (#2603).
 *
 * The check compares whole layers, so a graph that is behind in some files would read as false drift
 * (a route moved, a table renamed) or false steps (a match against code that is gone). Rather than refuse,
 * the report is held over those files: each entry whose files include a stale one is taken out of the
 * buckets, the model's own elements among them are listed as not checked (a `not_checked` group, kind
 * staleIndex, the way out in staleIndex.refresh), and the layer's statuses, coverage and counts are worked out
 * again over the rest. Entries that are the code's alone (in the code only, suggested to check) have no
 * model element to list: they are counted per layer, and the stale files are named.
 *
 * What the graph can't confirm is listed for the agent to check, never counted as missing or as drift
 * (the founding rule); nothing is decided here.
 */
import type { LayerVerifyEntry, LayerVerifyReport, NotCheckedGroup, VerifyReport } from "./types.js";
import { LAYER_CHECKS } from "./layer-verify.js";
import { apiLayerReport } from "./verify-engine.js";
import { layerStatus } from "./verify-status.js";

/** The kind a held item is listed under: the same word changeset_verify uses for the plan's items in stale files. */
export const STALE_INDEX_KIND = "staleIndex";

/** What the report leaves out of one layer's lists because their files are stale. */
export interface HeldForStaleIndex {
  layer: string;
  /** Model elements listed as not checked (matched, in the model only, not indexed). */
  elements: number;
  /** Entries in the code only (in the code only, suggested to check): counted, they have no model element to list. */
  codeOnly: number;
  /** Relationships (a tests link) whose test case is held. */
  relationships: number;
}

/**
 * The not_checked group's reason and the way out: said once per layer, so they name the call by where it is (staleIndex.refresh,
 * which an answer gives once) and not by its text, to keep the answer small.
 */
export const STALE_NOT_CHECKED = {
  reason: `kind ${STALE_INDEX_KIND}: its source file changed after the index was taken, so the graph can't say what is there now (not missing, not drift)`,
  to_check: "re-index with the call in staleIndex.refresh, then call codebase_verify again; or read the file",
} as const;

const inStale = (stale: ReadonlySet<string>, files: readonly string[] | string | undefined): boolean =>
  typeof files === "string" ? stale.has(files) : !!files && files.some((f) => stale.has(f));

/** What a layer's status says of what it held out for stale files. */
function staleSentence(items: number, elements: number): string {
  return `${items} item(s) in source files the index holds stale were held out (kind ${STALE_INDEX_KIND}, neither missing nor drift)${elements ? `, the model's ${elements} among them listed under not_checked` : ""}: see staleIndex.`;
}

function staleGroup(ids: string[]): NotCheckedGroup | undefined {
  const unique = [...new Set(ids)];
  return unique.length ? { ...STALE_NOT_CHECKED, count: unique.length, ids: unique } : undefined;
}

/**
 * The report with every entry in a stale file held out. The input is not changed. `held` has one row per layer
 * that held anything.
 */
export function holdStaleFiles(report: VerifyReport, stale: ReadonlySet<string>): { report: VerifyReport; held: HeldForStaleIndex[] } {
  if (stale.size === 0) return { report, held: [] };
  const held: HeldForStaleIndex[] = [];

  // The API layer's top-level buckets and summary.
  const heldApi = { elements: [] as string[], codeOnly: 0 };
  const b = report.buckets;
  const keep = <T extends { source_file: string }>(list: T[]): T[] => list.filter((e) => !inStale(stale, e.source_file));
  const heldOf = <T extends { source_file: string }>(list: T[]): T[] => list.filter((e) => inStale(stale, e.source_file));
  const heldMatched = heldOf(b.matched);
  const heldGraphOnly = heldOf(b.in_graph_only);
  const heldModelOnly = heldOf(b.in_model_only);
  const heldNotIndexed = heldOf(b.not_indexed ?? []);
  heldApi.elements = [...heldMatched, ...heldModelOnly, ...heldNotIndexed].map((e) => ("path" in e && e.path ? e.path : e.id));
  heldApi.codeOnly = heldGraphOnly.length;
  const apiGroup = staleGroup(heldApi.elements);
  const buckets = {
    ...b,
    matched: keep(b.matched),
    in_graph_only: keep(b.in_graph_only),
    in_model_only: keep(b.in_model_only),
    ...(b.not_indexed ? { not_indexed: keep(b.not_indexed) } : {}),
    ...(apiGroup ? { not_checked: [...(b.not_checked ?? []), apiGroup] } : {}),
  };
  const s = report.summary;
  const summary = {
    ...s,
    matched_count: s.matched_count - heldMatched.length,
    gap_count: s.gap_count - heldGraphOnly.length,
    drift_count: s.drift_count - heldModelOnly.length,
    total_graph_entries: s.total_graph_entries - heldMatched.length - heldGraphOnly.length,
    ...(s.not_indexed_count !== undefined ? { not_indexed_count: s.not_indexed_count - heldNotIndexed.length } : {}),
    elements_not_checked: (s.elements_not_checked ?? 0) + (apiGroup?.count ?? 0),
  };
  const apiHeld = heldApi.elements.length > 0 || heldApi.codeOnly > 0;
  if (apiHeld) held.push({ layer: "api", elements: apiGroup?.count ?? 0, codeOnly: heldApi.codeOnly, relationships: 0 });
  const holdingApi: VerifyReport = { ...report, buckets, summary };

  const layers = report.layers?.map((layer) => {
    if (layer.layer === "api") {
      const api = apiLayerReport(holdingApi, heldApi.codeOnly);
      return apiHeld ? { ...api, status_text: `${api.status_text} ${staleSentence(heldApi.elements.length + heldApi.codeOnly, apiGroup?.count ?? 0)}` } : api;
    }
    const { layer: held1, row } = holdLayer(layer, stale);
    if (row) held.push(row);
    return held1;
  });
  return { report: { ...holdingApi, ...(layers ? { layers } : {}) }, held };
}

function holdLayer(layer: LayerVerifyReport, stale: ReadonlySet<string>): { layer: LayerVerifyReport; row?: HeldForStaleIndex } {
  const nouns = LAYER_CHECKS[layer.layer]?.nouns;
  const apart = (list: LayerVerifyEntry[] | undefined) => ({
    kept: (list ?? []).filter((e) => !inStale(stale, e.files)),
    held: (list ?? []).filter((e) => inStale(stale, e.files)),
  });
  const matched = apart(layer.buckets.matched);
  const graphOnly = apart(layer.buckets.in_graph_only);
  const modelOnly = apart(layer.buckets.in_model_only);
  const notIndexed = apart(layer.buckets.not_indexed);
  const suggested = apart(layer.buckets.suggested_to_check);
  const elements = [...matched.held, ...modelOnly.held, ...notIndexed.held].map((e) => e.id);
  const codeOnly = graphOnly.held.length + suggested.held.length;
  if (!nouns || (elements.length === 0 && codeOnly === 0)) return { layer };
  const heldIds = new Set(elements);

  // The testing layer's tests links: one whose test case is held was judged against stale code.
  const rels = layer.relationships;
  const linkKept = <T extends { source: string; target: string }>(list: T[] | undefined): T[] => (list ?? []).filter((l) => !heldIds.has(l.source) && !heldIds.has(l.target));
  const relationships = rels
    ? {
        matched: linkKept(rels.matched),
        in_graph_only: linkKept(rels.in_graph_only),
        tests_to_check: linkKept(rels.tests_to_check),
        ...(rels.inferred_to_check ? { inferred_to_check: linkKept(rels.inferred_to_check) } : {}),
        ...(rels.accepted_gaps ? { accepted_gaps: linkKept(rels.accepted_gaps) } : {}),
        // Decided already, like the ignored bucket: kept, so the counts `rules` and `rejections` give still match it.
        ...(rels.ignored ? { ignored: rels.ignored } : {}),
      }
    : undefined;
  const linkCount = (of: NonNullable<LayerVerifyReport["relationships"]>) => Object.values(of).reduce((n, list) => n + (list?.length ?? 0), 0);
  const heldLinks = rels ? linkCount(rels) - linkCount(relationships!) : 0;

  const group = staleGroup(elements);
  const notChecked = [...(layer.not_checked ?? []), ...(group ? [group] : [])];
  const notCheckedBefore = (layer.not_checked ?? []).reduce((n, g) => n + g.count, 0);
  // Compared and covered by .dr-verify-ignore.yaml: checked = matched + inModelOnly + ignoredInModel, as the check counted it.
  const ignoredInModel = Math.max(0, layer.coverage.checked - layer.summary.matched_count - layer.summary.drift_count);
  const status = layerStatus(
    {
      matched: matched.kept.length,
      inCodeOnly: graphOnly.kept.length,
      inModelOnly: modelOnly.kept.length,
      notIndexed: notIndexed.kept.length,
      notChecked: notCheckedBefore + (group?.count ?? 0),
      ignoredInModel,
      heldCodeEntries: codeOnly,
      suggestedToCheck: suggested.kept.length,
      ...(relationships
        ? {
            relationshipDifferences: relationships.in_graph_only.length,
            testsToCheck: relationships.tests_to_check.length,
            inferredToCheck: relationships.inferred_to_check?.length ?? 0,
            ignoredLinks: relationships.ignored?.length ?? 0,
          }
        : {}),
    },
    nouns
  );
  const sum = layer.summary;
  const out: LayerVerifyReport = {
    ...layer,
    ...status,
    status_text: `${status.status_text} ${staleSentence(elements.length + codeOnly, group?.count ?? 0)}`,
    ...(notChecked.length ? { not_checked: notChecked } : {}),
    buckets: {
      ...layer.buckets,
      matched: matched.kept,
      in_graph_only: graphOnly.kept,
      in_model_only: modelOnly.kept,
      not_indexed: notIndexed.kept,
      ...(layer.buckets.suggested_to_check ? { suggested_to_check: suggested.kept } : {}),
    },
    summary: {
      ...sum,
      matched_count: matched.kept.length,
      gap_count: graphOnly.kept.length,
      drift_count: modelOnly.kept.length,
      not_indexed_count: notIndexed.kept.length,
      elements_not_checked: sum.elements_not_checked + (group?.count ?? 0),
      ...(layer.buckets.suggested_to_check ? { suggested_to_check_count: suggested.kept.length } : {}),
      ...(relationships
        ? {
            relationships: {
              ...sum.relationships!,
              matched_count: relationships.matched.length,
              gap_count: relationships.in_graph_only.length,
              tests_to_check_count: relationships.tests_to_check.length,
              ...(sum.relationships!.inferred_to_check_count !== undefined || relationships.inferred_to_check
                ? { inferred_to_check_count: relationships.inferred_to_check?.length ?? 0 }
                : {}),
              ...(relationships.ignored ? { ignored_count: relationships.ignored.length } : {}),
            },
          }
        : {}),
    },
    ...(relationships ? { relationships } : {}),
  };
  if (relationships && !relationships.tests_to_check.length) delete out.tests_to_check_note;
  if (relationships && !relationships.inferred_to_check?.length) delete out.inferred_to_check_note;
  return { layer: out, row: { layer: layer.layer, elements: group?.count ?? 0, codeOnly, relationships: heldLinks } };
}
