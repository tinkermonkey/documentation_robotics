/**
 * The generated README and layer reports an earlier dr kept in documentation-robotics/ (#1748).
 *
 * They are no longer written when the model changes: `dr reports regenerate` and the
 * `model_reports` tool write them on request. The upgrade removes the copies an earlier dr
 * generated, and only those: a file counts as generated when it carries the footer the generators
 * write, so a hand-written README or report is never removed.
 */

import { readdir, readFile, rm, rmdir } from "node:fs/promises";
import path from "node:path";

const README = path.join("documentation-robotics", "README.md");
const REPORTS_DIR = path.join("documentation-robotics", "reports");

/** The footer line every generated README and layer report ends with. */
const GENERATED_FOOTER = /^Generated: [^|\n]*\| Model Version: /m;

async function readIfFile(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf-8");
  } catch {
    return undefined;
  }
}

/** The generated README and layer reports under projectRoot, relative to it, sorted. Reads only. */
export async function findGeneratedReports(projectRoot: string): Promise<string[]> {
  const found: string[] = [];

  const readme = await readIfFile(path.join(projectRoot, README));
  if (readme !== undefined && GENERATED_FOOTER.test(readme) && /^## Model Statistics$/m.test(readme)) {
    found.push(README);
  }

  let entries: string[] = [];
  try {
    entries = await readdir(path.join(projectRoot, REPORTS_DIR));
  } catch {
    // no reports folder
  }
  for (const entry of entries.filter((name) => name.endsWith(".md")).sort()) {
    const text = await readIfFile(path.join(projectRoot, REPORTS_DIR, entry));
    if (text !== undefined && GENERATED_FOOTER.test(text)) found.push(path.join(REPORTS_DIR, entry));
  }
  return found;
}

/** Removes the generated README and layer reports (see {@link findGeneratedReports}); returns the files removed. */
export async function removeGeneratedReports(projectRoot: string): Promise<string[]> {
  const files = await findGeneratedReports(projectRoot);
  for (const file of files) await rm(path.join(projectRoot, file), { force: true });
  // The reports folder goes when nothing else is in it.
  await rmdir(path.join(projectRoot, REPORTS_DIR)).catch(() => undefined);
  return files;
}
