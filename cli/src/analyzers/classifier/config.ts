/**
 * Tier 1's opt-in: `.dr/analyzers/<analyzer>/tier1.json` (TIER1_DESIGN.md section 2).
 *
 * Without the file Tier 1 is off, whatever credentials the environment holds. The file names the
 * provider and model and may hold keys; the main protection is that `.dr/` is git-ignored
 * (`ensureDotDrIgnored`, run by `dr init`, `dr upgrade` and `dr analyzer tier1 enable`). These
 * checks are defence in depth, run every time the file is read:
 *
 * - **No key where git would add it.** `writeTier1File`, the only writer, writes no file holding a
 *   key where git would add it, or where there is a `.git` and git couldn't say (`keyRisk`). A
 *   read of such a file warns: it can get there later (`git init`, a changed ignore rule).
 * - **Not tracked.** If git tracks the file (from the project root, and from the codebase root when
 *   it differs), Tier 1 refuses it: the keys are in the history. `enable` refuses to write when git
 *   tracks anything in the analyzer's folder (`trackedUnder`).
 * - **No symbolic links.** Through a link (`.dr`, `.dr/analyzers`, the analyzer's folder or the
 *   file) the file could live in a tracked folder the checks of its own path don't see: refused for
 *   reads and writes (`symlinkOnPath`).
 * - **Permissions.** Keys in a file readable by group or others are refused (chmod 600); without
 *   keys a loose mode is a warning. Windows has no POSIX mode bits: the check is skipped, and said.
 * - **Credentials.** Per credential, the file's value, else the provider's environment variable
 *   (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`). The CLI reads no `.env` file.
 *
 * Keys never leave this module in a form that prints: {@link Tier1Credentials} keeps them in a
 * private field, and its JSON and inspect forms name only where each came from. No message built
 * here quotes the file's content. No MCP tool writes this file.
 */
import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { inspect } from "node:util";
import { z } from "zod";
import { credentialEnv, providerNames, registeredModels, resolveModel, type RegisteredModel } from "./decision-model/registry.js";
import { isUpstreamSlug, OPENROUTER, openRouterAliasHint } from "./decision-model/adapters/openrouter.js";
import type { Thresholds } from "./bands.js";
import { gitAddRisk, isSymbolicLink } from "../../core/dot-dr-ignore.js";

export const TIER1_CONFIG_FILE = "tier1.json";
export const DEFAULT_MONTHLY_CAP_USD = 20;
export const DEFAULT_CONCURRENCY = 4;
export const MAX_CONCURRENCY = 16;

/** Providers the config shape knows. */
export const KNOWN_PROVIDERS = ["cloudflare-workers-ai", "openrouter"] as const;

/** Where Tier 1 keeps its per-checkout state. */
export interface Tier1Paths {
  /** The project root. */
  root: string;
  /** `.dr/analyzers/<analyzer>` */
  dir: string;
  /** `tier1.json` */
  config: string;
  /** `tier1-cache/` */
  cache: string;
  /** `tier1-spend.jsonl` */
  ledger: string;
  /** `classify/`: one folder per `dr analyzer classify` run. */
  runs: string;
  /** The config file relative to the project root, for messages. */
  configRelative: string;
}

export function tier1Paths(projectRoot: string, analyzer: string): Tier1Paths {
  if (!analyzer || /[\\/]/.test(analyzer) || analyzer.includes("..")) throw new Error(`Invalid analyzer name: ${analyzer}`);
  const dir = path.join(projectRoot, ".dr", "analyzers", analyzer);
  return {
    root: projectRoot,
    dir,
    config: path.join(dir, TIER1_CONFIG_FILE),
    cache: path.join(dir, "tier1-cache"),
    ledger: path.join(dir, "tier1-spend.jsonl"),
    runs: path.join(dir, "classify"),
    configRelative: path.posix.join(".dr", "analyzers", analyzer, TIER1_CONFIG_FILE),
  };
}

const Probability = z.number().min(0).max(1);

/**
 * `mode` in tier1.json: `auto` (the default, also written as no `mode`) and `suggest` mean the same
 * since #1492: Tier 1 only suggests, and stages and hides nothing without the agent. Both are read
 * so a tier1.json written before still loads; there is no stage or hide mode to force.
 */
