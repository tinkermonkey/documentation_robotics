/**
 * Route registrations static analysis did not turn into a served Route card (#1722, #2062).
 *
 * The analyzer reads code statically, so a framework whose routes it does not model (a router
 * object built and mounted at run time, a plugin that registers paths, Go 1.22's `ServeMux` method
 * patterns) gives no Route card. Nothing here says such a call is a route: a changed line that
 * calls `<something>.<http verb>("/path", ...)`, passes a method pattern (`"POST /v1/users"`) as a
 * call's first argument, or calls `<something>.Handle("/path", ...)` / `HandleFunc` / `HandlerFunc`,
 * and has no served Route card for that verb and path, is listed for the agent, with what it needs
 * to check. The agent reads the code and decides what is an API operation; nothing is staged, and
 * nothing is counted as missing or as drift.
 *
 * Pure: it reads the file list and source text it is given. `codebase_extract` supplies them.
 */
import { routeKey } from "../../core/code-matcher.js";
import { changedInRange } from "../code-changes.js";
import type { LineRanges } from "../extraction-plan.js";
import { INFRA_FILE, SOURCE_EXT, VENDOR_EXCLUDE } from "./build.js";
import { TEST_PATH } from "./routes.js";
import type { StoreSources } from "./store-candidates.js";

const MAX_SOURCE_BYTES = 512 * 1024;
const VERBS = "get|post|put|patch|delete|head|options|all";
/** `x.post("/path"` or `x.post('/path'` or a template literal that starts with a slash. */
const REGISTRATION = new RegExp(`\\b([A-Za-z_$][\\w$]*)\\s*\\.\\s*(${VERBS})\\s*\\(\\s*(["'\`])(/[^"'\`]*)\\3`, "gi");
/** `x.HandleFunc("POST /v1/users", ...)`: a call whose first argument is a method pattern (Go 1.22 ServeMux and others). */
const METHOD_PATTERN = /\b([A-Za-z_$][\w$]*)\s*\.\s*[A-Za-z_$][\w$]*\s*\(\s*(["'`])(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/[^"'`\s]*)\2/g;
/** `x.HandleFunc("/path", ...)`, `x.Handle("/path", ...)`: a registration with no method (any method). */
const HANDLE_PATH = /\b([A-Za-z_$][\w$]*)\s*\.\s*(?:Handle|HandleFunc|HandlerFunc)\s*\(\s*(["'`])(\/[^"'`\s]*)\2/g;

export interface RouteCandidate {
  file: string;
  line: number;
  /** The call as written, trimmed. */
  code: string;
  method: string;
  path: string;
  /** The object the call is made on (`app`, `shareRoutes`): where to look for how it is mounted. */
  receiver: string;
  /** What the agent needs to check to decide whether this is an API operation. */
  check: string;
}

export interface RouteCandidateResult {
  candidates: RouteCandidate[];
  /** The files with candidates, most first: a file that registers routes and gave no served Route card shows here whole. */
  byFile: Array<{ file: string; candidates: number }>;
  /** Changed source files that were too large or unreadable to scan. */
  notRead: string[];
  /**
   * Registrations in a changed file that sit on lines the range did not change (#2521): counted, not listed, and set only when the range's
   * changed lines were read. They are in the code the range touched, but not in what it changed.
   */
  outsideChangedLines?: number;
  /** The range's changed lines could not be read, so every registration in a changed file is listed whole, changed or not. */
  changedLinesUnread?: true;
}

/**
 * @param changed the files the range changed (all source files without a range)
 * @param routeCards `routeKey`-style keys of the served Route cards this run has, e.g. `GET /owners/{}`:
 *   not the routes code only calls, which would hide a registration of the same verb and path
 * @param reachedFrom `<routeKey>@<file>` for each Route card the graph reaches from that file (a call
 *   or a registration it did not link to a handler): that line is already on the card, with its reach
 * @param hunks the new-side lines the range changed in each file (#2521): with `changed`, only a registration on one of them is a
 *   candidate, and the others are counted in `outsideChangedLines`. Without it, a range lists each changed file whole and says so
 *   (`changedLinesUnread`)
 */
export function findRouteCandidates(
  sources: StoreSources,
  changed: Iterable<string> | undefined,
  routeCards: ReadonlySet<string>,
  reachedFrom: ReadonlySet<string> = new Set(),
  hunks?: ReadonlyMap<string, LineRanges>
): RouteCandidateResult {
  const wanted = changed ? new Set(changed) : undefined;
  const candidates: RouteCandidate[] = [];
  const notRead: string[] = [];
  let outsideChangedLines = 0;
  for (const file of sources.files) {
    if (wanted && !wanted.has(file)) continue;
    if (!SOURCE_EXT.test(file) || VENDOR_EXCLUDE.test(file) || INFRA_FILE.test(file) || TEST_PATH.test(file)) continue;
    const text = sources.read(file);
    if (text === undefined || text.length > MAX_SOURCE_BYTES) {
      notRead.push(file);
      continue;
    }
    const lines = text.split("\n");
    const changedLines = wanted && hunks ? hunks.get(file) : undefined;
    lines.forEach((raw, i) => {
      const trimmed = raw.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("#") || trimmed.startsWith("*")) return;
      const found: Array<{ receiver: string; method: string; path: string }> = [];
      for (const m of raw.matchAll(REGISTRATION)) found.push({ receiver: m[1], method: m[2].toUpperCase() === "ALL" ? "ANY" : m[2].toUpperCase(), path: m[4] });
      for (const m of raw.matchAll(METHOD_PATTERN)) found.push({ receiver: m[1], method: m[3], path: m[4] });
      for (const m of raw.matchAll(HANDLE_PATH)) found.push({ receiver: m[1], method: "ANY", path: m[3] });
      const onLine = new Set<string>();
      for (const { receiver, method, path } of found) {
        const key = routeKey(`${method} ${path}`);
        // One candidate per route a line registers, however many patterns read it.
        if (onLine.has(`${method} ${path}`)) continue;
        onLine.add(`${method} ${path}`);
        if (key && (routeCards.has(key) || reachedFrom.has(`${key}@${file}`))) continue;
        if (wanted && hunks && !changedInRange(changedLines, i + 1, i + 1)) {
          outsideChangedLines++;
          continue;
        }
        candidates.push({
          file,
          line: i + 1,
          code: trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed,
          method,
          path,
          receiver,
          check: `Read how ${receiver} is created and mounted (a prefix or a base path may change ${path}), and the handler it registers: is this an API operation?`,
        });
      }
    });
  }
  const perFile = new Map<string, number>();
  for (const c of candidates) perFile.set(c.file, (perFile.get(c.file) ?? 0) + 1);
  const byFile = [...perFile].map(([file, n]) => ({ file, candidates: n })).sort((a, b) => b.candidates - a.candidates || a.file.localeCompare(b.file));
  return {
    candidates,
    byFile,
    notRead,
    ...(wanted && hunks ? { outsideChangedLines } : {}),
    ...(wanted && !hunks ? { changedLinesUnread: true as const } : {}),
  };
}
