/**
 * codebase_verify beyond the API layer (#1082): the model's tables, infrastructure and test cases
 * against what extraction makes of the code, per layer, in the API check's buckets.
 *
 * The code side is extraction itself, read-only: the cards and Tier-0 decisions of the layer's CBM
 * labels (cards/extract.ts) planned against the model (extraction-plan.ts planElements), so verify
 * and codebase_extract agree on what is the same element (source location, merged infrastructure
 * names, ids). Per layer:
 *
 *   matched        a model element of a checked type that a symbol matches
 *   in_graph_only  a symbol extraction would add as a new element of a checked type
 *   in_model_only  an element of a checked type, sourced to a location of the kind that type's
 *                  code comes from (a `.sql` file for a collection; a compose or Kubernetes
 *                  manifest and its `Kind/name` symbol for a node or service), that extraction
 *                  could produce, and that no symbol matches
 *   suggested_to_check
 *                  a symbol a Tier 0 rule or the node mapping suggests is an element of a checked
 *                  type, with no model element paired: a suggestion, never a decision, so never
 *                  a gap or drift (#1579). in_graph_only holds only what a kept project rule decided
 *   not_indexed    the same, when the analyzer didn't index its file or parsed it only in part
 *                  and the file still names it: a parse gap, not drift (check_index_coverage)
 *   ignored        in the code only or in the model only, but a rule in .dr-verify-ignore.yaml
 *                  covers it
 *
 * The testing layer also compares the `tests` relationships of the test cases that matched, and
 * reads the it() / test() cases of JavaScript and TypeScript test files (extraction's TestCase
 * cards). System software sourced to a dependency manifest is compared with what the manifest
 * lists, from the model's side only (extraction makes no element from a manifest).
 *
 * Elements that can't be checked (no source file, a location of another kind, a type extraction
 * doesn't produce there) are listed under `not_checked`, grouped by why, with what would make each
 * group checkable. Each layer's report leads with its status (verify-status.ts): in step, partial,
 * drifted or not checked; a layer with anything left uncompared is never in step. Recorded "not an element" and "not a
 * relationship" decisions (codebase_extract's decisions.json) hold here too: a symbol decided not
 * to be an element is not in the code only, nor is a relationship decided not to be one. So do the
 * project's kept rules (documentation-robotics/extraction-rules.yaml, #1414), applied as
 * codebase_extract applies them: what a rule says is not an element is listed under `ignored` with
 * the rule, and a symbol a rule held for Tier 0 is the rule's when its add would not validate.
 */
import { changesetsOfUnstagedDecisions, readDecisionsText } from "../core/extraction-decisions.js";
import * as path from "node:path";
import type { ChangesetGraph, GraphElement } from "../core/changeset-graph.js";
import type { ExtractionCoverage } from "../core/extraction-observability.js";
import { SOURCE_EXT, VENDOR_EXCLUDE } from "./cards/build.js";
import { CodeMatcher, elementLocations, renamedTitleCandidates, testTitleMatches } from "../core/code-matcher.js";
import { collectExtraction, type ExtractionConfig, type ExtractionGraph } from "./cards/extract.js";
import { TEST_PATH } from "./cards/routes.js";
import { TEST_CASE_LABEL } from "./cards/test-cases.js";
import type { CardGraph } from "./cards/types.js";
import { acceptedGapView, findAcceptedGap } from "../core/accepted-gaps.js";
import { DEPENDENCY_MANIFEST_FILE, INFERRED_TEST_CALL_EDGE, INFERRED_TEST_EDGE, decisionKey, extractedElementId, manifestLists, ownerTypeResolver, planElements, planRelationships, sourceSymbolOf, type ElementPlan } from "./extraction-plan.js";

export { manifestLists };
import { suggestionFor, suggestionOf } from "./suggestion.js";
import { applyProjectRules, isProjectRule, projectRuleName, relationshipRuleFor, type CompiledRule } from "./project-rules.js";
import type { LayerVerifyEntry, LayerVerifyRelationship, LayerVerifyReport, VerifyRejections, VerifyRules } from "./types.js";
import { IgnoreFileLoader, type IgnoreRule } from "./verify-ignore.js";
import { groupNotChecked, layerStatus, REJECTED_LINK_REASON, REJECTED_REASON, RULE_LINK_REASON, RULE_REASON, type LayerNouns, type NotCheckedElement } from "./verify-status.js";

/** A model element's source location. */
interface Location {
  file: string;
  symbol?: string;
}

/** A compose or Kubernetes object's symbol: its kind and name (`Service/db`, `Deployment/web`). */
const KIND_SYMBOL = /^[A-Z][A-Za-z0-9]*\/[^/]+$/;
/** A compose file or Kubernetes manifest location, with the object's `Kind/name` symbol. */
const manifest = (l: Location) => /\.ya?ml$/i.test(l.file) && !!l.symbol && KIND_SYMBOL.test(l.symbol);
const sqlFile = (l: Location) => /\.sql$/i.test(l.file);
const helmChart = (l: Location) => /(^|\/)Chart\.ya?ml$/i.test(l.file);

/** What each layer's check compares, and where its code comes from. */
export interface LayerCheck {
  /** Element types (in the layer) the check covers. */
  types: string[];
  /** CBM labels whose symbols extraction decides into those types. */
  labels: string[];
  /**
   * Per type, the source locations its code is declared in: an element sourced only elsewhere (a
   * hand-modelled artifact sourced to a CI workflow, say) isn't checked. A type missing here has no
   * file in the code (system software, an image) and is never in the model only.
   */
  sources: Readonly<Record<string, (l: Location) => boolean>>;
  /** What the check compares, for the report. */
  checks: string;
  /** How the check names what it compares, for the layer's status. */
  nouns: LayerNouns;
  /**
   * Per type, why an element sourced only to files the check doesn't read can't be compared, and
   * what would make it checkable; `*` for the types not listed.
   */
  outOfScope: Readonly<Record<string, { reason: string; to_check: string }>>;
  /**
   * Replaces {@link NO_SOURCE} for an element with no source reference, when what would make it
   * checkable is more specific than "set a source reference" (the data-store check reads one kind of file).
   */
  noSource?: { reason: string; to_check: string };
}

