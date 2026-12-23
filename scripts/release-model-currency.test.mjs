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
  spec_version: 9.9.9
`;

test("reads the top-level spec_version, quoted or not, ignoring nested keys", () => {
  assert.deepEqual(manifestVersions(MANIFEST), { spec_version: "0.21.0" });
  assert.deepEqual(manifestVersions("name: x\n"), { spec_version: undefined });
  assert.deepEqual(manifestVersions(undefined), { spec_version: undefined });
});

test("a model on the release's spec passes, whatever CLI last wrote it (#2229, #2505)", () => {
  const rows = modelCurrencyRows({
    model: "DR model",
    manifest: "documentation-robotics/model/manifest.yaml",
    text: MANIFEST,
    spec: "0.21.0"
  });
  assert.equal(rows.length, 1);
  assert.ok(rows.every((r) => r.ok));
  // The manifest's cli_version is never compared: a CLI release that changed no model leaves it behind.
  assert.ok(rows.every((r) => !/cli_version/.test(r.location + r.fix)));
});

test("a model behind the spec fails naming the manifest, the version it has and the one it needs (#2229)", () => {
  const [row, ...rest] = modelCurrencyRows({
    model: "viewer model",
    manifest: "documentation-robotics/model/manifest.yaml",
    text: MANIFEST,
    spec: "0.22.0"
  });
  assert.equal(rest.length, 0);
  assert.equal(row.ok, false);
  assert.match(
    row.location,
    /viewer model: documentation-robotics\/model\/manifest.yaml \(spec_version\)/
  );
  assert.equal(row.found, "0.21.0");
  assert.match(row.fix, /has 0\.21\.0 and the release needs 0\.22\.0/);
  assert.match(row.fix, /upgrade --model-only --yes/);
});

test("a manifest that lacks a spec_version, or can't be read, fails and says so", () => {
  const missing = modelCurrencyRows({
    model: "DR model",
    manifest: "m.yaml",
    text: "name: x\ncli_version: 0.24.0\n",
    spec: "0.21.0"
  });
  assert.deepEqual(
    missing.map((r) => [r.ok, r.found]),
    [[false, "(missing)"]]
  );
  assert.match(missing[0].fix, /has no spec_version and the release needs 0\.21\.0/);
  const unread = modelCurrencyRows({
    model: "viewer model",
    manifest: "m.yaml",
    text: undefined,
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
    spec_version: "0.21.0"
  });
});

test("the fix never sends anyone to a path that only exists in this repo, or to a hand edit", () => {
  const [row] = modelCurrencyRows({
    model: "viewer model",
    manifest: "m.yaml",
    text: MANIFEST,
    spec: "0.22.0"
  });
  assert.match(row.fix, /<this repo>\/cli\/dist\/cli\.js/);
  assert.match(row.fix, /don't edit/);
});
