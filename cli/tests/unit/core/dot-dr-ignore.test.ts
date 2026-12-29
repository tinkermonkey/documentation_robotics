import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DOT_DR_IGNORE_LINE,
  dotDrDecisionLines,
  dotDrIgnoreNotes,
  dotDrIgnoreWarnings,
  ensureDotDrIgnored,
  GIT_MISSING,
  gitNewlyShows,
} from "../../../src/core/dot-dr-ignore.js";

function git(cwd: string, ...args: string[]) {
  const result = spawnSync("git", args, { cwd, stdio: "pipe", encoding: "utf-8", maxBuffer: 1 << 28 });
  if (result.error || result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

function gitInit(cwd: string) {
  git(cwd, "init", "-q");
  git(cwd, "config", "user.email", "test@example.com");
  git(cwd, "config", "user.name", "Test");
  // A global excludes file on the machine running the tests must not decide the outcome.
  git(cwd, "config", "core.excludesFile", path.join(cwd, ".no-global-excludes"));
}

describe("ensureDotDrIgnored", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "dr-dot-dr-ignore-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.serial("creates .gitignore with /.dr/ in a git repository that has none", async () => {
    gitInit(dir);
    const result = await ensureDotDrIgnored(dir);
    expect(result).toMatchObject({ added: true, ignored: true, negated: false, trackedFiles: 0, gitChecked: true });
    expect(await readFile(path.join(dir, ".gitignore"), "utf-8")).toContain(`${DOT_DR_IGNORE_LINE}\n`);
    expect(git(dir, "check-ignore", ".dr/").trim()).toBe(".dr/");
    expect(dotDrIgnoreWarnings(result)).toEqual([]);
  });

  it.serial("appends to an existing .gitignore, keeping the developer's lines", async () => {
    gitInit(dir);
    await writeFile(path.join(dir, ".gitignore"), "node_modules/\ndist", "utf-8");
    const result = await ensureDotDrIgnored(dir);
    expect(result.added).toBe(true);
    const text = await readFile(path.join(dir, ".gitignore"), "utf-8");
    expect(text.startsWith("node_modules/\ndist\n\n# Documentation Robotics")).toBe(true);
    expect(text.endsWith(`${DOT_DR_IGNORE_LINE}\n`)).toBe(true);
  });

  it.serial("leaves a line that ignores an analyzer's tier1.json, which may hold keys (#2766)", async () => {
    gitInit(dir);
    await mkdir(path.join(dir, ".dr/analyzers/cbm"), { recursive: true });
    await writeFile(path.join(dir, ".dr/analyzers/cbm/tier1.json"), "{}", "utf-8");
    // Each `!*/` defeats /.dr/, so the line after it alone keeps the file out of git
    const lines = ["/.dr/analyzers/cbm/tier1.json*", ".dr/analyzers/cbm/tier1.json", "**/tier1.json"];
    for (const line of lines) {
      await writeFile(path.join(dir, ".gitignore"), `${DOT_DR_IGNORE_LINE}\n!*/\n${line}\n`, "utf-8");
      await ensureDotDrIgnored(dir);
      expect((await readFile(path.join(dir, ".gitignore"), "utf-8")).endsWith(`!*/\n${line}\n`)).toBe(true);
      expect(git(dir, "check-ignore", ".dr/analyzers/cbm/tier1.json").trim()).toBe(".dr/analyzers/cbm/tier1.json");
    }
  });

  it.serial("changes nothing when .dr/ is already ignored, in any spelling", async () => {
    gitInit(dir);
    await writeFile(path.join(dir, ".gitignore"), ".dr\n", "utf-8");
    const result = await ensureDotDrIgnored(dir);
    expect(result).toMatchObject({ added: false, ignored: true });
    expect(await readFile(path.join(dir, ".gitignore"), "utf-8")).toBe(".dr\n");
  });

  it.serial("sees an ignore rule in a parent folder's .gitignore", async () => {
    gitInit(dir);
    await writeFile(path.join(dir, ".gitignore"), ".dr/\n", "utf-8");
    const project = path.join(dir, "services", "orders");
    await mkdir(project, { recursive: true });
    const result = await ensureDotDrIgnored(project);
    expect(result).toMatchObject({ added: false, ignored: true, gitChecked: true });
    await expect(readFile(path.join(project, ".gitignore"), "utf-8")).rejects.toThrow();
  });

  it.serial("leaves a negation alone and warns", async () => {
    gitInit(dir);
    await writeFile(path.join(dir, ".gitignore"), "*\n!/.dr/\n", "utf-8");
    const result = await ensureDotDrIgnored(dir);
    expect(result).toMatchObject({ added: false, negated: true });
    expect(await readFile(path.join(dir, ".gitignore"), "utf-8")).toBe("*\n!/.dr/\n");
    expect(dotDrIgnoreWarnings(result).join(" ")).toContain("un-ignores .dr/");
  });

  it.serial("replaces a .dr rule or comment already in the file instead of adding a second one (#1185)", async () => {
    gitInit(dir);
    await writeFile(
      path.join(dir, ".gitignore"),
      "node_modules/\n# the spec pin (.dr/spec, .dr/manifest.json) stays tracked\n.dr/analyzers/\n.dr-version\ndist/\n",
      "utf-8"
    );
    const result = await ensureDotDrIgnored(dir);
    expect(result).toMatchObject({ added: true, ignored: true });
    expect(result.replaced).toEqual(["# the spec pin (.dr/spec, .dr/manifest.json) stays tracked", ".dr/analyzers/"]);
    const text = await readFile(path.join(dir, ".gitignore"), "utf-8");
    // DR's block sits where the old lines were; lines about other things (.dr-version) are untouched
    expect(text).toBe(
      `node_modules/\n# Documentation Robotics: per-checkout spec reference and analyzer state (recreated by the CLI)\n${DOT_DR_IGNORE_LINE}\n.dr-version\ndist/\n`
    );
    expect(dotDrIgnoreNotes(result).join(" ")).toContain("Removed 2 line(s) about .dr that .gitignore already had");

    // A dry run names the same lines, and writes nothing
    await writeFile(
      path.join(dir, ".gitignore"),
      "node_modules/\n# the spec pin (.dr/spec, .dr/manifest.json) stays tracked\n.dr/analyzers/\n",
      "utf-8"
    );
    const dry = await ensureDotDrIgnored(dir, { dryRun: true });
    expect(dry).toMatchObject({
      added: false,
      wouldAdd: true,
      wouldWrite: [DOT_DR_IGNORE_LINE],
      replaced: ["# the spec pin (.dr/spec, .dr/manifest.json) stays tracked", ".dr/analyzers/"],
    });
    expect(await readFile(path.join(dir, ".gitignore"), "utf-8")).toContain(".dr/analyzers/");
  });

  it.serial("leaves a comment about something else alone: a *.dr extension, .dr-version, .drawio", async () => {
    gitInit(dir);
    const own = "# old *.dr exports live in exports/\n# .dr-version is ours\n# diagrams: .drawio files\nexports/\n";
    await writeFile(path.join(dir, ".gitignore"), own, "utf-8");
    const result = await ensureDotDrIgnored(dir);
    expect(result).toMatchObject({ added: true, ignored: true });
    expect(result.replaced).toBeUndefined();
    const text = await readFile(path.join(dir, ".gitignore"), "utf-8");
    expect(text.startsWith(own)).toBe(true);
    expect(text.endsWith(`${DOT_DR_IGNORE_LINE}\n`)).toBe(true);
  });

  describe("when git tracks files under .dr/ (#1185)", () => {
    async function trackDotDr() {
      gitInit(dir);
      await mkdir(path.join(dir, ".dr", "spec"), { recursive: true });
      await writeFile(path.join(dir, ".dr", "manifest.json"), "{}", "utf-8");
      await writeFile(path.join(dir, ".dr", "spec", "api.json"), "{}", "utf-8");
      await writeFile(path.join(dir, ".dr", "spec", "base.json"), "{}", "utf-8");
      git(dir, "add", ".dr");
      git(dir, "commit", "-q", "-m", "track .dr");
    }

    it.serial("changes nothing without a choice and returns the decision", async () => {
      await trackDotDr();
      const result = await ensureDotDrIgnored(dir);
      expect(result).toMatchObject({ added: false, ignored: false, trackedFiles: 3 });
      expect(result.decision).toMatchObject({
        wouldIgnoreTracked: 3,
        files: [".dr/manifest.json", ".dr/spec/api.json", ".dr/spec/base.json"],
        alreadyIgnored: false,
      });
      expect(result.decision!.options.map((option) => option.choice)).toEqual(["untrack", "keep-tracked", "skip"]);
      // Each option says exactly what it would change
      const [untrack, keep, skip] = result.decision!.options;
      expect(untrack).toMatchObject({ writes: ["/.dr/"], untracks: 3 });
      expect(untrack.replaces).toBeUndefined();
      expect(keep).toMatchObject({ writes: ["/.dr/*", "!/.dr/manifest.json", "!/.dr/spec/"] });
      expect(keep.untracks).toBeUndefined();
      expect(skip.writes).toBeUndefined();
      const lines = dotDrDecisionLines(result.decision!).join("\n");
      expect(lines).toContain("writes to .gitignore: /.dr/*  !/.dr/manifest.json  !/.dr/spec/");
      expect(lines).toContain("removes from git's index: 3 file(s) under .dr/");
      await expect(readFile(path.join(dir, ".gitignore"), "utf-8")).rejects.toThrow();
      expect(git(dir, "ls-files", "--", ".dr").trim().split("\n")).toHaveLength(3);
      expect(dotDrDecisionLines(result.decision!)[0]).toContain("git tracks 3 file(s) under .dr/");
      // A pending decision is the caller's to present, not a warning
      expect(dotDrIgnoreWarnings(result)).toEqual([]);
    });

    it.serial("untrack: ignores .dr/ and stages the removals, leaving the files on disk", async () => {
      await trackDotDr();
      const result = await ensureDotDrIgnored(dir, { tracked: "untrack" });
      expect(result).toMatchObject({ added: true, ignored: true, applied: "untrack", untracked: 3, trackedFiles: 0 });
      expect(git(dir, "ls-files", "--", ".dr").trim()).toBe("");
      expect(git(dir, "status", "--short", "--", ".dr").trim().split("\n")).toEqual([
        "D  .dr/manifest.json",
        "D  .dr/spec/api.json",
        "D  .dr/spec/base.json",
      ]);
      expect(await readFile(path.join(dir, ".dr", "manifest.json"), "utf-8")).toBe("{}");
      // The next git add of the upgrade just works
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "upgrade");
      expect(git(dir, "status", "--short").trim()).toBe("");
      expect(dotDrIgnoreNotes(result).join(" ")).toContain("Removed 3 file(s) under .dr/ from git's index");
    });

    it.serial("keep-tracked: ignores the rest of .dr/ and re-includes the tracked paths", async () => {
      await trackDotDr();
      const result = await ensureDotDrIgnored(dir, { tracked: "keep-tracked" });
      expect(result).toMatchObject({ added: true, applied: "keep-tracked", trackedFiles: 3 });
      expect(result.keptTracked).toEqual(["!/.dr/manifest.json", "!/.dr/spec/"]);
      const text = await readFile(path.join(dir, ".gitignore"), "utf-8");
      expect(text).toContain("/.dr/*\n!/.dr/manifest.json\n!/.dr/spec/\n");

      // An upgrade rewrites the tracked files and dr writes per-checkout state beside them
      await writeFile(path.join(dir, ".dr", "manifest.json"), '{"specVersion":"9"}', "utf-8");
      await writeFile(path.join(dir, ".dr", "spec", "ux.json"), "{}", "utf-8");
      await mkdir(path.join(dir, ".dr", "analyzers"), { recursive: true });
      await writeFile(path.join(dir, ".dr", "analyzers", "index.json"), "{}", "utf-8");
      await writeFile(path.join(dir, ".dr", "active-changeset"), "x", "utf-8");
      git(dir, "add", ".dr", ".gitignore");
      expect(git(dir, "status", "--short").trim().split("\n")).toEqual([
        "M  .dr/manifest.json",
        "A  .dr/spec/ux.json",
        "A  .gitignore",
      ]);

      // Decided: a later call asks nothing and changes nothing
      const again = await ensureDotDrIgnored(dir);
      expect(again.decision).toBeUndefined();
      expect(again.added).toBe(false);
      expect(await readFile(path.join(dir, ".gitignore"), "utf-8")).toBe(text);
    });

    it.serial("skip: leaves .gitignore and the index as they are", async () => {
      await trackDotDr();
      const result = await ensureDotDrIgnored(dir, { tracked: "skip" });
      expect(result).toMatchObject({ added: false, applied: "skip", trackedFiles: 3 });
      await expect(readFile(path.join(dir, ".gitignore"), "utf-8")).rejects.toThrow();
      expect(dotDrIgnoreNotes(result).join(" ")).toContain("as they are");
    });

    it.serial("asks again when an earlier run added the rule and left the files tracked", async () => {
      await trackDotDr();
      await writeFile(path.join(dir, ".gitignore"), `${DOT_DR_IGNORE_LINE}\n`, "utf-8");
      const result = await ensureDotDrIgnored(dir);
      expect(result.decision).toMatchObject({ wouldIgnoreTracked: 3, alreadyIgnored: true });
      expect(dotDrDecisionLines(result.decision!)[0]).toContain("git add .dr refuses them");

      const untracked = await ensureDotDrIgnored(dir, { tracked: "untrack" });
      expect(untracked).toMatchObject({ added: false, applied: "untrack", untracked: 3, trackedFiles: 0 });
      expect(await readFile(path.join(dir, ".gitignore"), "utf-8")).toBe(`${DOT_DR_IGNORE_LINE}\n`);
    });

    it.serial("the decision holds every tracked file; its lines name the first ten and say how to list the rest", async () => {
      gitInit(dir);
      await mkdir(path.join(dir, ".dr", "spec"), { recursive: true });
      const names = Array.from({ length: 14 }, (_, i) => `layer-${String(i + 1).padStart(2, "0")}.json`);
      for (const name of names) await writeFile(path.join(dir, ".dr", "spec", name), "{}", "utf-8");
      git(dir, "add", ".dr");
      git(dir, "commit", "-q", "-m", "track .dr");

      const { decision } = await ensureDotDrIgnored(dir);
      expect(decision!.wouldIgnoreTracked).toBe(14);
      expect(decision!.files).toEqual(names.map((name) => `.dr/spec/${name}`));

      const lines = dotDrDecisionLines(decision!);
      expect(lines[0]).toContain("git tracks 14 file(s) under .dr/");
      expect(lines[1]).toContain(".dr/spec/layer-10.json, and 4 more of 14 (git ls-files .dr lists them all)");
      expect(lines[1]).not.toContain("layer-11.json");
      const full = dotDrDecisionLines(decision!, { full: true });
      expect(full[1]).toContain("layer-14.json");
      expect(full[1]).not.toContain("more of");
    });

    it.serial("untrack removes a comment that says the files stay tracked, even when .dr/ is already ignored (#1185 follow-up)", async () => {
      await trackDotDr();
      const before = "node_modules/\n# The spec pin (.dr/spec, .dr/manifest.json) stays tracked\n/.dr/\n";
      await writeFile(path.join(dir, ".gitignore"), before, "utf-8");

      // The decision and the dry run both name the line that goes
      const { decision } = await ensureDotDrIgnored(dir);
      expect(decision!.alreadyIgnored).toBe(true);
      expect(decision!.options[0]).toMatchObject({
        choice: "untrack",
        writes: ["/.dr/"],
        replaces: ["# The spec pin (.dr/spec, .dr/manifest.json) stays tracked"],
        untracks: 3,
      });
      const dry = await ensureDotDrIgnored(dir, { tracked: "untrack", dryRun: true });
      expect(dry).toMatchObject({
        wouldWrite: ["/.dr/"],
        wouldUntrack: 3,
        replaced: ["# The spec pin (.dr/spec, .dr/manifest.json) stays tracked"],
      });
      expect(await readFile(path.join(dir, ".gitignore"), "utf-8")).toBe(before);

      const result = await ensureDotDrIgnored(dir, { tracked: "untrack" });
      expect(result).toMatchObject({ applied: "untrack", untracked: 3, trackedFiles: 0, ignored: true });
      expect(result.replaced).toEqual(["# The spec pin (.dr/spec, .dr/manifest.json) stays tracked"]);
      const text = await readFile(path.join(dir, ".gitignore"), "utf-8");
      expect(text).not.toContain("stays tracked");
      expect(text).toBe(
        `node_modules/\n# Documentation Robotics: per-checkout spec reference and analyzer state (recreated by the CLI)\n${DOT_DR_IGNORE_LINE}\n`
      );
      expect(dotDrIgnoreNotes(result).join(" ")).toContain("Removed 1 line(s) about .dr that .gitignore already had");
    });

    it.serial("a dry run of keep-tracked names the lines it would write and the ones they replace", async () => {
      await trackDotDr();
      await writeFile(path.join(dir, ".gitignore"), "# keep the spec\n.dr/analyzers/\n.dr/active-changeset\n", "utf-8");
      const dry = await ensureDotDrIgnored(dir, { tracked: "keep-tracked", dryRun: true });
      expect(dry).toMatchObject({
        applied: "keep-tracked",
        wouldWrite: ["/.dr/*", "!/.dr/manifest.json", "!/.dr/spec/"],
        replaced: [".dr/analyzers/", ".dr/active-changeset"],
      });
      expect(dry.wouldUntrack).toBeUndefined();
      // "# keep the spec" names no .dr path, so it is not dr's to remove
      const applied = await ensureDotDrIgnored(dir, { tracked: "keep-tracked" });
      expect(applied.replaced).toEqual([".dr/analyzers/", ".dr/active-changeset"]);
      expect(await readFile(path.join(dir, ".gitignore"), "utf-8")).toContain("# keep the spec\n");
    });

    it.serial("a dry run reports the choice and writes nothing", async () => {
      await trackDotDr();
      const result = await ensureDotDrIgnored(dir, { tracked: "untrack", dryRun: true });
      expect(result).toMatchObject({
        added: false,
        wouldAdd: true,
        wouldWrite: ["/.dr/"],
        wouldUntrack: 3,
        applied: "untrack",
        trackedFiles: 3,
      });
      await expect(readFile(path.join(dir, ".gitignore"), "utf-8")).rejects.toThrow();
      expect(git(dir, "ls-files", "--", ".dr").trim().split("\n")).toHaveLength(3);
    });
  });

  it.serial("a dry run says the rule would be added and writes nothing", async () => {
    gitInit(dir);
    const result = await ensureDotDrIgnored(dir, { dryRun: true });
    expect(result).toMatchObject({ added: false, wouldAdd: true, ignored: false });
    await expect(readFile(path.join(dir, ".gitignore"), "utf-8")).rejects.toThrow();
  });

  it.serial("works outside git from the project's own .gitignore", async () => {
    const first = await ensureDotDrIgnored(dir);
    expect(first).toMatchObject({ added: true, ignored: true, gitChecked: false, trackedFiles: 0 });
    const second = await ensureDotDrIgnored(dir);
    expect(second).toMatchObject({ added: false, ignored: true });
    const text = await readFile(path.join(dir, ".gitignore"), "utf-8");
    expect(text.split(DOT_DR_IGNORE_LINE).length).toBe(2);
  });
});

