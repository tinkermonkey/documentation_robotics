/**
 * McpToolRegistry — registers the DR model tool surface onto an MCP server.
 *
 * Read-only tools: model_list, model_show, model_search, model_stats,
 * model_info, model_trace.
 * Mutation tools: model_add, model_update, model_delete (via MutationHandler).
 * Pipeline tools: model_validate, model_export (via the shared validator
 * pipeline and export handlers).
 * Lifecycle tools: model_reload (force a full re-read from disk).
 * Report tools: model_reports (write the README and layer reports as files, on request).
 * Changeset tools: changeset_list, changeset_show (via StagingAreaManager).
 * Change-modeling tools (docs/CHANGE_MODELING.md): changeset_create, changeset_activate,
 * changeset_deactivate, relationship_add, relationship_delete, spec_type, changeset_impact,
 * changeset_brief, changeset_verify, changeset_adopt_source_references (copies verify's missing
 * source references onto the plan), gap_accept and gap_reopen (accepted gaps). Apply is not exposed.
 * Landing (changeset-commit.ts): changeset_commit lands one or several staged changesets when the
 * user asks in the conversation (git and the pull request are the gate: no dialog, no token). It is
 * refused in changeset-only mode and is never on DrBot's allowlists. changeset_commit_preview is the
 * read-only dry run; it isn't on them either.
 * Changeset editing (changeset-editing.ts): changeset_update, changeset_unstage, and
 * changeset_discard (requires confirm: true; it deletes the staged changes).
 * Chat tools: chat_status, chat_launch (via the coding-agents chat clients).
 * Codebase tools: codebase_index (starts a background index and returns at once; poll with
 * status: true), codebase_verify (the code against the model's api, data-store, technology and testing layers). Neither writes the model.
 * codebase_extract reads the code into cards with evidence and suggestions; the agent decides, and what it decides is staged in an as-built changeset (never the base).
 * codebase_query asks the code graph (a read-only graph query, the graph's schema, the analyzer's components and clusters) through DR: the agent never reaches the analyzer's own server.
 * tier1_status says whether Tier 1 is on for the checkout, and its spend; probe: true tests it.
 * Annotation tools: annotation_list, annotation_get, annotation_create,
 * annotation_update, annotation_delete, annotation_reply (via AnnotationStore),
 * mirroring the REST server's /api/annotations/* endpoints.
 * Project tools (project-tools.ts): project_init (create a model, no prompts) and
 * project_upgrade (preview a spec migration; apply it with apply: true).
 * Review tools: review_open (a viewer link to a changeset) and viewer_link (a link to anything in the model); both start the central process when none runs.
 * Project tools: project_status (where the repo stands with DR, and the next step).
 *
 * In the central process (issue 1279) each MCP session registers its own copy with its
 * `McpSession`: every call runs in the session's checkout and environment, and every result names
 * the `project` and `checkout` it resolved to (withResultCheckout), in this dispatch, not per tool.
 */

