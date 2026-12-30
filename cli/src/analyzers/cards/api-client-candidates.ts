/**
 * API client candidates: where the code calls an API it does not own (#1945, #1944).
 *
 * An API client means little in a model unless it is linked to the API it calls, and extraction
 * had no way to see a consumed API at all: a generated client and the OpenAPI document it came
 * from gave no card. This reads three kinds of evidence from the files and text:
 *  - an API description in the codebase (an OpenAPI, Swagger or AsyncAPI document), with the
 *    operations it lists and the servers it names;
 *  - a generated client (a file that says which generator wrote it), linked to the description
 *    a generator's config or a package script names, or the only one the codebase has;
 *  - a URL the code calls: a literal base URL or `fetch` target, or a base URL read from the
 *    environment.
 *
 * Nothing here says a file "is" an API client, or what the system behind it is (the founding rule,
 * agents interpret everything). A candidate carries what was read and what it is based on, a
 * suggestion (an external application component, and the operations the description lists) and
 * `check` lines; when the target is a variable it carries an `ask` for the agent, since the
 * system can't be named from the code. Nothing is staged, and nothing is counted as missing or as
 * drift.
 *
 * Pure: it reads the file list and source text it is given. `codebase_extract` supplies them.
 */
import { parse as parseYaml } from "yaml";
import { INFRA_FILE, SOURCE_EXT, VENDOR_EXCLUDE } from "./build.js";
import { TEST_PATH } from "./routes.js";
import type { StoreSources } from "./store-candidates.js";

const MAX_SOURCE_BYTES = 512 * 1024;
/** Operations listed on a candidate; `operationsTotal` is the true count. */
const MAX_OPERATIONS = 25;
/** Places the code calls a target, listed on a candidate; `referencesTotal` is the true count. */
const MAX_REFERENCES = 5;
const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch"] as const;

