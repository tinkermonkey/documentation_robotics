/**
 * codebase_query — ask the code graph a question, through DR (#1343).
 *
 * The agent reaches the code graph only through the dr MCP server: the analyzer behind it
 * (codebase-memory-mcp today) is not registered for the agent, because the role it plays is meant
 * to be generic and replaceable. This tool queries the project's own index on the agent's behalf,
 * with the analyzer's project name resolved, and answers as paged JSON rows.
 *
 * One tool, three ways to ask:
 * - `cypher`: a read-only graph query (routes, ADRs, file-to-file imports, callers, anything the
 *   graph holds). Rows come back as arrays under `columns`.
 * - `view: "schema"`: what the graph holds (node labels and edge types with their counts), so a
 *   query can be written without guessing.
 * - `view: "components"` / `"clusters"`: how the analyzer groups the code (component candidates
 *   and call-graph communities), the architecture the review questions ask about.
 *
 * Lists are pages, never cut-offs: `page.total` is the true length, `page.nextOffset` the next
 * call. What the graph says is evidence for the agent to read against the code, never a verdict.
 * Read-only; it needs a usable index (the same rule as codebase_verify) and says so when it has none.
 */

import { z } from "zod";
import { limitArgument } from "../argument-vocabulary.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { pageOf, type ListPage } from "../../core/list-page.js";
import { ArchitectureRequest, LOUVAIN_ASPECT, SYSTEM_STRUCTURE_ASPECT } from "../../analyzers/cards/clusters.js";
import { TEST_CASE_LABEL, TEST_SUITE_LABEL } from "../../analyzers/cards/test-cases.js";
import { CLIError, ErrorCategory } from "../../utils/errors.js";
import { jsonResult, loadModel, rootPathSchema, runTool, type McpToolDefinition } from "./shared.js";
import { analyzerNotFoundError, canonicalRoots, defaultCodebaseToolDeps, refreshIndexCall, requireFreshIndex, staleIndexNote, type CodebaseToolDeps } from "./codebase-shared.js";

/** Entries returned by default. A page size, never a cut-off: `page` gives the true total and the next offset. */
export const QUERY_PAGE_SIZE = 200;
/**
 * The most serialized bytes of rows one answer carries. The transport to the agent refuses a result
 * over 10 MB, so a page that would cross 8 MB comes back shorter: `page.total` stays the true
 * length, `page.nextOffset` the next call, and `more` says why the page is short (#1676).
 */
export const QUERY_BYTE_BUDGET = 8 * 1024 * 1024;
/** How long an architecture view waits for the analyzer to compute it (ms). */
export const ARCHITECTURE_WAIT_MS = 40_000;

/** What an analyzer says when an answer is over the size it can carry. */
const TOO_LARGE = /too large|too big|exceed|over the .*limit|size limit|max(imum)? (message|response|buffer)|\b\d+ ?MB\b/i;

const VIEWS = ["schema", "components", "clusters"] as const;

const LABELS_QUERY = "MATCH (n) RETURN labels(n) AS label, count(*) AS n";
const EDGES_QUERY = "MATCH ()-[r]->() RETURN type(r) AS edge, count(*) AS n";

/**
 * DR's own card labels: extraction and verification read them from the text of the test files
 * (an `it` / `test` call is a TestCase, a `describe` a TestSuite), so the graph has no node for them.
 */
const CARD_ONLY_LABELS = [TEST_CASE_LABEL, TEST_SUITE_LABEL] as const;

/** The graph's own record of a JavaScript or TypeScript test file: a Module the analyzer marks `is_test` (#2451). */
export const TEST_FILES_QUERY = "MATCH (m:Module) WHERE m.is_test = 'true' RETURN m.file_path AS file";

/** The label the query matches on a node pattern, `(t:TestCase)` or `[:TestCase]`, for each card-only label it names. */
const CARD_LABEL_IN_QUERY = new RegExp(`:\\s*\`?(${CARD_ONLY_LABELS.join("|")})\\b`, "g");

/**
 * What to tell the agent when a query names a label that is a card, not a graph label, and found
 * nothing: where the graph does hold the test files, and that the cards come from reading them.
 * Evidence to read, not a rule (#2451).
 */
export function cardLabelNote(cypher: string): string | undefined {
  const named = [...new Set([...cypher.matchAll(CARD_LABEL_IN_QUERY)].map((m) => m[1]))];
  if (named.length === 0) return undefined;
  return (
    `${named.join(" and ")} ${named.length > 1 ? "are" : "is"} not a label in the graph: codebase_extract and codebase_verify make ` +
    `${TEST_CASE_LABEL} and ${TEST_SUITE_LABEL} cards by reading the it()/test() and describe() calls in the test files, so a query can't count them. ` +
    `The graph holds the test files: ${TEST_FILES_QUERY}. Read those files for their cases, or ask codebase_extract for the cards.`
  );
}

