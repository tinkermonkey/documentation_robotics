/**
 * model_reports — write the model's README and the 13 layer reports as markdown files, on request.
 * Mirrors `dr reports regenerate [--out <dir>]`, reusing the same generator (#1748).
 *
 * The reports are not kept on disk as the model changes: a landing or a write never regenerates
 * them. This is how an agent gets them as files, for a reader without the viewer.
 */

import path from "node:path";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { regenerateLayerReports } from "../../commands/reports.js";
import { jsonResult, loadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";

const inputSchema = {
  out: z
    .string()
    .optional()
    .describe(
      "Directory to write to: the README goes in it and the layer reports in its reports/ folder. A relative path is " +
        "relative to the project root. Default: documentation-robotics/ (the README) and documentation-robotics/reports/ (the layer reports)."
    ),
  rootPath: rootPathSchema,
};

export type ModelReportsArgs = z.infer<z.ZodObject<typeof inputSchema>>;

export async function modelReportsHandler(args: ModelReportsArgs): Promise<CallToolResult> {
  return runTool(async () => {
    const model = await loadModel(args.rootPath);
    const outDir = args.out ? path.resolve(model.rootPath, args.out) : undefined;
    // The reports are written from the model on disk (not a changeset's view), as `dr reports regenerate` does.
    const result = await regenerateLayerReports(model.rootPath, () => undefined, outDir);
    return jsonResult({
      status: "written",
      location: outDir ?? path.join(model.rootPath, "documentation-robotics"),
      written: result.written,
      unchanged: 14 - result.written.length,
      ...(result.removed.length > 0 ? { removed: result.removed } : {}),
    });
  });
}

export const modelReportsTool: McpToolDefinition<typeof inputSchema> = {
  name: "model_reports",
  description:
    "Write the model's README and 13 layer reports as markdown files, as dr reports regenerate does. They are not kept on disk " +
    "as the model changes (landing and writes never regenerate them); call this when you want them as files. out is the directory " +
    "to write to (default documentation-robotics/: the README there, the layer reports in reports/). A file that differs only in its " +
    "Generated: line is left alone. The answer lists the files written (written) and how many were unchanged.",
  inputSchema,
  writes: () => true,
  handler: modelReportsHandler,
};
