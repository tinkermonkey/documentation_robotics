/**
 * A spec mapping's id has a hyphen (`c4-deployment`), Context Studio's identifiers do not: the bundle
 * holds it as `c4_deployment`, and the tool maps it back to the file's id.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync } from "fs";
import { join } from "path";
import { csIdentifier, fileIdentifier } from "../src/lib/mapping-identifier.js";

const mappingsDir = join(import.meta.dir, "../../mappings");
const fileIds = readdirSync(mappingsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(mappingsDir, d.name, `${d.name}.mapping.json`)))
  .map((d) => d.name)
  .sort();

describe("mapping identifiers at the Context Studio boundary", () => {
  it("makes each hyphen an underscore", () => {
    expect(csIdentifier("c4")).toBe("c4");
    expect(csIdentifier("c4-deployment")).toBe("c4_deployment");
    expect(csIdentifier("c4-dynamic")).toBe("c4_dynamic");
    expect(csIdentifier("a-b-c")).toBe("a_b_c");
  });

  it("maps a Context Studio identifier back to the file's id", () => {
    expect(fileIdentifier("c4_deployment", ["c4", "c4-deployment", "c4-dynamic"])).toBe("c4-deployment");
    expect(fileIdentifier("c4_dynamic", ["c4", "c4-deployment", "c4-dynamic"])).toBe("c4-dynamic");
    expect(fileIdentifier("c4", ["c4", "c4-deployment"])).toBe("c4");
  });

  it("leaves a mapping Context Studio holds that has no file here as it is", () => {
    expect(fileIdentifier("togaf_adm", ["c4"])).toBe("togaf_adm");
  });

  it("gives every mapping file an identifier Context Studio accepts, and one that comes back", () => {
    expect(fileIds).toContain("c4-deployment");
    for (const id of fileIds) {
      expect(csIdentifier(id)).toMatch(/^[a-z0-9_]+$/);
      expect(fileIdentifier(csIdentifier(id), fileIds)).toBe(id);
    }
    expect(new Set(fileIds.map(csIdentifier)).size).toBe(fileIds.length);
  });
});