const inputSchema = {
  cypher: z
    .string()
    .min(1)
    .optional()
    .describe(
      "A read-only graph query, for example `MATCH (r:Route) RETURN r.name AS route, r.qualified_name AS qn`. Give every returned " +
        "value an `AS` alias (some words, such as from and to, are reserved). Without LIMIT every row comes back, as pages. Not with view."
    ),
  view: z
    .enum(VIEWS)
    .optional()
    .describe(
      "schema: the node labels and edge types the graph holds, with counts. components: the analyzer's component candidates " +
        "(declared modules and communities of files that call and use each other). clusters: communities over the call graph, with " +
        "member counts and top symbols. Not with cypher."
    ),
  limit: limitArgument(`The most rows (or components, clusters) to return (default ${QUERY_PAGE_SIZE}; any size is accepted). A page size, not a cut-off: page.total is the true length.`),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Skip this many: repeat the call with the same arguments and the result's page.nextOffset for the next page."),
  rootPath: rootPathSchema,
};

export type CodebaseQueryArgs = z.infer<z.ZodObject<typeof inputSchema>>;

const EVIDENCE =
  "What the graph holds is evidence, not a verdict: read the code behind a row before you model from it, and treat what the graph " +
  "doesn't show as unchecked, not absent.";

function moreSentence(page: ListPage, byteLimited = false): string | undefined {
  if (page.nextOffset === undefined) return undefined;
  return (
    `Showing ${page.returned} of ${page.total} from ${page.offset}` +
    (byteLimited ? `, fewer than asked for: this answer is held under ${QUERY_BYTE_BUDGET / (1024 * 1024)} MB, which the transport to you can carry` : "") +
    `. For the next page call codebase_query again with the same arguments and offset: ${page.nextOffset}` +
    (byteLimited ? "." : "; limit takes any size, for more at once.")
  );
}

/**
 * The page of `all` the arguments ask for, shortened further when its rows would serialize past
 * `budget` bytes. At least one entry always comes back (an entry bigger than the budget comes alone).
 */
function pageWithinBudget<T>(all: readonly T[], paging: { limit?: number; offset?: number }, budget: number): { items: T[]; page: ListPage; byteLimited: boolean } {
  const first = pageOf(all, paging, QUERY_PAGE_SIZE);
  let bytes = 0;
  let keep = 0;
  for (const item of first.items) {
    const size = JSON.stringify(item).length + 1;
    if (keep > 0 && bytes + size > budget) break;
    bytes += size;
    keep++;
  }
  if (keep === first.items.length) return { ...first, byteLimited: false };
  const items = first.items.slice(0, keep);
  const end = first.page.offset + keep;
  return { items, page: { total: first.page.total, returned: keep, offset: first.page.offset, nextOffset: end }, byteLimited: true };
}

type QueryResult = { columns: string[]; rows: unknown[][] };

function asQueryResult(raw: unknown): QueryResult {
  const r = raw as { columns?: unknown; rows?: unknown } | null;
  if (!r || !Array.isArray(r.columns) || !Array.isArray(r.rows)) {
    throw new CLIError("The analyzer's query returned no columns and rows", ErrorCategory.SYSTEM);
  }
  return { columns: r.columns as string[], rows: r.rows as unknown[][] };
}

/** `["Route"]` as CBM writes a labels cell, read as `Route` (other cells are left as they are). */
function plainLabel(cell: unknown): unknown {
  if (typeof cell !== "string" || !cell.startsWith("[")) return cell;
  try {
    const parsed = JSON.parse(cell) as unknown;
    return Array.isArray(parsed) ? parsed.join(", ") : cell;
  } catch {
    return cell;
  }
}

/** The directories the graph's files sit in, largest first, as component-shaped entries (`basis: directory`). */
async function directoryComponents(
  backend: { query: (root: string, cypher: string, opts: { codebaseRoot: string }) => Promise<unknown> },
  projectRoot: string,
  codebaseRoot: string
): Promise<Array<Record<string, unknown>>> {
  const { rows } = asQueryResult(await backend.query(projectRoot, "MATCH (f:File) RETURN f.file_path AS file", { codebaseRoot }));
  const counts = new Map<string, number>();
  for (const [file] of rows) {
    if (typeof file !== "string" || !file) continue;
    const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".";
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([dir, n]) => ({
      id: `directory:${dir}`,
      label: dir,
      basis: "directory",
      file_count: n,
      role: /(^|\/)(tests?|__tests__|spec)(\/|$)/.test(dir) ? "test" : "non_test",
    }));
}

