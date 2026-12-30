/**
 * Source Reference Utilities
 * Shared validation and builder functions for source reference options
 */

import type { SourceReference, SourceLocation, ProvenanceType } from "../types/index.js";
import { CLIError } from "./errors.js";
import { optionExample, optionName, type HintOption, type HintSurface } from "./error-hints.js";

export interface SourceReferenceOptions {
  sourceFile?: string;
  sourceSymbol?: string;
  sourceProvenance?: string;
  sourceRepoRemote?: string;
  sourceRepoCommit?: string;
  /**
   * Set only by {@link resolveSourceReferenceOptions}, when the locations are not just the file and
   * symbol sent: a symbol sent without a file (the element's locations with it added), or a file the
   * element already references sent without a symbol (that file's locations).
   * {@link buildSourceReference} uses them as they are.
   */
  settledLocations?: SourceLocation[];
}

const VALID_PROVENANCE = ["extracted", "manual", "inferred", "generated"];

/** Provenances the source-references schema documents as needing a location (a file). */
const FILE_REQUIRED_PROVENANCE = ["extracted", "manual"];

/** The provenance given to a source file sent without one. The schema has no `planned` value. */
export const DEFAULT_PROVENANCE = "manual";

/** A `source_reference` block as model_show and changeset_show return one, sent to model_add or model_update (#2630). */
export interface SourceBlock {
  provenance?: ProvenanceType;
  locations?: SourceLocation[];
  repository?: { url?: string; commit?: string };
}

export interface ResolvedSourceReferenceOptions {
  /** The options to build the reference from: provenance filled in, or the source fields dropped. */
  options: SourceReferenceOptions;
  /** What was defaulted or ignored, to show the caller. */
  warnings: string[];
}

function hasSourceOptions(options: SourceReferenceOptions): boolean {
  return !!(
    options.sourceFile ||
    options.sourceSymbol ||
    options.sourceProvenance ||
    options.sourceRepoRemote ||
    options.sourceRepoCommit
  );
}

/** The distinct files an element's source reference names, in order. */
function referenceFiles(reference?: SourceReference): string[] {
  return [...new Set((reference?.locations ?? []).map((location) => location.file).filter(Boolean))];
}

/**
 * Settle a symbol sent without a file, on the element's one source file, keeping its other
 * locations, its provenance and its repository unless the call names them:
 *
 * - one location with no symbol: the symbol goes on it;
 * - otherwise the file holds other symbols: `{file, symbol}` is appended, unless it is there already.
 *
 * Throws when there is no file to keep (always, on add) or more than one to choose from.
 */
function symbolOnExistingFile(
  options: SourceReferenceOptions,
  surface: HintSurface,
  existing?: SourceReference
): SourceReferenceOptions {
  const name = (option: HintOption) => optionName(surface, option);
  const example = (option: HintOption, value: string) => optionExample(surface, option, value);
  const files = referenceFiles(existing);

  if (files.length === 0) {
    throw new CLIError(
      `${name("sourceSymbol")} needs ${name("sourceFile")}: a symbol names something inside a file, and the ` +
        `element has no source file to put it on`,
      1,
      [
        "Send the source file that contains the symbol with it",
        `Example: ${example("sourceFile", "src/auth.ts")} ${example("sourceSymbol", "validateToken")}`,
      ]
    );
  }
  const symbol = options.sourceSymbol!;
  const current = existing?.locations ?? [];
  // A symbol the element already has is where it is, however many files there are.
  const held = current.find((location) => location.symbol === symbol);
  if (files.length > 1 && !held) {
    const locations = current.map((l) => (l.symbol ? `${l.file}#${l.symbol}` : l.file)).join(", ");
    const add = surface === "mcp" ? 'addSourceLocation: {file: "<file>", symbol: "' + symbol + '"}' : `--add-source-location <file>:${symbol}`;
    throw new CLIError(
      `${name("sourceSymbol")} alone is ambiguous: this element has ${files.length} source files (${locations})`,
      1,
      [`Send ${add} to add it beside them, or ${name("sourceFile")} with it to replace them with that one file`]
    );
  }

  const file = held?.file ?? files[0];
  const settledLocations: SourceLocation[] =
    current.length === 1 && !current[0].symbol
      ? [{ ...current[0], symbol }]
      : held
        ? current.map((location) => ({ ...location }))
        : [...current.map((location) => ({ ...location })), { file, symbol }];

  return {
    ...options,
    ...keptRepository(options, existing),
    sourceFile: file,
    settledLocations,
    sourceProvenance: options.sourceProvenance ?? existing?.provenance ?? DEFAULT_PROVENANCE,
  };
}

