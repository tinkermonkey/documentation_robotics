/**
 * What a landing asks git about a plan two branches changed (#2851): which merges joined their lines, and what it does where git
 * can't say. The landings themselves are tests/unit/mcp/one-plan-on-two-branches.test.ts's.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renumberDuplicateSequences, type StagedChange } from "../../../src/core/changeset.js";
import { lineMergeFaults, type Outcome } from "../../../src/core/line-merged-plans.js";
import { stringifyEntries } from "../../../src/core/staged-changeset-storage.js";

const ID = "changeset-1-plan";
const FOLDER = join("documentation-robotics", "changesets", ID);
const RULE = "*/changes.yaml merge=union\n";

// One repository at a time: CI runs this folder's tests concurrently, and these share it.
let scratch: string;
let root: string;
let clock = 0;

function git(cwd: string, ...args: string[]): string {
  const run = spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf-8" });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stdout}${run.stderr}`);
  return run.stdout.trim();
}

/** A change of an element that was there, as this version stages it. */
function change(type: "update" | "delete", name: string, sequenceNumber: number, description = "x"): StagedChange {
  const before = { id: `id-${name}`, path: `product.feature.${name}`, type: "feature", name, description: "start" };
  return {
    type, elementId: before.path, layerName: "product", sequenceNumber, before, madeOn: { id: before.id },
    timestamp: new Date(1_800_000_000_000 + clock++).toISOString(), ...(type === "update" ? { after: { ...before, description } } : {}),
  } as unknown as StagedChange;
}

async function write(rows: StagedChange[], message: string): Promise<void> {
  await writeFile(join(root, FOLDER, "changes.yaml"), stringifyEntries(rows));
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
}

/** What the rows leave of each element, as the last of each says. */
const outcomeOf = async (rows: StagedChange[]): Promise<Outcome> =>
  new Map(rows.map((row) => [row.elementId, { ids: [row.elementId], about: `"${row.elementId}"`, is: JSON.stringify(row.after ?? null) }]));

const faults = (rows: StagedChange[], at = root) => lineMergeFaults(at, { id: ID, changes: rows, unstaged: [] }, outcomeOf);

/** `ours` and `theirs` staged on a branch each and merged by line: the rows then. */
async function mergeByLine(ours: StagedChange, theirs: StagedChange, ...flags: string[]): Promise<StagedChange[]> {
  await write([], "base");
  for (const [branch, row] of [["ours", ours], ["theirs", theirs]] as const) {
    git(root, "checkout", "-q", "-b", branch, "main");
    await write([row], branch);
  }
  git(root, "checkout", "-q", "ours");
  git(root, "merge", "-q", "--no-edit", ...flags, "theirs");
  return renumberDuplicateSequences([ours, theirs]);
}

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "dr-line-merged-"));
  root = join(scratch, "repo");
  await mkdir(join(root, FOLDER), { recursive: true });
  await writeFile(join(root, "documentation-robotics", "changesets", ".gitattributes"), RULE);
  git(root, "init", "-q", "-b", "main");
});
afterEach(() => rm(scratch, { recursive: true, force: true }));

describe.serial("what merges by line did to a plan", () => {
  it.serial("names the element two branches clash over, both what each did, and the call that takes it back", async () => {
    const rows = await mergeByLine(change("delete", "third", 0), change("update", "third", 0));
    const [said, ...more] = await faults(rows);
    expect(more).toEqual([]);
    expect(said).toContain('"third" (product.feature.third): one branch deletes it, the other changes its description');
    expect(said).toContain('changeset_unstage {"changes":[{"elementId":"product.feature.third"}]}');
  });

  it.serial("does the same for a merge that isn't committed yet", async () => {
    const rows = await mergeByLine(change("delete", "third", 0), change("update", "third", 0), "--no-commit");
    expect(await faults(rows)).toHaveLength(1);
  });

  it.serial("says nothing of two branches that changed different elements", async () => {
    expect(await faults(await mergeByLine(change("delete", "third", 0), change("update", "other", 0)))).toEqual([]);
  });

  it.serial("says nothing of a plan only one branch of a merge changed, whatever is in it", async () => {
    await write([], "base");
    const rows = [change("update", "third", 0), change("delete", "third", 1)];
    git(root, "checkout", "-q", "-b", "ours");
    await write(rows, "ours");
    git(root, "checkout", "-q", "main");
    await writeFile(join(root, "other.txt"), "x");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "other");
    git(root, "merge", "-q", "--no-edit", "--no-ff", "ours");
    expect(await faults(rows)).toEqual([]);
  });

  it.serial("says nothing where the merge was settled by taking one side whole", async () => {
    const ours = change("delete", "third", 0);
    await mergeByLine(ours, change("update", "third", 0), "-s", "ours");
    expect(await faults([ours])).toEqual([]);
  });
});

describe.serial("what settles a clash", () => {
  /** A tombstone: `row` was taken out, or folded into a later change, at revision 9. */
  const gone = (row: StagedChange, rewritten?: true) => ({ sequence: row.sequenceNumber, removedAt: 9, change: row, ...(rewritten ? { rewritten } : {}) });
  const after = (changes: StagedChange[], unstaged: ReturnType<typeof gone>[]) => lineMergeFaults(root, { id: ID, changes, unstaged }, outcomeOf);
  let ours: StagedChange;
  let theirs: StagedChange;
  beforeEach(async () => {
    [ours, theirs] = await mergeByLine(change("update", "third", 0, "ours"), change("update", "third", 0, "theirs"));
  });

  it.serial("is one branch's change unstaged", async () => {
    expect(await after([ours], [gone(theirs)])).toEqual([]);
  });

  it.serial("is both unstaged and the element changed again", async () => {
    expect(await after([change("update", "third", 10, "again")], [gone(ours), gone(theirs)])).toEqual([]);
  });

  it.serial("is not an edit of something else", async () => {
    expect(await after([ours, theirs, change("update", "other", 10)], [])).toHaveLength(1);
  });

  it.serial("is not a later edit that both are folded into", async () => {
    const folded = { ...change("update", "third", ours.sequenceNumber, "later"), timestamp: theirs.timestamp };
    expect(await after([folded], [gone(ours, true), gone(theirs)])).toHaveLength(1);
  });
});

describe.serial("where git can't answer, a plan is not refused for it", () => {
  const clashing = () => mergeByLine(change("delete", "third", 0), change("update", "third", 0));

  it.serial("with no git repository", async () => {
    const rows = await clashing();
    await rm(join(root, ".git"), { recursive: true });
    expect(await faults(rows)).toEqual([]);
  });

  it.serial.each([1, 2])("in a clone %i commits deep", async (depth) => {
    const rows = await clashing();
    const clone = join(scratch, "clone");
    git(scratch, "clone", "-q", "--depth", String(depth), `file://${root}`, clone);
    expect(await faults(rows, clone)).toEqual([]);
  });

  it.serial("with a commit the merge was made of gone", async () => {
    const rows = await clashing();
    const gone = git(root, "rev-parse", "theirs");
    await rm(join(root, ".git", "objects", gone.slice(0, 2), gone.slice(2)), { force: true });
    expect((await readdir(join(root, ".git", "objects"))).length).toBeGreaterThan(0);
    expect(await faults(rows)).toEqual([]);
  });
});
