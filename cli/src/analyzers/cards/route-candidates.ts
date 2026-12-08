/**
 * Route registrations static analysis did not turn into a Route card (#1722).
 *
 * The analyzer reads code statically, so a framework whose routes it does not model (a router
 * object built and mounted at run time, a plugin that registers paths) gives no Route card.
 * Nothing here says such a call is a route and no framework is special-cased: a changed line that
 * calls `<something>.<http verb>("/path", ...)` and has no Route card for that verb and path is
 * listed for the agent, with what it needs to check. The agent reads the code and decides what is
 * an API operation; nothing is staged, and nothing is counted as missing or as drift.
 *
 * Pure: it reads the file list and source text it is given. `codebase_extract` supplies them.
 */
import { routeKey } from "../extraction-plan.js";
import { INFRA_FILE, SOURCE_EXT, VENDOR_EXCLUDE } from "./build.js";
import { TEST_PATH } from "./routes.js";
import type { StoreSources } from "./store-candidates.js";

const MAX_SOURCE_BYTES = 512 * 1024;
const VERBS = "get|post|put|patch|delete|head|options|all";
/** `x.post("/path"` or `x.post('/path'` or a template literal that starts with a slash. */
const REGISTRATION = new RegExp(`\\b([A-Za-z_$][\\w$]*)\\s*\\.\\s*(${VERBS})\\s*\\(\\s*(["'\`])(/[^"'\`]*)\\3`, "gi");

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
  /** Changed source files that were too large or unreadable to scan. */
  notRead: string[];
}

/**
 * @param changed the files the range changed (all source files without a range)
 * @param routeCards `routeKey`-style keys of the Route cards this run has, e.g. `GET /owners/{}`
 */
export function findRouteCandidates(sources: StoreSources, changed: Iterable<string> | undefined, routeCards: ReadonlySet<string>): RouteCandidateResult {
  const wanted = changed ? new Set(changed) : undefined;
  const candidates: RouteCandidate[] = [];
  const notRead: string[] = [];
  for (const file of sources.files) {
    if (wanted && !wanted.has(file)) continue;
    if (!SOURCE_EXT.test(file) || VENDOR_EXCLUDE.test(file) || INFRA_FILE.test(file) || TEST_PATH.test(file)) continue;
    const text = sources.read(file);
    if (text === undefined || text.length > MAX_SOURCE_BYTES) {
      notRead.push(file);
      continue;
    }
    const lines = text.split("\n");
    lines.forEach((raw, i) => {
      const trimmed = raw.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) return;
      for (const m of raw.matchAll(REGISTRATION)) {
        const method = m[2].toUpperCase() === "ALL" ? "ANY" : m[2].toUpperCase();
        const key = routeKey(`${method} ${m[4]}`);
        if (key && routeCards.has(key)) continue;
        candidates.push({
          file,
          line: i + 1,
          code: trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed,
          method,
          path: m[4],
          receiver: m[1],
          check: `Read how ${m[1]} is created and mounted (a prefix or a base path may change ${m[4]}), and the handler it registers: is this an API operation?`,
        });
      }
    });
  }
  return { candidates, notRead };
}
