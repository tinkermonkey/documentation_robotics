/**
 * dr changeset verify — compare a planned changeset with what was built (another changeset, or the
 * base model). The same comparison as the `changeset_verify` MCP tool, with the same code graph evidence; see
 * `cli/src/core/changeset-verify.ts`. It changes no element, unless `--adopt-source-references` asks it
 * to copy the source references it lists onto the plan, as the `changeset_adopt_source_references` MCP
 * tool does (see `cli/src/core/source-reference-adoption.ts`). Like the tool, it notes a verify of a
 * build on the plan (`cli/src/core/verify-note.ts`).
 */

import path from "node:path";
import ansis from "ansis";
import { Model } from "../core/model.js";
import { testFileText } from "../core/tests-without-sketch.js";
import { countsOfReport, noteVerify, type VerifyOutcome } from "../core/verify-note.js";
import { StagingAreaManager } from "../core/staging-area.js";
import {
  confidenceOf,
  movedCandidateText,
  CALL_PATHS_TO_CHECK_NOTE,
  DELETIONS_TO_CHECK_NOTE,
  SUGGESTED_TO_CHECK_NOTE,
  TESTS_LINKS_TO_CHECK_NOTE,
  ON_CHANGED_FILES_NOTE,
  UNREFERENCED_CHANGED_FILES_NOTE,
  TESTS_WITHOUT_SKETCH_NOTE,
  renameText,
  testsLines,
  type VerifyReport,
} from "../core/changeset-verify.js";
import { changesetVerifyInterpret } from "../core/verify-interpret.js";
import type { Changeset } from "../core/changeset.js";
import { verifyWithCodeGraph } from "../mcp/tools/verify-code-graph.js";
import {
  adoptVerifiedSourceReferences,
  type VerifiedAdoptionReport,
} from "../core/source-reference-adoption.js";
import { CLIError, getErrorMessage } from "../utils/errors.js";
import { isJson } from "../utils/globals.js";
import { inCliTerms } from "./mcp-command.js";

export interface ChangesetVerifyOptions {
  model?: string;
  against?: string;
  base?: boolean;
  /** With base: apply the extraction rule (the as-built side landed from codebase_extract). */
  extracted?: boolean;
  json?: boolean;
  matchBySource?: boolean;
  /** Copy the source references verify lists onto the plan (exact matches; probable ones via ids). */
  adoptSourceReferences?: boolean;
  /** With adoptSourceReferences: planned element ids, comma-separated, whose probable matches are confirmed. */
  ids?: string;
}

/**
 * What `--base` says when the plan has already landed (#2016): its elements are the base, so the
 * comparison is the plan with itself and says nothing about the build.
 */
export function landedPlanMessage(planName: string): string {
  return (
    `Changeset '${planName}' has already landed, so the base model holds it and --base compares the plan with itself: ` +
    "its matches say nothing about the build. Compare with an as-built changeset instead " +
    `(dr changeset verify ${planName} --against <as-built>; codebase_extract with since=<the code before the build> makes one), or read the diff.`
  );
}

/** The ids of `--ids a,b`: trimmed, empties dropped. */
export function parseIdList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