import { z, type ZodRawShape } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestId } from "@modelcontextprotocol/sdk/types.js";
import { isTelemetryEnabled, startActiveSpan } from "../telemetry/index.js";
import { acceptShortenedIds, collectingShortenedIdNotes } from "./shortened-ids.js";
import { ARGUMENT_NOTES, ARGUMENT_NOTES_KEY, argumentRefusal, normalizeToolArguments, unknownArgumentsMessage, type ArgumentRefusal } from "./strict-schema.js";
import {
  annotationCreateTool,
  annotationDeleteTool,
  annotationGetTool,
  annotationListTool,
  annotationReplyTool,
  annotationUpdateTool,
  changesetActivateTool,
  changesetBriefTool,
  changesetCreateTool,
  changesetDeactivateTool,
  changesetImpactTool,
  changesetOverlapsTool,
  changesetMergeTool,
  changesetListTool,
  changesetShowTool,
  chatLaunchTool,
  chatStatusTool,
  modelAddTool,
  modelDeleteTool,
  modelExportTool,
  modelInfoTool,
  modelListTool,
  modelReloadTool,
  modelReportsTool,
  modelSearchTool,
  modelShowTool,
  modelStatsTool,
  modelTraceTool,
  modelUpdateTool,
  modelValidateTool,
  relationshipAddTool,
  relationshipDeleteTool,
  specTypeTool,
  type McpToolDefinition,
} from "./tools/index.js";
import { changesetDiscardTool, changesetUnstageTool, changesetUpdateTool } from "./tools/index.js";
import { changesetAdoptSourceReferencesTool, changesetAdoptUnplannedTool, changesetVerifyTool } from "./tools/index.js";
import { projectInitTool, projectUpgradeTool } from "./tools/index.js";
import { codebaseIndexTool, codebaseQueryTool, codebaseTestsTool, codebaseVerifyTool } from "./tools/index.js";
import { changesetCommitTool, changesetCommitPreviewTool } from "./tools/index.js";
import { reviewOpenTool, viewerLinkTool } from "./tools/index.js";
import { projectStatusTool } from "./tools/index.js";
import { projectListTool } from "./tools/index.js";
import { codebaseExtractTool, tier1StatusTool } from "./tools/index.js";
import { gapAcceptTool, gapReopenTool } from "./tools/index.js";
import { errorResult, loadModel, rootPathSchema } from "./tools/shared.js";
import { namedChangesetNote, writeChangesetSchema } from "./tools/changeset-shared.js";
import { CLIError, ErrorCategory } from "../utils/errors.js";
import { changesetOnlyRefusal } from "./changeset-only.js";
import { CHAT_PROJECT_ROOT_ENV, chatToolRefusal } from "../coding-agents/chat-guard.js";
import { DR_MCP_CHANGESET_TOOLS, DR_MCP_READ_TOOLS } from "../coding-agents/drbot-mcp.js";
import { autoIndexIfMissing } from "./auto-index.js";
import {
  currentMcpSession,
  currentProjectRoot,
  disagreementNote,
  rootPathRefusal,
  runInMcpSession,
  unnamedCheckoutRefusal,
  whenProjectRootSettled,
} from "./project-root.js";
import { currentWriter, runAsWriter } from "../core/changeset-write-activity.js";
import type { McpSession } from "./mcp-session.js";
import { runWithSessionEnv, sessionEnv } from "../core/session-env.js";
import type { McpResultCheckout } from "../server/central-mcp-contract.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { countToolCall } from "./tool-calls-in-flight.js";
import { withWritingTool } from "../utils/running-code.js";

const MODEL_TOOLS: McpToolDefinition[] = [
  modelListTool,
  modelShowTool,
  modelSearchTool,
  modelStatsTool,
  modelInfoTool,
  modelTraceTool,
  modelAddTool,
  modelUpdateTool,
  modelDeleteTool,
  modelValidateTool,
  modelExportTool,
  modelReloadTool,
  modelReportsTool,
  changesetListTool,
  changesetShowTool,
  changesetCreateTool,
  changesetActivateTool,
  changesetDeactivateTool,
  relationshipAddTool,
  relationshipDeleteTool,
  specTypeTool,
  changesetImpactTool,
  changesetOverlapsTool,
  changesetMergeTool,
  changesetBriefTool,
  chatStatusTool,
  chatLaunchTool,
  annotationListTool,
  annotationGetTool,
  annotationCreateTool,
  annotationUpdateTool,
  annotationDeleteTool,
  annotationReplyTool,
  changesetUpdateTool,
  changesetUnstageTool,
  changesetDiscardTool,
  changesetVerifyTool,
  changesetAdoptSourceReferencesTool,
  changesetAdoptUnplannedTool,
  projectInitTool,
  projectUpgradeTool,
  codebaseIndexTool,
  codebaseVerifyTool,
  changesetCommitTool,
  changesetCommitPreviewTool,
  reviewOpenTool,
  viewerLinkTool,
  projectStatusTool,
  projectListTool,
  codebaseExtractTool,
  gapAcceptTool,
  gapReopenTool,
  tier1StatusTool,
  codebaseQueryTool,
  codebaseTestsTool,
];

