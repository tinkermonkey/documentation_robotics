/**
 * Reading many files at a commit in one call (#2748): what it answers is what reading each alone answers,
 * and what it can't answer it leaves out.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { codeChangesSince } from "../../../src/analyzers/code-changes.js";
import { readBlobsAtCommit } from "../../../src/core/git-batch.js";

let root: string;
let base: string;

function git(...args: string[]): string {
  const r = childProcess.spawnSync("git", args, { cwd: root, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function write(file: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}

/** Files the base held: an empty one, one without a last newline, one with bytes that are not text. */
const HELD: Record<string, string> = {
  "src/a.ts": "export const a = 1;\n",
  "src/empty.ts": "",
  "src/no-newline.ts": "const x = 'é';",
  "src/binary.bin": "a\u0000b\nc\n\n",
  "src/with space.ts": "1 1\nabc blob 3\n",
  "src/café.ts": "export const accented = true;\n",
  "src/sub/b.ts": "b\n",
  "src/[id]/page.tsx": "export default null;\n",
  "src/[id]/empty.tsx": "",
};

/** Paths that were not files at the base, or that git may name another way. */
const OTHERS = ["src/never.ts", "src/sub", "src", "nothing/here.ts", "src/cafe\u0301.ts", "src/nevér.ts", "src/A.ts", "src/*.ts", ":(glob)**", "src/sub/", "./src/a.ts", "src/../src/a.ts", "../outside.ts", "src/a.ts/inside", "vendor", "src/with\nnewline.ts", "src/[slug]/page.tsx"];

