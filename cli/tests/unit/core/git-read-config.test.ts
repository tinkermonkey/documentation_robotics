/**
 * A developer's git settings change nothing DR reads (#2777): every reader is run on one repository of signed
 * commits before and after the settings that reshape git's output are turned on there, and a difference fails.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { codeChangesSince } from "../../../src/analyzers/code-changes.js";
import { gitCommitTime, gitHeadAt } from "../../../src/analyzers/cross-model.js";
import { staleStagedChangeset } from "../../../src/core/stale-changesets.js";
import { runGit, takeWorktreeSnapshot } from "../../../src/mcp/tools/codebase-shared.js";
import { projectStatus } from "../../../src/mcp/tools/project-status.js";

const REPO = path.resolve(import.meta.dir, "../../../..");

const ci = (await import(pathToFileURL(path.join(REPO, "scripts/dr-model-check.mjs")).href)) as {
  CONFIG: { LANDINGS_DIR: string };
  measureDrift(cwd: string, ref: string): Promise<Record<string, unknown>>;
};

/** Settings a developer may have for their own reading of git, each of which changes what git prints. */
const DISPLAY_SETTINGS: Array<[string, string]> = [
  ["log.showSignature", "true"],
  ["log.follow", "true"],
  ["log.showRoot", "false"],
  ["diff.noprefix", "true"],
  ["diff.mnemonicPrefix", "true"],
  ["diff.srcPrefix", "from/"],
  ["diff.dstPrefix", "to/"],
  ["diff.relative", "true"],
  ["diff.renames", "false"],
  ["diff.interHunkContext", "20"],
  ["diff.algorithm", "histogram"],
  ["diff.orderFile", "no-such-order-file"],
  ["status.showUntrackedFiles", "no"],
  ["status.renames", "false"],
  ["status.branch", "true"],
  // A textconv driver shows its own reading of a file in place of the file (the attributes name it, below).
  ["diff.first-line.textconv", "sed -n 1p"],
  ["color.ui", "always"],
];

let dir: string;
let root: string;
let base: string;

function git(...args: string[]): string {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function write(file: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}

const lines = (changed: Record<number, string> = {}) => Array.from({ length: 12 }, (_, i) => changed[i] ?? `export const line${i} = ${i};`).join("\n") + "\n";

beforeAll(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "git-read-config-")));
  root = path.join(dir, "repo");
  mkdirSync(root);
  const key = path.join(dir, "key");
  const made = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], { encoding: "utf-8" });
  if (made.status !== 0) throw new Error(`ssh-keygen: ${made.stderr}`);

  git("init", "-q", "-b", "main");
  for (const [name, value] of [["user.name", "t"], ["user.email", "t@example.com"], ["gpg.format", "ssh"], ["user.signingkey", `${key}.pub`], ["commit.gpgsign", "true"]]) {
    git("config", name, value);
  }

  write(
    "documentation-robotics/model/manifest.yaml",
    "version: 1.0.0\nproject:\n  name: t\n  version: 1.0.0\nlayers:\n  application:\n    order: 5\n    name: application\n    path: documentation-robotics/model/05_application/\n    enabled: true\n"
  );
  write(
    "documentation-robotics/model/05_application/applicationservice.yaml",
    "application.applicationservice.a:\n  id: 00000000-0000-4000-8000-000000000000\n  path: application.applicationservice.a\n  spec_node_id: application.applicationservice\n" +
      "  type: applicationservice\n  layer_id: application\n  name: a\n  source_reference:\n    provenance: extracted\n    locations:\n      - file: cli/src/a.ts\n"
  );
  // a root commit's file, as a staged changeset's metadata is read
  write("notes/metadata.yaml", "name: x\n");
  write("cli/src/a.ts", lines());
  write("cli/src/old.ts", lines({ 0: "export const old = true;" }));
  write("cli/src/café.ts", lines({ 0: "export const accented = true;" }));
  git("add", "-A");
  git("commit", "-qm", "model");
  base = git("rev-parse", "HEAD");

  // A landing that stamps the code read, so drift is counted from a known commit.
  write(`${ci.CONFIG.LANDINGS_DIR}/20260101T000000000Z-committed-x.yaml`, `reconciled:\n  changeset: x\n  code_commit: ${base}\n`);
  git("add", "-A");
  git("commit", "-qm", "landing");

  write("cli/src/a.ts", lines({ 2: "export const second = 2;", 8: "export const eighth = 8;" }));
  git("mv", "cli/src/old.ts", "cli/src/new.ts");
  write("cli/src/café.ts", lines({ 0: "export const accented = false;" }));
  git("add", "-A");
  git("commit", "-qm", "code");

  git("mv", "cli/src/new.ts", "cli/src/moved.ts");
  write("cli/src/a.ts", lines({ 2: "export const second = 2;", 8: "export const eighth = 8;", 11: "export const last = 11;" }));
  write("cli/src/untracked/u.ts", lines());
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** What each of DR's readers makes of the repository, run from its top and from a folder below it. */
async function read() {
  const changes = async (from: string) => {
    const got = await codeChangesSince(from, base);
    if ("error" in got) throw new Error(String(got.error));
    const { fileAtBase, readAtBase, ...rest } = got;
    // one file read in the batch, one that wasn't there, and one read alone
    readAtBase!(["a.ts", "nothing.ts"]);
    const atBase = ["a.ts", "nothing.ts", "old.ts"].map((file) => fileAtBase(file) ?? null);
    return { ...rest, changed: [...got.changed].sort(), deleted: [...got.deleted].sort(), hunks: [...got.hunks].sort(), atBase };
  };
  const snapshot = await takeWorktreeSnapshot(root);
  return {
    changes: await changes(root),
    changesBelow: await changes(path.join(root, "cli/src")),
    status: (await projectStatus({ rootPath: root, detail: "full" })).codeDrift,
    check: await ci.measureDrift(root, "HEAD"),
    commitTime: gitCommitTime(root, "HEAD"),
    headAt: gitHeadAt(root, "2999-01-01T00:00:00Z"),
    stale: await staleStagedChangeset(root, async (args) => runGit(args, root).then((r) => (r.ok ? r.stdout : null)), path.join(root, "notes/metadata.yaml"), "2020-01-01T00:00:00Z", "main", Date.parse("2026-01-01T00:00:00Z")),
    snapshot: snapshot && { ...snapshot, takenAt: undefined },
  };
}