/** Every tool the registry registers, with its input schema (what a contract test walks). */
export function registeredTools(): readonly McpToolDefinition[] {
  return MODEL_TOOLS;
}

/** Names of every tool the registry registers. */
export function registeredToolNames(): string[] {
  return MODEL_TOOLS.map((tool) => tool.name);
}

export { unknownArgumentsMessage };

/** A tool's arguments and the optional rootPath every tool takes. */
function withRootPath(shape: ZodRawShape): ZodRawShape {
  return "rootPath" in shape ? shape : { ...shape, rootPath: rootPathSchema };
}

/**
 * The schema a tool is registered with: its arguments plus the optional rootPath every tool takes,
 * strict, so tools/list says no other argument is accepted and a call with one is refused with
 * unknownArgumentsMessage.
 *
 * Its parse first reads the call through normalizeToolArguments: a null argument is absent, and a
 * name the tool doesn't take but knows a synonym for is read as the canonical one, with a note the
 * registry puts on the result (withArgumentNotes). The schema itself, and so tools/list, is the
 * strict object of the canonical names: nothing is renamed.
 */
export function registeredInputSchema(toolName: string, shape: ZodRawShape) {
  const full = withRootPath(shape);
  const accepted = Object.keys(full);
  const schema = z.strictObject(full, {
    error: (issue) =>
      issue.code === "unrecognized_keys" ? unknownArgumentsMessage(toolName, accepted, issue.keys, full) : undefined,
  });
  const run = schema._zod.run;
  schema._zod.run = (payload, ctx) => {
    const { args, notes } = normalizeToolArguments(toolName, payload.value, accepted, full);
    // A call with no `arguments` at all is a call with none: a tool that needs none answers it, one that needs some names them.
    payload.value = readStringBooleans(full, args === undefined ? {} : args);
    const noted = (result: typeof payload) => {
      if (notes.length > 0 && result.value !== null && typeof result.value === "object") {
        Object.defineProperty(result.value, ARGUMENT_NOTES, { value: notes, enumerable: false });
      }
      return result;
    };
    const result = run(payload, ctx);
    return result instanceof Promise ? result.then(noted) : noted(result);
  };
  return schema;
}

/** Where deferredInputSchema leaves the refusal of a call on the arguments it hands the tool callback. */
const INPUT_REFUSAL = Symbol.for("dr.mcp.inputRefusal");

/**
 * The schema the server registers a tool with (#2590): registeredInputSchema, whose failed parse is
 * not a failure to the SDK. The SDK answers a call whose arguments fail its schema with its own
 * `Input validation error` text, outside the tools' shared error shape; here the refusal (what
 * argumentRefusal makes of the issues: an argument the tool doesn't take, a wrong type, a missing
 * argument, a bad key inside a list item) rides on the arguments the callback gets, and the callback
 * answers it through errorResult (inputRefusalOf). tools/list is unchanged: the JSON schema is the
 * strict one, and registeredInputSchema itself still fails, for the tests and callers that parse.
 */
