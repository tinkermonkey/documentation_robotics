/**
 * model_validate — run the 5-stage validation pipeline against the model.
 * Mirrors `dr validate`, reusing the shared Validator and ValidationFormatter.
 *
 * Sized to fit one tool result by default: whether the model is valid, the errors whole, and the
 * warnings counted by kind, layer and type. A model of a few thousand elements has hundreds of
 * warnings of about 400 characters each, nearly all of one or two kinds, and the few that matter
 * were lost among them (#1215). `warnings: [...]` lists the kinds named, `orphans: true` reports
 * orphans alone without running the pipeline, and `detail: "full"` returns every warning whole.
 *
 * Nothing is cut off: the list a call returns (errors, the warnings asked for, or orphans) is paged
 * with `limit` and `offset` (core/paging.ts). `valid`, the summary and every count are of the
 * whole set, whatever the page.
 *
 * `ids` and `changeset` narrow the errors, warnings and orphans to the elements named, or that a
 * changeset adds or updates, so a review asks "are my elements clean?" in one small call (#2020).
 * The pipeline still runs over the whole view (a rule about one element reads its neighbours); what
 * is kept are the issues about the elements asked for, and `valid` and every count are of those.
 */

import { z } from "zod";
import { baseArgument, changesetArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Model } from "../../core/model.js";
import { getAllLayerIds, isValidLayer } from "../../generated/layer-registry.js";
import { CLIError, ErrorCategory, findSimilar, formatValidOptions } from "../../utils/errors.js";
import { warningKind, type WarningKind } from "../../validators/model-warnings.js";
import { ValidationFormatter } from "../../validators/validation-formatter.js";
import type { ValidationIssue } from "../../validators/types.js";
import { getCliBundledSpecVersion, modelSpecStanding } from "../../utils/spec-version.js";
import { specReferenceNotice, specReferenceStanding } from "../../utils/spec-installer.js";
import { detailField, jsonResult, loadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";
import { assertChangesetsExist } from "./changeset-shared.js";
import { ChangesetGraph } from "../../core/changeset-graph.js";
import { StagingAreaManager } from "../../core/staging-area.js";
import { countByLayerAndType, modelView, orphanIds, validateView } from "./model-view.js";
import { nextPageHint, pageOf, pagingFields, wholePage } from "../../core/paging.js";
import { relationshipEndLayer } from "../../core/relationships.js";
import { regenerateLayerReports } from "../../commands/reports.js";

/** The kinds of warning `warnings` can list. */
const WARNING_KINDS: WarningKind[] = [
  "orphan",
  "no-source-reference",
  "no-document-reference",
  "no-description",
  "id-name-mismatch",
  "uncomposed-sketch",
  "schema",
  "semantic",
  "reference",
  "expected",
  "other",
];

/** Kinds that say one thing about one element: listed as ids, the message and fix given once. */
const PER_ELEMENT_KINDS = new Set<WarningKind>(["orphan", "no-source-reference", "no-document-reference", "no-description", "uncomposed-sketch"]);

/** Kinds whose count comes with the first few and the fix, so a small case is read in one call (#2382, #2443). */
const SAMPLED_KINDS = new Set<WarningKind>(["id-name-mismatch", "uncomposed-sketch"]);
const SAMPLE_SIZE = 5;

/** The default page of a warnings or orphans listing: about 8 KB of ids. */
export const VALIDATE_LIST_LIMIT = 150;

/** The default page of errors, each whole (about 400 characters): about 40 KB. */
export const VALIDATE_ERROR_LIMIT = 100;

const inputSchema = {
  layers: z.array(z.string()).optional().describe("Restrict validation to these layers. Omit to validate the whole model."),
  strict: z
    .boolean()
    .optional()
    .describe(
      "Also warn about elements with no description, and about motivation, business and product elements with no " +
        "reference to the document that states them. With strict, any warning makes valid false."
    ),
  warnings: z
    .array(z.string())
    .optional()
    .describe(
      "List the warnings of these kinds, e.g. [\"orphan\"] or [\"all\"]; the default only counts them. Kinds: " +
        `${WARNING_KINDS.join(", ")}. A kind about one element each (orphan, no-source-reference, ` +
        "no-document-reference, no-description, uncomposed-sketch) is listed as element ids, with its message and fix " +
        "once; id-name-mismatch as {id, name, gives}: the id the element's name gives now. The listing " +
        `is paged with limit and offset (${VALIDATE_LIST_LIMIT} a page by default) across the kinds named; layers narrows it. ` +
        "Errors are counted, not listed, in a warnings listing: call without warnings for them."
    ),
  orphans: z
    .boolean()
    .optional()
    .describe(
      "Return only the orphaned elements (no relationship and no cross-layer reference), counted by layer and type " +
        `and listed by id, paged with limit and offset (${VALIDATE_LIST_LIMIT} a page by default), without running validation. ` +
        "layers narrows it."
    ),
  ids: z
    .array(z.string())
    .optional()
    .describe(
      "Only the errors, warnings and orphans about these elements (ids, layer.type.name): valid, the counts and every " +
        "list are then of those elements, and the whole model is still what is checked. An id the model (as the view " +
        "has it) lacks is refused. With changeset, the elements of both."
    ),
  changeset: changesetArgument("Only the errors, warnings and orphans about the elements this changeset adds or updates (ID or name), checked " +
        "in the model as that changeset leaves it, active or not. valid, the counts and every list are then of those " +
        "elements. With ids, the elements of both."),
  base: baseArgument(
    "Validate the committed model only, ignoring the active changeset (the result's view says which model was checked). " +
      "Not with changeset, which asks for the model as that changeset leaves it."
  ),
  reports: z
    .literal(true)
    .optional()
    .describe(
      "Also regenerate the README and the 13 layer reports from the model on disk, as dr reports regenerate does, to the default location (model_reports writes them elsewhere). " +
        "A report whose only difference is its Generated: line is left alone; the answer's reports lists the files written and the stale ones removed. " +
        "The README's totals are then this call's totals."
    ),
  ...pagingFields(
    "items of the list the call returns (errors; the warnings named by warnings; orphans with orphans: true)",
    `${VALIDATE_ERROR_LIMIT} errors, ${VALIDATE_LIST_LIMIT} warnings or orphans`
  ),
  detail: detailField({ aliases: ["summary"] }).describe(
    "compact (default; summary is read as compact): validity, a page of errors whole, warnings counted by kind, layer and type. full: " +
      "everything in one result, unpaged: every error and warning whole (about 400 characters each), or with " +
      "warnings / orphans every match."
  ),
  rootPath: rootPathSchema,
};

export type ModelValidateArgs = z.infer<z.ZodObject<typeof inputSchema>>;

/** Says what the summary left out and how to get it. */
const SUMMARY_MORE =
  "Warnings are counted by kind, layer and type, not listed (id-name-mismatch and uncomposed-sketch also give their first few). Pass warnings: [\"<kind>\"] to list a kind " +
  "(paged; layers narrows it), orphans: true for orphans alone, or detail: \"full\" for every warning whole. " +
  "model_list with orphans: true lists orphaned elements with their names and descriptions.";

export async function modelValidateHandler(args: ModelValidateArgs): Promise<CallToolResult> {
  return runTool(async () => {
    const listed = listedKinds(args.warnings);
    await assertChangesetsExist(args.rootPath, [args.changeset]);
    const model = await loadModel(args.rootPath);
    // The reports are written from the model on disk (not a changeset's view), as `dr reports regenerate` does (#1658).
    const regenerated = args.reports ? await regenerateLayerReports(model.rootPath, () => undefined) : undefined;
    const reports = regenerated ? { reports: { written: regenerated.written, removed: regenerated.removed } } : {};
    const { model: whole, view } = await modelView(model, args.changeset, { base: args.base });
    let modelToValidate = whole;
    // The elements the call is about, when `ids` or `changeset` narrow it: refused before any checking if one is not in the view.
    const narrowing = await elementScope(model, whole, args);

    // Ends outside a `layers` scope that exist nowhere in the full model (see danglingOutOfScopeEnds).
    let outOfScopeIssues: Array<Omit<ValidationIssue, "severity">> = [];

    // `loadModel()` returns the full cached model (all layers), so a `layers` scope
    // is applied here rather than at load time. Copies the layers Map onto a new
    // object instead of mutating `model.layers` directly, since that Map is the
    // shared cached instance other tool calls read from.
    if (args.layers && args.layers.length > 0) {
      const unknownLayers = args.layers.filter((name) => !isValidLayer(name));
      if (unknownLayers.length > 0) {
        const validLayers = getAllLayerIds();
        const suggestions: string[] = [`Use a valid layer name: ${formatValidOptions(validLayers)}`];
        for (const unknown of unknownLayers) {
          const similar = findSimilar(unknown, validLayers, 3);
          if (similar.length > 0) suggestions.unshift(`Did you mean "${similar.join(" or ")}" instead of "${unknown}"?`);
        }
        throw new CLIError(`Unknown layer(s): ${unknownLayers.join(", ")}`, ErrorCategory.USER, suggestions);
      }

      const requestedLayers = new Set(args.layers);
      outOfScopeIssues = danglingOutOfScopeEnds(modelToValidate, requestedLayers);
      // Relationships stay whole, as in `dr validate --layers`, which loads only the requested
      // layers. `loadedLayerFilter` is what tells the validators that elements outside it were
      // left out on purpose: a relationship or reference whose other end lies outside the scope
      // is then skipped instead of reported as pointing at a missing element.
      modelToValidate = {
        ...modelToValidate,
        layers: new Map(
          Array.from(modelToValidate.layers.entries()).filter(([name]) => requestedLayers.has(name))
        ),
        loadedLayerFilter: [...requestedLayers],
      } as unknown as Model;
    }
    const full = args.detail === "full";
    const scope = args.layers && args.layers.length > 0 ? { layers: args.layers } : {};

    const paging = { limit: args.limit, offset: args.offset };

    // A checkout without .dr/spec (a fresh clone or worktree) validates the same: say so in one
    // line, with the step that installs it, so its absence isn't read as a cause of errors (#1168).
    const referenceNotice = specReferenceNotice(await specReferenceStanding(model.rootPath), "mcp", model.manifest.specVersion);
    const specReference = referenceNotice ? { specReference: referenceNotice } : {};

    const narrowedTo = narrowing ? { narrowedTo: narrowing.summary } : {};

    if (args.orphans) {
      const orphans = orphanIds(modelToValidate).filter((id) => !narrowing || narrowing.ids.has(id));
      const { items, page } = full ? wholePage(orphans) : pageOf(orphans, paging, VALIDATE_LIST_LIMIT);
      const next = nextPageHint("model_validate", "orphans", page);
      return jsonResult(
        {
          view,
          ...scope,
          ...narrowedTo,
          ...specReference,
          ...reports,
          orphanCount: orphans.length,
          byLayer: countByLayerAndType(orphans),
          orphanedElements: items,
          page: { of: "orphans", ...page },
          ...(next
            ? {
                more:
                  `${next} byLayer counts them all. layers narrows the list; model_list with orphans: true lists ` +
                  "them by layer and type with names and descriptions.",
              }
            : {}),
        },
        { compact: true }
      );
    }

    const result = await validateView(modelToValidate, { strict: args.strict });
    for (const issue of outOfScopeIssues) result.addError(issue);
    // What `ids` and `changeset` keep: the issues about those elements. The pipeline ran over the whole view.
    if (narrowing) {
      result.errors = result.errors.filter((issue) => keptWhenNarrowed(issue, narrowing.ids));
      result.warnings = result.warnings.filter((issue) => keptWhenNarrowed(issue, narrowing.ids));
    }

    // Includes acceptedGaps: informational, reported beside the result, never as errors or warnings.
    const formatted = narrowing
      ? narrowedFormat(ValidationFormatter.toJSON(result, modelToValidate), result, narrowing.ids)
      : ValidationFormatter.toJSON(result, modelToValidate);
    const valid = result.isValid() && !(args.strict && result.warnings.length > 0);
    const specVersion = specVersionNotice(model.manifest.specVersion);
    const header = { ...(specVersion ? { specVersion } : {}), ...specReference, ...reports, valid, view, ...scope, ...narrowedTo };

    // The whole report, as the tool returned it before the summary default.
    if (full && listed.length === 0) return jsonResult({ ...header, ...formatted, valid });

    const byKind = new Map<WarningKind, ValidationIssue[]>();
    for (const warning of result.warnings) {
      const kind = warningKind(warning);
      const ofKind = byKind.get(kind) ?? [];
      ofKind.push(warning);
      byKind.set(kind, ofKind);
    }
    // Counted over every warning, whatever the page.
    const warningCounts = [...byKind].map(([kind, issues]) => ({
      kind,
      count: issues.length,
      byLayer: countByLayerAndType(issues.map(issueId)),
      ...(SAMPLED_KINDS.has(kind)
        ? { first: issues.slice(0, SAMPLE_SIZE).map(listedAs), fix: issues[0]?.fixSuggestion }
        : {}),
    }));
    const errorsByLayer = countByLayerAndType(result.errors.map(issueId));
    const acceptedGaps = formatted.acceptedGaps ? { acceptedGaps: formatted.acceptedGaps } : {};

    // A warnings listing: the kinds named, paged as one list in the order named. Errors are
    // counted here and listed by the call without `warnings`, so each call pages one list.
    if (listed.length > 0) {
      const all = listed.flatMap((kind) => (byKind.get(kind) ?? []).map((issue) => ({ kind, issue })));
      const { items, page } = full ? wholePage(all) : pageOf(all, paging, VALIDATE_LIST_LIMIT);
      const next = nextPageHint("model_validate", "warnings of the kinds listed", page);
      return jsonResult(
        {
          ...header,
          summary: formatted.summary,
          ...(result.errors.length > 0
            ? {
                errorsByLayer,
                errorsMore: `${result.errors.length} errors are counted here, not listed: call model_validate without warnings for them.`,
              }
            : {}),
          warningCounts,
          warnings: listed.map((kind) =>
            listKind(
              kind,
              (byKind.get(kind) ?? []).length,
              items.filter((entry) => entry.kind === kind).map((entry) => entry.issue)
            )
          ),
          page: { of: "warnings", ...page },
          ...acceptedGaps,
          ...(next ? { more: `${next} count on each kind is its total; layers or fewer kinds narrow the list.` } : {}),
        },
        { compact: true }
      );
    }

    const { items: errors, page } = pageOf(result.errors, paging, VALIDATE_ERROR_LIMIT);
    const next = nextPageHint("model_validate", "errors", page);
    const more = [
      ...(next ? [`${next} errorsByLayer counts them all, and layers validates fewer layers.`] : []),
      ...(result.warnings.length > 0 ? [SUMMARY_MORE] : []),
    ];
    return jsonResult(
      {
        ...header,
        summary: formatted.summary,
        errors,
        page: { of: "errors", ...page },
        ...(page.returned < page.total ? { errorsByLayer } : {}),
        warningCounts,
        ...acceptedGaps,
        ...(more.length > 0 ? { more: more.join(" ") } : {}),
      },
      { compact: true }
    );
  });
}

/** The elements a call is narrowed to, and what it says of them. */
interface ElementScope {
  ids: Set<string>;
  summary: Record<string, unknown>;
}

/**
 * The elements `ids` and `changeset` name: the ids given (each must be in the view) and what the
 * changeset adds or updates. Undefined when neither is given. An id the view lacks is refused,
 * because a mistyped id would read as an element with nothing wrong with it.
 */
async function elementScope(model: Model, view: Model, args: ModelValidateArgs): Promise<ElementScope | undefined> {
  const asked = [...new Set((args.ids ?? []).filter((id) => id.length > 0))];
  if (asked.length === 0 && !args.changeset) return undefined;
  const ids = new Set<string>();

  const known = new Set<string>();
  for (const layer of view.layers.values()) {
    for (const element of layer.listElements()) known.add(element.path || element.id);
  }
  const unknown = asked.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    const suggestions = unknown.flatMap((id) => {
      const similar = findSimilar(id, [...known], 3);
      return similar.length > 0 ? [`Did you mean ${similar.join(" or ")} instead of "${id}"?`] : [];
    });
    throw new CLIError(`Not in the model as this call's view has it: ${unknown.join(", ")}`, ErrorCategory.NOT_FOUND, [
      ...suggestions,
      'Use "model_search" to find an element by name or id',
    ]);
  }
  for (const id of asked) ids.add(id);

  let changeset: Record<string, unknown> | undefined;
  if (args.changeset) {
    const loaded = await new StagingAreaManager(model.rootPath, model).resolve(args.changeset);
    if (!loaded) throw new CLIError(`Changeset ${args.changeset} not found`, ErrorCategory.NOT_FOUND, ['Use "changeset_list" to see the staged changesets']);
    const changed = (await ChangesetGraph.build(model, loaded)).changedElements().filter((e) => e.status === "added" || e.status === "updated");
    for (const element of changed) ids.add(element.id);
    changeset = { id: loaded.id, name: loaded.name, added: changed.filter((e) => e.status === "added").length, updated: changed.filter((e) => e.status === "updated").length };
  }

  const note =
    "Only the errors, warnings and orphans about these elements are kept; the whole view was checked, and valid and every count are of those elements.";
  return {
    ids,
    summary: { elements: ids.size, ...(asked.length > 0 ? { ids: asked.length } : {}), ...(changeset ? { changeset } : {}), note },
  };
}

