/**
 * An upgrade in a repository that tracks files under .dr/ (#2746): the files the plan names, the
 * files the answer after applying names and what `git status` then shows are the same ones, for each
 * ignore rule, each choice about the tracked files and a plain or linked .dr/spec. A change to how
 * the ignore rules are read is checked here against git itself.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDr } from "../../helpers/cli-runner.js";
import { resetProjectRoot } from "../../../src/mcp/project-root.js";
import { clearModelCache } from "../../../src/mcp/tools/shared.js";
import { projectUpgradeHandler } from "../../../src/mcp/tools/project-tools.js";

type Choice = "untrack" | "keep-tracked" | "skip" | undefined;

/** Where the ignore rule under test is written */
interface Rule {
  name: string;
  gitignore?: string;
  exclude?: string;
  /** A file core.excludesFile names, relative to the repository */
  excludesFile?: string;
}

const RULES: Rule[] = [
  { name: "no rule" },
  { name: ".dr/spec/", gitignore: ".dr/spec/\n" },
  { name: ".dr/spec", gitignore: ".dr/spec\n" },
  { name: ".dr/**/*.json", gitignore: ".dr/**/*.json\n" },
  { name: "product.json", gitignore: "product.json\n" },
  { name: ".dr/", gitignore: ".dr/\n" },
  { name: "!/.dr/", gitignore: "!/.dr/\n" },
  { name: "product.json in info/exclude", exclude: "product.json\n" },
  { name: "product.json in core.excludesFile", excludesFile: "product.json\n" },
];

const CHOICES: Choice[] = [undefined, "untrack", "keep-tracked", "skip"];

/**
 * stale-*: an older spec reference, so the upgrade installs one (product.json is missing from it);
 * current: nothing to upgrade, with product.json there and untracked.
 */
const LAYOUTS = ["stale-plain", "stale-linked", "current"] as const;
type Layout = (typeof LAYOUTS)[number];

let base: string;

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "core.quotePath=false", ...args],
    { cwd, encoding: "utf8" }
  );
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** What git status says under .dr/ */
function status(cwd: string) {
  const lines = git(cwd, "status", "--porcelain", "--untracked-files=all", "--", ".dr").split("\n").filter(Boolean);
  const of = (code: string) => lines.filter((line) => line.startsWith(code)).map((line) => line.slice(3)).sort();
  return { rewrites: of(" M"), removes: of(" D"), untracked: of("??"), unindexed: of("D ").length };
}

async function makeTemplate(layout: Layout): Promise<void> {
  const root = join(base, layout);
  await mkdir(root, { recursive: true });
  expect((await runDr(["init", "--name", "Plan Matches Git"], { cwd: root })).exitCode).toBe(0);
  await rm(join(root, ".gitignore"), { force: true });
  await mkdir(join(root, ".dr/analyzers"), { recursive: true });
  await writeFile(join(root, ".dr/analyzers/kept.json"), "{}");
  if (layout !== "current") {
    await rm(join(root, ".dr/spec/product.json"));
    await writeFile(join(root, ".dr/manifest.json"), JSON.stringify({ specVersion: "0.8.4" }));
    await writeFile(join(root, ".dr/spec/base.json"), "{}");
    await writeFile(join(root, ".dr/spec/gone.json"), "{}");
  }
  git(root, "init", "-q");
  git(root, "add", "-A");
  if (layout === "current") git(root, "rm", "-q", "--cached", ".dr/spec/product.json");
  git(root, "commit", "-qm", "base");
  if (layout === "stale-linked") {
    await rename(join(root, ".dr/spec"), join(root, "spec-elsewhere"));
    await symlink("../spec-elsewhere", join(root, ".dr/spec"));
    git(root, "rm", "-r", "-q", "--cached", ".dr/spec");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "link");
  }
  // Untracked, and visible until a rule hides it
  await writeFile(join(root, ".dr/analyzers/local.json"), "{}");
}

/** A copy of the layout's repository with the rule in place */
async function project(layout: Layout, rule: Rule): Promise<string> {
  const root = await mkdtemp(join(base, "case-"));
  await cp(join(base, layout), root, { recursive: true, verbatimSymlinks: true });
  // Whatever excludes files the machine has must not decide the outcome
  git(root, "config", "core.excludesFile", rule.excludesFile ? "excluded-by-config" : join(base, "no-excludes"));
  if (rule.excludesFile) await writeFile(join(root, "excluded-by-config"), rule.excludesFile);
  if (rule.exclude) await writeFile(join(root, ".git/info/exclude"), rule.exclude);
  if (rule.gitignore) await writeFile(join(root, ".gitignore"), rule.gitignore);
  return root;
}

const added = (after: string[], before: string[]) => after.filter((file) => !before.includes(file));
const named = (...lists: Array<string[] | undefined>) => lists.flatMap((list) => list ?? []).sort();

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "dr-plan-git-"));
  for (const layout of LAYOUTS) await makeTemplate(layout);
}, 60_000);

afterAll(async () => {
  resetProjectRoot();
  clearModelCache();
  await rm(base, { recursive: true, force: true });
});

async function upgrade(root: string, args: Record<string, unknown>): Promise<any> {
  clearModelCache();
  const result = await projectUpgradeHandler({ rootPath: root, ...args } as any);
  return JSON.parse(result.content[0]!.text as string);
}