export function deferredInputSchema(toolName: string, shape: ZodRawShape) {
  const schema = registeredInputSchema(toolName, shape);
  const full = withRootPath(shape);
  const run = schema._zod.run;
  schema._zod.run = (payload, ctx) => {
    const sent = payload.value;
    const defer = (result: typeof payload) => {
      if (result.issues.length === 0) return result;
      const issues = result.issues.map((issue) => z.core.util.finalizeIssue(issue, ctx, z.core.config()));
      // What the callback still needs of the call: the folder it was for, so the answer names the checkout.
      const rootPath = isRecord(sent) ? sent.rootPath : undefined;
      const refused: Record<string | symbol, unknown> = typeof rootPath === "string" ? { rootPath } : {};
      Object.defineProperty(refused, INPUT_REFUSAL, { value: argumentRefusal(toolName, full, issues), enumerable: false });
      result.issues = [];
      result.value = refused;
      return result;
    };
    const result = run(payload, ctx);
    return result instanceof Promise ? result.then(defer) : defer(result);
  };
  return schema;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The refusal a deferredInputSchema parse left on a call's arguments, as the error the shared error
 * path answers (`error`, category user, `suggestions`), or undefined when the arguments parsed.
 */
export function inputRefusalOf(args: unknown): CLIError | undefined {
  const refusal = isRecord(args) ? (args as Record<symbol, unknown>)[INPUT_REFUSAL] : undefined;
  if (!refusal) return undefined;
  const { message, suggestions } = refusal as ArgumentRefusal;
  return new CLIError(message, ErrorCategory.USER, suggestions);
}

/**
 * A boolean sent as the string "true" or "false" (some clients stringify every argument) is read as the
 * boolean, for a field that takes a boolean and does not take that string: a field that accepts the
 * string (a plain string, an enum holding it) is left as sent.
 */
export function readStringBooleans(shape: ZodRawShape, args: unknown): unknown {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
  let out: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(args)) {
    if (value !== "true" && value !== "false") continue;
    const field = Object.hasOwn(shape, key) ? shape[key] : undefined;
    if (!field) continue;
    const asBoolean = value === "true";
    if (z.safeParse(field, value).success || !z.safeParse(field, asBoolean).success) continue;
    out ??= { ...(args as Record<string, unknown>) };
    out[key] = asBoolean;
  }
  return out ?? args;
}

/** The notes a parse left on the arguments it returned (none when it read no synonym). */
export function argumentNotesOf(args: unknown): string[] {
  const notes = args !== null && typeof args === "object" ? (args as Record<symbol, unknown>)[ARGUMENT_NOTES] : undefined;
  return Array.isArray(notes) ? (notes as string[]) : [];
}

/**
 * A tool result that also says which synonyms the call used: `argumentNotes`, first in a JSON object
 * result, else a text line of their own (an error's text is not JSON).
 */
export function withArgumentNotes(result: CallToolResult, notes: string[]): CallToolResult {
  if (notes.length === 0) return result;
  const content = [...(result.content ?? [])];
  const first = content[0];
  if (first?.type === "text" && first.text.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(first.text);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && !(ARGUMENT_NOTES_KEY in parsed)) {
        const rest = first.text.slice(1);
        const empty = Object.keys(parsed).length === 0;
        content[0] = {
          ...first,
          text: first.text.startsWith("{\n")
            ? `{\n  "${ARGUMENT_NOTES_KEY}": ${JSON.stringify(notes)},${rest}`
            : `{"${ARGUMENT_NOTES_KEY}":${JSON.stringify(notes)}${empty ? "" : ","}${rest}`,
        };
        return { ...result, content };
      }
    } catch {
      // Not JSON after all: the notes go in a text line.
    }
  }
  content.push({ type: "text", text: notes.join("\n") });
  return { ...result, content };
}

/** The `_meta` key a tool result carries its checkout under, beside the `project` and `checkout` fields. */
export const RESULT_CHECKOUT_META = "dr/checkout";

/** The session's `warning` and `note`, JSON-encoded, for those the tool's own result doesn't already carry. */
function sessionFields(named: { warning?: string; note?: string }, fields: Record<string, unknown>): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (named.warning && !("warning" in fields)) out.push(["warning", JSON.stringify(named.warning)]);
  if (named.note && !("note" in fields)) out.push(["note", JSON.stringify(named.note)]);
  return out;
}

/**
 * Names the checkout a call resolved to on its result: `project`, `checkout` and `branch` as the first
 * fields of a JSON object result (unless the tool set them itself), else as a text item of their
 * own; and under `_meta["dr/checkout"]` either way. A checkout the registry doesn't know is named
 * as null.
 */
