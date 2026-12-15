/**
 * `dr merge-model %O %A %B [%P]`: the command git calls as a custom merge driver for model files
 * (#1937). It merges the three versions as data (core/model-file-merge.ts), writes the result into
 * %A, and exits 0 when the merge is clean, or 1 when it left an entry between conflict markers for
 * the agent to decide, which git reports as a conflict.
 *
 * A file the merge can't read as a model file, and any error of its own, goes to git's line merge
 * (`git merge-file`) instead, and the command exits with its result: this is the one place that
 * fallback lives. Registering the driver in a clone and marking the files in `.gitattributes` is
 * #2287, not this command.
 */

import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { mergeModelFile } from "../core/model-file-merge.js";
import { getErrorMessage } from "../utils/errors.js";

const PREFIX = "dr merge-model";

/** Git's line merge of the three files, written into `ours`; its exit status (the number of conflicts, capped by git). */
export function gitLineMerge(base: string, ours: string, theirs: string, name: string): number {
  const result = spawnSync("git", ["merge-file", "-L", "ours", "-L", "base", "-L", "theirs", ours, base, theirs], {
    encoding: "utf-8",
  });
  if (result.error) {
    process.stderr.write(`${PREFIX}: ${name}: git merge-file could not run (${result.error.message}); the file is left as ours\n`);
    return 2;
  }
  if (result.stderr) process.stderr.write(result.stderr);
  return result.status ?? 2;
}

/** Runs the merge driver; returns the exit code git reads (0 clean, non-zero a conflict). */
export async function mergeModelCommand(base: string, ours: string, theirs: string, filePath?: string): Promise<number> {
  const name = filePath ?? ours;
  try {
    const [baseText, oursText, theirsText] = await Promise.all([base, ours, theirs].map((file) => readFile(file, "utf-8")));
    const merge = mergeModelFile({ base: baseText, ours: oursText, theirs: theirsText, path: filePath });
    if (!merge.merged) {
      process.stderr.write(`${PREFIX}: ${name}: ${merge.reason}; falling back to git's line merge\n`);
      return gitLineMerge(base, ours, theirs, name);
    }
    await writeFile(ours, merge.text, "utf-8");
    if (merge.conflicts.length === 0) return 0;
    const lines = merge.conflicts.map((conflict) => {
      const what = conflict.fields.length > 0 ? `both sides changed ${conflict.fields.join(", ")}` : `${conflict.ours} on ours, ${conflict.theirs} on theirs`;
      return `  ${conflict.key}: ${what}`;
    });
    process.stderr.write(
      `${PREFIX}: ${name}: merged by ${merge.kind === "layer" ? "element" : "row"}; ${merge.conflicts.length} ${merge.conflicts.length === 1 ? "entry is" : "entries are"} left between conflict markers to decide:\n${lines.join("\n")}\n`
    );
    return 1;
  } catch (error) {
    process.stderr.write(`${PREFIX}: ${name}: ${getErrorMessage(error)}; falling back to git's line merge\n`);
    return gitLineMerge(base, ours, theirs, name);
  }
}
