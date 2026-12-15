/**
 * Sort a model's element files by key and lay them out as dr writes them, data unchanged.
 *
 * The same step project_upgrade and `dr upgrade --relayout` run (src/core/model-relayout.ts, #1439,
 * #2286); kept for running it on a project by path. dr writes each file entry by entry, so a file
 * written by an earlier dr (long strings folded at 80 columns, entries in insertion order) keeps
 * that layout and order until this runs. Running it once, in a commit of its own, puts every file
 * in id order, so branches that add elements to one file merge cleanly.
 *
 * Usage (from cli/):
 *   bun run scripts/relayout-model-files.ts [project-root] [--check]
 *
 * --check writes nothing and exits 1 when a file is not in id order or not in dr's layout.
 */

import { resolve } from "node:path";
import { relayoutModelFiles } from "../src/core/model-relayout.js";

const args = process.argv.slice(2);
const check = args.includes("--check");
const root = resolve(args.find((arg) => !arg.startsWith("--")) ?? "..");

const result = await relayoutModelFiles(root, { dryRun: check });
for (const file of result.files) console.log(`${check ? (result.unsorted.includes(file) ? "not in id order" : "not in dr's layout") : "sorted and laid out"}: ${file}`);
for (const { file, reason } of result.skipped) console.log(`left alone: ${file}: ${reason}`);
console.log(`${result.files.length} of ${result.total} element file(s) ${check ? "need the relayout (" + result.unsorted.length + " not in id order)" : "sorted and laid out"}`);
if (check && result.files.length > 0) process.exit(1);
