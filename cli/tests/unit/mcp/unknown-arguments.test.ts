/**
 * Tools are registered strict: an argument a tool doesn't take is refused, not dropped, with a
 * suggestion for the one probably meant (`changeset` and `changesetId` are spelled differently
 * across tools). Every tool takes the optional rootPath.
 */

import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { registeredInputSchema, unknownArgumentsMessage } from "../../../src/mcp/tool-registry.js";
import { argumentRefusal } from "../../../src/mcp/strict-schema.js";

const BRIEF = { changesetId: z.string().optional(), sections: z.array(z.string()).optional(), rootPath: z.string().optional() };
const COMMIT = { changeset: z.string(), force: z.boolean().optional() };
const NO_ARGS = {};

function refusal(schema: z.ZodType, args: unknown): string | undefined {
  const result = schema.safeParse(args);
  return result.success ? undefined : result.error.issues.map((issue) => issue.message).join(" | ");
}

describe("registeredInputSchema", () => {
  it("accepts calls that use only the tool's arguments", () => {
    const schema = registeredInputSchema("changeset_brief", BRIEF);
    expect(schema.safeParse({ changesetId: "x", sections: ["gaps"] }).success).toBe(true);
    expect(schema.safeParse({}).success).toBe(true);
  });

  it("reads changeset as changesetId, and the other way round, for any tool (the argument vocabulary, #2171)", () => {
    expect(registeredInputSchema("changeset_brief", BRIEF).safeParse({ changeset: "x" })).toMatchObject({
      success: true,
      data: { changesetId: "x" },
    });
    expect(registeredInputSchema("a_tool", COMMIT).safeParse({ changesetId: "x" })).toMatchObject({
      success: true,
      data: { changeset: "x" },
    });
    // Beside the argument it stands for, it is refused, naming that argument and its shape.
    expect(refusal(registeredInputSchema("a_tool", COMMIT), { changeset: "x", changesetId: "y" })).toContain(
      "did you mean 'changeset' (a string) for 'changesetId'"
    );
  });

  it("gives every tool the optional rootPath", () => {
    const schema = registeredInputSchema("spec_type", { layer: z.string() });
    expect(schema.safeParse({ layer: "api", rootPath: "/p" }).success).toBe(true);
    expect(refusal(registeredInputSchema("chat_status", NO_ARGS), { verbose: true })).toBe(
      "chat_status doesn't take 'verbose'. It takes: rootPath."
    );
  });

  it("still checks the types of the arguments it knows", () => {
    expect(registeredInputSchema("changeset_brief", BRIEF).safeParse({ changesetId: 5 }).success).toBe(false);
  });

  it("tells clients in its JSON schema that no other argument is accepted", () => {
    const json = z.toJSONSchema(registeredInputSchema("changeset_brief", BRIEF)) as Record<string, unknown>;
    expect(json.additionalProperties).toBe(false);
    expect(Object.keys(json.properties as object)).toEqual(["changesetId", "sections", "rootPath"]);
  });
});

describe("unknownArgumentsMessage", () => {
  it("lists the arguments the tool takes when it has no guess", () => {
    expect(unknownArgumentsMessage("changeset_brief", ["changesetId", "rootPath"], ["verbose"])).toBe(
      "changeset_brief doesn't take 'verbose'. It takes: changesetId, rootPath."
    );
  });
});

