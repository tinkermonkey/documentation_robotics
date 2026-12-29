/**
 * Canonical layer names and ordering for the 13-layer architecture model.
 * This is the source of truth for layer naming and ordering.
 */

import { findSimilar, formatValidOptions } from "../utils/errors.js";

export const CANONICAL_LAYER_NAMES = [
  'motivation',
  'business',
  'product',
  'security',
  'application',
  'technology',
  'api',
  'data-model',
  'data-store',
  'ux',
  'navigation',
  'apm',
  'testing'
] as const;

export type CanonicalLayerName = (typeof CANONICAL_LAYER_NAMES)[number];

/**
 * Layers that state why the system exists; every change should trace to one of them, and their
 * elements have no implementation to point a source reference at.
 */
export const INTENT_LAYERS: ReadonlySet<string> = new Set(["motivation", "business", "product"]);

/**
 * Get the numeric order of a layer (1-13)
 */
export function getLayerOrder(layerName: string): number {
  const index = CANONICAL_LAYER_NAMES.indexOf(layerName as CanonicalLayerName);
  return index >= 0 ? index + 1 : -1;
}

/**
 * Get layer name by numeric order (1-13)
 */
export function getLayerByOrder(order: number): string | undefined {
  if (order < 1 || order > CANONICAL_LAYER_NAMES.length) {
    return undefined;
  }
  return CANONICAL_LAYER_NAMES[order - 1];
}

/**
 * Check if a layer name is valid (type predicate for compile-time narrowing)
 */
export function isValidLayerName(name: string): name is CanonicalLayerName {
  return CANONICAL_LAYER_NAMES.includes(name as CanonicalLayerName);
}

/**
 * Whether a name is a layer: one of the 13, or one the model holds. A canonical layer the model has nothing in has no
 * folder, so Model.getLayer() alone says it is missing (#2728). Ask after loading it: inside a changeset getLayer()
 * projects any name.
 */
export function isLayerName(name: string, modelLayers: readonly string[]): boolean {
  return isValidLayerName(name) || modelLayers.includes(name);
}

/** What a refusal of a name that is no layer suggests: the nearest names, then every name. */
export function layerSuggestions(name: string): string[] {
  const layers = [...CANONICAL_LAYER_NAMES];
  const similar = findSimilar(name, layers, 3);
  return [...(similar.length > 0 ? [`Did you mean: ${similar.join(" or ")}?`] : []), `Use a valid layer name: ${formatValidOptions(layers)}`];
}
