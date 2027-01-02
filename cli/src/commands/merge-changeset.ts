/**
 * `dr merge-changeset %O %A %B [%P]`: the command git calls as the merge driver for a staged changeset's `changes.yaml`
 * and `unstaged.yaml` (#2851). It merges the three versions by what their rows do (core/changeset-file-merge.ts) and
 * writes the result into %A.
 *
 * Its exit code says which of three things happened, because git calls every code but 0 a conflict:
 * 0, settled; {@link STOPPED}, it stopped and left both sides between conflict markers; anything else, it failed, and the
 * registered driver marks the file itself (git-attributes.ts). It never falls back to a merge by line: that is what
 * puts one element's change on another without a word.
 */

import { readFile, writeFile } from "node:fs/promises";
import { describeClashes, mergeChangesetFile } from "../core/changeset-file-merge.js";
import { getErrorMessage } from "../utils/errors.js";

const PREFIX = "dr merge-changeset";

/** The exit code of a merge that stopped with the clash written into the file. */
export const STOPPED = 3;
/** The exit code of a merge that could not be made. The file is as it was. */
export const FAILED = 4;

/** A label as git fills it in; an older git leaves the placeholder as it is, or nothing. */
const label = (text: string | undefined): string | undefined => (text && !text.startsWith("%") ? text : undefined);

/** Runs the merge driver; returns its exit code. */
export async function mergeChangesetCommand(base: string, ours: string, theirs: string, filePath?: string, oursLabel?: string, theirsLabel?: string): Promise<number> {
  const name = filePath ?? ours;
  try {
    const [baseText, oursText, theirsText] = await Promise.all([base, ours, theirs].map((file) => readFile(file, "utf-8")));
    const labels = { ours: label(oursLabel), theirs: label(theirsLabel) };
    const merge = mergeChangesetFile({ base: baseText, ours: oursText, theirs: theirsText, path: name, labels });
    await writeFile(ours, merge.text, "utf-8");
    if (merge.clashes.length === 0) return 0;
    process.stderr.write(`${PREFIX}: ${name}: stopped, the two branches of this plan clash:\n${describeClashes(merge.clashes, name, labels).map((line) => `  ${line}`).join("\n")}\n`);
    return STOPPED;
  } catch (error) {
    process.stderr.write(`${PREFIX}: ${name}: ${getErrorMessage(error)}\n`);
    return FAILED;
  }
}