/** The element's repository context, for a call that keeps its file and names no other. */
function keptRepository(
  options: SourceReferenceOptions,
  existing?: SourceReference
): Pick<SourceReferenceOptions, "sourceRepoRemote" | "sourceRepoCommit"> {
  const repository = existing?.repository;
  if (options.sourceRepoRemote || options.sourceRepoCommit || !repository?.url || !repository?.commit) return {};
  return { sourceRepoRemote: repository.url, sourceRepoCommit: repository.commit };
}

/**
 * A file the element already references keeps what the element says about it (#2567): the
 * repository context, and its symbols when the call sends none. Its other files are replaced.
 */
function keepSymbolsOfFile(options: SourceReferenceOptions, existing?: SourceReference): SourceReferenceOptions {
  if (!options.sourceFile || options.settledLocations) return options;
  const locations = (existing?.locations ?? []).filter((location) => location.file === options.sourceFile);
  if (locations.length === 0) return options;
  const kept = { ...options, ...keptRepository(options, existing) };
  return options.sourceSymbol ? kept : { ...kept, settledLocations: locations.map((l) => ({ ...l })) };
}

/**
 * Reads a call's `source_reference` block into the flat source options, so the two forms follow one
 * set of rules. The flat fields may stand beside the block: they fill what it leaves out, and one
 * that says something the block doesn't is refused, naming both.
 *
 * With `locations`, they are the reference's locations, all of them, in order. Without a provenance
 * or a repository, the block gets what a flat `sourceFile` would: the element's own (`existing`) when
 * it already references every file sent, else 'manual' and no repository. Without `locations`, the
 * block's other parts are read as the flat fields of the same names.
 */
export function settleSourceBlock<T extends SourceReferenceOptions & { source_reference?: SourceBlock }>(
  args: T,
  existing?: SourceReference
): T {
  const { source_reference: block, ...flat } = args;
  if (!block) return args;
  const { provenance, locations, repository } = block;
  if (!provenance && !locations && !repository?.url && !repository?.commit) {
    throw new CLIError("source_reference is empty", 1, [
      "Send {provenance, locations: [{file, symbol?}]}, or leave it out. model_update's clearSourceReference removes a reference",
    ]);
  }

  const conflicts: string[] = [];
  const compare = (field: keyof SourceReferenceOptions, path: string, value: string | undefined) => {
    const sent = flat[field as keyof typeof flat] as string | undefined;
    if (sent && value && sent !== value) conflicts.push(`${field} is "${sent}" and source_reference.${path} is "${value}"`);
  };
  compare("sourceProvenance", "provenance", provenance);
  compare("sourceRepoRemote", "repository.url", repository?.url);
  compare("sourceRepoCommit", "repository.commit", repository?.commit);
  if (locations) {
    const named = locations.map((l) => (l.symbol ? `${l.file}#${l.symbol}` : l.file)).join(", ");
    const inFile = flat.sourceFile ? locations.filter((l) => l.file === flat.sourceFile) : locations;
    if (inFile.length === 0) {
      conflicts.push(`sourceFile "${flat.sourceFile}" is not in source_reference.locations (${named})`);
    } else if (flat.sourceSymbol && !inFile.some((l) => l.symbol === flat.sourceSymbol)) {
      conflicts.push(`sourceSymbol "${flat.sourceSymbol}" is not in source_reference.locations (${named})`);
    }
  }
  if (conflicts.length > 0) {
    throw new CLIError(`source_reference and the source fields beside it disagree: ${conflicts.join("; ")}`, 1, [
      "Send source_reference alone, or make the fields agree with it",
    ]);
  }

  const url = repository?.url || flat.sourceRepoRemote;
  const commit = repository?.commit || flat.sourceRepoCommit;
  // Without a repository on the block, the flat fields are checked, and named, as ever.
  if (repository && !url !== !commit) {
    throw new CLIError(`source_reference.repository needs both url and commit: ${url ? "commit" : "url"} is missing`, 1, [
      "Send both, or leave repository out",
    ]);
  }
  if (repository?.commit && !/^[0-9a-f]{40}$/.test(repository.commit)) {
    throw new CLIError(`Invalid source_reference.repository.commit value: "${commit}"`, 1, [
      "Must be exactly 40 hexadecimal characters (full Git commit SHA)",
    ]);
  }
  const merged = {
    ...flat,
    ...(url ? { sourceRepoRemote: url, sourceRepoCommit: commit } : {}),
    ...(provenance ? { sourceProvenance: provenance } : {}),
  } as T;
  if (repository && !locations && !merged.sourceFile && !merged.sourceProvenance) {
    throw new CLIError("source_reference.repository needs source_reference.locations or provenance beside it", 1, [
      "Send the reference whole, as model_show returns it",
    ]);
  }
  if (!locations) return merged;

  const held = referenceFiles(existing);
  const referenced = locations.every((l) => held.includes(l.file));
  return {
    ...merged,
    ...(referenced ? keptRepository(merged, existing) : {}),
    sourceFile: locations[0].file,
    sourceSymbol: locations[0].symbol || undefined,
    sourceProvenance:
      merged.sourceProvenance ?? (referenced && existing?.provenance ? existing.provenance : DEFAULT_PROVENANCE),
    settledLocations: locations.map((l) => ({ file: l.file, ...(l.symbol ? { symbol: l.symbol } : {}) })),
  };
}

