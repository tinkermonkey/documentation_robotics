/**
 * Hand DR's enrichment claims to Context Studio in its claims file format (#1608).
 *
 *   bun spec/tools/src/claims-file.ts export [--claims FILE] [--gold FILE] [--out FILE] [--note-source reviewer]
 *   bun spec/tools/src/claims-file.ts categories [--out FILE]
 *
 * `export` reads the claims split-notes.ts writes (default cli/scripts/spec-enrich/data/triage/claims.jsonl),
 * names what they are about as the spec bundle does, and writes a `context-studio-claims` JSONL file for
 * Context Studio's `scripts/import_claims.py`. `--gold` carries a gold set's verdicts (bench-gold.jsonl) on
 * the claims it judged. Names that match nothing in the spec are listed, never dropped. `categories` writes
 * DR's triage categories as `{category: when it applies}` for a Context Studio pipeline configuration.
 */
import path from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { flagStr, parseFlags } from "./lib/flags.js";
import { repoRoot, toolsDir } from "./lib/paths.js";
import { claimCategories, claimsFileText, claimsToFile, type DrClaim, type DrGold } from "./lib/claims-document.js";
import { readNodes, readRelationships } from "./lib/spec-reader.js";

const flags = parseFlags(process.argv.slice(2));
const command = process.argv[2];
const jsonl = <T>(file: string): T[] =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as T);

if (command === "categories") {
  const text = JSON.stringify(claimCategories(), null, 2) + "\n";
  const out = flagStr(flags, "out");
  if (out) writeFileSync(out, text);
  else process.stdout.write(text);
} else if (command === "export") {
  const spec = path.resolve(flagStr(flags, "spec", path.join(repoRoot(), "spec"))!);
  const claimsFile = flagStr(flags, "claims", path.join(repoRoot(), "cli", "scripts", "spec-enrich", "data", "triage", "claims.jsonl"))!;
  const goldFile = flagStr(flags, "gold");
  const identifiersFile = path.join(toolsDir(), "data", "dr_spec.identifiers.json");
  const kept = existsSync(identifiersFile) ? JSON.parse(readFileSync(identifiersFile, "utf8")) : {};
  const noteSource = flagStr(flags, "note-source", "maintainer");
  if (noteSource !== "maintainer" && noteSource !== "reviewer") throw new Error("--note-source is maintainer or reviewer");
  const file = claimsToFile(jsonl<DrClaim>(claimsFile), readNodes(spec), readRelationships(spec), { gold: goldFile ? jsonl<DrGold>(goldFile) : undefined, kept, noteSource });
  const out = flagStr(flags, "out");
  if (out) writeFileSync(out, claimsFileText(file));
  else process.stdout.write(claimsFileText(file));
  console.error(`${file.lines.length - 1} claims${out ? ` -> ${out}` : ""}; ${file.lines.filter((l) => l.verdict).length} with a verdict`);
  if (file.unresolved.length) {
    console.error(`${file.unresolved.length} names match nothing in the spec (Context Studio keeps them as unresolved references):`);
    for (const u of file.unresolved.slice(0, 20)) console.error(`  - ${u}`);
    if (file.unresolved.length > 20) console.error(`  ... and ${file.unresolved.length - 20} more`);
  }
  if (file.orphanVerdicts.length) console.error(`${file.orphanVerdicts.length} verdicts name claims that are not in the file: ${file.orphanVerdicts.slice(0, 5).join(", ")}`);
} else {
  throw new Error("Usage: claims-file.ts export | categories [options]");
}
