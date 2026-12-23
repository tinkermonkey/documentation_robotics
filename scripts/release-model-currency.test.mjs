// Run: node --test scripts/release-model-currency.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  manifestVersions,
  modelCurrencyRows
} from "./release-model-currency.mjs";

const MANIFEST = `version: 0.1.0
schema: documentation-robotics-v1
cli_version: 0.23.0
spec_version: "0.21.0" # the spec it follows
project:
  name: x
  cli_version: 9.9.9
`;

test("reads the top-level cli_version and spec_version, quoted or not, ignoring nested keys", () => {
  assert.deepEqual(manifestVersions(MANIFEST), {
    cli_version: "0.23.0",
    spec_version: "0.21.0"
  });
  assert.deepEqual(manifestVersions("name: x\n"), {
    cli_version: undefined,
    spec_version: undefined
  });
  assert.deepEqual(manifestVersions(undefined), {
    cli_version: undefined,
    spec_version: undefined
  });
});

test("a model on the release's versions passes both rows (#2229)", () => {
  const rows = modelCurrencyRows({
    model: "DR model",
    manifest: "documentation-robotics/model/manifest.yaml",
    text: MANIFEST,
    cli: "0.23.0",
    spec: "0.21.0"
  });
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.ok));
});

test("a model behind the release fails naming the manifest, the version it has and the one it needs (#2229)", () => {
  const rows = modelCurrencyRows({
    model: "viewer model",
    manifest: "documentation-robotics/model/manifest.yaml",
    text: MANIFEST,
    cli: "0.24.0",
    spec: "0.21.0"
  });
  const [cli, spec] = rows;
  assert.equal(cli.ok, false);
  assert.match(
    cli.location,
    /viewer model: documentation-robotics\/model\/manifest.yaml \(cli_version\)/
  );
  assert.equal(cli.found, "0.23.0");
  assert.match(cli.fix, /has 0\.23\.0 and the release needs 0\.24\.0/);
  assert.match(cli.fix, /land a real model change with this release.s CLI build/);
  assert.equal(spec.ok, true);
});

test("a manifest that lacks a version, or can't be read, fails and says so", () => {
  const missing = modelCurrencyRows({
    model: "DR model",
    manifest: "m.yaml",
    text: "name: x\n",
    cli: "0.24.0",
    spec: "0.21.0"
  });
  assert.deepEqual(
    missing.map((r) => [r.ok, r.found]),
    [
      [false, "(missing)"],
      [false, "(missing)"]
    ]
  );
  assert.match(
    missing[0].fix,
    /has no cli_version and the release needs 0\.24\.0/
  );
  const unread = modelCurrencyRows({
    model: "viewer model",
    manifest: "m.yaml",
    text: undefined,
    cli: "0.24.0",
    spec: "0.21.0",
    readFix: "gh auth login"
  });
  assert.equal(unread.length, 1);
  assert.equal(unread[0].ok, false);
  assert.equal(unread[0].found, "(could not read)");
  assert.equal(unread[0].fix, "gh auth login");
});

test("reads a manifest with Windows line endings", () => {
  assert.deepEqual(manifestVersions(MANIFEST.replace(/\n/g, "\r\n")), {
    cli_version: "0.23.0",
    spec_version: "0.21.0"
  });
});

test("the fix never sends anyone to a path that only exists in this repo, or to a hand edit", () => {
  const rows = modelCurrencyRows({
    model: "viewer model",
    manifest: "m.yaml",
    text: MANIFEST,
    cli: "0.24.0",
    spec: "0.22.0"
  });
  for (const row of rows) {
    assert.match(row.fix, /<this repo>\/cli\/dist\/cli\.js/);
    assert.match(row.fix, /don't edit/);
  }
});
