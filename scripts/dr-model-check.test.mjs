// Run: node --test scripts/dr-model-check.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CONFIG, FIX, runCheck, measureDrift, leftUndecidedText, notInModelText, planCoveredFiles, recordedChanges, recordedExtract, stampCommit } from "./dr-model-check.mjs";
import { versionOnlyChange } from "../cli/src/core/drift-rule.ts";

// The repositories these tests make are read without the developer's git config (#2778). Children get what is set here.
process.env.GIT_CONFIG_GLOBAL ||= "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM ||= "1";
process.env.XDG_CONFIG_HOME = "/dev/null"; // ~/.config/git/ignore and attributes apply otherwise

const gitIn = (cwd) => async (args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  return r.status === 0 ? r.stdout : undefined;
};
const sh = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const write = (cwd, file, text) => {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
};
const commit = (cwd, file, text, msg = file) => {
  write(cwd, file, text);
  sh(cwd, "add", "-A");
  sh(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg);
  return sh(cwd, "rev-parse", "HEAD");
};

/** A repo whose model was reconciled at commit R, then `drift` source commits landed on main. */
function fixture(drift) {
  const cwd = mkdtempSync(path.join(tmpdir(), "drcheck-"));
  sh(cwd, "init", "-q", "-b", "main");
  const r = commit(cwd, "cli/src/a.ts", "0");
  commit(cwd, `${CONFIG.LANDINGS_DIR}/20260101T000000000Z-committed-x.yaml`, `reconciled:\n  changeset: x\n  code_commit: ${r}\n`);
  for (let i = 0; i < drift; i++) commit(cwd, `cli/src/m${i}.ts`, String(i));
  const base = sh(cwd, "rev-parse", "HEAD");
  sh(cwd, "checkout", "-qb", "pr");
  return { cwd, base, r };
}
const RECORD = "## DR model check\n`codebase_extract since=main`: 0 cards\n";

test("PR with a model change passes", async () => {
  const { cwd, base } = fixture(30);
  commit(cwd, "cli/src/new.ts", "x");
  const head = commit(cwd, `${CONFIG.MODEL_DIR}/model/05_application/e.yaml`, "x");
  const result = await runCheck({ cwd, base, head });
  assert.equal(result.status, "pass");
  // 30 commits since the reconcile, none covered by a verified plan, is over the threshold: the pass says so
  assert.equal(result.drift.overThreshold, true);
  assert.match(result.summary, /Only a reconcile takes those in/);
});

test("PR with a model change under the drift threshold passes without a drift note", async () => {
  const { cwd, base } = fixture(3);
  commit(cwd, "cli/src/new.ts", "x");
  const head = commit(cwd, `${CONFIG.MODEL_DIR}/model/05_application/e.yaml`, "x");
  const result = await runCheck({ cwd, base, head });
  assert.equal(result.status, "pass");
  assert.doesNotMatch(result.summary, /Only a reconcile/);
});

test("PR whose model change lands a reconcile is not noted as drifted", async () => {
  const { cwd, base } = fixture(30);
  commit(cwd, "cli/src/new.ts", "x");
  const head = commit(cwd, `${CONFIG.LANDINGS_DIR}/20260102T000000000Z-committed-y.yaml`, `reconciled:\n  changeset: y\n  code_commit: ${base}\n`);
  const result = await runCheck({ cwd, base, head });
  assert.equal(result.status, "pass");
  assert.equal(result.drift.overThreshold, false);
  assert.doesNotMatch(result.summary, /Only a reconcile/);
});

test("a zero-card record on a drifted base passes with no drift note", async () => {
  const { cwd, base } = fixture(30);
  const head = commit(cwd, "cli/src/new.ts", "x");
  const result = await runCheck({ cwd, base, head, body: RECORD });
  assert.equal(result.status, "pass");
  assert.ok(!result.driftNote);
});

test("PR without a model change or record fails; with the record it passes", async () => {
  const { cwd, base } = fixture(30);
  const head = commit(cwd, "cli/src/new.ts", "x");
  const bad = await runCheck({ cwd, base, head });
  assert.equal(bad.status, "fail");
  assert.match(bad.detail, /\/dr-plan/);
  assert.match(bad.detail, /codebase_extract/);
  assert.equal((await runCheck({ cwd, base, head, body: `Closes #1\n\n${RECORD}` })).status, "pass");
});

