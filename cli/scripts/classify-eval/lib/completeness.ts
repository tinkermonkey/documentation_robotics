/**
 * Completeness question suites (#2003): for each held-out corpus, a suite of standalone questions over
 * its whole repository that a judge agent answers against a model an agent built from an experiment's
 * extraction. The model is complete in a question's respect when the judge can answer it "yes" with
 * confidence. The suites live at data/<corpus>/completeness/suite.json and are held out: never read
 * while writing extraction rules, question sets, criteria or thresholds, and never shown to the agent
 * that builds the model. The format is documented in the README ("Completeness questions").
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export const SUITE_FORMAT = "dr-completeness-suite/1";

/** What a question is about. A question's id is `<area>-<NN>`. */
export const AREAS = [
  "purpose",
  "structure",
  "features",
  "user-flows",
  "ui",
  "api",
  "data",
  "async",
  "request-path",
  "deployment",
  "dependencies",
  "configuration",
  "security",
  "observability",
  "testing",
] as const;
export type Area = (typeof AREAS)[number];

/**
 * Pointer kinds. `file`, `dir` and `symbol` (`path#Name`) are checked against the clone: the path exists,
 * and a symbol's name appears in its file. Other kinds are free text the judge reads.
 */
export const EVIDENCE_KINDS = ["file", "dir", "symbol", "route", "table", "service", "env", "config"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];
const PATH_KINDS: ReadonlySet<string> = new Set(["file", "dir", "symbol"]);

/** Canonical DR layer names, for the optional `layers` reading hint. */
export const LAYERS = [
  "motivation",
  "business",
  "product",
  "security",
  "application",
  "technology",
  "api",
  "data-model",
  "data-store",
  "ux",
  "navigation",
  "apm",
  "testing",
] as const;

export interface EvidencePointer {
  kind: EvidenceKind;
  ref: string;
  note?: string;
}

export interface CompletenessQuestion {
  id: string;
  area: Area;
  question: string;
  /**
   * What a confident "yes" rests on in this codebase, at the grain of an architecture model: the parts,
   * connections and facts a complete answer must hold.
   */
  yes_when: string;
  /**
   * Finer points the code shows, for the judge to check the model's answer is right. A model that misses
   * one of them can still answer "yes": only `yes_when` decides.
   */
  detail?: string;
  evidence: EvidencePointer[];
  /** The generic architecture-review bank question it instantiates (cli/scripts/assess-eval/questions.json). */
  bank?: string;
  /** Where in a DR model a reader would look first: a reading hint for the judge, not a modelling rule. */
  layers?: string[];
}

export interface CompletenessSuite {
  format: typeof SUITE_FORMAT;
  corpus: string;
  source_repository: string;
  source_commit: string;
  version: number;
  held_out: true;
  note: string;
  questions: CompletenessQuestion[];
}

