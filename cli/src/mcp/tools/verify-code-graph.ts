/**
 * A verify with what only the code graph holds: the call paths between the ends of a missing link
 * (#1464) and the symbols' lines, which place a lead against the lines a range changed (#2605).
 * changeset_verify and `dr changeset verify` both go through here, so one plan, record and index give
 * one answer (#2735). Without an index or an analyzer the comparison still answers, and its notes say
 * what was not read.
 */

import { verifyChangesetInModel } from "../../core/changeset-verify.js";
import type { Model } from "../../core/model.js";
import { startFailureLine } from "../../analyzers/start-failure.js";
import { canonicalRoots, defaultCodebaseToolDeps, requireFreshIndex, type CodebaseToolDeps } from "./codebase-shared.js";

export async function verifyWithCodeGraph(
  model: Model,
  options: Omit<Parameters<typeof verifyChangesetInModel>[1], "callPaths" | "symbolLines">,
  deps: CodebaseToolDeps = defaultCodebaseToolDeps
): ReturnType<typeof verifyChangesetInModel> {
  return verifyChangesetInModel(model, {
    ...options,
    callPaths: async (pairs) => {
      const { projectRoot, codebaseRoot } = await canonicalRoots(model);
      const { found, selected } = await deps.discover();
      const backend = selected ? await deps.getAnalyzer(selected) : undefined;
      // An analyzer that is installed and would not start is that, not a missing one (#2807).
      const failed = backend ? undefined : found.find((f) => f.error);
      if (failed) throw new Error(startFailureLine(failed.name, failed.error!));
      if (!backend?.callPaths) throw new Error("no code analyzer that reads call paths is installed");
      return backend.callPaths(projectRoot, pairs, { codebaseRoot });
    },
    // The lines come from the index, so an index that can't be trusted for them (stale as a whole, a run in flight)
    // places no lead on the wrong lines: the read throws, and a file the index doesn't hold as it is now is left out.
    symbolLines: async (files) => {
      const { projectRoot, codebaseRoot } = await canonicalRoots(model);
      const { analyzer, staleFiles } = await requireFreshIndex(projectRoot, codebaseRoot, deps, "changeset_verify", { uncommittedEdits: true, perFile: true });
      const backend = await deps.getAnalyzer(analyzer);
      if (!backend?.symbolLines) throw new Error("no code analyzer that reads symbol lines is installed");
      const stale = new Set(staleFiles);
      return backend.symbolLines(projectRoot, files.filter((f) => !stale.has(f)), { codebaseRoot });
    },
  });
}