/** The CREATE TABLE statements the data-store check read: how many, and in which .sql files (the first few). */
function tablesReadNote(planned: Planned | null): string {
  const files = new Map<string, number>();
  for (const s of planned?.extraction.symbols ?? []) {
    if (s.card.label !== "Table" || !s.card.file_path) continue;
    files.set(s.card.file_path, (files.get(s.card.file_path) ?? 0) + 1);
  }
  if (files.size === 0) return "This run read no CREATE TABLE statement in any .sql file of the indexed code";
  const tables = [...files.values()].reduce((a, b) => a + b, 0);
  const shown = [...files.keys()].sort().slice(0, 5);
  return `This run read ${tables} CREATE TABLE statement(s) in ${files.size} .sql file(s): ${shown.join(", ")}${files.size > shown.length ? ` and ${files.size - shown.length} more` : ""}`;
}

/** Why an element with no source reference can't be checked, and what would make it checkable. */
const NO_SOURCE = {
  reason: "no source reference: nothing ties it to a file to find it in",
  to_check: "set the element's source file and symbol",
};

const dependencyManifest = (l: Location) => DEPENDENCY_MANIFEST_FILE.test(l.file);

export const LAYER_CHECKS: Readonly<Record<string, LayerCheck>> = Object.freeze({
  "data-store": {
    types: ["collection"],
    labels: ["Table"],
    sources: { collection: sqlFile },
    checks: "SQL tables the analyzer found (CBM Table nodes) against the model's data-store collections",
    nouns: { model: "data-store collections", code: "SQL tables", reads: "SQL tables only: CREATE TABLE statements in .sql files" },
    outOfScope: {
      "*": {
        reason:
          "sourced to a file that is not a SQL schema, so it can't be compared (not drift): no CREATE TABLE for it in the .sql files read, and this check reads CREATE TABLE statements in .sql files only, " +
          "so a table defined another way (SQLAlchemy or other ORM models, Alembic or other migrations) or a store that is not SQL (a key-value store, files, a document database) can't be compared",
        to_check:
          "it becomes checkable when its collection is sourced to the .sql file whose CREATE TABLE creates its table, with the table's name as the symbol; " +
          "a collection defined in ORM models or migrations has no such file, so check it by reading its definition, which is not drift",
      },
    },
    noSource: {
      reason:
        "no source reference, so no CREATE TABLE in the .sql files read can be paired with it: this check reads CREATE TABLE statements in .sql files only",
      to_check:
        "source the collection to the .sql file whose CREATE TABLE creates its table, with the table's name as the symbol; a collection defined in ORM models or migrations has no such file, so check it by reading its definition, which is not drift",
    },
  },
  technology: {
    types: ["node", "technologyservice", "artifact", "systemsoftware"],
    labels: ["Resource", "Image", "Chart", "Process"],
    sources: {
      node: manifest,
      technologyservice: manifest,
      // A Kubernetes Secret or a Helm chart; an image has no file.
      artifact: (l) => (manifest(l) && l.symbol!.startsWith("Secret/")) || helmChart(l),
    },
    checks:
      "compose services, Kubernetes objects (a Secret as a configuration artifact), container images, Helm charts and launched programs (CBM Resource, Image, Chart and Process nodes) against the model's technology nodes, services, artifacts and system software; and system software sourced to a dependency manifest (package.json, requirements.txt, go.mod, ...) against what that manifest lists",
    nouns: {
      model: "technology nodes, services, artifacts and system software",
      code: "infrastructure objects, images and launched programs",
      reads: "compose files, Kubernetes manifests, Helm charts, image references and the programs the code launches",
    },
    outOfScope: {
      systemsoftware: {
        reason:
          "system software sourced to a file that is not a dependency manifest: it is compared only with the programs the code launches, and none is it",
        to_check: "source it to the manifest that declares it, with the dependency as the symbol (package.json and dependencies.<name>)",
      },
      artifact: {
        reason: "an artifact sourced to a file that is not a Kubernetes Secret manifest or a Helm chart: it is compared only with the images the code names, and none is it",
        to_check: "source a chart to its Chart.yaml and a Secret to its manifest with Secret/<name> as the symbol",
      },
      "*": {
        reason: "sourced to a file that is not a compose file or a Kubernetes manifest with a Kind/name symbol",
        to_check: "source it to the compose file or manifest that declares it, with its kind and name as the symbol (Service/db, Deployment/web)",
      },
    },
  },
  testing: {
    types: ["testcasesketch"],
    // TestCase is extraction's own label for a JavaScript or TypeScript it() / test() call, read
    // from the test file's text (cards/test-cases.ts): without it no JS/TS test case is compared.
    labels: ["Function", "Method", TEST_CASE_LABEL],
    sources: { testcasesketch: (l) => TEST_PATH.test(l.file) },
    checks:
      "test cases the analyzer found in test files (annotated or runner-named test functions and methods, and the it() / test() calls of JavaScript and TypeScript test files) against the model's test case sketches, and their tests relationships",
    nouns: {
      model: "test case sketches",
      code: "test cases",
      reads: "test files by their path (tests/, *.test.ts, *.spec.ts, test_*.py, *_test.go, *Test.java): test functions and methods, and it() / test() calls",
    },
    outOfScope: {
      "*": {
        reason: "sourced to a file that is not a test file by its path (tests/, *.test.ts, *.spec.ts, test_*.py, *_test.go, *Test.java)",
        to_check: "source it to the test file that holds the case, with the case's title (suite > case) or function as the symbol",
      },
    },
  },
});

export interface LayerVerifyInput {
  graph: CardGraph;
  config: ExtractionConfig;
  analyzer: string;
  sourceRoot: string;
  /** The model as verify sees it (the active changeset's view, or the base). */
  model: ChangesetGraph;
  layers: string[];
  /** What extraction can produce, for which model elements and relationships can be checked. */
  coverage: ExtractionCoverage | null;
  /** The files among these the analyzer didn't (fully) index, with why. */
  notIndexed: (files: string[]) => Promise<Map<string, string>>;
  fileExists: (file: string) => boolean;
  /** A file's text, or null when it can't be read. */
  fileText?: (file: string) => string | null;
  /** Catalog check by triple id. */
  hasTriple: (id: string) => boolean;
  /** Symbols recorded as not elements, by `decisionKey` (codebase_extract's decisions). */
  notElements?: ReadonlySet<string>;
  /** Relationships recorded as not relationships, as `source::predicate::target`. */
  notRelationships?: ReadonlySet<string>;
  /**
   * .dr-verify-ignore.yaml's rules: `graph_only` rules cover what is in the code only (by element
   * id, or `handler` as a glob over the symbol), `model_only` rules what is in the model only.
   */
  ignoreRules?: IgnoreRule[];
  /** The project's kept extraction rules (documentation-robotics/extraction-rules.yaml), applied as codebase_extract applies them. */
  rules?: readonly CompiledRule[];
}

