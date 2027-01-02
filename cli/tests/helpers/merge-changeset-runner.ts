/** Runs the changeset merge driver from source, for a `dr` a test puts on the PATH (see plan-merge-driver.test.ts). */
import { mergeChangesetCommand } from "../../src/commands/merge-changeset.js";

const [base, ours, theirs, ...rest] = process.argv.slice(2);
process.exitCode = await mergeChangesetCommand(base, ours, theirs, ...rest);