test("a record with cards, wrong heading or a since that misses the base does not count", async () => {
  const { cwd, base, r } = fixture(3);
  const head = commit(cwd, "cli/src/new.ts", "x");
  assert.equal((await runCheck({ cwd, base, head, body: "## DR model check\ncodebase_extract since=main: 4 cards" })).status, "fail");
  assert.equal((await runCheck({ cwd, base, head, body: "## Notes\ncodebase_extract since=main: 0 cards" })).status, "fail");
  assert.equal((await runCheck({ cwd, base, head, body: `## DR model check\ncodebase_extract since=${head}: 0 cards` })).status, "fail");
  assert.equal((await runCheck({ cwd, base, head, body: `## DR model check\ncodebase_extract since=${r}: 0 cards` })).status, "pass");
});

test("drift under the threshold passes when the PR is allowed a few source files", async () => {
  const { cwd, base } = fixture(5);
  const head = commit(cwd, "cli/src/new.ts", "x");
  const config = { ...CONFIG, MAX_PR_SOURCE_FILES: 3 };
  assert.equal((await runCheck({ cwd, base, head, config })).status, "pass");
  const m = await measureDrift(cwd, base, head);
  assert.equal(m.commits, 6);
  assert.equal(m.overThreshold, false);
});

test("drift over the threshold fails a PR that exceeds nothing else", async () => {
  const { cwd, base } = fixture(30);
  const head = commit(cwd, "cli/src/new.ts", "x");
  const config = { ...CONFIG, MAX_PR_SOURCE_FILES: 3 };
  assert.equal((await runCheck({ cwd, base, head, config })).status, "fail");
});

test("a PR touching no model-relevant path is not applicable", async () => {
  const { cwd, base } = fixture(30);
  const head = commit(cwd, "docs/x.md", "x");
  assert.equal((await runCheck({ cwd, base, head })).status, "not-applicable");
});

test("infrastructure errors warn and pass", async () => {
  const { cwd, base } = fixture(0);
  const head = commit(cwd, "cli/src/new.ts", "x");
  // no stamp anywhere at the base ref
  const bare = mkdtempSync(path.join(tmpdir(), "drcheck-bare-"));
  sh(bare, "init", "-q", "-b", "main");
  const b0 = commit(bare, "cli/src/a.ts", "0");
  const b1 = commit(bare, "cli/src/b.ts", "1");
  assert.equal((await runCheck({ cwd: bare, base: b0, head: b1 })).status, "warn");
  // stamp names a commit that isn't in the clone
  write(cwd, `${CONFIG.LANDINGS_DIR}/20260102T000000000Z-c.yaml`, `reconciled:\n  code_commit: ${"a".repeat(40)}\n`);
  sh(cwd, "add", "-A");
  sh(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "stamp");
  const stamped = sh(cwd, "rev-parse", "HEAD");
  const head2 = commit(cwd, "cli/src/other.ts", "y");
  assert.equal((await runCheck({ cwd, base: stamped, head: head2 })).status, "warn");
  assert.equal((await runCheck({ cwd: "/nonexistent-dir", base, head })).status, "warn");
});

test("stamp and record parsing", async () => {
  assert.equal(stampCommit("reconciled:\n  changeset: a\n  code_commit: abcdef1234\n"), "abcdef1234");
  assert.equal(stampCommit("name: x\n"), null);
  assert.deepEqual(recordedExtract("### DR model check\ncodebase_extract since=origin/main -> zero cards"), { since: "origin/main" });
  assert.equal(recordedExtract("no record"), null);
});

test("a stamp at the commit a branch left main at reads like any other, and counts the branch's own commits (#2079)", async () => {
  const { cwd, base } = fixture(2);
  // The branch stamps main's head (the commit it left main at), then adds its own source commits.
  commit(cwd, `${CONFIG.LANDINGS_DIR}/20260102T000000000Z-committed-y.yaml`, `reconciled:\n  changeset: y\n  code_commit: ${base}\n`);
  commit(cwd, "cli/src/own1.ts", "1");
  const head = commit(cwd, "cli/src/own2.ts", "2");
  const drift = await measureDrift(cwd, head, head);
  assert.equal(drift.baseline, base);
  assert.equal(drift.commits, 2);
  // A stamp from before the change (a commit an older squash merge kept) still reads the same way.
  const old = await measureDrift(cwd, base, base);
  assert.equal(old.commits, 2);
});