const SUITE_KEYS = new Set([
  "format",
  "corpus",
  "source_repository",
  "source_commit",
  "version",
  "held_out",
  "note",
  "questions",
]);
const QUESTION_KEYS = new Set(["id", "area", "question", "yes_when", "detail", "evidence", "bank", "layers"]);
const EVIDENCE_KEYS = new Set(["kind", "ref", "note"]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

function unknownKeys(obj: Record<string, unknown>, allowed: Set<string>, where: string): string[] {
  return Object.keys(obj)
    .filter((k) => !allowed.has(k))
    .map((k) => `${where}: unknown key "${k}"`);
}

/** The repository path a pointer names, or null when it names no path (`symbol` refs are `path#Name`). */
export function pointerPath(p: EvidencePointer): string | null {
  if (!PATH_KINDS.has(p.kind)) return null;
  return p.kind === "symbol" ? p.ref.split("#")[0] : p.ref;
}

/**
 * Checks a suite's shape and returns every problem found (empty when valid). Pure: reads no files.
 * `bankIds`, when given, are the generic bank's question ids a `bank` field may name.
 */
export function validateSuite(raw: unknown, bankIds?: ReadonlySet<string>): string[] {
  const errors: string[] = [];
  if (!isObj(raw)) return ["suite: not a JSON object"];
  errors.push(...unknownKeys(raw, SUITE_KEYS, "suite"));
  if (raw.format !== SUITE_FORMAT) errors.push(`suite: format must be "${SUITE_FORMAT}"`);
  for (const k of ["corpus", "source_repository", "note"]) if (!nonEmpty(raw[k])) errors.push(`suite: ${k} is required`);
  if (typeof raw.source_commit !== "string" || !/^[0-9a-f]{40}$/.test(raw.source_commit))
    errors.push("suite: source_commit must be a full 40-character commit sha");
  if (!Number.isInteger(raw.version) || (raw.version as number) < 1) errors.push("suite: version must be a positive integer");
  if (raw.held_out !== true) errors.push("suite: held_out must be true");
  if (!Array.isArray(raw.questions) || raw.questions.length === 0) {
    errors.push("suite: questions must be a non-empty array");
    return errors;
  }
  const seen = new Set<string>();
  raw.questions.forEach((q, i) => {
    const where = `questions[${i}]${isObj(q) && nonEmpty(q.id) ? ` (${q.id})` : ""}`;
    if (!isObj(q)) {
      errors.push(`${where}: not an object`);
      return;
    }
    errors.push(...unknownKeys(q, QUESTION_KEYS, where));
    if (!nonEmpty(q.area) || !(AREAS as readonly string[]).includes(q.area))
      errors.push(`${where}: area must be one of ${AREAS.join(", ")}`);
    if (!nonEmpty(q.id) || !/^[a-z][a-z-]*-\d{2}$/.test(q.id)) errors.push(`${where}: id must be <area>-<NN>`);
    else {
      if ((AREAS as readonly unknown[]).includes(q.area) && !new RegExp(`^${q.area as string}-\\d{2}$`).test(q.id))
        errors.push(`${where}: id must be its area and a number, "${q.area}-<NN>"`);
      if (seen.has(q.id)) errors.push(`${where}: duplicate id`);
      seen.add(q.id);
    }
    if (!nonEmpty(q.question) || !q.question.trim().endsWith("?")) errors.push(`${where}: question must be a question ending in "?"`);
    if (!nonEmpty(q.yes_when) || q.yes_when.trim().length < 20)
      errors.push(`${where}: yes_when must say what a confident yes rests on`);
    if (q.detail !== undefined && !nonEmpty(q.detail)) errors.push(`${where}: detail, when given, is non-empty text`);
    if (q.bank !== undefined) {
      if (!nonEmpty(q.bank) || !/^Q\d+$/.test(q.bank)) errors.push(`${where}: bank must be a bank question id such as "Q5"`);
      else if (bankIds && !bankIds.has(q.bank)) errors.push(`${where}: bank ${q.bank} is not in the generic bank`);
    }
    if (q.layers !== undefined) {
      if (!Array.isArray(q.layers) || q.layers.length === 0) errors.push(`${where}: layers, when given, is a non-empty array`);
      else
        q.layers.forEach((l, k) => {
          if (!(LAYERS as readonly string[]).includes(l as string)) errors.push(`${where}: unknown layer "${String(l)}"`);
          else if ((q.layers as unknown[]).indexOf(l) !== k) errors.push(`${where}: layer "${String(l)}" is listed twice`);
        });
    }
    if (!Array.isArray(q.evidence) || q.evidence.length === 0) {
      errors.push(`${where}: evidence must be a non-empty array`);
      return;
    }
    q.evidence.forEach((e, j) => {
      const ew = `${where} evidence[${j}]`;
      if (!isObj(e)) {
        errors.push(`${ew}: not an object`);
        return;
      }
      errors.push(...unknownKeys(e, EVIDENCE_KEYS, ew));
      if (!nonEmpty(e.kind) || !(EVIDENCE_KINDS as readonly string[]).includes(e.kind))
        errors.push(`${ew}: kind must be one of ${EVIDENCE_KINDS.join(", ")}`);
      if (!nonEmpty(e.ref)) errors.push(`${ew}: ref is required`);
      else if (nonEmpty(e.kind) && PATH_KINDS.has(e.kind)) {
        const p = pointerPath(e as unknown as EvidencePointer) ?? "";
        if (!p || p.startsWith("/") || p.split("/").includes("..")) errors.push(`${ew}: ref must be a path relative to the repository root`);
        if (e.kind === "symbol" && !/#.+/.test(e.ref)) errors.push(`${ew}: a symbol ref is path#Name`);
      }
      if (e.note !== undefined && !nonEmpty(e.note)) errors.push(`${ew}: note, when given, is non-empty text`);
    });
  });
  return errors;
}

/**
 * Checks that every `file`, `dir` and `symbol` pointer names a path of the right kind in the corpus
 * clone at `root`, inside the clone once links are followed, and that a symbol's name appears in its
 * file as a whole identifier (a text match: it catches a misspelled or truncated name, not a name that
 * only appears in a comment). It does not check which commit the clone is at: the caller does. Returns
 * the problems (empty when every pointer holds).
 */
export function checkEvidencePaths(suite: CompletenessSuite, root: string): string[] {
  const errors: string[] = [];
  const realRoot = realpathSync(root);
  for (const q of suite.questions)
    for (const e of q.evidence) {
      const rel = pointerPath(e);
      if (rel === null) continue;
      const abs = path.join(root, rel);
      if (!existsSync(abs)) {
        errors.push(`${q.id}: ${e.kind} ${rel} does not exist`);
        continue;
      }
      const real = realpathSync(abs);
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
        errors.push(`${q.id}: ${rel} leads outside the clone (${real})`);
        continue;
      }
      const isDir = statSync(abs).isDirectory();
      if (e.kind === "dir" && !isDir) errors.push(`${q.id}: ${rel} is a file, not a dir`);
      if (e.kind !== "dir" && isDir) errors.push(`${q.id}: ${rel} is a directory, not a file`);
      if (e.kind === "symbol" && !isDir) {
        const name = e.ref.slice(e.ref.indexOf("#") + 1);
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (!new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`).test(readFileSync(abs, "utf8")))
          errors.push(`${q.id}: ${name} does not appear in ${rel}`);
      }
    }
  return errors;
}

/** JSON with object keys sorted, so the fingerprint does not depend on key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObj(v))
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

/**
 * A hash of what a judge answers: the corpus, its commit and the questions (not the note). A judge
 * result is cached per experiment, corpus, suite version and fingerprint, so an edited suite never
 * reuses an old answer.
 */
export function suiteFingerprint(suite: CompletenessSuite): string {
  const body = canonical({ corpus: suite.corpus, source_commit: suite.source_commit, questions: suite.questions });
  return createHash("sha256").update(body).digest("hex").slice(0, 16);
}

/** The path of a corpus's suite under a data directory. */
export function suitePath(dataDir: string, corpus: string): string {
  return path.join(dataDir, corpus, "completeness", "suite.json");
}

/** The generic bank's question ids, from cli/scripts/assess-eval/questions.json. */
export function bankIdsFrom(questionsJson: string): Set<string> {
  const bank = JSON.parse(readFileSync(questionsJson, "utf8")) as { questions: { id: string }[] };
  return new Set(bank.questions.map((q) => q.id));
}

function readJsonFile(file: string, corpus: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (err) {
    throw new Error(`${corpus}: ${file}: ${(err as Error).message}`);
  }
}

/**
 * Reads and validates data/<corpus>/completeness/suite.json. Throws with every problem when the suite
 * is invalid, when the corpus has no meta.json naming its commit, or when the suite's corpus, repository
 * or commit disagree with that meta.json.
 */
export function loadSuite(dataDir: string, corpus: string, bankIds?: ReadonlySet<string>): CompletenessSuite {
  const file = suitePath(dataDir, corpus);
  if (!existsSync(file)) throw new Error(`${corpus}: no suite at ${file}`);
  const raw = readJsonFile(file, corpus);
  const errors = validateSuite(raw, bankIds);
  const suite = raw as CompletenessSuite;
  if (errors.length === 0) {
    if (suite.corpus !== corpus) errors.push(`suite: corpus "${suite.corpus}" is not "${corpus}"`);
    const metaFile = path.join(dataDir, corpus, "meta.json");
    const meta = existsSync(metaFile)
      ? (readJsonFile(metaFile, corpus) as { source_repository?: string; source_commit?: string })
      : null;
    if (!meta?.source_commit) errors.push(`suite: ${metaFile} must exist and name the corpus's source_commit`);
    else if (meta.source_commit !== suite.source_commit)
      errors.push(`suite: source_commit is not meta.json's ${meta.source_commit}`);
    if (meta?.source_repository && meta.source_repository !== suite.source_repository)
      errors.push(`suite: source_repository is not meta.json's ${meta.source_repository}`);
  }
  if (errors.length) throw new Error(`${corpus}: invalid suite ${file}\n  ${errors.join("\n  ")}`);
  return suite;
}