describe("a .git that git can't read (#2745)", () => {
  let dir: string;
  const env = { path: process.env.PATH, ceiling: process.env.GIT_CEILING_DIRECTORIES };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "dr-dot-dr-unreadable-"));
  });

  afterEach(async () => {
    process.env.PATH = env.path;
    if (env.ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = env.ceiling;
    await chmod(path.join(dir, ".git"), 0o755).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  async function trackedDotDr() {
    gitInit(dir);
    await mkdir(path.join(dir, ".dr"), { recursive: true });
    await writeFile(path.join(dir, ".dr", "manifest.json"), "{}", "utf-8");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
  }

  async function refuses(project: string) {
    await expect(ensureDotDrIgnored(project)).rejects.toThrow(/git could not read the repository[\s\S]*then run this again/);
    await expect(readFile(path.join(project, ".gitignore"), "utf-8")).rejects.toThrow("ENOENT");
  }

  it.serial("is not taken for no repository when HEAD is missing", async () => {
    await trackedDotDr();
    await rm(path.join(dir, ".git", "HEAD"));
    await refuses(dir);
  });

  it.serial("is not taken for no repository when HEAD is empty", async () => {
    await trackedDotDr();
    await writeFile(path.join(dir, ".git", "HEAD"), "");
    await refuses(dir);
  });

  it.serial.skipIf(process.getuid?.() === 0)("is not taken for no repository when .git can't be opened", async () => {
    await trackedDotDr();
    await chmod(path.join(dir, ".git"), 0o000);
    await refuses(dir);
  });

  it.serial("is not taken for no repository when .git is a link to nothing", async () => {
    await symlink("nowhere", path.join(dir, ".git"));
    await refuses(dir);
  });

  it.serial("stops the project below it, inside a repository git can read", async () => {
    gitInit(dir);
    const project = path.join(dir, "services", "orders");
    await mkdir(path.join(project, ".git"), { recursive: true });
    await refuses(project);
  });

  /** A git that answers every call as older git does outside a repository it can use */
  async function olderGit() {
    const bin = path.join(dir, "bin");
    await mkdir(bin);
    await writeFile(path.join(bin, "git"), "#!/bin/sh\necho \"fatal: Not a git repository: '.git'\" >&2\nexit 128\n");
    await chmod(path.join(bin, "git"), 0o755);
    process.env.PATH = `${bin}${path.delimiter}${env.path}`;
  }

  it.serial("is refused in older git's wording too", async () => {
    await olderGit();
    await mkdir(path.join(dir, "project", ".git"), { recursive: true });
    await refuses(path.join(dir, "project"));
  });

  it.serial("is not what a folder with no .git is, in older git's wording", async () => {
    await olderGit();
    await mkdir(path.join(dir, "project"));
    const result = await ensureDotDrIgnored(path.join(dir, "project"));
    expect(result).toMatchObject({ added: true, gitChecked: false });
  });

  it.serial("is not looked for past GIT_CEILING_DIRECTORIES, as git doesn't", async () => {
    await mkdir(path.join(dir, ".git"));
    const project = path.join(dir, "work", "project");
    await mkdir(project, { recursive: true });
    process.env.GIT_CEILING_DIRECTORIES = path.join(dir, "work");
    const result = await ensureDotDrIgnored(project);
    expect(result).toMatchObject({ added: true, gitChecked: false });
  });
});

describe("the files a choice un-ignores under .dr/ (#2746)", () => {
  let dir: string;
  const searchPath = process.env.PATH;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "dr-dot-dr-unignore-"));
  });

  afterEach(async () => {
    process.env.PATH = searchPath;
    await rm(dir, { recursive: true, force: true });
  });

  async function write(file: string, text = "{}") {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text, "utf-8");
  }

  /** A repository that tracks .dr/analyzers/kept.json, under these ignore rules */
  async function tracking(gitignore: string) {
    gitInit(dir);
    await write(".dr/analyzers/kept.json");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    await write(".gitignore", gitignore);
  }

  const untrackedNow = () =>
    git(dir, "status", "--porcelain", "--untracked-files=all", "--", ".dr")
      .split("\n")
      .filter((line) => line.startsWith("??"))
      .map((line) => line.slice(3))
      .sort();

  /** The plan, the answer and git status after keep-tracked */
  async function keepTracked() {
    const plan = await ensureDotDrIgnored(dir, { tracked: "keep-tracked", dryRun: true });
    const before = untrackedNow();
    const applied = await ensureDotDrIgnored(dir, { tracked: "keep-tracked" });
    const shown = untrackedNow().filter((file) => !before.includes(file));
    expect(plan.unignored ?? []).toEqual(shown);
    expect(applied.unignored ?? []).toEqual(shown);
    return shown;
  }

  it.serial("names a hidden clone under a kept path, and writes the rules", async () => {
    await tracking(".dr/analyzers/clone/\n");
    await mkdir(path.join(dir, ".dr/analyzers/clone"));
    gitInit(path.join(dir, ".dr/analyzers/clone"));
    expect(await keepTracked()).toEqual([".dr/analyzers/clone/"]);
  });

  it.serial("names a hidden clone a rule about its contents would not hide", async () => {
    await tracking(".dr/\n");
    await write(".dr/analyzers/.gitignore", "*\n!*/\n!*.json\n");
    await mkdir(path.join(dir, ".dr/analyzers/clone"));
    gitInit(path.join(dir, ".dr/analyzers/clone"));
    await write(".dr/analyzers/clone/file.json");
    expect(await keepTracked()).toContain(".dr/analyzers/clone/");
  });

  it.serial("names a file directly under .dr/ that a later negation brings back", async () => {
    await tracking(".dr/\n!*.json\n");
    await write(".dr/top.json");
    expect(await keepTracked()).toContain(".dr/top.json");
  });

  it.serial("reads more untracked paths than Node buffers by default", async () => {
    await tracking(".dr/analyzers/state/\n");
    await mkdir(path.join(dir, ".dr/analyzers/state"));
    const long = "n".repeat(230);
    for (let file = 0; file < 5000; file++) await writeFile(path.join(dir, `.dr/analyzers/state/${long}-${file}`), "");
    expect(await keepTracked()).toHaveLength(5000);
  }, 60_000);

  it.serial("asks git about a project in a subfolder, under the repository's own rules too", async () => {
    gitInit(dir);
    const project = path.join(dir, "services", "orders");
    await write("services/orders/.dr/analyzers/kept.json");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    await write(".gitignore", "shared.json\n");
    await write("services/orders/.gitignore", ".dr/**/*.json\n");
    const files = [".dr/spec/own.json", ".dr/spec/shared.json"];
    expect(await gitNewlyShows(project, files, "keep-tracked")).toEqual([]);
    expect(await gitNewlyShows(project, files, "untrack")).toEqual([]);
    await write("services/orders/.gitignore", ".dr/spec/\n");
    await write("services/orders/.dr/analyzers/local.json");
    // shared.json stays hidden by the repository root's rule
    expect((await ensureDotDrIgnored(project, { tracked: "keep-tracked", dryRun: true })).unignored).toBeUndefined();
  });

  it.serial("says git doesn't read a linked .gitignore, and plans by what git does read", async () => {
    gitInit(dir);
    await write(".dr/analyzers/kept.json");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    await write("rules", "");
    await symlink("rules", path.join(dir, ".gitignore"));
    // The rule untrack writes through the link hides nothing
    expect(await gitNewlyShows(dir, [".dr/spec/new.json"], "untrack")).toEqual([".dr/spec/new.json"]);
    for (const tracked of ["keep-tracked", "untrack"] as const) {
      await write("rules", "");
      git(dir, "add", ".dr/analyzers/kept.json");
      const result = await ensureDotDrIgnored(dir, { tracked });
      expect(result).toMatchObject({ added: true, ignored: false, linkedRules: true });
      expect(dotDrIgnoreWarnings(result).join(" ")).toContain("is a link, which git doesn't read");
      expect(dotDrIgnoreNotes(result).join(" ")).toContain("through the link");
    }
  });

  it.serial("says so again where the linked .gitignore already holds the lines", async () => {
    gitInit(dir);
    await write(".dr/analyzers/kept.json");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    await write("rules", "/.dr/*\n!/.dr/analyzers/\n");
    await symlink("rules", path.join(dir, ".gitignore"));
    const result = await ensureDotDrIgnored(dir);
    expect(result).toMatchObject({ added: false, ignored: false, linkedRules: true });
    expect(dotDrIgnoreWarnings(result)).toHaveLength(1);
  });

  it.serial("says what wasn't checked where git isn't installed and there is a .git", async () => {
    await mkdir(path.join(dir, ".git"));
    await mkdir(path.join(dir, "no-git"));
    process.env.PATH = path.join(dir, "no-git");
    const result = await ensureDotDrIgnored(dir);
    expect(result).toMatchObject({ added: true, gitChecked: false, gitMissing: true });
    expect(dotDrIgnoreWarnings(result)).toEqual([GIT_MISSING]);
  });

  it.serial("says nothing of a linked .gitignore where git's own exclude file ignores .dr/", async () => {
    gitInit(dir);
    await write(".dr/analyzers/kept.json");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    const lines = "/.dr/*\n!/.dr/analyzers/\n";
    await write("rules", lines);
    await write(".git/info/exclude", lines);
    await symlink("rules", path.join(dir, ".gitignore"));
    const result = await ensureDotDrIgnored(dir);
    expect(result).toMatchObject({ added: false, ignored: true });
    expect(result.linkedRules).toBeUndefined();
    expect(dotDrIgnoreWarnings(result)).toEqual([]);
  });

  it.serial("says a .gitignore is a link before the choice about tracked files is made", async () => {
    gitInit(dir);
    await write(".dr/analyzers/kept.json");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    await write("rules", "/.dr/\n");
    await symlink("rules", path.join(dir, ".gitignore"));
    const result = await ensureDotDrIgnored(dir);
    expect(result.decision).toBeDefined();
    expect(dotDrIgnoreWarnings(result).join(" ")).toContain("make it a regular file");
  });

  it.serial("warns that keep-tracked lines written through a link do nothing, though .dr/ is ignored", async () => {
    gitInit(dir);
    await write(".dr/analyzers/kept.json");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    await write("rules", "");
    await write(".git/info/exclude", "/.dr/\n");
    await symlink("rules", path.join(dir, ".gitignore"));
    for (const dryRun of [true, false]) {
      const result = await ensureDotDrIgnored(dir, { tracked: "keep-tracked", dryRun });
      expect(result.linkedRules).toBe(true);
    }
  });
});

