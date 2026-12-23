/**
 * project_status at `detail: "full"`: each list shows its LIST_DEFAULTS first entries. The answer's
 * default is compact (#2109), which counts the lists and lists none, so a test that reads a list in
 * the status itself asks for this one; the compact answer has its own tests
 * (project-status-compact-answer.test.ts).
 */

import {
  projectStatus as status,
  type ProjectStatusArgs
} from "../../../src/mcp/tools/project-status.js";

type StatusOptions = Parameters<typeof status>[1];

export function projectStatus(
  args: ProjectStatusArgs,
  options?: StatusOptions
) {
  return status({ detail: "full", ...args }, options);
}
