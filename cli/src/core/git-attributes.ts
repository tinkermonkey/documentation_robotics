/**
 * The git merge rule for a model's changesets folder (#1705).
 *
 * Two branches that each stage changes into the same changeset append entries to the end of its
 * `changes.yaml` (and, when they unstage, to `unstaged.yaml`). Git sees both sides add lines after
 * the same context and reports a conflict, though nothing is in dispute. Git's built-in `union`
 * merge keeps both sides' lines, which is right for these files because each entry is one line (a
 * `- {...}` flow mapping followed by a `#` line, see stringifyEntries; an empty file is an empty list, never `[]`): the
 * lines one side adds are complete entries, and the joined file is still one YAML list.
 *
 * Union cannot honour a removal beside another branch's edit of a neighbouring line: it keeps both
 * sides' lines, so an entry one branch unstaged comes back. Whole-line entries make that harmless
 * where block style was not (#1929: an entry on twenty lines was kept in part, a mapping with
 * duplicate keys). The unstage's tombstone is in `unstaged.yaml`, and the load drops a change a
 * tombstone says was unstaged (see dropUnstagedChanges), so the unstage holds. Entries that both
 * sides numbered the same are renumbered on load (see renumberDuplicateSequences), and a tombstone
 * both sides wrote is kept once (see dedupeTombstones).
 *
 * The rule is a `.gitattributes` inside `documentation-robotics/changesets/`, so it needs no
 * change to the project's own `.gitattributes`, and it travels with the changesets folder.
 *
 * Union is not safe for metadata.yaml (a key written on both sides becomes a duplicate key), which
 * is why the volatile fields it held (`stats`, `lastSequence`, `modified`, the tombstones) are
 * computed on load or live in their own file instead.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const HEADING =
  "# Documentation Robotics: two branches that stage into one changeset append entries to these files; keep both sides";

/** The rules, one per file, relative to the changesets folder. */
export const CHANGESET_MERGE_RULES = ["*/changes.yaml merge=union", "*/unstaged.yaml merge=union"] as const;

/** The changesets folder's `.gitattributes`. */
export function changesetGitAttributesPath(projectRoot: string): string {
  return path.join(projectRoot, "documentation-robotics", "changesets", ".gitattributes");
}

export interface MergeRuleResult {
  /** `added`: this call wrote the rules (creating the file when needed); `present`: already there. */
  status: "added" | "present";
  path: string;
  /** The rules this call added. */
  added: string[];
}

/**
 * Makes sure the changesets folder carries the union merge rule for `changes.yaml` and
 * `unstaged.yaml`. Creates the folder when the project has a `documentation-robotics/` folder (a
 * project with no model gets nothing), keeps any lines already in the file, and never removes one.
 */
export async function ensureChangesetMergeRule(projectRoot: string): Promise<MergeRuleResult | undefined> {
  if (!existsSync(path.join(projectRoot, "documentation-robotics"))) return undefined;
  const file = changesetGitAttributesPath(projectRoot);
  let text = "";
  try {
    text = await readFile(file, "utf-8");
  } catch {
    // none yet
  }
  const lines = new Set(text.split(/\r?\n/).map((l) => l.trim().replace(/\s+/g, " ")));
  const missing = CHANGESET_MERGE_RULES.filter((rule) => !lines.has(rule));
  if (missing.length === 0) return { status: "present", path: file, added: [] };
  const head = text === "" ? `${HEADING}\n` : text.endsWith("\n") ? text : `${text}\n`;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${head}${missing.join("\n")}\n`, "utf-8");
  return { status: "added", path: file, added: [...missing] };
}
