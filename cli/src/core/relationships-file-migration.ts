/**
 * Rewrites an older dr's relationships.yaml (a `# Last updated` line, rows in insertion order) as
 * this dr writes it: sorted, with no timestamp, so landings on two branches merge (#1748).
 */

import fs from "node:fs/promises";
import path from "node:path";
import { Model } from "./model.js";
import { relationshipsFileNeedsRewrite } from "./relationships-file.js";

function relationshipsPathOf(projectRoot: string): string {
  return path.join(projectRoot, "documentation-robotics", "model", "relationships.yaml");
}

/** Whether the relationships.yaml at projectRoot is in an earlier dr's layout. */
export async function relationshipsNeedRewrite(projectRoot: string): Promise<boolean> {
  try {
    return relationshipsFileNeedsRewrite(await fs.readFile(relationshipsPathOf(projectRoot), "utf-8"));
  } catch {
    return false;
  }
}

/** Load the model and save its relationships; returns whether the file needed it. */
export async function rewriteRelationshipsFile(projectRoot: string): Promise<boolean> {
  if (!(await relationshipsNeedRewrite(projectRoot))) return false;
  const model = await Model.load(projectRoot, { lazyLoad: true });
  await model.saveRelationships({ preserveHeader: true });
  return true;
}
