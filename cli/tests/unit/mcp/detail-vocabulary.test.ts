/**
 * One `detail` vocabulary (#2148): every tool that takes `detail` accepts `compact` and `full`, and a
 * refused value names what the tool does take.
 */

import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { registeredTools } from "../../../src/mcp/tool-registry.js";
import { detailField, DETAIL_LEVELS } from "../../../src/mcp/tools/shared.js";

const withDetail = registeredTools().filter((tool) => "detail" in tool.inputSchema);

/** The field a tool declares for `detail`: some tools require other arguments, so the whole call is not what is under test. */
const fieldOf = (shape: z.ZodRawShape) => shape.detail as z.ZodType;

/** The refusal text for a value the tool doesn't take. */
function refusal(shape: z.ZodRawShape, value: string): string {
  const result = fieldOf(shape).safeParse(value);
  expect(result.success).toBe(false);
  return result.success ? "" : result.error.issues.map((issue) => issue.message).join("; ");
}

describe("the detail argument (#2148)", () => {
  it("is taken by the tools that read as many or as few details as the model has", () => {
    // Guards the walk below: a rename that left no tool with `detail` would pass it by checking nothing.
    expect(withDetail.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["model_validate", "model_list", "model_show", "model_search", "changeset_brief", "changeset_impact", "changeset_show", "changeset_verify", "codebase_extract", "project_upgrade", "changeset_unstage"])
    );
  });

  for (const tool of withDetail) {
    it(`${tool.name} accepts every level of the shared vocabulary and refuses another one by naming them`, () => {
      for (const level of DETAIL_LEVELS) {
        expect(fieldOf(tool.inputSchema).safeParse(level).success).toBe(true);
      }
      expect(fieldOf(tool.inputSchema).safeParse(undefined).success).toBe(true);
      const message = refusal(tool.inputSchema, "everything");
      for (const level of DETAIL_LEVELS) expect(message).toContain(level);
    });
  }

  it("model_validate reads summary as compact, and model_list and changeset_show keep the levels of their own", () => {
    const takes = (name: string, value: string) => {
      const tool = withDetail.find((candidate) => candidate.name === name)!;
      return fieldOf(tool.inputSchema).safeParse(value).success;
    };
    expect(takes("model_validate", "summary")).toBe(true);
    expect(takes("model_list", "summary")).toBe(true);
    expect(takes("changeset_show", "ids")).toBe(true);
    expect(takes("model_show", "summary")).toBe(false);
  });

  it("detailField lists a tool's extra levels and its aliases in the refusal", () => {
    const field = detailField({ extra: ["ids"], aliases: ["summary"] });
    const result = z.object({ detail: field }).safeParse({ detail: "bogus" });
    expect(result.success).toBe(false);
    const message = result.success ? "" : result.error.issues[0].message;
    expect(message).toBe("detail takes compact, full, ids, summary (summary is read as compact): compact is the short form, full the whole one.");
  });
});