interface Planned {
  /** The extraction as the analyzer and Tier 0 gave it, before the project's rules. */
  extraction: ExtractionGraph;
  plan: ElementPlan;
  /** Symbols (by qualified name) a project rule says are not elements, with the rule's name and reason. */
  ruled: Map<string, { rule: string; reason: string }>;
  /** Adds (by id) a none rule matched and left to Tier 0, which can stage them, with the rule's name (#1424). */
}

/** The layers checked, and those whose check failed (with why). */
export interface LayerVerifyResult {
  reports: LayerVerifyReport[];
  notVerified: Array<{ layer: string; reason: string }>;
}

/**
 * The "not an element" and "not a relationship" decisions codebase_extract records
 * (this worktree's `decisions.json`, see core/extraction-decisions.ts), as the keys layer verify
 * filters by. None when the file is missing or unreadable. With the project's changesets, a
 * decision inferred from an unstage (`how: "unstaged"`) holds only as codebase_extract keeps it:
 * while its changeset is staged, and for a relationship also once that changeset landed. Others
 * are left out here (codebase_extract drops them from the file on its next run).
 *
 * The result also says where the decisions live, whether the file was found, and why it could not
 * be read when it could not: the file is this worktree's own, outside the tree git tracks, so two clones
 * of one commit can hold different decisions, and a verdict that depends on them has to say which it used.
 */
export interface RecordedDecisions {
  notElements: Set<string>;
  notRelationships: Set<string>;
  /** The decisions file, relative to the project root. */
  file: string;
  /** Whether the file exists in this worktree. */
  found: boolean;
  /** Set when the file exists and could not be read or parsed: no decision was applied. */
  error?: string;
}

type ChangesetStatuses = ReadonlyArray<{ id: string; status: string }>;

