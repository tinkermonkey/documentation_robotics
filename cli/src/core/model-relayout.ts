/**
 * Lay a model's element files out as dr writes them, in id order, data unchanged (#1439, #2286).
 *
 * dr's layout (`stringifyDrYaml`, dr-yaml.ts) keeps each long string on its key's line and quotes
 * as prettier does (#1246), and a layer file's entries are in key order (layer-file-text.ts), so
 * branches that add elements to one layer merge. A file an earlier dr wrote (long strings folded at
 * 80 columns, entries in the order they were added) keeps that layout and order through landings:
 * dr writes it per entry, changing only the entries a landing touches (#2118). Only
 * relayoutModelFiles reorders and re-lays out a whole file: project_upgrade with relayout: true and
 * `dr upgrade --relayout` run it as a step of its own, previewed with dryRun, so it is committed
 * apart; without it an upgrade only counts the files, and project_status says how many are not in
 * id order (unsortedLayerFiles).
 *
 * Only the element files (`documentation-robotics/model/NN_layer/*.yaml`) are rewritten: dr writes
 * the manifest and relationships.yaml whole on every change. A file is only rewritten when its
 * new text parses to the same data, as YAML reads it: comments are dropped (as any dr write of the
 * file drops them), and a value YAML reads as a number is written as that number.
 */

import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import yaml from "yaml";
import { stringifyDrYaml } from "./dr-yaml.js";
import { layerKeysInOrder, sortLayerEntries } from "./layer-file-text.js";
import { writeFile } from "../utils/file-io.js";

const LAYER_FOLDER = /^\d{2}_/;
const YAML_FILE = /\.ya?ml$/;

export interface RelayoutResult {
  /** Element files looked at */
  total: number;
  /** Element files not in dr's layout or not in id order (re-laid out unless dryRun), relative to the project root, in order */
  files: string[];
  /** Those of them whose entries are not in id order (sorted by the relayout) */
  unsorted: string[];
  /** Files left alone because they don't parse, or because re-laying them out would change their data */
  skipped: Array<{ file: string; reason: string }>;
}

/**
 * The text dr would write for a file, with the data it holds, its top-level keys in id order; why
 * it is left alone; or null when it is already in dr's layout and order. Data is as YAML reads it:
 * comments are not data, and a value YAML reads as a number is written as that number (`1.10`
 * becomes `1.1`). Key order is not data, so the check that the data is unchanged holds for a file
 * the relayout sorts. `stringify` is dr's writer.
 */
export function relaidOut(
  text: string,
  stringify: (value: unknown) => string = stringifyDrYaml
): { text: string; data: unknown } | { skip: string } | null {
  let data: unknown;
  try {
    data = yaml.parse(text);
  } catch (error) {
    return { skip: `it does not parse: ${error instanceof Error ? error.message : String(error)}` };
  }
  // An empty or comment-only file has nothing to lay out
  if (data === null || data === undefined) return null;
  const ordered = data && typeof data === "object" && !Array.isArray(data) ? sortLayerEntries(data as Record<string, unknown>) : data;
  const next = stringify(ordered);
  if (next === text) return null;
  if (!isDeepStrictEqual(yaml.parse(next), data)) return { skip: "re-laying it out would change its data" };
  return { text: next, data };
}

async function layerFolders(modelDir: string): Promise<string[]> {
  try {
    const entries = await readdir(modelDir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() && LAYER_FOLDER.test(entry.name)).map((entry) => entry.name).sort();
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * Re-lays out every element file of the model at projectRoot that is not in dr's layout or not in
 * id order, sorting its entries by key, or with dryRun only lists them.
 */
export async function relayoutModelFiles(projectRoot: string, options: { dryRun?: boolean } = {}): Promise<RelayoutResult> {
  const modelDir = join(projectRoot, "documentation-robotics", "model");
  const result: RelayoutResult = { total: 0, files: [], unsorted: [], skipped: [] };
  for (const folder of await layerFolders(modelDir)) {
    for (const name of (await readdir(join(modelDir, folder))).sort()) {
      if (!YAML_FILE.test(name)) continue;
      const file = join(modelDir, folder, name);
      const shown = relative(projectRoot, file);
      result.total++;
      const text = await readFile(file, "utf-8");
      const outcome = relaidOut(text);
      if (!outcome) continue;
      if ("skip" in outcome) {
        result.skipped.push({ file: shown, reason: outcome.skip });
        continue;
      }
      result.files.push(shown);
      if (!layerKeysInOrder(text)) result.unsorted.push(shown);
      if (!options.dryRun) await writeFile(file, outcome.text);
    }
  }
  return result;
}

/**
 * The element files of the model at projectRoot whose entries are not in id order, relative to the
 * project root, found from their text alone (no parse), so project_status can count them on a large
 * model. `dr upgrade --relayout` sorts them.
 */
export async function unsortedLayerFiles(projectRoot: string): Promise<string[]> {
  const modelDir = join(projectRoot, "documentation-robotics", "model");
  const out: string[] = [];
  for (const folder of await layerFolders(modelDir)) {
    for (const name of (await readdir(join(modelDir, folder))).sort()) {
      if (!YAML_FILE.test(name)) continue;
      const file = join(modelDir, folder, name);
      if (!layerKeysInOrder(await readFile(file, "utf-8"))) out.push(relative(projectRoot, file));
    }
  }
  return out;
}

/**
 * What the files a relayout would rewrite are, in one sentence for an upgrade's answer: how many are
 * not in id order and how many only in an earlier dr's layout, and what that costs.
 */
export function relayoutPendingSentence(result: Pick<RelayoutResult, "files" | "unsorted">): string {
  const unsorted = result.unsorted.length;
  const layoutOnly = result.files.length - unsorted;
  const parts = [
    ...(unsorted > 0 ? [`${unsorted} not in id order (two branches that add elements to one collide where it ends)`] : []),
    ...(layoutOnly > 0 ? [`${layoutOnly} in an earlier dr's layout only (long strings folded at 80 columns)`] : []),
  ];
  return (
    `${result.files.length} model file(s) need the relayout: ${parts.join("; ")}. A landing changes only its own ` +
    "entries in them and doesn't reorder or re-lay out the rest; the relayout sorts and lays them out, data unchanged"
  );
}
