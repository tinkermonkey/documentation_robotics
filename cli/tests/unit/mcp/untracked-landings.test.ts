/**
 * project_status warns when a landed (committed or recorded) changeset's folder is untracked in git
 * (#1367): the landing's files go in the PR with the code, the changeset folder among them.
 */

import { describe, it, expect } from "bun:test";
import { collectUntrackedLandings } from "../../../src/mcp/tools/project-status-collectors.js";
import type { Changeset } from "../../../src/core/changeset.js";
import type { GitRunner } from "../../../src/mcp/tools/codebase-shared.js";

const changesets = [
  { id: "cs-landed", name: "landed", status: "committed", changes: [] },
  { id: "cs-record", name: "record", status: "recorded", changes: [] },
  { id: "cs-staged", name: "staged", status: "staged", changes: [] },
  { id: "cs-tracked", name: "tracked", status: "committed", changes: [] },
  { id: "cs-verify", name: "verify", status: "recorded", purpose: "verification", changes: [] },
] as unknown as Changeset[];

const ctx = (stdout: string, ok = true) => ({
  projectRoot: "/repo",
  git: (async () => (ok ? { ok: true as const, stdout } : { ok: false as const, error: "not a repo" })) as unknown as GitRunner,
});

describe("collectUntrackedLandings", () => {
  it("names landed and recorded changeset folders git doesn't track, not staged ones", async () => {
    const out = await collectUntrackedLandings(
      ctx(
        [
          "documentation-robotics/changesets/cs-landed/changes.yaml",
          "documentation-robotics/changesets/cs-landed/metadata.yaml",
          "documentation-robotics/changesets/cs-record/metadata.yaml",
          "documentation-robotics/changesets/cs-staged/metadata.yaml",
        ].join("\n")
      ),
      changesets
    );
    expect(out?.folders).toEqual([
      "documentation-robotics/changesets/cs-landed",
      "documentation-robotics/changesets/cs-record",
    ]);
    expect(out?.note).toContain("2 landed changeset folder(s) are not tracked by git");
    expect(out?.note).toContain("git add documentation-robotics");
  });

  it("leaves out a record's base-index.json, which its design keeps out of git, but not a landed plan's (#2326)", async () => {
    const onlyIndexes = await collectUntrackedLandings(
      ctx("documentation-robotics/changesets/cs-verify/base-index.json"),
      changesets
    );
    expect(onlyIndexes).toBeNull();

    const out = await collectUntrackedLandings(
      ctx(
        [
          "documentation-robotics/changesets/cs-verify/base-index.json",
          "documentation-robotics/changesets/cs-landed/base-index.json",
        ].join("\n")
      ),
      changesets
    );
    // A plan's index lands with it (the landing reads it); only a record's stays out.
    expect(out?.folders).toEqual(["documentation-robotics/changesets/cs-landed"]);

    const withFiles = await collectUntrackedLandings(
      ctx(
        [
          "documentation-robotics/changesets/cs-verify/base-index.json",
          "documentation-robotics/changesets/cs-verify/extraction.json",
        ].join("\n")
      ),
      changesets
    );
    expect(withFiles?.folders).toEqual(["documentation-robotics/changesets/cs-verify"]);
  });

  it("says nothing when every landed folder is tracked, or git can't say", async () => {
    expect(await collectUntrackedLandings(ctx(""), changesets)).toBeNull();
    expect(await collectUntrackedLandings(ctx("", false), changesets)).toBeNull();
  });

  it("names landing records that are not committed, with no landed changeset here to go with them (#2324)", async () => {
    const files = Array.from({ length: 12 }, (_, i) => `documentation-robotics/model/landings/2026010${(i % 9) + 1}T0000${i}-committed-p${i}.yaml`);
    const out = await collectUntrackedLandings(ctx(files.join("\n")), []);
    expect(out?.folders).toEqual([]);
    expect(out?.records?.total).toBe(12);
    expect(out?.records?.files).toHaveLength(10);
    expect(out?.note).toContain("12 landing record(s) in documentation-robotics/model/landings/ are not committed");
    expect(out?.note).toContain("and 9 more");
    expect(out?.note).toContain("git add documentation-robotics");
    expect(out?.note).not.toContain("changeset folder");
  });
});