describe("a replaced line and a tier1.json that holds a key (#2782)", () => {
  let dir: string;
  const KEY = "made-up-key-never-shown";
  const FILE = ".dr/analyzers/cbm/tier1.json";
  const NAMED = `/${FILE}*`;
  const keyed = JSON.stringify({ version: 1, credentials: { apiToken: KEY } });
  const keyless = JSON.stringify({ version: 1, credentials: { apiToken: "" } });
  /** Lines that hide the file without naming it: each is replaced by DR's block */
  const SPELLINGS = ["/.dr/analyzers/cbm/*.json", "/.dr/analyzers/", "/.dr/analyzers/cbm/", "/.dr/analyzers/cbm/tier1*"];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "dr-dot-dr-keyed-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function write(file: string, text: string) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text, "utf-8");
  }
  const gitignore = () => readFile(path.join(dir, ".gitignore"), "utf-8");
  /** Whether git would leave the file out of a commit, whatever the index holds */
  const hidden = () => spawnSync("git", ["check-ignore", "-q", "--no-index", "--", FILE], { cwd: dir }).status === 0;

  for (const spelling of SPELLINGS) {
    it.serial(`names the file where ${spelling} was all that hid it, the same twice over`, async () => {
      gitInit(dir);
      await write(FILE, keyed);
      // `!*/` defeats /.dr/
      await write(".gitignore", `/.dr/\n!*/\n${spelling}\n`);
      expect(hidden()).toBe(true);

      const plan = await ensureDotDrIgnored(dir, { dryRun: true });
      expect(plan).toMatchObject({ replaced: [spelling], keyLines: [NAMED], wouldWrite: [DOT_DR_IGNORE_LINE, NAMED] });

      const result = await ensureDotDrIgnored(dir);
      expect(result).toMatchObject({ added: true, replaced: [spelling], keyLines: [NAMED] });
      expect(hidden()).toBe(true);
      const first = await gitignore();
      expect(first.endsWith(`!*/\n${NAMED}\n`)).toBe(true);
      expect(dotDrIgnoreNotes(result).join("\n")).toContain(`${NAMED} goes last in .gitignore`);
      expect(JSON.stringify([plan, result, dotDrIgnoreNotes(result), dotDrIgnoreWarnings(result)])).not.toContain(KEY);

      expect((await ensureDotDrIgnored(dir)).keyLines).toBeUndefined();
      expect(await gitignore()).toBe(first);
    });
  }

  it.serial("names a folder's glob characters as themselves", async () => {
    gitInit(dir);
    const file = ".dr/analyzers/a[1]?/tier1.json";
    await write(file, keyed);
    await write(".gitignore", "/.dr/\n!*/\n/.dr/analyzers/\n");
    const result = await ensureDotDrIgnored(dir);
    expect(result.keyLines).toEqual(["/.dr/analyzers/a\\[1]\\?/tier1.json*"]);
    expect(spawnSync("git", ["check-ignore", "-q", "--no-index", "--", file], { cwd: dir }).status).toBe(0);
    const first = await gitignore();
    await ensureDotDrIgnored(dir);
    expect(await gitignore()).toBe(first);
  });

  it.serial("names the folder where a .gitignore inside it outranks a line naming the file", async () => {
    gitInit(dir);
    await write(FILE, keyed);
    await write(".dr/analyzers/cbm/.gitignore", "!*.json\n");
    await write(".gitignore", "/.dr/\n!*/\n/.dr/analyzers/\n");
    expect(hidden()).toBe(true);
    const result = await ensureDotDrIgnored(dir);
    expect(result.keyLines).toEqual(["/.dr/analyzers/cbm/"]);
    expect(hidden()).toBe(true);
    const first = await gitignore();
    await ensureDotDrIgnored(dir);
    expect(await gitignore()).toBe(first);
  });

  it.serial("names a folder further up where a .gitignore above the analyzer's outranks its lines", async () => {
    gitInit(dir);
    await write(FILE, keyed);
    await write(".dr/analyzers/.gitignore", "!cbm/\n!cbm/*\n");
    await write(".gitignore", "/.dr/\n!*/\n");
    const result = await ensureDotDrIgnored(dir);
    expect(result.keyLines).toEqual(["/.dr/analyzers/"]);
    expect(hidden()).toBe(true);
    const first = await gitignore();
    await ensureDotDrIgnored(dir);
    expect(await gitignore()).toBe(first);
  });

  it.serial("gives the same .gitignore twice for two analyzers' files, one needing its folder", async () => {
    gitInit(dir);
    await write(".dr/analyzers/aaa/tier1.json", keyed);
    await write(".dr/analyzers/bbb/tier1.json", keyed);
    await write(".dr/analyzers/bbb/.gitignore", "!*\n");
    await write(".gitignore", "/.dr/analyzers/\n!*/\n");
    const result = await ensureDotDrIgnored(dir);
    expect(result.keyLines).toEqual(["/.dr/analyzers/aaa/tier1.json*", "/.dr/analyzers/bbb/"]);
    const first = await gitignore();
    const again = await ensureDotDrIgnored(dir);
    expect(await gitignore()).toBe(first);
    expect(again.replaced ?? []).not.toContain("/.dr/analyzers/bbb/");
  });

  it.serial("says what keep-tracked loses where only /.dr/ can hide the file", async () => {
    gitInit(dir);
    await write(FILE, keyed);
    await write(".dr/spec/base.json", "{}");
    await write(".dr/.gitignore", "!*/\n!*.json\n");
    expect(spawnSync("git", ["add", "-f", ".dr/spec/base.json"], { cwd: dir }).status).toBe(0);
    const asked = await ensureDotDrIgnored(dir);
    const option = asked.decision?.options.find((o) => o.choice === "keep-tracked");
    expect(option && "why" in option ? option.why : "").toContain("git add -u .dr");
    expect(option?.effect).not.toContain("git add .dr stages them");
    const result = await ensureDotDrIgnored(dir, { tracked: "keep-tracked" });
    expect(result.keyLines).toEqual(["/.dr/"]);
    expect(hidden()).toBe(true);
    expect(dotDrIgnoreWarnings(result).join("\n")).toContain("then the last /.dr/ line");
    expect(dotDrIgnoreNotes(result).join("\n")).not.toContain("except");
    // What the warning says to do keeps the tracked files as asked
    await rm(path.join(dir, ".dr/.gitignore"));
    await write(".gitignore", (await gitignore()).replace(/\/\.dr\/\n$/, ""));
    expect(spawnSync("git", ["add", ".dr"], { cwd: dir }).status).toBe(0);
  });

  it.serial("outside git, names the folder of the outermost .gitignore under .dr/", async () => {
    await write(FILE, keyed);
    await write(".dr/analyzers/.gitignore", "!cbm/\n!cbm/*\n");
    await write(".gitignore", "/.dr/analyzers/\n!*/\n");
    const result = await ensureDotDrIgnored(dir);
    expect(result.keyLines).toEqual(["/.dr/analyzers/"]);
  });

  it.serial("outside git, names the folder that has a .gitignore of its own", async () => {
    await write(FILE, keyed);
    await write(".dr/analyzers/cbm/.gitignore", "!tier1.json\n");
    await write(".gitignore", "/.dr/analyzers/\n!*/\n");
    const result = await ensureDotDrIgnored(dir);
    expect(result.keyLines).toEqual(["/.dr/analyzers/cbm/"]);
  });

  it.serial("outside git, writes no line that is already there after the last ! line", async () => {
    await write(FILE, keyed);
    await write(".gitignore", `!.env.example\n${NAMED}\n`);
    const result = await ensureDotDrIgnored(dir);
    expect(result.keyLines).toBeUndefined();
    expect((await gitignore()).split(NAMED).length).toBe(2);
  });

  it.serial("adds no line where DR's own rule hides the file, as it usually does", async () => {
    gitInit(dir);
    await write(FILE, keyed);
    for (const before of ["", ".dr/analyzers/\n", "/.dr/analyzers/cbm/*.json\nnode_modules/\n"]) {
      await write(".gitignore", before);
      const result = await ensureDotDrIgnored(dir);
      expect(result.added).toBe(true);
      expect(result.keyLines).toBeUndefined();
      expect(await gitignore()).not.toContain("tier1");
      expect(hidden()).toBe(true);
    }
  });

  it.serial("adds no line for a file that holds no key", async () => {
    gitInit(dir);
    await write(FILE, keyless);
    await write(".gitignore", `/.dr/\n!*/\n/.dr/analyzers/cbm/*.json\n`);
    const result = await ensureDotDrIgnored(dir);
    expect(result.keyLines).toBeUndefined();
    expect(await gitignore()).not.toContain("tier1");
  });

  it.serial("names a file it can't parse, which may hold a key", async () => {
    gitInit(dir);
    await write(FILE, `{"credentials": {"apiToken": "${KEY}"`);
    await write(".gitignore", `/.dr/\n!*/\n/.dr/analyzers/\n`);
    const result = await ensureDotDrIgnored(dir);
    expect(result.keyLines).toEqual([NAMED]);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it.serial("names a keyed file git could already add", async () => {
    gitInit(dir);
    await write(FILE, keyed);
    // DR's block takes the place of /.dr/, above the line that defeats it
    await write(".gitignore", "/.dr/\n!*/\n");
    expect(hidden()).toBe(false);
    expect((await ensureDotDrIgnored(dir)).keyLines).toEqual([NAMED]);
    expect(hidden()).toBe(true);
  });

  /** A repository that tracks another analyzer file, with `.dr/analyzers/` ignored */
  async function tracking(tier1: string) {
    gitInit(dir);
    await write(".dr/analyzers/kept.json", "{}");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    await write(FILE, tier1);
    await write(".gitignore", "/.dr/analyzers/\n");
  }

  it.serial("keep-tracked says it names a keyed file that its own re-include line would show", async () => {
    await tracking(keyed);
    const asked = await ensureDotDrIgnored(dir);
    const option = asked.decision!.options.find((o) => o.choice === "keep-tracked")!;
    expect(option.writes).toContain(NAMED);
    expect(dotDrDecisionLines(asked.decision!).join("\n")).toContain(`${NAMED} goes last in .gitignore`);
    expect(asked.decision!.options.find((o) => o.choice === "untrack")!.writes).not.toContain(NAMED);

    const result = await ensureDotDrIgnored(dir, { tracked: "keep-tracked" });
    expect(result.keyLines).toEqual([NAMED]);
    expect(result.unignored ?? []).not.toContain(FILE);
    expect(hidden()).toBe(true);
    const first = await gitignore();
    await ensureDotDrIgnored(dir, { tracked: "keep-tracked" });
    expect(await gitignore()).toBe(first);
  });

  it.serial("keep-tracked leaves a file with no key to be shared", async () => {
    await tracking(keyless);
    const result = await ensureDotDrIgnored(dir, { tracked: "keep-tracked" });
    expect(result.keyLines).toBeUndefined();
    expect(result.unignored).toContain(FILE);
    expect(hidden()).toBe(false);
  });

  it.serial("outside git, names a keyed file only where a ! line could undo DR's rule", async () => {
    await write(FILE, keyed);
    await write(".gitignore", ".dr/analyzers/\n");
    expect((await ensureDotDrIgnored(dir)).keyLines).toBeUndefined();

    await write(".gitignore", "!*/\n.dr/analyzers/\n");
    expect((await ensureDotDrIgnored(dir)).keyLines).toEqual([NAMED]);
    const first = await gitignore();
    await ensureDotDrIgnored(dir);
    expect(await gitignore()).toBe(first);
    gitInit(dir);
    expect(hidden()).toBe(true);
  });
});
