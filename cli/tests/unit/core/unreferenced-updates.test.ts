import { describe, it, expect } from "bun:test";
import { unreferencedPlannedAdds } from "../../../src/core/changeset-verify.js";

/** #2070: a planned update whose merged source reference names no file is listed with the adds. */
describe("unreferencedPlannedAdds with updates (#2070)", () => {
  const element = (
    id: string,
    layer: string,
    op: "add" | "update",
    file?: string
  ) =>
    ({
      id,
      layer,
      type: "applicationfunction",
      name: id,
      op,
      sourceReference: file
        ? { provenance: "manual", locations: [{ file }] }
        : undefined
    }) as any;
  const report = (unverifiable: string[]) =>
    ({
      elements: {
        matched: [],
        divergent: [],
        missing: [],
        unverifiable: unverifiable.map((planned) => ({ planned, reason: "x" }))
      }
    }) as any;

  it("lists an update with no source file, not one that has it or an intent element", () => {
    const plan = {
      elements: [
        element("application.applicationfunction.a", "application", "update"),
        element(
          "application.applicationfunction.b",
          "application",
          "update",
          "src/b.ts"
        ),
        element("motivation.goal.c", "motivation", "update"),
        element("application.applicationfunction.d", "application", "add")
      ]
    } as any;
    const ids = unreferencedPlannedAdds(
      plan,
      report([
        "application.applicationfunction.a",
        "application.applicationfunction.b",
        "motivation.goal.c",
        "application.applicationfunction.d"
      ])
    ).map((u) => u.planned);
    expect(ids).toEqual([
      "application.applicationfunction.a",
      "application.applicationfunction.d"
    ]);
  });
});
