/**
 * Renamed attribute values for `dr upgrade`.
 *
 * When the spec renames an enum value (technology.node.nodeType `kubernetes-cluster` became
 * `cluster` in 0.19.0), an element that still carries the old value fails schema validation. The
 * rewrite is one to one, so the migration makes it: on the model's elements and on the element
 * payloads (`before` and `after`) of staged changesets, so a staged add or update doesn't bring the
 * old value back when it lands. RENAMED_ATTRIBUTE_VALUES lists the renames; a later one adds a row.
 * It is idempotent: a model with no old value is left as it is.
 */
import { readdir } from "fs/promises";
import type { Model } from "./model.js";
import type { Change } from "./changeset.js";
import { CANONICAL_LAYER_NAMES } from "./layers.js";
import { isChangesetFolder, StagedChangesetStorage } from "./staged-changeset-storage.js";
import { FileLock } from "../utils/file-lock.js";
import { getErrorMessage } from "../utils/errors.js";

/** Spec node id -> attribute -> old value -> new value */
export type RenamedValueTable = Record<string, Record<string, Record<string, string>>>;

export const RENAMED_ATTRIBUTE_VALUES: RenamedValueTable = {
  // Context Studio 437c1939 (spec 0.19.0): nodeType is named by role, not product; `cluster` also
  // covers ECS, Nomad, Swarm and database clusters
  "technology.node": { nodeType: { "kubernetes-cluster": "cluster" } },
};

export interface RenamedValueChange {
  /** The element's path (its id when it has none), or the staged change's element */
  element: string;
  specNodeId: string;
  attribute: string;
  from: string;
  to: string;
  /** The changeset's directory id, for a staged change */
  changeset?: string;
}

export interface ValueMigrationResult {
  layersModified: number;
  changesetsModified: number;
  changes: RenamedValueChange[];
  errors: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The attributes object with the table's renames applied, and what each rename was; null when none applies */
function rename(
  attributes: unknown,
  rows: Record<string, Record<string, string>> | undefined
): { attributes: Record<string, unknown>; renamed: Array<{ attribute: string; from: string; to: string }> } | null {
  if (!rows || !isRecord(attributes)) return null;
  const renamed: Array<{ attribute: string; from: string; to: string }> = [];
  const out = { ...attributes };
  for (const [attribute, values] of Object.entries(rows)) {
    const current = out[attribute];
    if (typeof current === "string" && Object.prototype.hasOwnProperty.call(values, current)) {
      out[attribute] = values[current];
      renamed.push({ attribute, from: current, to: values[current] });
    }
  }
  return renamed.length > 0 ? { attributes: out, renamed } : null;
}

export async function migrateRenamedValues(
  model: Model,
  table: RenamedValueTable = RENAMED_ATTRIBUTE_VALUES,
  options: { dryRun?: boolean } = {}
): Promise<ValueMigrationResult> {
  const result: ValueMigrationResult = { layersModified: 0, changesetsModified: 0, changes: [], errors: [] };
  const rows = new Map(Object.entries(table).map(([type, attributes]) => [type.toLowerCase(), attributes]));
  if (rows.size === 0) return result;

  for (const layerName of CANONICAL_LAYER_NAMES) {
    if (!model.layers.has(layerName)) await model.loadLayer(layerName);
  }

  const elementTypes = new Map<string, string>();
  for (const layer of model.layers.values()) {
    let changed = false;
    for (const element of layer.listElements()) {
      const specNodeId = (element.spec_node_id || `${layer.name}.${element.type}`).toLowerCase();
      elementTypes.set(element.id, specNodeId);
      if (element.path) elementTypes.set(element.path, specNodeId);
      const found = rename(element.attributes, rows.get(specNodeId));
      if (!found) continue;
      for (const r of found.renamed) result.changes.push({ element: element.path || element.id, specNodeId, ...r });
      if (options.dryRun) continue;
      element.attributes = found.attributes;
      if (layer.updateElement(element)) changed = true;
      else result.errors.push(`${element.path || element.id}: could not rewrite ${found.renamed.map((r) => r.attribute).join(", ")}`);
    }
    if (changed) result.layersModified++;
  }

  const storage = new StagedChangesetStorage(model.rootPath);
  let entries: string[] = [];
  try {
    entries = (await readdir(storage.getChangesetsDir(), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && isChangesetFolder(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
  }

  for (const id of entries) {
    try {
      await new FileLock(storage.getChangesetPath(id)).withLock(async () => {
        const changeset = await storage.load(id);
        if (!changeset || changeset.status !== "staged") return;
        const report: RenamedValueChange[] = [];
        const rewritten = changeset.changes.map((change) => {
          if (change.type !== "add" && change.type !== "update" && change.type !== "delete") return change;
          const out: Change = { ...change };
          for (const key of ["before", "after"] as const) {
            const payload = change[key];
            if (!isRecord(payload)) continue;
            const specNodeId = (
              typeof payload.spec_node_id === "string" && payload.spec_node_id
                ? payload.spec_node_id
                : typeof payload.type === "string" && payload.type
                  ? `${typeof payload.layer_id === "string" && payload.layer_id ? payload.layer_id : change.layerName}.${payload.type}`
                  : elementTypes.get(change.elementId)
            )?.toLowerCase();
            const found = specNodeId ? rename(payload.attributes, rows.get(specNodeId)) : null;
            if (!found || !specNodeId) continue;
            (out as unknown as Record<string, unknown>)[key] = { ...payload, attributes: found.attributes };
            for (const r of found.renamed) {
              if (!report.some((x) => x.attribute === r.attribute && x.from === r.from)) {
                report.push({ element: change.elementId, specNodeId, changeset: id, ...r });
              }
            }
          }
          return out;
        });
        if (report.length === 0) return;
        result.changes.push(...report);
        if (options.dryRun) return;
        changeset.changes = rewritten;
        changeset.updateModified();
        await storage.save(changeset);
        result.changesetsModified++;
      });
    } catch (error) {
      result.errors.push(`Failed to rewrite renamed values in staged changeset '${id}': ${getErrorMessage(error)}; fix or delete the changeset and run the upgrade again`);
    }
  }
  return result;
}

/** "technology.node.nodeType kubernetes-cluster -> cluster (2)" */
export function summarizeRenamedValues(changes: RenamedValueChange[]): string {
  const counts = new Map<string, number>();
  for (const c of changes) {
    const key = `${c.specNodeId}.${c.attribute} ${c.from} -> ${c.to}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([key, n]) => `${key} (${n})`).join("; ");
}