export async function readRecordedDecisions(
  projectRoot: string,
  changesets?: ChangesetStatuses | ((named: ReadonlySet<string>) => Promise<ChangesetStatuses>)
): Promise<RecordedDecisions> {
  // This worktree's file (core/extraction-decisions.ts), or the checkout's own outside git
  let file = path.join(".dr", "analyzers", "extract", "decisions.json");
  let text: string;
  try {
    const read = await readDecisionsText(projectRoot);
    // Relative to the project root when the file is inside it, else the worktree's git-dir path
    const relative = path.relative(projectRoot, read.file);
    file = relative.startsWith("..") ? read.file : relative;
    if (read.text === null) throw Object.assign(new Error("no decisions file"), { code: "ENOENT" });
    text = read.text;
  } catch (error) {
    // No file: nothing was recorded yet. Anything else is a read error, and is said.
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return {
      notElements: new Set(),
      notRelationships: new Set(),
      file,
      found: false,
      ...(missing ? {} : { error: `could not read ${file}: ${error instanceof Error ? error.message : String(error)}` }),
    };
  }
  let stored: { notElements?: unknown; notRelationships?: unknown } | null;
  try {
    stored = JSON.parse(text);
  } catch (error) {
    return {
      notElements: new Set(),
      notRelationships: new Set(),
      file,
      found: true,
      error: `${file} is not valid JSON, so no recorded rejection was applied: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  // Asked after the file is read, so the statuses are of the changesets the decisions applied here name.
  const statuses = typeof changesets === "function" ? await changesets(changesetsOfUnstagedDecisions(stored)) : changesets;
  const staged = new Set((statuses ?? []).filter((c) => c.status === "staged").map((c) => c.id));
  const landed = new Set((statuses ?? []).filter((c) => c.status === "committed" || c.status === "recorded").map((c) => c.id));
  const keys = (o: unknown, holds: (changesetId: string | undefined) => boolean) =>
    new Set(
      o && typeof o === "object"
        ? Object.entries(o as Record<string, { how?: string; changesetId?: string } | null>)
            .filter(([, d]) => !statuses || d?.how !== "unstaged" || holds(d.changesetId))
            .map(([key]) => key)
        : []
    );
  return {
    notElements: keys(stored?.notElements, (id) => !!id && staged.has(id)),
    notRelationships: keys(stored?.notRelationships, (id) => !!id && (staged.has(id) || landed.has(id))),
    file,
    found: true,
  };
}

/**
 * What a verification says about the recorded rejections it used: the file, how many decisions it
 * read, how many entries each layer left out because of one (listed under that layer's `ignored`),
 * and the read error when there was one.
 */
export function rejectionsApplied(recorded: RecordedDecisions, layers: LayerVerifyReport[]): VerifyRejections {
  const applied: Record<string, number> = {};
  for (const layer of layers) applied[layer.layer] = ignoredBecause(layer, REJECTED_REASON, REJECTED_LINK_REASON);
  const total = Object.values(applied).reduce((n, c) => n + c, 0);
  const counts = { elements: recorded.notElements.size, relationships: recorded.notRelationships.size };
  // `file` names it: the note says only why another checkout may differ (#2673).
  const local = "The file is this worktree's own, not in git: another checkout may report differently.";
  return {
    file: recorded.file,
    found: recorded.found,
    recorded: counts,
    applied,
    ...(recorded.error ? { error: recorded.error } : {}),
    note: recorded.error
      ? `No recorded rejection was applied: ${recorded.error}. Entries someone rejected may be listed as in the code only.`
      : !recorded.found
        ? `This worktree has no recorded rejections, so nothing was left out because of one. ${local}`
        : `${counts.elements + counts.relationships} recorded rejection(s) were read and ${total} kept an entry out of "in the code only" (each is under its layer's ignored bucket, a link under relationships.ignored). ${local}`,
  };
}

/**
 * What a verification says about the project's kept rules it applied: the file, how many rules it
 * read, how many entries each layer left out because of one (under that layer's `ignored`, the API
 * layer's routes included), and why none was applied when the file could not be used.
 */
export function rulesApplied(read: number, layers: LayerVerifyReport[], error?: string): VerifyRules {
  const applied: Record<string, number> = {};
  for (const layer of layers) applied[layer.layer] = ignoredBecause(layer, RULE_REASON, RULE_LINK_REASON);
  const total = Object.values(applied).reduce((n, c) => n + c, 0);
  const file = path.join("documentation-robotics", "extraction-rules.yaml");
  return {
    file,
    read,
    applied,
    ...(error ? { error } : {}),
    note: error
      ? `No kept rule was applied: ${error}. Entries a rule says are not elements may be listed as in the code only.`
      : read
        ? `${read} kept rule(s) were applied as codebase_extract applies them, and ${total} kept an entry out of "in the code only" (each is under its layer's ignored bucket, a link under relationships.ignored, with the rule).`
        : "The project keeps no extraction rules, so none was applied.",
  };
}

/** How many entries and links a layer left out for one reason: an element's and a link's reason begin differently. */
function ignoredBecause(layer: LayerVerifyReport, element: string, link: string): number {
  const because = (list: ReadonlyArray<{ reason?: string }> | undefined, reason: string) => (list ?? []).filter((e) => e.reason?.startsWith(reason)).length;
  return because(layer.buckets.ignored, element) + because(layer.relationships?.ignored, link);
}

/**
 * Whether a file's text names a symbol's last segment (`Deployment/web` names `web`); true when
 * the text can't be read, so an unreadable file never turns a parse gap into drift.
 */
function names(text: string | null | undefined, symbol: string): boolean {
  if (text === null || text === undefined) return true;
  const last = symbol.split(/[./]/).filter(Boolean).pop() ?? symbol;
  const escaped = last.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w$-])${escaped}($|[^\\w$-])`).test(text);
}

/**
 * Why a test case sketch the check could not pair with a case is still not drift: its file is there
 * and names its title (the last segment of `suite > case`) or class, or it names only a file. Null
 * when the file no longer names it: that is drift.
 */
function testSketchStillThere(files: string[], symbol: string | undefined, input: LayerVerifyInput, matched: ReadonlyMap<string, LayerVerifyEntry>): Omit<NotCheckedElement, "id"> | null {
  if (!files.some((f) => input.fileExists(f))) return null;
  if (!symbol) {
    return {
      reason: "a test case sketch that names only a file: the check pairs cases by title or function, and the file is there",
      to_check: "give the sketch the case's title (suite > case) or function as its source symbol, then check that the case is still there",
    };
  }
  const title = (symbol.split(/\s*>\s*/).filter(Boolean).pop() ?? symbol).trim();
  // Another sketch that already pairs the case: the check pairs a case with one sketch, so this one is a duplicate of it (#2098).
  // Its name is the last segment of `suite > case`. A dot splits only a symbol that is one code name (`OwnerTests.testShowOwner`):
  // split in a title, "reads > a.yaml" and "reads > b.yaml" would read as one case, and a deleted test as the other's duplicate.
  const tail = (t: string) => {
    const parts = /[\s>]/.test(t.trim()) ? t.split(/\s*>\s*/) : t.split(".");
    return (parts.filter(Boolean).pop() ?? t).trim();
  };
  for (const [id, other] of matched) {
    if (!other.symbol || !other.files.some((f) => files.includes(f))) continue;
    const reads = (a: string, b: string) => ["same", "trailing"].includes(testTitleMatches(a, b) ?? "");
    // `Class.method` beside the method's own name, which may hold spaces (a Kotlin backtick name).
    if (reads(symbol, other.symbol) || reads(other.symbol, symbol) || symbol.endsWith(`.${other.symbol}`) || tail(symbol) === tail(other.symbol)) {
      return {
        reason: "another sketch already pairs this case: the check pairs a case with one sketch, so this one, which names the same case, is left unpaired",
        to_check: "keep one of the two sketches for the case (duplicate_of, printed as \"duplicate of\", names the other), or give this one a title of its own if it covers a different test",
        duplicate_of: id,
      };
    }
  }
  for (const f of files) {
    const text = input.fileText?.(f);
    if (text === null || text === undefined) continue;
    if (text.includes(title)) {
      return {
        reason: "a test case sketch whose title or class the file still names, that the check could not pair with a case it read (a title under another suite, a test class)",
        to_check: "nothing to change in the model unless the test is gone: check that the case or class is still in the file",
      };
    }
  }
  return null;
}

/**
 * A test sketch in the model only whose title its file no longer has, beside a test in that file no
 * element names: the one matcher's rename candidates (renamedTitleCandidates), as codebase_extract's
 * candidate delete gives them in renamedTo (#2057). Evidence on the entry, so the agent updates the
 * sketch's source symbol rather than deletes it; the ready model_delete leaves such a sketch out.
 */
function renamedSketches(inModel: LayerVerifyEntry[], live: GraphElement[], extraction: ExtractionGraph): void {
  const titles = extraction.testCaseTitles ?? {};
  const sketches = inModel.filter((e) => e.type === "testing.testcasesketch" && e.symbol && e.files.length === 1 && titles[e.files[0]]?.length);
  if (!sketches.length) return;
  const matcher = new CodeMatcher(live, { attributeRoutes: "none" });
  const missingIn = new Map<string, number>();
  for (const e of sketches) missingIn.set(e.files[0], (missingIn.get(e.files[0]) ?? 0) + 1);
  for (const e of sketches) {
    const file = e.files[0];
    const unpaired = titles[file].filter((t) => !matcher.bySymbol(file, t).length);
    const found = renamedTitleCandidates(e.symbol!, unpaired, { onlyMissing: missingIn.get(file) === 1 });
    if (!found.length) continue;
    e.renamed_to = found.map((c) => ({ file, symbol: c.title, why: c.why }));
    e.reason = `the code has no symbol this element names; ${found.map((c) => `"${c.title}"`).join(", ")} in ${file}, which no element names, may be it renamed (renamed_to): if so, update its source symbol rather than delete it`;
  }
}

/** An element's source locations, as the one matcher reads them (core/code-matcher.ts). */
function locationsOf(e: GraphElement): Location[] {
  return elementLocations(e).map(({ file, symbol }) => ({ file, ...(symbol ? { symbol } : {}) }));
}

/** The graph with each Cypher query's rows read once, however often extraction asks. */
function sharedQueries(graph: CardGraph): CardGraph {
  const rows = new Map<string, Promise<unknown[][]>>();
  return {
    project: graph.project,
    search: (label, filePattern, fields) => graph.search(label, filePattern, fields),
    snippet: (qn) => graph.snippet(qn),
    rows: (cypher) => {
      let hit = rows.get(cypher);
      if (!hit) {
        hit = graph.rows(cypher);
        // A failed query is asked again, not remembered.
        hit.catch(() => rows.delete(cypher));
        rows.set(cypher, hit);
      }
      return hit;
    },
  };
}

/** Verify each requested layer that has a check, in the order asked. */
export async function verifyLayers(input: LayerVerifyInput): Promise<LayerVerifyResult> {
  const layers = input.layers.filter((l) => LAYER_CHECKS[l]);
  const notVerified: LayerVerifyResult["notVerified"] = [];
  if (!layers.length) return { reports: [], notVerified };
  // A layer whose check fails is reported as not verified; the other layers' results stand.
  const failed = new Map<string, string>();
  const attempt = async <T>(forLayers: string[], run: () => Promise<T>): Promise<T | null> => {
    try {
      return await run();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      for (const l of forLayers) if (!failed.has(l)) failed.set(l, reason);
      return null;
    }
  };
  // The two extractions read the same edge, fact and doc indexes: query the graph for them once.
  input = { ...input, graph: sharedQueries(input.graph) };
  const live = [...input.model.elements.values()].filter((e) => e.status !== "deleted");
  const plan = async (extraction: ExtractionGraph): Promise<Planned> => {
    const rules = input.rules ?? [];
    const applied = rules.length ? applyProjectRules(extraction, rules, { ownerTypeOf: ownerTypeResolver(input.model, extraction.project) }) : null;
    // Verify only compares, and only the agent's decisions (a kept project rule) are planned as decisions:
    // what Tier 0 and the node mapping suggest is evidence for the agent to check, listed with its source (#1579).
    const planned = planElements(applied?.extraction ?? extraction, input.model, {
      fileExists: input.fileExists,
      ...(input.notElements ? { notElements: input.notElements } : {}),
    });
    const ruled = new Map<string, { rule: string; reason: string }>();
    if (applied) {
      const reasonOf = new Map(rules.map((r) => [r.rule.name, r.rule.reason] as const));
      for (const s of applied.extraction.symbols) {
        if (s.tier0?.kind !== "reject" || !isProjectRule(s.tier0.rule)) continue;
        const rule = projectRuleName(s.tier0.rule);
        ruled.set(s.qualifiedName, { rule, reason: reasonOf.get(rule) ?? "" });
      }
    }
    return { extraction, plan: planned, ruled };
  };

  // Infrastructure: one extraction over the requested layers' labels, the whole project.
  const infraLayers = layers.filter((l) => l !== "testing");
  const infraLabels = [...new Set(infraLayers.flatMap((l) => LAYER_CHECKS[l].labels))];
  const infra = infraLabels.length
    ? await attempt(infraLayers, async () =>
        await plan(await collectExtraction(input.graph, input.config, input.analyzer, { sourceRoot: input.sourceRoot, labels: infraLabels }))
      )
    : null;

  // Test cases: functions and methods in test files only (the graph's, and those the model names).
  const tests = layers.includes("testing") ? await attempt(["testing"], () => planTests(input, live, plan)) : null;

  const reports: LayerVerifyReport[] = [];
  for (const layer of layers) {
    if (failed.has(layer)) continue;
    const report = await attempt([layer], () => verifyLayer(layer, layer === "testing" ? tests : infra, live, input));
    if (report) reports.push(report);
  }
  for (const layer of layers) if (failed.has(layer)) notVerified.push({ layer, reason: failed.get(layer)! });
  return { reports, notVerified };
}

/** The test cases' extraction and plan, or null when no test file is in the graph or the model. */
async function planTests(input: LayerVerifyInput, live: GraphElement[], plan: (extraction: ExtractionGraph) => Promise<Planned>): Promise<Planned | null> {
  const files = new Set<string>();
  for (const [file] of await input.graph.rows("MATCH (f:File) RETURN f.file_path")) {
    if (typeof file === "string" && TEST_PATH.test(file) && SOURCE_EXT.test(file) && !VENDOR_EXCLUDE.test(file)) files.add(file);
  }
  for (const e of live) {
    if (e.layer !== "testing") continue;
    for (const l of locationsOf(e)) if (TEST_PATH.test(l.file) && SOURCE_EXT.test(l.file)) files.add(l.file);
  }
  if (!files.size) return null;
  // Routes too, so a test that calls a served route by its URL (MockMvc, supertest) gets the
  // HTTP_CALLS edge extraction derives; a route's own card drops out of the file scope.
  const labels = [...LAYER_CHECKS.testing.labels, "Route"];
  return plan(await collectExtraction(input.graph, input.config, input.analyzer, { sourceRoot: input.sourceRoot, labels, files }));
}

async function verifyLayer(
  layer: string,
  planned: Planned | null,
  live: GraphElement[],
  input: LayerVerifyInput
): Promise<LayerVerifyReport> {
  const check = LAYER_CHECKS[layer];
  const checked = (layerOf: string, type: string) => layerOf === layer && check.types.includes(type);
  const matched = new Map<string, LayerVerifyEntry>();
  const inCode = new Map<string, LayerVerifyEntry>();

  if (planned) {
    const adds = new Map(planned.plan.adds.map((a) => [a.id, a]));
    for (const s of planned.extraction.symbols) {
      const id = planned.plan.elementOf.get(s.qualifiedName);
      if (!id) continue;
      const add = adds.get(id);
      const element = add ? undefined : input.model.getElement(id);
      const layerOf = add?.layer ?? element?.layer;
      const typeOf = add?.type ?? element?.type;
      if (!layerOf || !typeOf || !checked(layerOf, typeOf)) continue;
      const target = add ? inCode : matched;
      let entry = target.get(id);
      if (!entry) {
        entry = { id, type: `${layerOf}.${typeOf}`, name: add?.name ?? element?.name ?? s.card.name, files: [], symbol: s.card.name };
        const t = s.tier0;
        if (element && t?.kind === "decide" && `${t.layer}.${t.type}` !== entry.type) entry.code_type = `${t.layer}.${t.type}`;
        // A type a rule suggests that differs from the model's is evidence, with the suggestion and its source: the agent reads the code and decides.
        const suggestion = suggestionOf(t);
        if (suggestion && entry.code_type) {
          entry.suggested_by = suggestion.rule;
          entry.suggestion = { as: suggestion.as, rule: suggestion.rule, source: suggestion.source, confidence: suggestion.confidence };
        }
        target.set(id, entry);
      }
      const file = s.card.file_path;
      if (file && !entry.files.includes(file)) entry.files.push(file);
    }
  }

  // Symbols a recorded rejection, or a kept rule, keeps out of "in the code only": listed under
  // ignored with why, as the API layer lists its rejected routes, so neither changes a status unseen.
  const rejected: LayerVerifyEntry[] = [];
  if (planned && (input.notElements?.size || planned.ruled.size)) {
    const seen = new Set<string>();
    for (const s of planned.extraction.symbols) {
      const t = s.tier0;
      if (t?.kind !== "decide" || !checked(t.layer, t.type) || planned.plan.elementOf.has(s.qualifiedName)) continue;
      const symbol = sourceSymbolOf(s);
      const key = decisionKey(s.card.file_path, symbol);
      const ruled = planned.ruled.get(s.qualifiedName);
      const recorded = !!input.notElements?.has(key);
      if ((!recorded && !ruled) || seen.has(key)) continue;
      seen.add(key);
      rejected.push({
        id: key,
        type: `${t.layer}.${t.type}`,
        name: s.card.name,
        files: s.card.file_path ? [s.card.file_path] : [],
        symbol,
        reason: recorded ? REJECTED_REASON : `${RULE_REASON} (${ruled!.rule}${ruled!.reason ? `: ${ruled!.reason}` : ""})`,
      });
    }
  }

  // Symbols a Tier 0 rule or the node mapping suggests are elements of a checked type, with no model element
  // paired: a suggestion is not the agent's decision, so these are evidence to check, never a gap or drift (#1579).
  const suggested = new Map<string, LayerVerifyEntry>();
  if (planned) {
    for (const s of planned.extraction.symbols) {
      // A rule's or the node mapping's type, or, for a symbol none covers, its label's default type (low confidence, #1581).
      const suggestion = s.tier0 ? (s.tier0.kind === "decide" ? suggestionOf(s.tier0) : null) : suggestionFor(s);
      if (!suggestion || suggestion.as === "none" || suggestion.as === "narrow" || planned.plan.elementOf.has(s.qualifiedName)) continue;
      const cut = suggestion.as.indexOf(".");
      const [suggestedLayer, suggestedType] = [suggestion.as.slice(0, cut), suggestion.as.slice(cut + 1)];
      if (!checked(suggestedLayer, suggestedType)) continue;
      const symbol = sourceSymbolOf(s);
      // Recorded as not an element, or kept out by a rule: listed under ignored with why, not here.
      if (input.notElements?.has(decisionKey(s.card.file_path, symbol)) || planned.ruled.has(s.qualifiedName)) continue;
      const id = extractedElementId(suggestedLayer, suggestedType, symbol);
      let entry = suggested.get(id);
      if (!entry) {
        entry = {
          id,
          type: suggestion.as,
          name: s.card.name,
          files: [],
          symbol: s.card.name,
          suggested_by: suggestion.rule,
          suggestion: { as: suggestion.as, rule: suggestion.rule, source: suggestion.source, confidence: suggestion.confidence },
          reason:
            suggestion.source === "label-default"
              ? `${s.card.label} defaults to ${suggestion.as} in the node mapping (${suggestion.rule}, low confidence: a default for every ${s.card.label}, not a reading of this one) and the model has no element for it. A suggestion, not a decision: read the code, then model it or record it as not an element.`
              : `${suggestion.rule} suggests it is a ${suggestion.as} (${suggestion.confidence} confidence) and the model has no element for it. A suggestion, not a decision: read the code, then model it or record it as not an element.`,
        };
        suggested.set(id, entry);
      }
      const file = s.card.file_path;
      if (file && !entry.files.includes(file)) entry.files.push(file);
    }
  }

  // The model's elements of the checked types that no symbol matched: each ends in the model only
  // (drift), not indexed, or not checked with why. None is only counted.
  const candidates: Array<{ e: GraphElement; files: string[]; symbol?: string }> = [];
  const uncompared: NotCheckedElement[] = [];
  const inModel: LayerVerifyEntry[] = [];
  let notChecked = 0;
  let withoutSource = 0;
  // JavaScript and TypeScript test files extraction read for their it() / test() calls: a case
  // sourced to one of them is compared here, whatever the plan-side coverage says of such cases.
  const testFilesRead = new Set(layer === "testing" ? (planned?.extraction.testFiles ?? []) : []);
  // What the data-store check read, said with each reason it can't check a collection (#2023); the
  // same words for every collection, so the not-checked groups stay whole.
  const readNote = layer === "data-store" ? tablesReadNote(planned) : "";
  const withRead = (why: { reason: string; to_check: string }) => (readNote ? { ...why, reason: `${why.reason}. ${readNote}` } : why);
  for (const e of live) {
    if (!checked(e.layer, e.type) || matched.has(e.id)) continue;
    const locations = locationsOf(e);
    if (!locations.length) {
      withoutSource++;
      uncompared.push({ id: e.id, ...withRead(check.noSource ?? NO_SOURCE) });
      continue;
    }
    // System software declared in a dependency manifest: the manifest lists it, or it doesn't.
    const declaredIn = layer === "technology" && e.type === "systemsoftware" ? locations.find(dependencyManifest) : undefined;
    if (declaredIn) {
      const entry: LayerVerifyEntry = { id: e.id, type: `${e.layer}.${e.type}`, name: e.name, files: [declaredIn.file], ...(declaredIn.symbol ? { symbol: declaredIn.symbol } : {}) };
      if (!input.fileExists(declaredIn.file)) {
        inModel.push({ ...entry, reason: "its source file is gone" });
        continue;
      }
      const listed = manifestLists(declaredIn.file, input.fileText?.(declaredIn.file), declaredIn.symbol);
      if (listed === true) matched.set(e.id, entry);
      else if (listed === false) inModel.push({ ...entry, reason: `${declaredIn.file} doesn't list it any more` });
      else {
        notChecked++;
        uncompared.push({
          id: e.id,
          reason: "sourced to a dependency manifest with no symbol naming the dependency, or one that can't be read",
          to_check: "give its source reference the dependency as the symbol (package.json and dependencies.<name>)",
        });
      }
      continue;
    }
    const accepts = check.sources[e.type];
    const inScope = accepts ? locations.filter(accepts) : [];
    const files = [...new Set(inScope.map((l) => l.file))];
    if (!files.length) {
      notChecked++;
      uncompared.push({ id: e.id, ...withRead(check.outOfScope[e.type] ?? check.outOfScope["*"]) });
      continue;
    }
    const readAsTests = files.some((f) => testFilesRead.has(f));
    // A JavaScript or TypeScript test file the check did not read for its cases says nothing about a sketch in it.
    if (layer === "testing" && !readAsTests && files.every((f) => /\.[cm]?[jt]sx?$/.test(f))) {
      notChecked++;
      uncompared.push({
        id: e.id,
        reason: "the check reads JavaScript and TypeScript test cases only from the test files the analyzer indexed, and it did not read this one",
        to_check: "read the test file for the case, then check the sketch against it",
      });
      continue;
    }
    const verdict = input.coverage && !readAsTests ? input.coverage.element(e) : null;
    if (verdict && !verdict.observable) {
      notChecked++;
      // The visibility table's row for the type says why, in its own words (#2415); the verdict's reason is the fallback.
      uncompared.push({ id: e.id, reason: input.coverage?.reasonFor(`${e.layer}.${e.type}`) ?? verdict.reason ?? "extraction can't produce an element of this type from its source file" });
      continue;
    }
    candidates.push({ e, files, symbol: inScope.find((l) => l.symbol)?.symbol });
  }
  const gaps = candidates.length ? await input.notIndexed([...new Set(candidates.flatMap((c) => c.files))]) : new Map<string, string>();
  const notIndexed: LayerVerifyEntry[] = [];
  for (const { e, files, symbol } of candidates) {
    const entry: LayerVerifyEntry = { id: e.id, type: `${e.layer}.${e.type}`, name: e.name, files, ...(symbol ? { symbol } : {}) };
    if (files.every((f) => !input.fileExists(f))) inModel.push({ ...entry, reason: "its source file is gone" });
    else if (files.every((f) => gaps.has(f) || !input.fileExists(f))) {
      // None of its files is fully in the graph, so the analyzer may not have seen it: a parse gap,
      // unless no file names it any more (a table dropped from a schema CBM parses only in part).
      const gone = !!symbol && files.every((f) => !names(input.fileText?.(f), symbol));
      if (gone) inModel.push({ ...entry, reason: "its source file doesn't name it any more" });
      else notIndexed.push({ ...entry, reason: gaps.get(files.find((f) => gaps.has(f))!)! });
    } else {
      // A test case sketch whose title, class or file the code still has, that the check's graph
      // cards just don't pair with it (an it() title under another suite, a test class, a sketch of
      // a whole file): drift would say the test is gone when it is there (#1645). Listed for the agent.
      const present = layer === "testing" ? testSketchStillThere(files, symbol, input, matched) : null;
      if (present) {
        notChecked++;
        uncompared.push({ id: e.id, ...present });
      } else inModel.push({ ...entry, reason: "the code has no symbol this element names" });
    }
  }

  if (layer === "testing" && planned) renamedSketches(inModel, live, planned.extraction);

  // What .dr-verify-ignore.yaml covers is neither a gap nor drift.
  const ignored: LayerVerifyEntry[] = [...rejected];
  const unlessIgnored = (entries: LayerVerifyEntry[], as: "route" | "element") =>
    entries.filter((entry) => {
      const reason = input.ignoreRules?.length ? IgnoreFileLoader.matches({ element_id: entry.id, handler: entry.symbol }, as, input.ignoreRules) : null;
      if (reason) ignored.push({ ...entry, reason });
      return !reason;
    });
  const inGraphOnly = unlessIgnored([...inCode.values()], "route");
  const inModelOnly = unlessIgnored(inModel, "element");
  const suggestedToCheck = unlessIgnored([...suggested.values()], "route");

  // The testing layer also compares the matched test cases' tests relationships.
  const rels = layer === "testing" && planned ? testsRelationships(planned, matched, input) : null;
  const notCheckedGroups = groupNotChecked(uncompared);
  const report: LayerVerifyReport = {
    layer,
    ...layerStatus(
      {
        matched: matched.size,
        inCodeOnly: inGraphOnly.length,
        inModelOnly: inModelOnly.length,
        notIndexed: notIndexed.length,
        notChecked: uncompared.length,
        ignoredInModel: inModel.length - inModelOnly.length,
        // The model's `tests` links the code graph can't confirm are not differences: they are for
        // the agent to check (#1413), listed under relationships.tests_to_check.
        suggestedToCheck: suggestedToCheck.length,
        ...(rels ? { relationshipDifferences: rels.in_graph_only.length, testsToCheck: rels.tests_to_check.length, inferredToCheck: rels.inferred_to_check?.length ?? 0, ignoredLinks: rels.ignored?.length ?? 0 } : {}),
      },
      check.nouns
    ),
    ...(notCheckedGroups.length ? { not_checked: notCheckedGroups } : {}),
    checks: check.checks,
    buckets: {
      matched: [...matched.values()],
      in_graph_only: inGraphOnly,
      in_model_only: inModelOnly,
      not_indexed: notIndexed,
      ...(ignored.length ? { ignored } : {}),
      ...(suggestedToCheck.length ? { suggested_to_check: suggestedToCheck } : {}),
    },
    summary: {
      matched_count: matched.size,
      gap_count: inGraphOnly.length,
      drift_count: inModelOnly.length,
      not_indexed_count: notIndexed.length,
      elements_without_source_ref: withoutSource,
      elements_not_checked: notChecked,
      ...(ignored.length ? { ignored_count: ignored.length } : {}),
      ...(suggestedToCheck.length ? { suggested_to_check_count: suggestedToCheck.length } : {}),
    },
  };

  if (rels) {
    report.relationships = rels;
    report.summary.relationships = {
      matched_count: rels.matched.length,
      gap_count: rels.in_graph_only.length,
      drift_count: 0,
      tests_to_check_count: rels.tests_to_check.length,
      ...(rels.inferred_to_check?.length ? { inferred_to_check_count: rels.inferred_to_check.length } : {}),
      ...(rels.ignored?.length ? { ignored_count: rels.ignored.length } : {}),
    };
    if (rels.tests_to_check.length) report.tests_to_check_note = TESTS_TO_CHECK_NOTE;
    if (rels.inferred_to_check?.length) report.inferred_to_check_note = INFERRED_TO_CHECK_NOTE;
  }

  return report;
}