export async function changesetVerifyCommand(
  planned: string | undefined,
  options: ChangesetVerifyOptions = {}
): Promise<void> {
  const json = options.json === true || isJson();
  const fail = (message: string, hint?: string): never => {
    if (json) {
      console.log(JSON.stringify({ status: "error", code: 1, message, ...(hint ? { hint } : {}) }));
    } else {
      console.error(ansis.red(`Error: ${message}`));
      if (hint) console.error(ansis.dim(hint));
    }
    process.exit(1);
  };

  try {
    if (options.against && options.base) {
      fail("Pass either --against <changeset> or --base, not both");
    }
    if (options.extracted && !options.base) {
      fail("--extracted goes with --base");
    }
    if (options.ids !== undefined && !options.adoptSourceReferences) {
      fail("--ids goes with --adopt-source-references", "It names the probable matches you confirmed, to copy");
    }
    if (!options.against && !options.base) {
      fail(
        "Nothing to verify against",
        "Use --against <changeset> to compare with an as-built changeset, or --base to compare with the base model"
      );
    }

    const model = await Model.load(options.model, { lazyLoad: false });
    const manager = new StagingAreaManager(model.rootPath, model);
    const load = async (name: string, role: string): Promise<Changeset> => {
      const changeset = await manager.resolve(name);
      if (!changeset) return fail(`${role} changeset '${name}' not found`, "Run 'dr changeset list' to see changesets");
      return changeset;
    };

    const plannedName = planned ?? (await manager.getActiveId());
    if (!plannedName) {
      return fail("No changeset named and none is active", "Pass the planned changeset's name or ID");
    }
    const plannedChangeset = await load(plannedName, "Planned");
    const asBuilt = options.against ? await load(options.against, "As-built") : undefined;

    // As the MCP tool: a verify of a build is noted on the plan, which its landing reads (#2432).
    const note = asBuilt || options.extracted
      ? (outcome: VerifyOutcome) =>
          noteVerify({ manager, rootPath: model.rootPath, codebaseRoot: model.codebaseRoot ?? model.rootPath, planned: plannedChangeset, against: asBuilt ?? "base", outcome })
      : undefined;
    const report = await verifyWithCodeGraph(model, {
      planned: plannedChangeset,
      against: asBuilt ? { changeset: asBuilt } : { base: true, extracted: options.extracted === true },
      matchBySource: options.matchBySource,
    }).catch(async (error) => {
      await note?.("failed");
      throw error;
    });
    if (note) report.notes.push(...(await note(countsOfReport(report.summary))));
    const context = { args: { changeset: plannedChangeset.name, rootPath: model.rootPath } };
    report.notes = report.notes.map((line) => inCliTerms(line, context));

    if (options.adoptSourceReferences) {
      const result = await adoptVerifiedSourceReferences(model, manager, {
        planned: plannedChangeset,
        asBuilt,
        report,
        confirmed: parseIdList(options.ids),
        sameChangesetHint: planned
          ? "Pass the plan as [planned] and the as-built changeset with --against"
          : "Pass the plan as [planned]: the active changeset is the as-built one",
      });
      result.next = inCliTerms(result.next, context);
      if (json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatAdoptionReport(result));
      }
      return;
    }

    // A plan that has landed, read against the base that holds it: said before anything else.
    const landed = options.base && plannedChangeset.status === "committed" ? landedPlanMessage(plannedChangeset.name) : undefined;
    const evidence = confidenceOf(report);
    const confidence = { ...evidence, because: evidence.because.map((line) => inCliTerms(line, context)) };
    if (json) {
      // The MCP tool's full report carries these beside the evidence; so does this one.
      console.log(
        JSON.stringify(
          {
            ...(landed ? { landed } : {}),
            ...report,
            confidence,
            interpret: changesetVerifyInterpret(report),
          },
          null,
          2
        )
      );
    } else {
      if (landed) console.log(`${ansis.yellow(`Warning: ${landed}`)}\n`);
      console.log(formatVerifyReport(report, confidence));
    }
  } catch (error) {
    // A call the refusal names carries the project the command was pointed at.
    const where = options.model ? { args: { rootPath: path.resolve(options.model) } } : {};
    fail(
      inCliTerms(getErrorMessage(error), where),
      error instanceof CLIError ? error.suggestions?.map((suggestion) => inCliTerms(suggestion, where)).join("\n") : undefined
    );
  }
}