/** The validation JSON for a call narrowed to some elements: the counts of those elements, not of the model. */
/**
 * An issue survives `ids` / `changeset` when it is about one of those elements, or when it is about the run itself
 * (layer "system": a stage could not run, so the answer is not whole): dropping those would read as valid.
 */
export function keptWhenNarrowed(issue: { elementId?: string; layer?: string }, ids: Set<string>): boolean {
  if (issue.layer === "system" && !issue.elementId) return true;
  return !!issue.elementId && ids.has(issue.elementId);
}

function narrowedFormat(whole: Record<string, unknown>, result: { errors: unknown[]; warnings: unknown[] }, ids: Set<string>): Record<string, unknown> {
  const orphans = ((whole.orphanedElements as string[] | undefined) ?? []).filter((id) => ids.has(id));
  const { layerStats: _layers, relationshipsByPredicate: _predicates, acceptedGaps: _gaps, ...rest } = whole;
  return {
    ...rest,
    summary: {
      totalElements: ids.size,
      errorCount: result.errors.length,
      warningCount: result.warnings.length,
      orphanedCount: orphans.length,
      layersValidated: new Set([...ids].map((id) => id.split(".")[0])).size,
    },
    orphanedElements: orphans,
  };
}

/** The kinds `warnings` names (`all` is every kind), refusing one that is not a kind. */
function listedKinds(requested: string[] | undefined): WarningKind[] {
  if (!requested || requested.length === 0) return [];
  if (requested.includes("all")) return WARNING_KINDS;
  const unknown = requested.filter((kind) => !(WARNING_KINDS as string[]).includes(kind));
  if (unknown.length > 0) {
    const suggestions = unknown.flatMap((kind) => {
      const similar = findSimilar(kind, WARNING_KINDS, 3);
      return similar.length > 0 ? [`Did you mean "${similar.join(" or ")}" instead of "${kind}"?`] : [];
    });
    throw new CLIError(`Unknown warning kind(s): ${unknown.join(", ")}`, ErrorCategory.USER, [
      ...suggestions,
      `Kinds: ${formatValidOptions(WARNING_KINDS)}, or "all"`,
    ]);
  }
  return [...new Set(requested)] as WarningKind[];
}