/** Why a tests link the code shows only through an inferred edge is for the agent to check. */
const INFERRED_REASON: Record<string, string> = {
  [INFERRED_TEST_EDGE]: "inferred from the test file's name alone (the file tests the element that owns the file of that name): no call from the test reaches the target",
  [INFERRED_TEST_CALL_EDGE]: "inferred by following the test's calls through a symbol an earlier decision rejected as not an element (a fixture, setup code), so the test may not test the target",
};

/** What checking an inferred `tests` link means (#2178): said once in the report that lists any. */
export const INFERRED_TO_CHECK_NOTE =
  "inferred_to_check lists tests links the code graph shows only by inference (the test file's name, or calls through a symbol a decision rejected): " +
  "not drift, not counted against the status, and not accepted away. Read the test: if the link is right, add it to the model (relationship_add); " +
  "if it is wrong, record that with codebase_extract reject: [{relationship: {source, predicate, target}, reason}], and it stops being listed.";

/** What checking a `tests` link means (#1413), said once in the report that lists any. */
export const TESTS_TO_CHECK_NOTE =
  "tests_to_check lists the model's tests links the code graph can't confirm: not drift, and not accepted away. " +
  "Check each in the code: is the link accurate, or did extraction miss it? Fix the model if it is wrong. " +
  "Once it is accurate, decide whether a test is missing and needs writing, or the plan specified a test that isn't needed (remove the link). " +
  "The list stays until the model changes.";