/** Human-readable rendering of what `--adopt-source-references` copied onto the plan. */
export function formatAdoptionReport(result: VerifiedAdoptionReport): string {
  const lines: string[] = [];
  lines.push(ansis.bold(`Adopt source references: ${result.plannedChangeset.name}`));
  lines.push(result.written.copied + result.written.fromReferences > 0 || result.replaced ? ansis.green(result.next) : ansis.dim(result.next));
  const where = (g: { missing: Array<{ file: string; symbol?: string }> }) =>
    g.missing.map((l) => (l.symbol ? `${l.file}#${l.symbol}` : l.file)).join(", ");
  if (result.adopted.length > 0) {
    lines.push("", ansis.bold("Copied"));
    for (const g of result.adopted) lines.push(`  ${ansis.green("✓")} ${g.planned}: ${where(g)}`);
  }
  if (result.replaced) {
    lines.push("", ansis.bold("Removed (file gone)"));
    for (const r of result.replaced) lines.push(`  ${ansis.green("✓")} ${r.planned}: ${where({ missing: r.removed })}`);
  }
  if (result.stale) {
    lines.push("", ansis.bold("Not in the current code"));
    for (const r of result.stale) {
      lines.push(`  ${ansis.yellow("-")} ${r.planned}: ${where({ missing: [r.location] })} (${r.why})`);
    }
  }
  if (result.skipped && result.skipped.length > 0) {
    lines.push("", ansis.bold("Not copied"));
    for (const s of result.skipped) lines.push(`  ${ansis.yellow("-")} ${s.planned}: ${s.reason}`);
    if (result.missing?.some((g) => g.match === "probable" || g.builtByAgent)) {
      lines.push(
        ansis.dim("  Confirm a probable match, or an element the agent staged, in the code, then pass its planned id: --adopt-source-references --ids <id,id>")
      );
    }
  }
  const noCopy = (result.alreadyPresent ?? []).filter((a): a is { planned: string; reason: string } => "reason" in a);
  if (noCopy.length > 0) {
    lines.push("", ansis.bold("Needed no copy"));
    for (const a of noCopy) lines.push(`  ${ansis.dim("-")} ${a.planned}: ${a.reason}`);
  }
  if (result.unknownIds && result.unknownIds.length > 0) {
    lines.push("", ansis.yellow(`--ids that name no listed element (nothing to confirm): ${result.unknownIds.join(", ")}`));
    for (const r of result.unknownIdReasons ?? []) lines.push(`  ${r.id}: ${r.reason}`);
  }
  return lines.join("\n");
}

const rel = (r: { source: string; predicate: string; target: string }) => `${r.source} --${r.predicate}--> ${r.target}`;
const value = (v: unknown) => (v === undefined || v === null ? "(none)" : JSON.stringify(v));