export function withResultCheckout(result: CallToolResult, ref: McpResultCheckout | null, unregistered?: string): CallToolResult {
  // The branch beside the checkout key (#1422): `main` names a project's primary folder, not a branch.
  const named: { project: string | null; checkout: string | null; branch?: string | null; warning?: string; note?: string } = {
    project: ref?.project ?? null,
    checkout: ref?.checkout ?? null,
    ...(ref === null || ref.branch !== undefined ? { branch: ref?.branch ?? null } : {}),
    ...(ref?.warning ? { warning: ref.warning } : {}),
    ...(ref?.note ? { note: ref.note } : {}),
    ...(ref === null && unregistered ? { note: unregistered } : {}),
  };
  const meta = { ...(result._meta ?? {}), [RESULT_CHECKOUT_META]: named };
  const content = [...(result.content ?? [])];
  const first = content[0];
  let merged = false;
  if (first?.type === "text" && first.text.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(first.text);
    } catch {
      parsed = undefined;
    }
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const fields = parsed as Record<string, unknown>;
      // A `project` that is an object is the tool's own data (model_stats: the model's name and dates),
      // not the farm project: that answer still needs its checkout and branch (#2457).
      if ("checkout" in fields || typeof fields.project === "string" || fields.project === null) {
        merged = true; // The tool names them itself (project_status, project_list).
        // The warning and note are the session's, not the tool's: they still go first. A tool that
        // names the checkout itself says itself how to register it.
        const extras = sessionFields(ref === null ? {} : named, fields);
        if (extras.length > 0) {
          const rest = first.text.slice(1);
          const empty = Object.keys(fields).length === 0;
          content[0] = {
            ...first,
            text: first.text.startsWith("{\n")
              ? `{\n${extras.map(([k, v]) => `  "${k}": ${v},`).join("\n")}${rest}`
              : `{${extras.map(([k, v]) => `"${k}":${v}`).join(",")}${empty ? "" : ","}${rest}`,
          };
        }
      } else {
        // Insert the fields after the opening brace, keeping the tool's own layout.
        const p = "project" in fields ? "" : `"project":${JSON.stringify(named.project)},`;
        const c = JSON.stringify(named.checkout);
        // A tool with a `branch` field of its own keeps it: a second key would shadow it.
        const b = "branch" in named && !("branch" in fields) ? JSON.stringify(named.branch) : undefined;
        const extras = sessionFields(named, fields);
        const rest = first.text.slice(1);
        const empty = Object.keys(fields).length === 0;
        const text = first.text.startsWith("{\n")
          ? `{\n${p ? `  ${p.replace(":", ": ")}\n` : ""}  "checkout": ${c},${b !== undefined ? `\n  "branch": ${b},` : ""}${extras.map(([k, v]) => `\n  "${k}": ${v},`).join("")}${rest}`
          : `{${p}"checkout":${c}${b !== undefined ? `,"branch":${b}` : ""}${extras.map(([k, v]) => `,"${k}":${v}`).join("")}${empty ? "" : ","}${rest}`;
        content[0] = { ...first, text };
        merged = true;
      }
    }
  }
  if (!merged) content.push({ type: "text", text: JSON.stringify(named) });
  return { ...result, content, _meta: meta };
}

export interface RegisterToolsOptions {
  /**
   * The MCP session the server serves (the central process gives each its own): every call runs
   * in it, so it resolves the session's checkout and runs under the session's environment, and
   * its result names the checkout.
   */
  session?: McpSession;
}