test("the baseline is the stamp's read_commit when the clone has it, else code_commit (#2352)", async () => {
  const { cwd, r } = fixture(0);
  const read = commit(cwd, "cli/src/read.ts", "1");
  commit(cwd, "cli/src/after.ts", "2");
  const stampFile = `${CONFIG.LANDINGS_DIR}/20260103T000000000Z-committed-z.yaml`;
  // read_commit present in the clone: counted from it, not from code_commit
  const head = commit(cwd, stampFile, `reconciled:\n  changeset: z\n  code_commit: ${r}\n  read_commit: ${read}\n`);
  assert.equal((await measureDrift(cwd, head)).baseline, read);
  assert.equal((await measureDrift(cwd, head)).commits, 1);
  // read_commit a branch commit this clone never had (squashed away): code_commit
  const gone = "deadbeef".repeat(5);
  const head2 = commit(cwd, stampFile, `reconciled:\n  changeset: z\n  code_commit: ${r}\n  read_commit: ${gone}\n`);
  assert.equal((await measureDrift(cwd, head2)).baseline, r);
});

test("leads: elements sourced to a changed file the PR leaves alone, and changed files no element references (#2389)", async () => {
  const { cwd, base } = fixture(0);
  const el = (id, file) => `${id}:\n  id: x\n  name: n\n  source_reference:\n    locations:\n      - file: ${file}\n        symbol: s\n`;
  commit(cwd, `${CONFIG.MODEL_DIR}/model/05_application/e.yaml`, el("application.applicationfunction.a", "cli/src/a.ts") + el("application.applicationfunction.b", "cli/src/b.ts"));
  const mid = sh(cwd, "rev-parse", "HEAD");
  commit(cwd, "cli/src/a.ts", "changed");
  commit(cwd, "cli/src/b.ts", "changed");
  commit(cwd, "cli/src/orphan.ts", "new");
  // b's entry changes in the PR, a's does not
  const head = commit(cwd, `${CONFIG.MODEL_DIR}/model/05_application/e.yaml`, el("application.applicationfunction.a", "cli/src/a.ts") + el("application.applicationfunction.b", "cli/src/b.ts").replace("name: n", "name: m"));
  const result = await runCheck({ cwd, base: mid, head });
  assert.equal(result.status, "pass");
  assert.deepEqual(result.leads.onChangedFiles, [{ id: "application.applicationfunction.a", files: ["cli/src/a.ts"] }]);
  assert.deepEqual(result.leads.unreferencedChangedFiles, ["cli/src/orphan.ts"]);
  assert.match(result.detail, /onChangedFiles: 1 model element/);
  assert.match(result.detail, /unreferencedChangedFiles: 1 changed file/);
  void base;
});

const PLUGIN = "integrations/claude_code/.claude-plugin/plugin.json";
const plugin = (extra = {}) => JSON.stringify({ name: "dr", version: "0.1.0", ...extra }, null, 2);

test("a PR that only moves the plugin's version is not applicable, even on a drifted base (#2285)", async () => {
  const { cwd } = fixture(30);
  const base = commit(cwd, PLUGIN, plugin());
  const head = commit(cwd, PLUGIN, plugin({ version: "0.2.0" }));
  assert.equal(await versionOnlyChange(gitIn(cwd), base, head, PLUGIN), true);
  const result = await runCheck({ cwd, base, head });
  assert.equal(result.status, "not-applicable");
  assert.match(result.summary, /Only version bumps changed \(integrations\/claude_code\/.claude-plugin\/plugin.json\)/);
});

test("a release PR with the plugin bump and another source edit still wants the check for the edit (#2285)", async () => {
  const { cwd } = fixture(30);
  const base = commit(cwd, PLUGIN, plugin());
  commit(cwd, PLUGIN, plugin({ version: "0.2.0" }));
  const head = commit(cwd, "cli/src/new.ts", "x");
  assert.equal((await runCheck({ cwd, base, head })).status, "fail");
  assert.equal((await runCheck({ cwd, base, head, body: RECORD })).status, "pass");
});