/** Human-readable rendering of a verify report. */
export function formatVerifyReport(report: VerifyReport, confidence = confidenceOf(report)): string {
  const lines: string[] = [];
  const unverifiable = (n: number) => (n > 0 ? `, ${n} unverifiable` : "");

  lines.push(ansis.bold(`Verify: ${report.planned.label}  vs  ${report.against.label}`));
  lines.push(ansis.dim(`Confidence: ${confidence.level}${confidence.because.length ? ` (${confidence.because.join("; ")})` : ""}`));
  const e = report.summary.elements;
  const r = report.summary.relationships;
  lines.push(
    ansis.dim(
      `Elements: ${e.planned} planned, ${e.matched} matched (${e.divergent} with differences), ${e.missing} missing` +
        `${unverifiable(e.unverifiable)}, ${e.unplanned} unplanned, ${e.deletionsNotDone} deletions not done` +
        `${e.suggestedToCheck ? `, ${e.suggestedToCheck} suggested to check` : ""}${e.renamed ? `, ${e.renamed} renamed` : ""} (${e.probable} probable)`
    )
  );
  lines.push(
    ansis.dim(
      `Relationships: ${r.planned} planned, ${r.matched} matched (${r.divergent} with differences), ${r.missing} missing` +
        `${unverifiable(r.unverifiable)}${r.notFoundInBuild ? ` (${r.notFoundInBuild} not found in the build)` : ""}, ${r.unplanned} unplanned, ${r.deletionsNotDone} deletions not done` +
        `${r.testsToCheck ? `, ${r.testsToCheck} tests links to check` : ""}` +
        `${r.suggestedToCheck ? `, ${r.suggestedToCheck} suggested to check` : ""}` +
        `${r.callPathsToCheck ? `, ${r.callPathsToCheck} call paths to check` : ""}` +
        `${r.deletionsToCheck ? `, ${r.deletionsToCheck} deletions to check` : ""}${r.renamed ? `, ${r.renamed} moved by a rename` : ""} (${r.probable} probable${r.unbacked ? `, ${r.unbacked} unbacked` : ""})`
    )
  );
  const share = report.extraction?.asBuilt;
  if (share) {
    const provenance = Object.entries(share.elements.byProvenance)
      .map(([k, n]) => `${n} ${k}`)
      .join(", ");
    lines.push(
      ansis.dim(
        `As-built: ${share.elements.total} elements (${provenance || "none"} declared; ${share.elements.fromExtraction} ` +
          `from extraction, ${share.elements.agentAdded} added by the agent${share.elements.notCounted ? `, ${share.elements.notCounted} of them not counted: new modules' components, which get no card` : ""}), ${share.relationships.total} relationships ` +
          `(${share.relationships.betweenExtracted} between extracted elements)`
      )
    );
  }
  if (report.warning) lines.push(ansis.yellow(`Warning: ${report.warning}`));
  const interpret = changesetVerifyInterpret(report);
  lines.push("", ansis.bold("How to read this"), ansis.dim(`  ${interpret.rule}`));
  interpret.start.forEach((step, i) => lines.push(ansis.dim(`  ${i + 1}. ${step}`)));

  const section = (title: string, items: string[]) => {
    if (items.length === 0) return;
    lines.push("", ansis.bold(title));
    for (const item of items) lines.push(`  ${item}`);
  };
  const probable = (m: { match: string; reason?: string }) => (m.match === "probable" ? ansis.cyan(` [probable: ${m.reason}]`) : "");

  section(
    "Renames (each read as one change)",
    (report.renames ?? []).map((p) => `${ansis.cyan("→")} ${renameText(p)}`)
  );
  section(
    "Missing elements (planned, not built)",
    report.elements.missing.map(
      (m) =>
        `${ansis.red("-")} ${m.planned} (${m.op}): ${m.reason}` +
        (m.candidates ? `\n      candidates: ${m.candidates.join(", ")}` : "") +
        (m.movedCandidates?.length
          ? `\n      possibly moved (evidence, not a match; confirm in the code): ${m.movedCandidates.map(movedCandidateText).join("; ")}`
          : "") +
        (m.fields ? m.fields.map((f) => `\n      ${f.field}: planned ${value(f.planned)}, built ${value(f.built)}`).join("") : "")
    )
  );
  section(
    "Unverifiable elements (extraction can't see them)",
    report.elements.unverifiable.map((u) => `${ansis.dim("?")} ${u.planned} (${u.op}): ${u.reason}`)
  );
  section(
    "Divergent elements",
    report.elements.divergent.map(
      (d) =>
        `${ansis.yellow("~")} ${d.planned}${d.built !== d.planned ? ` → ${d.built}` : ""}${probable(d)}` +
        d.fields.map((f) => `\n      ${f.field}: planned ${value(f.planned)}, built ${value(f.built)}`).join("")
    )
  );
  section(
    "Planned deletions that still exist",
    report.elements.deletionsNotDone.map((d) => `${ansis.red("!")} ${d.built}`)
  );
  section(
    "Unplanned elements (built, not planned)",
    report.elements.unplanned.map((u) => `${ansis.yellow("+")} ${u.id} (${u.change})`)
  );
  section(
    "Matched elements",
    report.elements.matched.map(
      (m) =>
        `${ansis.green("✓")} ${m.planned}${m.built !== m.planned ? ` → ${m.built}` : ""} (${m.op})${probable(m)}` +
        (m.lifecycle ?? []).map((f) => ansis.dim(`\n      ${f.field}: ${value(f.planned)} → ${value(f.built)} (lifecycle)`)).join("") +
        (m.notes ?? []).map((f) => ansis.dim(`\n      ${f.field} differs (note): built ${value(f.built)}`)).join("") +
        (m.unverifiableFields ?? [])
          .map((f) => ansis.dim(`\n      ${f.field}: planned ${value(f.planned)} (extraction doesn't write it)`))
          .join("")
    )
  );

  section(
    "Missing relationships",
    report.relationships.missing.map(
      (m) =>
        `${ansis.red("-")} ${rel(m.planned)}: ${m.reason}` +
        (m.candidates ? `\n      candidates: ${m.candidates.map(rel).join(", ")}` : "")
    )
  );
  section(
    "Planned tests links to check (not missing)",
    testsLines(report.relationships.testsToCheck ?? []).map((line) => `${ansis.yellow("?")} ${line}`)
  );
  if (report.relationships.testsToCheck?.length) lines.push("", ansis.dim(TESTS_LINKS_TO_CHECK_NOTE));
  const suggested = [
    ...(report.relationships.suggestedToCheck ?? []).map((m) => `${ansis.yellow("?")} ${rel(m.planned)}: ${m.reason}`),
    ...(report.elements.deletionsToCheck ?? []).map((d) => `${ansis.yellow("?")} delete ${d.planned}: suggested by extraction, not decided`),
  ];
  section("Suggested by extraction, not decided (to check)", suggested);
  if (suggested.length) lines.push("", ansis.dim(SUGGESTED_TO_CHECK_NOTE));
  section(
    "Planned links with a call path between their ends (to check)",
    (report.relationships.callPathsToCheck ?? []).map((m) => `${ansis.yellow("?")} ${rel(m.planned)}: ${m.reason}`)
  );
  if (report.relationships.callPathsToCheck?.length) lines.push("", ansis.dim(CALL_PATHS_TO_CHECK_NOTE));
  section(
    "Planned links not found in the build (any may be a gap: read each in the code)",
    report.relationships.unverifiable.filter((u) => u.notFoundInBuild).map((u) => `${ansis.yellow("?")} ${rel(u.planned)}: ${u.reason}`)
  );
  section(
    "Unverifiable relationships (extraction can't see them)",
    report.relationships.unverifiable.filter((u) => !u.notFoundInBuild).map((u) => `${ansis.dim("?")} ${rel(u.planned)}: ${u.reason}`)
  );
  section(
    "Divergent relationships",
    report.relationships.divergent.map(
      (d) =>
        `${ansis.yellow("~")} ${rel(d.planned)} built as ${rel(d.built)}${probable(d)}` +
        d.fields.map((f) => `\n      ${f.field}: planned ${value(f.planned)}, built ${value(f.built)}`).join("")
    )
  );
  section(
    "Planned relationship deletions to check (not 'not done')",
    (report.relationships.deletionsToCheck ?? []).map((m) => `${ansis.yellow("?")} ${rel(m.planned)}: ${m.reason}`)
  );
  if (report.relationships.deletionsToCheck?.length) lines.push("", ansis.dim(DELETIONS_TO_CHECK_NOTE));
  section(
    "Planned relationship deletions that still exist",
    report.relationships.deletionsNotDone.map((d) => `${ansis.red("!")} ${rel(d.built)}`)
  );
  section(
    "Unplanned relationships",
    report.relationships.unplanned.map((u) => `${ansis.yellow("+")} ${rel(u)} (${u.change})`)
  );
  section(
    "Matched relationships",
    report.relationships.matched.map((m) => `${ansis.green("✓")} ${rel(m.built)} (${m.op})${m.unbacked ? ansis.yellow(` [unbacked: ${m.reason}]`) : probable(m) || (m.reason ? ansis.dim(` [${m.reason}]`) : "")}`)
  );

  const toRead = (report.onChangedFiles ?? []).filter((l) => l.reading !== "unchanged");
  section(
    "Elements sourced to changed files, to read (changed, then unplaced)",
    toRead.map((l) => `${ansis.yellow("?")} ${l.id} [${l.reading}] ${l.files.join(", ")}${l.symbols?.length ? ` (${l.symbols.join(", ")})` : ""}`)
  );
  if (toRead.length > 0) lines.push("", ansis.dim(ON_CHANGED_FILES_NOTE));
  section(
    "Changed files no element references (new, then unplaced, then changed)",
    (report.unreferencedChangedFiles ?? []).map(
      (l) => `${ansis.yellow("?")} ${l.file} [${l.reading}${l.lines !== undefined ? `, ${l.lines} line(s)` : ""}]`
    )
  );
  if (report.unreferencedChangedFiles?.length) lines.push("", ansis.dim(UNREFERENCED_CHANGED_FILES_NOTE));
  section(
    "Test cases no sketch names, in the files the range changed",
    (report.testsWithoutSketch ?? []).map(
      (f) =>
        `${ansis.yellow("?")} ${testFileText(f)}` +
        [...f.new.map((name) => `new: ${name}`), ...f.older.map((name) => `older: ${name}`)].map((line) => ansis.dim(`\n      ${line}`)).join("")
    )
  );
  if (report.testsWithoutSketch?.length) lines.push("", ansis.dim(TESTS_WITHOUT_SKETCH_NOTE));

  if (report.descriptionOnly) {
    const d = report.descriptionOnly;
    section(
      "Description-only plan: what was checked",
      [
        `${d.counts.filesChanged} source file(s) changed in the range, ${d.counts.filesUnchanged} did not` +
          (d.rangeKnown ? "" : " (range not known: compared with the base)"),
        `${d.counts.symbolsFound} symbol(s) found in their files, ${d.counts.symbolsNotFound} not found`,
        ...(d.withoutSourceReference.length > 0 ? [`${d.withoutSourceReference.length} element(s) name no source file: nothing to check`] : []),
        ...d.attention.map((a) => ansis.yellow(a)),
      ]
    );
  }
  const sourceReferences = report.sourceReferences;
  if (sourceReferences && sourceReferences.missing.length > 0) {
    section(
      "Source references the plan lacks (its as-built match has them)",
      sourceReferences.missing.map(
        (g) =>
          `${g.builtByAgent ? ansis.dim("?") : ansis.cyan("→")} ${g.planned}` +
          `${g.built !== g.planned ? ` → ${g.built}` : ""}` +
          `${g.match === "probable" ? ansis.cyan(` [probable${g.matchReason ? `: ${g.matchReason}` : ""}]`) : ""}` +
          `${g.builtByAgent ? ansis.dim(" [not staged by extraction: copied when confirmed in --ids]") : ""}: ` +
          g.missing.map((l) => (l.symbol ? `${l.file}#${l.symbol}` : l.file)).join(", ")
      )
    );
    lines.push(
      ansis.dim(
        "  Copy them onto the plan before it lands: rerun with --adopt-source-references (exact matches; " +
          "add --ids <id,id> for probable matches and elements the agent staged that you confirmed in the code)."
      )
    );
  }
  if (sourceReferences?.stale?.length) {
    section(
      "Source locations the code does not confirm",
      sourceReferences.stale.map((l) => `${l.why.startsWith("not checked") ? ansis.dim("?") : ansis.red("✗")} ${l.planned}: ${l.location.file}${l.location.symbol ? `#${l.location.symbol}` : ""} (${l.why})`)
    );
    // dr update writes into the active changeset, which after an extraction is the as-built one.
    const plan = sourceReferences.stale[0].call.arguments.changeset;
    lines.push(
      ansis.dim(
        "  Read where each element's code is now. To add its new place: " +
          (plan ? `dr changeset activate ${plan}, then ` : "") +
          "dr update <id> --add-source-location <file[:symbol]>" +
          (plan ? "" : " (it writes into the active changeset, else the model)") +
          ". Removing a dead one is model_update removeSourceLocation on the dr MCP server."
      )
    );
  }
  if (sourceReferences?.unreferenced?.length) {
    section(
      "Planned adds with no source reference and no as-built match to copy one from",
      sourceReferences.unreferenced.map((u) => `${ansis.dim("?")} ${u.planned} (${u.result})`)
    );
    lines.push(
      ansis.dim(
        "  For each one the build has code for, set sourceFile and sourceSymbol on the plan (sourceProvenance manual) before it lands."
      )
    );
  }

  section(
    "Notes",
    report.notes.map((n) => ansis.dim(n))
  );
  return lines.join("\n");
}