/**
 * Refuse, before the element is loaded, the source options no element could settle. A symbol sent
 * without a file is left to {@link resolveSourceReferenceOptions} with the element's reference: on
 * update it can go on the element's own file.
 */
export function precheckUpdateSourceReferenceOptions(
  options: SourceReferenceOptions,
  surface: HintSurface = "cli"
): void {
  resolveSourceReferenceOptions(options.sourceFile ? options : { ...options, sourceSymbol: undefined }, surface);
}

/**
 * Check source reference options and settle the two partial forms instead of refusing them:
 *
 * - A file without a provenance gets the element's current provenance (`existing`, on update),
 *   else `manual`.
 * - A symbol without a file goes on the element's one source file (`existing`, on update), keeping
 *   its provenance and repository.
 * - An `extracted` or `manual` provenance without a file (and no file on the element already) is
 *   ignored with a warning: the schema documents a location as required for those two. `inferred`
 *   and `generated` need no file.
 *
 * Throws for what cannot be settled: an unknown provenance, a symbol with no file sent or kept, a bad commit
 * SHA, or repository fields without a file or with one of the pair missing.
 */
export function resolveSourceReferenceOptions(
  options: SourceReferenceOptions,
  surface: HintSurface = "cli",
  existing?: SourceReference
): ResolvedSourceReferenceOptions {
  const name = (option: HintOption) => optionName(surface, option);
  const example = (option: HintOption, value: string) => optionExample(surface, option, value);
  const warnings: string[] = [];

  if (!hasSourceOptions(options)) {
    return { options, warnings };
  }

  if (options.sourceProvenance && !VALID_PROVENANCE.includes(options.sourceProvenance)) {
    throw new CLIError(`Invalid ${name("sourceProvenance")} value: "${options.sourceProvenance}"`, 1, [
      `Must be one of: ${VALID_PROVENANCE.join(", ")}`,
    ]);
  }

  // A symbol names something inside a file. Sent alone on update, it goes on the element's own
  // file, keeping the provenance and repository; with no file to keep, the file must be sent.
  if (options.sourceSymbol && !options.sourceFile) {
    options = symbolOnExistingFile(options, surface, existing);
  }

  options = keepSymbolsOfFile(options, existing);

  // Validate commit SHA format if provided
  if (options.sourceRepoCommit && !/^[0-9a-f]{40}$/.test(options.sourceRepoCommit)) {
    throw new CLIError(`Invalid ${name("sourceRepoCommit")} value: "${options.sourceRepoCommit}"`, 1, [
      "Must be exactly 40 hexadecimal characters (full Git commit SHA)",
    ]);
  }

  // Require both or neither repo context fields
  if (options.sourceRepoRemote && !options.sourceRepoCommit) {
    throw new CLIError(
      `${name("sourceRepoCommit")} is required when ${name("sourceRepoRemote")} is provided`,
      1,
      ["Provide both remote URL and commit SHA for repository context"]
    );
  }

  if (options.sourceRepoCommit && !options.sourceRepoRemote) {
    throw new CLIError(
      `${name("sourceRepoRemote")} is required when ${name("sourceRepoCommit")} is provided`,
      1,
      ["Provide both remote URL and commit SHA for repository context"]
    );
  }

  if (!options.sourceProvenance) {
    if (!options.sourceFile) {
      // Only repository fields: there is no file to attach them to.
      throw new CLIError(`${name("sourceRepoRemote")} and ${name("sourceRepoCommit")} need a source file`, 1, [
        `Send ${name("sourceFile")} with them, e.g. ${example("sourceFile", "src/services/auth.ts")}`,
      ]);
    }
    // A file the element already references keeps the element's provenance (a symbol added to an
    // extracted file is still extracted). A file it doesn't reference is set by hand, so it is
    // 'manual', as model_add defaults (#1260): keeping 'extracted' would claim extraction found it.
    const keeps = !!existing?.provenance && referenceFiles(existing).includes(options.sourceFile);
    const provenance = keeps ? existing!.provenance : DEFAULT_PROVENANCE;
    // The MCP tools state this default on the argument itself, so over MCP it is what the caller
    // meant, not news: a sync of 274 elements got the same warning 274 times (#1233). The CLI's
    // flag help does not state it, so the CLI still says what it used.
    if (surface === "cli") {
      warnings.push(
        `${name("sourceProvenance")} was not given; used '${provenance}'` +
          (keeps ? " (the element's current provenance)." : ".")
      );
    }
    return { options: { ...options, sourceProvenance: provenance }, warnings };
  }

  const hasFile = !!options.sourceFile || (existing?.locations?.length ?? 0) > 0;
  if (!hasFile && FILE_REQUIRED_PROVENANCE.includes(options.sourceProvenance)) {
    warnings.push(
      `${name("sourceProvenance")} '${options.sourceProvenance}' was ignored: it needs a ${name("sourceFile")}, so no ` +
        `source reference was recorded. For an element with no code yet, send no source fields (or ` +
        `${example("sourceProvenance", "inferred")}); otherwise send ${name("sourceFile")} with it.`
    );
    return { options: {}, warnings };
  }

  return { options, warnings };
}

