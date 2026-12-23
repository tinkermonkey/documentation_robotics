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
 * counts by the same rule: from the stamp's read_commit when the clone has it, else code_commit, and "large" is
 * more than MAX_DRIFT_COMMITS commits (cli/src/core/drift-rule.ts; a test holds the two together). Nothing here runs the CLI, so the check takes seconds.
 *
 * Any problem measuring (no stamp, commit not in the clone, git failure) is an infrastructure error: the
 * check warns and passes rather than blocking a PR on its own fault.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** The one place the check's tunables live. The workflows read nothing; they call this script. */
export const CONFIG = {
  /** Drift past this many commits touching model-relevant paths since the model's last reconcile needs the model brought up to date. (Same ~25 as the practice plugin's hook, claude-plugins#112.) */
  MAX_DRIFT_COMMITS: 25,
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
  /**
   * JSON files whose version-only change is not a model-relevant change (#2285). /dr-release-prep moves the plugin's version
   * with every release, and the plugin runs the `dr` on PATH, so the bump says nothing about what the model describes.
   * A change to any other key in the file counts as usual.
   */
  VERSION_ONLY_FILES: ["integrations/claude_code/.claude-plugin/plugin.json"],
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
  const r = spawnSync("git", args, { cwd, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${(r.stderr || "").trim() || `exit ${r.status}`}`);
  return r.stdout;
}

function gitOk(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  return r.status === 0;
}

const lines = (text) => text.split("\n").map((l) => l.trim()).filter(Boolean);

/**
 * The commits a file's `reconciled:` block names: { code_commit, read_commit } (either may be absent), or null
 * when there is no block or it names neither. The drift rule is the one in cli/src/core/drift-rule.ts
 * (driftBaselineCandidates, MAX_DRIFT_COMMITS), which this plain script repeats; cli/tests/unit/core/drift-rule.test.ts
 * runs both and fails when they differ (#2352).
 */
export function stampCommits(yamlText) {
  const m = /^reconciled:[ \t]*\n((?:[ \t]+.*\n?)+)/m.exec(yamlText);
  if (!m) return null;
  const read = (key) => new RegExp(`^[ \\t]+${key}:[ \\t]*["']?([0-9a-f]{7,40})["']?`, "im").exec(m[1])?.[1];
  const stamp = { code_commit: read("code_commit"), read_commit: read("read_commit") };
  return stamp.code_commit || stamp.read_commit ? stamp : null;
}

/** The commits a stamp can be counted from, best first: read_commit, then code_commit. */
export function baselineCandidates(stamp) {
  return [stamp.read_commit, stamp.code_commit].filter((c, i, all) => c && all.indexOf(c) === i);
}

/** The code commit a file's `reconciled:` block names (code_commit), or null. */
export function stampCommit(yamlText) {
  return stampCommits(yamlText)?.code_commit ?? null;
}

/** The commit to count from: the stamp's read_commit when this clone has it, else its code_commit. Null when it has neither. */
function pickBaseline(cwd, stamp) {
  return baselineCandidates(stamp).find((c) => gitOk(cwd, ["cat-file", "-e", `${c}^{commit}`])) ?? baselineCandidates(stamp)[0] ?? null;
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

/*
 * What counts (#2447): the rule in cli/src/core/drift-rule.ts (planCovers, landingPoint, driftLogArgs, parseDriftLog,
 * driftCommits), repeated here. A changed file a verified, landed plan's kept as-built record names, or that the plan's
 * landing point brought in, is covered while it is unchanged since that point or since the code the record read; a commit
 * counts when it changed a file that changed since the baseline and is not covered (a merge by its first-parent diff).
 */

/** The git log arguments that list the commits since `from` with the files each changed (drift-rule.ts driftLogArgs). */
export function driftLogArgs(from, head, paths) {
  return ["-c", "core.quotePath=false", "log", "--format=%x1e%H", "--name-only", "--no-renames", "--diff-merges=first-parent", `${from}..${head}`, "--", ...paths];
}

/** The git log arguments that list the non-merge commits since `from` that wrote a record (drift-rule.ts landingLogArgs). */
export function landingLogArgs(from, head, paths) {
  return ["-c", "core.quotePath=false", "log", "--format=%x1e%H", "--name-only", "--no-renames", "--no-merges", `${from}..${head}`, "--", ...paths];
}

/** driftLogArgs' output as [{ sha, files }] (drift-rule.ts parseDriftLog). */
export function parseDriftLog(stdout) {
  const out = [];
  for (const chunk of stdout.split("\x1e")) {
    const ls = chunk.split("\n").map((l) => l.trim()).filter(Boolean);
    if (ls.length > 0) out.push({ sha: ls[0], files: ls.slice(1) });
  }
  return out;
}

/** The newest commit that touched each file (drift-rule.ts lastTouched). */
export function lastTouched(commits) {
  const out = new Map();
  for (const c of commits) for (const f of c.files) if (!out.has(f)) out.set(f, c.sha);
  return out;
}

/** Where `landing` joined `head`'s first-parent line (drift-rule.ts landingLineArgs and landingPoint). */
export function landingPoint(cwd, landing, head) {
  const r = spawnSync("git", ["rev-list", "--ancestry-path", "--parents", `${landing}..${head}`], { cwd, encoding: "utf-8" });
  if (r.status !== 0) return undefined;
  const rows = r.stdout.split("\n").map((l) => l.trim().split(/\s+/)).filter((p) => p[0]);
  const firstParent = new Map(rows.map((p) => [p[0], p[1]]));
  let point = rows[0]?.[0];
  if (!point) return landing;
  for (let next = firstParent.get(point); next && firstParent.has(next); next = firstParent.get(point)) point = next;
  return firstParent.get(point) === landing ? landing : point;
}

/** The commits that changed at least one file drift still counts, for that commit (drift-rule.ts driftCommits). */
export function driftCommits(commits, counts) {
  return commits.filter((c) => c.files.some((f) => counts(f, c.sha)));
}

/** Whether a commit is reconciled for a file by a plan that reached it (drift-rule.ts reconciledThrough). */
export function reconciledThrough(points, through) {
  return (file, sha) => (points.get(file) ?? []).some((point) => through.get(point)?.has(sha));
}

/** Whether a plan covers a changed file (drift-rule.ts planCovers): { changedAfterRead, rangeOnly } or undefined. */
export function planCovers(file, { named, range, sinceRead, sinceLanding }) {
  const isNamed = named.has(file);
  if (!isNamed && !range?.has(file)) return undefined;
  const unchangedSinceRead = !!sinceRead && !sinceRead.has(file);
  const unchangedSinceLanding = !!sinceLanding && !sinceLanding.has(file);
  if (!unchangedSinceRead && !unchangedSinceLanding) return undefined;
  return { changedAfterRead: !!sinceRead?.has(file), rangeOnly: !isNamed };
}

/**
 * The files of `files` verified, landed plans cover (#2447, the twin of project_status's verifiedPlanCoverage), read at
 * `ref` (the kept verification records under documentation-robotics/changesets, landed since `from`) and measured at `head`.
 * `covered`: file to { plan, changedAfterRead, rangeOnly }; `reached`: a file a plan reached but no longer covers, to
 * the landing points that reconciled it through. Empty when none can be read.
 */
export function planCoveredFiles(cwd, ref, head, from, files, config = CONFIG) {
  const covered = new Map();
  const reached = new Map();
  if (files.length === 0) return { covered, reached };
  const dir = `${config.MODEL_DIR}/changesets`;
  const landingOf = lastTouched(parseDriftLog(git(cwd, landingLogArgs(from, ref, [`${dir}/*/metadata.yaml`]))));
  const wanted = new Set(files);
  const filesOf = (args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? new Set(lines(r.stdout)) : undefined; // a commit that is not here: nothing is known
  };
  // A changeset's name, as project_status names the plan a record verifies.
  const nameAt = (metadataPath) => {
    const r = spawnSync("git", ["show", `${ref}:${metadataPath}`], { cwd, encoding: "utf-8" });
    return r.status === 0 ? /^name:[ \t]*["']?([^"'\n]+?)["']?[ \t]*$/m.exec(r.stdout)?.[1] : undefined;
  };
  for (const [metadataPath, landing] of landingOf) {
    let meta;
    let changes = "";
    try {
      meta = git(cwd, ["show", `${ref}:${metadataPath}`]);
    } catch {
      continue; // removed since
    }
    if (!/^status:[ \t]*recorded[ \t]*$/m.test(meta) || !/^purpose:[ \t]*verification[ \t]*$/m.test(meta)) continue;
    const codeCommit = /^[ \t]+codeCommit:[ \t]*["']?([0-9a-f]{7,40})["']?/m.exec(meta)?.[1];
    if (!codeCommit) continue;
    try {
      changes = git(cwd, ["show", `${ref}:${metadataPath.replace(/metadata\.yaml$/, "changes.yaml")}`]);
    } catch {
      // a record with no changes file names nothing
    }
    // changes.yaml holds a change as block YAML (`file: x`) or as one JSON object a line (`"file":"x"`).
    const named = new Set(
      [...changes.matchAll(/^\s*-?\s*file:\s*["']?([^"'\n]+?)["']?\s*$/gm), ...changes.matchAll(/"file"\s*:\s*"((?:[^"\\]|\\.)+)"/g)].map((m) =>
        m[1].replace(/\\\\/g, "/").replace(/^\.\//, "")
      )
    );
    const point = landingPoint(cwd, landing, ref);
    const range = point ? filesOf(["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", `${point}^`, point]) : undefined;
    const candidates = [...wanted].filter((f) => !covered.has(f) && (named.has(f) || range?.has(f)));
    if (candidates.length === 0) continue;
    const since = (commit) => (commit ? filesOf(["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", commit, head, "--", ...candidates]) : undefined);
    const reach = { named, range, sinceRead: since(codeCommit), sinceLanding: since(point) };
    const verifies = /^verifies:[ \t]*["']?([^"'\n]+?)["']?[ \t]*$/m.exec(meta)?.[1];
    const plan = (verifies && nameAt(`${dir}/${verifies}/metadata.yaml`)) ?? verifies ?? nameAt(metadataPath);
    for (const f of candidates) {
      const covers = planCovers(f, reach);
      if (covers) covered.set(f, { plan, ...covers });
      else if (point) reached.set(f, [...(reached.get(f) ?? []), point]);
    }
  }
  for (const f of covered.keys()) reached.delete(f);
  return { covered, reached };
}

/**
 * Drift on `head` since the model's last reconcile, measured at `ref` (where the stamp and the plans' records are read): the
 * model-relevant files no verified, landed plan covers, and the commits that changed one (#2447). `covered` counts the rest.
 */
export function measureDrift(cwd, ref, head = ref, config = CONFIG) {
  const baseline = reconcileBaseline(cwd, ref, config);
  if (!baseline) throw new Error(`no reconciled stamp (a code_commit) in ${config.LANDINGS_DIR} or ${config.MANIFEST} at ${ref}`);
  if (!gitOk(cwd, ["cat-file", "-e", `${baseline.commit}^{commit}`])) {
    throw new Error(`the reconciled commit ${baseline.commit.slice(0, 7)} is not in this clone (shallow? fetch full history)`);
  }
  const changed = lines(git(cwd, ["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", baseline.commit, head, "--", ...config.SOURCE_PATHS]));
  let coveredFiles = new Map();
  let reconciled = () => false;
  try {
    const { covered, reached } = planCoveredFiles(cwd, ref, head, baseline.commit, changed, config);
    const through = new Map([...new Set([...reached.values()].flat())].map((point) => [point, new Set(lines(git(cwd, ["rev-list", `${baseline.commit}..${point}`])))]));
    coveredFiles = covered;
    reconciled = reconciledThrough(reached, through);
  } catch {
    // coverage is a credit: a problem reading it counts everything, as before
  }
  const all = parseDriftLog(git(cwd, driftLogArgs(baseline.commit, head, config.SOURCE_PATHS)));
  const drifted = new Set(changed.filter((f) => !coveredFiles.has(f)));
  const commits = driftCommits(all, (f, sha) => drifted.has(f) && !reconciled(f, sha)).length;
  const files = drifted.size;
  return {
    baseline: baseline.commit,
    stampedBy: baseline.source,
    commits,
    files,
    covered: { files: coveredFiles.size, commits: all.length - commits },
    overThreshold: commits > config.MAX_DRIFT_COMMITS,
  };
}

/**
 * The model's elements at `ref`, read from the YAML under the model directory (no CLI): id -> { block, files }, where
 * `files` are the source files its source_reference names. An element is one top-level key's block.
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
      const srcFiles = [...block.matchAll(/^\s*-?\s*file:\s*["']?([^"'\n]+?)["']?\s*$/gm)].map((m) => m[1]);
      out.set(id, { block, files: srcFiles });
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

/**
 * Does `file` differ between `mergeBase` and `head` only in its top-level `version` (#2285)? False when it is added or
 * deleted, isn't JSON at either end, or anything else in it changed: the file then counts as an ordinary change.
 */
export function versionOnlyChange(cwd, mergeBase, head, file) {
  try {
    const without = (ref) => {
      const { version: _version, ...rest } = JSON.parse(git(cwd, ["show", `${ref}:${file}`]));
      return JSON.stringify(rest);
    };
    return without(mergeBase) === without(head);
  } catch {
    return false;
  }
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
    "and record the run that reads 0 cards.",
  ].join("\n");

/**
 * The pull-request gate. Returns { status, summary, detail } with status
 * pass | not-applicable | fail | warn (infrastructure error: passes).
 */
export function runCheck({ cwd = process.cwd(), base, head, body = "", baseName = "main", config = CONFIG }) {
  try {
    const mergeBase = git(cwd, ["merge-base", base, head]).trim();
    const touched = lines(git(cwd, ["diff", "--name-only", mergeBase, head, "--", ...config.SOURCE_PATHS]));
    // A file that only moved its version (a release's plugin.json) says nothing about what the model describes (#2285).
    const versionOnly = touched.filter((f) => (config.VERSION_ONLY_FILES ?? []).includes(f) && versionOnlyChange(cwd, mergeBase, head, f));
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
    const result = runVerdict();
    return leads ? { ...result, leads, detail: [result.detail, leads.text].filter(Boolean).join("\n\n") } : result;
    function runVerdict() {
    const modelChanged = lines(git(cwd, ["diff", "--name-only", mergeBase, head, "--", config.MODEL_DIR]));
    if (modelChanged.length > 0) {
      // A model change passes the gate, but a plan reconciles only what its verified record covers: when the code has
      // drifted past the threshold, say so (a warning, never a failure) so the drift is seen on the PR and not only by the weekly issue.
      let drift = null;
      try {
        // read the stamp at head: a PR that lands a reconcile moves the baseline, and is not drifted for it
        drift = measureDrift(cwd, head, head, config);
      } catch {
        // the drift note is extra: a problem measuring it never changes the verdict
      }
      const note = drift?.overThreshold
        ? ` Note: ${drift.commits} commits since the model's last reconcile (${drift.baseline.slice(0, 7)}; limit ${config.MAX_DRIFT_COMMITS}) changed model-relevant files no verified, landed plan covers. Only a reconcile takes those in: /dr-extract (codebase_extract since=${drift.baseline.slice(0, 7)}).`
        : "";
      return { status: "pass", summary: `The PR changes the model (${modelChanged.length} file(s) under ${config.MODEL_DIR}/).${note}`, ...(drift ? { drift, driftNote: drift.overThreshold } : {}) };
    }
    const drift = measureDrift(cwd, base, head, config);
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

function main(argv) {
  const args = parseArgs(argv);
  const mode = args._[0];
  if (mode === "check") {
    const body = args["body-file"] ? readFileSync(args["body-file"], "utf-8") : "";
    const result = runCheck({ base: args.base, head: args.head, body, baseName: args["base-name"] || "main" });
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
      result = { ok: true, ...measureDrift(process.cwd(), ref) };
    } catch (error) {
      result = { ok: false, error: error.message };
    }
    if (args.json) console.log(JSON.stringify({ ...result, maxCommits: CONFIG.MAX_DRIFT_COMMITS }));
    else
      console.log(
        result.ok
          ? `${result.commits} commit(s), ${result.files} file(s) since ${result.baseline.slice(0, 7)} (limit ${CONFIG.MAX_DRIFT_COMMITS} commits)` +
              (result.covered.files || result.covered.commits ? `; verified, landed plans cover ${result.covered.files} more file(s) and ${result.covered.commits} more commit(s)` : "")
          : `could not measure: ${result.error}`
      );
    return 0;
  }
  console.error("usage: dr-model-check.mjs check --base <ref> --head <ref> [--body-file f] [--base-name main] | drift [--ref r] [--json]");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv.slice(2)));