beforeAll(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "git-batch-")));
  git("init", "-q", "-b", "main");
  for (const [name, value] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) git("config", name, value);
  for (const [file, text] of Object.entries(HELD)) write(file, text);
  git("add", "-A");
  // a submodule's entry: in the tree, with no content here to read
  git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor`);
  git("commit", "-qm", "base");
  base = git("rev-parse", "HEAD");
  write("src/a.ts", "export const a = 2;\n");
  git("add", "src/a.ts");
  git("commit", "-qm", "change");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("reading many files at a commit (#2748)", () => {
  it("answers the text of each file the commit held, and null for a plain path it had nothing at", () => {
    const read = readBlobsAtCommit(root, base, [...Object.keys(HELD), ...OTHERS]);
    for (const [file, text] of Object.entries(HELD)) expect([file, read.get(file)]).toEqual([file, text]);
    expect(OTHERS.filter((file) => read.has(file)).sort()).toEqual(["nothing/here.ts", "src/*.ts", "src/A.ts", "src/a.ts/inside", "src/never.ts", ":(glob)**", "src/[slug]/page.tsx"].sort());
    for (const file of OTHERS) if (read.has(file)) expect([file, read.get(file)]).toEqual([file, null]);
  });

  it("leaves everything out where git can't read the commit", () => {
    expect(readBlobsAtCommit(root, "f".repeat(40), ["src/a.ts", "src/never.ts"]).size).toBe(0);
  });

  it("believes nothing of output cut short, whatever git's status says", () => {
    const whole = childProcess.spawnSync("git", ["cat-file", "--batch"], { cwd: root, input: `${base}^{commit}\n${base}:src/a.ts\n` }).stdout as Buffer;
    const cut = { status: 0, stdout: whole.subarray(0, whole.length - 8) };
    const spawned = spyOn(childProcess, "spawnSync");
    try {
      // git had written all it would: its status is 0, and the error says the buffer ran out
      // (the whole output, so that only the error says it was cut)
      spawned.mockImplementationOnce((() => ({ status: 0, stdout: whole, error: new Error("ENOBUFS") })) as never);
      expect(readBlobsAtCommit(root, base, ["src/a.ts"]).size).toBe(0);
      spawned.mockImplementationOnce((() => cut) as never);
      expect(readBlobsAtCommit(root, base, ["src/a.ts"]).size).toBe(0);
    } finally {
      spawned.mockRestore();
    }
  });

  it("asks in more than one call where there are many files", () => {
    const many = [...Array.from({ length: 1200 }, (_, i) => `src/never-${i}.ts`), "src/a.ts"];
    const read = readBlobsAtCommit(root, base, many);
    expect(read.size).toBe(many.length);
    expect(read.get("src/a.ts")).toBe(HELD["src/a.ts"]);
  });

  it("leaves fileAtBase answering the same with and without it, from the top and from a folder below", async () => {
    for (const [from, prefix] of [[root, ""], [path.join(root, "src"), "src/"]] as const) {
      const files = [...Object.keys(HELD), ...OTHERS].map((file) => (file.startsWith(prefix) ? file.slice(prefix.length) : file));
      const alone = await codeChangesSince(from, base);
      const together = await codeChangesSince(from, base);
      if ("error" in alone || "error" in together) throw new Error("no range");
      together.readAtBase!(files);
      expect(files.map((file) => [file, together.fileAtBase(file)])).toEqual(files.map((file) => [file, alone.fileAtBase(file)]));
    }
  });

  it("says a file named like a pattern was not there, where `git show` prints nothing", async () => {
    const changes = await codeChangesSince(root, base);
    if ("error" in changes) throw new Error("no range");
    expect(changes.fileAtBase("src/[slug]/page.tsx")).toBeNull();
    // a name the batch is not asked about
    expect(changes.fileAtBase("src/[名]/page.tsx")).toBeNull();
    expect(changes.fileAtBase("src/[id]/page.tsx")).toBe(HELD["src/[id]/page.tsx"]);
    expect(changes.fileAtBase("src/empty.ts")).toBe("");
    // an empty file named some other way than git names it is still there
    expect(changes.fileAtBase("./src/empty.ts")).toBe("");
    // and one `git show` reads as a pattern, from a folder below: the tree has it
    const below = await codeChangesSince(path.join(root, "src"), base);
    if ("error" in below) throw new Error("no range");
    expect(below.fileAtBase("./[id]/empty.tsx")).toBe("");
  });

  it("can't tell whether a file that read as empty was there, where the tree can't be listed", async () => {
    const changes = await codeChangesSince(root, base);
    if ("error" in changes) throw new Error("no range");
    const real = childProcess.spawnSync;
    const spawned = spyOn(childProcess, "spawnSync").mockImplementation(((command: string, args: string[], options: object) =>
      args.includes("ls-tree") ? { status: 128, stdout: "", stderr: "fatal" } : real(command, args, options)) as never);
    try {
      expect(changes.fileAtBase("src/empty.ts")).toBeUndefined();
    } finally {
      spawned.mockRestore();
    }
  });

  it("says so too for a codebase root below a folder named like a pattern", async () => {
    write("apps/[tenant]/new.ts", "export const n = 1;\n");
    const changes = await codeChangesSince(path.join(root, "apps/[tenant]"), base);
    if ("error" in changes) throw new Error("no range");
    expect(changes.fileAtBase("new.ts")).toBeNull();
  });

  it("reads them without starting git for each", async () => {
    const changes = await codeChangesSince(root, base);
    if ("error" in changes) throw new Error("no range");
    changes.readAtBase!(["src/a.ts", "src/empty.ts", "src/never.ts"]);
    const spawned = spyOn(childProcess, "spawnSync");
    try {
      expect([changes.fileAtBase("src/a.ts"), changes.fileAtBase("src/empty.ts"), changes.fileAtBase("src/never.ts")]).toEqual([HELD["src/a.ts"], "", null]);
      expect(spawned).not.toHaveBeenCalled();
      // the spy does see the call one more file makes
      changes.fileAtBase("src/no-newline.ts");
      expect(spawned).toHaveBeenCalledTimes(1);
    } finally {
      spawned.mockRestore();
    }
  });
});