describe("a developer's git settings and what DR reads (#2777)", () => {
  it("reads the same with every display setting on as with none", async () => {
    const clean = await read();
    // the fixture has something for each reader to get wrong
    expect((clean.status as { status: string }).status).not.toBe("unknown");
    expect(clean.changes.changed.length).toBeGreaterThan(2);
    expect(clean.stale).toBeDefined();
    expect(clean.headAt).toBe(git("rev-parse", "HEAD"));

    for (const [name, value] of DISPLAY_SETTINGS) git("config", name, value);
    write(".git/info/attributes", "* diff=first-line\n");
    try {
      // the settings are on for a plain call
      expect(spawnSync("git", ["log", "-1", "--format=%H"], { cwd: root, encoding: "utf-8" }).stdout).toContain("signature");
      expect(await read()).toEqual(clean);
    } finally {
      for (const [name] of DISPLAY_SETTINGS) git("config", "--unset", name);
      rmSync(path.join(root, ".git/info/attributes"));
    }
  });
});

/** Subcommands whose output none of those settings changes: a call running one needs no pinned settings. */
const UNAFFECTED = new Set(["add", "archive", "cat-file", "check-ignore", "clone", "commit", "config", "fetch", "init", "merge-base", "merge-file", "pull", "remote", "rev-list", "rev-parse", "worktree", "--version"]);

/** The git calls in a source text that neither pin the settings nor name an unaffected subcommand. */
function unpinned(text: string): string[] {
  // `Bun.spawnSync(["git", "log"])` is read as `spawnSync("git", ["log"])`
  const calls = text.replace(/\(\s*\[\s*"git",\s*/g, '("git", [').matchAll(/\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|execFileAsync|run)\(\s*"git("|\s[^"]*")?,?\s*([^\n]*(?:\n[^\n]*)?)/g);
  const found: string[] = [];
  for (const [call, inCommand, rest] of calls) {
    if (call.includes("GIT_READ_CONFIG")) continue;
    // `execSync("git rev-parse HEAD")`, or the first argument that is not `-C <dir>` or `-c <setting>`
    const literal = inCommand && inCommand !== '"' ? inCommand.trim().split(/[\s"]/)[0] : /^\[\s*(?:"-[Cc]",\s*[^,\]]+,\s*)*"([^"]+)"/.exec(rest)?.[1];
    if (!literal || !UNAFFECTED.has(literal)) found.push(call.split("\n")[0]);
  }
  return found;
}

describe("every git call that reads pins the settings (#2777)", () => {
  it("finds a call that doesn't", () => {
    expect(unpinned('spawnSync("git", ["log", "-1"], {})')).toHaveLength(1);
    expect(unpinned('spawnSync("git", args, {})')).toHaveLength(1);
    expect(unpinned('execSync("git diff HEAD", {})')).toHaveLength(1);
    expect(unpinned('Bun.spawnSync(["git", "log", "-1"])')).toHaveLength(1);
    expect(unpinned('Bun.spawnSync(["git", ...GIT_READ_CONFIG, "log"])')).toEqual([]);
    expect(unpinned('spawnSync("git", [...GIT_READ_CONFIG, "log"], {})')).toEqual([]);
    expect(unpinned('spawnSync("git", ["-C", root, "rev-parse", "HEAD"])')).toEqual([]);
    expect(unpinned('execSync("git rev-parse HEAD", {})')).toEqual([]);
  });

  const sources = () => {
    const src = path.join(REPO, "cli/src");
    const files = readdirSync(src, { recursive: true, encoding: "utf-8" })
      .filter((f) => f.endsWith(".ts"))
      .map((f) => path.join(src, f));
    return [...files, path.join(REPO, "scripts/dr-model-check.mjs")].map((file) => ({ name: path.relative(REPO, file), text: readFileSync(file, "utf-8") }));
  };

  it("leaves none in the CLI's source or the CI model check", () => {
    expect(sources().flatMap(({ name, text }) => unpinned(text).map((call) => `${name}: ${call}`))).toEqual([]);
  });

  it("leaves no patch read that a textconv driver could rewrite", () => {
    const found = sources().flatMap(({ name, text }) =>
      text
        .split("\n")
        .filter((line) => /"(log|diff)"/.test(line) && /"-(p|U\d+|G|S)"/.test(line) && !line.includes('"--no-textconv"'))
        .map((line) => `${name}: ${line.trim()}`)
    );
    expect(found).toEqual([]);
  });
});