/** The id an issue is counted under: its element's, else a placeholder in its layer. */
function issueId(issue: ValidationIssue): string {
  return issue.elementId && issue.elementId.includes(".") ? issue.elementId : `${issue.layer}.(no element)`;
}

/**
 * One kind in a warnings listing: its total, and the warnings of it on this page (element ids for a
 * per-element kind with the message and fix once, the issues whole for any other).
 */
function listKind(kind: WarningKind, count: number, onPage: ValidationIssue[]): Record<string, unknown> {
  const base = { kind, count };
  if (onPage.length === 0) return base;
  const mismatch = kind === "id-name-mismatch";
  if (!mismatch && !PER_ELEMENT_KINDS.has(kind)) return { ...base, issues: onPage };
  return {
    ...base,
    means: mismatch
      ? "the element's name no longer gives its id: name is what it has, gives the id that name gives"
      : onPage[0].message.replace(/^Element '[^']*' /, ""),
    ...(onPage[0].fixSuggestion ? { fix: onPage[0].fixSuggestion } : {}),
    elements: onPage.map(listedAs),
  };
}

/** A warning as a list of its kind names it: the element's id, with the rename it would take for a mismatched id. */
function listedAs(issue: ValidationIssue): unknown {
  return issue.rename ? { id: issue.elementId, ...issue.rename } : issue.elementId;
}

