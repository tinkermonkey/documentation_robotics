/**
 * The CLI release publishes the package its gate tested (#2641). A release is the only thing that
 * runs release.yml, so these read the workflow and run its own pack and checksum scripts on a
 * stand-in package: nothing here publishes.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as YAML from "yaml";

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  if?: string;
  "continue-on-error"?: unknown;
}
interface Job {
  needs?: string[];
  outputs?: Record<string, string>;
  permissions?: Record<string, string>;
  steps: Step[];
}

const repoDir = path.resolve(import.meta.dir, "..", "..", "..", "..");
const { jobs } = YAML.parse(
  fs.readFileSync(
    path.join(repoDir, ".github", "workflows", "release.yml"),
    "utf-8"
  )
) as { jobs: Record<string, Job> };
const gate = jobs["test-cli"];
const release = jobs["release-cli"];

/** The position of the step named `name`, which must be there. */
function indexOf(job: Job, name: string): number {
  const index = job.steps.findIndex((step) => step.name === name);
  expect(index, `no step named '${name}'`).toBeGreaterThanOrEqual(0);
  return index;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-release-workflow-"));
  dirs.push(dir);
  return dir;
}

/** Runs a step's script as the runner does (`bash -e`), with `env` set. */
function runStep(
  step: Step,
  cwd: string,
  env: Record<string, string>
): { status: number; output: string } {
  const result = Bun.spawnSync(["bash", "-e", "-c", step.run!], {
    cwd,
    env: { ...process.env, ...env }
  });
  return {
    status: result.exitCode,
    output: `${result.stdout}${result.stderr}`
  };
}

/** The gate's pack step, run on a stand-in package: what it wrote and what it recorded. */
function pack(): { file: string; tarball: string; sha256: string } {
  const source = tempDir();
  const runnerTemp = tempDir();
  fs.writeFileSync(
    path.join(source, "package.json"),
    JSON.stringify({ name: "@example/stand-in", version: "1.2.3" })
  );
  fs.mkdirSync(path.join(source, "dist"));
  fs.writeFileSync(path.join(source, "dist", "cli.js"), "// tested\n");
  const outputs = path.join(runnerTemp, "outputs");
  const { status, output } = runStep(
    gate.steps[indexOf(gate, "Pack the package")],
    source,
    { RUNNER_TEMP: runnerTemp, GITHUB_OUTPUT: outputs }
  );
  expect(status, output).toBe(0);
  const recorded = Object.fromEntries(
    fs
      .readFileSync(outputs, "utf-8")
      .trim()
      .split("\n")
      .map((line) => line.split("="))
  );
  return {
    file: path.join(runnerTemp, "package", recorded.tarball),
    tarball: recorded.tarball,
    sha256: recorded.sha256
  };
}

/** The release job's workspace after its download step: the artifact's file under package/. */
function download(file: string): string {
  const workspace = tempDir();
  fs.mkdirSync(path.join(workspace, "package"));
  fs.copyFileSync(file, path.join(workspace, "package", path.basename(file)));
  return workspace;
}

const verify =
  release.steps[
    indexOf(release, "Verify it is the package the release gate tested")
  ];