export const TIER1_MODE_SETTINGS = ["auto", "suggest"] as const;
export type Tier1ModeSetting = (typeof TIER1_MODE_SETTINGS)[number];
/** Modes an older CLI wrote (it staged or hid Tier 1's answers itself). Read, and run as `suggest` with a notice. */
const LEGACY_TIER1_MODES = ["stage", "hide"] as const;

/**
 * The `openrouter` block. `only` names the upstreams allowed to receive card text (decision 11);
 * `allowFallbacks` and `dataCollection` may be written, but only as the values every request sends
 * anyway (false and "deny"): they are guarantees, not settings.
 */
const OpenRouterSchema = z
  .object({
    only: z.array(z.string().min(1)).min(1),
    allowFallbacks: z.boolean().optional(),
    dataCollection: z.enum(["deny", "allow"]).optional(),
    zdr: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    v.only.forEach((slug, i) => {
      if (!isUpstreamSlug(slug)) {
        ctx.addIssue({ code: "custom", path: ["only", i], message: "expected an OpenRouter provider slug, lowercase (cloudflare, deepinfra/fp8, primeintellect, typesafe)" });
      }
    });
    if (v.allowFallbacks === true) {
      ctx.addIssue({ code: "custom", path: ["allowFallbacks"], message: "must be false (or left out): Tier 1 never lets OpenRouter fall back to other upstreams" });
    }
    if (v.dataCollection === "allow") {
      ctx.addIssue({ code: "custom", path: ["dataCollection"], message: 'must be "deny" (or left out): Tier 1 sends card text only to upstreams that don\'t collect it' });
    }
  });

const FileSchema = z
  .object({
    version: z.literal(1),
    provider: z.string().min(1),
    model: z.string().min(1),
    credentials: z.record(z.string(), z.string()).optional(),
    monthlyCapUsd: z.number().finite().min(0).optional(),
    concurrency: z.number().int().min(1).max(MAX_CONCURRENCY).optional(),
    openrouter: OpenRouterSchema.optional(),
    thresholds: z.object({ layer: Probability, type: Probability, none: Probability }).partial().optional(),
    // applyNotElement is read and ignored since #1492: Tier 1 never records a not-element without the agent.
    debug: z.object({ applyNotElement: z.boolean().optional() }).optional(),
    mode: z.enum([...TIER1_MODE_SETTINGS, ...LEGACY_TIER1_MODES]).optional(),
  })
  .passthrough()
  .superRefine((v, ctx) => {
    if (v.provider === "openrouter" && !v.openrouter?.only?.length) {
      ctx.addIssue({ code: "custom", path: ["openrouter", "only"], message: "openrouter.only must name the upstreams allowed to receive card text" });
    }
  });

function legacyMode(mode: string): mode is (typeof LEGACY_TIER1_MODES)[number] {
  return (LEGACY_TIER1_MODES as readonly string[]).includes(mode);
}

const TOP_LEVEL_KEYS = new Set(["version", "provider", "model", "credentials", "monthlyCapUsd", "concurrency", "openrouter", "thresholds", "debug", "mode"]);

/** `tier1.json` as Tier 1 runs with it: defaults filled in, credentials out (see {@link Tier1Credentials}). */
export interface Tier1Config {
  version: 1;
  provider: string;
  model: string;
  monthlyCapUsd: number;
  concurrency: number;
  openrouter?: z.infer<typeof OpenRouterSchema>;
  thresholds?: Partial<Thresholds>;
  debug?: { applyNotElement?: boolean };
  /** {@link TIER1_MODE_SETTINGS}; absent means `auto`. */
  mode?: Tier1ModeSetting;
  /** Credential names the file holds a value for (never the values). */
  fileCredentials: string[];
}

/**
 * A provider's credentials, resolved. The values sit in a private field: `JSON.stringify` and
 * `inspect` show only where each came from, so a config logged by mistake leaks nothing.
 */
export class Tier1Credentials {
  readonly #values: Record<string, string>;
  /** Credential name -> where its value came from: `tier1.json` or an environment variable's name. */
  readonly sources: Readonly<Record<string, string>>;

  constructor(values: Record<string, string>, sources: Record<string, string>) {
    this.#values = { ...values };
    this.sources = Object.freeze({ ...sources });
  }