/**
 * One line when the model's spec version isn't the one this server validates against: errors
 * from a version gap read as model errors otherwise
 */
function specVersionNotice(modelSpecVersion: string | undefined): string | null {
  const bundled = getCliBundledSpecVersion();
  switch (modelSpecStanding(modelSpecVersion)) {
    case "behind":
      return `The model is at spec v${modelSpecVersion}; this validation is against v${bundled}. project_upgrade previews the migration.`;
    case "ahead":
      return `The model is at spec v${modelSpecVersion}, newer than the v${bundled} this server validates against. The dr plugin needs updating to validate it.`;
    default:
      return null;
  }
}

/**
 * The relationships and references that leave a `layers` scope and point at an element that
 * exists nowhere in the model. The validators skip an end outside the scope (as `dr validate
 * --layers` does, having loaded only those layers); the MCP server holds the whole model, so it
 * can still tell a real dangling end from one that is merely out of scope. A relationship with
 * both ends outside the scope isn't looked at, as in the CLI.
 */
function danglingOutOfScopeEnds(model: Model, scope: Set<string>): Array<Omit<ValidationIssue, "severity">> {
  const known = new Set<string>();
  for (const layer of model.layers.values()) {
    for (const element of layer.listElements()) {
      known.add(element.id);
      if (element.path) known.add(element.path);
    }
  }
  // The layer the reference validator reads from a target (reference-validator.ts
  // extractLayerFromId): a known layer the id starts with, else its first segment.
  const referenceLayerOf = (id: string) => {
    const separator = id.includes(".") ? "." : "-";
    const layer = [...getAllLayerIds()]
      .sort((a, b) => b.length - a.length)
      .find((name) => id.startsWith(name + separator));
    return layer ?? id.split(separator)[0] ?? "";
  };
  const issues: Array<Omit<ValidationIssue, "severity">> = [];

  for (const rel of model.relationships.getAll()) {
    // The layer of each end, as the relationship validator reads it: from a dotted id, or from the
    // layers the row records for an end named by UUID (#1259). An end neither places is looked up,
    // and reported, by the relationship validator whatever the scope.
    const sourceLayer = relationshipEndLayer(rel, "source");
    const targetLayer = relationshipEndLayer(rel, "target");
    if (!sourceLayer || !targetLayer) continue;
    const sourceIn = scope.has(sourceLayer);
    const targetIn = scope.has(targetLayer);
    if (sourceIn === targetIn) continue; // both in scope: the validators check it; neither: skipped
    const [end, role] = sourceIn ? [rel.target, "target"] : [rel.source, "source"];
    if (known.has(end)) continue;
    issues.push({
      layer: rel.layer || sourceLayer,
      elementId: end,
      message: `[Relationship Schema]: Relationship ${role} element '${end}' not found (outside the validated layers, and not in the model)`,
      category: "reference",
    });
  }

  for (const [layerName, layer] of model.layers) {
    if (!scope.has(layerName)) continue;
    for (const element of layer.listElements()) {
      for (const ref of element.references ?? []) {
        const destination = ref.target;
        if (!destination || destination.startsWith("@") || scope.has(referenceLayerOf(destination)) || known.has(destination)) continue;
        issues.push({
          layer: layerName,
          elementId: element.path || element.id,
          message: `Broken reference: target '${destination}' does not exist (outside the validated layers, and not in the model)`,
          fixSuggestion: `Remove reference or create element '${destination}'`,
          category: "reference",
        });
      }
    }
  }
  return issues;
}

