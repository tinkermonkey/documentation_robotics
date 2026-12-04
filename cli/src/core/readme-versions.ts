/**
 * The version rows of the model README (`documentation-robotics/README.md`), which is generated
 * from the manifest. An upgrade that skips the reports (project_upgrade with modelOnly) still
 * stamps the manifest, so the README's two version rows follow it (#1655) and nothing else in the
 * README is rewritten.
 */

import { readFile, writeFile } from "node:fs/promises";

/** The versions the README shows: the manifest's. */
export interface ReadmeVersions {
  cliVersion?: string;
  specVersion?: string;
}

/**
 * Sets the `CLI Version` and `Spec Version` rows of the README's statistics table to the given
 * versions, keeping the table's column width. Returns whether the file changed; a missing README,
 * or one with no such rows, is left alone.
 */
export async function stampReadmeVersions(readmePath: string, versions: ReadmeVersions): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(readmePath, "utf-8");
  } catch {
    return false;
  }
  let stamped = text;
  for (const [label, version] of [
    ["CLI Version", versions.cliVersion],
    ["Spec Version", versions.specVersion],
  ] as const) {
    if (!version) continue;
    const row = new RegExp(`^(\\|\\s*${label}\\s*\\|\\s*)([^|\\n]*?)(\\s*\\|)[ \\t]*$`, "m");
    stamped = stamped.replace(row, (_whole, head: string, old: string, tail: string) => {
      const room = old.length + tail.length - 1;
      const pad = Math.max(1, room - version.length);
      return `${head}${version}${" ".repeat(pad)}|`;
    });
  }
  if (stamped === text) return false;
  await writeFile(readmePath, stamped);
  return true;
}