export function createCodebaseQueryHandler(deps: CodebaseToolDeps = defaultCodebaseToolDeps, byteBudget: number = QUERY_BYTE_BUDGET) {
  return async function codebaseQueryHandler(args: CodebaseQueryArgs): Promise<CallToolResult> {
    return runTool(async () => {
      if ((args.cypher === undefined) === (args.view === undefined)) {
        throw new CLIError("Give exactly one of cypher or view", ErrorCategory.USER, [
          "cypher: a read-only graph query, e.g. MATCH (r:Route) RETURN r.name AS route",
          `view: ${VIEWS.join(", ")}`,
        ]);
      }
      const model = await loadModel(args.rootPath);
      const { projectRoot, codebaseRoot } = await canonicalRoots(model);
      // An index stale only in some source files still answers (#2597): a query names no files, so the answer says which files it may be behind on.
      const { analyzer, index, staleFiles } = await requireFreshIndex(projectRoot, codebaseRoot, deps, "codebase_query", { uncommittedEdits: true, perFile: true });
      const backend = await deps.getAnalyzer(analyzer);
      if (!backend) throw analyzerNotFoundError(analyzer);
      const warning =
        index.state === "fresh-with-uncommitted-edits"
          ? `This answer may miss uncommitted edits: ${index.reason}. Call codebase_index with wait: 30 to re-index them.`
          : index.state === "stale"
            ? `This answer is of the code as the index read it. ${staleIndexNote(staleFiles, {
                refresh: refreshIndexCall(args.rootPath),
                again: "ask again",
                unnamed: "Rows from these files may be out of date, and files added since are missing. ",
              })}`
            : undefined;
      const paging = { limit: args.limit, offset: args.offset };

      if (args.cypher !== undefined) {
        const { columns, rows } = asQueryResult(await backend.query(projectRoot, args.cypher, { codebaseRoot }));
        const { items, page, byteLimited } = pageWithinBudget(rows, paging, byteBudget);
        const more = moreSentence(page, byteLimited);
        const note = rows.length === 0 ? cardLabelNote(args.cypher) : undefined;
        return jsonResult(
          { analyzer, query: args.cypher, columns, rows: items, page, ...(more ? { more } : {}), ...(note ? { note } : {}), ...(warning ? { warning } : {}), evidence: EVIDENCE },
          { compact: true }
        );
      }

      if (args.view === "schema") {
        const labels = asQueryResult(await backend.query(projectRoot, LABELS_QUERY, { codebaseRoot }));
        const edges = asQueryResult(await backend.query(projectRoot, EDGES_QUERY, { codebaseRoot }));
        const byCount = (a: unknown[], b: unknown[]) => Number(b[1]) - Number(a[1]);
        const nodeLabels = labels.rows.map((r) => [plainLabel(r[0]), r[1]]).sort(byCount);
        const edgeTypes = [...edges.rows].sort(byCount);
        return jsonResult(
          {
            analyzer,
            view: "schema",
            node_labels: { columns: ["label", "count"], rows: nodeLabels, total: nodeLabels.length },
            edge_types: { columns: ["edge", "count"], rows: edgeTypes, total: edgeTypes.length },
            next: "Query a label with cypher, for example MATCH (n:Route) RETURN n.name AS name, n.file_path AS file. Node properties include name, qualified_name and file_path.",
            card_labels: `${CARD_ONLY_LABELS.join(" and ")} are not graph labels: they are the cards codebase_extract and codebase_verify make from the test files' it() / describe() calls. The graph holds the files: ${TEST_FILES_QUERY}.`,
            ...(warning ? { warning } : {}),
            evidence: EVIDENCE,
          },
          { compact: true }
        );
      }

      // components / clusters: the analyzer's own groupings, computed in the background.
      const aspect = args.view === "components" ? SYSTEM_STRUCTURE_ASPECT : LOUVAIN_ASPECT;
      if (!backend.withCodeGraph) throw new CLIError(`The ${analyzer} analyzer has no architecture view`, ErrorCategory.USER);
      const outcome = await backend.withCodeGraph(
        projectRoot,
        async (graph) => {
          if (!graph.architecture) throw new CLIError(`The ${analyzer} analyzer has no architecture view`, ErrorCategory.USER);
          return new ArchitectureRequest((a) => graph.architecture!(a), aspect, { maxWaitMs: ARCHITECTURE_WAIT_MS }).result();
        },
        { codebaseRoot }
      );
      if (outcome.status !== "ready" && args.view === "components" && outcome.status === "unavailable" && TOO_LARGE.test(outcome.reason)) {
        // The analyzer's component view is too large to carry whole and takes no bound, so offer the
        // directories the graph's files sit in instead, paged: a coarser answer, said to be one (#1678).
        const fallback = await directoryComponents(backend, projectRoot, codebaseRoot).catch(() => null);
        if (fallback) {
          const { items, page, byteLimited } = pageWithinBudget(fallback, paging, byteBudget);
          const more = moreSentence(page, byteLimited);
          return jsonResult(
            {
              analyzer,
              view: "components",
              components: items,
              page,
              basis_note:
                `The analyzer's own component view is too large to carry for this codebase (${outcome.reason}), so these are the directories its files sit in, ` +
                "with file counts: a coarser grouping, not the analyzer's communities. Ask view: clusters, or cypher over IMPORTS, for how they connect.",
              ...(more ? { more } : {}),
              ...(warning ? { warning } : {}),
              evidence: EVIDENCE,
            },
            { compact: true }
          );
        }
      }
      if (outcome.status !== "ready") {
        throw new CLIError(
          outcome.status === "pending" ? `The analyzer is still computing ${args.view}: ${outcome.reason}` : `The analyzer can't answer ${args.view}: ${outcome.reason}`,
          ErrorCategory.USER,
          outcome.status === "pending"
            ? ["Call codebase_query again with the same arguments in a minute: the analyzer keeps computing."]
            : [
                TOO_LARGE.test(outcome.reason)
                  ? "The analyzer produces this view whole and it is too large to carry for this codebase, so it can't be paged here and nothing was cut off. Ask for less: view: clusters, or cypher over Folder, Package and IMPORTS (for example MATCH (a)-[:IMPORTS]->(b) RETURN DISTINCT a.file_path AS src, b.file_path AS dst), which pages with a true total."
                  : "Ask view: clusters, or cypher over Folder, Package and IMPORTS (for example MATCH (a)-[:IMPORTS]->(b) RETURN DISTINCT a.file_path AS src, b.file_path AS dst), instead.",
              ]
        );
      }
      const result = outcome.result as Record<string, unknown>;
      let entries: unknown[];
      let shape: Record<string, unknown> = {};
      if (args.view === "components") {
        entries = Array.isArray(result.components) ? result.components : [];
        if (result.totals) shape = { analyzer_totals: result.totals };
      } else {
        const table = (result.clusters ?? {}) as { cols?: unknown; rows?: unknown };
        const cols = Array.isArray(table.cols) ? (table.cols as unknown[]).map(String) : [];
        const rows = Array.isArray(table.rows) ? (table.rows as unknown[][]) : [];
        entries = rows.map((row) => Object.fromEntries(cols.map((c, i) => [c, row[i]])));
      }
      const { items, page, byteLimited } = pageWithinBudget(entries, paging, byteBudget);
      const more = moreSentence(page, byteLimited);
      return jsonResult({ analyzer, view: args.view, [args.view!]: items, page, ...shape, ...(more ? { more } : {}), ...(warning ? { warning } : {}), evidence: EVIDENCE }, { compact: true });
    });
  };
}

