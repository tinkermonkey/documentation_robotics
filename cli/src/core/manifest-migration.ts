/**
 * Moves the volatile data older dr versions wrote into manifest.yaml out of it (#1619): the
 * changeset history and the `reconciled` stamp become landing files (core/landings.ts), and the
 * per-type element counts and the `updated` timestamp are dropped, because the counts are worked
 * out when read and the timestamp is the latest landing's. The history is kept whole.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { Model } from "./model.js";
import { readChangesetHistoryEntry } from "./manifest.js";
import { landingFileNames } from "./landings.js";

/** What manifest.yaml still holds that the landing files and computed counts replace. */
export interface ManifestVolatileData {
  /** Readable history entries listed in the manifest (each becomes a landing file) */
  historyEntries: number;
  /** The manifest holds a `reconciled` stamp */
  reconciled: boolean;
  /** The manifest holds per-type element counts or an `updated` timestamp */
  counts: boolean;
}

/** What the manifest at projectRoot holds that an older dr wrote; null when it holds none. */
export async function manifestVolatileData(projectRoot: string): Promise<ManifestVolatileData | null> {
  let manifest: Record<string, unknown> | null;
  try {
    manifest = parse(
      await fs.readFile(path.join(projectRoot, "documentation-robotics", "model", "manifest.yaml"), "utf-8")
    ) as Record<string, unknown> | null;
  } catch {
    return null;
  }
  if (!manifest || typeof manifest !== "object") return null;
  const history = Array.isArray(manifest.changeset_history) ? manifest.changeset_history : [];
  const historyEntries = history.filter((raw) => readChangesetHistoryEntry(raw) !== null).length;
  const layers = (manifest.layers ?? {}) as Record<string, Record<string, unknown> | null>;
  const counts =
    "updated" in manifest || Object.values(layers).some((layer) => layer && typeof layer === "object" && "elements" in layer);
  const reconciled = manifest.reconciled !== undefined && manifest.reconciled !== null;
  if (historyEntries === 0 && !reconciled && !counts) return null;
  return { historyEntries, reconciled, counts };
}

/**
 * Write the landing files and the slimmer manifest: a load and a save that moves history, which
 * keeps every entry. `landingFiles` names the files it wrote, relative to the project root: they
 * go in the commit with the manifest (#2324).
 */
export async function moveManifestVolatileData(projectRoot: string): Promise<(ManifestVolatileData & { landingFiles: string[] }) | null> {
  const before = await manifestVolatileData(projectRoot);
  if (!before) return null;
  const had = new Set(await landingFileNames(projectRoot));
  const model = await Model.load(projectRoot, { lazyLoad: true });
  await model.saveManifest({ moveHistory: true });
  const landingFiles = [...(await landingFileNames(projectRoot))]
    .filter((file) => !had.has(file))
    .map((file) => path.join("documentation-robotics", "model", "landings", file))
    .sort();
  return { ...before, landingFiles };
}
