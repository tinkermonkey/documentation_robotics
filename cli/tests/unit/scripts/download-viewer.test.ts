import { describe, it, expect } from "bun:test";
import { spawn, spawnSync, type SpawnSyncReturns } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const SCRIPT = path.resolve(
  import.meta.dir,
  "../../../scripts/download-viewer.sh"
);
const VIEWER_VERSION = /^VIEWER_VERSION="([^"]+)"/m.exec(
  fs.readFileSync(SCRIPT, "utf-8")
)![1];

/** Writes a zip of the given files (relative path -> content) with python3, which the script uses too. */
function makeZip(zipPath: string, files: Record<string, string>): void {
  const code = [
    "import json, sys, zipfile",
    "files = json.loads(sys.argv[2])",
    "with zipfile.ZipFile(sys.argv[1], 'w') as z:",
    "    [z.writestr(name, text) for name, text in files.items()]"
  ].join("\n");
  const result = spawnSync("python3", [
    "-c",
    code,
    zipPath,
    JSON.stringify(files)
  ]);
  expect(result.status).toBe(0);
}

/**
 * One test's own folder, TMPDIR and zip, so no test shares state with another. The unit block runs with
 * `bun test --concurrent`, which interleaves the tests of a file at their awaits and runs a test's
 * beforeEach and afterEach over the same describe-scoped variables as the others': a `let root` set in
 * beforeEach was reassigned (and its folder removed) by the next test while an async one still used it (#2582).
 */
interface Fixture {
  root: string;
  tmpdir: string; // what TMPDIR is for the script: shared by every build on the machine
  zip: string;
  /** No stdin: the script runs as in a session with no terminal, where a prompt can never be answered. */
  run: (viewerDir: string, url?: string) => SpawnSyncReturns<string>;
  env: (viewerDir: string, url?: string) => NodeJS.ProcessEnv;
}

function makeFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "download-viewer-"));
  const tmpdir = path.join(root, "tmp");
  fs.mkdirSync(tmpdir);
  const zip = path.join(root, "bundle.zip");
  makeZip(zip, {
    "dr-viewer-bundle/index.html": "<html></html>",
    "dr-viewer-bundle/assets/app.js": "1"
  });
  const env = (viewerDir: string, url = `file://${zip}`) => ({
    ...process.env,
    TMPDIR: tmpdir,
    DR_VIEWER_DIR: viewerDir,
    DR_VIEWER_DOWNLOAD_URL: url
  });
  const run = (viewerDir: string, url?: string) =>
    spawnSync("bash", [SCRIPT], {
      env: env(viewerDir, url),
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf-8",
      timeout: 30_000
    });
  return { root, tmpdir, zip, run, env };
}

/** Runs a test body with its own fixture, removed when the body ends. */
async function withFixture(body: (f: Fixture) => void | Promise<void>) {
  const f = makeFixture();
  try {
    await body(f);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
}

describe("download-viewer.sh (#2537)", () => {
  it("installs the bundle, writes the version marker and leaves nothing in TMPDIR", async () => {
    await withFixture(({ root, tmpdir, run }) => {
      const viewerDir = path.join(root, "viewer");
      const result = run(viewerDir);
      expect(result.status).toBe(0);
      expect(fs.readFileSync(path.join(viewerDir, "index.html"), "utf-8")).toBe(
        "<html></html>"
      );
      expect(
        JSON.parse(
          fs.readFileSync(path.join(viewerDir, "version.json"), "utf-8")
        )
      ).toEqual({ version: VIEWER_VERSION });
      expect(fs.readdirSync(tmpdir)).toEqual([]);
    });
  });

  it("is not stopped by the old shared extract folder and zip path, which another build may be using", async () => {
    await withFixture(({ root, tmpdir, run }) => {
      const sharedExtract = path.join(
        tmpdir,
        `dr-viewer-extract-${VIEWER_VERSION}`
      );
      fs.mkdirSync(path.join(sharedExtract, "dr-viewer-bundle"), {
        recursive: true
      });
      fs.writeFileSync(
        path.join(sharedExtract, "dr-viewer-bundle", "index.html"),
        "another build's extract"
      );
      fs.writeFileSync(
        path.join(tmpdir, `dr-viewer-bundle-${VIEWER_VERSION}.zip`),
        "another build's download"
      );

      const viewerDir = path.join(root, "viewer");
      const result = run(viewerDir);
      expect(result.status).toBe(0);
      expect(fs.readFileSync(path.join(viewerDir, "index.html"), "utf-8")).toBe(
        "<html></html>"
      );
      // What it did not make is not its to remove.
      expect(
        fs.readFileSync(
          path.join(sharedExtract, "dr-viewer-bundle", "index.html"),
          "utf-8"
        )
      ).toBe("another build's extract");
      expect(
        fs.existsSync(
          path.join(tmpdir, `dr-viewer-bundle-${VIEWER_VERSION}.zip`)
        )
      ).toBe(true);
    });
  });

  it("lets builds run at the same time with one TMPDIR", async () => {
    await withFixture(async ({ root, tmpdir, env }) => {
      const dirs = [1, 2, 3, 4].map((n) => path.join(root, `viewer-${n}`));
      const codes = await Promise.all(
        dirs.map(
          (viewerDir) =>
            new Promise<number | null>((resolve) => {
              const child = spawn("bash", [SCRIPT], {
                env: env(viewerDir),
                stdio: ["ignore", "ignore", "ignore"]
              });
              child.on("close", resolve);
            })
        )
      );
      expect(codes).toEqual([0, 0, 0, 0]);
      for (const viewerDir of dirs)
        expect(
          fs.readFileSync(path.join(viewerDir, "index.html"), "utf-8")
        ).toBe("<html></html>");
      expect(fs.readdirSync(tmpdir)).toEqual([]);
    });
  });

  it("fails, names the reason and cleans up when the zip is not the viewer bundle", async () => {
    await withFixture(({ root, tmpdir, zip, run }) => {
      makeZip(zip, { "something-else/index.html": "x" });
      const viewerDir = path.join(root, "viewer");
      const result = run(viewerDir);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("dr-viewer-bundle/");
      expect(fs.existsSync(viewerDir)).toBe(false);
      expect(fs.readdirSync(tmpdir)).toEqual([]);
    });
  });

  it("fails and cleans up when the download is not a zip", async () => {
    await withFixture(({ root, tmpdir, zip, run }) => {
      fs.writeFileSync(zip, "not a zip");
      const result = run(path.join(root, "viewer"));
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("not a valid zip");
      expect(fs.readdirSync(tmpdir)).toEqual([]);
    });
  });

  it("fails and points at build:dist when the download fails", async () => {
    await withFixture(({ root, tmpdir, run }) => {
      const result = run(
        path.join(root, "viewer"),
        `file://${path.join(root, "missing.zip")}`
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("npm run build:dist");
      expect(fs.readdirSync(tmpdir)).toEqual([]);
    });
  });

  it("skips the download when the right version is already installed", async () => {
    await withFixture(({ root, run }) => {
      const viewerDir = path.join(root, "viewer");
      fs.mkdirSync(viewerDir);
      fs.writeFileSync(
        path.join(viewerDir, "version.json"),
        JSON.stringify({ version: VIEWER_VERSION })
      );
      const result = run(viewerDir, `file://${path.join(root, "missing.zip")}`);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("already present");
    });
  });
});
