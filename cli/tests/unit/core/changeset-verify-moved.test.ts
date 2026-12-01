/**
 * changeset_verify offers a moved symbol as evidence (#1531): never a match, never a changed count.
 */

import { describe, it, expect } from "bun:test";
import { Changeset, type Change } from "../../../src/core/changeset.js";
import { ChangesetGraph } from "../../../src/core/changeset-graph.js";
import type { Model } from "../../../src/core/model.js";
import {
  builtFromGraph,
  compactVerifyReport,
  planFromChangeset,
  verifyChangeset,
  type BuiltSide,
  type CompactVerifyReport,
} from "../../../src/core/changeset-verify.js";

const emptyModel = {
  getLayerNames: () => [],
  getBaseLayer: async () => undefined,
  relationships: { getAll: () => [] },
} as unknown as Model;

function changeset(name: string, changes: Change[]): Changeset {
  return new Changeset({
    id: `${name}-id`,
    name,
    created: "2026-11-01T00:00:00Z",
    modified: "2026-11-01T00:00:00Z",
    status: "staged",
    baseSnapshot: "x",
    changes: changes.map((c, i) => ({ ...c, sequenceNumber: i })),
  });
}

function addEl(id: string, file: string, symbol: string): Change {
  const [layer, type, ...rest] = id.split(".");
  return {
    type: "add",
    elementId: id,
    layerName: layer,
    after: {
      id,
      path: id,
      layer_id: layer,
      type,
      name: rest.join("."),
      attributes: {},
      source_reference: { provenance: "extracted", locations: [{ file, symbol }] },
    },
  };
}

function addRel(source: string, predicate: string, target: string): Change {
  return {
    type: "relationship-add",
    elementId: `${source}::${predicate}::${target}`,
    layerName: source.split(".")[0],
    after: { source, predicate, target, layer: source.split(".")[0] },
  };
}

async function asBuilt(changes: Change[]): Promise<BuiltSide> {
  return builtFromGraph(await ChangesetGraph.build(emptyModel, changeset("as-built", changes)));
}

const OLD = "application.applicationfunction.read-installed-cli";
const MOVED = "application.applicationfunction.running-code-read-installed-cli";
const CALLER = "application.applicationfunction.upgrade-check";

describe("verifyChangeset, a symbol moved to another file (#1531)", () => {
  it("lists the moved element as a candidate with the evidence, and still reports the planned one missing", async () => {
    const plan = planFromChangeset(
      changeset("plan", [addEl(OLD, "src/utils/cli.ts", "readInstalledCli"), addEl(CALLER, "src/upgrade.ts", "upgradeCheck"), addRel(CALLER, "depends-on", OLD)])
    );
    const built = await asBuilt([
      addEl(MOVED, "src/utils/running-code.ts", "readInstalledCli"),
      addEl(CALLER, "src/upgrade.ts", "upgradeCheck"),
    ]);
    const report = verifyChangeset(plan, built);

    expect(report.elements.missing.map((m) => m.planned)).toEqual([OLD]);
    const missing = report.elements.missing[0];
    expect(missing.movedCandidates).toEqual([
      { built: MOVED, type: "applicationfunction", symbol: "readInstalledCli", from: "src/utils/cli.ts", to: "src/utils/running-code.ts" },
    ]);
    // Nothing was decided: not matched, counts as missing, the moved element is still unplanned.
    expect(report.elements.matched.map((m) => m.planned)).toEqual([CALLER]);
    expect(report.summary.elements).toMatchObject({ planned: 2, matched: 1, missing: 1, unplanned: 1 });
    expect(report.elements.unplanned.map((u) => u.id)).toEqual([MOVED]);
    expect(report.relationships.missing).toHaveLength(1);
    expect(report.relationships.missing[0].reason).toContain("may have moved");
    expect(report.relationships.missing[0].reason).toContain(MOVED);
    expect(report.summary.elements.missing).toBe(1);
    expect(report.notes.join("\n")).toContain("may have moved to another file");
  });

  it("shows the candidate on the compact missing line", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(OLD, "src/utils/cli.ts", "readInstalledCli")]));
    const built = await asBuilt([addEl(MOVED, "src/utils/running-code.ts", "readInstalledCli")]);
    const compact = compactVerifyReport(verifyChangeset(plan, built)) as CompactVerifyReport;
    const line = compact.missing.find((l) => l.startsWith(OLD))!;
    expect(line).toContain("possibly moved, confirm in the code");
    expect(line).toContain("moved from src/utils/cli.ts to src/utils/running-code.ts");
  });

  it("offers no candidate for the same symbol built as another type", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(OLD, "src/utils/cli.ts", "readInstalledCli")]));
    const built = await asBuilt([addEl("application.applicationservice.read-installed-cli-svc", "src/utils/running-code.ts", "readInstalledCli")]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.missing.map((m) => m.planned)).toEqual([OLD]);
    expect(report.elements.missing[0].movedCandidates).toBeUndefined();
  });

  it("offers no candidate for a different symbol of the same type", async () => {
    const plan = planFromChangeset(changeset("plan", [addEl(OLD, "src/utils/cli.ts", "readInstalledCli")]));
    const built = await asBuilt([addEl(MOVED, "src/utils/running-code.ts", "readRunningCode")]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.missing[0].movedCandidates).toBeUndefined();
  });

  it("lists both candidates when two elements carry the symbol in other files", async () => {
    const other = "application.applicationfunction.legacy-read-installed-cli";
    const plan = planFromChangeset(changeset("plan", [addEl(OLD, "src/utils/cli.ts", "readInstalledCli")]));
    const built = await asBuilt([
      addEl(MOVED, "src/utils/running-code.ts", "readInstalledCli"),
      addEl(other, "src/legacy/cli.ts", "readInstalledCli"),
    ]);
    const report = verifyChangeset(plan, built);
    expect(report.elements.missing[0].movedCandidates?.map((c) => c.built).sort()).toEqual([other, MOVED].sort());
    expect(report.summary.elements).toMatchObject({ planned: 1, matched: 0, missing: 1 });
  });
});