test("a plugin.json change beyond its version, a new file or a file that isn't JSON counts as a change (#2285)", async () => {
  const { cwd } = fixture(30);
  const base = commit(cwd, PLUGIN, plugin());
  const head = commit(cwd, PLUGIN, plugin({ version: "0.2.0", description: "new" }));
  assert.equal(await versionOnlyChange(gitIn(cwd), base, head, PLUGIN), false);
  assert.equal((await runCheck({ cwd, base, head })).status, "fail");
  // the file is new at head: no earlier copy to compare with
  const { cwd: other } = fixture(0);
  const b = sh(other, "rev-parse", "HEAD");
  const h = commit(other, PLUGIN, plugin());
  assert.equal(await versionOnlyChange(gitIn(other), b, h, PLUGIN), false);
  // not JSON at head
  const { cwd: bad } = fixture(0);
  const b2 = commit(bad, PLUGIN, plugin());
  const h2 = commit(bad, PLUGIN, "{ not json");
  assert.equal(await versionOnlyChange(gitIn(bad), b2, h2, PLUGIN), false);
});

test("the failure says how to clear a suggested card: decide it, run again, record the run that reads 0 (#2285)", async () => {
  const { cwd, base } = fixture(30);
  const head = commit(cwd, "cli/src/new.ts", "x");
  const bad = await runCheck({ cwd, base, head });
  assert.equal(bad.status, "fail");
  for (const part of [/only suggests is not an element/, /reject/, /same since again/, /reads 0 cards/]) assert.match(bad.detail, part);
  assert.equal(bad.detail.includes(FIX()), true);
});

test("a verified plan landed by a merge reconciles the files its PR brought in; a later change still counts (#2447)", async () => {
  const { cwd } = fixture(0);
  for (let i = 0; i < 30; i++) commit(cwd, `cli/src/p${i}.ts`, String(i));
  const built = sh(cwd, "rev-parse", "HEAD");
  const dir = `${CONFIG.MODEL_DIR}/changesets/changeset-record`;
  commit(cwd, `${CONFIG.MODEL_DIR}/changesets/changeset-plan/metadata.yaml`, "id: changeset-plan\nname: the-plan\nstatus: committed\npurpose: plan\n");
  // the record in the one-JSON-object-a-line form; it names one file, the merge brought in the rest
  commit(cwd, `${dir}/changes.yaml`, '- {"type":"update","elementId":"a.b.c","after":{"source_reference":{"locations":[{"file":"cli/src/p0.ts"}]}}}\n');
  commit(cwd, `${dir}/metadata.yaml`, `id: changeset-record\nstatus: recorded\npurpose: verification\nverifies: changeset-plan\nscope:\n  since: origin/main\n  codeCommit: ${built}\n`);
  sh(cwd, "checkout", "-q", "main");
  sh(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "-m", "Merge pull request", "pr");

  const landed = await measureDrift(cwd, "HEAD");
  assert.equal(landed.commits, 0);
  assert.equal(landed.files, 0);
  assert.deepEqual(landed.covered, { files: 30, commits: 31 });
  assert.equal(landed.overThreshold, false);
  const { covered } = await planCoveredFiles(cwd, "HEAD", "HEAD", landed.baseline, ["cli/src/p0.ts", "cli/src/p1.ts"]);
  assert.deepEqual(Object.fromEntries(covered), {
    "cli/src/p0.ts": { plan: "the-plan", changedAfterRead: false, rangeOnly: false },
    "cli/src/p1.ts": { plan: "the-plan", changedAfterRead: false, rangeOnly: true },
  });

  // p1 changes after the landing: it is drift again, but the plan reconciled its build and merge, so only the new commit counts
  commit(cwd, "cli/src/p1.ts", "changed after the landing");
  const later = await measureDrift(cwd, "HEAD");
  assert.equal(later.commits, 1);
  assert.equal(later.files, 1);
});

test("a record's changes are read in both forms, with their symbols and quoting (#2623)", () => {
  const json = '- {"type":"add","elementId":"x.y.a","after":{"source_reference":{"locations":[{"file":"a.ts","symbol":"A.run"}]}}}\n#\n- {"type":"relationship-add"}\n- {"type":"delete","elementId":"x.y.z"}\n';
  const yaml =
    "- type: add\n  elementId: x.y.b\n  after:\n    source_reference:\n      locations:\n        - file: b.ts\n          symbol: \"says \\\"hi\\\"\"\n        - symbol: 'it''s'\n          file: c.ts\n" +
    "- type: update\n  elementId: x.y.c\n  after:\n    source_reference:\n      locations:\n        - file: d.ts\n";
  assert.deepEqual(recordedChanges(json), { named: new Set(["a.ts"]), adds: [{ id: "x.y.a", locations: [{ file: "a.ts", symbol: "A.run" }] }], deletes: ["x.y.z"] });
  assert.deepEqual(recordedChanges(yaml), {
    named: new Set(["b.ts", "c.ts", "d.ts"]),
    adds: [{ id: "x.y.b", locations: [{ file: "b.ts", symbol: 'says "hi"' }, { file: "c.ts", symbol: "it's" }] }],
    deletes: [],
  });
});

