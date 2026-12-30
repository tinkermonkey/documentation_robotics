/**
 * Every file dr writes is replaced, not rewritten (#2869): a reader in another process sees the old
 * file or the new one, never a mix, and the replacement keeps what a plain write kept.
 */

import { describe, it, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, chown, link, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile as plainWrite } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicCopy, atomicWrite, TEMP_FILE, writeFile, writeOutput } from "../../../src/utils/file-io.js";

async function withTestDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "dr-atomic-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const mode = async (file: string): Promise<number> => (await stat(file)).mode & 0o7777;

describe("writing the files dr keeps (#2869)", () => {
  it("never shows a reader in another process a partial or mixed file", async () => {
    await withTestDir(async (dir) => {
      // The manifest's case: the save after a load adds `description: ""`, so the new text is the
      // old one with 18 bytes more near the top. A plain write lets a reader that already has the
      // old text read on into the new one, and see the last line twice.
      const layers = "layers:\n" + "  motivation:\n    enabled: true\n".repeat(60);
      const before = `project:\n  name: a\n${layers}`;
      const after = `project:\n  name: a\n  description: ""\n${layers}`;
      const file = join(dir, "manifest.yaml");
      const stop = join(dir, "stop");
      await plainWrite(join(dir, "before"), before);
      await plainWrite(join(dir, "after"), after);
      await writeFile(file, before);

      const reader = Bun.spawn(
        ["bun", join(import.meta.dir, "../../helpers/file-reader.ts"), file, stop, join(dir, "before"), join(dir, "after")],
        { stdout: "pipe", stderr: "pipe" }
      );
      const output = reader.stdout.getReader();
      const decoder = new TextDecoder();
      let text = decoder.decode((await output.read()).value);
      expect(text).toStartWith("ready");
      for (let i = 0; i < 2000; i++) await writeFile(file, i % 2 ? before : after);
      await plainWrite(stop, "");
      for (let chunk = await output.read(); !chunk.done; chunk = await output.read()) text += decoder.decode(chunk.value);

      const result = JSON.parse(text.split("\n")[1]) as { seen: number; other: number; example?: string };
      expect(result.example).toBeUndefined();
      expect(result.other).toBe(0);
      expect(result.seen).toBeGreaterThan(100);
    });
  }, 60_000);

  it("keeps the file's mode, and creates a new file with the usual one", async () => {
    await withTestDir(async (dir) => {
      const file = join(dir, "file");
      await plainWrite(file, "old");
      await chmod(file, 0o660);
      await atomicWrite(file, "new");
      expect(await mode(file)).toBe(0o660);

      await plainWrite(join(dir, "plain"), "x");
      await atomicWrite(join(dir, "created"), "x");
      expect(await mode(join(dir, "created"))).toBe(await mode(join(dir, "plain")));
    });
  });

  it.skipIf(process.getuid?.() === 0)("refuses a read-only file, as a plain write does", async () => {
    await withTestDir(async (dir) => {
      const file = join(dir, "file");
      await plainWrite(file, "kept");
      await chmod(file, 0o444);
      await expect(atomicWrite(file, "new")).rejects.toThrow(/EACCES|permission/i);
      expect(await readFile(file, "utf-8")).toBe("kept");
      expect(await readdir(dir)).toEqual(["file"]);
    });
  });

  it("writes through a symlink, relative or not yet pointing at a file", async () => {
    await withTestDir(async (dir) => {
      await mkdir(join(dir, "real"));
      await mkdir(join(dir, "links"));
      await plainWrite(join(dir, "real", "there"), "old");
      await symlink("../real/there", join(dir, "links", "there"));
      await symlink("../real/later", join(dir, "links", "later"));

      for (const name of ["there", "later"]) {
        await atomicWrite(join(dir, "links", name), "new");
        expect((await lstat(join(dir, "links", name))).isSymbolicLink()).toBe(true);
        expect(await readFile(join(dir, "real", name), "utf-8")).toBe("new");
      }
      expect((await readdir(join(dir, "links"))).sort()).toEqual(["later", "there"]);
      expect((await readdir(join(dir, "real"))).sort()).toEqual(["later", "there"]);
    });
  });

  it.skipIf(process.platform === "win32")("keeps the file's group", async () => {
    await withTestDir(async (dir) => {
      const file = join(dir, "file");
      await plainWrite(file, "old");
      const { uid, gid } = await stat(file);
      // A group this user can give a file, other than the one a new file here gets
      const other = process.getgroups!().find((group) => group !== gid);
      if (other === undefined) return;
      await chown(file, uid, other);
      await atomicWrite(file, "new");
      expect((await stat(file)).gid).toBe(other);
    });
  });

  it.skipIf(process.platform === "win32")("fails on a link to a folder, as a plain write does, and keeps the link", async () => {
    await withTestDir(async (dir) => {
      await mkdir(join(dir, "folder"));
      await symlink("folder", join(dir, "link"));
      await expect(atomicWrite(join(dir, "link"), "new")).rejects.toThrow();
      await expect(atomicWrite(join(dir, "folder"), "new")).rejects.toThrow();
      expect((await lstat(join(dir, "link"))).isSymbolicLink()).toBe(true);
      expect((await readdir(dir)).sort()).toEqual(["folder", "link"]);
    });
  });

  it("writes an output the user named in place", async () => {
    await withTestDir(async (dir) => {
      const file = join(dir, "report.md");
      await plainWrite(file, "old");
      await link(file, join(dir, "also"));
      await writeOutput(file, "new");
      expect(await readFile(join(dir, "also"), "utf-8")).toBe("new");
    });
  });

  it.skipIf(process.platform === "win32")("writes to a device or a pipe, never replaces it", async () => {
    await atomicWrite("/dev/null", "gone");
    expect((await stat("/dev/null")).isCharacterDevice()).toBe(true);

    await withTestDir(async (dir) => {
      const pipe = join(dir, "pipe");
      expect(spawnSync("mkfifo", [pipe]).status).toBe(0);
      const read = readFile(pipe, "utf-8");
      await atomicWrite(pipe, "through");
      expect(await read).toBe("through");
      expect((await stat(pipe)).isFIFO()).toBe(true);
    });
  });

  it("copies over a file the same way, keeping the destination's mode", async () => {
    await withTestDir(async (dir) => {
      await plainWrite(join(dir, "source"), "restored");
      await plainWrite(join(dir, "live"), "old");
      await chmod(join(dir, "live"), 0o660);
      await atomicCopy(join(dir, "source"), join(dir, "live"));
      expect(await readFile(join(dir, "live"), "utf-8")).toBe("restored");
      expect(await mode(join(dir, "live"))).toBe(0o660);
      await expect(atomicCopy(join(dir, "absent"), join(dir, "live"))).rejects.toThrow();
      expect((await readdir(dir)).sort()).toEqual(["live", "source"]);
    });
  });

  it("knows its own temporary files from the files dr reads", () => {
    expect(TEMP_FILE.test("manifest.yaml.4321.7.tmp")).toBe(true);
    expect(TEMP_FILE.test("manifest.yaml")).toBe(false);
    expect(TEMP_FILE.test("notes.tmp")).toBe(false);
  });
});