export const modelValidateTool: McpToolDefinition<typeof inputSchema> = {
  name: "model_validate",
  description:
    "Run the full schema/naming/reference/semantic/relationship validation pipeline against the model, as the active " +
    "changeset leaves it (view says which). The default fits one result: valid, a page of errors whole, and the " +
    "warnings counted by kind, layer and type. warnings: [\"<kind>\"] lists a kind as element ids, orphans: true " +
    'reports the orphaned elements alone, and detail: "full" returns everything whole. The list a call returns is ' +
    `paged, never cut off: limit and offset (default ${VALIDATE_ERROR_LIMIT} errors, ${VALIDATE_LIST_LIMIT} warnings or orphans), ` +
    "with page.total the true count and page.nextOffset the next page; valid and every count are of the whole " +
    "model. Motivation, business and product elements are not asked for a source reference: they have no " +
    "implementation to point at. Two warnings a landing also gives: id-name-mismatch, an element whose name no longer " +
    "gives its id (an id an earlier naming rule gave does not count), and uncomposed-sketch, a test case sketch no " +
    "testing.testcoveragetarget composes; their counts come with the first few and the fix. specReference is there only when the checkout's .dr/spec is behind the model's spec " +
    "(a checkout with none says nothing): a per-checkout copy for tools that read it, not a problem with the model, and validation is " +
    "unaffected. project_status reports the same copy as spec.reference. project_upgrade refreshes it: preview first, then, once the " +
    "user approves, apply: true with modelOnly: true, which writes nothing else outside the model (a model behind " +
    "the spec is migrated too). reports: true also regenerates the README and layer reports from the model on disk, leaving one that differs only in its Generated: line as it is.",
  inputSchema,
  writes: (args) => args.reports === true,
  handler: modelValidateHandler,
};