export class McpToolRegistry {
  /** Registers every model tool onto the given MCP server instance. */
  registerAll(server: McpServer, options: RegisterToolsOptions = {}): void {
    const session = options.session;
    for (const tool of MODEL_TOOLS) {
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: deferredInputSchema(tool.name, tool.inputSchema),
          ...(tool._meta ? { _meta: tool._meta } : {}),
        },
        (args: Parameters<typeof tool.handler>[0], extra?: { requestId?: RequestId; signal?: AbortSignal }) => {
          const call = () => startActiveSpan(
            `mcp.tool.${tool.name}`,
            async (span) => {
              // The client initialized or said its roots changed: ask for them on this call's own
              // stream (relatedRequestId), which a streamable-HTTP client is sure to be reading.
              if (session?.root.needsRoots && server.server.getClientCapabilities()?.roots) {
                await session.root.follow(() =>
                  server.server.listRoots(undefined, extra?.requestId !== undefined ? { relatedRequestId: extra.requestId } : undefined)
                );
              }
              // Tools that don't load the model still read the session's project, so wait until
              // the client's roots have settled which project that is.
              await whenProjectRootSettled();
              // A server the viewer's chat started (DR_CHAT_MODE) refuses, itself, a tool outside
              // the chat's mode and any rootPath but the served project (coding-agents/chat-guard.ts).
              // Changeset-only mode (DR_CHANGESET_ONLY): refuse base-model writes up front.
              // A rootPath that is not there is refused before anything runs (#2312). Calls with no
              // rootPath go on: where they act is the session's root.
              const rootPath = (args as { rootPath?: string }).rootPath;
              const env = sessionEnv();
              const unusable =
                chatToolRefusal(
                  tool.name,
                  rootPath,
                  env[CHAT_PROJECT_ROOT_ENV]?.trim() || currentProjectRoot().root,
                  { read: DR_MCP_READ_TOOLS, staging: DR_MCP_CHANGESET_TOOLS },
                  env
                ) ??
                inputRefusalOf(args) ??
                (await rootPathRefusal(rootPath));
              // With no rootPath, when the call could mean another checkout (the session's folders
              // disagree, #2341, or the repository has more than one worktree, #2701), a call that
              // writes, stages or indexes is refused and a read says which checkout it read.
              const disagreement = !unusable && rootPath === undefined ? await currentMcpSession().checkoutDisagreement() : undefined;
              const unnamed = disagreement && tool.writes(args) ? unnamedCheckoutRefusal(tool.name, disagreement) : undefined;
              const refusal = unusable ?? unnamed ?? (await changesetOnlyRefusal(tool.name, rootPath, loadModel, env, (args as { changeset?: string }).changeset));
              // A checkout with a model and no code index (a new worktree) starts its index job,
              // without waiting for it (mcp/auto-index.ts). codebase_index does its own. Never in a
              // checkout the session can't be sure of: an index is a write (#2341).
              if (!refusal && !disagreement && tool.name !== "codebase_index") void autoIndexIfMissing(rootPath);
              // The untruncated id of a name too long for an id is read as the stored one, in the
              // arguments here and in a batch file as it is read (#2248).
              const idNotes = refusal ? [] : await acceptShortenedIds(args, rootPath);
              const handled = refusal
                ? errorResult(refusal)
                : await collectingShortenedIdNotes(idNotes, () =>
                    withWritingTool(tool.name, () => tool.handler(args, { server: server.server, requestId: extra?.requestId, signal: extra?.signal }))
                  );
              const named = (args as { changeset?: string }).changeset;
              const namedNotes = !refusal && named && tool.inputSchema.changeset === writeChangesetSchema ? [namedChangesetNote(named)] : [];
              const noted = withArgumentNotes(handled, [...argumentNotesOf(args), ...idNotes, ...namedNotes]);
              let result = noted;
              if (session) {
                let ref = await session.checkoutFor(rootPath);
                let unregistered = ref ? undefined : await session.registrationNote(rootPath);
                if (ref && unnamed) {
                  // The refusal says it all; the session's note is about a call that ran.
                  ref = { ...ref, warning: undefined, note: undefined };
                } else if (disagreement && !unnamed) {
                  const note = disagreementNote(disagreement);
                  if (!ref) unregistered = unregistered ? `${note} ${unregistered}` : note;
                  else if (!ref.warning && !ref.note) ref = { ...ref, note };
                }
                result = withResultCheckout(noted, ref, unregistered);
              }
              if (isTelemetryEnabled && result?.isError) {
                const firstContent = result.content?.[0];
                const message =
                  firstContent?.type === "text" ? firstContent.text : "Tool returned an error";
                span.setStatus({ code: 2, message });
              }
              return result;
            },
            { "mcp.tool.name": tool.name }
          );
          // Every write the call makes is this session's (changeset-write-activity.ts). A server
          // without sessions serves one client from its own process: the process is the writer.
          const writer = session?.writer ?? currentWriter();
          return countToolCall(() =>
            runAsWriter(writer, () =>
              session ? runInMcpSession(session.root, () => runWithSessionEnv(session.env, call)) : call()
            ),
            tool.name
          );
        }
      );
    }
  }
}
