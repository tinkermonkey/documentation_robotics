#!/usr/bin/env node
/**
 * DR model check (#1983): is the repo's own Documentation Robotics model kept as-built?
 *
 *   node scripts/dr-model-check.mjs check --base <ref> --head <ref> [--body-file <file>] [--base-name <branch>]
 *   node scripts/dr-model-check.mjs drift [--ref <ref>] [--json]
 *
 * `check` is the pull-request gate (.github/workflows/dr-model-check.yml). It fails when the PR changes
 * model-relevant source, has no documentation-robotics/ change and no recorded zero-card extract, and the
 * code has drifted past the threshold below. `drift` measures drift on a ref and is what the weekly
 * workflow (.github/workflows/dr-model-reconcile.yml) uses.
 *
 * Drift is git-based and deterministic: the baseline is the code commit the model's last as-built landing
 * read (`reconciled.code_commit`, stamped in documentation-robotics/model/landings/*.yaml, or the manifest),
 * and drift is the model-relevant files changed since then that no verified, landed plan covers, and the commits that
 * changed one (#2447, the decision "what counts as reconciled": the rule is below). project_status's `codeDrift`
 * counts by the same rule, which lives in cli/src/core/drift-rule.ts and is imported from there as it is: Node (22.18 or later)
 * strips its types, so the check needs no install and no build. Nothing here runs the CLI, so it takes seconds.
 *
 * It reads this repository, whose model is at its top: a project in a subfolder is project_status's to measure.
 *
 * Any problem measuring (no stamp, commit not in the clone, git failure) is an infrastructure error: the
 * check warns and passes rather than blocking a PR on its own fault.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  countDriftCommits,
  coveredByRecords,
  driftBaselineCandidates,
  driftLogArgs,
  firstLanded,
  indexModel,
  landingLogArgs,
  MAX_DRIFT_COMMITS,
  notElementRules,
  parseDriftLog,
  recordedFiles,
  versionOnlyFiles,
  withoutVersionBumps,
  yamlLocations,
  yamlValue,
} from "../cli/src/core/drift-rule.ts";
import { GIT_READ_CONFIG } from "../cli/src/core/git-read-config.ts";

/** The one place the check's tunables live. The workflows read nothing; they call this script. */
export const CONFIG = {
  /** Drift past this many commits touching model-relevant paths since the model's last reconcile needs the model brought up to date. (Same ~25 as the practice plugin's hook, claude-plugins#112.) */
  MAX_DRIFT_COMMITS,
  /** A PR that changes more than this many model-relevant files must carry a model change or a recorded extract. 0: any source change. */
  MAX_PR_SOURCE_FILES: 0,
  /** Model-relevant code: what the model's source references point at (git pathspecs). Generated copies are left out. */
  SOURCE_PATHS: [
    "cli/src",
    "spec/schemas",
    "spec/layers",
    "spec/mappings",
    "spec/tools",
    "spec/scripts",
    "integrations",
    "scripts",
    ":(exclude)cli/src/schemas/bundled",
  ],
  /** A change under here is a model change. */
  MODEL_DIR: "documentation-robotics",
  /** Where the as-built landings (and their reconciled stamps) are kept. */
  LANDINGS_DIR: "documentation-robotics/model/landings",
  MANIFEST: "documentation-robotics/model/manifest.yaml",
  /** The PR body heading under which a zero-card extract is recorded. */
  RECORD_HEADING: "DR model check",
};

const SHA = /^[0-9a-f]{7,40}$/i;