/**
 * Validate source reference options. Throws where {@link resolveSourceReferenceOptions} throws;
 * the partial forms it settles pass.
 */
export function validateSourceReferenceOptions(
  options: SourceReferenceOptions,
  surface: HintSurface = "cli"
): void {
  if (!hasSourceOptions(options)) {
    if (process.stderr.isTTY) {
      const name = (option: HintOption) => optionName(surface, option);
      console.warn(
        `Warning: no source provenance specified. Add ${name("sourceFile")} and ${name("sourceProvenance")} to maintain traceability for drift detection and /dr-extract reconciliation.`
      );
    }
    return;
  }
  resolveSourceReferenceOptions(options, surface);
}

/**
 * Build SourceReference object from options. On update, pass the element's current reference as
 * `existing`: a change that names no file keeps its locations (and its repository with them).
 */
export function buildSourceReference(
  options: SourceReferenceOptions,
  existing?: SourceReference
): SourceReference | undefined {
  if (!options.sourceProvenance) {
    return undefined;
  }

  const reference: SourceReference = {
    provenance: options.sourceProvenance as ProvenanceType,
  };

  if (options.settledLocations) {
    reference.locations = options.settledLocations;
  } else if (options.sourceFile) {
    reference.locations = [
      {
        file: options.sourceFile,
        ...(options.sourceSymbol && { symbol: options.sourceSymbol }),
      },
    ];
  }

  if (options.sourceRepoRemote && options.sourceRepoCommit) {
    reference.repository = {
      url: options.sourceRepoRemote,
      commit: options.sourceRepoCommit,
    };
  }

  if (!reference.locations && existing?.locations?.length) {
    reference.locations = existing.locations;
    if (!reference.repository && existing.repository) reference.repository = existing.repository;
  }

  return reference;
}

/** One source location, as model_update's addSourceLocation and removeSourceLocation name it. */
export interface SourceLocationSpec {
  file: string;
  symbol?: string;
}

/** What {@link settleSourceLocationChange} settles: the new reference, or undefined when none is left. */
export interface SettledLocationChange {
  reference: SourceReference | undefined;
  warnings: string[];
}

/**
 * Add one location beside an element's source locations, or remove the ones a spec names, keeping
 * the reference's provenance and repository unless the call names them (#1260). `remove` goes
 * first, so the two together move a location.
 *
 * - add: `{file, symbol}` goes on a location of that file with no symbol, else it is appended,
 *   never twice. An element with no reference gets 'manual' (or the provenance sent).
 * - remove: `{file}` removes every location in the file, `{file, symbol}` that one. Removing the
 *   last location of an 'extracted' or 'manual' reference removes the reference, with a warning:
 *   those provenances need a location.
 *
 * Throws when a removal matches no location, or the provenance or repository fields are invalid.
 */