  /** The values, for handing to the adapter factory and nothing else. */
  reveal(): Record<string, string> {
    return { ...this.#values };
  }

  /** The last four characters of a non-secret identifier (the Cloudflare account id), for the notice. */
  tail(name: string): string | undefined {
    const v = this.#values[name];
    return v ? v.slice(-4) : undefined;
  }

  toJSON(): { sources: Record<string, string> } {
    return { sources: { ...this.sources } };
  }

  [inspect.custom](): string {
    return `Tier1Credentials { ${Object.entries(this.sources)
      .map(([k, s]) => `${k}: from ${s}`)
      .join(", ")} }`;
  }
}

export type ResolvedTier1 =
  | { state: "off"; paths: Tier1Paths; reason: string; /** Provider variables set in the environment and unused. */ envSet: string[] }
  | { state: "misconfigured"; paths: Tier1Paths; reason: string; warnings: string[] }
  | { state: "no-credentials"; paths: Tier1Paths; config: Tier1Config; reason: string; missing: string[]; warnings: string[] }
  | {
      state: "ready";
      paths: Tier1Paths;
      config: Tier1Config;
      model: RegisteredModel;
      credentials: Tier1Credentials;
      warnings: string[];
    };

export type GitRunner = (cwd: string, args: string[]) => { status: number | null; stdout: string } | null;

export interface ResolveTier1Options {
  /** The environment credentials are read from; default `process.env`. Tests pass their own. */
  env?: Record<string, string | undefined>;
  /** The platform the permission check runs for; default `process.platform`. */
  platform?: NodeJS.Platform;
  /** The codebase root, when it differs from the project root: the tracked check runs there too. */
  codebaseRoot?: string;
  git?: GitRunner;
}

/** A git runner whose calls give up after `timeoutMs` (a call that fails or times out returns null). */
export function gitWithTimeout(timeoutMs: number): GitRunner {
  return (cwd, args) => {
    try {
      const r = spawnSync("git", args, { cwd, stdio: "pipe", encoding: "utf-8", timeout: timeoutMs });
      if (r.error) return null;
      return { status: r.status, stdout: r.stdout ?? "" };
    } catch {
      return null;
    }
  };
}

export const defaultGit: GitRunner = gitWithTimeout(10_000);

/** True when git tracks `file` in the repository at `root`. */
export function isTrackedByGit(file: string, root: string, git: GitRunner = defaultGit): boolean {
  const r = git(root, ["ls-files", "--error-unmatch", "--", file]);
  return r?.status === 0;
}

/**
 * Files git tracks under `.dr/analyzers/<analyzer>/` (tier1.json among them), from each root.
 * `enable` refuses to write keys next to tracked files: an ignore rule doesn't untrack them.
 */
export function trackedUnder(paths: Tier1Paths, roots: readonly string[], git: GitRunner = defaultGit): string[] {
  const out = new Set<string>();
  for (const root of new Set(roots)) {
    const r = git(root, ["ls-files", "--", paths.dir]);
    if (r?.status === 0) for (const line of r.stdout.split("\n")) if (line.trim()) out.add(line.trim());
  }
  return [...out].sort();
}

/**
 * The first symbolic link on the way to `tier1.json` (`.dr`, `.dr/analyzers`, the analyzer's
 * folder, the file itself), relative to the project root, or null. Through a link the file can
 * live in a tracked folder, where the tracked and ignored checks of its own path see nothing, so
 * Tier 1 neither reads nor writes it through one.
 */
export async function symlinkOnPath(paths: Tier1Paths): Promise<string | null> {
  const dotDr = path.join(paths.root, ".dr");
  for (const p of [dotDr, path.join(dotDr, "analyzers"), paths.dir, paths.config]) {
    try {
      if ((await lstat(p)).isSymbolicLink()) return path.relative(paths.root, p) || p;
    } catch {
      return null; // a missing step: nothing below it exists to be linked
    }
  }
  return null;
}

function symlinkMessage(link: string): string {
  return `${link} is a symbolic link, so Tier 1 won't read or write tier1.json through it (git's tracked and ignored checks can't vouch for where it really lives): replace it with a regular ${link.endsWith(TIER1_CONFIG_FILE) ? "file" : "folder"}`;
}

/** Throws when the way to `tier1.json` goes through a symbolic link. */
export async function assertNoSymlink(paths: Tier1Paths): Promise<void> {
  const link = await symlinkOnPath(paths);
  if (link) throw new Error(symlinkMessage(link));
}

/** Whether tier1.json's content holds a key: anything under `credentials` but empty strings. */
export function holdsKey(content: unknown): boolean {
  const credentials = (content as { credentials?: unknown } | null)?.credentials;
  if (credentials === undefined || credentials === null) return false;
  if (typeof credentials !== "object") return credentials !== "";
  return Object.values(credentials).some((v) => v !== "" && v !== null);
}

/** Why `tier1.json` must hold no key as things stand, and what to do about it. Never quotes the file. */
export interface KeyRisk {
  why: string;
  fix: string;
  /** git tracks the file, so a key in it may be in a commit already */
  tracked: boolean;
  /** What git said, when it couldn't answer. */
  detail?: string;
}

/** Null where git won't add `tier1.json` (see {@link gitAddRisk}). */
export function keyRisk(paths: Tier1Paths): KeyRisk | null {
  const risk = gitAddRisk(paths.root, paths.configRelative);
  if (!risk) return null;
  const rel = paths.configRelative;
  // The last matching line wins over any `!` line before it; the `*` covers the temporary file too
  const ignore = isSymbolicLink(path.join(paths.root, ".gitignore"))
    ? `make .gitignore a regular file (git doesn't read a linked one) whose last line is /${rel}*`
    : `add /${rel}* as the last line of the project's .gitignore`;
  switch (risk.answer) {
    case "tracked":
      return { tracked: true, why: `git tracks ${rel}`, fix: `run \`git rm --cached -f ${rel}\` (the file stays on disk) and ${ignore}` };
    case "would-add": {
      // A .gitignore inside .dr/ outranks the project's
      const nested = risk.rule !== null && /(^|\/)\.dr\//.test(risk.rule.split(":")[0]);
      return {
        tracked: false,
        why: `git would add ${rel}${risk.rule ? ` (a \`!\` line matches it: ${risk.rule})` : ""}`,
        fix: nested ? `remove that line, and ${ignore}` : ignore,
      };
    }
    case "unknown":
      return risk.gitMissing
        ? { tracked: false, why: `git isn't installed though there is a .git, so whether it would add ${rel} is unknown`, fix: "install git" }
        : {
            tracked: false,
            why: `git couldn't say whether it would add ${rel}`,
            fix: "get `git status` working here (check that .git holds a HEAD, and its permissions and owner)",
            detail: `git said: ${risk.detail.trim()}`,
          };
  }
}

/** Environment variables of every provider that are set (names only). */
export function providerEnvSet(env: Record<string, string | undefined>): string[] {
  const names = new Set<string>();
  for (const p of providerNames()) for (const v of Object.values(credentialEnv(p))) if (env[v]) names.add(v);
  return [...names].sort();
}

/**
 * A value or name from tier1.json for a message that can reach an MCP result: quoted when it looks
 * like an id (at most 32 characters, no run of 16 or more letters and digits), else only its shape,
 * since a key pasted into the wrong field must not be repeated.
 */
export function quoteSetting(value: string): string {
  if (value.length <= 32 && /^[\w@./:+-]*$/.test(value) && !/[A-Za-z0-9]{16,}/.test(value)) return `"${value}"`;
  return `(a ${value.length}-character value, not shown in case it is a key)`;
}

/**
 * Every key the file's schema names, and the credential names the registered providers use: a
 * path segment that is one of these is ours, not the user's.
 */
const SCHEMA_KEYS = new Set([
  ...TOP_LEVEL_KEYS,
  ...Object.keys(OpenRouterSchema.shape),
  "layer",
  "type",
  "none",
  "applyNotElement",
  ...providerNames().flatMap((p) => Object.keys(credentialEnv(p))),
]);

function issuesOf(error: z.ZodError): string {
  // Paths and expectations only: zod's messages don't quote values, and none are added here. A path
  // segment that isn't one of the schema's keys is the user's (a credential's name, which may be a
  // key pasted in the wrong place), so it goes through quoteSetting like any other setting.
  const segment = (p: PropertyKey) => (typeof p === "string" && !SCHEMA_KEYS.has(p) ? quoteSetting(p) : String(p));
  return error.issues.map((i) => `${i.path.length ? i.path.map(segment).join(".") : "(file)"}: ${i.message}`).join("; ");
}

/** Read and check `tier1.json` (section 2). Never throws for the file's content; never quotes it. */
export async function resolveTier1(projectRoot: string, analyzer: string, options: ResolveTier1Options = {}): Promise<ResolvedTier1> {
  const paths = tier1Paths(projectRoot, analyzer);
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const git = options.git ?? defaultGit;
  const rel = paths.configRelative;

  let text: string;
  try {
    text = await readFile(paths.config, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      const envSet = providerEnvSet(env);
      const unused = envSet.length ? ` (${envSet.join(", ")} ${envSet.length === 1 ? "is" : "are"} set and unused)` : "";
      return { state: "off", paths, envSet, reason: `no ${rel}: Tier 1 is opt-in${unused}. Enable it with \`dr analyzer tier1 enable --provider <name> --model <id>\`.` };
    }
    return { state: "misconfigured", paths, reason: `${rel} could not be read (${code ?? "error"})`, warnings: [] };
  }

  const warnings: string[] = [];
  const link = await symlinkOnPath(paths);
  if (link) return { state: "misconfigured", paths, reason: symlinkMessage(link), warnings };
  for (const root of [...new Set([projectRoot, options.codebaseRoot].filter((r): r is string => !!r))]) {
    if (isTrackedByGit(paths.config, root, git)) {
      return {
        state: "misconfigured",
        paths,
        reason: `${rel} is tracked by git: \`git rm --cached -f ${rel}\`, and rotate any keys in it, which are in the history`,
        warnings,
      };
    }
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // The parser's message can quote the text around the error, which may be a key: not repeated.
    return { state: "misconfigured", paths, reason: `${rel} is not valid JSON`, warnings };
  }
  // The file can reach git after it was written: a `git init`, or a changed ignore rule
  const risk = holdsKey(json) ? keyRisk(paths) : null;
  if (risk) {
    const detail = risk.detail ? ` (${risk.detail.replace(/\s+/g, " ")})` : "";
    warnings.push(`${rel} holds a key, and ${risk.why}${detail}. Before you commit: ${risk.fix}. If the key was already committed, rotate it.`);
  }
  const parsed = FileSchema.safeParse(json);
  if (!parsed.success) return { state: "misconfigured", paths, reason: `${rel} is invalid: ${issuesOf(parsed.error)}`, warnings };
  const file = parsed.data;
  const fileCredentials = Object.entries(file.credentials ?? {})
    .filter(([, v]) => v !== "")
    .map(([k]) => k);

  if (platform === "win32") {
    warnings.push(`${rel}: the permission check is skipped on Windows (no POSIX mode bits); keep the file private`);
  } else {
    const mode = (await stat(paths.config)).mode & 0o777;
    if (mode & 0o077) {
      if (fileCredentials.length) {
        return { state: "misconfigured", paths, reason: `${rel} holds keys and is readable by others: chmod 600 ${rel}`, warnings };
      }
      warnings.push(`${rel} is readable by others (mode ${mode.toString(8)}); it holds no keys, but chmod 600 it before adding any`);
    }
  }

  const unknownKeys = Object.keys(file).filter((k) => !TOP_LEVEL_KEYS.has(k));
  if (unknownKeys.length) warnings.push(`${rel}: unknown setting${unknownKeys.length > 1 ? "s" : ""} ignored: ${unknownKeys.map(quoteSetting).join(", ")}`);

  if (file.mode && legacyMode(file.mode)) {
    warnings.push(
      `${rel}: "mode": "${file.mode}" is read as "suggest". Tier 1 no longer stages or hides anything itself: its answers are suggestions on the cards, and the agent decides (acceptTier1, or decide with as: "suggestion"). Remove the setting, or run \`dr analyzer tier1 set mode suggest\`, to clear this notice.`
    );
  }

  const config: Tier1Config = {
    version: 1,
    provider: file.provider,
    model: file.model,
    monthlyCapUsd: file.monthlyCapUsd ?? DEFAULT_MONTHLY_CAP_USD,
    concurrency: file.concurrency ?? DEFAULT_CONCURRENCY,
    ...(file.openrouter ? { openrouter: file.openrouter } : {}),
    ...(file.thresholds ? { thresholds: file.thresholds } : {}),
    ...(file.debug ? { debug: file.debug } : {}),
    ...(file.mode ? { mode: legacyMode(file.mode) ? "suggest" : file.mode } : {}),
    fileCredentials,
  };

  if (!providerNames().includes(config.provider)) {
    const why = (KNOWN_PROVIDERS as readonly string[]).includes(config.provider)
      ? `provider "${config.provider}" is not available in this version of the CLI`
      : `unknown provider ${quoteSetting(config.provider)}`;
    return { state: "misconfigured", paths, reason: `${rel}: ${why} (available: ${providerNames().join(", ")})`, warnings };
  }
  const model = resolveModel(config.provider, config.model);
  if (!model) {
    const known = registeredModels(config.provider).map((m) => m.name);
    const alias = config.provider === OPENROUTER ? openRouterAliasHint(config.model) : undefined;
    return {
      state: "misconfigured",
      paths,
      reason: `${rel}: ${alias ?? `unknown model ${quoteSetting(config.model)} for ${config.provider} (known: ${known.join(", ")})`}`,
      warnings,
    };
  }
  if (config.provider !== OPENROUTER && config.openrouter) warnings.push(`${rel}: the openrouter block is ignored: the provider is ${config.provider}`);

  const wanted = credentialEnv(config.provider);
  const extra = fileCredentials.filter((k) => !(k in wanted));
  if (extra.length) warnings.push(`${rel}: credentials ${extra.map(quoteSetting).join(", ")} are not used by ${config.provider}`);
  const values: Record<string, string> = {};
  const sources: Record<string, string> = {};
  const missing: string[] = [];
  for (const [name, variable] of Object.entries(wanted)) {
    const fromFile = file.credentials?.[name];
    if (fromFile) {
      values[name] = fromFile;
      sources[name] = TIER1_CONFIG_FILE;
    } else if (env[variable]) {
      values[name] = env[variable] as string;
      sources[name] = variable;
    } else missing.push(`credentials.${name} in ${TIER1_CONFIG_FILE} or ${variable}`);
  }
  if (missing.length) {
    return {
      state: "no-credentials",
      paths,
      config,
      missing,
      reason: `${config.provider} needs ${missing.join(" and ")}`,
      warnings,
    };
  }
  return { state: "ready", paths, config, model, credentials: new Tier1Credentials(values, sources), warnings };
}

/** The file's JSON as written (credentials included), for `enable` and `set` to update. Throws if it can't be read or parsed. */
export async function readTier1File(paths: Tier1Paths): Promise<Record<string, unknown>> {
  const file = paths.config;
  await assertNoSymlink(paths);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`${path.basename(file)} does not exist: run \`dr analyzer tier1 enable\` first`);
    throw new Error(`${path.basename(file)} could not be read (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${path.basename(file)} is not valid JSON; fix or delete it (\`dr analyzer tier1 disable\`)`);
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error(`${path.basename(file)} is not a JSON object`);
  return json as Record<string, unknown>;
}

/**
 * Write `tier1.json` with mode 0600: a temporary file created 0600 in the same folder, chmod-ed
 * (the umask can't loosen it, but an existing temporary could), then renamed over the old one, so
 * the file is never readable by others, not even for a moment. The one writer of the file: it
 * refuses a key where git would add it ({@link keyRisk}).
 */
export async function writeTier1File(paths: Tier1Paths, content: Record<string, unknown>): Promise<void> {
  const file = paths.config;
  await assertNoSymlink(paths);
  const risk = holdsKey(content) ? keyRisk(paths) : null;
  if (risk) {
    const name = path.basename(paths.dir);
    // `enable` refuses a folder with tracked files, so deleting the file is no way out of that one
    const other = risk.tracked
      ? "Rotate any key that was committed: it is in the history."
      : `Or keep keys out of the file: \`dr analyzer tier1 disable --name ${name}\` deletes it, then \`enable\` with --use-env reads them from the environment.`;
    throw new Error(
      `${risk.why}, and it holds a key, so nothing was written. To fix it, ${risk.fix}, then run this again. ${other}` +
        (risk.detail ? `\n${risk.detail}` : "")
    );
  }
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    await writeFile(tmp, JSON.stringify(content, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

/** The non-secret settings `dr analyzer tier1 set` changes (section 4.3). Keys are set only through `enable`. */
export const SETTABLE = ["monthly-cap", "concurrency", "model", "upstreams", "mode"] as const;
export type Settable = (typeof SETTABLE)[number];

/**
 * Change one setting in `tier1.json`, keeping everything else (keys included) and mode 0600.
 * Returns a one-line description of the change. Throws a message for the user on a bad value.
 */
export async function setTier1Value(paths: Tier1Paths, setting: string, value: string): Promise<string> {
  if (!(SETTABLE as readonly string[]).includes(setting)) {
    throw new Error(`Unknown setting "${setting}"; settable: ${SETTABLE.join(", ")}. Keys are set with \`dr analyzer tier1 enable\`.`);
  }
  const content = await readTier1File(paths);
  const provider = typeof content.provider === "string" ? content.provider : "";
  switch (setting as Settable) {
    case "monthly-cap": {
      const usd = parseUsd(value);
      content.monthlyCapUsd = usd;
      await writeTier1File(paths, content);
      return usd === 0 ? "monthly cap set to $0.00: Tier 1 sends nothing and uses only cached answers" : `monthly cap set to ${formatUsd(usd)}`;
    }
    case "concurrency": {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > MAX_CONCURRENCY) throw new Error(`concurrency must be an integer from 1 to ${MAX_CONCURRENCY}, got "${value}"`);
      content.concurrency = n;
      await writeTier1File(paths, content);
      return `concurrency set to ${n}`;
    }
    case "model": {
      const m = resolveModel(provider, value);
      if (!m) {
        const known = registeredModels(provider).map((r) => r.name);
        const alias = provider === OPENROUTER ? openRouterAliasHint(value) : undefined;
        throw new Error(alias ?? `unknown model ${quoteSetting(value)} for ${provider || "this provider"}${known.length ? ` (known: ${known.join(", ")})` : ""}`);
      }
      content.model = m.name;
      await writeTier1File(paths, content);
      return `model set to ${m.name} (${m.id})`;
    }
    case "mode": {
      const mode = String(value).trim().toLowerCase();
      if (!(TIER1_MODE_SETTINGS as readonly string[]).includes(mode)) {
        throw new Error(
          `mode must be ${TIER1_MODE_SETTINGS.join(" or ")}, got "${value}" (Tier 1 only suggests: it stages and hides nothing without the agent, in either)`
        );
      }
      if (mode === "auto") delete content.mode;
      else content.mode = mode;
      await writeTier1File(paths, content);
      return `mode set to ${mode}: Tier 1 only suggests; it stages and hides nothing without the agent`;
    }
    case "upstreams": {
      if (provider !== OPENROUTER) throw new Error(`upstreams apply to the openrouter provider only; this file uses ${provider || "no provider"}`);
      const only = parseUpstreams(value);
      const openrouter = content.openrouter && typeof content.openrouter === "object" ? (content.openrouter as Record<string, unknown>) : {};
      content.openrouter = { ...openrouter, only };
      await writeTier1File(paths, content);
      return `upstreams set to ${only.join(", ")}`;
    }
  }
}

/**
 * Upstreams from the command line: comma-separated OpenRouter provider slugs, lowercased and
 * de-duplicated (`cloudflare,deepinfra/fp8`). Throws for an empty list or a value that isn't a slug.
 */
export function parseUpstreams(value: string): string[] {
  const only = [
    ...new Set(
      String(value)
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    ),
  ];
  if (!only.length) throw new Error("upstreams needs at least one OpenRouter provider slug, comma-separated (e.g. cloudflare or cloudflare,deepinfra/fp8)");
  const bad = only.filter((s) => !isUpstreamSlug(s));
  if (bad.length) {
    throw new Error(`not an OpenRouter provider slug: ${bad.map(quoteSetting).join(", ")} (lowercase, e.g. cloudflare, deepinfra/fp8, primeintellect, typesafe; copy it from the model's page)`);
  }
  return only;
}

/** A dollar amount from the command line: a finite number >= 0, `$` allowed. */
export function parseUsd(value: string): number {
  const n = Number(String(value).trim().replace(/^\$/, ""));
  if (!Number.isFinite(n) || n < 0 || String(value).trim() === "") throw new Error(`a monthly cap must be a dollar amount of 0 or more, got "${value}"`);
  return Math.round(n * 100) / 100;
}

export function formatUsd(usd: number): string {
  return `$${usd.toFixed(2)}`;
}