/** A file that holds an API description, by name (`openapi.yaml`, `swagger.json`, `api-spec.yml`). */
const DESCRIPTION_NAME = /(^|\/)(openapi|swagger|asyncapi)[^/]*\.(ya?ml|json)$|(^|\/)[^/]*[-_.](openapi|swagger|asyncapi)\.(ya?ml|json)$|(^|\/)api[-_.]?(spec|doc|docs|schema)[^/]*\.(ya?ml|json)$/i;
/** The generators that say so at the top of a file they wrote, and the one whose output they are. */
const GENERATED_BY = new RegExp(
  [
    "openapi-typescript",
    "openapi-generator",
    "swagger-codegen",
    "@hey-api/openapi-ts",
    "\\borval\\b",
    "openapi-python-client",
    "oapi-codegen",
    "\\bkiota\\b",
    "\\bnswag\\b",
    "\\bautorest\\b",
    "openapi-fetch",
    "swagger-typescript-api",
  ].join("|"),
  "i"
);
/** A generator's configuration, where the description it reads is named. */
const GENERATOR_CONFIG = /(^|\/)(openapitools\.json|orval\.config\.[cm]?[jt]s|openapi-ts\.config\.[cm]?[jt]s|\.openapi-generator-config\.ya?ml|package\.json|Makefile|[^/]*\.mk)$/;
/** A base URL assigned or passed as an option. */
const BASE_URL_LITERAL = /\b(?:baseURL|baseUrl|base_url|BASE_URL|API_URL|apiUrl|api_url|API_BASE|apiBase|serverUrl|SERVER_URL)\b\s*[:=]\s*(["'`])(https?:\/\/[^"'`\s]+)\1/g;
/** A `fetch`, request or HTTP client call with an absolute URL. */
const URL_CALL = /\b(?:fetch|axios(?:\.(?:get|post|put|patch|delete|request))?|got|ky(?:\.(?:get|post|put|patch|delete))?|requests\.(?:get|post|put|patch|delete|request)|httpx\.(?:get|post|put|patch|delete|request)|http\.(?:Get|Post|NewRequest)|HttpClient\.\w+|urlopen)\s*\(\s*(?:\w+\s*,\s*)?(["'`])(https?:\/\/[^"'`\s$]+)\1/g;
/** A base URL read from the environment (BASE is a word of the name, so a baseline report path, EVAL_BASELINE, is not one, #2404): `process.env.API_URL`, `import.meta.env.VITE_API_URL`, `os.environ["X_URL"]`. */
const BASE_URL_ENV = /\b(?:process\.env\.|import\.meta\.env\.|os\.environ(?:\.get)?\s*[\[(]\s*["']|os\.getenv\s*\(\s*["']|System\.getenv\s*\(\s*["']|env::var\s*\(\s*["'])((?:[A-Z][A-Z0-9]*_)*(?:[A-Z][A-Z0-9]*(?:URL|URI|HOST|ENDPOINT)|BASE|URL|URI|HOST|ENDPOINT)(?:_[A-Z0-9]+)*)\b/g;
/** Hosts that are namespaces, schema ids and documentation, not services the code calls. */
const NOT_A_SERVICE = /^(?:[\w-]+\.)*(?:w3\.org|json-schema\.org|schemas\.[\w.]+|example\.(?:com|org|net)|xmlns\.com|purl\.org|opensource\.org|creativecommons\.org|apache\.org|npmjs\.(?:com|org)|shields\.io|localhost)$/i;

export interface ApiOperationRef {
  method: string;
  path: string;
  operationId?: string;
}

/** An API description found in the codebase. */
export interface ApiDescription {
  file: string;
  format: "openapi" | "swagger" | "asyncapi";
  title?: string;
  servers: string[];
  operations: ApiOperationRef[];
  operationsTotal: number;
}

export type ApiClientBasis = "generated-client" | "api-description" | "url-literal" | "base-url-variable";

export interface ApiClientReference {
  file: string;
  line: number;
  /** The line, trimmed. */
  text: string;
}

export interface ApiClientCandidate {
  kind: "api-client";
  basedOn: ApiClientBasis;
  /** The generated client's folder, the description's file, or the host or variable the code names. */
  where: string;
  /** What the reader found, in a line, for the agent. */
  evidence: string;
  /** The description this client is read against, when one was found (see `check` for how it was chosen). */
  description?: ApiDescription;
  /** Where the code calls the target, for a candidate based on a URL. */
  references?: ApiClientReference[];
  referencesTotal?: number;
  /** Files the generator wrote, for a generated client. */
  generatedFiles?: { total: number; sample: string[] };
  target: { kind: "literal"; value: string } | { kind: "variable"; variable: string } | { kind: "unknown" };
  /** What the agent could model from a candidate, a suggestion like any other. */
  suggestion: {
    layer: "application";
    type: "applicationcomponent";
    attributes: { type: "external" };
    /** A name when the code gives one (the description's title, a host); otherwise the agent names it. */
    name?: string;
    note: string;
  };
  /** Asked of the agent when the code can't name the system behind the target. */
  ask?: string;
  /** What the agent needs to check before it models anything from this candidate. */
  check: string[];
}

export interface ApiClientResult {
  candidates: ApiClientCandidate[];
  /** Every file a candidate's client is in: the candidate itself lists a sample. */
  filesOf(candidate: ApiClientCandidate): readonly string[];
  /** Source files too large or unreadable to scan. */
  notRead: string[];
}

/** What a character of a source file is, for {@link maskCommentsAndStrings}. */
export const CODE = 0;
export const COMMENT = 1;
export const STRING = 2;

/**
 * Marks each character of a source file as code, comment or string literal (#2477), so a reader of
 * the code skips documentation of the pattern it reads: the doc comment above `BASE_URL_ENV` shows
 * `process.env.API_URL`, and a literal read of it listed API_URL as a base URL the code reads.
 *
 * A lexical approximation, not a parser: `//` and block comments (and `#` for Python, Ruby and shell),
 * single, double and triple quotes, and the interpolations a string holds read as code (a template
 * literal's `${...}`, a Python f-string's `{...}`, a Ruby or Kotlin `#{...}` or `${...}`). A regex
 * literal that holds a quote can mark the rest of its line as a string (a string ends at the line's
 * end), so the damage stays on that line. A stray backtick with no closing one is read as code from
 * the end of its line; one that pairs with a later backtick hides what lies between them. Nothing is
 * decided from the mask but "this match starts in a comment or a literal": a match it wrongly hides
 * is a lead the agent finds by reading the file.
 */
export function maskCommentsAndStrings(text: string, file: string): Uint8Array {
  const out = new Uint8Array(text.length);
  const n = text.length;
  const hashComments = /\.(py|rb|sh|bash)$/i.test(file);
  const slashComments = !hashComments;
  const triple = /\.py$/i.test(file);
  // A Rust `'a` is a lifetime, not the start of a string.
  const single = !/\.rs$/i.test(file);
  const eol = (from: number) => {
    const at = text.indexOf("\n", from);
    return at < 0 ? n : at;
  };
  /** A quoted string from the quote at `start`: to the closing quote, or the line's end when there is none. Returns the next index. */
  const quoted = (start: number): number => {
    const quote = text[start];
    const marker = interpolation(start);
    let i = start + 1;
    let from = start;
    while (i < n && text[i] !== "\n") {
      if (text[i] === "\\") i += 2;
      else if (text[i] === quote) {
        i++;
        break;
      } else if (marker && text.startsWith(marker, i) && !(marker === "{" && text[i + 1] === "{")) {
        out.fill(STRING, from, i + marker.length);
        i = code(i + marker.length, true);
        from = i;
      } else i++;
    }
    i = Math.min(i, n);
    out.fill(STRING, from, i);
    return i;
  };
  /** What opens an interpolation in the quoted string at `start`, in the languages that have them: an f-string's `{`, Ruby's `#{` (double quotes), Kotlin, Scala and Groovy's `${`. */
  const interpolation = (start: number): string | undefined => {
    if (triple) return /(^|[^\w])(?:[rRbBuU]?[fF]|[fF][rR])$/.test(text.slice(Math.max(0, start - 3), start)) ? "{" : undefined;
    if (/\.rb$/i.test(file)) return text[start] === '"' ? "#{" : undefined;
    if (/\.(kt|kts|scala|groovy)$/i.test(file)) return text[start] === '"' ? "${" : undefined;
    return undefined;
  };
  /** A triple-quoted string (Python): to the closing triple, or the end of the file. */
  const tripled = (start: number): number => {
    const close = text.indexOf(text.slice(start, start + 3), start + 3);
    const end = close < 0 ? n : close + 3;
    out.fill(STRING, start, end);
    return end;
  };
  /** A template literal from just after its backtick; a `${...}` in it is code. Returns the next index. */
  const template = (start: number): number => {
    let i = start;
    let from = start - 1;
    while (i < n) {
      if (text[i] === "\\") i += 2;
      else if (text[i] === "`") {
        out.fill(STRING, from, i + 1);
        return i + 1;
      } else if (text[i] === "$" && text[i + 1] === "{") {
        out.fill(STRING, from, i + 2);
        i = code(i + 2, true);
        from = i;
      } else i++;
    }
    // No closing backtick: a stray one (in a regex literal, in template text) hides the file no further than its line.
    out.fill(CODE, start - 1, n);
    return eol(start);
  };
  /** Code from `start`; with `untilBrace`, up to the `}` that closes a template's `${`. Returns the next index. */
  const code = (start: number, untilBrace: boolean): number => {
    let i = start;
    let depth = 0;
    while (i < n) {
      const c = text[i];
      const d = text[i + 1];
      if (untilBrace) {
        if (c === "{") depth++;
        else if (c === "}") {
          if (depth === 0) return i + 1;
          depth--;
        }
      }
      if (slashComments && c === "/" && d === "/") {
        const end = eol(i);
        out.fill(COMMENT, i, end);
        i = end;
      } else if (slashComments && c === "/" && d === "*") {
        const close = text.indexOf("*/", i + 2);
        const end = close < 0 ? n : close + 2;
        out.fill(COMMENT, i, end);
        i = end;
      } else if (hashComments && c === "#") {
        const end = eol(i);
        out.fill(COMMENT, i, end);
        i = end;
      } else if (triple && (c === '"' || c === "'") && text.startsWith(c.repeat(3), i)) i = tripled(i);
      else if (c === '"' || (c === "'" && single)) i = quoted(i);
      else if (c === "`" && !triple) i = template(i + 1);
      else i++;
    }
    return n;
  };
  code(0, false);
  return out;
}

function oneLine(text: string): string {
  const t = text.trim();
  return t.length > 160 ? `${t.slice(0, 157)}...` : t;
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

/** An OpenAPI, Swagger or AsyncAPI document's title, servers and operations; undefined when the text is not one. */
export function readApiDescription(file: string, text: string): ApiDescription | undefined {
  let doc: unknown;
  try {
    doc = /\.json$/i.test(file) ? JSON.parse(text) : parseYaml(text);
  } catch {
    return undefined;
  }
  if (!doc || typeof doc !== "object") return undefined;
  const d = doc as Record<string, unknown>;
  const format = typeof d.openapi === "string" ? "openapi" : typeof d.swagger === "string" ? "swagger" : typeof d.asyncapi === "string" ? "asyncapi" : undefined;
  if (!format) return undefined;
  const info = (d.info ?? {}) as Record<string, unknown>;
  const servers: string[] = [];
  if (Array.isArray(d.servers)) {
    for (const s of d.servers) if (s && typeof s === "object" && typeof (s as { url?: unknown }).url === "string") servers.push((s as { url: string }).url);
  } else if (d.servers && typeof d.servers === "object") {
    for (const s of Object.values(d.servers as Record<string, unknown>)) {
      const host = s && typeof s === "object" ? (s as { host?: unknown; url?: unknown }) : undefined;
      const url = host && (typeof host.url === "string" ? host.url : typeof host.host === "string" ? host.host : undefined);
      if (url) servers.push(url);
    }
  }
  if (format === "swagger" && typeof d.host === "string") servers.push(`${d.host}${typeof d.basePath === "string" ? d.basePath : ""}`);
  const operations: ApiOperationRef[] = [];
  if (format !== "asyncapi" && d.paths && typeof d.paths === "object") {
    for (const [path, item] of Object.entries(d.paths as Record<string, unknown>)) {
      if (!item || typeof item !== "object") continue;
      for (const method of HTTP_METHODS) {
        const op = (item as Record<string, unknown>)[method];
        if (!op || typeof op !== "object") continue;
        const operationId = (op as { operationId?: unknown }).operationId;
        operations.push({ method: method.toUpperCase(), path, ...(typeof operationId === "string" ? { operationId } : {}) });
      }
    }
  }
  return {
    file,
    format,
    ...(typeof info.title === "string" ? { title: info.title } : {}),
    servers,
    operations: operations.slice(0, MAX_OPERATIONS),
    operationsTotal: operations.length,
  };
}

function suggestionFor(name: string | undefined, basis: string): ApiClientCandidate["suggestion"] {
  return {
    layer: "application",
    type: "applicationcomponent",
    attributes: { type: "external" },
    ...(name ? { name } : {}),
    note:
      `An external application component for the system this client calls (an external component is one the system consumes but does not own), ` +
      `with the services that realize the operations it calls linked to it. Suggested from ${basis}; it is not staged.`,
  };
}

const CHECK_TARGET = "Read the code that sets the target (a config file, an environment variable, a constant): does it name the system this client calls, and is it the same in every environment?";

/**
 * @param changed the files the range changed; without one, every candidate is listed. With one, only
 *   candidates that have a client, a description or a call among the changed files.
 */
export function findApiClientCandidates(sources: StoreSources, changed: Iterable<string> | undefined): ApiClientResult {
  const wanted = changed ? new Set(changed) : undefined;
  const notRead: string[] = [];
  const candidates: ApiClientCandidate[] = [];
  const allFiles = new Map<ApiClientCandidate, readonly string[]>();

  // 1. The API descriptions the codebase holds.
  const descriptions: ApiDescription[] = [];
  for (const file of sources.files) {
    if (!DESCRIPTION_NAME.test(file) || VENDOR_EXCLUDE.test(file)) continue;
    const text = sources.read(file);
    if (text === undefined || text.length > MAX_SOURCE_BYTES * 4) {
      notRead.push(file);
      continue;
    }
    const description = readApiDescription(file, text);
    if (description) descriptions.push(description);
  }

  // 2. Generated clients: a file whose head says which generator wrote it, grouped by folder.
  const generatorText = sources.files
    .filter((f) => GENERATOR_CONFIG.test(f) && !VENDOR_EXCLUDE.test(f))
    .map((f) => ({ file: f, text: sources.read(f) ?? "" }));
  const generatedByFolder = new Map<string, string[]>();
  const sourceFiles: string[] = [];
  for (const file of sources.files) {
    if (!SOURCE_EXT.test(file) || VENDOR_EXCLUDE.test(file) || INFRA_FILE.test(file) || TEST_PATH.test(file)) continue;
    sourceFiles.push(file);
    const text = sources.read(file);
    if (text === undefined || text.length > MAX_SOURCE_BYTES) {
      notRead.push(file);
      continue;
    }
    if (GENERATED_BY.test(text.slice(0, 800)) && /generated|auto-?generated|do not (?:edit|modify)/i.test(text.slice(0, 800))) {
      const folder = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".";
      generatedByFolder.set(folder, [...(generatedByFolder.get(folder) ?? []), file]);
    }
  }
  for (const [folder, files] of generatedByFolder) {
    // The description a generator's config or a package script names; failing that, the only one there is.
    const named = descriptions.filter((d) => generatorText.some((g) => g.text.includes(d.file) || g.text.includes(d.file.slice(d.file.lastIndexOf("/") + 1))));
    const description = named.length === 1 ? named[0] : named.length === 0 && descriptions.length === 1 ? descriptions[0] : undefined;
    const how = named.length === 1 ? "named by the generator's configuration or a script" : description ? "the only API description in the codebase" : undefined;
    const marker = (sources.read(files[0]) ?? "").match(GENERATED_BY)?.[0] ?? "a generator";
    const server = description?.servers[0];
    candidates.push({
      kind: "api-client",
      basedOn: "generated-client",
      where: folder,
      evidence: `${files.length} file(s) in ${folder} say they were generated (by ${marker}).`,
      ...(description ? { description } : {}),
      generatedFiles: { total: files.length, sample: files.slice(0, MAX_REFERENCES) },
      target: server ? { kind: "literal", value: server } : { kind: "unknown" },
      suggestion: suggestionFor(description?.title, `the generated client${description ? ` and ${description.file}` : ""}`),
      ...(description ? {} : { ask: `${folder} is a generated API client but no API description was found for it: which API does it call, and which system serves it?` }),
      check: [
        ...(how ? [`${description!.file} was chosen as ${how}: confirm the client was generated from it.`] : []),
        "Read the client's entry points and where the application calls them: which of the operations does the code actually use, and through what (a service, a hook, a store)?",
        CHECK_TARGET,
      ],
    });
    allFiles.set(candidates[candidates.length - 1], files);
  }

  // 3. A description no generated client or URL accounts for is still evidence of an API the code knows.
  const describedByClient = new Set(candidates.flatMap((c) => (c.description ? [c.description.file] : [])));
  for (const description of descriptions) {
    if (describedByClient.has(description.file)) continue;
    candidates.push({
      kind: "api-client",
      basedOn: "api-description",
      where: description.file,
      evidence: `${description.file} is an ${description.format} document${description.title ? ` (${description.title})` : ""} listing ${description.operationsTotal} operation(s); no generated client was found for it.`,
      description,
      target: description.servers[0] ? { kind: "literal", value: description.servers[0] } : { kind: "unknown" },
      suggestion: suggestionFor(description.title, description.file),
      ask: `${description.file} describes an API: does this codebase serve it, or call it (a hand-written client, a test double)?`,
      check: [
        "Search the code for who calls these operations and how: if it serves them, this is the codebase's own API (the api layer), not one it consumes.",
        CHECK_TARGET,
      ],
    });
  }

  // 4. URLs the code calls, by host or by the variable that holds the base.
  const byTarget = new Map<string, { basis: ApiClientBasis; target: ApiClientCandidate["target"]; refs: ApiClientReference[] }>();
  const add = (key: string, basis: ApiClientBasis, target: ApiClientCandidate["target"], ref: ApiClientReference) => {
    const entry = byTarget.get(key) ?? { basis, target, refs: [] };
    entry.refs.push(ref);
    byTarget.set(key, entry);
  };
  for (const file of sourceFiles) {
    const text = sources.read(file);
    if (text === undefined || text.length > MAX_SOURCE_BYTES) continue;
    // Read only when a line has a match: most files have none.
    let mask: Uint8Array | undefined;
    const kindAt = (at: number) => (mask ??= maskCommentsAndStrings(text, file))[at];
    let lineStart = 0;
    text.split("\n").forEach((raw, i) => {
      const start = lineStart;
      lineStart += raw.length + 1;
      const trimmed = raw.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) return;
      const ref = { file, line: i + 1, text: oneLine(trimmed) };
      for (const re of [BASE_URL_LITERAL, URL_CALL]) {
        for (const m of raw.matchAll(re)) {
          const host = hostOf(m[2]);
          if (!host || NOT_A_SERVICE.test(host.replace(/:\d+$/, ""))) continue;
          // A call written in a comment is not a call (a string may hold the key: "baseURL": "https://...").
          if (kindAt(start + m.index!) === COMMENT) continue;
          add(`url:${host}`, "url-literal", { kind: "literal", value: m[2] }, ref);
        }
      }
      // A variable read starts in code: one shown in a comment or a string is documentation of the read (#2477).
      for (const m of raw.matchAll(BASE_URL_ENV)) if (kindAt(start + m.index!) === CODE) add(`var:${m[1]}`, "base-url-variable", { kind: "variable", variable: m[1] }, ref);
    });
  }
  for (const [key, entry] of byTarget) {
    const isVariable = entry.target.kind === "variable";
    const host = key.slice(key.indexOf(":") + 1);
    const matched = descriptions.find((d) => !isVariable && d.servers.some((s) => hostOf(s) === host));
    candidates.push({
      kind: "api-client",
      basedOn: entry.basis,
      where: host,
      evidence: isVariable
        ? `${entry.refs.length} place(s) read ${host} from the environment, a base URL by its name.`
        : `${entry.refs.length} place(s) call ${host}.`,
      ...(matched ? { description: matched } : {}),
      references: entry.refs.slice(0, MAX_REFERENCES),
      referencesTotal: entry.refs.length,
      target: entry.target,
      suggestion: suggestionFor(isVariable ? undefined : (matched?.title ?? host), isVariable ? `the variable ${host}` : `the URL ${host}`),
      ...(isVariable ? { ask: `This code calls an API at \${${host}}: which system is that, and is it one the codebase does not own?` } : {}),
      check: [
        "Read the code around each reference: is this a call to an API the codebase consumes, or to a service it owns (its own server, a sidecar)?",
        ...(isVariable ? [CHECK_TARGET] : ["A literal URL may be a default that deployment overrides: is it the real target?"]),
      ],
    });
    allFiles.set(candidates[candidates.length - 1], [...new Set(entry.refs.map((r) => r.file))]);
  }

  const touches = (c: ApiClientCandidate): boolean =>
    !wanted ||
    wanted.has(c.where) ||
    (c.description ? wanted.has(c.description.file) : false) ||
    (c.generatedFiles?.sample ?? []).some((f) => wanted.has(f)) ||
    (c.references ?? []).some((r) => wanted.has(r.file));
  return { candidates: candidates.filter(touches), filesOf: (c) => allFiles.get(c) ?? [], notRead };
}