describe("strict arguments inside arrays and nested objects (round 3)", () => {
  // Round 3 found keys inside array items still dropped: model_add staged an element with a
  // misspelled sourceSymbl and no symbol, with no warning.
  it("refuses a key an elements[] item doesn't take, with the likely match", async () => {
    const { modelAddTool } = await import("../../../src/mcp/tools/model-add.js");
    const message = refusal(registeredInputSchema("model_add", modelAddTool.inputSchema), {
      elements: [{ layer: "application", type: "applicationcomponent", name: "C", sourceFile: "x.ts", sourceSymbl: "C" }],
    });
    expect(message).toContain("An elements[] item doesn't take 'sourceSymbl' (did you mean 'sourceSymbol' (a string) for 'sourceSymbl'?)");
    expect(message).toContain("It takes: layer, type, name,");
  });

  it("refuses unknown keys in relationship_add items, changeset_unstage changes, codebase_extract rejects and changeset_verify's against", async () => {
    const tools = await import("../../../src/mcp/tools/index.js");
    const rel = refusal(registeredInputSchema("relationship_add", tools.relationshipAddTool.inputSchema), {
      relationships: [{ source: "a.b.c", predicate: "serves", target: "d.e.f", props: {} }],
    });
    expect(rel).toContain("A relationships[] item doesn't take 'props'");
    const unstage = refusal(registeredInputSchema("changeset_unstage", tools.changesetUnstageTool.inputSchema), {
      changes: [{ element: "a.b.c" }],
    });
    expect(unstage).toContain("A changes[] item doesn't take 'element'");
    const reject = refusal(registeredInputSchema("codebase_extract", tools.codebaseExtractTool.inputSchema), {
      reject: [{ card: "x", reason: "y", why: "z" }],
    });
    expect(reject).toContain("A reject[] item doesn't take 'why'");
    const verify = refusal(registeredInputSchema("changeset_verify", tools.changesetVerifyTool.inputSchema), {
      against: { base: true, extract: true },
    });
    expect(verify).toContain("against doesn't take 'extract' (did you mean 'extracted' (true or false) for 'extract'?)");
    // against also takes the as-built changeset's name as a string (#1907), and acceptLinks a string, an item or a list.
    const against = registeredInputSchema("changeset_verify", tools.changesetVerifyTool.inputSchema);
    expect(against.safeParse({ against: "as-built" }).success).toBe(true);
    const extract = registeredInputSchema("codebase_extract", tools.codebaseExtractTool.inputSchema);
    for (const acceptLinks of ["all", { all: true }, [{ all: true }, "a::b::c"]]) expect(extract.safeParse({ acceptLinks }).success).toBe(true);
    expect(refusal(extract, { acceptLinks: { allx: true } })).toContain("An acceptLinks[] item doesn't take 'allx'");
    expect(refusal(extract, { acceptLinks: [{ allx: true }] })).toContain("An acceptLinks[] item doesn't take 'allx'");
  });

  it("says every form an argument takes when a key in its object form is refused (#2824)", async () => {
    const tools = await import("../../../src/mcp/tools/index.js");
    const refused = (tool: { name: string; inputSchema: z.ZodRawShape }, args: unknown) => {
      const result = registeredInputSchema(tool.name, tool.inputSchema).safeParse(args);
      return argumentRefusal(tool.name, tool.inputSchema, result.error!.issues);
    };
    const against = refused(tools.changesetVerifyTool, { against: { base: true, bogus: 1 } });
    expect(against.message).toContain("against doesn't take 'bogus'");
    expect(against.suggestions.join("\n")).toContain("'against' takes a string or an object {");
    const reject = refused(tools.codebaseExtractTool, { reject: [{ relationship: { source: "a", predicate: "depends-on", target: "b", files: "x" }, reason: "r" }] });
    expect(reject.message).toContain("A reject[] item's relationship doesn't take 'files'");
    expect(reject.message).toContain('A relationship is the key "source::predicate::target"');
    expect(reject.suggestions.join("\n")).toContain("'reject[0].relationship' takes an object {source, predicate, target} or a string");
    // An item that is only ever an object still lists its keys.
    const item = refused(tools.relationshipAddTool, { relationships: [{ source: "a.b.c", predicate: "serves", target: "d.e.f", props: {} }] });
    expect(item.suggestions.join("\n")).toContain("relationships[0] takes: source, predicate, target");
  });

  it("still accepts well-formed items", async () => {
    const { modelAddTool } = await import("../../../src/mcp/tools/model-add.js");
    const schema = registeredInputSchema("model_add", modelAddTool.inputSchema);
    expect(
      schema.safeParse({ elements: [{ layer: "api", type: "operation", name: "Get", sourceFile: "a.ts", sourceSymbol: "get" }] }).success
    ).toBe(true);
  });

  it("suggests a name a couple of letters away, not just an Id suffix", () => {
    expect(unknownArgumentsMessage("changeset_brief", ["changesetId", "sections", "rootPath"], ["section"])).toContain(
      "did you mean 'sections' for 'section'?"
    );
    expect(unknownArgumentsMessage("changeset_brief", ["changesetId", "sections", "rootPath"], ["verbose"])).not.toContain("did you mean");
  });
});
