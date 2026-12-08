/**
 * Planned adds as the elements they would stage, checked against their types' schemas: the one
 * judgement of whether extraction can stage an add or must hand it to the agent as a
 * needs-attributes card. codebase_extract stages by it, and codebase_verify reads a symbol a project
 * rule held for Tier 0 by it (project-rules.ts), so both say the same of the same code.
 */
import { Element } from "../core/element.js";
import { Layer } from "../core/layer.js";
import { generateUUID } from "../utils/id-generator.js";
import { SchemaValidator } from "../validators/schema-validator.js";
import type { PlannedElement } from "./extraction-plan.js";

/** The element a planned add stages. */
export function elementOfAdd(add: PlannedElement, now: string): Element {
  const element = new Element({
    id: generateUUID(),
    path: add.id,
    spec_node_id: `${add.layer}.${add.type}`,
    layer_id: add.layer,
    type: add.type,
    name: add.name,
    description: add.description,
    attributes: add.attributes,
    metadata: { created_at: now, updated_at: now, version: 1 },
    layer: add.layer,
  });
  if (add.sourceReference) element.setSourceReference(add.sourceReference);
  return element;
}

/** Each add with its element and the schema's errors for it (none when it validates), layer by layer, each layer's in the order given. */
export async function validatePlannedAdds(
  adds: readonly PlannedElement[],
  now: string = new Date().toISOString()
): Promise<Array<{ add: PlannedElement; element: Element; errors: string[]; sentInvalid: string[] }>> {
  const validator = new SchemaValidator();
  const out = adds.map((add) => ({ add, element: elementOfAdd(add, now), errors: [] as string[], sentInvalid: [] as string[] }));
  const byLayer = new Map<string, typeof out>();
  for (const item of out) (byLayer.get(item.add.layer) ?? byLayer.set(item.add.layer, []).get(item.add.layer)!).push(item);
  for (const [layerName, items] of byLayer) {
    const layer = new Layer(layerName);
    for (const item of items) layer.addElement(item.element);
    const result = await validator.validateLayer(layer);
    const byId = new Map(items.map((item) => [item.add.id, item]));
    for (const e of result.errors) {
      const item = e.elementId ? byId.get(e.elementId) : undefined;
      if (!item) continue;
      // An error under /attributes/<name> for an attribute the add carries is a value that was
      // sent and is invalid; say so, with the value, instead of reading as one never sent (#1750).
      const name = /^\/attributes\/([^/]+)/.exec(e.location ?? "")?.[1];
      if (name !== undefined && name in item.add.attributes) {
        const detail = e.message.replace(/^Element '[^']*':\s*At \/attributes\/[^:]*:\s*/, "");
        const message = `attribute '${name}' was sent as ${JSON.stringify(item.add.attributes[name])} but is invalid: ${detail}`;
        item.sentInvalid.push(message);
        item.errors.push(message);
      } else item.errors.push(e.message);
    }
  }
  return [...byLayer.values()].flat();
}