test("the drift text names the elements to read and stays short (#2623)", () => {
  assert.equal(notInModelText([]), "");
  const entry = (i) => ({ id: `a.b.c${i}`, file: `t${i}.ts`, plan: "p", record: "r", ...(i === 0 ? { symbolNotFound: true } : {}) });
  const text = notInModelText(Array.from({ length: 12 }, (_, i) => entry(i)));
  assert.match(text, /^12 element\(s\)/);
  assert.match(text, /t0\.ts \(record "r" of "p"\): a\.b\.c0 \(its symbol was not found in the file\)/);
  assert.match(text, /and 2 more file\(s\)/);
  assert.match(notInModelText([{ ...entry(1), symbols: ["C.run"] }]), /a\.b\.c1 \[C\.run\]/);
});

test("the drift text names the symbols left undecided by file, and the call that settles them (#2695)", () => {
  assert.equal(leftUndecidedText([]), "");
  const entry = (file, i) => ({ file, symbol: `s${i}`, plan: "p", record: "r" });
  const text = leftUndecidedText([...Array.from({ length: 12 }, (_, i) => entry("a.ts", i)), ...Array.from({ length: 11 }, (_, i) => entry(`b${i}.ts`, i))]);
  assert.match(text, /^12 file\(s\) count as drift .* left 23 symbol\(s\) on them undecided/);
  assert.match(text, /reject: \[\{card: "<file>#<symbol>", keep: true/);
  assert.match(text, /a\.ts \(record "r" of "p"\): s0, .*s9 and 2 more/);
  assert.match(text, /and 2 more file\(s\)/);
});

test("a release's version bump adds no drift: not the file, and not a commit of a file that also changed otherwise (#2624)", async () => {
  const { cwd } = fixture(0);
  sh(cwd, "checkout", "-q", "main");
  const r = commit(cwd, PLUGIN, plugin());
  commit(cwd, `${CONFIG.LANDINGS_DIR}/20260102T000000000Z-committed-y.yaml`, `reconciled:\n  changeset: y\n  code_commit: ${r}\n`);
  commit(cwd, PLUGIN, plugin({ version: "0.2.0" }));
  const bumped = await measureDrift(cwd, "HEAD");
  assert.deepEqual([bumped.commits, bumped.files, bumped.versionOnly], [0, 0, [PLUGIN]]);
  commit(cwd, PLUGIN, plugin({ version: "0.2.0", description: "new" }));
  const changed = await measureDrift(cwd, "HEAD");
  assert.deepEqual([changed.commits, changed.files, changed.versionOnly], [1, 1, undefined]);
});

test("a verification record limited by files to part of its range covers only those files (#2444)", async () => {
  const { cwd } = fixture(0);
  for (let i = 0; i < 3; i++) commit(cwd, `cli/src/p${i}.ts`, String(i));
  const built = sh(cwd, "rev-parse", "HEAD");
  const dir = `${CONFIG.MODEL_DIR}/changesets/changeset-record`;
  // the record names a file outside its limit too: it did not read that one
  commit(cwd, `${dir}/changes.yaml`, '- {"type":"update","elementId":"a.b.c","after":{"source_reference":{"locations":[{"file":"cli/src/p0.ts"},{"file":"cli/src/p2.ts"}]}}}\n');
  commit(cwd, `${dir}/metadata.yaml`, `id: changeset-record\nstatus: recorded\npurpose: verification\nscope:\n  since: origin/main\n  codeCommit: ${built}\n  limitedTo:\n    - cli/src/p0.ts\n    - "cli/src/p1.ts"\n`);
  sh(cwd, "checkout", "-q", "main");
  const before = sh(cwd, "rev-parse", "HEAD");
  sh(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "-m", "Merge pull request", "pr");

  const { covered } = await planCoveredFiles(cwd, "HEAD", "HEAD", before, ["cli/src/p0.ts", "cli/src/p1.ts", "cli/src/p2.ts"]);
  assert.deepEqual([...covered.keys()].sort(), ["cli/src/p0.ts", "cli/src/p1.ts"]);
});