export function settleSourceLocationChange(
  change: { add?: SourceLocationSpec; remove?: SourceLocationSpec },
  existing: SourceReference | undefined,
  options: Pick<SourceReferenceOptions, "sourceProvenance" | "sourceRepoRemote" | "sourceRepoCommit">,
  surface: HintSurface = "cli"
): SettledLocationChange {
  const name = (option: HintOption) => optionName(surface, option);
  const warnings: string[] = [];
  if (options.sourceProvenance && !VALID_PROVENANCE.includes(options.sourceProvenance)) {
    throw new CLIError(`Invalid ${name("sourceProvenance")} value: "${options.sourceProvenance}"`, 1, [
      `Must be one of: ${VALID_PROVENANCE.join(", ")}`,
    ]);
  }
  if (!!options.sourceRepoRemote !== !!options.sourceRepoCommit) {
    throw new CLIError(`${name("sourceRepoRemote")} and ${name("sourceRepoCommit")} go together`, 1, [
      "Provide both remote URL and commit SHA for repository context",
    ]);
  }
  if (options.sourceRepoCommit && !/^[0-9a-f]{40}$/.test(options.sourceRepoCommit)) {
    throw new CLIError(`Invalid ${name("sourceRepoCommit")} value: "${options.sourceRepoCommit}"`, 1, [
      "Must be exactly 40 hexadecimal characters (full Git commit SHA)",
    ]);
  }

  let locations: SourceLocation[] = (existing?.locations ?? []).map((location) => ({ ...location }));
  const where = (list: SourceLocation[]) =>
    list.length ? list.map((l) => (l.symbol ? `${l.file}#${l.symbol}` : l.file)).join(", ") : "none";

  if (change.remove) {
    const { file, symbol } = change.remove;
    const kept = locations.filter((l) => !(l.file === file && (symbol === undefined || l.symbol === symbol)));
    if (kept.length === locations.length) {
      throw new CLIError(
        `removeSourceLocation matches no source location of this element: ${symbol ? `${file}#${symbol}` : file}`,
        1,
        [`The element's source locations: ${where(locations)}`]
      );
    }
    locations = kept;
  }

  if (change.add) {
    const { file, symbol } = change.add;
    const bare = symbol ? locations.findIndex((l) => l.file === file && !l.symbol) : -1;
    if (bare !== -1) {
      locations[bare] = { ...locations[bare], symbol };
    } else if (!locations.some((l) => l.file === file && l.symbol === symbol)) {
      locations.push({ file, ...(symbol ? { symbol } : {}) });
    }
  }

  const provenance = options.sourceProvenance ?? existing?.provenance ?? DEFAULT_PROVENANCE;
  if (locations.length === 0 && FILE_REQUIRED_PROVENANCE.includes(provenance)) {
    warnings.push(
      `That was the element's last source location, and a '${provenance}' reference needs one, so its source ` +
        "reference was removed."
    );
    return { reference: undefined, warnings };
  }
  const repository = options.sourceRepoRemote
    ? { url: options.sourceRepoRemote, commit: options.sourceRepoCommit! }
    : existing?.repository;
  return {
    reference: {
      provenance: provenance as ProvenanceType,
      ...(locations.length ? { locations } : {}),
      ...(repository ? { repository } : {}),
    },
    warnings,
  };
}

/**
 * Reads `dr update --add-source-location`: `<file>` or `<file>:<symbol>`, split at the first colon
 * (a symbol may hold more, as in `Class::method`; a path relative to the repository root holds
 * none). Throws when the value names no file.
 */
export function parseSourceLocationSpec(value: string): SourceLocationSpec {
  const colon = value.indexOf(":");
  const file = (colon === -1 ? value : value.slice(0, colon)).trim();
  const symbol = colon === -1 ? undefined : value.slice(colon + 1).trim();
  if (!file) {
    throw new CLIError(`--add-source-location "${value}" names no file`, 1, [
      "Pass <file> or <file>:<symbol>, for example src/auth/policy.ts:validateToken",
    ]);
  }
  return { file, ...(symbol ? { symbol } : {}) };
}

/**
 * Adds each location beside the element's own, in order, as `settleSourceLocationChange` adds one:
 * what `dr update --add-source-location` (repeatable) does where model_update takes one
 * addSourceLocation (#2022). The provenance and repository fields apply to the reference once.
 */
export function settleSourceLocationAdds(
  adds: SourceLocationSpec[],
  existing: SourceReference | undefined,
  options: Pick<SourceReferenceOptions, "sourceProvenance" | "sourceRepoRemote" | "sourceRepoCommit">,
  surface: HintSurface = "cli"
): SettledLocationChange {
  let settled: SettledLocationChange = { reference: existing, warnings: [] };
  for (const add of adds) {
    const next = settleSourceLocationChange({ add }, settled.reference, options, surface);
    settled = { reference: next.reference, warnings: [...settled.warnings, ...next.warnings] };
  }
  return settled;
}
