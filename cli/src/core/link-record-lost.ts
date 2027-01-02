/**
 * Whether an id still has the element it had when a plan was made (#2866).
 *
 * A staged link says which elements it was made on. Versions before 0.26.0 drop that when they write to the plan, and only
 * the dotted ids are left. The plan's base index (changeset-base-index.ts) has the content each id had when the plan was
 * made, and that can still show it. It holds no stored ids, so what it doesn't show is not known.
 */

import type { BaseIndex } from "./changeset-base-index.js";
import { createdAt } from "./landing-merge.js";
import type { LayerSource } from "./link-ends.js";
import { namesShareAnId } from "../utils/id-generator.js";

type ElementRecord = Record<string, unknown>;

/** What may have become of the element an id had, for a refusal to say, asked for a link staged at `stagedAt`. */
export interface SinceMade {
  /** Undefined where the id is shown to have it still. */
  since: (id: string, stagedAt?: string) => string | undefined;
  /** Undefined unless it is shown that the base gave the id to another. */
  given: (id: string, stagedAt?: string) => string | undefined;
}

/** Reads what these ids have had since the plan was made, from its base index (none recorded: nothing is shown). */
export async function sinceMade(model: LayerSource, index: BaseIndex | undefined, ids: Iterable<string>): Promise<SinceMade> {
  const [{ contentHash }, { elementFromRecord }] = await Promise.all([import("./changeset-base-index.js"), import("./changeset-graph.js")]);
  const now = new Map<string, { record: ElementRecord; hash: string }>();
  for (const layer of new Set([...ids].map((id) => id.split(".")[0]))) {
    for (const element of (await model.getBaseLayer(layer))?.listElements?.() ?? []) {
      const record = element.toJSON() as ElementRecord;
      now.set(element.path, { record, hash: contentHash(elementFromRecord(record, layer, element.path)) });
    }
  }
  const then = index?.elements ?? {};
  // Re-baselined after the link was staged, the index says what the ids have had only since.
  const isOfThePlan = (stagedAt?: string) => !!index && !(index.rebaselined && Date.parse(index.rebaselined.at) > Date.parse(stagedAt ?? ""));
  const isUnchanged = (id: string) => now.get(id)?.hash === then[id];
  const wasThere = (record: ElementRecord) => Date.parse(String(createdAt(record))) <= Date.parse(index?.captured ?? "");
  const typeOf = (id: string) => id.split(".", 2).join(".");
  const isNamed = (id: string, by: string) => namesShareAnId(id.split(".")[0], id.split(".")[1], id.split(".").slice(2).join("."), String(now.get(by)?.record.name ?? ""));
  const others = (id: string, among: Iterable<string>) => [...among].filter((other) => other !== id && typeOf(other) === typeOf(id));
  // The one it had, wherever that is now, has the same content, or the name its id was made from.
  const withItsContent = (id: string) => (then[id] ? others(id, now.keys()).filter((other) => now.get(other)!.hash === then[id]) : []);
  const says = (id: string, isKnown: boolean): string => {
    const byName = (other: string) => !isNamed(id, id) && isNamed(id, other);
    const elsewhere = others(id, now.keys()).filter((other) => byName(other) || (!then[other] && wasThere(now.get(other)!.record)));
    const same = withItsContent(id);
    const may = (!isKnown ? [] : same.length > 0 ? same : elsewhere).map((other) => `"${now.get(other)!.record.name}" (${other})`).join(" or ");
    return `${now.has(id) ? `"${now.get(id)!.record.name}"` : "nothing"} has that id now${may ? `, and the one it had may be ${may}` : ""}`;
  };
  return {
    since(id, stagedAt) {
      const [held, isKnown] = [now.get(id), isOfThePlan(stagedAt)];
      if (isKnown && held && isUnchanged(id)) return undefined;
      // Edited since, it is the same element where no other could have come to the id: it was there by then, and each other
      // element of its type is where it was.
      if (isKnown && held && then[id] && wasThere(held.record) && others(id, Object.keys(then)).every(isUnchanged)) return undefined;
      return says(id, isKnown);
    },
    given(id, stagedAt) {
      const held = now.get(id);
      if (!isOfThePlan(stagedAt) || !held || !then[id] || isUnchanged(id)) return undefined;
      const isRenamed = !isNamed(id, id);
      const cameFrom = (other: string) => then[other] === held.hash || (isRenamed && isNamed(other, id) && !isNamed(other, other));
      const isAnother = withItsContent(id).length > 0 || others(id, Object.keys(then)).some(cameFrom) || (isRenamed && !wasThere(held.record));
      return isAnother ? says(id, true) : undefined;
    },
  };
}
