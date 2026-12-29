/**
 * The warnings `dr validate` adds after the validation pipeline: orphaned elements, elements with no
 * source reference, elements whose name no longer gives their id (#2382) and test case sketches no
 * coverage target composes (#2443). The Validator doesn't raise them, so a caller that wants the same
 * warning count as `dr validate` adds them with this.
 *
 * `model_validate` passes `exemptIntentLayers` (#1215): an element of an intent layer (motivation,
 * business, product) states why the system exists and has no implementation to point at, so it is
 * not asked for one. Under `strict` it is asked for the document that states it instead.
 */

import { findAcceptedGap, isFlaggedGap, type AcceptedGap } from "../core/accepted-gaps.js";
import { INTENT_LAYERS } from "../core/layers.js";
import type { Model } from "../core/model.js";
import { existingElementsIn, idTheNameGives } from "../utils/id-generator.js";
import { ValidationFormatter } from "./validation-formatter.js";
import type { ValidationIssue, ValidationResult } from "./types.js";

export interface ModelWarningOptions {
  /**
   * Leave intent-layer elements out of the source-reference check. Default false: every element
   * is checked, as `dr validate` does.
   */
  exemptIntentLayers?: boolean;
  /**
   * Also warn about elements with no description and, with `exemptIntentLayers`, about
   * intent-layer elements with no reference to the document that states them.
   */
  strict?: boolean;
}

/**
 * What a warning is about, for counting and listing warnings by kind: one of the kinds added here,
 * else the category the validator gave it, else `other`.
 */
export type WarningKind =
  | "orphan"
  | "no-source-reference"
  | "no-document-reference"
  | "no-description"
  | "id-name-mismatch"
  | "uncomposed-sketch"
  | "schema"
  | "semantic"
  | "reference"
  | "expected"
  | "other";

/** The calls that answer the two warnings a landing gives too, so every door says the same one. */
export const RENAME_FIX =
  "model_update {id, name, renameId: true} renames it, with its relationships; leave the id if that was meant";
export const COMPOSE_FIX =
  'relationship_add {source: "testing.testcoveragetarget.<name>", predicate: "composes", target: "<sketch id>"} ' +
  "(relationships: [...] for several; for JavaScript and TypeScript tests codebase_tests suggests a coverage target for each); " +
  "gap_accept on the sketch records one that needs none";

/**
 * The test case sketches among `sketches` that no coverage target composes (#2443), leaving out
 * those that accept having none (gap_accept). `relationships` name their ends by element id.
 */
export function uncomposedSketches<T extends { id: string; acceptedGaps?: readonly AcceptedGap[] }>(
  sketches: readonly T[],
  relationships: Iterable<{ source: string; predicate: string; target: string }>
): T[] {
  const composed = new Set<string>();
  for (const { source, predicate, target } of relationships) {
    if (predicate === "composes" && source.startsWith("testing.testcoveragetarget.")) composed.add(target);
  }
  return sketches.filter((s) => {
    if (composed.has(s.id)) return false;
    // A flagged gap says the link applies and is missing, so the sketch is still named.
    const gap = findAcceptedGap(s.acceptedGaps, "in", "composes", "testing.testcoveragetarget");
    return !gap || isFlaggedGap(gap);
  });
}

export function warningKind(issue: Pick<ValidationIssue, "category">): WarningKind {
  return issue.category ?? "other";
}

export function addModelWarnings(result: ValidationResult, model: Model, options: ModelWarningOptions = {}): void {
  const stats = ValidationFormatter.calculateStats(model);
  for (const orphanId of stats.orphanedElements) {
    result.addWarning({
      message: `Element '${orphanId}' is orphaned (no cross-layer references or intra-layer relationships)`,
      layer: orphanId.split(".")[0] ?? "",
      elementId: orphanId,
      category: "orphan",
      fixSuggestion: "Add cross-layer references or relationships to connect this element to the rest of the model",
    });
  }
  for (const [layerName, layer] of model.layers) {
    const intent = options.exemptIntentLayers === true && INTENT_LAYERS.has(layerName);
    for (const element of layer.listElements()) {
      const elementId = element.path || element.id;
      if (!element.source_reference) {
        if (!intent) {
          result.addWarning({
            message: `Element '${elementId}' has no source reference`,
            layer: layerName,
            elementId,
            category: "no-source-reference",
            fixSuggestion: "Add a source_reference with provenance to link this element to its implementation",
          });
        } else if (options.strict) {
          result.addWarning({
            message: `Element '${elementId}' has no document reference`,
            layer: layerName,
            elementId,
            category: "no-document-reference",
            fixSuggestion:
              `A ${layerName} element has no implementation to point at. If a document states it, add a ` +
              "source_reference to that document",
          });
        }
      }
      if (options.strict && (!element.description || element.description.trim() === "")) {
        result.addWarning({
          message: `Element '${elementId}' has no description`,
          layer: layerName,
          elementId,
          category: "no-description",
          fixSuggestion: "Add a description to document what this element represents",
        });
      }
    }
  }

  const elements = [...model.layers].flatMap(([layer, l]) =>
    l.listElements().map((e) => ({ id: e.path || e.id, uuid: e.id, layer, type: e.type, name: e.name, acceptedGaps: e.acceptedGaps() }))
  );
  const existing = existingElementsIn(elements);
  for (const { id, layer, type, name } of elements) {
    const gives = idTheNameGives({ id, layer, type, name }, existing);
    if (!gives) continue;
    result.addWarning({
      message: `Element '${id}' is named "${name}", which gives the id ${gives}`,
      layer,
      elementId: id,
      category: "id-name-mismatch",
      rename: { name, gives },
      fixSuggestion: RENAME_FIX,
    });
  }
  const sketches = elements.filter((e) => e.layer === "testing" && e.type === "testcasesketch");
  // A relationship may name an element by its UUID.
  const idOf = new Map(elements.map((e) => [e.uuid, e.id]));
  const links = model.relationships
    .getAll()
    .map((r) => ({ source: idOf.get(r.source) ?? r.source, predicate: r.predicate, target: idOf.get(r.target) ?? r.target }));
  for (const { id, layer } of uncomposedSketches(sketches, links)) {
    result.addWarning({
      message: `Element '${id}' is composed by no testing.testcoveragetarget`,
      layer,
      elementId: id,
      category: "uncomposed-sketch",
      fixSuggestion: COMPOSE_FIX,
    });
  }
}