describe("release.yml: the CLI release", () => {
  it("publishes the file the gate uploaded, and builds nothing", () => {
    // Every step of the release job, by name: one that builds or packs can't be added unnoticed.
    expect(release.steps.map((step) => step.name)).toEqual([
      "Setup Node.js",
      "Update npm",
      "Extract version",
      "Download the tested package",
      "Verify it is the package the release gate tested",
      "Publish to npm via Trusted Publisher",
      "Create Release"
    ]);
    expect(
      release.steps.some((step) => step.uses?.startsWith("actions/checkout@"))
    ).toBe(false);
    const publish =
      release.steps[indexOf(release, "Publish to npm via Trusted Publisher")];
    expect(publish.run).toBe(
      'npm publish "./package/$TARBALL" --provenance --access public'
    );
    expect(publish.env?.TARBALL).toBe("${{ needs.test-cli.outputs.tarball }}");
    expect(release.permissions?.["id-token"]).toBe("write");

    const upload = gate.steps[indexOf(gate, "Upload the tested package")];
    const fetch =
      release.steps[indexOf(release, "Download the tested package")];
    expect(upload.with?.path).toBe(
      "${{ runner.temp }}/package/${{ steps.package.outputs.tarball }}"
    );
    expect(fetch.with?.name).toBe(upload.with?.name);
    expect(fetch.with?.path).toBe("package");
    expect(release.needs).toContain("test-cli");
    expect(gate.outputs).toEqual({
      tarball: "${{ steps.package.outputs.tarball }}",
      sha256: "${{ steps.package.outputs.sha256 }}"
    });
    expect(verify.env).toEqual({
      TARBALL: "${{ needs.test-cli.outputs.tarball }}",
      EXPECTED_SHA256: "${{ needs.test-cli.outputs.sha256 }}"
    });
  });

  it("uploads only after the package it packed was installed and tested", () => {
    const order = [
      "Pack the package",
      "Simulate fresh consumer install",
      "Run tests",
      "Upload the tested package"
    ].map((name) => indexOf(gate, name));
    expect(order).toEqual([...order].sort((a, b) => a - b));

    const install = gate.steps[order[1]];
    expect(install.env?.TARBALL).toBe("${{ steps.package.outputs.tarball }}");
    expect(install.run).toContain('"$RUNNER_TEMP/package/$TARBALL"');
    expect(install.run).not.toMatch(/^\s*[^#\n]*npm pack/m);

    // A step that may fail, or be skipped, stops nothing.
    for (const step of [...gate.steps, ...release.steps]) {
      expect(step["continue-on-error"], step.name).toBeUndefined();
      expect(step.if, step.name).toBeUndefined();
    }
  });

  it("checks the checksum before it publishes", () => {
    expect(
      indexOf(release, "Verify it is the package the release gate tested")
    ).toBeLessThan(indexOf(release, "Publish to npm via Trusted Publisher"));
  });

  it("passes the file the gate recorded, and unpacks it for the GitHub release", () => {
    const { file, tarball, sha256 } = pack();
    const workspace = download(file);

    const { status, output } = runStep(verify, workspace, {
      TARBALL: tarball,
      EXPECTED_SHA256: sha256
    });

    expect(status, output).toBe(0);
    expect(
      fs.readFileSync(
        path.join(workspace, "unpacked", "package", "dist", "cli.js"),
        "utf-8"
      )
    ).toBe("// tested\n");
    const created = release.steps[indexOf(release, "Create Release")];
    expect(String(created.with?.files).trim()).toBe("unpacked/package/dist/*");
  }, 30000);

  it("stops on a file that is not the one the gate recorded, or with nothing recorded", () => {
    const { file, tarball, sha256 } = pack();
    const workspace = download(file);
    fs.appendFileSync(path.join(workspace, "package", tarball), "changed");

    const changed = runStep(verify, workspace, {
      TARBALL: tarball,
      EXPECTED_SHA256: sha256
    });
    expect(changed.status).toBe(1);
    expect(changed.output).toContain(
      "is not the package the release gate tested"
    );
    expect(fs.existsSync(path.join(workspace, "unpacked"))).toBe(false);

    const unrecorded = runStep(verify, workspace, {
      TARBALL: tarball,
      EXPECTED_SHA256: ""
    });
    expect(unrecorded.status).toBe(1);
    expect(unrecorded.output).toContain("publishing nothing");
  }, 30000);

  it("stops the gate on a tag that doesn't name the package's version", () => {
    const step =
      gate.steps[indexOf(gate, "Check the tag matches the package version")];
    const source = tempDir();
    fs.writeFileSync(
      path.join(source, "package.json"),
      JSON.stringify({ version: "1.2.3" })
    );

    expect(
      runStep(step, source, { GITHUB_REF: "refs/tags/cli-v1.2.3" }).status
    ).toBe(0);
    const other = runStep(step, source, { GITHUB_REF: "refs/tags/cli-v1.3.0" });
    expect(other.status).toBe(1);
    expect(other.output).toContain("tag=1.3.0, cli/package.json=1.2.3");
  });
});