/** Why the code graph can't confirm a model `tests` link, as far as is known. */
function testsLinkReason(
  input: LayerVerifyInput,
  source: { layer: string; type: string },
  predicate: string,
  target: { layer: string; type: string },
  files: string[]
): string {
  const targetVerdict = input.coverage?.element(target as never);
  if (targetVerdict && !targetVerdict.observable) return `target type unreachable from code: ${targetVerdict.reason ?? `${target.layer}.${target.type}`}`;
  const edge = input.coverage?.relationship(source as never, predicate, target as never);
  if (edge && !edge.observable) return `the code graph has no edge for this link: ${edge.reason ?? "no mapped edge"}`;
  if (files.some((f) => /\.(spec|e2e)\.[cm]?[jt]sx?$|(^|\/)(e2e|playwright)\//.test(f))) {
    return "a spec that drives a page or UI: it makes no call into the target, and its file name doesn't match the target's file";
  }
  return "no call from the test reaches the target directly; it may reach it indirectly, through other calls";
}

/**
 * The `tests` relationships from the test cases that matched model elements: those extraction
 * finds to other model elements (matched when the model has them, in the code only when not)
 * against the model's own (in the model only when extraction could produce one like it and
 * doesn't).
 */
function testsRelationships(
  planned: Planned,
  matchedEntries: Map<string, LayerVerifyEntry>,
  input: LayerVerifyInput
): NonNullable<LayerVerifyReport["relationships"]> {
  const elements = new Map<string, { layer: string; type: string }>();
  for (const e of input.model.elements.values()) if (e.status !== "deleted") elements.set(e.id, { layer: e.layer, type: e.type });
  const own = new Map([...planned.plan.elementOf].filter(([, id]) => elements.has(id)));
  const { relationships, present = [] } = planRelationships(planned.extraction, input.model, own, elements, input.hasTriple, undefined, {
    includePresent: true,
    matchInferredPresent: true,
  });
  const matchedTests = new Set(matchedEntries.keys());
  const key = (r: { source: string; predicate: string; target: string }) => `${r.source}|${r.predicate}|${r.target}`;
  const fromTests = (r: { source: string; predicate: string }) => r.predicate === "tests" && matchedTests.has(r.source);
  const shape = ({ source, predicate, target, edge }: { source: string; predicate: string; target: string; edge?: string }): LayerVerifyRelationship => ({
    source,
    predicate,
    target,
    ...(edge ? { edge } : {}),
  });
  const matched = present.filter(fromTests).map(shape);
  // A link the agent decided against is not in the code only: recorded (codebase_extract reject), or covered
  // by a kept relationship rule, matched as codebase_extract matches it (#2821). Listed with why, never dropped unseen.
  const ignored: LayerVerifyRelationship[] = [];
  const inCodeAll: LayerVerifyRelationship[] = [];
  for (const r of relationships.filter(fromTests).map(shape)) {
    if (input.notRelationships?.has(`${r.source}::${r.predicate}::${r.target}`)) {
      ignored.push({ ...r, reason: REJECTED_LINK_REASON });
      continue;
    }
    const kept = relationshipRuleFor(input.rules ?? [], r)?.rule;
    if (kept) ignored.push({ ...r, reason: `${RULE_LINK_REASON} (${kept.name}${kept.reason ? `: ${kept.reason}` : ""})` });
    else inCodeAll.push(r);
  }
  // An accepted gap on the test case says the agent decided this connection is absent (#1469): the
  // inferred link stays visible, with the gap's reason, but is not a difference to resolve.
  const accepted: LayerVerifyRelationship[] = [];
  const inCode: LayerVerifyRelationship[] = [];
  // A link only inferred (from the test file's name, or by following a test's calls through a symbol an earlier
  // decision rejected) is a suggestion, not something the code shows: listed for the agent to check, never counted
  // as a difference (#2178, #2098).
  const inferred: LayerVerifyRelationship[] = [];
  for (const r of inCodeAll) {
    const gap = acceptedGapOn(input.model, r);
    if (gap) accepted.push({ ...r, reason: gap.reason, gap: { decidedBy: gap.decidedBy, decidedAt: gap.decidedAt, changeset: gap.changeset } });
    else if (r.edge === INFERRED_TEST_EDGE || r.edge === INFERRED_TEST_CALL_EDGE) inferred.push({ ...r, reason: INFERRED_REASON[r.edge] });
    else inCode.push(r);
  }
  const found = new Set(matched.map(key));
  const toCheck: LayerVerifyRelationship[] = [];
  for (const r of input.model.relationships()) {
    if (r.status === "deleted" || r.predicate !== "tests" || !matchedTests.has(r.source) || found.has(key(r))) continue;
    const source = input.model.getElement(r.source);
    const target = input.model.getElement(r.target);
    if (!source || !target) continue;
    toCheck.push({ ...shape(r), reason: testsLinkReason(input, source, r.predicate, target, matchedEntries.get(r.source)?.files ?? []) });
  }
  return {
    matched,
    in_graph_only: inCode,
    tests_to_check: toCheck,
    ...(inferred.length ? { inferred_to_check: inferred } : {}),
    ...(accepted.length ? { accepted_gaps: accepted } : {}),
    ...(ignored.length ? { ignored } : {}),
  };
}

/** The accepted gap on `rel.source` that covers the link (outgoing, its predicate, the target's type), if any. */
function acceptedGapOn(model: ChangesetGraph, rel: { source: string; predicate: string; target: string }) {
  const source = model.getElement(rel.source);
  const target = model.getElement(rel.target);
  if (!source?.acceptedGaps?.length || !target) return undefined;
  const gap = findAcceptedGap(source.acceptedGaps, "out", rel.predicate, `${target.layer}.${target.type}`);
  return gap ? acceptedGapView(gap) : undefined;
}