function git(cwd, args) {
  const r = spawnSync("git", [...GIT_READ_CONFIG, ...args], { cwd, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${(r.stderr || "").trim() || `exit ${r.status}`}`);
  return r.stdout;
}

function gitOk(cwd, args) {
  const r = spawnSync("git", [...GIT_READ_CONFIG, ...args], { cwd, encoding: "utf-8" });
  return r.status === 0;
}

/** drift-rule.ts's DriftGit: the output, or undefined when git failed. */
const driftGit = (cwd) => async (args) => {
  const r = spawnSync("git", [...GIT_READ_CONFIG, ...args], { cwd, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : undefined;
};

const lines = (text) => text.split("\n").map((l) => l.trim()).filter(Boolean);

/**
 * The commits a file's `reconciled:` block names: { code_commit, read_commit } (either may be absent), or null
 * when there is no block or it names neither.
 */
export function stampCommits(yamlText) {
  const m = /^reconciled:[ \t]*\n((?:[ \t]+.*\n?)+)/m.exec(yamlText);
  if (!m) return null;
  const read = (key) => new RegExp(`^[ \\t]+${key}:[ \\t]*["']?([0-9a-f]{7,40})["']?`, "im").exec(m[1])?.[1];
  const stamp = { code_commit: read("code_commit"), read_commit: read("read_commit") };
  return stamp.code_commit || stamp.read_commit ? stamp : null;
}

/** The code commit a file's `reconciled:` block names (code_commit), or null. */
export function stampCommit(yamlText) {
  return stampCommits(yamlText)?.code_commit ?? null;
}

/** The commit to count from: the stamp's read_commit when this clone has it, else its code_commit. Null when it has neither. */
function pickBaseline(cwd, stamp) {
  return driftBaselineCandidates(stamp).find((c) => gitOk(cwd, ["cat-file", "-e", `${c}^{commit}`])) ?? driftBaselineCandidates(stamp)[0] ?? null;
}

/** The code commit the model's last as-built landing read, at `ref`. */
export function reconcileBaseline(cwd, ref, config = CONFIG) {
  let files = [];
  try {
    files = lines(git(cwd, ["ls-tree", "-r", "--name-only", ref, "--", config.LANDINGS_DIR])).sort().reverse();
  } catch {
    // no landings directory at this ref: fall through to the manifest
  }
  for (const file of files) {
    const stamp = stampCommits(git(cwd, ["show", `${ref}:${file}`]));
    if (stamp) return { commit: pickBaseline(cwd, stamp), source: file };
  }
  try {
    const stamp = stampCommits(git(cwd, ["show", `${ref}:${config.MANIFEST}`]));
    if (stamp) return { commit: pickBaseline(cwd, stamp), source: config.MANIFEST };
  } catch {
    // no manifest
  }
  return null;
}

/** A record's changes.yaml: every file it names, and the elements it adds and deletes. A change is one JSON object a line, or block YAML. */
export function recordedChanges(text) {
  const named = new Set();
  const adds = [];
  const deletes = [];
  for (const chunk of text.split(/^- /m).slice(1)) {
    let type, id, before = [], after = [];
    if (chunk.startsWith("{")) {
      let change;
      try {
        change = JSON.parse(chunk.split("\n", 1)[0]); // the line after it is a comment
      } catch {
        continue; // not a change this reads
      }
      ({ type, elementId: id } = change);
      before = change.before?.source_reference?.locations ?? [];
      after = change.after?.source_reference?.locations ?? [];
    } else {
      type = /^\s*type:[ \t]*(\S+)/m.exec(chunk)?.[1];
      id = /^\s*elementId:[ \t]*(\S.*)$/m.exec(chunk)?.[1];
      after = yamlLocations(chunk);
    }
    const locations = after.filter((l) => typeof l?.file === "string").map((l) => ({ ...l, file: l.file.replace(/\\/g, "/").replace(/^\.\//, "") }));
    for (const l of [...before, ...locations]) if (typeof l?.file === "string") named.add(l.file.replace(/\\/g, "/").replace(/^\.\//, ""));
    if (type === "add" && id) adds.push({ id: yamlValue(id), locations });
    if (type === "delete" && id) deletes.push(yamlValue(id));
  }
  return { named, adds, deletes };
}

/**
 * What verified, landed plans cover of `files` (drift-rule.ts coveredByRecords, as project_status's verifiedPlanCoverage),
 * read at `ref` (the kept verification records landed since `from`, the model and the kept extraction rules) and measured at `head`.
 */
export async function planCoveredFiles(cwd, ref, head, from, files, config = CONFIG) {
  const dir = `${config.MODEL_DIR}/changesets`;
  const read = driftGit(cwd);
  const show = (file) => read(["show", `${ref}:${file}`]);
  const nameOf = (meta) => {
    const name = /^name:[ \t]*(\S.*)$/m.exec(meta ?? "")?.[1];
    return name && yamlValue(name);
  };
  const records = [];
  for (const [metadataPath, landing] of firstLanded(parseDriftLog(git(cwd, landingLogArgs(from, ref, [`${dir}/*/metadata.yaml`]))))) {
    const meta = await show(metadataPath);
    if (!meta) continue; // removed since
    if (!/^status:[ \t]*recorded[ \t]*$/m.test(meta) || !/^purpose:[ \t]*verification[ \t]*$/m.test(meta)) continue;
    const codeCommit = /^[ \t]+codeCommit:[ \t]*["']?([0-9a-f]{7,40})["']?/m.exec(meta)?.[1];
    if (!codeCommit) continue;
    const verifies = /^verifies:[ \t]*["']?([^"'\n]+?)["']?[ \t]*$/m.exec(meta)?.[1];
    const name = nameOf(meta) ?? metadataPath.split("/").at(-2);
    // A record limited by files to part of its range covers only those (#2444): its scope.limitedTo list.
    const limited = /^([ \t]+)limitedTo:[ \t]*\r?\n((?:[ \t]+- .*(?:\r?\n|$))*)/m.exec(meta);
    const limitedTo = limited && new Set(limited[2].split("\n").flatMap((line) => (/^[ \t]+- (.*\S)/.exec(line) ? [yamlValue(/^[ \t]+- (.*\S)/.exec(line)[1])] : [])));
    // a record with no changes file names nothing
    const changes = (await show(metadataPath.replace(/metadata\.yaml$/, "changes.yaml"))) ?? "";
    records.push({
      ...(limitedTo ? { limitedTo } : {}),
      name,
      plan: (verifies && nameOf(await show(`${dir}/${verifies}/metadata.yaml`))) ?? verifies ?? name,
      codeCommit,
      landing,
      modified: lastWritten(meta, changes),
      files: recordedFiles(await show(metadataPath.replace(/metadata\.yaml$/, "extraction.json"))),
      ...recordedChanges(changes),
    });
  }
  const model = indexModel(records.length > 0 ? [...modelElements(cwd, ref, config)].map(([id, { locations }]) => ({ id, locations })) : []);
  const notElements = notElementRules(records.length > 0 ? await show(`${config.MODEL_DIR}/extraction-rules.yaml`) : undefined);
  return coveredByRecords(read, records, files, model, { modelDir: `${config.MODEL_DIR}/model`, from, head, notElements });
}

/** When a changeset was last written, as the CLI's store reads it: metadata.yaml leaves `modified` out when it is the newest change's time. */
function lastWritten(meta, changes) {
  const dates = [...meta.matchAll(/^(?:modified|created):[ \t]*["']?([\dT:.Z+-]+)/gm), ...changes.matchAll(/(?:^ +timestamp: ["']?|"timestamp":")([\dT:.Z+-]+)/gm)].map((m) => Date.parse(m[1]));
  const newest = dates.reduce((a, b) => (b > a ? b : a), -Infinity);
  return Number.isFinite(newest) ? new Date(newest).toISOString() : undefined;
}

/**
 * Drift on `head` since the model's last reconcile, measured at `ref` (where the stamp, the plans' records and the model are
 * read): the model-relevant files no verified, landed plan accounts for, and the commits that changed one (#2447, #2623). `covered`
 * counts the rest, `versionOnly` the manifests that only moved their version (#2624), and `recordedNotInModel` lists the elements a
 * plan's record adds that never reached the model, on any file: tests are not model-relevant paths, but their sketches are read.
 * `leftUndecided` lists the symbols a plan's record left open, on any file too, and `covered.notRead` counts the covered files its run read nothing from (#2695).
 */
export async function measureDrift(cwd, ref, head = ref, config = CONFIG) {
  const baseline = reconcileBaseline(cwd, ref, config);
  if (!baseline) throw new Error(`no reconciled stamp (a code_commit) in ${config.LANDINGS_DIR} or ${config.MANIFEST} at ${ref}`);
  if (!gitOk(cwd, ["cat-file", "-e", `${baseline.commit}^{commit}`])) {
    throw new Error(`the reconciled commit ${baseline.commit.slice(0, 7)} is not in this clone (shallow? fetch full history)`);
  }
  const read = driftGit(cwd);
  const touched = lines(git(cwd, ["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", baseline.commit, head, "--", ...config.SOURCE_PATHS]));
  const versionOnly = await versionOnlyFiles(read, baseline.commit, head, touched);
  const changed = touched.filter((f) => !versionOnly.has(f));
  let coverage = { covered: new Map(), reached: new Map(), recordedNotInModel: [], leftUndecided: [] };
  try {
    coverage = await planCoveredFiles(cwd, ref, head, baseline.commit, changed, config);
  } catch {
    // coverage is a credit: a problem reading it counts everything, as before
  }
  const { covered, reached, recordedNotInModel, leftUndecided } = coverage;
  const notRead = [...covered.values()].filter((c) => c.read === false).length;
  const all = await withoutVersionBumps(read, parseDriftLog(git(cwd, driftLogArgs(baseline.commit, head, config.SOURCE_PATHS))), baseline.commit, head);
  const drifted = new Set(changed.filter((f) => !covered.has(f)));
  const commits = (await countDriftCommits(read, all, drifted, reached, baseline.commit)).length;
  return {
    baseline: baseline.commit,
    stampedBy: baseline.source,
    commits,
    files: drifted.size,
    covered: { files: covered.size, commits: all.length - commits, ...(notRead > 0 ? { notRead } : {}) },
    ...(versionOnly.size > 0 ? { versionOnly: [...versionOnly] } : {}),
    ...(recordedNotInModel.length > 0 ? { recordedNotInModel } : {}),
    ...(leftUndecided.length > 0 ? { leftUndecided } : {}),
    overThreshold: commits > config.MAX_DRIFT_COMMITS,
  };
}

/** The elements plans' records add that are not in the model, as lines to read, by file; "" when there are none. */
export function notInModelText(entries = [], limit = 10) {
  if (entries.length === 0) return "";
  const byFile = new Map();
  for (const e of entries) byFile.set(e.file, [...(byFile.get(e.file) ?? []), e]);
  const line = ([file, of]) =>
    `  ${file} (record "${of[0].record}" of "${of[0].plan}"): ${of.map((e) => `${e.id}${e.symbols ? ` [${e.symbols.join(", ")}]` : ""}${e.symbolNotFound ? " (its symbol was not found in the file)" : e.historyNotRead ? " (git could not say whether the model had it)" : ""}`).join(", ")}`;
  return [
    `${entries.length} element(s) that landed plans' as-built records add are not in the model. Read each in the code: land the ones that are elements in a new plan. ${NOT_AN_ELEMENT} An element that names no symbol stays listed until the next reconcile.`,
    ...[...byFile].slice(0, limit).map(line),
    ...(byFile.size > limit ? [`  and ${byFile.size - limit} more file(s): drift --json lists them all`] : []),
  ].join("\n");
}

/** How a symbol that is not an element is settled after the landing (#2695). */
const NOT_AN_ELEMENT =
  'For one that is not an element, call codebase_extract with only reject: [{card: "<file>#<symbol>", keep: true, reason: "<why>"}] and commit documentation-robotics/extraction-rules.yaml.';

/** The symbols plans' records left undecided, as lines to read, by file; "" when there are none. */
export function leftUndecidedText(entries = [], limit = 10) {
  if (entries.length === 0) return "";
  const byFile = new Map();
  for (const e of entries) byFile.set(e.file, [...(byFile.get(e.file) ?? []), e]);
  const line = ([file, of]) =>
    `  ${file} (record "${of[0].record}" of "${of[0].plan}"): ${of.slice(0, limit).map((e) => e.symbol).join(", ")}${of.length > limit ? ` and ${of.length - limit} more` : ""}`;
  return [
    `${byFile.size} file(s) count as drift because landed plans' as-built records left ${entries.length} symbol(s) on them undecided. Read each in the code: land the ones that are elements in a new plan. ${NOT_AN_ELEMENT}`,
    ...[...byFile].slice(0, limit).map(line),
    ...(byFile.size > limit ? [`  and ${byFile.size - limit} more file(s): drift --json lists them all`] : []),
  ].join("\n");
}

/**
 * The model's elements at `ref`, read from the YAML under the model directory (no CLI): id -> { block, files, locations },
 * where `files` are the source files its source_reference names and `locations` those with their symbols. An element is one top-level key's block.
 */
function modelElements(cwd, ref, config) {
  const out = new Map();
  let files = [];
  try {
    files = lines(git(cwd, ["ls-tree", "-r", "--name-only", ref, "--", `${config.MODEL_DIR}/model`])).filter(
      (f) => f.endsWith(".yaml") && !f.startsWith(`${config.LANDINGS_DIR}/`) && !f.endsWith("manifest.yaml") && !f.endsWith("relationships.yaml")
    );
  } catch {
    return out;
  }
  for (const file of files) {
    let text;
    try {
      text = git(cwd, ["show", `${ref}:${file}`]);
    } catch {
      continue;
    }
    for (const block of text.split(/^(?=[^\s#][^\n]*:\s*$)/m)) {
      const id = /^([^\s#][^\n]*?):\s*\n/.exec(block)?.[1];
      if (!id) continue;
      const locations = yamlLocations(block);
      out.set(yamlValue(id), { block, files: locations.map((l) => l.file), locations });
    }
  }
  return out;
}

/**
 * Leads for the agent from the files a PR changed (#2389, the script's twin of changeset_verify's onChangedFiles and
 * unreferencedChangedFiles): elements sourced to a changed file whose own entry the PR leaves alone, and changed files no
 * element references. Leads to read in the code, never drift and never a failure.
 */
export function changedFileLeads(cwd, mergeBase, head, changed, config = CONFIG) {
  const after = modelElements(cwd, head, config);
  if (after.size === 0) return { onChangedFiles: [], unreferencedChangedFiles: [] };
  const before = modelElements(cwd, mergeBase, config);
  const changedSet = new Set(changed);
  const byFile = new Map();
  for (const [id, e] of after) for (const f of e.files) byFile.set(f, [...(byFile.get(f) ?? []), id]);
  const onChangedFiles = [];
  for (const [id, e] of after) {
    if (before.get(id)?.block === e.block) {
      const hit = e.files.filter((f) => changedSet.has(f));
      if (hit.length > 0) onChangedFiles.push({ id, files: hit });
    }
  }
  onChangedFiles.sort((a, b) => a.id.localeCompare(b.id));
  const unreferencedChangedFiles = changed.filter((f) => !byFile.has(f)).sort();
  return { onChangedFiles, unreferencedChangedFiles };
}

/** The leads as text for the check's report, or "" when there are none. */
export function leadsText({ onChangedFiles, unreferencedChangedFiles }, limit = 10) {
  const more = (n) => (n > limit ? `, and ${n - limit} more` : "");
  const out = [];
  if (onChangedFiles.length > 0) {
    out.push(
      `onChangedFiles: ${onChangedFiles.length} model element(s) are sourced to files this PR changed, and the PR leaves their entries alone (${onChangedFiles
        .slice(0, limit)
        .map((l) => l.id)
        .join(", ")}${more(onChangedFiles.length)}). Read the diff for each and decide whether it still holds: leads to check, not drift.`
    );
  }
  if (unreferencedChangedFiles.length > 0) {
    out.push(
      `unreferencedChangedFiles: ${unreferencedChangedFiles.length} changed file(s) no element references (${unreferencedChangedFiles.slice(0, limit).join(", ")}${more(
        unreferencedChangedFiles.length
      )}). Read them and decide whether the model should describe them: leads to check, not drift.`
    );
  }
  return out.join("\n");
}

/** The recorded zero-card extract in a PR body: { since } or null. */
export function recordedExtract(body, config = CONFIG) {
  const heading = new RegExp(`^#{2,4}[ \\t]+${config.RECORD_HEADING.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*$`, "im");
  const h = heading.exec(body || "");
  if (!h) return null;
  const rest = body.slice(h.index + h[0].length);
  const next = /^#{1,4}[ \t]+\S/m.exec(rest);
  const section = next ? rest.slice(0, next.index) : rest;
  const since = /codebase_extract\b[^\n]*?\bsince\s*[=:]\s*`?([^\s`,;)]+)/i.exec(section);
  const zero = /\b(?:0|zero)\s+cards?\b|\bcards?\s*[:=]\s*(?:0|zero)\b/i.test(section);
  return since && zero ? { since: since[1].replace(/[:.]+$/, "") } : null;
}

/** Does `since` cover everything the PR changed, i.e. is it the base (branch name) or a commit at or before the merge base? */
function sinceCoversPr(cwd, since, base, baseName, mergeBase) {
  if (since === baseName || since === `origin/${baseName}` || since === base) return true;
  if (!gitOk(cwd, ["cat-file", "-e", `${since}^{commit}`])) return null; // can't tell
  return gitOk(cwd, ["merge-base", "--is-ancestor", since, mergeBase]);
}

export const FIX = (config = CONFIG) =>
  [
    "To clear this check, do one of:",
    "  1. Land a model change in this PR: plan it as a changeset with /dr-plan (before the source edit), build, then",
    "     verify and land it (changeset_commit) as the PR's last commit, so documentation-robotics/ changes.",
    "  2. If the change really adds nothing to the model, run codebase_extract with since=<this PR's base> (index the",
    "     worktree first), read the cards, and when the run reads zero cards record it in the PR description:",
    "",
    `       ## ${config.RECORD_HEADING}`,
    "       codebase_extract since=<base>: 0 cards",
    "",
    "     Editing the description re-runs this check.",
    "",
    "A card the extract only suggests is not an element (for example `none` on an edited test suite) still counts as a card:",
    "the run reads 0 only once every card is decided. Read the code behind each card. A card that is a model element is a",
    "reason to land a changeset (option 1). A card that is not one is yours to decide: reject it with a reason",
    "(codebase_extract reject: [{card, reason}], or decide with as: none), run codebase_extract with the same since again,",
    "and record the run that reads 0 cards. The changed files the run read nothing from (scope.notRead) are yours to read in the diff.",
  ].join("\n");

/**
 * The pull-request gate. Returns { status, summary, detail } with status
 * pass | not-applicable | fail | warn (infrastructure error: passes).
 */
export async function runCheck({ cwd = process.cwd(), base, head, body = "", baseName = "main", config = CONFIG }) {
  try {
    const mergeBase = git(cwd, ["merge-base", base, head]).trim();
    const touched = lines(git(cwd, ["diff", "--name-only", mergeBase, head, "--", ...config.SOURCE_PATHS]));
    // A manifest that only moved its version (a release's plugin.json) says nothing about what the model describes (#2285).
    const versionOnly = [...(await versionOnlyFiles(driftGit(cwd), mergeBase, head, touched))];
    const changed = touched.filter((f) => !versionOnly.includes(f));
    if (changed.length === 0) {
      return {
        status: "not-applicable",
        summary: versionOnly.length > 0 ? `Only version bumps changed (${versionOnly.join(", ")}): nothing to check.` : "No model-relevant file changed: nothing to check.",
      };
    }
    // Leads for the agent, never a verdict: they ride along on whatever the check decides.
    let leads = null;
    try {
      const found = changedFileLeads(cwd, mergeBase, head, changed, config);
      const text = leadsText(found);
      leads = text ? { ...found, text } : null;
    } catch {
      // the leads are extra: a problem reading them never changes the verdict
    }
    const result = await runVerdict();
    return leads ? { ...result, leads, detail: [result.detail, leads.text].filter(Boolean).join("\n\n") } : result;
    async function runVerdict() {
    const modelChanged = lines(git(cwd, ["diff", "--name-only", mergeBase, head, "--", config.MODEL_DIR]));
    if (modelChanged.length > 0) {
      // A model change passes the gate, but a plan reconciles only what its verified record covers: when the code has
      // drifted past the threshold, say so (a warning, never a failure) so the drift is seen on the PR and not only by the weekly issue.
      let drift = null;
      try {
        // read the stamp at head: a PR that lands a reconcile moves the baseline, and is not drifted for it
        drift = await measureDrift(cwd, head, head, config);
      } catch {
        // the drift note is extra: a problem measuring it never changes the verdict
      }
      const note = drift?.overThreshold
        ? ` Note: ${drift.commits} commits since the model's last reconcile (${drift.baseline.slice(0, 7)}; limit ${config.MAX_DRIFT_COMMITS}) changed model-relevant files no verified, landed plan covers. Only a reconcile takes those in: /dr-extract (codebase_extract since=${drift.baseline.slice(0, 7)} purpose=reconcile).`
        : "";
      return { status: "pass", summary: `The PR changes the model (${modelChanged.length} file(s) under ${config.MODEL_DIR}/).${note}`, ...(drift ? { drift, driftNote: drift.overThreshold } : {}) };
    }
    const drift = await measureDrift(cwd, base, head, config);
    const record = recordedExtract(body, config);
    if (record) {
      const covers = sinceCoversPr(cwd, record.since, base, baseName, mergeBase);
      if (covers === false) {
        return {
          status: "fail",
          summary: `The recorded extract starts at since=${record.since}, which doesn't cover this PR's base.`,
          detail: `Run codebase_extract with since=<this PR's base> (the merge base is ${mergeBase.slice(0, 7)}; "${baseName}" also works) and record that result.\n\n${FIX(config)}`,
          drift,
        };
      }
      return {
        status: "pass",
        summary: `Zero-card extract recorded (since=${record.since})${covers === null ? "; since couldn't be resolved here, accepted" : ""}.`,
        drift,
      };
    }
    const prOver = changed.length > config.MAX_PR_SOURCE_FILES;
    if (!drift.overThreshold && !prOver) {
      return {
        status: "pass",
        summary: `Under the drift threshold (${drift.commits} of ${config.MAX_DRIFT_COMMITS} commits since the model's last reconcile; ${changed.length} of ${config.MAX_PR_SOURCE_FILES} allowed PR files). Consider the model change anyway: /dr-plan.`,
        drift,
      };
    }
    const why = [];
    if (drift.overThreshold) why.push(`${drift.commits} commits touched model-relevant paths since the model's last reconcile (limit ${config.MAX_DRIFT_COMMITS})`);
    if (prOver) why.push(`this PR changes ${changed.length} model-relevant file(s) (limit ${config.MAX_PR_SOURCE_FILES})`);
    return {
      status: "fail",
      summary: `This PR changes model-relevant source with no model change and no recorded zero-card extract: ${why.join("; ")}.`,
      detail: `Changed: ${changed.slice(0, 10).join(", ")}${changed.length > 10 ? `, and ${changed.length - 10} more` : ""}.\nModel last reconciled at ${drift.baseline.slice(0, 7)} (${drift.stampedBy}).\n\n${FIX(config)}`,
      drift,
    };
    }
  } catch (error) {
    return { status: "warn", summary: `The DR model check could not run (${error.message}); passing so an infrastructure problem doesn't block the PR.` };
  }
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) out[key] = true;
      else (out[key] = next), i++;
    } else out._.push(argv[i]);
  }
  return out;
}

function summaryOut(text) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

async function main(argv) {
  const args = parseArgs(argv);
  const mode = args._[0];
  if (mode === "check") {
    const body = args["body-file"] ? readFileSync(args["body-file"], "utf-8") : "";
    const result = await runCheck({ base: args.base, head: args.head, body, baseName: args["base-name"] || "main" });
    const text = [`### DR model check: ${result.status}`, result.summary, result.detail].filter(Boolean).join("\n\n");
    console.log(text);
    summaryOut(text);
    if (result.status === "fail") {
      console.log(`::error title=DR model check::${result.summary}`);
      return 1;
    }
    if (result.status === "warn") console.log(`::warning title=DR model check::${result.summary}`);
    else if (result.driftNote) console.log(`::warning title=DR model check::The model has drifted ${result.drift.commits} commits since its last reconcile (limit ${CONFIG.MAX_DRIFT_COMMITS}) that no verified, landed plan covers; only a reconcile takes them in.`);
    return 0;
  }
  if (mode === "drift") {
    const ref = args.ref || "HEAD";
    let result;
    try {
      result = { ok: true, ...(await measureDrift(process.cwd(), ref)) };
    } catch (error) {
      result = { ok: false, error: error.message };
    }
    if (args.json) console.log(JSON.stringify({ ...result, maxCommits: CONFIG.MAX_DRIFT_COMMITS }));
    else
      console.log(
        result.ok
          ? `${result.commits} commit(s), ${result.files} file(s) since ${result.baseline.slice(0, 7)} (limit ${CONFIG.MAX_DRIFT_COMMITS} commits)` +
              (result.covered.files || result.covered.commits ? `; verified, landed plans cover ${result.covered.files} more file(s) and ${result.covered.commits} more commit(s)` : "") +
              (result.covered.notRead ? ` (${result.covered.notRead} of the files were not read by the plan's extraction: read their diffs)` : "") +
              (result.recordedNotInModel ? `\n${notInModelText(result.recordedNotInModel)}` : "") +
              (result.leftUndecided ? `\n${leftUndecidedText(result.leftUndecided)}` : "")
          : `could not measure: ${result.error}`
      );
    return 0;
  }
  console.error("usage: dr-model-check.mjs check --base <ref> --head <ref> [--body-file f] [--base-name main] | drift [--ref r] [--json]");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main(process.argv.slice(2)));