describe("project_upgrade names what git status then shows (#2746)", () => {
  for (const layout of LAYOUTS) {
    for (const rule of RULES) {
      for (const choice of CHOICES) {
        it(`${layout}, ${rule.name}, ${choice ?? "no choice"}`, async () => {
          const root = await project(layout, rule);
          const chosen = choice ? { gitignore: choice } : {};
          const before = status(root);
          const gitignoreBefore = await readFile(join(root, ".gitignore"), "utf-8").catch(() => null);

          const preview = await upgrade(root, chosen);
          expect(status(root)).toEqual(before);
          expect(await readFile(join(root, ".gitignore"), "utf-8").catch(() => null)).toBe(gitignoreBefore);
          const applied = await upgrade(root, { apply: true, ...chosen });
          const after = status(root);
          const shown = added(after.untracked, before.untracked);

          const current = layout === "current";
          expect(preview.status).toBe(current ? "up-to-date" : "preview");
          const plan = current ? preview : preview.outsideModel;
          expect(named(plan.specReferenceInGit?.adds, plan.gitignore?.unignore)).toEqual(shown);
          expect(named(applied.specReferenceInGit?.adds, applied.gitignore?.unignored)).toEqual(shown);
          // What the install put there is not said to have been hidden
          if (!current) expect(JSON.stringify(applied.gitignore?.notes ?? [])).not.toContain(".dr/spec/product.json");
          expect(plan.gitignore?.untrack ?? 0).toBe(after.unindexed);
          expect(applied.gitignore?.untracked ?? 0).toBe(after.unindexed);
          // untrack takes every tracked file out of the index, so git status no longer says how the
          // install changed them
          if (!current && choice !== "untrack") {
            for (const answer of [plan.specReferenceInGit, applied.specReferenceInGit]) {
              expect(named(answer.rewrites)).toEqual(after.rewrites);
              expect(named(answer.removes)).toEqual(after.removes);
            }
          }
        }, 30_000);
      }
    }
  }
});

/** The files `dr upgrade` lists under one word of its plan */
const listed = (output: string, action: string) =>
  [...output.matchAll(new RegExp(`^\\s*${action}\\s+(\\.dr/\\S+)`, "gm"))].map((match) => match[1]!).sort();

describe("dr upgrade names what git status then shows (#2746)", () => {
  const rules = RULES.filter((rule) => ["no rule", ".dr/spec/", ".dr/spec", ".dr/**/*.json", "product.json"].includes(rule.name));
  for (const layout of LAYOUTS) {
    for (const rule of rules) {
      for (const choice of ["untrack", "keep-tracked"] as const) {
        it(`${layout}, ${rule.name}, ${choice}`, async () => {
          const root = await project(layout, rule);
          const before = status(root);
          const preview = await runDr(["upgrade", "--dry-run", "--dot-dr", choice], { cwd: root });
          expect(preview.exitCode).toBe(0);
          expect(status(root)).toEqual(before);
          const run = await runDr(["upgrade", "--yes", "--dot-dr", choice], { cwd: root });
          expect(run.exitCode).toBe(0);
          const after = status(root);
          const shown = added(after.untracked, before.untracked);

          if (layout !== "current") expect(run.stdout).not.toMatch(/a replaced line hid: .*product\.json/);
          for (const output of [preview.stdout, run.stdout]) {
            expect(named(listed(output, "add"), listed(output, "unignore"))).toEqual(shown);
            expect(Number(/^\s*untrack\s+(\d+) file/m.exec(output)?.[1] ?? 0)).toBe(after.unindexed);
            if (layout !== "current" && choice !== "untrack") {
              expect(listed(output, "rewrite")).toEqual(after.rewrites);
              expect(listed(output, "remove")).toEqual(after.removes);
            }
          }
        }, 30_000);
      }
    }
  }
});

describe("an up-to-date model's preview says what gitignore changes (#2746)", () => {
  it("names what untrack removes from git's index and replaces, and asks for the choice again", async () => {
    const root = await project("current", { name: "note", gitignore: "# .dr/spec stays tracked\n.dr/**/*.json\n" });
    const preview = await upgrade(root, { gitignore: "untrack" });
    expect(preview.status).toBe("up-to-date");
    expect(preview.gitignore.untrack).toBeGreaterThan(0);
    expect(preview.gitignore.replace).toEqual(["# .dr/spec stays tracked", ".dr/**/*.json"]);
    expect(preview.next).toContain("git's index");
    expect(preview.next).toContain('gitignore: "untrack"');
  });

  it("shortens a long list of un-ignored files, and returns it whole with detail: full", async () => {
    const root = await project("current", { name: "hidden", gitignore: ".dr/analyzers/state/\n" });
    await mkdir(join(root, ".dr/analyzers/state"));
    for (let file = 10; file < 35; file++) await writeFile(join(root, `.dr/analyzers/state/${file}`), "");
    const preview = await upgrade(root, { gitignore: "keep-tracked" });
    expect(preview.gitignore.unignore).toHaveLength(10);
    expect(preview.gitignore.omitted).toBeGreaterThanOrEqual(15);
    expect(preview.gitignore.more).toContain('detail: "full"');
    expect(preview.next).toContain("untracked file(s) under .dr/");
    const full = await upgrade(root, { gitignore: "keep-tracked", detail: "full" });
    expect(full.gitignore.unignore.length).toBe(10 + preview.gitignore.omitted);
    const applied = await upgrade(root, { apply: true, gitignore: "keep-tracked" });
    expect(applied.gitignore.unignored).toHaveLength(10);
    expect(applied.gitignore.more).toContain("git status");
  });

  it("says what it could not check", async () => {
    const root = await project("current", { name: "none" });
    await rm(join(root, ".gitignore"), { force: true });
    await mkdir(join(root, ".gitignore"));
    const preview = await upgrade(root, {});
    expect(preview.status).toBe("up-to-date");
    expect(preview.outsideModelErrors.join(" ")).toContain("Could not check .gitignore");
  });
});