export const codebaseQueryHandler = createCodebaseQueryHandler();

export const codebaseQueryTool: McpToolDefinition<typeof inputSchema> = {
  name: "codebase_query",
  description:
    "Ask the code graph a question, through DR (the code graph is reached only here, never through the analyzer's own server). " +
    "cypher: a read-only graph query returning rows (routes: MATCH (r:Route) RETURN r.name AS route, r.qualified_name AS qn; ADRs: MATCH (a:ADR) RETURN a.name AS name, a.file_path AS file; " +
    "files that import files: MATCH (a)-[:IMPORTS]->(b) RETURN DISTINCT a.file_path AS src, b.file_path AS dst; counts: MATCH (r:Route) RETURN count(*) AS n; " +
    "callers: MATCH (a)-[:CALLS]->(b) WHERE b.name = 'x' RETURN a.qualified_name AS caller, a.file_path AS file). " +
    "view: schema (the labels and edge types the graph holds, with counts: start here when unsure what to ask), components (component candidates) or clusters (call-graph communities). " +
    `${CARD_ONLY_LABELS.join(" and ")} are extraction's card labels, not graph labels: the graph holds the test files (${TEST_FILES_QUERY}), and extraction reads the cases from them. ` +
    "Needs an index (codebase_index): one stale in some source files still answers, with a warning that names them and the call that refreshes it; no index, or one stale as a whole, refuses. Lists are pages with the true total (page.total) and the next offset, never cut off. " +
    "What the graph shows is evidence to check against the code, not a verdict; read-only.",
  inputSchema,
  writes: () => false,
  handler: codebaseQueryHandler,
};
